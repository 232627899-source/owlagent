# -*- coding: utf-8 -*-
"""路径这一层：~ 是主目录、Windows 写法的路径说清楚再停、系统目录与启动项的写红线、不是普通文件的不读、
没权限不说成「没找到」、删链接不动原件、本地网页地址里的 # % ? 。
真动文件的都在临时目录里；系统目录只调判断函数，不去碰。"""
import os
import shutil
import sys
import tempfile
import unittest
import urllib.parse
from pathlib import Path, PureWindowsPath
from unittest import mock

from owlagent_engine import tools
from owlagent_engine import cmdrules, filewrite, fsafety, localurl, platforminfo

WIN = os.name == "nt"
MAC = sys.platform == "darwin"


def _text(r):
    return r["text"] if isinstance(r, dict) else r


class _Base(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="owl-paths-"))
        self.addCleanup(self._clean)
        self.ws, self.home = os.path.join(self.tmp, "ws"), os.path.join(self.tmp, "home")
        os.makedirs(self.ws)
        os.makedirs(self.home)
        env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.ws, "OWLAGENT_APP_DATA": os.path.join(self.tmp, "_ad"),
                                           "HOME": self.home, "USERPROFILE": self.home})
        env.start()
        self.addCleanup(env.stop)

    def _clean(self):
        for d, dirs, _files in os.walk(self.tmp):
            for x in dirs:
                p = os.path.join(d, x)
                if not os.path.islink(p):
                    os.chmod(p, 0o755)
        shutil.rmtree(self.tmp, True)


class TestHomeAndForeignPaths(_Base):
    def test_tilde_means_home_everywhere(self):
        self.assertIn("已新建", tools.tool_write_file({"path": "~/资料/a.txt", "content": "家里的"}))
        self.assertEqual(Path(self.home, "资料", "a.txt").read_text(encoding="utf-8"), "家里的")
        self.assertFalse(os.path.exists(os.path.join(self.ws, "~")), "工作区里不该冒出一个叫 ~ 的文件夹")
        self.assertIn("家里的", _text(tools.tool_read_file({"path": "~/资料/a.txt"})))
        self.assertIn("a.txt", _text(tools.tool_list_dir({"path": "~/资料"})))
        self.assertEqual(tools.command_cwd({"cwd": "~/资料"})[0], os.path.join(self.home, "资料"))
        self.assertTrue(fsafety.literal_path_exists("~/资料/a.txt"))

    def test_red_lines_still_apply_after_expanding(self):
        for fn, args in ((tools.tool_read_file, {}), (tools.tool_write_file, {"content": "x"})):
            self.assertIn("安全红线", _text(fn(dict(args, path="~/.ssh/id_rsa"))))

    def test_folder_really_named_tilde_is_reachable(self):
        self.assertIn("已新建", tools.tool_write_file({"path": "./~/b.txt", "content": "x"}))
        self.assertTrue(os.path.isfile(os.path.join(self.ws, "~", "b.txt")))

    def test_organize_materials_source_follows_the_workspace(self):
        out = _text(tools.tool_organize_materials({"save_to": "整理", "source_folder": "没有这个夹"}))
        self.assertIn(os.path.join(self.ws, "没有这个夹"), out, "按工作区找，不是按程序目录找")
        out = _text(tools.tool_organize_materials({"save_to": "整理", "source_folder": "~/.ssh"}))
        self.assertIn("不能整理", out)
        os.makedirs(os.path.join(self.ws, "客户资料"))
        Path(self.ws, "客户资料", "报价.txt").write_text("报价 100 元", encoding="utf-8")
        out = _text(tools.tool_organize_materials({"save_to": "整理", "source_folder": "客户资料"}))
        self.assertTrue(list(Path(self.ws, "整理").rglob("报价*")), out)

    if not WIN:
        def test_windows_style_path_is_explained_not_created(self):
            for p in ("D:\\项目\\a.txt", "C:/x/a.txt", "\\\\主机\\共享\\a.txt"):
                for fn, args in ((tools.tool_write_file, {"content": "x"}), (tools.tool_read_file, {}), (tools.tool_list_dir, {})):
                    out = _text(fn(dict(args, path=p)))
                    self.assertIn(platforminfo.os_name(), out, p)
                    self.assertIn("没有盘符", out, p)
            self.assertEqual(os.listdir(self.ws), [], "一个文件都不能造出来")


class TestWriteRedLines(_Base):
    def test_self_modify_never_opens_the_installed_bundle(self):
        """安装包里的文件：macOS 改一个字节签名就作废；Linux 包里自带的 node / Python 也不归「改自己」管。"""
        app = Path(self.tmp, "OwlAgent.app")
        root = app / "Contents" / "Resources" / "app"
        root.mkdir(parents=True)
        got = {fsafety._posix_low(app)}
        self.assertEqual(fsafety._bundle_prefixes(root), got)
        if not WIN:
            pkg = Path(self.tmp, "OwlAgent")
            (pkg / "app").mkdir(parents=True)
            (pkg / "runtime").mkdir()
            self.assertEqual(fsafety._bundle_prefixes(pkg / "app"), {fsafety._posix_low(pkg / "runtime")})
        self.addCleanup(fsafety.set_self_modify, fsafety._SELF_MODIFY)
        with mock.patch.object(fsafety, "_BUNDLE_PREFIXES", got):
            for on in (False, True):
                fsafety.set_self_modify(on)
                self.assertTrue(fsafety.is_protected_for_write(app / "Contents" / "Info.plist"), on)

    def test_development_tree_is_not_mistaken_for_a_bundle(self):
        self.assertEqual(fsafety._bundle_prefixes(Path(self.tmp, "owlagent")), set())

    def test_long_path_prefix_is_the_same_place(self):
        """Windows 的 \\\\?\\C:\\… 就是 C:\\…：换个写法不能绕过系统目录红线，也不能让网络盘被误判。"""
        self.assertEqual(fsafety._posix_low("\\\\?\\C:\\Windows\\x", True), "c:/windows/x")
        self.assertEqual(fsafety._posix_low("\\\\.\\c:\\Windows\\x", True), "c:/windows/x")
        self.assertEqual(fsafety._posix_low("\\\\?\\UNC\\dev\\share\\a", True), "//dev/share/a")

    def test_network_share_keeps_its_two_leading_slashes(self):
        """Windows 的 \\\\主机\\共享：开头两个斜杠是主机名的标记，并成一个的话程序目录失去写保护、\\\\dev 又被当成系统目录。"""
        nas = PureWindowsPath(r"\\nas\soft\owlagent")
        with mock.patch.object(fsafety, "_PRODUCT_PREFIXES", {fsafety._posix_low(nas, True)}), mock.patch.object(fsafety, "_BUNDLE_PREFIXES", set()):
            for p in (nas / "engine" / "x.py", "//NAS/soft/OwlAgent/engine/x.py", nas):
                self.assertTrue(fsafety.is_protected_for_write(p, windows=True), p)
            for p in (r"\\nas\soft\owlagent2\a.txt", r"\\nas\soft\别的\a.txt", r"\\dev\share\a.txt", r"\\system\x\a.txt", r"\\etc\x\a.txt", r"\\root\x\a.txt", "//usr/share/a.txt"):
                self.assertFalse(fsafety.is_protected_for_write(PureWindowsPath(p), windows=True), p)
            for p in (r"C:\Windows\x.ini", "c:/program files/x/a.txt"):
                self.assertTrue(fsafety.is_protected_for_write(PureWindowsPath(p), windows=True), p)
        for p in ("//etc/passwd", "///etc/passwd", "//usr//bin/x", "/etc/passwd"):
            self.assertTrue(fsafety.is_protected_for_write(p, windows=False), p + "：macOS / Linux 上多写的斜杠没有意义")

    def test_product_prefix_uses_the_same_ruler(self):
        root = Path(fsafety.__file__).resolve().parents[2]
        self.assertEqual(fsafety._product_write_prefixes(), {fsafety._posix_low(root), fsafety._posix_low(root / "engine")})
        self.assertTrue(fsafety.is_protected_for_write(root / "engine" / "x.py"))

    if not WIN:
        def test_system_places_are_refused_under_both_names(self):
            for p in ("/etc/hosts", "/private/etc/hosts", "//etc/hosts", "/tmp/../etc/hosts", "/usr/bin/x", "/var/spool/cron/x", "/Library/LaunchDaemons/x.plist"):
                with self.assertRaises(fsafety.SafetyError, msg=p):
                    fsafety.resolve_in_root(p)
            for p in ("/tmp/owl-probe.txt", os.path.join(self.tmp, "x.txt")):
                self.assertTrue(str(fsafety.resolve_in_root(p)))

        def test_link_into_system_directory_is_refused(self):
            os.symlink("/etc", os.path.join(self.ws, "link"))
            with self.assertRaises(fsafety.SafetyError):
                fsafety.resolve_in_root("link/hosts")

        def test_login_items_go_through_confirmation(self):
            for p in ("~/Library/LaunchAgents/a.plist", "~/.config/autostart/a.desktop", "~/.config/systemd/user/a.service", "~/.zshrc"):
                out = tools.tool_write_file({"path": p, "content": "x"})
                self.assertIn("run_command", out, "说清换哪条路做：" + p)
                self.assertFalse(os.path.exists(os.path.expanduser(p)))
            self.assertIn("已新建", tools.tool_write_file({"path": "项目/.zshrc", "content": "x"}), "项目里的同名文件照写")

        def test_root_home_is_open_only_to_root(self):
            self.assertTrue(fsafety.is_protected_for_write("/root/x"))
            with mock.patch.dict(os.environ, {"HOME": "/root"}):
                self.assertFalse(fsafety.is_protected_for_write("/root/x"), "云服务器、容器里直接用 root 跑：自己的主目录能写")


class TestReading(_Base):
    def test_urls_of_local_pages_survive_special_characters(self):
        for name in ("C#示例/index.html", "a%41.html", "普通 页.html") + (() if WIN else ("为什么?.html",)):
            full = Path(self.ws, name)
            full.parent.mkdir(exist_ok=True)
            full.write_text("x", encoding="utf-8")
            quoted = "file:///" + urllib.parse.quote(full.as_posix().lstrip("/"))
            for given in (name, str(full), "file:///" + full.as_posix().lstrip("/"), quoted):
                url = tools._local_file_url(given)
                self.assertTrue(url and url.startswith("file:///") and not url.startswith("file:////"), (given, url))
                back = urllib.parse.unquote(urllib.parse.urlparse(url).path)
                self.assertEqual(os.path.normcase(os.path.realpath(back.lstrip("/") if WIN else back)), os.path.normcase(str(full)), given)
        page = Path(self.ws, "a.html")
        page.write_text("x", encoding="utf-8")
        self.assertTrue(tools._local_file_url("file:///" + page.as_posix().lstrip("/") + "#第二节").endswith("a.html#第二节"), "真的锚点要留着")

    def test_page_on_a_mapped_network_drive(self):
        """Windows 解开映射盘会变成 \\\\主机\\共享\\…，内置浏览器只收盘符写法：用户给的是盘符，就用回盘符。"""
        def url(given, real, root):
            return localurl._path_to_file_url(localurl._drive_spelling(given, PureWindowsPath(real), PureWindowsPath(root)), windows=True)
        for given, real, root, want in (
            (r"Z:\proj\index.html", r"\\nas\share\proj\index.html", r"C:\ws", "file:///Z:/proj/index.html"),
            ("Z:/C#示例/100%.html", r"\\nas\share\C#示例\100%.html", r"C:\ws", "file:///Z:/C%23示例/100%25.html"),
            (r"sub\index.html", r"\\nas\share\ws\sub\index.html", r"Z:\ws", "file:///Z:/ws/sub/index.html"),      # 工作区在映射盘上
            (r"D:\proj\index.html", r"C:\proj\index.html", r"C:\ws", "file:///C:/proj/index.html"),                   # 没有 D 盘，已按系统盘同样的位置办
            ("index.html", r"\\nas\share\ws\index.html", r"\\nas\share\ws", "file://nas/share/ws/index.html"),        # 本来就没有盘符：主机名不能丢
        ):
            self.assertEqual(url(given, real, root), want, given)
        self.assertEqual(localurl._path_to_file_url("//a/b.html", windows=False), "file:///a/b.html")

    def test_page_on_a_network_share_passes_the_read_gate_too(self):
        """file://主机/共享/…：开之前同样过读闸、核对文件在不在，不能因为多了主机名就绕过去。"""
        sent = mock.Mock(side_effect=AssertionError("没过闸就发给了浏览器"))
        for url, word in (("file://nas/share/.ssh/config", "读不了"), ("file://nas/share/没有.html", "不存在")):
            with mock.patch.dict(os.environ, {"OWLAGENT_INTERNAL_TOKEN": "t"}), mock.patch.object(tools, "_local_file_url", lambda _s, _u=url: _u), \
                    mock.patch("urllib.request.urlopen", sent):
                self.assertIn(word, _text(tools.tool_browser({"action": "open", "url": r"\\nas\share\x"})), url)
        self.assertEqual(sent.call_count, 0)

    if not WIN:
        def test_devices_and_pipes_are_not_read(self):
            os.mkfifo(os.path.join(self.ws, "管道"))
            Path(self.ws, "a.txt").write_text("正文", encoding="utf-8")
            for p in ("管道", "/dev/zero"):
                self.assertIn("不是普通文件", _text(tools.tool_read_file({"path": p})))
            out = _text(tools.tool_read_folder({"path": "."}))
            self.assertIn("正文", out)
            self.assertIn(fsafety.SPECIAL_SKIP_REASON, out)

        def test_own_environment_is_a_secret(self):
            for p in ("/proc/self/environ", "/proc/1/environ", "/proc/self/../self/environ"):
                self.assertIn("安全红线", _text(tools.tool_read_file({"path": p})))

        def test_mac_sidecar_files_are_not_broken_documents(self):
            Path(self.ws, "._合同.docx").write_bytes(b"\x00\x05\x16\x07" + bytes(100))
            Path(self.ws, "._笔记.txt").write_text("名字碰巧这样的正常文件", encoding="utf-8")
            out = _text(tools.tool_read_folder({"path": "."}))
            self.assertIn(fsafety.SIDECAR_SKIP_REASON + "×1", out)
            self.assertIn("名字碰巧这样的正常文件", out)

        @unittest.skipIf(getattr(os, "geteuid", lambda: 1)() == 0, "root 用户没有读不了的文件")
        def test_no_permission_is_not_reported_as_missing(self):
            locked = os.path.join(self.ws, "锁着")
            os.makedirs(locked)
            Path(locked, "x.txt").write_text("x", encoding="utf-8")
            os.chmod(locked, 0)
            for fn, p in ((tools.tool_list_dir, "锁着"), (tools.tool_read_file, "锁着/x.txt")):
                out = _text(fn({"path": p}))
                self.assertIn("没有权限", out)
                self.assertNotIn("没找到", out)
            self.assertIn(fsafety.NO_PERMISSION_SKIP_REASON, _text(tools.tool_read_folder({"path": "."})))

        def test_privacy_block_points_to_system_settings(self):
            blocked = PermissionError(1, "Operation not permitted")
            with mock.patch.object(fsafety.os, "scandir", side_effect=blocked):
                out = fsafety.permission_note(self.ws)
            self.assertEqual("隐私与安全性" in out, MAC, "只有 macOS 有这道授权")


class TestKeynoteFiles(_Base):
    """macOS 上 .key 也是 Keynote 演示文稿的后缀：照旧拦，但要说清为什么拦、怎么办。"""
    NOTE = ".key 也是私钥文件的后缀，所以 Keynote 演示文稿目前也会被拦。请先在 Keynote 里导出成 pptx 或 PDF。"

    def _refusals(self, name):
        for fn in (fsafety.resolve_for_read, fsafety.resolve_in_root):
            with self.assertRaises(fsafety.SafetyError) as got:
                fn(name)
            yield str(got.exception)

    def test_the_refusal_says_what_to_do(self):
        Path(self.ws, "季度汇报.key").write_bytes(b"PK\x03\x04")
        for platform in ("darwin", "linux", "win32"):
            with mock.patch.object(fsafety.sys, "platform", platform):
                for name in ("季度汇报.key", "还没有.KEY"):
                    for text in self._refusals(name):
                        self.assertEqual(self.NOTE in text, platform == "darwin", (platform, text))
                for text in self._refusals(".env"):
                    self.assertNotIn("Keynote", text)


class TestLongNames(_Base):
    def test_long_chinese_title_can_be_written_edited_and_deleted(self):
        """ext4 / APFS 单个文件名最多 255 字节、中文每字 3 字节：主名写得进去时，备份、临时、回收站的名字也得写得进去。"""
        name = "长" * 80 + ".md"
        self.assertIn("已新建", tools.tool_write_file({"path": name, "content": "第一版"}))
        self.assertIn("版本备份", _text(tools.tool_write_file({"path": name, "content": "第二版"})))
        self.assertNotIn("失败", _text(tools.tool_edit_file({"path": name, "old": "第二版", "new": "第三版"})))
        self.assertEqual(Path(self.ws, name).read_text(encoding="utf-8"), "第三版")
        self.assertTrue(os.listdir(os.path.join(self.ws, "版本备份")))
        self.assertIn("已删除", tools.tool_delete_file({"path": name}))
        kept = os.listdir(os.path.join(self.ws, "_回收站"))
        self.assertEqual(len(kept), 1)
        self.assertTrue(kept[0].endswith(".md"))

    def test_short_names_are_untouched_and_similar_long_ones_differ(self):
        self.assertEqual(fsafety.fit_name("报告.docx", ".覆盖前备份.2"), "报告.docx")
        a, b = (fsafety.fit_name("长" * 84 + x + ".docx", ".tmp") for x in "甲乙")
        if WIN:
            self.assertEqual(a, "长" * 84 + "甲.docx")
        else:
            self.assertNotEqual(a, b)
            for n in (a, b):
                self.assertLessEqual(len((n + ".tmp").encode("utf-8")), 255)
                self.assertTrue(n.endswith(".docx"))


class TestDelete(_Base):
    if WIN:
        def test_junction_is_identified_without_following_its_target(self):
            import _winapi
            import stat

            target, alias = Path(self.ws, "原件夹"), Path(self.ws, "联接")
            target.mkdir()
            (target / "a.txt").write_bytes(b"original")
            _winapi.CreateJunction(str(target), str(alias))
            self.addCleanup(os.rmdir, alias)
            self.assertEqual(alias.lstat().st_reparse_tag, stat.IO_REPARSE_TAG_MOUNT_POINT)
            self.assertTrue(alias.samefile(target))
            self.assertEqual(filewrite._link_itself(str(alias)), alias)
            with mock.patch.object(os.path, "isjunction", None, create=True):
                self.assertEqual(filewrite._link_itself(str(alias)), alias)
                for ordinary in (target, target / "a.txt", alias / "a.txt", target / "missing"):
                    self.assertIsNone(filewrite._link_itself(str(ordinary)))
            self.assertEqual((target / "a.txt").read_bytes(), b"original")

    if not WIN:
        def test_deleting_a_link_leaves_the_original(self):
            real = Path(self.ws, "原件夹")
            real.mkdir()
            (real / "a.txt").write_text("原件", encoding="utf-8")
            outside = Path(self.tmp, "外面")
            outside.mkdir()
            for name, target in (("夹链接", real), ("文件链接", real / "a.txt"), ("外链", outside), ("断链", outside / "没有")):
                os.symlink(target, os.path.join(self.ws, name))
                out = tools.tool_delete_file({"path": name})
                self.assertIn("只删了链接", out)
                self.assertFalse(os.path.lexists(os.path.join(self.ws, name)))
            self.assertEqual((real / "a.txt").read_text(encoding="utf-8"), "原件")
            self.assertTrue(outside.is_dir())
            os.symlink(real, os.path.join(self.ws, "夹链接"))
            self.assertIn("已删除文件", tools.tool_delete_file({"path": "夹链接/a.txt"}), "链接里面的真文件照旧进回收站")

        def test_vital_links_are_never_deleted(self):
            """系统目录、主目录、工作目录本身可能就是一个链接（Linux 的 /bin、/lib64，挪到数据盘的主目录）：删了链接，系统或工作区就断了。"""
            gone = []
            with mock.patch.object(filewrite.os, "unlink", gone.append), mock.patch.object(filewrite.os, "rmdir", gone.append):
                for p in ("/etc", "/bin", "/sbin", "/lib64", "/var", "/tmp"):
                    if os.path.islink(p):
                        self.assertIn("要害目录", tools.tool_delete_file({"path": p}), p)
            self.assertEqual(gone, [])
            for p in ("/bin", "/sbin", "/lib", "/lib64", "/etc", "/usr/lib/x.so", "/home", "/home/u", "/private/etc"):
                self.assertTrue(filewrite._link_is_vital(Path(p)), p)

            data = Path(self.tmp, "数据盘")
            (data / "u" / "ws").mkdir(parents=True)
            home, disk = Path(self.tmp, "u"), Path(self.tmp, "盘")
            os.symlink(data / "u", home)
            os.symlink(data, disk)
            with mock.patch.dict(os.environ, {"HOME": str(home), "OWLAGENT_FS_ROOT": str(disk / "u" / "ws")}):
                for p in (home, "~", disk):
                    self.assertIn("要害目录", tools.tool_delete_file({"path": str(p)}), p)
                    self.assertTrue(home.is_symlink() and disk.is_symlink(), p)
            ws = Path(self.tmp, "工作区")
            os.symlink(data / "u" / "ws", ws)
            with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": str(ws)}):
                self.assertIn("要害目录", tools.tool_delete_file({"path": str(ws)}))
                self.assertTrue(ws.is_symlink())

        def test_an_ordinary_link_to_a_vital_place_can_be_deleted(self):
            """桌面上放一个指向主目录 / 工作目录 / 系统目录的普通链接，是可以删的；原件不动。"""
            for name, target in (("主目录", self.home), ("工作目录", self.ws), ("系统", "/usr")):
                link = Path(self.ws, name)
                os.symlink(target, link)
                self.assertIn("只删了链接", tools.tool_delete_file({"path": name}))
                self.assertFalse(link.is_symlink())
                self.assertTrue(os.path.isdir(target))

        def test_mount_points_and_top_level_places_are_critical(self):
            with mock.patch.object(cmdrules.os.path, "ismount", lambda p: p == os.path.join(self.tmp, "U盘")):
                self.assertTrue(cmdrules.is_critical_dir(os.path.join(self.tmp, "U盘")))
                self.assertFalse(cmdrules.is_critical_dir(self.ws))
            for p in ("/", "/Users", "/Users/x", "/home/x", "/Volumes/U盘", "/mnt/data", "/media/me/U盘", "/data", self.home):
                self.assertTrue(cmdrules.is_critical_dir(p), p)

        def test_delete_refuses_a_mounted_disk(self):
            disk = os.path.join(self.ws, "U盘")
            os.makedirs(disk)
            with mock.patch.object(cmdrules.os.path, "ismount", lambda p: p == disk):
                self.assertIn("要害目录", tools.tool_delete_file({"path": "U盘"}))
            self.assertTrue(os.path.isdir(disk))


if __name__ == "__main__":
    unittest.main()
