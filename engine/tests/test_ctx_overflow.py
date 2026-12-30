# -*- coding: utf-8 -*-
"""门禁：长任务「上下文超窗」就地救回来；救不回来也如实说、不白跑（2026-09-15 优化盘点·第一批）。

病根（优化盘点亲核）：
  ① 全引擎没有「上下文超窗」判词，老的限流判词里带 "exceeded"——context_length_exceeded 被当成「额度用尽」、标成瞬时类，
     定时任务/外部通道照原样整轮重跑两次，必然一样超；
  ② 平常的压缩阈值只数对话本身（工具说明、系统提示不计），长任务跑到后面，压缩还没触发请求就先超窗了。
修法钉死三件：
  · is_context_overflow：各家超窗原话都认得出；限速（TPM/RPM）、额度、识图拒收、鉴权一律不算；
  · 协议循环里模型报超窗 → 同一家就地强制压缩（首尾钉住、被裁明细原文落盘可回读）后原样重发，不重跑工具、不换家；
  · 压不下来 → run_agent 说清是「超出上下文窗口」、判非瞬时（无人值守不再整轮白跑）。
全程离线：桩替 _one_openai_call / _run_one，其余循环与回退编排是真生产码。
跑法（engine/ 目录下）：python -m unittest tests.test_ctx_overflow -v
"""
import copy
import io
import os
import shutil
import tempfile
import unittest
import urllib.error
from unittest import mock

from owlagent_engine import agent, agentcompress as ac
from owlagent_engine import tools as _tools


def _http(code, body):
    """造一个真 urllib.error.HTTPError（与线上一致：run_agent / 救援钩子都会 .read() 它的正文）。"""
    return urllib.error.HTTPError(
        "https://api.example.invalid/v1/chat/completions", code, "Err", {}, io.BytesIO(body.encode("utf-8")))


# 各家「输入超出上下文窗口」的原话（按公开报错形态整理）
OVERFLOW_BODIES = [
    '{"error":{"message":"This model\'s maximum context length is 128000 tokens. However, your messages resulted in '
    '131002 tokens. Please reduce the length of the messages.","type":"invalid_request_error","code":"context_length_exceeded"}}',
    '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 212345 tokens > 200000 maximum"}}',
    '{"error":{"message":"input length and `max_tokens` exceed context limit: 180000 + 32000 > 200000, '
    'decrease input length or `max_tokens` and try again"}}',
    '{"error":{"code":"InvalidParameter","message":"Range of input length should be [1, 30720]"}}',
    '{"error":{"message":"Invalid request: Your request exceeded model token limit: 32768","type":"invalid_request_error"}}',
    '{"error":{"code":"1261","message":"Prompt 超长"}}',
]
# 长得像、但绝不是超窗的：限速（TPM）、额度、识图拒收、鉴权、普通参数错
NOT_OVERFLOW = [
    (429, '{"error":{"message":"Rate limit reached for gpt-4o in organization org-x on tokens per min (TPM): Limit 30000"}}'),
    (400, '{"error":{"message":"Request too large for gpt-4o on tokens per min (TPM): Limit 30000, Requested 45000."}}'),
    (429, '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}'),
    (400, '{"error":{"message":"unknown variant `image_url`, expected `text`"}}'),
    (401, '{"error":{"message":"maximum context length is 128000 tokens"}}'),
    (400, '{"error":{"message":"Invalid parameter: temperature"}}'),
]

_P_OPENAI = {"type": "openai", "baseURL": "https://api.example.invalid/v1", "apiKey": "k", "model": "demo-chat"}


def _openai_case(rounds=6, size=6000):
    """工具往返形态的消息列：system + 最初任务 + rounds 轮（assistant 调工具 → tool 回 size 字）。"""
    ms = [{"role": "system", "content": "你是助手"}, {"role": "user", "content": "最初任务：整理江苏水产养殖大县"}]
    for i in range(rounds):
        ms.append({"role": "assistant", "content": "", "tool_calls": [
            {"id": "c%d" % i, "type": "function", "function": {"name": "web_search", "arguments": '{"q":"第%d次"}' % i}}]})
        ms.append({"role": "tool", "tool_call_id": "c%d" % i, "content": "资" * size})
    return ms


def _history(rounds=6, size=6000):
    """一问一答的长对话历史（每条答复 size 字）。"""
    h = [{"role": "user", "content": "最初任务：整理江苏水产养殖大县"}]
    for i in range(rounds):
        h.append({"role": "assistant", "content": "料" * size})
        h.append({"role": "user", "content": "接着看第 %d 批" % (i + 1)})
    return h


class _ScriptOverflow:
    """脚本模型（openai 形状）：前 fails 次调用抛「上下文超窗」400，之后正常回话；记下每次看到的 messages。"""

    def __init__(self, fails=1):
        self.fails = fails
        self.seen = []
        self.errors = []

    def __call__(self, url, api_key, model, messages, allow_tools=True, temperature=None, _state=None, **_kw):
        self.seen.append(copy.deepcopy(messages))
        n = len(self.seen)
        fails = self.fails

        def _gen():
            if n <= fails:
                self.errors.append(_http(400, OVERFLOW_BODIES[0]))
                raise self.errors[-1]
            if _state is not None:
                _state["answered"] = True
            yield {"type": "text", "text": "整理完毕"}
            return "整理完毕", []

        return _gen()


class _Iso(unittest.TestCase):
    """临时受管根 + 临时数据区：压缩存档、兜底交付全落这里，绝不碰真实环境。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_ctxoverflow_")
        self._env = {k: os.environ.get(k) for k in
                     ("OWLAGENT_APP_DATA", "OWLAGENT_FS_ROOT", "OWL_CTX_SOFT_LIMIT", "OWL_CTX_KEEP_BUDGET")}
        os.environ["OWLAGENT_APP_DATA"] = os.path.join(self.tmp, "appdata")
        os.environ["OWLAGENT_FS_ROOT"] = os.path.join(self.tmp, "conv-x")
        os.environ.pop("OWL_CTX_SOFT_LIMIT", None)
        os.environ.pop("OWL_CTX_KEEP_BUDGET", None)
        self._job = _tools._JOB_ID
        _tools.set_job_id("jobCtxOverflow")
        ac.configure_limits({})  # 回到现状档 80000/30000
        self._snap = (agent._one_openai_call, agent._run_one)

    def tearDown(self):
        agent._one_openai_call, agent._run_one = self._snap
        _tools.set_job_id(self._job)
        ac.configure_limits({})
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)


class TestOverflowVerdict(unittest.TestCase):
    def test_every_vendor_overflow_wording_is_recognized(self):
        for body in OVERFLOW_BODIES:
            with self.subTest(body=body[:50]):
                self.assertTrue(agent.is_context_overflow(400, body))
        self.assertTrue(agent.is_context_overflow("422", OVERFLOW_BODIES[0]), "状态码按字符串给也认")

    def test_rate_limit_quota_vision_auth_are_not_overflow(self):
        for code, body in NOT_OVERFLOW:
            with self.subTest(code=code, body=body[:50]):
                self.assertFalse(agent.is_context_overflow(code, body))


class TestForceCompress(_Iso):
    def test_below_threshold_force_still_shrinks_keeps_head_and_tail_and_restores_limits(self):
        ms = _openai_case(rounds=6)  # 约 36000 字：低于平常 80000 阈值——这正是超窗时的盲区
        self.assertIs(ac._compress_openai(ms), ms, "平常口径没到阈值、不压")
        soft0, keep0 = ac._CTX_SOFT_LIMIT, ac._CTX_KEEP_BUDGET
        out = ac.force_compress("openai", ms, 1)
        self.assertIsNot(out, ms)
        self.assertLess(sum(ac._openai_msg_len(m) for m in out), sum(ac._openai_msg_len(m) for m in ms))
        self.assertEqual(out[:2], ms[:2], "首部（系统提示 + 最初任务）一字不动")
        self.assertEqual(out[-2:], ms[-2:], "最近一轮原样留着（assistant↔tool 配对不拆）")
        self.assertTrue(any(ac._is_archive_note(m) for m in out), "回注一条存档摘要（被裁明细原文落盘可回读）")
        self.assertEqual((ac._CTX_SOFT_LIMIT, ac._CTX_KEEP_BUDGET), (soft0, keep0), "强压只对这一次生效，全局阈值原样还原")

    def test_nothing_to_drop_returns_same_object(self):
        ms = [{"role": "system", "content": "你是助手"}, {"role": "user", "content": "资" * 90000}]
        self.assertIs(ac.force_compress("openai", ms, 1), ms, "压不动就原样返回同一个对象（调用方据此不再空转重发）")


class TestLoopRescue(_Iso):
    def test_overflow_is_rescued_in_place_on_the_same_provider(self):
        m = _ScriptOverflow(fails=1)
        agent._one_openai_call = m
        events = list(agent._loop_openai(_P_OPENAI, "sys", _history()))
        self.assertEqual(len(m.seen), 2, "超窗一次 → 同一家就地压缩后重发一次")
        self.assertTrue(m.errors[0].closed, "就地救援后应释放被重发替代的响应")
        self.assertLess(sum(ac._openai_msg_len(x) for x in m.seen[1]), sum(ac._openai_msg_len(x) for x in m.seen[0]),
                        "重发那次的上下文确实变小了")
        self.assertEqual(m.seen[1][-1], m.seen[0][-1], "当前任务（最后一条用户消息）原样还在")
        statuses = [e.get("text") for e in events if e.get("type") == "status"]
        self.assertIn(ac.CTX_OVERFLOW_NUDGE, statuses, "用户看得见在做什么（绝不静默）")
        self.assertTrue(any(e.get("type") == "text" and e.get("text") == "整理完毕" for e in events), "救回来之后照常把活干完")

    def test_gives_up_after_cap_and_hands_back_to_run_agent(self):
        m = _ScriptOverflow(fails=99)
        agent._one_openai_call = m
        with self.assertRaises(urllib.error.HTTPError) as caught:
            list(agent._loop_openai(_P_OPENAI, "sys", _history(rounds=30, size=1000)))
        self.addCleanup(caught.exception.close)
        self.assertEqual(len(m.seen), 1 + ac.CTX_OVERFLOW_RETRY_CAP, "至多就地救 CTX_OVERFLOW_RETRY_CAP 次，绝不无限重发")
        self.assertIs(caught.exception, m.errors[-1])
        self.assertFalse(caught.exception.closed, "最后一次原样上抛的响应仍由调用方读取")
        self.assertTrue(all(error.closed for error in m.errors[:-1]), "此前已消费的响应应全部释放")

    def test_archive_failure_preserves_items_and_annotates_original_http_error(self):
        items = _openai_case(rounds=6)
        before = copy.deepcopy(items)
        state = (ac.COMPACT_EPOCH, ac._SPILL_COUNT, ac._LAST_SPILL, ac._ARCHIVED_ROUNDS)
        err = _http(400, OVERFLOW_BODIES[0])
        self.addCleanup(err.close)
        with mock.patch.object(ac, "_spill_path", side_effect=OSError("受管根写盘失败")), \
                mock.patch.object(ac, "_spill_path_fallback", side_effect=OSError("临时目录写盘失败")):
            nudge = ac.ctx_rescuer("openai", items)(err)
        self.assertIsNone(nudge, "归档失败时救援钩子必须让原 HTTPError 上抛，不得发成功重试话术")
        self.assertEqual(items, before, "救援不得替换或减少原始消息")
        self.assertIn("归档失败", getattr(err, "_body_text", ""), "归档失败必须附加到原 HTTPError")
        self.assertEqual((ac.COMPACT_EPOCH, ac._SPILL_COUNT, ac._LAST_SPILL, ac._ARCHIVED_ROUNDS), state)


class TestRunAgentVerdict(_Iso):
    def test_unrescuable_overflow_is_reported_plainly_and_not_transient(self):
        def _fake_run_one(provider, system_text, user_messages, system_parts=None):
            raise _http(400, OVERFLOW_BODIES[1])
            yield  # 让它成为生成器（与真 _run_one 同形）

        agent._run_one = _fake_run_one
        events = list(agent.run_agent([dict(_P_OPENAI)], [{"role": "user", "content": "整理一份长报告"}]))
        errs = [e for e in events if e.get("type") == "error"]
        self.assertEqual(len(errs), 1)
        self.assertIs(errs[0].get("transient"), False, "超窗原样重跑必然一样超：绝不标瞬时（无人值守不再整轮白跑）")
        self.assertIn("上下文窗口", errs[0]["error"], "说清真因")
        self.assertNotIn("额度", errs[0]["error"], "绝不再误报成额度用尽")

    def test_archive_failure_is_not_retried_or_misreported(self):
        m = _ScriptOverflow(fails=99)
        agent._one_openai_call = m
        src = _history(rounds=6)
        before = copy.deepcopy(src)
        state = (ac.COMPACT_EPOCH, ac._SPILL_COUNT, ac._LAST_SPILL, ac._ARCHIVED_ROUNDS)
        with mock.patch.object(ac, "_spill_path", side_effect=OSError("受管根写盘失败")), \
                mock.patch.object(ac, "_spill_path_fallback", side_effect=OSError("临时目录写盘失败")):
            events = list(agent.run_agent([dict(_P_OPENAI)], src))
        self.assertEqual(src, before, "终局失败后调用方手里的原文也必须一字不动")
        self.assertEqual(len(m.seen), 1, "双路归档失败不得把原上下文再次重发")
        self.assertFalse(any(e.get("text") == ac.CTX_OVERFLOW_NUDGE for e in events), "不得播报已压缩、已存档")
        self.assertEqual((ac.COMPACT_EPOCH, ac._SPILL_COUNT, ac._LAST_SPILL, ac._ARCHIVED_ROUNDS), state)
        errs = [e for e in events if e.get("type") == "error"]
        self.assertEqual(len(errs), 1)
        self.assertIs(errs[0].get("transient"), False)
        self.assertIn("归档失败", errs[0]["error"])
        self.assertNotIn("已存档", errs[0]["error"])
        self.assertNotIn("已自动压缩", errs[0]["error"])


if __name__ == "__main__":
    unittest.main()
