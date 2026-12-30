# -*- coding: utf-8 -*-
"""门禁：输入栏「推理」档真的下发进模型请求，且不认的通道能优雅退回（2026-10-17 用户：所有模型都要实际生效）。

钉五件事（缺一条，界面上的档位就成了摆设）：
  ① 后端算好的推理参数片段（reasoning_effort / thinking / enable_thinking…）原样并进请求体；
  ② 没带片段（auto / 旧调用方 / 极简模式）→ 请求体**一个字都不多带**（与改动前逐字节一致）；
  ③ 显式档优先于 effort=low（后者只是旁路提速开关），选了 Max 绝不被不相干的设置静默吞掉；
  ④ 这家不认（HTTP 错误）→ 摘掉我们加的片段原样重发一次、记住这家（后续不再带），并如实说一句；
  ⑤ 记下之后，同一家第二次调用直接不带，不再白撞一次失败往返。
"""
import io
import json
import unittest
import urllib.error

from owlagent_engine import agent, agentusage

URL = 'https://api.example.com/v1/chat/completions'


def _http_error(url, code, message):
    body = message.encode('utf-8') if isinstance(message, str) else message
    return urllib.error.HTTPError(url, code, f'HTTP {code}', {}, io.BytesIO(body))


class _FakeResp:
    """最小的流式响应替身：吐一段正文并以合法 [DONE] 终态结束。"""

    def __init__(self, lines=None):
        self._lines = lines

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def __iter__(self):
        if self._lines is not None:
            yield from self._lines
            return
        yield b'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\n'
        yield b'data: [DONE]\n\n'


class _Base(unittest.TestCase):
    def setUp(self):
        agent._NO_REASONING_URLS.clear()
        agent._REASONING_NOTIFIED.clear()
        agentusage.reset_no_usage()
        self._orig_open = agent._open_with_retry
        self._orig_call = agent._one_openai_call

    def tearDown(self):
        agent._open_with_retry = self._orig_open
        agent._one_openai_call = self._orig_call
        agent._NO_REASONING_URLS.clear()
        agent._REASONING_NOTIFIED.clear()
        agentusage.reset_no_usage()


class TestReasoningPayload(_Base):
    """桩住网络层抓真实 payload（不发真请求、不花钱、不联网）。"""

    def _capture(self, **kwargs):
        seen = {}

        def fake_open(u, req):
            seen['payload'] = json.loads(req.data.decode('utf-8'))
            return _FakeResp()

        agent._open_with_retry = fake_open
        for _ev in agent._one_openai_call(
            URL, 'k', 'deepseek-flash', [{"role": "user", "content": "hi"}], allow_tools=False, **kwargs
        ):
            pass
        return seen.get('payload') or {}

    def test_explicit_params_are_sent(self):
        p = self._capture(extra_params={'reasoning_effort': 'max'})
        self.assertEqual(p.get('reasoning_effort'), 'max', '显式选的档必须真下发')
        p2 = self._capture(extra_params={'thinking': {'type': 'disabled'}})
        self.assertEqual(p2.get('thinking'), {'type': 'disabled'}, '开关类通道（GLM/豆包）发 thinking')
        p3 = self._capture(extra_params={'enable_thinking': True})
        self.assertIs(p3.get('enable_thinking'), True, '千问发 enable_thinking')

    def test_auto_sends_nothing(self):
        p = self._capture()
        self.assertNotIn('reasoning_effort', p)
        self.assertNotIn('thinking', p)
        self.assertNotIn('enable_thinking', p)

    def test_explicit_beats_low_effort(self):
        p = self._capture(low_effort=True, extra_params={'reasoning_effort': 'max'})
        self.assertEqual(p.get('reasoning_effort'), 'max', '显式选档优先于 effort=low 的旁路提速')


class TestDegrade(_Base):
    """不认这个参数的通道：摘掉重发一次、记住这家、如实说一句——绝不让一个可选参数把通道打死。"""

    def test_drop_retry_remember_and_notify(self):
        calls = []

        def fake_open(u, req):
            payload = json.loads(req.data.decode('utf-8'))
            calls.append(payload)
            if len(calls) == 1:
                raise _http_error(u, 400, '{"error":{"message":"Unsupported parameter reasoning_effort","param":"reasoning_effort"}}')
            return _FakeResp()

        agent._open_with_retry = fake_open
        events = list(agent._one_openai_call(
            URL, 'k', 'm', [{"role": "user", "content": "hi"}], allow_tools=False,
            extra_params={'reasoning_effort': 'max'},
        ))
        self.assertEqual(len(calls), 2, '被顶回来要摘掉重发一次')
        self.assertIn('reasoning_effort', calls[0], '第一发带着用户选的档')
        self.assertNotIn('reasoning_effort', calls[1], '第二发摘掉它，正文照写')
        self.assertTrue(agent._reasoning_rejected(URL, 'm'), '参数证据 + 第二发合法终态才记这个模型')
        notices = [e for e in events if e.get('type') == 'status' and '不认推理强度' in str(e.get('text') or '')]
        self.assertEqual(len(notices), 1, '同一次实证只播报一次')
        self.assertEqual(agent._REASONING_NOTIFIED, {(URL, 'm')}, '通知去重键同样按 URL + 模型')

    def test_remembered_line_skips_params(self):
        agent._mark_no_reasoning(URL, 'm')
        seen = {}

        def fake_call(url, api_key, model, messages, allow_tools=True, temperature=None, _state=None,
                      low_effort=False, max_output_tokens=None, extra_params=None):
            seen['extra'] = extra_params

            def _gen():
                yield {"type": "text", "text": "好"}
                return "好", []

            return _gen()

        agent._one_openai_call = fake_call
        prov = {
            "type": "openai-compatible", "baseURL": "https://api.example.com/v1",
            "apiKey": "k", "model": "m", "reasoningParams": {'reasoning_effort': 'max'},
        }
        for _ev in agent._loop_openai(prov, "你是助手", [{"role": "user", "content": "你好"}]):
            pass
        self.assertIsNone(seen.get('extra'), '这家已被实证不认 → 直接不带，不再白撞')


class TestReasoningCapabilityEvidence(_Base):
    PARAM_ERROR = '{"error":{"message":"Unsupported parameter reasoning_effort","param":"reasoning_effort"}}'

    def _exercise(self, code, message, second=None, model='m'):
        calls = []

        def fake_open(u, req):
            calls.append(json.loads(req.data.decode('utf-8')))
            if len(calls) == 1:
                raise _http_error(u, code, message)
            if isinstance(second, BaseException):
                raise second
            return second or _FakeResp()

        agent._open_with_retry = fake_open
        events = list(agent._one_openai_call(
            URL, 'k', model, [{"role": "user", "content": "hi"}], allow_tools=False,
            extra_params={'reasoning_effort': 'max'},
        ))
        return calls, events

    def _assert_no_conclusion(self, events=()):
        self.assertFalse(agent._NO_REASONING_URLS, '没有足够证据就不能留下推理能力结论')
        self.assertFalse(agent._REASONING_NOTIFIED, '没有定罪就不能播报「不认推理」')
        self.assertFalse(any(
            e.get('type') == 'status' and '不认推理强度' in str(e.get('text') or '') for e in events))

    def test_first_500_second_success_is_not_a_capability_conclusion(self):
        calls, events = self._exercise(500, '{"error":{"message":"internal server error"}}')
        self.assertEqual(len(calls), 2, '一次去参恢复仍可保留')
        self.assertEqual(calls[1].get('reasoning_effort'), None)
        self._assert_no_conclusion(events)

    def test_unrelated_400_does_not_convict_reasoning(self):
        _calls, events = self._exercise(400, '{"error":{"message":"model not found"}}')
        self._assert_no_conclusion(events)

    def test_auth_timeout_rate_limit_and_server_errors_never_convict(self):
        for code in (401, 403, 408, 429, 500, 502, 503):
            with self.subTest(code=code):
                agent._NO_REASONING_URLS.clear()
                agent._REASONING_NOTIFIED.clear()
                agentusage.reset_no_usage()
                _calls, events = self._exercise(code, self.PARAM_ERROR)
                self._assert_no_conclusion(events)

    def test_stream_options_error_cannot_masquerade_as_reasoning_error(self):
        _calls, events = self._exercise(400, '{"error":{"message":"Unrecognized request argument: stream_options"}}')
        self._assert_no_conclusion(events)
        self.assertFalse(agentusage.wants_usage(URL), '记账参数自己的协商结论不受影响')

    def test_second_http_failure_leaves_no_conclusion(self):
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self._exercise(400, self.PARAM_ERROR, second=_http_error(URL, 500, 'second failed'))
        self.addCleanup(caught.exception.close)
        self.assertEqual(caught.exception.read(), b'second failed')
        self._assert_no_conclusion()

    def test_second_half_eof_leaves_no_conclusion(self):
        half = _FakeResp([b'data: {"choices":[{"delta":{"content":"HALF"},"finish_reason":null}]}\n\n'])
        with self.assertRaises(agent._Recoverable):
            self._exercise(400, self.PARAM_ERROR, second=half)
        self._assert_no_conclusion()

    def test_same_url_different_model_does_not_inherit_conclusion(self):
        self._exercise(400, self.PARAM_ERROR, model='m-a')
        seen = {}

        def fake_call(url, api_key, model, messages, allow_tools=True, temperature=None, _state=None,
                      low_effort=False, max_output_tokens=None, extra_params=None):
            seen['extra'] = extra_params

            def _gen():
                yield {"type": "text", "text": "好"}
                return "好", []

            return _gen()

        agent._one_openai_call = fake_call
        provider = {
            "type": "openai-compatible", "baseURL": "https://api.example.com/v1",
            "apiKey": "k", "model": "m-b", "reasoningParams": {'reasoning_effort': 'max'},
        }
        list(agent._loop_openai(provider, "sys", [{"role": "user", "content": "你好"}]))
        self.assertEqual(seen.get('extra'), {'reasoning_effort': 'max'}, '另一个模型必须重新实测，不能按 URL 误伤')
        self.assertTrue(agent._reasoning_rejected(URL, 'm-a'))
        self.assertFalse(agent._reasoning_rejected(URL, 'm-b'))


class TestLoopPassesProviderParams(_Base):
    """provider.reasoningParams → _one_openai_call 的接线。"""

    PROVIDER = {
        "type": "openai-compatible",
        "baseURL": "https://api.example.com/v1",
        "apiKey": "stub-key",
        "model": "deepseek-flash",
    }

    def _run_loop(self, provider):
        seen = {}

        def fake_call(url, api_key, model, messages, allow_tools=True, temperature=None, _state=None,
                      low_effort=False, max_output_tokens=None, extra_params=None):
            seen['extra'] = extra_params
            seen['low_effort'] = low_effort

            def _gen():
                yield {"type": "text", "text": "好"}
                return "好", []

            return _gen()

        agent._one_openai_call = fake_call
        for _ev in agent._loop_openai(provider, "你是助手", [{"role": "user", "content": "你好"}]):
            pass
        return seen

    def test_provider_params_reach_call(self):
        seen = self._run_loop(dict(self.PROVIDER, reasoningParams={'reasoning_effort': 'max'}))
        self.assertEqual(seen.get('extra'), {'reasoning_effort': 'max'}, 'provider.reasoningParams 必须原样传到调用点')

    def test_no_provider_params_sends_none(self):
        seen = self._run_loop(dict(self.PROVIDER))
        self.assertIsNone(seen.get('extra'), '没有这个字段＝不带参（旧调用方/极简模式零影响）')


if __name__ == "__main__":
    unittest.main()
