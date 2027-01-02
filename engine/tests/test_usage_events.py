# -*- coding: utf-8 -*-
"""门禁（T146·2026-09-05）：模型调用维度台账——各通道 token / 首字 / 回退跳数 / 缓存全链采集。

命门只有一条：**采集不到就不许编。**
  · 上游给了 token → 事件里是**真数**（跟服务商账单对得上）；
  · 上游没给 → 事件里**连键都没有**（不是 0）、`usage_present` 为 False，
    下游据此在报表标「估算（字符数）」——账本哪几行准、哪几行估，一眼分得清。
  · 但事件**恒发一条**：ttft_ms / total_ms / fallback_hop 是本机实测的真数，
    绝不因为「这家没给 token」把它们也一起扔掉（那才是真丢数据）。

铁律 0 两处钉死：
  · 带 include_usage 被某家 400 顶回来 → 摘掉该字段**原样重发**，正文一个字不少（能力零损失），
    并记住这家、本进程后续不再白撞一次往返；
  · 记账事件绝不被当成「模型已经吐东西了」——回退链的 emitted 判据不受它影响，该换家照换家。

全程离线：只打桩「唯一对外拨号」的那一层，各条协议循环与 run_agent 编排全是真生产码。
"""
import io
import json
import os
import unittest
import urllib.error

from owlagent_engine import agent, agentusage, digest



class _FakeResp:
    """假流式响应：外形对齐 urllib 响应（上下文管理 + 按行迭代 bytes）。"""

    def __init__(self, lines):
        self._lines = lines

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def __iter__(self):
        # 真响应是**按行**迭代的（anthropic 的 SSE 解析器认 event:/data: 两行式）——
        # 这里把每个 SSE 块拆成行再吐，桩才和真流同形。
        for blk in self._lines:
            for ln in blk.split(chr(10).encode()):
                yield ln + chr(10).encode()

    def read(self):
        return b"".join(self._lines)


def _sse(obj, event=None):
    head = ("event: " + event + "\n") if event else ""
    return (head + "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode("utf-8")


_DONE = b"data: [DONE]\n\n"


def _drain(gen):
    """跑完一个 _one_*_call 生成器，收下全部事件（返回值走 StopIteration.value，这里不关心）。"""
    out = []
    while True:
        try:
            out.append(next(gen))
        except StopIteration:
            return out


def _usage_of(events):
    u = [e for e in events if e.get("type") == "usage"]
    assert len(u) == 1, "一次模型调用必须恰好产出一条记账事件（实测 %d 条）" % len(u)
    return u[0]


class TestOpenAIUsage(unittest.TestCase):
    def setUp(self):
        agentusage.reset_no_usage()
        self._orig = agent._open_with_retry

    def tearDown(self):
        agent._open_with_retry = self._orig
        agentusage.reset_no_usage()

    def test_include_usage_last_chunk_becomes_real_tokens(self):
        """OpenAI 兼容流：末块（choices 为空 + usage）→ 事件带真 token 与缓存命中。"""
        sent = {}

        def fake_open(url, req, **kw):
            sent["payload"] = json.loads(req.data.decode("utf-8"))
            return _FakeResp([
                _sse({"choices": [{"delta": {"content": "你好"}}]}),
                _sse({"choices": [], "usage": {
                    "prompt_tokens": 11, "completion_tokens": 22,
                    "prompt_tokens_details": {"cached_tokens": 5},
                    "completion_tokens_details": {"reasoning_tokens": 7},
                }}),
                _DONE,
            ])

        agent._open_with_retry = fake_open
        evs = _drain(agent._one_openai_call("https://api.example.invalid/v1/chat/completions", "k", "m-1",
                                            [{"role": "user", "content": "hi"}], allow_tools=False))
        self.assertEqual(sent["payload"].get("stream_options"), {"include_usage": True})
        u = _usage_of(evs)
        # 出口口径归一（C16 复核）：input_tokens 恒＝**这次没走缓存的输入量**，与 cached_tokens 互不重叠，
        # 总输入＝两者之和。上游 OpenAI 记法里 prompt_tokens=11 是**总输入**、cached=5 是其中命中的那部分，
        # 所以出口是 11-5=6。两家协议原始记法本来打架，不归一就没法拿同一段代码算命中率。
        self.assertEqual(u["input_tokens"], 6)
        self.assertEqual(u["output_tokens"], 22)
        self.assertEqual(u["cached_tokens"], 5)
        self.assertEqual(u["input_tokens"] + u["cached_tokens"], 11, "总输入＝没走缓存的 + 命中的（不变量）")
        self.assertEqual(u["reasoning_tokens"], 7)
        self.assertTrue(u["usage_present"])
        self.assertEqual(u["model"], "m-1")
        self.assertIn("total_ms", u)
        self.assertIn("ttft_ms", u)  # 首字延迟本机实测，恒有

    def test_no_usage_means_no_key_not_zero(self):
        """上游没给 usage：事件照发（首字/总耗时是真数），但 token 键**一个都不出现**——绝不用 0 冒充真值。"""
        def fake_open(url, req, **kw):
            return _FakeResp([_sse({"choices": [{"delta": {"content": "答"}}]}), _DONE])

        agent._open_with_retry = fake_open
        u = _usage_of(_drain(agent._one_openai_call("https://x.invalid/v1/chat/completions", "k", "m",
                                                    [{"role": "user", "content": "hi"}], allow_tools=False)))
        self.assertNotIn("input_tokens", u)
        self.assertNotIn("output_tokens", u)
        self.assertNotIn("cached_tokens", u)
        self.assertFalse(u["usage_present"])
        self.assertIn("total_ms", u)

    def test_400_on_stream_options_falls_back_without_losing_text(self):
        """铁律 0：这家不认 stream_options 就摘掉它**原样重发**——正文一个字不少，只是这一笔没 token。
        并记住这家：同进程后续压根不再带该字段，绝不白撞一次往返。"""
        calls = []

        def fake_open(url, req, **kw):
            body = json.loads(req.data.decode("utf-8"))
            calls.append(body)
            if "stream_options" in body:
                raise urllib.error.HTTPError(url, 400, "Unrecognized request argument: stream_options", {}, None)
            return _FakeResp([_sse({"choices": [{"delta": {"content": "正文照旧"}}]}), _DONE])

        agent._open_with_retry = fake_open
        url = "https://relay.invalid/v1/chat/completions"
        evs = _drain(agent._one_openai_call(url, "k", "m", [{"role": "user", "content": "hi"}], allow_tools=False))
        self.assertEqual("".join(e.get("text", "") for e in evs if e.get("type") == "text"), "正文照旧")
        self.assertEqual(len(calls), 2, "应当先带着问一次、被顶回来后摘掉字段重发一次")
        self.assertNotIn("stream_options", calls[1])
        self.assertFalse(agentusage.wants_usage(url), "这家应被记进「不认 stream_options」的协商缓存")
        u = _usage_of(evs)
        self.assertFalse(u["usage_present"])
        self.assertNotIn("input_tokens", u)
        # 记住之后：再调一次连问都不问（第三次请求就不带该字段了）
        _drain(agent._one_openai_call(url, "k", "m", [{"role": "user", "content": "hi"}], allow_tools=False))
        self.assertNotIn("stream_options", calls[-1])
        self.assertEqual(len(calls), 3)

    def test_400_from_other_cause_still_raises(self):
        """4xx 兜底只摘「可有可无的记账字段」：没什么可摘时原样抛，绝不吞掉真错误。"""
        def fake_open(url, req, **kw):
            body = json.loads(req.data.decode("utf-8"))
            body.pop("stream_options", None)
            raise urllib.error.HTTPError(url, 400, "model not found", {}, None)

        agent._open_with_retry = fake_open
        agentusage.mark_no_usage("https://y.invalid/v1/chat/completions")  # 已知不认 → 压根不带该字段
        with self.assertRaises(urllib.error.HTTPError) as caught:
            _drain(agent._one_openai_call("https://y.invalid/v1/chat/completions", "k", "m",
                                          [{"role": "user", "content": "hi"}], allow_tools=False))
        self.addCleanup(caught.exception.close)
        self.assertFalse(caught.exception.closed, "重抛的响应仍归调用方读取并关闭")


class TestAnthropicUsage(unittest.TestCase):
    def setUp(self):
        self._orig = agent._open_with_retry

    def tearDown(self):
        agent._open_with_retry = self._orig

    def test_start_and_delta_merge_with_cache_read(self):
        """Anthropic 的账分两段：message_start 给输入量与**缓存命中**、message_delta 给最终输出量——合并后两者都在。"""
        def fake_open(url, req, **kw):
            return _FakeResp([
                _sse({"type": "message_start", "message": {"usage": {
                    "input_tokens": 200, "cache_read_input_tokens": 1024,
                    "cache_creation_input_tokens": 300, "output_tokens": 1}}}, "message_start"),
                _sse({"type": "content_block_start", "index": 0, "content_block": {"type": "text"}}, "content_block_start"),
                _sse({"type": "content_block_delta", "index": 0,
                      "delta": {"type": "text_delta", "text": "你好"}}, "content_block_delta"),
                _sse({"type": "message_delta", "delta": {"stop_reason": "end_turn"},
                      "usage": {"output_tokens": 77}}, "message_delta"),
                _sse({"type": "message_stop"}, "message_stop"),
            ])

        agent._open_with_retry = fake_open
        u = _usage_of(_drain(agent._one_anthropic_call(
            "https://api.anthropic.invalid/v1/messages", "tok", "claude-x",
            [{"type": "text", "text": "sys"}], [{"role": "user", "content": "hi"}], allow_tools=False)))
        self.assertEqual(u["input_tokens"], 200)
        self.assertEqual(u["output_tokens"], 77)
        self.assertEqual(u["cached_tokens"], 1024)
        self.assertEqual(u["cache_write_tokens"], 300)
        self.assertTrue(u["usage_present"])


class TestFallbackHopAndEmitted(unittest.TestCase):
    """0-C 回归钉：记账事件绝不能被当成「模型已经吐东西了」——否则回退链会不再换家（能力当场倒退）。"""

    def test_usage_only_provider_still_falls_over(self):
        calls = []

        def _one(provider, system_text, user_messages, system_parts=None):
            calls.append(provider["model"])
            if provider["model"] == "bad":
                yield agentusage.event("bad", "openai", {"input_tokens": 3, "output_tokens": 0})
                raise agent._Recoverable("读流被掐了")
            yield {"type": "text", "text": "备用模型答完了"}

        orig = agent._run_one
        agent._run_one = _one
        try:
            evs = list(agent.run_agent(
                [{"type": "openai", "baseURL": "https://a.invalid/v1", "apiKey": "k", "model": "bad"},
                 {"type": "openai", "baseURL": "https://b.invalid/v1", "apiKey": "k", "model": "good"}],
                [{"role": "user", "content": "hi"}]))
        finally:
            agent._run_one = orig
        self.assertEqual(calls, ["bad", "good"], "只吐过记账事件的那一家断线后必须换家（emitted 绝不能被记账事件置真）")
        hops = [e.get("fallback_hop") for e in evs if e.get("type") == "usage"]
        self.assertEqual(hops, [0], "记账事件应打上「第几跳出的账」（0＝首选模型）")
        self.assertTrue(any(e.get("type") == "text" and "备用模型" in e.get("text", "") for e in evs))


class TestDigestAndDelegate(unittest.TestCase):
    def setUp(self):
        self._seen = []
        from owlagent_engine import tools as _tools
        self._tools = _tools
        self._orig_hook = _tools._TASK_EVENT
        _tools.set_task_event(lambda ev: self._seen.append(ev))

    def tearDown(self):
        self._tools.set_task_event(self._orig_hook)

    def test_digest_non_stream_emits_usage(self):
        """提炼这条旁路一样真烧钱——非流式响应体的 usage 也进台账。"""
        class _Opener:
            def open(self, req, timeout=None):
                return _FakeResp([json.dumps({
                    "choices": [{"message": {"content": "纪要"}}],
                    "usage": {"prompt_tokens": 9, "completion_tokens": 3},
                }).encode("utf-8")])

        orig = digest.build_opener
        digest.build_opener = lambda url: _Opener()
        try:
            out = digest._complete_openai(
                {"baseURL": "https://d.invalid/v1", "model": "m-d", "apiKey": "k"}, "sys", "u", 30)
        finally:
            digest.build_opener = orig
        self.assertEqual(out, "纪要")
        u = _usage_of(self._seen)
        self.assertEqual(u["input_tokens"], 9)
        self.assertEqual(u["output_tokens"], 3)
        self.assertEqual(u["model"], "m-d")

    def test_delegate_passes_child_usage_up(self):
        """实际读子进程事件。成功与中断均逐笔上报，数字不丢失、不补零、不重复。"""
        import subprocess
        import sys
        from unittest import mock
        from owlagent_engine import tools

        first = {"type": "usage", "prompt_tokens": 23, "completion_tokens": 17, "usage_present": True}
        second = {"type": "usage", "usage_present": False, "total_ms": 43}
        launch = subprocess.Popen
        for interrupted in (False, True):
            with self.subTest(interrupted=interrupted):
                finish = ({"type": "error", "reason": "model_idle", "interrupted": True}
                          if interrupted else {"type": "done"})
                lines = [first, {"type": "delta", "text": "draft"}, second, finish]

                def child(cmd, **kwargs):
                    stream = "\n".join(json.dumps(e) for e in lines)
                    code = "import sys; sys.stdin.buffer.readline(); print(" + repr(stream) + ")"
                    return launch([sys.executable, "-B", "-c", code], **kwargs)

                ledger = []
                with mock.patch.object(subprocess, "Popen", side_effect=child), \
                        mock.patch.object(tools, "_task_event", side_effect=ledger.append):
                    text, error = tools._run_delegate_subtask([], "核对用量", 20)
                self.assertEqual(ledger, [dict(first, sub=True), dict(second, sub=True)])
                if interrupted:
                    self.assertIsNone(text)
                    self.assertEqual(error, "model_idle")
                else:
                    self.assertEqual((text, error), ("draft", None))


class TestFixedPrefixSize(unittest.TestCase):
    """OBS-01（2026-09-23）：每次模型调用的记账事件带「固定说明有多长」——系统说明字数 + 工具定义字数（各条协议同一把尺）。"""

    def setUp(self):
        agentusage.reset_no_usage()
        self._orig = agent._open_with_retry

    def tearDown(self):
        agent._open_with_retry = self._orig
        agentusage.reset_no_usage()

    def test_two_protocol_shapes(self):
        tools_ = [{"type": "function", "function": {"name": "x"}}]
        tl = len(json.dumps(tools_, ensure_ascii=False))

        def sizes(d):  # 长度两列逐一核对（指纹另有一条测试）
            return {k: d[k] for k in ("sys_chars", "tool_chars")}

        self.assertEqual(sizes(agentusage.prefix_of({"messages": [{"role": "system", "content": "稳定段"}, {"role": "user", "content": "问"}], "tools": tools_}, "openai")),
                         {"sys_chars": 3, "tool_chars": tl}, "OpenAI：只量 system 那几条，用户话不算")
        self.assertEqual(sizes(agentusage.prefix_of({"system": [{"type": "text", "text": "甲乙"}, {"type": "text", "text": "丙"}]}, "anthropic")),
                         {"sys_chars": 3, "tool_chars": 0}, "Anthropic：system 块逐块相加")
        self.assertEqual(sizes(agentusage.prefix_of(None, "openai")), {"sys_chars": 0, "tool_chars": 0})

    def test_prefix_hash_tells_whose_cache_miss(self):
        """前缀指纹（2026-09-27 第三份本机自检 F-05）：同样的工具定义 + 系统说明＝同一个指纹（用户话不算）；
        工具或说明变一个字指纹就变；只有 12 位十六进制、不带任何内容；记账事件带上它。"""
        tools_ = [{"name": "read_file", "description": "读文件", "input_schema": {}}]
        a = agentusage.prefix_of({"system": [{"type": "text", "text": "稳定段"}], "tools": tools_,
                                  "messages": [{"role": "user", "content": "第一问"}]}, "anthropic")
        b = agentusage.prefix_of({"system": [{"type": "text", "text": "稳定段"}], "tools": tools_,
                                  "messages": [{"role": "user", "content": "第二问"}, {"role": "assistant", "content": "答"}]}, "anthropic")
        self.assertRegex(a["prefix_hash"], r"^[0-9a-f]{12}$")
        self.assertEqual(a["prefix_hash"], b["prefix_hash"], "前缀没变：指纹一样（这时缓存没命中＝上游没接上）")
        c = agentusage.prefix_of({"system": [{"type": "text", "text": "稳定段！"}], "tools": tools_}, "anthropic")
        d = agentusage.prefix_of({"system": [{"type": "text", "text": "稳定段"}], "tools": tools_ + [{"name": "x"}]}, "anthropic")
        self.assertNotEqual(a["prefix_hash"], c["prefix_hash"], "说明变一个字：指纹变")
        self.assertNotEqual(a["prefix_hash"], d["prefix_hash"], "工具表变了：指纹变")
        ev = agentusage.event("m", "anthropic", {}, prefix=a)
        self.assertEqual(ev["prefix_hash"], a["prefix_hash"])
        self.assertNotIn("prefix_hash", agentusage.event("m", "anthropic", {}), "量不到就不出这一列")

    def test_event_carries_sizes_only_when_measured(self):
        ev = agentusage.event("m", "openai", {}, prefix={"sys_chars": 12, "tool_chars": 34})
        self.assertEqual((ev["sys_chars"], ev["tool_chars"]), (12, 34))
        bare = agentusage.event("m", "openai", {})
        self.assertNotIn("sys_chars", bare, "量不到就不出这两列（不补 0）")
        self.assertNotIn("tool_chars", bare)

    def test_real_openai_call_reports_prompt_and_tool_sizes(self):
        def fake_open(url, req, **kw):
            return _FakeResp([_sse({"choices": [{"delta": {"content": "好"}}]}), _DONE])

        agent._open_with_retry = fake_open
        evs = _drain(agent._one_openai_call("https://api.example.invalid/v1/chat/completions", "k", "m-1",
                                            [{"role": "system", "content": "系统说明十个字呀呀呀"}, {"role": "user", "content": "hi"}],
                                            allow_tools=True))
        u = _usage_of(evs)
        self.assertEqual(u["sys_chars"], 10)
        self.assertEqual(u["tool_chars"], len(json.dumps(agent.tool_specs_openai(), ensure_ascii=False)), "工具定义按真发出去的那份量")


class TestEventShape(unittest.TestCase):
    def test_zero_is_not_a_real_token_count_for_presence(self):
        """一个模型真的只吐了 0 个输出 token 也算有账（input 非 0）；两者全无才是 usage_present=False。"""
        e = agentusage.event("m", "openai", {"input_tokens": 5, "output_tokens": 0}, None)
        self.assertTrue(e["usage_present"])
        self.assertEqual(e["output_tokens"], 0)
        e2 = agentusage.event("m", "openai", {}, None)
        self.assertFalse(e2["usage_present"])
        self.assertNotIn("input_tokens", e2)

    def test_extractors_never_fabricate_zero(self):
        self.assertEqual(agentusage.from_openai_body({"choices": []}), {})
        self.assertEqual(agentusage.from_openai_body({"usage": {"prompt_tokens": None}}), {})
        self.assertEqual(agentusage.from_anthropic_start({"message": {}}), {})
        self.assertEqual(agentusage.from_anthropic_delta({}), {})

    def test_host_memo_is_per_family_not_per_path(self):
        agentusage.reset_no_usage()
        agentusage.mark_no_usage("https://relay.invalid/v1/chat/completions")
        self.assertFalse(agentusage.wants_usage("https://relay.invalid/v2/chat/completions"))
        self.assertTrue(agentusage.wants_usage("https://other.invalid/v1/chat/completions"))
        agentusage.reset_no_usage()


class TestCliChatPassthrough(unittest.TestCase):
    """cli_chat 的事件透传：记账事件原样上抛后端，但**绝不动 _seen**。

    _seen 是「本轮有没有产物/工具/错误」的判据，空回复兜底靠它。记账事件若被当成产出，
    「模型返回空 → 自动兜一句」当场失灵——那是能力倒退，所以这条形状必须钉死。"""

    def test_usage_branch_never_touches_seen(self):
        with io.open(
            os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "owlagent_engine", "cli_chat.py"),
            encoding="utf-8",
        ) as source:
            src = source.read()
        i = src.find('if _t0 == "usage"')
        self.assertGreater(i, 0, "cli_chat 必须单独拦一支记账事件")
        seg = src[i:i + 800]
        # 只看**代码行**（注释里正大光明地写 _seen 是在解释纪律，不该被当成违规）
        head_lines = [ln for ln in seg[: seg.find("continue")].splitlines() if not ln.strip().startswith("#")]
        head = chr(10).join(head_lines)
        self.assertIn("_emit(ev)", head, "记账事件要原样透给后端记台账")
        self.assertIn("continue", seg, "拦下即 continue——绕开下面所有 _seen 分支")
        self.assertNotIn("_seen", head, "记账事件绝不许碰 _seen（碰了空回复兜底就失灵）")
        self.assertNotIn("_drain_tail", head, "记账事件跟用户看到的字一个都不相干，别去动正文暂扣")
        # 那一支必须排在 _seen 的第一处赋值之前，否则等于没拦住
        self.assertLess(i, src.find('_seen["products"] = True'), "usage 分支必须挡在 _seen 各分支之前")


if __name__ == "__main__":
    unittest.main()
