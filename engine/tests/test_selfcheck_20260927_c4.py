# -*- coding: utf-8 -*-
"""9/27 第三份本机自检·第二批（引擎侧）：
  ① 知识库查不到时写明这次按什么查的（关键词 / 按意思），并给能换的查法（F-02 第 3 条）；
  ② 读 Excel 的抬头写明「工作表「…」（第几张，共几张）」；改表时给的是「Sheet1」这类默认名、整本只有一张表 → 按那张改并写明；
     给的是具体别的名字、或有好几张表 → 照旧拒、点名现有工作表（F-08）；
  ③ 拆表 / 合并遇到好几张工作表：写明只动了当前那张（F-08 同类）。"""
import base64
import http.server
import io
import json
import os
import shutil
import tempfile
import threading
import unittest
from pathlib import Path

from owlagent_engine import tools  # 先导 tools（真实加载顺序）
from owlagent_engine import docedit_ops, docgen, docmerge, kbsearch


def _serve(state):
    class _H(http.server.BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0) or 0)) or b"{}")
            data = json.dumps(state["reply"](self.path, body)).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *a):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


class TestKbNoHit(unittest.TestCase):
    def setUp(self):
        self.state = {"reply": lambda p, b: {}}
        self.srv = _serve(self.state)
        self._saved = {k: os.environ.get(k) for k in ("OWLAGENT_INTERNAL_TOKEN", "OWLAGENT_PORT")}
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "t"
        os.environ["OWLAGENT_PORT"] = str(self.srv.server_address[1])
        self._grant = kbsearch._KB_GRANT
        kbsearch.set_kb_grant("grant-1")
        kbsearch._LAST_QUERY.update(grant="", q="")

    def tearDown(self):
        kbsearch.set_kb_grant(self._grant)
        kbsearch._LAST_QUERY.update(grant="", q="")
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.srv.shutdown()
        self.srv.server_close()

    def _ask(self, rt):
        self.state["reply"] = lambda p, b: {"block": "", "items": [], "retrieval": rt}
        return tools.tool_search_knowledge({"query": "价格异议"})

    def test_says_how_it_searched(self):
        self.assertIn("只按关键词查了（没开按意思检索）", self._ask({"tried": False, "used": False, "failed": False}))
        self.assertIn("只按关键词查了——按意思（语义）检索这会儿不可用", self._ask({"tried": True, "used": False, "failed": True}))
        self.assertIn("关键词和按意思两路都查过了，都没对上", self._ask({"tried": True, "used": False, "failed": False}))

    def test_gives_ways_to_rephrase(self):
        out = self._ask({})
        self.assertIn("知识库里没有查到与「价格异议」相关的资料", out)
        self.assertIn("别编造——如实告诉用户", out, "如实的要求一个字不松")
        self.assertIn("用原文里可能出现的整词", out)


class _Root(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="oa_c4_")
        self._old = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp
        self.root = Path(self._tmp)
        tools._READ_SERVED.clear()
        tools._FILE_STATE.clear()

    def tearDown(self):
        tools._READ_SERVED.clear()
        tools._FILE_STATE.clear()
        if self._old is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old
        shutil.rmtree(self._tmp, ignore_errors=True)


_MD = "| 客户 | 区域 |\n|---|---|\n| 张三 | 江苏 |\n| 李四 | 广东 |"


class TestSheetNames(_Root):
    def test_read_back_names_the_sheet(self):
        (self.root / "销量表.xlsx").write_bytes(docgen.markdown_to_xlsx("销量表", _MD))
        out = tools.tool_read_file({"path": "销量表.xlsx"})
        out = out["text"] if isinstance(out, dict) else out
        self.assertIn("# 工作表「销量表」（第 1 张，共 1 张）", out, "抬头写明是工作表、第几张——和第 1 行的标题条分得开")
        self.assertIn("R1｜销量表", out, "标题条那一行照旧如实给出")

    def _one_sheet(self, title="销量表"):
        return docgen.markdown_to_xlsx(title, _MD)

    def test_default_name_on_single_sheet_uses_it(self):
        r = docedit_ops.edit_xlsx(self._one_sheet(), [{"op": "set_cell", "sheet": "Sheet1", "cell": "A3", "value": "王五"}])
        self.assertTrue(r["applied"], r)
        self.assertEqual(r["failed"], [])
        self.assertIn("只有一张表「销量表」，你给的「Sheet1」对不上，已按它改", r.get("note", ""))
        import openpyxl
        self.assertEqual(openpyxl.load_workbook(io.BytesIO(r["out"])).active["A3"].value, "王五")

    def test_specific_wrong_name_still_refused(self):
        r = docedit_ops.edit_xlsx(self._one_sheet(), [{"op": "set_cell", "sheet": "库存", "cell": "A3", "value": "王五"}])
        self.assertEqual(r["applied"], [], "给的是具体别的名字（可能拿错了文件）：绝不改到别的表上")
        self.assertIn("现有工作表：销量表", r["failed"][0])

    def test_multi_sheet_default_name_refused(self):
        import openpyxl

        wb = openpyxl.Workbook()
        wb.active.title = "一月"
        wb.create_sheet("二月")
        buf = io.BytesIO()
        wb.save(buf)
        r = docedit_ops.edit_xlsx(buf.getvalue(), [{"op": "set_cell", "sheet": "Sheet1", "cell": "A1", "value": "x"}])
        self.assertEqual(r["applied"], [], "好几张表：猜的默认名照旧拒")
        self.assertIn("现有工作表：一月、二月", r["failed"][0])

    def test_search_label_reads_new_header(self):
        (self.root / "台账.xlsx").write_bytes(docgen.markdown_to_xlsx("台账", "| 客户 | 品类 |\n|---|---|\n| 李四 | 水产料 |"))
        out = tools.tool_search_files({"query": "水产料"})
        self.assertIn("「台账」第 3 行: 李四,水产料", out, "搜索的位置说明认新抬头：写的是表名，不是整句抬头")


class TestMultiSheetSplitMerge(_Root):
    def _two_sheets(self, name):
        import openpyxl

        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = "一月"
        for row in (["客户", "区域"], ["张三", "江苏"], ["李四", "广东"]):
            ws.append(row)
        wb.create_sheet("二月").append(["客户", "区域"])
        wb.save(str(self.root / name))

    def test_split_says_which_sheet(self):
        self._two_sheets("两张表.xlsx")
        out = tools.tool_split_document({"source_path": "两张表.xlsx", "column": "区域"})
        self.assertIn("这本表有 2 张工作表，拆的是当前那张「一月」", out["text"])
        self.assertIn("「二月」没动", out["text"])

    def test_merge_says_which_sheet(self):
        self._two_sheets("甲.xlsx")
        self._two_sheets("乙.xlsx")
        out = tools.tool_merge_documents({"paths": ["甲.xlsx", "乙.xlsx"]})
        self.assertIn("有几份不止一张工作表，只合并了当前那张：甲.xlsx（合并的是「一月」，另有 1 张没并）", out["text"])

    def test_single_sheet_receipts_unchanged(self):
        (self.root / "单.xlsx").write_bytes(docgen.markdown_to_xlsx("单", _MD))
        out = tools.tool_split_document({"source_path": "单.xlsx", "column": "区域"})
        self.assertNotIn("张工作表", out["text"])
        t = docmerge.read_table(base64.b64decode(out["side"]["files"][0]["b64"]))
        self.assertEqual(t["others"], [])


class TestSearchPreview(_Root):
    """搜索预览（2026-09-27 第三份本机自检 F-14）：长行里命中落在行首那截之外时，预览给命中处前后各 80 字；
    命中超过 2000 处时按句式归类、报最多的 20 类；完整结果文件照旧整行原样、一条不少。"""

    def setUp(self):
        super().setUp()
        tools._SEARCH_SERVED.clear()

    def test_long_line_preview_centers_on_hit(self):
        lines = ["%s关键词第%d处%s" % ("头" * 600, i, "尾" * 600) for i in range(12)]
        (self.root / "journal.ndjson").write_text("\n".join(lines), encoding="utf-8")
        out = tools.tool_search_files({"query": "关键词"})
        self.assertIn("完整结果已全部写入", out, "长行太多：走完整结果文件 + 预览")
        self.assertIn("…" + "头" * 80 + "关键词第0处" + "尾" * 72, out, "预览对准命中处前后各 80 字")
        path = out.split("完整结果已全部写入（一条不漏）：", 1)[1].split("\n", 1)[0].strip()
        self.assertIn(lines[5], Path(path).read_text(encoding="utf-8"), "完整结果文件照旧整行原样")

    def test_regex_preview_centers_too(self):
        (self.root / "app.log").write_text("\n".join("%s ERROR 连接失败%s" % ("x" * 500, "y" * 500) for _ in range(12)), encoding="utf-8")
        out = tools.tool_search_files({"query": "ERROR|WARN", "regex": True})
        self.assertIn("…" + "x" * 79 + " ERROR 连接失败", out, "正则命中也对准（前 80 字含 ERROR 前那个空格）")

    def test_hit_in_head_unchanged(self):
        from owlagent_engine import fileread

        self.assertEqual(fileread._hit_lines([(3, "关键词" + "x" * 300)], {}, 120, lambda s: s.find("关键词")),
                         ["    3: 关键词" + "x" * 117], "命中就在行首那截里：照旧给行首")

    def test_many_hits_grouped_by_shape(self):
        rows = ["2026-09-27T01:%02d:08.748Z [WARN] (gw) 连接失败 编号 %d" % (i % 60, i) for i in range(2500)]
        rows += ["2026-09-27T02:00:00Z [WARN] (store) 落盘停顿 %dms" % i for i in range(120)]
        (self.root / "app.log").write_text("\n".join(rows), encoding="utf-8")
        out = tools.tool_search_files({"query": "WARN"})
        self.assertIn("【命中很多（2620 处），按句式归了类（时间、编号、数字已抹去），最多的 2 类】", out)
        self.assertIn("2500 处 · <时间> [WARN] (gw) 连接失败 编号 #", out)
        self.assertIn("120 处 · <时间> [WARN] (store) 落盘停顿 #ms", out)
        path = out.split("完整结果已全部写入（一条不漏）：", 1)[1].split("\n", 1)[0].strip()
        body = Path(path).read_text(encoding="utf-8")
        self.assertEqual(body.count("[WARN]"), 2620 + 2, "完整明细一条不少（另两处是结尾的归类里）")

    def test_few_hits_no_grouping(self):
        (self.root / "a.log").write_text("\n".join("[WARN] 第 %d 条" % i for i in range(60)), encoding="utf-8")
        self.assertNotIn("按句式归了类", tools.tool_search_files({"query": "WARN"}))


def _mixed_pdf(path, header_only=True):
    """两页：第 1 页整页是字；第 2 页一张大图 + 一行页眉（header_only=False 时第 2 页另有一大段字）。"""
    from PIL import Image
    from reportlab.pdfgen import canvas as _rl_canvas

    img = Image.new("RGB", (500, 600), (230, 200, 180))
    tmp_img = os.path.join(os.path.dirname(path), "poster.png")
    img.save(tmp_img)
    c = _rl_canvas.Canvas(path, pagesize=(595, 842))
    for i in range(30):
        c.drawString(50, 800 - i * 20, "Line %d of the first page with plenty of real text on it." % i)
    c.showPage()
    c.drawString(50, 820, "Poster page 2")
    if not header_only:
        for i in range(10):
            c.drawString(50, 780 - i * 20, "This page also has a real paragraph of text number %d." % i)
    c.drawImage(tmp_img, 40, 60, 515, 620)
    c.showPage()
    c.save()
    os.unlink(tmp_img)


class TestPdfImagePages(_Root):
    """PDF 里图片为主的页（2026-09-27 第三份本机自检 F-03）：识图可用 → 转录插回那一页；不可用 → 那一页写明没读出；
    纯文字页一字不变；字够多的页、纯文字 PDF 根本不去识图。"""

    def _read(self, ocr, backend="chat"):
        from unittest import mock

        from owlagent_engine import fileread, pdfops

        calls = []

        def fn(*a, **k):
            calls.append(1)
            return ocr

        with mock.patch.object(fileread._t, "_ocr_backend", lambda: backend), \
                mock.patch.object(fileread._t, "_CHAT_PROVIDERS", [{"model": "vision-x"}]), \
                mock.patch.object(pdfops, "_pdf_ocr_fn", lambda backend=None: fn):
            out = tools.tool_read_file({"path": "海报.pdf", "reread": True})
        return (out["text"] if isinstance(out, dict) else out), calls

    def test_image_page_transcribed_in_place(self):
        _mixed_pdf(str(self.root / "海报.pdf"))
        out, calls = self._read([{"text": "饺香逢 鲜嫩真鱼味", "bbox": (0, 0, 1, 1)}])
        self.assertEqual(len(calls), 1, "只识图片为主的那一页")
        self.assertIn("Line 29 of the first page", out, "纯文字页一字不变")
        self.assertIn("〔第 2 页主要是图片，已识图转录（按页识别的文字，不是精确排版）〕", out)
        self.assertIn("饺香逢 鲜嫩真鱼味", out)
        self.assertLess(out.index("Line 29"), out.index("饺香逢"), "插回原页位置（第 2 页在第 1 页之后）")

    def test_no_vision_says_so(self):
        _mixed_pdf(str(self.root / "海报.pdf"))
        out, calls = self._read([], backend="none")
        self.assertEqual(calls, [])
        self.assertIn("〔第 2 页主要是图片：当前模型不能识图，这页图里的字没读出来", out)

    def test_attachment_path_fills_too(self):
        """对话里上传的 PDF、给不能直读 PDF 的通道抽字时：图片页同样识图补上（与读文件同一处）。"""
        from unittest import mock

        from owlagent_engine import attachops, fileread, pdfops

        _mixed_pdf(str(self.root / "上传.pdf"))
        fn = lambda *a, **k: [{"text": "附件图里的字", "bbox": (0, 0, 1, 1)}]  # noqa: E731
        with mock.patch.object(fileread._t, "_ocr_backend", lambda: "chat"), \
                mock.patch.object(fileread._t, "_CHAT_PROVIDERS", [{"model": "vision-x"}]), \
                mock.patch.object(pdfops, "_pdf_ocr_fn", lambda backend=None: fn):
            out = attachops._pdf_text_for_plain_channel(str(self.root / "上传.pdf"), "上传.pdf")
        self.assertIn("附件图里的字", out)
        self.assertIn("Line 0 of the first page", out)

    def test_page_with_real_text_not_ocred(self):
        _mixed_pdf(str(self.root / "海报.pdf"), header_only=False)
        out, calls = self._read([{"text": "不该出现", "bbox": (0, 0, 1, 1)}])
        self.assertEqual(calls, [], "这一页有成段的字：不当图片页")
        self.assertNotIn("主要是图片", out)


class _FakeBrowser(http.server.BaseHTTPRequestHandler):
    def _send(self, obj):
        data = json.dumps(obj).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):  # noqa: N802
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self._send({"ok": True, "url": "http://127.0.0.1:9/app", "title": "应用"})

    def do_GET(self):  # noqa: N802
        self._send(self.server.text_reply)

    def log_message(self, *a):
        pass


class TestReadSettleNotes(unittest.TestCase):
    """网页打开后第一次读：页面跳了地址、等了几秒还在变——回执写明（2026-09-27 第三份本机自检 F-09）；都没有就一字不加。"""

    def setUp(self):
        self.srv = http.server.HTTPServer(("127.0.0.1", 0), _FakeBrowser)
        self.srv.text_reply = {"ok": True, "text": "首席品牌官 正式内容"}
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self._saved = {k: os.environ.get(k) for k in ("OWLAGENT_INTERNAL_TOKEN", "OWLAGENT_PORT")}
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "t"
        os.environ["OWLAGENT_PORT"] = str(self.srv.server_address[1])

    def tearDown(self):
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.srv.shutdown()
        self.srv.server_close()

    def test_moved_and_unstable_are_said(self):
        self.srv.text_reply = {"ok": True, "text": "首席品牌官 正式内容", "unstable": True, "url": "http://127.0.0.1:9/app#/home"}
        out = tools.tool_browser({"action": "open", "url": "http://127.0.0.1:9/app", "read": True})
        self.assertIn("（页面打开后跳到了：http://127.0.0.1:9/app#/home）", out)
        self.assertIn("页面等了几秒还在变化", out)
        self.assertIn("首席品牌官 正式内容", out, "正文照给")

    def test_plain_page_unchanged(self):
        out = tools.tool_browser({"action": "read"})
        self.assertNotIn("跳到了", out)
        self.assertNotIn("还在变化", out)
        self.assertIn("首席品牌官 正式内容", out)


if __name__ == "__main__":
    unittest.main()
