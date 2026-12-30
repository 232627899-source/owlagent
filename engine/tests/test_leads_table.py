# -*- coding: utf-8 -*-
"""门禁：采集仓「线索表 → Excel」**分卷补表头**（承 feedback_leads_mobile_first + 篇18§6 采集仓 finalize）。

_leads_text_to_md_table 把「每行一条线索·字段 ｜ 分隔」的采集文本转成 Markdown 表（再出真 Excel）。
它一直拿 text 第一行当表头——单卷没问题；但线索抓多了会**分卷**（每卷 ≤100 万字），
表头行只落在第 1 卷开头，**第 2 卷起的 text 里根本没有表头**。原先第 2 卷会把本卷第一条**真线索**
误当表头：列名变成一条真数据、那条还漏掉「手机」列、也不参与手机优先排序——正是大规模企业名录抓取
（销售的主用途、几万条一超 100 万字就分卷）会真踩的坑。

修法：finalize 出第 2 卷起时，先把第 1 卷那行表头取回来，经新增的 header_line 参数补到最前。
这张门禁钉死纯函数 _leads_text_to_md_table 的行为（此前它一条测试都没有）：
  ① 单卷（表头就在 text 里）——手机优先 + 单独「手机」列照旧，常见路径零回归；
  ② 分卷第 2 卷（text 无表头 + 传 header_line）——表头补回来、本卷第一条线索**不再被吞**、手机列齐；
  ③ 不传 header_line 时第 2 卷会把真线索当表头（**记录病灶**、证明该参数确实改变了行为）；
  ④ header_line 恰好已在最前则不重复补（幂等）；
  ⑤ 退化单列 / 空文本不炸。
"""
import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from owlagent_engine import leadledger, tools


def _header_cells(md):
    """取 Markdown 表首行（表头）的各列文字。"""
    first = (md or "").splitlines()[0] if md else ""
    return [c.strip() for c in first.strip().strip("|").split("|") if c.strip()]


class TestLeadsTableHeader(unittest.TestCase):
    HEADER = "公司名 ｜ 手机号 ｜ 联系人"

    def test_single_volume_mobile_first_and_column(self):
        """单卷（表头就在 text 里）：手机优先排序 + 单独「手机」列，表头正确——常见路径零回归。"""
        text = (
            self.HEADER + "\n"
            "甲公司 ｜ 13800138000 ｜ 张三\n"
            "乙公司 ｜ 010-88886666 ｜ 李四\n"
        )
        md = tools._leads_text_to_md_table(text)
        cells = _header_cells(md)
        self.assertEqual(cells[0], "手机")            # 手机列排到最前
        # T124d 表头归一：公司名 / 企业名称等同义列归一成「公司」，其余原列一列不丢、顺序不变
        self.assertEqual(cells[1:], ["公司", "手机号", "联系人"])  # 原列原样保留（仅列名归一）
        self.assertIn("甲公司", md)
        self.assertIn("乙公司", md)
        self.assertIn("13800138000", md)

    def test_second_volume_with_header_line_keeps_first_lead(self):
        """★分卷第 2 卷（text 无表头）传 header_line：表头补回、本卷第一条线索不被吞、手机列齐。"""
        vol2 = (
            "丙公司 ｜ 13911112222 ｜ 王五\n"
            "丁公司 ｜ 13722223333 ｜ 赵六\n"
        )
        md = tools._leads_text_to_md_table(vol2, self.HEADER)
        cells = _header_cells(md)
        self.assertEqual(cells[0], "手机")
        self.assertEqual(cells[1:], ["公司", "手机号", "联系人"])  # 同上：T124d 列名归一
        # 两条线索都在正文里（丙公司不再被当表头吞掉）
        self.assertIn("丙公司", md)
        self.assertIn("丁公司", md)
        # 表头行是真表头、不是某条真线索
        self.assertNotIn("丙公司", md.splitlines()[0])

    def test_second_volume_without_header_line_documents_bug(self):
        """不传 header_line（旧行为）：第 2 卷第一条真线索被顶成表头——记录病灶，证明修复参数确有作用。"""
        vol2 = (
            "丙公司 ｜ 13911112222 ｜ 王五\n"
            "丁公司 ｜ 13722223333 ｜ 赵六\n"
        )
        md = tools._leads_text_to_md_table(vol2)  # 不补表头
        self.assertIn("丙公司", md.splitlines()[0])  # 真线索被顶成表头 = 正是修复要消灭的坑

    def test_header_line_idempotent_when_already_first(self):
        """header_line 恰好已是 text 第一行：不重复补（幂等），不会多出一行重复表头。"""
        text = self.HEADER + "\n甲公司 ｜ 13800138000 ｜ 张三\n"
        md = tools._leads_text_to_md_table(text, self.HEADER)
        # 表头 + 分隔 + 1 条数据 = 3 行；若重复补表头会变 4 行
        self.assertEqual(len(md.splitlines()), 3)
        self.assertEqual(_header_cells(md)[0], "手机")

    def test_degenerate_single_column_with_header_line(self):
        """无分隔符的退化单列，分卷补表头也不炸、两条内容都在。"""
        md = tools._leads_text_to_md_table("第二行\n第三行", "第一行")
        self.assertEqual(_header_cells(md), ["第一行"])
        self.assertIn("第二行", md)
        self.assertIn("第三行", md)

    def test_empty_text_stays_empty(self):
        """空文本（不补表头）仍返回空串。"""
        self.assertEqual(tools._leads_text_to_md_table(""), "")


class TestFixedLeadHeader(unittest.TestCase):
    """门禁：线索表**固定表头**（T124d·卡片验收「3 次导出表头一致且手机号第 1 列」）。

    痛点：同一批线索导两次，列名/列序还不一样（这次叫「公司名」下次叫「企业名称」、手机号一会儿第 3 列一会儿第 5 列），
    销售拿去做表得重新对一遍列——名单一多就对不动了。
    修法：同义列名归一到标准名（手机/公司/座机/邮箱/来源/时间）+ 已识别列按固定序前置，**手机号永远第 1 列**。
    ★两全解（铁律 0）：**绝不按固定 6 列裁表**——识别不出的原列（联系人/职务/行业/地址/备注…）
      一列不丢地跟在后面、相对顺序原样保留；列数、行数、每一格内容一字不动，只是列名归一 + 列序固定。
    """

    def test_fixed_header_three_exports_identical(self):
        """同一份线索文本连出 3 次：表头逐字相同，且第 1 列是「手机」。"""
        text = (
            "公司名 ｜ 手机号 ｜ 联系人\n"
            "甲公司 ｜ 13800138000 ｜ 张三\n"
            "乙公司 ｜ 13911112222 ｜ 李四\n"
        )
        outs = [_header_cells(tools._leads_text_to_md_table(text)) for _ in range(3)]
        self.assertEqual(outs[0], outs[1])
        self.assertEqual(outs[1], outs[2])
        self.assertEqual(outs[0][0], "手机")

    def test_fixed_header_alias_normalization(self):
        """同义列名归一：企业名称/移动电话/固定电话/电子邮箱/出处/日期 → 公司/手机/座机/邮箱/来源/时间。"""
        text = (
            "企业名称 ｜ 移动电话 ｜ 固定电话 ｜ 电子邮箱 ｜ 出处 ｜ 日期\n"
            "甲公司 ｜ 13800138000 ｜ 0510-88886666 ｜ a@b.com ｜ 工商登记 ｜ 2026-09-05\n"
        )
        cells = _header_cells(tools._leads_text_to_md_table(text))
        self.assertEqual(cells[:6], ["手机", "公司", "座机", "邮箱", "来源", "时间"])
        # 抽号新增的「手机」列排第 1；原「移动电话」列**原样留在后面**（一列不丢，绝不为凑 6 列把它裁掉）
        self.assertIn("移动电话", cells)

    def test_no_column_is_ever_dropped(self):
        """8 个自定义列（联系人/职务/行业/规模/地址/备注/评分/跟进）一个都不能少——固定表头绝不裁表。"""
        extra = ["联系人", "职务", "行业", "规模", "地址", "备注", "评分", "跟进"]
        header = " ｜ ".join(["公司名", "手机号"] + extra)
        row = " ｜ ".join(["甲公司", "13800138000"] + ["v%d" % i for i in range(len(extra))])
        md = tools._leads_text_to_md_table(header + "\n" + row + "\n")
        cells = _header_cells(md)
        for name in extra:
            self.assertIn(name, cells, "自定义列「%s」被丢了" % name)
        self.assertEqual(len(cells), 2 + len(extra) + 1, "列数 = 原列数 + 1（新增的手机列）")
        body_cells = md.splitlines()[2].strip().strip("|").split("|")
        self.assertEqual(len(body_cells), len(cells), "每行格数与表头相等")
        for i in range(len(extra)):
            self.assertIn("v%d" % i, md, "第 %d 个自定义列的数据被丢了" % i)

    def test_unrecognized_columns_keep_original_order(self):
        """3 个识别不出的列，输出里的相对顺序与输入完全一致（只前置已识别列，其余原样跟着）。"""
        md = tools._leads_text_to_md_table(
            "联系人 ｜ 公司名 ｜ 行业 ｜ 手机号 ｜ 备注\n"
            "张三 ｜ 甲公司 ｜ 水产 ｜ 13800138000 ｜ 已联系\n"
        )
        cells = _header_cells(md)
        self.assertEqual([c for c in cells if c in ("联系人", "行业", "备注")], ["联系人", "行业", "备注"])

    def test_ledger_to_table_rowcount_equals_list(self):
        """台账 → 表：117 家名单（命中/没搜到/待查混合）出表**恰好 117 行**——名单一家都不丢。"""
        names = ["公司%d" % i for i in range(117)]
        records = {}
        for i, n in enumerate(names):
            if i % 3 == 0:
                records[n] = leadledger.make_record(n, "hit", mobile="138%08d" % i, source="工商登记")
            elif i % 3 == 1:
                records[n] = leadledger.make_record(n, "miss")
            # i % 3 == 2 的压根不写进台账 → 出表时应标「待查」（还没轮到，绝不当成"查过没有"）
        md = tools._leads_text_to_md_table(leadledger.to_lead_text(names, records))
        body = md.splitlines()[2:]
        self.assertEqual(len(body), 117, "台账出表行数必须 = 名单家数")
        self.assertEqual(_header_cells(md)[0], "手机")
        self.assertIn("待查", md)
        for n in names:
            self.assertIn(n, md, "名单里的「%s」丢了" % n)


class _FakeChunkBackend(BaseHTTPRequestHandler):
    """假的采集仓「取某卷」后端：第 1 卷带表头、第 2 卷只有数据行（模拟真分卷）。

    T126 起还兼答 /harvest/status（交付对账要读「仓里累计多少行」与临时工作台路径）与 /cleanup（末卷收尾）。
    可调项挂在 server 上：total_parts（默认 2）/ vol1_text（默认 VOL1）/ status_lines（None＝status 回 404，
    用来钉「拿不到仓况时对账优雅退回、绝不让 finalize 失败」）/ folder。"""

    HEADER = "公司名 ｜ 手机号 ｜ 联系人"
    VOL1 = HEADER + "\n甲公司 ｜ 13800138000 ｜ 张三\n乙公司 ｜ 13900139000 ｜ 李四"
    VOL2 = "丙公司 ｜ 13911112222 ｜ 王五\n丁公司 ｜ 13722223333 ｜ 赵六"  # 注意：**没有表头**

    def _send(self, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):  # 末卷收尾会 POST /cleanup——照常应答，别让它把 finalize 顶出异常
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        self._send({"ok": True, "removed": False})

    def do_GET(self):
        if "/api/browser/harvest/status" in self.path:
            lines = getattr(self.server, "status_lines", None)
            if lines is None:
                self.send_response(404)
                self.end_headers()
                return
            self._send({"ok": True, "totalLines": lines, "totalChars": 9999, "checkpoint": "",
                        "folder": getattr(self.server, "folder", "")})
            return
        if "/api/browser/harvest/chunk" not in self.path:
            self.send_response(404)
            self.end_headers()
            return
        total = int(getattr(self.server, "total_parts", 2))
        part = 2 if "part=2" in self.path else 1
        if part == 1:
            self._send({"ok": True, "part": 1, "totalParts": total,
                        "text": getattr(self.server, "vol1_text", None) or self.VOL1, "totalChars": 999})
        else:
            self._send({"ok": True, "part": 2, "totalParts": total, "text": self.VOL2, "totalChars": 999})

    def log_message(self, *a):  # 静音，别把请求日志刷进测试输出
        pass


class TestFinalizeHeaderWiring(unittest.TestCase):
    """真跑 tool_harvest finalize（走真 HTTP 到假采集仓后端）：钉死「第 2 卷会先取回第 1 卷表头、并传进制表函数」，
    第 1 卷则不做这次多余取头。用 monkeypatch 在 _leads_text_to_md_table 上装探针、抓它真正收到的 header_line。"""

    def setUp(self):
        self.srv = HTTPServer(("127.0.0.1", 0), _FakeChunkBackend)
        self.port = self.srv.server_address[1]
        self.th = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.th.start()
        self._env = (os.environ.get("OWLAGENT_PORT"), os.environ.get("OWLAGENT_INTERNAL_TOKEN"))
        os.environ["OWLAGENT_PORT"] = str(self.port)
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-token"
        self._orig = tools._leads_text_to_md_table
        self.captured = {}

        def _spy(text, header_line=""):
            self.captured["text"] = text
            self.captured["header_line"] = header_line
            return self._orig(text, header_line)

        tools._leads_text_to_md_table = _spy

    def tearDown(self):
        tools._leads_text_to_md_table = self._orig
        self.srv.shutdown()
        self.srv.server_close()
        p, t = self._env
        if p is None:
            os.environ.pop("OWLAGENT_PORT", None)
        else:
            os.environ["OWLAGENT_PORT"] = p
        if t is None:
            os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
        else:
            os.environ["OWLAGENT_INTERNAL_TOKEN"] = t

    def test_volume2_fetches_and_passes_header(self):
        """★第 2 卷：finalize 真去取回第 1 卷的表头、并把它喂给制表函数（否则第 2 卷第一条线索被吞）。"""
        out = tools.tool_harvest({"action": "finalize", "task": "线索表-测试", "part": 2, "format": "excel"})
        self.assertEqual(self.captured.get("header_line"), _FakeChunkBackend.HEADER)  # 表头确实取回并传入
        self.assertEqual(self.captured.get("text"), _FakeChunkBackend.VOL2)           # 制的是本卷（第 2 卷）
        self.assertIsInstance(out, dict)
        self.assertEqual(((out.get("side") or {}).get("file") or {}).get("ext"), "xlsx")  # 真出了 Excel 卡片

    def test_volume1_passes_no_extra_header(self):
        """第 1 卷：表头就在本卷里，不做多余取头（header_line 为空）——常见路径零回归、不白跑一次。"""
        tools.tool_harvest({"action": "finalize", "task": "线索表-测试", "part": 1, "format": "excel"})
        self.assertEqual(self.captured.get("header_line"), "")


class TestFinalizeRecon(unittest.TestCase):
    """门禁：finalize(format=excel) 的**交付对账**（T126·卡片验收「Excel 行数 ＝ 抓到条数、抓不全要如实报差额」）。

    病根（用户 8 月 4 日真机）：抓回 47 条线索，出的 Excel 只有 15 行，回执却只说「已汇总完毕」——
    少了 32 条谁都不知道。现在把「仓里抓到多少」与「表里真出多少行」摆在一起，差多少如实报。
    ★铁律 0：**只报数、永不拦交付**——文件永远照出（差额只写进回执交模型核对），
      绝不把「本来能出的表」换成「做不到 + 一句提示」。
    """

    def setUp(self):
        self.srv = HTTPServer(("127.0.0.1", 0), _FakeChunkBackend)
        self.srv.total_parts = 1          # 单卷：对账拿采集仓 status 的口径
        self.srv.status_lines = None      # 各测按需设；None＝status 回 404
        self.srv.folder = ""
        self.port = self.srv.server_address[1]
        self.th = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.th.start()
        self._env = (os.environ.get("OWLAGENT_PORT"), os.environ.get("OWLAGENT_INTERNAL_TOKEN"))
        os.environ["OWLAGENT_PORT"] = str(self.port)
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-token"

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        p, t = self._env
        if p is None:
            os.environ.pop("OWLAGENT_PORT", None)
        else:
            os.environ["OWLAGENT_PORT"] = p
        if t is None:
            os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
        else:
            os.environ["OWLAGENT_INTERNAL_TOKEN"] = t

    def _vol1(self, rows):
        """造一卷：表头 + rows 条数据。"""
        return _FakeChunkBackend.HEADER + "\n" + "\n".join(
            "公司%d ｜ 138%08d ｜ 联系人%d" % (i, i, i) for i in range(rows))

    def _finalize(self):
        return tools.tool_harvest({"action": "finalize", "task": "线索表-对账", "part": 1, "format": "excel"})

    def test_finalize_excel_receipt_reports_gap(self):
        """★抓到 47 条、表里只有 15 行：回执如实写「抓到 47 条 → 表内 15 行·差 32 条」并附临时工作台路径；
        且 Excel **照常出**（文件绝不因为对账不平而被拦下）。"""
        self.srv.vol1_text = self._vol1(15)
        self.srv.status_lines = 48        # 仓里 48 行 = 表头 1 行 + 47 条数据
        self.srv.folder = r"C:\temp\采集仓-线索表"
        out = self._finalize()
        txt = out["text"]
        self.assertIn("对账：抓到 47 条 → 表内 15 行", txt)
        self.assertIn("差 32 条", txt)
        self.assertIn("临时工作台", txt)
        self.assertIn(r"C:\temp\采集仓-线索表", txt)
        self.assertEqual(((out.get("side") or {}).get("file") or {}).get("ext"), "xlsx", "对账不平也必须照出文件")

    def test_finalize_excel_receipt_no_gap(self):
        """一条不差：回执写「一条不差」，不出现差额标注（不误报、别让模型白核对一遍）。"""
        self.srv.vol1_text = self._vol1(15)
        self.srv.status_lines = 16        # 表头 1 行 + 15 条数据 → 与表内 15 行严丝合缝
        txt = self._finalize()["text"]
        self.assertIn("对账：抓到 15 条 → 表内 15 行", txt)
        self.assertIn("一条不差", txt)
        self.assertNotIn("差 ", txt)

    def test_finalize_recon_degrades_when_status_unavailable(self):
        """采集仓 status 拿不到（404）：仍出 Excel、对账退回「本卷口径」照样给数——绝不因为对账失败让 finalize 崩。"""
        self.srv.vol1_text = self._vol1(15)
        self.srv.status_lines = None      # status 一律 404
        out = self._finalize()
        self.assertEqual(((out.get("side") or {}).get("file") or {}).get("ext"), "xlsx")
        self.assertIn("对账：抓到 15 条 → 表内 15 行", out["text"])
        self.assertNotIn("临时工作台", out["text"], "拿不到仓况就别瞎报路径")

    def test_recon_note_not_in_display_bubble(self):
        """对账行只喂模型、**不进用户气泡**（一串对账数字对用户没意义，气泡仍只摆干净的卷次进度）。"""
        self.srv.vol1_text = self._vol1(15)
        self.srv.status_lines = 48
        out = self._finalize()
        self.assertIn("对账", out["text"])
        self.assertNotIn("对账", (out.get("side") or {}).get("display", ""))

    def test_word_finalize_receipt_unchanged(self):
        """Word 卷（不是 excel）：回执里没有对账行——既有路径逐字节零回归。"""
        self.srv.vol1_text = self._vol1(3)
        self.srv.status_lines = 48
        out = tools.tool_harvest({"action": "finalize", "task": "评论-对账", "part": 1})
        self.assertNotIn("对账", out["text"])
        self.assertEqual(((out.get("side") or {}).get("file") or {}).get("ext"), "docx")


if __name__ == "__main__":
    unittest.main()
