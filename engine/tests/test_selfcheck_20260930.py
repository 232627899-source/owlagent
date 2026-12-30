# -*- coding: utf-8 -*-
"""2026-09-30 本机自检小修集的行为测试：
F-01 tiff 能读（白名单 + 文件头认形 + 喂视觉前转 PNG）；F-02 set_cell 整行内容提醒；
F-03 插列对齐预览含尾行与总行数；F-07 空文件夹批量抠图短路；F-09 规则包措辞不写死「三包」。"""
import io
import tempfile
import unittest
from pathlib import Path

from owlagent_engine import tools  # noqa: F401 环形导入惯例
from owlagent_engine import attachops, cutouttools, docedit_ops, fileread, prompt


def _tiff_bytes(w=60, h=30):
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (w, h), "white").save(buf, format="TIFF")
    return buf.getvalue()


class TestTiffReadable(unittest.TestCase):
    """F-01：tiff 按图片读。"""

    def test_in_whitelist(self):
        self.assertIn("tiff", attachops._ATTACH_IMG_EXTS)
        self.assertIn("tif", attachops._ATTACH_IMG_EXTS)

    def test_sniff_tiff_from_wrong_ext(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "伪装文本.txt"
            p.write_bytes(_tiff_bytes())
            self.assertEqual(fileread._sniff_real_ext(p, "txt"), "tiff")
            self.assertIn("tiff", fileread._REAL_KIND_CN)

    def test_tiff_becomes_png_data_url(self):
        urls, seg = attachops._split_long_image_for_vision(_tiff_bytes())
        self.assertTrue(urls and urls[0].startswith("data:image/png;base64,"), "喂视觉前已转 PNG")

    def test_cutout_counts_tiff(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "立绘.tiff").write_bytes(_tiff_bytes())
            files, sniffed, fakes = cutouttools._batch_images(Path(d))
            self.assertEqual(len(files), 1, "批量抠图把 tiff 数进要处理的图")


class TestSetCellWholeRowNote(unittest.TestCase):
    """F-02：一格收进一整行内容 → 提醒（照写不拦）。"""

    def _surgery(self, value, cell="B2"):
        import openpyxl

        wb = openpyxl.Workbook()
        ws = wb.active
        ws.append(["区域", "销量", "增长率"])
        ws.append(["华东", 1200, "12%"])
        buf = io.BytesIO()
        wb.save(buf)
        notes = set()
        out = docedit_ops._xlsx_zip_surgery(buf.getvalue(), [
            {"op": "set_cell", "sheet": ws.title, "cell": cell, "value": value}], notes)
        return out, notes

    def test_whole_row_gets_note(self):
        out, notes = self._surgery("华东, 销量1200, 增长率12%")
        self.assertIsNotNone(out, "照写不拦")
        joined = "；".join(notes)
        self.assertIn("像是一整行内容", joined)
        self.assertIn("insert_row", joined)

    def test_normal_value_no_note(self):
        out, notes = self._surgery("华南")
        self.assertIsNotNone(out)
        self.assertFalse(any("一整行" in n for n in notes))


class TestInsertColPreviewTail(unittest.TestCase):
    """F-03：长表插列的预览含尾行与总行数。"""

    def test_preview_has_last_row_and_count(self):
        import openpyxl

        wb = openpyxl.Workbook()
        ws = wb.active
        ws.append(["区域", "销量"])
        for i in range(2, 8):
            ws.append([f"区域{i}", 100 + i])
            ws.cell(row=i, column=3, value=f"负责人{i}")  # 插列后已写入的值（预览读这列）
        note = docedit_ops._xlsx_col_check(ws, 3, 2, 6, 7)
        self.assertIn("共写 6 行", note)
        self.assertIn("C7", note, "尾行（第 7 行）要在预览里")

    def test_short_table_preview_unchanged_shape(self):
        import openpyxl

        wb = openpyxl.Workbook()
        ws = wb.active
        ws.append(["区域", "销量"])
        ws.append(["华东", 1200])
        ws.cell(row=2, column=3, value="王经理")
        note = docedit_ops._xlsx_col_check(ws, 3, 2, 1, 2)
        self.assertIn("共写 1 行", note)


class TestCutoutEmptyFolder(unittest.TestCase):
    """F-07：空文件夹短路。"""

    def test_dry_run_says_no_images(self):
        with tempfile.TemporaryDirectory() as d:
            r = cutouttools.tool_cutout_batch({"dir": d, "dry_run": True})
            self.assertIn("没有图片", r)
            self.assertIn("不用抠", r)

    def test_real_run_no_empty_dir_created(self):
        with tempfile.TemporaryDirectory() as d:
            r = cutouttools.tool_cutout_batch({"dir": d})
            self.assertIn("没有图片", r)
            self.assertFalse((Path(d) / "抠图").exists(), "不建空的「抠图」子夹")


class TestRulePackWording(unittest.TestCase):
    """F-09：措辞不写死「三包」。"""

    def test_no_hardcoded_three(self):
        src = Path(prompt.__file__).read_text(encoding="utf-8")
        self.assertNotIn("只附了最相关的三包", src)
        self.assertIn("这里列的是还没附上的", src)


if __name__ == "__main__":
    unittest.main()
