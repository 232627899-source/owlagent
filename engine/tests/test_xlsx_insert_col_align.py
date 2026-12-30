# -*- coding: utf-8 -*-
"""Excel 插一列按给了几项对齐（2026-09-27 本机自检 F-01：表头之上有合并标题条、values 连标题条也占了位〔6 项＝整张表 6 行、
第 1 项空〕，照「从表头起填」整列往下错一行、最后一项溢出到表外，回执却说成功）。钉死：
① 项数＝整张表行数、且标题条那几项是空的 → 从第 1 行一一对齐（标题条那格是合并格，照旧不写）；两行标题条同理；
② 项数＝表头 + 数据行数 → 照旧从表头行起填（原有用法一字不变）；
③ 项数对不上 → 照写不误，回执说清多了几项落到表格外哪一行 / 少了几项哪几行空着；
④ 回执附对齐预览（哪一格对上了哪一行）；
⑤ 删行、填单格的回执与读回同一把尺：百分比格写成 70%，不写 0.7。"""
import io
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import openpyxl  # noqa: E402

from owlagent_engine import docedit_ops as O  # noqa: E402


def _table(banners=1):
    """仿 make_document 出的表：banners 行合并标题条，下面表头 + 4 行数据；完成率一列是百分比格式。"""
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Sheet1"
    rows = [["客户跟进表"], ["2026 年 9 月"]][:banners]
    rows += [["客户", "城市", "预算(万元)", "完成率"], ["甲公司", "无锡", 50, 0.3], ["乙公司", "苏州", 80, 0.5], ["丙公司", "南京", 30, 0.9], ["丁公司", "上海", 50, 0.1]]
    for i, row in enumerate(rows, 1):
        for j, v in enumerate(row, 1):
            c = ws.cell(row=i, column=j, value=v)
            if j == 4 and isinstance(v, float):
                c.number_format = "0%"
    for r in range(1, banners + 1):
        ws.merge_cells(f"A{r}:D{r}")
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _col(out, col=3):
    ws = openpyxl.load_workbook(io.BytesIO(out))["Sheet1"]
    return [ws.cell(row=r, column=col).value for r in range(1, ws.max_row + 2)]


class TestInsertColumnAlignsByCount(unittest.TestCase):
    def test_one_value_per_row_including_the_title_bar_placeholder_aligns_from_row_one(self):
        r = O.edit_xlsx(_table(), [{"op": "insert_col", "sheet": "Sheet1", "at": "C", "values": ["", "负责人", "张三", "李四", "王五", "赵六"]}])
        self.assertEqual(r["failed"], [])
        self.assertEqual(_col(r["out"])[:7], [None, "负责人", "张三", "李四", "王五", "赵六", None], "表头对表头、每个人对自己那一行，没有溢出")
        self.assertIn("按第 1～6 行一一对齐", r["applied"][0])
        self.assertIn("对齐预览（这列共写 6 行）：C2（客户）＝负责人，C6（丁公司）＝赵六", r["applied"][0],
                  "F-03：长表预览＝前 2 行 + 尾行 + 共几行，尾部对没对齐一眼看出")
        self.assertNotIn("写到了表格下面", r["applied"][0])

    def test_two_title_bars_with_two_placeholders_align_from_row_one(self):
        r = O.edit_xlsx(_table(banners=2), [{"op": "insert_col", "sheet": "Sheet1", "at": "C", "values": ["", "", "负责人", "张三", "李四", "王五", "赵六"]}])
        self.assertEqual(_col(r["out"])[:8], [None, None, "负责人", "张三", "李四", "王五", "赵六", None])

    def test_header_plus_data_still_starts_at_the_header_row(self):
        r = O.edit_xlsx(_table(), [{"op": "insert_col", "sheet": "Sheet1", "at": "C", "values": ["负责人", "张三", "李四", "王五", "赵六"]}])
        self.assertEqual(_col(r["out"])[:7], [None, "负责人", "张三", "李四", "王五", "赵六", None], "原有用法一字不变")
        self.assertIn("已从第 2 行（表头）起填", r["applied"][0])
        self.assertNotIn("多出", r["applied"][0])
        self.assertNotIn("空着", r["applied"][0])

    def test_one_too_many_is_written_and_said_plainly(self):
        vals = ["负责人", "张三", "李四", "王五", "赵六", "多一个"]
        r = O.edit_xlsx(_table(), [{"op": "insert_col", "sheet": "Sheet1", "at": "C", "values": vals}])
        self.assertEqual(_col(r["out"])[1:7], vals, "照写不误（第 1 项有内容，不当标题条的空位）")
        self.assertIn("表里第 2～6 行共 5 行，给了 6 项：多出的 1 项写到了表格下面（第 7 行起）", r["applied"][0])

    def test_too_few_is_written_and_says_which_rows_stay_empty(self):
        r = O.edit_xlsx(_table(), [{"op": "insert_col", "sheet": "Sheet1", "at": "C", "values": ["负责人", "张三", "李四"]}])
        self.assertEqual(_col(r["out"])[1:4], ["负责人", "张三", "李四"])
        self.assertIn("只给了 3 项：第 5～6 行这一列空着", r["applied"][0])

    def test_empty_trailing_formatted_rows_do_not_count_as_table_rows(self):
        wb = openpyxl.load_workbook(io.BytesIO(_table()))
        wb["Sheet1"]["B40"].number_format = "0%"  # 格式刷到很下面、却没有内容
        buf = io.BytesIO()
        wb.save(buf)
        r = O.edit_xlsx(buf.getvalue(), [{"op": "insert_col", "sheet": "Sheet1", "at": "C", "values": ["", "负责人", "张三", "李四", "王五", "赵六"]}])
        self.assertEqual(_col(r["out"])[:7], [None, "负责人", "张三", "李四", "王五", "赵六", None])


class TestReceiptsReadLikeTheSheet(unittest.TestCase):
    def test_delete_row_receipt_shows_percent_as_percent(self):
        r = O.edit_xlsx(_table(), [{"op": "delete_row", "sheet": "Sheet1", "at": 5}])
        self.assertIn("删掉的这一行是：丙公司，南京，30，90%", r["applied"][0])

    def test_set_cell_receipt_shows_percent_as_percent(self):
        r = O.edit_xlsx(_table(), [{"op": "set_cell", "sheet": "Sheet1", "cell": "D3", "value": 0.7}])
        self.assertEqual(r["failed"], [])
        self.assertIn("set_cell Sheet1!D3←「70%」", r["applied"][0])
        ws = openpyxl.load_workbook(io.BytesIO(r["out"]))["Sheet1"]
        self.assertEqual(ws["D3"].value, 0.7, "文件里存的值不变，只是回执按显示写")


if __name__ == "__main__":
    unittest.main()
