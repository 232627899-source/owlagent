# -*- coding: utf-8 -*-
"""工具耗时账（2026-09-25·自检 F-22「每轮哪个工具最慢」）引擎侧门禁。

run_tool 是全部工具执行的唯一入口；这里钉死：
  ① 每次执行记一笔：名字、毫秒（真实耗时）、成没成——执行抛错、被拒、硬失败回执都算没成；
  ② 随下一条 usage 记账事件带出、带出即清（后端按轮累加、会话日志里看得见）；没跑工具时事件里没有这个键；
  ③ 轮间集中清：上一轮没来得及带走的绝不算进下一轮；记账出错绝不连累工具本身；
  ④ 工具并行跑时记与取同一把锁：取走与清空之间记下的那笔绝不丢；
  ⑤ 一轮最后几件工具之后没再调模型（问澄清 / 被按停）：对话入口收尾补带一条 tools_only，绝不丢。
"""
import threading
import time
import unittest

from owlagent_engine import tools  # 先进 tools（避免先导子模块的循环导入）
from owlagent_engine import agentusage as AU
from owlagent_engine import roundreset
from owlagent_engine import digest


def _stub(fn):
    return {"description": "工具耗时门禁测试桩", "parameters": {"type": "object", "properties": {}},
            "execute": fn, "danger": "low", "terminal": False}


class ToolTimingTest(unittest.TestCase):
    def setUp(self):
        AU.drain_tools()
        digest.take_fallback_note()
        self._saved = dict(tools.TOOLS)
        tools._FAIL_STREAK.clear()

    def tearDown(self):
        tools.TOOLS.clear()
        tools.TOOLS.update(self._saved)
        tools._FAIL_STREAK.clear()
        AU.drain_tools()
        digest.take_fallback_note()

    def test_1_每次执行记一笔真实耗时(self):
        tools.TOOLS["_t_slow"] = _stub(lambda a: (time.sleep(0.06), "做完了")[1])
        out, _side = tools.run_tool("_t_slow", {})
        self.assertEqual(out, "做完了", "计时不改工具的回执")
        got = AU.drain_tools()
        self.assertEqual(len(got), 1)
        self.assertEqual(got[0]["name"], "_t_slow")
        self.assertTrue(got[0]["ok"])
        self.assertGreaterEqual(got[0]["ms"], 50, "记的是真实耗时")

    def test_2_抛错_被拒_硬失败回执都算没成(self):
        def boom(a):
            raise RuntimeError("接口挂了")

        tools.TOOLS["_t_boom"] = _stub(boom)
        tools.TOOLS["_t_fail"] = _stub(lambda a: "工具执行出错：磁盘满了")
        tools.run_tool("_t_boom", {})
        tools.run_tool("_t_fail", {})
        tools.run_tool("不存在的工具", {})
        got = {x["name"]: x["ok"] for x in AU.drain_tools()}
        self.assertEqual(got, {"_t_boom": False, "_t_fail": False, "不存在的工具": False})

    def test_3_随记账事件带出_带出即清(self):
        tools.TOOLS["_t_quick"] = _stub(lambda a: "好")
        tools.run_tool("_t_quick", {})
        ev = AU.event("m", "openai", {}, None)
        self.assertEqual([x["name"] for x in ev.get("tools", [])], ["_t_quick"])
        ev2 = AU.event("m", "openai", {}, None)
        self.assertNotIn("tools", ev2, "带出即清；没跑工具时事件里没有这个键")

    def test_4_轮间清空_记账出错不连累工具(self):
        tools.TOOLS["_t_quick"] = _stub(lambda a: "好")
        tools.run_tool("_t_quick", {})
        roundreset.reset_round_state()
        self.assertEqual(AU.drain_tools(), [], "上一轮没带走的绝不算进下一轮")
        orig = AU.note_tool
        try:
            AU.note_tool = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("记账坏了"))
            out, _ = tools.run_tool("_t_quick", {})
            self.assertEqual(out, "好", "记账出错绝不连累工具本身")
        finally:
            AU.note_tool = orig

    def test_5_封顶防撑大(self):
        for i in range(AU._TOOL_TIMES_CAP + 5):
            AU.note_tool("t%d" % i, 1, True)
        self.assertEqual(len(AU.drain_tools()), AU._TOOL_TIMES_CAP)

    def test_6_并行记账_取走与清空之间记下的那笔不丢(self):
        entered = threading.Event()

        class _SlowClear(list):  # 把「取走」与「清空」之间的窗口撑开，另一个工具正好在这时记账
            def clear(self):
                entered.set()
                time.sleep(0.05)
                super().clear()

        orig = AU._TOOL_TIMES
        AU._TOOL_TIMES = _SlowClear([{"name": "a", "ms": 1, "ok": True}])
        try:
            got = {}
            th = threading.Thread(target=lambda: got.setdefault("first", AU.drain_tools()))
            th.start()
            self.assertTrue(entered.wait(2))
            AU.note_tool("b", 2, True)
            th.join(2)
            names = sorted(x["name"] for x in got["first"] + AU.drain_tools())
            self.assertEqual(names, ["a", "b"], "并行工具的记账一笔不丢")
        finally:
            AU._TOOL_TIMES = orig

    def test_7_收尾补带_最后几件工具之后没再调模型也不丢(self):
        from unittest import mock

        from owlagent_engine import cli_chat

        tools.TOOLS["_t_quick"] = _stub(lambda a: "好")

        def tail_round(providers, messages, caller_system, memory, skills):
            yield AU.event("m", "openai", {}, None)  # 一次模型调用
            tools.run_tool("_t_quick", {})  # 然后跑了个工具——之后没再调模型（问了澄清问题 / 被按停）
            yield {"type": "text", "text": "想先问一句"}

        def clean_round(providers, messages, caller_system, memory, skills):
            tools.run_tool("_t_quick", {})
            yield AU.event("m", "openai", {}, None)  # 工具之后又调了模型：耗时随这条带走
            yield {"type": "text", "text": "好了"}

        req = {"messages": [{"role": "user", "content": "帮我整理一下这份资料"}],
               "providers": [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}]}
        for fake, want_tail in ((tail_round, True), (clean_round, False)):
            events = []
            with mock.patch.object(cli_chat, "_emit", lambda ev: events.append(ev)), \
                 mock.patch.object(cli_chat, "_cli_run_agent", side_effect=fake), \
                 mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
                 mock.patch("owlagent_engine.cli.run_agent", side_effect=fake):
                cli_chat.run_chat_payload(req)
            usage = [e for e in events if e.get("type") == "usage"]
            tail = [e for e in usage if e.get("tools_only")]
            if want_tail:
                self.assertEqual(len(tail), 1, "收尾补带且只补一条：%s" % usage)
                self.assertEqual([x["name"] for x in tail[0]["tools"]], ["_t_quick"])
                self.assertNotIn("model", tail[0], "补带的那条不冒充模型调用")
            else:
                self.assertEqual(tail, [], "已随模型调用那条带走，不再补带")
                self.assertEqual([x["name"] for x in usage[0]["tools"]], ["_t_quick"])


if __name__ == "__main__":
    unittest.main()
