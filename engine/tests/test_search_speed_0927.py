# -*- coding: utf-8 -*-
"""搜文件提速（2026-09-27·自检深挖：会话日志里一次搜桌面 375 秒、一个项目文件夹搜 Word/PDF 要两分多钟）——提速不减能力：
① 同一轮里再搜同一份 Word/Excel/PPT/PDF 直接用抽过的字；文件改过、换了一轮照常重抽；
② 第一次搜不再先白走一遍整棵树核对「目录变没变」（只走搜索那一遍）；同样的搜索再来一次照旧短路；
③ 进度按时间播，不再每 200 个文件一条；
④ 数据根库文件判定的快路：普通文件不再逐个解真实路径；库文件名、8.3 短名、软链照旧走完整判定（防线一点不松）。"""
import os
import shutil
import tempfile
import unittest
from unittest import mock

from owlagent_engine import tools  # noqa: F401  先导 tools（真实加载顺序）
from owlagent_engine import fileread, fsafety, roundreset


class _Ws(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_search_speed_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp, "OWLAGENT_APP_DATA": self.tmp})
        self._env.start()
        self._r = tools._ALLOW_FS_READ
        tools.set_fs_read(True)
        tools._SEARCH_SERVED.clear()
        roundreset.reset_round_state()

    def tearDown(self):
        tools.set_fs_read(self._r)
        tools._SEARCH_SERVED.clear()
        roundreset.reset_round_state()
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)


class TestDocTextCache(_Ws):
    def test_same_round_reuses_changed_file_and_new_round_reextract(self):
        from docx import Document

        p = os.path.join(self.tmp, "报价.docx")
        d = Document()
        d.add_paragraph("水产料的报价是每吨三千二")
        d.save(p)
        real = fileread._t._extract_office_text
        calls = []

        def counting(f, ext, rownums=False):
            calls.append(str(f))
            return real(f, ext, rownums=rownums)

        with mock.patch.object(tools, "_extract_office_text", side_effect=counting):
            a = tools.tool_search_files({"query": "水产料"})
            b = tools.tool_search_files({"query": "三千二"})
            self.assertIn("报价.docx", a)
            self.assertIn("报价.docx", b)
            self.assertEqual(len(calls), 1, "同一轮换个关键词再搜：直接用抽过的字")
            d.add_paragraph("新加的一段：鱼粉")
            d.save(p)
            os.utime(p, (os.path.getatime(p), os.path.getmtime(p) + 5))
            c = tools.tool_search_files({"query": "鱼粉"})
            self.assertIn("报价.docx", c, "文件改过：对不上缓存、照常重抽")
            self.assertEqual(len(calls), 2)
            roundreset.reset_round_state()
            tools._SEARCH_SERVED.clear()
            tools.tool_search_files({"query": "水产料"})
            self.assertEqual(len(calls), 2, "换了一轮再搜：文件没改，照样用抽过的字（本机自检 F-05：隔几轮再搜不再从头抽）")

    def test_cap_respected(self):
        fileread._DOC_TEXT_CACHE.clear()
        fileread._DOC_TEXT_CACHE_CHARS["n"] = 0
        with mock.patch.object(fileread, "_DOC_TEXT_CACHE_MAX", 5), mock.patch.object(tools, "_extract_office_text", return_value="超过五个字的一段文字"):
            p = os.path.join(self.tmp, "x.docx")
            with open(p, "wb") as fh:
                fh.write(b"x")
            fileread._cached_office_text(fileread.Path(p) if hasattr(fileread, "Path") else p, "docx", False)
        self.assertEqual(dict(fileread._DOC_TEXT_CACHE), {}, "单份就超过总量：不往里放（照常现抽）")

    def test_lru_drops_oldest(self):
        fileread._DOC_TEXT_CACHE.clear()
        fileread._DOC_TEXT_CACHE_CHARS["n"] = 0
        paths = []
        for i in range(3):
            p = os.path.join(self.tmp, "d%d.docx" % i)
            with open(p, "wb") as fh:
                fh.write(b"x" * (i + 1))
            paths.append(p)
        with mock.patch.object(fileread, "_DOC_TEXT_CACHE_MAX", 12), \
                mock.patch.object(tools, "_extract_office_text", side_effect=lambda f, ext, rownums=False: "六个字的文字"):
            fileread._cached_office_text(paths[0], "docx", False)
            fileread._cached_office_text(paths[1], "docx", False)
            fileread._cached_office_text(paths[0], "docx", False)  # 用过一次：变成最近用的
            fileread._cached_office_text(paths[2], "docx", False)  # 超了：丢最久没用的那份（第二份）
        kept = {k[0] for k in fileread._DOC_TEXT_CACHE}
        self.assertIn(os.path.normcase(paths[0]), kept)
        self.assertIn(os.path.normcase(paths[2]), kept)
        self.assertNotIn(os.path.normcase(paths[1]), kept, "最久没用的先丢")
        self.assertLessEqual(fileread._DOC_TEXT_CACHE_CHARS["n"], 12)


class TestLazyFingerprint(_Ws):
    def test_first_search_walks_once_and_repeat_short_circuits(self):
        for i in range(30):
            with open(os.path.join(self.tmp, "f%02d.txt" % i), "w", encoding="utf-8") as f:
                f.write("第 %d 个文件，含关键词苹果\n" % i)
        real_walk = fsafety.walk_for_read
        walks = []

        def counting_walk(top, *a, **k):
            walks.append(str(top))
            return real_walk(top, *a, **k)

        with mock.patch.object(fsafety, "walk_for_read", side_effect=counting_walk):
            first = tools.tool_search_files({"query": "苹果"})
            self.assertEqual(len(walks), 1, "第一次搜只走搜索那一遍")
            second = tools.tool_search_files({"query": "苹果"})
        self.assertIn("f00.txt", first)
        self.assertIn("刚在这个目录完整搜过一遍", second, "同样的搜索再来一次：照旧短路")
        self.assertEqual(len(walks), 2, "复搜只多走一遍核对目录变没变")
        with open(os.path.join(self.tmp, "新文件.txt"), "w", encoding="utf-8") as f:
            f.write("苹果又来了")
        third = tools.tool_search_files({"query": "苹果"})
        self.assertIn("新文件.txt", third, "目录变了：照常重搜，新结果不挡")

    def test_progress_is_throttled(self):
        for i in range(600):
            with open(os.path.join(self.tmp, "g%03d.txt" % i), "w", encoding="utf-8") as f:
                f.write("内容 %d\n" % i)
        # 时钟固定住：按时间节流就一条都不播；按个数播（老毛病：每 200 个一条）就会冒出来——与机器忙不忙无关
        #   （原先按真时钟数「≤3 条」，两套全量同时跑、搜 600 个文件超过 4.5 秒就会播到 4 条而误红）
        with mock.patch.object(tools, "_task_status") as ts, mock.patch("owlagent_engine.fileread.time.monotonic", return_value=1000.0):
            tools.tool_search_files({"query": "内容"})
        self.assertEqual(ts.call_count, 0, "不再每 200 个文件播一条（按时间节流）")


class TestSensitiveFastPath(unittest.TestCase):
    def test_plain_file_skips_realpath_but_risky_names_do_not(self):
        seen = []
        real = os.path.realpath

        def spy(p, *a, **k):
            seen.append(p)
            return real(p, *a, **k)

        # 只数调用、不在替身里抛错：完整判定那一段自己兜着「解不开就放过」，抛错会被它吞掉、删了快路也照样绿
        with mock.patch.object(fsafety.os.path, "realpath", side_effect=spy):
            self.assertFalse(fsafety.is_sensitive_data_root(os.path.join(tempfile.gettempdir(), "普通文件.txt")))
        self.assertEqual(seen, [], "普通文件不该解真实路径（快路）")
        for risky in ("users.json", "USERS~1.JSO"):
            seen.clear()
            with mock.patch.object(fsafety.os.path, "realpath", side_effect=spy):
                fsafety.is_sensitive_data_root(os.path.join(tempfile.gettempdir(), risky))
            self.assertTrue(seen, "库文件名、8.3 短名照旧走完整判定：" + risky)

    def test_symlink_to_data_root_file_still_caught(self):
        root = tempfile.mkdtemp(prefix="oa_dr_")
        try:
            target = os.path.join(root, "users.json")
            with open(target, "w", encoding="utf-8") as fh:
                fh.write("{}")
            link = os.path.join(root, "sub", "看起来普通.txt")
            # 这台电脑不一定给建真软链（要开开发者模式）：用「它是软链、解开指向库文件」的替身，判定逻辑一个字不少地走一遍
            real_rp = os.path.realpath
            is_link = lambda p: os.path.normcase(os.path.abspath(str(p))) == os.path.normcase(os.path.abspath(link))  # noqa: E731
            with mock.patch.object(fsafety.os.path, "islink", side_effect=is_link), \
                    mock.patch.object(fsafety.os.path, "realpath", side_effect=lambda p, *a, **k: target if is_link(p) else real_rp(p, *a, **k)):
                self.assertTrue(fsafety.is_sensitive_data_root(link, data_root=root), "软链指向数据根库文件：照样拦")
            self.assertFalse(fsafety.is_sensitive_data_root(link, data_root=root), "不是软链的同名普通文件：快路放过")
        finally:
            shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
