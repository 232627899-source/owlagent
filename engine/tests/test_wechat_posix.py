# -*- coding: utf-8 -*-
"""微信资料在 macOS / Linux 上：明文附件能归集（不需要钥匙）；聊天正文取不到钥匙，如实说清并给出能走的路；
系统不让读时说怎么授权；视频画面用与剪辑同一处定位的 ffmpeg。目录是照公开的安装位置在临时主目录里搭的。"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import tools  # noqa: F401  先导 tools（真实加载顺序）
from chatlog_organizer import run_wechat, wechat_locate, wechat_materials

ACCOUNT = "wxid_demo"


class _Home(unittest.TestCase):
    def setUp(self):
        self.home = os.path.realpath(tempfile.mkdtemp(prefix="owl-wx-"))
        self.addCleanup(shutil.rmtree, self.home, True)
        clean = {k: v for k, v in os.environ.items() if k != "XDG_CONFIG_HOME"}
        env = mock.patch.dict(os.environ, dict(clean, HOME=self.home, USERPROFILE=self.home), clear=True)
        env.start()
        self.addCleanup(env.stop)

    def _account(self, root):
        base = Path(self.home, root, ACCOUNT)
        (base / "db_storage" / "message").mkdir(parents=True)
        (base / "db_storage" / "message" / "message_0.db").write_bytes(b"locked database")
        files = base / "msg" / "file" / "2026-11"
        files.mkdir(parents=True)
        (files / "报价单.txt").write_text("报价 100 元", encoding="utf-8")
        return str(base.parent)

    def _on(self, platform):
        p = mock.patch.object(wechat_locate.sys, "platform", platform)
        p.start()
        self.addCleanup(p.stop)


class TestFindData(_Home):
    PLACES = (("darwin", "Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files"),
              ("linux", "Documents/xwechat_files"), ("linux", "文档/xwechat_files"), ("linux", ".var/app/com.tencent.WeChat/Documents/xwechat_files"))

    def test_attachments_are_collected_and_database_is_left_alone(self):
        for platform, place in self.PLACES:
            with self.subTest(place=place), mock.patch.object(wechat_locate.sys, "platform", platform):
                root = self._account(place)
                found = wechat_locate.locate()
                self.assertEqual((found.status, found.data_roots), ("ok", [root]))
                dest = os.path.join(self.home, "整理结果")
                stats = wechat_materials.harvest_from_wechat(dest)
                self.assertEqual(stats.collected, 1)
                names = [p.name for p in Path(dest).rglob("*") if p.is_file()]
                self.assertTrue(any("报价单" in n for n in names), names)
                self.assertFalse([n for n in names if n.endswith(".db")], "加密的聊天库不拷")
                shutil.rmtree(dest)
                shutil.rmtree(os.path.join(self.home, place.split("/")[0]))

    def test_linux_documents_folder_from_desktop_settings(self):
        self._on("linux")
        conf = Path(self.home, ".config")
        conf.mkdir()
        (conf / "user-dirs.dirs").write_text('XDG_DESKTOP_DIR="$HOME/桌面"\nXDG_DOCUMENTS_DIR="$HOME/我的文稿"\n', encoding="utf-8")
        root = self._account("我的文稿/xwechat_files")
        self.assertEqual(wechat_locate.locate().data_roots, [root])

    def test_nothing_installed(self):
        for platform in ("darwin", "linux"):
            with mock.patch.object(wechat_locate.sys, "platform", platform):
                found = wechat_locate.locate()
                self.assertEqual(found.status, "no_data_dir")
                self.assertIn("告诉我", "".join(found.messages), "认不出就请用户给文件夹")

    if os.name != "nt":
        def test_blocked_by_system_is_told_apart_from_missing(self):
            self._on("darwin")
            self._account(self.PLACES[0][1])
            real = os.listdir

            def blocked(path="."):
                if "com.tencent.xinWeChat" in str(path):
                    raise PermissionError(1, "Operation not permitted", str(path))
                return real(path)

            with mock.patch.object(wechat_locate.os, "listdir", blocked):
                found = wechat_locate.locate()
            self.assertEqual(found.status, "no_permission")
            self.assertIn("不让读", found.messages[0])
            self.assertEqual("隐私与安全性" in found.messages[0], sys.platform == "darwin")


class TestChatText(_Home):
    def test_says_plainly_what_cannot_be_done_and_what_can(self):
        for platform in ("darwin", "linux"):
            with mock.patch.object(wechat_locate.sys, "platform", platform), \
                    mock.patch.object(run_wechat, "acquire_keys", side_effect=AssertionError("不该去碰取钥")), \
                    mock.patch.object(run_wechat, "_restart_wechat", side_effect=AssertionError("更不该去关用户的微信")):
                with self.assertRaises(RuntimeError) as cm:
                    run_wechat.gather_messages(restart_client=True)
            for want in ("只有 Windows 版能做", "微信资料整理", "organize_materials"):
                self.assertIn(want, str(cm.exception))


class TestVideoFrames(_Home):
    if os.name != "nt":
        def test_uses_the_shared_ffmpeg_lookup(self):
            """原先自己拼路径少退一级目录：随包的 ffmpeg 找不到，视频画面悄悄丢掉、也没有提示。"""
            fake = Path(self.home, "ffmpeg")
            fake.write_text("#!/bin/sh\nfor last; do :; done\ncase \"$last\" in\n"
                            "*.jpg) printf '\\377\\330画面' > \"$last\";;\n*) echo '  Duration: 00:00:10.00, start' >&2; exit 1;;\nesac\n", encoding="utf-8")
            fake.chmod(0o755)
            video = Path(self.home, "演示 视频.mp4")
            video.write_bytes(b"x")
            with mock.patch("owlagent_engine.screencut._ffmpeg_bin", return_value=str(fake)):
                frames = wechat_materials._video_keyframes(video, 3)
            self.assertEqual(len(frames), 3)


if __name__ == "__main__":
    unittest.main()
