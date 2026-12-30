# -*- coding: utf-8 -*-
"""pptwrite「按框直接写回真 pptx」引擎层门禁（用户 2026-07-10：外部/老 PPT 也要能在预览上就地改字、且分毫不差）。

被测：pptwrite.apply_text_edits(pptx_bytes, edits) —— edits=[{'page','sid','text'}]，
按 (页序, shape_id) 精确定位到**这一个**文字框，只换它的文字、保留原有全部样式，其余版式/图片/别的框分毫不动。

钉住的铁律：
  · 只改被点名的那一个框（按 shape_id），绝不误改同页别的框、别页的框；
  · 保留原样式：字号/颜色/加粗/斜体/字体/对齐克隆自原框首个 run（换文字不换脸）；
  · 图片、页数、别的 shape 数量分毫不动；
  · 多行文本 → 多段，逐段沿用样式；空串 → 清空该框（一个空段）；
  · 页越界 / 无此 shape_id / 该 shape 非文字框 → 跳过，绝不报错、绝不动别处（§5d 一处坏不连累整份）。

跑法（engine/ 目录下）：
    python -m unittest tests.test_pptwrite -v
纯 stdlib unittest；装配真 .pptx 的用例需 python-pptx，缺库则整类跳过（引擎 zero-dep 原则）。
"""
import io
import os
import sys
import json
import base64
import argparse
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine.pptwrite import apply_text_edits  # noqa: E402
from owlagent_engine import cli  # noqa: E402


def _run_cmd(fn, req: dict) -> list:
    """在进程内跑一个 cli 子命令：把 req 塞进 stdin、捕获 stdout 的 JSONL 事件，返回事件列表。"""
    old_in, old_out = sys.stdin, sys.stdout
    sys.stdin = io.StringIO(json.dumps(req))
    sys.stdout = io.StringIO()
    try:
        fn(argparse.Namespace())
        raw = sys.stdout.getvalue()
    finally:
        sys.stdin, sys.stdout = old_in, old_out
    evs = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            evs.append(json.loads(line))
        except json.JSONDecodeError:
            pass
    return evs

try:  # 装配真 .pptx 需 python-pptx；缺库整类跳过。
    from pptx import Presentation  # noqa: E402
    from pptx.util import Inches, Pt  # noqa: E402
    from pptx.dml.color import RGBColor  # noqa: E402
    from pptx.enum.text import PP_ALIGN  # noqa: E402
    _HAS_PPTX = True
except Exception:  # noqa: BLE001
    _HAS_PPTX = False

# 1×1 PNG（标准最小合法 PNG，用于插一张图证明「图片分毫不动」）
_PNG_1x1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)


def _build_foreign_deck():
    """造一份「外部 PPT」样貌的两页 deck：默认命名文字框（无 owl 记号）、各带明确格式，另加一张图片。

    返回 (pptx_bytes, ids)；ids 是 {逻辑名: shape_id}，供用例按 shape_id 点名编辑。
    """
    prs = Presentation()
    prs.slide_width = Inches(10)
    prs.slide_height = Inches(7.5)
    blank = prs.slide_layouts[6]  # 纯空白版式

    # ---- 第 1 页 ----
    s0 = prs.slides.add_slide(blank)

    # A：加粗 · 红 · 32pt · 居中 · Arial
    a = s0.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1))
    pa = a.text_frame.paragraphs[0]
    pa.alignment = PP_ALIGN.CENTER
    ra = pa.add_run()
    ra.text = "Alpha"
    ra.font.size = Pt(32)
    ra.font.bold = True
    ra.font.color.rgb = RGBColor(0xFF, 0x00, 0x00)
    ra.font.name = "Arial"

    # B：常规 · 18pt · 左对齐（默认）
    b = s0.shapes.add_textbox(Inches(1), Inches(3), Inches(4), Inches(1))
    pb = b.text_frame.paragraphs[0]
    rb = pb.add_run()
    rb.text = "Beta"
    rb.font.size = Pt(18)

    # 一张图片（证明写回文字时图片一动不动）
    pic = s0.shapes.add_picture(io.BytesIO(_PNG_1x1), Inches(6), Inches(1), Inches(1), Inches(1))

    # ---- 第 2 页 ----
    s1 = prs.slides.add_slide(blank)
    c = s1.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1))
    pc = c.text_frame.paragraphs[0]
    rc = pc.add_run()
    rc.text = "Gamma"
    rc.font.size = Pt(24)
    rc.font.italic = True

    ids = {"a": int(a.shape_id), "b": int(b.shape_id), "c": int(c.shape_id), "pic": int(pic.shape_id)}
    buf = io.BytesIO()
    prs.save(buf)
    return buf.getvalue(), ids


def _find(prs, page, sid):
    slide = list(prs.slides)[page]
    for sh in slide.shapes:
        try:
            if int(sh.shape_id) == sid:
                return sh
        except Exception:  # noqa: BLE001
            continue
    return None


@unittest.skipUnless(_HAS_PPTX, "python-pptx 未安装")
class TestApplyTextEditsKeepFormat(unittest.TestCase):
    def test_edit_one_box_changes_only_its_text(self):
        """只改被点名的那一个框——同页别的框、别页的框都不动。"""
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [{"page": 0, "sid": ids["a"], "text": "改成中文了"}])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_find(prs, 0, ids["a"]).text_frame.text, "改成中文了")
        self.assertEqual(_find(prs, 0, ids["b"]).text_frame.text, "Beta")   # 同页别的框没动
        self.assertEqual(_find(prs, 1, ids["c"]).text_frame.text, "Gamma")  # 别页的框没动

    def test_run_format_preserved(self):
        """换文字不换脸：字号/加粗/颜色/字体/对齐全保留（克隆自原框首个 run + 该段 pPr）。"""
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [{"page": 0, "sid": ids["a"], "text": "换脸检查"}])
        prs = Presentation(io.BytesIO(out))
        a = _find(prs, 0, ids["a"])
        para = a.text_frame.paragraphs[0]
        run = para.runs[0]
        self.assertEqual(run.font.size, Pt(32))
        self.assertTrue(run.font.bold)
        self.assertEqual(run.font.color.rgb, RGBColor(0xFF, 0x00, 0x00))
        self.assertEqual(run.font.name, "Arial")
        self.assertEqual(para.alignment, PP_ALIGN.CENTER)

    def test_italic_box_format_preserved(self):
        """第 2 页那个斜体框改字后仍是斜体、24pt。"""
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [{"page": 1, "sid": ids["c"], "text": "斜体还在"}])
        prs = Presentation(io.BytesIO(out))
        run = _find(prs, 1, ids["c"]).text_frame.paragraphs[0].runs[0]
        self.assertEqual(run.font.size, Pt(24))
        self.assertTrue(run.font.italic)

    def test_multiline_becomes_paragraphs_keep_format(self):
        """多行文本 → 多段，逐段沿用原样式（模板不足沿用最后一段）。"""
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [{"page": 0, "sid": ids["a"], "text": "第一行\n第二行\n第三行"}])
        prs = Presentation(io.BytesIO(out))
        a = _find(prs, 0, ids["a"])
        paras = a.text_frame.paragraphs
        self.assertEqual(len(paras), 3)
        self.assertEqual([p.text for p in paras], ["第一行", "第二行", "第三行"])
        for p in paras:  # 每段都继承 Alpha 那套样式
            self.assertEqual(p.alignment, PP_ALIGN.CENTER)
            self.assertEqual(p.runs[0].font.size, Pt(32))
            self.assertTrue(p.runs[0].font.bold)

    def test_crlf_normalized(self):
        """\\r\\n / \\r 都规整成换行，不会切出多余空段。"""
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [{"page": 0, "sid": ids["a"], "text": "甲\r\n乙\r丙"}])
        prs = Presentation(io.BytesIO(out))
        paras = _find(prs, 0, ids["a"]).text_frame.paragraphs
        self.assertEqual([p.text for p in paras], ["甲", "乙", "丙"])

    def test_empty_text_clears_box(self):
        """空串 → 清空该框（保留一个空段，不炸）。"""
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [{"page": 0, "sid": ids["a"], "text": ""}])
        prs = Presentation(io.BytesIO(out))
        a = _find(prs, 0, ids["a"])
        self.assertEqual(a.text_frame.text, "")
        self.assertEqual(len(a.text_frame.paragraphs), 1)

    def test_leading_trailing_spaces_preserved(self):
        """首尾/连续空格不被 XML 折叠（xml:space=preserve）。"""
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [{"page": 0, "sid": ids["b"], "text": "  两边留白  "}])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_find(prs, 0, ids["b"]).text_frame.text, "  两边留白  ")

    def test_picture_and_shape_count_untouched(self):
        """写回文字时图片还在、每页 shape 数不变、页数不变。"""
        data, ids = _build_foreign_deck()
        before = Presentation(io.BytesIO(data))
        counts_before = [len(s.shapes._spTree) for s in before.slides]
        n_before = len(list(before.slides))

        out = apply_text_edits(data, [{"page": 0, "sid": ids["a"], "text": "动一个框"}])
        after = Presentation(io.BytesIO(out))
        self.assertEqual(len(list(after.slides)), n_before)              # 页数不变
        counts_after = [len(s.shapes._spTree) for s in after.slides]
        self.assertEqual(counts_after, counts_before)                    # 每页元素数不变
        pic = _find(after, 0, ids["pic"])                                # 图片还在
        self.assertIsNotNone(pic)
        self.assertEqual(int(pic.shape_type), 13)                        # 13 = PICTURE

    def test_multiple_edits_across_pages(self):
        """一批编辑跨页各就各位，互不串页。"""
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [
            {"page": 0, "sid": ids["a"], "text": "A新"},
            {"page": 0, "sid": ids["b"], "text": "B新"},
            {"page": 1, "sid": ids["c"], "text": "C新"},
        ])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_find(prs, 0, ids["a"]).text_frame.text, "A新")
        self.assertEqual(_find(prs, 0, ids["b"]).text_frame.text, "B新")
        self.assertEqual(_find(prs, 1, ids["c"]).text_frame.text, "C新")


@unittest.skipUnless(_HAS_PPTX, "python-pptx 未安装")
class TestApplyTextEditsRobust(unittest.TestCase):
    """§5d：找不到的编辑跳过，绝不报错、绝不动别处。"""

    def test_page_out_of_range_skipped(self):
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [{"page": 99, "sid": ids["a"], "text": "越界"}])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_find(prs, 0, ids["a"]).text_frame.text, "Alpha")  # 原样不动

    def test_negative_page_skipped(self):
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [{"page": -1, "sid": ids["a"], "text": "负页"}])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_find(prs, 0, ids["a"]).text_frame.text, "Alpha")

    def test_unknown_sid_skipped(self):
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [{"page": 0, "sid": 999999, "text": "查无此框"}])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_find(prs, 0, ids["a"]).text_frame.text, "Alpha")
        self.assertEqual(_find(prs, 0, ids["b"]).text_frame.text, "Beta")

    def test_wrong_page_for_sid_skipped(self):
        """shape_id 对、但点错了页 → 那一页没有这个框 → 跳过，两页都不动。"""
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [{"page": 1, "sid": ids["a"], "text": "错页"}])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_find(prs, 0, ids["a"]).text_frame.text, "Alpha")

    def test_picture_sid_skipped(self):
        """点名的是图片（非文字框）→ 跳过，图片不受影响。"""
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [{"page": 0, "sid": ids["pic"], "text": "别往图上写字"}])
        prs = Presentation(io.BytesIO(out))
        pic = _find(prs, 0, ids["pic"])
        self.assertIsNotNone(pic)
        self.assertEqual(int(pic.shape_type), 13)

    def test_malformed_edits_ignored(self):
        """脏编辑（非 dict / 缺字段 / 页 sid 非数字）全忽略，不炸、别的照写。"""
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [
            "不是字典",
            {"page": 0},                                # 缺 sid/text
            {"page": "x", "sid": ids["a"], "text": "页非数字"},
            {"sid": ids["a"], "text": "缺页"},
            {"page": 0, "sid": ids["b"], "text": "这条有效"},
        ])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_find(prs, 0, ids["b"]).text_frame.text, "这条有效")
        self.assertEqual(_find(prs, 0, ids["a"]).text_frame.text, "Alpha")

    def test_none_and_empty_edits(self):
        """edits 为 None / 空表 → 原样返回一份能打开的 pptx。"""
        data, ids = _build_foreign_deck()
        for e in (None, []):
            out = apply_text_edits(data, e)
            prs = Presentation(io.BytesIO(out))
            self.assertEqual(_find(prs, 0, ids["a"]).text_frame.text, "Alpha")

    def test_last_write_wins_same_box(self):
        """同页同框多条编辑 → 以最后一条为准。"""
        data, ids = _build_foreign_deck()
        out = apply_text_edits(data, [
            {"page": 0, "sid": ids["a"], "text": "先"},
            {"page": 0, "sid": ids["a"], "text": "后"},
        ])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_find(prs, 0, ids["a"]).text_frame.text, "后")


def _build_table_deck():
    """造一份带一张 2×3 表格 + 一个文字框的单页 deck（表格单元格编辑用例）。

    返回 (pptx_bytes, ids)；ids = {'tbl': 表格 shape_id, 'box': 文字框 shape_id}。
    表格 (1,2) 那格特意上格式（绿·20pt·加粗），用来验「改字不换脸」。
    """
    prs = Presentation()
    prs.slide_width = Inches(10)
    prs.slide_height = Inches(7.5)
    blank = prs.slide_layouts[6]
    s0 = prs.slides.add_slide(blank)

    gf = s0.shapes.add_table(2, 3, Inches(1), Inches(1), Inches(8), Inches(2))
    tbl = gf.table
    labels = [["A0", "A1", "A2"], ["B0", "B1", "B2"]]
    for r in range(2):
        for c in range(3):
            tbl.cell(r, c).text = labels[r][c]
    # (1,2) 这格上格式：绿 · 20pt · 加粗——验单元格改字后样式保留
    fcell = tbl.cell(1, 2)
    run = fcell.text_frame.paragraphs[0].runs[0]
    run.font.size = Pt(20)
    run.font.bold = True
    run.font.color.rgb = RGBColor(0x00, 0x80, 0x00)

    box = s0.shapes.add_textbox(Inches(1), Inches(4), Inches(4), Inches(1))
    box.text_frame.paragraphs[0].add_run().text = "框里的字"

    ids = {"tbl": int(gf.shape_id), "box": int(box.shape_id)}
    buf = io.BytesIO()
    prs.save(buf)
    return buf.getvalue(), ids


def _cell_text(prs, page, sid, r, c):
    sh = _find(prs, page, sid)
    return sh.table.cell(r, c).text


@unittest.skipUnless(_HAS_PPTX, "python-pptx 未安装")
class TestApplyTableCellEdits(unittest.TestCase):
    """表格单元格「点着改」写回：edits 带 row/col 时 sid 指向表格 shape，只换那一格文字、保留格样式，
    其余单元格 / 别的框 / 图片 / 页数分毫不动；越界格、非表格 sid 带 row/col 一律安全跳过（§5d）。"""

    def test_edit_one_cell_changes_only_it(self):
        data, ids = _build_table_deck()
        out = apply_text_edits(data, [{"page": 0, "sid": ids["tbl"], "row": 1, "col": 2, "text": "改成中文"}])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_cell_text(prs, 0, ids["tbl"], 1, 2), "改成中文")
        # 同表其余格全不动
        for (r, c, want) in [(0, 0, "A0"), (0, 1, "A1"), (0, 2, "A2"), (1, 0, "B0"), (1, 1, "B1")]:
            self.assertEqual(_cell_text(prs, 0, ids["tbl"], r, c), want)
        # 别的文字框不动
        self.assertEqual(_find(prs, 0, ids["box"]).text_frame.text, "框里的字")

    def test_cell_format_preserved(self):
        """改字不换脸：那一格仍是绿 · 20pt · 加粗。"""
        data, ids = _build_table_deck()
        out = apply_text_edits(data, [{"page": 0, "sid": ids["tbl"], "row": 1, "col": 2, "text": "换脸检查"}])
        prs = Presentation(io.BytesIO(out))
        run = _find(prs, 0, ids["tbl"]).table.cell(1, 2).text_frame.paragraphs[0].runs[0]
        self.assertEqual(run.font.size, Pt(20))
        self.assertTrue(run.font.bold)
        self.assertEqual(run.font.color.rgb, RGBColor(0x00, 0x80, 0x00))

    def test_multiple_cells_one_batch(self):
        data, ids = _build_table_deck()
        out = apply_text_edits(data, [
            {"page": 0, "sid": ids["tbl"], "row": 0, "col": 0, "text": "左上"},
            {"page": 0, "sid": ids["tbl"], "row": 1, "col": 1, "text": "中间"},
        ])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_cell_text(prs, 0, ids["tbl"], 0, 0), "左上")
        self.assertEqual(_cell_text(prs, 0, ids["tbl"], 1, 1), "中间")
        self.assertEqual(_cell_text(prs, 0, ids["tbl"], 0, 2), "A2")  # 没点的格不动

    def test_empty_cell_cleared(self):
        data, ids = _build_table_deck()
        out = apply_text_edits(data, [{"page": 0, "sid": ids["tbl"], "row": 0, "col": 1, "text": ""}])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_cell_text(prs, 0, ids["tbl"], 0, 1), "")

    def test_out_of_range_cell_skipped(self):
        """越界行/列 → 跳过，绝不报错、绝不动别处。"""
        data, ids = _build_table_deck()
        out = apply_text_edits(data, [
            {"page": 0, "sid": ids["tbl"], "row": 9, "col": 0, "text": "越界行"},
            {"page": 0, "sid": ids["tbl"], "row": 0, "col": 9, "text": "越界列"},
            {"page": 0, "sid": ids["tbl"], "row": -1, "col": 0, "text": "负行"},
        ])
        prs = Presentation(io.BytesIO(out))
        # 全表原样
        for (r, c, want) in [(0, 0, "A0"), (0, 1, "A1"), (0, 2, "A2"), (1, 0, "B0"), (1, 1, "B1"), (1, 2, "B2")]:
            self.assertEqual(_cell_text(prs, 0, ids["tbl"], r, c), want)

    def test_rowcol_on_non_table_sid_skipped(self):
        """带 row/col 但 sid 指向的是文字框（非表格）→ 跳过，那个文字框不受影响。"""
        data, ids = _build_table_deck()
        out = apply_text_edits(data, [{"page": 0, "sid": ids["box"], "row": 0, "col": 0, "text": "别当表格写"}])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_find(prs, 0, ids["box"]).text_frame.text, "框里的字")

    def test_shape_and_table_dims_untouched(self):
        """写回单元格时页数、每页 shape 数、表格行列数都不变。"""
        data, ids = _build_table_deck()
        before = Presentation(io.BytesIO(data))
        counts_before = [len(s.shapes._spTree) for s in before.slides]
        out = apply_text_edits(data, [{"page": 0, "sid": ids["tbl"], "row": 0, "col": 0, "text": "动一格"}])
        after = Presentation(io.BytesIO(out))
        self.assertEqual([len(s.shapes._spTree) for s in after.slides], counts_before)
        tbl = _find(after, 0, ids["tbl"]).table
        self.assertEqual(len(tbl.rows), 2)
        self.assertEqual(len(tbl.columns), 3)

    def test_cell_and_box_edits_mixed(self):
        """同一批里既有单元格编辑、又有普通文字框编辑 → 各就各位互不干扰。"""
        data, ids = _build_table_deck()
        out = apply_text_edits(data, [
            {"page": 0, "sid": ids["tbl"], "row": 1, "col": 0, "text": "表格改了"},
            {"page": 0, "sid": ids["box"], "text": "框也改了"},
        ])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_cell_text(prs, 0, ids["tbl"], 1, 0), "表格改了")
        self.assertEqual(_find(prs, 0, ids["box"]).text_frame.text, "框也改了")


@unittest.skipUnless(_HAS_PPTX, "python-pptx 未安装")
class TestPptWriteCli(unittest.TestCase):
    """cmd_ppt_write：stdin 读 {base_pptx_b64, edits} → 就地写回 → 发一条 file 事件 + done。"""

    def test_write_back_emits_edited_file(self):
        data, ids = _build_foreign_deck()
        evs = _run_cmd(cli.cmd_ppt_write, {
            "base_pptx_b64": base64.b64encode(data).decode("ascii"),
            "edits": [{"page": 0, "sid": ids["a"], "text": "命令行改的"}],
            "name": "改后的演示",
        })
        types = [e.get("type") for e in evs]
        self.assertIn("file", types)
        self.assertEqual(types[-1], "done")
        fev = next(e for e in evs if e.get("type") == "file")
        self.assertEqual(fev.get("ext"), "pptx")
        self.assertEqual(fev.get("name"), "改后的演示")
        self.assertNotIn("source", fev)  # 外部件不写 source 旁车（免下次被当引擎件重渲又漂移）
        out = base64.b64decode(fev["b64"])
        prs = Presentation(io.BytesIO(out))
        self.assertEqual(_find(prs, 0, ids["a"]).text_frame.text, "命令行改的")
        self.assertEqual(_find(prs, 0, ids["b"]).text_frame.text, "Beta")  # 别的框没动

    def test_missing_base_is_honest_error_not_empty_file(self):
        """没有原件 → 只发 error、绝不产空文件（编辑失败绝不弄丢原件、绝不假装成功）。"""
        evs = _run_cmd(cli.cmd_ppt_write, {"edits": [{"page": 0, "sid": 1, "text": "x"}]})
        types = [e.get("type") for e in evs]
        self.assertIn("error", types)
        self.assertNotIn("file", types)

    def test_bad_json_is_honest_error(self):
        old_in, old_out = sys.stdin, sys.stdout
        sys.stdin = io.StringIO("这不是 JSON")
        sys.stdout = io.StringIO()
        try:
            cli.cmd_ppt_write(argparse.Namespace())
            raw = sys.stdout.getvalue()
        finally:
            sys.stdin, sys.stdout = old_in, old_out
        self.assertIn("error", raw)
        self.assertNotIn('"type": "file"', raw)

    def test_save_to_passthrough(self):
        data, ids = _build_foreign_deck()
        evs = _run_cmd(cli.cmd_ppt_write, {
            "base_pptx_b64": base64.b64encode(data).decode("ascii"),
            "edits": [{"page": 0, "sid": ids["a"], "text": "存桌面"}],
            "save_to": r"C:\Users\demo\Desktop\x.pptx",
        })
        fev = next(e for e in evs if e.get("type") == "file")
        self.assertEqual(fev.get("save_to"), r"C:\Users\demo\Desktop\x.pptx")

    def test_no_edits_returns_original_unchanged(self):
        """显式复制意图 + 空 edits → 原样返回一份能打开的 pptx，不与空编辑请求混淆。"""
        data, ids = _build_foreign_deck()
        evs = _run_cmd(cli.cmd_ppt_write, {
            "base_pptx_b64": base64.b64encode(data).decode("ascii"),
            "allow_empty_copy": True,
        })
        fev = next(e for e in evs if e.get("type") == "file")
        prs = Presentation(io.BytesIO(base64.b64decode(fev["b64"])))
        self.assertEqual(_find(prs, 0, ids["a"]).text_frame.text, "Alpha")


@unittest.skipUnless(_HAS_PPTX, "python-pptx 未安装")
class TestPptWriteItemAccounting(unittest.TestCase):
    """P2-04 反例：每个原请求下标都必须有终态，未读回核实的文字绝不冒充成功。"""

    def test_unknown_shape_all_failed_has_no_file_or_save_to(self):
        data, ids = _build_foreign_deck()
        evs = _run_cmd(cli.cmd_ppt_write, {
            "base_pptx_b64": base64.b64encode(data).decode("ascii"),
            "edits": [{"page": 0, "sid": 999999, "text": "查无此框"}],
            "save_to": r"C:\Users\demo\Desktop\must-not-write.pptx",
        })
        self.assertFalse(any(e.get("type") == "file" for e in evs), "全失败仍发 file 就是假成功")
        err = next(e for e in evs if e.get("type") == "error")
        self.assertEqual(err.get("applied"), [])
        self.assertEqual(len(err.get("failed") or []), 1)
        failure = err["failed"][0]
        self.assertEqual((failure.get("index"), failure.get("code")), (0, "shape_not_found"))
        self.assertEqual(failure.get("stage"), "validate")
        self.assertTrue(failure.get("error"))
        self.assertNotIn("save_to", err)
        self.assertEqual(_find(Presentation(io.BytesIO(data)), 0, ids["a"]).text_frame.text, "Alpha")

    def test_page_and_cell_out_of_range_are_distinct_indexed_failures(self):
        foreign, ids = _build_foreign_deck()
        table, table_ids = _build_table_deck()
        cases = [
            (foreign, {"page": 99, "sid": ids["a"], "text": "越界页"}, "page_out_of_range"),
            (table, {"page": 0, "sid": table_ids["tbl"], "row": 9, "col": 0, "text": "越界格"}, "cell_out_of_range"),
        ]
        for base, edit, code in cases:
            with self.subTest(code=code):
                evs = _run_cmd(cli.cmd_ppt_write, {
                    "base_pptx_b64": base64.b64encode(base).decode("ascii"),
                    "edits": [edit],
                })
                self.assertFalse(any(e.get("type") == "file" for e in evs))
                failure = next(e for e in evs if e.get("type") == "error")["failed"][0]
                self.assertEqual((failure.get("index"), failure.get("code")), (0, code))
                if "row" in edit:
                    self.assertEqual((failure.get("row"), failure.get("col")), (9, 0))

    def test_mixed_hit_is_partial_and_preserves_original_indices(self):
        data, ids = _build_foreign_deck()
        evs = _run_cmd(cli.cmd_ppt_write, {
            "base_pptx_b64": base64.b64encode(data).decode("ascii"),
            "edits": [
                {"page": 0, "sid": ids["a"], "text": "确实写入"},
                {"page": 0, "sid": 999999, "text": "查无此框"},
            ],
        })
        fev = next(e for e in evs if e.get("type") == "file")
        self.assertEqual((fev.get("ok"), fev.get("partial")), (False, True))
        self.assertEqual([x.get("index") for x in fev.get("applied") or []], [0])
        self.assertEqual([x.get("index") for x in fev.get("failed") or []], [1])
        self.assertEqual(fev["failed"][0].get("code"), "shape_not_found")
        prs = Presentation(io.BytesIO(base64.b64decode(fev["b64"])))
        self.assertEqual(_find(prs, 0, ids["a"]).text_frame.text, "确实写入")
        self.assertEqual(_find(prs, 0, ids["b"]).text_frame.text, "Beta")

    def test_readback_mismatch_is_not_success(self):
        from unittest import mock
        from owlagent_engine import pptwrite

        data, ids = _build_foreign_deck()
        real_replace = pptwrite._replace_text_frame_keep_format

        def corrupt_after_write(tf, text):
            real_replace(tf, f"{text}·保存后损坏")

        with mock.patch.object(pptwrite, "_replace_text_frame_keep_format", new=corrupt_after_write):
            evs = _run_cmd(cli.cmd_ppt_write, {
                "base_pptx_b64": base64.b64encode(data).decode("ascii"),
                "edits": [{"page": 0, "sid": ids["a"], "text": "必须读回一致"}],
            })
        self.assertFalse(any(e.get("type") == "file" for e in evs), "读回不一致的候选不得发布")
        err = next(e for e in evs if e.get("type") == "error")
        self.assertEqual(err.get("applied"), [])
        self.assertEqual(err["failed"][0].get("code"), "readback_mismatch")
        self.assertEqual(err["failed"][0].get("stage"), "readback")


if __name__ == "__main__":
    unittest.main()
