# -*- coding: utf-8 -*-
"""文档抽字结果的磁盘缓存（2026-09-30 真机：搜文件单次 266~592 秒，大头是每个
Word/PDF 首次遇到要现场抽字、引擎进程一换就全部重来）。

这里钉住：
① 落盘再读＝命中（无模块级状态，磁盘往返即等价于「换了个进程」）；
② 文件动过（大小 / 改动时间）、或换带行号口径 → 键对不上、重抽；
③ 损坏条目当没缓存（绝不抛）、没配应用数据根就整体停用；
④ 单条字数封顶、目录占用超线按最久未用淘汰；
⑤ 接线：内存层清空（＝进程重启）后再取不重抽；真抽过的字双写磁盘。
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from owlagent_engine import tools  # noqa: E402  先导 tools（真实加载顺序）
from owlagent_engine import doctextcache as dtc  # noqa: E402
from owlagent_engine import fileread  # noqa: E402


def _key(path, size=10, mtime=1_000, ext="docx", rownums=False):
    return (os.path.normcase(str(path)), size, mtime, ext, bool(rownums))


class T(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="oa_dtc_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_APP_DATA": self._tmp})
        self._env.start()
        fileread._DOC_TEXT_CACHE.clear()
        fileread._DOC_TEXT_CACHE_CHARS["n"] = 0
        self._saved = {k: getattr(dtc, k) for k in ("MAX_FILES", "EVICT_TO", "MAX_TOTAL_BYTES", "MAX_TEXT_CHARS")}

    def tearDown(self):
        self._env.stop()
        for k, v in self._saved.items():
            setattr(dtc, k, v)
        import shutil

        shutil.rmtree(self._tmp, ignore_errors=True)

    def cache_dir(self):
        return os.path.join(self._tmp, "doc-text-cache")

    def test_1_disk_roundtrip_is_a_hit(self):
        k = _key("D:/somewhere/报告.docx")
        dtc.disk_put(k, "第一段正文。\n第二段正文。")
        p = dtc._entry_path(self.cache_dir(), k)
        old = os.stat(p).st_mtime - 1800
        os.utime(p, (old, old))  # 假装它很久没被用过
        self.assertEqual(dtc.disk_get(k), "第一段正文。\n第二段正文。")
        self.assertGreater(os.stat(p).st_mtime, old, "命中即续命：文件时间＝最后使用时刻，清退按它排")

    def test_2_changed_file_or_other_variant_misses(self):
        k = _key("D:/a.docx", size=10, mtime=1_000)
        dtc.disk_put(k, "这份是原键的正文内容。")
        self.assertIsNone(dtc.disk_get(_key("D:/a.docx", size=11, mtime=1_000)), "大小变了必须重抽")
        self.assertIsNone(dtc.disk_get(_key("D:/a.docx", size=10, mtime=2_000)), "改动时间变了必须重抽")
        self.assertIsNone(dtc.disk_get(_key("D:/b.docx", size=10, mtime=1_000)), "换了文件必须重抽")
        self.assertIsNone(dtc.disk_get(_key("D:/a.docx", size=10, mtime=1_000, rownums=True)), "带行号是另一个条目")
        self.assertEqual(dtc.disk_get(k), "这份是原键的正文内容。", "原键不受影响")

    def test_3_corrupt_entry_is_a_quiet_miss(self):
        k = _key("D:/坏.docx")
        dtc.disk_put(k, "这是一条会被写坏的正常条目。")
        p = dtc._entry_path(self.cache_dir(), k)
        self.assertTrue(os.path.exists(p), "样本够长、确实落了盘")
        with open(p, "w", encoding="utf-8") as f:
            f.write("{not json")
        self.assertIsNone(dtc.disk_get(k))
        with open(p, "w", encoding="utf-8") as f:
            json.dump({"k": ["别的键"], "t": "串了"}, f)
        self.assertIsNone(dtc.disk_get(k), "键对不上的条目当没缓存")

    def test_4_caps(self):
        self.assertIsNone(dtc.disk_get(_key("D:/x.docx")))
        dtc.disk_put(_key("D:/短.docx"), "太短")
        self.assertIsNone(dtc.disk_get(_key("D:/短.docx")), "过短的说明性文字不值得占盘")
        long_text = "字" * (dtc.MAX_TEXT_CHARS + 1)
        dtc.disk_put(_key("D:/长.docx"), long_text)
        self.assertIsNone(dtc.disk_get(_key("D:/长.docx")), "超单条上限不缓存")

    def test_5_no_app_data_disables_everything(self):
        env = mock.patch.dict(os.environ, {"OWLAGENT_APP_DATA": ""})
        env.start()
        try:
            dtc.disk_put(_key("D:/y.docx"), "没有数据根时的一段正文。")
            self.assertIsNone(dtc.disk_get(_key("D:/y.docx")))
        finally:
            env.stop()

    def test_6_sweep_evicts_oldest_first(self):
        # 2026-10-18：原先边写边把 MAX_FILES 压到 5——第 6 条写入时**写盘路径自己就清退了一轮**，
        # 于是下面 os.utime 撞上已被删掉的文件（FileNotFoundError，分片跑偶发红，单跑又不复现）。
        # 现在写入阶段先把上限放宽，写完、造好 mtime 再压低上限手动 _sweep：测的仍是「超线后按最久未用删」。
        dtc.MAX_FILES = 999
        dtc.EVICT_TO = 2
        d = self.cache_dir()
        os.makedirs(d, exist_ok=True)
        names = []
        for i in range(6):  # 6 条，等下把上限压到 5 才轮到清退
            k = _key("D:/f%d.docx" % i)
            dtc.disk_put(k, "第 %d 号文档的一段正文内容。" % i)
            names.append(dtc._entry_path(d, k))
        base = 1_000_000
        for i, p in enumerate(names):  # 越早写入的越「久未用」
            self.assertTrue(os.path.exists(p), "写入阶段不该被清退（上限还是 999）")
            os.utime(p, (base + i, base + i))
        dtc.MAX_FILES = 5  # 压低上限，下面手动清退
        dtc._sweep(d)
        left = {os.path.basename(p) for p in names if os.path.exists(p)}
        self.assertEqual(len(left), 2, "超线后按最久未用删到 EVICT_TO")
        self.assertTrue(os.path.exists(names[-1]), "最新用的留下")
        self.assertFalse(os.path.exists(names[0]), "最久没用的先删")

    def test_7_sweep_by_total_bytes(self):
        k = _key("D:/占盘.docx")
        dtc.disk_put(k, "占用超过总字节上限的一条正文。")
        d = self.cache_dir()
        p = dtc._entry_path(d, k)
        self.assertTrue(os.path.exists(p))
        dtc.MAX_FILES = 99
        dtc.EVICT_TO = 0
        dtc.MAX_TOTAL_BYTES = 1  # 落盘之后再压线上限，免得写入时的抽查当场清掉
        dtc._sweep(d)
        self.assertFalse(os.path.exists(p), "总字节超线也要删到线内")

    def test_8_stale_tmp_cleaned_by_sweep(self):
        d = self.cache_dir()
        os.makedirs(d, exist_ok=True)
        tmp = os.path.join(d, "deadbeef.json.tmp-123")
        with open(tmp, "w", encoding="utf-8") as f:
            f.write("half")
        old = os.stat(tmp).st_mtime - 7200
        os.utime(tmp, (old, old))
        dtc._sweep(d)
        self.assertFalse(os.path.exists(tmp), "写了一半超过一小时的临时件按废弃物清走")


class TestWiring(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="oa_dtcw_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_APP_DATA": os.path.join(self._tmp, "app")})
        self._env.start()
        fileread._DOC_TEXT_CACHE.clear()
        fileread._DOC_TEXT_CACHE_CHARS["n"] = 0
        import docx

        self._docx = docx
        p = os.path.join(self._tmp, "biz_doc.docx")
        d = self._docx.Document()
        d.add_paragraph("台铃电动车的续航参数与价格要点")
        d.save(p)
        self._p = p
        self._real = tools._extract_office_text
        self._n = {"n": 0}

    def tearDown(self):
        tools._extract_office_text = self._real
        self._env.stop()
        import shutil

        shutil.rmtree(self._tmp, ignore_errors=True)

    def _counting(self):
        def wrap(f, ext, rownums=False):
            self._n["n"] += 1
            return self._real(f, ext, rownums=rownums)

        return wrap

    def test_8_memory_cleared_still_no_reextract(self):
        tools._extract_office_text = self._counting()
        a = fileread._cached_office_text(self._p, "docx", False)
        self.assertEqual(self._n["n"], 1)
        fileread._DOC_TEXT_CACHE.clear()  # ＝引擎进程换了、内存缓存清零
        fileread._DOC_TEXT_CACHE_CHARS["n"] = 0
        b = fileread._cached_office_text(self._p, "docx", False)
        self.assertEqual(self._n["n"], 1, "磁盘层命中，不再重抽——这就是本模块存在的意义")
        self.assertEqual(a, b)

    def test_9_edited_file_reextracts_and_rownums_variants_split(self):
        tools._extract_office_text = self._counting()
        fileread._cached_office_text(self._p, "docx", True)
        fileread._cached_office_text(self._p, "docx", False)
        self.assertEqual(self._n["n"], 2, "带行号 / 不带行号各抽一次")
        fileread._DOC_TEXT_CACHE.clear()
        fileread._DOC_TEXT_CACHE_CHARS["n"] = 0
        fileread._cached_office_text(self._p, "docx", True)
        fileread._cached_office_text(self._p, "docx", False)
        self.assertEqual(self._n["n"], 2, "两个口径都命中磁盘层")
        d = self._docx.Document()
        d.add_paragraph("新增的一段：改过文件")
        d.save(self._p)
        fileread._cached_office_text(self._p, "docx", False)
        self.assertEqual(self._n["n"], 3, "文件改过（大小 / 时间变了）必须重抽")


if __name__ == "__main__":
    unittest.main()
