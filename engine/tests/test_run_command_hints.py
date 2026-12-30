# -*- coding: utf-8 -*-
"""跑命令的三处说明（2026-09-26 两份自检）：
① 本机：上一条切进「自检临时」，下一条没写 cwd 又写「自检临时/脚本.py」——工作目录沿用上一条（用户 8/01 要的便利，不动），
   路径叠成两层、找不到文件；回执与终端卡都说清「是在沿用的目录里跑的」，教它加 cwd:"." 回到工作区根。
② 本机：git status 在不是仓库的文件夹里只摆英文报错——终端卡带一句中文说明（回执里原有那句不变）。
③ 云端：多行命令在 Windows 命令行里只会执行第一行，回「退出码 0、没有输出」看着像成了——不执行、说清怎么改。
另：工具说明里 cwd 的写法与真实行为对齐（不写＝沿用上一条的目录）。"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402


class TestRunCommandHints(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="oa_cmd_hint_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self._tmp})
        self._env.start()
        self._sub = Path(self._tmp) / "自检临时"
        self._sub.mkdir()
        self._old = (tools._LAST_CWD, dict(tools._LAST_CWD_BY_ROOT))
        tools._LAST_CWD = ""
        tools._LAST_CWD_BY_ROOT.clear()

    def tearDown(self):
        tools._LAST_CWD = self._old[0]
        tools._LAST_CWD_BY_ROOT.clear()
        tools._LAST_CWD_BY_ROOT.update(self._old[1])
        self._env.stop()
        shutil.rmtree(self._tmp, ignore_errors=True)

    def _run(self, cmd, **args):
        out = tools._run_shell(cmd, args)
        return (out.get("text", ""), (out.get("side") or {}).get("shell") or {}) if isinstance(out, dict) else (out, {})

    def test_failure_in_inherited_folder_is_pointed_out(self):
        tools._LAST_CWD = str(self._sub)  # 上一条命令切进了「自检临时」
        text, ev = self._run("exit 2")
        self.assertIn("沿用的目录", text)
        self.assertIn('cwd:"."', text)
        self.assertIn("上一条命令所在的文件夹", ev.get("hint", ""))

    def test_explicit_cwd_or_success_gets_no_such_hint(self):
        tools._LAST_CWD = str(self._sub)
        text, ev = self._run("exit 2", cwd=".")
        self.assertNotIn("沿用的目录", text, "写了 cwd 就不是沿用")
        text2, ev2 = self._run("exit 0")
        self.assertNotIn("沿用的目录", text2)
        self.assertNotIn("hint", ev2, "成功的命令不带说明")

    def test_first_command_runs_at_the_workspace_root(self):
        text, _ = self._run("exit 2")
        self.assertNotIn("沿用的目录", text, "本对话头一回跑就是在工作区根，不算沿用")

    @unittest.skipUnless(shutil.which("git"), "本机没装 git")
    def test_git_outside_a_repository_gets_a_plain_language_hint(self):
        text, ev = self._run("git status", cwd=".")
        if "not a git repository" not in text.lower():
            self.skipTest("临时目录恰好在某个 git 仓库里")
        self.assertIn("这个目录不是 git 仓库", text, "回执里原有那句不变")
        self.assertIn("不是代码仓库", ev.get("hint", ""))

    @unittest.skipUnless(os.name == "nt", "只有 Windows 命令行会丢掉多行命令的后几行")
    def test_multiline_command_is_not_run_on_windows(self):
        out = tools._run_shell('python -c "\nprint(1)\nprint(2)\n"', {})
        self.assertIsInstance(out, str)
        self.assertIn("没执行", out)
        self.assertIn("write_file", out)

    def test_tool_description_matches_the_sticky_behaviour(self):
        desc = tools.TOOLS["run_command"]["parameters"]["properties"]["cwd"]["description"]
        self.assertIn("沿用上一条命令的目录", desc)
        self.assertNotIn("默认受管根本身", desc)


class TestProcessChatterLanguage(unittest.TestCase):
    """两份自检的最终回复里都混进了英文过程话（「Now media dry runs.」「Now, this is a very strong finding…」）——
    两次调工具之间顺手写的话同样显示在回答里，系统说明要点明也用中文。"""

    def test_identity_asks_for_chinese_progress_notes(self):
        from owlagent_engine import prompt
        self.assertIn("两次调工具之间顺手写的过程话", prompt.IDENTITY)
        self.assertIn("别写英文的自言自语", prompt.IDENTITY)


if __name__ == "__main__":
    unittest.main()
