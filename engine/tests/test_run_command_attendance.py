# -*- coding: utf-8 -*-
"""门禁：篇18 §7.2「终端跑命令·无人在场更严」——把"危险但合法、本需当场确认"的命令，
在**无人值守会话**（定时任务 / 外部通道没人盯着）里**直接拒**，不再挂一张永远等不到人来点的确认卡。

为什么非钉不可：§7.2 早写明"dangerous＝交互先确认、无人值守默认拒"，但此前只有"交互先确认"半边落地，
"无人值守默认拒"那半只写在注释里、没有任何调用方执行——等于纸面规则。这张门禁把它焊死，并与
"操作电脑·无人更严"共用同一条裁断（csafety.resolve_attendance），证明两条危险能力线口径一致、规则只一处。

钉死：① 无人＋危险 → 直接拒（人话理由含「无人」、绝不偷跑、绝不发确认卡）；② 无人＋只读 → 照常自动跑
（§7.2 只管危险那类、只读无副作用不受影响）；③ 灾难级优先（无人时也先按灾难拒、话术是灾难不是无人）；
④ 有人在场（缺省）→ 照旧发确认卡，证明只是无人才更严、默认体验零变化；⑤ 即便后端误带 confirmed_shell，
无人时危险命令仍拒（fail-safe 偏拒、堵住"伪确认"后门）；⑤b 反向哨兵：有人＋已确认照旧执行（确认闭环没被误伤）；
⑥ 开关可逆：无人拒 → 切回有人 → 同条命令又回到确认卡；⑦ 在场状态拿不准（None）也按无人从严。

直接打 tools.tool_run_command（gating 在派发层、不在此函数；本测试只验"动不动手"的裁断）。真执行那步用桩替掉、
零子进程零副作用（真起子进程的端到端在 test_agent_coding_loop.py 验）。每例存/还原 _ATTENDED 与 _CONFIRMED_SHELL，
绝不把会话状态串给别的用例。"""
import unittest

from owlagent_engine import tools


class TestRunCommandAttendance(unittest.TestCase):
    DANGER = "rm somefile.txt"      # 危险但合法（需确认）
    READONLY = "whoami"             # 只读安全（自动跑）
    CATASTROPHIC = "rm -rf /"       # 灾难级（任何模式都拒）

    def setUp(self):
        self._att = tools._ATTENDED
        self._cs = tools._CONFIRMED_SHELL
        self._real_run = tools._run_shell
        self._plan = list(tools._CODING_PLAN)   # 先快照再清：本类有用例要造计划，绝不把残留漏给别的用例
        tools._CODING_PLAN.clear()  # 编程计划残留会触发「编程中免确认」直通（2026-07-31），本类专验在场/无人值守确认裁断、必须从空计划起
        # 桩替真执行：到达执行点就回一个可辨认的哨兵串，绝不真起子进程（只验控制流走到哪一支）。
        tools._run_shell = lambda cmd, args: "RAN::" + cmd
        tools.set_confirmed_shell(None)
        tools.set_attended(True)

    def tearDown(self):
        tools._run_shell = self._real_run
        tools.set_confirmed_shell(self._cs)
        tools.set_attended(self._att)
        tools._CODING_PLAN[:] = self._plan      # 就地还原（跨模块别名只能就地改，绝不重新赋值）

    def _ran(self, r):
        return isinstance(r, str) and r.startswith("RAN::")

    # ① 无人 + 危险 → 直接拒：纯文字拒绝、含「无人」、不是确认卡、绝不偷跑
    def test_unattended_mutating_command_rejected(self):
        tools.set_attended(False)
        r = tools.tool_run_command({"command": self.DANGER})
        self.assertIsInstance(r, str)            # 纯文字拒绝，不是带 side.confirm 的 dict
        self.assertNotIsInstance(r, dict)
        self.assertIn("无人", r)
        self.assertFalse(self._ran(r))           # 没到执行点

    # ② 无人 + 只读 → 照常自动跑（只读无副作用，§7.2 不管它）
    def test_unattended_readonly_still_runs(self):
        tools.set_attended(False)
        r = tools.tool_run_command({"command": self.READONLY})
        self.assertTrue(self._ran(r))

    # ③ 灾难级优先：无人时也先按灾难拒，话术是灾难不是无人，且绝不执行
    def test_catastrophic_takes_precedence_when_unattended(self):
        tools.set_attended(False)
        r = tools.tool_run_command({"command": self.CATASTROPHIC})
        self.assertIsInstance(r, str)
        self.assertFalse(self._ran(r))
        self.assertIn("灾难", r)
        self.assertNotIn("无人", r)              # 走的是灾难分支、不是无人分支

    # ④ 有人在场（缺省）→ 照旧发确认卡：证明只是无人才更严、默认体验零变化
    def test_attended_default_still_shows_confirm_card(self):
        # setUp 已 set_attended(True)
        r = tools.tool_run_command({"command": self.DANGER})
        self.assertIsInstance(r, dict)
        self.assertEqual(r.get("side", {}).get("confirm", {}).get("kind"), "run_command")
        self.assertEqual(r["side"]["confirm"]["command"], self.DANGER)

    # ⑤ fail-safe 偏拒：无人时即便后端误带了 confirmed_shell，危险命令仍拒（堵"伪确认"后门）
    def test_unattended_confirmed_shell_still_rejected(self):
        tools.set_attended(False)
        tools.set_confirmed_shell(self.DANGER)   # 模拟后端误把无人会话也标了"已确认"
        r = tools.tool_run_command({"command": self.DANGER})
        self.assertIsInstance(r, str)
        self.assertIn("无人", r)
        self.assertFalse(self._ran(r))           # 绝不因"已确认"就放行

    # ⑤b 反向哨兵：有人在场 + confirmed_shell 命中 → 照旧执行（确认闭环没被误伤）
    def test_attended_confirmed_shell_runs(self):
        tools.set_attended(True)
        tools.set_confirmed_shell(self.DANGER)
        r = tools.tool_run_command({"command": self.DANGER})
        self.assertTrue(self._ran(r))

    # ⑥ 开关可逆：无人拒 → 切回有人 → 同条命令又回到确认卡
    def test_toggle_back_to_attended_restores_card(self):
        tools.set_attended(False)
        r1 = tools.tool_run_command({"command": self.DANGER})
        self.assertIsInstance(r1, str)           # 无人：拒
        self.assertIn("无人", r1)
        tools.set_attended(True)
        r2 = tools.tool_run_command({"command": self.DANGER})
        self.assertIsInstance(r2, dict)          # 有人：确认卡
        self.assertIn("confirm", r2.get("side", {}))

    # ⑦ 在场状态拿不准（None）也按无人从严（fail-safe；set_attended 把 None 收敛成 False）
    def test_unknown_attendance_treated_as_unattended(self):
        tools.set_attended(None)                 # bool(None)=False → 无人
        r = tools.tool_run_command({"command": self.DANGER})
        self.assertIsInstance(r, str)
        self.assertIn("无人", r)
        self.assertFalse(self._ran(r))

    # ⑧ ★T109：盘上残留的编程计划**绝不能**把这道闸绕过去（判定已上提到「编程计划直通」之前）
    def test_unattended_coding_plan_does_not_bypass(self):
        # coding_plan.json 是落盘持久化的、每轮都会被读回内存——受管根里躺着一份带 doing 步的旧计划，
        # 就足以让「编程中免确认」直通在无人值守会话里生效。这一例钉死：无人在场时先拒，计划挡不住它。
        tools._CODING_PLAN.append({"text": "改代码", "status": "doing"})
        tools.set_attended(False)
        r = tools.tool_run_command({"command": self.DANGER})
        self.assertIsInstance(r, str)
        self.assertNotIsInstance(r, dict)
        self.assertIn("无人", r)
        self.assertFalse(self._ran(r), "无人值守会话里，编程计划直通绝不能把危险命令放出去")
        self.assertEqual(len(tools._CODING_PLAN), 1, "本路径不改动计划——测试无需 clear 计划来绕行")

    # ⑨ 反向哨兵：有人在场 + 编程计划 → 编程免确认直通**逐字节不变**（用户 2026-07-31 明令的体验不许被这次改动碰掉）
    def test_attended_coding_plan_still_runs_directly(self):
        tools._CODING_PLAN.append({"text": "改代码", "status": "doing"})
        tools.set_attended(True)
        r = tools.tool_run_command({"command": self.DANGER})
        self.assertTrue(self._ran(r), "有人在场时编程中的危险但合法命令照旧直跑、不弹确认")


if __name__ == "__main__":
    unittest.main()
