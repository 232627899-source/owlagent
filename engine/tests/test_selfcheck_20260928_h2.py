# -*- coding: utf-8 -*-
"""2026-09-28 本机自检（第 2.4 版提示词·23 条）第二～四批：一次做对、诚实与看得见、小修。

① F-03 save_to 存进子文件夹后按名字接着改：本对话产出登记在案、同名恰好一份 → 直接改它、第一行写明；两份以上不替它选、列出来；
   写文件新建在根目录时说清另有同名的在哪；根目录没有时绝不再说「这次改的是根目录这份」。
② F-05 搜索回一张连结果栏都没有的空壳页＝被拦下（冷却、照实说、换词没用）；真查无结果的页照样有结果栏；同一轮连着两次「没对上」补一句。
③ F-09 / F-10 改文档：PPT 多处命中写明第几页哪个框、带 page 只改那一页；Word 写明第几段、occurrence 挑第几处；
   正文段落里没有就到表格格子里找；读回的整行「苹果 | 3」逐格改 / 删整行 / 说清怎么拆；不认识的参数写明已忽略。
④ F-15 存知识库回执当场给出新条目号（事件里带同一个号，后端用它落库）。
⑤ F-07 计划标后面某步完成、顺带收口前面的：写明是哪几步、原来什么状态、怎么改回。
⑥ F-08 混合 PDF 里「一个字没有、只有一张小图」的页也交识图（原先图占不到四成就静默丢掉）。
⑦ F-11 扩展名是图片、内容是文字：按文本读、回执写明；批量抠图试运行不把它数成图。
⑧ F-17 连着写的命令：UTF-8 行与代码页行混在一起时逐行解，不再把 UTF-8 那几行解成乱码；截在半个字上的 UTF-8 不被当 GBK。
⑨ F-18 搜文件日期写到 1970 年以前：说清最早能写到哪天，不漏程序原文。
⑩ F-19 做 3D 能直接用本机上的一张图（试运行同一处核对）。
⑪ F-20 同一轮刚记过的记忆再记：说清已有、没重复存。
⑫ F-22 出文件能试运行：不生成文件、不配图；PPT 数出要生成几张背景图、用哪个生图模型；试运行不动「格式纠正」那本账。
⑬ F-23 老版 .xls / .doc 能读不能改说清楚。
⑭ 流程「等待条件：包含某几个字」与核对同一把尺：浏览器回执里系统自己的话不算。
"""
import ast
import io
import os
import re
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from owlagent_engine import tools  # noqa: E402  先导 tools（真实加载顺序）
from owlagent_engine import convmirror, cutouttools, docedit_ops, fileread, memevents, procutil, roundreset, webtools  # noqa: E402
from owlagent_engine.rpa import runner  # noqa: E402
from tests.test_000_suite_guard import fresh_plan_state  # noqa: E402


def _text(out):
    return out.get("text") if isinstance(out, dict) else (out[0] if isinstance(out, tuple) else str(out))


class _Ws(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_h2_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp})
        self._env.start()
        self._saved = (tools._ALLOW_FS_READ, tools._ALLOW_FS_WRITE)
        tools.set_fs_read(True)
        tools.set_fs_write(True)
        tools._FILE_STATE.clear()
        tools._READ_SERVED.clear()

    def tearDown(self):
        roundreset.reset_round_state()
        tools._FILE_STATE.clear()
        tools._READ_SERVED.clear()
        tools._ALLOW_FS_READ, tools._ALLOW_FS_WRITE = self._saved
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def put(self, rel, text):
        p = os.path.join(self.tmp, rel)
        os.makedirs(os.path.dirname(p) or self.tmp, exist_ok=True)
        with open(p, "w", encoding="utf-8") as f:
            f.write(text)
        return p


# ───────────────────────────── ① F-03 ─────────────────────────────
class TestEditSavedOutputByName(_Ws):
    def _make_saved(self):
        self.put(os.path.join("自检临时", "成品", "样稿.md"), "# 样稿\n\n第二页 问题\n")
        convmirror._note_saved("样稿.md", "自检临时/成品/样稿.md")

    def test_unique_registered_output_is_edited(self):
        self._make_saved()
        d = _text(tools.tool_edit_document({"path": "样稿.md", "operations": [{"op": "replace_text", "find": "第二页 问题", "text": "第二页 答案"}]}))
        self.assertTrue(d.startswith("（根目录没有「样稿.md」，按名字找到了本对话产出的「自检临时/成品/样稿.md」——改的就是它。）"), d[:120])
        self.assertIn("已就地精修", d)
        f = _text(tools.tool_edit_file({"path": "样稿.md", "old": "第二页 答案", "new": "第二页 结论"}))
        self.assertIn("按名字找到了本对话产出的「自检临时/成品/样稿.md」", f)
        with open(os.path.join(self.tmp, "自检临时", "成品", "样稿.md"), encoding="utf-8") as fh:
            self.assertIn("第二页 结论", fh.read())
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "样稿.md")), "根目录没多出一份")

    def test_not_registered_or_two_copies_not_chosen(self):
        self.put(os.path.join("别处", "样稿.md"), "别处的\n")
        d = _text(tools.tool_edit_document({"path": "样稿.md", "operations": [{"op": "replace_text", "find": "别处", "text": "x"}]}))
        self.assertTrue(d.startswith("（注意：工作区根目录没有「样稿.md」；同名的在「别处/样稿.md」——要改它，就把路径写全再调一次。）"), d[:120])
        self.assertNotIn("这次改的是工作区根目录这份", d, "根目录没有就绝不说改的是根目录这份")
        self._make_saved()
        d2 = _text(tools.tool_edit_document({"path": "样稿.md", "operations": [{"op": "replace_text", "find": "问题", "text": "x"}]}))
        self.assertIn("同名的有「别处/样稿.md」、「自检临时/成品/样稿.md」——要改哪一份", d2, "两份以上不替它选")
        with open(os.path.join(self.tmp, "自检临时", "成品", "样稿.md"), encoding="utf-8") as fh:
            self.assertIn("第二页 问题", fh.read(), "一个字没动")

    def test_write_new_at_root_says_where_others_are(self):
        self._make_saved()
        w = _text(tools.tool_write_file({"path": "样稿.md", "content": "新建的"}))
        self.assertTrue(w.startswith("（注意：工作区根目录原来没有「样稿.md」，这次新建在工作区根目录；同名的另有「自检临时/成品/样稿.md」"), w[:120])
        tools._FILE_STATE.clear()
        w2 = _text(tools.tool_write_file({"path": "样稿.md", "content": "再写一次"}))
        self.assertIn("这次写的是工作区根目录这份", w2, "根目录已有：照旧说用的是哪份")

    def test_saved_output_needs_registry(self):
        self.put(os.path.join("子", "独一份.md"), "内容\n")
        self.assertEqual(fileread._same_name_saved_output("独一份.md"), "", "不是本对话登记的产出：不替它选")
        convmirror._note_saved("独一份.md", "子/独一份.md")
        self.assertEqual(fileread._same_name_saved_output("独一份.md"), "子/独一份.md")
        self.assertEqual(fileread._same_name_saved_output("子/独一份.md"), "", "路径写全了：不需要")


# ───────────────────────────── ② F-05 ─────────────────────────────
class TestSearchEmptyShell(unittest.TestCase):
    def setUp(self):
        webtools._SEARCH_BLOCKED_UNTIL.clear()
        webtools._NO_HIT_STREAK["n"] = 0

    tearDown = setUp

    def test_empty_shell_is_blocked_real_no_result_is_not(self):
        with self.assertRaises(webtools._SearchBlocked):
            webtools._search_block_check("<html><body><script>var x=1</script></body></html>", ('id="b_results"', "b_algo", "b_no"))
        webtools._search_block_check('<html><ol id="b_results"><li class="b_no">没有找到</li></ol></html>', ('id="b_results"', "b_algo", "b_no"))
        webtools._search_block_check('<html><div class="no-results">No results.</div></html>', ("result__a", "results_links", "no-results", 'id="links"'))
        webtools._search_block_check("<html><body>什么都没有</body></html>")  # 没给结果栏记号：照旧只看拦截词

    def test_engines_raise_on_empty_shell(self):
        class _R:
            def __init__(self, b):
                self.b = b

            def read(self, n=-1):
                return self.b

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        shell = b"<html><body><div id='app'></div></body></html>"
        with mock.patch.object(tools, "build_web_opener", lambda u: type("O", (), {"open": lambda s, req, timeout=12: _R(shell)})()):
            with self.assertRaises(webtools._SearchBlocked):
                webtools._search_bing_cn("无锡 天气")
            with self.assertRaises(webtools._SearchBlocked):
                webtools._search_duckduckgo("无锡 天气")

    def test_blocked_receipt_and_cooldown(self):
        def shell(q, timeout=12):
            webtools._search_block_check("<html></html>", ('id="b_results"',))
            return []

        with mock.patch.object(tools, "_web_search_engines", return_value=[("bing_cn", shell)]):
            out = webtools.tool_web_search({"query": "无锡 明天天气"})
        self.assertIn("搜索这次被拦下了", out)
        self.assertIn("连结果栏都没有", out)
        self.assertIn("换关键词没用", out)
        self.assertNotIn("换个更常见的说法", out)
        self.assertGreater(webtools._SEARCH_BLOCKED_UNTIL.get("bing_cn", 0), time.time(), "冷却两分钟")

    def test_no_hit_streak(self):
        hits = {"n": 0}

        def empty(q, timeout=12):
            return []

        def one(q, timeout=12):
            hits["n"] += 1
            return [{"url": "https://example.org/a", "title": "甲", "snippet": "乙"}]

        with mock.patch.object(tools, "_web_search_engines", return_value=[("bing_cn", empty)]):
            a = webtools.tool_web_search({"query": "冷门词一"})
            b = webtools.tool_web_search({"query": "冷门词二"})
        self.assertNotIn("连着", a, "头一次：不说")
        self.assertIn("这一轮已经连着 2 次搜不到了", b)
        self.assertIn("换词意义不大", b)
        self.assertNotIn("换个更常见的说法", b, "连着两次：不再一边劝换词、一边说换词没用")
        self.assertIn("换个更常见的说法", a, "头一次：照旧给换词的建议")
        with mock.patch.object(tools, "_web_search_engines", return_value=[("bing_cn", one)]):
            webtools.tool_web_search({"query": "有结果的"})
        self.assertEqual(webtools._NO_HIT_STREAK["n"], 0, "搜到一次就归零")
        webtools._NO_HIT_STREAK["n"] = 3
        roundreset.reset_round_state()
        self.assertEqual(webtools._NO_HIT_STREAK["n"], 0, "新一轮从零数")


# ───────────────────────────── ③ F-09 / F-10 ─────────────────────────────
def _docx_bytes():
    import docx

    d = docx.Document()
    d.add_paragraph("第一段 价格")
    d.add_paragraph("第二段 价格")
    t = d.add_table(rows=3, cols=2)
    for r, (a, b) in enumerate((("水果", "数量"), ("苹果", "3"), ("梨", "5"))):
        t.cell(r, 0).text, t.cell(r, 1).text = a, b
    b = io.BytesIO()
    d.save(b)
    return b.getvalue()


def _docx_text(raw):
    import docx

    d = docx.Document(io.BytesIO(raw))
    return [p.text for p in d.paragraphs], [[c.text for c in row.cells] for row in d.tables[0].rows] if d.tables else []


def _pptx_bytes():
    from pptx import Presentation

    prs = Presentation()
    s1 = prs.slides.add_slide(prs.slide_layouts[1])
    s1.shapes.title.text = "目录"
    s1.placeholders[1].text = "第二页 问题"
    s2 = prs.slides.add_slide(prs.slide_layouts[1])
    s2.shapes.title.text = "第二页 问题"
    s2.placeholders[1].text = "正文"
    b = io.BytesIO()
    prs.save(b)
    return b.getvalue()


class TestEditLocate(unittest.TestCase):
    def run_ops(self, raw, ext, ops):
        return docedit_ops.apply_surgical(raw, ext, ops)

    def test_word_multi_hit_lists_paragraphs_and_occurrence_picks(self):
        raw = _docx_bytes()
        r = self.run_ops(raw, "docx", [{"op": "replace_text", "find": "价格", "text": "报价"}])
        self.assertIn("对上了 2 段（须唯一——多带几个字，或加 occurrence 指第几处）：价格——在第 1、2 段", r["failed"][0])
        r = self.run_ops(raw, "docx", [{"op": "replace_text", "find": "价格", "text": "报价", "occurrence": 2}])
        self.assertEqual(r["applied"], ["replace_text（第 2 段·第 2 处）"])
        self.assertEqual(_docx_text(r["out"])[0], ["第一段 价格", "第二段 报价"])
        r = self.run_ops(raw, "docx", [{"op": "replace_text", "find": "价格", "text": "报价", "occurrence": 3}])
        self.assertIn("只对上 2 处，没有第 3 处", r["failed"][0])
        r = self.run_ops(raw, "docx", [{"op": "delete", "find": "价格", "occurrence": 1}])
        self.assertEqual(_docx_text(r["out"])[0], ["第一段 ", "第二段 价格"])

    def test_word_table_cells_and_rows(self):
        raw = _docx_bytes()
        r = self.run_ops(raw, "docx", [{"op": "replace_text", "find": "苹果", "text": "香蕉"}])
        self.assertEqual(r["applied"], ["replace_text（表格第 2 行第 1 列）"])
        self.assertEqual(_docx_text(r["out"])[1][1], ["香蕉", "3"])
        r = self.run_ops(raw, "docx", [{"op": "replace_text", "find": "苹果 | 3", "text": "苹果 | 7"}])
        self.assertEqual(r["applied"], ["replace_text（表格第 2 行·逐格改了 1 格）"])
        self.assertEqual(_docx_text(r["out"])[1][1], ["苹果", "7"])
        r = self.run_ops(raw, "docx", [{"op": "replace_text", "find": "苹果 | 3", "text": "苹果7"}])
        self.assertIn("是表格第 2 行（读回时用 | 隔开各格）：要逐格改，text 也写成同样 2 格", r["failed"][0])
        self.assertIn("或分别 find「苹果」", r["failed"][0])
        r = self.run_ops(raw, "docx", [{"op": "delete", "find": "苹果 | 3"}])
        self.assertEqual(r["applied"], ["delete（表格第 2 行整行）"])
        self.assertEqual(_docx_text(r["out"])[1], [["水果", "数量"], ["梨", "5"]])
        r = self.run_ops(raw, "docx", [{"op": "delete", "find": "苹果"}])
        self.assertEqual(_docx_text(r["out"])[1][1], ["", "3"], "格子里删字：只删字、格子留着")
        r = self.run_ops(raw, "docx", [{"op": "replace_text", "find": "西瓜 | 9", "text": "x"}])
        self.assertIn("find 里的 | 多半是读回时隔开表格各格的记号", r["failed"][0])

    def test_ppt_page_filter_and_listing(self):
        raw = _pptx_bytes()
        r = self.run_ops(raw, "pptx", [{"op": "replace_text", "find": "第二页 问题", "text": "第二页 答案"}])
        self.assertIn("命中 2 个文本框（须唯一）：第二页 问题——在第 1 页第 2 个文本框、第 2 页的标题；加 page（页码）只改其中一页", r["failed"][0])
        r = self.run_ops(raw, "pptx", [{"op": "replace_text", "find": "第二页 问题", "text": "第二页 答案", "page": 2}])
        self.assertEqual(r["applied"], ["replace_text（第 2 页）"])
        from pptx import Presentation

        prs = Presentation(io.BytesIO(r["out"]))
        self.assertEqual([s.shapes.title.text for s in prs.slides], ["目录", "第二页 答案"])
        self.assertIn("第二页 问题", prs.slides[0].placeholders[1].text_frame.text, "目录页那处一个字没动")
        r = self.run_ops(raw, "pptx", [{"op": "replace_text", "find": "正文", "text": "x", "page": 1}])
        self.assertIn("第 1 页没有「正文」——在第 2 页第 2 个文本框", r["failed"][0])
        r = self.run_ops(raw, "pptx", [{"op": "replace_text", "find": "正文", "text": "x", "page": 9}])
        self.assertIn("page 越界：9（共 2 页）", r["failed"][0])

    def test_unknown_keys_said(self):
        r = self.run_ops(_docx_bytes(), "docx", [{"op": "replace_text", "find": "价格", "text": "x", "page": 2, "sheet_name": "a"}])
        self.assertIn("不认识的参数已忽略：第 1 条的 page、sheet_name", r["keys_note"])
        self.assertIn("Word 没有固定的页", r["keys_note"])
        self.assertNotIn("keys_note", self.run_ops(_pptx_bytes(), "pptx", [{"op": "replace_text", "find": "正文", "text": "x", "page": 2}]))

    def test_keys_table_covers_what_editors_read(self):
        src = Path(docedit_ops.__file__).read_text(encoding="utf-8")
        funcs = {n.name: n for n in ast.parse(src).body if isinstance(n, ast.FunctionDef)}

        def read_keys(fn):
            ks = set()
            for node in ast.walk(fn):
                if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "get"
                        and isinstance(node.func.value, ast.Name) and node.func.value.id == "e" and node.args
                        and isinstance(node.args[0], ast.Constant)):
                    ks.add(node.args[0].value)
            return ks

        for fmt, names in (("text", ("edit_text",)), ("docx", ("edit_docx",)), ("xlsx", ("edit_xlsx", "_xlsx_zip_surgery")),
                           ("pptx", ("edit_pptx",)), ("pdf", ("edit_pdf",))):
            used = set().union(*(read_keys(funcs[n]) for n in names)) - docedit_ops._OP_BASE_KEYS
            self.assertEqual(used - docedit_ops._KEYS_BY_FORMAT[fmt], set(), f"{fmt} 编辑器读了没登记的参数（会被误报成不认识）")


# ───────────────────────────── ④ F-15 ─────────────────────────────
class TestKnowledgeEntryId(unittest.TestCase):
    def test_id_in_event_and_receipt(self):
        out = tools.tool_add_to_knowledge({"title": "青柠计划报价口径", "content": "按含税价报。"})
        eid = out["side"]["knowledge"]["id"]
        self.assertRegex(eid, r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
        self.assertIn("entry_id 是 %s" % eid, out["text"])
        self.assertIn("supersedes 就填这个", out["text"])
        self.assertNotEqual(eid, tools.tool_add_to_knowledge({"title": "b", "content": "c"})["side"]["knowledge"]["id"])


# ───────────────────────────── ⑤ F-07 ─────────────────────────────
class TestPlanCloseNote(unittest.TestCase):
    def setUp(self):
        fresh_plan_state(self)
        self._tmp = tempfile.mkdtemp(prefix="oa_h2p_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self._tmp})
        self._env.start()

    def tearDown(self):
        tools._CODING_PLAN.clear()
        self._env.stop()
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_done_names_what_it_closed(self):
        tools.tool_coding_plan({"action": "set", "steps": ["一", "二", "三", "四"]})
        tools.tool_coding_plan({"action": "doing", "index": 1})
        out = tools.tool_coding_plan({"action": "done", "index": 3})
        self.assertIn("（第 1、2 步原来是进行中 / 待办，已一并标完成；哪步其实没做完，就调 coding_plan(action=doing, index=那一步，如 1) 改回来。）", out)
        self.assertEqual([s["status"] for s in tools._CODING_PLAN[:3]], ["done", "done", "done"], "收口本身照旧")
        out2 = tools.tool_coding_plan({"action": "done", "index": 4})
        self.assertNotIn("一并标完成", out2, "前面都收口了：不说")


# ───────────────────────────── ⑥ F-08 ─────────────────────────────
class TestPdfSmallImagePage(_Ws):
    def _pdf(self):
        from reportlab.lib.pagesizes import A4
        from reportlab.pdfgen import canvas
        from PIL import Image

        img = os.path.join(self.tmp, "小图.png")
        Image.new("RGB", (60, 60), (200, 30, 30)).save(img)
        path = os.path.join(self.tmp, "混合.pdf")
        c = canvas.Canvas(path, pagesize=A4)
        c.drawString(72, 760, "Page one has an ordinary text layer with plenty of characters.")
        c.showPage()
        c.drawImage(img, 72, 600, width=120, height=120)  # 占版面不到四成、这一页一个字都没有
        c.showPage()
        c.save()
        return path

    def test_zero_char_small_image_page_goes_to_ocr(self):
        path = self._pdf()
        seen = {}

        def fake_ocr(full, pnos):
            seen["pnos"] = list(pnos)
            return {pno: "自检临时 图片文字 12345" for pno in pnos}

        with mock.patch.object(fileread, "_ocr_pdf_pages", side_effect=fake_ocr):
            out = _text(tools.tool_read_file({"path": "混合.pdf"}))
        self.assertEqual(seen.get("pnos"), [1], "第 2 页（0 起是 1）交识图")
        self.assertIn("〔第 2 页主要是图片，已识图转录（按页识别的文字，不是精确排版）〕\n自检临时 图片文字 12345", out)
        self.assertIn("Page one has an ordinary text layer", out, "文字页一字不动")


# ───────────────────────────── ⑦ F-11 ─────────────────────────────
class TestImageExtButText(_Ws):
    def test_read_as_text_and_not_counted_as_image(self):
        self.put("假装是图片.jpg", "这其实是一段纯文本。\n第二行。\n")
        from PIL import Image

        Image.new("RGB", (20, 20), (0, 0, 255)).save(os.path.join(self.tmp, "真图片.png"))
        out = _text(tools.tool_read_file({"path": "假装是图片.jpg"}))
        self.assertIn("（扩展名是 .jpg，按文件头看其实是文本，已按文本读）", out)
        self.assertIn("这其实是一段纯文本", out)
        dry = cutouttools.cutout_dry_run("cutout_batch", {"dir": self.tmp})
        self.assertIn("里的 1 张图片逐张抠（真图片.png）", dry)
        self.assertIn("另有 1 个扩展名是图片、内容其实不是（假装是图片.jpg（其实是文本）），不处理。", dry)
        imgs, _sn, fakes = cutouttools._batch_images(Path(self.tmp))
        self.assertEqual([f.name for f in imgs], ["真图片.png"])
        self.assertEqual(fakes, ["假装是图片.jpg（其实是文本）"])

    def test_binary_or_real_image_not_called_text(self):
        with open(os.path.join(self.tmp, "乱码.jpg"), "wb") as f:
            f.write(bytes(range(256)) * 8)
        self.assertIsNone(fileread._sniff_real_ext(Path(self.tmp, "乱码.jpg"), "jpg"), "二进制不当文字")
        with open(os.path.join(self.tmp, "控制字节.jpg"), "wb") as f:
            f.write(bytes(range(32)) * 64)  # 全是控制字节：UTF-8 解得通，但不是文字
        self.assertIsNone(fileread._sniff_real_ext(Path(self.tmp, "控制字节.jpg"), "jpg"), "成片控制字节不当文字")
        from PIL import Image

        Image.new("RGB", (8, 8)).save(os.path.join(self.tmp, "其实是png.jpg"), format="PNG")
        self.assertEqual(fileread._sniff_real_ext(Path(self.tmp, "其实是png.jpg"), "jpg"), "png")
        self.put("说明.txt", "普通文字")
        self.assertIsNone(fileread._sniff_real_ext(Path(self.tmp, "说明.txt"), "txt"), "扩展名本来就是文字：不纠正")


# ───────────────────────────── ⑧ F-17 ─────────────────────────────
class TestMixedCommandOutput(unittest.TestCase):
    def test_utf8_and_codepage_lines(self):
        mixed = "D:\\AI项目\\owlagent\n".encode("utf-8") + " 驱动器 D 中的卷是 新加卷\n".encode("gbk")
        self.assertEqual(procutil.decode_output(mixed), "D:\\AI项目\\owlagent\n 驱动器 D 中的卷是 新加卷\n")
        self.assertEqual(procutil.decode_output(" 驱动器 D 中的卷\n".encode("gbk")), " 驱动器 D 中的卷\n", "纯代码页输出照旧")
        self.assertEqual(procutil.decode_output("纯 UTF-8\n".encode("utf-8")), "纯 UTF-8\n")

    def test_truncated_utf8_tail(self):
        self.assertEqual(procutil.decode_output("中".encode("utf-8") + "文".encode("utf-8")[:2]), "中\\xe6\\x96")


# ───────────────────────────── ⑨ F-18 ─────────────────────────────
class TestSearchDateRange(_Ws):
    def test_before_1970(self):
        self.put("甲.txt", "关键词")
        out = _text(tools.tool_search_files({"query": "关键词", "until": "1900-01-02"}))
        self.assertIn("日期超出范围：「1900-01-02」——得是 1970 年以后的日期", out)
        self.assertNotIn("mktime", out)


# ───────────────────────────── ⑩ F-19 ─────────────────────────────
class TestThreeDFromLocalImage(_Ws):
    def setUp(self):
        super().setUp()
        self._g = tools._THREED_GEN
        tools.set_threed_gen({"type": "ark", "baseURL": "https://ark.invalid/api/v3", "apiKey": "k", "model": "doubao-seed3d-2-0"})
        from PIL import Image

        Image.new("RGB", (32, 32), (10, 200, 10)).save(os.path.join(self.tmp, "椅子.png"))

    def tearDown(self):
        tools.set_threed_gen(self._g)
        super().tearDown()

    def test_schema_dry_run_and_real_call_use_it(self):
        self.assertIn("image_path", tools.TOOLS["make_3d"]["parameters"]["properties"])
        dry, side = tools.run_tool("make_3d", {"image_path": "椅子.png", "dry_run": True})
        self.assertIn("方式：用本机这张图做 3D：", dry)
        self.assertIn("椅子.png", dry)
        self.assertEqual(side, {})
        miss, _ = tools.run_tool("make_3d", {"image_path": "没有这张.png", "dry_run": True})
        self.assertIn("没找到这张图", miss)
        seen = []

        def fake_gen(*a, **kw):
            seen.append((kw.get("image_b64"), kw.get("image_mime")))
            return {"error": "测试到此为止"}

        from owlagent_engine import threed

        with mock.patch.object(threed, "generate_3d", side_effect=fake_gen):
            tools.tool_make_3d({"image_path": "椅子.png"})
        with open(os.path.join(self.tmp, "椅子.png"), "rb") as fh:
            import base64

            self.assertEqual(seen, [(base64.b64encode(fh.read()).decode("ascii"), "image/png")], "真调时交出去的就是本机那张图")
        seen.clear()
        with mock.patch.object(threed, "generate_3d", side_effect=fake_gen):
            out = tools.tool_make_3d({"image_path": "没有这张.png"})
        self.assertIn("没找到这张图", _text(out))
        self.assertEqual(seen, [], "图不在：不调模型、不花钱")


# ───────────────────────────── ⑪ F-20 ─────────────────────────────
class TestRememberSameRound(unittest.TestCase):
    def tearDown(self):
        roundreset.reset_round_state()

    def test_second_time_in_round_says_already(self):
        roundreset.reset_round_state()
        memevents.set_round_memory("")
        a = memevents.remember_receipt({"text": "本轮暗号是青松七号"})
        b = memevents.remember_receipt({"text": "本轮暗号是 青松七号"})
        self.assertTrue(a.startswith("好的，我记住了"))
        self.assertTrue(b.startswith("已有同样一条记忆（这一轮前面刚记过），没重复存"), b)
        pref = memevents.remember_receipt({"text": "本轮暗号是青松七号", "kind": "preference"})
        self.assertTrue(pref.startswith("好的，我记住了"), "类别不同（偏好 / 事实）不算同一条")
        roundreset.reset_round_state()
        self.assertTrue(memevents.remember_receipt({"text": "本轮暗号是青松七号"}).startswith("好的，我记住了"), "新一轮：照常")


# ───────────────────────────── ⑫ F-22 ─────────────────────────────
class TestMakeDocumentDryRun(_Ws):
    MD = "# 自检演示\n\n## 第一页 问题\n- 要点一\n\n## 第二页 答案\n- 要点\n\n## 第三页 总结\n- 收尾\n"

    def setUp(self):
        super().setUp()
        from owlagent_engine import ppt_assets

        self._pa = ppt_assets
        self._ig = tools._IMAGE_GEN

    def tearDown(self):
        self._pa.set_context(None)
        tools._IMAGE_GEN = self._ig
        super().tearDown()

    def test_ppt_dry_run_counts_images_and_makes_nothing(self):
        self._pa.set_context({"type": "openai", "baseURL": "http://img.invalid", "model": "img-x"})
        tools._IMAGE_GEN = {"baseURL": "http://img.invalid", "model": "img-x"}
        with mock.patch.object(self._pa, "_generate", side_effect=AssertionError("试运行绝不生图")):
            out, side = tools.run_tool("make_document", {"format": "pptx", "title": "自检演示", "content": self.MD, "dry_run": True, "save_to": "桌面"})
        self.assertEqual(side, {}, "不出文件、不带任何事件")
        self.assertTrue(out.startswith("【试运行·出文件】"), out)
        self.assertIn("内容页约 3 页", out)
        self.assertIn("真做时会生成约 4 张背景图（封面一张、每个不同标题的内容页一张），用生图模型「img-x」、按它的价格计费", out)
        self.assertIn("存到：桌面", out)
        off, _ = tools.run_tool("make_document", {"format": "pptx", "content": self.MD, "with_images": False, "dry_run": True})
        self.assertIn("配图：关（with_images=false）——用纯排版背景，不花钱", off)
        self.assertIn("dry_run", tools.TOOLS["make_document"]["parameters"]["properties"])
        self.assertIn("配图按生图模型计费", tools.TOOLS["make_document"]["parameters"]["properties"]["with_images"]["description"])

    def test_dry_run_keeps_format_bookkeeping(self):
        note = {"quote": "做成PPT"}
        with mock.patch.object(tools, "_USER_FORMAT_HINT", "pptx"), mock.patch.object(tools, "_USER_FORMAT_HINT_NOTE", note, create=True):
            out, _ = tools.run_tool("make_document", {"format": "docx", "content": "# 甲\n\n正文。", "dry_run": True})
        self.assertIn("已按用户要求强制纠正", out, "试运行照样说会纠正")
        self.assertNotIn("corrected_from", note, "试运行不记「纠正过一次」这本账")


# ───────────────────────────── ⑬ F-23 ─────────────────────────────
class TestLegacyXlsWording(_Ws):
    def test_edit_says_readable(self):
        with open(os.path.join(self.tmp, "老表.xls"), "wb") as f:
            f.write(b"\xd0\xcf\x11\xe0" + b"\x00" * 600)
        out = _text(tools.tool_edit_document({"path": "老表.xls", "operations": [{"op": "set_cell", "cell": "A1", "value": 1}]}))
        self.assertIn("是老版二进制 xls 格式，能读、不能就地编辑", out)
        self.assertIn("老版二进制 .doc / .xls 能读、不能改", tools.TOOLS["edit_document"]["description"])


# ───────────────────────────── ⑭ 等待条件 ─────────────────────────────
class TestWaitConditionIgnoresReceiptWords(unittest.TestCase):
    def test_contains(self):
        ctx = {"last_output": "已打开：Example Domain（https://example.com/）。接着可 action=read 读正文、action=scroll 翻页。"}
        r = runner._exec_builtin({"kind": "wait.condition", "params": {"condition": "contains", "value": "已打开", "timeout": 0.5}}, ctx)
        self.assertEqual(r["status"], "failed", "「已打开」是回执自己的话")
        r = runner._exec_builtin({"kind": "wait.condition", "params": {"condition": "contains", "value": "Example Domain", "timeout": 0.5}}, ctx)
        self.assertEqual(r["status"], "succeeded")
        r = runner._exec_builtin({"kind": "wait.condition", "params": {"condition": "not_contains", "value": "接着可", "timeout": 0.5}}, ctx)
        self.assertEqual(r["status"], "succeeded")


if __name__ == "__main__":
    unittest.main()
