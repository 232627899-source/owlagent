# -*- coding: utf-8 -*-
"""门禁（T112·2026-09-05）：感知「输出被截断」信号 + 流内错误块不再吞成空回复。

三类静默失败（用户真机「问了没反应」「拿到半句话」「文件写了个空壳」的病根）在这里一并钉死：
  ① 输出写到**单次上限**被截断 → 过去当成「它写完了」静默收尾，用户拿到半句话；
     现在自动「从停下的地方接着写完」，一段段续完，**绝不丢字**。
  ② 工具参数写到一半被截断（arguments 是半截 JSON）→ 过去静默吞成 {} 拿空参照跑；
     现在只把残缺那几个挡下、回灌一条诚实指引（分段落盘 / source_path 传路径），
     **参数完整的照常执行**（绝不因为「这一轮被截断」就把整轮工具全废掉·铁律 0）。
  ③ 流里夹着 data: {"error":{...}} / type:error，或整轮零正文零工具 → 过去静默 done 成一个空气泡；
     现在抬成 _Recoverable，交回退链换备用模型接着答，或上层如实收尾。

全程离线：只打桩「唯一对外拨号」的那一层（_open_with_retry / _one_*_call），
其余各条循环、run_agent 回退编排、agenttrunc 判定全是真生产码。
"""
import copy
import json
import os
import shutil
import tempfile
import unittest

from owlagent_engine import agent, agenttrunc, anthropic_chat


class _FakeResp:
    """假流式响应：外形对齐 urllib 响应（上下文管理 + 按行迭代 bytes）。"""

    def __init__(self, lines):
        self._lines = lines

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def __iter__(self):
        for ln in self._lines:
            yield ln


def _sse(obj):
    return ("data: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode("utf-8")


_DONE = b"data: [DONE]\n\n"


class _Scripted:
    """脚本大模型（openai 形状）：每次被当作 _one_openai_call 调用就吐一段预设结果，
    并按脚本给 _state 置 truncated（模拟「这次被单次上限截断了」）。"""

    def __init__(self, script):
        self._script = list(script)
        self.seen = []   # 每次调用时模型看到的 messages 深拷贝
        self.calls = 0

    def __call__(self, url, api_key, model, messages, allow_tools=True, temperature=None, _state=None, **_kw):
        self.seen.append(copy.deepcopy(messages))
        self.calls += 1
        text, tool_calls, truncated = self._script.pop(0) if self._script else ("（脚本已尽，收尾）", [], False)

        def _gen():
            if truncated:
                agenttrunc.mark_truncated(_state)
            if text:
                if _state is not None:
                    _state["answered"] = True
                yield {"type": "text", "text": text}
            return text, tool_calls

        return _gen()


class _ScriptedAnthropic(_Scripted):
    def __call__(self, url, access_token, model, system_blocks, messages,
                 allow_tools=True, effort=None, _state=None, **_kw):
        self.seen.append(copy.deepcopy(messages))
        self.calls += 1
        text, tool_calls, truncated = self._script.pop(0) if self._script else ("（脚本已尽，收尾）", [], False)

        def _gen():
            if truncated:
                agenttrunc.mark_truncated(_state)
            if text:
                if _state is not None:
                    _state["answered"] = True
                yield {"type": "text", "text": text}
            return text, tool_calls, []

        return _gen()


class _Iso(unittest.TestCase):
    """临时受管根 + 临时应用数据区：兜底交付、工作区读写全落到这，绝不碰用户真实环境。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="owlagent_trunc_")
        self._env = {k: os.environ.get(k) for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        os.environ["OWLAGENT_APP_DATA"] = os.path.join(self.tmp, "appdata")
        self._snap = {
            "openai": agent._one_openai_call,
            "anthropic": agent._one_anthropic_call,
            "run_tool": agent.run_tool,
            "open": agent._open_with_retry,
        }

    def tearDown(self):
        agent._one_openai_call = self._snap["openai"]
        agent._one_anthropic_call = self._snap["anthropic"]
        agent.run_tool = self._snap["run_tool"]
        agent._open_with_retry = self._snap["open"]
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)


_P_OPENAI = {"type": "openai", "baseURL": "http://stub.invalid/v1", "apiKey": "k", "model": "stub-model"}
_P_ANTH = {"type": "anthropic", "baseURL": "http://stub.invalid/v1", "apiKey": "k", "model": "claude-opus-4-7"}

_HALF1 = "第一段：无锡水产饲料市场的总体格局如下——" * 3
_HALF2 = "第二段：接着上面继续，重点经销商与联系方式如下——" * 3


class TestTruncationResume(_Iso):
    """① 输出被单次上限截断 → 自动接着写完（两条通道各一例）。"""

    @staticmethod
    def _split(events):
        return ([e["text"] for e in events if e.get("type") == "status"],
                "".join(e.get("text", "") for e in events if e.get("type") == "text"))

    def test_openai_length_triggers_continue(self):
        m = _Scripted([(_HALF1, [], True), (_HALF2, [], False)])
        agent._one_openai_call = m
        events = list(agent._loop_openai(_P_OPENAI, "sys", [{"role": "user", "content": "写一份长报告"}]))
        st, text = self._split(events)
        self.assertEqual(sum(1 for s in st if agenttrunc.TRUNC_STATUS in s), 1, f"应恰有一条续写 status，实际={st}")
        self.assertIn(_HALF1, text)
        self.assertIn(_HALF2, text)
        self.assertGreaterEqual(len(text), int(len(_HALF1) * 1.5), "续写后的正文必须显著长于被截断的那半截")
        self.assertNotIn("error", [e.get("type") for e in events])
        # 续写时必须把半截 + 一句「接着写完」回灌给模型（不是重新开头）
        second = m.seen[1]
        self.assertEqual(second[-2]["content"], _HALF1)
        self.assertIn("接着写完", second[-1]["content"])

    def test_anthropic_max_tokens_triggers_continue(self):
        m = _ScriptedAnthropic([(_HALF1, [], True), (_HALF2, [], False)])
        agent._one_anthropic_call = m
        events = list(agent._loop_anthropic(_P_ANTH, "sys", [{"role": "user", "content": "写一份长报告"}]))
        st, text = self._split(events)
        self.assertEqual(sum(1 for s in st if agenttrunc.TRUNC_STATUS in s), 1)
        self.assertIn(_HALF1, text)
        self.assertIn(_HALF2, text)
        self.assertNotIn("error", [e.get("type") for e in events])

    def test_resume_cap_is_separate_from_midstream(self):
        """续写额度与「网络断续写」**分开计数**：共用一个 3 次小额度会把十万字长稿卡死在第 3 段。"""
        self.assertGreater(agenttrunc.trunc_resume_cap(), agent._MIDSTREAM_RESUME_CAP * 10)
        self.assertNotIn("网络", agenttrunc.TRUNC_CONTINUE_NUDGE, "续写提示要如实说「写到单次输出上限」，绝不谎称断网")


class TestTruncatedToolArgs(_Iso):
    """② 工具参数被截断：残缺的不执行、完整的照跑（铁律 0）。"""

    def _stub_tools(self):
        ran = []

        def fake_run_tool(name, args):
            ran.append((name, args))
            return f"（{name} 已执行）", {}

        agent.run_tool = fake_run_tool
        return ran

    def test_truncated_tool_args_not_executed(self):
        ran = self._stub_tools()
        broken = {"id": "c1", "name": "write_file", "arguments": '{"path":"a.txt","content":"半截'}
        m = _Scripted([("我来写文件", [broken], True), ("写完了", [], False)])
        agent._one_openai_call = m
        events = list(agent._loop_openai(_P_OPENAI, "sys", [{"role": "user", "content": "写个文件"}]))
        self.assertEqual(len(ran), 0, "参数残缺的调用一次都不许执行（免得写出半截文件）")
        second = m.seen[1]
        tool_msgs = [x for x in second if x.get("role") == "tool"]
        self.assertEqual(len(tool_msgs), 1)
        self.assertIn("参数被输出上限截断", tool_msgs[0]["content"])
        self.assertIn("write_file", tool_msgs[0]["content"])
        self.assertIn("半截", tool_msgs[0]["content"], "要附上它写到哪儿的片段（诚实收口）")
        # 回灌的 assistant 消息里必须有对应的 tool_call_id，否则下一轮通道当场 400
        asst = [x for x in second if x.get("role") == "assistant" and x.get("tool_calls")]
        self.assertEqual(asst[-1]["tool_calls"][0]["id"], "c1")
        self.assertEqual(asst[-1]["tool_calls"][0]["function"]["arguments"], "{}", "半截参数须归一成合法 JSON")
        self.assertTrue(any(agenttrunc.TRUNC_ARG_STATUS in e.get("text", "")
                            for e in events if e.get("type") == "status"))

    def test_truncated_partial_calls_still_run(self):
        """铁律 0 专项：一轮里只有最后一个是半截的——前两个参数完整、该跑照跑，绝不整轮废掉。"""
        ran = self._stub_tools()
        calls = [
            {"id": "c1", "name": "web_search", "arguments": '{"query":"无锡"}'},
            {"id": "c2", "name": "read_file", "arguments": '{"path":"a.txt"}'},
            {"id": "c3", "name": "write_file", "arguments": '{"path":"b.txt","content":"半截'},
        ]
        m = _Scripted([("我来干活", calls, True), ("干完了", [], False)])
        agent._one_openai_call = m
        list(agent._loop_openai(_P_OPENAI, "sys", [{"role": "user", "content": "干活"}]))
        self.assertEqual([n for n, _a in ran], ["web_search", "read_file"], "参数完整的两个必须照常执行")
        tool_msgs = [x for x in m.seen[1] if x.get("role") == "tool"]
        self.assertEqual(len(tool_msgs), 3, "两条真结果 + 一条截断指引")
        self.assertEqual(sum(1 for x in tool_msgs if "参数被输出上限截断" in x["content"]), 1)

    def test_run_tool_refuses_truncated_json_but_keeps_other_failures(self):
        """执行层兜底与循环侧**同一把尺**：半截 JSON 如实回执；弱模型塞的自然语言照旧退回 {}（零回归）。"""
        from owlagent_engine import tools as _t
        _snap = _t._ALLOW_FS_WRITE
        _t._ALLOW_FS_WRITE = True  # 授权闸在参数解析**之前**（安全先行的次序不动），本例只验解析这一步
        try:
            out, side = _t.run_tool("write_file", '{"path":"a.txt","content":"半截')
        finally:
            _t._ALLOW_FS_WRITE = _snap
        self.assertIn("参数被输出上限截断", out)
        self.assertTrue(side.get("refused"))
        self.assertTrue(agenttrunc.looks_truncated_json('{"a":1'))
        self.assertFalse(agenttrunc.looks_truncated_json("查询北京天气"), "自然语言不是截断，绝不给风马牛不相及的指引")
        self.assertFalse(agenttrunc.looks_truncated_json('{"a":1}'))

    def test_split_keeps_complete_calls(self):
        ok, broken = agenttrunc.split_truncated_calls(
            [{"arguments": '{"a":1}'}, {"arguments": ""}, {"arguments": '{"b":'}], True)
        self.assertEqual(len(ok), 2)
        self.assertEqual(len(broken), 1)
        self.assertEqual(broken[0]["arguments"], "{}")
        self.assertEqual(broken[0]["truncated_raw"], '{"b":')
        # 非截断路径逐字节零回归：原样返回，一个都不挑
        src = [{"arguments": '{"b":'}]
        self.assertEqual(agenttrunc.split_truncated_calls(src, False), (src, []))


class TestInlineErrorAndEmptyReply(_Iso):
    """③ 流内错误块 / 空回合：绝不再吞成空气泡。"""

    def test_openai_inline_error_block_switches_provider(self):
        """流里只丢一条 data: {"error":{...}} 就闭流 → 抬成可回退，换备用模型接着答。"""
        agent._open_with_retry = lambda u, req, **kw: _FakeResp(
            [_sse({"error": {"message": "upstream boom"}}), _DONE])
        backup = _Scripted([("备用模型把活干完了", [], False)])
        orig_run_one = agent._run_one

        def route(provider, system_text, user_messages, system_parts=None):
            if provider.get("_backup"):
                agent._one_openai_call = backup
            else:
                agent._one_openai_call = self._snap["openai"]
            return orig_run_one(provider, system_text, user_messages)

        agent._run_one = route
        try:
            events = list(agent.run_agent(
                [dict(_P_OPENAI), dict(_P_OPENAI, _backup=True, model="deepseek-v4-pro")],
                [{"role": "user", "content": "你好"}]))
        finally:
            agent._run_one = orig_run_one
        types = [e.get("type") for e in events]
        self.assertNotIn("error", types, "流内错误块该交回退链，绝不整轮顶死")
        self.assertEqual(types[-1], "done")
        self.assertEqual(backup.calls, 1, "备用模型必须真被调到")
        self.assertTrue(any("切换" in e.get("text", "") or "换用" in e.get("text", "")
                            for e in events if e.get("type") == "status"))

    def test_empty_reply_raises_and_falls_back(self):
        """整轮零正文零工具：done 0 次、error 1 次且 transient=True，文案原样是引擎那句人话。"""
        class _Empty(_Scripted):
            def __call__(self, *a, **kw):
                self.calls += 1

                def _gen():
                    if False:
                        yield
                    return ("", [])
                return _gen()

        agent._one_openai_call = _Empty([])
        events = list(agent.run_agent([dict(_P_OPENAI)], [{"role": "user", "content": "你好"}]))
        types = [e.get("type") for e in events]
        self.assertEqual(types.count("done"), 0, "空回复绝不许静默 done 成一个空气泡")
        errs = [e for e in events if e.get("type") == "error"]
        self.assertEqual(len(errs), 1)
        self.assertIs(errs[0]["transient"], True)
        self.assertEqual(errs[0]["error"], agenttrunc.EMPTY_REPLY_MSG)

    def test_empty_reply_falls_back_to_next_provider(self):
        """有备用就换家接着答（这才是「空回复」判定的正经用处）。"""
        class _Empty(_Scripted):
            def __call__(self, *a, **kw):
                self.calls += 1

                def _gen():
                    if False:
                        yield
                    return ("", [])
                return _gen()

        empty, backup = _Empty([]), _Scripted([("备用模型答上了", [], False)])
        orig_run_one = agent._run_one

        def route(provider, system_text, user_messages, system_parts=None):
            agent._one_openai_call = backup if provider.get("_backup") else empty
            return orig_run_one(provider, system_text, user_messages)

        agent._run_one = route
        try:
            events = list(agent.run_agent(
                [dict(_P_OPENAI), dict(_P_OPENAI, _backup=True, model="deepseek-v4-pro")],
                [{"role": "user", "content": "你好"}]))
        finally:
            agent._run_one = orig_run_one
        self.assertNotIn("error", [e.get("type") for e in events])
        self.assertEqual(events[-1].get("type"), "done")
        self.assertEqual(backup.calls, 1)

    def test_empty_reply_not_fired_when_image_produced(self):
        """铁律 0 专项：这一轮只出了图、没有正文——绝不能被误判成空回复判死。"""
        class _ImgOnly(_Scripted):
            def __call__(self, url, api_key, model, messages, allow_tools=True, temperature=None, _state=None, **_kw):
                self.calls += 1

                def _gen():
                    if _state is not None:
                        _state["answered"] = True  # 图已出＝不可重复的产出
                    yield {"type": "image", "images": [{"b64": "IMG", "mime": "image/png"}]}
                    return ("", [])
                return _gen()

        agent._one_openai_call = _ImgOnly([])
        events = list(agent.run_agent([dict(_P_OPENAI)], [{"role": "user", "content": "画只猫"}]))
        self.assertNotIn("error", [e.get("type") for e in events], "只出图没正文＝正常收尾，绝不判空回复")
        self.assertEqual(events[-1].get("type"), "done")

    def test_empty_reply_msg_has_no_friendlyerror_trigger(self):
        """这句要**原样透给用户**：一旦含前端 friendlyError 的触发词就会被劫持成「被限流或额度不足」之类的错话。"""
        for trig in ("网络", "超时", "限流", "额度", "密钥", "引擎", "地区", "区域", "401", "403", "欠费"):
            self.assertNotIn(trig, agenttrunc.EMPTY_REPLY_MSG)


class TestMaxOutputTokens(_Iso):
    """④ 单次最大输出：配了才下发、没配一个参数都不带；配了也绝不丢字（有截断续写托底）。"""

    def _payload(self, **extra):
        seen = {}

        def fake_open(u, req, **kw):
            seen["payload"] = json.loads(req.data.decode("utf-8"))
            return _FakeResp([_sse({"choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]}), _DONE])

        agent._open_with_retry = fake_open
        for _ev in agent._one_openai_call("http://stub.invalid/v1/chat/completions", "k", "m",
                                          [{"role": "user", "content": "hi"}], allow_tools=False, **extra):
            pass
        return seen.get("payload") or {}

    def test_max_tokens_sent_only_when_configured(self):
        self.assertEqual(self._payload(max_output_tokens=4096).get("max_tokens"), 4096)
        self.assertNotIn("max_tokens", self._payload(), "没配就一个字都不带（逐字节零回归）")

    def test_clamp_max_output(self):
        self.assertEqual(agenttrunc.clamp_max_output("8192"), 8192)
        self.assertIsNone(agenttrunc.clamp_max_output(0))
        self.assertIsNone(agenttrunc.clamp_max_output(-1))
        self.assertIsNone(agenttrunc.clamp_max_output(None))
        self.assertIsNone(agenttrunc.clamp_max_output("abc"))

    def test_anthropic_max_tokens_clamped_and_thinking_shrunk(self):
        """填太大按模型天花板夹紧、填小了思考预算跟着夹——绝不让一个配置把整条通道弄成 400。"""
        self.assertEqual(anthropic_chat.max_tokens("claude-opus-4-7", 999999), 32000)
        self.assertEqual(anthropic_chat.max_tokens("claude-opus-4-7", 4096), 4096)
        self.assertEqual(anthropic_chat.max_tokens("claude-opus-4-7"), 32000, "不配＝维持原值（零回归）")
        self.assertEqual(anthropic_chat.max_tokens("claude-haiku-4", 999999), 8192)
        self.assertIsNone(anthropic_chat.thinking_param("claude-opus-4-7", "max", 4096),
                          "上限配小到放不下思考预算 → 干脆不开思考，模型照样能用")
        self.assertEqual(anthropic_chat.thinking_param("claude-opus-4-7", "max")["budget_tokens"], 20000)
        self.assertEqual(anthropic_chat.thinking_param("claude-opus-4-7", "max", 32000)["budget_tokens"], 20000)


class TestTruncationSignals(unittest.TestCase):
    """两通道截断信号的判定（各家措辞不一，只认 'length' 会漏掉一半国产/中转通道）。"""

    def test_openai_finish_reasons(self):
        for fr in ("length", "max_tokens", "MAX_OUTPUT_TOKENS"):
            self.assertTrue(agenttrunc.openai_finish_truncated({"finish_reason": fr}))
        for fr in ("stop", "tool_calls", None):
            self.assertFalse(agenttrunc.openai_finish_truncated({"finish_reason": fr}))
        self.assertFalse(agenttrunc.openai_finish_truncated(None))

    def test_anthropic_delta(self):
        self.assertTrue(agenttrunc.anthropic_delta_truncated({"delta": {"stop_reason": "max_tokens"}}))
        self.assertFalse(agenttrunc.anthropic_delta_truncated({"delta": {"stop_reason": "end_turn"}}))


if __name__ == "__main__":
    unittest.main()
