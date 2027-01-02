# -*- coding: utf-8 -*-
"""9/27 云端「表格与检索三处硬伤」修复方案（F-08 / F-01 / F-02 / F-04）：
  ① 路径不存在、按名兜到别处的同名文件：读文件 / 文档转换 / 保版式翻译的回执首行明说「这是替代结果」（原路径、实际用的、在哪）；
     裸名兜回本对话上传的那份（兜底的本意）不打扰；真实存在的路径一个字不变；
  ② 拆表 / 合并认表头：本系统出的表第 1 行是标题条、表头在第 2 行——按列名拆不再「没这一列」、按列号拆不再把表头行拆成一份废表；
     找不到列说清表头在第几行、有哪些列；回执逐份读回核对过才说「表头一致、每一格都对得上」，对不上就明说；CSV 真能拆；
  ③ 搜内容也搜 Word / Excel / PPT / PDF：命中写明第几页 / 哪张表第几行 / 第几段；回执写明扫了几个文本、几个文档；
     没字 / 打不开 / 太大的点名；一个文档也没有时回执逐字照旧。"""
import base64
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import tools  # 先导 tools（真实加载顺序）
from owlagent_engine import docgen, docmerge, docsplit, fileread, pdfops


def _text(out):
    if isinstance(out, dict):
        return out.get("text", "")
    return out


class _Root(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="oa_c1_")
        self._old = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp
        self.root = Path(self._tmp)
        tools._UPLOADED_FILES.clear()
        tools._UPLOADED_PDFS.clear()
        tools._READ_SERVED.clear()
        tools._SEARCH_SERVED.clear()

    def tearDown(self):
        tools._UPLOADED_FILES.clear()
        tools._UPLOADED_PDFS.clear()
        tools._READ_SERVED.clear()
        tools._SEARCH_SERVED.clear()
        if self._old is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old
        shutil.rmtree(self._tmp, ignore_errors=True)


class TestSubstituteNote(_Root):
    """① 按名兜底用上别处同名文件：首行明说。"""

    def setUp(self):
        super().setUp()
        (self.root / "标准表测试.txt").write_text("根目录那份的内容A", encoding="utf-8")

    def test_missing_subfolder_reads_root_copy_with_first_line_note(self):
        out = _text(tools.tool_read_file({"path": "自检临时/标准表测试.txt"}))
        first, rest = out.split("\n", 1)
        self.assertTrue(first.startswith("⚠️ 这是替代结果"), first)
        self.assertIn("自检临时/标准表测试.txt", first, "原路径写明")
        self.assertIn("同名文件「标准表测试.txt」", first, "实际用的是哪份写明")
        self.assertIn("工作区根目录", first, "实际位置写明")
        self.assertIn("根目录那份的内容A", rest, "兜底照读（能力不砍）")

    def test_backslash_and_missing_folder_also_labeled(self):
        for p in ("自检临时\\标准表测试.txt", "生成格式测试文件夹\\标准表测试.txt"):
            out = _text(tools.tool_read_file({"path": p}))
            self.assertTrue(out.startswith("⚠️ 这是替代结果"), p)
            self.assertIn(p, out.split("\n", 1)[0])

    def test_bare_name_to_upload_is_not_disturbed(self):
        up = self.root / "_pending_uploads"
        up.mkdir()
        real = up / "汪总文档_0123456789ab.txt"
        real.write_text("上传的正文", encoding="utf-8")
        tools._UPLOADED_FILES.append({"name": "汪总文档.txt", "path": str(real), "ext": "txt"})
        out = _text(tools.tool_read_file({"path": "汪总文档.txt"}))
        self.assertNotIn("替代结果", out, "裸名兜回本对话上传的那份是兜底的本意，不打扰")
        self.assertTrue(out.startswith("【文件：汪总文档.txt"), out[:40])

    def test_same_stem_other_extension_is_labeled(self):
        up = self.root / "_pending_uploads"
        up.mkdir()
        real = up / "报告_0123456789ab.md"
        real.write_text("# 报告正文", encoding="utf-8")
        tools._UPLOADED_FILES.append({"name": "报告.md", "path": str(real), "ext": "md"})
        out = _text(tools.tool_read_file({"path": "报告.txt"}))
        first = out.split("\n", 1)[0]
        self.assertIn("主名相同、扩展名不同的文件「报告.md」", first)
        self.assertIn("本对话上传的附件", first)

    def test_existing_path_unchanged(self):
        out = _text(tools.tool_read_file({"path": "标准表测试.txt"}))
        self.assertNotIn("替代结果", out)
        self.assertTrue(out.startswith("【文件：标准表测试.txt"))

    def test_line_read_labels_once(self):
        out = _text(tools.tool_read_file({"path": "自检临时/标准表测试.txt", "lines": "1-1"}))
        self.assertEqual(out.count("这是替代结果"), 1)
        self.assertIn("根目录那份的内容A", out)

    def test_line_read_blank_office_fallback_labels_once(self):
        import docx

        docx.Document().save(str(self.root / "空白.docx"))  # 抽不出字：按行读回落整篇读那条路，替代说明也只贴一次
        out = _text(tools.tool_read_file({"path": "子夹/空白.docx", "lines": "1-5"}))
        self.assertEqual(out.count("这是替代结果"), 1, out)
        self.assertIn("没解析出文字", out)

    def test_note_never_leaks_into_next_read_after_error(self):
        (self.root / "工具.py").write_text("def x():\n    return 1\n", encoding="utf-8")
        with mock.patch.object(fileread, "_read_symbol_section", side_effect=RuntimeError("中途出错")):
            with self.assertRaises(RuntimeError):
                tools.tool_read_file({"path": "子夹/工具.py", "symbol": "x"})
        out = _text(tools.tool_read_file({"path": "标准表测试.txt"}))
        self.assertNotIn("替代结果", out, "上一次中途出错留下的说明不能串到这一次")

    def test_lead_note_shapes(self):
        n = "⚠️ 说明"
        self.assertEqual(pdfops._lead_note("正文", n), "⚠️ 说明\n正文")
        self.assertEqual(pdfops._lead_note({"text": "正文", "side": {"a": 1}}, n), {"text": "⚠️ 说明\n正文", "side": {"a": 1}})
        self.assertEqual(pdfops._lead_note({"x": 1}, n), {"x": 1}, "认不出的形态原样返回")
        self.assertEqual(pdfops._lead_note("正文", ""), "正文")

    def test_substitution_keeps_error_kind_and_redacts_hint_in_replay(self):
        from unittest.mock import patch
        from owlagent_engine import fsafety

        for kind in (fsafety.FileRefusal, fsafety.FileFailure):
            receipt = kind("读取失败")
            with patch.dict(tools._RPA_REPLAY, {"on": False}):
                out = pdfops._lead_note(receipt, "替代文件")
                self.assertIsInstance(out, kind)
                self.assertEqual(out, "替代文件\n读取失败")
            with patch.dict(tools._RPA_REPLAY, {"on": True}):
                self.assertIs(pdfops._lead_note(receipt, "替代文件"), receipt)

    def test_transform_document_receipt_leads_with_note(self):
        from owlagent_engine import digest

        old = tools._CHAT_PROVIDERS
        tools._CHAT_PROVIDERS = [{"baseURL": "http://test", "model": "test-model"}]
        try:
            with mock.patch.object(digest, "_summarize", lambda p, s, u, status_cb=None: "【译】" + u):
                out = tools.tool_transform_document({"source_path": "不存在的夹/标准表测试.txt", "instruction": "翻译成英文"})
        finally:
            tools._CHAT_PROVIDERS = old
        self.assertIsInstance(out, dict, out)
        self.assertTrue(out["text"].startswith("⚠️ 这是替代结果"), out["text"][:60])
        self.assertIn("不存在的夹/标准表测试.txt", out["text"].split("\n", 1)[0])


def _sys_xlsx(path, title, md):
    """本系统出的表：第 1 行标题条、第 2 行表头。"""
    Path(path).write_bytes(docgen.markdown_to_xlsx(title, md))


_MD = ("| 客户 | 区域 | 意向 |\n|---|---|---|\n| 张三 | 江苏兴化 | 高 |\n| 李四 | 广东佛山 | 中 |\n"
       "| 王五 | 江苏兴化 | 低 |\n| 赵六 | 江苏高邮 | 高 |")


class TestSplitHeaderRow(_Root):
    """② 拆表 / 合并认表头。"""

    def setUp(self):
        super().setUp()
        _sys_xlsx(self.root / "标准表测试.xlsx", "标准表测试", _MD)

    def _parts(self, out):
        return [(ev["name"], docmerge.read_table(base64.b64decode(ev["b64"]))) for ev in out["side"]["files"]]

    def test_split_by_name_on_system_table(self):
        out = tools.tool_split_document({"source_path": "标准表测试.xlsx", "column": "区域"})
        self.assertIsInstance(out, dict, out)
        parts = self._parts(out)
        self.assertEqual([n for n, _ in parts], ["标准表测试-江苏兴化", "标准表测试-广东佛山", "标准表测试-江苏高邮"])
        for _n, t in parts:
            self.assertEqual(t["header"], ("客户", "区域", "意向"), "每份表头就是原表第 2 行那一行")
        self.assertEqual([len(t["rows"]) for _, t in parts], [2, 1, 1])
        self.assertIn("表头取自原表第 2 行（客户 / 区域 / 意向）", out["text"])
        self.assertIn("「标准表测试」是标题条", out["text"])
        self.assertIn("逐份读回核对过：表头一致、每一格都对得上", out["text"])
        self.assertNotIn("每份表头与原表一致", out["text"], "不再说没核对过的话")

    def test_split_by_letter_does_not_make_header_group(self):
        out = tools.tool_split_document({"source_path": "标准表测试.xlsx", "column": "B"})
        names = [ev["name"] for ev in out["side"]["files"]]
        self.assertEqual(len(names), 3, "只有真实分组数，表头行不算一组")
        self.assertNotIn("标准表测试-区域", names, "不再拆出一份只有表头的废表")

    def test_missing_column_lists_header_row_and_names(self):
        out = _text(tools.tool_split_document({"source_path": "标准表测试.xlsx", "column": "省份"}))
        self.assertIn("没找到「省份」这一列", out)
        self.assertIn("表头在第 2 行", out)
        self.assertIn("客户 / 区域 / 意向", out)

    def test_plain_table_header_row_one_unchanged(self):
        import openpyxl

        wb = openpyxl.Workbook()
        ws = wb.active
        for r in (["地区", "产品"], ["华东", "苹果"], ["华北", "香蕉"], ["华东", "梨"]):
            ws.append(r)
        wb.save(str(self.root / "普通表.xlsx"))
        out = tools.tool_split_document({"source_path": "普通表.xlsx", "column": "地区"})
        self.assertIn("表头取自第 1 行（地区 / 产品）", out["text"])
        self.assertEqual(len(out["side"]["files"]), 2)

    def test_single_column_table_keeps_first_row_header(self):
        rows = [["名单"], ["张三"], ["李四"], ["张三"]]
        t = docmerge.read_table(self._csv("单列.csv", rows))
        self.assertEqual(t["header"], ("名单",))
        self.assertEqual(t["header_row"], 1, "单列表每行都只有一格：不误把表头当标题条")
        self.assertEqual(len(t["rows"]), 3)

    def _csv(self, name, rows, extra=""):
        import csv

        p = self.root / name
        with open(p, "w", encoding="utf-8-sig", newline="") as f:
            csv.writer(f).writerows(rows)
        return p

    def test_csv_split_now_works_and_keeps_pipes(self):
        self._csv("裸表.csv", [["客户", "区域", "备注"], ["张三", "江苏兴化", "两行\r\n备注"], ["李四", "广东佛山", "A|B"]])
        out = tools.tool_split_document({"source_path": "裸表.csv", "column": "区域"})
        self.assertIsInstance(out, dict, out)
        got = {n: t["rows"] for n, t in self._parts(out)}
        self.assertEqual(got["裸表-江苏兴化"], [["张三", "江苏兴化", "两行 备注"]], "格里的回车换行压成一个空格、后半截不丢")
        self.assertEqual(got["裸表-广东佛山"], [["李四", "广东佛山", "A|B"]], "字面竖线原样保住（原先被换成 /）")

    def test_readback_mismatch_is_reported(self):
        real = docgen.markdown_to_xlsx

        def lossy(title, md, *a, **k):  # 模拟出表时丢了一行：回执必须如实说对不上
            lines = md.split("\n")
            return real(title, "\n".join(lines[:-1]) if "江苏兴化" in title else md, *a, **k)

        with mock.patch.object(docgen, "markdown_to_xlsx", lossy):
            out = tools.tool_split_document({"source_path": "标准表测试.xlsx", "column": "区域"})
        self.assertIn("⚠️ 读回核对有 1 份表头或行数对不上（江苏兴化）", out["text"])
        self.assertNotIn("每一格都对得上", out["text"])

    def test_merge_two_system_tables_vertical(self):
        _sys_xlsx(self.root / "表二.xlsx", "表二", _MD.replace("张三", "钱七"))
        out = tools.tool_merge_documents({"paths": ["标准表测试.xlsx", "表二.xlsx"]})
        self.assertIn("表头一致、纵向合并进同一张表", out["text"])
        self.assertIn("2 份表头之上有标题条", out["text"])
        t = docmerge.read_table(base64.b64decode(out["side"]["file"]["b64"]))
        self.assertEqual(t["header"], ("客户", "区域", "意向", "来源"))
        self.assertEqual(len(t["rows"]), 8, "两张同样的表合成一张（原先按标题当表头、被拆成两个 sheet）")

    def test_split_info_counts(self):
        info = {}
        parts, skipped = docsplit.split_excel_by_column(self.root / "标准表测试.xlsx", "区域", "t", info=info)
        self.assertEqual(info["header_row"], 2)
        self.assertEqual(info["banner"], ["标准表测试"])
        self.assertEqual(info["counts"], [("江苏兴化", 2), ("广东佛山", 1), ("江苏高邮", 1)])
        self.assertEqual(info["mismatch"], [])
        self.assertEqual(skipped, 0)


class TestSearchDocs(_Root):
    """③ 搜内容也搜 Word / Excel / PPT / PDF。"""

    def _docx(self, name, md):
        (self.root / name).write_bytes(docgen.markdown_to_docx(name, md))

    def test_docx_xlsx_hits_with_location_and_coverage(self):
        self._docx("世昌自检样例文档.docx", "质量比利润更重要；先按不顺利想，预案先行。\n\n| 品类 | 销量 |\n|---|---|\n| 水产料 | 12000 |")
        _sys_xlsx(self.root / "台账.xlsx", "台账", "| 客户 | 品类 |\n|---|---|\n| 张三 | 猪料 |\n| 李四 | 水产料 |")
        (self.root / "笔记.txt").write_text("第一行\n水产料要防潮\n", encoding="utf-8")
        out = tools.tool_search_files({"query": "水产料"})
        self.assertIn("共命中 3 个文件", out)
        self.assertIn("扫了 1 个文本文件、2 个 Word/Excel/PPT/PDF 文档", out)
        self.assertIn("「台账」第 4 行: 李四,水产料", out, "表格命中写明哪张表第几行（与读回的 R 行号同一个数）")
        self.assertRegex(out, r"第 \d+ 段: 水产料 \| 12000")
        self.assertIn("    2: 水产料要防潮", out, "文本文件照旧「行号: 原文」")
        out2 = tools.tool_search_files({"query": "质量比利润"})
        self.assertIn("世昌自检样例文档.docx", out2)

    def test_no_docs_wording_unchanged(self):
        (self.root / "a.txt").write_text("没有关键词", encoding="utf-8")
        out = tools.tool_search_files({"query": "找不到的词"})
        self.assertEqual(out, "在受管目录里没搜到含「找不到的词」的文本文件（扫了 1 个文本文件）。")

    def test_blank_broken_and_big_docs_are_named(self):
        (self.root / "坏的.docx").write_bytes(b"PK not really")
        self._docx("大文件.docx", "水产料")
        with mock.patch.object(fileread, "_DOC_SEARCH_MAX", 1000):
            out = tools.tool_search_files({"query": "水产料"})
        self.assertIn("1 个打不开", out)
        self.assertIn("没抽：大文件.docx", out)

    def test_many_hits_go_to_full_file_with_locations(self):
        rows = "\n".join("| 客户%d | 水产料 |" % i for i in range(60))
        _sys_xlsx(self.root / "大台账.xlsx", "大台账", "| 客户 | 品类 |\n|---|---|\n" + rows)
        out = tools.tool_search_files({"query": "水产料"})
        self.assertIn("完整结果已全部写入", out)
        path = out.split("完整结果已全部写入（一条不漏）：", 1)[1].split("\n", 1)[0].strip()
        body = Path(path).read_text(encoding="utf-8")
        self.assertIn("- 「大台账」第 3 行：客户0,水产料", body)
        self.assertIn("- 「大台账」第 62 行：客户59,水产料", body)
        self.assertEqual(body.count("水产料"), 60 + 1, "60 处命中一处不漏（另一处是文件抬头里的搜索词）")

    def test_locations_pdf_ppt_and_regex(self):
        hits = fileread._doc_text_hits("第一页没有\n\f第二页\n水产料在这\f", "pdf", "水产料")
        self.assertEqual(hits, [("第 2 页", "水产料在这")])
        ppt = "〔第 1 页〕\n标题\n\n〔第 2 页〕\n正文水产料\n【演讲者备注】\n备注里也有水产料"
        self.assertEqual(fileread._doc_text_hits(ppt, "pptx", "水产料"),
                         [("第 2 页", "正文水产料"), ("第 2 页备注", "备注里也有水产料")])
        import re

        xl = "（每行开头的 R 几＝…）\n# 一月\nR2｜客户,电话\nR3｜张三,13812345678\n# 二月\nR5｜李四,13900001111"
        self.assertEqual(fileread._doc_text_hits(xl, "xlsx", "", re.compile(r"1[3-9]\d{9}")),
                         [("「一月」第 3 行", "张三,13812345678"), ("「二月」第 5 行", "李四,13900001111")])

    def test_office_lock_file_not_scanned(self):
        (self.root / "~$台账.xlsx").write_bytes(b"\x00lock")
        (self.root / "x.txt").write_text("无关", encoding="utf-8")
        out = tools.tool_search_files({"query": "水产料"})
        self.assertNotIn("打不开", out, "Office 打开时的临时锁文件不当文档抽")


if __name__ == "__main__":
    unittest.main()
