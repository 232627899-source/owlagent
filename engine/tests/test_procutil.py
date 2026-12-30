# -*- coding: utf-8 -*-
"""procutil：子进程统一隐藏控制台窗口（Windows 无窗口引擎下不闪黑窗）。
真机实证：无控制台父进程 spawn 控制台子程序，Windows 会给子进程新配可见控制台窗。"""
import os
import subprocess
import sys
import unittest
from unittest import mock

from owlagent_engine import procutil


class TestProcutilHiddenKwargs(unittest.TestCase):
    def test_sets_flag_on_nt(self):
        kw = procutil.hidden_kwargs({})
        if os.name == "nt":
            self.assertEqual(kw.get("creationflags"), 0x08000000, "Windows 下必须带 CREATE_NO_WINDOW")
        else:
            self.assertNotIn("creationflags", kw)

    def test_respects_existing_flags(self):
        """已有 creationflags（如刻意 DETACHED 的）尊重原值，绝不覆盖。"""
        kw = procutil.hidden_kwargs({"creationflags": 0x00000008})
        self.assertEqual(kw.get("creationflags"), 0x00000008)

    def test_run_really_hides_console(self):
        """真跑：经 procutil 起的子进程拿不到控制台窗口（pythonw 级实证同口径）。"""
        code = "import ctypes;print(ctypes.windll.kernel32.GetConsoleWindow())" if os.name == "nt" else "print(0)"
        p = procutil.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=30)
        self.assertEqual(p.returncode, 0)
        self.assertEqual(p.stdout.strip(), "0", "经 procutil 起的子进程必须没有控制台窗口（不闪黑窗）")

    def test_linked_media_does_not_force_a_lower_windows_priority(self):
        # Windows 满载时，被强制降级的 ffprobe 读一秒音频也会超时。
        # 仍隐藏窗口、登记生命周期；调用方显式选择的进程标志须原样保留。
        child = mock.MagicMock(pid=123, returncode=0)
        child.__enter__.return_value = child
        child.communicate.return_value = (b"ok", b"")
        with mock.patch.object(procutil.os, "name", "nt"), \
                mock.patch.object(procutil, "CREATE_NO_WINDOW", 0x08000000), \
                mock.patch.object(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0x4000, create=True), \
                mock.patch.object(subprocess, "Popen", return_value=child) as start, \
                mock.patch.object(procutil, "link_child") as link:
            for exe, extra, expected in [
                ("ffprobe.exe", {}, 0x08000000),
                ("ffmpeg.exe", {}, 0x08000000),
                ("ffmpeg.exe", {"creationflags": 0x08000020}, 0x08000020),
                ("ffmpeg.exe", {"creationflags": 0x08004000}, 0x08004000),
            ]:
                result = procutil._run_linked([exe], timeout=2, **extra)
                self.assertEqual(result.stdout, b"ok")
                self.assertEqual(start.call_args.kwargs["creationflags"], expected)
                link.assert_called_with(child)


class TestMediaModulesUseProcutil(unittest.TestCase):
    """源门禁：媒体/转写模块 spawn 控制台程序必须走 procutil（谁裸写 subprocess.run 谁就会把黑窗闪回来）。"""

    def _src(self, name):
        import inspect
        from owlagent_engine import screencut, videotranscribe
        mod = {"screencut": screencut, "videotranscribe": videotranscribe}[name]
        return inspect.getsource(mod)

    def test_screencut_no_bare_run(self):
        src = self._src("screencut")
        self.assertNotIn("subprocess.run(", src, "screencut 必须统一走 procutil.run（不许裸 subprocess.run 闪黑窗）")
        self.assertIn("procutil.run(", src)

    def test_videotranscribe_no_bare_run(self):
        src = self._src("videotranscribe")
        self.assertNotIn("subprocess.run(", src, "videotranscribe 必须统一走 procutil.run")
        self.assertIn("procutil.run(", src)


if __name__ == "__main__":
    unittest.main()
