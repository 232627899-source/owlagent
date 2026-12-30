# -*- coding: utf-8 -*-
"""PPT「右击下载卡·在线编辑」引擎层回归门禁（P0 最短闭环）——把这套新增能力的铁律钉死。

被测的这几块**全是新增**（对既有 PPT 生成逐字节零回归、不碰生成路径）：
  · pptxgen.pages_to_markdown(pages, subtitle?)  —— _parse_outline 的**逆序列化**：结构化大纲页 → 大纲 Markdown。
      供两条路：老 PPT 还原出的 pages → markdown 供「直接改大纲」；结构化表单的 pages → markdown 重渲染。
  · pptxgen.extract_pptx_outline(path)           —— 老 PPT（没有可编辑存档）尽力还原成大纲（诚实 derived=True）。
  · cli.cmd_ppt_edit / cli.cmd_ppt_source        —— 重渲染回填 / 取可编辑源两个子命令。
  · pptlayout.layout_from_pptx_bytes(data)       —— 把成品 .pptx **反读成「版面清单」**（每页背景 + 元素几何/颜色/字号/图片/
      渐变遮罩逐档透明度），供三栏在线编辑做**所见即所得**实时预览与缩略图（零侵入生成路径）。
  · cli.cmd_ppt_render                            —— 与 ppt-edit 同一大纲/同一渲染，输出预览版面清单（默认不配图·又快又不花钱）。

钉住的铁律：
  · 往返一致（幂等）：pages_to_markdown 回写的 Markdown 再经 _parse_outline，页数/要点/层级/图标/数字卡/条形/
      表格/图表/版式/金句一个不丢（大纲编辑绝不悄悄改内容）。
  · 老 PPT 还原：给一份真 .pptx，能还原出页数、各页标题非空、要点里含真实内容（derived=True 诚实标记）。
  · 重渲染同源：cmd_ppt_edit 与 make_document 都走 markdown_to_pptx——同一大纲产出同样的页/同样的文字。
  · 失败诚实：markdown/pages 都为空 → 只发 error、**绝不产空文件**（编辑失败绝不弄丢原 PPT、绝不假装成功）。

跑法（engine/ 目录下）：
    python -m unittest tests.test_ppt_edit -v
纯 stdlib unittest（引擎 zero-dep）；纯函数用例全程离线；装配真 .pptx 的用例需 python-pptx，缺库则自动跳过。
"""
import io
import os
import re
import sys
import json
import base64
import tempfile
import argparse
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine.pptxgen import (  # noqa: E402
    _parse_outline,
    pages_to_markdown,
    page_bullet_formats,
    extract_pptx_outline,
    extract_pptx_backgrounds,
    infer_preview_roles,
    coalesce_reparsed_sections,
    markdown_to_pptx,
    _canon_forced,
    _is_page_number_footer,
    _slide_stats,
)
from owlagent_engine import cli  # noqa: E402
from owlagent_engine import ppt_icons  # noqa: E402

try:  # 装配/还原真 .pptx 的用例需 python-pptx；缺库则跳过、纯函数用例照常跑（引擎 zero-dep 原则）。
    import pptx  # noqa: F401
    _HAS_PPTX = True
except Exception:  # noqa: BLE001
    _HAS_PPTX = False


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


class TestPagesToMarkdownFeatures(unittest.TestCase):
    """pages_to_markdown 忠实序列化每一种要点/结构特性，回写的 Markdown 经 _parse_outline 原样还原。"""

    def test_every_feature_roundtrips(self):
        hint = _canon_forced("quadrant")
        self.assertEqual(hint, "quadrant", "前置：quadrant 应是稳定的规范版式 id")
        pages = [
            {
                "title": "要点页",
                "layout_hint": "quadrant",
                "bullets": [
                    {"text": "整体规模稳步增长", "level": 0},
                    {"text": "关键结论先行", "level": 0, "strong": True},
                    {"text": "增长强劲", "level": 0, "icon": "growth"},
                    {"text": "35%｜年复合增长", "level": 0},
                    {"text": "华东=45", "level": 0},
                ],
                "takeaway": "把握结构性机会",
            },
            {
                "title": "表格页",
                "table": [["区域", "占比"], ["华东", "45%"], ["华南", "30%"]],
            },
            {
                "title": "图表页",
                "chart": {"type": "column", "title": "季度趋势",
                          "cats": ["Q1", "Q2", "Q3"], "series": [("销量", [10.0, 20.0, 30.0])]},
            },
        ]
        md = pages_to_markdown(pages)
        out = _parse_outline("演示", md)
        got = out["pages"]
        titles = [p["title"] for p in got]
        self.assertEqual(titles, ["要点页", "表格页", "图表页"], "页数与页标题应原样还原")

        p0 = got[0]
        self.assertEqual(p0.get("layout_hint"), "quadrant", "版式提示应回写并被重新识别")
        self.assertEqual(p0.get("takeaway"), "把握结构性机会", "底部收口金句应回写")
        b = p0["bullets"]
        self.assertEqual(len(b), 5, "五条要点一条不丢")
        self.assertEqual(b[0]["text"], "整体规模稳步增长")
        self.assertTrue(b[1].get("strong"), "### 加粗小标题应还原为 strong")
        self.assertEqual(b[2].get("icon"), "growth", "语义图标应还原")
        self.assertTrue(b[3].get("stat"), "数值｜说明 应还原为数字卡")
        self.assertTrue(b[4].get("bar"), "标签=数值 应还原为对比条形")

        pt = got[1]
        self.assertEqual(pt.get("table"), [["区域", "占比"], ["华东", "45%"], ["华南", "30%"]], "表格数据原样往返")

        pc = got[2]
        ch = pc.get("chart")
        self.assertIsNotNone(ch, "图表应还原为原生图表规格")
        self.assertEqual(ch["type"], "column")
        self.assertEqual(ch["cats"], ["Q1", "Q2", "Q3"])
        self.assertEqual(ch["series"][0][0], "销量")
        self.assertEqual([float(x) for x in ch["series"][0][1]], [10.0, 20.0, 30.0])


class TestChartEditRoundtripContract(unittest.TestCase):
    """门禁：钉死「PPT 在线编辑」逐格改图表所依赖的**引擎往返契约**（用户 2026-07-10「继续优化制作
    PPT 功能和 PPT·在线编辑功能」——制作出的图表，编辑里也改得动）。

    在线编辑把图表规整成前端 `pptChartEdit.normalizeChart` 的形态回传后端：**值全是字符串、含中间的 '0'、
    多条系列**。这几点正踩在引擎图表 Markdown 往返的三个坑上，必须端到端证明它们都不塌：
      ① 中间的 '0' 绝不左移——引擎 `_chart_numbers` 用数字正则抽数、会跳过空/非数字 token 致整行前移，
         前端把空值兜成 '0' 就是为堵这个；这里断言第 2 格回来仍是 0（在正中间、没被顶掉）。
      ② 多条系列一条不丢、名字都在（系列名 `^名: 值` 匹配得上）。
      ③ 前端传的**字符串**数值（非 float）经 `_ppt_num_str` 序列化后仍数值正确。
    任何一条塌了，用户在编辑里改的数字回到成品里就会错位/丢系列——这张门禁替用户守住。"""

    def test_string_values_middle_zero_multiseries_roundtrip(self):
        # 前端 normalizeChart 的产出形态：值全字符串、第一条系列中间一格是 '0'、两条系列。
        pages = [{
            "title": "季度经营",
            "chart": {
                "type": "column",
                "title": "季度经营对比",
                "cats": ["Q1", "Q2", "Q3"],
                "series": [["销量", ["10", "0", "30"]], ["利润", ["3", "6", "9"]]],
            },
        }]
        md = pages_to_markdown(pages)
        out = _parse_outline("经营分析", md)
        ch = (out["pages"][0] or {}).get("chart")
        self.assertIsNotNone(ch, "图表规格应原样往返、不被丢掉")
        self.assertEqual(ch["type"], "column", "类型应保住")
        self.assertEqual(ch["title"], "季度经营对比", "图表标题应保住")
        self.assertEqual(ch["cats"], ["Q1", "Q2", "Q3"], "三个类别原样往返")
        # ② 两条系列都在、名字都对
        self.assertEqual([n for n, _ in ch["series"]], ["销量", "利润"], "多条系列一条不丢、名字都在")
        # ①③ 中间的 0 仍在正中间（没左移）、字符串数值解析正确
        self.assertEqual([float(x) for x in ch["series"][0][1]], [10.0, 0.0, 30.0],
                         "中间的 0 绝不左移——第 2 格回来仍是 0（前端兜 '0' 堵住 _chart_numbers 跳空错位）")
        self.assertEqual([float(x) for x in ch["series"][1][1]], [3.0, 6.0, 9.0], "第二条系列的值原样往返")

    def test_multi_charts_on_one_page_roundtrip(self):
        # 一页多张图（charts 列表）：都得各自往返、顺序不乱（在线编辑逐张编辑就靠这个）。
        pages = [{
            "title": "双图页",
            "charts": [
                {"type": "bar", "title": "甲", "cats": ["a", "b"], "series": [["量", ["1", "2"]]]},
                {"type": "line", "title": "乙", "cats": ["x", "y", "z"], "series": [["额", ["5", "0", "7"]]]},
            ],
        }]
        md = pages_to_markdown(pages)
        out = _parse_outline("双图", md)
        got = out["pages"]
        charts = []
        for p in got:
            if p.get("chart"):
                charts.append(p["chart"])
            charts.extend(p.get("charts") or [])
        self.assertEqual(len(charts), 2, "一页两张图都应往返、一张不丢")
        self.assertEqual(charts[0]["type"], "bar")
        self.assertEqual(charts[0]["cats"], ["a", "b"])
        self.assertEqual(charts[1]["type"], "line")
        self.assertEqual(charts[1]["cats"], ["x", "y", "z"])
        self.assertEqual([float(x) for x in charts[1]["series"][0][1]], [5.0, 0.0, 7.0],
                         "第二张图中间的 0 也不左移")

    def test_switchable_types_roundtrip_and_pct_stacked_excluded(self):
        """在线编辑「换类型」下拉给的每种类型都必须**无损往返**（切过去就是那个类型）——制作 PPT 内置的堆积、
        柱线组合等格式，在线编辑里也照样能一键切过去（用户：制作内置的格式，在线编辑里都要有）。
        而**百分比堆积**（stacked_column_100 / stacked_area_100）经图表 Markdown 往返会被引擎悄悄解析回普通
        column（漂移），前端 CHART_TYPE_GROUPS 正因如此**刻意不提供**它——这里把「哪些安全能提供、哪些一提供就
        会让用户点了切不过去」两头一并钉死，防日后有人把百分比堆积塞进下拉、用户点了却没反应还以为坏了。"""
        def _type_after_roundtrip(t):
            pages = [{"title": "图", "chart": {
                "type": t, "cats": ["a", "b"],
                "series": [["甲", ["1", "2"]], ["乙", ["3", "4"]]]}}]
            out = _parse_outline("类型往返", pages_to_markdown(pages))
            ch = (out["pages"][0] or {}).get("chart")
            return ch["type"] if ch else None

        # 下拉真提供的：基础 7 + 堆积 3 + 组合 1，逐个断言原样往返
        for t in ["column", "bar", "line", "area", "pie", "doughnut", "radar",
                  "stacked_column", "stacked_bar", "stacked_area", "combo"]:
            self.assertEqual(_type_after_roundtrip(t), t, "类型『%s』应无损往返（编辑里切过去就是它）" % t)

        # 百分比堆积会漂成普通柱——正因如此前端刻意不列它（钉死这条排除理由，别让人点了切不过去）
        for t in ["stacked_column_100", "stacked_area_100"]:
            self.assertEqual(
                _type_after_roundtrip(t), "column",
                "『%s』经往返会漂成 column，故前端 CHART_TYPE_GROUPS 不提供该选项" % t,
            )


class TestPageBulletFormatsAuthoritative(unittest.TestCase):
    """门禁：钉死「PPT 在线编辑」数字卡/对比条**只读标记**的权威判定 page_bullet_formats（用户 2026-07-10
    「继续优化制作PPT功能和PPT·在线编辑功能」）。在线编辑改一条要点的文字后，灰标签（数字卡/对比条）与「能否配图标」
    要随手打字**实时准**——靠渲染回执带回这份**逐页逐条**判定、前端照刷。它必须与真正渲染往返（pages_to_markdown →
    _parse_outline，含 _fold_subbullets 折叠）的落点**分毫一致**：同一逻辑只在引擎一处（复用真正的折叠规则），
    绝不让前端另写一套启发式而与渲染漂移。逐页整体判定（而非逐条独立）才忠实——二级要点会被并进上一条一级要点。"""

    def _roundtrip_bullets(self, page):
        """把一页经真正渲染往返（pages_to_markdown → _parse_outline，含折叠+按密度拆页）后、落回的要点按序全取回
        （同标题若被拆成多页则顺序拼回）——作为「引擎真会怎么渲」的独立判据。"""
        out = _parse_outline(page.get("title") or "T", pages_to_markdown([page]))
        got = []
        for pg in out["pages"]:
            if pg.get("title") == page.get("title"):
                got.extend(pg.get("bullets") or [])
        return got

    def test_basic_verdicts(self):
        """一页各式**一级**要点（不涉折叠）：数字卡/对比条/普通/空白/纯字符串容错，逐条对齐返回。"""
        fmts = page_bullet_formats([
            {"text": "营收｜1200万"},                    # 全角竖线＝数字卡强信号
            {"text": "液体式=30"},                        # 标签=数值＝对比条
            {"text": "这是一条普通说明，没有特别格式"},   # 普通要点无标记
            {"text": ""},                                  # 空文字无标记
            {"text": "   "},                               # 纯空白无标记
            "费用｜30万",                                  # 纯字符串要点也要容错判定
        ])
        self.assertEqual(fmts, ["stat", "bar", "", "", "", "stat"])

    def test_strong_subhead_never_card(self):
        """strong 小标题（写作「### 文字」）从不判数字卡/对比条——哪怕文字长得像；坏 level 不炸、照常判定。"""
        fmts = page_bullet_formats([
            {"text": "营收｜1200万", "strong": True},   # 小标题 → 不判数字卡
            {"text": "液体式=30", "strong": True},       # 小标题 → 不判对比条
            {"text": "营收｜1200万", "level": "x"},       # 坏 level → 回落一级、照常判定
        ])
        self.assertEqual(fmts, ["", "", "stat"])

    def test_matches_render_roundtrip_all_level0(self):
        """**分毫一致**铁律（全一级、不折叠）：一批各式一级要点，page_bullet_formats 的逐条判定必须与它们经真正
        渲染往返后落到的 stat/bar 完全相同——证明前端所依赖的这条判定就是引擎那条，且 pages_to_markdown 写回的
        文字/记号不会把判定悄悄改掉（防日后有人动往返却漏了这条一致性）。"""
        bullets = [
            {"text": "营收｜1200万", "level": 0},
            {"text": "液体式=30", "level": 0},
            {"text": "这是一条普通说明要点，交代背景没有格式", "level": 0},
            {"text": "成本下降：30%", "level": 0},
            {"text": "目标：做到极致", "level": 0},            # 冒号弱信号但右侧无数值 → 普通
            {"text": "推理速度｜92", "level": 0},
            {"text": "联系电话：13800138000", "level": 0},    # 右侧过长 → 不当数字卡
        ]
        page = {"title": "全一级往返", "bullets": [dict(b) for b in bullets]}
        got = self._roundtrip_bullets(page)
        self.assertEqual(len(got), len(bullets), "全一级要点往返不折叠、条数一致")
        fmts = page_bullet_formats(bullets)
        for i, b in enumerate(bullets):
            actual = "stat" if got[i].get("stat") else ("bar" if got[i].get("bar") else "")
            self.assertEqual(
                fmts[i], actual,
                "第%d条『%s』：page_bullet_formats 判『%s』须与渲染往返落点『%s』分毫一致" % (i, b["text"], fmts[i], actual),
            )

    def test_level1_folds_into_plain_parent(self):
        """回归（这就是把「逐条独立判定」改成「逐页折叠判定」所修的坑）：二级要点(level≥1)会被并进上一条**普通**
        一级父条 → 它**不独立成卡**（标记 ''）。否则编辑里给这条二级要点标个『对比条』、渲出来却并进父条没这张卡，
        又是所见非所得。既钉死返回值，又用真实渲染往返证明「真的只剩一条、且不是对比条/数字卡」。"""
        bullets = [
            {"text": "目标：做到极致", "level": 0},   # 普通父（冒号弱信号、右侧无数值）
            {"text": "毛利率=45", "level": 1},         # 二级要点：并入父 → 不独立成对比条
        ]
        self.assertEqual(page_bullet_formats(bullets), ["", ""], "父普通、子被并走 → 两条都不成卡")
        got = self._roundtrip_bullets({"title": "折叠回归", "bullets": [dict(b) for b in bullets]})
        self.assertEqual(len(got), 1, "二级要点并入父条 → 渲染往返只剩 1 条")
        self.assertFalse(got[0].get("bar"), "并入后的父条不是对比条")
        self.assertFalse(got[0].get("stat"), "并入后的父条不是数字卡")

    def test_level1_after_card_parent_survives(self):
        """对照：父条本身是数字卡/对比条时**不并子条**（免破坏卡片）→ 二级要点独立存活、照自身文字判定。
        与 _fold_subbullets「父是 stat/bar 则不并」一致。"""
        bullets = [
            {"text": "液体式=30", "level": 0},   # 对比条父 → 不吞子条
            {"text": "毛利率=45", "level": 1},    # 存活 → 照自身判对比条
        ]
        self.assertEqual(page_bullet_formats(bullets), ["bar", "bar"], "父是对比条不吞子 → 子独立成对比条")
        got = self._roundtrip_bullets({"title": "不折叠对照", "bullets": [dict(b) for b in bullets]})
        self.assertEqual(len(got), 2, "父是对比条 → 子不被并、两条都在")
        self.assertTrue(got[1].get("bar"), "存活的二级要点渲染往返里确是对比条")


class TestStrongBulletRendersBoldSubhead(unittest.TestCase):
    """在线编辑「小标题」开关的**渲染效果**门禁（用户 2026-07-10「继续优化制作PPT功能和PPT·在线编辑功能」）。

    可视化面板把某条要点点成「小标题」＝给这条要点 strong=True；经在线编辑渲染路
    （结构化 pages → pages_to_markdown → markdown_to_pptx）出的成品里，这条要点必须**真加粗突出**
    （鎏金加粗小标题），没点的普通要点则不加粗。制作侧早支持 `###` 加粗小标题；这里把「在线编辑设 strong →
    成品真加粗」端到端锁死——面板上点「小标题」才名副其实、不至于点了没反应，也防日后重构悄悄断了这条链。"""

    STRONG_TEXT = "关键结论要先讲清楚"
    PLAIN_TEXT = "过程细节按部就班推进"

    def _pages(self):
        # 固定「竖排卡片」版式：确定性渲染成「逐条卡片＋段落文字」，strong 那条落成鎏金加粗（与自动判版式无关）。
        return [{
            "title": "本页要点",
            "layout_hint": "cards_right",
            "bullets": [
                {"text": self.STRONG_TEXT, "level": 0, "strong": True},
                {"text": self.PLAIN_TEXT, "level": 0},
            ],
        }]

    def test_strong_serializes_as_heading(self):
        # 前置：面板设 strong=True → pages_to_markdown 写成 `### 小标题`（在线编辑渲染就靠这一步把 strong 传下去）。
        md = pages_to_markdown(self._pages())
        self.assertIn("### " + self.STRONG_TEXT, md, "标成「小标题」的要点应序列化成 `### <文字>`")
        self.assertIn("- " + self.PLAIN_TEXT, md, "普通要点应序列化成普通 `- <文字>`、不带 ###")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_strong_bullet_becomes_bold_run(self):
        from pptx import Presentation
        md = pages_to_markdown(self._pages())
        data = markdown_to_pptx("季度经营复盘", md, with_images=False)
        strong_bold = None  # None＝没找到那条要点的文字 run（渲染路把它弄丢了才会这样）
        plain_bold = None
        for sl in Presentation(io.BytesIO(data)).slides:
            for sh in sl.shapes:
                if not sh.has_text_frame:
                    continue
                for para in sh.text_frame.paragraphs:
                    for run in para.runs:
                        rt = (run.text or "").strip()
                        if rt == self.STRONG_TEXT:
                            strong_bold = bool(run.font.bold)
                        elif rt == self.PLAIN_TEXT:
                            plain_bold = bool(run.font.bold)
        self.assertIsNotNone(strong_bold, "成品里应能找到「小标题」那条要点的文字（在线编辑没把它弄丢）")
        self.assertIsNotNone(plain_bold, "成品里应能找到普通那条要点的文字")
        self.assertTrue(strong_bold, "点成「小标题」的要点在成品里必须加粗突出（strong→鎏金加粗小标题）")
        self.assertFalse(plain_bold, "没点「小标题」的普通要点不应被加粗（免得整页都糊成一团重点）")


class TestParseOutlineRoundtripIdempotent(unittest.TestCase):
    """真实大纲 Markdown → _parse_outline → pages_to_markdown → _parse_outline，结构幂等（用户：大纲编辑绝不悄悄改内容）。"""

    def test_idempotent(self):
        md = (
            "面向经销商的年度策略概述\n\n"
            "## 市场背景\n"
            "- 行业规模持续扩大\n"
            "  - 一线城市率先放量\n"
            "- [icon:growth] 增速领跑同业\n"
            "- 55%｜线上占比\n\n"
            "## 竞争格局\n"
            "版式：quadrant\n"
            "- 头部集中度提升\n"
            "- 差异化定位关键\n"
            "小结：抢占心智先机\n\n"
            "## 数据一览\n"
            "| 渠道 | 占比 |\n"
            "| --- | --- |\n"
            "| 直营 | 60% |\n"
            "| 加盟 | 40% |\n\n"
            "## 增长趋势\n"
            "```chart\n"
            "type: column\n"
            "title: 季度销量\n"
            "类别: Q1, Q2, Q3, Q4\n"
            "销量: 12, 18, 26, 33\n"
            "```\n"
        )
        o1 = _parse_outline("经销商年度策略", md)
        md2 = pages_to_markdown(o1["pages"], subtitle=o1.get("subtitle"))
        o2 = _parse_outline("经销商年度策略", md2)

        self.assertEqual(o1.get("subtitle"), o2.get("subtitle"), "副标题应往返一致")
        self.assertEqual(len(o1["pages"]), len(o2["pages"]), "页数应往返一致")
        for a, c in zip(o1["pages"], o2["pages"]):
            self.assertEqual(a["title"], c["title"], "各页标题一致")
            self.assertEqual(a.get("layout_hint"), c.get("layout_hint"), "版式提示一致")
            self.assertEqual(a.get("takeaway"), c.get("takeaway"), "金句一致")
            self.assertEqual(a.get("table"), c.get("table"), "表格一致")
            self.assertEqual(a.get("chart"), c.get("chart"), "图表一致")
            self.assertEqual(len(a["bullets"]), len(c["bullets"]), "各页要点条数一致")
            for x, y in zip(a["bullets"], c["bullets"]):
                self.assertEqual(x.get("text"), y.get("text"), "要点文字一致")
                self.assertEqual(x.get("level", 0), y.get("level", 0), "要点层级一致")
                self.assertEqual(bool(x.get("strong")), bool(y.get("strong")), "加粗标记一致")
                self.assertEqual(x.get("icon"), y.get("icon"), "图标一致")
                self.assertEqual(bool(x.get("stat")), bool(y.get("stat")), "数字卡标记一致")
                self.assertEqual(bool(x.get("bar")), bool(y.get("bar")), "条形标记一致")


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配/还原真 .pptx")
class TestExtractOldPptx(unittest.TestCase):
    """老 PPT 还原：给一份真 .pptx，还原出页数、各页标题非空、要点含真实内容，诚实 derived=True。"""

    def test_restore_pages_titles_bullets(self):
        md = (
            "## 市场背景\n"
            "- 行业规模持续扩大\n"
            "- 政策利好频出\n\n"
            "## 核心优势\n"
            "- 技术领先\n"
            "- 成本可控\n"
            "- 服务完善\n\n"
            "## 未来规划\n"
            "- 三年三步走\n"
        )
        data = markdown_to_pptx("测试演示大会", md, with_images=False)
        fd, path = tempfile.mkstemp(suffix=".pptx")
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        try:
            outline = extract_pptx_outline(path)
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass
        self.assertTrue(outline.get("derived"), "老 PPT 还原必须诚实标 derived=True")
        self.assertIsInstance(outline.get("title"), str)
        self.assertTrue(outline["title"].strip(), "应还原出非空的整份标题")
        pages = outline.get("pages") or []
        self.assertGreaterEqual(len(pages), 2, "应还原出多页内容")
        for p in pages:
            self.assertTrue((p.get("title") or "").strip(), "每页都应有非空标题")
        all_bullets = "\n".join(
            (b.get("text") or "") for p in pages for b in (p.get("bullets") or [])
        )
        self.assertIn("技术领先", all_bullets, "要点里的真实内容应被还原出来")

    def test_page_number_footer_not_leaked_as_bullet(self):
        """还原老 PPT 时，右下角页码页脚（渲染成「1 / 2」这类独立文本框）绝不能被当成正文要点混进大纲。
        用户实测：一页还原回来尾部多出「1 / 2」这种垃圾要点——页码是版面装饰、不是内容（#600）。"""
        md = (
            "## 市场概览\n"
            "- 全年增长稳中向好\n"
            "- 三大区域齐头并进\n\n"
            "## 下一步计划\n"
            "- 加大华南投入\n"
            "- 拓展线上渠道\n\n"
            "## 风险提示\n"
            "- 汇率波动\n"
            "- 供应链扰动\n"
        )
        data = markdown_to_pptx("季度经营汇报", md, with_images=False)
        fd, path = tempfile.mkstemp(suffix=".pptx")
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        try:
            outline = extract_pptx_outline(path)
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass
        pages = outline.get("pages") or []
        self.assertGreaterEqual(len(pages), 2, "应还原出多页内容")
        pat = re.compile(r"^\s*\d+\s*/\s*\d+\s*$")
        offenders = [
            (p.get("title"), b.get("text"))
            for p in pages
            for b in (p.get("bullets") or [])
            if pat.match(b.get("text") or "")
        ]
        self.assertEqual(offenders, [], "页码页脚（形如 N / M）绝不得混进要点，实际混入：%r" % (offenders,))

    def test_slash_content_not_dropped_as_footer(self):
        """守稳（绝不误伤）：只有「纯页码」才当页脚丢，含斜杠的正文（线上/线下、研发/测试/上线、9/10 分）
        必须原样保留——绝不能因为带个斜杠就被当页码删掉（#600 保守边界）。"""
        md = (
            "## 渠道策略\n"
            "- 线上/线下双轮驱动\n"
            "- 研发/测试/上线全流程打通\n"
            "- 满意度 9/10 分保持领先\n\n"
            "## 区域布局\n"
            "- 华东华南协同并进\n"
            "- 稳步拓展新市场\n"
        )
        data = markdown_to_pptx("渠道经营汇报", md, with_images=False)
        fd, path = tempfile.mkstemp(suffix=".pptx")
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        try:
            outline = extract_pptx_outline(path)
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass
        all_bullets = "\n".join(
            (b.get("text") or "") for p in (outline.get("pages") or []) for b in (p.get("bullets") or [])
        )
        self.assertIn("线上/线下", all_bullets, "含斜杠的正文不得被当页脚误删")
        self.assertIn("研发/测试/上线", all_bullets, "多段斜杠的正文不得被当页脚误删")
        self.assertIn("9/10", all_bullets, "「9/10 分」这类含数字斜杠的正文不得被误删")

    def test_bottom_takeaway_restored_not_leaked_as_bullet(self):
        """还原老 PPT 时，底部那句「收口小结」（#333 渲成的底部居中一行 takeaway）必须识别成 takeaway、
        还原回 pg['takeaway']，绝不能被当成一条普通正文要点读回来（#620 兜底路老 PPT 会撞见：每页都带小结后更常见）。
        用户原始设计＝每页底部一句话收口，反读回来若混进要点，编辑时那句就跑到正文里、还得手动删——体验崩。"""
        md = (
            "## 市场背景\n"
            "- 行业规模持续扩大\n"
            "- 政策利好频出\n"
            "小结：抓住风口才能赢得未来\n\n"
            "## 核心优势\n"
            "- 技术领先\n"
            "- 成本可控\n"
            "小结：核心转变：从卖产品到卖平台\n\n"
            "## 未来规划\n"
            "- 三年三步走\n"
            "小结：稳扎稳打行稳致远\n"
        )
        data = markdown_to_pptx("经营战略汇报", md, with_images=False)
        fd, path = tempfile.mkstemp(suffix=".pptx")
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        try:
            outline = extract_pptx_outline(path)
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass
        pages = outline.get("pages") or []
        self.assertGreaterEqual(len(pages), 3, "应还原出多页内容")
        takes = "\n".join((p.get("takeaway") or "") for p in pages)
        all_bullets = "\n".join(
            (b.get("text") or "") for p in pages for b in (p.get("bullets") or [])
        )
        for tk in ("抓住风口才能赢得未来", "从卖产品到卖平台", "稳扎稳打行稳致远"):
            self.assertIn(tk, takes, "底部收口小结必须还原回 takeaway 字段：%r" % (tk,))
            self.assertNotIn(tk, all_bullets, "收口小结绝不得被当成普通要点混进正文：%r" % (tk,))
        # 正文要点一字不能少（摘小结绝不能顺手把要点也弄丢）
        for kw in ("行业规模持续扩大", "技术领先", "三年三步走"):
            self.assertIn(kw, all_bullets, "正文要点必须完整保留：%r" % (kw,))
        # 往返一致：还原出的大纲回写 Markdown，那几句小结应以「小结：X」形态重现（编辑闭环不丢收口）
        md_back = pages_to_markdown(pages, outline.get("subtitle"))
        for tk in ("抓住风口才能赢得未来", "稳扎稳打行稳致远"):
            self.assertIn("小结：" + tk, md_back, "回写 Markdown 应以「小结：X」重现收口小结：%r" % (tk,))


class TestPageNumberFooterPredicate(unittest.TestCase):
    """纯页码页脚判定 `_is_page_number_footer`（#600）：只有整块**恰好**是「N / M」才判页脚；
    含任何别的字（斜杠正文/日期/多段/带单位）一律**不是**页脚，绝不误伤内容。纯函数、免 python-pptx。"""

    def test_pure_page_numbers_are_footers(self):
        for s in ("1 / 2", "2 / 2", "3/10", "1/1", " 12 / 34 ", "10 /  9", "999/1000"):
            self.assertTrue(_is_page_number_footer(s), "纯页码应判为页脚：%r" % (s,))

    def test_real_content_never_footer(self):
        for s in (
            "线上/线下",            # 斜杠分隔的正文
            "研发/测试/上线",       # 多段斜杠
            "9/10 分",              # 带单位
            "满意度 9/10",          # 前面有字
            "2020/01/01",           # 日期（三段）
            "1 / 2 / 3",            # 三段，不是页码
            "第一/季度",            # 中文＋斜杠
            "N / M",                # 占位符，非数字
            "/ 2",                  # 缺左数
            "1 /",                  # 缺右数
            "1-2",                  # 连字符不算
            "",                     # 空
            "  ",                   # 纯空白
            "总第 3 / 10 期",       # 页码嵌在句中，不整块相等
        ):
            self.assertFalse(_is_page_number_footer(s), "正文/非页码不得被判页脚：%r" % (s,))

    def test_none_and_nonstr_safe(self):
        self.assertFalse(_is_page_number_footer(None))
        self.assertFalse(_is_page_number_footer(123))  # 非字符串也不炸、判否


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能重渲染 .pptx")
class TestCmdPptEditRerender(unittest.TestCase):
    """cmd_ppt_edit 与 make_document 同源（都走 markdown_to_pptx）：同一大纲 → 同样的页与文字。"""

    def test_same_source_same_content(self):
        md = (
            "## 市场背景\n"
            "- 行业规模持续扩大\n"
            "- 政策利好频出\n\n"
            "## 核心优势\n"
            "- 技术领先\n"
            "- 成本可控\n"
        )
        # cmd_ppt_edit 走子命令
        evs = _run_cmd(cli.cmd_ppt_edit, {"title": "测试", "markdown": md, "with_images": False})
        files = [e for e in evs if e.get("type") == "file"]
        self.assertEqual(len(files), 1, "应产出一份 .pptx 文件事件")
        self.assertEqual(files[0].get("ext"), "pptx")
        edited = base64.b64decode(files[0]["b64"])
        # make_document 那口直接调 markdown_to_pptx
        direct = markdown_to_pptx("测试", md, with_images=False)
        # 同源判定：两份都能打开、页数一致、抽出的文字一致（背景/时间戳等非内容差异不参与比较）
        from pptx import Presentation
        p1 = Presentation(io.BytesIO(edited))
        p2 = Presentation(io.BytesIO(direct))
        self.assertEqual(len(p1.slides), len(p2.slides), "重渲染与首次生成页数一致")

        def _texts(prs):
            out = []
            for sl in prs.slides:
                for sh in sl.shapes:
                    if getattr(sh, "has_text_frame", False) and sh.text_frame.text.strip():
                        out.append(sh.text_frame.text.strip())
            return sorted(out)
        self.assertEqual(_texts(p1), _texts(p2), "重渲染与首次生成的文字内容一致")


class TestCmdPptEditFailureHonesty(unittest.TestCase):
    """失败诚实：markdown/pages 都为空 → 只发 error、绝不产空文件（编辑失败绝不假装成功）。"""

    def test_empty_outline_errors_no_file(self):
        evs = _run_cmd(cli.cmd_ppt_edit, {"title": "只有标题没内容"})
        self.assertTrue(any(e.get("type") == "error" for e in evs), "空大纲必须如实报 error")
        self.assertFalse(any(e.get("type") == "file" for e in evs), "空大纲绝不产文件")

    def test_bad_json_errors(self):
        old_in, old_out = sys.stdin, sys.stdout
        sys.stdin = io.StringIO("{not json")
        sys.stdout = io.StringIO()
        try:
            cli.cmd_ppt_edit(argparse.Namespace())
            raw = sys.stdout.getvalue()
        finally:
            sys.stdin, sys.stdout = old_in, old_out
        self.assertIn('"type": "error"', raw.replace("'", '"'), "坏 JSON 必须如实报 error")
        self.assertNotIn('"type": "file"', raw, "坏 JSON 绝不产文件")


class TestCmdPptSource(unittest.TestCase):
    """cmd_ppt_source 取可编辑源：缺内容如实报错；有真 .pptx 时还原并诚实标 derived。"""

    def test_missing_input_errors(self):
        evs = _run_cmd(cli.cmd_ppt_source, {})
        self.assertTrue(any(e.get("type") == "error" for e in evs), "缺 pptx_b64/path 必须如实报错")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配/还原真 .pptx")
    def test_restore_from_b64(self):
        md = "## 概览\n- 第一点\n- 第二点\n\n## 结论\n- 要点收口\n"
        data = markdown_to_pptx("季度汇报", md, with_images=False)
        evs = _run_cmd(cli.cmd_ppt_source, {"pptx_b64": base64.b64encode(data).decode("ascii"), "name": "季度汇报"})
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1, "应回一条 result 可编辑源")
        r = res[0]
        self.assertTrue(r.get("derived"), "还原来源应诚实标 derived=True")
        self.assertTrue((r.get("markdown") or "").strip(), "应给出可直接编辑的大纲 Markdown")
        self.assertIsInstance(r.get("pages"), list)
        self.assertTrue((r.get("title") or "").strip(), "应给出整份标题")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_source_includes_icon_catalog(self):
        """取可编辑源要一并回「图标目录」——在线编辑「给要点配图标」选择器铺开全部语义图标用（用户 2026-07-10
        「继续优化制作PPT功能和PPT·在线编辑功能」）。目录每项＝名字＋中文标签＋分组＋内联 SVG，缺一不可。"""
        md = "## 概览\n- 第一点\n- 第二点\n"
        data = markdown_to_pptx("季度汇报", md, with_images=False)
        evs = _run_cmd(cli.cmd_ppt_source, {"pptx_b64": base64.b64encode(data).decode("ascii"), "name": "季度汇报"})
        r = [e for e in evs if e.get("type") == "result"][0]
        icons = r.get("icons")
        self.assertIsInstance(icons, list, "应回图标目录 icons（列表）")
        self.assertGreaterEqual(len(icons), 40, "图标目录应铺开全部内置语义图标（几十枚）")
        e0 = icons[0]
        for k in ("name", "label", "group", "svg"):
            self.assertIn(k, e0, f"图标目录每项应带 {k}")
        self.assertTrue(str(e0["svg"]).startswith("<svg"), "每枚图标应带内联 SVG 供网页直接显示")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能派生逐页结构")
    def test_source_sidecar_uses_true_markdown_not_reverse_derive(self):
        """有「真·源大纲」旁车时：cmd_ppt_source **直接用真源**、不反读——返回的 markdown 与真源逐字一致、
        derived=False，并把首次生成的整份选项（style/use_logo/with_images）一并回传。这是「排版没按原本来」的根治。"""
        md = "## 概览\n- 第一点\n- 第二点\n\n## 三大指标\n- 收入：120 万\n- 增长：35%\n- 客户：480 家\n\n## 结论\n- 要点收口\n"
        src = {
            "kind": "pptx", "title": "季度汇报", "subtitle": "2026 Q2",
            "markdown": md, "style": "路演", "use_logo": True, "with_images": False,
        }
        # 只给旁车、连 .pptx 都不给：真源自足、无需反读成品（证明保真不依赖读回 .pptx）。
        evs = _run_cmd(cli.cmd_ppt_source, {"source": src, "name": "季度汇报"})
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1, "应回一条 result 可编辑源")
        r = res[0]
        self.assertFalse(r.get("derived"), "读到真源旁车应 derived=False（非反读）")
        self.assertEqual(r.get("markdown"), md, "应逐字返回真源 markdown（绝不反读改写）")
        self.assertEqual(r.get("style"), "路演", "应回传首次生成的风格")
        self.assertTrue(r.get("use_logo"), "应回传首次生成的 LOGO 选项")
        self.assertFalse(r.get("with_images"), "应回传首次生成的配图选项")
        self.assertIsInstance(r.get("pages"), list)
        self.assertGreaterEqual(len(r.get("pages") or []), 1, "应据真源派生逐页结构")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_source_sidecar_rerender_matches_original(self):
        """核心保真证明：用真源旁车取回大纲 → 按同一条 markdown_to_pptx 重渲 → 与首次生成的原件
        **页数一致、逐页文字一致**（编辑后重渲＝原件，分毫不差）。反读兜底做不到这点（页数都可能对不上）。"""
        from owlagent_engine.pptlayout import layout_from_pptx_bytes

        title = "年度经营分析"
        md = ("## 市场概览\n- 大盘平稳\n- 结构优化\n\n## 关键数字\n- 营收：8.6 亿\n- 毛利：42%\n- 门店：1200 家\n\n"
              "## 三步走\n- 稳住基本盘\n- 做深高毛利\n- 拓展新区域\n\n## 结语\n- 行则将至\n")
        original = markdown_to_pptx(title, md, with_images=False)
        evs = _run_cmd(cli.cmd_ppt_source, {"source": {"title": title, "markdown": md, "with_images": False}})
        r = [e for e in evs if e.get("type") == "result"][0]
        self.assertFalse(r.get("derived"))
        self.assertEqual(r.get("markdown"), md, "真源应逐字取回")
        rerender = markdown_to_pptx(title, r["markdown"], with_images=False)  # 用取回的真源重渲
        a = layout_from_pptx_bytes(original)
        b = layout_from_pptx_bytes(rerender)
        self.assertEqual(len(a.get("pages") or []), len(b.get("pages") or []), "重渲页数应与原件完全一致")
        self.assertEqual(_manifest_texts(a), _manifest_texts(b), "重渲逐页文字应与原件完全一致")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_source_sidecar_empty_falls_back_to_reverse_derive(self):
        """旁车缺失 / markdown 为空 → 不短路，回落「从 .pptx 反读」的诚实兜底（derived=True）。老 PPT 零回归。"""
        md = "## 概览\n- 一\n- 二\n"
        data = markdown_to_pptx("老片子", md, with_images=False)
        b64 = base64.b64encode(data).decode("ascii")
        evs = _run_cmd(cli.cmd_ppt_source, {"source": {"markdown": "   "}, "pptx_b64": b64, "name": "老片子"})
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1, "空旁车应回落反读、仍给出可编辑源")
        self.assertTrue(res[0].get("derived"), "空旁车应回落反读、derived=True")


def _manifest_texts(mani: dict) -> str:
    """把版面清单里所有文本 run 拼成一大串（供「预览内容 = 真实大纲内容」断言）。"""
    buf = []
    for pg in mani.get("pages", []):
        for it in pg.get("shapes", []):
            for para in it.get("paras", []):
                for r in para.get("runs", []):
                    buf.append(r.get("t") or "")
    return "".join(buf)


def _manifest_run_fonts(mani: dict) -> list:
    """把版面清单里所有文本 run 的字体名收集成列表（供「字体被如实反读」断言；未带字体的 run 会是 None）。"""
    out = []
    for pg in mani.get("pages", []):
        for it in pg.get("shapes", []):
            for para in it.get("paras", []):
                for r in para.get("runs", []):
                    out.append(r.get("font"))
    return out


def _first_table(mani: dict):
    """取版面清单里的第一张表格元素（供「表格样式被如实反读」断言）；没有则 None。"""
    for pg in mani.get("pages", []):
        for it in pg.get("shapes", []):
            if it.get("kind") == "table":
                return it
    return None


def _page_image_blobs(pg: dict) -> list:
    """把一页版面清单里所有图片元素解码回**原始字节**（供「背景分毫不变 / 绝不掉图 / 未串图」断言）。"""
    out = []
    for it in pg.get("shapes", []):
        if it.get("kind") == "image":
            data = it.get("data") or ""
            if data.startswith("data:") and "," in data:
                try:
                    out.append(base64.b64decode(data.split(",", 1)[1]))
                except Exception:  # noqa: BLE001
                    pass
    return out


def _solid_png(w: int = 32, h: int = 18, rgb=(80, 120, 200)) -> bytes:
    """stdlib 造一张纯色 PNG（免 Pillow）：供「复用背景 / 直读背景」用例做**可辨识**的背景图夹具。
    尺寸 32×18＝16:9 与页面同比、贴满不裁切；不同颜色 → 不同字节，便于断言「背景分毫不变 / 未串图」。"""
    import zlib
    import struct as _st

    def _chunk(typ: bytes, data: bytes) -> bytes:
        c = typ + data
        return _st.pack(">I", len(data)) + c + _st.pack(">I", zlib.crc32(c) & 0xFFFFFFFF)

    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = _st.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)  # 8-bit RGB（color type 2）
    row = b"\x00" + bytes(rgb) * w  # 每行前置一个 filter 字节 0（None 滤波）
    raw = row * h
    return sig + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", zlib.compress(raw)) + _chunk(b"IEND", b"")


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配带背景的 .pptx 再直读/复用")
class TestPptEditReuseBackgrounds(unittest.TestCase):
    """「PPT 在线编辑·在成品基础上改」两条铁律（用户明令：编辑时要和原成品**一模一样、含背景图**；且**不依赖 LibreOffice**、
    云端/无装环境同样成立）：
      · 首屏**直读**真成品 → 版面清单**逐页带满幅背景图**（与原 PPT 分毫不差）、逐页角色对齐；
      · 编辑后重渲**复用**原成品整套背景（背景**分毫不变**、不再花钱生图），文字随编辑更新、绝不掉图。
    夹具用 reuse_images 把 stdlib 造的可辨识纯色图当背景贴进成品（绕开 generate_all、全程离线、免 Pillow）。"""

    COVER = _solid_png(rgb=(20, 40, 80))     # 深蓝·封面/目录/结尾共用背景
    RED = _solid_png(rgb=(200, 40, 40))      # 「市场概览」页背景
    GREEN = _solid_png(rgb=(40, 160, 60))    # 「竞争格局」页背景
    MD = (
        "# 季度汇报\n副标题：所见即所得\n\n"
        "## 市场概览\n- 规模持续扩大\n- 增速全国领先\n\n"
        "## 竞争格局\n- 头部集中\n- 差异化机会\n\n"
        "## 下一步计划\n- 聚焦重点行业\n"
    )

    def _fixture(self) -> bytes:
        """造一份**带背景图**的成品 .pptx：封面/「市场概览」/「竞争格局」各贴一张可辨识纯色背景（复用路径·不生图）。"""
        return markdown_to_pptx(
            "季度汇报", self.MD, with_images=True,
            reuse_images={"cover": self.COVER, "illus": {"市场概览": self.RED, "竞争格局": self.GREEN}},
        )

    def test_reuse_images_paints_backgrounds(self):
        """① reuse_images 真把背景贴上去：成品每页都有一张**满幅**背景图片（复用背景绝不掉图）。"""
        from pptx import Presentation
        from pptx.enum.shapes import MSO_SHAPE_TYPE
        prs = Presentation(io.BytesIO(self._fixture()))
        W, H = int(prs.slide_width), int(prs.slide_height)
        for i, sl in enumerate(prs.slides):
            full = [
                sh for sh in sl.shapes
                if sh.shape_type == MSO_SHAPE_TYPE.PICTURE
                and abs(int(sh.left)) <= W * 0.02 and abs(int(sh.top)) <= H * 0.02
                and int(sh.width) >= W * 0.94 and int(sh.height) >= H * 0.94
            ]
            self.assertTrue(full, f"第 {i} 页应有一张满幅背景图片（复用背景绝不掉图）")

    def test_extract_backgrounds_roundtrip_exact(self):
        """② extract_pptx_backgrounds 按「封面 + 页标题」反读原背景，且**字节分毫不变**（用户：背景纹丝不动）。"""
        bg = extract_pptx_backgrounds(self._fixture())
        self.assertEqual(bg.get("cover"), self.COVER, "封面背景应原样反读回来（分毫不变）")
        self.assertEqual(bg.get("illus", {}).get("市场概览"), self.RED, "「市场概览」背景应按标题原样反读")
        self.assertEqual(bg.get("illus", {}).get("竞争格局"), self.GREEN, "「竞争格局」背景应按标题原样反读")

    def test_direct_read_returns_backgrounds_and_roles(self):
        """③ 首屏直读：cmd_ppt_render(direct) 直接反读真成品 → 版面清单**带原背景图** + 角色对齐（不重渲、不漂移、不掉背景）。"""
        fixture = self._fixture()
        from pptx import Presentation
        n_slides = len(Presentation(io.BytesIO(fixture)).slides)
        evs = _run_cmd(cli.cmd_ppt_render, {
            "base_pptx_b64": base64.b64encode(fixture).decode("ascii"), "direct": True,
        })
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1, "直读应回一条 result 版面清单")
        self.assertFalse(any(e.get("type") == "file" for e in evs), "预览是清单、不产文件")
        lay, roles = res[0]["layout"], res[0]["roles"]
        self.assertEqual(len(lay["pages"]), n_slides, "直读页数应与真成品逐页一致（原样反读·不重渲不漂移）")
        # 背景**分毫不差**：封面页带原封面图；全篇能反读到原「市场概览」红图与「竞争格局」绿图
        self.assertIn(self.COVER, _page_image_blobs(lay["pages"][0]), "封面页应带原封面背景图（与原 PPT 分毫不差）")
        all_blobs = [b for pg in lay["pages"] for b in _page_image_blobs(pg)]
        self.assertIn(self.RED, all_blobs, "「市场概览」页应带其原背景红图")
        self.assertIn(self.GREEN, all_blobs, "「竞争格局」页应带其原背景绿图")
        # 逐页角色对齐：封面在首、结尾在尾、内容页序号自增且落在源页内
        self.assertEqual(len(roles), len(lay["pages"]), "roles 与版面清单逐页一一对齐")
        self.assertEqual(roles[0]["role"], "cover", "第一张永远是封面")
        self.assertEqual(roles[-1]["role"], "closing", "最后一张永远是结尾页")
        content = [r for r in roles if r["role"] == "content"]
        self.assertTrue(content, "应有内容页角色")
        secs = [r["section"] for r in content]
        self.assertEqual(secs, sorted(secs), "源节序号应按放映顺序单调不减")
        self.assertEqual(secs[0], 0, "首个内容页对应第 0 源节")

    def test_edit_rerender_reuses_backgrounds(self):
        """④ 编辑后重渲：带 base 但非 direct → **复用**原背景（红/绿分毫不变）、文字随编辑更新、每页都仍有背景（绝不掉图/绝不换图）。"""
        fixture = self._fixture()
        edited = [
            {"title": "市场概览", "bullets": [{"text": "规模持续扩大·已改动验证", "level": 0}]},
            {"title": "竞争格局", "bullets": [{"text": "头部集中", "level": 0}]},
            {"title": "下一步计划", "bullets": [{"text": "聚焦重点行业", "level": 0}]},
        ]
        evs = _run_cmd(cli.cmd_ppt_render, {
            "title": "季度汇报", "pages": edited,
            "base_pptx_b64": base64.b64encode(fixture).decode("ascii"),
        })
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1, "编辑重渲应回一条 result 版面清单")
        lay = res[0]["layout"]
        self.assertIn("已改动验证", _manifest_texts(lay), "编辑后的文字应体现在预览里（证明确实重渲、非直读）")
        all_blobs = [b for pg in lay["pages"] for b in _page_image_blobs(pg)]
        self.assertIn(self.RED, all_blobs, "「市场概览」重渲后仍是其**原**背景红图（背景分毫不变、绝不悄悄换图）")
        self.assertIn(self.GREEN, all_blobs, "「竞争格局」重渲后仍是其**原**背景绿图")
        img_pages = sum(1 for pg in lay["pages"] if _page_image_blobs(pg))
        self.assertGreaterEqual(img_pages, 3, "复用背景重渲后各页仍有背景图（绝不出现纯灰底空白页）")

    def test_edit_export_reuses_backgrounds(self):
        """⑦ 导出（cmd_ppt_edit·正式出成品）带 base → 导出的真 .pptx **复用**原背景（红/绿分毫不变）、文字随编辑更新——
        彻底消除「预览有背景、下载到手却换了图/没图」的所见≠所得（用户：编辑＝在成品上改，导出＝所见＝原成品背景）。
        关键鉴别：即便请求 with_images，有 base 也**复用**原背景、绝不重新生图（无此修复时导出这份将丢背景 → 红/绿缺失 → 本例先红）。"""
        fixture = self._fixture()
        edited = [
            {"title": "市场概览", "bullets": [{"text": "规模持续扩大·导出验证", "level": 0}]},
            {"title": "竞争格局", "bullets": [{"text": "头部集中", "level": 0}]},
            {"title": "下一步计划", "bullets": [{"text": "聚焦重点行业", "level": 0}]},
        ]
        evs = _run_cmd(cli.cmd_ppt_edit, {
            "title": "季度汇报", "pages": edited, "with_images": True,  # 即便请求配图，有 base 也复用原背景、绝不重新生图
            "base_pptx_b64": base64.b64encode(fixture).decode("ascii"),
        })
        files = [e for e in evs if e.get("type") == "file" and e.get("b64")]
        self.assertEqual(len(files), 1, "导出应产出一份 .pptx 文件（绝不产空壳）")
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        lay = layout_from_pptx_bytes(base64.b64decode(files[0]["b64"]))
        self.assertIn("导出验证", _manifest_texts(lay), "导出的成品应体现编辑后的文字（确实按编辑重渲）")
        all_blobs = [b for pg in lay["pages"] for b in _page_image_blobs(pg)]
        self.assertIn(self.RED, all_blobs, "导出的成品「市场概览」仍是其**原**背景红图（导出＝所见·背景分毫不变·不重新生图）")
        self.assertIn(self.GREEN, all_blobs, "导出的成品「竞争格局」仍是其**原**背景绿图")

    def _regen_bg(self, *, regen_titles=None, regen_cover=False):
        """夹具：在「复用整套背景」基础上，只重绘指定页——用可辨识的金黄图当"新生成"的背景（把 _generate 打桩成离线返回），
        产出成品 .pptx 后反读回每页背景字节。返回 (FRESH, all_blobs)。全程离线、不联网、不花钱、确定性。"""
        from owlagent_engine import ppt_assets
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        FRESH = _solid_png(rgb=(240, 200, 20))  # 金黄·"重新设计"出的新背景（与复用的封面深蓝/红/绿都不同，便于鉴别）
        ppt_assets.set_context({"baseURL": "http://stub", "model": "stub"})  # 让 available()＝True（配了生图模型）
        _orig = ppt_assets._generate
        ppt_assets._generate = lambda *a, **k: FRESH  # 打桩：任何一次生图都返回同一张可辨识的新图
        try:
            data = markdown_to_pptx(
                "季度汇报", self.MD, with_images=True,
                reuse_images={"cover": self.COVER, "illus": {"市场概览": self.RED, "竞争格局": self.GREEN}},
                regen_titles=regen_titles, regen_cover=regen_cover,
            )
        finally:
            ppt_assets._generate = _orig
            ppt_assets.set_context(None)  # 复位模块态：不污染同进程后续用例
        lay = layout_from_pptx_bytes(data)
        return FRESH, [b for pg in lay["pages"] for b in _page_image_blobs(pg)]

    def test_regen_one_content_page_only(self):
        """⑧「重绘这一页背景」（内容页）：只把指定那一页换成新生成的背景，**其余整套分毫不动**（不重生、不掉图、不串图）。
        关键鉴别：被重绘页的旧背景（红）必须消失、换成新图（金黄）；没点的「竞争格局」（绿）与封面（深蓝）必须原样都在。
        无此能力（regen_titles 未被识别/未生效）时：红仍在、金黄不出现 → 本例先红。"""
        FRESH, blobs = self._regen_bg(regen_titles={"市场概览"})
        self.assertIn(FRESH, blobs, "被重绘的「市场概览」页应换成新生成的背景（金黄）")
        self.assertNotIn(self.RED, blobs, "被重绘页的旧背景（红）应被替换掉、不再出现（真重绘、非叠加）")
        self.assertIn(self.GREEN, blobs, "没点的「竞争格局」背景（绿）应分毫不动、仍在")
        self.assertIn(self.COVER, blobs, "没点的封面背景（深蓝）应分毫不动、仍在")

    def test_regen_cover_only(self):
        """⑨「重绘这一页背景」（封面/目录/结尾这类共用封面背景的页）：只把封面背景换成新生成的一张，
        每个内容页自己的配图（红/绿）分毫不动。关键鉴别：旧封面（深蓝）应被换掉、新图（金黄）出现，红/绿仍原样在。"""
        FRESH, blobs = self._regen_bg(regen_cover=True)
        self.assertIn(FRESH, blobs, "封面/目录/结尾应换成新生成的背景（金黄）")
        self.assertNotIn(self.COVER, blobs, "旧封面背景（深蓝）应被替换掉、不再出现")
        self.assertIn(self.RED, blobs, "内容页「市场概览」自己的配图（红）分毫不动、仍在")
        self.assertIn(self.GREEN, blobs, "内容页「竞争格局」自己的配图（绿）分毫不动、仍在")

    def test_regen_zero_regression_when_not_requested(self):
        """⑩ 不点「重绘」＝逐字节零回归：regen 都不给时，整套背景仍是复用的原图（红/绿/封面都在、绝无新图混入）。"""
        FRESH, blobs = self._regen_bg()  # 既不 regen_titles 也不 regen_cover
        self.assertNotIn(FRESH, blobs, "没请求重绘时绝不混入任何新生成的图（零回归）")
        self.assertIn(self.RED, blobs, "「市场概览」仍是复用的原红图")
        self.assertIn(self.GREEN, blobs, "「竞争格局」仍是复用的原绿图")
        self.assertIn(self.COVER, blobs, "封面仍是复用的原深蓝图")

    def test_cmd_edit_regen_one_page_end_to_end(self):
        """⑪ 端到端（cmd_ppt_edit·正式导出）：带 base + regen_titles=["市场概览"] → 导出的真 .pptx 里，
        「市场概览」换成新生成背景（金黄），「竞争格局」仍是原绿、封面仍是原深蓝——证明后端下发的 regen_titles
        一路穿到 markdown_to_pptx 并只重绘那一页。用 imageGen 打桩让 available()＝True、_generate 离线返回可辨识图。"""
        from owlagent_engine import ppt_assets
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        fixture = self._fixture()
        edited = [
            {"title": "市场概览", "bullets": [{"text": "规模持续扩大·重绘验证", "level": 0}]},
            {"title": "竞争格局", "bullets": [{"text": "头部集中", "level": 0}]},
            {"title": "下一步计划", "bullets": [{"text": "聚焦重点行业", "level": 0}]},
        ]
        FRESH = _solid_png(rgb=(240, 200, 20))
        _orig = ppt_assets._generate
        ppt_assets._generate = lambda *a, **k: FRESH
        try:
            evs = _run_cmd(cli.cmd_ppt_edit, {
                "title": "季度汇报", "pages": edited, "with_images": True,
                "base_pptx_b64": base64.b64encode(fixture).decode("ascii"),
                "imageGen": {"baseURL": "http://stub", "model": "stub"},  # 让引擎侧 available()＝True（配了生图模型）
                "regen_titles": ["市场概览"],
            })
        finally:
            ppt_assets._generate = _orig
            ppt_assets.set_context(None)
        files = [e for e in evs if e.get("type") == "file" and e.get("b64")]
        self.assertEqual(len(files), 1, "导出应产出一份 .pptx 文件")
        lay = layout_from_pptx_bytes(base64.b64decode(files[0]["b64"]))
        self.assertIn("重绘验证", _manifest_texts(lay), "导出成品应体现编辑后的文字")
        blobs = [b for pg in lay["pages"] for b in _page_image_blobs(pg)]
        self.assertIn(FRESH, blobs, "「市场概览」应换成新生成背景（金黄）")
        self.assertNotIn(self.RED, blobs, "「市场概览」旧背景（红）应被替换掉")
        self.assertIn(self.GREEN, blobs, "「竞争格局」仍是原绿图（没点·分毫不动）")
        self.assertIn(self.COVER, blobs, "封面仍是原深蓝图（没点·分毫不动）")

    def test_no_base_is_zero_regression(self):
        """⑤ 无 base ＝逐字节零回归：仍走原纯排版预览，**绝不**混入任何 base 背景（红/绿/封面都不该出现）。"""
        evs = _run_cmd(cli.cmd_ppt_render, {"title": "季度汇报", "markdown": self.MD})
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1)
        all_blobs = [b for pg in res[0]["layout"]["pages"] for b in _page_image_blobs(pg)]
        for name, blob in (("封面", self.COVER), ("红", self.RED), ("绿", self.GREEN)):
            self.assertNotIn(blob, all_blobs, f"无 base 的纯排版预览绝不应混入 base 的{name}背景（零回归）")

    def test_infer_roles_1to1_with_source_pages(self):
        """⑥ infer_preview_roles 推断的内容页序号，与 cmd_ppt_source 反读出的可编辑源页 **1:1 对齐**——
        点第 k 张内容缩略图就编到第 k 页源内容（直读预览时缩略图↔源页绝不错位）。"""
        fixture = self._fixture()
        b64 = base64.b64encode(fixture).decode("ascii")
        # 可编辑源页（前端 pages.value 的来源）
        src = [e for e in _run_cmd(cli.cmd_ppt_source, {"pptx_b64": b64}) if e.get("type") == "result"][0]
        src_pages = src.get("pages") or []
        roles = infer_preview_roles(fixture)
        content = [r for r in roles if r["role"] == "content"]
        self.assertEqual(len(content), len(src_pages), "内容页角色数应与可编辑源页数 1:1")
        self.assertEqual([r["section"] for r in content], list(range(len(src_pages))), "内容页序号应 0..N-1 顺序对齐源页")

    def test_large_background_is_downscaled_for_preview(self):
        """⑦ 直读大成品**瘦身**：成品里 1600px+ 的整幅背景大图，直读进版面清单时被缩到预览分辨率（最长边≤上限）且体积大降——
        根治用户真机「一直卡在正在生成预览」（原本直读把几十张全分辨率背景整幅塞进清单 → ~69MB JSON →
        后端单行缓冲退化 + 前端一次性解码几十张大图 → 卡死）；等比缩放**不改 crop**、几何分毫不差。
        缺 Pillow 则跳过（此瘦身以 Pillow 为前提、缺库时原图原样返回·零回归；小图不动的零回归已由 ③④⑦ 守着）。"""
        try:
            from PIL import Image
        except Exception:  # noqa: BLE001
            self.skipTest("需要 Pillow 才能生成/校验大图瘦身")
        from owlagent_engine.pptlayout import layout_from_pptx_bytes, _PREVIEW_IMG_MAXDIM
        # 造一张 1600×1000 的**噪声**大图（压不塌）当封面背景：全分辨率 PNG 很大，直读若不瘦身版面清单必爆。
        big_im = Image.effect_noise((1600, 1000), 96).convert("RGB")
        _b = io.BytesIO(); big_im.save(_b, format="PNG"); big = _b.getvalue()
        self.assertGreater(len(big), 300_000, "前置：造出的全分辨率大图应确实很大（否则测不出瘦身）")
        fixture = markdown_to_pptx(
            "季度汇报", self.MD, with_images=True, reuse_images={"cover": big, "illus": {}},
        )
        lay = layout_from_pptx_bytes(fixture)
        imgs = [it for pg in lay["pages"] for it in pg.get("shapes", []) if it.get("kind") == "image"]
        self.assertTrue(imgs, "封面直读应带背景图（复用背景绝不掉图）")
        cover = imgs[0]
        self.assertIn("crop", cover, "瘦身后仍带 crop（等比缩放不改裁切、几何分毫不差）")
        raw = base64.b64decode((cover.get("data") or "").split(",", 1)[1])
        self.assertLess(len(raw), len(big), "直读时大背景应被重压得更小（根治几十 MB 版面清单卡死）")
        w, h = Image.open(io.BytesIO(raw)).size
        self.assertLessEqual(max(w, h), _PREVIEW_IMG_MAXDIM, "背景最长边应被缩到预览上限之内（不再整幅全分辨率）")


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配成品 .pptx 再抹记号/重渲")
class TestPptStamplessOldDeckBecomesEditable(unittest.TestCase):
    """「盖章功能上线前导出的老 / 外部 PPT，也要能点着改，且预览与原件分毫不差」（用户 2026-07-10：不只是封面，是
    **所有** PPT 页面点了都没反应、Ctrl+F5 强刷也不行；而且「好几处和原来的 PPT 不一样」）。病根其实是两条并发：
      ①反读只给 owl 记号（owl:title/owl:bullet:{k}…）盖 src——老成品字节里根本没记号 → 每个框都无 src → 点了没反应；
      ②旧的兜底是「老 PPT 无记号 + 带大纲 → 复用背景重渲成引擎模板版」把记号盖上——这重渲出来的是**另一份**、
        版式/结构与原件不同 → 这才是「好几处和原来的不一样」的根。
    根治（§5g 从根上治·用户 2026-07-10）：pptlayout._text_handle 给**每一个文字框**都盖稳定身份——引擎 PPT 用 owl 记号、
    外部/老 PPT 退回 'shape:{shape_id}'。于是首屏「直读真成品」本身就每个字都能点着改（shape:{id} 句柄），
    `_layout_has_editable_src` 认它可编辑 → **不再重渲**、原件原样回前端（版式/背景/文字分毫不差），改动按 shape_id
    写回**这一个**框（ppt-write）。带 owl 记号的新 PPT 依旧逐字节直读、零回归。"""

    COVER = _solid_png(rgb=(20, 40, 80))     # 深蓝·封面/目录/结尾共用
    RED = _solid_png(rgb=(200, 40, 40))      # 「市场概览」页背景
    GREEN = _solid_png(rgb=(40, 160, 60))    # 「竞争格局」页背景
    MD = (
        "# 季度汇报\n副标题：所见即所得\n\n"
        "## 市场概览\n- 规模持续扩大\n- 增速全国领先\n\n"
        "## 竞争格局\n- 头部集中\n- 差异化机会\n\n"
        "## 下一步计划\n- 聚焦重点行业\n"
    )
    PAGES = [
        {"title": "市场概览", "bullets": [{"text": "规模持续扩大", "level": 0}, {"text": "增速全国领先", "level": 0}]},
        {"title": "竞争格局", "bullets": [{"text": "头部集中", "level": 0}, {"text": "差异化机会", "level": 0}]},
        {"title": "下一步计划", "bullets": [{"text": "聚焦重点行业", "level": 0}]},
    ]

    def _stamped_fixture(self) -> bytes:
        """新片子：走正常渲染，天然带出身记号（owl:…）；含背景图（复用路径·不生图·全程离线）。"""
        return markdown_to_pptx(
            "季度汇报", self.MD, with_images=True,
            reuse_images={"cover": self.COVER, "illus": {"市场概览": self.RED, "竞争格局": self.GREEN}},
        )

    @staticmethod
    def _strip_owl_names(data: bytes) -> bytes:
        """把成品 .pptx 里所有 shape 的 owl: 出身记号名抹成普通名——精确模拟「盖章功能上线前」导出的老 PPT（记号根本不存在）。"""
        from pptx import Presentation
        from pptx.oxml.ns import qn
        prs = Presentation(io.BytesIO(data))
        for sl in prs.slides:
            for sh in sl.shapes:
                for cnvpr in sh._element.iter(qn("p:cNvPr")):
                    if (cnvpr.get("name") or "").startswith("owl:"):
                        cnvpr.set("name", "TextBox")  # 抹成普通名：反读 _src_of 认不出、当没盖（复现死版面）
        buf = io.BytesIO()
        prs.save(buf)
        return buf.getvalue()

    def _has_src(self, layout: dict) -> bool:
        return cli._layout_has_editable_src(layout)

    def test_stamped_deck_actually_carries_src(self):
        """前置对照：正常渲染的新片子直读**本就带**可编辑记号（否则本组没有基准）。"""
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        self.assertTrue(self._has_src(layout_from_pptx_bytes(self._stamped_fixture())), "新片子直读应带可编辑 src（对照基准）")

    def test_stripped_old_deck_now_directly_editable(self):
        """★根治：抹掉 owl 记号的老 / 外部片子，直读时**每个文字框仍拿到 'shape:{id}' 稳定句柄**——不再是「点了没反应」
        的死版面，而是每个字都能在预览上直接点着改（按 id 写回真 pptx），且**无需重渲**（原件原样、分毫不差）。
        无此根治时（只认 owl 记号）：抹掉记号后无任何 src → 本例先红。"""
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        old = self._strip_owl_names(self._stamped_fixture())
        lay = layout_from_pptx_bytes(old)
        self.assertTrue(self._has_src(lay), "抹掉 owl 记号的老片子直读应仍带可编辑句柄（shape:{id}·点哪改哪）")
        # 每个有文字的框都必须带 shape:{纯数字} 句柄（外部/老 PPT 全体可编辑·一个都不落下）
        seen_shape = 0
        for pg in lay.get("pages", []):
            for it in pg.get("shapes", []):
                if it.get("kind") == "text" and it.get("paras"):
                    src = it.get("src")
                    self.assertIsInstance(src, str, "每个文字框都应带句柄 src")
                    self.assertTrue(src.startswith("shape:") and src[6:].isdigit(),
                                    "抹掉 owl 记号后，文字框句柄应退回 'shape:{id}'，实得：%r" % (src,))
                    seen_shape += 1
        self.assertGreater(seen_shape, 0, "老片子应至少有若干带 shape:{id} 句柄的文字框")

    def test_old_deck_first_screen_becomes_editable(self):
        """★核心修复：老 / 外部片子首屏（direct + 带大纲）→ 引擎**直读原件本身**回前端（不再重渲成引擎模板版·这正是
        「好几处和原来的不一样」的根），版面清单**每个文字框都带 shape:{id} 句柄**（用户点哪个字就能在哪儿改），
        背景仍是原成品那套（红/绿分毫不动·绝不掉图·因为就是原件），正文内容也不丢。
        无此修复时：老片子无 owl 记号 → `_layout_has_editable_src` 为假 → 落到重渲、换成另一份 → 本例先红。"""
        from pptx import Presentation
        old = self._strip_owl_names(self._stamped_fixture())
        n_slides = len(Presentation(io.BytesIO(old)).slides)
        evs = _run_cmd(cli.cmd_ppt_render, {
            "title": "季度汇报", "pages": self.PAGES, "direct": True,
            "base_pptx_b64": base64.b64encode(old).decode("ascii"),
        })
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1, "老片子首屏应回一条 result 版面清单")
        lay = res[0]["layout"]
        self.assertEqual(len(lay["pages"]), n_slides, "老片子首屏应**直读原件**（页数与真成品逐页一致·不重渲不漂移）")
        self.assertTrue(self._has_src(lay), "老片子首屏直读应带 shape:{id} 句柄（点哪改哪·不再点了没反应）")
        all_blobs = [b for pg in lay["pages"] for b in _page_image_blobs(pg)]
        self.assertIn(self.RED, all_blobs, "老片子首屏直读「市场概览」仍是其**原**背景红图（就是原件·分毫不动·绝不掉图）")
        self.assertIn(self.GREEN, all_blobs, "老片子首屏直读「竞争格局」仍是其**原**背景绿图")
        self.assertIn("规模持续扩大", _manifest_texts(lay), "首屏直读正文要点仍在（内容不丢）")

    def test_stamped_deck_first_screen_stays_direct_zero_regression(self):
        """零回归：带记号的新片子首屏（direct + 带大纲）**保持逐字节直读**——不绕重渲、版面页数与真成品逐页一致，
        且天然带可编辑记号（新片子本就能点着改，绝不因这次修复而多绕一圈重渲/漂移/掉背景）。"""
        from pptx import Presentation
        stamped = self._stamped_fixture()
        n_slides = len(Presentation(io.BytesIO(stamped)).slides)
        evs = _run_cmd(cli.cmd_ppt_render, {
            "title": "季度汇报", "pages": self.PAGES, "direct": True,
            "base_pptx_b64": base64.b64encode(stamped).decode("ascii"),
        })
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1)
        lay = res[0]["layout"]
        self.assertEqual(len(lay["pages"]), n_slides, "新片子首屏应逐字节直读（页数与真成品逐页一致·不重渲不漂移）")
        self.assertTrue(self._has_src(lay), "新片子首屏直读天然带可编辑记号")

    def test_stampless_deck_without_outline_stays_direct(self):
        """边界零回归：老片子但这次**没带大纲**（direct + 无 pages/markdown）→ 无从重渲，仍原样直读那份成品，
        绝不误报错、绝不吞背景（宁可维持现状也不制造新故障）；能否编辑取决于成品本身有无记号。"""
        from pptx import Presentation
        old = self._strip_owl_names(self._stamped_fixture())
        n_slides = len(Presentation(io.BytesIO(old)).slides)
        evs = _run_cmd(cli.cmd_ppt_render, {
            "direct": True, "base_pptx_b64": base64.b64encode(old).decode("ascii"),
        })
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1, "无大纲的老片子首屏应仍回一条 result（直读原成品·绝不报错）")
        self.assertFalse(any(e.get("type") == "error" for e in evs), "无大纲不该触发错误")
        self.assertEqual(len(res[0]["layout"]["pages"]), n_slides, "无大纲→原样直读，页数与真成品一致（不重渲）")


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配带背景的 .pptx 再反读/重绘")
class TestPptRedrawNoBleedSameTitle(unittest.TestCase):
    """「背景重绘只动被选这一页、绝不连累同标题的另一页」（用户 2026-07-09 亲遇：重绘第 6 页背景，同标题的第 7 页也跟着变了）。
    病根：整套背景**按页标题归键**（extract_pptx_backgrounds 的 illus / illus_for / 旧的按标题重绘）——同标题的两页
    从出生就共享同一张背景，按标题重绘一页、俩都换。根治：背景改按**内容页位置**逐页留底（illus_seq）、重绘按**内容节序号**
    （regen_indices）只换被选那个位次——同标题两页各占一号、互不牵连，且**持久**（日后再反读仍按位置各读各的、不再被合并）。
    夹具：两页同标题「市场机遇」（内容各异）+ 一页「执行路径」，全程离线（打桩 _generate 返回可辨识金黄图·不联网不花钱）。"""

    COVER = _solid_png(rgb=(20, 40, 80))     # 深蓝·封面/目录/结尾共用
    SHARED = _solid_png(rgb=(200, 40, 40))   # 两页「市场机遇」出生时共享的同一张背景（红）——这正是病根起点
    EXEC = _solid_png(rgb=(40, 160, 60))     # 「执行路径」自己的背景（绿）
    MD = (
        "# 年度战略\n副标题：同标题不串背景\n\n"
        "## 市场机遇\n- 政策利好持续释放\n- 需求快速扩张\n\n"
        "## 市场机遇\n- 区域下沉空间大\n- 服务升级带动溢价\n\n"
        "## 执行路径\n- 三年三步走\n"
    )
    # 两页同标题无法靠标题区分——改用各自独有的要点词把它们精确认出来
    M1, M2, M3 = "政策利好持续释放", "区域下沉空间大", "三年三步走"

    def _fixture(self) -> bytes:
        """造一份成品：两页同标题「市场机遇」共享红背景、「执行路径」绿背景（按标题复用·同标题必共享一张·用户病根的起点）。"""
        return markdown_to_pptx(
            "年度战略", self.MD, with_images=True,
            reuse_images={"cover": self.COVER, "illus": {"市场机遇": self.SHARED, "执行路径": self.EXEC}},
        )

    @staticmethod
    def _slide_bgs_by_marker(pptx_bytes, markers):
        """按每页正文里的**判别词**定位到具体幻灯片，取其满幅背景字节。返回 {marker: bg_bytes|None}。"""
        from pptx import Presentation
        from owlagent_engine.pptxgen import _full_bleed_blob
        prs = Presentation(io.BytesIO(pptx_bytes))
        W, H = int(prs.slide_width), int(prs.slide_height)
        found: dict = {}
        for sl in prs.slides:
            txt = "".join((sh.text_frame.text or "") for sh in sl.shapes if sh.has_text_frame)
            for mk in markers:
                if mk in txt:
                    found[mk] = _full_bleed_blob(sl.shapes, W, H)
        return found

    def _render_redraw(self, *, regen_indices=None, regen_titles=None):
        """在「复用整套背景」基础上按节序号/标题重绘，打桩 _generate 离线返回金黄新图；返回 (FRESH, {marker: bg})。"""
        from owlagent_engine import ppt_assets
        FRESH = _solid_png(rgb=(240, 200, 20))
        ppt_assets.set_context({"baseURL": "http://stub", "model": "stub"})  # 让 available()＝True
        _orig = ppt_assets._generate
        ppt_assets._generate = lambda *a, **k: FRESH
        try:
            bg = extract_pptx_backgrounds(self._fixture())
            data = markdown_to_pptx(
                "年度战略", self.MD, with_images=True, reuse_images=bg,
                regen_indices=regen_indices, regen_titles=regen_titles,
            )
        finally:
            ppt_assets._generate = _orig
            ppt_assets.set_context(None)
        return FRESH, self._slide_bgs_by_marker(data, (self.M1, self.M2, self.M3))

    def test_extract_illus_seq_positional(self):
        """基座：extract_pptx_backgrounds 逐**内容页位置**留底——两页同标题也各占一格（不再被合并成一张）。
        无此能力（还按标题归键）时：没有 illus_seq / 长度不足 → 本例先红。"""
        bg = extract_pptx_backgrounds(self._fixture())
        seq = bg.get("illus_seq")
        self.assertIsInstance(seq, list, "应给出逐内容页背景序列 illus_seq")
        self.assertEqual(len(seq), 3, "两页市场机遇 + 一页执行路径 = 3 个内容页各占一格（同标题不合并）")
        self.assertEqual(seq[0], self.SHARED, "第 1 个内容页（市场机遇#1）留底其背景")
        self.assertEqual(seq[1], self.SHARED, "第 2 个内容页（市场机遇#2）也各自留底（出生与#1同图、但独立成格）")
        self.assertEqual(seq[2], self.EXEC, "第 3 个内容页（执行路径）留底其绿背景")

    def test_redraw_index_no_bleed_to_same_title(self):
        """【核心·用户原病】按**节序号**重绘第 0 个内容页（市场机遇#1）：只它换新图，同标题的市场机遇#2 分毫不动。
        无此能力（regen_indices 未识别 / 仍按标题重绘）时：#2 也会跟着变 → 本例先红。"""
        FRESH, bgs = self._render_redraw(regen_indices=[0])
        self.assertEqual(bgs.get(self.M1), FRESH, "被点的市场机遇#1 应换成新生成背景（金黄）")
        self.assertEqual(bgs.get(self.M2), self.SHARED, "同标题的市场机遇#2 必须分毫不动、仍是原背景（绝不串页）")
        self.assertEqual(bgs.get(self.M3), self.EXEC, "没点的执行路径分毫不动、仍是原绿")
        self.assertNotEqual(bgs.get(self.M1), bgs.get(self.M2),
                            "重绘后两页同标题的背景必须**不同**（各自独立·这正是用户要的）")

    def test_redraw_second_same_title_page_only(self):
        """对称验证：重绘第 1 个内容页（市场机遇#2）→ 只 #2 换新、#1 不动（证明位次精确、不是碰巧只动第一页）。"""
        FRESH, bgs = self._render_redraw(regen_indices=[1])
        self.assertEqual(bgs.get(self.M2), FRESH, "被点的市场机遇#2 应换成新生成背景（金黄）")
        self.assertEqual(bgs.get(self.M1), self.SHARED, "同标题的市场机遇#1 必须分毫不动")

    def test_no_regen_is_zero_regression(self):
        """不点重绘＝逐字节零回归：整套仍是复用原图（两页市场机遇仍红、执行路径仍绿、绝无新图混入）。"""
        FRESH, bgs = self._render_redraw()
        self.assertNotEqual(bgs.get(self.M1), FRESH, "没请求重绘时绝不混入新图（零回归）")
        self.assertEqual(bgs.get(self.M1), self.SHARED)
        self.assertEqual(bgs.get(self.M2), self.SHARED)
        self.assertEqual(bgs.get(self.M3), self.EXEC)

    def test_cmd_edit_redraw_index_end_to_end(self):
        """端到端（cmd_ppt_edit·正式导出）：带 base + regen_indices=[0] → 导出的真 .pptx 里，市场机遇#1 换新背景（金黄），
        同标题的市场机遇#2 仍是原红——证明后端下发的 regen_indices 一路穿到 markdown_to_pptx 并只重绘那一个位次。"""
        from owlagent_engine import ppt_assets
        fixture = self._fixture()
        edited = [
            {"title": "市场机遇", "bullets": [{"text": self.M1 + "·已改动", "level": 0}, {"text": "需求快速扩张", "level": 0}]},
            {"title": "市场机遇", "bullets": [{"text": self.M2 + "·未改动", "level": 0}, {"text": "服务升级带动溢价", "level": 0}]},
            {"title": "执行路径", "bullets": [{"text": self.M3, "level": 0}]},
        ]
        FRESH = _solid_png(rgb=(240, 200, 20))
        _orig = ppt_assets._generate
        ppt_assets._generate = lambda *a, **k: FRESH
        try:
            evs = _run_cmd(cli.cmd_ppt_edit, {
                "title": "年度战略", "pages": edited, "with_images": True,
                "base_pptx_b64": base64.b64encode(fixture).decode("ascii"),
                "imageGen": {"baseURL": "http://stub", "model": "stub"},  # 让引擎侧 available()＝True
                "regen_indices": [0],
            })
        finally:
            ppt_assets._generate = _orig
            ppt_assets.set_context(None)
        files = [e for e in evs if e.get("type") == "file" and e.get("b64")]
        self.assertEqual(len(files), 1, "导出应产出一份 .pptx 文件")
        data = base64.b64decode(files[0]["b64"])
        bgs = self._slide_bgs_by_marker(data, (self.M1, self.M2, self.M3))
        self.assertEqual(bgs.get(self.M1), FRESH, "市场机遇#1 换成新生成背景（金黄）")
        self.assertEqual(bgs.get(self.M2), self.SHARED, "同标题的市场机遇#2 仍是原红（分毫不动·绝不串）")
        self.assertEqual(bgs.get(self.M3), self.EXEC, "执行路径仍是原绿")

    def test_redraw_durable_across_reopen(self):
        """【持久·不复发】重绘后把成品**再反读、再重存**（模拟用户日后重新打开这份 PPT 继续编辑）：
        两页同标题的背景必须**始终各读各的**、绝不再被合并回一张——这正是「按内容页位置留底」相对
        「按标题归键」的决定性好处。若日后有人图省事把 illus_seq 改回按标题归键，本例立刻变红（挡病根回潮）。"""
        from owlagent_engine import ppt_assets
        FRESH = _solid_png(rgb=(240, 200, 20))
        ppt_assets.set_context({"baseURL": "http://stub", "model": "stub"})  # available()＝True
        _orig = ppt_assets._generate
        ppt_assets._generate = lambda *a, **k: FRESH
        try:
            # 第一手：在原件上按节序号重绘第 0 个内容页（市场机遇#1）→ deck1
            bg0 = extract_pptx_backgrounds(self._fixture())
            deck1 = markdown_to_pptx(
                "年度战略", self.MD, with_images=True, reuse_images=bg0, regen_indices=[0],
            )
        finally:
            ppt_assets._generate = _orig
            ppt_assets.set_context(None)
        bgs1 = self._slide_bgs_by_marker(deck1, (self.M1, self.M2, self.M3))
        self.assertEqual(bgs1.get(self.M1), FRESH, "重绘后 deck1 的市场机遇#1 是新金黄背景")
        self.assertEqual(bgs1.get(self.M2), self.SHARED, "deck1 的市场机遇#2 仍是原红")

        # 第二手：重新反读 deck1（模拟重新打开继续编辑）——仍逐内容页留底，两页同标题各占一格、已各不相同
        bg1 = extract_pptx_backgrounds(deck1)
        seq = bg1.get("illus_seq")
        self.assertIsInstance(seq, list, "重新反读也应给出逐内容页 illus_seq（持久按位置留底）")
        self.assertEqual(len(seq), 3, "仍是 3 个内容页各占一格（重开也绝不合并同标题）")
        self.assertEqual(seq[0], FRESH, "位次0（市场机遇#1）持久留底为新金黄背景")
        self.assertEqual(seq[1], self.SHARED, "位次1（市场机遇#2）持久留底为原红")
        self.assertNotEqual(seq[0], seq[1], "两页同标题在重开后仍**各读各的**、绝不被合并回一张")

        # 第三手：不点任何重绘、按这份留底原样重存 → deck2 仍两页各异（一次纯重开重存不会把它们打回原形）
        deck2 = markdown_to_pptx("年度战略", self.MD, with_images=True, reuse_images=bg1)
        bgs2 = self._slide_bgs_by_marker(deck2, (self.M1, self.M2, self.M3))
        self.assertEqual(bgs2.get(self.M1), FRESH, "重存后市场机遇#1 仍是金黄（持久·不打回原形）")
        self.assertEqual(bgs2.get(self.M2), self.SHARED, "重存后市场机遇#2 仍是原红")
        self.assertNotEqual(bgs2.get(self.M1), bgs2.get(self.M2),
                            "纯重开重存后两页同标题背景**仍不同**——这就是「持久·不复发」")


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配 .pptx 再反读版面")
class TestReverseReadEditablePages1to1(unittest.TestCase):
    """#609 右侧表单"差一页/错位"根治：反读一份**内容较多**的成品 .pptx 时，可编辑源页必须与成品内容幻灯片
    **严格 1:1**——点第 k 张内容缩略图就编到第 k 页源内容，绝不越编越靠前（用户真机：越往后差得越多）。
    病根＝_parse_outline 把「本已是一张幻灯片」的内容按竖卡高度**二次拆页**，致可编辑页数 > 内容幻灯片数；
    coalesce_reparsed_sections 按 section_idx 合并回 1:1 后根治。此夹具的「核心举措详解」6 条长要点必然触发二次拆页
    （改前 cmd_ppt_source 反读页数 > 内容页数 → 本用例先红；合并回 1:1 后转绿）。"""

    # 「核心举措详解」放足量长要点：生成即拆成多页、反读再被二次拆页（触发 #609 的漂移，供红→绿鉴别）。
    MD = (
        "# 方案汇报\n副标题：所见即所得\n\n"
        "## 市场概览\n- 规模持续扩大，全国领先\n- 增速连续三年保持两位数\n\n"
        "## 核心举措详解\n"
        "- 第一项举措：建立统一的品牌资产管理平台，沉淀历史素材与规范，避免每次从零开始重复劳动\n"
        "- 第二项举措：引入智能内容生成能力，围绕不同渠道自动产出符合品牌调性的文案与视觉稿件\n"
        "- 第三项举措：搭建跨部门协同机制，让市场、销售、产品团队共享同一套品牌语言与资料库\n"
        "- 第四项举措：构建数据回流闭环，把投放效果与用户反馈实时汇入决策，持续优化品牌策略\n"
        "- 第五项举措：设立品牌合规审查节点，确保对外每一份材料都经过统一口径与风险把关\n"
        "- 第六项举措：培养内部品牌运营人才，形成可持续的组织能力而非依赖单点外包\n\n"
        "## 下一步计划\n- 聚焦重点行业先行试点\n"
    )

    def _fixture(self) -> bytes:
        return markdown_to_pptx("方案汇报", self.MD, with_images=False)

    def test_source_pages_1to1_with_content_slides_even_when_heavy(self):
        """反读**内容较多**的成品：cmd_ppt_source 的可编辑页数 == infer_preview_roles 的内容页数，且逐页标题对齐
        （改前二次拆页 → 页数偏多 → 本断言先红；合并回 1:1 后转绿）。"""
        fixture = self._fixture()
        # 前置：这份夹具确实**触发了二次拆页**（否则测不出 #609），即"未合并的反读页数 > 内容幻灯片数"。
        outline = extract_pptx_outline(self._write_tmp(fixture))
        md2 = pages_to_markdown(outline.get("pages") or [], subtitle=outline.get("subtitle"))
        reparsed = _parse_outline(outline.get("title") or "方案汇报", md2).get("pages") or []
        roles = infer_preview_roles(fixture)
        content = [r for r in roles if r.get("role") == "content"]
        self.assertGreater(len(reparsed), len(content),
                           "前置：本夹具应确实触发二次拆页（未合并页数 > 内容页数），否则测不出 #609")
        # 正题：cmd_ppt_source 反读出的可编辑源页与内容幻灯片 1:1，且顺序标题一致。
        b64 = base64.b64encode(fixture).decode("ascii")
        src = [e for e in _run_cmd(cli.cmd_ppt_source, {"pptx_b64": b64}) if e.get("type") == "result"][0]
        src_pages = src.get("pages") or []
        self.assertEqual(len(src_pages), len(content),
                         "可编辑源页数必须与内容幻灯片数 1:1（差一页/错位的直接判据）")
        self.assertEqual([r["section"] for r in content], list(range(len(src_pages))),
                         "内容页序号应 0..N-1 顺序对齐源页")
        # 逐张核对：第 k 张内容幻灯片的标题 == 第 k 页可编辑源标题（缩略图↔表单绝不错位）。
        content_slide_titles = [
            (_slide_stats(sl)[0] or "").strip()
            for i, sl in enumerate(__import__("pptx").Presentation(io.BytesIO(fixture)).slides)
            if roles[i].get("role") == "content"
        ]
        src_titles = [(p.get("title") or "").strip() for p in src_pages]
        self.assertEqual(src_titles, content_slide_titles,
                         "第 k 页可编辑源标题应与第 k 张内容幻灯片标题逐一对齐（右侧表单不差一页）")

    def _write_tmp(self, data: bytes) -> str:
        fd, p = tempfile.mkstemp(suffix=".pptx")
        os.close(fd)
        with open(p, "wb") as f:
            f.write(data)
        self.addCleanup(lambda: os.path.exists(p) and os.unlink(p))
        return p


class TestCoalesceReparsedSections(unittest.TestCase):
    """coalesce_reparsed_sections 纯函数：把 _parse_outline 的「同 section_idx 延续页」合并回「每章节一页」
    （#609 的核心动作）——bullets 按序拼接、table/chart 收进列表、无 section_idx 的页各自独立、绝不改写输入。"""

    def test_merges_continuations_by_section_idx(self):
        reparsed = [
            {"title": "A", "bullets": [{"text": "a1", "level": 0}], "section_idx": 1, "section_title": "A"},
            {"title": "B", "bullets": [{"text": "b1", "level": 0}], "section_idx": 2, "section_title": "B"},
            {"title": "B", "bullets": [{"text": "b2", "level": 0}], "section_idx": 2, "section_title": "B"},
            {"title": "B", "bullets": [{"text": "b3", "level": 0}], "section_idx": 2, "section_title": "B"},
            {"title": "C", "bullets": [{"text": "c1", "level": 0}], "section_idx": 3, "section_title": "C"},
        ]
        out = coalesce_reparsed_sections(reparsed)
        self.assertEqual([p["title"] for p in out], ["A", "B", "C"], "同 section_idx 合并回一页、顺序不乱")
        self.assertEqual([t["text"] for t in out[1]["bullets"]], ["b1", "b2", "b3"], "延续页 bullets 按 emit 顺序拼接、绝不丢")

    def test_collects_tables_and_charts_into_lists(self):
        reparsed = [
            {"title": "数据", "bullets": [], "table": [["表头"], ["行1"]], "section_idx": 1, "section_title": "数据"},
            {"title": "数据", "bullets": [], "chart": {"type": "bar", "series": [("x", [1])]}, "section_idx": 1, "section_title": "数据"},
        ]
        out = coalesce_reparsed_sections(reparsed)
        self.assertEqual(len(out), 1, "同一章节的表格页 + 图表页合并回一页")
        self.assertEqual(out[0].get("tables"), [[["表头"], ["行1"]]], "table 收进 tables 列表")
        self.assertEqual(len(out[0].get("charts") or []), 1, "chart 收进 charts 列表")

    def test_pages_without_section_idx_stay_separate(self):
        reparsed = [
            {"title": "甲", "bullets": [{"text": "x", "level": 0}]},
            {"title": "乙", "bullets": [{"text": "y", "level": 0}]},
        ]
        out = coalesce_reparsed_sections(reparsed)
        self.assertEqual([p["title"] for p in out], ["甲", "乙"], "无 section_idx 的页各自独立、绝不误并到一起")

    def test_does_not_mutate_input(self):
        reparsed = [{"title": "A", "bullets": [{"text": "a1", "level": 0}], "section_idx": 1, "section_title": "A"}]
        snapshot = json.loads(json.dumps(reparsed))
        coalesce_reparsed_sections(reparsed)
        self.assertEqual(reparsed, snapshot, "合并只返回新页列表、绝不改写输入（§5g 不引入共享可变态）")


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配 .pptx 再反读版面")
class TestLayoutManifest(unittest.TestCase):
    """pptlayout.layout_from_pptx_bytes：把成品 .pptx 反读成「版面清单」供所见即所得预览——
    钉住：页数对齐、坐标归一在页内、颜色为合法 hex、渐变遮罩连**逐档透明度**一起反读、整份可 JSON 序列化。"""

    def _manifest(self, md, title="演示"):
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        data = markdown_to_pptx(title, md, with_images=False)
        return layout_from_pptx_bytes(data), data

    def test_pages_and_geometry_normalized(self):
        md = ("# OwlAgent 演示\n副标题：所见即所得\n\n"
              "## 核心能力\n- 要点甲：从零搭建\n- 要点乙：稳定可靠\n- 要点丙：快速交付\n小结：一句话收口\n")
        mani, data = self._manifest(md, "OwlAgent 演示")
        self.assertEqual(mani["w"], 12192000, "页宽应为 16:9 的标准 EMU 宽")
        self.assertEqual(mani["h"], 6858000, "页高应为 16:9 的标准 EMU 高")
        # 页数与真 .pptx 一致
        from pptx import Presentation
        prs = Presentation(io.BytesIO(data))
        self.assertEqual(len(mani["pages"]), len(prs.slides), "版面清单页数应与真 .pptx 一致")
        self.assertGreaterEqual(len(mani["pages"]), 3, "封面+要点+结尾至少 3 页")
        W, H = mani["w"], mani["h"]
        for pg in mani["pages"]:
            self.assertIn(pg["bg"]["kind"], ("solid", "gradient", "none"), "背景类型合法")
            self.assertIsInstance(pg["shapes"], list)
            for it in pg["shapes"]:
                for k in ("x", "y", "w", "h"):
                    self.assertIsInstance(it[k], int, "坐标应为 EMU 整数")
                self.assertGreaterEqual(it["w"], 0)
                self.assertGreaterEqual(it["h"], 0)
                # 归一：元素落在页面几何范围内（允许贴边 0..W / 0..H）
                self.assertGreaterEqual(it["x"], -1, "元素不应跑到页左外")
                self.assertLessEqual(it["x"], W, "元素左缘不应超过页宽")
                self.assertLessEqual(it["y"], H, "元素上缘不应超过页高")

    def test_title_and_bullets_present_and_colors_valid(self):
        md = ("# 标题在这\n副标题：副题在这\n\n"
              "## 核心能力\n- 要点甲：从零搭建\n- 要点乙：稳定可靠\n")
        mani, _ = self._manifest(md, "标题在这")
        alltext = _manifest_texts(mani)
        # 预览内容 = 真实大纲内容（改文字→预览就变）
        for kw in ("标题在这", "核心能力", "要点甲", "从零搭建", "稳定可靠"):
            self.assertIn(kw, alltext, f"版面清单里应含大纲文字：{kw}")
        # 颜色合法性：凡有 color/fill 必是 6 位 hex
        import re as _re
        hexpat = _re.compile(r"^[0-9A-F]{6}$")
        for pg in mani["pages"]:
            if pg["bg"]["kind"] == "solid":
                self.assertTrue(hexpat.match(pg["bg"]["color"]), "纯色背景应是 6 位 hex")
            for it in pg["shapes"]:
                if it["kind"] == "shape" and it.get("fill"):
                    self.assertTrue(hexpat.match(it["fill"]), "形状填充色应是 6 位 hex")
                    self.assertIsInstance(it["alpha"], int)
                    self.assertTrue(0 <= it["alpha"] <= 100, "不透明度应在 0~100")
                for para in it.get("paras", []):
                    for r in para["runs"]:
                        if r.get("color"):
                            self.assertTrue(hexpat.match(r["color"]), "文字颜色应是 6 位 hex")
                        if r.get("sz") is not None:
                            self.assertGreater(r["sz"], 0, "字号应为正数（pt）")

    def test_gradient_mask_carries_per_stop_alpha(self):
        """内容页顶部渐隐遮罩（add_fade）是靠**逐档 alpha**定义的透明遮罩——
        版面清单必须连每档透明度一起反读，否则前端会把透明遮罩误画成一整块实色盖住内容（本条钉死该保真度）。"""
        md = ("# 封面\n副标题：探针\n\n"
              "## 要点卡片\n- 要点甲：从零搭建\n- 要点乙：稳定可靠\n小结：收口\n")
        mani, _ = self._manifest(md, "封面")
        found_alpha_ramp = False
        for pg in mani["pages"]:
            for it in pg["shapes"]:
                grad = it.get("grad") if it["kind"] == "shape" else None
                if not grad:
                    continue
                stops = grad.get("stops") or []
                self.assertTrue(stops, "渐变必须带停靠点")
                for s in stops:
                    self.assertIn("alpha", s, "每个渐变停靠点必须带透明度")
                    self.assertTrue(0 <= s["alpha"] <= 100)
                    self.assertTrue(0.0 <= s["pos"] <= 1.0)
                # 至少一个透明遮罩：出现 alpha<100 的停靠点
                if any(s["alpha"] < 100 for s in stops):
                    found_alpha_ramp = True
        self.assertTrue(found_alpha_ramp, "内容页应存在带逐档透明度的渐隐遮罩（且被如实反读）")

    def test_chart_ctype_clean_and_colors_read_back(self):
        """图表保真度第一处根治（Family 1）：直读回来的 ctype 必须是干净类型名（pie/line…、不带枚举括号数字），
        且每系列/每切片的真实颜色都读得回来——前端才能按型分画、照真色上色，与导出分毫不差
        （旧 bug：ctype 是 'PIE (5)' 之类原始枚举串、又无颜色 → 前端不管什么图都当柱状、各自硬编撞色调色板）。"""
        md = (
            "## 构成占比\n"
            "```chart\n"
            "type: pie\n"
            "title: 渠道占比\n"
            "直销=45、渠道=30、代理=25\n"
            "```\n\n"
            "## 增长趋势\n"
            "```chart\n"
            "type: line\n"
            "类别: Q1, Q2, Q3\n"
            "系列甲: 5, 6, 7\n"
            "系列乙: 3, 4, 5\n"
            "```\n"
        )
        mani, _ = self._manifest(md, "图表保真")
        import re as _re
        hexpat = _re.compile(r"^#[0-9A-Fa-f]{6}$")
        charts = [it for pg in mani["pages"] for it in pg["shapes"] if it.get("kind") == "chart"]
        self.assertGreaterEqual(len(charts), 2, "饼图 + 折线两张图都应被反读成 chart 元素")
        seen = {}
        for ch in charts:
            ct = ch.get("ctype", "")
            # 干净类型名：全小写字母/下划线、无空格/括号/数字（旧枚举串形如 'PIE (5)'）
            self.assertRegex(ct, r"^[a-z_]+$", f"ctype 应是干净类型名而非原始枚举串：{ct!r}")
            self.assertIn(ct, ("pie", "doughnut", "line", "bar", "column", "area", "radar", "scatter"),
                          f"ctype 应是前端认得的类型：{ct!r}")
            seen[ct] = ch
            colors = ch.get("colors")
            self.assertTrue(colors and any(colors), f"应读回真实颜色（{ct}）")
            for c in colors:
                if c:
                    self.assertTrue(hexpat.match(c), f"颜色应是 #RRGGBB：{c!r}")
        self.assertIn("pie", seen, "饼图 ctype 应被规整成 'pie'")
        self.assertIn("line", seen, "折线 ctype 应被规整成 'line'")
        # 饼图颜色逐「切片」、与类别一一对应；折线颜色逐「系列」、与系列一一对应
        pie = seen["pie"]
        self.assertEqual(len(pie["colors"]), len(pie["cats"]), "饼图颜色应逐切片、与类别一一对应")
        self.assertGreaterEqual(len(pie["colors"]), 3, "三类别饼图应有三种切片色")
        line = seen["line"]
        self.assertEqual(len(line["colors"]), len(line["series"]), "折线颜色应逐系列、与系列一一对应")
        # 多切片/多系列的颜色应真的不同（证明是逐项读的真色、不是一把刷成同色）
        self.assertGreater(len({c for c in pie["colors"] if c}), 1, "多切片饼图应有多种颜色")
        self.assertGreater(len({c for c in line["colors"] if c}), 1, "双系列折线应有两种颜色")

    def test_chart_legend_read_back(self):
        """图表保真度（图例·Family 与轴标签同族）：成品对**多系列**图在底部出图例
        （pptxgen: chart.has_legend = 系列数>1），反读必须把「有没有图例＋位置」读回来，
        前端才能补一条与导出一致的图例带；**单系列**成品无图例→反读不挂 legend（前端不画·零回归）。
        走真·导出路径（markdown_to_pptx）跑，钉死的就是同事真拿到的那份成品的图例行为。"""
        md = (
            "## 构成占比\n"
            "```chart\n"
            "type: pie\n"
            "title: 渠道占比\n"
            "直销=45、渠道=30、代理=25\n"
            "```\n\n"
            "## 增长趋势\n"
            "```chart\n"
            "type: line\n"
            "类别: Q1, Q2, Q3\n"
            "系列甲: 5, 6, 7\n"
            "系列乙: 3, 4, 5\n"
            "```\n"
        )
        mani, _ = self._manifest(md, "图表图例")
        charts = [it for pg in mani["pages"] for it in pg["shapes"] if it.get("kind") == "chart"]
        by_type = {}
        for ch in charts:
            by_type.setdefault(ch.get("ctype"), ch)
        self.assertIn("line", by_type, "折线（多系列）图应被反读")
        self.assertIn("pie", by_type, "饼图（单系列）应被反读")
        # 多系列成品→有图例：legend 是合法位置短码（默认底部 'b'）
        line = by_type["line"]
        self.assertGreaterEqual(len(line["series"]), 2, "折线应是多系列（>1）")
        self.assertIn(line.get("legend"), ("b", "t", "r", "l", "tr"),
                      f"多系列成品有图例，legend 应为位置短码：{line.get('legend')!r}")
        # 单系列成品→无图例：反读不挂 legend（前端 chartHasLegend 假→不画图例带·零回归）
        pie = by_type["pie"]
        self.assertEqual(len(pie["series"]), 1, "饼图应是单系列")
        self.assertIsNone(pie.get("legend"),
                          "单系列成品无图例，反读不应挂 legend（前端不画·零回归）")

    def test_pie_data_label_color_theme_aware(self):
        """图表保真度（数据标签色·与轴/类别标签同族）：饼图切片上的「类别名＋百分比」标签，成品按主题显式上色
        （深底白字 / 浅底深字），反读必须把这个真实标签色读回来（dlblColor），前端才能照成品色画——
        绝不再写死白字（老 bug：前端把饼图标签写死 #ffffff，浅色主题上「白字压浅色切片」看不见、且与导出不符）。
        走真·导出路径（markdown_to_pptx，同一份成品），深/浅两主题各跑一遍：深主题标签近白、浅主题标签是深字、
        两者必须不同——证明「按主题读回、不写死」。饼图无轴故 catColor 缺席，正靠 dlblColor 把切片标签色补齐。"""
        md = ("## 各区域市场份额\n版式：构成饼图\n"
              "- 华东=38\n- 华南=27\n- 华北=20\n- 西部=15\n")

        def _pie_dlbl(style):
            from owlagent_engine.pptlayout import layout_from_pptx_bytes
            data = markdown_to_pptx("饼图标签色", md, style=style, with_images=False)
            mani = layout_from_pptx_bytes(data)
            for pg in mani["pages"]:
                for it in pg["shapes"]:
                    if it.get("kind") == "chart" and it.get("ctype") in ("pie", "doughnut"):
                        return it.get("dlblColor")
            return None

        import re as _re
        hexpat = _re.compile(r"^#[0-9A-Fa-f]{6}$")
        dark = _pie_dlbl("科技青")   # 深底主题：标题/正文/标签＝纯白
        light = _pie_dlbl("商务蓝")  # 浅底主题：标题＝深navy（173049）
        self.assertIsNotNone(dark, "深色主题饼图应读回数据标签色 dlblColor")
        self.assertIsNotNone(light, "浅色主题饼图应读回数据标签色 dlblColor")
        self.assertRegex(dark, hexpat, "数据标签色应是 #RRGGBB")
        self.assertRegex(light, hexpat, "数据标签色应是 #RRGGBB")
        self.assertEqual(dark.upper(), "#FFFFFF", "深底主题：饼图标签应为白字（与成品一致）")
        self.assertNotEqual(light.upper(), "#FFFFFF",
                            "浅底主题：饼图标签应为深字、绝不是白字（否则白字压浅片看不见、与导出不符）")
        self.assertNotEqual(dark.upper(), light.upper(),
                            "深/浅两主题的饼图标签色必须不同——证明是按主题读回真实色、而非写死白字")

    def test_arc_geom_and_params_read_back(self):
        """圆环/扇环保真度根治（Family 2）：仪表盘的浅底环+进度弧、同心圈层的层层圆环，反读回来必须是
        donut/blockArc 几何**带真实弧参数**——前端才能精确画环，绝不再被拍平成方块
        （旧 bug：DONUT/BLOCK_ARC 都认不出 → 一律当直角矩形 → 仪表盘、圈层全糊成方块）。"""
        md = (
            "# 保真探针\n副标题：圆环与扇环\n\n"
            "## 年度完成率\n"
            "- 华东大区：85%\n"
            "- 华南大区：72%\n"
            "- 华北大区：64%\n\n"
            "## 客户圈层\n"
            "- 核心客户\n"
            "- 活跃用户\n"
            "- 潜在人群\n"
            "- 泛市场\n"
        )
        mani, _ = self._manifest(md, "保真探针")
        shapes = [it for pg in mani["pages"] for it in pg["shapes"] if it.get("kind") == "shape"]
        geoms = {it.get("geom") for it in shapes}
        # ① 两种弧几何都被认出来（没被拍平成 rect）
        self.assertIn("donut", geoms, "仪表盘底环 / 同心圈层应被反读成 donut，而非拍平成方块")
        self.assertIn("blockArc", geoms, "仪表盘进度弧应被反读成 blockArc，而非拍平成方块")
        donuts = [it for it in shapes if it.get("geom") == "donut"]
        arcs = [it for it in shapes if it.get("geom") == "blockArc"]
        # ② 每个圆环都带真实孔径比，且在 (0,1) 开区间（不是实心、也不是全空）
        for d in donuts:
            arc = d.get("arc") or {}
            self.assertIn("hole", arc, "donut 必须带孔径比 arc.hole")
            self.assertTrue(0.0 < arc["hole"] < 1.0, f"孔径比应在 (0,1)：{arc['hole']}")
        # ③ 每个进度弧都带起止角 + 孔径，孔径合法，且角度真实（顺时针从正上方扫过）
        for a in arcs:
            arc = a.get("arc") or {}
            for k in ("start", "end", "hole"):
                self.assertIn(k, arc, f"blockArc 必须带 arc.{k}")
            self.assertTrue(0.0 < arc["hole"] < 1.0, f"扇环孔径应在 (0,1)：{arc['hole']}")
            sweep = arc["end"] - arc["start"]
            self.assertTrue(0.0 < sweep < 360.0, f"扇环扫角应在 (0,360)：{sweep}")
        # ④ 仪表盘三个百分比（85/72/64）应能从进度弧的扫角精确还原（角度往返忠实 = 与成品分毫不差的核心保证）
        #    扫角 = pct/100×360°，故 pct = 扫角/3.6
        recovered = {round((a["arc"]["end"] - a["arc"]["start"]) / 3.6) for a in arcs}
        for pct in (85, 72, 64):
            self.assertIn(pct, recovered, f"进度弧扫角应能还原出完成率 {pct}%（角度往返忠实）")
        # ⑤ 同心圈层的圆环孔径应能还原出层层相接的嵌套（k/(k+1)：0.5、0.667、0.75…增大不重合）
        holes = sorted({round(d["arc"]["hole"], 3) for d in donuts})
        self.assertGreaterEqual(len(holes), 2, "多层圆环应有多种孔径（层层向外、互不重合）")

    def test_polyshape_geom_read_back_not_flattened(self):
        """多边形/箭头几何保真（用户 2026-07-11：对比·痛点对策版式里实时预览把「凹口右向箭头」画成两个正方形框，
        与成品不符）。根治＝反读认得出八角徽标(octagon)与凹口右向箭头(notchedRightArrow)，绝不再拍平成直角矩形(rect)→
        方块。此前 _geom_of 只认 oval/donut/blockArc/round，别的一律 rect → 预览成方块；本测试是那条 bug 的现场。"""
        md = ("## 痛点与对策\n"
              "- 线索分散难管理：统一线索池自动归集，一处可查、责任到人\n"
              "- 跟进全凭记忆易遗漏：系统按节点自动提醒，该跟的一个都不漏\n"
              "- 报价靠人工算得慢：在线配置秒级成单，价目透明不出错\n"
              "- 客户流失看不见：流失预警实时触达，关键节点主动挽回\n")
        mani, _ = self._manifest(md, "销售难题破解")
        shapes = [it for pg in mani["pages"] for it in pg["shapes"] if it.get("kind") == "shape"]
        geoms = [it.get("geom") for it in shapes]
        # ① 凹口右向箭头（痛点→对策的连接箭头）必须被反读成 notchedRightArrow，绝不再是 rect（方块）
        self.assertIn("notchedRightArrow", geoms,
                      "凹口右向箭头应被反读成 notchedRightArrow，而非拍平成方块（正是用户截图里那两个正方形框）")
        # ② 八角警示徽标必须被反读成 octagon，绝不再是 rect（方块）
        self.assertIn("octagon", geoms,
                      "八角警示徽标应被反读成 octagon，而非拍平成方块")
        # ③ 四段成对 → 至少 4 支凹口箭头 + 4 个八角（与成品分毫不差的行数）
        self.assertGreaterEqual(geoms.count("notchedRightArrow"), 4, "四段痛点对策应有 4 支凹口右向箭头")
        self.assertGreaterEqual(geoms.count("octagon"), 4, "四段痛点对策应有 4 个八角徽标")

    def test_manifest_json_serializable(self):
        md = "## 概览\n- 第一点\n- 第二点\n\n## 结论\n- 收口\n"
        mani, _ = self._manifest(md)
        s = json.dumps(mani, ensure_ascii=False)  # 前端要吃：必须能 JSON 序列化
        self.assertGreater(len(s), 100)
        self.assertEqual(json.loads(s)["w"], mani["w"], "JSON 往返后页宽不变")


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配含组合形状的 .pptx 再反读版面")
class TestLayoutManifestGroupRecursion(unittest.TestCase):
    """外部/老 PPT 极常见「组合形状」（图标卡/数字卡/图示常被打成一组）——反读版面清单必须**进组合、递归到叶子**，
    否则整组内容会从预览里消失（既看不见又没法在线编辑）。这条门禁把根治钉死：
      · 组合里的子文字框/子形状一个都不能漏（都要出现在版面清单里）；
      · 每个叶子都带 oid（== 其 shape_id）→ 在线编辑点得中、改得动；
      · 子坐标必须按组的 a:xfrm（off/ext/chOff/chExt）**映射回幻灯片坐标**，缩放组也分毫不差。
    §改一处先摸全链：写回路径 pptwrite._iter_shapes 早已递归进组合，读路径此前是唯一漏网的——本类护住它。
    §零回归：顶层非组合形状恒等映射（自研生成 PPT 天然无组合，逐字节不受影响，由既有 TestLayoutManifest 一族守着）。"""

    def _blank_slide(self):
        from pptx import Presentation
        from pptx.util import Emu
        prs = Presentation()
        prs.slide_width = Emu(12192000)
        prs.slide_height = Emu(6858000)
        slide = prs.slides.add_slide(prs.slide_layouts[6])  # 纯空白版式
        return prs, slide

    @staticmethod
    def _bytes(prs) -> bytes:
        buf = io.BytesIO()
        prs.save(buf)
        return buf.getvalue()

    @staticmethod
    def _find_text_item(mani: dict, needle: str):
        """在版面清单里找到「文字里含 needle」的那个元素（含组合里的叶子）。找不到返回 None。"""
        for pg in mani.get("pages", []):
            for it in pg.get("shapes", []):
                txt = "".join(
                    r.get("t") or ""
                    for para in it.get("paras", [])
                    for r in para.get("runs", [])
                )
                if needle in txt:
                    return it
        return None

    def test_grouped_children_captured_and_editable(self):
        """组合里的子文字框 + 子形状文字，都要被反读进版面清单，且各自带 oid（可在线编辑）。"""
        from pptx.util import Emu
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        prs, slide = self._blank_slide()

        # 顶层对照：一个普通文本框（本就该被捕获）
        top = slide.shapes.add_textbox(Emu(500000), Emu(400000), Emu(4000000), Emu(700000))
        top.text_frame.text = "顶层文本-对照"

        # 一个组合：子文本框 + 子圆角矩形（都带文字）——外部 PPT 里图标卡/数字卡的典型打组方式
        gs = slide.shapes.add_group_shape()
        child_tb = gs.shapes.add_textbox(Emu(6000000), Emu(1200000), Emu(3200000), Emu(700000))
        child_tb.text_frame.text = "组合内文字-易被漏"
        child_sh = gs.shapes.add_shape(1, Emu(6000000), Emu(2100000), Emu(2400000), Emu(900000))  # rect
        child_sh.text_frame.text = "组合内形状文字"
        tb_id = int(child_tb.shape_id)
        sh_id = int(child_sh.shape_id)

        mani = layout_from_pptx_bytes(self._bytes(prs))

        # ① 顶层 + 两个组合叶子，一个都不能漏
        for kw in ("顶层文本-对照", "组合内文字-易被漏", "组合内形状文字"):
            self.assertIsNotNone(self._find_text_item(mani, kw), f"版面清单应捕获到：{kw}（组合内容绝不能漏）")

        # ② 组合叶子各自带 oid（== shape_id）→ 在线编辑可点中、可改写
        it_tb = self._find_text_item(mani, "组合内文字-易被漏")
        it_sh = self._find_text_item(mani, "组合内形状文字")
        self.assertEqual(it_tb.get("oid"), tb_id, "组合内子文本框应带 oid==其 shape_id（可编辑）")
        self.assertEqual(it_sh.get("oid"), sh_id, "组合内子形状应带 oid==其 shape_id（可编辑）")

        # 顶层与组合叶子的 oid 各不相同（shape_id 在整页唯一，前端据此定位到唯一目标）
        it_top = self._find_text_item(mani, "顶层文本-对照")
        oids = {it_top.get("oid"), it_tb.get("oid"), it_sh.get("oid")}
        self.assertEqual(len(oids), 3, "顶层与两个组合叶子应各带互不相同的 oid")

    def test_scaled_group_maps_child_to_slide_coords(self):
        """带真实缩放的组合：子坐标必须按 a:xfrm 精确映射回幻灯片坐标（缩放 0.5 也分毫不差）。"""
        from pptx.util import Emu
        from pptx.oxml.ns import qn
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        prs, slide = self._blank_slide()

        gs = slide.shapes.add_group_shape()
        child = gs.shapes.add_textbox(Emu(2000000), Emu(2000000), Emu(1000000), Emu(1000000))
        child.text_frame.text = "缩放子"
        child_id = int(child.shape_id)

        # 手写组 xfrm 造一个「有真实缩放」的子坐标系（在 add 完子形状之后写，避免被自动重算覆盖）：
        #   off=(1_000_000,1_000_000) ext=(4_000_000,2_000_000)  chOff=(0,0) chExt=(8_000_000,4_000_000)
        #   → sx=sy=0.5, ox=oy=1_000_000  → 子(2_000_000,2_000_000,1_000_000,1_000_000)
        #   → 幻灯片(2_000_000,2_000_000,500_000,500_000)
        grpSpPr = gs._element.find(qn("p:grpSpPr"))
        xfrm = grpSpPr.find(qn("a:xfrm"))
        xfrm.find(qn("a:off")).set("x", "1000000"); xfrm.find(qn("a:off")).set("y", "1000000")
        xfrm.find(qn("a:ext")).set("cx", "4000000"); xfrm.find(qn("a:ext")).set("cy", "2000000")
        xfrm.find(qn("a:chOff")).set("x", "0"); xfrm.find(qn("a:chOff")).set("y", "0")
        xfrm.find(qn("a:chExt")).set("cx", "8000000"); xfrm.find(qn("a:chExt")).set("cy", "4000000")

        mani = layout_from_pptx_bytes(self._bytes(prs))
        it = self._find_text_item(mani, "缩放子")
        self.assertIsNotNone(it, "缩放组合里的子形状仍应被捕获")
        exp = {"x": 2000000, "y": 2000000, "w": 500000, "h": 500000}
        tol = 2  # EMU 取整容差
        for k, v in exp.items():
            self.assertLessEqual(abs(it[k] - v), tol, f"子坐标 {k} 应精确映射回幻灯片坐标：期望≈{v}、实得{it[k]}")
        self.assertEqual(it.get("oid"), child_id, "缩放组合里的子形状同样带 oid（可编辑）")


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能真渲染再反读 provenance 记号")
class TestInlineEditProvenance(unittest.TestCase):
    """「PPT·在线编辑」点哪改哪的**根**（用户 2026-07-10：要像 PowerPoint 那样直接在页面上改字）——
    预览的每个文字框反读回来时得知道「我对应大纲的哪一段」，前端才能点中它就地改、写回大纲。
    第一步给**页标题**与**底部收口小结**打记号（name='owl:title'/'owl:takeaway'→ src='title'/'takeaway'）；
    **第二步（本类新增）给『通用要点页』的每条正文要点打记号**（name='owl:bullet:{k}'→ src='bullet:{k}'，k＝该页第几条
    要点·0基·随内容拆多页仍带绝对序号绝不错位）。覆盖**一整族**中性版式——竖卡 cards / 横排 row / 宫格 grid / 编号 numbers /
    图标行 iconrows：一条普通要点页无论自动判成还是**错开轮换**成这五者之一，每条要点都恒可点改（同一逻辑只留一处·由
    pptxgen._bullet_provenance_name 统一判）。**只盖把整条要点原文逐字放进一个框的框**；拆成「标签＋说明」两块的（带冒号
    的要点在 numbers/iconrows 会拆头/身）、折叠卡「父：子」、图表/数字卡数值——一律不盖（回读拼不回原文·改回哪条含糊）。
    其余语义/结构版式（时间线/漏斗/团队/象限…由关键词触发）留待后续逐版式接入（一律 src 缺省·逐字节零回归）。

    这张门禁离线、确定：真渲一份带标题+要点+小结的 PPT→反读版面清单→断言标题框 src='title'、小结框 src='takeaway'、
    每条要点框 src='bullet:{k}' 且文字对得上；封面大标题（不经 content_header）不打记号。红先行：没接前 src 全缺→失败。"""

    def _manifest(self, md, title="演示"):
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        data = markdown_to_pptx(title, md, with_images=False)
        return layout_from_pptx_bytes(data)

    @staticmethod
    def _txt(it):
        return "".join(r.get("t") or "" for para in it.get("paras", []) for r in para.get("runs", []))

    def _by_src(self, mani, src):
        return [it for pg in mani.get("pages", []) for it in pg.get("shapes", []) if it.get("src") == src]

    def _bullet_map(self, mani):
        """反读版面清单里所有正文要点框：{k(int)→文字}（src='bullet:{k}'）。跨拆页汇总，key＝该页第几条要点·0基。"""
        out = {}
        for pg in mani.get("pages", []):
            for it in pg.get("shapes", []):
                src = it.get("src") or ""
                if isinstance(src, str) and src.startswith("bullet:") and src[7:].isdigit():
                    out[int(src[7:])] = self._txt(it)
        return out

    def test_title_and_takeaway_carry_src(self):
        md = ("# 演示封面\n副标题：副题在此\n\n"
              "## 核心能力\n- 要点甲：从零搭建\n- 要点乙：稳定可靠\n- 要点丙：快速交付\n小结：一句话收口在此\n")
        mani = self._manifest(md, "演示封面")
        # 【核心】页标题框反读出 src='title'，且文字＝页标题（不是封面大标题）
        titles = self._by_src(mani, "title")
        self.assertTrue(titles, "内容页标题框必须带 src='title'（点哪改哪的根；没接 provenance 前这里为空即红）")
        self.assertTrue(any("核心能力" in self._txt(it) for it in titles),
                        "带 src='title' 的框，文字应是页标题『核心能力』")
        # 【核心】底部收口小结框反读出 src='takeaway'，且文字＝小结
        takes = self._by_src(mani, "takeaway")
        self.assertTrue(takes, "底部收口小结框必须带 src='takeaway'")
        self.assertTrue(any("一句话收口在此" in self._txt(it) for it in takes),
                        "带 src='takeaway' 的框，文字应是小结『一句话收口在此』")
        # 【边界】封面大标题不经 content_header、不打记号——src='title' 的文字里绝不含封面标题
        self.assertFalse(any("演示封面" in self._txt(it) for it in titles),
                         "封面大标题不该被当成可就地改的页标题（它不经 content_header、不打 owl:title）")

    def test_cover_title_and_subtitle_carry_src(self):
        # 封面**大标题 / 副标题**也要能「点哪改哪」（用户 2026-07-10 真机：点右侧大预览「没有任何反应」——根因＝在线编辑
        # 默认落在**封面页**，而封面此前一个出身记号都没盖、整页无可编辑框，点上去自然毫无反应）。封面主标题盖
        # owl:cover_title、普通副标题盖 owl:cover_subtitle，回读还原成 src='cover_title'/'cover_subtitle'，前端据此把封面
        # 大标题/副标题做成可点改、写回**整份** PPT 的 title/subtitle（与右侧表单顶部同一字段·同一逻辑只留一处）。
        # 边界：副标题排成「关键词胶囊」(_cover_chips) 时是拆成多块、不装原文全文，一律不盖（沿用 verbatim 铁律·认不回原文就不改）。
        md = ("# 智能获客方案\n副标题：让每一条线索都不被浪费\n\n"
              "## 核心能力\n- 全渠道线索自动归集并实时去重清洗保证数据干净可用\n小结：稳扎稳打\n")
        mani = self._manifest(md, "智能获客方案")
        # 【核心】封面大标题框反读出 src='cover_title'，且文字＝封面大标题
        ct = self._by_src(mani, "cover_title")
        self.assertTrue(ct, "封面大标题框必须带 src='cover_title'（点哪改哪·这是默认落点页；没接 provenance 前这里为空即红）")
        self.assertTrue(any("智能获客方案" in self._txt(it) for it in ct),
                        "带 src='cover_title' 的框，文字应是封面大标题『智能获客方案』")
        # 【核心】封面副标题框反读出 src='cover_subtitle'，且文字＝副标题
        cs = self._by_src(mani, "cover_subtitle")
        self.assertTrue(cs, "封面副标题框必须带 src='cover_subtitle'")
        self.assertTrue(any("让每一条线索都不被浪费" in self._txt(it) for it in cs),
                        "带 src='cover_subtitle' 的框，文字应是副标题『让每一条线索都不被浪费』")

    def test_src_only_known_tokens(self):
        # 文字框的编辑句柄 src 只可能是两类：①owl 语义记号 title/takeaway/cover_title/cover_subtitle/bullet:{纯数字}
        #  （引擎盖·映射到源大纲字段·走「可视化逐页」大纲编辑）；②'shape:{纯数字}'（外部/老 PPT 每个文字框的稳定身份·
        #  走「直接在预览上改·按 id 写回真 pptx」）。绝不冒出别的陌生 src（前端按模式取用：大纲模式只认 owl 记号、
        #  直接编辑模式才认 shape:{id}——数字卡/条形/图表等版式框即便带了 shape:{id}，在大纲模式下也不会被误当大纲字段改坏）。
        md = ("## 只有要点\n- 要点甲\n- 要点乙\n")
        mani = self._manifest(md, "探针")
        for pg in mani.get("pages", []):
            for it in pg.get("shapes", []):
                src = it.get("src")
                if src is not None:
                    ok = src in ("title", "takeaway", "cover_title", "cover_subtitle") or (
                        isinstance(src, str) and src.startswith("bullet:") and src[7:].isdigit()) or (
                        isinstance(src, str) and src.startswith("shape:") and src[6:].isdigit())
                    self.assertTrue(ok, "src 只可能是 owl 记号或 shape:{数字}，冒出别的即错：%r" % (src,))

    def test_every_text_box_carries_oid_for_unified_edit(self):
        # 【统一编辑地基·根治用户「怎么没统一」】不管一份 PPT 有没有源大纲旁车、盖没盖 owl 记号，
        #   它的**每个文字框**都必须带 oid（shape_id）——这样「点任意一处文字直接改·按框分毫不差写回」
        #   才能在所有 PPT 上一个口径。此前 数字卡数字/说明、目录条目、页脚、结语这些不盖 owl 记号的框，
        #   在「可视化」模式下被当只读（前端只认 owl 记号）——正是《OwlAgent 介绍》只能改一半、而《软翼》能全改的病根。
        #   现在每个文字框都带 oid：前端据此让每一处都可点改。红先行：接 oid 前这些框没有 oid → 本例失败。
        md = (
            "# 品牌管理系统介绍\n\n"
            "## 核心成效\n- 客户满意度 96%\n- 交付周期缩短 40%\n- 复购率提升 2.3 倍\n- 服务覆盖 128 个城市\n\n"
            "## 年度完成率\n- 品牌焕新 85%\n- 渠道拓展 72%\n- 数字资产 64%\n\n"
            "## 客户圈层\n- 核心大客户\n- 成长型企业\n- 长尾中小客户\n\n"
            "## 结语\n- 与您一起把品牌做深做透\n"
        )
        mani = self._manifest(md, "品牌管理系统介绍")

        def _has_text(it):
            return bool(self._txt(it).strip())

        text_boxes = [it for pg in mani.get("pages", []) for it in pg.get("shapes", [])
                      if it.get("kind") in ("text", "shape") and _has_text(it)]
        self.assertGreaterEqual(len(text_boxes), 20,
                                "这份含数字卡/目录/结语的 PPT 应有较多文字框（否则本用例前提不成立）")
        # ① 每个带文字的框都带 oid，且是正整数（写回定位的稳定数字身份）
        for it in text_boxes:
            oid = it.get("oid")
            self.assertIsInstance(oid, int, "每个文字框都必须带 oid（shape_id），缺 oid 即无法统一点改：%r" % (self._txt(it)[:20],))
            self.assertGreater(oid, 0, "oid（shape_id）应为正整数")
        # ② oid 在**同一页内唯一**（前端按「页序 + oid」定位写回，页内不唯一就会改错框）
        for pi, pg in enumerate(mani.get("pages", [])):
            oids = [it.get("oid") for it in pg.get("shapes", [])
                    if it.get("kind") in ("text", "shape") and _has_text(it) and it.get("oid") is not None]
            self.assertEqual(len(oids), len(set(oids)), "第 %d 页的 oid 应页内唯一（写回不串框）" % (pi + 1,))
        # ③ 决定性证据：那些**不盖 owl 记号**的框（数字卡/目录/页脚/结语——此前可视化模式下只读）现在也带 oid、即也可统一点改。
        def _is_owl(it):
            s = it.get("src")
            return isinstance(s, str) and (s in ("title", "takeaway", "cover_title", "cover_subtitle")
                                           or (s.startswith("bullet:") and s[7:].isdigit()))
        non_owl_with_oid = [it for it in text_boxes if not _is_owl(it) and isinstance(it.get("oid"), int)]
        self.assertGreaterEqual(len(non_owl_with_oid), 8,
                                "数字卡/目录/结语等非 owl 记号的框现在也都带 oid（这正是《介绍》能像《软翼》全改的关键）")
        # ④ 具体锚点：数字卡里的纯数字（如 96 / 85）这类此前改不了的文字，现在确实带 oid（可点改）
        num_card_boxes = [it for it in non_owl_with_oid
                          if any(tok in self._txt(it) for tok in ("96", "85", "128", "72", "64"))]
        self.assertTrue(num_card_boxes, "数字卡里的数字（如 96/85/128）应作为带 oid 的文字框存在、可点改")

    # 长·无冒号的一级要点：确保走**竖卡(cards)**版式（短要点会走宫格、带冒号会走双栏，都不经 render_cards、不打 bullet 记号）
    _LONG = [
        "第一条要点从零到一搭建整套可复用的获客与交付流程规范体系并确保长期稳定运行",
        "第二条要点以数据驱动持续打磨每一个关键环节让团队高效协同稳步推进不走弯路",
        "第三条要点把复杂业务沉淀为标准化模块可快速复制到新场景显著降低边际成本",
        "第四条要点围绕客户真实需求打造端到端体验闭环把口碑与复购一并做扎实做透",
        "第五条要点建立清晰的度量与复盘机制让每一次投入都能看见回报并持续优化",
        "第六条要点培养一支能打硬仗的队伍把方法论沉淀成组织能力而非个人英雄主义",
        "第七条要点用自动化把重复劳动交给机器把人的时间释放到更有创造力的地方去",
        "第八条要点保持对行业趋势的敏感在关键窗口果断投入抢占先机而不是随波逐流",
    ]

    def test_bullets_carry_indexed_src(self):
        # 【核心·第二步】竖卡页的每条正文要点框反读出 src='bullet:{k}'（k＝第几条·0基），且文字＝该条要点。
        md = "## 核心能力\n" + "".join("- %s\n" % t for t in self._LONG[:3]) + "小结：一句话把它收口在这里\n"
        mani = self._manifest(md, "要点探针")
        bm = self._bullet_map(mani)
        self.assertEqual(set(bm), {0, 1, 2},
                         "3 条竖卡要点应反读出 bullet:0 / bullet:1 / bullet:2（没接 provenance 前这里为空即红）")
        for k in (0, 1, 2):
            self.assertIn(self._LONG[k][:12], bm[k],
                          "bullet:%d 的框，文字应是第 %d 条要点本身" % (k, k))
        # 标题/小结仍各就各位，绝不被 bullet 记号挤掉
        self.assertTrue(any("核心能力" in self._txt(it) for it in self._by_src(mani, "title")))
        self.assertTrue(any("一句话把它收口" in self._txt(it) for it in self._by_src(mani, "takeaway")))

    def test_bullet_src_absolute_across_split(self):
        # 【核心·防错位】一页要点多到被自动拆成多张幻灯片时，每条仍带**绝对序号**（bullet:0..bullet:7），
        #   绝不因为落到第 2 张就从 0 重编——否则页内改第 7 条会误改成第 1 条（静默改错，最危险）。
        md = "## 核心能力\n" + "".join("- %s\n" % t for t in self._LONG)  # 8 条长要点 → 必被拆页
        mani = self._manifest(md, "拆页探针")
        self.assertGreaterEqual(len(mani.get("pages", [])), 2, "8 条长要点应至少拆成 2 张（否则本用例前提不成立）")
        bm = self._bullet_map(mani)
        self.assertEqual(set(bm), set(range(8)),
                         "拆页后 8 条要点应齐带 bullet:0..bullet:7 的绝对序号，一条不丢一条不错位")
        for k in range(8):
            self.assertIn(self._LONG[k][:10], bm[k], "bullet:%d 文字应对得上第 %d 条要点（绝对序号不错位）" % (k, k))

    def test_bullets_tagged_across_neutral_layouts(self):
        # 【核心·全族覆盖】一条普通要点页错开轮换到哪个中性版式，每条要点都得可点改——逐一**显式点版式**验证：
        #   竖卡 cards / 横排 row / 宫格 grid / 编号 numbers / 图标行 iconrows 五者，无冒号整条要点一律带 bullet:{k}。
        for lay in ("cards_right", "row", "grid", "numbers", "iconrows"):
            md = "## 核心能力\n版式：%s\n" % lay + "".join("- %s\n" % t for t in self._LONG[:3])
            mani = self._manifest(md, "全族探针")
            bm = self._bullet_map(mani)
            self.assertEqual(set(bm), {0, 1, 2},
                             "版式 %s 的 3 条整条要点都应带 bullet:0/1/2（通用要点页任一版式都能点改）" % lay)
            for k in (0, 1, 2):
                self.assertIn(self._LONG[k][:10], bm[k],
                              "版式 %s 的 bullet:%d 文字应对得上第 %d 条要点" % (lay, k, k))

    def test_label_split_bullet_not_tagged(self):
        # 【诚实边界】带冒号的「标签：说明」要点，在 numbers/iconrows 会被拆成"标题行＋说明行"两块——
        #   回读拼不回原冒号原文，**绝不打记号**（打了页内一改就把冒号丢了、写回把这条改坏）。宁可这条走右侧表单改。
        for lay in ("numbers", "iconrows"):
            md = ("## 核心能力\n版式：%s\n"
                  "- 获客：搭建私域流量池并持续裂变增长\n"
                  "- 交付：标准化交付流程与明确的验收标准\n"
                  "- 复盘：每周关键指标复盘并快速迭代打法\n") % lay
            mani = self._manifest(md, "冒号探针")
            bm = self._bullet_map(mani)
            self.assertEqual(bm, {}, "版式 %s 里『标签：说明』要点被拆两块，绝不打 bullet 记号（回读拼不回原文）" % lay)

    def test_folded_subbullet_card_not_tagged(self):
        # 折叠卡（一级要点并入了它的二级子要点、文字＝「父…子…」）**不打 bullet 记号**——改回哪一条含糊，
        #   只让干净单条可点改；而它后面的独立要点仍按**绝对序号**正确带记号（折叠不该把后续序号带偏）。
        md = ("## 核心能力\n"
              "- " + self._LONG[0] + "\n"
              "  - 这条二级子要点会被并进上面那条一级要点里去\n"
              "- " + self._LONG[1] + "\n"
              "- " + self._LONG[2] + "\n")
        mani = self._manifest(md, "折叠探针")
        bm = self._bullet_map(mani)
        # 父(_src=0)折叠→不打；子(_src=1)被并走→不成卡；独立两条 _src=2、3 正常带记号
        self.assertNotIn(0, bm, "折叠了子要点的父卡不该带 bullet 记号（文字是父子合并、改回哪条含糊）")
        self.assertNotIn(1, bm, "被并进父卡的二级子要点不独立成卡、更不该带记号")
        self.assertEqual(set(bm), {2, 3}, "折叠后只应剩两条独立要点带 bullet:2 / bullet:3（绝对序号不被折叠带偏）")
        self.assertIn(self._LONG[1][:10], bm[2], "bullet:2 应是第 3 条（_src=2）那条独立要点")
        self.assertIn(self._LONG[2][:10], bm[3], "bullet:3 应是第 4 条（_src=3）那条独立要点")

    # —— 语义/结构版式族（支柱/主次/双栏/象限/阶梯/组织树/箭头链/蜂巢/清单/证言/荣誉/漏斗/问答）第三步接入 ——
    # 这些版式**同一个框**在「无冒号整条」时装要点原文、在「标签：说明」时只装拆出的一截（标签**或**说明）。第三步：
    # 只把「装了整条原文」的那个框也打上 bullet 记号（走 pptxgen._verbatim_name 自校验——即将进框的字与要点原文一字不差
    # 才盖），让页内直接改这一族版式也点哪改哪；装「半截」的框绝不盖（改这框就把半截当整条写回、悄悄吃掉另一半，
    # 最危险的静默改错）。下面两张门禁：①整条原文一律带记号且回读一字不差；②拆两截的一律不带记号（阶梯例外：它把
    # 「标签：说明」原样重拼成整条，回读与原文一字不差、故仍带记号仍可页内直改）。
    _PLAIN4 = [
        "搭建可复用的获客与交付流程并保障长期稳定运行不掉链子",
        "以数据驱动持续打磨每个关键环节让团队高效协同推进",
        "把复杂业务沉淀为标准模块快速复制到新场景显著降本",
        "围绕客户真实需求打造端到端体验闭环做透口碑与复购",
    ]
    _LABELED4 = [
        "获客渠道：搭建私域流量池并持续裂变增长获取新客",
        "交付标准：标准化交付流程与明确清晰的验收标准",
        "复盘机制：每周关键指标复盘并快速迭代打法策略",
        "组织能力：把方法论沉淀为可长期传承的组织级能力",
    ]
    _QS3 = [
        "如何在有限预算内快速搭建稳定高效的私域获客体系？",
        "怎样让交付质量与验收标准在团队内保持长期一致？",
        "该用哪些关键指标衡量每一次投入真正带来的回报？",
    ]
    _QA3 = [
        "如何快速获客？搭建私域流量池并持续裂变增长即可",
        "怎样保证交付质量？用标准化流程与明确的验收标准",
        "如何衡量投入回报？盯紧关键指标每周复盘并迭代",
    ]

    def _bm_for(self, hint, bullets):
        """强制某版式 + 一串要点 → 反读该页所有正文要点框的 {k→文字}（同 _bullet_map）。逐版式验证页内直改能否点中。"""
        md = "## 核心能力\n版式：%s\n" % hint + "".join("- %s\n" % t for t in bullets)
        return self._bullet_map(self._manifest(md, "语义探针"))

    def test_semantic_layouts_verbatim_bullets_tagged(self):
        # 【核心·第三步】语义/结构版式把**整条要点原文**逐字放进一个框时，每条要点都带 bullet:{k} 且回读一字不差——
        #   逐一显式点版式验证：支柱/主次/双栏/象限/阶梯/组织树/箭头链/蜂巢/清单/证言/荣誉/漏斗（无冒号整条）＋问答（纯问句）。
        cases = [
            ("pillars", self._PLAIN4[:3]), ("spotlight", self._PLAIN4[:3]),
            ("twocol", self._PLAIN4[:3]), ("quadrant", self._PLAIN4[:4]),
            ("staircase", self._PLAIN4[:3]), ("orgtree", self._PLAIN4[:3]),
            ("chain", self._PLAIN4[:3]), ("hexagon", self._PLAIN4[:3]),
            ("checklist", self._PLAIN4[:3]), ("testimonial", self._PLAIN4[:3]),
            ("awards", self._PLAIN4[:3]), ("funnel", self._PLAIN4[:3]),
            ("faq", self._QS3),
        ]
        for hint, bullets in cases:
            bm = self._bm_for(hint, bullets)
            self.assertEqual(set(bm), set(range(len(bullets))),
                             "版式 %s 的 %d 条整条要点都应带 bullet:0..（页内任一语义版式都能点改）" % (hint, len(bullets)))
            for k in range(len(bullets)):
                self.assertEqual(bm[k], bullets[k],
                                 "版式 %s 的 bullet:%d 反读文字必须＝整条要点原文·一字不差（页内改＝改这一条·绝不截半）"
                                 % (hint, k))

    def test_semantic_layouts_label_split_not_mis_tagged(self):
        # 【诚实边界】同一族版式遇到会被**拆两截**的要点（「标签：说明」/「原话 —— 署名」/「问？答」），装半截的框绝不盖记号——
        #   否则页内一改就把另一半悄悄吃掉（最危险的静默改错）。宁可这条走右侧表单改。逐一显式点版式验证 bm 为空。
        colon_layouts = ["pillars", "spotlight", "twocol", "quadrant", "orgtree",
                         "chain", "hexagon", "checklist", "awards", "funnel"]
        for lay in colon_layouts:
            bullets = self._LABELED4[:4] if lay == "quadrant" else self._LABELED4[:3]
            bm = self._bm_for(lay, bullets)
            self.assertEqual(bm, {}, "版式 %s：『标签：说明』被拆两块，装半截的框绝不盖 bullet 记号（回读拼不回原文）" % lay)
        # 证言墙：按结尾「—— 署名」拆"原话/署名"，装半截原话的框不盖
        bm_t = self._bm_for("testimonial", [q + " —— 张经理" for q in self._PLAIN4[:3]])
        self.assertEqual(bm_t, {}, "证言墙拆出署名后，装半截原话的框绝不盖 bullet 记号")
        # 问答：按「问？答」拆"问题/解答"，装半截问题的框不盖
        bm_f = self._bm_for("faq", self._QA3)
        self.assertEqual(bm_f, {}, "问答拆出解答后，装半截问题的框绝不盖 bullet 记号")
        # 【例外·阶梯】阶梯台阶把「标签：说明」按原样重拼成整条 → 回读与原文一字不差，故仍盖记号、仍可页内直改（不是拆半）
        bm_s = self._bm_for("staircase", self._LABELED4[:3])
        self.assertEqual(set(bm_s), {0, 1, 2}, "阶梯把冒号要点原样重拼成整条，应带 bullet:0/1/2")
        for k in range(3):
            self.assertEqual(bm_s[k], self._LABELED4[k],
                             "阶梯 bullet:%d 反读应＝原冒号要点整条·一字不差（重拼＝原文·非拆半）" % k)


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能真渲染再反读字体")
class TestReverseReadFontFaithful(unittest.TestCase):
    """反读保真·字体（用户 2026-07-09：「除了排版，字体也没统一」）——成品整份用微软雅黑 Light（或品牌字体），
    但「PPT·在线编辑」预览此前把所有文字写死成 Microsoft YaHei(常规粗细)，看着比成品粗、品牌字体也整个丢了。
    这里钉死：反读必须如实带出①每个 run 的真实字体名 ②每页整份默认字体（供表格/图表标签等无 run 字体处也统一），
    前端据此渲染，预览才与成品一模一样。"""

    def _manifest(self, md, title="演示", **kw):
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        data = markdown_to_pptx(title, md, with_images=False, **kw)
        return layout_from_pptx_bytes(data)

    def test_default_font_reverse_read_as_light(self):
        md = ("# 字体探针\n副标题：所见即所得\n\n"
              "## 核心能力\n- 要点甲：从零搭建\n- 要点乙：稳定可靠\n小结：一句话收口\n")
        mani = self._manifest(md, "字体探针")
        fonts = [f for f in _manifest_run_fonts(mani) if f]
        self.assertTrue(fonts, "反读应至少带出一个 run 的真实字体名（不能全空、否则预览无从统一字体）")
        self.assertIn("Noto Sans SC Light", fonts,
                      "成品默认字体＝思源黑体 Light（Noto Sans SC Light），反读的 run 字体里必须能看到它（否则预览字体与成品不一致）")
        for pg in mani["pages"]:
            self.assertEqual(pg.get("font"), "Noto Sans SC Light",
                             "每页应带整份默认字体＝思源黑体 Light（表格/图表标签据此统一到成品字体）")

    def test_brand_font_reverse_read(self):
        md = ("# 品牌字体探针\n副标题：品牌\n\n"
              "## 品牌主张\n- 一点\n- 两点\n")
        brand = "站酷高端黑"  # 明显区别于默认的品牌中文字体令牌（本机未必装，但字体名必须被如实反读带出）
        mani = self._manifest(md, "品牌字体探针", brand_font_zh=brand)
        fonts = [f for f in _manifest_run_fonts(mani) if f]
        self.assertIn(brand, fonts,
                      "配了品牌中文字体时，反读的 run 字体里必须是品牌字体名（预览才用品牌字体、不再丢成默认雅黑）")
        for pg in mani["pages"]:
            self.assertEqual(pg.get("font"), brand, "每页整份默认字体应＝品牌字体")

    def test_manifest_with_font_still_json_serializable(self):
        md = "## 概览\n- 第一点\n- 第二点\n\n## 结论\n- 收口\n"
        mani = self._manifest(md)
        s = json.dumps(mani, ensure_ascii=False)  # 新增 font 字段后仍须能 JSON 序列化给前端
        self.assertIn("font", json.loads(s), "版面清单顶层应带整份默认字体 font")


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能真渲染再反读")
class TestReverseReadTableStyleFaithful(unittest.TestCase):
    """反读保真·表格样式（用户：预览要和成品**一模一样**）——成品原生表格里：①字号随列数自适应（≤4 列＝14pt），
    ②全列居中（含首列，表头与正文同口径；用户 2026-07-13：第一列也要居中），③表头文字纯白加粗、正文文字＝主题正文色。
    但「PPT·在线编辑」预览此前把每个单元格写死成 12pt / 表头居中正文左对齐 / 一律纯白——字比成品小、
    对齐也不对，浅色主题下白字还会糊在浅底上看不见。本类钉死：反读必须如实带出每个单元格的字号 / 对齐 / 颜色 / 粗细，
    前端据此渲染，表格才与成品一模一样。"""

    def _table(self, md, title="表格探针", **kw):
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        data = markdown_to_pptx(title, md, with_images=False, **kw)
        mani = layout_from_pptx_bytes(data)
        return _first_table(mani), mani

    MD3 = (
        "## 能力对比\n\n"
        "| 现状 | 具体表现 | 真正缺口 |\n"
        "| --- | --- | --- |\n"
        "| 分散 | 各讲各的 | 缺统一定位 |\n"
        "| 低效 | 都要临时写 | 缺内容流水线 |\n"
    )

    def test_table_carries_percell_styles(self):
        tb, _ = self._table(self.MD3)
        self.assertIsNotNone(tb, "版面清单里应有一张原生表格")
        styles = tb.get("styles")
        self.assertIsNotNone(styles, "反读的表格必须带每个单元格的样式（字号/对齐/颜色/粗细），否则预览只能写死近似值")
        rows = tb.get("rows") or []
        self.assertEqual(len(styles), len(rows), "样式矩阵行数应与文本矩阵一致")
        for ri, row in enumerate(rows):
            self.assertEqual(len(styles[ri]), len(row), "样式矩阵每行列数应与文本一致")

    def test_table_font_size_follows_column_count(self):
        # 3 列 ≤ 4 → 成品字号＝14pt；预览此前写死 12pt（比成品小），必须反读出真实 14pt。
        tb, _ = self._table(self.MD3)
        styles = tb.get("styles")
        for ri, rs in enumerate(styles):
            for ci, st in enumerate(rs):
                self.assertIsNotNone(st, f"单元格 r{ri}c{ci} 应有样式")
                self.assertEqual(st.get("sz"), 14.0,
                                 f"3 列表格每个单元格字号应＝14pt（成品口径），反读到 {st.get('sz')}")

    def test_table_alignment_all_columns_centered(self):
        # 成品：全列居中（含首列，表头与正文同口径；用户 2026-07-13：第一列也要居中）。
        # 反读必须如实读回每个单元格的真实对齐——render 改成全列居中后，首列也应反读到 center（绝不再是 left）。
        tb, _ = self._table(self.MD3)
        styles = tb.get("styles")
        for ri, rs in enumerate(styles):
            for ci, st in enumerate(rs):
                self.assertEqual(st.get("align"), "center",
                                 f"单元格 r{ri}c{ci} 对齐应＝center（全列居中含首列），反读到 {st.get('align')}")

    def test_table_header_white_bold_body_colored(self):
        # 表头＝纯白加粗；正文＝主题正文色且不加粗（浅色主题下正文是深色，若预览写死白字会看不见）。
        tb, _ = self._table(self.MD3)
        styles = tb.get("styles")
        for ci, st in enumerate(styles[0]):
            self.assertEqual((st.get("color") or "").upper(), "FFFFFF",
                             f"表头 c{ci} 文字应＝纯白 FFFFFF")
            self.assertTrue(st.get("bold"), f"表头 c{ci} 文字应加粗")
        for ri in range(1, len(styles)):
            for ci, st in enumerate(styles[ri]):
                col = (st.get("color") or "")
                self.assertRegex(col, r"^[0-9A-Fa-f]{6}$",
                                 f"正文单元格 r{ri}c{ci} 应带一个合法 6 位十六进制文字色（预览据此渲染、不再写死白字）")
                self.assertFalse(st.get("bold"), f"正文单元格 r{ri}c{ci} 不应加粗")

    def test_table_styles_json_serializable(self):
        tb, mani = self._table(self.MD3)
        s = json.dumps(mani, ensure_ascii=False)  # 新增 styles 后仍须能整份 JSON 序列化给前端
        self.assertIn("styles", s, "序列化后的版面清单里应含表格 styles 字段")

    def test_table_carries_column_widths(self):
        # 成品表格列宽常不等宽（预览若等宽平分会把每格文字都挪位、折行也变）——反读必须带出每列真实宽度占比 cols。
        tb, _ = self._table(self.MD3)
        cols = tb.get("cols")
        self.assertIsNotNone(cols, "反读的表格必须带每列宽度占比 cols，否则预览只能等宽平分、与成品对不上")
        rows = tb.get("rows") or []
        self.assertEqual(len(cols), len(rows[0]), "cols 长度应＝表格列数")
        for c in cols:
            self.assertGreater(c, 0.0, "每列宽度占比应为正")
            self.assertLessEqual(c, 1.0, "每列宽度占比不应超过 1")
        self.assertAlmostEqual(sum(cols), 1.0, places=3,
                               msg="各列宽度占比之和应≈1（归一化），反读到 %r" % (cols,))

    def test_table_column_widths_json_serializable(self):
        _, mani = self._table(self.MD3)
        s = json.dumps(mani, ensure_ascii=False)
        self.assertIn('"cols"', s, "序列化后的版面清单里应含表格 cols（列宽占比）字段")

    def test_table_carries_oid_for_percell_edit(self):
        # 用户「都补上」：表格也要能「点单元格直接改·按格分毫不差写回」。前端按 (页序, oid, row, col) 定位到
        # 这张表的这一格，故反读的表格必须带一个数字身份 oid（＝shape_id、正整数，与文字框 oid 同一套）。
        # 缺 oid → 前端无法把某一格标成可编辑、也无从写回 → 本例失败（接 oid 前 tb.get("oid") 为 None）。
        tb, _ = self._table(self.MD3)
        self.assertIsNotNone(tb, "版面清单里应有一张原生表格")
        oid = tb.get("oid")
        self.assertIsInstance(oid, int, "反读的表格必须带 oid（shape_id），否则单元格无法点改写回：%r" % (tb.get("rows"),))
        self.assertGreater(oid, 0, "表格 oid（shape_id）应为正整数")


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能真渲染再反读")
class TestReverseReadLineSpacingFaithful(unittest.TestCase):
    """反读保真·行距（用户：预览要和成品**一模一样**）——成品每一段都设了「1.25 倍行距」，可预览此前把行高写死成
    1.22（无单位）。**实测**（用真实 PowerPoint 把 1.0/1.25/1.5 三种行距各渲一版量像素）：PowerPoint 的「倍数行距」
    等效 CSS 行高＝倍数 ×1.2（单倍＝1.20、1.25 倍＝1.50、1.5 倍＝1.80，完全线性）。也就是说成品的 1.25 倍行距在浏览器里
    该是 line-height:1.5，而预览写死的 1.22 比它紧了约两成——多行/换行的文字在预览里挤成一团，和成品不一样。
    本类钉死：反读必须如实带出每段的行距倍数，前端据此按 ×1.2 折成 CSS 行高，预览的行距才与成品一致。"""

    def _paras(self, md, title="行距探针", **kw):
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        data = markdown_to_pptx(title, md, with_images=False, **kw)
        mani = layout_from_pptx_bytes(data)
        out = []
        for pg in mani["pages"]:
            for it in pg.get("shapes", []):
                for p in it.get("paras", []):
                    out.append(p)
        return out, mani

    def test_line_spacing_reverse_read_as_1_25(self):
        md = ("## 概览\n- 一条稍长的要点文字，用来占位看反读是否把每段的行距如实带出来\n- 第二条要点\n\n"
              "## 结论\n收口一句话\n")
        paras, _ = self._paras(md)
        self.assertTrue(paras, "反读应至少有若干文本段")
        got = [p.get("ls") for p in paras]
        self.assertTrue(all(g is not None for g in got),
                        "每段都应带出行距倍数 ls（否则预览无从按成品行距渲染、只能写死近似值）")
        self.assertTrue(all(abs(float(g) - 1.25) < 1e-6 for g in got),
                        f"成品每段行距倍数应＝1.25，反读到 {sorted(set(got))}")

    def test_line_spacing_json_serializable(self):
        md = "## 概览\n- 甲\n- 乙\n"
        _, mani = self._paras(md)
        s = json.dumps(mani, ensure_ascii=False)  # 新增 ls 后仍须能整份 JSON 序列化给前端
        self.assertIn('"ls"', s, "序列化后的版面清单里应含段落行距 ls 字段")


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能真渲染再反读")
class TestReverseReadConnectorsAndFreeforms(unittest.TestCase):
    """反读保真·连接线与自由多边形（用户：预览要和原 PPT **一模一样**）：辐射细线 / 循环带箭头连线 / 组织架构母线 /
    时间线轴这类**连接线**，以及漏斗 / 金字塔的**梯形（freeform 多边形）**，此前反读时被整个跟丢（预览里图示"缺了连线、
    没了梯形"）。本类钉死：这些形状必须被如实反读成 line / poly 元素——两端/顶点坐标落在页内、颜色为合法 hex、箭头如实标注。"""

    MD = (
        "# 图示演示\n副标题：连接线与漏斗\n\n"
        "## 增长飞轮\n版式：循环\n- 认知：建立品牌认知\n- 兴趣：激发采购兴趣\n- 转化：促成首单成交\n- 复购：沉淀长期复购\n\n"
        "## 能力中枢\n版式：辐射\n- 数据：统一数据底座\n- 模型：多模型编排\n- 应用：场景化落地\n- 运营：持续迭代\n\n"
        "## 转化漏斗\n版式：漏斗\n- 曝光：100万\n- 点击：20万\n- 留资：5万\n- 成交：1万\n"
    )

    def _manifest(self):
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        data = markdown_to_pptx("图示演示", self.MD, with_images=False)
        return layout_from_pptx_bytes(data)

    def _items(self, mani, kind):
        return [it for pg in mani["pages"] for it in pg["shapes"] if it["kind"] == kind]

    def test_connectors_reverse_read_as_line_elements(self):
        """循环 / 辐射的连接线被反读成 line 元素（两端坐标齐全、落在页内、描边色合法）——此前整条跟丢、图示缺连线。"""
        mani = self._manifest()
        lines = self._items(mani, "line")
        self.assertGreaterEqual(len(lines), 4, "循环+辐射至少应反读出若干条连接线（此前为 0＝整条跟丢）")
        W, H = mani["w"], mani["h"]
        import re as _re
        hexpat = _re.compile(r"^[0-9A-F]{6}$")
        for ln in lines:
            for k in ("x1", "y1", "x2", "y2"):
                self.assertIsInstance(ln[k], int, "连线两端坐标应为 EMU 整数")
            self.assertTrue(ln["x1"] != ln["x2"] or ln["y1"] != ln["y2"], "连线两端不应重合（真是一条线）")
            for xk in ("x1", "x2"):
                self.assertTrue(-1 <= ln[xk] <= W + 1, "连线端点应落在页宽内")
            for yk in ("y1", "y2"):
                self.assertTrue(-1 <= ln[yk] <= H + 1, "连线端点应落在页高内")
            lc = (ln.get("line") or {}).get("color")
            if lc:
                self.assertTrue(hexpat.match(lc), "连线描边色应是 6 位 hex")

    def test_cycle_arrow_flag_carried(self):
        """循环版式的连线带箭头（tailEnd 三角）——反读要如实标 arrow=True，前端才能画出方向。"""
        mani = self._manifest()
        lines = self._items(mani, "line")
        self.assertTrue(any(ln.get("arrow") is True for ln in lines), "循环连线应至少有一条被标为带箭头")

    def test_funnel_trapezoids_reverse_read_as_poly(self):
        """漏斗梯形（freeform）被反读成 poly 多边形（≥3 顶点、落在页内、填充色合法）——此前整个跟丢、漏斗没了梯形。"""
        mani = self._manifest()
        polys = self._items(mani, "poly")
        self.assertGreaterEqual(len(polys), 3, "漏斗至少应反读出 3 个梯形多边形（此前为 0＝整个跟丢）")
        W, H = mani["w"], mani["h"]
        import re as _re
        hexpat = _re.compile(r"^[0-9A-F]{6}$")
        for po in polys:
            pts = po["pts"]
            self.assertGreaterEqual(len(pts), 3, "多边形至少 3 个顶点")
            for pxy in pts:
                px, py = pxy[0], pxy[1]
                self.assertIsInstance(px, int)
                self.assertIsInstance(py, int)
                self.assertTrue(-1 <= px <= W + 1, "多边形顶点应落在页宽内")
                self.assertTrue(-1 <= py <= H + 1, "多边形顶点应落在页高内")
            if po.get("fill"):
                self.assertTrue(hexpat.match(po["fill"]), "多边形填充色应是 6 位 hex")
            self.assertTrue(0 <= po.get("alpha", 100) <= 100, "多边形不透明度应在 0~100")

    def test_manifest_with_lines_polys_json_serializable(self):
        """带 line / poly 的整份清单仍可 JSON 序列化（前端要吃）。"""
        mani = self._manifest()
        s = json.dumps(mani, ensure_ascii=False)
        self.assertGreater(len(s), 100)
        self.assertEqual(json.loads(s)["w"], mani["w"], "JSON 往返后页宽不变")


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能真渲染再反读")
class TestReverseReadTextMarginsAndWrap(unittest.TestCase):
    """反读保真·文本框内边距 + 是否换行（用户 2026-07-09 真机截图：目录两位数编号「01」被挤成上下两行、排版错乱）。
    病根：引擎给目录大编号/徽标数字用 tight（清零内边距）＋窄框（宽≈1.45×字号，两位数刚好一行放下）；而 pptlayout 此前
    从不反读 margins/word_wrap，前端一律套 PowerPoint 默认留白(左右 0.1"＝91440 EMU) → 窄框可用宽度不够 → 「01」被折成
    「0」「1」上下两行。本类钉死：①每个带文字的元素都反读出 margins(EMU 四边整数) + wrap(bool)；②目录 tight 窄框的横向
    内边距忠实反读成 0（而非默认 91440）——两位数才不被挤成两行；③word_wrap=False 的文本框反读为 wrap=False；④普通文本框
    回落 PowerPoint 默认边距（证明没一律清零、零回归）；⑤带 margins/wrap 的整份清单仍可 JSON 序列化。"""

    def _manifest_multi_section(self):
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        # ≥2 节 → 必出「目录页」；目录大编号用 add_text(tight=True) 窄框（清零内边距）——正是本 bug 的现场。
        md = ("# 品牌管理系统\n副标题：所见即所得\n\n"
              "## 系统概览\n- 要点甲：统一底座\n- 要点乙：稳定可靠\n\n"
              "## 核心能力\n- 要点丙：多模型编排\n- 要点丁：场景落地\n\n"
              "## 落地路径\n- 要点戊：先做试点\n- 要点己：再全面铺开\n")
        data = markdown_to_pptx("品牌管理系统", md, with_images=False)
        return layout_from_pptx_bytes(data)

    def _text_items(self, mani):
        """所有带文字的元素（纯文本框 + 含文字的形状）。"""
        return [it for pg in mani["pages"] for it in pg["shapes"] if it.get("paras")]

    def _plain_textbox_manifest(self, *, word_wrap=None, text="示例文本"):
        """直接用 python-pptx 造一页含单个文本框的 .pptx 再反读（隔离验证 margins/wrap 反读，不受版式影响）。
        word_wrap=None → 不写(继承默认换行)、True → 换行、False → 不换行。"""
        from pptx import Presentation
        from pptx.util import Emu
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])  # 空白版式：无占位符，只留我们这只文本框
        tb = slide.shapes.add_textbox(Emu(914400), Emu(914400), Emu(3657600), Emu(914400))
        tf = tb.text_frame
        if word_wrap is not None:
            tf.word_wrap = word_wrap
        tf.text = text
        buf = io.BytesIO()
        prs.save(buf)
        return layout_from_pptx_bytes(buf.getvalue())

    def test_every_text_element_carries_margins_and_wrap(self):
        """① 每个带文字的元素都反读出 margins（EMU 四边整数、不为负）+ wrap（bool）——前端据此设 padding / white-space。"""
        texts = self._text_items(self._manifest_multi_section())
        self.assertGreater(len(texts), 0, "至少应有若干带文字的元素")
        for it in texts:
            m = it.get("margins")
            self.assertIsInstance(m, dict, "带文字的元素必须带 margins")
            for k in ("l", "r", "t", "b"):
                self.assertIn(k, m, f"margins 应含四边键 {k}")
                self.assertIsInstance(m[k], int, "边距应为 EMU 整数")
                self.assertGreaterEqual(m[k], 0, "边距不应为负")
            self.assertIsInstance(it.get("wrap"), bool, "带文字的元素必须带 wrap(bool)")

    def test_toc_tight_number_box_margins_read_as_zero(self):
        """② 目录两位数编号（01/02…）用 tight 窄框（清零内边距）——横向内边距必须忠实反读成 0（而非默认 91440），
        否则套默认 0.1" 留白 → 窄框可用宽度不够 → 两位数被挤成上下两行（本 bug 的病根）。"""
        num_items = []
        for it in self._text_items(self._manifest_multi_section()):
            txt = "".join(r.get("t") or "" for para in it["paras"] for r in para["runs"]).strip()
            if re.fullmatch(r"\d{2}", txt):
                num_items.append(it)
        self.assertGreaterEqual(len(num_items), 2, "目录应有多条两位数编号（01/02…）")
        zeroed = [it for it in num_items if it["margins"]["l"] == 0 and it["margins"]["r"] == 0]
        self.assertGreaterEqual(
            len(zeroed), 2,
            "目录 tight 编号框的横向内边距必须反读为 0（而非 PowerPoint 默认 91440），两位数才不被挤成两行",
        )

    def test_normal_textbox_keeps_powerpoint_default_margins(self):
        """④ 普通（非 tight）文本框回落 PowerPoint 默认边距（左右 91440＝0.1"、上下 45720＝0.05"）——
        证明反读没一律清零、对正常文本框零回归（该框未写 lIns/rIns/tIns/bIns，反读须回落默认值）。"""
        # 注：python-pptx 的 add_textbox 默认写 wrap="none"，故显式设 True 再验「正常换行框 + 默认边距」这一常态。
        texts = self._text_items(self._plain_textbox_manifest(word_wrap=True, text="普通文本框保留默认边距"))
        self.assertTrue(texts, "应反读出该文本框")
        m = texts[0]["margins"]
        self.assertEqual(m["l"], 91440, '默认左边距应为 0.1"＝91440 EMU')
        self.assertEqual(m["r"], 91440, '默认右边距应为 0.1"＝91440 EMU')
        self.assertEqual(m["t"], 45720, '默认上边距应为 0.05"＝45720 EMU')
        self.assertEqual(m["b"], 45720, '默认下边距应为 0.05"＝45720 EMU')
        self.assertIs(texts[0]["wrap"], True, "显式 word_wrap=True 应反读为 wrap=True")

    def test_word_wrap_false_reverse_read_as_no_wrap(self):
        """③ word_wrap=False 的文本框（如徽标数字，绝不换行）反读为 wrap=False；前端据此设 white-space:pre 不折行。
        对照：word_wrap=True 反读为 wrap=True。"""
        off = self._text_items(self._plain_textbox_manifest(word_wrap=False, text="01"))
        self.assertTrue(off, "应反读出 word_wrap=False 的文本框")
        self.assertIs(off[0]["wrap"], False, "word_wrap=False 必须反读为 wrap=False（否则徽标数字会被折行）")
        on = self._text_items(self._plain_textbox_manifest(word_wrap=True, text="换行"))
        self.assertTrue(on, "应反读出 word_wrap=True 的文本框")
        self.assertIs(on[0]["wrap"], True, "word_wrap=True 应反读为 wrap=True")

    def test_manifest_with_margins_wrap_json_serializable(self):
        """⑤ 带 margins / wrap 的整份清单仍可 JSON 序列化（前端要吃），往返后带文字的元素仍带 margins/wrap。"""
        mani = self._manifest_multi_section()
        back = json.loads(json.dumps(mani, ensure_ascii=False))
        self.assertEqual(back["w"], mani["w"], "JSON 往返后页宽不变")
        found = False
        for it in self._text_items(back):
            self.assertIn("margins", it, "JSON 往返后带文字的元素仍带 margins")
            self.assertIn("wrap", it, "JSON 往返后带文字的元素仍带 wrap")
            found = True
        self.assertTrue(found, "应至少有一个带文字的元素带 margins/wrap")


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能真渲染再反读")
class TestCmdPptRender(unittest.TestCase):
    """cmd_ppt_render：与 ppt-edit 同一大纲/同一渲染，输出所见即所得预览版面清单；空内容/坏 JSON 如实报错。"""

    def test_render_emits_layout_same_source(self):
        md = ("# 演示\n副标题：所见即所得\n\n"
              "## 核心能力\n- 要点甲：从零搭建\n- 要点乙：稳定可靠\n")
        evs = _run_cmd(cli.cmd_ppt_render, {"title": "演示", "markdown": md})
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1, "应回一条 result 版面清单")
        self.assertTrue(any(e.get("type") == "done" for e in evs), "应有 done 收尾")
        self.assertFalse(any(e.get("type") == "file" for e in evs), "预览是清单、不产文件")
        lay = res[0]["layout"]
        self.assertEqual(lay["w"], 12192000)
        self.assertGreaterEqual(len(lay["pages"]), 3)
        alltext = _manifest_texts(lay)
        for kw in ("演示", "核心能力", "要点甲", "稳定可靠"):
            self.assertIn(kw, alltext, f"预览清单应含大纲文字：{kw}")
        # 与 ppt-edit **同源**：ppt-render 的清单页数应与 ppt-edit 真导出的 .pptx 页数一致（同一条 markdown_to_pptx）
        ev2 = _run_cmd(cli.cmd_ppt_edit, {"title": "演示", "markdown": md, "with_images": False})
        f2 = [e for e in ev2 if e.get("type") == "file"]
        self.assertEqual(len(f2), 1)
        from pptx import Presentation
        prs = Presentation(io.BytesIO(base64.b64decode(f2[0]["b64"])))
        self.assertEqual(len(lay["pages"]), len(prs.slides), "预览清单页数应与正式导出页数一致（同源）")

    def test_render_from_pages_form(self):
        pages = [
            {"title": "要点页", "bullets": [{"text": "第一点", "level": 0}, {"text": "第二点", "level": 0}]},
        ]
        evs = _run_cmd(cli.cmd_ppt_render, {"title": "表单来源", "pages": pages})
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1, "结构化 pages 也应能预览")
        alltext = _manifest_texts(res[0]["layout"])
        self.assertIn("要点页", alltext)
        self.assertIn("第一点", alltext)

    def test_render_emits_bullet_fmts_for_pages(self):
        """结构化 pages 预览要回一份 bullet_fmts（与**源要点**逐页逐条对齐），供在线编辑把数字卡/对比条只读标记与
        「能否配图标」随手打字实时刷新。每页判定须＝page_bullet_formats（引擎权威·单一真源·复用真正的折叠规则）；
        strong 小标题恒 ''。它按源 pages 对齐（**与拆没拆页无关**），故前端可放心逐条回填、绝不错位。"""
        pages = [
            {"title": "数据页", "bullets": [
                {"text": "营收｜1200万", "level": 0},
                {"text": "液体式=30", "level": 0},
                {"text": "这是一条普通说明要点", "level": 0},
                {"text": "关键小标题", "level": 0, "strong": True},
            ]},
            {"title": "第二页", "bullets": [
                {"text": "毛利率=45", "level": 0},
            ]},
        ]
        evs = _run_cmd(cli.cmd_ppt_render, {"title": "回填", "pages": pages})
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1)
        bf = res[0].get("bullet_fmts")
        self.assertIsInstance(bf, list, "结构化 pages 预览应带 bullet_fmts")
        self.assertEqual(len(bf), len(pages), "bullet_fmts 逐页对齐源 pages（与拆没拆页无关）")
        for pi, pg in enumerate(pages):
            self.assertEqual(bf[pi], page_bullet_formats(pg["bullets"]),
                             "第%d页判定应＝page_bullet_formats（单一真源）" % pi)
        self.assertEqual(bf[0], ["stat", "bar", "", ""], "数字卡·对比条·普通·小标题(恒空)")
        self.assertEqual(bf[1], ["bar"])

    def test_render_markdown_mode_no_bullet_fmts(self):
        """纯 markdown 预览（raw 模式）不带 pages → 不回 bullet_fmts（raw 模式本就不逐条展示标记，前端也不回填）。"""
        evs = _run_cmd(cli.cmd_ppt_render, {"title": "纯大纲", "markdown": "# 纯大纲\n\n## 页\n- 一条\n"})
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1)
        self.assertNotIn("bullet_fmts", res[0], "markdown 模式不回该字段（无源 pages 可对齐）")

    def test_picked_icon_shows_in_preview_and_is_the_one_picked(self):
        """所见即所得·图标必现于预览：用户在「PPT 在线编辑」给要点挑的那枚语义图标，必须真出现在**预览版面清单**里
        （渲成可绘制的 image 元素·带 data URL），而且画出来的就是**他挑的那一枚**——否则用户挑了图标、中间大图却什么都没变
        （违背所见即所得）。

        要害不变量：图标渲染只依赖 `ppt_icons.available()`（装了 PIL 就画），**与 with_images 无关**——预览默认
        with_images=False（不配 AI 背景大图·又快又不花钱），图标照样得画。将来若有人"优化"预览把图片一并跳过，
        就会把用户挑的图标一起弄没——这张门禁立刻变红拦住。

        取「身份差分」做稳断言（引擎对没配图标的要点会**自动配默认图标**·故不能靠有无图标来测）：同一批要点、
        同一版式，分别全配 growth 与全配 shield 两枚**不同**语义图标 → ①两次都得 ≥N 个带 data URL 的 image 元素
        （挑的图标确实渲进了预览）；②两组图片**不相同**（画出来的就是各自挑的那枚·绝非被忽略后套了个固定默认）。
        若图标根本没渲进预览 → ①先红；若挑的图标被忽略、两次都套同一个默认 → ②红。两个方向都钉死。"""
        if not ppt_icons.available():
            self.skipTest("需要 PIL 才能把语义图标渲成 PNG 图片")

        def _preview_icon_images(icon: str) -> list:
            # iconrows＝「每条要点各配一枚图标」的版式：确定性地让挑的图标逐条渲成图片，便于精确核对（with_images 默认 False＝真预览口径）。
            pages = [{"title": "三大支柱", "layout_hint": "iconrows", "bullets": [
                {"text": "第一支柱要点", "icon": icon},
                {"text": "第二支柱要点", "icon": icon},
                {"text": "第三支柱要点", "icon": icon},
            ]}]
            evs = _run_cmd(cli.cmd_ppt_render, {"title": "图标预览", "pages": pages})
            res = [e for e in evs if e.get("type") == "result"]
            self.assertEqual(len(res), 1, "预览应回一条版面清单")
            data_urls = []
            for pg in res[0]["layout"]["pages"]:
                for it in pg.get("shapes", []):
                    if it.get("kind") == "image" and str(it.get("data") or "").startswith("data:"):
                        data_urls.append(it["data"])
            return data_urls

        a = _preview_icon_images("growth")   # 全配「增长」图标
        b = _preview_icon_images("shield")   # 全配「盾牌/风控」图标
        self.assertGreaterEqual(len(a), 3, "挑了图标的三条要点，预览清单里应至少有这三枚图标图片（所见即所得·图标必现）")
        self.assertGreaterEqual(len(b), 3, "换一枚图标同样应各自渲进预览（图标随 ppt_icons.available，与 with_images 无关）")
        self.assertNotEqual(
            sorted(a), sorted(b),
            "画进预览的应是用户**各自挑的那一枚**图标（growth≠shield）——绝不能被忽略后套同一个固定默认",
        )

    def test_roles_align_with_pages_and_map_sources(self):
        """roles 与 layout.pages 逐页对齐：封面在首、结尾在尾；内容页带 0 基「源大纲节」序号且落在源页范围内——
        供三栏在线编辑把左侧缩略图精确对应到可编辑源页（点哪张缩略图就编到哪一源页，绝不错位）。"""
        pages = [
            {"title": "市场概览", "bullets": [{"text": "规模持续扩大", "level": 0}, {"text": "增速全国领先", "level": 0}]},
            {"title": "竞争格局", "bullets": [{"text": "头部集中", "level": 0}, {"text": "差异化机会", "level": 0}]},
            {"title": "下一步计划", "bullets": [{"text": "聚焦重点行业", "level": 0}]},
        ]
        evs = _run_cmd(cli.cmd_ppt_render, {"title": "季度汇报", "pages": pages})
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1)
        lay, roles = res[0]["layout"], res[0]["roles"]
        self.assertEqual(len(roles), len(lay["pages"]), "roles 必须与版面清单逐页一一对齐")
        self.assertEqual(roles[0]["role"], "cover", "第一张永远是封面")
        self.assertEqual(roles[-1]["role"], "closing", "最后一张永远是结尾页")
        content = [r for r in roles if r["role"] == "content"]
        self.assertTrue(content, "应有内容页角色")
        secs = [r["section"] for r in content]
        self.assertEqual(secs[0], 0, "首个内容页对应第 0 源节")
        self.assertEqual(secs, sorted(secs), "源节序号应按放映顺序单调不减")
        for r in content:
            self.assertIsInstance(r["section"], int)
            self.assertTrue(0 <= r["section"] < len(pages), "源节序号必须落在源页范围内")
            self.assertIn("first", r)
        # 三节 → 有目录页，且紧跟封面之后；每个源页都至少对应一张内容页
        self.assertEqual(roles[1]["role"], "toc", "≥2 节生成目录页、紧跟封面")
        self.assertEqual(set(secs), set(range(len(pages))), "每个源页都应至少对应一张内容页")

    def test_roles_split_page_shares_one_section(self):
        """长内容被拆成多页时：这几张内容页共享同一个 0 基源节序号（同一可编辑页 → 多张缩略图），
        且其中恰有一张是本节首页——点任一张缩略图都能编到同一源页（防拆页把编辑目标对错位）。"""
        long_bullets = [{"text": f"要点{i}：稳健推进并持续验证、不偷工减料、逐条落到实处形成闭环", "level": 0} for i in range(9)]
        evs = _run_cmd(cli.cmd_ppt_render, {"title": "拆页验证", "pages": [{"title": "详尽章节", "bullets": long_bullets}]})
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1)
        roles = res[0]["roles"]
        content = [r for r in roles if r["role"] == "content"]
        self.assertTrue(content, "应有内容页角色")
        self.assertTrue(all(r["section"] == 0 for r in content), "同一源节拆出的多页应共享同一 0 基源节序号")
        self.assertEqual(len([r for r in content if r["first"]]), 1, "一个源节只有一张是本节首页")

    def test_roles_carry_actual_layout_and_flag_forced_fallback(self):
        """所见即所得·换版式要诚实：roles 逐内容页回带**真正渲出**的版式 id（引擎权威判定后的结果）。装得下的强制版式
        照用（3 段维恩→venn）；**装不下**的强制版式（5 段硬选维恩）被 _fits 回落成中性版式——此时回带的版式**必 ≠ 所选**，
        供前端把"你选的版式这页放不下、已自动按 X 呈现"如实提示，不再让人对着"选了没生效"的画面反复点。

        这是渲染循环真喂给 render_content_page 的那次判定原样记账（单一真源），故面板显示＝真渲结果、绝不另算一套。"""
        pages = [
            {"title": "三方交集", "layout_hint": "venn", "bullets": [
                {"text": "共同愿景", "level": 0},
                {"text": "协同能力", "level": 0},
                {"text": "互补资源", "level": 0},
            ]},
            {"title": "五大要点", "layout_hint": "quadrant", "bullets": [
                {"text": "战略清晰", "level": 0},
                {"text": "执行到位", "level": 0},
                {"text": "组织敏捷", "level": 0},
                {"text": "数据驱动", "level": 0},
                {"text": "客户为先", "level": 0},
            ]},
        ]
        evs = _run_cmd(cli.cmd_ppt_render, {"title": "版式回落", "pages": pages})
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(len(res), 1)
        roles = res[0]["roles"]
        content = [r for r in roles if r["role"] == "content"]
        self.assertTrue(content, "应有内容页角色")
        # ① 每张内容页都回带**真正渲出**的版式 id（非空字符串）——前端据此比对、标注。
        for r in content:
            self.assertIn("layout", r, "内容页 role 必带真正渲出的版式 id")
            self.assertIsInstance(r["layout"], str)
            self.assertTrue(r["layout"], "真正渲出的版式 id 不该为空")
        by_sec = {r["section"]: r for r in content if r.get("first")}
        # ② 装得下的强制版式照用：3 段维恩 → 真渲成 venn（所选即所得）。
        self.assertIn(0, by_sec, "第 0 源节应有首页")
        self.assertEqual(by_sec[0]["layout"], "venn", "3 段维恩装得下 → 真渲成维恩（所选即所得）")
        # ③ 装不下的强制版式被回落：5 段硬选四象限（须恰好 4·槽位丢字类终裁实测）→ 真渲出的版式**必 ≠ quadrant**，
        #    这正是前端"你选的版式这页放不下、已自动按 X 呈现"提示的**权威依据**（≠ 所选才提示）。
        self.assertIn(1, by_sec, "第 1 源节应有首页")
        self.assertNotEqual(by_sec[1]["layout"], "quadrant", "5 段硬选四象限（须恰好 4）→ 必被回落，回带的版式必 ≠ 所选")

    def test_content_titles_share_one_style(self):
        """标题样式**全 deck 统一**（用户 2026-07-10）：一套 PPT 里每张内容页的标题点缀必须同款——要么都
        「标题下鎏金横条」、要么都「标题左鎏金竖条」，绝不这页在下、下页在前来回跳。判据＝每张内容页**标题文本框
        的左边距恒定**（tstyle=0 标题贴版心左；tstyle=1 标题右移让位左竖条），且与目录页同款（全 deck 一致）。
        历史 bug＝版式轮换表标题样式逐页 0↔1 交替 → 翻页标题忽左忽右；现统一走一种、结构上不再可能逐页跳。"""
        from pptx import Presentation
        md = "# 标题统一验证\n副标题：全 deck 同款标题\n\n"
        for i in range(1, 7):  # 6 节 → 6 张内容页，足够走满版式轮换；历史交替 bug 在此必现形
            md += f"## 第{i}章要点\n- 稳健推进\n- 持续验证\n- 闭环落地\n\n"
        roles: list = []
        data = markdown_to_pptx("标题统一验证", md, with_images=False, role_sink=roles)
        prs = Presentation(io.BytesIO(data))
        self.assertEqual(len(roles), len(prs.slides), "roles 与真渲页逐页对齐")

        def _title_left(slide, text):
            for sh in slide.shapes:
                if sh.has_text_frame and (sh.text_frame.text or "").strip() == text:
                    return int(sh.left)
            return None

        toc_left = None
        content_lefts = []
        for i, sl in enumerate(prs.slides):
            r = roles[i]
            if r.get("role") == "toc":
                toc_left = _title_left(sl, "目录")
            elif r.get("role") == "content":
                L = _title_left(sl, f"第{r['section'] + 1}章要点")
                if L is not None:
                    content_lefts.append(L)
        self.assertGreaterEqual(len(content_lefts), 4, "应有多张内容页参与标题样式比对")
        self.assertEqual(
            len(set(content_lefts)), 1,
            "所有内容页标题样式必须统一（标题框左边距恒定），绝不逐页忽左忽右",
        )
        self.assertIsNotNone(toc_left, "≥2 节应生成目录页")
        self.assertEqual(
            content_lefts[0], toc_left,
            "内容页标题样式应与目录页一致（全 deck 同款标题点缀）",
        )

    def test_render_empty_errors_no_layout(self):
        evs = _run_cmd(cli.cmd_ppt_render, {"title": "只有标题没内容"})
        self.assertTrue(any(e.get("type") == "error" for e in evs), "空内容必须如实报错")
        self.assertFalse(any(e.get("type") == "result" for e in evs), "空内容绝不产清单")

    def test_render_bad_json_errors(self):
        old_in, old_out = sys.stdin, sys.stdout
        sys.stdin = io.StringIO("{not json")
        sys.stdout = io.StringIO()
        try:
            cli.cmd_ppt_render(argparse.Namespace())
            raw = sys.stdout.getvalue()
        finally:
            sys.stdin, sys.stdout = old_in, old_out
        self.assertIn('"type": "error"', raw.replace("'", '"'), "坏 JSON 必须如实报 error")


if __name__ == "__main__":
    unittest.main(verbosity=2)
