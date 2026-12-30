# -*- coding: utf-8 -*-
"""Excel 就地改不再错位一行却报成功（2026-09-26 本机自检 F-02 / F-22 + 云端 F-12）。钉死：
① read_file 读表格每行带真实行号（R2｜…），产出正文的出口（转换 / 知识库抽取）不带；
② insert_col 默认跳过表头之上的合并标题条、从表头行起填（显式 start_row 照办；写到合并格里的如实说）；没有标题条的表照旧从第 1 行；
③ 插 / 删行列时合并区跟着挪：插列撑宽标题条、插行把它往下挪、删掉标题行它就没了；
④ 回执写明工作表与单元格范围、删掉的是什么；⑤ 找不到工作表时列出现有的；⑥ 以 0 开头的数字按文本写、回执写明。"""
import io
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import openpyxl  # noqa: E402

from owlagent_engine import docedit_ops as O  # noqa: E402
from owlagent_engine import tools  # noqa: E402


def _titled_table(subtitle=False):
    """仿 make_document 出的表：第 1 行合并标题条（可再加一行副标题），下面表头 + 数据。"""
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Sheet1"
    rows = [["客户跟进表"]]
    if subtitle:
        rows.append(["2026 年 9 月"])
    rows += [["客户", "城市", "预算(万元)", "完成率"], ["甲公司", "无锡", 50, 0.3], ["乙公司", "苏州", 80, 0.5], ["丙公司", "南京", 30, 0.9], ["丁公司", "上海", 50, 0.1]]
    for i, row in enumerate(rows, 1):
        for j, v in enumerate(row, 1):
            ws.cell(row=i, column=j, value=v)
    ws.merge_cells("A1:D1")
    if subtitle:
        ws.merge_cells("A2:D2")
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _ws(out):
    return openpyxl.load_workbook(io.BytesIO(out))["Sheet1"]


class TestReadBackHasRealRowNumbers(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_xlsx_")
        self.path = os.path.join(self.tmp, "客户跟进表.xlsx")
        Path(self.path).write_bytes(_titled_table())
        tools._READ_SERVED.clear()

    def tearDown(self):
        tools._READ_SERVED.clear()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_read_file_prefixes_every_row_with_its_real_row_number(self):
        out = tools.tool_read_file({"path": self.path})
        text = out.get("text", "") if isinstance(out, dict) else out
        self.assertIn("R1｜客户跟进表", text)
        self.assertIn("R2｜客户,城市,预算(万元),完成率", text)
        self.assertIn("R5｜丙公司,南京", text)
        self.assertIn("真实行号", text, "开头一句说明行号怎么用")

    def test_outputs_that_become_documents_carry_no_row_numbers(self):
        text = tools._extract_office_text(self.path, "xlsx")
        self.assertIn("客户,城市", text)
        self.assertNotIn("R1｜", text, "转换 / 知识库抽取这些产出正文的出口不带行号")


class TestInsertColumnAndReceipts(unittest.TestCase):
    def test_insert_col_skips_the_merged_title_bar_and_says_where(self):
        r = O.edit_xlsx(_titled_table(), [{"op": "insert_col", "sheet": "Sheet1", "at": "C", "values": ["负责人", "张三", "李四", "王五", "赵六"]}])
        self.assertEqual(r["failed"], [])
        ws = _ws(r["out"])
        self.assertEqual([ws.cell(row=i, column=3).value for i in range(2, 7)], ["负责人", "张三", "李四", "王五", "赵六"], "负责人落在表头行、一格不错")
        self.assertIsNone(ws["C1"].value)
        self.assertIn("A1:E1", [str(x) for x in ws.merged_cells.ranges], "标题条跟着撑宽到新的一列")
        self.assertIn("C2:C6", r["applied"][0])
        self.assertIn("合并标题条", r["applied"][0])
        self.assertIn("工作表「Sheet1」", r["applied"][0])

    def test_title_plus_subtitle_starts_at_the_third_row(self):
        r = O.edit_xlsx(_titled_table(subtitle=True), [{"op": "insert_col", "sheet": "Sheet1", "at": 3, "values": ["负责人", "张三"]}])
        ws = _ws(r["out"])
        self.assertEqual([ws["C3"].value, ws["C4"].value], ["负责人", "张三"])

    def test_explicit_start_row_is_obeyed_and_merged_cells_are_not_forced(self):
        r = O.edit_xlsx(_titled_table(), [{"op": "insert_col", "sheet": "Sheet1", "at": "C", "start_row": 1, "values": ["标题里", "负责人"]}])
        ws = _ws(r["out"])
        self.assertEqual(ws["C2"].value, "负责人")
        self.assertIn("C1 在合并格里", r["applied"][0])

    def test_plain_table_without_title_bar_still_starts_at_row_one(self):
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.append(["客户", "城市"])
        ws.append(["甲公司", "无锡"])
        buf = io.BytesIO()
        wb.save(buf)
        r = O.edit_xlsx(buf.getvalue(), [{"op": "insert_col", "at": "B", "values": ["负责人", "张三"]}])
        w2 = openpyxl.load_workbook(io.BytesIO(r["out"])).active
        self.assertEqual([w2["B1"].value, w2["B2"].value], ["负责人", "张三"])
        self.assertNotIn("合并标题条", r["applied"][0])

    def test_delete_row_says_what_was_deleted(self):
        r = O.edit_xlsx(_titled_table(), [{"op": "delete_row", "sheet": "Sheet1", "at": 5}])
        self.assertIn("丙公司", r["applied"][0])
        self.assertEqual(_ws(r["out"])["A5"].value, "丁公司")

    def test_delete_col_names_the_header(self):
        r = O.edit_xlsx(_titled_table(), [{"op": "delete_col", "sheet": "Sheet1", "at": "B"}])
        self.assertIn("城市", r["applied"][0])
        self.assertIn("A1:C1", [str(x) for x in _ws(r["out"]).merged_cells.ranges], "删列后标题条跟着缩窄")

    def test_merges_follow_row_inserts_and_deletes(self):
        r = O.edit_xlsx(_titled_table(), [{"op": "insert_row", "sheet": "Sheet1", "at": 1, "values": ["说明行"]}])
        ws = _ws(r["out"])
        self.assertIn("A2:D2", [str(x) for x in ws.merged_cells.ranges], "在标题上面插一行，标题条跟着往下挪")
        self.assertEqual(ws["A1"].value, "说明行")
        r2 = O.edit_xlsx(_titled_table(), [{"op": "delete_row", "sheet": "Sheet1", "at": 1}])
        self.assertEqual([str(x) for x in _ws(r2["out"]).merged_cells.ranges], [], "删掉标题行，合并就没了、不会错挂到表头上")

    def test_set_cell_receipt_names_sheet_cell_and_value(self):
        r = O.edit_xlsx(_titled_table(), [{"op": "set_cell", "cell": "b3", "value": "工号"}])
        self.assertEqual(r["applied"], ["set_cell Sheet1!B3←「工号」"])

    def test_leading_zero_numbers_stay_text_and_the_receipt_says_so(self):
        r = O.edit_xlsx(_titled_table(), [{"op": "set_cell", "sheet": "Sheet1", "cell": "C9", "value": "0510123"}])
        self.assertIn("保留开头的 0", r["applied"][0])
        self.assertEqual(_ws(r["out"])["C9"].value, "0510123")

    def test_the_chart_preserving_path_says_the_same(self):
        from openpyxl.chart import BarChart, Reference
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = "S1"
        ws.append(["城市", "人口"])
        ws.append(["北京", 2000])
        ch = BarChart()
        ch.add_data(Reference(ws, min_col=2, min_row=1, max_row=2), titles_from_data=True)
        ws.add_chart(ch, "D2")
        buf = io.BytesIO()
        wb.save(buf)
        r = O.edit_xlsx(buf.getvalue(), [{"op": "set_cell", "sheet": "S1", "cell": "A2", "value": "天津"},
                                         {"op": "set_cell", "sheet": "没有这张", "cell": "A1", "value": "x"}])
        self.assertIn("已走底层手术", r.get("note", ""), "含图表的表只改格走底层手术（图表原样保住）")
        self.assertIn("set_cell S1!A2←「天津」", r["applied"])
        self.assertIn("现有工作表：S1", r["failed"][0])

    def test_missing_sheet_lists_the_sheets_on_every_path(self):
        r = O.edit_xlsx(_titled_table(), [{"op": "insert_row", "sheet": "不存在的表", "at": 2},
                                          {"op": "set_cell", "sheet": "不存在的表", "cell": "A1", "value": "x"}])
        self.assertEqual(len(r["failed"]), 2)
        for f in r["failed"]:
            self.assertIn("现有工作表：Sheet1", f)


if __name__ == "__main__":
    unittest.main()
