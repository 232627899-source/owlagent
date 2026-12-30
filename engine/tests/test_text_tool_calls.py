# -*- coding: utf-8 -*-
"""写进正文里的工具调用（2026-09-26 云端微信通道真机：对方收到的回复只有一句
`<tool_call>{"name": "read_file", "arguments": {"path": "示例水产区域档案.docx"}}</tool_call>`，活也没干）。钉死：
① 各家常见写法都认得出（通用尖括号式 / 名字加参数对式 / 函数名式 / 两种分段式）；示例（代码块里、思考里、后面还接着解释的）、
   清单外的名字、参数解析不了的，一律不当调用；
② 完整通道：调用开头起的那段扣住不发，读完是结尾处的调用就转成真调用交给循环执行（三种协议的返回形状都对）；
   不是调用 → 扣住的原样补发、一个字不少；中途出错 → 先补发再抛；本轮不给工具 / 快通道 → 原样透传；
③ 真跑一遍对话循环（脚本扮演大模型）：那个文件真被读了、读到的内容回灌给了模型、用户看到的正文里没有调用原文；
④ 快通道（本轮本就不带工具）：模型在结尾写出调用 → 自动升级成完整功能重跑，调用原文不先发给对方；普通回答与代码块示例不升级。
"""
import copy
import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

from owlagent_engine import tools  # 先载 tools：expertthink 与它互引，先载后者会撞半初始化
from owlagent_engine import agent, agenttextcall as tcx, cli_chat

CALL = '<tool_call>{"name": "read_file", "arguments": {"path": "示例水产区域档案.docx"}}</tool_call>'
KNOWN = {"read_file", "list_dir"}


class TestParseTail(unittest.TestCase):
    def assertCall(self, text, name, args, known=KNOWN):
        got = tcx.parse_tail(text, known)
        self.assertIsNotNone(got, text)
        self.assertEqual(got[1], [(name, args)])
        return got

    def test_the_real_case(self):
        got = self.assertCall(CALL, "read_file", {"path": "示例水产区域档案.docx"})
        self.assertEqual(got[0], 0)

    def test_text_before_the_call_is_kept_as_answer(self):
        text = "好的，我先读一下这份档案。\n" + CALL + "\n"
        got = self.assertCall(text, "read_file", {"path": "示例水产区域档案.docx"})
        self.assertEqual(text[:got[0]].strip(), "好的，我先读一下这份档案。")

    def test_several_formats(self):
        cases = [
            '<tool_call>\n```json\n{"name": "read_file", "parameters": {"path": "a.txt"}}\n```\n</tool_call>',
            '<tool_call>{"function": {"name": "read_file", "arguments": "{\\"path\\": \\"a.txt\\"}"}}</tool_call>',
            '<tool_call>{"name": "read_file", "arguments": {"path": "a.txt"}}',  # 结束标记被截掉（停在停止词上）
            '<tool_call>read_file\n<arg_key>path</arg_key>\n<arg_value>a.txt</arg_value>\n</tool_call>',
            '<tool_call>\n<function=read_file>\n<parameter=path>\na.txt\n</parameter>\n</function>\n</tool_call>',
            '<function=read_file>{"path": "a.txt"}</function>',
            '<|tool_calls_section_begin|><|tool_call_begin|>functions.read_file:0<|tool_call_argument_begin|>'
            '{"path": "a.txt"}<|tool_call_end|><|tool_calls_section_end|>',
            '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>read_file<｜tool▁sep｜>{"path": "a.txt"}<｜tool▁call▁end｜><｜tool▁calls▁end｜>',
            '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>read_file\n```json\n{"path": "a.txt"}\n```'
            '<｜tool▁call▁end｜><｜tool▁calls▁end｜>',
        ]
        for c in cases:
            with self.subTest(c=c[:40]):
                self.assertCall(c, "read_file", {"path": "a.txt"})

    def test_two_calls_in_a_row(self):
        text = '<tool_call>{"name":"list_dir","arguments":{}}</tool_call>\n<tool_call>{"name":"read_file","arguments":{"path":"b"}}</tool_call>'
        self.assertEqual(tcx.parse_tail(text, KNOWN)[1], [("list_dir", {}), ("read_file", {"path": "b"})])

    def test_examples_and_garbage_are_not_calls(self):
        not_calls = [
            CALL + " 这就是调用的写法。",  # 后面还接着解释
            "示例：\n```\n" + CALL + "\n```",  # 代码块里
            "<think>也许该 " + CALL + "</think>",  # 思考里
            "示例：\n```json\n" + CALL,  # 代码块没收尾（写到一半就停了）也还在代码块里
            "<think>也许该 " + CALL,  # 思考没收尾
            '<tool_call>{"name": "read_file", "arguments": {"path": </tool_call>',  # 参数解析不了
            '<tool_call>{"name": "", "arguments": {}}</tool_call>',  # 没名字
            '<tool_call>{"name": "read_file", "arguments": [1, 2]}</tool_call>',  # 参数不是对象
            "一段普通回答，没有调用。",
        ]
        for t in not_calls:
            with self.subTest(t=t[:30]):
                self.assertIsNone(tcx.parse_tail(t, KNOWN))
                self.assertIsNone(tcx.parse_tail(t))

    def test_unknown_tool_is_refused_but_still_counts_as_leaked(self):
        t = '<tool_call>{"name": "wipe_disk", "arguments": {}}</tool_call>'
        self.assertIsNone(tcx.parse_tail(t, KNOWN), "清单外的名字：宁可原样显示，也绝不执行")
        self.assertTrue(tcx.leaked(t), "快通道只判要不要升级，不查名字")

    def test_example_first_then_real_call(self):
        t = '格式像 <tool_call>{"name":"x"}</tool_call> 这样。\n' + CALL
        got = self.assertCall(t, "read_file", {"path": "示例水产区域档案.docx"})
        self.assertTrue(t[got[0]:].startswith("<tool_call>{\"name\": \"read_file\""))


def _stream(chunks, ret, boom=None):
    """扮演一次模型调用：逐块吐 text 事件（字符串）或原样吐事件（字典），最后返回 ret；boom＝吐完后抛这个异常。"""
    def _g():
        for c in chunks:
            yield c if isinstance(c, dict) else {"type": "text", "text": c}
        if boom:
            raise boom
        return ret
    return _g()


def _drive(g):
    evs = []
    while True:
        try:
            evs.append(next(g))
        except StopIteration as s:
            return evs, s.value


def _shown(evs):
    return "".join(e["text"] for e in evs if e.get("type") == "text")


class TestGuard(unittest.TestCase):
    def setUp(self):
        p = mock.patch.object(tcx, "_known", return_value=set(KNOWN))
        p.start()
        self.addCleanup(p.stop)
        tools.set_fast_lane(False)
        self.addCleanup(tools.set_fast_lane, False)

    def test_call_is_held_back_and_converted(self):
        full = "好的，我先读一下这份档案。\n" + CALL
        chunks = ["好的，我先读一下这份档案。\n<to", 'ol_call>{"name": "read_file", ', '"arguments": {"path": "示例水产区域档案.docx"}}</tool_call>']
        evs, (text, calls) = _drive(tcx.guard(_stream(chunks, (full, [])), True))
        self.assertNotIn("<", _shown(evs), "调用原文（连跨块切开的开头）一个字都不外露")
        self.assertEqual(_shown(evs).strip(), "好的，我先读一下这份档案。")
        self.assertEqual(text, "好的，我先读一下这份档案。")
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["name"], "read_file")
        self.assertEqual(json.loads(calls[0]["arguments"]), {"path": "示例水产区域档案.docx"})
        self.assertTrue(calls[0]["id"].startswith("call_txt"))

    def test_not_a_call_is_released_verbatim(self):
        full = "调用这样写：" + CALL + "，后面接着解释。"
        chunks = ["调用这样写：", CALL[:20], CALL[20:], "，后面接着解释。"]
        evs, res = _drive(tcx.guard(_stream(chunks, (full, [])), True))
        self.assertEqual(_shown(evs), full, "一个字不少、次序不乱")
        self.assertEqual(res, (full, []))

    def test_code_block_example_streams_without_holding(self):
        chunks = ["示例：\n```\n", CALL, "\n```\n", "照着写就行。"]
        evs, res = _drive(tcx.guard(_stream(chunks, ("".join(chunks), [])), True))
        self.assertEqual([e["text"] for e in evs], chunks, "代码块里的示例照常逐块实时发，不扣")
        self.assertEqual(res, ("".join(chunks), []))

    def test_unknown_tool_is_released_verbatim(self):
        t = '<tool_call>{"name": "wipe_disk", "arguments": {}}</tool_call>'
        evs, res = _drive(tcx.guard(_stream([t], (t, [])), True))
        self.assertEqual(_shown(evs), t)
        self.assertEqual(res, (t, []))

    def test_thinking_passes_through_while_holding(self):
        chunks = ["<think>", "先想想", "</think>", CALL[:15], "<think>", "再想想", "</think>", CALL[15:]]
        evs, (text, calls) = _drive(tcx.guard(_stream(chunks, (CALL, [])), True))
        self.assertEqual(_shown(evs), "<think>先想想</think><think>再想想</think>", "思考照常实时显示")
        self.assertEqual((text, calls[0]["name"]), ("", "read_file"))

    def test_error_midway_releases_what_was_held(self):
        g = tcx.guard(_stream(["你好，", CALL[:30]], None, boom=RuntimeError("断线")), True)
        evs = []
        with self.assertRaises(RuntimeError):
            for e in g:
                evs.append(e)
        self.assertEqual(_shown(evs), "你好，" + CALL[:30], "出错时用户看到的与没有这层时一样")

    def test_structured_calls_win(self):
        real = [{"id": "c1", "name": "list_dir", "arguments": "{}"}]
        evs, res = _drive(tcx.guard(_stream([CALL], (CALL, real)), True))
        self.assertEqual(res, (CALL, real), "模型走了接口字段就只认字段")
        self.assertEqual(_shown(evs), CALL)

    def test_passthrough_without_tools(self):
        for allow, lane in ((False, False), (True, True)):
            tools.set_fast_lane(lane)
            evs, res = _drive(tcx.guard(_stream(["前面", CALL], ("前面" + CALL, [])), allow))
            self.assertEqual(_shown(evs), "前面" + CALL, "本轮不给工具 / 快通道：一个字节不碰")
            self.assertEqual(res, ("前面" + CALL, []))
        tools.set_fast_lane(False)

    def test_other_protocol_shapes(self):
        blocks_in = [{"type": "thinking", "thinking": "想", "signature": "sig"}, {"type": "text", "text": "先读。" + CALL}]
        _evs, (text, calls, blocks) = _drive(tcx.guard(_stream(["先读。", CALL], ("先读。" + CALL, [], blocks_in)), True, "anthropic"))
        self.assertEqual(text, "先读。")
        self.assertEqual([b["type"] for b in blocks], ["thinking", "text", "tool_use"])
        self.assertEqual(blocks[1]["text"], "先读。")
        self.assertEqual(blocks[2]["id"], calls[0]["id"])
        self.assertEqual(blocks[2]["input"], {"path": "示例水产区域档案.docx"})


class _Scripted:
    """扮演大模型：按剧本依次回话；记下每次收到的消息列。"""
    def __init__(self, script):
        self._script, self.seen = list(script), []

    def __call__(self, url, api_key, model, messages, allow_tools=True, temperature=None, _state=None, **_kw):
        self.seen.append(copy.deepcopy(messages))
        chunks = self._script.pop(0) if self._script else ["好了。"]

        def _gen():
            for c in chunks:
                yield {"type": "text", "text": c}
            return "".join(chunks), []

        return _gen()


class TestLoopExecutesIt(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_txtcall_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp, "OWLAGENT_APP_DATA": os.path.join(self.tmp, "app")})
        self._env.start()
        self._orig = agent._one_openai_call
        self._fs = tools._ALLOW_FS_READ
        tools.set_fs_read(True)  # 读文件这一轮真给了模型（与外部通道的主人一样）
        with open(os.path.join(self.tmp, "台账.txt"), "w", encoding="utf-8") as f:
            f.write("示例水产台账：鲈鱼 120 尾")
        path = os.path.join(self.tmp, "台账.txt").replace("\\", "/")
        self.leaked = '<tool_call>{"name": "read_file", "arguments": {"path": "%s"}}</tool_call>' % path

    def tearDown(self):
        agent._one_openai_call = self._orig
        tools.set_fs_read(self._fs)
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _chat(self, model):
        agent._one_openai_call = model
        events = list(agent.run_agent([{"type": "openai", "baseURL": "http://stub.invalid/v1", "apiKey": "k", "model": "m"}],
                                      [{"role": "user", "content": "需要台账"}]))
        return events, "".join(e.get("text", "") for e in events if e.get("type") == "text")

    def test_the_file_is_really_read(self):
        leaked = self.leaked
        model = _Scripted([["我先看一下台账。\n", leaked[:9], leaked[9:]], ["台账里有鲈鱼 120 尾。"]])
        events, shown = self._chat(model)
        self.assertNotIn("tool_call", shown, "调用原文不外露")
        self.assertIn("台账里有鲈鱼 120 尾。", shown)
        self.assertIn("read_file", [e.get("name") for e in events if e.get("type") == "tool"], "真的去读了")
        self.assertEqual(len(model.seen), 2)
        tail = model.seen[1][-2:]
        self.assertEqual(tail[0]["role"], "assistant")
        self.assertEqual(tail[0]["tool_calls"][0]["function"]["name"], "read_file")
        self.assertEqual(tail[1]["role"], "tool")
        self.assertIn("鲈鱼 120 尾", tail[1]["content"], "读到的内容回灌给了模型")

    def test_tool_not_given_this_round_is_refused_and_not_shown(self):
        tools.set_fs_read(False)  # 这一轮没给「读文件」（外部通道就是这样）：交给执行入口，拦下、如实回给模型，文件一个字不读
        model = _Scripted([[self.leaked], ["那份档案我这边读不到原文，先按刚才整理的内容给你台账。"]])
        events, shown = self._chat(model)
        self.assertNotIn("tool_call", shown, "调用原文不外露")
        self.assertIn("先按刚才整理的内容给你台账", shown, "模型拿到「用不了」后改用人话回答")
        tail = model.seen[1][-1]
        self.assertEqual(tail["role"], "tool")
        self.assertIn("未开启或未授权", tail["content"], "执行入口拦下并如实回给模型")
        self.assertNotIn("鲈鱼", tail["content"], "文件内容一个字都没读出来")

    def test_tool_switched_off_for_this_role_is_refused(self):
        tools.set_fs_read(True)
        with mock.patch.object(tools, "_DISABLED_TOOLS", {"read_file"}):  # 本角色在插件页关掉了读文件
            model = _Scripted([[self.leaked], ["读文件这项能力关着，我换个办法。"]])
            _events, shown = self._chat(model)
        self.assertNotIn("tool_call", shown)
        self.assertIn("已被关闭", model.seen[1][-1]["content"])
        self.assertNotIn("鲈鱼", model.seen[1][-1]["content"])


PROVIDERS = [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}]


class TestFastLaneEscalates(unittest.TestCase):
    def tearDown(self):
        tools.set_fast_lane(False)

    def _run(self, answers):
        events, runs = [], []

        def fake_run_agent(providers, messages, caller_system, memory, skills):
            runs.append({"lane": tools.is_fast_lane(), "tools": len(tools.tool_specs_openai())})
            for c in answers.pop(0) if answers else [""]:
                yield {"type": "text", "text": c}

        req = {"messages": [{"role": "user", "content": "需要台账"}], "providers": PROVIDERS, "fastLane": True}
        with mock.patch.object(cli_chat, "_emit", lambda ev: events.append(ev)), \
             mock.patch.object(cli_chat, "_cli_run_agent", side_effect=fake_run_agent), \
             mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
             mock.patch("owlagent_engine.cli.run_agent", side_effect=fake_run_agent):
            cli_chat.run_chat_payload(req)
        return events, runs

    @staticmethod
    def _text(evs):
        return "".join(e.get("text", "") for e in evs if e.get("type") == "delta")

    def test_leaked_call_escalates_and_is_never_shown(self):
        events, runs = self._run([["好的，", CALL[:12], CALL[12:]], ["台账已整理好。"]])
        types = [e.get("type") for e in events]
        self.assertIn("turn_reset", types)
        cut = types.index("turn_reset")
        self.assertNotIn("tool_call", self._text(events[:cut]), "升级前也不先把调用原文发出去")
        self.assertEqual(len(runs), 2)
        self.assertEqual(runs[0]["tools"], 0)
        self.assertIs(runs[1]["lane"], False, "重跑用完整功能")
        self.assertGreater(runs[1]["tools"], 0)
        self.assertEqual(self._text(events[cut:]), "台账已整理好。")

    def test_normal_answers_and_examples_do_not_escalate(self):
        for ans in (["你好呀，有什么要帮忙的？"], ["调用长这样：\n```\n", CALL, "\n```\n照着写就行。"]):
            with self.subTest(ans=ans[0][:6]):
                events, runs = self._run([ans])
                self.assertEqual(len(runs), 1)
                self.assertNotIn("turn_reset", [e.get("type") for e in events])
                self.assertEqual(self._text(events), "".join(ans), "一个字不少")


if __name__ == "__main__":
    unittest.main()
