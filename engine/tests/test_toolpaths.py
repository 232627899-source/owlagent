# -*- coding: utf-8 -*-
"""可选程序的查找顺序：显式环境变量 → 可选组件目录 → 程序目录 → 系统常见位置 → PATH。

在临时目录中用真实文件查找。Unix 查真实执行位，Windows 模拟执行位并用 Git 的 sh 运行测试脚本。后端的 media/tool-paths.ts 读同一份位置表，
两边结果一致由后端的 tool-paths.test.ts 对账。"""
import copy
import errno
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from owlagent_engine import screencut, toolpaths, videoqa


class TestPosixOrder(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="owl-tools-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.app = self.root / "app"
        self.modes = {}
        if os.name == "nt":
            # setUp 清空 PATH 前保留 Git 路径，只用于运行下面两份 ffmpeg 测试程序。
            self.git = shutil.which("git")
            self.system = os.environ.get("SystemRoot", "")
        self.components = self.root / "components"
        spec = copy.deepcopy(toolpaths.SPEC)
        # 系统位置整个挪到临时目录下，免得受这台机器已装软件影响
        spec["binDirs"] = {key: [str(self.root / "sys" / "usr/local/bin"), str(self.root / "sys" / "usr/bin")] for key in ("darwin", "linux")}
        for tool in spec["tools"].values():
            for key in ("darwin", "linux"):
                tool[key] = [str(self.root / "sys") + path for path in tool.get(key, ()) if path.startswith("/")]
        for patch in (
            mock.patch.object(toolpaths, "SPEC", spec), mock.patch.object(toolpaths, "APP_ROOT", self.app),
            mock.patch.dict(os.environ, {"PATH": str(self.root / "path"), "OWLAGENT_COMPONENTS_DIR": str(self.components),
                                         "HOME": str(self.root), "USERPROFILE": str(self.root)}, clear=True),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def _posix(self):
        if os.name != "nt":
            return
        # 临时文件的执行位单独记账，避免 Windows 的 os.access(X_OK) 把普通文件也当程序。
        # 仅替换本模块看到的系统接口，不修改全局 os.name、sys.platform 或候选筛选逻辑。
        def access(path, mode):
            if mode == os.X_OK:
                return bool(self.modes.get(Path(os.path.abspath(path)), 0) & 0o111)
            return os.access(path, mode)

        def expand(path):
            path = os.path.expanduser(path)
            if "*" in path:
                # 生产代码用 / 分段展开 Unix 通配符。Windows 的 / 对应当前卷根目录。
                return Path(path).as_posix().removeprefix(self.root.drive)
            return os.path.normpath(path)

        if Path.cwd().drive != self.root.drive:
            self.addCleanup(os.chdir, Path.cwd())
            os.chdir(self.root)
        posix = SimpleNamespace(**vars(os))
        posix.name = "posix"
        posix.access = access
        posix.path = SimpleNamespace(**vars(os.path))
        posix.path.expanduser = expand
        for patch in (mock.patch.object(toolpaths, "WINDOWS", False),
                      mock.patch.object(toolpaths, "sys", SimpleNamespace(platform="linux")),
                      mock.patch.object(toolpaths, "os", posix), mock.patch.object(screencut, "os", posix)):
            patch.start()
            self.addCleanup(patch.stop)

    def _chmod(self, path, mode):
        os.chmod(path, mode)
        self.modes[Path(path)] = mode

    def exe(self, relative, body="#!/bin/sh\n"):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding="utf-8", newline="\n")
        self._chmod(path, 0o755)
        return str(path)

    def test_each_level_wins_over_the_next(self):
        self._posix()
        levels = [
            self.exe("path/ffmpeg"),
            self.exe("sys/usr/bin/ffmpeg"),
            self.exe("sys/usr/local/bin/ffmpeg"),
            self.exe("app/本地多模态/engines/ffmpeg/ffmpeg"),
            self.exe("components/engines/ffmpeg/ffmpeg"),
        ]
        os.environ["OWLAGENT_FFMPEG_BIN"] = explicit = self.exe("自己指定的/ffmpeg")
        for expected in [explicit, *reversed(levels)]:
            self.assertEqual(toolpaths.find("ffmpeg"), expected)
            os.unlink(expected)
        self.assertIsNone(toolpaths.find("ffmpeg"))
        self.assertEqual(toolpaths.ffmpeg(), "ffmpeg", "都没有时返回裸名，由调用方探测后如实提示")

    def test_file_without_execute_permission_is_not_a_program(self):
        self._posix()
        broken = self.exe("components/engines/ffmpeg/ffmpeg")
        self._chmod(broken, 0o644)
        fallback = self.exe("path/ffmpeg")
        self.assertEqual(toolpaths.find("ffmpeg"), fallback)

    def test_components_folder_defaults_to_beside_app_data(self):
        self.assertEqual(toolpaths.components_dir({"OWLAGENT_APP_DATA": "/data/app"}), Path("/data/components"))
        self.assertEqual(toolpaths.components_dir({}), self.root / ".owlagent" / "components")
        self.assertEqual(toolpaths.components_dir({"OWLAGENT_COMPONENTS_DIR": "~/组件"}), self.root / "组件")

    def test_explicit_multimodal_folder_is_the_only_one_searched(self):
        relative = "engines/ffmpeg/ffmpeg.exe" if os.name == "nt" else "engines/ffmpeg/ffmpeg"
        normal = self.exe((self.app / "本地多模态" if os.name == "nt" else self.components) / relative)
        self.assertEqual(toolpaths.ffmpeg(), normal)
        mine = self.exe("另放/" + relative)
        roots = toolpaths.multimodal_roots()
        os.environ["OWLAGENT_LOCAL_MM_DIR"] = "   "
        self.assertEqual(toolpaths.multimodal_roots(), roots)
        os.environ["OWLAGENT_LOCAL_MM_DIR"] = f"  {self.root / '另放'}  "
        self.assertEqual(toolpaths.multimodal_roots(), [self.root / "另放"])
        os.environ["OWLAGENT_LOCAL_MM_DIR"] = str(self.root / "另放")
        self.assertEqual(toolpaths.ffmpeg(), mine)
        os.unlink(mine)
        self.assertEqual(toolpaths.ffmpeg(), "ffmpeg")

    def test_newest_of_several_side_by_side_versions(self):
        self._posix()
        for version in ("7.6", "25.8", "26.8", "26.10"):
            self.exe(f"sys/opt/libreoffice{version}/program/soffice")
        self.assertIn("libreoffice26.10/", toolpaths.find("soffice", platform="linux"))

    def test_snap_programs_come_last(self):
        """snap 版读不到 ~/.owlagent：有别的就不用它。"""
        self._posix()
        wrapper = "#!/bin/sh\nexec /snap/bin/libreoffice \"$@\"\n"
        self.exe("sys/usr/local/bin/soffice", wrapper)
        snap = str(self.root / "sys/usr/local/bin/soffice")
        self.assertEqual(toolpaths.find("soffice"), snap)
        real = self.exe("path/soffice")
        self.assertEqual(toolpaths.find("soffice"), real)

    def test_invalid_poppler_path_keeps_the_remaining_search_order(self):
        self._posix()
        sibling = self.exe("其他目录/bin/pdfinfo")
        bundled = self.exe("components/vendor/poppler/bin/pdfinfo")
        fallback = self.exe("path/pdfinfo")
        missing = self.root / "其他目录" / "不存在"
        os.environ["OWLAGENT_POPPLER"] = str(missing)
        self.assertEqual(toolpaths.candidates("pdfinfo"), [("env", sibling), ("bundled", bundled), ("path", fallback)])
        expected = [("bundled", bundled), ("path", fallback)]
        invalid = self.root / "其他目录" / "无权访问"
        os.environ["OWLAGENT_POPPLER"] = str(invalid)
        real_stat = toolpaths.os.stat

        def fail_stat(file, *args, **kwargs):
            if str(file) == str(invalid):
                raise OSError(code, os.strerror(code))
            return real_stat(file, *args, **kwargs)

        for code in (errno.EACCES, errno.EIO, errno.ENOTDIR, errno.ELOOP):
            with self.subTest(code=code), mock.patch.object(toolpaths.os, "stat", side_effect=fail_stat):
                self.assertEqual(toolpaths.candidates("pdfinfo"), expected)
        os.environ["OWLAGENT_POPPLER"] = str(Path(sibling) / "bin")
        self.assertEqual(toolpaths.candidates("pdfinfo"), expected)
        if os.name != "nt":
            invalid.symlink_to(invalid)
            os.environ["OWLAGENT_POPPLER"] = str(invalid)
            self.assertEqual(toolpaths.candidates("pdfinfo"), expected)

    def test_poppler_variable_may_name_a_folder_or_one_of_the_tools(self):
        for name in ("pdfinfo", "pdftotext"):
            self.exe(f"我的poppler/bin/{name}")
        for value in ("我的poppler", "我的poppler/bin", "我的poppler/bin/pdfinfo"):
            os.environ["OWLAGENT_POPPLER"] = str(self.root / value)
            self.assertEqual(toolpaths.find("pdftotext"), str(self.root / "我的poppler/bin/pdftotext"), value)

        # 位置表中的 {exe} 是占位符，根目录里的同名字符必须保留。
        for folder in ["工具 {exe}"] + (["工具*"] if os.name != "nt" else []):
            other = folder.replace("{exe}", "pdfinfo").replace("*", "9")
            exact = self.exe(f"{folder}/bin/pdfinfo")
            bundled = self.exe(f"{folder}/vendor/poppler/bin/pdfinfo")
            self.exe(f"{other}/bin/pdfinfo")
            self.exe(f"{other}/vendor/poppler/bin/pdfinfo")
            os.environ["OWLAGENT_POPPLER"] = os.environ["OWLAGENT_COMPONENTS_DIR"] = str(self.root / folder)
            self.assertEqual(toolpaths.candidates("pdfinfo"), [("env", exact), ("bundled", bundled)])
            Path(exact).unlink()
            self.assertEqual(toolpaths.candidates("pdfinfo"), [("bundled", bundled)])
            Path(bundled).unlink()
            self.assertEqual(toolpaths.candidates("pdfinfo"), [])

    def test_complete_ffmpeg_preferred_among_system_ones(self):
        """系统里两份 ffmpeg 并存时，用编码器和字幕滤镜齐全的那份；只有一份就直接用、不多起进程。"""
        self._posix()
        def fake(relative, encoders, filters):
            listing = "case \"$2\" in -encoders) printf '%s';; -filters) printf '%s';; esac\n"
            return self.exe(relative, "#!/bin/sh\n" + listing % (
                "".join(f" V....D {name} x\\n" for name in encoders), "".join(f" .. {name} V->V x\\n" for name in filters)))

        if os.name == "nt":
            from owlagent_engine import procutil

            self.assertIsNotNone(self.git, "运行 POSIX 夹具需要 Git for Windows")
            shell = Path(self.git).resolve().parents[1] / "usr/bin/sh.exe"
            self.assertTrue(shell.is_file(), "未找到 Git for Windows 的 sh.exe")
            run = procutil.run

            def run_script(argv, **kwargs):
                return run([str(shell), *argv], env={"SystemRoot": self.system, "PATH": str(shell.parent),
                                                    "HOME": str(self.root), "TEMP": str(self.root),
                                                    "TMP": str(self.root), "OWLAGENT_WER_DUMPS": "0"}, **kwargs)

            patch = mock.patch.object(procutil, "run", run_script)
            patch.start()
            self.addCleanup(patch.stop)
        lean = fake("sys/usr/local/bin/ffmpeg", ["libx264", "aac"], [])
        with mock.patch.object(toolpaths, "ffmpeg_lacks", side_effect=AssertionError("只有一份时不该探测")):
            self.assertEqual(toolpaths.ffmpeg(), lean)
        full = fake("sys/usr/bin/ffmpeg", ["libx264", "aac", "libmp3lame"], ["subtitles"])
        self.assertEqual(toolpaths.ffmpeg_lacks(lean), ["libmp3lame", "subtitles"])
        self.assertEqual(toolpaths.ffmpeg(), full)

    def test_ffprobe_follows_ffmpeg_then_its_own_search(self):
        suffix = ".exe" if os.name == "nt" else ""
        ffmpeg = self.exe("components/engines/ffmpeg/ffmpeg" + suffix)
        elsewhere = self.exe("path/ffprobe" + suffix)
        fallback = videoqa._ffprobe_bin(ffmpeg)
        if os.name == "nt":
            self.assertEqual(fallback, "ffprobe")
            located = shutil.which(fallback)
            self.assertIsNotNone(located)
            self.assertTrue(os.path.samefile(located, elsewhere))
        else:
            self.assertEqual(fallback, elsewhere)
        beside = self.exe("components/engines/ffmpeg/ffprobe" + suffix)
        self.assertEqual(videoqa._ffprobe_bin(ffmpeg), beside)
        os.environ["OWLAGENT_FFPROBE_BIN"] = elsewhere
        self.assertEqual(videoqa._ffprobe_bin(ffmpeg), elsewhere)

    def test_missing_program_says_how_to_install_on_this_system(self):
        self._posix()
        for module in toolpaths.SPEC["modules"]:
            text = toolpaths.install_hint(module, "双击 一键配置.exe")
            self.assertNotIn(".exe", text)
            self.assertNotIn(".cmd", text)
        self.assertIn("install-optional.mjs\" media", toolpaths.install_hint("media", ""))
        self.assertIn("install-optional.mjs\" media", screencut.no_ffmpeg_text("无法导出成片"))
        self.assertIn(str(self.components), toolpaths.install_hint("animation", ""), "不能自动装的，要说清自备的放哪")


class TestWindowsOrder(unittest.TestCase):
    """Windows：环境变量 → 「本地多模态」里的 ffmpeg.exe → PATH，与原来一致。"""

    def test_ffmpeg(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(toolpaths, "APP_ROOT", Path(tmp)), \
                mock.patch.object(toolpaths, "WINDOWS", True), mock.patch.dict(os.environ, {}, clear=False):
            for name in ("OWLAGENT_FFMPEG_BIN", "OWLAGENT_LOCAL_MM_DIR"):
                os.environ.pop(name, None)
            self.assertEqual(toolpaths.ffmpeg(), "ffmpeg")
            bundled = Path(tmp, "本地多模态", "engines", "ffmpeg", "ffmpeg.exe")
            bundled.parent.mkdir(parents=True)
            bundled.write_bytes(b"")
            self.assertEqual(toolpaths.ffmpeg(), str(bundled))
            os.environ["OWLAGENT_FFMPEG_BIN"] = __file__
            self.assertEqual(toolpaths.ffmpeg(), __file__)
            self.assertEqual(toolpaths.install_hint("media", "原文案"), "原文案")


class TestRealFfmpeg(unittest.TestCase):
    def test_installed_ffmpeg_is_found_and_runs(self):
        """这台机器真装了 ffmpeg 时：找得到、跑得起来、ffprobe 也配得上。"""
        found = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(found):
            self.skipTest("本机没有 ffmpeg")
        self.assertEqual(toolpaths.ffmpeg_lacks(found), [], "这份 ffmpeg 缺必需的编码器或滤镜")
        self.assertGreater(screencut._ff_major(found), 3)
        done = subprocess.run([videoqa._ffprobe_bin(found), "-version"], capture_output=True, timeout=15)
        self.assertEqual(done.returncode, 0)


if __name__ == "__main__":
    unittest.main()
