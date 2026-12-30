# -*- coding: utf-8 -*-
"""P1-06：灾难命令永拒与 Git 只读自动快路动态门禁；不启动真实命令或 Git。"""
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from owlagent_engine import cmdtools, fsafety, tools


class _CommandCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="owl-p106-command-"))
        self._env = {k: os.environ.get(k) for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = str(self.tmp)
        os.environ["OWLAGENT_APP_DATA"] = str(self.tmp / "appdata")
        self._run = tools._run_shell
        self._attended = tools._ATTENDED
        self._plan = list(tools._CODING_PLAN)
        self.ran = []
        tools._run_shell = lambda cmd, args: self.ran.append(cmd) or "RAN::" + cmd
        tools._CODING_PLAN.clear()
        tools.set_attended(True)
        tools.set_confirmed_shell(None)

    def tearDown(self):
        tools._run_shell = self._run
        tools.set_attended(self._attended)
        tools.set_confirmed_shell(None)
        tools._CODING_PLAN[:] = self._plan
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)


class TestFormatAlwaysRejected(_CommandCase):
    FORMS = [
        "format C:",
        "format.com C:",
        "format.exe C:",
        "format.cmd C:",
        "format.bat C:",
        'format "C:"',
        r"C:\Windows\System32\format.com C:",
        r"C:\Windows\System32\format.exe C:",
        '"C:\\Windows\\System32\\format.exe" C:',
        "C:/Windows/System32/format.com D: /q",
        "cmd /c format C:",
        'cmd.exe /c "format.com C:"',
        "powershell -Command format C:",
        'powershell.exe -NoProfile -Command "& { format.exe C: }"',
        'pwsh -Command "format.bat C:"',
    ]

    def test_all_format_forms_are_catastrophic_and_never_reach_execution(self):
        for cmd in self.FORMS:
            with self.subTest(cmd=cmd):
                self.assertTrue(fsafety.is_catastrophic(cmd), cmd)
                self.assertEqual(fsafety.classify_command(cmd), "catastrophic", cmd)
                tools._CODING_PLAN.append({"text": "stub plan", "status": "doing"})
                tools.set_confirmed_shell(cmd)
                out = tools.tool_run_command({"command": cmd})
                self.assertIsInstance(out, str)
                self.assertIn("灾难", out)
                self.assertEqual(self.ran, [], cmd)
                tools._CODING_PLAN.clear()

    def test_formatting_lookalikes_are_not_catastrophic(self):
        for cmd in ("Get-Process | Format-Table -AutoSize", "Format-Table", "git format-patch -1 HEAD"):
            with self.subTest(cmd=cmd):
                self.assertFalse(fsafety.is_catastrophic(cmd), cmd)
        self.assertFalse(fsafety.is_readonly_safe("git format-patch -1 HEAD"))


class TestGitAutoWhitelist(_CommandCase):
    BLOCK_AUTO = [
        "git diff --output=patch.txt",
        "git diff --output patch.txt",
        "git diff --ext-diff",
        "git show --ext-diff HEAD",
        "git diff --textconv",
        "git show --show-signature HEAD",
        "git log --paginate",
        "git -c core.pager=evil log",
        "git -c diff.external=evil diff",
        "git --config-env=core.pager=EVIL log",
    ]

    ALLOW_AUTO = [
        "git status",
        "git log --oneline -5",
        "git diff",
        "git diff --no-ext-diff",
        "git diff --no-textconv",
        "git show HEAD",
        "git show --no-ext-diff HEAD",
        "git --no-pager log --oneline",
        "git -P show HEAD",
        "git cat-file -p HEAD:README.md",
    ]

    def test_dangerous_git_forms_never_auto_execute(self):
        for cmd in self.BLOCK_AUTO:
            with self.subTest(cmd=cmd):
                self.assertFalse(fsafety.is_readonly_safe(cmd), cmd)
                out = tools.tool_run_command({"command": cmd})
                self.assertEqual(self.ran, [], cmd)
                self.assertIsInstance(out, dict, cmd)
                self.assertIn("confirm", out["side"], cmd)

    def test_ordinary_readonly_git_still_auto_executes(self):
        for cmd in self.ALLOW_AUTO:
            with self.subTest(cmd=cmd):
                self.assertTrue(fsafety.is_readonly_safe(cmd), cmd)
                out = tools.tool_run_command({"command": cmd})
                self.assertEqual(self.ran, [cmd], cmd)
                self.assertEqual(out, "RAN::" + cmd)
                self.ran.clear()

    def test_sensitive_rev_path_is_scanned_before_auto_even_after_worktree_delete(self):
        repo = self.tmp / "repo"
        repo.mkdir()
        secret = repo / ".env"
        secret.write_text("FAKE_TEST_ONLY=1", encoding="utf-8")
        secret.unlink()
        self.assertFalse(secret.exists())
        for cmd in ("git show HEAD:.env", "git cat-file -p HEAD:.env"):
            with self.subTest(cmd=cmd):
                out = tools.tool_run_command({"command": cmd, "cwd": str(repo)})
                self.assertEqual(self.ran, [], cmd)
                self.assertIsInstance(out, dict, cmd)
                self.assertIn("confirm", out["side"], cmd)
                touched = cmdtools._secret_files_touched(cmd, {"cwd": str(repo)})
                self.assertTrue(touched, cmd)

    def test_deleted_sensitive_object_is_not_hidden_by_readonly_or_plan_fastpaths(self):
        repo = self.tmp / "repo-plan"
        repo.mkdir()
        secret = repo / "private.key"
        secret.write_text("fake", encoding="utf-8")
        secret.unlink()
        tools._CODING_PLAN.append({"text": "stub", "status": "doing"})
        out = tools.tool_run_command({"command": "git show HEAD:private.key", "cwd": str(repo)})
        self.assertEqual(self.ran, [])
        self.assertIsInstance(out, dict)
        self.assertIn("confirm", out["side"])


if __name__ == "__main__":
    unittest.main()
