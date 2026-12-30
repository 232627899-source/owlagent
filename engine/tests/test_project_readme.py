# -*- coding: utf-8 -*-
"""项目说明.md（用户亲手写的项目级长期约定）：工作区根在就每轮开场自动注入一次。
离线：临时目录造假工作区，不碰真实环境。"""
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import tools


class TestProjectReadmeBrief(unittest.TestCase):
    def setUp(self):
        # 全套件同进程跑：项目根认定吃 _FILES_CHANGED_TURN/_EXPLORE_HINTS 全局——每条用例前清干净、跑完恢复，互不污染。
        self._old_turn = list(tools._FILES_CHANGED_TURN)
        self._old_hints = list(tools._EXPLORE_HINTS)
        tools._FILES_CHANGED_TURN.clear()
        tools._EXPLORE_HINTS.clear()

    def tearDown(self):
        tools._FILES_CHANGED_TURN[:] = self._old_turn
        tools._EXPLORE_HINTS[:] = self._old_hints

    def test_absent_returns_empty(self):
        with tempfile.TemporaryDirectory() as td:
            with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}):
                self.assertEqual(tools._project_readme_brief(), "")

    def test_present_returns_content(self):
        with tempfile.TemporaryDirectory() as td:
            Path(td, "项目说明.md").write_text("# 项目约定\n报价一律按含税口径。", encoding="utf-8")
            with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}):
                brief = tools._project_readme_brief()
            self.assertIn("项目说明", brief)
            self.assertIn("报价一律按含税口径", brief)
            self.assertIn("务必逐条遵守", brief)

    def test_gbk_readable(self):
        """GBK 老编码的项目说明也读得出（不乱码、不丢）。"""
        with tempfile.TemporaryDirectory() as td:
            Path(td, "项目说明.md").write_bytes("项目规矩：先报价再排产".encode("gbk"))
            with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}):
                brief = tools._project_readme_brief()
            self.assertIn("先报价再排产", brief)

    def test_no_workspace_returns_empty(self):
        with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": ""}):
            self.assertEqual(tools._project_readme_brief(), "")

    def test_project_root_also_checked(self):
        """编程项目根的「项目说明.md」同样认（跨对话共享项目文件夹时，任何对话在这项目里都看得到）。"""
        import tempfile
        from pathlib import Path
        old_turn = list(tools._FILES_CHANGED_TURN)
        old_hints = list(tools._EXPLORE_HINTS)
        try:
            tools._FILES_CHANGED_TURN.clear()  # 全套件同进程跑：清掉其它用例残留，项目根只认本条改动
            tools._EXPLORE_HINTS.clear()
            with tempfile.TemporaryDirectory() as td:
                proj = Path(td) / "myproj"
                proj.mkdir()
                (proj / "项目说明.md").write_text("项目规矩：接口返回统一带 traceId。", encoding="utf-8")
                # 项目根认定信号：本轮改过这个项目里的文件
                tools._FILES_CHANGED_TURN.append({"path": str(proj / "app.py"), "op": "edit", "at": 0})
                with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": ""}):
                    brief = tools._project_readme_brief()
                self.assertIn("接口返回统一带 traceId", brief, "项目根目录的项目说明必须找得到")
        finally:
            tools._FILES_CHANGED_TURN[:] = old_turn
            tools._EXPLORE_HINTS[:] = old_hints

    def test_workspace_priority_over_project_root(self):
        """对话工作区有项目说明时优先用工位区那份（本项目专属约定盖过代码项目通用约定）。"""
        import tempfile
        from pathlib import Path
        old_turn = list(tools._FILES_CHANGED_TURN)
        old_hints = list(tools._EXPLORE_HINTS)
        try:
            tools._FILES_CHANGED_TURN.clear()
            tools._EXPLORE_HINTS.clear()
            with tempfile.TemporaryDirectory() as td:
                proj = Path(td) / "myproj"
                proj.mkdir()
                (proj / "项目说明.md").write_text("代码项目的通用约定", encoding="utf-8")
                ws = Path(td) / "ws"
                ws.mkdir()
                (ws / "项目说明.md").write_text("本对话工作区的专属约定", encoding="utf-8")
                tools._FILES_CHANGED_TURN.append({"path": str(proj / "app.py"), "op": "edit", "at": 0})
                with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": str(ws)}):
                    brief = tools._project_readme_brief()
                self.assertIn("专属约定", brief)
                self.assertNotIn("通用约定", brief)
        finally:
            tools._FILES_CHANGED_TURN[:] = old_turn
            tools._EXPLORE_HINTS[:] = old_hints


class TestProjectReadmeInjection(unittest.TestCase):
    """注入：本进程首个工具回执附一次项目说明，之后不再重复占上下文。"""

    def setUp(self):
        self._old = tools._README_INJECTED["done"]
        tools._README_INJECTED["done"] = False

    def tearDown(self):
        tools._README_INJECTED["done"] = self._old

    def test_injected_once_on_first_tool_receipt(self):
        with tempfile.TemporaryDirectory() as td:
            Path(td, "项目说明.md").write_text("项目规矩：文档用公司模板。", encoding="utf-8")
            with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}):
                out1, _ = tools.run_tool("clarify", {"question": "确认一下口径"})
                out2, _ = tools.run_tool("clarify", {"question": "再问一句"})
            self.assertIn("项目说明", out1, "首个工具回执必须附上项目说明（用户立的规矩每轮都要照做）")
            self.assertIn("文档用公司模板", out1)
            self.assertNotIn("项目说明", out2, "每进程只注入一次，不重复占上下文")

    def test_no_file_no_injection(self):
        with tempfile.TemporaryDirectory() as td:
            with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}):
                out, _ = tools.run_tool("clarify", {"question": "确认一下"})
            self.assertNotIn("项目说明", out)

    def test_system_level_injection_marks_done_no_double(self):
        """cli 系统级注过（_README_INJECTED 已置位）→ 工具回执通道绝不重复注入同一内容（一轮绝不注两遍）。"""
        with tempfile.TemporaryDirectory() as td:
            Path(td, "项目说明.md").write_text("项目规矩：报价含税。", encoding="utf-8")
            with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}):
                self.assertTrue(tools._project_readme_brief())
                tools._README_INJECTED["done"] = True  # 模拟 cli 已把项目说明并进系统提示
                out, _ = tools.run_tool("clarify", {"question": "确认一下"})
            self.assertNotIn("项目说明", out, "系统级已注，回执通道必须闭嘴（绝不一轮注两遍）")

    def test_cli_wires_system_level_injection(self):
        """源门禁：cli 主路必须把项目说明并进系统提示（纯问答·不调用工具的轮次也生效）——谁拆了这条线，纯问答轮就会偷偷不守项目规矩。"""
        import inspect
        from owlagent_engine import cli, cli_chat  # 2026-08-23 cmd_chat 拆出 cli_chat.py——合并看（接线本体随迁）
        src = inspect.getsource(cli) + inspect.getsource(cli_chat)
        self.assertIn("_project_readme_brief", src, "cli 必须在 run_agent 前把项目说明并进系统提示（纯问答轮也生效）")
        self.assertIn("_README_INJECTED", src, "cli 注过必须置位 _README_INJECTED（防一轮注两遍）")


if __name__ == "__main__":
    unittest.main()
