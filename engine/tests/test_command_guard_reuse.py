# -*- coding: utf-8 -*-
"""只给判定器传字符串和拆好的词。目录均为测试临时目录，不执行命令。"""
from copy import copy
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from owlagent_engine import cmdrules, fsafety, shellscan


class TestRuleInputs(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        home = Path(root.name, "临时用户 (1) & !")
        project = Path(root.name, "工程 [甲] (2) & !")
        home.mkdir()
        project.mkdir()
        self.home = home.as_posix()
        self.cwd = project.as_posix()
        env = mock.patch.dict(os.environ, HOME=str(home), USERPROFILE=str(home),
                              APPDATA=str(home / "Roaming"), LOCALAPPDATA=str(home / "Local"),
                              OWLAGENT_APP_DATA=str(home / "app"), OWLAGENT_AGENT_DATA=str(home / "agent"))
        env.start()
        self.addCleanup(env.stop)

    def test_repeated_targets_check_critical_directory_and_mount(self):
        seg, = shellscan.parse("rm -rf note", self.cwd, False)
        with mock.patch.object(cmdrules, "is_critical_dir", wraps=cmdrules.is_critical_dir) as critical, \
                mock.patch.object(os.path, "ismount", wraps=os.path.ismount) as mounted:
            self.assertFalse(cmdrules._wipes_segments([seg] * 3, fsafety._RAW_DISK_RE))
        self.assertEqual(critical.call_args_list, [mock.call(self.cwd + "/note")] * 3)
        if os.name != "nt":
            self.assertEqual(mounted.call_args_list, [mock.call(self.cwd + "/note")] * 3)

    def test_same_words_different_working_directories(self):
        first, = shellscan.parse("rm -rf .", self.cwd, False)
        second = copy(first)
        second.cwd = second.shell_cwd = self.home
        self.assertFalse(cmdrules._wipes_segments([first], fsafety._RAW_DISK_RE))
        self.assertTrue(cmdrules._wipes_segments([first, second], fsafety._RAW_DISK_RE))

    def test_same_words_different_redirections(self):
        first, = shellscan.parse("echo ok", self.cwd, False)
        second = copy(first)
        second.writes = [shellscan.Word("/dev/sda")]
        self.assertFalse(cmdrules._wipes_segments([first], fsafety._RAW_DISK_RE))
        self.assertTrue(cmdrules._wipes_segments([first, second], fsafety._RAW_DISK_RE))

    def test_repeated_deletion_checks_home_folder(self):
        text = "rm -rf note"
        seg, = shellscan.parse(text, self.cwd, False)
        with mock.patch.object(cmdrules, "_is_home_folder", wraps=cmdrules._is_home_folder) as folder:
            self.assertEqual(cmdrules._confirm_kind(text, lambda: [seg] * 3, None, None, None, None), "")
        self.assertEqual(folder.call_args_list, [mock.call(self.cwd + "/note")] * 3)

    def test_repeated_invocations_check_readonly_policy(self):
        text = "inspect note"
        seg, = shellscan.parse(text, self.cwd, False)
        readonly = mock.Mock(side_effect=[True, False])
        result = cmdrules._confirm_kind(text, lambda: [seg, seg], None, lambda path: True, readonly, None)
        self.assertEqual(result, cmdrules.KIND_SYSTEM)
        self.assertEqual(readonly.call_args_list, [mock.call(text)] * 2)

    def test_system_and_app_directories_follow_environment(self):
        # 仅做 Windows 路径字符串比较，不读取对应位置。
        folder = "E:/QA/项目 & (样本)/数据"
        other = "E:/QA/其他"
        with mock.patch.dict(os.environ, PROGRAMDATA=other, LOCALAPPDATA=other):
            self.assertFalse(cmdrules.wipes_system("rm -rf .", folder, windows=False))
            self.assertEqual(cmdrules.confirm_kind("rm -rf .", folder, windows=False), "")
            with mock.patch.dict(os.environ, PROGRAMDATA=folder):
                self.assertTrue(cmdrules.wipes_system("rm -rf .", folder, windows=False))
            with mock.patch.dict(os.environ, LOCALAPPDATA=folder):
                self.assertEqual(cmdrules.confirm_kind("rm -rf .", folder, windows=False), cmdrules.KIND_HOME)
            self.assertFalse(cmdrules.wipes_system("rm -rf .", folder, windows=False))
            self.assertEqual(cmdrules.confirm_kind("rm -rf .", folder, windows=False), "")

    def test_new_check_revisits_permissions_and_flow_paths(self):
        with mock.patch.object(fsafety, "writes_system", wraps=fsafety.writes_system) as writes, \
                mock.patch.object(fsafety, "is_flow_file", wraps=fsafety.is_flow_file) as flows:
            for count in (1, 2):
                check = fsafety.CommandCheck("echo ok > note.txt", self.cwd, False)
                self.assertFalse(check.is_catastrophic())
                self.assertEqual(check.plan_confirm_kind(), "")
                self.assertEqual(writes.call_args_list, [mock.call(self.cwd + "/note.txt", False)] * count)
                self.assertEqual(flows.call_args_list, [mock.call(self.cwd + "/note.txt", follow=True)] * count)

    def test_replacing_permission_check_changes_decision(self):
        target = self.cwd + "/note.txt"
        for protected, expected in ((False, ""), (True, cmdrules.KIND_SYSTEM), (False, "")):
            policy = mock.Mock(return_value=protected)
            result = cmdrules.confirm_kind("echo ok > note.txt", self.cwd, writes_system=policy, windows=False)
            self.assertEqual(result, expected)
            policy.assert_called_once_with(target)

    def test_windows_startup_and_unicode_case_matching(self):
        for text in ("echo ok > $PrOfIlE", "echo ok > $PROFİLE", "copy note shell:Startup",
                     "copy note shell:ſtartup", "echo ok > 文档/PowerShell/Microsoft.PowerShell_profile.ps1"):
            with self.subTest(text=text):
                self.assertTrue(cmdrules._writes_windows_startup(text))
        self.assertFalse(cmdrules._writes_windows_startup("echo $PROFILE"))
        self.assertFalse(cmdrules._writes_windows_startup("echo startup"))

    def test_administrator_case_matching(self):
        for text in ("with ADMINISTRATOR privileges", "WITH ADMİNİSTRATOR PRIVILEGES"):
            with self.subTest(text=text):
                self.assertEqual(cmdrules.confirm_kind(text, self.cwd, windows=False), cmdrules.KIND_ADMIN)

    def test_home_changes_between_identical_deletions(self):
        text = "rm -rf ."
        self.assertFalse(cmdrules.wipes_system(text, self.cwd, windows=False))
        with mock.patch.dict(os.environ, USERPROFILE=self.cwd, HOME=self.cwd):
            self.assertTrue(cmdrules.wipes_system(text, self.cwd, windows=False))
        self.assertFalse(cmdrules.wipes_system(text, self.cwd, windows=False))

    def test_readonly_program_does_not_mask_admin_wrapper(self):
        self.assertEqual(cmdrules.confirm_kind("ls", self.cwd, windows=False), "")
        self.assertEqual(cmdrules.confirm_kind("sudo ls", self.cwd, windows=False), cmdrules.KIND_ADMIN)

    def test_public_parser_keeps_independent_word_lists(self):
        first, second = shellscan.parse("echo ok; echo ok", self.cwd, False)
        self.assertIsNot(first, second)
        self.assertIsNot(first.words, second.words)
        first.words.pop()
        self.assertEqual([w.text for w in second.words], ["echo", "ok"])

    def test_environment_changes_between_shared_segments(self):
        # 扫描同一批词的过程中，系统目录和应用目录也可能由另一段代码改动。
        folder = "E:/QA/项目 & (样本)/数据"
        seg, = shellscan.parse("rm -rf .", folder, False)

        def changed(name):
            yield seg
            os.environ[name] = folder
            yield seg

        with mock.patch.dict(os.environ, PROGRAMDATA="E:/QA/其他"):
            self.assertTrue(cmdrules._wipes_segments(changed("PROGRAMDATA"), fsafety._RAW_DISK_RE))
        with mock.patch.dict(os.environ, LOCALAPPDATA="E:/QA/其他"):
            reason = cmdrules._confirm_kind("rm -rf .", lambda: changed("LOCALAPPDATA"), None, None, None, None)
            self.assertEqual(reason, cmdrules.KIND_HOME)
