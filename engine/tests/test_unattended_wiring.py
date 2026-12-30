# -*- coding: utf-8 -*-
"""门禁：★T109 篇18 §7.2「无人在场更严」**这条线真的接上了电源**（2026-09-05）。

为什么非钉不可：csafety.resolve_attendance / cplan / cmdtools / 浏览器后果闸四处早就写好了
「无人会场直接拒」，后端 jobs/executor.ts 与 channels/gateway-reply.ts 的负载也早就带着 unattended:true——
唯独引擎侧从没有人调过 tools.set_attended，于是 tools._ATTENDED 恒为缺省 True，整条防线在真机上是**死代码**。
本门禁把「负载 → 开关 → 真闸」三段一次性钉死：光设了个变量不算接上，必须一路打到工具的拒绝话术上。

同时钉死**两条不许被误伤的线**（铁律 0：新增防线绝不许弱化既有能力）：
  · 网页对话（不传 unattended）＝有人在场，确认卡照发、体验逐字节不变；
  · 面板手动点跑 RPA（后端不带 unattended）＝有人在场，与今天一字不差。

离线、确定、零网络：真驱动 cli.cmd_chat / cli.cmd_rpa，run_agent 换假桩、_run_shell 换哨兵，
绝不连模型、绝不起子进程。全程快照 / 还原 tools 模块级全局，绝不污染其它用例。
"""
import argparse
import contextlib
import inspect
import io
import json
import os
import sys
import tempfile
import unittest

from owlagent_engine import cli, tools
from owlagent_engine import agent as _agent_mod
from owlagent_engine.rpa import store as rpa_store
from tests.fixtures.rpa_cli_state import isolated_rpa_cli
from tests.test_000_suite_guard import fresh_plan_state  # noqa: E402


# 占位 provider：run_agent 被假桩拦下，这个地址永远不会被真的连接。
_DUMMY_PROVIDERS = [{"type": "openai", "baseURL": "http://127.0.0.1:1", "apiKey": "x", "model": "m"}]

DANGER = "rm somefile.txt"          # 危险但合法＝本需当场确认的那一类（§7.2 只管这类）


def _drive_chat(extra, probe=None):
    """真跑 cli.cmd_chat（run_agent 换假桩）：在假桩被调那一刻快照在场档，并可顺手做一次真闸探针。"""
    snap = {}

    def fake_run_agent(providers, messages, system, memory, skills):
        # 此刻 run_chat_payload 已把 payload 全部应用到 tools 模块开关——快照之，随即返回空事件流（绝不连模型）。
        snap["attended"] = tools._ATTENDED
        snap["unattended"] = tools._UNATTENDED
        snap["allow_shell"] = tools._ALLOW_SHELL
        if probe is not None:
            snap["probe"] = probe()
        return iter(())

    req = {"providers": _DUMMY_PROVIDERS, "messages": [{"role": "user", "content": "你好"}]}
    req.update(extra)
    orig, old_stdin = cli.run_agent, sys.stdin
    cli.run_agent = fake_run_agent
    sys.stdin = io.StringIO(json.dumps(req))
    try:
        with isolated_rpa_cli(), contextlib.redirect_stdout(io.StringIO()):
            cli.cmd_chat(argparse.Namespace())
    finally:
        cli.run_agent = orig
        sys.stdin = old_stdin
    return snap


class TestChatAttendanceWiring(unittest.TestCase):
    """对话入口（run_chat_payload）：payload.unattended → tools._ATTENDED 的接线。"""

    def setUp(self):
        self._snap = (tools._ATTENDED, tools._UNATTENDED, tools._ALLOW_SHELL,
                      tools._CONFIRMED_SHELL, tools._run_shell)
        self._plan = list(tools._CODING_PLAN)
        tools._CODING_PLAN.clear()          # 编程计划残留会走「编程中免确认」直通，本类验的是在场裁断
        self._agent_unattended = _agent_mod._UNATTENDED
        tools.set_attended(True)
        tools.set_confirmed_shell(None)
        # 桩替真执行：到达执行点就回一个可辨认的哨兵串，绝不真起子进程。
        tools._run_shell = lambda cmd, args: "RAN::" + cmd

    def tearDown(self):
        tools.set_attended(self._snap[0])
        tools.set_unattended(self._snap[1])
        _agent_mod.set_unattended(self._agent_unattended)  # agent 侧的无人值守档也复原（payload.unattended 同时打到两处）
        tools.set_shell(self._snap[2])
        tools.set_confirmed_shell(self._snap[3])
        tools._run_shell = self._snap[4]
        tools._CODING_PLAN[:] = self._plan
        tools.set_scheduling(False)          # cmd_chat 顺带动过的非安全全局也复位到安全基线
        tools.set_skill_creation(False)

    # ① 无人值守负载（定时任务 / 外部通道的口径）→ 在场档必须真的翻成 False
    def test_unattended_payload_sets_not_attended(self):
        snap = _drive_chat({"unattended": True})
        self.assertIs(snap["attended"], False, "带 unattended:true 的负载必须让 tools._ATTENDED 变 False（否则整条防线仍是死代码）")

    # ② 网页对话口径（压根不传 unattended）→ 有人在场（零回归哨兵）
    def test_missing_unattended_stays_attended(self):
        snap = _drive_chat({})
        self.assertIs(snap["attended"], True, "网页对话不传 unattended＝有人在场，今天的体验一个字都不许变")

    # ③ 显式 false 也要对（别把「有没有这个键」当成判据）
    def test_explicit_false_stays_attended(self):
        snap = _drive_chat({"unattended": False})
        self.assertIs(snap["attended"], True)

    # ④ 跨轮不串：常驻工作进程按用户复用，上一轮的无人档绝不能漏给下一轮的真人
    def test_attendance_does_not_leak_across_rounds(self):
        first = _drive_chat({"unattended": True})
        self.assertIs(first["attended"], False)
        second = _drive_chat({})
        self.assertIs(second["attended"], True, "上一轮是定时任务、这一轮是网页对话——在场档必须逐轮无条件重设")

    # ⑤ 反向哨兵：绝不因为「反正 attended 会拦」就顺手放开无人值守的高危授权位
    def test_unattended_payload_does_not_open_shell(self):
        snap = _drive_chat({"unattended": True})
        self.assertIs(snap["allow_shell"], False, "无人值守负载不带 allow_shell＝跑命令本就不暴露（安全能力同样不许弱化）")

    # ⑥ 一路打到真闸：光设了个变量不算接上——同一时刻调 run_command，必须拿到无人值守的拒绝话术
    def test_wiring_reaches_the_real_gate(self):
        snap = _drive_chat({"unattended": True},
                           probe=lambda: tools.tool_run_command({"command": DANGER}))
        r = snap["probe"]
        self.assertIsInstance(r, str, "无人值守下危险命令＝纯文字拒绝，绝不是带 side.confirm 的确认卡")
        self.assertIn("无人", r)
        self.assertFalse(r.startswith("RAN::"), "绝不偷跑")

    # ⑥b 反向哨兵：有人在场的同一条命令照旧发确认卡（证明是「无人」这一条在起拦、别的没误伤）
    def test_attended_still_gets_confirm_card(self):
        snap = _drive_chat({}, probe=lambda: tools.tool_run_command({"command": DANGER}))
        r = snap["probe"]
        self.assertIsInstance(r, dict)
        self.assertEqual(r.get("side", {}).get("confirm", {}).get("kind"), "run_command")


def _mk_shell_flow(root):
    """造一条只有一步 shell.exec 的流程——危险但合法，正是 §7.2 管的那一类。"""
    st = rpa_store.FlowStore(root)
    return st.create({
        "name": "在场档门禁流程",   # 流程名刻意不含「无人」二字：本类断言按事件文本找关键词，名字撞词会造假绿/假红
        "steps": [{"id": "s1", "kind": "shell.exec", "params": {"command": DANGER},
                   "success_check": {"not_empty": True}}],
        "variables": {},
    })


def _drive_rpa(extra_payload):
    """真跑 cli.cmd_rpa 的 run 子命令（真 run_tool、_run_shell 换哨兵），收回事件流里的步骤回执。"""
    events = []
    with tempfile.TemporaryDirectory() as td:
        flow = _mk_shell_flow(td)
        req = {"id": flow["id"]}
        req.update(extra_payload)
        old_stdin, old_env = sys.stdin, os.environ.get("OWLAGENT_APP_DATA")
        os.environ["OWLAGENT_APP_DATA"] = td
        sys.stdin = io.StringIO(json.dumps(req))
        buf = io.StringIO()
        try:
            with isolated_rpa_cli(), contextlib.redirect_stdout(buf):
                ns = cli.build_parser().parse_args(["rpa", "run"])
                ns.func(ns)                  # cmd_rpa 是 build_parser 内的闭包，经 set_defaults(func=…) 挂在解析结果上
        finally:
            sys.stdin = old_stdin
            if old_env is None:
                os.environ.pop("OWLAGENT_APP_DATA", None)
            else:
                os.environ["OWLAGENT_APP_DATA"] = old_env
        for line in buf.getvalue().splitlines():
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                events.append(json.loads(line))
            except ValueError:
                pass
    return events


def _step_text(events):
    """把事件流里跟这一步有关的文字全拼起来（各版本事件字段名不同，一律兜住、只看有没有那句话）。"""
    return "\n".join(json.dumps(e, ensure_ascii=False) for e in events)


class TestRpaRunAttendanceWiring(unittest.TestCase):
    """RPA 回放入口（cli_parser run 子命令）：链式 / 显式无人值守 → 危险 shell 诚实拒绝，不再挂假成功的确认卡。"""

    def setUp(self):
        fresh_plan_state(self)  # 挂着没做完的计划＝跑命令免确认直通；本组验的正是确认卡，从空计划起
        self._snap = (tools._ATTENDED, tools._UNATTENDED, tools._ALLOW_SHELL, tools._run_shell)
        self._ran = []
        tools._run_shell = lambda cmd, args: (self._ran.append(cmd), "RAN::" + cmd)[1]

    def tearDown(self):
        tools.set_attended(self._snap[0])
        tools.set_unattended(self._snap[1])
        tools.set_shell(self._snap[2])
        tools._run_shell = self._snap[3]

    # ⑦⑧⑨ 无人值守回放：诚实拒绝 + 命令绝不真跑 + 绝不再挂一张没人点的确认卡
    def test_unattended_replay_refuses_dangerous_shell(self):
        text = _step_text(_drive_rpa({"unattended": True, "allow_shell": True}))
        self.assertIn("无人", text, "无人值守回放遇到危险但合法的命令，应当场说清「没人能确认」而不是挂着")
        self.assertEqual(self._ran, [], "命令绝不真跑")
        self.assertNotIn("确认请点下方", text,
                         "悬挂确认 0 次——那张卡在回放里没人会点，还会被 success_check.not_empty 误判成「成功」（假成功）")

    # ⑩ 零回归哨兵：面板手动点跑（后端不带 unattended）＝有人在场，与今天逐字节一致
    def test_manual_replay_still_gets_confirm_card(self):
        text = _step_text(_drive_rpa({"allow_shell": True}))
        self.assertIn("要你确认后才执行", text, "手动点跑＝有人在场，照旧走确认卡这一支（今天的行为一个字不许变）")
        self.assertNotIn("无人", text, "有人在场绝不该走到无人分支")
        self.assertEqual(self._ran, [], "确认卡这一支本就不执行命令")


class TestSourceGuards(unittest.TestCase):
    """源码守卫：接线是「改 A 漏 B」的重灾区，四条锚点各自钉死一处，防日后被顺手改回去。"""

    def _src(self, mod):
        return inspect.getsource(mod)

    def test_chat_entry_wired(self):
        from owlagent_engine import cli_chat as _cc
        self.assertIn('set_attended(not bool(req.get("unattended", False)))', self._src(_cc),
                      "对话入口必须按 payload 无条件重设在场档（写成 if 包裹会让上一轮的值串到下一轮）")

    def test_round_reset_registered(self):
        from owlagent_engine import roundreset as _rr
        src = self._src(_rr)
        self.assertRegex(src, r"_t\._ATTENDED\s*=\s*True",
                         "在场档是随负载逐轮变化的模块级全局，必须登记进逐轮重置族（常驻进程按用户复用）")
        self.assertRegex(src, r"_t\._UNATTENDED\s*=\s*False")

    def test_rpa_both_subcommands_wired(self):
        from owlagent_engine import cli_parser as _cp
        self.assertGreaterEqual(self._src(_cp).count("set_attended("), 2,
                                "RPA 的 run 与 run-step 两个子命令都要接线（改一处漏一处＝防线半通）")

    def test_attendance_check_precedes_coding_plan_passthrough(self):
        from owlagent_engine import cmdtools as _ct
        src = self._src(_ct.tool_run_command)
        i_att = src.index("resolve_attendance")
        i_plan = src.index("_t._CODING_PLAN and any(")
        self.assertLess(i_att, i_plan,
                        "在场判定必须在「编程计划直通」之前——编程计划是落盘持久化的，"
                        "盘上残留的旧计划绝不能把这道闸整个绕过去")


if __name__ == "__main__":
    unittest.main()
