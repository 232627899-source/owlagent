# -*- coding: utf-8 -*-
"""路径换个写法绕过安全红线：macOS 的磁盘把 users.json、USERS.JSON、uſers.json 当成同一个文件，判断也必须当成同一个。"""
import os
import shutil
import tempfile
import unicodedata
import unittest
from unittest import mock

from owlagent_engine import tools  # noqa: F401  先导 tools（真实加载顺序）
from owlagent_engine import cmdrules, filewrite, fsafety
from owlagent_engine.pathfold import fold, inside, same_place

LONG_S = "\u017f"      # ſ
KELVIN = "\u212a"      # K


class TestFold(unittest.TestCase):
    def test_lookalikes_fold_to_the_same_name(self):
        self.assertEqual(fold("u%sers.json" % LONG_S), "users.json")
        self.assertEqual(fold("bac%send" % KELVIN), "backend")
        self.assertEqual(fold(unicodedata.normalize("NFD", "É")), fold("é"))
        self.assertNotEqual(fold("user.json"), fold("users.json"))


class _Tmp(unittest.TestCase):
    def setUp(self):
        self.dir = os.path.realpath(tempfile.mkdtemp(prefix="owl-fold-"))
        self.addCleanup(shutil.rmtree, self.dir, True)


class TestRedLines(_Tmp):
    def test_account_store_cannot_be_read_under_another_spelling(self):
        with open(os.path.join(self.dir, "users.json"), "w", encoding="utf-8") as f:
            f.write("{}")
        with mock.patch.dict(os.environ, {"OWLAGENT_DATA_ROOTS": self.dir}):
            for name in ("users.json", "USERS.JSON", "u%sers.json" % LONG_S, "U%sERS.json" % LONG_S):
                with self.assertRaises(fsafety.SafetyError, msg=name):
                    fsafety.resolve_for_read(os.path.join(self.dir, name))
            other = os.path.join(self.dir, "业务.json")
            with open(other, "w", encoding="utf-8") as f:
                f.write("{}")
            self.assertEqual(str(fsafety.resolve_for_read(other)), other, "普通文件照常能读")

    def test_shell_history_is_not_readable(self):
        for name in (".zsh_history", ".bash_history", ".python_history", ".local/share/fish/fish_history"):
            self.assertTrue(fsafety.is_sensitive("/home/u/" + name), name)
        for name in ("history.md", "项目/bash_history说明.txt", ".zsh_history.md"):
            self.assertFalse(fsafety.is_sensitive("/home/u/" + name), name)

    LOOKALIKES = (".ßh/config", ".ẞh/authorized_keys", ".paßword-store/a.gpg", ".conﬁg/gh/hosts.yml", ".conﬁg/gcloud/x", ".%sh/config" % (LONG_S * 2),
                  ".aw%s/credential%s" % (LONG_S, LONG_S), ".%sube/config" % KELVIN, "server.%sey" % KELVIN, "Library/%seychains/login.keychain-db" % KELVIN)
    ORDINARY = ("街道ß.txt", "Straße/说明.md", "合同（终稿）.docx", "资料/密码学.pdf", "客户 名单.xlsx", "ﬁnance.xlsx", "Maßnahmen.csv", "é.md", "项目/.gitignore")

    def test_secret_folders_under_lookalike_names(self):
        """macOS 的磁盘把 .ßh 当成 .ssh、.conﬁg 当成 .config：读、写、列目录、命令四条路都要认得。
        同一组路径后端 isSensitivePath 也必须判成敏感（见 apps/backend/test/security/sensitive-paths-parity.test.ts）。"""
        check = fsafety.sensitive_marker(self.dir)
        for name in self.LOOKALIKES:
            full = os.path.join(self.dir, name)
            self.assertTrue(fsafety.is_sensitive(full), name)
            self.assertTrue(check(full), name)
            for gate in (fsafety.resolve_for_read, fsafety.resolve_in_root):
                with self.assertRaises(fsafety.SafetyError, msg=name):
                    gate(full)
        for name in self.ORDINARY:
            full = os.path.join(self.dir, name)
            self.assertFalse(fsafety.is_sensitive(full) or check(full), name)
            self.assertEqual(str(fsafety.resolve_in_root(full)), os.path.normpath(full), name)

    def test_command_naming_a_lookalike_secret(self):
        """命令只认真实存在的文件：不管这块磁盘折不折叠，照这个写法建出来再判。"""
        for i, name in enumerate(self.LOOKALIKES):
            base = os.path.join(self.dir, str(i))
            full = os.path.join(base, name)
            os.makedirs(os.path.dirname(full))
            with open(full, "w", encoding="utf-8") as f:
                f.write("x")
            for cmd in ("cat %s", "cat < %s", "cat '%s'", 'cat "$PWD/%s"', "timeout 5 cat %s"):
                self.assertTrue(fsafety.sensitive_files_in_command(cmd % name, [base]), cmd % name)
            self.assertTrue(fsafety.sensitive_revision_paths("git show HEAD:" + name, [base]), name)
        with open(os.path.join(self.dir, "街道ß.txt"), "w", encoding="utf-8") as f:
            f.write("x")
        self.assertEqual(fsafety.sensitive_files_in_command("cat 街道ß.txt", [self.dir]), [])

    if os.name != "nt":
        def test_the_real_ssh_folder_on_this_disk(self):
            """真建一个 .ssh：这块磁盘要是认 .ßh，就更不许放行。"""
            os.makedirs(os.path.join(self.dir, ".ssh"))
            with open(os.path.join(self.dir, ".ssh", "config"), "w", encoding="utf-8") as f:
                f.write("Host x")
            for name in (".ssh/config", ".ßh/config", ".ẞh/config"):
                with self.assertRaises(fsafety.SafetyError, msg=name):
                    fsafety.resolve_for_read(os.path.join(self.dir, name))

    def test_product_files_cannot_be_written_under_another_spelling(self):
        here = os.path.dirname(os.path.realpath(fsafety.__file__))
        target = os.path.join(here, "fsafety.py")
        self.assertTrue(fsafety.is_protected_for_write(target))
        swapped = os.path.join(here.replace("s", LONG_S) if "s" in here else here, "f%safety.py" % LONG_S)
        self.assertTrue(fsafety.is_protected_for_write(swapped), swapped)

    def test_home_is_critical_under_another_spelling(self):
        home = os.path.expanduser("~")
        self.assertTrue(cmdrules.is_critical_dir(home.upper()))


class TestSamePlace(_Tmp):
    def test_inside_works_for_paths_that_do_not_exist_yet(self):
        src = os.path.join(self.dir, "Album")
        os.mkdir(src)
        self.assertTrue(inside(os.path.join(src, "新", "再新"), src))
        self.assertTrue(inside(src, src))
        self.assertFalse(inside(os.path.join(self.dir, "Album2"), src), "只是名字开头一样的兄弟目录不算")
        self.assertFalse(inside(self.dir, src))
        if os.path.isdir(os.path.join(self.dir, "ALBUM")):  # 这块盘不分大小写
            self.assertTrue(same_place(src, os.path.join(self.dir, "ALBUM")))
            self.assertTrue(inside(os.path.join(self.dir, "ALBUM", "x"), src))

    def test_copy_into_itself_is_refused(self):
        src = os.path.join(self.dir, "Pics")
        os.mkdir(src)
        dst = os.path.join(self.dir, "PICS", "copy") if os.path.isdir(os.path.join(self.dir, "PICS")) else os.path.join(src, "copy")
        with mock.patch.object(fsafety, "managed_root", lambda *a, **k: __import__("pathlib").Path(self.dir)):
            out = filewrite.tool_copy_file({"src": src, "dst": dst}) if hasattr(filewrite, "tool_copy_file") else filewrite.tool_copy_path({"src": src, "dst": dst})
        self.assertIn("子目录", str(out))
        self.assertFalse(os.path.exists(os.path.join(src, "copy")))


if __name__ == "__main__":
    unittest.main()
