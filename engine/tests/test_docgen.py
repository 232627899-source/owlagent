# -*- coding: utf-8 -*-
"""文档生成器（docgen.py · make_document 主力功能）回归测试——把「绝不产出打不开的损坏文件」钉死。

使用项目 unittest，全程离线、不连任何模型：docgen 由 python-docx / openpyxl 生成并读回验证，跑法（在 engine/ 目录下）：
    python -m unittest tests.test_docgen -v
    或全部引擎门禁一起：python -m unittest discover -s tests -v

钉住的铁律（改 docgen.py 时这些必须仍绿）：
  · 特殊字符安全：用户内容里的 & < > " （公司名「A&B」、研发「R&D」、「x<y」、"引号" 等极常见）必须转义，
      绝不让它破坏 OOXML 结构——成品 docx/xlsx 里**每一个 XML 部件都必须仍是「良构 XML」**（解析器能解析）。
      这是「绝不丢产出」最后一道闸：哪条出文路径少调一次转义，带 & 的内容就会让整份文档**打不开、产出全损**。
      （docgen 此前零回归覆盖，而它是主力功能；这里给它开第一道门禁。）
  · Excel 工作表名安全：Excel 对 sheet 名有硬约束（≤31 字、不含 :\\/?*[]、不能空、不以撇号首尾、不分大小写不得重名），
      违反任一条 Excel 一打开就报"已修复部分内容"、像坏文件。AI 出的分类标题常超长或带 / : ?（日期/时间），
      故必须 sanitize——把规则与端到端的 workbook 子表名都钉死，防"分类一多/标题一长就出坏表"。
"""
import io
import os
import re
import sys
import tempfile
import unittest
import zipfile
import xml.etree.ElementTree as ET
from unittest import mock

# 让本测试无论怎么调起都能 import 到引擎包（把 engine/ 放进 sys.path）。
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import docgen as G  # noqa: E402
from owlagent_engine import tools  # noqa: E402  T126 交付对账走 tool_make_document 真路径

# 把 OOXML 里有结构意义的字符全塞进去：& < > " 及常见真实写法（A&B / R&D / x<y / <tag>）。
NASTY = 'A & B < C > D "Q" 100% R&D <tag> x<y'

# Word 文档命名空间（document.xml 根声明 xmlns:w）——按结构数「表格列数 / 每行单元格数」时用。
_WNS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def _same_time(fn):
    """只为二进制对比固定 OOXML 时间与 ZIP 项时间，真实创建时间另测。"""
    import datetime
    from functools import wraps

    class FixedDateTime(datetime.datetime):
        @classmethod
        def now(cls, tz=None):
            return cls.fromtimestamp(1704067200, tz)

    @wraps(fn)
    def run(*args, **kwargs):
        with mock.patch("datetime.datetime", FixedDateTime), mock.patch("time.time", return_value=1704067200):
            return fn(*args, **kwargs)
    return run


class TestNewOfficeProperties(unittest.TestCase):
    def test_new_documents_do_not_inherit_template_identity_and_dates(self):
        from datetime import datetime, timezone
        from owlagent_engine.pptxgen import markdown_to_pptx

        start = datetime.now(timezone.utc).replace(microsecond=0)
        for make in (G.markdown_to_docx, markdown_to_pptx):
            with self.subTest(make=make.__name__):
                with zipfile.ZipFile(io.BytesIO(make("试点进度", "## 记录\n- 确认设备编号"))) as z:
                    meta = ET.fromstring(z.read("docProps/core.xml"))
                for field in ("creator", "lastModifiedBy"):
                    self.assertEqual(meta.findtext("{*}" + field), "OwlAgent")
                self.assertEqual(meta.findtext("{*}title"), "试点进度")
                for field in ("created", "modified"):
                    dt = datetime.fromisoformat(meta.findtext("{*}" + field).replace("Z", "+00:00"))
                    self.assertLessEqual(start, dt)
                    self.assertLessEqual(dt, datetime.now(timezone.utc))


class TestFinalTable(unittest.TestCase):
    def test_no_blank_paragraph_after_final_table(self):
        table = "| 设备 | 状态 |\n|---|---|\n| 二号车 | 暂缓验收 |"
        xml = G._md_to_blocks(table + "\n\n" + table + "\n\n")
        self.assertEqual(xml.count("<w:tbl>"), 2)
        self.assertIn("</w:tbl><w:p>", xml)
        self.assertTrue(xml.endswith("</w:tbl>"))
        self.assertIn("下一段", G._md_to_blocks(table + "\n\n下一段"))


def _all_xml_parts_well_formed(data: bytes):
    """逐个解析 zip 里的每个 XML/.rels 部件；任一解析失败＝文档损坏＝打不开。
    返回 (是否全部良构, 第一个坏掉的部件名+错误 或 None)。"""
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        for n in z.namelist():
            if n.endswith(".xml") or n.endswith(".rels"):
                try:
                    ET.fromstring(z.read(n))
                except ET.ParseError as e:
                    return False, f"{n}: {e}"
    return True, None


def _part_text(data: bytes, needle: str) -> str:
    """取出 zip 中第一个名字含 needle 的部件文本（找不到返回空串）。"""
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        for n in z.namelist():
            if needle in n:
                return z.read(n).decode("utf-8")
    return ""


def _xlsx_worksheets_text(data: bytes) -> str:
    """把所有 worksheets/sheetN.xml 串起来（内容用 inlineStr，文本就在 sheet 里、无 sharedStrings 间接）。"""
    out = []
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        for n in z.namelist():
            if "worksheets/sheet" in n and n.endswith(".xml"):
                out.append(z.read(n).decode("utf-8"))
    return "\n".join(out)


class TestDocxSpecialChars(unittest.TestCase):
    """Word：标题/正文/表格里的特殊字符都转义，成品仍是良构 docx。"""

    def test_special_chars_stay_well_formed(self):
        md = (
            f"# {NASTY}\n\n含 {NASTY} 的一段正文。\n\n"
            f"| 列{NASTY} | B |\n| --- | --- |\n| {NASTY} | x<y & z |\n"
        )
        data = G.markdown_to_docx(NASTY, md)
        self.assertEqual(data[:2], b"PK")                       # docx 即 zip(OOXML)，必以 PK 开头
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"docx 出现损坏的 XML 部件：{bad}")   # 全良构＝打得开
        body = _part_text(data, "word/document.xml")
        self.assertIn("&amp;", body)                            # & 确实转义了（不是把内容丢了）
        self.assertIn("&lt;", body)                             # < 确实转义了
        self.assertNotIn("R&D", body)                           # 绝无裸 & 残留
        self.assertNotIn("<tag>", body)                         # 绝无裸 < 残留（否则即注入/损坏）


class TestXlsxSpecialChars(unittest.TestCase):
    """Excel：单元格里的特殊字符都转义，成品每个部件仍是良构 xlsx。"""

    def test_special_chars_stay_well_formed(self):
        md = (
            f"# {NASTY}\n\n| 公司 | 备注 |\n| --- | --- |\n"
            f"| {NASTY} | x<y & z |\n| 100% | A&B |\n"
        )
        data = G.markdown_to_xlsx(NASTY, md)
        self.assertEqual(data[:2], b"PK")
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"xlsx 出现损坏的 XML 部件：{bad}")
        sheets = _xlsx_worksheets_text(data)
        self.assertIn("&amp;", sheets)                          # & 确实转义了
        self.assertNotIn("A&B", sheets)                         # 裸 & 绝不残留（否则 Excel 打不开）


class TestXlsxSheetNames(unittest.TestCase):
    """Excel 工作表名铁律：≤31 字、不含 :\\/?*[]、不能空、不以撇号首尾、不分大小写不得重名。
    AI 出的分类标题常超长或带 / : ? *（日期/路径/通配），违反任一条 Excel 一打开就报「已修复部分
    内容」、像坏文件——这里把 sanitize 规则与端到端 workbook 子表名都钉死。"""

    ILLEGAL = set(":\\/?*[]")

    def test_sanitize_rules(self):
        san = G._sanitize_sheet_name
        self.assertFalse(set(san("销售/明细:2024?[A]", set())) & self.ILLEGAL, "非法字符必须清掉")
        self.assertLessEqual(len(san("标题" * 30, set())), 31, "必须截到 ≤31 字")
        self.assertEqual(san("", set()), "表格")                     # 空→兜底名
        self.assertEqual(san(None, set()), "表格")                   # None→兜底名
        r = san("'季度'", set())
        self.assertFalse(r.startswith("'") or r.endswith("'"), "不得以撇号首尾")
        u = set()
        a, b, c = san("Sales", u), san("SALES", u), san("sales", u)
        self.assertEqual(len({a.lower(), b.lower(), c.lower()}), 3, "重名（不分大小写）必须各自加后缀区分")
        u = set()
        x, y = san("数" * 31, u), san("数" * 31, u)                  # 超长且重名：去重后仍须 ≤31
        self.assertTrue(len(x) <= 31 and len(y) <= 31 and x.lower() != y.lower())

    def test_workbook_sheet_names_all_valid(self):
        # 刁钻的 ## 段名（超长 / 带非法字符 / 重名两份）→ workbook.xml 里每个 sheet 名都须合法且唯一。
        md = (
            "## " + ("超长分类名" * 10) + "\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n"   # 超长
            "## 报表/2024:Q1?[草]\n\n| A | B |\n| - | - |\n| 3 | 4 |\n\n"          # 非法字符
            "## 利润\n\n| A | B |\n| - | - |\n| 5 | 6 |\n\n"                        # 重名①
            "## 利润\n\n| A | B |\n| - | - |\n| 7 | 8 |\n"                          # 重名②
        )
        data = G.markdown_to_xlsx("年度经营分析", md)
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"xlsx 出现损坏的 XML 部件：{bad}")
        wb = _part_text(data, "xl/workbook.xml")
        ns = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
        names = [s.get("name") for s in ET.fromstring(wb).iter(ns + "sheet")]
        self.assertEqual(len(names), 4, "四个分类应出四个子表")
        for nm in names:
            self.assertTrue(1 <= len(nm) <= 31, f"sheet 名长度非法：{nm!r}")
            self.assertFalse(set(nm) & self.ILLEGAL, f"sheet 名含非法字符：{nm!r}")
            self.assertFalse(nm.startswith("'") or nm.endswith("'"), f"sheet 名撇号首尾：{nm!r}")
        self.assertEqual(len({n.lower() for n in names}), len(names), "sheet 名不得重名（不分大小写）")


class TestDocxRaggedTable(unittest.TestCase):
    """参差表格（各行列数不齐）必须补齐成矩形——_normalize_rows 是「绝不出损坏/错位表」的钉桩。
    AI 偶发把某格夹了 | 拆成两格、或某行多写/少写列；若不对齐，<w:tblGrid> 声明的列数会与各行 <w:tc>
    数对不上，Word 打开就表格错位 / 冒幽灵空列、甚至报损坏。两层钉死：单元级 _normalize_rows 矩形且不丢字
    + 端到端把参差 md 表真出成 docx 仍矩形。"""

    def test_normalize_rows_rectangular_and_lossless(self):
        nr = G._normalize_rows
        self.assertEqual(nr([["a"]], 3), [["a", "", ""]])                            # 少列→补空到 ncol
        self.assertEqual(nr([["a", "b", "c"]], 3), [["a", "b", "c"]])                # 正好→原样不变
        self.assertEqual(nr([["a", "b", "c", "d", "e"]], 3), [["a", "b", "c d e"]])  # 溢出→并进末列，d/e 一字不丢
        self.assertEqual(nr([["a", "b"]], 0), [["a b"]])                             # ncol<1 当作 1 列（整行并一格）
        out = nr([["a"], ["b", "c"], ["d", "e", "f", "g"]], 2)                       # 参差多行→全部对齐
        self.assertTrue(all(len(r) == 2 for r in out), "每行必须恰好 ncol 列（矩形）")

    def test_ragged_markdown_table_stays_rectangular(self):
        # 三体行：正好 / 少一格 / 多两格——出 docx 后表格必须仍矩形，且多出的文字并进末列、不丢。
        md = (
            "# 报表\n\n"
            "| 名称 | 备注 |\n| --- | --- |\n"
            "| 甲 |\n"
            "| 乙 | 说明A | 多出B | 多出C |\n"
        )
        data = G.markdown_to_docx("报表", md)
        self.assertEqual(data[:2], b"PK")
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"docx 出现损坏的 XML 部件：{bad}")
        doc = _part_text(data, "word/document.xml")
        tbls = list(ET.fromstring(doc).iter(_WNS + "tbl"))
        self.assertTrue(tbls, "应解析出至少一张表")
        for tbl in tbls:  # 每张表都得矩形：声明的列数＝每一行的单元格数
            ngrid = len(list(tbl.iter(_WNS + "gridCol")))
            self.assertGreaterEqual(ngrid, 2)
            for tr in tbl.iter(_WNS + "tr"):
                self.assertEqual(len(tr.findall(_WNS + "tc")), ngrid, "每行单元格数必须＝表格列数（矩形，否则 Word 表错位/损坏）")
        self.assertIn("多出B", doc)                                                  # 溢出文字并进末列、绝不丢
        self.assertIn("多出C", doc)


class TestXlsxDegenerateFallback(unittest.TestCase):
    """Excel 退化兜底（模型把"做 Excel"的内容给成了标题+段落、没有任何 Markdown 表格）也必须「绝不丢产出」（§5d）。
    旧版兜底把所有以 # 开头的标题行直接滤掉 → 多标题时只有最后一个标题侥幸当了表名、其余标题文字整条丢失，
    各段数据还被揉成一坨认不出归属（华东/华北销售揉一起）。这里钉死：标题文字一字不丢、且按原顺序保住分组。"""

    def test_multi_heading_prose_keeps_every_heading_and_grouping(self):
        md = (
            "# 华东区销售总结\n本月新签 12 单。\n回款 340 万。\n\n"
            "# 华北区销售总结\n本月新签 8 单。\n回款 210 万。"
        )
        secs = G._parse_xlsx_sections("销售月报", md)
        self.assertEqual(len(secs), 1, "无表格 → 退化成一段")
        flat = [c for r in secs[0]["rows"] for c in r]
        # 两个标题文字都必须在（旧版会丢掉第一个）
        self.assertIn("华东区销售总结", flat, "第一个标题绝不能被丢掉")
        self.assertIn("华北区销售总结", flat, "第二个标题必须保留")
        # 数据也都在
        for must in ("本月新签 12 单。", "回款 340 万。", "本月新签 8 单。", "回款 210 万。"):
            self.assertIn(must, flat, f"数据行不能丢：{must}")
        # 分组顺序：华东标题必须排在华东的数据之前、且在华北标题之前（保住"谁属于谁"）
        self.assertLess(flat.index("华东区销售总结"), flat.index("本月新签 12 单。"))
        self.assertLess(flat.index("华东区销售总结"), flat.index("华北区销售总结"))
        self.assertLess(flat.index("华北区销售总结"), flat.index("本月新签 8 单。"))
        # 表名用文档标题（不再被某个小节标题顶替）
        self.assertEqual(secs[0]["title"], "销售月报")
        # 端到端：能产出良构 xlsx，且两个标题文字都进了文件
        data = G.markdown_to_xlsx("销售月报", md)
        self.assertEqual(data[:2], b"PK")
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"xlsx 出现损坏的 XML 部件：{bad}")
        sheet_xml = _xlsx_worksheets_text(data)
        self.assertIn("华东区销售总结", sheet_xml, "成品 Excel 里第一个标题文字绝不能消失")
        self.assertIn("华北区销售总结", sheet_xml)

    def test_no_heading_prose_unchanged(self):
        # 无标题纯段落：兜底行为与历史一致（表名＝文档标题、内容逐行成单列），不因本次修复回归。
        secs = G._parse_xlsx_sections("我的表", "第一行内容。\n第二行内容。")
        self.assertEqual(secs[0]["title"], "我的表")
        flat = [c for r in secs[0]["rows"] for c in r]
        self.assertEqual(flat, ["第一行内容。", "第二行内容。"])


class TestStrayCodeFence(unittest.TestCase):
    """``` 代码围栏必须**成对**才认（_honor_fences＝全文 ``` 行数为偶数才吞其间内容）——这是「绝不丢产出」
    最隐蔽的一道闸（§5d）。AI 偶发只吐**一个**未闭合的 ``` （或正文里偶提一次 ```），若错把它当代码态起点，
    会把它之后的**整篇正文/表格/标题全当代码缓冲吞光**：表格塌成字面「| a | b |」、标题塌成「# 字样」、版式尽毁。
    docx(_md_to_blocks) 与 xlsx(_parse_xlsx_sections) 同口径，这里把两条主力出文路径都钉死：落单围栏后的内容
    一字不吞、成对围栏正常成代码块、``` 记号本身绝不残留成字面。"""

    def test_word_stray_fence_does_not_swallow_following_content(self):
        # 一个落单（未闭合、奇数个）的 ```，其后的标题+表格+结尾正文都绝不能被吞，必须照常出。
        md = (
            "# 报告\n\n正文一段。\n\n"
            "```\n"                                              # 落单围栏：奇数个 → 不进代码态
            "## 关键章节\n\n"                                     # 这之后全部内容都不许被吞光
            "| 名称 | 数值 |\n| --- | --- |\n| 甲 | 100 |\n\n"
            "结尾正文 SURVIVE_MARK。\n"
        )
        data = G.markdown_to_docx("报告", md)
        self.assertEqual(data[:2], b"PK")
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"docx 出现损坏的 XML 部件：{bad}")
        doc = _part_text(data, "word/document.xml")
        self.assertIn("关键章节", doc)                            # 落单围栏后的标题没被吞
        self.assertIn("SURVIVE_MARK", doc)                       # 结尾正文没被吞
        self.assertNotIn("```", doc)                             # ``` 记号本身绝不残留成字面
        tbls = list(ET.fromstring(doc).iter(_WNS + "tbl"))
        self.assertTrue(tbls, "落单围栏后的表格必须仍解析成真表，而非塌成字面文字被吞")

    def test_word_paired_fence_renders_code_and_outside_survives(self):
        # 成对围栏：其间当代码（内容不丢）、围栏外内容照常解析、``` 记号不残留成字面。
        md = (
            "# 标题\n\n"
            "```python\n"
            "x = 1  # CODE_LINE\n"
            "```\n\n"
            "## 围栏外章节\n"
        )
        data = G.markdown_to_docx("标题", md)
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"docx 出现损坏的 XML 部件：{bad}")
        doc = _part_text(data, "word/document.xml")
        self.assertIn("CODE_LINE", doc)                          # 代码内容仍在（成对围栏照常吞进代码块、不丢）
        self.assertIn("围栏外章节", doc)                          # 围栏外的标题照常解析
        self.assertNotIn("```", doc)                             # ``` 记号不残留成字面

    def test_inline_code_is_styled_distinctly(self):
        # 行内代码 `code` 要等宽 Consolas + 浅灰底纹（与代码块同款），在正文里一眼可辨、不淹没；记号不残留。
        md = "正文里有 `INLINE_TOKEN` 这个行内代码标记。\n"
        data = G.markdown_to_docx("标题", md)
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"docx 出现损坏的 XML 部件：{bad}")
        doc = _part_text(data, "word/document.xml")
        self.assertIn("INLINE_TOKEN", doc)                       # 内容仍在
        self.assertNotIn("`", doc)                               # 反引号记号不残留成字面
        idx = doc.find("INLINE_TOKEN")
        window = doc[max(0, idx - 300):idx]
        self.assertIn("Consolas", window)                        # 等宽字体
        self.assertIn('w:fill="F2F2F2"', window)                 # 浅灰底纹（与代码块一致）

    def test_xlsx_stray_fence_keeps_following_table_as_sheet(self):
        # Excel 同理：一个落单 ``` 之后的表格绝不能被代码态整段吞掉，必须仍出成有数据的子表。
        md = (
            "# 年度数据\n\n"
            "```\n"                                              # 落单围栏：奇数个 → 不进代码态
            "## 销售\n\n"
            "| 产品 | 销量 |\n| --- | --- |\n| 甲XF | 8888 |\n"
        )
        data = G.markdown_to_xlsx("年度数据", md)
        self.assertEqual(data[:2], b"PK")
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"xlsx 出现损坏的 XML 部件：{bad}")
        sheets = _xlsx_worksheets_text(data)
        self.assertIn("甲XF", sheets)                            # 落单围栏后的表格数据仍在（没被吞）
        self.assertIn("8888", sheets)


class TestTocCompleteness(unittest.TestCase):
    """自动目录「缓存结果」必须与正文全部 #/##/### 标题**一一对应**（条数、文本、顺序都对得上）。
    这是「目录绝不缺条」的钉桩——交付物曾出现缓存目录漏掉若干小节（某本 458 个标题只列了 430 条），
    Word 未更新域前读者看到的就是残缺目录。_toc_block 本就用 _extract_headings 列全部标题，这里端到端
    （走 markdown_to_docx，不只调 _toc_block）钉死它今后不被重构悄悄改回「只列部分层级 / 截断 / 漏条」；
    且代码块里的 # 不是标题、绝不混进目录。"""

    def _cached_toc_entries(self, data: bytes) -> list[str]:
        """取 TOC 域 separate→end 之间的「缓存结果」里每个条目的文本（解转义还原）。"""
        doc = _part_text(data, "word/document.xml")
        sep = '<w:fldChar w:fldCharType="separate"/>'
        end = '<w:fldChar w:fldCharType="end"/>'
        i = doc.index(sep) + len(sep)
        j = doc.index(end, i)                         # separate 之后的第一个 end＝目录域闭合
        region = doc[i:j]
        return [t.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
                for t in re.findall(r"<w:t[^>]*>(.*?)</w:t>", region, re.S)]

    def test_cached_toc_lists_every_heading_in_order(self):
        md = (
            "# 第一章 概览\n\n正文。\n\n"
            "## 1.1 背景 A&B\n\n正文。\n\n"               # 带 & 的小节：须转义且仍计入目录
            "### 1.1.1 细节 x<y\n\n正文。\n\n"            # 带 < 的深层小节：须转义且仍计入
            "## 1.2 目标\n\n正文。\n\n"
            "```\n## 这是代码里的井号-不是标题\n```\n\n"     # 代码块内的 ## 绝不进目录
            "# 第二章 实施\n\n正文。\n\n"
            "### 2.0.1 深层小节\n\n正文。\n"
        )
        data = G.markdown_to_docx("完整目录测试", md)
        self.assertEqual(data[:2], b"PK")
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"docx 出现损坏的 XML 部件：{bad}")

        heads = G._extract_headings(md)
        self.assertEqual(len(heads), 6, "应抽出 6 个真标题（代码块里的井号不算）")
        self.assertFalse(any("代码里的井号" in t for _, t in heads), "代码块内 ## 绝不算标题")

        entries = self._cached_toc_entries(data)
        # 1:1：目录缓存条目数 == 正文标题数（不多不少、绝不漏条）
        self.assertEqual(len(entries), len(heads),
                         f"目录缓存条目({len(entries)})必须与正文标题({len(heads)})一一对应、绝不漏条")
        # 文本与顺序逐条对得上：条目＝按级缩进的全角空格 + 去记号后的标题文本
        min_lvl = min(l for l, _ in heads)
        for (lvl, text), entry in zip(heads, entries):
            self.assertEqual(entry.strip(), G._demark_cell(text),
                             f"目录条目文本与标题不符：{entry!r}")
        # 缩进按层级：每条目录单独一段、w:ind left = (级别差)×420（早先用全角空格，被两端对齐拉成字距大开，已改）
        doc = _part_text(data, "word/document.xml")
        sep = '<w:fldChar w:fldCharType="separate"/>'
        region = doc[doc.rindex('<w:p>', 0, doc.index(sep)):]  # 从第一条目录那一段起（separate 就在这段里）
        inds = [int(x) for x in re.findall(r'<w:ind w:left="(\d+)"/><w:jc w:val="left"/>', region)][:len(heads)]
        self.assertEqual(inds, [(l - min_lvl) * 420 for l, _ in heads],
                         "目录条目缩进须按层级（w:ind left）")
        # 代码块里的井号绝不出现在目录里
        self.assertFalse(any("代码里的井号" in e for e in entries), "代码块内 ## 绝不混进目录")

    def test_stray_fence_does_not_drop_headings_from_cached_toc(self):
        """落单（奇数个）``` 围栏绝不能让目录缓存漏标题。主渲染(_parse_blocks)对落单围栏不进代码态、
        故正文照常渲染其后的全部标题；_extract_headings 必须同口径——否则目录缓存会把杂散 ``` 之后的标题
        当成「代码」整段跳过、列不全，正文有、目录缺，撞用户『绝不丢』且与正文自相矛盾（曾是真缺口）。"""
        md = (
            "# 开头一章\n\n正文。\n\n"
            "```\n"                                      # 落单围栏：全文只此一个 ```（未闭合）
            "看着像代码起始，但其实没有配对的收尾围栏。\n\n"
            "## 杂散围栏后的小节甲\n\n正文。\n\n"          # 旧实现里这两节会被当代码跳过、漏出目录
            "## 杂散围栏后的小节乙\n\n正文。\n"
        )
        heads = G._extract_headings(md)
        texts = [t for _, t in heads]
        self.assertIn("开头一章", texts)
        self.assertIn("杂散围栏后的小节甲", texts, "落单围栏后的标题不能从目录缓存里消失")
        self.assertIn("杂散围栏后的小节乙", texts, "落单围栏后的标题不能从目录缓存里消失")
        self.assertEqual(len(heads), 3, "三个真标题全都要在目录里、一个不漏")

        # 端到端：目录缓存条目数与标题数一致（与正文一致、绝不漏条）
        data = G.markdown_to_docx("落单围栏目录测试", md)
        self.assertEqual(data[:2], b"PK")
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"docx 出现损坏的 XML 部件：{bad}")
        entries = self._cached_toc_entries(data)
        self.assertEqual(len(entries), 3, "目录缓存应列全 3 个标题")

    def test_settings_enables_word_auto_field_update(self):
        """目录自动刷新的**另一半**（与上一条「缓存条目齐全」是一对耦合不变量·_toc_block 文档串明写要『配合 settings.xml 的 updateFields』）：
        settings.xml 必须带 `<w:updateFields w:val="true"/>`——Word 打开时才会自动更新 TOC 域、把缓存标题换成**带真页码**的目录。
        若被改掉/删掉：上一条「缓存条目齐全」仍会绿，但 Word 里目录将停在「有标题、无页码」、要手动右键更新域；
        交付给用户的成品首屏目录没页码，是会被一眼看出的静默退化。故这半边单独钉死（只钉一半会让另一半悄悄退化漏网）。"""
        data = G.markdown_to_docx("目录自动刷新测试", "# 第一章\n\n正文。\n\n## 1.1 小节\n\n正文。\n")
        self.assertEqual(data[:2], b"PK", "应是有效 docx(zip) 字节")
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"docx 出现损坏的 XML 部件：{bad}")
        settings = _part_text(data, "word/settings.xml")
        self.assertTrue(settings, "docx 必须含 word/settings.xml 部件（缺了 Word 读不到 updateFields、目录不会自动刷新）")
        self.assertIn(
            '<w:updateFields w:val="true"/>', settings,
            'settings.xml 必须带 <w:updateFields w:val="true"/>：否则 Word 打开不自动刷新目录、TOC 停在「有标题无页码」需手动更新域'
            '——交付成品首屏目录没页码（与「缓存条目齐全」是一对耦合不变量，只钉一半会让另一半静默退化）',
        )


class TestDocxStyleHierarchy(unittest.TestCase):
    """版式门禁（对齐用户 2026-06-27 发来的范本排版）：标题三级配色梯度 + 正文两端对齐。

    病根：原先一级/二级/三级标题同一抹藏青蓝，多级目录读起来一片平、层次分不清；范本是「深藏蓝→中蓝→暖金」
    三色梯度，层级一眼分明、整篇像正式出版物。这里把「三级各自一色、且互不相同」与「正文两端对齐」钉死——
    哪天有人把配色改回同色、或把渐变拍平，门禁立刻红，绝不让范本级版式静默退化回老样子。"""

    def _style_color(self, styles: str, style_id: str) -> str:
        m = re.search(rf'styleId="{style_id}".*?</w:style>', styles, re.S)
        self.assertIsNotNone(m, f"styles.xml 必须含 {style_id} 样式")
        c = re.search(r'<w:color w:val="([0-9A-Fa-f]+)"', m.group(0))
        self.assertIsNotNone(c, f"{style_id} 必须设字体色")
        return c.group(1).upper()

    def test_heading_levels_have_distinct_gradient_colors(self):
        data = G.markdown_to_docx("配色梯度测试", "# 一级\n\n正文。\n\n## 二级\n\n正文。\n\n### 三级\n\n正文。\n")
        self.assertEqual(data[:2], b"PK")
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"docx 出现损坏的 XML 部件：{bad}")
        styles = _part_text(data, "word/styles.xml")
        h1 = self._style_color(styles, "Heading1")
        h2 = self._style_color(styles, "Heading2")
        h3 = self._style_color(styles, "Heading3")
        # 三级各自一色、互不相同（绝不退回"同色一片平"）
        self.assertEqual(len({h1, h2, h3}), 3, f"三级标题必须三种不同颜色，实得 H1={h1} H2={h2} H3={h3}")
        # 一级沿用既有品牌藏青蓝（与 PDF/Excel/PPT 同色，全产品一个调子）
        self.assertEqual(h1, "1F3864", "一级标题/整篇大标题应是品牌藏青蓝 1F3864（与全产品同色）")

    def test_body_default_is_justified(self):
        """正文两端对齐（范本口径，中文版面更齐整）：pPrDefault 必须带 jc=both。"""
        data = G.markdown_to_docx("两端对齐测试", "这是一段中文正文，用来确认默认两端对齐生效。\n")
        styles = _part_text(data, "word/styles.xml")
        self.assertIn(
            '<w:jc w:val="both"/>', styles,
            "正文默认应两端对齐（pPrDefault 带 jc=both）——范本排版口径，缺了中文段落右缘参差不齐",
        )

    def test_body_ink_is_soft_dark_not_pure_black(self):
        """正文柔和深墨、与 PDF 同色（跨格式一致）：docDefaults 必须给正文设柔墨色，绝不退回刺眼纯黑。
        同一份内容导成 Word / PDF 墨色应一致（pdfgen.INK=(32,36,44)=#20242C）；若被改回不设色＝纯黑，
        Word 比 PDF 刺眼、两格式墨色分家，是肉眼可辨的退化，故钉死。"""
        data = G.markdown_to_docx("墨色测试", "一段普通中文正文。\n")
        styles = _part_text(data, "word/styles.xml")
        m = re.search(r"<w:docDefaults>.*?</w:docDefaults>", styles, re.S)
        self.assertIsNotNone(m, "styles.xml 必须含 docDefaults")
        col = re.search(r'<w:color w:val="([0-9A-Fa-f]+)"', m.group(0))
        self.assertIsNotNone(col, "docDefaults 必须给正文设墨色（不设＝纯黑，比 PDF 刺眼）")
        self.assertNotEqual(col.group(1).upper(), "000000", "正文不应是刺眼纯黑，应为柔和深墨")

    def test_title_has_bottom_rule(self):
        """整篇大标题下应有一条同色细线（与 PDF 封面标题下细线、范本标题块分隔线同款）：
        Title 样式 pPr 必须带 pBdr 下边框——把标题与下文利落分开、更像正式封面。被去掉＝标题孤零零贴着目录。"""
        data = G.markdown_to_docx("封面细线测试", "# 第一章\n\n正文。\n")
        styles = _part_text(data, "word/styles.xml")
        tm = re.search(r'styleId="Title".*?</w:style>', styles, re.S)
        self.assertIsNotNone(tm, "styles.xml 必须含 Title 样式")
        self.assertIn(
            "<w:pBdr><w:bottom", tm.group(0),
            "整篇大标题下应有一条细线（Title 样式 pPr 带 pBdr 下边框）——缺了标题与目录/正文糊在一起、不像封面",
        )


class TestTitleFormatNoise(unittest.TestCase):
    """标题去「文件格式」噪声后缀（_strip_title_format_noise）：封面/页眉上不该出现「…Word文档」这种
    业余尾巴。铁律——① 带「的/之」连接的格式短语（"计划的Word文档"）要**连「的/之」一起去干净**、
    绝不留下"计划的"这种缺胳膊少腿的尾巴；② 正常标题（需求文档/产品演示/数据表格/Excel使用手册）分毫不动。"""

    def test_strips_connective_before_explicit_format_phrase(self):
        # 病灶：显式格式短语（Word文档/演示文稿/电子表格/Excel表格/PDF文档）前的「的/之」被留成尾巴。
        cases = {
            "项目计划的Word文档": "项目计划",
            "季度报告的演示文稿": "季度报告",
            "客户名单的电子表格": "客户名单",
            "2024预算之Excel表格": "2024预算",
            "年度总结的PDF文档": "年度总结",
        }
        for src, want in cases.items():
            self.assertEqual(G._strip_title_format_noise(src), want,
                             f"『{src}』该干净去成『{want}』，绝不留下『…的/之』尾巴")

    def test_single_format_word_still_stripped(self):
        # 零回归：单格式词前带分隔/「的/之」照样去（case② 一直能吃「的」，这次「之」也补上、口径一致）。
        self.assertEqual(G._strip_title_format_noise("项目计划的Excel"), "项目计划")
        self.assertEqual(G._strip_title_format_noise("报价单的PDF"), "报价单")
        self.assertEqual(G._strip_title_format_noise("方案之PPT"), "方案")
        self.assertEqual(G._strip_title_format_noise("项目计划 - Word"), "项目计划")

    def test_keeps_normal_titles_untouched(self):
        # 绝不误伤：这些是正常标题，一个字都不能动。
        for t in ("需求文档", "产品演示", "数据表格", "Excel使用手册",
                  "演示文稿撰写指南", "第三方支付白皮书"):
            self.assertEqual(G._strip_title_format_noise(t), t,
                             f"正常标题『{t}』被误伤")

    def test_too_short_after_strip_keeps_original(self):
        # 去后不足 2 字（疑似误伤）→ 保留原标题，绝不产出残缺封面标题。
        self.assertEqual(G._strip_title_format_noise("的Word文档"), "的Word文档")


if __name__ == "__main__":
    unittest.main(verbosity=2)


class TestXlsxComputableCells(unittest.TestCase):
    """可计算 Excel（2026-08-14·办公交付物质量）：数值列的严格形数字写成**真数值格**（能求和/平均）、
    安全公式写成**真公式格**（打开即算）；同时死守两条红线——
      ① 不阉割数据：前导零/正号/歪千分位/混了长号的列照旧纯文本；规范千分位转数值但配 #,##0 显示逐字符不变；
      ② 防公式注入：含 ! | [ ] @ ` { } # 或白名单外函数的「公式」一律回落纯文本。"""

    def _sheet(self, md):
        data = G.markdown_to_xlsx("报表", md)
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"xlsx 部件损坏：{bad}")
        return _xlsx_worksheets_text(data), _part_text(data, "xl/workbook.xml")

    def test_strict_numbers_become_numeric_cells(self):
        # 数值列（全列纯数字）→ 真数值格（<v>1234</v>，无 t="inlineStr"）
        md = "| 项目 | 金额 |\n| --- | --- |\n| A | 1234 |\n| B | 12.5 |\n| C | -3 |\n"
        sheets, _ = self._sheet(md)
        self.assertIn("<v>1234</v>", sheets, "整数应写成数值格")
        self.assertIn("<v>12.5</v>", sheets, "小数应写成数值格")
        self.assertIn("<v>-3</v>", sheets, "负数应写成数值格")

    def test_unsafe_number_forms_stay_text(self):
        # 前导零/正号 → 纯文本（防丢前导零/显示变形）；规范千分位 → 转数值但**显示逐字符不变**（配 #,##0）
        md = "| 项目 | 编号 |\n| --- | --- |\n| A | 007 |\n| B | 1,234 |\n| C | +5 |\n"
        sheets, _ = self._sheet(md)
        self.assertNotIn("<v>007</v>", sheets, "前导零绝不转数值（会丢 0）")
        self.assertNotIn("<v>5</v>", sheets, "带正号的不转（+5 原文保留）")
        self.assertIn("007", sheets)  # 原文还在（文本格）
        self.assertIn(">+5</t>", sheets)
        self.assertIn("<v>1234</v>", sheets, "规范千分位转数值（1,234 → 1234），求和才算得动")

    def test_long_id_numbers_stay_text(self):
        # ≥7 位纯数字（手机号/编号）→ 纯文本（防科学计数）
        md = "| 姓名 | 手机号 |\n| --- | --- |\n| 张三 | 13812345678 |\n| 李四 | 13998765432 |\n"
        sheets, _ = self._sheet(md)
        self.assertNotIn("<v>13812345678</v>", sheets, "手机号绝不转数值（否则变 1.38E+10）")
        self.assertIn("13812345678", sheets)

    def test_safe_formula_becomes_real_formula(self):
        # =SUM(...) → 真公式格 + workbook 带 fullCalcOnLoad（打开即算）
        md = "| 项目 | 数值 |\n| --- | --- |\n| A | 10 |\n| B | 20 |\n| 合计 | =SUM(B2:B3) |\n"
        sheets, wb = self._sheet(md)
        self.assertIn("<f>SUM(B2:B3)</f>", sheets, "安全公式应写成真公式格")
        self.assertIn('fullCalcOnLoad="1"', wb, "workbook 必须带 fullCalcOnLoad（公式无缓存值·打开即算）")

    def test_formula_injection_falls_back_to_text(self):
        # 公式注入（DDE/外部引用/危险函数）→ 一律纯文本，绝不写成公式
        md = (
            "| 项目 | 值 |\n| --- | --- |\n"
            "| A | =cmd|'/c calc'!A1 |\n"           # DDE 注入（含 | 和 !）
            "| B | =HYPERLINK(\"http://evil\",\"点我\") |\n"  # 钓鱼函数（白名单外）
            "| C | =WEBSERVICE(\"http://x\") |\n"   # 外发请求（白名单外）
            "| D | =[1]Sheet1!A1 |\n"              # 外部工作簿引用（含 [ ] !）
        )
        sheets, _ = self._sheet(md)
        self.assertNotIn("<f>cmd", sheets, "DDE 注入绝不能写成公式")
        self.assertNotIn("<f>HYPERLINK", sheets, "HYPERLINK 不在白名单")
        self.assertNotIn("<f>WEBSERVICE", sheets, "WEBSERVICE 不在白名单")
        self.assertNotIn("<f>[1]", sheets, "外部引用绝不能写成公式")

    def test_percent_becomes_numeric_with_percent_format(self):
        # 38% → 0.38 数值格 + 百分比样式（显示仍是 38%）；样式表带 0.##% 自定义格式
        md = "| 项目 | 占比 |\n| --- | --- |\n| A | 38% |\n| B | 62.5% |\n"
        sheets, _ = self._sheet(md)
        data = G.markdown_to_xlsx("报表", md)
        styles = _part_text(data, "xl/styles.xml")
        self.assertIn("<v>0.38</v>", sheets, "百分比应转成小数数值格")
        self.assertIn("<v>0.625</v>", sheets, "带小数的百分比同样转换")
        self.assertIn('numFmtId="164"', styles, "样式表必须有 0.##% 自定义格式")
        self.assertIn('formatCode="0.##%"', styles)

    def test_mixed_column_stays_text_column(self):
        # 列里混了非数字 → 整列不当数值列（该列的数字保持文本格，防误判）
        md = "| 项目 | 值 |\n| --- | --- |\n| A | 100 |\n| B | 待定 |\n"
        sheets, _ = self._sheet(md)
        self.assertNotIn("<v>100</v>", sheets, "非纯数字列：100 必须保持文本格（t=inlineStr）、绝不转数值")
        self.assertIn(">100</t>", sheets, "100 以文本原文保留")

    # —— ≥7 位金额不再变文本 / 千分位可算 / 手机号与前导零不受伤 ——
    def test_large_amounts_all_numeric_in_one_column(self):
        # 痛点复现：同一金额列里 1200000（7 位）此前被格级 _ID_NUM_RE 兜底留成文本、另两格是数值 → =SUM 漏算
        md = ("| 客户 | 金额 |\n| --- | --- |\n| A | 500000 |\n| B | 1200000 |\n| C | 800000 |\n"
              "| 合计 | =SUM(B3:B5) |\n")
        sheets, wb = self._sheet(md)
        for v in ("500000", "1200000", "800000"):
            self.assertIn(f"<v>{v}</v>", sheets, f"{v} 必须是数值格（同列同类型，=SUM 才算得全）")
        self.assertNotIn(">1200000</t>", sheets, "≥7 位金额绝不能再留成文本格")
        self.assertIn("<f>SUM(B3:B5)</f>", sheets, "合计行仍是真公式")
        self.assertIn('fullCalcOnLoad="1"', wb)

    def test_thousand_separated_becomes_numeric_with_comma_format(self):
        md = "| 项目 | 金额 |\n| --- | --- |\n| A | 1,200,000 |\n| B | 3,500.50 |\n"
        sheets, _ = self._sheet(md)
        styles = _part_text(G.markdown_to_xlsx("报表", md), "xl/styles.xml")
        self.assertIn("<v>1200000</v>", sheets, "千分位去逗号进 <v>（值精确、可求和）")
        self.assertIn("<v>3500.50</v>", sheets, "小数原文进 <v>，不经 float 往返")
        self.assertIn('numFmtId="165"', styles); self.assertIn('formatCode="#,##0"', styles)
        self.assertIn('numFmtId="167"', styles); self.assertIn('formatCode="#,##0.00"', styles)
        # 显示逐字符不变：两格各自配到**位数相符**的档（0 位→165 档、2 位→167 档），
        # 绝不用 #,##0.00 把 3,500.5 显示成 3,500.50 这类凭空多位
        self.assertRegex(sheets, r'<c r="B3" s="(12|13)"><v>1200000</v></c>')
        self.assertRegex(sheets, r'<c r="B4" s="(16|17)"><v>3500\.50</v></c>')

    def test_phone_column_stays_text_even_with_short_value(self):
        # 铁律 0：列里混了短值时列级「清一色 ≥7 位」判定会漏，靠 _LONG_ID_RE 兜住——手机号绝不能变数值
        md = "| 姓名 | 手机号 |\n| --- | --- |\n| 张三 | 13812345678 |\n| 李四 | 400 |\n"
        sheets, _ = self._sheet(md)
        self.assertNotIn("<v>13812345678</v>", sheets, "手机号绝不转数值（否则显示成 1.38E+10）")
        self.assertNotIn("<v>400</v>", sheets, "同列混了长号 → 整列都不转（同列同类型）")
        self.assertIn("13812345678", sheets)

    def test_over_precise_number_stays_text(self):
        # 有效数字超 15 位：写进 <v> 会被 Excel 四舍五入＝真丢数据 → 留文本（列级长号闸挡不住带千分位的超长数）
        md = "| 项目 | 金额 |\n| --- | --- |\n| A | 1,234,567,890,123,456 |\n| B | 12 |\n"
        sheets, _ = self._sheet(md)
        self.assertNotIn("<v>1234567890123456</v>", sheets, "16 位有效数字绝不转数值（会丢精度）")
        self.assertIn(">1,234,567,890,123,456</t>", sheets, "原文逐字符保留")

    def test_ignored_errors_only_covers_text_cells(self):
        md = ("| 手机号 | 金额 | 编号 |\n| --- | --- | --- |\n"
              "| 13812345678 | 500000 | 007 |\n| 13998765432 | 1200000 | 008 |\n")
        sheets, _ = self._sheet(md)
        m = re.search(r'<ignoredError sqref="([^"]+)"', sheets)
        self.assertIsNotNone(m, "留成文本的手机号/前导零格仍要压绿三角（绝不让满屏红角标回潮）")
        sq = m.group(1)
        self.assertNotIn("B", sq, "数值格（金额列 B）绝不能再被 ignoredErrors 整片覆盖")
        self.assertIn("A3:A4", sq, "手机号两格按列合并成连续区间")
        self.assertIn("C3:C4", sq, "前导零编号两格同样在册")
        self.assertIn(">007</t>", sheets, "前导零一位不丢")
        self.assertIn("<v>500000</v>", sheets); self.assertIn("<v>1200000</v>", sheets)


class TestMakeDocumentSourceCount(unittest.TestCase):
    """门禁：make_document 的**交付对账** source_count（T126·卡片验收「表内 180 行 vs 来源 200 条 → 回执标注差 20 条」）。

    病根：模型抓了 200 条线索，写 content 时只写进 180 条，回执却只说「已生成 Excel」——少的 20 条谁都发现不了。
    现在填了 source_count 就把表里真出的数据行数与它核一遍、差了如实点出来。
    ★铁律 0：**只报数、绝不拦生成**——文件永远照出（差额只写进回执交模型核对）；不填 source_count 时
      整块不执行、回执逐字节零回归。
    """

    def setUp(self):
        self._hint = tools._USER_FORMAT_HINT
        self._pref = tools._DELIVERY_PREF
        tools._USER_FORMAT_HINT = None   # 别让「用户明确要的格式」把本测的 format 强制改掉
        tools._DELIVERY_PREF = None      # 交付偏好首次提示与本测无关，清干净

    def tearDown(self):
        tools._USER_FORMAT_HINT = self._hint
        tools._DELIVERY_PREF = self._pref

    @staticmethod
    def _table(rows):
        """造一张 rows 行数据的 Markdown 表。"""
        head = "| 公司 | 手机 |\n| --- | --- |\n"
        return head + "".join("| 公司%d | 138%08d |\n" % (i, i) for i in range(rows))

    def _make(self, **kw):
        args = {"title": "线索表", "format": "xlsx", "content": self._table(kw.pop("rows", 200))}
        args.update(kw)
        return tools.tool_make_document(args)

    def test_xlsx_source_count_gap_is_reported(self):
        """★表内 180 行、来源 200 条：回执标注「差 20 条」，且 Excel 照常出（绝不拦交付）。"""
        out = self._make(rows=180, source_count=200)
        self.assertIn("交付对账：来源 200 条 → 表内 180 行", out["text"])
        self.assertIn("差 20 条", out["text"])
        self.assertEqual(((out.get("side") or {}).get("file") or {}).get("ext"), "xlsx", "对账不平也必须照出文件")

    def test_xlsx_source_count_equal_no_gap(self):
        """行数与来源一致：回执写「一条不差」，不出现差额标注（不误报）。"""
        out = self._make(rows=200, source_count=200)
        self.assertIn("一条不差", out["text"])
        self.assertNotIn("差 ", out["text"])

    def test_no_source_count_receipt_unchanged(self):
        """不填 source_count：回执里连「交付对账」四个字都没有——既有回执逐字节零回归。"""
        out = self._make(rows=180)
        self.assertNotIn("交付对账", out["text"])

    def test_source_count_ignored_for_docx(self):
        """format=docx 带 source_count：不做对账（Word 没有「表内几行」这把尺，别瞎报）。"""
        out = self._make(rows=180, format="docx", source_count=200)
        self.assertNotIn("交付对账", out["text"])
        self.assertEqual(((out.get("side") or {}).get("file") or {}).get("ext"), "docx")

    def test_source_path_appears_in_gap_note(self):
        """有差额且给了 source_path：把来源文件路径一并摆出来，方便逐条比对差在哪。"""
        out = self._make(rows=180, source_count=200, source_path=r"D:\线索\成稿.md")
        self.assertIn("差 20 条", out["text"])
        self.assertIn(r"D:\线索\成稿.md", out["text"])

    def test_bad_source_count_never_breaks_delivery(self):
        """source_count 填了非数字：当没填处理、文件照出——绝不因为一个可选参数写歪就交付失败。"""
        out = self._make(rows=180, source_count="很多")
        self.assertNotIn("交付对账", out["text"])
        self.assertEqual(((out.get("side") or {}).get("file") or {}).get("ext"), "xlsx")


# ======================== T128·四格式嵌图（Word / Excel 两档） ========================

def _t128_png(w: int = 40, h: int = 30) -> bytes:
    """造一张**真·合法 PNG**（含正确 CRC）——嵌图用例绝不用假字节测真功能。"""
    import struct as _st
    import zlib as _zl

    def chunk(typ, data):
        c = typ + data
        return _st.pack(">I", len(data)) + c + _st.pack(">I", _zl.crc32(c) & 0xFFFFFFFF)

    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = _st.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + b"\x80\x40\x20" * w for _ in range(h))
    return sig + chunk(b"IHDR", ihdr) + chunk(b"IDAT", _zl.compress(raw)) + chunk(b"IEND", b"")


class TestDocxEmbeddedImages(unittest.TestCase):
    """门禁：`![说明](图的位置)` 在 Word / Excel 里必须**真嵌成图**，取不到必须退回文字且如实进回执（T128）。

    ★铁律 0：图是内容——**只等比缩小、绝不放大、绝不裁切**；取不到不是「做不到 + 一句提示」，
      而是「文档里退回文字（不留空洞）+ 回执逐条说原因（模型能自己换个位置重来）」，两头都给。
    ★零回归：不含图片语法的出稿，产物里连 media/ 与 drawing 的影子都不该有。
    """

    def setUp(self):
        from owlagent_engine import docimages

        self._d = docimages
        self.tmp = tempfile.mkdtemp(prefix="owl-t128-")
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        self.png = _t128_png()
        self.p = os.path.join(self.tmp, "a.png")
        with open(self.p, "wb") as f:
            f.write(self.png)
        docimages.reset_ledger()
        docimages.reset_generated()
        G._reset_doc_brand()

    def tearDown(self):
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        self._d.reset_ledger()
        self._d.reset_generated()
        G._reset_doc_brand()

    # —— Word ——
    def test_docx_embeds_media_and_drawing(self):
        """★卡片验收①：docx 含 ![](本机 png) → word/media/image1.png 在、document.xml 含 w:drawing。"""
        data = G.markdown_to_docx("测试", "正文一段\n\n![](%s)\n\n收尾一段" % self.p)
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            names = z.namelist()
            self.assertIn("word/media/image1.png", names, "图片部件必须真落进包里")
            self.assertEqual(z.read("word/media/image1.png"), self.png, "PNG 原样直嵌，一个字节不改")
        doc = _part_text(data, "word/document.xml")
        self.assertIn("<w:drawing", doc, "正文里必须真有一张图，不是一行文字")
        self.assertIn('Extension="png"', _part_text(data, "[Content_Types].xml"))
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"嵌图后每个部件都必须仍良构，坏在：{bad}")

    def test_docx_content_types_png_default_not_duplicated(self):
        """页眉 LOGO 与正文图同为 png：[Content_Types] 里 Extension="png" 只许出现 1 次
        （出两条同名 Default，Word 会判「文件需要修复」——那就是产出全损）。"""
        data = G.markdown_to_docx(
            "测试", "正文\n\n![图](%s)\n" % self.p,
            brand={"font_zh": "思源黑体", "title_hex": "1F3864", "logo": _t128_png(60, 20)})
        ct = _part_text(data, "[Content_Types].xml")
        self.assertEqual(ct.count('Extension="png"'), 1, "同一扩展名的 Default 绝不能出两条")
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            media = sorted(n for n in z.namelist() if n.startswith("word/media/"))
        self.assertEqual(media, ["word/media/image1.png", "word/media/logo.png"],
                         "这条要真同时有页眉 LOGO 与正文图，去重判定才算被钉住")
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"坏在：{bad}")

    def test_docx_rel_ids_unique_and_matched(self):
        """rId 不许相撞，且图片/超链接关系 Id 必须与 document.xml 里的 r:embed / r:id 一一对上（对不上＝打不开）。

        **3 张图 + 3 条超链接同篇**：图片与超链接一旦各起一套 rId 计数就必然撞号（两族都想从 rId5 起），
        产出一份 Word 判「文件需要修复」的坏包。这里不写死 rels 条数（页眉关系只有品牌启用时才出现，
        写死数字会当场红），只钉「Id 两两不同 + 引用全对得上 + 每个部件仍良构」这三件真正要命的事。"""
        p2, p3 = os.path.join(self.tmp, "b.png"), os.path.join(self.tmp, "c.png")
        for q, (w, h) in ((p2, (30, 20)), (p3, (50, 25))):
            with open(q, "wb") as f:
                f.write(_t128_png(w, h))
        md = ("![一](%s)\n\n见 [官网](https://a.example/x) 和 [说明](https://b.example/y?a=1&b=2)\n\n"
              "![二](%s)\n\n还有 [第三条](http://c.example/z)\n\n![三](%s)\n" % (self.p, p2, p3))
        data = G.markdown_to_docx("测试", md)
        rels = _part_text(data, "word/_rels/document.xml.rels")
        ids = re.findall(r'Id="([^"]+)"', rels)
        self.assertEqual(len(ids), len(set(ids)), "关系 Id 必须两两不同")
        doc = _part_text(data, "word/document.xml")
        embeds = set(re.findall(r'r:embed="([^"]+)"', doc))
        self.assertEqual(len(embeds), 3, "三张不同的图＝三个不同的关系 Id")
        self.assertTrue(embeds <= set(ids), "r:embed 引用的 Id 必须都在 rels 里")
        links = set(re.findall(r'<w:hyperlink r:id="([^"]+)"', doc))
        self.assertEqual(len(links), 3, "三条超链接必须都渲成真 w:hyperlink")
        self.assertTrue(links <= set(ids), "w:hyperlink 引用的 Id 必须都在 rels 里")
        self.assertFalse(embeds & links, "图片与超链接绝不许共用同一个 rId")
        self.assertEqual(rels.count('TargetMode="External"'), 3, "外部超链接关系必须带 TargetMode")
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"掺了超链接后每个部件都必须仍良构，坏在：{bad}")

    def test_docx_http_link_is_a_real_hyperlink(self):
        """http(s) 链接渲成**真超链接**（点得开），并且不再在后面补「（域名）」——
        那个尾巴当初是「做不了真链接又不想丢来源」的替代品，来源已经在关系里，再补一遍就是噪声。"""
        data = G.markdown_to_docx("测试", "见 [官网首页](https://qw.example/abc) 结束\n")
        doc = _part_text(data, "word/document.xml")
        self.assertIn("<w:hyperlink r:id=", doc, "必须是真超链接，不是一段染了色的文字")
        self.assertIn("官网首页", doc)
        self.assertNotIn("（qw.example/abc）", doc, "真链接在手就别再补域名尾巴")
        self.assertIn('Target="https://qw.example/abc" TargetMode="External"',
                      _part_text(data, "word/_rels/document.xml.rels"))
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"坏在：{bad}")

    def test_docx_image_keeps_aspect_and_fits_body_width(self):
        """★等比不变形、★不超版心：cx/cy 比值与源图一致，cx ≤ 版心宽。"""
        big = _t128_png(2000, 1000)
        p2 = os.path.join(self.tmp, "big.png")
        with open(p2, "wb") as f:
            f.write(big)
        data = G.markdown_to_docx("测试", "![大图](%s)\n" % p2)
        m = re.search(r'<wp:extent cx="(\d+)" cy="(\d+)"/>', _part_text(data, "word/document.xml"))
        self.assertIsNotNone(m, "必须写出 wp:extent 尺寸")
        cx, cy = int(m.group(1)), int(m.group(2))
        self.assertLessEqual(cx, G._BODY_W_EMU, "绝不超出版心宽")
        self.assertAlmostEqual(cx / cy, 2000 / 1000, delta=0.02, msg="等比缩放，绝不拉伸变形")

    def test_docx_same_image_thrice_one_media_three_drawings(self):
        """同一张图引用 3 次：media 只落 1 个部件（不让文档白白变大），正文里 3 处真图。"""
        md = "\n\n".join(["![图](%s)" % self.p] * 3)
        data = G.markdown_to_docx("测试", md)
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            media = [n for n in z.namelist() if n.startswith("word/media/")]
        self.assertEqual(len(media), 1, "同一张图只落一个 media 部件")
        self.assertEqual(_part_text(data, "word/document.xml").count("<w:drawing"), 3, "三处引用要有三张图")

    def test_docx_inline_and_table_cell_images(self):
        """行内图与**表格单元格里的图**也要真嵌（一段话中间夹张图、表里配示意图都是常见写法），且本行其余文字一字不丢。"""
        d1 = G.markdown_to_docx("测试", "前面文字 ![图](%s) 后面文字\n" % self.p)
        x1 = _part_text(d1, "word/document.xml")
        self.assertEqual(x1.count("<w:drawing"), 1, "行内图必须真嵌")
        self.assertIn("前面文字", x1)
        self.assertIn("后面文字", x1, "图前后的文字一个字都不许丢")
        d2 = G.markdown_to_docx("测试", "| 名称 | 示意 |\n| --- | --- |\n| 甲 | ![图](%s) |\n" % self.p)
        self.assertEqual(_part_text(d2, "word/document.xml").count("<w:drawing"), 1, "表格单元格里的图也要真嵌")
        # alt 为空的写法（`![](位置)`）同样要真嵌——重排把原件的图带回表格格里发的就是这个形状，
        # 不认它的话整串 `![](原图1)` 会被当普通文字印出来、图直接丢。
        d3 = G.markdown_to_docx("测试", "| 名称 | 示意 |\n| --- | --- |\n| 甲 | 说明 ![](%s) |\n" % self.p)
        x3 = _part_text(d3, "word/document.xml")
        self.assertEqual(x3.count("<w:drawing"), 1, "alt 为空的行内图也要真嵌")
        self.assertNotIn("![](", x3, "绝不许把图片语法当成正文印出来")
        self.assertIn("说明", x3, "同格里的文字一个字都不许丢")

    def test_docx_unreachable_falls_back_to_text_zero_regression(self):
        """★卡片验收⑤：取不到（内网地址，is_safe_url 直接判否）→ 无 media、无 drawing，文字还在。"""
        from owlagent_engine import net

        with mock.patch.object(net, "is_safe_url", return_value=False):
            data = G.markdown_to_docx("测试", "正文\n\n![效果图](http://192.168.0.1/x.png)\n")
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            self.assertFalse([n for n in z.namelist() if n.startswith("word/media/")], "取不到就绝不该有 media")
        doc = _part_text(data, "word/document.xml")
        self.assertNotIn("<w:drawing", doc)
        self.assertIn("效果图", doc, "退回的是文字——绝不把这一行整个吞掉")

    @_same_time
    def test_docx_without_images_is_byte_identical(self):
        """★零回归：不含图片语法的 md，产物里连 media / drawing / 图片命名空间的影子都不该有。"""
        md = "# 标题\n\n一段正文。\n\n- 要点一\n- 要点二\n"
        a = G.markdown_to_docx("测试", md)
        b = G.markdown_to_docx("测试", md)
        self.assertEqual(a, b, "同一份 md 两次出稿必须字节相同")
        with zipfile.ZipFile(io.BytesIO(a)) as z:
            self.assertFalse([n for n in z.namelist() if "media/" in n])
        self.assertNotIn("<w:drawing", _part_text(a, "word/document.xml"))
        self.assertNotIn("image/png", _part_text(a, "[Content_Types].xml"))
        self.assertNotIn("xmlns:pic", _part_text(a, "word/document.xml"), "没图时连命名空间都不该多出来")

    def test_docx_second_document_does_not_carry_first_images(self):
        """连出两份：第二份不含第一份的图（模块级台账必须每份清零）。"""
        G.markdown_to_docx("一", "![图](%s)\n" % self.p)
        b = G.markdown_to_docx("二", "没有图的一段正文。")
        with zipfile.ZipFile(io.BytesIO(b)) as z:
            self.assertFalse([n for n in z.namelist() if "media/" in n], "上一份的图绝不许漏进这一份")

    # —— Excel ——
    def test_xlsx_anchors_image_in_cell(self):
        """★卡片验收④：xlsx 同源 → xl/drawings/drawing1.xml 与 xl/media 锚定存在。"""
        md = "| 名称 | 示意 |\n| --- | --- |\n| 甲 | ![流程](%s) |\n" % self.p
        data = G.markdown_to_xlsx("图表", md)
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            names = z.namelist()
            self.assertIn("xl/drawings/drawing1.xml", names)
            self.assertIn("xl/drawings/_rels/drawing1.xml.rels", names)
            self.assertIn("xl/worksheets/_rels/sheet1.xml.rels", names)
            self.assertEqual([n for n in names if n.startswith("xl/media/")], ["xl/media/image1.png"])
            self.assertEqual(z.read("xl/media/image1.png"), self.png)
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"嵌图后每个部件都必须仍良构，坏在：{bad}")

    def test_xlsx_drawing_tag_after_ignored_errors(self):
        """OOXML 硬性次序：<drawing> 必须排在 </ignoredErrors> 之后，错序 Excel 判文件损坏。"""
        md = ("| 编号 | 示意 |\n| --- | --- |\n| 1234567 | ![图](%s) |\n" % self.p)
        sheet = _xlsx_worksheets_text(G.markdown_to_xlsx("图表", md))
        self.assertIn("<drawing r:id=", sheet)
        if "</ignoredErrors>" in sheet:
            self.assertGreater(sheet.index("<drawing r:id="), sheet.index("</ignoredErrors>"))
        self.assertIn("xmlns:r=", sheet, "有图的 sheet 根元素必须带 xmlns:r，不然 r:id 无效")

    def test_xlsx_without_images_sheet_unchanged(self):
        """零回归：没图的 sheet 一字不多——既不加 xmlns:r，也不加 <drawing/>，包里没有 drawings/media。"""
        md = "| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |\n"
        data = G.markdown_to_xlsx("表", md)
        sheet = _xlsx_worksheets_text(data)
        self.assertNotIn("xmlns:r=", sheet)
        self.assertNotIn("<drawing", sheet)
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            self.assertFalse([n for n in z.namelist() if "drawings/" in n or "media/" in n])

    def test_xlsx_unreachable_keeps_text(self):
        """★取不到 → 格里保留文字（不是空格子），且不生成 drawings。"""
        from owlagent_engine import net

        with mock.patch.object(net, "is_safe_url", return_value=False):
            md = "| 名称 | 示意 |\n| --- | --- |\n| 甲 | ![效果图](http://10.0.0.1/x.png) |\n"
            data = G.markdown_to_xlsx("图表", md)
        self.assertIn("效果图", _xlsx_worksheets_text(data), "退回文字，绝不把这一格洗空")
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            self.assertFalse([n for n in z.namelist() if "drawings/" in n])

    def test_xlsx_openable_by_openpyxl(self):
        """真能打开：openpyxl 加载不报错（比「XML 良构」更接近用户双击那一下）。"""
        try:
            import openpyxl
        except Exception:  # pragma: no cover - 没装就跳过
            self.skipTest("没有 openpyxl")
        md = "| 名称 | 示意 |\n| --- | --- |\n| 甲 | ![流程](%s) |\n" % self.p
        data = G.markdown_to_xlsx("图表", md)
        wb = openpyxl.load_workbook(io.BytesIO(data))
        self.assertTrue(wb.sheetnames)

    # —— 回执台账 ——
    def test_receipt_counts_embedded_and_failed(self):
        """★卡片验收⑥：回执含「已嵌入 2 张」与「1 张未能嵌入」，且计数与文件里的图片数对得上。"""
        import base64

        from owlagent_engine import net

        _hint, _pref = tools._USER_FORMAT_HINT, tools._DELIVERY_PREF
        tools._USER_FORMAT_HINT = None
        tools._DELIVERY_PREF = None
        try:
            with mock.patch.object(net, "is_safe_url", return_value=False):
                out = tools.tool_make_document({
                    "title": "带图报告", "format": "docx",
                    "content": "正文\n\n![一](%s)\n\n![二](%s)\n\n![坏](http://10.0.0.1/x.png)\n" % (self.p, self.p),
                })
        finally:
            tools._USER_FORMAT_HINT, tools._DELIVERY_PREF = _hint, _pref
        self.assertIn("已嵌入 2 张", out["text"])
        self.assertIn("1 张未能嵌入", out["text"])
        blob = ((out.get("side") or {}).get("file") or {}).get("b64")
        self.assertTrue(blob, "文件必须照出（嵌不进的图绝不拦交付）")
        raw = base64.b64decode(blob)
        self.assertEqual(_part_text(raw, "word/document.xml").count("<w:drawing"), 2, "回执数字必须与文件里的图片数一致")

    def test_receipt_unchanged_without_images(self):
        """零回归：不嵌图的普通出稿，回执里连「已嵌入」三个字都没有。"""
        _hint, _pref = tools._USER_FORMAT_HINT, tools._DELIVERY_PREF
        tools._USER_FORMAT_HINT = None
        tools._DELIVERY_PREF = None
        try:
            out = tools.tool_make_document({"title": "普通报告", "format": "docx", "content": "# 标题\n\n一段正文。\n"})
        finally:
            tools._USER_FORMAT_HINT, tools._DELIVERY_PREF = _hint, _pref
        self.assertNotIn("已嵌入", out["text"])
        self.assertNotIn("未能嵌入", out["text"])


class TestC1ReworkNails(unittest.TestCase):
    """C1 返工新增的两条钉子：真外部关系的口径、以及「表头落第几行」只留一处真源。"""

    def test_mailto_and_tel_become_real_relations(self):
        """mailto:/tel: 从前只落文字、**地址整串丢掉**（产出里连搜都搜不到那个邮箱/号码）——
        那是丢数据，不是「版式带不走」。现在一并建成真外部关系。
        同时钉住安全侧：javascript: 一律**不**建关系（红线只加强不放松）。"""
        import zipfile
        md = ("正文 [销售](mailto:sales@example.com) 与 [热线](tel:+8613800000000)。" + chr(10) * 2
              + "危险 [点我](javascript:alert(1))。")
        blob = G.markdown_to_docx("联系方式", md)
        with zipfile.ZipFile(io.BytesIO(blob)) as z:
            rels = z.read("word/_rels/document.xml.rels").decode("utf-8")
            doc = z.read("word/document.xml").decode("utf-8")
        self.assertIn('Target="mailto:sales@example.com" TargetMode="External"', rels, rels)
        self.assertIn('Target="tel:+8613800000000" TargetMode="External"', rels, rels)
        self.assertNotIn("javascript:", rels, ("危险协议一个关系都不许建", rels))
        self.assertEqual(doc.count("<w:hyperlink r:id="), 2, doc[:600])

    def test_nobody_imports_docgen_xlsx_directly(self):
        """★结构闸（挡的是一整类冷进程崩溃，不只是当初那一行）：
        docgen_xlsx 模块级反过来 `from .docgen import …`，而 docgen 底部才 import docgen_xlsx——
        所以**谁先被 import 决定生死**：docgen 先进来才安全，docgen_xlsx 先进来必炸
        （ImportError: cannot import name 'markdown_to_xlsx' from partially initialized module）。
        2026-09-06 真机复现：一个刚起的进程里第一件事就重排带公式的 Excel，当场抛穿工具、
        用户拿到的是崩溃不是文件；此前的用例只是被同模块里别的用例先行 import 兜住了（顺序依赖的假绿）。
        docgen 底部已把 docgen_xlsx 的符号**原样再导出**，所以一律从 docgen 取——
        本闸把这条规矩钉死：除 docgen.py 自己外，引擎里任何文件出现 `from .docgen_xlsx import` 当场红。"""
        import pathlib
        base = pathlib.Path(__file__).resolve().parent.parent / "owlagent_engine"
        bad = []
        for f in sorted(base.glob("*.py")):
            if f.name == "docgen_xlsx.py":
                continue
            src = f.read_text(encoding="utf-8", errors="replace")
            for i, line in enumerate(src.split(chr(10)), 1):
                t = line.strip()
                if not t.startswith(("from .docgen_xlsx import", "from owlagent_engine.docgen_xlsx import",
                                     "import owlagent_engine.docgen_xlsx")):
                    continue
                if f.name == "docgen.py":
                    continue      # docgen 底部那一句就是「原样再导出」的那处真源，唯一豁免
                bad.append("%s:%d %s" % (f.name, i, t))
        self.assertEqual(bad, [], ("这些地方直连了 docgen_xlsx，冷进程会当场 ImportError；"
                                   "改成从 docgen 取（那边已原样再导出）", bad))

    def test_section_header_row_matches_build_sheet(self):
        """`section_header_row` 说表头落第几行，`_build_sheet` 就得真把表头放在第几行。
        重排把原件公式写回去时全靠这个差值平移行号——两处一旦各改各的，公式就整体差一行、算出错数。"""
        import re as _re
        for sec in (
            {"title": "汇总", "subtitle": "", "header": ["项目", "金额"], "rows": [["甲", "1"]]},
            {"title": "", "subtitle": "", "header": ["项目", "金额"], "rows": [["甲", "1"]]},
            {"title": "汇总", "subtitle": "来源：手工", "header": ["项目", "金额"], "rows": [["甲", "1"]]},
        ):
            xml = G._build_sheet(sec)
            rows = _re.findall(r'<row r="(\d+)"[^>]*>(.*?)</row>', xml, _re.S)
            hit = [int(n) for n, body in rows if "项目" in body and "金额" in body]
            self.assertTrue(hit, (sec, xml[:400]))
            self.assertEqual(hit[0], G.section_header_row(sec), (sec, xml[:400]))


class TestDocxCoreProperties(unittest.TestCase):
    """文档属性（docProps）：标题进 dc:title、作者写 OwlAgent；在同一生成时间下同一内容的文件字节必须一致。"""

    @_same_time
    def test_docx_core_properties_title(self):
        b = G.markdown_to_docx('搬车机器人产品手册', '# 一\n正文')
        z = zipfile.ZipFile(io.BytesIO(b))
        self.assertIn('docProps/core.xml', z.namelist())
        self.assertIn('docProps/app.xml', z.namelist())
        core = z.read('docProps/core.xml').decode()
        self.assertIn('<dc:title>搬车机器人产品手册</dc:title>', core)
        self.assertIn('OwlAgent', core)
        ct = z.read('[Content_Types].xml').decode()
        self.assertIn('/docProps/core.xml', ct)
        self.assertEqual(b, G.markdown_to_docx('搬车机器人产品手册', '# 一\n正文'), '同一内容两次出稿字节须一致')

    def test_settings_compat_and_lang(self):
        """settings.xml：compatibilityMode=15（打开不进「兼容模式」）、主题字体语言、默认制表位；styles 带中英文校对语言。"""
        z = zipfile.ZipFile(io.BytesIO(G.markdown_to_docx('标题', '# 一\n正文')))
        st = z.read('word/settings.xml').decode()
        self.assertIn('w:name="compatibilityMode"', st)
        self.assertIn('w:val="15"', st)
        self.assertIn('<w:themeFontLang w:val="en-US" w:eastAsia="zh-CN"/>', st)
        self.assertIn('<w:defaultTabStop w:val="720"/>', st)
        # 元素顺序：defaultTabStop → updateFields → compat → themeFontLang（schema 定死的次序）
        self.assertLess(st.index('<w:defaultTabStop'), st.index('<w:updateFields'))
        self.assertLess(st.index('<w:updateFields'), st.index('<w:compat>'))
        self.assertLess(st.index('<w:compat>'), st.index('<w:themeFontLang'))
        sty = z.read('word/styles.xml').decode()
        self.assertIn('<w:lang w:val="en-US" w:eastAsia="zh-CN"/>', sty)
