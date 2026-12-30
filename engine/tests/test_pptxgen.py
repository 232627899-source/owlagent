# -*- coding: utf-8 -*-
"""自动 PPT 生成（pptxgen.py · 篇22 P1）主题深浅选择回归测试——把用户「PPT 主题按内容分深浅」审美铁律钉死。

纯 stdlib unittest（引擎 zero-dep），全程离线、不连模型、也**不需要 python-pptx**：被测的 `_wants_light`
只用 re 按标题/正文/风格选「浅色专业 vs 深色大气」，pptxgen 里真正装配 .pptx 的 python-pptx 全是函数内惰性 import，
故 `import pptxgen` 不触发它。跑法（在 engine/ 目录下）：
    python -m unittest tests.test_pptxgen -v
    或全部引擎门禁一起：python -m unittest discover -s tests -v

钉住的铁律（改 pptxgen._wants_light 选主题逻辑时这些必须仍绿）：
  · 默认按**内容**分：品牌手册/画册/白皮书/企业介绍/简介… → 浅色专业；路演/招商/会销/发布会/誓师… → 深色大气。
  · 用户在 style 里**明确点名**「浅色/深色（light/dark）」→ 最高优先，盖过内容判断。
  · 用户两次踩过的坑：「高端大气/科技感/炫酷」这类**含糊氛围词绝不能把"品牌手册"带偏成深色**——
      标题里的"文档类型"信号必须先于氛围词生效（品牌手册永远浅色）；氛围词只在标题没明示文档类型时，才作较弱的深色信号。
  · 标题没明示时看正文开头；再拿不准 → 默认深色（不破坏已认可的路演风）。「方案/报告」不算浅色信号（深色内容里太常见）。
"""
import os
import re
import sys
import unittest
from unittest import mock

# 让本测试无论怎么调起都能 import 到引擎包（把 engine/ 放进 sys.path）。
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine.docgen import _title_and_body  # noqa: E402
from owlagent_engine.pptxgen import (  # noqa: E402
    _parse_outline,
    _strip_section_num,
    _decide_layout,
    _canon_forced,
    _looks_like_layout_word,
    _LAYOUT_ALIASES,
    ppt_layout_catalog,
    ppt_style_catalog,
    annotate_pages_layout,
    _layout_display_name,
    _wants_light,
    _pick_theme,
    _hub_center_label,
    _THEMES,
    _extract_tables,
    _split_table_rows,
    _table_rows_per_page,
    _extract_charts,
    _parse_chart_spec,
    _chart_series_colors,
    _shade_hex,
    _brand_color_from_style,
    _brand_palette,
    _apply_slide_transition,
    _looks_person_entry,
    _person_split,
    _circle_text_fit,
    _fit_label,
    _lines_at,
    _stat_split,
    _gantt_split,
    _gantt_unit_days,
    _gantt_normalize_units,
    _waterfall_split,
    _bullet_split,
    _dumbbell_split,
    _num_unit_runs,
    _EMU_PER_PT,
    markdown_to_pptx,
    _diagram_descs,
    _diagram_item,
    _compress_label,
    _CIRCLE_LABEL_MAX,
    _CIRCLE_NUMS,
    _page_theme_text,
    _legend_strip_h,
    SLIDE_W,
    SLIDE_H,
)

try:  # 渲染类用例需 python-pptx（装配真 .pptx）；缺库则跳过、纯函数用例照常跑（引擎 zero-dep 原则）。
    import pptx  # noqa: F401
    _HAS_PPTX = True
except Exception:  # noqa: BLE001
    _HAS_PPTX = False


class TestPptThemeDepth(unittest.TestCase):
    """_wants_light(title, md, style) → True=浅色专业 / False=深色大气。"""

    def test_content_drives_theme_by_default(self):
        # 浅色文档型：手册/画册/白皮书/介绍…
        self.assertTrue(_wants_light("企业品牌手册", "", None), "品牌手册 → 浅色专业")
        self.assertTrue(_wants_light("XX 公司宣传画册", "", None), "画册 → 浅色")
        self.assertTrue(_wants_light("公司介绍", "", None), "企业介绍 → 浅色")
        self.assertTrue(_wants_light("产品白皮书", "", None), "白皮书 → 浅色")
        # 深色大气型：路演/招商/会销/发布会/誓师…
        self.assertFalse(_wants_light("2026 春季招商路演", "", None), "招商路演 → 深色大气")
        self.assertFalse(_wants_light("年度誓师大会", "", None), "誓师大会 → 深色")
        self.assertFalse(_wants_light("新品发布会", "", None), "发布会 → 深色")

    def test_user_explicit_style_overrides_content(self):
        # 用户点名浅色 → 盖过"路演"这种深色标题
        self.assertTrue(_wants_light("招商路演", "", "浅色简约"), "用户点名浅色 → 压过路演标题")
        self.assertTrue(_wants_light("年度方案", "", "light"), "英文 light 亦认（re.I）")
        # 用户点名深色 → 盖过"手册"这种浅色标题
        self.assertFalse(_wants_light("品牌手册", "", "深色黑金"), "用户点名深色 → 压过手册标题")
        self.assertFalse(_wants_light("公司介绍", "", "dark"), "英文 dark 亦认（re.I）")

    def test_vague_mood_never_overrides_brand_manual(self):
        # 用户两次踩过的坑：标题是"品牌手册"、风格里塞了"科技感/炫酷/大气"等氛围词，
        # 仍必须浅色——文档类型信号先于氛围词生效，绝不被带偏成深色。
        self.assertTrue(
            _wants_light("高端大气的品牌手册", "", "科技感 炫酷"),
            "品牌手册即便配氛围词也必须浅色（用户反复要品牌手册＝浅色）",
        )
        # 反面：标题没明示文档类型时，氛围词才作较弱的深色信号
        self.assertFalse(
            _wants_light("2026 展望", "", "科技感炫酷"),
            "标题不明示文档类型时，含糊氛围词 → 较弱的深色信号",
        )

    def test_md_head_fallback_when_title_silent(self):
        # 标题不明示 → 看正文开头的强信号
        self.assertFalse(
            _wants_light("2026 规划", "# 招商路演启动\n各位嘉宾……", None),
            "标题无信号、正文开头是招商路演 → 深色",
        )
        self.assertTrue(
            _wants_light("2026 规划", "公司宣传册：企业介绍与文化……", None),
            "标题无信号、正文开头是宣传册/介绍 → 浅色",
        )

    def test_uncertain_defaults_to_dark_and_fangan_not_light(self):
        # 全无信号 → 默认深色（保住已认可的路演气质）
        self.assertFalse(
            _wants_light("年度总结", "一些普通的工作内容描述", None), "拿不准 → 默认深色"
        )
        # 「方案/报告」绝不当浅色信号（深色内容里太常见，用户：拿不准 → 深色）
        self.assertFalse(_wants_light("解决方案", "", None), "「方案」不是浅色信号 → 深色")
        self.assertFalse(_wants_light("项目报告", "", None), "「报告」不是浅色信号 → 深色")


class TestCoverSubtitleLabel(unittest.TestCase):
    """封面副标题去标签：模型/用户偶尔把副标题写成「副标题：xxx」，封面上只该显示 xxx，绝不残留「副标题：」记号。
    复刻 markdown_to_pptx 的前置两步（_title_and_body 先提走「# 大标题」→ _parse_outline 把紧随的首段当封面副标题），
    全程纯函数、不碰 python-pptx，验证封面副标题最终落到墙上的样子（与真机同一条路）。"""

    def _cover_sub(self, title: str, md: str) -> str:
        t, body = _title_and_body(title, md)
        return _parse_outline(t, body)["subtitle"]

    def test_label_prefix_stripped(self):
        # 带「副标题：」标签 → 封面只留正文，标签记号不上墙
        self.assertEqual(
            self._cover_sub("便携式测温仪", "# 便携式测温仪\n副标题：让每一次测温都又快又准\n## 背景\n- 要点"),
            "让每一次测温都又快又准")
        self.assertEqual(
            self._cover_sub("便携式测温仪", "# 便携式测温仪\n副标题:半角冒号也认\n## 背景\n- 要点"),
            "半角冒号也认")
        self.assertEqual(
            self._cover_sub("便携式测温仪", "# 便携式测温仪\n封面副标题：兼容更长的标签\n## 背景\n- 要点"),
            "兼容更长的标签")

    def test_plain_subtitle_untouched(self):
        # 没有标签的正常副标题（提示词要求的写法）→ 一字不动，绝不误删
        self.assertEqual(
            self._cover_sub("便携式测温仪", "# 便携式测温仪\n让每一次测温都又快又准\n## 背景\n- 要点"),
            "让每一次测温都又快又准")

    def test_no_colon_not_stripped(self):
        # 「标题党时代…」开头虽含"标题"二字但其后无冒号 → 绝不误伤，整句保留作副标题
        self.assertEqual(
            self._cover_sub("内容真相", "# 内容真相\n标题党时代的内容焦虑\n## 背景\n- 要点"),
            "标题党时代的内容焦虑")

    def test_english_label_stripped(self):
        # 英文标签同样认（re.I）
        self.assertEqual(
            self._cover_sub("Thermometer", "# Thermometer\nSubtitle: fast and precise\n## Ch1\n- point"),
            "fast and precise")

    def test_bare_label_line_yields_slot_to_next(self):
        # 只写了「副标题：」没正文 → 这行不占副标题位，留给下一句真正的副标题
        self.assertEqual(
            self._cover_sub("便携式测温仪", "# 便携式测温仪\n副标题：\n真正的副标题\n## 背景\n- 要点"),
            "真正的副标题")

    def test_h2_subtitle_promoted(self):
        # #339（§5d 绝不丢字）：副标题被写成"紧跟标题的一个 ## 空短章节"（很常见的手写/模型习惯）——
        # 此前这段会被"丢空章节"直接删掉、副标题凭空消失；现应被提升为封面副标题，绝不丢。
        self.assertEqual(
            self._cover_sub("云图智能", "# 云图智能\n## 从战略到落地的一体化打法\n## 一、概况\n- 成立于2014年"),
            "从战略到落地的一体化打法")

    def test_h2_subtitle_with_content_not_promoted(self):
        # 防误伤：首个 ## 章节**带要点**（是真章节、不是副标题）→ 绝不被当副标题（封面副标题留空）
        self.assertEqual(
            self._cover_sub("公司", "# 公司\n## 一、概况\n- 成立于2014年\n- 员工800人"),
            "")

    def test_h2_divider_not_promoted(self):
        # 防误伤：空壳首节是"第N部分/章/篇"这类**结构分隔词** → 不当副标题（维持原丢弃，不误放到封面）
        self.assertEqual(
            self._cover_sub("年度报告", "# 年度报告\n## 第一部分\n## 营收\n- 同比增长20%"),
            "")

    def test_h2_tagline_starting_with_ordinal_promoted(self):
        # 边界：'第一时间…'只是以"第一"开头、并非"第N章/部分/篇"分隔词 → 仍按副标题提升（不被分隔词闸误挡）
        self.assertEqual(
            self._cover_sub("服务承诺", "# 服务承诺\n## 第一时间响应客户需求\n## 背景\n- 要点"),
            "第一时间响应客户需求")

    def test_h2_overlong_empty_title_not_promoted(self):
        # 防误伤：超长空标题（>36 显示字，更像写坏的空章节而非副标题）→ 不提升，免得封面挂上一长段
        long_title = "这是一段特别特别冗长根本不像副标题而更像被误写成空章节标题的超长句子内容描述说明"
        self.assertEqual(
            self._cover_sub("X", "# X\n## " + long_title + "\n## 背景\n- 要点"),
            "")

    def test_plain_subtitle_beats_empty_h2(self):
        # 既有 plain-text 副标题（提示词正写法）在前 → 不被后面的空 ## 节顶替（已有副标题就别再兜底）
        self.assertEqual(
            self._cover_sub("云图", "# 云图\n让增长可复制\n## 多余空节\n## 背景\n- 要点"),
            "让增长可复制")


class TestNamedThemePicker(unittest.TestCase):
    """_pick_theme(title, md, style) → 命名主题字典 或 None（F2-1 主题扩充：两套→十余套）。
    钉死三条铁律：
      ① **只认 style 里的明确点名**——标题/正文里的主体词（公司名常含『科技/医疗』）绝不擅自改配色；
      ② **没点名一律 None**——回默认「按文档类型自动深/浅」那条路，输出与既往逐字节一致（零回归）；
      ③ 用户在 style 里明确点了「浅色/深色」→ 过滤掉深浅矛盾的主题（拿不到合意主题就 None，交默认逻辑落实深浅）。
    纯函数、离线、不碰 python-pptx。"""

    def test_no_style_returns_none(self):
        # 没风格点名 → None（关键：保证「不点主题时」输出与既往逐字节一致）
        self.assertIsNone(_pick_theme("企业品牌手册", "正文", None), "style=None → 不切主题")
        self.assertIsNone(_pick_theme("招商路演", "正文", ""), "style 空串 → 不切主题")
        self.assertIsNone(_pick_theme("年度总结", "正文", "   "), "style 全空白 → 不切主题")

    def test_style_without_keyword_returns_none(self):
        # style 有内容但无任何主题关键词 → 不强切
        self.assertIsNone(_pick_theme("年度总结", "", "随便做做就行"), "无主题词 → None")
        self.assertIsNone(_pick_theme("年度总结", "", "正式一点儿"), "无主题词 → None")

    def test_color_mood_keywords_map_to_theme(self):
        for style, name, light in [
            ("黑金高端", "墨黑金", False),
            ("科技深色", "科技青", False),   # 同含「深色」与「科技」→ 科技青(本就深色)，不冲突
            ("紫色创意", "极客紫", False),
            ("中国红党建", "中国红", False),
            ("暖色活力", "暖橙活力", True),
            ("粉色美妆", "品牌粉", True),
            ("莫兰迪极简", "莫兰迪灰", True),
            ("中式雅致", "中式雅致", True),
            ("香槟典雅", "暖金香槟", True),
        ]:
            th = _pick_theme("某标题", "", style)
            self.assertIsNotNone(th, f"style「{style}」应命中主题")
            self.assertEqual(th["name"], name, f"style「{style}」应 → {name}")
            self.assertEqual(th["light"], light, f"{name} 深浅应为 light={light}")

    def test_industry_keywords_map_to_theme(self):
        self.assertEqual(_pick_theme("x", "", "金融风格")["name"], "深商钢蓝")
        self.assertEqual(_pick_theme("x", "", "医疗健康调性")["name"], "清新绿")
        self.assertEqual(_pick_theme("x", "", "餐饮电商风")["name"], "暖橙活力")
        self.assertEqual(_pick_theme("x", "", "新能源生态")["name"], "暗夜绿")
        self.assertEqual(_pick_theme("x", "", "工业风装备")["name"], "工业琥珀")

    def test_expanded_themes_route_correctly(self):
        # F2-1 扩充（2026-06-24 资产化）：新增 6 套命名主题，均可被 style 主动点名命中
        for style, name, light in [
            ("商务蓝", "商务蓝", True),            # 浅色专业蓝——最常见的通用商务底色，此前缺失
            ("专业蓝职场汇报", "商务蓝", True),
            ("政务蓝", "商务蓝", True),
            ("航天深空", "航天深空", False),         # 深空靛蓝
            ("军工国防", "航天深空", False),
            ("咖啡棕", "咖啡棕", True),             # 暖棕咖色
            ("复古文创书店", "咖啡棕", True),
            ("薄荷马卡龙", "薄荷青", True),          # 薄荷蓝绿
            ("松石绿", "薄荷青", True),
            ("酒红高定", "酒红高定", False),         # 勃艮第酒红
            ("勃艮第珠宝", "酒红高定", False),
            ("高级灰质感黑", "高级灰", False),        # 中性炭灰
        ]:
            th = _pick_theme("某标题", "", style)
            self.assertIsNotNone(th, f"style「{style}」应命中新增主题")
            self.assertEqual(th["name"], name, f"style「{style}」应 → {name}")
            self.assertEqual(th["light"], light, f"{name} 深浅应为 light={light}")

    def test_new_themes_zero_regression_on_existing_routing(self):
        # 新主题一律追加在列表末尾 → 绝不抢既有主题既有路由（_pick_theme 取首个命中）
        self.assertEqual(_pick_theme("x", "", "红酒庄园酒店")["name"], "暖金香槟", "红酒 仍→暖金香槟，未被酒红高定抢")
        self.assertEqual(_pick_theme("x", "", "极简灰")["name"], "莫兰迪灰", "极简灰 仍→莫兰迪灰，未被高级灰抢")
        self.assertEqual(_pick_theme("x", "", "清新健康")["name"], "清新绿", "清新 仍→清新绿，未被薄荷青抢")
        self.assertEqual(_pick_theme("x", "", "轻科技")["name"], "科技青", "科技 仍→科技青，未被薄荷青抢")
        self.assertEqual(_pick_theme("x", "", "金融银行")["name"], "深商钢蓝", "金融 仍→深商钢蓝，未被商务蓝抢")

    def test_exact_theme_name_pins_that_theme(self):
        # 用户 2026-07-09：「风格」改成下拉、可选全部内置主题——下拉把**主题名原样**当 style 回传，
        # 必须**精确命中同名那一套**。此前只按 kw 关键词匹配：像「极客紫/暗夜绿/深商钢蓝/工业琥珀」名字并不在
        # 自己的 kw 里，直接点名要么落空(None)、要么被别家 kw 抢走（"极客紫"含"极客"会被科技青抢）。
        # 钉死：点名**任一**主题名 → 稳稳拿到同名主题（这是下拉选风格能可靠生效的根）。
        for th in _THEMES:
            got = _pick_theme("任意标题", "任意正文", th["name"])
            self.assertIsNotNone(got, f"下拉点名「{th['name']}」必须命中主题、不能落空")
            self.assertEqual(got["name"], th["name"], f"下拉点名「{th['name']}」必须精确命中同名主题")
            self.assertEqual(got["light"], th["light"], f"{th['name']} 深浅须一致")
        # 尤其这四个：名字不在自己 kw 里，旧逻辑会漏命中或被别家抢
        self.assertEqual(_pick_theme("x", "", "极客紫")["name"], "极客紫", "极客紫 不再被科技青(kw含极客)抢走")
        self.assertEqual(_pick_theme("x", "", "暗夜绿")["name"], "暗夜绿", "暗夜绿 精确命中、不落空")
        self.assertEqual(_pick_theme("x", "", "深商钢蓝")["name"], "深商钢蓝", "深商钢蓝 精确命中、不落空")
        self.assertEqual(_pick_theme("x", "", "工业琥珀")["name"], "工业琥珀", "工业琥珀 精确命中、不落空")

    def test_only_style_consulted_not_title(self):
        # 刻意不看标题/正文：主体词在标题/正文里 → 不切主题（避免给「XX科技公司介绍」误上深色）
        self.assertIsNone(
            _pick_theme("XX科技股份有限公司介绍", "我们是一家医疗大数据公司", None),
            "主体词在标题/正文 → 不切主题（主题须 style 主动点名）",
        )

    def test_explicit_light_dark_filters_contradicting_theme(self):
        # 明确浅色 + 科技(深色主题) → 跳过 → None（交默认逻辑去落实浅色）
        self.assertIsNone(_pick_theme("x", "", "浅色科技"), "明确浅色 + 深色主题词 → 跳过 → None")
        # 明确深色 + 暖橙(浅色主题) → 跳过 → None
        self.assertIsNone(_pick_theme("x", "", "深色暖橙"), "明确深色 + 浅色主题词 → 跳过 → None")
        # 明确浅色 + 浅色主题词 → 正常命中
        self.assertEqual(_pick_theme("x", "", "浅色清新健康")["name"], "清新绿", "明确浅色 + 浅色主题 → 命中")
        # 明确深色 + 深色主题词 → 正常命中
        self.assertEqual(_pick_theme("x", "", "深色黑金")["name"], "墨黑金", "明确深色 + 深色主题 → 命中")

    def test_hongjiu_not_grabbed_by_china_red(self):
        # 「红酒/酒店/庄园」→ 暖金香槟，绝不被「中国红」按裸「红」抢走（中国红只认「中国红/红色主题…」，非裸红）
        self.assertEqual(
            _pick_theme("x", "", "红酒庄园酒店")["name"], "暖金香槟",
            "红酒 → 暖金香槟，不被中国红误抢",
        )

    def test_priority_first_listed_wins(self):
        # 同时含两个主题词 → 取列表中靠前（更具体/强烈）的那个
        self.assertEqual(
            _pick_theme("x", "", "黑金科技")["name"], "墨黑金",
            "黑金 与 科技 同现 → 取更靠前的墨黑金",
        )

    def test_all_themes_have_full_palette(self):
        # 结构不变量：每套主题都给齐 9 个色键、且都是 6 位十六进制——套进同一套排版函数才不缺色
        keys = {"bg", "bg2", "title", "body", "accent", "accent2", "dim", "card", "card_border"}
        names = set()
        for th in _THEMES:
            self.assertIn("name", th)
            self.assertIsInstance(th["light"], bool)
            self.assertNotIn(th["name"], names, f"主题名重复：{th['name']}")
            names.add(th["name"])
            self.assertEqual(set(th["pal"].keys()), keys, f"{th['name']} 色键不全")
            for k, v in th["pal"].items():
                self.assertRegex(v, r"^[0-9A-Fa-f]{6}$", f"{th['name']}.{k} 非 6 位十六进制")
        self.assertGreaterEqual(len(_THEMES), 18, "主题库应近二十套（F2-1 由两套显著扩充·2026-06-24 再扩 6 套）")


class TestNativeTable(unittest.TestCase):
    """F1-1 原生表格：Markdown 表格 → 抽成结构化行 → PPT 原生可编辑表格（不再拍平成竖线要点）。

    钉住的铁律：
      · 带框 | a | b | 与无框 a | b（下一行是 --- | ---）两类表都要被抽出、原位留无竖线占位行；
      · 单元格结构完整：转义竖线 \\| 还原成字面竖线、空单元格保留、参差行补齐到最宽列；
      · 整段无竖线 → 立即早退、原样返回（绝不影响 99% 不含表格的内容，零回归）；
      · _parse_outline 把表挂到对应页；**只有表格、没要点**的页也要保留（不被空页过滤干掉）；
      · 长表按页拆、表头每页重复、绝不丢行；
      · 真渲染出 python-pptx 原生表格（<a:tbl>）、单元格文字都在、表头用当前主题强调色。
    """

    def test_extract_bordered_and_borderless(self):
        md = (
            "## 价目表\n"
            "| 套餐 | 价格 |\n"
            "| --- | --- |\n"
            "| 基础版 | 99元 |\n"
            "| 旗舰版 | 999元 |\n"
            "\n"
            "## 无框\n"
            "项目 | 状态\n"
            "--- | ---\n"
            "设计 | 完成\n"
        )
        md2, tables = _extract_tables(md)
        self.assertEqual(len(tables), 2, "带框 + 无框两张表都要抽出")
        self.assertEqual(tables[0], [["套餐", "价格"], ["基础版", "99元"], ["旗舰版", "999元"]])
        self.assertEqual(tables[1], [["项目", "状态"], ["设计", "完成"]])
        self.assertIn("@@OWLAGENT_TABLE_0@@", md2)
        self.assertIn("@@OWLAGENT_TABLE_1@@", md2)
        # 占位行之外不应再残留任何竖线（分隔行/竖线不能漏进幻灯）
        residue = md2.replace("@@OWLAGENT_TABLE_0@@", "").replace("@@OWLAGENT_TABLE_1@@", "")
        self.assertNotIn("|", residue, "表都抽走后不应再有竖线残骸")

    def test_extract_preserves_escaped_pipe_and_empty_cells(self):
        bs = chr(92)  # 反斜杠
        md = "| 名称 | 备注 |\n| --- | --- |\n| A" + bs + "|B | 见说明 |\n| C |  |\n"
        _md2, tables = _extract_tables(md)
        self.assertEqual(len(tables), 1)
        rows = tables[0]
        self.assertEqual(rows[1], ["A|B", "见说明"], "转义竖线 \\| 要还原成字面竖线、不当列分隔")
        self.assertEqual(rows[2], ["C", ""], "空单元格要保留（表格列结构不能丢）")

    def test_extract_ragged_rows_padded(self):
        md = "| a | b | c |\n| --- | --- | --- |\n| 1 | 2 |\n| 7 | 8 | 9 |\n"
        _md2, tables = _extract_tables(md)
        rows = tables[0]
        self.assertTrue(all(len(r) == 3 for r in rows), "参差行要补齐到最宽列数")
        self.assertEqual(rows[1], ["1", "2", ""], "缺的单元格补空、不左移错位")

    def test_extract_no_pipe_early_return(self):
        md = "## 普通页\n- 要点一\n- 要点二\n没有任何表格。\n"
        md2, tables = _extract_tables(md)
        self.assertEqual(md2, md, "整段无竖线 → 原样返回")
        self.assertEqual(tables, [], "无表格 → 空表列表")

    def test_parse_outline_attaches_table_and_keeps_table_only_page(self):
        md = (
            "## 引言\n"
            "下面是套餐对比。\n"
            "| 套餐 | 价格 |\n"
            "| --- | --- |\n"
            "| 基础 | 99 |\n"
            "| 旗舰 | 999 |\n"
            "## 仅表格页\n"
            "| 指标 | 值 |\n"
            "| --- | --- |\n"
            "| 增长 | 35% |\n"
        )
        ol = _parse_outline("套餐", md)
        table_pages = [pg for pg in ol["pages"] if pg.get("table")]
        self.assertGreaterEqual(len(table_pages), 2, "两张表都要落成表格页")
        # 「引言」页：要点页 + 表格页拆开（要点不丢、表格独立成页）
        titles = [pg["title"] for pg in ol["pages"]]
        self.assertTrue(any("引言" in t for t in titles))
        # 「仅表格页」没有任何要点，也必须保留（不被空页过滤）
        self.assertTrue(any("仅表格页" in (pg.get("section_title") or "") for pg in table_pages),
                        "只有表格、没要点的页也要保留")
        # 每个表格页的 table 是 [[...],...] 结构
        for pg in table_pages:
            self.assertIsInstance(pg["table"], list)
            self.assertIsInstance(pg["table"][0], list)

    def test_plain_deck_pages_have_no_table_key(self):
        md = "## 我们是谁\n- 专注二十年\n- 服务上万家\n## 数据\n- 2003｜创立\n- 20+年｜专注\n"
        ol = _parse_outline("公司", md)
        self.assertTrue(all(pg.get("table") is None for pg in ol["pages"]),
                        "不含表格的演示文稿：每页 table 都应为 None（零回归）")

    def test_split_table_rows_repeats_header_caps_body(self):
        rows = [["列1", "列2"]] + [[f"行{i}", f"值{i}"] for i in range(1, 26)]  # 1 表头 + 25 正文
        parts = _split_table_rows(rows)
        self.assertGreaterEqual(len(parts), 2, "25 行正文要拆成多页")
        self.assertTrue(all(p[0] == ["列1", "列2"] for p in parts), "表头每页重复")
        self.assertEqual(sum(len(p) - 1 for p in parts), 25, "正文一行不丢")

    def test_split_table_rows_small_table_single_page(self):
        rows = [["h1", "h2"], ["a", "b"], ["c", "d"]]
        parts = _split_table_rows(rows)
        self.assertEqual(parts, [rows], "短表不拆、原样一页")

    # —— 内容感知拆页（#328）：长句多行格的表不能挤爆/压页脚，短句表零回归仍封顶 9 ——
    _LONG_HDR = ["能力维度", "传统服务商的做法", "我们智能中台的做法"]
    _LONG_BODY = [
        ["获客", "主要靠人工扫街与电话陌拜，线索质量参差不齐、转化全凭运气", "多渠道智能投放加自动评分，把高意向线索第一时间推给销售跟进"],
        ["交付", "每个项目从零定制，少则一个月、多则数月才能上线见效", "标准化产品三天就能上线，复杂场景也只需按模块拼装快速交付"],
        ["数据", "客户信息散落在各人手机和表格里，离职即流失、难以沉淀复用", "全流程数据自动沉淀进系统，形成可检索可复用的企业级资产"],
        ["协同", "部门之间靠转发消息和开会对齐，信息层层衰减、响应迟缓", "一套系统打通各环节，状态实时同步，跨部门协作不再反复确认"],
        ["复购", "服务结束基本就断了联系，续费靠销售个人记得去回访", "系统按使用情况自动提醒关怀与续费时机，复购率显著提升"],
        ["成本", "高度依赖人力堆砌，规模一大成本线性上涨、利润被吃掉", "自动化替代重复劳动，边际成本随规模摊薄、毛利稳步走高"],
        ["风控", "全靠老员工经验把关，标准不统一、风险点容易被漏掉", "规则与模型双重校验，异常自动预警，把风险挡在发生之前"],
        ["培训", "新人上手慢，师傅带徒弟口口相传、质量看运气", "沉淀标准话术与案例库，新人按系统指引几天即可独立作业"],
        ["决策", "数据要人工汇总，报表滞后、拍脑袋决策时有发生", "经营看板实时更新，关键指标一目了然，决策有数据支撑"],
    ]

    def test_long_cell_table_caps_below_nine_and_splits(self):
        """长句多行格的 9 行表：内容感知上限要 < 9，并真的拆成多页（否则底行会压进页脚）。"""
        rows = [self._LONG_HDR] + self._LONG_BODY
        cap = _table_rows_per_page(rows)
        self.assertLess(cap, 9, "每格都换 2~3 行的长句表，一页放不下 9 行")
        parts = _split_table_rows(rows)
        self.assertGreaterEqual(len(parts), 2, "长句 9 行表必须拆页，不能挤在一页")
        self.assertTrue(all(p[0] == self._LONG_HDR for p in parts), "每页都带表头")
        self.assertEqual(sum(len(p) - 1 for p in parts), 9, "9 行正文一行不丢（§5d）")
        self.assertTrue(all(len(p) - 1 <= cap for p in parts), "每页正文都不超过内容感知上限")

    def test_long_table_pages_balanced_no_orphan(self):
        """拆页要均摊（如 5+4），不能落出末页只剩一两行的孤儿页。"""
        parts = _split_table_rows([self._LONG_HDR] + self._LONG_BODY)
        body_counts = [len(p) - 1 for p in parts]
        self.assertLessEqual(max(body_counts) - min(body_counts), 1, f"各页正文行数应均摊、相差≤1：{body_counts}")

    def test_one_line_tables_zero_regression_cap_nine(self):
        """短句单行格的表零回归：内容感知上限仍封顶 9，短表不拆、长表仍按 9 拆。"""
        small = [["h1", "h2"], ["a", "b"], ["c", "d"]]
        self.assertEqual(_table_rows_per_page(small), 9, "短句小表上限仍是 9")
        self.assertEqual(_split_table_rows(small), [small], "短句小表不拆")
        big = [["列1", "列2"]] + [[f"行{i}", f"值{i}"] for i in range(1, 26)]
        self.assertEqual(_table_rows_per_page(big), 9, "短句长表上限仍封顶 9（零回归）")
        self.assertEqual(sum(len(p) - 1 for p in _split_table_rows(big)), 25, "25 行一行不丢")
        wide = [[f"列{c}" for c in range(6)]] + [[f"v{r}{c}" for c in range(6)] for r in range(8)]
        self.assertEqual(_table_rows_per_page(wide), 9, "6 列短句表上限仍是 9")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_long_cell_table_renders_multiple_table_slides(self):
        """端到端：长句 9 行表装配出的 .pptx 里要出现 ≥2 张原生表格页（拆页生效、未丢格）。"""
        md = "## 能力对比\n| " + " | ".join(self._LONG_HDR) + " |\n| --- | --- | --- |\n"
        md += "".join("| " + " | ".join(r) + " |\n" for r in self._LONG_BODY)
        data = markdown_to_pptx("能力对比", md, style=None, with_images=False)
        import io
        import zipfile
        import re as _re

        z = zipfile.ZipFile(io.BytesIO(data))
        n_tbl = sum(
            z.read(n).decode("utf-8", "ignore").count("<a:tbl>")
            for n in z.namelist()
            if _re.match(r"ppt/slides/slide\d+\.xml$", n)
        )
        self.assertGreaterEqual(n_tbl, 2, "长句 9 行表应拆成 ≥2 张原生表格页")
        all_xml = "".join(
            z.read(n).decode("utf-8", "ignore")
            for n in z.namelist()
            if _re.match(r"ppt/slides/slide\d+\.xml$", n)
        )
        for label in ("获客", "决策", "毛利稳步走高"):
            self.assertIn(label, all_xml, f"拆页后单元格『{label}』仍要在、绝不丢（§5d）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_render_native_table_xml(self):
        md = (
            "## 套餐对比\n"
            "| 套餐 | 价格 | 名额 |\n"
            "| --- | --- | --- |\n"
            "| 基础版 | 99元 | 10人 |\n"
            "| 旗舰版 | 999元 | 不限 |\n"
        )
        data = markdown_to_pptx("套餐对比", md, style=None, with_images=False)
        self.assertGreater(len(data), 10000)
        import io
        import zipfile
        import re as _re

        z = zipfile.ZipFile(io.BytesIO(data))
        slide_xml = "".join(
            z.read(n).decode("utf-8", "ignore")
            for n in z.namelist()
            if _re.match(r"ppt/slides/slide\d+\.xml$", n)
        )
        self.assertIn("<a:tbl>", slide_xml, "必须是 python-pptx 原生表格（可编辑），不是图片/文本框")
        for cell in ("基础版", "旗舰版", "999元", "不限", "名额"):
            self.assertIn(cell, slide_xml, f"单元格『{cell}』文字要在表里、不丢")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_render_table_all_columns_centered_including_first(self):
        # 用户 2026-07-13 截图实测：表头与第 2~4 列都居中、唯独**首列**正文靠左，一眼参差。改成全列居中（含首列）。
        # 反读真 .pptx 表格块：每个单元格段落都 algn="ctr"，且**一个 algn="l"（靠左）都不许有**（首列回退靠左即红灯）。
        import io
        import re as _re
        import zipfile

        md = (
            "## 套餐对比\n"
            "| 套餐 | 价格 | 名额 |\n"
            "| --- | --- | --- |\n"
            "| 基础版 | 99元 | 10人 |\n"
            "| 旗舰版 | 999元 | 不限 |\n"
        )
        data = markdown_to_pptx("套餐对比", md, style=None, with_images=False)
        z = zipfile.ZipFile(io.BytesIO(data))
        sx = "".join(
            z.read(n).decode("utf-8", "ignore")
            for n in z.namelist()
            if _re.match(r"ppt/slides/slide\d+\.xml$", n)
        )
        tbl = sx[sx.find("<a:tbl>"):sx.find("</a:tbl>") + 8]
        cells = _re.findall(r"<a:tc>.*?</a:tc>", tbl, _re.S)
        self.assertEqual(len(cells), 9, "3×3 表应有 9 个单元格")
        self.assertEqual(tbl.count('algn="l"'), 0, "表内不该再有靠左单元格（含首列——用户：首列也要居中）")
        for i, tc in enumerate(cells):
            m = _re.search(r'algn="(\w+)"', tc)
            self.assertIsNotNone(m, f"第 {i} 个单元格应显式带对齐（居中）")
            self.assertEqual(m.group(1), "ctr", f"第 {i} 个单元格应居中（含首列 0/3/6）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_render_table_follows_theme_accent(self):
        md = "## 对比\n| 维度 | A | B |\n| --- | --- | --- |\n| 成本 | 低 | 高 |\n"
        import io
        import zipfile
        import re as _re

        # 命名主题「清新绿」强调色 2FA567 应落进表头单元格填充
        data = markdown_to_pptx("对比", md, style="清新绿 健康", with_images=False)
        z = zipfile.ZipFile(io.BytesIO(data))
        sx = "".join(
            z.read(n).decode("utf-8", "ignore")
            for n in z.namelist()
            if _re.match(r"ppt/slides/slide\d+\.xml$", n)
        ).upper()
        self.assertIn("<A:TBL>", sx)
        self.assertIn("2FA567", sx, "表头应使用当前主题强调色（清新绿 2FA567）")


class TestNativeChart(unittest.TestCase):
    """原生可编辑图表（F1-1）：```chart 块 → 结构化规格 → 原生 python-pptx 图表。
    钉死：解析正确、类型别名、系列长度对齐、饼图单系列、成对写法、无围栏早退、畸形不丢文字、
    挂图成页、**零回归（普通无图 PPT 所有页 chart 键为 None）**、渲染真出 barChart/pieChart/lineChart、配色跟主题。"""

    def test_extract_basic_chart(self):
        md = "## 营收\n```chart\n类型: 柱状图\n标题: 季度营收\n类别: Q1, Q2, Q3\n营收: 10, 20, 30\n利润: 3, 6, 9\n```\n"
        md2, charts = _extract_charts(md)
        self.assertEqual(len(charts), 1)
        c = charts[0]
        self.assertEqual(c["type"], "column")
        self.assertEqual(c["title"], "季度营收")
        self.assertEqual(c["cats"], ["Q1", "Q2", "Q3"])
        self.assertEqual([n for n, _ in c["series"]], ["营收", "利润"])
        self.assertEqual(c["series"][0][1], [10.0, 20.0, 30.0])
        self.assertIn("@@OWLAGENT_CHART_0@@", md2)
        self.assertNotIn("```", md2, "图表围栏应被占位符替换、不残留")

    def test_pie_pairs_form(self):
        # 「直销=45、渠道=30、线上=25」成对写法 → 类别 + 单系列
        spec = _parse_chart_spec("类型: 饼图\n直销=45、渠道=30、线上=25")
        self.assertEqual(spec["type"], "pie")
        self.assertEqual(spec["cats"], ["直销", "渠道", "线上"])
        self.assertEqual(len(spec["series"]), 1)
        self.assertEqual(spec["series"][0][1], [45.0, 30.0, 25.0])

    def test_pie_multiline_label_value(self):
        # #335 真机塌陷的那份饼图：每项各占一行「名称: 值」、没写「类别:」。
        # 原先被错当成 N 个「单值系列」→ 饼图只取第一组 → 塌成「1 / 100%」一个金圈。
        # 修后：各行名字当类别、值收成单系列 → 三瓣 45/30/25。
        spec = _parse_chart_spec("类型: 饼图\n标题: 收入来源构成\n直销: 45\n渠道: 30\n线上: 25")
        self.assertEqual(spec["type"], "pie")
        self.assertEqual(spec["cats"], ["直销", "渠道", "线上"])
        self.assertEqual(len(spec["series"]), 1, "应收成一组系列、绝不留成 3 个单值系列")
        self.assertEqual(spec["series"][0][1], [45.0, 30.0, 25.0])

    def test_bar_multiline_label_value(self):
        # 同一类毛病的柱/条写法：逐行「名称: 值」也归到类别+单系列（原先挤成一个无名类别）。
        spec = _parse_chart_spec("类型: 柱状图\n苹果: 10\n香蕉: 20\n橙子: 30")
        self.assertEqual(spec["type"], "column")
        self.assertEqual(spec["cats"], ["苹果", "香蕉", "橙子"])
        self.assertEqual(len(spec["series"]), 1)
        self.assertEqual(spec["series"][0][1], [10.0, 20.0, 30.0])

    def test_multiline_guard_keeps_multivalue_series(self):
        # 护栏②：没写「类别:」但有≥2 个**多值**系列 → 那是正常多系列图，绝不被误并成单系列。
        spec = _parse_chart_spec("类型: 柱状图\n营收: 10, 20, 30\n利润: 3, 6, 9")
        self.assertEqual(spec["cats"], ["1", "2", "3"], "多值系列保留默认索引类别")
        self.assertEqual([n for n, _ in spec["series"]], ["营收", "利润"], "两组系列都要在")
        self.assertEqual(spec["series"][0][1], [10.0, 20.0, 30.0])
        self.assertEqual(spec["series"][1][1], [3.0, 6.0, 9.0])

    def test_type_aliases(self):
        for word, want in [("柱状图", "column"), ("条形图", "bar"), ("折线图", "line"),
                           ("饼图", "pie"), ("面积图", "area"), ("line", "line"), ("PIE", "pie"),
                           ("环形图", "doughnut"), ("圆环图", "doughnut"), ("doughnut", "doughnut"), ("甜甜圈图", "doughnut"),
                           ("雷达图", "radar"), ("蛛网图", "radar"), ("radar", "radar"),
                           ("堆积柱状图", "stacked_column"), ("堆积条形图", "stacked_bar"),
                           ("百分比堆积柱状图", "stacked_column_100"), ("占比堆积图", "stacked_column_100"),
                           ("面积图", "area"), ("堆积面积图", "stacked_area"), ("堆叠面积图", "stacked_area"),
                           ("百分比堆积面积图", "stacked_area_100"), ("占比面积图", "stacked_area_100"),
                           ("柱线组合图", "combo"), ("组合图", "combo"), ("双轴图", "combo"),
                           ("主次轴图", "combo"), ("柱状折线组合图", "combo"), ("combo", "combo")]:
            spec = _parse_chart_spec(f"类型: {word}\n类别: a, b\n值: 1, 2")
            self.assertEqual(spec["type"], want, f"类型『{word}』应映射为 {want}")

    def test_series_length_normalized_to_cats(self):
        # 系列比类别长 → 截断；短 → 补 0；绝不错位
        spec = _parse_chart_spec("类别: a, b, c\n多: 1, 2, 3, 4, 5\n少: 7")
        self.assertEqual(spec["series"][0][1], [1.0, 2.0, 3.0])
        self.assertEqual(spec["series"][1][1], [7.0, 0.0, 0.0])

    def test_pie_keeps_single_series(self):
        spec = _parse_chart_spec("类型: 饼图\n类别: a, b\n甲: 1, 2\n乙: 3, 4")
        self.assertEqual(len(spec["series"]), 1, "饼图只画一组系列")

    def test_no_categories_defaults_index(self):
        spec = _parse_chart_spec("类型: 折线图\n月活: 12, 18, 25, 31")
        self.assertEqual(spec["cats"], ["1", "2", "3", "4"])
        self.assertEqual(spec["series"][0][1], [12.0, 18.0, 25.0, 31.0])

    def test_no_fence_early_return(self):
        md = "## 普通\n- 一条要点\n- 另一条\n"
        md2, charts = _extract_charts(md)
        self.assertEqual(charts, [])
        self.assertEqual(md2, md, "无 ``` 应原样早退、不改一字")

    def test_malformed_chart_keeps_inner_text(self):
        # 围栏内无任何数据 → 解析 None → 去围栏保留内部文字（绝不静默丢，§5d）
        md = "## 说明\n```chart\n这是一段普通说明没有任何数据\n```\n"
        md2, charts = _extract_charts(md)
        self.assertEqual(charts, [])
        self.assertNotIn("@@OWLAGENT_CHART", md2)
        self.assertIn("这是一段普通说明没有任何数据", md2)

    def test_parse_outline_attaches_chart_and_keeps_chart_only_page(self):
        md = "## 季度营收\n```chart\n类型: 柱状图\n类别: Q1, Q2\n营收: 10, 20\n```\n"
        ol = _parse_outline("营收", md)
        chart_pages = [p for p in ol["pages"] if p.get("chart")]
        self.assertEqual(len(chart_pages), 1, "图表页应被保留")
        self.assertEqual(chart_pages[0].get("bullets"), [], "纯图表页不塞『（无要点）』占位")
        self.assertEqual(chart_pages[0]["chart"]["type"], "column")

    def test_plain_deck_pages_have_no_chart_key(self):
        # 零回归：不含 ```chart 的普通 PPT，所有页 chart 键必须为 None
        ol = _parse_outline("公司介绍", "# 公司\n## 简介\n- 专注智能制造\n- 服务全国\n## 优势\n- 技术领先\n")
        self.assertTrue(ol["pages"])
        self.assertTrue(all(p.get("chart") is None for p in ol["pages"]), "普通 PPT 不该出现任何图表页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_render_native_chart_xml(self):
        import io
        import zipfile

        md = ("## 季度营收\n```chart\n类型: 柱状图\n标题: 季度营收对比\n类别: Q1, Q2, Q3\n营收: 10, 20, 30\n```\n"
              "## 渠道占比\n```chart\n类型: 饼图\n直销=45、渠道=30、线上=25\n```\n"
              "## 增长趋势\n```chart\n类型: 折线图\n类别: 1月,2月,3月\n月活: 12, 18, 25\n```\n")
        data = markdown_to_pptx("经营分析", md, with_images=False)
        z = zipfile.ZipFile(io.BytesIO(data))
        chart_xml = "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )
        self.assertIn("<c:barChart", chart_xml, "柱状图应渲成原生 barChart")
        self.assertIn("<c:pieChart", chart_xml, "饼图应渲成原生 pieChart")
        self.assertIn("<c:lineChart", chart_xml, "折线图应渲成原生 lineChart")
        self.assertIn("季度营收对比", chart_xml, "图表标题应写进图表")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_render_chart_follows_theme_accent(self):
        import io
        import zipfile

        # 命名主题「清新绿」强调色 2FA567 应落进图表第一系列填充
        md = "## 营收\n```chart\n类型: 柱状图\n类别: Q1, Q2\n营收: 10, 20\n```\n"
        data = markdown_to_pptx("营收", md, style="清新绿 健康", with_images=False)
        z = zipfile.ZipFile(io.BytesIO(data))
        chart_xml = "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        ).upper()
        self.assertIn("2FA567", chart_xml, "图表系列应使用当前主题强调色（清新绿 2FA567）")

    def test_radar_keeps_multi_series(self):
        # 雷达图不是饼图 → 多对象（多系列）必须全部保留，绝不像饼图那样只留一组
        spec = _parse_chart_spec("类型: 雷达图\n类别: 性能, 价格, 服务, 生态\n我方: 9,7,8,9\n竞品A: 7,9,6,7")
        self.assertEqual(spec["type"], "radar")
        self.assertEqual(len(spec["series"]), 2, "雷达图多对象应全部保留")
        self.assertEqual([n for n, _ in spec["series"]], ["我方", "竞品A"])

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_render_radar_chart_xml(self):
        import io
        import zipfile

        md = ("## 竞品能力对比\n```chart\n类型: 雷达图\n标题: 多维能力对比\n类别: 性能, 价格, 服务, 生态, 口碑\n"
              "我方: 9, 7, 8, 9, 8\n竞品A: 7, 9, 6, 7, 7\n```\n")
        data = markdown_to_pptx("竞品分析", md, with_images=False)
        z = zipfile.ZipFile(io.BytesIO(data))
        chart_xml = "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )
        self.assertIn("<c:radarChart", chart_xml, "雷达图应渲成原生 radarChart")
        self.assertIn("多维能力对比", chart_xml, "雷达图标题应写进图表")
        self.assertIn("竞品A", chart_xml, "雷达图各对象系列应全部进图（多系列）")
        self.assertNotIn("<c:barChart", chart_xml, "雷达页不应混入柱状图")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_render_stacked_charts_xml(self):
        import io
        import zipfile

        md = ("## 各季度营收构成\n```chart\n类型: 堆积柱状图\n标题: 营收构成\n类别: Q1, Q2, Q3\n"
              "硬件: 60, 80, 90\n软件: 30, 50, 70\n服务: 20, 30, 50\n```\n"
              "## 渠道占比演变\n```chart\n类型: 百分比堆积柱状图\n类别: 2023, 2024, 2025\n"
              "直销: 50, 40, 30\n渠道: 30, 35, 40\n线上: 20, 25, 30\n```\n")
        data = markdown_to_pptx("经营构成", md, with_images=False)
        z = zipfile.ZipFile(io.BytesIO(data))
        chart_xml = "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )
        self.assertIn('<c:grouping val="stacked"', chart_xml, "堆积柱状图应渲成 grouping=stacked")
        self.assertIn('<c:grouping val="percentStacked"', chart_xml, "百分比堆积应渲成 grouping=percentStacked")
        self.assertIn("营收构成", chart_xml, "图表标题应写进图表")
        self.assertIn("服务", chart_xml, "各构成系列都应进图")

    def test_doughnut_collapses_to_single_series(self):
        # 圆环图与饼图同属「构成占比」家族 → 多系列收成第一组（和饼图一致）
        spec = _parse_chart_spec("类型: 圆环图\n类别: a, b\n甲: 1, 2\n乙: 3, 4")
        self.assertEqual(spec["type"], "doughnut")
        self.assertEqual(len(spec["series"]), 1, "圆环图只画一组系列")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_render_doughnut_chart_xml(self):
        import io
        import zipfile

        # 同一份 deck：饼图仍渲成 pieChart（零回归），圆环图渲成 doughnutChart（各自独立、互不串）
        md = ("## 渠道占比\n```chart\n类型: 圆环图\n类别: 直销, 分销, 线上, 代理\n占比: 40, 25, 20, 15\n```\n"
              "## 市场份额\n```chart\n类型: 饼图\n我方=35、甲=28、乙=22、其他=15\n```\n")
        data = markdown_to_pptx("销售结构", md, with_images=False)
        z = zipfile.ZipFile(io.BytesIO(data))
        chart_xml = "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )
        self.assertIn("<c:doughnutChart", chart_xml, "圆环图应渲成原生 doughnutChart")
        self.assertIn("<c:pieChart", chart_xml, "同 deck 的饼图仍应渲成 pieChart（零回归）")
        self.assertIn("直销", chart_xml, "圆环图各切片类别应写进图表")
        self.assertNotIn("<c:barChart", chart_xml, "占比页不应混入柱状图")
        # 自解释标签（切片上直接「类别名＋百分比」，不再让观众对照底部图例认色）
        self.assertIn('<c:showCatName val="1"', chart_xml, "饼图/圆环图切片应直接标类别名")
        self.assertIn('<c:showPercent val="1"', chart_xml, "饼图/圆环图切片应标百分比")
        self.assertNotIn("<c:legend>", chart_xml, "切片已自标类别名，饼图/圆环图不再单独占图例")

    def test_stacked_area_keeps_multi_series(self):
        # 堆积面积图是「各部分上下叠加」→ 多系列必须全部保留（不像饼图/圆环收成一组）
        spec = _parse_chart_spec("类型: 堆积面积图\n类别: Q1, Q2\n硬件: 6,8\n软件: 3,5\n服务: 2,3")
        self.assertEqual(spec["type"], "stacked_area")
        self.assertEqual(len(spec["series"]), 3, "堆积面积图各构成系列应全部保留")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_render_stacked_area_charts_xml(self):
        import io
        import zipfile

        # 同一份 deck：堆积面积=grouping stacked、百分比堆积面积=percentStacked、普通面积仍是 standard（零回归）
        md = ("## 累计营收构成\n```chart\n类型: 堆积面积图\n标题: 累计营收\n类别: Q1, Q2, Q3\n"
              "硬件: 60, 80, 90\n软件: 30, 50, 70\n服务: 20, 30, 50\n```\n"
              "## 收入结构演变\n```chart\n类型: 百分比堆积面积图\n类别: 2023, 2024, 2025\n"
              "直销: 50, 40, 30\n渠道: 30, 35, 40\n线上: 20, 25, 30\n```\n"
              "## 月活趋势\n```chart\n类型: 面积图\n类别: 1月, 2月, 3月\n月活: 12, 18, 25\n```\n")
        data = markdown_to_pptx("经营趋势", md, with_images=False)
        z = zipfile.ZipFile(io.BytesIO(data))
        chart_xml = "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )
        self.assertIn("<c:areaChart", chart_xml, "面积家族应渲成原生 areaChart")
        self.assertIn('<c:grouping val="stacked"', chart_xml, "堆积面积图应渲成 grouping=stacked")
        self.assertIn('<c:grouping val="percentStacked"', chart_xml, "百分比堆积面积应渲成 grouping=percentStacked")
        self.assertIn('<c:grouping val="standard"', chart_xml, "普通面积图仍应是 standard（零回归）")
        self.assertIn("累计营收", chart_xml, "图表标题应写进图表")
        self.assertNotIn("<c:barChart", chart_xml, "面积页不应混入柱状图")

    def test_combo_keeps_multi_series(self):
        # 柱+线组合图＝前面若干柱 + 最后一条线，多系列必须全部保留（不像饼图/圆环收成一组）
        spec = _parse_chart_spec("类型: 柱线组合图\n类别: Q1, Q2, Q3\n营收: 120, 150, 180\n增长率: 0.1, 0.25, 0.2")
        self.assertEqual(spec["type"], "combo")
        self.assertEqual(len(spec["series"]), 2, "组合图各系列全部保留（末条作折线）")
        self.assertEqual([n for n, _ in spec["series"]], ["营收", "增长率"])

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_render_combo_chart_xml(self):
        import io
        import zipfile

        # 柱+线双轴组合：前面系列作柱（主左轴），末条系列作折线（次右轴）。
        # 末条是小数（≤1）→ 次轴/折线标签按百分比；柱仍在左轴用普通数值。
        md = ("## 季度营收与增长率\n```chart\n类型: 柱线组合图\n标题: 季度营收与增长率\n"
              "类别: Q1, Q2, Q3, Q4\n营收(万元): 120, 150, 180, 210\n增长率: 0.10, 0.25, 0.20, 0.17\n```\n")
        data = markdown_to_pptx("经营分析", md, with_images=False)
        z = zipfile.ZipFile(io.BytesIO(data))
        chart_xml = "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )
        self.assertIn("<c:barChart", chart_xml, "组合图的柱系列应渲成原生 barChart")
        self.assertIn("<c:lineChart", chart_xml, "组合图末条系列应渲成原生 lineChart（折线）")
        self.assertEqual(chart_xml.count("<c:valAx"), 2, "双轴组合应有两条数值轴（主左 + 次右）")
        self.assertIn('<c:crosses val="max"', chart_xml, "次数值轴应在右侧（crosses=max）")
        self.assertIn("增长率", chart_xml, "折线系列名应写进图表")
        self.assertIn('formatCode="0%"', chart_xml, "小数折线（≤1）次轴/标签应按百分比显示")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_render_combo_single_series_degrades_safely(self):
        import io
        import zipfile

        # 优雅降级：组合图只给一组数据（凑不齐「柱+线」）→ 不崩、退回普通柱状（barChart、仅一条数值轴），数据不丢
        md = "## 月营收\n```chart\n类型: 组合图\n类别: 1月, 2月, 3月\n营收: 80, 95, 110\n```\n"
        data = markdown_to_pptx("月报", md, with_images=False)
        z = zipfile.ZipFile(io.BytesIO(data))
        chart_xml = "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )
        self.assertIn("<c:barChart", chart_xml, "单系列组合图应安全退回原生 barChart")
        self.assertNotIn("<c:lineChart", chart_xml, "凑不齐柱+线时不应硬画折线")
        self.assertEqual(chart_xml.count("<c:valAx"), 1, "退回普通柱状只应有一条数值轴")
        self.assertIn("营收", chart_xml, "降级后数据系列绝不丢")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_chart_with_control_chars_not_corrupt(self):
        """图表分类标签 / 系列名夹带 XML 非法控制符（抓取数据常见）时：必须剔除后正常出图，
        绝不让 python-pptx 序列化抛 PCDATA invalid Char → 产出打不开的 PPT / 整张图丢掉。"""
        import io
        import zipfile

        from pptx import Presentation

        bel, us = chr(7), chr(31)  # \x07 \x1f：XML 1.0 非法控制符
        md = ("## 季度营收\n```chart\n类型: 柱状图\n标题: 季度营收\n"
              f"类别: 甲{bel}季, 乙季, 丙季\n营收{us}额: 10, 20, 30\n```\n")
        data = markdown_to_pptx("经营分析", md, with_images=False)  # 不抛即过第一关
        Presentation(io.BytesIO(data))  # 能重新打开 = 文件没坏
        z = zipfile.ZipFile(io.BytesIO(data))
        chart_xml = "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )
        self.assertIn("<c:barChart", chart_xml, "控制符剔除后图表照常渲染")
        self.assertIn("甲季", chart_xml, "分类标签去掉控制符后保留可读文字")
        self.assertIn("营收额", chart_xml, "系列名去掉控制符后保留可读文字")
        self.assertNotIn(bel, chart_xml, "非法控制符不得残留进图表 XML")
        self.assertNotIn(us, chart_xml, "非法控制符不得残留进图表 XML")
        self.assertNotIn("_x0007_", chart_xml, "也不应以 _x0007_ 形式漏进图表")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_combo_chart_with_control_chars_keeps_line_series(self):
        """组合图（柱+线，走 OOXML 手术拼 XML）同样要先剔控制符——否则 etree 解析失败、
        折线序列被悄悄丢掉（丢产出）。剔除后柱+线都应在、文件可打开。"""
        import io
        import zipfile

        from pptx import Presentation

        bel = chr(7)
        md = ("## 季度营收与增长率\n```chart\n类型: 柱线组合图\n"
              f"类别: Q1{bel}, Q2, Q3, Q4\n营收: 120, 150, 180, 210\n增长{bel}率: 0.10, 0.25, 0.20, 0.17\n```\n")
        data = markdown_to_pptx("经营分析", md, with_images=False)
        Presentation(io.BytesIO(data))
        z = zipfile.ZipFile(io.BytesIO(data))
        chart_xml = "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )
        self.assertIn("<c:barChart", chart_xml, "组合图柱系列应在")
        self.assertIn("<c:lineChart", chart_xml, "剔控制符后折线序列绝不被悄悄丢掉")
        self.assertIn("增长率", chart_xml, "折线系列名去控制符后保留")
        self.assertNotIn(bel, chart_xml, "非法控制符不得残留进图表 XML")


class TestFunnelPyramid(unittest.TestCase):
    """漏斗 / 金字塔版式（F2-2 版式库扩充）：标题点名「漏斗/转化路径/转化流程」或「金字塔/层级结构」且 3~6 段
    → freeform 梯形带堆叠（漏斗收敛 / 金字塔扩展）。钉死：真渲成梯形(custGeom)且段数对、阶段名+数值落进页、
    配色跟主题、**零回归（无关键词的普通/数字页绝不出现 custGeom）**、关键词门控（同一数字内容仅在标题含漏斗时才走漏斗）。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_funnel_renders_trapezoid_bands(self):
        md = "## 客户转化漏斗\n- 潜在客户：12000\n- 有效线索：3500\n- 商机洽谈：900\n- 成交签约：220\n"
        xml = self._slide_xml(markdown_to_pptx("销售分析", md, with_images=False))
        self.assertEqual(xml.count("<a:custGeom"), 4, "4 段漏斗应渲成 4 个梯形(custGeom)")
        self.assertIn("潜在客户", xml, "阶段名应落进页")
        self.assertIn("12000", xml, "阶段数值应落进页")
        self.assertNotIn("barChart", xml, "漏斗页不应混入图表")
        self.assertNotIn("<a:tbl", xml, "漏斗页不应混入表格")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_pyramid_renders_trapezoid_bands(self):
        md = "## 组织能力金字塔\n- 战略层：方向与目标\n- 管理层：资源与协同\n- 执行层：交付与落地\n"
        xml = self._slide_xml(markdown_to_pptx("组织诊断", md, with_images=False))
        self.assertEqual(xml.count("<a:custGeom"), 3, "3 层金字塔应渲成 3 个梯形(custGeom)")
        self.assertIn("战略层", xml)
        self.assertIn("执行层", xml)

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_funnel_follows_theme_accent(self):
        # 命名主题「清新绿」强调色 2FA567 应落进漏斗第一段填充
        md = "## 转化漏斗\n- 曝光：50000\n- 咨询：8000\n- 成交：500\n"
        xml = self._slide_xml(markdown_to_pptx("增长", md, style="清新绿 健康", with_images=False)).upper()
        self.assertIn("2FA567", xml, "漏斗梯形应使用当前主题强调色（清新绿 2FA567）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_funnel_geom(self):
        # 零回归：不含漏斗/金字塔关键词的普通 PPT，任何页都不该出现 freeform 梯形(custGeom)
        md = "# 公司\n## 简介\n- 专注智能制造\n- 服务全国客户\n## 优势\n- 技术领先\n- 成本可控\n- 交付迅速\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(xml.count("<a:custGeom"), 0, "普通 PPT 不该误出现漏斗/金字塔梯形")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_funnel_keyword_gated_not_stealing_stats(self):
        # 关键词门控：同一批「标签：数值」内容，仅当标题含「漏斗」才走漏斗(custGeom>0)，否则照旧走数字卡(custGeom==0)。
        bullets = "- 客户数：2000\n- 满意度：98%\n- 覆盖城市：120\n"
        as_stats = self._slide_xml(markdown_to_pptx("公司介绍", "## 核心数据\n" + bullets, with_images=False))
        as_funnel = self._slide_xml(markdown_to_pptx("公司介绍", "## 销售漏斗\n" + bullets, with_images=False))
        self.assertEqual(as_stats.count("<a:custGeom"), 0, "无关键词 → 数字卡，不该出现梯形")
        self.assertEqual(as_funnel.count("<a:custGeom"), 3, "标题含『漏斗』→ 同样内容走漏斗梯形")

    @staticmethod
    def _bands_and_texts(data, text_key):
        """从渲好的 .pptx 里取「梯形带最多的那页」(金字塔/漏斗页)的色带与命中 text_key 的文字框，按竖直位置(top)排好。
        色带返回 (top, 顶边宽EMU, 底边宽EMU)——顶/底边宽由 custGeom 顶点的 x 跨度按 bbox 宽换算；文字框返回 (top, 宽EMU)。
        只取梯形带 ≥3 的那页，免把封面/封底的装饰 freeform 误当色带。"""
        import io
        import re as _re

        from pptx import Presentation

        prs = Presentation(io.BytesIO(data))
        best = None  # (色带数, bands, texts)
        for slide in prs.slides:
            bands, texts = [], []
            for sh in slide.shapes:
                xml = sh._element.xml
                txt = ""
                try:
                    if sh.has_text_frame:
                        txt = sh.text_frame.text.strip()
                except Exception:  # noqa: BLE001
                    pass
                if "custGeom" in xml and not txt and sh.width:
                    pts = [(int(x), int(y)) for x, y in
                           _re.findall(r'<a:pt x="(-?\d+)" y="(-?\d+)"', xml)]
                    if len(pts) >= 4:
                        ymin = min(y for _, y in pts)
                        ymax = max(y for _, y in pts)
                        xs = [x for x, _ in pts]
                        span = (max(xs) - min(xs)) or 1
                        topxs = sorted(x for x, y in pts if y == ymin)
                        botxs = sorted(x for x, y in pts if y == ymax)
                        tw = (topxs[-1] - topxs[0]) * sh.width / span if len(topxs) >= 2 else sh.width
                        bw = (botxs[-1] - botxs[0]) * sh.width / span if len(botxs) >= 2 else sh.width
                        bands.append((sh.top, tw, bw))
                elif text_key in txt:
                    texts.append((sh.top, sh.width))
            if len(bands) >= 3 and (best is None or len(bands) > best[0]):
                best = (len(bands), sorted(bands), sorted(texts))
        return (best[1], best[2]) if best else ([], [])

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_pyramid_apex_text_within_narrow_top(self):
        # 回归 #340：金字塔尖顶(最窄层)带描述文字时，文字框绝不超出「窄顶色带」宽度，否则文字飘到色带外的背景上。
        # 旧 bug＝inner_w 的 floor=0.16w 比尖顶顶边 0.14w 还宽 → 顶行每侧戳出 ~0.008w（实测文字框 0.134w>顶边 0.118w）。
        md = ("## 客户价值金字塔\n"
              "- 战略客户：核心大客户，深度共创\n"
              "- 重点客户：稳定贡献，持续复购\n"
              "- 成长客户：潜力培育，逐步放量\n"
              "- 长尾客户：广覆盖，标准化服务\n")
        data = markdown_to_pptx("金字塔", md, with_images=False)
        bands, texts = self._bands_and_texts(data, "战略客户")  # 仅顶层文字含「战略客户」
        self.assertGreaterEqual(len(bands), 4, "4 层金字塔应有 4 条色带")
        self.assertEqual(len(texts), 1, "应只命中顶层那一个文字框")
        apex_top_w = bands[0][1]          # 最上面那条带的顶边宽(=金字塔最窄处)
        apex_text_w = texts[0][1]
        self.assertLessEqual(
            apex_text_w, apex_top_w + 1,
            "顶层文字框宽(%d)不得超过窄顶色带宽(%.0f)，否则文字溢到色带外飘在背景上" % (apex_text_w, apex_top_w))
        # §5d 不丢字：四层名都还在
        full = self._slide_xml(data)
        for name in ("战略客户", "重点客户", "成长客户", "长尾客户"):
            self.assertIn(name, full, "金字塔各层名不可丢")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_funnel_narrow_bottom_text_within_band(self):
        # 同类一起守(#340)：漏斗最窄在底部——底层文字也绝不超出「窄底色带」宽度。漏斗最窄 0.30w>0.16w，
        # floor 仍取 0.16w、本就不溢出；这条把「窄边容纳文字」的不变式给漏斗也钉死，证明 #340 改动没碰坏漏斗。
        md = ("## 用户转化漏斗\n"
              "- 访问官网：12000 人\n"
              "- 注册账号：4800 人\n"
              "- 试用产品：2100 人\n"
              "- 付费转化：860 人\n")
        data = markdown_to_pptx("漏斗", md, with_images=False)
        bands, texts = self._bands_and_texts(data, "付费转化")  # 仅底层文字含「付费转化」
        self.assertGreaterEqual(len(bands), 4, "4 段漏斗应有 4 条色带")
        self.assertEqual(len(texts), 1, "应只命中底层那一个文字框")
        bottom_bot_w = bands[-1][2]       # 最下面那条带的底边宽(=漏斗最窄处)
        bottom_text_w = texts[0][1]
        self.assertLessEqual(
            bottom_text_w, bottom_bot_w + 1,
            "底层文字框宽(%d)不得超过窄底色带宽(%.0f)" % (bottom_text_w, bottom_bot_w))


class TestHubCenterLabel(unittest.TestCase):
    """中心辐射版式（F2-2）核心圆标签萃取 `_hub_center_label`：纯函数、离线。
    「以X为中心/为核心」「围绕X展开/布局/构建/协同/打造」取 X；「X枢纽/X中枢/X辐射」取前缀 X；都取不到回「核心」。"""

    def test_center_word_extraction(self):
        cases = {
            "以用户为中心的产品体系": "用户",
            "以客户为核心的服务网络": "客户",
            "围绕核心业务布局生态": "核心业务",
            "围绕数据中台协同的架构": "数据中台",
            "数据中枢辐射全局": "数据",
            "技术枢纽支撑多元业务": "技术",
            "区域辐射网络": "区域",
            "众星拱月式平台生态": "核心",   # 无中心词 → 兜底「核心」
            "一核多元发展格局": "核心",     # 同上兜底
        }
        for title, expect in cases.items():
            self.assertEqual(_hub_center_label(title), expect, f"标题「{title}」核心词应为「{expect}」")

    def test_center_label_never_empty(self):
        for t in ("", None, "辐射式布局", "以为中心"):  # 退化输入不得崩、不得空
            out = _hub_center_label(t)
            self.assertTrue(isinstance(out, str) and out.strip(), f"「{t}」应回非空字符串")

    def test_center_strips_section_number(self):
        # #336：标题带分节序号（一、/九、/十二、…）时绝不漏进核心圆——「九、中心辐射能力」曾渲成「九、中心」。
        # 先 _strip_section_num 剥号再萃中心词；萃出的「中心/核心」是方位词、不当中心 → 回「核心」。
        self.assertEqual(_hub_center_label("九、中心辐射能力"), "核心")
        self.assertEqual(_hub_center_label("十二、中心辐射能力"), "核心")
        self.assertEqual(_hub_center_label("中心辐射能力"), "核心")          # 无前缀也不让「中心」当中心
        self.assertEqual(_hub_center_label("一、以客户为中心的服务"), "客户")  # 剥号后真实体仍取到
        self.assertEqual(_hub_center_label("九、数据枢纽布局"), "数据")        # 剥号后 X枢纽→X，绝不成「九、数据」
        self.assertNotIn("九", _hub_center_label("九、中心辐射能力"))          # 段号字面绝不漏出


class TestHubLayout(unittest.TestCase):
    """中心辐射版式（F2-2 版式库扩充·2026-06-24）：标题点名「以X为中心/为核心、X枢纽/中枢、辐射、生态圈、
    众星拱月、一核多元/多翼、轮辐/星型」且 3~6 段 → 正中「核心圆」+ 外围卡片圆 + 强调色细连线（拓扑式辐射）。
    钉死：真渲出连接线(cxnSp)且条数＝外围圆数、核心词+外围标签落进页、配色跟主题、**零回归（无关键词页绝不出现 cxnSp）**、
    关键词门控（同一内容仅在标题含辐射类词时才走中心辐射）。连接线 `<p:cxnSp>` 是本版式独有标记，别处版式不产出。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_hub_renders_spokes_with_connectors(self):
        md = ("## 以用户为中心的能力布局\n- 精准触达：多渠道直达\n- 智能服务：7×24 响应\n"
              "- 数据洞察：全链路分析\n- 生态协同：伙伴共建\n")
        xml = self._slide_xml(markdown_to_pptx("产品方案", md, with_images=False))
        self.assertEqual(xml.count("<p:cxnSp"), 4, "4 段中心辐射应渲出 4 条核心→外围连接线")
        self.assertIn("用户", xml, "核心圆标签（用户）应落进页")
        self.assertIn("精准触达", xml, "外围圆标签应落进页")
        self.assertNotIn("barChart", xml, "中心辐射页不应混入图表")
        self.assertNotIn("<a:tbl", xml, "中心辐射页不应混入表格")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_hub_spoke_count_matches_points(self):
        # 6 段 → 6 条连接线；外围圆（OVAL）应为 6 个外围 + 1 个核心 = 7 个椭圆
        md = ("## 数据中枢辐射体系\n- 采集：多源接入\n- 治理：标准统一\n- 计算：实时引擎\n"
              "- 服务：能力开放\n- 安全：全程合规\n- 运营：闭环迭代\n")
        xml = self._slide_xml(markdown_to_pptx("数据平台", md, with_images=False))
        self.assertEqual(xml.count("<p:cxnSp"), 6, "6 段中心辐射应渲出 6 条连接线")
        self.assertGreaterEqual(xml.count("<a:prstGeom prst=\"ellipse\""), 7, "应有 6 外围圆 + 1 核心圆")
        self.assertIn("数据", xml, "核心词（数据）应落进页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_hub_follows_theme_accent(self):
        # 命名主题「清新绿」强调色 2FA567 应落进连接线 / 核心圆描边
        md = ("## 以患者为中心的诊疗网络\n- 预约：在线分诊\n- 就诊：智能导诊\n- 随访：主动关怀\n")
        xml = self._slide_xml(markdown_to_pptx("健康", md, style="清新绿 健康", with_images=False)).upper()
        self.assertIn("2FA567", xml, "中心辐射应使用当前主题强调色（清新绿 2FA567）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_hub_connector(self):
        # 零回归：不含辐射类关键词的普通 PPT（含"核心优势"这种泛"核心"词），任何页都不该出现连接线(cxnSp)
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(xml.count("<p:cxnSp"), 0, "普通 PPT（含『核心优势』）不该误出现中心辐射连接线")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_hub_keyword_gated_not_stealing_grid(self):
        # 关键词门控：同一批清单内容，仅当标题含辐射类词才走中心辐射(cxnSp>0)，否则照旧走宫格/竖卡(cxnSp==0)。
        bullets = "- 研发：持续创新\n- 生产：精益制造\n- 营销：全域增长\n- 服务：贴心保障\n"
        as_grid = self._slide_xml(markdown_to_pptx("公司介绍", "## 四大板块\n" + bullets, with_images=False))
        as_hub = self._slide_xml(markdown_to_pptx("公司介绍", "## 围绕主业协同的四大板块\n" + bullets, with_images=False))
        self.assertEqual(as_grid.count("<p:cxnSp"), 0, "无关键词 → 宫格，不该出现连接线")
        self.assertEqual(as_hub.count("<p:cxnSp"), 4, "标题含『围绕…协同』→ 同样内容走中心辐射")


class TestGaugeLayout(unittest.TestCase):
    """完成度 / 达成率**环形仪表盘**（progress rings·新增版式·2026-07-09）：标题点名「完成度 / 完成率 / 达成率 /
    达标率 / 目标达成 / 完成情况 / 达成情况 / 完成进度 / 进度概览」且 2~5 段、**每段都是「标签 + 百分比」**
    （"完成度：85%""华东 92%"）→ 一排圆环进度盘（浅色底环 DONUT + 强调色进度弧 BLOCK_ARC 按百分比从正上方
    顺时针填充 + 圆心大号百分数 + 环下短标签）。给"完成几成"的进度叙事，比数字卡（只给数字）、条形图（按最大值
    归一比长短、非绝对进度）更直观。钉死：真渲出 BLOCK_ARC 进度弧且条数＝百分比项数、圆心百分数与标签落进页、
    满环(≥100%)退整圈 DONUT（避开 start≈end 退化）、**零回归（无关键词页绝不走仪表盘、照旧数字卡/宫格/双栏）**、
    关键词门控 + 全段百分比双层门控、forced 仅在形状装得下(全段百分比)时才采用。BLOCK_ARC(`prst="blockArc"`)
    是本版式独有标记，别处版式不产出。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    def test_gauge_selected_over_stats_and_zero_regression(self):
        # 唯一真源：标题含「达成率」+ 全段百分比 → gauge（**先于数字卡**）；同批百分比无关键词 → 仍走数字卡（零回归）。
        gauge_pts = [{"text": "华东：92%", "stat": ("92%", "华东")},
                     {"text": "华南：85%", "stat": ("85%", "华南")},
                     {"text": "华北：78%", "stat": ("78%", "华北")}]
        self.assertEqual(_decide_layout("区域达成率总览", gauge_pts)[0], "gauge",
                         "标题含『达成率』+ 全段百分比 → 环形仪表盘（先于数字卡）")
        self.assertEqual(_decide_layout("各区域业绩", gauge_pts)[0], "stats",
                         "无仪表盘关键词 → 照旧数字卡（零回归，绝不误判成仪表盘）")

    def test_gauge_needs_all_percent(self):
        # 全段百分比才触发：混入一条非百分比项 → 不走 gauge（绝不出现空环），回落要点/数字卡。
        mixed = [{"text": "完成度：85%", "stat": ("85%", "完成度")},
                 {"text": "进展顺利", "level": 0},
                 {"text": "达标率：78%", "stat": ("78%", "达标率")}]
        self.assertNotEqual(_decide_layout("完成度概览", mixed)[0], "gauge",
                            "有一条不是百分比 → 不走仪表盘（不产空环）")

    def test_gauge_forced_only_when_fits(self):
        pct3 = [{"text": "完成度：85%"}, {"text": "达成率：92%"}, {"text": "达标率：78%"}]
        self.assertEqual(_decide_layout("随便标题", pct3, forced="仪表盘")[0], "gauge",
                         "forced=仪表盘 且全段百分比 → 采用")
        non = [{"text": "研发"}, {"text": "营销"}, {"text": "交付"}]
        self.assertNotEqual(_decide_layout("随便标题", non, forced="gauge")[0], "gauge",
                            "forced=gauge 但非百分比 → 形状装不下、回落自动判定，绝不硬塞空环")

    def test_pure_layout_forced_always_applies(self):
        """2026-08-31 用户「编辑器里选版式很多不生效，选了都要实际生效」·终裁口径：
        ①可扩行类纯版式（终裁探针实测超容量不丢字的 18 项）显式点选恒采纳；
        ②固定槽位类（quadrant/versus…硬塞会丢内容）与数据形状类（gantt/stats…无数据出空框架）保持严格回落。"""
        pts6 = [{"text": f"要点{i}：第{i}条描述"} for i in range(1, 7)]
        # ①可扩行类：超容量也采纳（终裁探针 18 项实测不丢字）
        for lid in ["twocol", "timeline", "grid", "numbers", "concentric", "hub", "cycle", "venn",
                    "row", "featurecards", "accentcards", "sidebar", "ribboncards", "notecards",
                    "duolist", "framecards", "statement", "cta"]:
            got = _decide_layout("随便标题", pts6, forced=lid)[0]
            self.assertIn(got, (lid, "timeline_h"), f"可扩行类 {lid} 超容量也应采纳（timeline 可变体 timeline_h）")
        # ②固定槽位类：硬塞会丢内容 → 保持严格回落（终裁实测 quadrant n=6 丢要点 5/6）
        self.assertNotEqual(_decide_layout("随便标题", pts6, forced="quadrant")[0], "quadrant",
                            "quadrant=4 槽：6 条硬塞会丢内容 → 回落（前端 layoutOverrideNote 如实告知）")
        self.assertNotEqual(_decide_layout("随便标题", pts6, forced="versus")[0], "versus",
                            "versus=2 槽：6 条硬塞会丢内容 → 回落")
        # ③数据形状类：无对应数据形状信号仍回落（严格闸保留）
        self.assertNotEqual(_decide_layout("随便标题", pts6, forced="gantt")[0], "gantt",
                            "甘特图无「任务:起-止」区间仍回落（空框架防线不动）")
        self.assertNotEqual(_decide_layout("随便标题", pts6, forced="stats")[0], "stats",
                            "数字卡无数字结构仍回落（假数据防线不动）")
        self.assertNotEqual(_decide_layout("随便标题", pts6, forced="columnchart")[0], "columnchart",
                            "柱状图无「标签=数值」仍回落")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_pure_layout_forced_over_capacity_keeps_all_text(self):
        # 可扩行类超容量强制：所有要点文字必须全在（不丢字铁律·终裁探针同款断言）
        for lid in ["twocol", "timeline", "numbers"]:
            md = "## 测试页标题\n版式：" + lid + "\n" + "\n".join(f"- 要点{i}：第{i}条描述" for i in range(1, 7))
            xml = self._slide_xml(markdown_to_pptx("探针", md, with_images=False))
            for i in range(1, 7):
                self.assertIn(f"要点{i}", xml, f"{lid} 超容量强制后第 {i} 条要点必须在版面上（绝不丢内容）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_gauge_renders_arcs_and_percents(self):
        md = "## 上半年目标达成率\n- 销售额：92%\n- 新客户：85%\n- 复购率：78%\n"
        xml = self._slide_xml(markdown_to_pptx("经营简报", md, with_images=False))
        self.assertEqual(xml.count('prst="blockArc"'), 3, "3 段百分比应渲出 3 条环形进度弧(blockArc)")
        self.assertGreaterEqual(xml.count('prst="donut"'), 3, "每盘一圈浅色底环 DONUT")
        self.assertIn("92%", xml, "圆心百分数应落进页")
        self.assertIn("销售额", xml, "环下标签应落进页")
        self.assertNotIn("barChart", xml, "仪表盘页不应混入图表")
        self.assertNotIn("<a:tbl", xml, "仪表盘页不应混入表格")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_gauge_full_ring_uses_donut_not_arc(self):
        # 满环 100% 退整圈 DONUT，避开 start≈end 退化（同页 85% 项仍走 blockArc）。
        md = "## 各项完成度\n- 已交付：100%\n- 已验收：85%\n"
        xml = self._slide_xml(markdown_to_pptx("交付", md, with_images=False))
        self.assertIn("100%", xml, "满环项百分数应落进页")
        self.assertEqual(xml.count('prst="blockArc"'), 1, "100% 项退 DONUT、仅 85% 项用 blockArc")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_gauge_follows_theme_accent(self):
        # 命名主题「清新绿」强调色 2FA567 应落进进度弧填充。
        md = "## 季度完成度\n- 营收：88%\n- 利润：76%\n- 现金流：91%\n"
        xml = self._slide_xml(markdown_to_pptx("经营", md, style="清新绿 经营", with_images=False)).upper()
        self.assertIn("2FA567", xml, "环形进度弧应使用当前主题强调色（清新绿 2FA567）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_gauge_arc(self):
        # 零回归：不含仪表盘关键词的普通 PPT，任何页都不该出现环形进度弧(blockArc)。
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(xml.count('prst="blockArc"'), 0, "普通 PPT 不该出现环形进度弧")


class TestRadarLayout(unittest.TestCase):
    """能力模型 / 综合评估**雷达图**（多维评分·新增版式·2026-07-09）：标题点名「能力模型 / 能力评估 / 综合评估 /
    综合评分 / 胜任力 / 素质模型 / 多维评估 / 多维分析 / 能力画像」且 3~8 段、**每段都是「维度 + 分值(0..100·非
    百分比)」**（"沟通能力 8""专业技术 90"）→ 一张原生可编辑雷达图（蛛网骨架 + 描边多边形 + 顶点标记），复用与
    显式图表**完全同一套** render_chart 出图与主题配色。给多维打分，比一排数字更直观看"强在哪、弱在哪"。钉死：
    真渲出原生 radarChart、维度名落进图、**零回归（无关键词页绝不走雷达、照旧数字卡/宫格/双栏）**、关键词门控 +
    全段可评分双层门控、forced 仅在形状装得下(≥3 段全评分)时才采用、百分比页仍归仪表盘/数字卡（雷达只收非百分比
    纯分值·与完成度环形仪表盘分工不抢）。"""

    @staticmethod
    def _chart_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    def test_radar_selected_over_stats_and_zero_regression(self):
        # 唯一真源：标题含「能力评估」+ 全段维度分值 → radar；同批分值无关键词 → 绝不走雷达（零回归）。
        score_pts = [{"text": "沟通能力 8"}, {"text": "专业技术 9"},
                     {"text": "团队协作 7"}, {"text": "创新能力 6"}]
        self.assertEqual(_decide_layout("团队综合能力评估", score_pts)[0], "radar",
                         "标题含『能力评估』+ 全段维度分值 → 雷达图")
        self.assertNotEqual(_decide_layout("各项数据一览", score_pts)[0], "radar",
                            "无雷达关键词 → 绝不走雷达（零回归）")

    def test_radar_needs_all_scores(self):
        # 全段可评分才触发：混入一条没有分值的项 → 不走 radar（绝不出畸形雷达），回落要点/数字卡。
        mixed = [{"text": "沟通能力 8"}, {"text": "团队氛围融洽"}, {"text": "专业技术 9"}]
        self.assertNotEqual(_decide_layout("胜任力模型", mixed)[0], "radar",
                            "有一条不是维度分值 → 不走雷达（不出畸形图）")

    def test_radar_rejects_percent(self):
        # 百分比归仪表盘/数字卡，雷达只收纯分值：全百分比即便标题像雷达也不该走 radar（两版式分工不抢）。
        pct = [{"text": "沟通 80%"}, {"text": "技术 90%"}, {"text": "协作 70%"}]
        self.assertNotEqual(_decide_layout("综合评估", pct)[0], "radar",
                            "全百分比 → 不走雷达（雷达只收非百分比纯分值）")

    def test_radar_forced_only_when_fits(self):
        s3 = [{"text": "沟通 8"}, {"text": "技术 9"}, {"text": "协作 7"}]
        self.assertEqual(_decide_layout("随便标题", s3, forced="雷达图")[0], "radar",
                         "forced=雷达图 且≥3 段全评分 → 采用")
        non = [{"text": "研发"}, {"text": "营销"}, {"text": "交付"}]
        self.assertNotEqual(_decide_layout("随便标题", non, forced="radar")[0], "radar",
                            "forced=radar 但非评分 → 形状装不下、回落自动判定，绝不硬塞畸形雷达")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_radar_renders_native_radar_chart(self):
        md = "## 候选人胜任力模型\n- 沟通表达 8\n- 专业技术 9\n- 团队协作 7\n- 创新思维 6\n- 抗压能力 8\n"
        data = markdown_to_pptx("人才评估", md, with_images=False)
        chart_xml = self._chart_xml(data)
        self.assertIn("<c:radarChart", chart_xml, "多维评分应渲成原生 radarChart")
        self.assertNotIn("<c:barChart", chart_xml, "雷达页不应混入柱状图")
        self.assertIn("沟通表达", chart_xml, "首维度名应落进图")
        self.assertIn("抗压能力", chart_xml, "末维度名应落进图")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_radar_chart(self):
        # 零回归：不含雷达关键词的普通 PPT，任何页都不该冒出雷达图。
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        chart_xml = self._chart_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertNotIn("<c:radarChart", chart_xml, "普通 PPT 不该出现雷达图")


class TestShareLayout(unittest.TestCase):
    """占比 / 构成 / 份额**构成饼图**（部分-整体·新增版式·2026-07-09）：标题点名「占比 / 构成 / 份额 / 组成 /
    比重」且 2~8 段、**每段都是「类别 + 正数值(可带 %或单位)」**（"华东 35%""线上 60""渠道 A 120万"）→ 一张
    原生可编辑饼图（逐切片上色 + 类别名 + 百分比标签），复用与显式图表**完全同一套** render_chart 出图与主题配色。
    给"市场份额 / 收入构成 / 客户构成"这类页，比逐条列数更直观看"各部分占整体多少"。钉死：真渲出原生 pieChart、
    类别名落进图、**零回归（无关键词页绝不走饼图·照旧数字卡/宫格/双栏）**、关键词门控 + 全段可取值双层门控、
    forced 仅在形状装得下(≥2 段全取值)时才采用、**与完成度环形仪表盘分工**（"完成占比"仍归仪表盘、纯"市场占比"
    才走饼图·gauge 在前优先）。"""

    @staticmethod
    def _chart_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )

    def test_share_selected_over_stats_and_zero_regression(self):
        # 唯一真源：标题含「市场份额」+ 全段类别占比 → share；同批占比无关键词 → 绝不走饼图（零回归）。
        share_pts = [{"text": "华东 35%"}, {"text": "华南 25%"},
                     {"text": "华北 20%"}, {"text": "其他 20%"}]
        self.assertEqual(_decide_layout("各区域市场份额", share_pts)[0], "share",
                         "标题含『市场份额』+ 全段类别占比 → 构成饼图")
        self.assertNotEqual(_decide_layout("各区域数据一览", share_pts)[0], "share",
                            "无饼图关键词 → 绝不走饼图（零回归）")

    def test_share_needs_all_values(self):
        # 全段可取值才触发：混入一条没有数值的项 → 不走 share（绝不出畸形饼图），回落要点/数字卡。
        mixed = [{"text": "线上渠道 45"}, {"text": "线下门店占大头"}, {"text": "电商 30"}]
        self.assertNotEqual(_decide_layout("销售渠道构成", mixed)[0], "share",
                            "有一条不是类别数值 → 不走饼图（不出畸形图）")

    def test_share_gauge_disambiguation(self):
        # 与完成度环形仪表盘分工不抢：同是清一色百分比，"完成占比"归仪表盘（gauge 在前），纯"市场占比"才走饼图。
        pct = [{"text": "华东 35%"}, {"text": "华南 25%"}, {"text": "华北 40%"}]
        self.assertEqual(_decide_layout("各区域完成占比概览", pct)[0], "gauge",
                         "『完成占比』属完成度语义 → 仍走环形仪表盘（gauge 优先）")
        self.assertEqual(_decide_layout("各区域市场占比", pct)[0], "share",
                         "纯『市场占比』属部分-整体 → 走构成饼图")

    def test_share_forced_only_when_fits(self):
        s3 = [{"text": "线上 45"}, {"text": "门店 30"}, {"text": "电商 25"}]
        self.assertEqual(_decide_layout("随便标题", s3, forced="构成饼图")[0], "share",
                         "forced=构成饼图 且≥2 段全取值 → 采用")
        non = [{"text": "研发"}, {"text": "营销"}, {"text": "交付"}]
        self.assertNotEqual(_decide_layout("随便标题", non, forced="share")[0], "share",
                            "forced=share 但非类别数值 → 形状装不下、回落自动判定，绝不硬塞畸形饼图")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_share_renders_native_pie_chart(self):
        md = "## 销售渠道构成\n- 线上渠道 45\n- 门店零售 30\n- 电商平台 25\n"
        data = markdown_to_pptx("渠道分析", md, with_images=False)
        chart_xml = self._chart_xml(data)
        self.assertIn("<c:pieChart", chart_xml, "构成占比应渲成原生 pieChart")
        self.assertNotIn("<c:barChart", chart_xml, "饼图页不应混入柱状图")
        self.assertIn("线上渠道", chart_xml, "首类别名应落进图")
        self.assertIn("电商平台", chart_xml, "末类别名应落进图")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_pie_chart(self):
        # 零回归：不含饼图关键词的普通 PPT，任何页都不该冒出饼图。
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        chart_xml = self._chart_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertNotIn("<c:pieChart", chart_xml, "普通 PPT 不该出现饼图")


class TestChartSeriesColors(unittest.TestCase):
    """图表切片 / 多系列**配色去重补足**（用户 2026-07-13 甘特复核后整套图体检发现的撞色缺陷）。

    根因：深色主题为了让卡片描边发出「鎏金/亮蓝」边光，刻意把 card_border 设成 == accent；个别主题 accent2 又
    == COPPER。老调色板 [GOLD, ACCENT2, CHART_NEUTRAL, CARD_BORDER, COPPER] 第 4 色(card_border) 就与第 1 色
    (accent) 撞成一模一样——**饼图第 4 片绕一圈正好紧挨第 1 片**，两片同为鎏金糊成一团。_chart_series_colors 先按
    十六进制去重(1~3 片/系列与旧调色板逐一相同＝零回归)，4+ 片才按品牌色系派生明暗变体补足、保证任意相邻两片拉得开。"""

    # 深色默认主题下 5 个种子色的真实取值：accent=金、accent2=铜、中性灰、card_border=金(与 accent 撞)、copper=铜(与 accent2 撞)
    DARK_SEED = ["B89A5E", "C9782A", "C8C8C8", "B89A5E", "C9782A"]

    def test_helper_prefix_unchanged_zero_regression(self):
        # 1~3 片/系列（绝大多数图）必须与「去重后的旧调色板前缀」逐一相同——零回归。
        self.assertEqual(_chart_series_colors(self.DARK_SEED, 1), ["B89A5E"])
        self.assertEqual(_chart_series_colors(self.DARK_SEED, 2), ["B89A5E", "C9782A"])
        self.assertEqual(_chart_series_colors(self.DARK_SEED, 3), ["B89A5E", "C9782A", "C8C8C8"])

    def test_helper_dedup_drops_gold_on_gold(self):
        # 去重：card_border(第4)==accent(第1)、copper(第5)==accent2(第2) 都被去掉，第 4 片改用派生色、绝不再 == 第 1 片。
        cols = _chart_series_colors(self.DARK_SEED, 4)
        self.assertEqual(len(cols), 4)
        self.assertNotEqual(cols[0].upper(), cols[3].upper(), "饼图第 4 片绝不能与第 1 片同为鎏金")
        self.assertEqual(len(set(c.upper() for c in cols)), 4, "4 片必须 4 色全不同")

    def test_helper_no_adjacent_collision_including_wrap(self):
        # 饼图相邻切片（含**末片绕回首片**）绝不撞色；一路补到 8 片都要拉得开、且全不重复。
        for n in range(4, 9):
            cols = _chart_series_colors(self.DARK_SEED, n)
            self.assertEqual(len(set(c.upper() for c in cols)), n, f"n={n} 应 {n} 色全不同")
            for i in range(n):
                j = (i + 1) % n  # 环绕相邻
                self.assertNotEqual(cols[i].upper(), cols[j].upper(),
                                    f"n={n} 第 {i} 片与第 {j} 片(环绕)不能同色")

    def test_helper_light_theme_distinct_seed_untouched(self):
        # 浅色主题种子本就 5 色各异（card_border 是浅描边、与 accent 不同）→ 原样返回、一点不动，零回归。
        light_seed = ["E8772E", "C9561A", "827569", "F5DEC9", "C9782A"]  # 暖橙活力（第3色＝该主题辅助字 dim，已调至白底可读的板岩暖灰）
        self.assertEqual(_chart_series_colors(light_seed, 5), light_seed)

    def test_shade_hex_darkens_and_lightens(self):
        self.assertEqual(_shade_hex("808080", -0.5), "404040")   # 压暗一半
        self.assertEqual(_shade_hex("808080", 0.5), "C0C0C0")    # 提亮一半（朝白）
        self.assertEqual(_shade_hex("B89A5E", 0.0), "B89A5E")    # t=0 原样
        self.assertEqual(_shade_hex("bad!!", 0.3), "BAD!!")      # 解析异常不崩、原样大写返回

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_pie_four_slices_render_distinct_colors_end_to_end(self):
        # 端到端（7e）：深色主题真渲一张 4 类占比饼图 → 反读回执确认 4 片 4 色、第 4 片≠第 1 片、相邻不撞。
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        md = "## 销售渠道构成占比\n- 电商平台 38\n- 连锁商超 27\n- 社区团购 22\n- 直播带货 13\n"
        data = markdown_to_pptx("渠道占比", md, with_images=False)
        mani = layout_from_pptx_bytes(data)
        pies = [sh for pg in mani["pages"] for sh in pg.get("shapes", [])
                if sh.get("kind") == "chart" and sh.get("ctype") in ("pie", "doughnut")]
        self.assertTrue(pies, "占比页应渲成原生饼图")
        cols = [c.upper().lstrip("#") for c in (pies[0].get("colors") or [])]
        self.assertEqual(len(cols), 4, "4 类应有 4 片各自的颜色")
        self.assertEqual(len(set(cols)), 4, "4 片颜色必须全不同（不再金对金糊一团）")
        self.assertNotEqual(cols[0], cols[3], "末片绕回来紧挨首片，绝不能同色")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_pie_slice_labels_readable_on_every_slice_dark_and_light(self):
        """端到端（7e）：饼图/圆环图**每片数据标签**都要压在自己那片上读得清——深浅主题皆然。
        根因：老代码给所有切片一个统一标签色 TEXT_LIGHT，切片填充却「明→暗」都有，必在某些片撞明度
        （深色主题白字压浅灰第 3 片 1.67、浅色主题深字压深色第 2 片 1.3~2.1，用户 2026-07-13 图表体检）。
        修法：逐片按「该片自己的填充」取墨色（_ink_for，与全片色块上文字同一套判读逻辑）。此处真渲 pie+doughnut，
        用 python-pptx 回读每片『标签实际字色 vs 该片实际填充』的 WCAG 对比，深色默认 + 三套曾最糟浅色主题全过。"""
        import io
        from pptx import Presentation

        def _lin(c):
            c = c / 255.0
            return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

        def _lum(hexc):
            s = str(hexc or "").lstrip("#")
            r, g, b = int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)
            return 0.2126 * _lin(r) + 0.7152 * _lin(g) + 0.0722 * _lin(b)

        def _contrast(a, b):
            la, lb = _lum(a), _lum(b)
            hi, lo = max(la, lb), min(la, lb)
            return (hi + 0.05) / (lo + 0.05)

        md = ("## 各渠道收入占比\n```chart\ntype: 饼图\n直销=38、线上=27、经销=19、大客户=16\n```\n"
              "## 成本结构\n```chart\ntype: 环形图\n人力=32、原料=28、物流=17、营销=14、其它=9\n```\n")
        checked = 0
        for style in (None, "商务蓝", "咖啡棕", "中式雅致"):  # 深色默认 + 三套曾最糟的浅色主题
            prs = Presentation(io.BytesIO(markdown_to_pptx("图表标签可读", md, style=style, with_images=False)))
            pies = 0
            for slide in prs.slides:
                for sh in slide.shapes:
                    if not getattr(sh, "has_chart", False):
                        continue
                    try:
                        pts = list(sh.chart.series[0].points)
                    except Exception:  # noqa: BLE001
                        continue
                    if not pts:
                        continue
                    pies += 1
                    for idx, pt in enumerate(pts):
                        try:
                            fill = str(pt.format.fill.fore_color.rgb)
                            lbl = str(pt.data_label.font.color.rgb)
                        except Exception:  # noqa: BLE001
                            self.fail(f"style={style} 第{idx+1}片：标签色与填充色都应被逐片显式写出")
                        cr = _contrast(lbl, fill)
                        checked += 1
                        self.assertGreaterEqual(
                            cr, 3.0,
                            f"style={style} 第{idx+1}片 标签#{lbl} 压在切片#{fill} 上对比仅 {cr:.2f}（<3.0 读不清）")
            self.assertGreaterEqual(pies, 2, f"style={style} 应渲出饼图 + 圆环图两张")
        self.assertGreaterEqual(checked, 16, "应至少回读十几片切片标签，样本足够")


class TestCurveLayout(unittest.TestCase):
    """趋势 / 走势**折线图**（时间序列·新增版式·2026-07-09）：标题点名「趋势 / 走势 / 曲线 / 增长曲线 / 变化曲线」
    且 3~12 段、**每段都是「时段 + 数值」**（"1月 120""Q1 320""2024年 3.5"）→ 一张原生可编辑折线图（描边折线 +
    顶点标记 + 坐标轴），复用与显式图表**完全同一套** render_chart 出图与主题配色。给经营/销售页"某指标随时间怎么
    变"，比一排数字或柱子更能看清"走向"。钉死：真渲出原生 lineChart、时段名落进图、**零回归（无关键词页绝不走
    折线、照旧数字卡/宫格/双栏）**、关键词门控 + 全段可取值双层门控、forced 仅在形状装得下(≥3 段全取值)时才采用、
    **与 KPI 业绩看板分工**（看板是"指标：数值+涨跌词"成对卡、需涨跌信号且标题是看板/KPI，折线只收干净的时段数值·
    看板在本级联更前、绝不被折线抢走）。"""

    @staticmethod
    def _chart_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )

    def test_curve_selected_over_stats_and_zero_regression(self):
        # 唯一真源：标题含「趋势」+ 全段时段数值 → curve；同批数值无关键词 → 绝不走折线（零回归）。
        curve_pts = [{"text": "1月 120"}, {"text": "2月 135"},
                     {"text": "3月 150"}, {"text": "4月 168"}]
        self.assertEqual(_decide_layout("月度销售趋势", curve_pts)[0], "curve",
                         "标题含『趋势』+ 全段时段数值 → 折线图")
        self.assertNotEqual(_decide_layout("月度数据一览", curve_pts)[0], "curve",
                            "无折线关键词 → 绝不走折线（零回归）")

    def test_curve_needs_all_values(self):
        # 全段可取值才触发：混入一条没有数值的项 → 不走 curve（绝不出畸形折线），回落要点/数字卡。
        mixed = [{"text": "1月 120"}, {"text": "2月势头强劲"}, {"text": "3月 150"}]
        self.assertNotEqual(_decide_layout("增长走势", mixed)[0], "curve",
                            "有一条不是时段数值 → 不走折线（不出畸形图）")

    def test_curve_rejects_kpi_card_shape(self):
        # 与 KPI 业绩看板分工：看板是"指标：数值+涨跌词"成对卡（非干净时段数值），即便标题含趋势也不该被折线抢走。
        kpi = [{"text": "营收：120 增长"}, {"text": "利润：35 提升"}]
        self.assertNotEqual(_decide_layout("销售趋势", kpi)[0], "curve",
                            "指标+涨跌词的看板卡 → 不走折线（折线只收干净时段数值）")

    def test_curve_yields_to_stat_cards(self):
        # 与数字卡分工·**折线绝不抢数字卡**（钉死 #341 老行为·零回归）：整页经 _parse_outline 后已被 _stat_split
        # 认作大数字卡的页（"Q1：2800 万"带冒号+单位）即便标题含"趋势"也仍走数字卡；折线只接手"裸时段数值、未成卡"
        # 的页（"Q1 2800"空格分隔）。同一标题下唯一差别是"是否已成卡"——铁证折线是按内容形状分工、绝不按标题抢页。
        card_md = "## 季度营收趋势\n- Q1：2800 万\n- Q2：3500 万\n- Q3：4200 万\n- Q4：5100 万\n"
        pg = _parse_outline("测试", card_md)["pages"][0]
        self.assertEqual(_decide_layout(pg.get("title", ""), pg["bullets"])[0], "stats",
                         "已成数字卡的季度营收（带冒号+单位）→ 仍走数字卡，折线绝不抢（零回归）")
        bare_md = "## 季度营收趋势\n- Q1 2800\n- Q2 3500\n- Q3 4200\n- Q4 5100\n"
        pg2 = _parse_outline("测试", bare_md)["pages"][0]
        self.assertEqual(_decide_layout(pg2.get("title", ""), pg2["bullets"])[0], "curve",
                         "同一标题·裸时段数值（空格分隔·未成卡）→ 折线图")

    def test_curve_forced_only_when_fits(self):
        c3 = [{"text": "Q1 320"}, {"text": "Q2 355"}, {"text": "Q3 390"}]
        self.assertEqual(_decide_layout("随便标题", c3, forced="趋势曲线")[0], "curve",
                         "forced=趋势曲线 且≥3 段全取值 → 采用")
        non = [{"text": "研发"}, {"text": "营销"}, {"text": "交付"}]
        self.assertNotEqual(_decide_layout("随便标题", non, forced="curve")[0], "curve",
                            "forced=curve 但非时段数值 → 形状装不下、回落自动判定，绝不硬塞畸形折线")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_curve_renders_native_line_chart(self):
        md = "## 季度营收走势\n- Q1 320\n- Q2 355\n- Q3 390\n- Q4 428\n"
        data = markdown_to_pptx("经营分析", md, with_images=False)
        chart_xml = self._chart_xml(data)
        self.assertIn("<c:lineChart", chart_xml, "时间序列应渲成原生 lineChart")
        self.assertNotIn("<c:barChart", chart_xml, "折线页不应混入柱状图")
        self.assertIn("Q1", chart_xml, "首时段名应落进图")
        self.assertIn("Q4", chart_xml, "末时段名应落进图")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_line_chart(self):
        # 零回归：不含折线关键词的普通 PPT，任何页都不该冒出折线图。
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        chart_xml = self._chart_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertNotIn("<c:lineChart", chart_xml, "普通 PPT 不该出现折线图")


class TestAreaLayout(unittest.TestCase):
    """累计 / 规模**面积图**（时间序列·新增版式·2026-07-09）：标题点名「累计 / 累积 / 规模 / 存量 / 体量 / 总量」
    且 3~12 段、**每段都是「时段 + 数值」**（"2020年 300""Q1 1200"）→ 一张原生可编辑面积图（填充色块 + 坐标轴），
    复用与折线图**完全同一套** render_chart 出图与主题配色，只把图型换成面积。与折线图**同形不同意**：折线看"某指标
    怎么走·方向"，面积看"体量/累计随时间攒到多大·量级"——同一组时段数值，靠标题关键词把两者干净分派、互不相扰。
    钉死：真渲出原生 areaChart（非 lineChart / barChart）、时段名落进图、**零回归**、关键词 + 全段取值 + **未成数字卡**
    三层门控、forced 仅在形状装得下时才采用、与折线图/数字卡各自分工绝不互抢。"""

    @staticmethod
    def _chart_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )

    def test_area_selected_and_zero_regression(self):
        # 标题含「累计/规模」+ 全段时段数值 → area；同批数值无关键词 → 绝不走面积图（零回归）。
        area_pts = [{"text": "2020年 300"}, {"text": "2021年 620"},
                    {"text": "2022年 1100"}, {"text": "2023年 1800"}]
        self.assertEqual(_decide_layout("累计用户规模", area_pts)[0], "area",
                         "标题含『累计/规模』+ 全段时段数值 → 面积图")
        self.assertNotEqual(_decide_layout("用户数据一览", area_pts)[0], "area",
                            "无面积图关键词 → 绝不走面积图（零回归）")

    def test_area_needs_all_values(self):
        # 全段可取值才触发：混入一条没有数值的项 → 不走 area（绝不出畸形图），回落要点/数字卡。
        mixed = [{"text": "2020年 300"}, {"text": "2021年稳步扩张"}, {"text": "2022年 1100"}]
        self.assertNotEqual(_decide_layout("规模增长", mixed)[0], "area",
                            "有一条不是时段数值 → 不走面积图（不出畸形图）")

    def test_area_distinct_from_curve_by_title(self):
        # 与折线图同形不同意：同一组时段数值，标题写「趋势」走折线、写「累计规模」走面积——靠标题关键词干净分派。
        pts = [{"text": "Q1 320"}, {"text": "Q2 620"}, {"text": "Q3 1050"}, {"text": "Q4 1600"}]
        self.assertEqual(_decide_layout("季度营收趋势", pts)[0], "curve",
                         "标题『趋势』→ 折线图（看方向）")
        self.assertEqual(_decide_layout("季度营收累计规模", pts)[0], "area",
                         "标题『累计规模』→ 面积图（看量级）")

    def test_area_yields_to_stat_cards(self):
        # 与数字卡分工·**面积图绝不抢数字卡**（同折线·零回归）：整页经 _parse_outline 后已成大数字卡的页
        # （"Q1：2800 万"带冒号+单位）即便标题含「规模」也仍走数字卡；面积只接手"裸时段数值、未成卡"的页。
        card_md = "## 累计营收规模\n- Q1：2800 万\n- Q2：3500 万\n- Q3：4200 万\n- Q4：5100 万\n"
        pg = _parse_outline("测试", card_md)["pages"][0]
        self.assertEqual(_decide_layout(pg.get("title", ""), pg["bullets"])[0], "stats",
                         "已成数字卡的累计营收（带冒号+单位）→ 仍走数字卡，面积绝不抢（零回归）")
        bare_md = "## 累计营收规模\n- Q1 2800\n- Q2 3500\n- Q3 4200\n- Q4 5100\n"
        pg2 = _parse_outline("测试", bare_md)["pages"][0]
        self.assertEqual(_decide_layout(pg2.get("title", ""), pg2["bullets"])[0], "area",
                         "同一标题·裸时段数值（空格分隔·未成卡）→ 面积图")

    def test_area_forced_only_when_fits(self):
        a3 = [{"text": "2021 500"}, {"text": "2022 900"}, {"text": "2023 1500"}]
        self.assertEqual(_decide_layout("随便标题", a3, forced="面积图")[0], "area",
                         "forced=面积图 且≥3 段全取值 → 采用")
        non = [{"text": "研发"}, {"text": "营销"}, {"text": "交付"}]
        self.assertNotEqual(_decide_layout("随便标题", non, forced="area")[0], "area",
                            "forced=area 但非时段数值 → 形状装不下、回落自动判定，绝不硬塞畸形面积图")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_area_renders_native_area_chart(self):
        md = "## 累计用户规模\n- 2020年 300\n- 2021年 620\n- 2022年 1100\n- 2023年 1800\n"
        data = markdown_to_pptx("经营分析", md, with_images=False)
        chart_xml = self._chart_xml(data)
        self.assertIn("<c:areaChart", chart_xml, "累计/规模时间序列应渲成原生 areaChart")
        self.assertNotIn("<c:lineChart", chart_xml, "面积页不应混入折线图")
        self.assertNotIn("<c:barChart", chart_xml, "面积页不应混入柱状图")
        self.assertIn("2020年", chart_xml, "首时段名应落进图")
        self.assertIn("2023年", chart_xml, "末时段名应落进图")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_area_chart(self):
        # 零回归：不含面积关键词的普通 PPT，任何页都不该冒出面积图。
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        chart_xml = self._chart_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertNotIn("<c:areaChart", chart_xml, "普通 PPT 不该出现面积图")


class TestGanttLayout(unittest.TestCase):
    """甘特图 / 项目排期（形状工期条·新增版式·2026-07-09）：标题点名「甘特 / 排期 / 工期 / 项目计划 / 进度计划 /
    实施计划 / 施工进度 / 时间表 / 工时安排 / 排产」且 2~8 段、**每段都是「任务：起-止工期」**（"需求调研：第1-2周"
    "开发：3月-6月"）→ 一排横向工期条，各条按起止落在**共享时间轴**上（起点错开体现先后、条长即工期、并行上下对齐）。
    与对比条形图 render_bars「都从 0 起、比长短」本质不同：甘特条**起点各异**、比的是"时间占位"。它是**用形状画**的
    （无原生甘特图型），故钉死：真渲出多条工期条（roundRect）+ 任务名 + 时段标注全进页；且——**零回归**、关键词 +
    全段成区间双闸门控、forced 仅在形状装得下时才采用、与既有版式（数字卡/条形/折线/时间线）绝不互抢。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _chart_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )

    def test_gantt_split_parses_ranges(self):
        # _gantt_split：把「任务：起-止」拆成 (名, 起, 止, 显示)；多种写法都认，单点/倒序/无区间符/无冒号 → None。
        # **序数区间规整**（用户 2026-07-13 甘特复核）：带「第」的是序数（第A个单位从 A-1 起算），故起点前挪一格——
        # 「第1-2周」占 [0,2] 满两周、相邻段首尾相接不留空档；无「第」的裸数/月/季/年区间是绝对刻度、原样不挪。
        for txt, name, a, b in [
            ("需求调研：第1-2周", "需求调研", 0.0, 2.0),      # 「第」序数：起点前挪 → 覆盖第1、第2两周
            ("方案设计：第3周-第6周", "方案设计", 2.0, 6.0),   # 「第」序数：第3~第6周 → [2,6]（含第3周整格）
            ("开发实现：3月-9月", "开发实现", 3.0, 9.0),      # 无「第」：绝对刻度，不挪
            ("测试上线：Q3-Q4", "测试上线", 3.0, 4.0),        # 无「第」：不挪
            ("建设期：2020~2023年", "建设期", 2020.0, 2023.0),  # 无「第」：不挪
            ("试运行：第2周至第4周", "试运行", 1.0, 4.0),      # 「第」序数：第2~第4周 → [1,4]
        ]:
            g = _gantt_split(txt)
            self.assertIsNotNone(g, f"{txt!r} 该拆成甘特区间")
            self.assertEqual(g[0], name, f"{txt!r} 任务名应为 {name}")
            self.assertEqual((g[1], g[2]), (a, b), f"{txt!r} 起止应为 {a}-{b}")
        for bad in ["需求调研：第1周", "投入：3人5天", "纯文字没有冒号", "回退：第5-3周", "：第1-2周", "", None, 123]:
            self.assertIsNone(_gantt_split(bad), f"{bad!r} 不该被当甘特区间")

    def test_gantt_selected_and_zero_regression(self):
        # 标题含「排期/甘特」+ 全段任务区间 → gantt；同批数据无关键词 → 绝不走甘特（零回归）。
        pts = [{"text": "需求调研：第1-2周"}, {"text": "方案设计：第3-4周"},
               {"text": "开发实现：第5-9周"}, {"text": "测试上线：第10-12周"}]
        self.assertEqual(_decide_layout("项目排期", pts)[0], "gantt",
                         "标题含『排期』+ 全段任务区间 → 甘特图")
        self.assertEqual(_decide_layout("研发甘特图", pts)[0], "gantt",
                         "标题含『甘特』→ 甘特图")
        self.assertNotEqual(_decide_layout("项目要点一览", pts)[0], "gantt",
                            "无甘特/排期关键词 → 绝不走甘特（零回归）")

    def test_gantt_needs_all_ranges(self):
        # 全段成区间才触发：混入一条非区间项 → 不走甘特（绝不出畸形图），回落要点。
        mixed = [{"text": "需求调研：第1-2周"}, {"text": "方案设计稳步推进"},
                 {"text": "开发实现：第5-9周"}]
        self.assertNotEqual(_decide_layout("项目排期", mixed)[0], "gantt",
                            "有一条不是任务区间 → 不走甘特（不出畸形图）")

    def test_gantt_not_stolen_by_bars_or_stats(self):
        # 甘特行用冒号(非=)故绝不被对比条形图(需=)截走；任务名带数字("阶段1")经 _parse_outline 或许挂 stat，
        # 但 is_gantt 在级联**更前** → 仍走甘特（靠次序取胜·刻意不加 not is_stats·这正是与折线/面积的分工差别）。
        md = "## 实施计划\n- 阶段1：第1-3周\n- 阶段2：第4-6周\n- 阶段3：第7-10周\n"
        pg = _parse_outline("测试", md)["pages"][0]
        self.assertEqual(_decide_layout(pg.get("title", ""), pg["bullets"])[0], "gantt",
                         "带数字任务名经 _parse_outline 后仍走甘特（级联次序取胜）")

    def test_gantt_forced_only_when_fits(self):
        # forced=排期/gantt 且全段成区间 → 采用；塞非区间内容 → 形状装不下、回落自动判定，绝不硬塞畸形甘特。
        fit = [{"text": "调研：第1-2周"}, {"text": "开发：第3-6周"}, {"text": "上线：第7-8周"}]
        self.assertEqual(_decide_layout("随便标题", fit, forced="排期")[0], "gantt",
                         "forced=排期 且全段成区间 → 采用")
        self.assertEqual(_decide_layout("随便标题", fit, forced="gantt")[0], "gantt",
                         "forced=gantt（英文 id）亦认")
        non = [{"text": "研发"}, {"text": "营销"}, {"text": "交付"}]
        self.assertNotEqual(_decide_layout("随便标题", non, forced="gantt")[0], "gantt",
                            "forced=gantt 但非任务区间 → 形状装不下、回落，绝不硬塞畸形甘特")

    def test_gantt_directive_bogus_word_still_dropped(self):
        # 零回归护栏：未支持的版式名（风车图/陀螺图 等虚构名）作『版式：X』指令仍被丢弃、回落自动版式，数据不丢（#341 不破）。
        for word in ("风车图", "陀螺图", "瀑布图"):
            md = f"## 项目排期\n版式：{word}\n- 需求调研：第1-2周\n- 开发实现：第3-6周\n- 测试上线：第7-8周\n"
            ol = _parse_outline("测试", md)
            pg0 = ol["pages"][0]
            self.assertIsNone(pg0.get("layout_hint"), f"版式：{word} 不该误挂 layout_hint")
            # 指令丢掉后，本页仍靠标题『排期』+ 全段区间自动判为甘特（数据一字不丢）。
            self.assertEqual(_decide_layout(pg0.get("title", ""), pg0["bullets"])[0], "gantt",
                             f"丢掉『版式：{word}』后该自动判甘特")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_gantt_renders_bars_and_labels(self):
        # 端到端：真渲出工期条 + 任务名 + 时段标注全进页；且是**形状条**、绝不混进原生柱状/条形图。
        md = ("## 项目排期\n- 需求调研：第1-2周\n- 方案设计：第3-4周\n"
              "- 开发实现：第5-9周\n- 测试上线：第10-12周\n")
        pg = _parse_outline("实施计划", md)["pages"][0]
        self.assertEqual(_decide_layout(pg.get("title", ""), pg["bullets"])[0], "gantt",
                         "该页应先被判为甘特（否则下面的形状断言只是碰巧命中别的版式）")
        data = markdown_to_pptx("实施计划", md, with_images=False)
        xml = self._slide_xml(data)
        for name in ("需求调研", "方案设计", "开发实现", "测试上线"):
            self.assertIn(name, xml, f"任务名 {name} 应落进页")
        for disp in ("第1-2周", "第10-12周"):
            self.assertIn(disp, xml, f"时段标注 {disp} 应落进页")
        self.assertGreaterEqual(xml.count('prst="roundRect"'), 4,
                                "至少 4 条工期条（roundRect）应真渲出")
        self.assertNotIn("<c:barChart", self._chart_xml(data), "甘特是形状条·非原生柱状图")
        self.assertNotIn("<c:lineChart", self._chart_xml(data), "甘特不应混入折线图")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_gantt_labels_stay_within_slide(self):
        # 保真回归（用户 2026-07-11 无头全版式体检抓到）：时间轴最右端那段短工期条，其时段标注若一律
        # 右置会被推出版心右缘（实测「第7-8周」右缘曾达 101.9%）——预览 overflow:hidden 裁掉、成品却在页外，
        # 预览≠成品。钉死：反读真 .pptx，每个文本框都必须落在版心 [0,W]×[0,H] 内（含最右端标注落条左侧的兜底）。
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        md = ("## 项目排期\n- 需求调研：第1-4周\n- 方案设计：第5-9周\n"
              "- 开发实现：第10-14周\n- 测试上线：第15-16周\n")
        pg = _parse_outline("实施计划", md)["pages"][0]
        self.assertEqual(_decide_layout(pg.get("title", ""), pg["bullets"])[0], "gantt",
                         "该页应先被判为甘特（否则下面的越界断言只是碰巧命中别的版式）")
        data = markdown_to_pptx("实施计划", md, with_images=False)
        mani = layout_from_pptx_bytes(data)
        W, H = mani["w"], mani["h"]
        tol = int(W * 0.006)                       # 约 0.6% 容差（吸收整幅背景恰好铺满 W/H 与反锯齿取整）
        saw_far_right_week = False
        for page in mani.get("pages", []):
            for sh in page.get("shapes", []):
                if sh.get("kind") != "text":
                    continue
                x, w = sh.get("x", 0), sh.get("w", 0)
                y, h = sh.get("y", 0), sh.get("h", 0)
                txt = "".join(r.get("t", "") for p in sh.get("paras", [])
                              for r in p.get("runs", []))
                self.assertLessEqual(x + w, W + tol,
                                     "文本框右缘越界版心：%r right=%.1f%%" % (txt, (x + w) / W * 100))
                self.assertGreaterEqual(x, -tol, "文本框左缘越界版心：%r" % txt)
                self.assertLessEqual(y + h, H + tol, "文本框下缘越界版心：%r" % txt)
                self.assertGreaterEqual(y, -tol, "文本框上缘越界版心：%r" % txt)
                if "第15-16周" in txt:
                    saw_far_right_week = True
        self.assertTrue(saw_far_right_week,
                        "最右端那段短工期条的标注『第15-16周』应真渲进页（否则没测到会越界的那条分支）")

    def test_plain_deck_has_no_gantt(self):
        # 零回归：不含甘特关键词的普通页，绝不被判为甘特。
        pg = _parse_outline("公司介绍", "## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n")["pages"][0]
        self.assertNotEqual(_decide_layout(pg.get("title", ""), pg["bullets"])[0], "gantt",
                            "普通 PPT 页不该冒出甘特图")


class TestGanttUnitNormalization(unittest.TestCase):
    """甘特图**混排时间单位**归一（用户 2026-07-13 截图实测「甘特图对应的时间和排版是不准确的·每个项目用时和
    上边的天数不对应」）：一份排期里既有「第X-Y周」任务、又有「45-60天」总体周期时，周数(1~8)与天数(45~60)若共用
    一根自适应轴，周任务会被压到最左端一小截、跟顶部按天走的刻度完全对不上（"第7-8周"落在第 7~8 天而非第 42~56 天）。
    修法＝按各段单位（周7/月30/季91/半年182/年365/天1）折算到「天」这一共同刻度再排布；**单位一致的甘特（全周/
    全月/全年）比例本就正确、原样不动、零回归**。这里钉死：单位识别正确、混排折算到天、单位一致不动、端到端真挪位。"""

    def test_gantt_unit_days_recognizes_units(self):
        # 每单位折合天数：周7 / 月30 / 季·Q91 / 半年182 / 年365；天·日·裸数字按 1（基准）。半年须先于年判、免被「年」抢走。
        cases = [
            ("第1-2周", 7.0), ("3周-6周", 7.0), ("每星期", 7.0), ("週", 7.0),
            ("3月-6月", 30.0),
            ("Q1-Q3", 91.0), ("第2季度", 91.0), ("Q 2", 91.0),
            ("上半年", 182.0),
            ("2020-2023年", 365.0),
            ("45-60天", 1.0), ("3-5日", 1.0), ("45-60", 1.0),
        ]
        for span, want in cases:
            self.assertEqual(_gantt_unit_days(span), want, f"{span!r} 每单位应折合 {want} 天")

    def test_gantt_normalize_mixed_units_to_days(self):
        # 混排（周任务 + 天总期）→ 全部按单位折算到天：第X-Y周×7、45-60天×1；起止显示串一字不改（只挪位置不改标注）。
        # 起止取 _gantt_split 序数规整后的真实值：第1-2周＝[0,2]周、第7-8周＝[6,8]周；45-60天无「第」为基数刻度不挪。
        rows = [
            ("需求调研", 0.0, 2.0, "第1-2周", 7.0),
            ("测试优化", 6.0, 8.0, "第7-8周", 7.0),
            ("总体周期", 45.0, 60.0, "45-60天", 1.0),
        ]
        out = _gantt_normalize_units(rows)
        self.assertEqual((out[0][1], out[0][2]), (0.0, 14.0), "第1-2周 应折成第0-14天（满两周）")
        self.assertEqual((out[1][1], out[1][2]), (42.0, 56.0),
                         "第7-8周 应折成第42-56天（与45-60天总期同刻度、正好落其右段并重叠）")
        self.assertEqual((out[2][1], out[2][2]), (45.0, 60.0), "45-60天 本就是天、不变")
        for src, o in zip(rows, out):
            self.assertEqual(o[3], src[3], "时段显示串不该被改（只挪位置、标注仍读原单位）")

    def test_gantt_uniform_units_unchanged_zero_regression(self):
        # 零回归：单位一致（全周 / 全月）→ 相对比例本就正确、原样返回、一个数都不动。
        # 起止取序数规整后的真实值（第1-2周＝[0,2]…），单位一致时 normalize 应一个数都不动、原样返回。
        weeks = [
            ("A", 0.0, 2.0, "第1-2周", 7.0),
            ("B", 2.0, 4.0, "第3-4周", 7.0),
            ("C", 4.0, 9.0, "第5-9周", 7.0),
        ]
        self.assertEqual(_gantt_normalize_units(weeks), weeks, "全周→原样（零回归）")
        months = [
            ("A", 1.0, 3.0, "1-3月", 30.0),
            ("B", 4.0, 6.0, "4-6月", 30.0),
        ]
        self.assertEqual(_gantt_normalize_units(months), months, "全月→原样（零回归）")
        # 单行 / 空 → 原样返回
        self.assertEqual(_gantt_normalize_units([weeks[0]]), [weeks[0]])
        self.assertEqual(_gantt_normalize_units([]), [])

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_gantt_mixed_units_render_aligns_to_day_axis(self):
        # 端到端保真（复现用户那页）：4 段「第X-Y周」任务 + 一条「45-60天」总体周期同页 → 归一到天后，
        # 晚期的「第7-8周」工期条/标注真的挪到时间轴右段（与 45-60 天刻度对齐、和总体周期重叠），
        # 不再被压在最左端一小截。反读真 .pptx 的形状坐标断言，绝不靠预览。
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        md = ("## 项目实施排期\n- 需求调研：第1-2周\n- 方案设计：第3-4周\n"
              "- 开发实现：第5-6周\n- 测试优化：第7-8周\n- 总体周期：45-60天\n")
        pg = _parse_outline("实施计划", md)["pages"][0]
        self.assertEqual(_decide_layout(pg.get("title", ""), pg["bullets"])[0], "gantt",
                         "该页应先被判为甘特（否则下面的位置断言只是碰巧命中别的版式）")
        data = markdown_to_pptx("实施计划", md, with_images=False)
        mani = layout_from_pptx_bytes(data)
        W = mani["w"]

        def label_center(key):
            for page in mani.get("pages", []):
                for sh in page.get("shapes", []):
                    if sh.get("kind") != "text":
                        continue
                    txt = "".join(r.get("t", "") for p in sh.get("paras", [])
                                  for r in p.get("runs", []))
                    if key in txt:
                        return (sh.get("x", 0) + sh.get("w", 0) / 2) / W
            return None

        c_first = label_center("第1-2周")
        c_late = label_center("第7-8周")
        self.assertIsNotNone(c_first, "『第1-2周』标注应真渲进页")
        self.assertIsNotNone(c_late, "『第7-8周』标注应真渲进页")
        # 归一后周任务沿轴铺开：晚期任务比早期任务明显靠右（挤在一起就是没归一的旧 bug）。
        self.assertGreater(c_late, c_first + 0.15,
                           "『第7-8周』应比『第1-2周』明显靠右（沿天轴铺开），而非和早期任务挤在最左端")
        # 「第7-8周」＝第 42-56 天，落在 [0,60] 天轴的右半、与 45-60 天总体周期重叠。
        self.assertGreater(c_late, 0.5,
                           "『第7-8周』(第42-56天)应落在时间轴右半、与顶部天数刻度对齐")


class TestWaterfallLayout(unittest.TestCase):
    """瀑布图 / 桥图（形状浮动柱·新增版式·2026-07-09）：标题点名「瀑布 / 桥图 / 增减 / 盈亏 / 资金流 / 收支 /
    净额 / 利润桥 / 成本桥」且 3~9 段、**每段都是「标签：[±]数值」**，并且**至少一条带 +/- 号（增减量）+ 至少
    一条不带号（总额）**→ 一排纵向浮动柱：不带号者＝落地柱（自 0 起），带号者＝从上一运行合计接力的浮动柱
    （增鎏金、减铜橙、总额中性灰、柱间细连接线）。与对比条形图/数字卡本质不同：瀑布柱**起点随运行合计浮动**、
    看"从哪来·每项加减多少·到哪去"。它是**用形状画**的（无原生瀑布图型），故钉死：真渲出多条浮动柱（roundRect）+
    标签 + 数值全进页；且——**零回归**、关键词 + 全段成「标签:±值」+ 有增减也有总额三闸门控、forced 仅在形状装得下
    时才采用、与既有版式（数字卡/条形/折线/甘特）绝不互抢（尤其**排在数字卡之前**，靠次序压过 is_stats：带数字标签
    的增减行经 _parse_outline 会被挂成数字卡，但瀑布先命中）。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _chart_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )

    def test_waterfall_split_parses_signed_and_totals(self):
        # _waterfall_split：带 +/- 号 → 增减浮动柱（signed=True）；不带号 → 总额落地柱（signed=False）；
        # 多种写法都认（千分位/万单位/负号全角），无冒号/无数字/纯文字 → None。
        for txt, label, value, signed in [
            ("期初：1000", "期初", 1000.0, False),
            ("新增：+300", "新增", 300.0, True),
            ("流失：-120", "流失", -120.0, True),
            ("期末：1180", "期末", 1180.0, False),
            ("营业收入：+5,000万", "营业收入", 5000.0, True),
            ("净利润：800", "净利润", 800.0, False),
        ]:
            wf = _waterfall_split(txt)
            self.assertIsNotNone(wf, f"{txt!r} 该拆成瀑布项")
            self.assertEqual(wf[0], label, f"{txt!r} 标签应为 {label}")
            self.assertEqual(wf[1], value, f"{txt!r} 数值应为 {value}")
            self.assertEqual(wf[2], signed, f"{txt!r} 显式正负号应为 {signed}")
        for bad in ["纯文字没有冒号", "毛利：一般般", "：+100", "", None, 123]:
            self.assertIsNone(_waterfall_split(bad), f"{bad!r} 不该被当瀑布项")

    def test_waterfall_selected_and_zero_regression(self):
        # 标题含「瀑布/桥图/增减/盈亏…」+ 全段「标签:±值」+ 有增有总 → waterfall；无关键词 → 绝不走瀑布（零回归）。
        pts = [{"text": "期初余额：1000"}, {"text": "新签订单：+420"},
               {"text": "退款流失：-180"}, {"text": "期末余额：1240"}]
        self.assertEqual(_decide_layout("资金增减桥", pts)[0], "waterfall",
                         "标题含『增减/桥』+ 全段带符号数值 → 瀑布图")
        self.assertEqual(_decide_layout("利润瀑布分析", pts)[0], "waterfall",
                         "标题含『瀑布』→ 瀑布图")
        self.assertNotEqual(_decide_layout("资金情况一览", pts)[0], "waterfall",
                            "无瀑布/桥/增减关键词 → 绝不走瀑布（零回归）")

    def test_waterfall_needs_signs_and_total(self):
        # 三闸：①全段成「标签:±值」②至少一条带号（增减）③至少一条不带号（总额）。缺任一 → 不走瀑布。
        # 全不带号（都是总额、无增减）→ 退回数字卡，绝不假装成桥。
        all_totals = [{"text": "研发：1000"}, {"text": "市场：800"}, {"text": "行政：500"}]
        self.assertNotEqual(_decide_layout("成本瀑布", all_totals)[0], "waterfall",
                            "全无 +/- 号（不知增减方向）→ 不画瀑布，退回数字卡")
        # 全带号（都是增减、无总额锚点）→ 不走瀑布（缺落地总额）。
        all_deltas = [{"text": "新增：+300"}, {"text": "流失：-120"}, {"text": "调整：+40"}]
        self.assertNotEqual(_decide_layout("盈亏桥图", all_deltas)[0], "waterfall",
                            "全带 +/- 号、无总额落地柱 → 不走瀑布")
        # 混入一条拆不出「标签:值」的项 → 不走瀑布（绝不出畸形图）。
        mixed = [{"text": "期初：1000"}, {"text": "新增：+300"}, {"text": "一段纯文字说明没有数值"}]
        self.assertNotEqual(_decide_layout("资金增减", mixed)[0], "waterfall",
                            "混入非『标签:值』项 → 不走瀑布")

    def test_waterfall_not_stolen_by_stats(self):
        # 关键·零回归分工：带数字标签的增减行经 _parse_outline 会被 _stat_split 挂成数字卡（is_stats=True），
        # 但瀑布在级联中**排在数字卡之前**，靠次序取胜 → 仍判 waterfall（否则会被数字卡半路截走）。
        md = ("## 利润桥\n- 营业收入：+5000\n- 营业成本：-3200\n"
              "- 期间费用：-800\n- 净利润：1000\n")
        pg = _parse_outline("经营分析", md)["pages"][0]
        # 先证这些行确实被挂了数字卡（否则本测试就失去意义）——至少有若干条带 stat。
        self.assertTrue(any(b.get("stat") for b in pg["bullets"]),
                        "前提：带数字标签的增减行本会被挂成数字卡")
        self.assertEqual(_decide_layout(pg.get("title", ""), pg["bullets"])[0], "waterfall",
                         "瀑布须先于数字卡命中（靠级联次序），绝不被 is_stats 截走")

    def test_waterfall_forced_only_when_fits(self):
        # forced：形状装得下（全段带±值 + 有增有总）才采用；不匹配则忽略、回落——绝不硬塞畸形瀑布。
        pts = [{"text": "期初：1000"}, {"text": "新增：+300"},
               {"text": "流失：-120"}, {"text": "期末：1180"}]
        self.assertEqual(_decide_layout("任意标题", pts, forced="桥图")[0], "waterfall",
                         "forced=桥图 且形状匹配 → 瀑布")
        self.assertEqual(_decide_layout("任意标题", pts, forced="waterfall")[0], "waterfall",
                         "forced=waterfall（英文别名）→ 瀑布")
        plain = [{"text": "第一点说明"}, {"text": "第二点说明"}, {"text": "第三点说明"}]
        self.assertNotEqual(_decide_layout("任意标题", plain, forced="桥图")[0], "waterfall",
                            "forced=桥图 但非『标签:±值』→ 形状装不下、回落，绝不硬塞畸形瀑布")

    def test_waterfall_directive_bogus_word_still_dropped(self):
        # 零回归护栏：**故意不给「瀑布/瀑布图」开直呼别名**（护 #341 及甘特那条「瀑布图当未支持词被丢弃」的老自检）。
        # 「版式：瀑布图」仍应被当未支持词丢弃、回落自动版式；本页靠标题『瀑布』+ 全段带符号自动判 waterfall（数据不丢）。
        md = ("## 利润瀑布\n版式：瀑布图\n- 营业收入：+5000\n- 营业成本：-3200\n- 净利润：1800\n")
        ol = _parse_outline("测试", md)
        pg0 = ol["pages"][0]
        self.assertIsNone(pg0.get("layout_hint"), "版式：瀑布图 不该误挂 layout_hint（护老自检）")
        self.assertEqual(_decide_layout(pg0.get("title", ""), pg0["bullets"])[0], "waterfall",
                         "丢掉『版式：瀑布图』后该靠标题『瀑布』自动判瀑布")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_waterfall_renders_columns_and_labels(self):
        # 端到端：真渲出浮动柱 + 标签 + 数值全进页；且是**形状柱**、绝不混进原生柱状/条形图。
        md = ("## 利润瀑布\n- 营业收入：+5000\n- 营业成本：-3200\n"
              "- 期间费用：-800\n- 净利润：1000\n")
        pg = _parse_outline("经营分析", md)["pages"][0]
        self.assertEqual(_decide_layout(pg.get("title", ""), pg["bullets"])[0], "waterfall",
                         "该页应先被判为瀑布（否则下面的形状断言只是碰巧命中别的版式）")
        data = markdown_to_pptx("经营分析", md, with_images=False)
        xml = self._slide_xml(data)
        for label in ("营业收入", "营业成本", "期间费用", "净利润"):
            self.assertIn(label, xml, f"标签 {label} 应落进页")
        for disp in ("+5000", "-3200", "1000"):
            self.assertIn(disp, xml, f"数值 {disp} 应落进页")
        self.assertGreaterEqual(xml.count('prst="roundRect"'), 4,
                                "至少 4 条浮动柱（roundRect）应真渲出")
        self.assertNotIn("<c:barChart", self._chart_xml(data), "瀑布是形状柱·非原生柱状图")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_waterfall_value_labels_never_on_same_color_bar(self):
        # 回归（2026-07-11）：数值标注（增鎏金/减铜橙）**恒落在柱身之外的页面底色上**，绝不因某柱触顶/触底
        # 被夹回柱身、与同色柱融为一体看不见。旧病根＝正值标注夹底用 plot_y（＝绘图区顶），当某柱高到触顶
        # （hi_v==vmax）时标注被夹到柱顶正上方 0 像素处、整块盖在同色柱上→鎏金字压鎏金柱/铜橙字压铜橙柱不可见。
        # 逐主题反读版面：任一数值标注中心落进「与它同色」的柱内且重叠>15% 即判失败；并顺带钉死不越界。
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        md = ("## 利润瀑布\n版式：增减瀑布图\n- 营业收入：+5000\n- 营业成本：-3200\n"
              "- 期间费用：-800\n- 净利润：1000\n")

        def _rect_overlap(a, b):
            ix0, iy0 = max(a[0], b[0]), max(a[1], b[1])
            ix1, iy1 = min(a[2], b[2]), min(a[3], b[3])
            return 0 if (ix1 <= ix0 or iy1 <= iy0) else (ix1 - ix0) * (iy1 - iy0)

        themes = [s["name"] for s in ppt_style_catalog() if s.get("name")]
        self.assertGreaterEqual(len(themes), 10, "主题目录该有十余种深浅主题")
        checked_labels = 0
        for theme in themes:
            data = markdown_to_pptx("经营分析", md, style=theme, with_images=False)
            mani = layout_from_pptx_bytes(data)
            W, H = mani["w"], mani["h"]
            tol = int(W * 0.006)
            for page in mani.get("pages", []):
                shapes = page.get("shapes", [])
                bars = [(s["x"], s["y"], s["x"] + s["w"], s["y"] + s["h"],
                         (s.get("fill") or "").lstrip("#").upper())
                        for s in shapes if s.get("kind") == "shape" and s.get("fill")]
                for s in shapes:
                    if s.get("kind") != "text":
                        continue
                    txt = "".join(r.get("t", "") for p in s.get("paras", [])
                                  for r in p.get("runs", [])).strip()
                    if not txt.replace("+", "").replace("-", "").replace(",", "").isdigit():
                        continue  # 只查数值标注（+5000 / -3200 / 1000）
                    lcol = None
                    for p in s.get("paras", []):
                        for r in p.get("runs", []):
                            if r.get("color"):
                                lcol = r["color"].lstrip("#").upper()
                    lx0, ly0, lx1, ly1 = s["x"], s["y"], s["x"] + s["w"], s["y"] + s["h"]
                    lcx, lcy = (lx0 + lx1) / 2, (ly0 + ly1) / 2
                    # 不越界
                    self.assertGreaterEqual(lx0, -tol, f"{theme} 标注 {txt!r} 左越界")
                    self.assertLessEqual(lx1, W + tol, f"{theme} 标注 {txt!r} 右越界")
                    self.assertGreaterEqual(ly0, -tol, f"{theme} 标注 {txt!r} 上越界")
                    self.assertLessEqual(ly1, H + tol, f"{theme} 标注 {txt!r} 下越界")
                    # 绝不落进同色柱
                    for (bx0, by0, bx1, by1, bcol) in bars:
                        if bx0 <= lcx <= bx1 and by0 <= lcy <= by1 and lcol == bcol:
                            lab_area = (lx1 - lx0) * (ly1 - ly0) or 1
                            frac = _rect_overlap((lx0, ly0, lx1, ly1), (bx0, by0, bx1, by1)) / lab_area
                            self.assertLessEqual(
                                frac, 0.15,
                                f"{theme} 数值标注 {txt!r}(#{lcol}) 压在同色柱(#{bcol})上、重叠{frac:.0%}→看不见")
                    checked_labels += 1
        self.assertGreaterEqual(checked_labels, len(themes) * 4,
                                "每主题至少 4 个数值标注应被检到（否则断言是空的）")

    def test_plain_deck_has_no_waterfall(self):
        # 零回归：不含瀑布关键词的普通页，绝不被判为瀑布。
        pg = _parse_outline("公司介绍", "## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n")["pages"][0]
        self.assertNotEqual(_decide_layout(pg.get("title", ""), pg["bullets"])[0], "waterfall",
                            "普通 PPT 页不该冒出瀑布图")


class TestBulletLayout(unittest.TestCase):
    """子弹图 / 目标达成条（形状测量条 + 目标刻度线·新增版式·2026-07-09）：标题点名「目标对比 / 对标 / 达成对比 /
    业绩对标 / 实际与目标…」且 2~6 段、**每段都是「指标：实际 / 目标」（冒号后斜杠分两个正数）**→ 每指标一条水平轨：
    实心测量条＝实际值（达标鎏金 / 未达标铜橙、可越过刻度线即超额）、竖刻度线＝目标值、右侧标「实际 / 目标」。与
    完成度环 render_gauge（单个 0..100 完成度）刻意分工：子弹图比的是**实际对目标两个绝对值**、看"做到多少 vs 该做到
    多少（可超额）"。它是**用形状画**的（无原生子弹图型），故钉死：真渲出每指标的轨 + 测量条（roundRect）+ 指标名 +
    实际/目标数值全进页；且——**零回归**：关键词 + 全段成「指标:实际/目标」双闸门控、forced 仅在形状装得下时才采用、
    与既有版式（完成度环/数字卡/条形/双栏）绝不互抢（尤其绝不与完成度环交叉：环认单个百分比、子弹认斜杠两数）。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _chart_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )

    def test_bullet_split_parses_actual_and_target(self):
        # _bullet_split：冒号后**斜杠**分"实际 / 目标"两正数——达标(实际≥目标)、未达标、超额都认；
        # 带词("约820""目标1000")取其中数字；全角斜杠也认。无冒号/无斜杠/三段/负实际/非正目标/无数字 → None。
        for txt, label, actual, target, da, dt in [
            ("销售额：820 / 1000", "销售额", 820.0, 1000.0, "820", "1000"),
            ("满意度：92/95", "满意度", 92.0, 95.0, "92", "95"),
            ("回款额：4800万／6000万", "回款额", 4800.0, 6000.0, "4800万", "6000万"),
            ("达成量：120 / 100", "达成量", 120.0, 100.0, "120", "100"),   # 实际超过目标（超额）
            ("新客户：0 / 500", "新客户", 0.0, 500.0, "0", "500"),          # 实际为 0（起步）也认
        ]:
            b = _bullet_split(txt)
            self.assertIsNotNone(b, f"{txt!r} 该拆成子弹项")
            self.assertEqual(b[0], label, f"{txt!r} 指标名应为 {label}")
            self.assertEqual(b[1], actual, f"{txt!r} 实际值应为 {actual}")
            self.assertEqual(b[2], target, f"{txt!r} 目标值应为 {target}")
            self.assertEqual((b[3], b[4]), (da, dt), f"{txt!r} 显示串应为 {da} / {dt}")
        for bad in ["纯文字没有冒号", "目标：做到极致", "指标：1/2/3", "亏损：-5 / 100",
                    "零目标：50 / 0", "空目标：820 / ", "无冒号 820/1000", "", None, 123]:
            self.assertIsNone(_bullet_split(bad), f"{bad!r} 不该被当子弹项")

    def test_bullet_selected_and_zero_regression(self):
        # 标题含「目标对比/对标/达成对比…」+ 全段「指标:实际/目标」→ bullet；无关键词 → 绝不走子弹（零回归）。
        pts = [{"text": "销售额：820 / 1000"}, {"text": "回款额：4800 / 6000"},
               {"text": "新客户：120 / 100"}]
        self.assertEqual(_decide_layout("目标对比", pts)[0], "bullet",
                         "标题含『目标对比』+ 全段实际/目标 → 子弹图")
        self.assertEqual(_decide_layout("三季度业绩对标", pts)[0], "bullet",
                         "标题含『对标』→ 子弹图")
        self.assertNotEqual(_decide_layout("本季数据一览", pts)[0], "bullet",
                            "无目标对比/对标关键词 → 绝不走子弹（零回归）")

    def test_bullet_needs_all_rows_actual_target(self):
        # 双闸：①标题点名 ②**全段**成「指标:实际/目标」。缺任一 → 不走子弹（绝不出畸形图）。
        mixed = [{"text": "销售额：820 / 1000"}, {"text": "回款额：4800 / 6000"},
                 {"text": "一段纯文字说明没有实际目标"}]
        self.assertNotEqual(_decide_layout("目标对比", mixed)[0], "bullet",
                            "混入非『指标:实际/目标』项 → 不走子弹")
        single = [{"text": "销售额：820"}, {"text": "回款额：4800"}, {"text": "新客户：120"}]
        self.assertNotEqual(_decide_layout("目标对比", single)[0], "bullet",
                            "只有单个数值（无斜杠目标）→ 不走子弹（那是数字卡的活）")

    def test_bullet_division_from_gauge(self):
        # 与完成度环刻意分工·两不相抢：①子弹标题 + 百分比行（无斜杠两数）→ 绝不子弹（结构不符）；
        # ②完成度环标题 + 百分比行 → 仍是完成度环（子弹关键词不含"完成度"，绝不误伤环）。
        pct_rows = [{"text": "华东：85%"}, {"text": "华南：92%"}, {"text": "华北：78%"}]
        self.assertNotEqual(_decide_layout("目标对比", pct_rows)[0], "bullet",
                            "子弹标题但清一色百分比（非斜杠两数）→ 不走子弹")
        self.assertEqual(_decide_layout("区域完成度概览", pct_rows)[0], "gauge",
                         "完成度环标题 + 百分比 → 仍是完成度环（子弹绝不抢环）")
        # 反向：斜杠两数 + 子弹标题 → 子弹（gauge 认不出斜杠两数，绝不误吞）。
        bl_rows = [{"text": "销售额：820 / 1000"}, {"text": "回款额：4800 / 6000"}]
        self.assertEqual(_decide_layout("目标对标", bl_rows)[0], "bullet",
                         "斜杠两数 + 对标标题 → 子弹图（非完成度环）")

    def test_bullet_forced_only_when_fits(self):
        # forced：形状装得下（全段实际/目标）才采用；不匹配则忽略、回落——绝不硬塞畸形子弹。
        pts = [{"text": "销售额：820 / 1000"}, {"text": "回款额：4800 / 6000"},
               {"text": "新客户：120 / 100"}]
        self.assertEqual(_decide_layout("任意标题", pts, forced="子弹图")[0], "bullet",
                         "forced=子弹图 且形状匹配 → 子弹")
        self.assertEqual(_decide_layout("任意标题", pts, forced="bullet")[0], "bullet",
                         "forced=bullet（英文别名）→ 子弹")
        plain = [{"text": "第一点说明"}, {"text": "第二点说明"}, {"text": "第三点说明"}]
        self.assertNotEqual(_decide_layout("任意标题", plain, forced="子弹图")[0], "bullet",
                            "forced=子弹图 但非『指标:实际/目标』→ 形状装不下、回落，绝不硬塞畸形子弹")

    def test_bullet_directive_alias_honored(self):
        # 主动用版式：**「子弹图」是新开的直呼别名**（无老自检占用该词）→「版式：子弹图」应被认出、挂 layout_hint=bullet，
        # 大模型无需把关键词塞进标题也能主动点用子弹图（#331 让版式主动被调用）。
        md = ("## 三季度业绩\n版式：子弹图\n- 销售额：820 / 1000\n- 回款额：4800 / 6000\n- 新客户：120 / 100\n")
        ol = _parse_outline("测试", md)
        pg0 = ol["pages"][0]
        self.assertEqual(pg0.get("layout_hint"), "bullet", "版式：子弹图 应被认出并挂 layout_hint=bullet")
        self.assertEqual(_decide_layout(pg0.get("title", ""), pg0["bullets"], forced=pg0.get("layout_hint"))[0],
                         "bullet", "『版式：子弹图』指令 → 子弹图")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_bullet_renders_track_marker_and_values(self):
        # 端到端：真渲出每指标的轨 + 测量条（roundRect）+ 指标名 + 实际/目标数值全进页；且是**形状条**、绝不混进原生柱状/条形图。
        md = ("## 目标对比\n- 销售额：820 / 1000\n- 回款额：4800 / 6000\n- 新客户：120 / 100\n")
        pg = _parse_outline("经营看板", md)["pages"][0]
        n = len(pg["bullets"])
        self.assertEqual(_decide_layout(pg.get("title", ""), pg["bullets"])[0], "bullet",
                         "该页应先被判为子弹（否则下面的形状断言只是碰巧命中别的版式）")
        data = markdown_to_pptx("经营看板", md, with_images=False)
        xml = self._slide_xml(data)
        for label in ("销售额", "回款额", "新客户"):
            self.assertIn(label, xml, f"指标名 {label} 应落进页")
        for disp in ("820", "1000", "4800", "6000", "120", "100"):
            self.assertIn(disp, xml, f"数值 {disp}（实际或目标）应落进页")
        self.assertGreaterEqual(xml.count('prst="roundRect"'), 2 * n,
                                "每指标至少 2 个 roundRect（轨 + 测量条）应真渲出")
        self.assertNotIn("<c:barChart", self._chart_xml(data), "子弹是形状条·非原生柱状图")

    def test_plain_deck_has_no_bullet(self):
        # 零回归：不含目标对比关键词的普通页，绝不被判为子弹。
        pg = _parse_outline("公司介绍", "## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n")["pages"][0]
        self.assertNotEqual(_decide_layout(pg.get("title", ""), pg["bullets"])[0], "bullet",
                            "普通 PPT 页不该冒出子弹图")


class TestDumbbellLayout(unittest.TestCase):
    """哑铃图 / 连接点对比图（两值对比·连线 + 双圆点·新增版式·2026-07-09）：标题点名「同比 / 环比 / 两期 / 双期 /
    差距 / 落差 / 缺口 / 峰谷…」且 2~6 段、**每段都是「类别：前值 vs 后值」（冒号后用 vs / → / -> 连两个非负数）**→
    每类别一条量程轴：前值铜橙点 + 后值鎏金点 + 两点间连线（连线长即差距），共用一条量程轴比跨类别位置，一眼看清各
    类别"从多少到多少、差距多大"。与子弹图 render_bullet（实际/目标·**斜杠**·实心测量条对目标竖刻度线）刻意分工：
    哑铃两值**对等**（谁大谁小都行、都画点、看"从多少到多少·差距多大"），子弹是"实际对目标·可超额"。它是**用形状画**
    的（无原生哑铃图型），故钉死：真渲出每类别的连线 + 两个圆点（ellipse）+ 类别名 + 前后两值全进页；且——**零回归**：
    关键词 + 全段成「类别:前 vs 后」双闸门控、forced 仅在形状装得下时才采用、与既有版式（子弹图/数字卡/条形/双栏）绝不
    互抢（尤其绝不与子弹图交叉：子弹认斜杠两数·哑铃认 vs 两数，分隔符互斥）。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _chart_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/") and n.endswith(".xml")
        )

    def test_dumbbell_split_parses_two_values(self):
        # _dumbbell_split：冒号后用 **vs / → / ->** 连"前值 / 后值"两非负数——后值可大可小（升/降都认）；带词
        # ("约820""今年960")取其中数字；全角数字/全角逗号也认。无冒号/单值/三段/负值/非数字 → None
        # （分隔符 vs 与子弹图的斜杠、瀑布的 ±、甘特的区间刻意不同，天然不交叉）。
        for txt, label, va, vb, da, db in [
            ("华东：820 vs 960", "华东", 820.0, 960.0, "820", "960"),
            ("客单价：120 → 156", "客单价", 120.0, 156.0, "120", "156"),
            ("复购率：56% vs 48%", "复购率", 56.0, 48.0, "56%", "48%"),   # 后值小于前值（下滑）也认
            ("西区：4800万 vs 6000万", "西区", 4800.0, 6000.0, "4800万", "6000万"),
            ("A：5 -> 8", "A", 5.0, 8.0, "5", "8"),
            ("指数：７ vs ９", "指数", 7.0, 9.0, "7", "9"),                # 全角数字归一
        ]:
            b = _dumbbell_split(txt)
            self.assertIsNotNone(b, f"{txt!r} 该拆成哑铃项")
            self.assertEqual(b[0], label, f"{txt!r} 类别名应为 {label}")
            self.assertEqual(b[1], va, f"{txt!r} 前值应为 {va}")
            self.assertEqual(b[2], vb, f"{txt!r} 后值应为 {vb}")
            self.assertEqual((b[3], b[4]), (da, db), f"{txt!r} 显示串应为 {da} / {db}")
        for bad in ["华东：820", "指标：1 vs 2 vs 3", "亏损：-5 vs 8", "回落：8 vs -3",
                    "无冒号 820 vs 960", "对比：多 vs 少", "", None, 123]:
            self.assertIsNone(_dumbbell_split(bad), f"{bad!r} 不该被当哑铃项")

    def test_dumbbell_selected_and_zero_regression(self):
        # 标题含「同比/环比/两期/差距…」+ 全段「类别:前 vs 后」→ dumbbell；无关键词 → 绝不走哑铃（零回归）。
        pts = [{"text": "华东：820 vs 960"}, {"text": "华南：1200 vs 1350"},
               {"text": "华北：680 vs 720"}]
        self.assertEqual(_decide_layout("各区域同比", pts)[0], "dumbbell",
                         "标题含『同比』+ 全段前 vs 后 → 哑铃图")
        self.assertEqual(_decide_layout("增长缺口", pts)[0], "dumbbell",
                         "标题含『缺口』→ 哑铃图")
        self.assertNotEqual(_decide_layout("本季数据一览", pts)[0], "dumbbell",
                            "无同比/环比/差距等关键词 → 绝不走哑铃（零回归）")

    def test_dumbbell_needs_all_rows_two_values(self):
        # 双闸：①标题点名 ②**全段**成「类别:前 vs 后」。缺任一 → 不走哑铃（绝不出畸形图）。
        mixed = [{"text": "华东：820 vs 960"}, {"text": "华南：1200 vs 1350"},
                 {"text": "一段纯文字说明没有两期数值"}]
        self.assertNotEqual(_decide_layout("各区域同比", mixed)[0], "dumbbell",
                            "混入非『类别:前 vs 后』项 → 不走哑铃")
        single = [{"text": "华东：820"}, {"text": "华南：1200"}, {"text": "华北：680"}]
        self.assertNotEqual(_decide_layout("各区域同比", single)[0], "dumbbell",
                            "只有单个数值（无 vs 后值）→ 不走哑铃（那是数字卡的活）")

    def test_dumbbell_distinct_from_bullet(self):
        # 与子弹图刻意分工·分隔符互斥（哑铃认 vs·子弹认斜杠），绝不交叉误吞。
        vs_rows = [{"text": "华东：820 vs 960"}, {"text": "华南：1200 vs 1350"}]
        slash_rows = [{"text": "销售额：820 / 1000"}, {"text": "回款额：4800 / 6000"}]
        self.assertEqual(_decide_layout("各区域同比", vs_rows)[0], "dumbbell",
                         "同比标题 + vs 两数 → 哑铃图")
        self.assertNotEqual(_decide_layout("各区域同比", slash_rows)[0], "dumbbell",
                            "斜杠两数是子弹图的·哑铃只认 vs/→ 两数，绝不误吞")
        self.assertNotEqual(_decide_layout("目标对比", vs_rows)[0], "bullet",
                            "vs 两数是哑铃图的·子弹只认斜杠两数，绝不误吞")
        # 解析器级互斥（各自只认自己的分隔符）：
        self.assertIsNone(_dumbbell_split("销售额：820 / 1000"), "哑铃解析器不认斜杠（那是子弹的）")
        self.assertIsNone(_bullet_split("华东：820 vs 960"), "子弹解析器不认 vs（那是哑铃的）")

    def test_dumbbell_forced_only_when_fits(self):
        # forced：形状装得下（全段前 vs 后）才采用；不匹配则忽略、回落——绝不硬塞畸形哑铃。
        pts = [{"text": "华东：820 vs 960"}, {"text": "华南：1200 vs 1350"},
               {"text": "华北：680 vs 720"}]
        self.assertEqual(_decide_layout("任意标题", pts, forced="哑铃图")[0], "dumbbell",
                         "forced=哑铃图 且形状匹配 → 哑铃")
        self.assertEqual(_decide_layout("任意标题", pts, forced="dumbbell")[0], "dumbbell",
                         "forced=dumbbell（英文别名）→ 哑铃")
        plain = [{"text": "第一点说明"}, {"text": "第二点说明"}, {"text": "第三点说明"}]
        self.assertNotEqual(_decide_layout("任意标题", plain, forced="哑铃图")[0], "dumbbell",
                            "forced=哑铃图 但非『类别:前 vs 后』→ 形状装不下、回落，绝不硬塞畸形哑铃")

    def test_dumbbell_directive_alias_honored(self):
        # 主动用版式：**「哑铃图」是新开的直呼别名**（无老自检占用该词）→「版式：哑铃图」应被认出、挂 layout_hint=dumbbell，
        # 大模型无需把关键词塞进标题也能主动点用哑铃图（#331 让版式主动被调用）。标题刻意不含哑铃关键词，靠指令生效。
        md = ("## 各区域经营情况\n版式：哑铃图\n- 华东：820 vs 960\n- 华南：1200 vs 1350\n- 华北：680 vs 720\n")
        ol = _parse_outline("测试", md)
        pg0 = ol["pages"][0]
        self.assertEqual(pg0.get("layout_hint"), "dumbbell", "版式：哑铃图 应被认出并挂 layout_hint=dumbbell")
        self.assertEqual(_decide_layout(pg0.get("title", ""), pg0["bullets"], forced=pg0.get("layout_hint"))[0],
                         "dumbbell", "『版式：哑铃图』指令 → 哑铃图")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_dumbbell_renders_dots_and_line(self):
        # 端到端：真渲出每类别的两个圆点（ellipse）+ 轨道（roundRect）+ 类别名 + 前后两值全进页；且是**形状点线**、绝不混进原生柱状图。
        md = ("## 各区域同比\n- 华东：820 vs 960\n- 华南：1200 vs 1350\n- 华北：680 vs 720\n")
        pg = _parse_outline("经营看板", md)["pages"][0]
        n = len(pg["bullets"])
        self.assertEqual(_decide_layout(pg.get("title", ""), pg["bullets"])[0], "dumbbell",
                         "该页应先被判为哑铃（否则下面的形状断言只是碰巧命中别的版式）")
        data = markdown_to_pptx("经营看板", md, with_images=False)
        xml = self._slide_xml(data)
        for label in ("华东", "华南", "华北"):
            self.assertIn(label, xml, f"类别名 {label} 应落进页")
        for disp in ("820", "960", "1200", "1350", "680", "720"):
            self.assertIn(disp, xml, f"数值 {disp}（前值或后值）应落进页")
        self.assertGreaterEqual(xml.count('prst="ellipse"'), 2 * n,
                                "每类别至少 2 个圆点（前值点 + 后值点）应真渲出")
        self.assertGreaterEqual(xml.count('prst="roundRect"'), n,
                                "每类别至少 1 条量程轨（roundRect）应真渲出")
        self.assertNotIn("<c:barChart", self._chart_xml(data), "哑铃是形状点线·非原生柱状图")

    def test_plain_deck_has_no_dumbbell(self):
        # 零回归：不含同比/差距等关键词的普通页，绝不被判为哑铃。
        pg = _parse_outline("公司介绍", "## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n")["pages"][0]
        self.assertNotEqual(_decide_layout(pg.get("title", ""), pg["bullets"])[0], "dumbbell",
                            "普通 PPT 页不该冒出哑铃图")


class TestCycleLayout(unittest.TestCase):
    """循环 / 闭环版式（F2-2 版式库扩充·2026-06-24）：标题点名「循环 / 闭环 / 飞轮 / PDCA / 生命周期 / 循环迭代」
    且 3~6 段 → 环形节点 + 带箭头连线首尾相接（周而复始）。钉死：N 个节点真渲出 N 条**带箭头**连线
    （`<p:cxnSp>` 计数＝N、且 `<a:tailEnd>` 箭头计数＝N——箭头是循环独有、中心辐射不产出）、节点标签落进页、
    配色跟主题、**零回归（无关键词页 0 连线 0 箭头）**、关键词门控（同一内容仅标题含循环类词才走循环）、
    与中心辐射区分（中心辐射有连线但**无箭头**）。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_cycle_renders_arrowed_loop(self):
        md = ("## 质量持续改进的 PDCA 循环\n- 计划：设定目标与方案\n- 执行：按计划落地推进\n"
              "- 检查：对照目标看结果\n- 改进：固化经验再优化\n")
        xml = self._slide_xml(markdown_to_pptx("质量管理", md, with_images=False))
        self.assertEqual(xml.count("<p:cxnSp"), 4, "4 段循环应渲出 4 条首尾相接的连线")
        self.assertEqual(xml.count("<a:tailEnd"), 4, "4 条连线都应带箭头(tailEnd)，循环方向一目了然")
        self.assertIn("计划", xml, "节点标签应落进页")
        self.assertIn("改进", xml, "末节点标签应落进页（闭环回到起点）")
        self.assertNotIn("barChart", xml, "循环页不应混入图表")
        self.assertNotIn("<a:tbl", xml, "循环页不应混入表格")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_cycle_arrow_count_matches_nodes(self):
        # 6 段飞轮 → 6 条带箭头连线（闭环：每节点一条指向下一节点）+ 6 个节点圆
        md = ("## 增长飞轮的六个环节\n- 拉新：多渠道获客\n- 激活：首日好体验\n- 留存：高频强粘性\n"
              "- 变现：提升客单价\n- 推荐：口碑裂变\n- 复购：长期经营\n")
        xml = self._slide_xml(markdown_to_pptx("用户增长", md, with_images=False))
        self.assertEqual(xml.count("<p:cxnSp"), 6, "6 段循环应渲出 6 条连线")
        self.assertEqual(xml.count("<a:tailEnd"), 6, "6 条连线都应带箭头")
        self.assertGreaterEqual(xml.count("<a:prstGeom prst=\"ellipse\""), 6, "应有 6 个节点圆")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_cycle_follows_theme_accent(self):
        # 命名主题「清新绿」：节点用强调色 2FA567、箭头连线用次强调 1F7D4C，两色都应落进页
        md = "## 健康管理闭环\n- 监测：日常数据采集\n- 评估：风险智能分级\n- 干预：个性方案落地\n"
        xml = self._slide_xml(markdown_to_pptx("健康", md, style="清新绿 健康", with_images=False)).upper()
        self.assertIn("2FA567", xml, "循环节点应使用当前主题强调色（清新绿 2FA567）")
        self.assertIn("1F7D4C", xml, "循环箭头连线应使用当前主题次强调色（清新绿 1F7D4C）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_cycle_arrow(self):
        # 零回归：不含循环类关键词的普通 PPT，任何页都不该出现箭头连线
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(xml.count("<p:cxnSp"), 0, "普通 PPT 不该误出现循环连线")
        self.assertEqual(xml.count("<a:tailEnd"), 0, "普通 PPT 不该误出现箭头")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_cycle_keyword_gated_not_stealing_grid(self):
        # 关键词门控：同一批清单内容，仅当标题含循环类词才走循环(cxnSp>0)，否则照旧走宫格/竖卡(cxnSp==0)。
        bullets = "- 研发：持续创新\n- 生产：精益制造\n- 营销：全域增长\n- 服务：贴心保障\n"
        as_grid = self._slide_xml(markdown_to_pptx("公司介绍", "## 四大板块\n" + bullets, with_images=False))
        as_cycle = self._slide_xml(markdown_to_pptx("公司介绍", "## 四大板块的良性循环\n" + bullets, with_images=False))
        self.assertEqual(as_grid.count("<p:cxnSp"), 0, "无关键词 → 宫格，不该出现连线")
        self.assertEqual(as_cycle.count("<p:cxnSp"), 4, "标题含『良性循环』→ 同样内容走循环")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_cycle_distinct_from_hub_by_arrowheads(self):
        # 循环 vs 中心辐射：两者都用连线，但**循环带箭头(tailEnd>0)、中心辐射不带(tailEnd==0)**——靠箭头区分两版式。
        bullets = "- 监测\n- 评估\n- 干预\n- 优化\n"
        hub_xml = self._slide_xml(markdown_to_pptx("健康", "## 以患者为中心的体系\n" + bullets, with_images=False))
        cyc_xml = self._slide_xml(markdown_to_pptx("健康", "## 健康管理闭环\n" + bullets, with_images=False))
        self.assertGreater(hub_xml.count("<p:cxnSp"), 0, "中心辐射应有连线")
        self.assertEqual(hub_xml.count("<a:tailEnd"), 0, "中心辐射连线不带箭头")
        self.assertGreater(cyc_xml.count("<a:tailEnd"), 0, "循环连线带箭头")


class TestCircleLabelFit(unittest.TestCase):
    """圆形节点标签「绝不溢出圆弧」门禁（2026-06-25 修复·真机渲染发现飞轮节点文字冒出圆外）：
    中心辐射 / 循环图的节点是**圆**，圆在偏离圆心的行处被圆弧切窄；旧逻辑按≈整条直径折行、只卡文字高，
    6~10 字标签折成 2~3 行后就冲出圆边。`_circle_text_fit` 改按圆的「内接安全区」折行+缩字号。
    这里用几何判据钉死：折行后的文字块外接矩形**四角都落在圆内**（半对角线 ≤ 半径），谁把折行框改回
    比圆还宽（>直径）就当场红灯；并保证 4 字短标签仍单行、字号不被无谓缩小（不伤既有美观）。"""

    def _corner_within_radius(self, label, diameter):
        """返回折行后文字块外接矩形的「半对角线 / 半径」——≤1 即四角都在圆内、绝不溢出圆弧。"""
        inner_w, fsz, shown = _circle_text_fit(label, diameter)
        # 用**真实每行字数**(min_cpl=1.0)量行数——否则 6.0 的下限会把 2~3 行谎报成 1 行、
        # 几何判据跟着虚低、上屏其实早已溢出（用户 2026-07-02 issue5 根因：旧门禁自己也在用这条谎报，故一直"绿着"没抓住）。
        lines = _lines_at(shown, fsz, inner_w, min_cpl=1.0)   # 用**实际渲染文本**（可能被截断加…）判几何，才是真上屏的样子
        block_h = lines * int(fsz * 1.3 * _EMU_PER_PT)
        half_diag = (inner_w / 2) ** 2 + (block_h / 2) ** 2
        return (half_diag ** 0.5) / (diameter / 2)

    def test_long_labels_stay_inside_circle(self):
        # 真实飞轮 / 辐射里出过事的长标签，跨「小/中/大」三种节点直径都必须整体落在圆内
        labels = ["优质内容吸引用户", "体验提升带来口碑增长", "用户活跃沉淀数据",
                  "数据反哺产品体验", "以客户为中心持续经营"]
        for diameter in (900000, 1065600, 1190000, 1320000):
            for lab in labels:
                ratio = self._corner_within_radius(lab, diameter)
                self.assertLessEqual(
                    ratio, 1.0,
                    f"标签[{lab}]在直径 {diameter} 的圆内折行后冒出圆弧（半对角/半径={ratio:.3f}）")

    def test_short_label_single_line_full_size(self):
        # 4 字短标签（售前咨询/客户成功…）应保持单行、字号不被无谓缩小——修复不能伤既有美观
        for lab in ("售前咨询", "客户成功", "增值服务", "交付实施"):
            inner_w, fsz, shown = _circle_text_fit(lab, 1065600)
            self.assertEqual(shown, lab, f"短标签[{lab}]应整条放进圆内、绝不截断")
            self.assertEqual(_lines_at(shown, fsz, inner_w), 1, f"短标签[{lab}]应单行")
            self.assertEqual(fsz, 15, f"短标签[{lab}]字号应保持最大 15，不被无谓缩小")

    def test_fit_box_never_wider_than_circle(self):
        # 防回归根因：折行框宽必须 < 直径（旧 bug＝框比圆还宽 1.04~1.06 倍 → 文字冲出圆弧）
        for diameter in (700000, 900000, 1190000, 1550000):
            inner_w, _, _ = _circle_text_fit("任意标签内容", diameter)
            self.assertLess(inner_w, diameter, "折行框宽必须窄于圆直径，否则文字会溢出圆弧")

    def test_five_char_names_in_crowded_hub_circle_no_overflow(self):
        # 用户 2026-07-02 issue5 真机复刻：6 节点中枢带图例时外圈圆小(≈直径 771780)，「数据分析师」这类
        # **5 字岗位名**在旧逻辑里被谎报"一行装得下"→字号不缩、上屏折成 2 行冒出圆弧。honest 折行后必须缩到装得下。
        sd = 771780   # render_hub n=6 + 底部图例占高后的外圈圆直径量级
        for lab in ("数据分析师", "视觉设计师", "品牌策略官", "投放操盘手", "公关顾问", "内容主编"):
            ratio = self._corner_within_radius(lab, sd)
            self.assertLessEqual(
                ratio, 1.0,
                f"5 字岗位名[{lab}]在直径 {sd} 的拥挤中枢圆里折行后冒出圆弧（半对角/半径={ratio:.3f}）")
            _, fsz, shown = _circle_text_fit(lab, sd)
            self.assertEqual(shown, lab, f"[{lab}]是短名、应整条显示、绝不截断（缩字号即可容下）")
            self.assertGreaterEqual(fsz, 11, f"[{lab}]字号不得缩到可读下限 11 以下")

    def test_extreme_label_degrades_to_min_font(self):
        # 极端超长标签：到可读下限 11 就不再继续缩（用户 2026-07-02：绝不把字缩到看不清），改**截断加省略号**、绝不崩、绝不溢出。
        long_lab = "这是一个特别特别长以至于很难塞进圆里的节点标签文字"
        inner_w, fsz, shown = _circle_text_fit(long_lab, 1190000)
        self.assertGreaterEqual(fsz, 11, "字号触底即停在可读下限 11、不再无限缩小")
        self.assertLessEqual(fsz, 15, "字号不超过上限 15")
        self.assertTrue(shown.endswith("…"), "触底仍装不下 → 截断加省略号（而不是继续缩字号）")
        self.assertLess(len(shown), len(long_lab), "确实发生了截断、只留装得下的开头")
        self.assertLess(inner_w, 1190000, "折行框仍窄于圆直径")


class TestConcentricLayout(unittest.TestCase):
    """同心圆 / 圈层版式（F2-2 版式库扩充·2026-06-24）：标题点名「圈层 / 同心圆 / 核心圈 / 洋葱模型 / 由内而外」
    且 3~5 段 → 核心圈 + 层层向外包裹的同心圆环带（由内而外）。钉死：N 段真渲出 N-1 个**圆环**
    （`prst="donut"` 计数＝N-1，圆环是同心圆独有标记，别的版式都不产出）+ 1 个核心实心圆（`ellipse`）、
    各层标签落进页、配色按主题在强调色↔次强调色之间渐变、**零回归（无关键词页 0 圆环）**、关键词门控，
    且**与中心辐射区分**：标题「生态圈层」同时含中心辐射词『生态圈』与圈层词『圈层』时，更具体的「圈层」
    意图优先——必须出同心圆（donut>0）、绝不退化成中心辐射（无连线 cxnSp==0）。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_concentric_renders_rings(self):
        md = ("## 平台生态圈层\n- 核心层：自研大模型与数据中台\n- 能力层：开放API与工具链\n"
              "- 应用层：垂直行业解决方案\n- 伙伴层：渠道与集成商协同\n- 生态层：广泛用户与社区共生\n")
        xml = self._slide_xml(markdown_to_pptx("AI平台白皮书", md, with_images=False))
        self.assertEqual(xml.count('prst="donut"'), 4, "5 段圈层应渲出 4 个同心圆环（最内核心是实心圆、不算环）")
        self.assertGreaterEqual(xml.count('prst="ellipse"'), 1, "最内核心层应是 1 个实心圆")
        self.assertIn("核心层", xml, "核心层标签应落进页")
        self.assertIn("生态层", xml, "最外圈标签应落进页")
        self.assertNotIn("barChart", xml, "圈层页不应混入图表")
        self.assertNotIn("<a:tbl", xml, "圈层页不应混入表格")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_concentric_ring_count_matches(self):
        # 3 段「三圈层」→ 2 个圆环 + 1 个核心实心圆
        md = "## 组织的三圈层模型\n- 内圈：核心团队\n- 中圈：协作伙伴\n- 外圈：广泛生态\n"
        xml = self._slide_xml(markdown_to_pptx("组织", md, with_images=False))
        self.assertEqual(xml.count('prst="donut"'), 2, "3 段圈层应渲出 2 个圆环")
        self.assertGreaterEqual(xml.count('prst="ellipse"'), 1, "应有 1 个核心实心圆")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_concentric_follows_theme_accent(self):
        # 命名主题「清新绿」：圆环在强调色 2FA567（核心）↔ 次强调 1F7D4C（最外）之间渐变，两端色都应落进页
        md = "## 同心圆增长模型\n- 核心：产品力\n- 内圈：口碑\n- 中圈：渠道\n- 外圈：品牌\n"
        xml = self._slide_xml(markdown_to_pptx("增长", md, style="清新绿 健康", with_images=False)).upper()
        self.assertIn("2FA567", xml, "核心圈应使用当前主题强调色（清新绿 2FA567）")
        self.assertIn("1F7D4C", xml, "最外圈应使用当前主题次强调色（清新绿 1F7D4C）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_donut(self):
        # 零回归：不含圈层类关键词的普通 PPT，任何页都不该出现同心圆环
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(xml.count('prst="donut"'), 0, "普通 PPT 不该误出现同心圆环")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_concentric_keyword_gated_not_stealing_grid(self):
        # 关键词门控：同一批清单内容，仅当标题含圈层类词才走同心圆(donut>0)，否则照旧走宫格/竖卡(donut==0)。
        bullets = "- 核心：产品\n- 内圈：口碑\n- 中圈：渠道\n- 外圈：品牌\n"
        as_grid = self._slide_xml(markdown_to_pptx("公司介绍", "## 四大板块\n" + bullets, with_images=False))
        as_conc = self._slide_xml(markdown_to_pptx("公司介绍", "## 四大圈层\n" + bullets, with_images=False))
        self.assertEqual(as_grid.count('prst="donut"'), 0, "无关键词 → 宫格，不该出现圆环")
        self.assertEqual(as_conc.count('prst="donut"'), 3, "标题含『圈层』→ 同样内容走同心圆")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_concentric_beats_hub_on_eco_collision(self):
        # 回归锁：标题「平台生态圈层」同时命中中心辐射词『生态圈』与圈层词『圈层』——更具体的圈层意图必须赢。
        # 必须出同心圆（donut>0）、绝不退化成中心辐射（中心辐射会出连线 cxnSp>0；同心圆 0 连线）。
        md = ("## 平台生态圈层\n- 核心层：自研底座\n- 能力层：开放API\n- 应用层：行业方案\n"
              "- 伙伴层：渠道协同\n- 生态层：社区共生\n")
        xml = self._slide_xml(markdown_to_pptx("AI平台白皮书", md, with_images=False))
        self.assertGreater(xml.count('prst="donut"'), 0, "『生态圈层』应走同心圆（圈层意图优先）")
        self.assertEqual(xml.count("<p:cxnSp"), 0, "『生态圈层』不该退化成中心辐射（中心辐射有连线）")


class TestVennLayout(unittest.TestCase):
    """维恩 / 交集版式（F2-2 版式库扩充·2026-06-24）：标题点名「交集 / 维恩 / 共同点 / 交汇点 / 甜蜜点 / 共识区」
    且 2~3 段 → 2~3 个**半透明**强调色圆相互交叠（交叠处自然加深＝"交集 / 共同点"，别的版式都没有交集语义）。
    钉死：N 段真渲出 N 个**半透明圆**（同一 `<p:sp>` 形状块内同时含 `prst="ellipse"` 与 `<a:alpha`＝维恩
    独有标记：交集靠透明叠色，别的版式的圆都不透明）+ 各集合标签落进页、配色按主题取强调色↔次强调色、
    **零回归（无关键词页 0 半透明圆）**、关键词门控，且**与同心圆 / 中心辐射 / 循环区分**：维恩只有半透明叠圆，
    绝无圆环（donut==0）、绝无连线（cxnSp==0）。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _translucent_ellipses(xml):
        # 维恩独有标记：单个形状块内同时含椭圆几何 prst="ellipse" 与半透明 <a:alpha 的形状个数。
        # 裸 <a:alpha 计数不唯一（背景/渐变也注 alpha）；裸 prst="ellipse" 计数也不唯一（辐射/同心核/宫格徽标
        # 都用椭圆）。唯有"半透明的椭圆"这个组合＝维恩交叠圆，普通/宫格/同心圆/辐射版式一律 0。
        import re

        blocks = re.findall(r"<p:sp>.*?</p:sp>", xml, re.S)
        return sum(1 for b in blocks if 'prst="ellipse"' in b and "<a:alpha" in b)

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_venn_renders_circles(self):
        # 3 段「甜蜜点」→ 3 个半透明交叠圆（核心竞争力＝技术∩市场∩团队的三圆交集叙事）
        md = ("## 核心竞争力的甜蜜点\n- 技术能力：自研大模型底座\n- 市场需求：行业刚需场景\n"
              "- 团队基因：产研一体协同\n")
        xml = self._slide_xml(markdown_to_pptx("战略定位", md, with_images=False))
        self.assertEqual(self._translucent_ellipses(xml), 3, "3 段交集应渲出 3 个半透明交叠圆")
        self.assertIn("技术能力", xml, "集合标签应落进页")
        self.assertIn("团队基因", xml, "集合标签应落进页")
        self.assertEqual(xml.count('prst="donut"'), 0, "维恩不该出现同心圆环")
        self.assertEqual(xml.count("<p:cxnSp"), 0, "维恩不该出现连线")
        self.assertNotIn("barChart", xml, "维恩页不应混入图表")
        self.assertNotIn("<a:tbl", xml, "维恩页不应混入表格")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_venn_two_circles(self):
        # 2 段「交集」→ 2 个半透明交叠圆
        md = "## 我们的差异化交集\n- 技术壁垒：自研模型\n- 场景纵深：行业纵深\n"
        xml = self._slide_xml(markdown_to_pptx("竞争策略", md, with_images=False))
        self.assertEqual(self._translucent_ellipses(xml), 2, "2 段交集应渲出 2 个半透明交叠圆")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_venn_follows_theme_accent(self):
        # 命名主题「清新绿」：交叠圆在强调色 2FA567 ↔ 次强调 1F7D4C 之间取色，强调色应落进页
        md = "## 三方共识区\n- 政策导向\n- 市场需求\n- 资本助力\n"
        xml = self._slide_xml(markdown_to_pptx("三方共赢", md, style="清新绿 健康", with_images=False)).upper()
        self.assertIn("2FA567", xml, "交叠圆应使用当前主题强调色（清新绿 2FA567）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_translucent_ellipse(self):
        # 零回归：不含交集类关键词的普通 PPT，任何页都不该出现半透明交叠圆
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._translucent_ellipses(xml), 0, "普通 PPT 不该误出现半透明交叠圆")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_venn_keyword_gated_not_stealing_grid(self):
        # 关键词门控：同一批清单内容（3 段无标签短句，避开双栏），仅当标题含交集类词才走维恩，否则照旧走宫格。
        bullets = "- 技术\n- 市场\n- 团队\n"
        as_grid = self._slide_xml(markdown_to_pptx("公司介绍", "## 核心要素\n" + bullets, with_images=False))
        as_venn = self._slide_xml(markdown_to_pptx("公司介绍", "## 核心交集\n" + bullets, with_images=False))
        self.assertEqual(self._translucent_ellipses(as_grid), 0, "无关键词 → 宫格，不该出现半透明交叠圆")
        self.assertEqual(self._translucent_ellipses(as_venn), 3, "标题含『交集』→ 同样内容走维恩")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_venn_distinct_from_concentric_and_hub(self):
        # 与同心圆/中心辐射/循环区分：维恩只有半透明叠圆，绝无圆环（donut）、绝无连线（cxnSp）。
        md = "## 三方共赢的交汇点\n- 政策导向\n- 市场需求\n- 资本助力\n"
        xml = self._slide_xml(markdown_to_pptx("生态共建", md, with_images=False))
        self.assertGreater(self._translucent_ellipses(xml), 0, "交汇点应走维恩（半透明叠圆）")
        self.assertEqual(xml.count('prst="donut"'), 0, "维恩无圆环")
        self.assertEqual(xml.count("<p:cxnSp"), 0, "维恩无连线")


class TestOrgTreeLayout(unittest.TestCase):
    """组织架构 / 树形层级版式（F2-2 版式库扩充·2026-06-24）：标题点名「组织架构 / 组织结构 / 团队架构 /
    治理结构 / 股权结构 / 汇报关系 / 上下级 / 组织树 / 树形结构」等且 2~6 段 → 一棵母线式组织树：顶部根节点
    圆角实底盒 + 竖干 + 一条横母线 + 各支线垂落 + 底部各子部门圆角卡。
    钉死：org-tree 独有标记＝同一页内**同时**含圆角盒 `prst="roundRect"` 与连线 `<p:cxnSp`（中心辐射 / 循环
    有连线但节点是椭圆、roundRect=0；普通宫格有 roundRect 但无连线 cxnSp=0；同心圆 / 维恩两者皆无）。
    计数确定：roundRect = n+1（根 + n 子）、cxnSp = n+2（竖干 + 横母线 + n 支线）、ellipse = 0。
    另钉根节点标签智能取（剥掉"组织架构 / 治理结构"等尾缀）、带「标签：说明」子项渲成粗标题 + 灰描述、
    配色随主题、零回归、关键词门控、且与中心辐射区分。
    注意「要点」陷阱：封面 H1 与首个 ## 同名会被去重剥成无题项 → 标题落「要点」→ 门控失效，故下方
    每条测试的封面标题都刻意与 ## 段标题不同（真实 PPT 本就如此）。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _is_orgtree(xml):
        # org-tree 独有标记：同一页内**同时**含圆角节点盒 prst="roundRect" 与连线 <p:cxnSp。
        # 辐射 / 循环有 cxnSp 但节点是椭圆（roundRect=0）；宫格有 roundRect 但无连线（cxnSp=0）；
        # 同心圆 / 维恩两者皆无。唯有"roundRect ∧ cxnSp"＝组织树，别的版式一律落空。
        return ("<p:cxnSp" in xml) and ('prst="roundRect"' in xml)

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_orgtree_renders_tree(self):
        # 4 段「组织架构」→ 一棵母线式组织树（根盒 + 横母线 + 4 子盒）
        md = "## 蓝海集团组织架构\n- 技术中心\n- 市场中心\n- 运营中心\n- 财务中心\n"
        xml = self._slide_xml(markdown_to_pptx("企业白皮书", md, with_images=False))
        self.assertTrue(self._is_orgtree(xml), "组织架构标题 + 4 段应渲成组织树")
        self.assertEqual(xml.count('prst="roundRect"'), 5, "根 + 4 子 = 5 个圆角盒")
        self.assertEqual(xml.count("<p:cxnSp"), 6, "竖干 + 横母线 + 4 支线 = 6 条连线")
        self.assertEqual(xml.count('prst="ellipse"'), 0, "组织树不该出现椭圆节点")
        self.assertIn("蓝海集团", xml, "根节点标签应落进页")
        self.assertIn("技术中心", xml, "子部门标签应落进页")
        self.assertIn("财务中心", xml, "子部门标签应落进页")
        self.assertNotIn("barChart", xml, "组织树页不应混入图表")
        self.assertNotIn("<a:tbl", xml, "组织树页不应混入表格")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_orgtree_three_labeled(self):
        # 3 段带「标签：说明」→ 根盒 + 3 子盒，子盒渲成粗标题 + 灰描述
        md = "## 研发团队架构\n- 算法组：模型研发\n- 工程组：平台搭建\n- 产品组：需求设计\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertTrue(self._is_orgtree(xml), "团队架构标题 + 3 段应渲成组织树")
        self.assertEqual(xml.count('prst="roundRect"'), 4, "根 + 3 子 = 4 个圆角盒")
        self.assertEqual(xml.count("<p:cxnSp"), 5, "竖干 + 横母线 + 3 支线 = 5 条连线")
        self.assertIn("算法组", xml, "子项标题应落进页")
        self.assertIn("模型研发", xml, "子项描述（标签：说明 的说明部分）应落进页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_orgtree_themed_root_fill(self):
        # 命名主题「清新绿」：根节点实底盒应使用主题强调色 2FA567（n=5 同样成树）
        md = "## 集团治理结构\n- 股东大会\n- 董事会\n- 监事会\n- 经理层\n- 各事业部\n"
        data = markdown_to_pptx("治理报告", md, style="清新绿 健康", with_images=False)
        xml = self._slide_xml(data)
        self.assertTrue(self._is_orgtree(xml), "治理结构 + 5 段应渲成组织树")
        self.assertEqual(xml.count('prst="roundRect"'), 6, "根 + 5 子 = 6 个圆角盒")
        self.assertEqual(xml.count("<p:cxnSp"), 7, "竖干 + 横母线 + 5 支线 = 7 条连线")
        self.assertIn("2FA567", xml.upper(), "根节点盒应使用当前主题强调色（清新绿 2FA567）")

    def test_org_root_label_extraction(self):
        # 根节点标签智能取：剥掉"组织架构 / 治理结构 / 股权结构 / 架构"等尾缀；
        # 剥光或剥后仍是纯结构词（关系 / 汇报 等）则回落"总部"。纯函数，无需 python-pptx。
        from owlagent_engine.pptxgen import _org_root_label

        self.assertEqual(_org_root_label("蓝海集团组织架构"), "蓝海集团")
        self.assertEqual(_org_root_label("研发团队架构"), "研发团队")
        self.assertEqual(_org_root_label("集团治理结构"), "集团")
        self.assertEqual(_org_root_label("XX公司股权结构"), "XX公司")
        self.assertEqual(_org_root_label("公司组织结构"), "公司")
        self.assertEqual(_org_root_label("组织架构"), "总部")   # 剥光 → 回落
        self.assertEqual(_org_root_label("汇报关系"), "总部")   # 纯结构词 → 回落
        self.assertEqual(_org_root_label("上下级关系"), "总部")

    def test_org_root_strips_section_number(self):
        # #336：标题带分节序号（七、/十一、…）时绝不漏进根节点——「七、组织架构」曾渲成「七、」。
        # 先 _strip_section_num 剥号再剥尾缀；剥光成纯结构词则回「总部」。与 _hub_center_label 共用一处剥号真源。
        from owlagent_engine.pptxgen import _org_root_label
        self.assertEqual(_org_root_label("七、组织架构"), "总部")
        self.assertEqual(_org_root_label("十一、组织架构"), "总部")
        self.assertEqual(_org_root_label("3. 组织架构"), "总部")
        self.assertEqual(_org_root_label("一、蓝海集团组织架构"), "蓝海集团")  # 剥号后主体名仍保留
        self.assertNotIn("七", _org_root_label("七、组织架构"))               # 段号字面绝不漏出

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_is_not_orgtree(self):
        # 零回归：不含组织类关键词的普通 PPT，任何页都不该被误判成组织树（不出连线）
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertNotIn("<p:cxnSp", xml, "普通宫格 PPT 不该出现组织树连线")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_orgtree_keyword_gated(self):
        # 关键词门控：同一批清单内容（4 段短句），仅当标题含组织类词才走组织树，否则照旧走宫格。
        bullets = "- 技术\n- 市场\n- 运营\n- 财务\n"
        as_grid = self._slide_xml(markdown_to_pptx("公司介绍", "## 四大中心\n" + bullets, with_images=False))
        as_org = self._slide_xml(markdown_to_pptx("公司介绍", "## 公司组织架构\n" + bullets, with_images=False))
        self.assertFalse(self._is_orgtree(as_grid), "无关键词 → 宫格，不该出现组织树")
        self.assertTrue(self._is_orgtree(as_org), "标题含『组织架构』→ 同样内容走组织树")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_orgtree_distinct_from_hub(self):
        # 与中心辐射区分：辐射也有连线 cxnSp，但节点是椭圆、无圆角盒（roundRect=0）→ 不是组织树。
        md = "## 以客户为中心的服务体系\n- 售前\n- 售中\n- 售后\n- 回访\n"
        xml = self._slide_xml(markdown_to_pptx("服务体系", md, with_images=False))
        self.assertFalse(self._is_orgtree(xml), "中心辐射不是组织树（节点为椭圆，无圆角节点盒）")
        self.assertEqual(xml.count('prst="roundRect"'), 0, "辐射节点是椭圆，不该有圆角节点盒")


class TestCompareLayout(unittest.TestCase):
    """方案 / 定价对比版式（F2-2 版式库扩充·2026-06-24）：标题点名「套餐 / 定价 / 价目表 / 版本对比 / 方案对比 /
    选型 / 竞品对比」等且 2~4 段 → 并排「方案列」：每列顶部一个强调色圆角页眉条（round2SameRect＝仅上两角圆、
    像价目表列头）压在白底卡上，列头放方案名（白字加粗），卡内逐条列出卖点 / 功能（"标签：说明"的说明按、，/／
    切成要点行）。含"推荐 / 热门 / 首选 / 旗舰"字样的那列用次强调色页眉 + 描边加重突出。
    钉死：compare 独有标记＝`prst="round2SameRect"`（别处版式都不产出"仅上两角圆"的矩形），计数 = n（列数）；
    配色随主题、推荐列高亮、**零回归（普通页 0 个页眉条）**、**关键词门控且不抢双栏**（无关键词的带标签清单仍走双栏）、
    **与原生表格区分**（"套餐对比"表格页是 `<a:tbl>` 数据网格、0 个页眉条）。
    注意「要点」陷阱：封面 H1 与首个 ## 同名会被去重剥成无题项 → 标题落「要点」→ 门控失效，故每条测试封面标题
    都刻意与 ## 段标题不同。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _headers(xml):
        # compare 独有标记：仅上方两角圆的页眉条 round2SameRect 的个数＝并排方案列数。
        # 普通宫格/竖卡用 roundRect（四角圆）、根节点也用 roundRect，都不会产出 round2SameRect；
        # 唯有方案对比列头用它，故这个计数干净地＝列数、别处一律 0。
        return xml.count('prst="round2SameRect"')

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_compare_renders_columns(self):
        # 3 段「套餐方案」→ 3 个并排方案列（各一个 round2SameRect 页眉条）
        md = ("## 三大套餐方案\n- 基础版：5个账号、10GB空间、邮件支持\n"
              "- 专业版：20个账号、100GB空间、电话支持\n- 旗舰版：无限账号、1TB空间、专属经理\n")
        xml = self._slide_xml(markdown_to_pptx("产品定价", md, with_images=False))
        self.assertEqual(self._headers(xml), 3, "3 个套餐应渲出 3 个方案列页眉条")
        self.assertIn("基础版", xml, "方案名应落进页")
        self.assertIn("旗舰版", xml, "方案名应落进页")
        self.assertIn("电话支持", xml, "方案卖点（说明切出的要点）应落进页")
        self.assertNotIn("barChart", xml, "方案对比页不应混入图表")
        self.assertNotIn("<a:tbl", xml, "方案对比页是并排列、不是原生表格")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_compare_two_columns(self):
        # 2 段「方案对比」→ 2 个并排方案列
        md = "## 两种部署方案对比\n- 标准版：单机部署、社区支持\n- 企业版：集群部署、SLA保障\n"
        xml = self._slide_xml(markdown_to_pptx("选型", md, with_images=False))
        self.assertEqual(self._headers(xml), 2, "2 个方案应渲出 2 个方案列页眉条")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_compare_four_columns(self):
        # 4 段「选型」→ 4 个并排方案列（无标签短句也成列，列头即方案名）
        md = "## 四种方案选型\n- 自建机房\n- 公有云\n- 私有云\n- 混合云\n"
        xml = self._slide_xml(markdown_to_pptx("采购", md, with_images=False))
        self.assertEqual(self._headers(xml), 4, "4 个方案应渲出 4 个方案列页眉条")
        self.assertIn("混合云", xml, "方案名应落进列头")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_compare_recommended_highlight(self):
        # 仅显式"推荐 / 热门 / 首选"列用次强调色（默认主题次强调＝铜橙 C9782A）高亮；
        # 档位名（基础 / 专业 / 旗舰版）本身不触发高亮；无高亮词的方案对比页则一律强调色、不出铜橙。
        rec = self._slide_xml(markdown_to_pptx(
            "产品定价", "## 三大套餐方案\n- 基础版：基础功能\n- 专业版（推荐）：进阶功能\n- 旗舰版：全部功能\n",
            with_images=False)).upper()
        plain = self._slide_xml(markdown_to_pptx(
            "采购", "## 四种方案选型\n- 自建机房\n- 公有云\n- 私有云\n- 混合云\n",
            with_images=False)).upper()
        self.assertIn("C9782A", rec, "含『推荐』的列应用次强调色（铜橙 C9782A）高亮")
        self.assertNotIn("C9782A", plain, "无推荐词的方案对比页不该出现铜橙高亮（零误高亮）")
        # 档位名『旗舰』本身不该触发高亮：三档全无显式推荐词时，不出现铜橙次强调色。
        no_rec = self._slide_xml(markdown_to_pptx(
            "产品定价", "## 三大套餐方案\n- 基础版：基础功能\n- 专业版：进阶功能\n- 旗舰版：全部功能\n",
            with_images=False)).upper()
        self.assertNotIn("C9782A", no_rec, "档位名『旗舰』不该误触发高亮（仅显式推荐词才高亮）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_compare_follows_theme_accent(self):
        # 命名主题「清新绿」：方案列页眉条应使用主题强调色 2FA567
        # 各档位为多特性清单（非单一数字），故走方案对比列而非数字卡（数字卡只在整页皆为单值时出）。
        md = ("## 会员套餐选择\n"
              "- 月卡：30天权益、基础功能、社区支持\n"
              "- 季卡：90天权益、9折优惠、优先客服\n"
              "- 年卡：365天权益、7折优惠、专属客服\n")
        raw = self._slide_xml(markdown_to_pptx("会员", md, style="清新绿 健康", with_images=False))
        self.assertGreater(self._headers(raw), 0, "应走方案对比")
        self.assertIn("2FA567", raw.upper(), "方案列页眉条应使用当前主题强调色（清新绿 2FA567）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_compare_header(self):
        # 零回归：不含套餐 / 对比类关键词的普通 PPT，任何页都不该出现方案列页眉条
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._headers(xml), 0, "普通 PPT 不该误出现方案列页眉条")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_compare_keyword_gated_not_stealing_twocol(self):
        # 关键词门控且不抢双栏：同一批带标签的 3 段清单，仅当标题含套餐 / 对比类词才走方案对比，否则照旧走并列双栏。
        bullets = "- 技术：自研引擎\n- 产品：体验领先\n- 服务：7x24\n"
        as_twocol = self._slide_xml(markdown_to_pptx("公司介绍", "## 我们的能力\n" + bullets, with_images=False))
        as_cmp = self._slide_xml(markdown_to_pptx("公司介绍", "## 三大方案对比\n" + bullets, with_images=False))
        self.assertEqual(self._headers(as_twocol), 0, "无关键词 → 并列双栏，不该出现方案列页眉条")
        self.assertEqual(self._headers(as_cmp), 3, "标题含『方案对比』→ 同样内容走方案对比（3 列）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_compare_distinct_from_native_table(self):
        # 与原生表格区分：标题"套餐对比"但内容是 |表格| → 走原生可编辑表格（<a:tbl>），绝不被方案对比截走（页眉条 0）。
        md = ("## 套餐对比\n| 套餐 | 价格 | 名额 |\n| --- | --- | --- |\n"
              "| 基础版 | 99元 | 10人 |\n| 旗舰版 | 999元 | 不限 |\n")
        xml = self._slide_xml(markdown_to_pptx("套餐对比表", md, with_images=False))
        self.assertIn("<a:tbl", xml, "表格内容应渲成原生可编辑表格")
        self.assertEqual(self._headers(xml), 0, "表格页不该出现方案列页眉条（方案对比只截走清单段、不碰表格）")


class TestChainLayout(unittest.TestCase):
    """流程箭头链 / 价值链版式（F2-2 版式库扩充·2026-06-24）：标题点名「价值链 / 产业链 / 供应链 / 业务链 /
    上下游 / 链条」等且 3~6 段 → 首尾相扣的横向箭头链：首段五边形(homePlate＝左平右尖)起头、其余 V 形箭头
    (chevron＝左凹右尖)逐段咬合，连成从左到右的有向链条；每段一个强调色箭头 + 居中环节名（墨色按填充亮度自动取
    ＝亮箭头落深墨、暗箭头落白墨），相邻段鎏金 / 次强调色交替；可带"环节：说明"——说明落在箭头正下方小注。
    钉死：chain 独有标记＝`prst="chevron"`（计数 = n-1）+ `prst="homePlate"`（计数 = 1，首段五边形）；
    墨色亮度自动取（纯函数）、配色随主题、**零回归（普通页 0 个箭头）**、**关键词门控且先于时间线 / 宫格**
    （"供应链的五大环节"走横向箭头链而非竖向时间线 / 宫格）、注解随环节落位。
    注意「要点」陷阱：封面 H1 与首个 ## 同名会被去重剥成无题项 → 标题落「要点」→ 门控失效，故每条测试封面标题
    都刻意与 ## 段标题不同。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _arrows(xml):
        # chain 独有标记：chevron(V 形箭头) 个数＝n-1、homePlate(五边形起头) 个数＝1。
        # 别处版式都不产出 chevron / homePlate（funnel 用 freeform 梯形、orgtree 用 roundRect+cxnSp、
        # compare 用 round2SameRect、宫格/竖卡用 roundRect），故这两个计数干净地标识箭头链。
        return xml.count('prst="chevron"'), xml.count('prst="homePlate"')

    def test_ink_for_luminance(self):
        # 墨色按填充亮度自动取：亮色（鎏金 / 铜橙 / 亮绿 / 青 / 红）落深墨、暗色（深绿 / 深蓝）落白墨——
        # 纯函数、不依赖 pptx；保证箭头压任意强调色上字都读得清。
        from owlagent_engine.pptxgen import _ink_for

        for bright in ("D4A24B", "C9782A", "2FA567", "27C2D6", "E0524D"):
            self.assertEqual(_ink_for(bright), "1A2230", bright + " 应判亮底落深墨")
        for dark in ("1F7D4C", "2E6FB7", "1F4E79", "1A2230"):
            self.assertEqual(_ink_for(dark), "FFFFFF", dark + " 应判暗底落白墨")
        self.assertEqual(_ink_for("zzz"), "1A2230", "解析异常应退深墨（深墨在多数强调色上安全）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_chain_renders_five_nodes(self):
        # 5 节点价值链 → 1 个五边形起头 + 4 个 V 形箭头
        md = "## 公司价值链全景\n- 原料采购\n- 研发生产\n- 品牌营销\n- 渠道分销\n- 终端零售\n"
        xml = self._slide_xml(markdown_to_pptx("价值链概览", md, with_images=False))
        chev, home = self._arrows(xml)
        self.assertEqual(home, 1, "首段应是 1 个五边形(homePlate)起头")
        self.assertEqual(chev, 4, "5 节点应渲出 4 个 V 形箭头(chevron)")
        self.assertIn("原料采购", xml, "首环节名应落进页")
        self.assertIn("终端零售", xml, "末环节名应落进页")
        self.assertNotIn("<a:tbl", xml, "价值链是箭头链、不是原生表格")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_chain_three_nodes(self):
        # 3 节点产业链上下游 → 2 chevron + 1 homePlate（"上下游"是链词，"上下级"才是组织架构，互不串）
        md = "## 产业链上下游\n- 上游供应\n- 中游制造\n- 下游应用\n"
        xml = self._slide_xml(markdown_to_pptx("产业链", md, with_images=False))
        self.assertEqual(self._arrows(xml), (2, 1), "3 节点 → 2 chevron + 1 homePlate")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_chain_with_captions(self):
        # "环节：说明" → 环节名落箭头、说明落箭头下方小注，二者都进页
        md = ("## 供应链的五大环节\n"
              "- 供应商管理：严选优质供应商、稳定货源\n"
              "- 仓储物流：智能仓储、全程冷链\n"
              "- 生产制造：柔性产线、按需排产\n"
              "- 渠道分销：线上线下一体化\n"
              "- 终端服务：售后无忧、口碑沉淀\n")
        xml = self._slide_xml(markdown_to_pptx("供应链", md, with_images=False))
        self.assertEqual(self._arrows(xml), (4, 1), "5 环节 → 4 chevron + 1 homePlate")
        self.assertIn("供应商管理", xml, "环节名应落进箭头")
        self.assertIn("严选优质供应商", xml, "环节说明应落进箭头下方小注")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_chain_follows_theme(self):
        # 命名主题「清新绿」：箭头应使用主题强调色 2FA567
        md = "## 全产业链布局\n- 原料\n- 制造\n- 物流\n- 零售\n"
        raw = self._slide_xml(markdown_to_pptx("产业链", md, style="清新绿 健康", with_images=False))
        self.assertEqual(self._arrows(raw), (3, 1), "4 节点 → 3 chevron + 1 homePlate")
        self.assertIn("2FA567", raw.upper(), "箭头应使用当前主题强调色（清新绿 2FA567）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_chain(self):
        # 零回归：不含链类关键词的普通 PPT，任何页都不该出现箭头链
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._arrows(xml), (0, 0), "普通 PPT 不该误出现箭头链")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_chain_keyword_gated_not_stealing_grid(self):
        # 关键词门控且先于宫格：同一批短要点，仅当标题含价值链 / 产业链等才走箭头链，否则照旧走宫格（0 箭头）。
        bullets = "- 原料采购\n- 研发生产\n- 品牌营销\n- 渠道分销\n- 终端零售\n"
        as_grid = self._slide_xml(markdown_to_pptx("公司介绍", "## 五大业务板块\n" + bullets, with_images=False))
        as_chain = self._slide_xml(markdown_to_pptx("公司介绍", "## 公司价值链\n" + bullets, with_images=False))
        self.assertEqual(self._arrows(as_grid), (0, 0), "无关键词 → 宫格，不该出现箭头链")
        self.assertEqual(self._arrows(as_chain), (4, 1), "标题含『价值链』→ 同样内容走箭头链")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_chain_beats_timeline_on_supply_chain(self):
        # 链词优先于时间线：标题同含『供应链』(链词) 与『环节』(时间线词) → 走横向箭头链（chain 在前），非竖向时间线。
        md = "## 供应链的关键环节\n- 采购\n- 仓储\n- 生产\n- 配送\n"
        xml = self._slide_xml(markdown_to_pptx("供应链", md, with_images=False))
        self.assertEqual(self._arrows(xml), (3, 1), "『供应链…环节』应走箭头链（链词优先于时间线）")
        # 纯流程页（无链词）仍走时间线、不出箭头
        plain = self._slide_xml(markdown_to_pptx(
            "流程", "## 实施流程\n- 第一步：调研\n- 第二步：设计\n- 第三步：上线\n", with_images=False))
        self.assertEqual(self._arrows(plain), (0, 0), "纯流程页（无链词）走时间线、不出箭头链")


class TestRoadmapLayout(unittest.TestCase):
    """里程碑路线图 / 横向时间轴版式（F2-2 版式库扩充·2026-06-24）：标题点名「里程碑 / 大事记 / 发展历程 /
    成长之路 / 历史沿革 / 创业历程」等且 3~6 段 → 一条横贯版心的轴线，3~6 个**菱形里程碑节点**等距排开、
    上下交替引出「年份(强调色大字) + 事件说明」卡片（之字形错落），专给**编年体大事记**用（与竖向流程时间线
    「第一步 / 第二步」的步骤语义不同）。「年份：事件」自动拆头身；无冒号时再剥一个打头年份当强调头（2016年… /
    2020 …）；都没有则整句作事件。钉死：roadmap 独有标记＝`prst="diamond"`（计数 = n，别处版式都不产菱形）；
    配色随主题、**零回归（普通页 0 个菱形）**、**关键词门控且先于竖向时间线**（"发展历程"含时间线词"历程"仍走
    横向里程碑轴），且**刻意不收光秃秃的"路线图"**（仍留给竖向时间线，保守零回归）。
    注意「要点」陷阱：封面 H1 与首个 ## 同名会被去重剥成无题项 → 标题落「要点」→ 门控失效，故每条测试封面标题
    都刻意与 ## 段标题不同。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _diamonds(xml):
        # roadmap 独有标记：菱形节点(diamond) 个数＝里程碑数 n。别处版式都不产出 diamond
        # （funnel 用 freeform 梯形、hub/venn 用 ellipse、chain 用 chevron+homePlate、宫格/竖卡用 roundRect），
        # 故 diamond 计数干净地标识里程碑路线图。
        return xml.count('prst="diamond"')

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_roadmap_renders_five_nodes(self):
        # 5 里程碑发展历程 → 5 个菱形节点；首末年份与事件都落进页
        md = ("## 公司发展历程\n"
              "- 2014：公司成立，三人创业团队从车库起步\n"
              "- 2017：完成A轮融资，团队扩张至八十人\n"
              "- 2020：用户突破千万，跻身行业第一梯队\n"
              "- 2022：开启全球化布局，海外市场铺开\n"
              "- 2025：营收破十亿，启动上市进程\n")
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._diamonds(xml), 5, "5 里程碑应渲出 5 个菱形节点")
        self.assertIn("2014", xml, "首个年份应落进页")
        self.assertIn("2025", xml, "末个年份应落进页")
        self.assertIn("公司成立", xml, "首个事件说明应落进页")
        self.assertNotIn("<a:tbl", xml, "里程碑路线图是图形、不是原生表格")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_roadmap_three_nodes(self):
        # 3 里程碑大事记 → 3 个菱形节点
        md = ("## 集团大事记\n"
              "- 2019：研发中心成立\n"
              "- 2022：通过国家级认证\n"
              "- 2025：建成智能工厂\n")
        xml = self._slide_xml(markdown_to_pptx("集团简介", md, with_images=False))
        self.assertEqual(self._diamonds(xml), 3, "3 里程碑 → 3 个菱形节点")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_roadmap_year_extraction_no_colon(self):
        # 无冒号时仍剥出打头年份当强调头：「2016年 品牌创立」→ 年份「2016年」与事件「品牌创立」都落进页
        md = ("## 品牌成长之路\n"
              "- 2016年 品牌创立，首家门店开业\n"
              "- 2018年 区域连锁，门店突破五十家\n"
              "- 2020年 线上线下融合，会员破百万\n"
              "- 2024年 全国布局，门店超过五百家\n")
        xml = self._slide_xml(markdown_to_pptx("品牌故事", md, with_images=False))
        self.assertEqual(self._diamonds(xml), 4, "4 里程碑 → 4 个菱形节点")
        self.assertIn("2016年", xml, "无冒号也应剥出打头年份「2016年」当强调头")
        self.assertIn("品牌创立", xml, "事件说明应落进卡片")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_roadmap_follows_theme(self):
        # 命名主题「清新绿」：菱形节点与年份应使用主题强调色 2FA567
        md = ("## 创业历程回顾\n"
              "- 2018：起步\n"
              "- 2021：壮大\n"
              "- 2024：跃迁\n")
        raw = self._slide_xml(markdown_to_pptx("企业简介", md, style="清新绿 健康", with_images=False))
        self.assertEqual(self._diamonds(raw), 3, "3 里程碑 → 3 个菱形节点")
        self.assertIn("2FA567", raw.upper(), "菱形 / 年份应使用当前主题强调色（清新绿 2FA567）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_roadmap(self):
        # 零回归：不含里程碑类关键词的普通 PPT，任何页都不该出现菱形节点
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._diamonds(xml), 0, "普通 PPT 不该误出现里程碑菱形")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_roadmap_keyword_gated_not_stealing_grid(self):
        # 关键词门控且先于宫格 / 数字卡：同一批"年份：事件"，仅当标题含里程碑 / 发展历程等才走横向里程碑轴。
        bullets = "- 2018：起步\n- 2020：扩张\n- 2022：上市\n- 2024：出海\n"
        as_grid = self._slide_xml(markdown_to_pptx("公司介绍", "## 关键数据\n" + bullets, with_images=False))
        as_road = self._slide_xml(markdown_to_pptx("公司介绍", "## 公司发展历程\n" + bullets, with_images=False))
        self.assertEqual(self._diamonds(as_grid), 0, "无里程碑关键词 → 不该出现菱形节点")
        self.assertEqual(self._diamonds(as_road), 4, "标题含『发展历程』→ 同样内容走横向里程碑轴")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_roadmap_beats_timeline_on_history(self):
        # 里程碑词优先于时间线：标题『发展历程』同含里程碑词与时间线词『历程』→ 走横向里程碑轴（roadmap 在前）。
        md = "## 公司发展历程\n- 2015：成立\n- 2019：壮大\n- 2023：上市\n- 2026：出海\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._diamonds(xml), 4, "『发展历程』应走横向里程碑轴（里程碑词优先于时间线）")
        # 纯流程步骤页（无里程碑词）仍走时间线、不出菱形
        plain = self._slide_xml(markdown_to_pptx(
            "流程", "## 实施流程\n- 第一步：调研\n- 第二步：设计\n- 第三步：上线\n", with_images=False))
        self.assertEqual(self._diamonds(plain), 0, "纯流程步骤页（无里程碑词）走时间线、不出菱形")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_roadmap_leaves_roadmap_word_to_timeline(self):
        # 保守取舍：刻意不收光秃秃的"路线图"——『产品路线图』仍留给竖向时间线（零回归），不抢成横向里程碑轴。
        md = "## 产品路线图\n- 第一阶段：内测\n- 第二阶段：公测\n- 第三阶段：商用\n"
        xml = self._slide_xml(markdown_to_pptx("产品规划", md, with_images=False))
        self.assertEqual(self._diamonds(xml), 0, "『路线图』仍走竖向时间线、不该出现里程碑菱形（保守零回归）")


class TestTeamLayout(unittest.TestCase):
    """团队介绍 / 人物卡版式（F2-2 版式库扩充·2026-06-24）：标题点名「核心团队 / 管理团队 / 创始团队 / 专家顾问 /
    团队介绍 / 管理层 / 领导班子」等且 2~6 段、**且多数条目是真·人名册**（"姓名：头衔…"、姓名 2~4 字且首字为常见
    姓氏）→ 一排人物卡（圆头像章＝强调色实底 + 姓名首字单字徽标，下方姓名 / 头衔 / 简介竖排）。**双层门控**＝标题
    关键词 ＋ 内容像人名册：把"管理团队职责"这类**论述页**（同含"团队"但条目头是"决策 / 执行"等普通词、首字非姓氏）
    挡在外，不误做成头像卡。
    钉死：team 独有标记＝**单字徽标**（`<a:t>X</a:t>` 里恰好一个汉字＝姓名首字，计数 = 人数 n；别处版式——宫格 / 双栏 /
    数字卡——的图标圈里不放单字，正文也都是多字串，故单字徽标干净标识人物卡）；姓名 / 头衔 / 简介都落进页；配色随主题；
    **零回归（普通页 0 个单字徽标）**、**论述页被姓氏门控挡住（0 个）**。
    注意「要点」陷阱：封面 H1 与首个 ## 同名会被去重剥成无题项 → 标题落「要点」→ 门控失效，故每条用例封面标题都刻意
    与 ## 段标题不同。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _monograms(xml):
        # team 独有标记：头像章里的"姓名首字"单字徽标＝恰好一个汉字的 <a:t>。别处版式（宫格图标圈不放字、
        # 正文都是多字串、页码"1 / 1"也非单字）都不产单字徽标，故单字 <a:t> 计数干净标识人物卡张数。
        return len(re.findall(r"<a:t>[一-鿿]</a:t>", xml))

    def test_looks_person_entry_pure(self):
        # 纯函数：判一条要点是否像"人名册条目"（首字常见姓氏 + 姓名 2~4 字 + 带冒号头衔）。
        self.assertTrue(_looks_person_entry("张伟：创始人兼CEO"), "『张伟：…』是人名册条目")
        self.assertTrue(_looks_person_entry("李娜：技术合伙人"), "『李娜：…』是人名册条目")
        self.assertTrue(_looks_person_entry("欧阳修：主编"), "复姓双字名也算（首字『欧』是常见姓）")
        self.assertFalse(_looks_person_entry("决策：CEO负责整体战略"), "『决策：…』头是普通名词、非姓氏")
        self.assertFalse(_looks_person_entry("规模：全国两百余人"), "『规模：…』非姓氏")
        self.assertFalse(_looks_person_entry("张伟是我们的创始人"), "无冒号拆不出姓名头 → 非名册条目")
        self.assertFalse(_looks_person_entry(""), "空串 → 非名册条目")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_team_real_roster_routes_to_cards(self):
        # 标题『核心团队』+ 四条真·人名册 → 一排人物卡；四个姓名首字徽标（含拆页相加共 4 个）
        md = ("## 核心团队\n"
              "- 张伟：创始人兼CEO，十五年行业经验\n"
              "- 李娜：技术合伙人兼CTO，前大厂架构师\n"
              "- 王强：市场合伙人，资深品牌操盘手\n"
              "- 赵敏：运营总监，精细化增长专家\n")
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._monograms(xml), 4, "4 位成员 → 4 个姓名首字徽标（人物卡）")
        self.assertIn("张伟", xml, "姓名应落进页")
        self.assertIn("创始人兼CEO", xml, "头衔应落进页")
        self.assertIn("十五年行业经验", xml, "简介应落进页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_team_three_members(self):
        # 3 位成员 → 3 个姓名首字徽标
        md = ("## 创始团队\n"
              "- 陈思远：董事长，连续创业者\n"
              "- 周慧：总裁，资本运作专家\n"
              "- 林涛：首席科学家，国家级人才\n")
        xml = self._slide_xml(markdown_to_pptx("企业简介", md, with_images=False))
        self.assertEqual(self._monograms(xml), 3, "3 位成员 → 3 个姓名首字徽标")
        self.assertIn("陈思远", xml, "姓名应落进页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_team_discussion_page_not_team(self):
        # 双层门控：同含"团队"关键词，但条目头是"决策 / 执行 / 协同 / 复盘"（非姓氏）→ 论述页，不该走人物卡
        md = ("## 管理团队职责\n"
              "- 决策：CEO负责整体战略方向\n"
              "- 执行：各业务线负责人对结果负责\n"
              "- 协同：跨部门定期对齐目标\n"
              "- 复盘：每月例会复盘并迭代改进\n")
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._monograms(xml), 0, "论述页（条目头非姓氏）应被姓氏门控挡住、不出人物卡")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_team_keyword_needs_roster_content(self):
        # 双层门控的另一面：标题有"核心团队"关键词，但内容是"战略 / 文化…"非人名 → 仍不走人物卡（零误判）
        md = ("## 核心团队\n"
              "- 战略：明确三年增长路线\n"
              "- 文化：以客户为中心\n"
              "- 机制：扁平化高效协同\n")
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._monograms(xml), 0, "有团队关键词但内容非人名册 → 不该误做成头像卡")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_team(self):
        # 零回归：不含团队类关键词的普通 PPT，任何页都不该出现姓名首字徽标
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._monograms(xml), 0, "普通 PPT 不该误出现人物卡单字徽标")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_team_follows_theme(self):
        # 命名主题「清新绿」：头像章 / 头衔应使用主题强调色 2FA567
        md = ("## 专家团队\n"
              "- 刘建国：首席顾问\n"
              "- 杨帆：法律顾问\n"
              "- 黄敏：财务顾问\n")
        xml = self._slide_xml(markdown_to_pptx("企业简介", md, style="清新绿 健康", with_images=False))
        self.assertEqual(self._monograms(xml), 3, "3 位成员 → 3 个姓名首字徽标")
        self.assertIn("2FA567", xml.upper(), "头像章 / 头衔应使用当前主题强调色（清新绿 2FA567）")


class TestHexLayout(unittest.TestCase):
    """六边形蜂巢 / 模块集群版式（F2-2 版式库扩充·2026-06-24）：标题点名「蜂巢 / 蜂窝 / 六边形 / 业务板块 /
    功能模块 / 能力集群 / 生态集群」等且 3~6 段 → 一条互锁的平顶六边形蜂巢带（奇偶块上下错位半格、边缘相扣，
    鎏金 / 铜橙交替实底 + 居中标签，标题可带一行小注）。给"并列又彼此咬合的板块 / 模块 / 集群"这类内容，比光秃
    宫格更"模块化 / 集群"。
    钉死：hex 独有标记＝内置 **hexagon 预设**（`prst="hexagon"`，别处版式都不画六边形），计数 = 段数 n；
    标签 / 小注都落进页；配色随主题；**零回归（普通页 0 个六边形）**；**刻意不抢"矩阵 / 象限 / SWOT"**（让 4 项矩阵
    继续走象限十字轴）。
    注意「要点」陷阱：封面 H1 与首个 ## 同名会被去重剥成无题项 → 标题落「要点」→ 门控失效，故每条用例封面标题都
    刻意与 ## 段标题不同。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _hexagons(xml):
        # hex 独有标记：内置 hexagon 预设几何。别处版式（宫格 rect、数字卡 roundRect、辐射 ellipse、里程碑 diamond…）
        # 都不画 hexagon，故 prst="hexagon" 计数干净标识蜂巢块数。
        return xml.count('prst="hexagon"')

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_hex_real_modules_routes_to_honeycomb(self):
        # 标题『三大业务板块』+ 三段板块 → 一条蜂巢带；三个六边形
        md = ("## 三大业务板块\n"
              "- 智能营销：覆盖获客、转化、复购全链路\n"
              "- 数据中台：统一数据资产，沉淀业务洞察\n"
              "- 客户运营：精细化分层，提升终身价值\n")
        xml = self._slide_xml(markdown_to_pptx("公司业务", md, with_images=False))
        self.assertEqual(self._hexagons(xml), 3, "3 个板块 → 3 个六边形蜂巢块")
        self.assertIn("智能营销", xml, "板块标题应落进页")
        self.assertIn("覆盖获客", xml, "板块小注应落进页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_hex_four_modules(self):
        # 标题『核心功能模块』+ 四段 → 4 个六边形
        md = ("## 核心功能模块\n"
              "- 智能问答：理解意图，秒级响应\n"
              "- 知识管理：自动归档，结构化沉淀\n"
              "- 流程自动化：少人值守，全程跑通\n"
              "- 数据洞察：可视化看板，决策有据\n")
        xml = self._slide_xml(markdown_to_pptx("产品全景", md, with_images=False))
        self.assertEqual(self._hexagons(xml), 4, "4 个模块 → 4 个六边形蜂巢块")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_hex_six_clusters(self):
        # 标题『六大服务集群』+ 六段 → 6 个六边形（满铺一条蜂巢带）
        md = ("## 六大服务集群\n"
              "- 咨询规划：顶层设计，蓝图先行\n"
              "- 技术实施：敏捷交付，快速上线\n"
              "- 数据治理：清洗建模，质量为先\n"
              "- 运营陪跑：贴身服务，持续优化\n"
              "- 培训赋能：团队成长，能力内生\n"
              "- 安全合规：全程护航，底线无忧\n")
        xml = self._slide_xml(markdown_to_pptx("解决方案", md, with_images=False))
        self.assertEqual(self._hexagons(xml), 6, "6 个集群 → 6 个六边形蜂巢块")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_hex(self):
        # 零回归：不含蜂巢 / 板块 / 模块 / 集群类关键词的普通 PPT，任何页都不该出现六边形
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._hexagons(xml), 0, "普通 PPT 不该误出现六边形蜂巢")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_hex_does_not_steal_quadrant(self):
        # 刻意排除"矩阵 / 象限 / SWOT"：4 项 SWOT 矩阵仍走象限十字轴、不该被蜂巢截走（无六边形）
        md = ("## 竞争力矩阵\n"
              "- 优势：技术壁垒深厚\n"
              "- 劣势：品牌认知待建\n"
              "- 机会：行业高速增长\n"
              "- 威胁：巨头入场加剧\n")
        xml = self._slide_xml(markdown_to_pptx("战略分析", md, with_images=False))
        self.assertEqual(self._hexagons(xml), 0, "『矩阵 / 象限』应走象限版式、不该被蜂巢截走")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_hex_follows_theme(self):
        # 命名主题「清新绿」：六边形应使用主题强调色 2FA567（偶数块）
        md = ("## 能力集群\n"
              "- 内容生产：图文音视频一站式\n"
              "- 渠道分发：多平台一键触达\n"
              "- 用户增长：裂变拉新双引擎\n"
              "- 商业变现：闭环交易稳收益\n")
        xml = self._slide_xml(markdown_to_pptx("生态蓝图", md, style="清新绿 健康", with_images=False))
        self.assertEqual(self._hexagons(xml), 4, "4 个集群 → 4 个六边形蜂巢块")
        self.assertIn("2FA567", xml.upper(), "六边形应使用当前主题强调色（清新绿 2FA567）")


class TestChecklistLayout(unittest.TestCase):
    """检查清单 / 实施清单版式（F2-2 版式库扩充·2026-06-24）：标题点名「检查清单 / 实施清单 / 行动清单 /
    验收清单 / 注意事项」等且 3~7 段 → 逐行勾选清单（每项一整行＝左侧鎏金圆角勾选框内嵌 ✓ + 右侧条目标题加粗
    可带一句说明）。给"可逐条核对落实"的内容，比光秃宫格更"核对 / 落实"。
    钉死：checklist 独有标记＝勾选框里的 **✓ 字形**（`<a:t>✓</a:t>`，计数 = 段数 n；别处版式都不放 ✓）；标题 /
    说明都落进页；配色随主题；**零回归（普通页 0 个 ✓）**；**只收明确的清单 / 核对 / 事项词**（光秃"优势 / 要点"不收、
    仍走宫格）。
    注意「要点」陷阱：封面 H1 与首个 ## 同名会被去重剥成无题项 → 标题落「要点」→ 门控失效，故每条用例封面标题都
    刻意与 ## 段标题不同。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _checkmarks(xml):
        # checklist 独有标记：勾选框里的对勾字形。别处版式都不放 ✓，故 <a:t>✓</a:t> 计数干净标识清单条数。
        return xml.count("<a:t>✓</a:t>")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_checklist_real_routes_to_rows(self):
        # 标题『上线前检查清单』+ 四条 → 逐行勾选清单；四个 ✓，标题 + 说明都落进页
        md = ("## 上线前检查清单\n"
              "- 数据备份：全量库已备份并校验可恢复\n"
              "- 灰度发布：先放量百分之五观察核心指标\n"
              "- 回滚预案：一键回滚脚本已演练通过\n"
              "- 监控告警：关键链路埋点与阈值已就绪\n")
        xml = self._slide_xml(markdown_to_pptx("项目准备", md, with_images=False))
        self.assertEqual(self._checkmarks(xml), 4, "4 条 → 4 个勾选 ✓")
        self.assertIn("数据备份", xml, "条目标题应落进页")
        self.assertIn("全量库已备份并校验可恢复", xml, "条目说明应落进页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_checklist_seven_rows(self):
        # 标题『实施清单』+ 七条（上限）→ 7 个 ✓
        md = ("## 实施清单\n"
              "- 需求确认：范围与验收标准双方签字\n"
              "- 环境搭建：开发测试生产三套就位\n"
              "- 数据迁移：历史数据清洗导入校验\n"
              "- 联调测试：核心流程端到端跑通\n"
              "- 用户培训：管理员与一线各一场\n"
              "- 试运行：双轨并行一周比对结果\n"
              "- 正式切换：择期割接并值守保障\n")
        xml = self._slide_xml(markdown_to_pptx("交付规范", md, with_images=False))
        self.assertEqual(self._checkmarks(xml), 7, "7 条 → 7 个勾选 ✓")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_checklist_notice_items(self):
        # 『注意事项』也算可逐条核对的清单
        md = ("## 注意事项\n"
              "- 隐私合规：用户授权链路完整留痕\n"
              "- 数据脱敏：导出前敏感字段已遮蔽\n"
              "- 权限最小：按岗授权定期复核回收\n")
        xml = self._slide_xml(markdown_to_pptx("合规要点", md, with_images=False))
        self.assertEqual(self._checkmarks(xml), 3, "3 条注意事项 → 3 个勾选 ✓")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_checklist(self):
        # 零回归：不含清单 / 核对 / 事项类关键词的普通 PPT，任何页都不该出现 ✓
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._checkmarks(xml), 0, "普通 PPT 不该误出现勾选 ✓")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_checklist_does_not_steal_generic_list(self):
        # 边界：光秃"核心优势"（无清单 / 核对 / 事项词）仍走宫格、不被清单截走（无 ✓）
        md = ("## 核心优势\n"
              "- 技术壁垒深厚，专利布局完善\n"
              "- 服务网络覆盖全国主要城市\n"
              "- 交付效率行业领先\n"
              "- 成本结构持续优化\n")
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._checkmarks(xml), 0, "无清单 / 核对 / 事项词 → 不该被清单截走")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_checklist_follows_theme(self):
        # 命名主题「清新绿」：勾选框应使用主题强调色 2FA567
        md = ("## 验收清单\n"
              "- 功能验收：核心场景逐项通过\n"
              "- 性能验收：并发与响应达标\n"
              "- 安全验收：渗透测试无高危\n"
              "- 文档验收：交付物清单齐全\n")
        xml = self._slide_xml(markdown_to_pptx("结项评审", md, style="清新绿 健康", with_images=False))
        self.assertEqual(self._checkmarks(xml), 4, "4 条 → 4 个勾选 ✓")
        self.assertIn("2FA567", xml.upper(), "勾选框应使用当前主题强调色（清新绿 2FA567）")


class TestBeforeAfterLayout(unittest.TestCase):
    """前后对比版式（F2-2 版式库扩充·2026-06-24）：标题点名「改造前后 / 优化前后 / 升级前后 / 前后对比」等
    且**两段(前态、后态)**、或 **#337：能按「前/后」标签分成两非空组(多对多·2 前 + 2 后…)** → 左右双面板 + 中间一支
    右向箭头（左"前"沉静弱色头条、右"后"强调高亮头条），一眼看出转变与提升。每段"标签：说明"自动拆成面板头条 + 正文
    （多对多时标签提到头条、各组正文逐条成行）。
    钉死：beforeafter 独有标记＝中间的 **右向箭头**（`prst="rightArrow"`，每页恰好 1 个；别处版式都不画右向箭头）；
    头条标签 / 正文都落进页；配色随主题；**零回归（普通页 0 个右向箭头）**；**两段或可分组才触发**（纯多段无前/后标签
    则不触发、照旧走双栏 / 宫格）；**只收"前后"类转变词**（光秃"对比 / 两种"不收、仍走通用双栏）。
    注意「要点」陷阱：封面 H1 与首个 ## 同名会被去重剥成无题项 → 标题落「要点」→ 门控失效，故每条用例封面标题都
    刻意与 ## 段标题不同。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _arrows(xml):
        # beforeafter 独有标记：中间那支右向箭头。别处版式都不画 rightArrow，故 prst="rightArrow" 计数干净标识前后对比页。
        return xml.count('prst="rightArrow"')

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_beforeafter_real_routes_to_panels(self):
        # 标题『流程改造前后对比』+ 恰好两段 → 左右双面板 + 1 支右向箭头；头条 + 正文都落进页
        md = ("## 流程改造前后对比\n"
              "- 改造前：人工逐单录入，平均处理时长四十分钟，错误率高\n"
              "- 改造后：系统自动校验秒级完成，错误率趋近于零\n")
        xml = self._slide_xml(markdown_to_pptx("数字化成效", md, with_images=False))
        self.assertEqual(self._arrows(xml), 1, "前后对比页应恰好 1 支右向箭头")
        self.assertIn("改造前", xml, "左面板头条应落进页")
        self.assertIn("改造后", xml, "右面板头条应落进页")
        self.assertIn("人工逐单录入", xml, "前态正文应落进页")
        self.assertIn("系统自动校验秒级完成", xml, "后态正文应落进页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_beforeafter_custom_labels(self):
        # 头条来自内容（冒号前）：『使用前 / 使用后』而非默认
        md = ("## 使用前后\n"
              "- 使用前：多个工具来回切换，数据各自为政\n"
              "- 使用后：一个平台全部搞定，数据自动打通\n")
        xml = self._slide_xml(markdown_to_pptx("效率跃迁", md, with_images=False))
        self.assertEqual(self._arrows(xml), 1, "恰好 1 支右向箭头")
        self.assertIn("使用前", xml, "头条应取自内容（使用前）")
        self.assertIn("使用后", xml, "头条应取自内容（使用后）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_beforeafter_three_non_prefix_falls_back(self):
        # 同含"改造前后"关键词但三段都是『阶段』标签（既非两段、又分不出前/后两组）→ 不触发前后对比（无右向箭头），
        #  照旧走宫格。#337 后门控＝「两段，或可按前/后标签分组」：这三段两条都不满足，仍正确回落。
        md = ("## 改造前后对比\n"
              "- 第一阶段：摸底调研\n"
              "- 第二阶段：试点改造\n"
              "- 第三阶段：全面推广\n")
        xml = self._slide_xml(markdown_to_pptx("项目规划", md, with_images=False))
        self.assertEqual(self._arrows(xml), 0, "三段『阶段』标签分不出前/后 → 不该触发前后对比")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_beforeafter(self):
        # 零回归：不含"前后"类转变词的普通 PPT，任何页都不该出现右向箭头
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._arrows(xml), 0, "普通 PPT 不该误出现右向箭头")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_beforeafter_does_not_steal_generic_twocol(self):
        # 边界：两段但无"前后"转变词（仅"两种模式"）仍走通用双栏、不被前后对比截走（无右向箭头）
        md = ("## 两种部署模式\n"
              "- 公有云：开箱即用，按需付费，弹性扩展\n"
              "- 私有云：数据自主可控，满足合规要求\n")
        xml = self._slide_xml(markdown_to_pptx("方案选型", md, with_images=False))
        self.assertEqual(self._arrows(xml), 0, "无『前后』转变词 → 不该被前后对比截走")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_beforeafter_follows_theme(self):
        # 命名主题「清新绿」：右向箭头 / 后态头条应使用主题强调色 2FA567
        md = ("## 仓储管理优化前后\n"
              "- 优化前：纸质台账靠人翻找，盘点要停业一整天\n"
              "- 优化后：扫码实时更新账实一致，盘点十分钟搞定\n")
        xml = self._slide_xml(markdown_to_pptx("管理升级", md, style="清新绿 健康", with_images=False))
        self.assertEqual(self._arrows(xml), 1, "恰好 1 支右向箭头")
        self.assertIn("2FA567", xml.upper(), "右向箭头 / 后态头条应使用当前主题强调色（清新绿 2FA567）")

    def test_beforeafter_split_groups_unit(self):
        # #337：分组真源 _beforeafter_split——2 前 2 后分成两非空组（标签提头条、正文逐条）；
        #  只有一边 / 无前后标签 / 混入非前后 / 普通词(目前·落后) 一律回 None（回落，绝不把分不干净的内容硬塞双面板）。
        from owlagent_engine.pptxgen import _beforeafter_split
        g = _beforeafter_split([{"text": "改造前：A"}, {"text": "改造前：B"},
                                {"text": "改造后：C"}, {"text": "改造后：D"}])
        self.assertIsNotNone(g, "2 前 2 后应能分组")
        self.assertEqual([b for _, b in g[0]], ["A", "B"], "前组正文按序")
        self.assertEqual([b for _, b in g[1]], ["C", "D"], "后组正文按序")
        self.assertIsNone(_beforeafter_split([{"text": "改造前：A"}, {"text": "改造前：B"}]), "只有前 → None")
        self.assertIsNone(_beforeafter_split([{"text": "人工报表"}, {"text": "实时看板"}]), "无前后标签 → None")
        self.assertIsNone(_beforeafter_split([{"text": "改造前：A"}, {"text": "目标：B"}]), "混入非前后 → None")
        self.assertIsNone(_beforeafter_split([{"text": "目前：A"}, {"text": "改造后：B"}]), "目前不误判为前 → None")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_beforeafter_multi_pair_panels(self):
        # #337：多对多（2 前 + 2 后）按「前/后」标签自动分组 → 仍是左右双面板 + 1 支右向箭头，四条正文全部落进页、
        #  不再退化成无箭头的 2×2 宫格（真机『三、改造前后对比』2 前 2 后曾渲成宫格、丢了前后语义）。
        md = ("## 系统改造前后对比\n"
              "- 改造前：人工报表滞后三天，决策靠拍脑袋\n"
              "- 改造前：系统各自为政，数据对不上口径\n"
              "- 改造后：实时看板秒级刷新，用数据说话\n"
              "- 改造后：统一中台打通全域，口径一处定义\n")
        xml = self._slide_xml(markdown_to_pptx("增长复盘", md, with_images=False))
        self.assertEqual(self._arrows(xml), 1, "多对多前后对比仍应恰好 1 支右向箭头（不退化成宫格）")
        self.assertIn("改造前", xml, "左面板头条应落进页")
        self.assertIn("改造后", xml, "右面板头条应落进页")
        for frag in ("人工报表滞后三天", "系统各自为政", "实时看板秒级刷新", "统一中台打通全域"):
            self.assertIn(frag, xml, "四条前/后正文都应落进页，绝不丢数据")


class TestProblemSolutionLayout(unittest.TestCase):
    """痛点 → 解决方案配对版式（F2-2 版式库扩充·2026-06-24）：标题点名「痛点与对策 / 问题与解决 / 挑战与应对」等
    且 2~5 段、**每段都带冒号**(痛点：对策，成对) → 逐行"痛点卡（八角警示徽标）→(凹口箭头) 对策卡（鎏金强调条）"
    映射表，像销售方案里的"对症下药"。每条用冒号拆"痛点：对策"（左＝痛点、右＝对策）。
    钉死：probsolve 独有标记＝痛点侧的 **八角警示徽标**（`prst="octagon"`，每条 1 个；别处版式都不画八角）＋中间
    **带凹口右向箭头**（`prst="notchedRightArrow"`，与前后对比的 rightArrow 不撞）；痛点 / 对策文字都落进页；配色随
    主题；**零回归（普通页 0 个八角）**；**全段成对才触发**（任一段没冒号则回落双栏，绝不出现空对策卡）；**只收痛点 /
    问题 / 挑战类配对复合词**（光秃"解决方案 / 问题"不收、仍走通用版式）。
    注意「要点」陷阱：封面 H1 与首个 ## 同名会被去重剥成无题项 → 标题落「要点」→ 门控失效，故每条用例封面标题都
    刻意与 ## 段标题不同。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _octagons(xml):
        # probsolve 独有标记：痛点侧的八角警示徽标。别处版式都不画八角，故 prst="octagon" 计数干净标识痛点对策页。
        return xml.count('prst="octagon"')

    @staticmethod
    def _notched(xml):
        # 中间那支带凹口右向箭头（与前后对比的 rightArrow 区分开）。
        return xml.count('prst="notchedRightArrow"')

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_probsolve_real_routes_to_rows(self):
        # 标题『痛点与对策』+ 四段成对（痛点：对策）→ 4 行映射：4 个八角 + 4 支凹口箭头；痛点 + 对策文字都落进页
        md = ("## 痛点与对策\n"
              "- 线索分散难管理：统一线索池自动归集，一处可查、责任到人\n"
              "- 跟进全凭记忆易遗漏：系统按节点自动提醒，该跟的一个都不漏\n"
              "- 报价靠人工算得慢：在线配置秒级成单，价目透明不出错\n"
              "- 客户流失看不见：流失预警实时触达，关键节点主动挽回\n")
        xml = self._slide_xml(markdown_to_pptx("销售难题破解", md, with_images=False))
        self.assertEqual(self._octagons(xml), 4, "四段痛点对策应排成 4 个八角警示徽标")
        self.assertEqual(self._notched(xml), 4, "应有 4 支凹口右向箭头（痛点→对策）")
        self.assertIn("线索分散难管理", xml, "痛点（冒号前）应落进页")
        self.assertIn("统一线索池自动归集", xml, "对策（冒号后）应落进页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_probsolve_three_pairs(self):
        # 『问题与对策』三段成对 → 3 行
        md = ("## 问题与对策\n"
              "- 纸质台账靠人翻找：扫码实时更新，账实一致一查就有\n"
              "- 盘点要停业一整天：移动端十分钟盘完，不耽误正常经营\n"
              "- 积压与缺货并存：智能补货按需提示，库存周转明显加快\n")
        xml = self._slide_xml(markdown_to_pptx("仓储管理优化", md, with_images=False))
        self.assertEqual(self._octagons(xml), 3, "三段问题对策应排成 3 个八角")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_probsolve_needs_all_paired(self):
        # 全段成对才触发：含"痛点与对策"关键词但有一段没冒号（不成对）→ 不触发（无八角），照旧走通用版式
        md = ("## 痛点与对策\n"
              "- 线索分散难管理：统一线索池自动归集\n"
              "- 跟进容易遗漏没有冒号成对\n"
              "- 报价靠人工算得慢：在线配置秒级成单\n")
        xml = self._slide_xml(markdown_to_pptx("销售难题", md, with_images=False))
        self.assertEqual(self._octagons(xml), 0, "存在未成对段（无冒号）→ 不该触发痛点对策（防空对策卡）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_probsolve(self):
        # 零回归：普通 PPT 任何页都不该出现八角警示徽标
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._octagons(xml), 0, "普通 PPT 不该误出现八角")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_probsolve_does_not_steal_generic(self):
        # 边界：成对但标题只是泛词"整体解决方案"（无痛点/问题/挑战类配对复合词）→ 不被痛点对策截走（无八角）
        md = ("## 整体解决方案\n"
              "- 数据打通：统一数据中台，各系统无缝对接\n"
              "- 流程提效：自动化引擎贯穿全流程，省时省力\n"
              "- 智能决策：实时看板辅助经营，一目了然\n")
        xml = self._slide_xml(markdown_to_pptx("产品方案", md, with_images=False))
        self.assertEqual(self._octagons(xml), 0, "泛词『解决方案』无配对复合词 → 不该被痛点对策截走")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_probsolve_follows_theme(self):
        # 命名主题「清新绿」：凹口箭头 / 对策强调条应使用主题强调色 2FA567
        md = ("## 挑战与应对\n"
              "- 排队等待时间长：分时预约错峰服务，到店即办\n"
              "- 投诉响应不及时：一键工单实时派单，限时闭环\n")
        xml = self._slide_xml(markdown_to_pptx("服务提升", md, style="清新绿 健康", with_images=False))
        self.assertEqual(self._octagons(xml), 2, "两段挑战应对应排成 2 个八角")
        self.assertIn("2FA567", xml.upper(), "凹口箭头 / 对策强调条应使用当前主题强调色（清新绿 2FA567）")


class TestTestimonialLayout(unittest.TestCase):
    """客户评价 / 证言墙版式（F2-2 版式库扩充·2026-06-24）：标题点名「客户评价 / 用户反馈 / 客户证言 / 客户口碑」
    等且 2~4 段 → 并排评价卡（左上角大号鎏金引号「 + 客户原话 + 可选「— 署名」）。每条用结尾的中文破折号拆「原话 ——
    署名」（署名须短，无破折号则整条作原话）。
    钉死：testimonial 独有标记＝每张卡左上角的 **鎏金引号「**（`<a:t>「</a:t>`，每张卡 1 个；金句页用的是 “、别处
    版式都不落「，故计数干净标识证言墙）；原话 / 署名都落进页；配色随主题；**零回归（普通页 0 个「）**；**只收评价 /
    反馈 / 证言 / 口碑词**（泛"案例 / 故事"不收、仍走通用版式）。
    注意「要点」陷阱：封面 H1 与首个 ## 同名会被去重剥成无题项 → 标题落「要点」→ 门控失效，故每条用例封面标题都
    刻意与 ## 段标题不同。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _quotes(xml):
        # testimonial 独有标记：每张评价卡左上角的鎏金引号「。金句页用 “、别处版式都不落「，故计数干净标识证言墙。
        return xml.count("<a:t>「</a:t>")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_testimonial_real_routes_to_cards(self):
        # 标题『客户评价』+ 三段 → 3 张评价卡（3 个鎏金引号）；原话 + 署名（破折号后）都落进页
        md = ("## 客户评价\n"
              "- 上线三个月，销售线索转化率提升了一倍多，团队省心多了——华东区销售总监 李明\n"
              "- 系统把分散在各处的客户资料一键归集，盘点效率肉眼可见地快——某连锁零售运营负责人\n"
              "- 从签约到回款全流程在线跑通，对账再也不出错——制造业财务主管 王芳\n")
        xml = self._slide_xml(markdown_to_pptx("成效见证", md, with_images=False))
        self.assertEqual(self._quotes(xml), 3, "三段客户评价应排成 3 张卡（3 个鎏金引号）")
        self.assertIn("销售线索转化率提升", xml, "客户原话应落进页")
        self.assertIn("李明", xml, "署名（破折号后）应落进页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_testimonial_two_cards(self):
        # 『用户反馈』两段 → 2 张卡
        md = ("## 用户反馈\n"
              "- 界面清爽好上手，不用培训就会用，老员工也夸顺手——门店店长 张伟\n"
              "- 客户跟进提醒特别贴心，该联系的一个都没漏掉——美业连锁创始人\n")
        xml = self._slide_xml(markdown_to_pptx("用户心声", md, with_images=False))
        self.assertEqual(self._quotes(xml), 2, "两段用户反馈应排成 2 张卡")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_testimonial_quote_only_no_attr(self):
        # 优雅降级：无破折号署名也照常排卡（整条作原话、不强加署名），不崩、引号数 = 段数
        md = ("## 客户证言\n"
              "- 这个系统真的帮我们把生意理顺了，效率明显提升\n"
              "- 用起来很顺手，团队上手快，再也不用来回切换工具\n")
        xml = self._slide_xml(markdown_to_pptx("真实声音", md, with_images=False))
        self.assertEqual(self._quotes(xml), 2, "无署名也应排成 2 张卡（整条作原话）")
        self.assertIn("把生意理顺了", xml, "客户原话应落进页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_testimonial(self):
        # 零回归：普通 PPT 任何页都不该出现证言墙的鎏金引号「
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._quotes(xml), 0, "普通 PPT 不该误出现证言墙引号")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_testimonial_does_not_steal_generic(self):
        # 边界：泛词"成功案例"（叙事页，非评价/反馈/证言/口碑）→ 不被证言墙截走（无鎏金引号）
        md = ("## 成功案例\n"
              "- 某集团整体上线，覆盖十二个分子公司，三个月完成全员迁移\n"
              "- 某连锁门店全国铺开，单店效率提升三成，总部统一管控\n"
              "- 某制造企业打通产销协同，订单交付周期缩短四成\n")
        xml = self._slide_xml(markdown_to_pptx("标杆实践", md, with_images=False))
        self.assertEqual(self._quotes(xml), 0, "泛词『成功案例』无评价/证言词 → 不该被证言墙截走")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_testimonial_follows_theme(self):
        # 命名主题「清新绿」：鎏金引号应使用主题强调色 2FA567
        md = ("## 客户口碑\n"
              "- 真正帮我们把生意数字化了，每一分投入都看得见回报——餐饮品牌区域经理 陈强\n"
              "- 服务响应快，问题当天就能解决，合作很安心——教育机构 IT 主管\n")
        xml = self._slide_xml(markdown_to_pptx("口碑见证", md, style="清新绿 健康", with_images=False))
        self.assertEqual(self._quotes(xml), 2, "两段客户口碑应排成 2 张卡")
        self.assertIn("2FA567", xml.upper(), "证言墙引号应使用当前主题强调色（清新绿 2FA567）")


class TestTrendLayout(unittest.TestCase):
    """KPI 增长指标 / 业绩看板版式（F2-2 版式库扩充·2026-06-24）：标题点名「业绩看板 / 经营看板 / 增长指标 / 业绩增长 /
    KPI」等且 2~5 段、**每段冒号成对**（指标：数值+趋势）、**至少一段带涨跌词** → 一排「指标看板卡」（指标名 + 大数值
    + 升 / 降箭头趋势条）。涨＝上箭头（鎏金）、跌＝下箭头（铜橙），趋势短语随方向着色。
    钉死：trend 独有标记＝每张卡底部的 **升 / 降箭头**（`prst="upArrow"` / `prst="downArrow"`，全 PPT 仅此版式用，故计
    数干净标识看板；涨跌方向各自计数可验）；指标名 / 数值 / 趋势短语都落进页；配色随主题；**全段成对 + 含趋势信号才触
    发**（缺一则回落数字卡 / 双栏）；**只收看板 / 增长 / KPI 词**（泛"指标 / 数据"不收）；**零回归（普通页 0 个箭头）**。
    注意「要点」陷阱：封面 H1 与首个 ## 同名会被去重剥成无题项 → 标题落「要点」→ 门控失效，故每条用例封面标题都
    刻意与 ## 段标题不同。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _arrows(xml):
        # trend 独有标记：每张看板卡底部的升 / 降箭头。全 PPT 仅此版式用 upArrow / downArrow，故计数干净标识看板。
        return xml.count('prst="upArrow"') + xml.count('prst="downArrow"')

    @staticmethod
    def _ups(xml):
        return xml.count('prst="upArrow"')

    @staticmethod
    def _downs(xml):
        return xml.count('prst="downArrow"')

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_trend_real_routes_to_cards(self):
        # 标题『经营业绩看板』+ 四段（三涨一跌） → 4 张看板卡（4 个箭头＝3 升 1 降）；指标名 / 趋势短语都落进页
        md = ("## 经营业绩看板\n"
              "- 营业收入：1.28亿元，同比增长 35%\n"
              "- 净利润：3200万元，同比增长 28%\n"
              "- 合作客户：8500家，同比增长 42%\n"
              "- 退货率：1.2%，同比下降 60%\n")
        xml = self._slide_xml(markdown_to_pptx("成效速览", md, with_images=False))
        self.assertEqual(self._arrows(xml), 4, "四段经营指标应排成 4 张看板卡（4 个升/降箭头）")
        self.assertEqual(self._ups(xml), 3, "三段增长应为 3 个上升箭头")
        self.assertEqual(self._downs(xml), 1, "一段下降应为 1 个下降箭头")
        self.assertIn("营业收入", xml, "指标名应落进页")
        self.assertIn("退货率", xml, "下降指标名应落进页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_trend_needs_trend_signal(self):
        # 门控：看板标题但**无任何涨跌词** → 不触发（回落数字卡），无升/降箭头
        md = ("## 经营看板\n"
              "- 营业收入：1.2亿元\n"
              "- 净利润：3000万元\n"
              "- 合作客户：8500家\n")
        xml = self._slide_xml(markdown_to_pptx("数据一览", md, with_images=False))
        self.assertEqual(self._arrows(xml), 0, "无涨跌词不该走看板（应回落数字卡，无箭头）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_trend_needs_all_paired(self):
        # 门控：看板标题 + 含趋势词，但有一段**没冒号成对** → 不触发（守全段成对，绝不出现空指标卡）
        md = ("## 业绩增长看板\n"
              "- 营业收入：1.2亿元，同比增长 35%\n"
              "- 这一年整体增长强劲，团队表现稳步向上、势头很好\n")
        xml = self._slide_xml(markdown_to_pptx("年度复盘", md, with_images=False))
        self.assertEqual(self._arrows(xml), 0, "任一段未成对不该走看板（守全段成对）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_trend(self):
        # 零回归：普通 PPT 任何页都不该出现看板的升/降箭头
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._arrows(xml), 0, "普通 PPT 不该误出现看板箭头")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_trend_does_not_steal_generic(self):
        # 边界：泛词"核心数据概览"（非看板/增长/KPI 词）即便成对带趋势 → 不被看板截走（无箭头）
        md = ("## 核心数据概览\n"
              "- 营业收入：1.2亿元，同比增长 35%\n"
              "- 净利润：3000万元，同比增长 28%\n")
        xml = self._slide_xml(markdown_to_pptx("经营摘要", md, with_images=False))
        self.assertEqual(self._arrows(xml), 0, "泛词『核心数据概览』无看板/增长/KPI 词 → 不该被看板截走")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_trend_follows_theme(self):
        # 命名主题「清新绿」：上升箭头应使用主题强调色 2FA567；三段 → 3 个箭头
        md = ("## KPI增长指标\n"
              "- 注册转化率：38%，同比增长 22%\n"
              "- 复购率：56%，同比上升 15%\n"
              "- 获客成本：42元，同比下降 30%\n")
        xml = self._slide_xml(markdown_to_pptx("增长复盘", md, style="清新绿 健康", with_images=False))
        self.assertEqual(self._arrows(xml), 3, "三段 KPI 应排成 3 张看板卡（3 个箭头）")
        self.assertEqual(self._ups(xml), 2, "两段增长应为 2 个上升箭头")
        self.assertEqual(self._downs(xml), 1, "一段下降应为 1 个下降箭头")
        self.assertIn("2FA567", xml.upper(), "看板上升箭头应使用当前主题强调色（清新绿 2FA567）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_trend_space_unit_not_fake_delta(self):
        # #338：尾段"空格 + 单位"（如"3.6 亿元""12000 家"）曾被当成趋势短语 → 画出假升箭头、大数字还丢了单位。
        # 修后：只有真含涨/跌词的尾段才算趋势；纯单位段并回大数值（大数字 + 小单位）、不画箭头。
        # 本例首段是真趋势（逗号"同比增长"）→ 看板正常触发；后两段是空格单位 → 不该再各冒一个假箭头。
        md = ("# 半年速览\n## 上半年业绩看板\n"
              "- 营业收入：8200万元，同比增长 22%\n"
              "- 在手订单：1.5 亿元\n"
              "- 新签客户：320 家\n")
        xml = self._slide_xml(markdown_to_pptx("半年报", md, with_images=False))
        self.assertEqual(self._arrows(xml), 1, "只有真趋势段该有箭头；两段空格单位不该再冒假箭头（修前会是 3）")
        self.assertEqual(self._ups(xml), 1, "唯一的真趋势是『同比增长』→ 1 个上升箭头")
        self.assertIn("亿元", xml, "纯单位段的单位『亿元』应并回大数值、不该丢")
        self.assertIn("家", xml, "纯单位段的单位『家』应并回大数值、不该丢")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_trend_forced_pure_units_no_fake_arrow(self):
        # #338：『版式：看板』强制 + 全是"空格单位"的纯数字指标（零趋势短语）→ 应是干净数字卡，一个假箭头都没有。
        md = ("# 年度战报\n## 年度经营战报\n版式：看板\n"
              "- 年度营收：3.6 亿元\n- 同比增长：78%\n- 服务货主：12000 家\n- 准时率：99.2%\n")
        xml = self._slide_xml(markdown_to_pptx("年度战报", md, with_images=False))
        self.assertEqual(self._arrows(xml), 0, "纯单位看板不该有任何升/降箭头（修前『3.6 亿元』『12000 家』会各冒一个）")
        self.assertIn("亿元", xml, "单位『亿元』应并回大数值、不该丢")
        self.assertIn("12000", xml, "大数字『12000』应在页上")


class TestFaqLayout(unittest.TestCase):
    """常见问答 / FAQ 版式（F2-2 版式库扩充·2026-06-24）：标题点名「常见问题 / 常见疑问 / 答疑 / 您可能关心 / FAQ」等
    且 2~5 段、**过半段带问号** → 纵向堆叠的问答卡（每张＝「问」铭牌徽标 + 问题加粗 + 铜橙细强调条 + 解答正文）。每条按
    **首个问号**拆「问题 / 解答」（无问号则整条作问题、无解答）。
    钉死：FAQ 独有标记＝每张卡的 **「问」铭牌**＝`prst="plaque"`（每卡 1 枚、计数 = 卡数 n）；plaque 此前全仓未用过（干净唯
    一标记）；问题 / 解答都落进页；配色随主题；**过半带问号才触发**（否则回落要点页）；**只收问答 / 答疑 / FAQ 词**（"痛点
    与对策"等仍走痛点对策、不被抢）；**零回归（普通页 0 枚铭牌）**。
    注意「要点」陷阱：封面 H1 与首个 ## 同名会被去重剥成无题项 → 标题落「要点」→ 门控失效，故每条用例封面标题都
    刻意与 ## 段标题不同。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _plaques(xml):
        # FAQ 独有标记：每张问答卡的「问」铭牌。全 PPT 仅此版式用 plaque，故计数干净标识问答卡。
        return xml.count('prst="plaque"')

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_faq_real_routes_to_cards(self):
        # 标题『常见问题』+ 四段问答 → 4 张问答卡（4 枚「问」铭牌）；问题 / 解答都落进页
        md = ("## 常见问题\n"
              "- 系统支持多少人同时在线？支持万人级并发，按需弹性扩容。\n"
              "- 数据安全怎么保障？全程加密存储，权限分级管控。\n"
              "- 上手难不难？开箱即用，无需培训。\n"
              "- 能对接现有系统吗？开放标准接口，主流 ERP、CRM 都能打通。\n")
        xml = self._slide_xml(markdown_to_pptx("答疑专区", md, with_images=False))
        self.assertEqual(self._plaques(xml), 4, "四段问答应排成 4 张卡（4 枚「问」铭牌）")
        self.assertIn("<a:t>问</a:t>", xml, "「问」铭牌字应落进页")
        self.assertIn("系统支持多少人同时在线？", xml, "问题应落进页")
        self.assertIn("开放标准接口", xml, "解答应落进页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_faq_three_items(self):
        # 『常见疑问』三段 → 3 卡
        md = ("## 常见疑问\n"
              "- 真的不用懂技术也能用吗？是的，全程图形化操作。\n"
              "- 出了问题找谁？专属客服一对一在线响应。\n"
              "- 数据是我的吗？完全归你所有，随时一键导出。\n")
        xml = self._slide_xml(markdown_to_pptx("贴心答疑", md, with_images=False))
        self.assertEqual(self._plaques(xml), 3, "三段问答应排成 3 张卡")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_faq_needs_question_marks(self):
        # 门控：FAQ 标题但**没有问号**（不是真问答） → 不触发（回落要点页），无「问」铭牌
        md = ("## 常见问题\n"
              "- 我们提供全程加密存储与异地备份\n"
              "- 支持万人级并发，弹性扩容\n"
              "- 开箱即用，无需培训\n")
        xml = self._slide_xml(markdown_to_pptx("能力说明", md, with_images=False))
        self.assertEqual(self._plaques(xml), 0, "没有问号不该走问答（应回落要点页，无铭牌）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_faq(self):
        # 零回归：普通 PPT 任何页都不该出现问答铭牌
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._plaques(xml), 0, "普通 PPT 不该误出现问答铭牌")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_faq_does_not_steal_generic(self):
        # 边界：非问答/答疑/FAQ 词的页（"产品介绍"）即便带问号 → 不被问答截走（无铭牌）
        md = ("## 产品介绍\n"
              "- 它能做什么？能管客户、做营销、出报表\n"
              "- 适合谁用？中小企业销售团队\n")
        xml = self._slide_xml(markdown_to_pptx("产品速览", md, with_images=False))
        self.assertEqual(self._plaques(xml), 0, "非问答词页即便带问号也不该被问答截走")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_faq_follows_theme(self):
        # 命名主题「清新绿」：「问」铭牌应使用主题强调色 2FA567；三段 → 3 枚铭牌
        md = ("## 您可能关心的问题\n"
              "- 试用期有多长？提供 14 天全功能免费试用。\n"
              "- 后续怎么收费？按账号数月付或年付，可随时升降配。\n"
              "- 能退款吗？不满意随时退，按未使用时长结算。\n")
        xml = self._slide_xml(markdown_to_pptx("购买答疑", md, style="清新绿 健康", with_images=False))
        self.assertEqual(self._plaques(xml), 3, "三段问答应排成 3 张卡（3 枚铭牌）")
        self.assertIn("2FA567", xml.upper(), "问答铭牌应使用当前主题强调色（清新绿 2FA567）")


class TestAwardsLayout(unittest.TestCase):
    """荣誉资质 / 获奖认证墙版式（F2-2 版式库扩充·2026-06-25）：标题点名「荣誉资质 / 获奖记录 / 所获荣誉 / 权威认证 /
    企业资质」等且 2~5 段 → 并排「奖章卡」（每张＝鎏金圆盘 + 五角星徽 + 奖项 / 资质名称 + 颁发方 / 年份）。每条按冒号拆
    「奖项名：颁发方 / 年份」（无冒号则整条作奖项名）。
    钉死：奖章墙独有标记＝每张卡的 **五角星徽**＝`prst="star5"`（每卡 1 枚、计数 = 卡数 n）；star5 此前全仓未用过（干净唯一
    标记）；奖项名 / 颁发方都落进页；配色随主题；**只收荣誉 / 资质 / 获奖 / 认证复合词**（"产品认证流程"等流程页不被抢、
    "核心团队"等仍走团队页）；**零回归（普通页 0 枚星徽）**。
    注意「要点」陷阱：封面 H1 与首个 ## 同名会被去重剥成无题项 → 标题落「要点」→ 门控失效，故每条用例封面标题都
    刻意与 ## 段标题不同。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _stars(xml):
        # 荣誉墙独有标记：每张奖章卡的五角星徽。全 PPT 仅此版式用 star5，故计数干净标识奖章卡。
        return xml.count('prst="star5"')

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_awards_real_routes_to_cards(self):
        # 标题『荣誉资质』+ 四段奖项 → 4 张奖章卡（4 枚五角星徽）；奖项名 / 颁发方都落进页
        md = ("## 荣誉资质\n"
              "- 国家高新技术企业：2021年认定\n"
              "- ISO9001质量管理体系认证：2020年通过\n"
              "- 行业十佳服务商：2022年评选\n"
              "- 发明专利金奖：国家知识产权局\n")
        xml = self._slide_xml(markdown_to_pptx("企业实力", md, with_images=False))
        self.assertEqual(self._stars(xml), 4, "四段奖项应排成 4 张奖章卡（4 枚五角星徽）")
        self.assertIn("国家高新技术企业", xml, "奖项名应落进页")
        self.assertIn("国家知识产权局", xml, "颁发方应落进页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_awards_three_items(self):
        # 『获奖记录』三段 → 3 卡
        md = ("## 获奖记录\n"
              "- 双软企业认证：工信部备案\n"
              "- 守合同重信用企业：省级\n"
              "- 安全生产标准化一级：应急管理厅\n")
        xml = self._slide_xml(markdown_to_pptx("公司概览", md, with_images=False))
        self.assertEqual(self._stars(xml), 3, "三段奖项应排成 3 张奖章卡")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_awards_no_colon_still_cards(self):
        # 优雅降级：奖项无冒号（不带颁发方）也照样成卡——整条作奖项名，星徽仍在
        md = ("## 资质荣誉\n"
              "- ISO9001质量管理体系认证\n"
              "- 国家高新技术企业\n")
        xml = self._slide_xml(markdown_to_pptx("公司实力", md, with_images=False))
        self.assertEqual(self._stars(xml), 2, "无冒号两段也应成 2 张奖章卡（整条作奖项名）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_plain_deck_has_no_awards(self):
        # 零回归：普通 PPT 任何页都不该出现奖章星徽
        md = "# 公司\n## 核心优势\n- 技术领先\n- 成本可控\n- 交付迅速\n## 业务\n- 智能制造\n- 全国服务\n"
        xml = self._slide_xml(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertEqual(self._stars(xml), 0, "普通 PPT 不该误出现奖章星徽")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_awards_does_not_steal_generic(self):
        # 边界：含"认证"但非荣誉/资质/获奖复合词的页（"产品认证流程"）→ 不被奖章墙截走（无星徽）
        md = ("## 产品认证流程\n"
              "- 提交申请材料\n"
              "- 现场审核评估\n"
              "- 颁发认证证书\n")
        xml = self._slide_xml(markdown_to_pptx("质量体系", md, with_images=False))
        self.assertEqual(self._stars(xml), 0, "非荣誉/资质复合词页（产品认证流程）不该被奖章墙截走")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_awards_follows_theme(self):
        # 命名主题「清新绿」：奖章圆盘应使用主题强调色 2FA567；三段 → 3 枚星徽
        md = ("## 所获荣誉\n"
              "- 双软企业认证：工信部备案\n"
              "- 守合同重信用企业：省级\n"
              "- 安全生产标准化一级：应急管理厅\n")
        xml = self._slide_xml(markdown_to_pptx("品牌荣誉", md, style="清新绿 健康", with_images=False))
        self.assertEqual(self._stars(xml), 3, "三段奖项应排成 3 张奖章卡（3 枚星徽）")
        self.assertIn("2FA567", xml.upper(), "奖章圆盘应使用当前主题强调色（清新绿 2FA567）")


class TestBrandColor(unittest.TestCase):
    """品牌色 F8-1：用户在 style 里点名品牌主色十六进制 → 整套以该色为强调色的专属配色。
    钉死：hex 识别（带#即认、裸串须伴关键词且含数字、纯字母词不误判）、派生 9 键齐全、深浅两套文字反色正确、
    **真渲染时品牌强调色落进页且默认鎏金 B89A5E 被换掉**、**无品牌色时一律 None＝零回归**。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    def test_parse_hash_hex_alone(self):
        # 带 # 即认（# 本身是强颜色信号），无需关键词
        self.assertEqual(_brand_color_from_style("#1A73E8"), (0x1A, 0x73, 0xE8))
        self.assertEqual(_brand_color_from_style("做成 #E60012 这个红"), (0xE6, 0x00, 0x12))

    def test_parse_bare_hex_needs_keyword(self):
        # 裸 6 位串须伴「品牌色/主色」等字样才认；纯文本里偶发的不认
        self.assertIsNone(_brand_color_from_style("E60012"), "裸串无关键词不该认")
        self.assertEqual(_brand_color_from_style("主色调 E60012"), (0xE6, 0x00, 0x12))
        self.assertEqual(_brand_color_from_style("品牌色 1a73e8 深色"), (0x1A, 0x73, 0xE8))

    def test_parse_ignores_wordlike_and_plain(self):
        # 纯字母 6 位英文词（facade/decade 全是 a-f）无数字 → 不误判为颜色；普通风格描述 → None
        self.assertIsNone(_brand_color_from_style("品牌色 facade 很重要"))
        self.assertIsNone(_brand_color_from_style("做个科技感的深色 PPT"))
        self.assertIsNone(_brand_color_from_style(None))
        self.assertIsNone(_brand_color_from_style(""))

    def test_palette_full_nine_keys_and_polarity(self):
        need = {"bg", "bg2", "title", "body", "accent", "accent2", "dim", "card", "card_border"}
        dark = _brand_palette((0x1A, 0x73, 0xE8), False)
        light = _brand_palette((0x1A, 0x73, 0xE8), True)
        self.assertTrue(need.issubset(dark.keys()), "深色品牌板应含全部 9 键")
        self.assertTrue(need.issubset(light.keys()), "浅色品牌板应含全部 9 键")
        self.assertEqual(dark["title"], "FFFFFF", "深底品牌主题标题应为白")
        self.assertEqual(light["bg2"], "FFFFFF", "浅底品牌主题亮面应为纯白")
        self.assertNotEqual(light["title"], "FFFFFF", "浅底品牌主题标题应为深色（非白）")
        self.assertIsNone(_brand_palette(None, False), "无色 → None")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_render_brand_accent_replaces_default_gold(self):
        # 品牌色（深色）→ 派生强调色真落进页，且默认鎏金 B89A5E 被换掉（证明整套确实切到了品牌配色）
        md = "## 核心优势\n- 技术领先，自主可控\n- 服务全国，响应迅速\n- 成本可控，交付准时\n"
        rgb = (0x1A, 0x73, 0xE8)
        expect = _brand_palette(rgb, False)["accent"].upper()
        xml = self._slide_xml(markdown_to_pptx("产品方案", md, style="品牌色 #1A73E8 深色", with_images=False)).upper()
        self.assertIn(expect, xml, "品牌强调色应落进页（标题强调条等）")
        self.assertNotIn("B89A5E", xml, "切到品牌色后不应再残留默认鎏金强调色")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_render_brand_light_variant(self):
        md = "## 公司简介\n- 成立十年，深耕行业\n- 客户遍布全国\n"
        rgb = (0xC8, 0x10, 0x2E)
        expect = _brand_palette(rgb, True)["accent"].upper()
        xml = self._slide_xml(markdown_to_pptx("企业介绍", md, style="品牌色 #C8102E 浅色", with_images=False)).upper()
        self.assertIn(expect, xml, "浅色品牌主题强调色应落进页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_render_no_brand_is_zero_regression(self):
        # 零回归：没点名品牌色、又没命中任何命名主题的普通深色 PPT 仍用默认鎏金 B89A5E
        # （style 留空，避免「科技感」等词误命中命名主题；标题「路演方案」走默认深色 → 强调色仍是鎏金）
        md = "## 优势\n- 技术领先\n- 服务周到\n"
        xml = self._slide_xml(markdown_to_pptx("路演方案", md, with_images=False)).upper()
        self.assertIn("B89A5E", xml, "无品牌色 → 仍是默认鎏金主题（零回归）")


class TestSlideTransition(unittest.TestCase):
    """基础动画（开发文档 4.4「原生可编辑生成（增强）」范围）：每页加一个温和的淡入切换，放映(F5)时整套演示更顺滑。
    钉死：每张幻灯片 XML 含 `<p:transition><p:fade/>` 且插在 clrMapOvr 之后（schema 顺序）、过渡只是放映元数据**不影响正文落页（零回归）**、helper 拿到非法对象优雅降级返回 False。"""

    @staticmethod
    def _slide_xmls(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return {
            n: z.read(n).decode("utf-8", "ignore")
            for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        }

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_every_slide_has_fade_transition(self):
        md = "# 公司介绍\n## 简介\n- 专注智能制造\n- 服务全国客户\n## 优势\n- 技术领先\n- 成本可控\n"
        parts = self._slide_xmls(markdown_to_pptx("公司介绍", md, with_images=False))
        self.assertTrue(parts, "应生成幻灯片")
        for n, xml in parts.items():
            self.assertIn("<p:transition", xml, f"{n} 应带切换动画（基础动画）")
            self.assertIn("<p:fade", xml, f"{n} 应是温和的淡入过渡")
            # schema 顺序：transition 必须排在 clrMapOvr 之后（否则 PowerPoint 严格校验会拒）
            pos_clr = xml.find("</p:clrMapOvr>")
            pos_tx = xml.find("<p:transition")
            self.assertTrue(pos_clr >= 0 and pos_tx > pos_clr, f"{n} 过渡应插在 clrMapOvr 之后")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_transition_is_zero_regression_on_content(self):
        # 过渡只是放映元数据：正文/标题照常落页，一字不丢
        md = "# 季度汇报\n## 营收\n- 营收增长两成\n- 利润率提升明显\n"
        body = "".join(self._slide_xmls(markdown_to_pptx("季度汇报", md, with_images=False)).values())
        self.assertIn("营收增长两成", body, "过渡不应影响正文落页")
        self.assertIn("利润率提升明显", body)

    def test_apply_transition_degrades_safely(self):
        # helper 优雅降级：拿到没有 _element 的对象 → 走 except、返回 False、绝不抛
        class _Bad:
            pass

        self.assertFalse(_apply_slide_transition(_Bad(), "fade", "med"), "非法对象应安全返回 False")


class TestUniversalBackgroundAndNoPills(unittest.TestCase):
    """用户 2026-06-25 两条硬要求钉死：
      ① **每一页 PPT 都要有背景图、绝不留空白底**——只要整套里有任意一张配图成功，封面/目录/正文/表格/图表/
         复合/结尾**每一页**都要铺到背景图；封面生图失败也从「整套图池」回填（历史空白根因＝generate_all 从不
         回填封面 → 封面+目录空白）。浅色主题同样铺图（压白色薄纱保深字可读）。仅 with_images=False 或整套一张
         都没成功时才退渐变底（这才是"空白"的唯一来源）。
      ② **左右像椭圆的胶囊(stadium)排版不得出现在正文卡片里**——竖排内容卡 cstyle==2 过去用 radius=0.5 的全圆角
         （大数字左 + 文字右），太难看；现改轻圆角。封面底部的小关键词胶囊条、对比条形图的细轨道（都很矮）不在此列。

    真 .pptx 装配 + 解包校验（需 python-pptx）。配图走 monkeypatch：把 ppt_assets.available/generate_all 换成
    离线桩、吐一张合法 1×1 PNG，全程不连模型。"""

    @staticmethod
    def _png_1x1():
        """stdlib 现造一张合法 1×1 真彩 PNG（python-pptx 装配、ppt_assets.img_size 量尺寸都认）。"""
        import struct
        import zlib

        sig = b"\x89PNG\r\n\x1a\n"

        def _chunk(typ, data):
            body = typ + data
            return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

        ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)  # 1×1、8bit、真彩 RGB
        idat = zlib.compress(b"\x00\x00\x00\x00")            # 一行：滤波字节0 + 一个黑像素
        return sig + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")

    def _gen_with_stub_images(self, title, md, *, style=None, cover_ok=True):
        """整套生图换成离线桩后调 markdown_to_pptx。cover_ok=False＝模拟"封面失败、章节图成功"。"""
        import owlagent_engine.ppt_assets as _pa

        png = self._png_1x1()
        _orig_avail, _orig_gen = _pa.available, _pa.generate_all

        def _stub_gen(style_hint, page_topics, zones=None, page_themes=None, *, deck_title=""):
            illus = {s: png for s in dict.fromkeys(page_topics) if (s or "").strip()}
            return (png if cover_ok else None), illus

        try:
            _pa.available = lambda: True
            _pa.generate_all = _stub_gen
            return markdown_to_pptx(title, md, style=style, with_images=True)
        finally:
            _pa.available, _pa.generate_all = _orig_avail, _orig_gen

    @staticmethod
    def _slide_xmls(data):
        import io
        import re as _re
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return {
            n: z.read(n).decode("utf-8", "ignore")
            for n in z.namelist()
            if _re.match(r"ppt/slides/slide\d+\.xml$", n)
        }

    @staticmethod
    def _has_fullbleed_picture(xml):
        """整页背景图＝一个铺满版心(ext = 版宽×版高)的 <p:pic>。据此把"整页背景图"与"小图标图片"
        （ppt_icons 也以 <p:pic> 内嵌、但很小）干净区分——光看有没有 <p:pic> 会被图标蒙混。"""
        import re as _re

        needle = '<a:ext cx="%d" cy="%d"' % (SLIDE_W, SLIDE_H)
        return any(needle in pic for pic in _re.findall(r"<p:pic>.*?</p:pic>", xml, _re.S))

    # 一套"什么都有"的素材：≥2 节(出目录) + 数字卡页 + 原生表格页 + 原生图表页 + 普通要点页。
    _RICH_MD = (
        "## 公司概览\n- 深耕行业二十余年，服务覆盖全国主要城市群与重点客户\n- 技术与服务双轮驱动，持续创造可量化价值\n"
        "## 关键数据\n- 2003｜公司成立\n- 20+ 年｜专注主业\n- 万台级｜年交付能力\n- 国网·南网｜长期定制供应\n"
        "## 套餐对比\n| 套餐 | 价格 | 名额 |\n| --- | --- | --- |\n| 基础版 | 99元 | 10人 |\n| 旗舰版 | 999元 | 不限 |\n"
        "## 季度营收\n```chart\n类型: 柱状图\n标题: 季度营收\n类别: Q1, Q2, Q3, Q4\n营收: 120, 180, 220, 260\n```\n"
        "## 服务体系\n- 售前咨询：资深顾问一对一拆解需求并给出选型建议\n- 交付实施：标准化流程保障项目按期高质量落地\n- 售后保障：全周期质保与快速响应让客户无后顾之忧\n"
    )

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_every_slide_has_background_picture_dark(self):
        # 深色路演主题：封面/目录/各正文/表格/图表/结尾——**每一页**都要有整页背景图(<p:pic>)。
        xmls = self._slide_xmls(self._gen_with_stub_images("2026 招商路演", self._RICH_MD))
        self.assertGreaterEqual(len(xmls), 7, "应含封面+目录+5内容页+结尾")
        for n, xml in xmls.items():
            self.assertTrue(self._has_fullbleed_picture(xml), f"{n} 必须有整页背景图（用户：每页都要有背景图、绝不空白底）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_every_slide_has_background_picture_light(self):
        # 浅色品牌手册：过去封面/目录走"干净浅底"不铺图＝用户眼里的"空白"；现也要铺图（白纱压底、深字可读）。
        xmls = self._slide_xmls(self._gen_with_stub_images("企业品牌手册", self._RICH_MD))
        for n, xml in xmls.items():
            self.assertTrue(self._has_fullbleed_picture(xml), f"{n} 浅色主题也必须每页有整页背景图")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_cover_and_toc_backfilled_when_cover_image_fails(self):
        # 历史根因：generate_all 从不回填封面 → 封面生图失败＝封面+目录空白。现整套图池回填 → 仍每页有图。
        xmls = self._slide_xmls(self._gen_with_stub_images("2026 产品发布会", self._RICH_MD, cover_ok=False))
        for n, xml in xmls.items():
            self.assertTrue(self._has_fullbleed_picture(xml), f"{n} 封面生图失败时全套仍要每页有整页背景图（从图池回填）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_no_images_path_is_pure_gradient_zero_regression(self):
        # with_images=False（纯文本/离线）：图池为空 → 一张背景图都不该凭空造，全走渐变底（零回归）。
        xmls = self._slide_xmls(markdown_to_pptx("2026 招商路演", self._RICH_MD, with_images=False))
        for n, xml in xmls.items():
            self.assertFalse(self._has_fullbleed_picture(xml), f"{n} 不生图时不应凭空造出整页背景图（应纯渐变底）")
        self.assertIn("<a:gradFill", "".join(xmls.values()), "不生图时背景应是渐变填充")

    @staticmethod
    def _count_large_pills(xml):
        """数"又宽又高的全圆角矩形(胶囊卡)"：prst=roundRect 且 adj≈val 50000(半径≈0.5) 且 cx≥0.30·版宽、cy≥0.09·版高。
        阈值刻意只命中正文大卡那种 stadium 形——**排除**封面小关键词胶囊与对比条形图细轨道（两者 cy 都很小）。"""
        import re as _re

        big = 0
        for sp in _re.findall(r"<p:sp>.*?</p:sp>", xml, _re.S):
            if 'prst="roundRect"' not in sp:
                continue
            m_adj = _re.search(r'name="adj"\s+fmla="val\s+(\d+)"', sp)
            if not m_adj or int(m_adj.group(1)) < 45000:  # 只看接近 0.5 的全圆角(≥0.45)
                continue
            m_ext = _re.search(r'<a:ext\s+cx="(\d+)"\s+cy="(\d+)"', sp)
            if not m_ext:
                continue
            cx, cy = int(m_ext.group(1)), int(m_ext.group(2))
            if cx >= int(SLIDE_W * 0.30) and cy >= int(SLIDE_H * 0.09):
                big += 1
        return big

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_no_stadium_pill_cards_in_content(self):
        # 6 节×3 条长要点 → 竖排内容卡，LOOKS 轮换必经 cstyle==2(第3、6页)。校验：没有"又宽又高"的全圆角胶囊卡。
        secs = []
        for i, name in enumerate(["甲篇", "乙篇", "丙篇", "丁篇", "戊篇", "己篇"], 1):
            secs.append(
                f"## {name}\n"
                f"- 这是第{i}节的第一条较长的说明文字，用于稳定落到竖排内容卡版式而非短词宫格\n"
                f"- 这是第{i}节的第二条较长的说明文字，确保每页都有足够字数走多卡竖排布局\n"
                f"- 这是第{i}节的第三条较长的说明文字，让卡面样式按 LOOKS 轮换覆盖到大号编号款\n"
            )
        data = markdown_to_pptx("项目汇报", "".join(secs), with_images=False)
        xmls = self._slide_xmls(data)
        self.assertGreaterEqual(len(xmls), 8, "应有封面+目录+6内容页+结尾，才能跑满 LOOKS 轮换覆盖 cstyle==2")
        pills = self._count_large_pills("".join(xmls.values()))
        self.assertEqual(pills, 0, "正文里不得出现左右像椭圆的大胶囊卡（用户 2026-06-25 禁用）")

    # —— 用户 2026-06-26 铁律：做 PPT 时**遮罩(整页蒙版)与填充色(卡片底)都必须带透明度**，
    #    要像参考 PPT《今日AI新闻速览》那样半透叠在背景图上——没透明度会很难看。
    #    历史坑：浅色主题的卡片曾写死 100% 不透明(_fill_alpha 传 100)＝实心白卡盖死背景图，难看。
    #    现浅色卡片也半透(≥90% 但 <100%)。本门禁钉死：铺图后，形状自身填充(spPr 下 solidFill)绝不得写死全不透明，
    #    且确有遮罩级 + 卡片级两档半透明填充——深浅两主题都查。
    @staticmethod
    def _shape_fill_alphas(xml):
        """逐个 <p:sp> 取『形状自身填充』(spPr 第一个 solidFill)的 alpha 千分比，连同是否整页(遮罩)。
        只看形状填充——不含文字色/描边色(那些 solidFill 在 txBody / a:ln 里)，也不含渐变遮罩(gradFill 另算)。"""
        import re as _re

        out = []  # [(alpha_int, is_fullbleed)]
        for sp in _re.findall(r"<p:sp>.*?</p:sp>", xml, _re.S):
            m = _re.search(r"<p:spPr\b.*?</p:spPr>", sp, _re.S)
            if not m:
                continue
            sppr = m.group(0)
            sf = _re.search(r"<a:solidFill>.*?</a:solidFill>", sppr, _re.S)
            if not sf:
                continue
            fb = ('<a:ext cx="%d" cy="%d"' % (SLIDE_W, SLIDE_H)) in sppr  # 整页矩形＝遮罩蒙版
            for v in _re.findall(r'<a:alpha val="(\d+)"', sf.group(0)):
                out.append((int(v), fb))
        return out

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_masks_and_card_fills_all_carry_transparency(self):
        # 深(路演)、浅(品牌手册)两主题各跑一遍：铺图后遮罩与卡片填充都要半透、绝不写死全不透明。
        for title in ("2026 招商路演", "企业品牌手册"):
            data = self._gen_with_stub_images(title, self._RICH_MD)
            body = "".join(self._slide_xmls(data).values())
            fills = self._shape_fill_alphas(body)
            self.assertTrue(fills, f"《{title}》铺图后应有带透明度的遮罩/卡片填充")
            # ① 铁律：任何形状填充都不得写死全不透明(>=100%)——用户：没透明度很难看
            opaque = [a for a, _ in fills if a >= 100000]
            self.assertEqual(opaque, [], f"《{title}》填充不得写死全不透明(遮罩/卡片必须半透)：{opaque}")
            # ② 确有『遮罩级』半透明填充(整页蒙版，压在图上保文字对比度)
            masks = [a for a, fb in fills if fb]
            self.assertTrue(masks, f"《{title}》应有整页半透明遮罩")
            self.assertTrue(all(0 < a < 100000 for a in masks), f"《{title}》遮罩须半透：{sorted(set(masks))}")
            # ③ 确有『卡片级』半透明填充(非整页)，落在统一口径填充带 70000~85000(即 15%~30% 透明，#332)，
            #    证明填充色真带透明度、不是退回实心卡。
            cards = [a for a, fb in fills if not fb and 70000 <= a <= 85000]
            self.assertTrue(cards, f"《{title}》应有卡片级半透明填充(alpha 70000~85000=15%~30%透)证明填充带透明度")


class TestImageStyleVariety(unittest.TestCase):
    """用户 2026-06-26 铁律：背景图/配图的设计风格要多变——四种：①苹果手机实拍真人 ②电影感光线 ③插画
    ④黑白线稿。**用户没特殊要求时默认①苹果实拍真人**；用户点了某种风格就按他的来。
    （用户 2026-07-02：「极简/简约」风格已删除、就当不存在——只写这类词＝当没写、回默认丰富背景。）
    钉死：默认走 iPhone 实拍真人(绝不再是老的 3D 渲染插画)、四类关键词各自路由、黑白线稿恒单色、
    用户自己写的别的风格(如「路演大气」)＝custom 原样走旧逻辑零回归。纯函数、全程离线、不连模型。"""

    def setUp(self):
        from owlagent_engine import ppt_assets as pa
        self.pa = pa
        # 存档并复位模块级风格状态，免得污染别的用例
        self._saved = (pa._LIGHT_THEME, pa._BRAND_ACTIVE, pa._BRAND, pa._LOGO)
        pa.set_light(False)
        pa._BRAND_ACTIVE = False
        pa._BRAND = None
        pa._LOGO = None

    def tearDown(self):
        pa = self.pa
        pa._LIGHT_THEME, pa._BRAND_ACTIVE, pa._BRAND, pa._LOGO = self._saved

    # —— 关键词路由 ——
    def test_empty_style_defaults_to_photo(self):
        for sh in (None, "", "   ", "\t\n"):
            self.assertEqual(self.pa._image_style_key(sh), "photo", f"没特殊要求({sh!r})应默认苹果实拍真人")

    def test_four_named_styles_route(self):
        cases = {
            "photo": ["苹果手机拍照的真人效果", "真人实拍", "写实摄影", "iPhone photo", "photorealistic"],
            "cinematic": ["电影感光线", "电影感", "影视质感", "cinematic", "filmic"],
            "illustration": ["插画风格", "插图", "手绘卡通", "矢量插画", "illustration", "cartoon"],
            "lineart": ["黑白线稿设计风格", "线稿", "线描", "钢笔画", "line art", "sketch"],
        }
        for key, hints in cases.items():
            for h in hints:
                self.assertEqual(self.pa._image_style_key(h), key, f"『{h}』应路由到 {key}")

    # —— 用户 2026-07-02：「极简/简约」风格已删除、就当不存在。minimal 这一路彻底删除；只写这类词＝当没写、回默认 photo（丰富背景）——
    def test_minimal_words_no_longer_a_style(self):
        # minimal 这一路已从风格表里彻底删除
        self.assertNotIn("minimal", dict(self.pa._IMG_STYLE_KEYS), "minimal 关键词路由已删除")
        self.assertNotIn("minimal", self.pa._IMG_STYLES, "minimal 风格定义已删除")
        # 只写了「极简/简约/留白/性冷淡」这类词 → 当没写、回默认 photo（出丰富背景，绝不留白）
        for h in ("极简", "简约", "极简高级", "简约留白", "性冷淡", "minimalist"):
            self.assertEqual(self.pa._image_style_key(h), "photo",
                             f"『{h}』应当没写、回默认 photo（丰富背景），绝不再是 minimal")

    def test_keyword_embedded_in_sentence_routes(self):
        # style 是「用户原话填进来」，可能是一整句——关键词嵌在句中也要认出来
        self.assertEqual(self.pa._image_style_key("背景请用插画风格，配色清新一点"), "illustration")
        self.assertEqual(self.pa._image_style_key("整体走电影感光线，深色大气"), "cinematic")
        self.assertEqual(self.pa._image_style_key("我想要黑白线稿的设计风格"), "lineart")

    def test_unmatched_nonempty_is_custom(self):
        for h in ("路演大气", "中式雅致", "科技未来感", "高端商务"):
            self.assertEqual(self.pa._image_style_key(h), "custom", f"『{h}』非四类应作 custom 原样尊重")

    # —— 默认＝苹果实拍真人：背景与配图都必须是「照片」、绝不再是老的 3D 渲染插画 ——
    def test_default_prompts_are_iphone_photo_not_3d(self):
        for prompt in (self.pa._bg_prompt("cover", None, theme="AI赋能销售"),
                       self.pa._bg_prompt("content", None),
                       self.pa._illus_prompt("增长趋势", None)):
            self.assertIn("iPhone", prompt, "默认应是苹果实拍真人照片")
            self.assertIn("photorealistic", prompt)
            # 绝不再带老默认的 3D 渲染/半 3D 插画字样（那是被替换掉的旧默认）
            self.assertNotIn("3D render", prompt, "默认照片风不该出现 3D 渲染字样")
            self.assertNotIn("semi-3D", prompt)

    def test_user_style_overrides_default_photo(self):
        # 用户明确要插画 → 就走插画，不被默认照片盖过
        p = self.pa._illus_prompt("服务体系", "插画风格")
        self.assertIn("editorial illustration", p)
        self.assertNotIn("iPhone", p, "用户要插画就别给照片")

    # —— 黑白线稿恒单色：哪怕浅色主题/品牌色，也不许注入彩色 ——
    def test_lineart_is_monochrome(self):
        for prompt in (self.pa._bg_prompt("cover", "黑白线稿"), self.pa._illus_prompt("产品流程", "线稿")):
            self.assertIn("black-and-white", prompt)
            self.assertIn("monochrome", prompt)

    def test_lineart_stays_mono_under_light_and_brand(self):
        self.pa.set_light(True)
        self.pa._BRAND = (200, 60, 40)
        self.pa._BRAND_ACTIVE = True
        p = self.pa._illus_prompt("服务体系", "黑白线稿")
        self.assertIn("monochrome", p, "线稿在浅色/品牌色下仍须黑白")
        self.assertNotIn("brand color #", p, "线稿不该被品牌色染色")
        self.assertNotIn("bright, airy", p, "线稿不该被浅色调染色")

    # —— 品牌色：换配色不换媒介（照片仍是照片，只是朝品牌色靠） ——
    def test_brand_color_tints_photo_but_keeps_medium(self):
        self.pa._BRAND = (12, 70, 130)
        self.pa._BRAND_ACTIVE = True
        p = self.pa._illus_prompt("增长", None)  # 默认 photo + 品牌色
        self.assertIn("iPhone", p, "品牌色下默认仍是苹果实拍真人")
        self.assertIn("brand color #0C4682", p, "应朝品牌色靠")

    # —— 浅色主题：默认照片走通透明亮调 ——
    def test_light_theme_photo_is_bright_airy(self):
        self.pa.set_light(True)
        p = self.pa._illus_prompt("服务体系", None)
        self.assertIn("iPhone", p)
        self.assertIn("bright, airy", p, "浅色主题配图应通透明亮")

    # —— custom 也走精细真实场景（用户 2026-06-26 明令：抽象/留空老规矩**全局删除**，含用户自定义风格）——
    def test_custom_style_also_rich_real_scene(self):
        bg = self.pa._bg_prompt("cover", "路演大气", theme="2026招商路演")
        # 仍以用户风格词「路演大气」打头、仍走老的 _CINE_QUALITY 高级质感，但基底已是"精细真实场景"
        self.assertTrue(bg.startswith("路演大气, premium, sophisticated, cinematic, finely detailed real scene"), bg[:80])
        self.assertIn("ultra-detailed high-end 3D render", bg, "custom 仍走老的 _CINE_QUALITY")
        self.assertIn("richly detailed, finely designed real scene", bg, "custom 背景也是精细真实场景")
        self.assertIn("never a flat color block", bg, "custom 背景也禁平涂/留空")
        self.assertIn("2026招商路演", bg, "custom 背景也贴主题")
        illus = self.pa._illus_prompt("增长趋势", "中式雅致")
        self.assertNotIn("conceptual illustration representing the theme", illus, "custom 配图不再走抽象概念图老串")
        self.assertIn("中式雅致", illus, "custom 配图仍尊重用户风格词")
        self.assertIn("richly detailed, finely designed real scene", illus, "custom 配图也是精细真实场景")
        self.assertIn("增长趋势", illus, "custom 配图也贴该页主题")

    # —— 用户 2026-06-26 核心明令：默认背景/配图＝**精细真实场景** + **贴该页内容** + **与版式让位融合**，禁平涂/留空 ——
    def test_default_bg_illus_are_rich_realscene_content_matched_fused(self):
        for prompt in (self.pa._bg_prompt("cover", None, theme="品牌色彩规范"),
                       self.pa._illus_prompt("品牌色彩规范", None)):
            # 精细全幅真实场景（不再"简单/抽象/中间留空"）
            self.assertIn("richly detailed, finely designed real scene", prompt, "默认必须是精细真实场景")
            self.assertIn("fills the whole frame edge to edge", prompt, "真实场景须铺满整幅")
            # 禁平涂/纯色/简单渐变/空洞留白
            self.assertIn("never a flat color block", prompt)
            self.assertIn("never an empty minimalist void", prompt)
            # 贴该页内容：主题入提示 + 命中"品牌/视觉/设计"类 → 真实设计/品牌场景主体
            self.assertIn("品牌色彩规范", prompt, "背景须贴该页主题")
            self.assertIn(self.pa._scene_kind("品牌色彩规范"), prompt, "须落到与内容契合的真实场景主体")
            # 与版式融合：为叠加文字留"安静但仍精细"的一侧、文字仍清晰可读
            self.assertIn("stay perfectly readable", prompt)
            self.assertIn("fuse with the slide layout", prompt)
            self.assertIn("never an empty flat panel", prompt, "让位区也得是真实场景的一部分、绝不空白平板")

    # —— 老规矩**永远删除、绝不再出现**（用户逐字点名的那套"尽量简单/抽象/边角淡纹理/中间大片留空"）——
    def test_old_abstract_emptycenter_rule_is_gone(self):
        for prompt in (self.pa._bg_prompt("cover", None, theme="AI赋能"),
                       self.pa._bg_prompt("content", None, theme="服务流程"),
                       self.pa._illus_prompt("增长趋势", None)):
            for banned in ("very restrained", "faint tasteful texture", "never busy",
                           "abstract conceptual visual metaphor", "low-contrast negative space",
                           "generous clean negative space"):
                self.assertNotIn(banned, prompt, f"老规矩残留：『{banned}』必须永远删除")

    # —— zone（文字落哪侧）真切进提示词：左/右各自生效，让画面在那侧留安静区与版式一次成型 ——
    def test_cover_and_slide_share_subject_without_repeating_headings(self):
        title = "仓储配送方案"
        theme = self.pa.cover_theme(title, ["", title, "试点范围"])
        self.assertEqual(theme, title + "、试点范围")
        self.assertIn("warehouse", self.pa._bg_prompt("cover", None, theme=theme)[:48])
        self.assertIn("warehouse", self.pa._illus_prompt(self.pa.slide_theme(title, "试点范围"), None)[:48])

    def test_subject_precedes_shared_image_instructions(self):
        for style in (None, "黑白线稿", "插画风格", "中式雅致"):
            topic = "仓库复测与交付"
            for prompt in (self.pa._bg_prompt("cover", style, theme=topic), self.pa._illus_prompt(topic, style)):
                self.assertIn(topic, prompt[:120])
                self.assertLess(prompt.index(topic), prompt.find("fills the whole frame") if "fills the whole frame" in prompt else len(prompt))
                self.assertEqual(prompt.count(topic), 1)

    def test_zone_is_composed_into_prompt(self):
        self.assertIn("the LEFT side", self.pa._bg_prompt("content", None, theme="数据增长", zone="left"))
        self.assertIn("the RIGHT side", self.pa._bg_prompt("content", None, theme="数据增长", zone="right"))
        self.assertIn("the LOWER area", self.pa._illus_prompt("六大场景", None, "bottom"))

    # —— 线稿是用户**主动点名**的媒介：尊重其白底线描美学，不被"精细真实场景/禁留空"强行覆盖，但仍贴题+给文字留一侧干净 ——
    #    （用户 2026-07-02：极简/简约已删除、就当不存在——不再走这条"保留留白美学"的路，只剩线稿）
    def test_lineart_keeps_its_aesthetic(self):
        hint = "黑白线稿"
        p = self.pa._bg_prompt("cover", hint, theme="服务体系")
        self.assertNotIn("richly detailed, finely designed real scene", p, f"『{hint}』不该被强塞精细真实场景")
        self.assertNotIn("never a flat color block", p, f"『{hint}』不该被强塞禁平涂")
        self.assertIn("服务体系", p, f"『{hint}』仍要贴该页主题")
        self.assertIn("clean and uncluttered for overlaid text", p, f"『{hint}』仍给文字留一侧干净")

    # —— 逐页背景：generate_all 收到的是**每页标题**（非每节·作 illus_map 键），zone 与页等长左右交替，
    #    且 page_themes 与页等长、每条＝「标题＋该页要点关键词」——真正喂进生图、让背景**逐页贴该页内容**（用户 2026-07-02 issue1）——
    def test_per_page_topics_and_zones_passed_to_generate_all(self):
        import owlagent_engine.ppt_assets as _pa
        captured = {}

        def _cap(style_hint, page_topics, zones=None, page_themes=None, *, deck_title=""):
            captured["deck_title"] = deck_title
            captured["topics"] = list(page_topics)
            captured["zones"] = list(zones or [])
            captured["themes"] = list(page_themes or [])
            return None, {}

        _orig_avail, _orig_gen = _pa.available, _pa.generate_all
        try:
            _pa.available = lambda: True
            _pa.generate_all = _cap
            md = ("## 数据增长概览\n- 营收同比增长 120%\n- 客户规模翻三倍\n\n"
                  "## 实施流程四步走\n- 调研\n- 设计\n- 落地\n- 复盘\n\n"
                  "## 六大应用场景\n- 销售\n- 客服\n- 市场\n- 运营\n- 管理\n- 培训\n")
            markdown_to_pptx("测试逐页背景", md, style=None, with_images=True)
        finally:
            _pa.available, _pa.generate_all = _orig_avail, _orig_gen
        self.assertEqual(captured.get("deck_title"), "测试逐页背景")
        self.assertEqual(captured.get("topics"), ["数据增长概览", "实施流程四步走", "六大应用场景"],
                         "应按**每页标题**逐页生背景（不是按节复用）")
        self.assertEqual(len(captured.get("zones", [])), len(captured.get("topics", [])), "zone 须与页等长")
        self.assertEqual(captured["zones"], ["right", "left", "right"], "zone 左右交替、整套版面有节奏")
        # page_themes：与页等长、每条含该页标题、且比"光标题"更丰富（带该页要点关键词）——逐页定制背景的关键
        themes = captured.get("themes", [])
        self.assertEqual(len(themes), len(captured["topics"]), "画面主题文本 page_themes 须与页等长")
        for _topic, _theme in zip(captured["topics"], themes):
            self.assertIn(_topic, _theme, f"每页主题文本应含该页标题[{_topic}]，背景才逐页贴该页内容")
        self.assertIn("营收同比增长", themes[0], "首页主题文本应带该页要点关键词、而非只有标题（背景不再千篇一律）")
        self.assertIn("调研", themes[1], "次页主题文本应带该页要点关键词")

    # —— #322 续（用户"继续优化"）：内容→真实场景的词典要覆盖更多常见页型，别动不动掉进"通用商务场景"兜底 ——
    def test_scene_kinds_cover_more_common_pagetypes(self):
        _fallback = self.pa._scene_motif("随便聊聊一个不沾边的标题")  # 必是通用兜底（该标题不命中任何类型）
        self.assertEqual(_fallback, "a premium, authentic, finely-detailed professional business scene")
        self.assertIsNone(self.pa._scene_kind("随便聊聊一个不沾边的标题"), "不沾边标题应回 None（走兜底）")
        # 这些常见页型都得**落到各自具体真实场景**（非 None、且不是通用兜底）：产品/智能/痛点/方案/能力/战略/
        # 生态/营销/荣誉/质量/绿色/全球/金融。括号里是确保"该类型是首个命中"的干净标题。
        cases = [
            "产品功能矩阵", "AI 智能助手", "三大经营痛点", "整体解决方案", "四大核心能力",
            "三年战略蓝图", "开放生态共赢", "线上营销推广", "权威资质认证", "精工品质工艺",
            "绿色低碳发展", "海外市场拓展", "融资与资本运作",
        ]
        for topic in cases:
            sk = self.pa._scene_kind(topic)
            self.assertIsNotNone(sk, f"『{topic}』应命中具体真实场景类型，而不是回 None 掉进兜底")
            self.assertNotEqual(sk, _fallback, f"『{topic}』不该退化成通用兜底场景")
            self.assertEqual(self.pa._scene_motif(topic), sk, f"『{topic}』_scene_motif 应直接取该具体场景")
            # 且这条具体场景真切进到配图提示词里（贴该页内容）
            self.assertIn(sk, self.pa._illus_prompt(topic, None), f"『{topic}』的具体场景须落进配图提示词")
        # 老的 8 类一字未动、零回归：品牌色彩仍走"品牌/设计"类（门禁别处已钉死它进提示词）
        self.assertIsNotNone(self.pa._scene_kind("品牌色彩规范"))

    # —— #322 续：封面"文档类型"小标签——标题本身已含该中文词时（如"…手册"）只留英文眉题，别"手册 MANUAL"和标题重复 ——
    def test_cover_doc_kind_label_drops_redundant_chinese(self):
        from owlagent_engine.pptxgen import _doc_kind_label
        # 标题已自带"手册"二字 → 中文置空、只回英文（封面就不会出现刺眼的"手册"叠"…手册"）
        self.assertEqual(_doc_kind_label("品牌视觉识别系统手册"), ("", "MANUAL"))
        self.assertEqual(_doc_kind_label("星辰科技 2026 战略报告"), ("", "REPORT"))
        self.assertEqual(_doc_kind_label("产品手册"), ("", "PRODUCT GUIDE"), "标题就叫'产品手册'→中文置空、只留英文眉题")
        # 标题没自带该中文词 → 仍给完整双语标签（如"公司介绍"匹配到规范名"企业介绍"，标题里没有"企业介绍"四字）
        self.assertEqual(_doc_kind_label("星辰公司介绍"), ("企业介绍", "COMPANY PROFILE"))
        # 完全不像任何文档类型 → 不加标签
        self.assertIsNone(_doc_kind_label("数据增长概览"))


class TestPptImageStyleGuidance(unittest.TestCase):
    """门禁（#321）：做 PPT 的系统提示必须把「4 种配图画风 + 默认苹果实拍真人」讲给模型听。
    否则用户说「做个黑白线稿风的 PPT」时，模型未必把关键词原样填进 style，
    ppt_assets 的画风路由（TestImageStyleVariety 那套）就触发不了——这条把「模型知道有这 4 种、
    且默认是苹果实拍」钉死，让上一程做的画风能力真能被自然对话用上。
    （用户 2026-07-02：「极简/简约」画风已删除、就当不存在，系统提示里不再提它。）"""

    def test_tool_guide_surfaces_four_styles_and_iphone_default(self):
        from owlagent_engine import prompt
        guide = prompt.TOOL_GUIDE
        # 默认＝苹果手机实拍真人
        self.assertIn("苹果", guide)
        self.assertIn("实拍", guide)
        # 4 种画风都点名（实拍已含上面；这里查其余三种的代表字样）
        for kw in ("电影感", "插画", "黑白线稿"):
            self.assertIn(kw, guide, f"系统提示里应点名画风「{kw}」，否则模型不知道有这种")
        # 「极简/简约」已删除、就当不存在：系统提示里绝不再提，免得模型又去出简单/留白背景
        self.assertNotIn("极简高级", guide, "极简画风已删除，系统提示里不该再提")
        # 明确叫模型把画风写进 style（触发路由的关键）
        self.assertIn("style", guide)

    def test_guidance_reaches_assembled_system_prompt(self):
        from owlagent_engine import prompt
        sp = prompt.build_system_prompt()
        self.assertIn("苹果", sp, "拼好的系统提示里应保留配图画风指引")
        self.assertIn("黑白线稿", sp)


class TestDiagramShortTitleGuidance(unittest.TestCase):
    """门禁（用户 2026-07-30 明令）：结构图版式的「精简标题」必须由大模型**总结提炼**，
    绝不是系统机械截长句前几个字。故系统提示必须明令模型：中心辐射/循环/同心圆/鱼骨图/思维导图/关系网络
    这类版式的要点一律写成「短标题：说明」两段式——短标题进形状、说明全文落图例。"""

    def test_tool_guide_mandates_short_title_colon_desc(self):
        from owlagent_engine import prompt
        guide = prompt.TOOL_GUIDE
        self.assertIn("短标题：说明", guide, "必须教模型写「短标题：说明」两段式")
        self.assertIn("总结提炼", guide, "必须明令短标题是模型总结提炼的")
        for kw in ("中心辐射", "同心圆", "鱼骨图", "思维导图", "关系网络"):
            self.assertIn(kw, guide, f"应点名结构图版式「{kw}」")
        self.assertIn("机械截断", guide, "必须告诫只写长句会被机械截断（防半句话进形状）")

    def test_guidance_reaches_assembled_system_prompt(self):
        from owlagent_engine import prompt
        sp = prompt.build_system_prompt()
        self.assertIn("短标题：说明", sp, "拼好的系统提示里应保留「短标题：说明」指引")


class TestIconNeutralMarkerVariety(unittest.TestCase):
    """#324（用户"继续优化做 PPT"）：一页里多条要点都匹配不到语义图标时，不能"满页一个圆点"（违背
    "语义图标且**不重复**"）；但也绝不为了不一样就把有含义的语义图标硬塞给不相干文字（用户"不许乱配"）。
    解法＝中性标记族(dot/ring/square/hexagon/triangle 纯几何无语义)轮换。这套用例把两条都钉死。"""

    def setUp(self):
        from owlagent_engine import ppt_icons as I
        self.I = I

    def _assign(self, texts):
        return self.I.assign_icons([{"text": t} for t in texts])

    def test_six_grid_no_longer_all_same_icon(self):
        # 真实踩到的那页：六大应用场景——5 条无语义匹配 + 员工形象(people)。修前是 5 个一样的圆点。
        out = self._assign(["名片物料", "门店导视", "数字界面", "包装设计", "广告投放", "员工形象"])
        self.assertEqual(len(set(out)), 6, f"六格图标应**各不相同**，不能满页一个样：{out}")
        self.assertEqual(out[-1], "people", "员工形象应命中语义图标 people（不受中性轮换影响）")
        # 其余 5 条都该是**中性几何标记**——绝不被硬塞 rocket/shield 之类语义图标
        for ic in out[:-1]:
            self.assertIn(ic, self.I._NEUTRAL_MARKERS, f"无语义的要点只能给中性标记、绝不乱配语义图标：{ic}")

    def test_pure_neutral_page_rotates_distinct_markers(self):
        out = self._assign(["第一项", "第二项", "第三项", "第四项", "第五项"])
        self.assertEqual(len(set(out)), 5, f"5 条纯中性应轮出 5 个不重样的标记：{out}")
        self.assertTrue(all(ic in self.I._NEUTRAL_MARKERS for ic in out), out)

    def test_neutral_text_never_gets_semantic_icon(self):
        # 单条"名片物料"匹配不到任何语义关键词 → 必须是中性标记（这条守"不许乱配"）
        for t in ("名片物料", "门店导视", "包装设计", "随便一个词"):
            ic = self._assign([t])[0]
            self.assertIn(ic, self.I._NEUTRAL_MARKERS, f"『{t}』无语义匹配，绝不能给语义图标：{ic}")

    def test_semantic_dedup_still_works(self):
        # 两条都关于"增长"——语义去重仍生效：不能两个都是同一个语义图标
        out = self._assign(["营收增长翻倍", "用户规模增长强劲"])
        self.assertNotEqual(out[0], out[1], f"同页两条语义撞了要换开：{out}")
        self.assertNotIn("dot", out, "明明有语义可贴，不该退成中性点")

    def test_neutral_overflow_degrades_gracefully_never_misassigns(self):
        # 一页 >5 条全无语义匹配：中性族用尽后允许中性标记重复，但**绝不**退化成乱配语义图标
        out = self._assign([f"项目{i}" for i in range(7)])
        self.assertTrue(all(ic in self.I._NEUTRAL_MARKERS for ic in out),
                        f"中性标记用尽也只在中性族里重复、绝不乱配语义图标：{out}")

    def test_neutral_markers_are_all_renderable(self):
        # 中性族每个都得能画出来（在 _ICONS 里），否则渲染会回退 diamond 反而"乱配"
        for name in self.I._NEUTRAL_MARKERS:
            self.assertTrue(self.I.is_known(name), f"中性标记 {name} 必须是已注册可渲染的图标")
            if self.I.available():
                self.assertTrue(self.I.icon_png(name), f"中性标记 {name} 应能渲成 PNG")


class TestIndustryDomainIcons(unittest.TestCase):
    """金融/医疗＝和"制造"同级的常见行业强信号，各有贴切现成图标（2026-07-12）。
    业务 PPT 常列行业（制造/金融/医疗/教育…），此前"制造→factory""教育→book"有图标，但"金融""医疗"落到中性圆点，
    行业清单页图标忽有忽无、不齐整。金融→coin（钱币）、医疗→heart（爱心）都是强关联现成图标，补进关键词表。
    同时守住本表"命中不到绝不乱配"：只收明确的金融/医疗词，绝不放"健康/诊断"这类会误吞"健康发展/故障诊断"的泛词。"""

    def setUp(self):
        from owlagent_engine import ppt_icons as I
        self.I = I

    def test_finance_words_map_to_coin(self):
        for w in ("金融", "数字金融", "银行", "理财", "证券", "保险", "信贷", "基金", "财富管理"):
            self.assertEqual(self.I.icon_for(w), "coin", f"『{w}』应配钱币图标 coin")

    def test_medical_words_map_to_heart(self):
        for w in ("医疗", "智慧医疗", "医院", "诊疗", "护理", "康复", "问诊", "临床"):
            self.assertEqual(self.I.icon_for(w), "heart", f"『{w}』应配爱心图标 heart")

    def test_generic_words_not_over_matched(self):
        # 守"绝不乱配"：这些含"健康/诊断"的泛词不是金融/医疗领域，绝不被误吞
        self.assertEqual(self.I.icon_for("健康发展"), "dot", "『健康发展』是泛词、不该被当医疗")
        self.assertEqual(self.I.icon_for("故障诊断"), "dot", "『故障诊断』是排障、不该被当医疗")

    def test_existing_mappings_zero_regression(self):
        # 新增两行是插在 factory 之后的高优先行业信号，既有映射一律不变
        for w, exp in (("智能制造", "factory"), ("营收增长翻倍", "growth"),
                       ("数据分析看板", "chart"), ("成本大幅下降", "coin"),
                       ("安全合规保障", "shield"), ("可靠放心", "heart")):
            self.assertEqual(self.I.icon_for(w), exp, f"『{w}』应仍是 {exp}")


class TestIntegrationLinkIcons(unittest.TestCase):
    """集成/对接/打通＝"把两样东西连到一起"的强信号，配「两环相扣」的锁链环 link（2026-07-12）。
    B2B/技术类 PPT 常出现"系统对接""数据打通""平台集成""一体化平台"，此前这类整合动作落到中性圆点、
    而现成的 link（链接/合作·两环相扣）图标一直闲着没被用起来。补进关键词表后这些整合词能精准配上锁链。
    守住本表"命中不到绝不乱配"：只收明确"连接/一体化"语义的词，绝不收"融合"这类偏"混合"的泛词。"""

    def setUp(self):
        from owlagent_engine import ppt_icons as I
        self.I = I

    def test_integration_words_map_to_link(self):
        for w in ("对接", "集成", "打通", "贯通", "互通", "一体化", "联动", "整合", "接入",
                  "系统对接", "数据打通", "平台集成", "一体化平台", "多方联动", "资源整合"):
            self.assertEqual(self.I.icon_for(w), "link", f"『{w}』应配锁链图标 link")

    def test_not_over_matched(self):
        # 守"绝不乱配"：故意没收"融合"，它偏"混合"语义、不该被当整合动作误配
        self.assertEqual(self.I.icon_for("产业融合"), "dot", "『产业融合』未收进表、应回中性圆点")

    def test_network_still_wins_for_traffic_words(self):
        # link 放在 network 之后：私域/链路等"流量关系"词仍优先归 network，不被 link 抢走
        for w in ("私域流量", "社群关系", "全链路触达", "公域网络"):
            self.assertEqual(self.I.icon_for(w), "network", f"『{w}』是流量关系、应仍归 network")

    def test_existing_mappings_zero_regression(self):
        # link 插在 network 之后、chart/stack 之前；不含整合词的既有映射一律不变
        for w, exp in (("智能制造", "factory"), ("数据分析看板", "chart"),
                       ("系统平台架构", "stack"), ("金融科技", "coin"),
                       ("智慧医疗", "heart"), ("安全合规", "shield")):
            self.assertEqual(self.I.icon_for(w), exp, f"『{w}』应仍是 {exp}")


class TestStatCardNaturalNumberWriting(unittest.TestCase):
    """大数字卡识别·"数字与单位间带空格 / 带 +"的自然写法（#325，2026-06-26）。
    用户常见写法"服务客户：1200+ 家""好评率：98 %""年营收：3.5 亿元""新增门店：60+ 家"——
    数字与单位之间习惯性留一个空格、或带个"+"号，原先因 `_CLEAN_NUM_VAL_RE` 不容空格被静默漏判成普通要点（数字没被放大）。
    放宽规则后这些都能走大数字卡；同时**所有护栏照旧**：电话长串/含词短语/格言/口号绝不误判成数字卡。
    钉死两层：纯函数 `_stat_split`（认/拒）与 `_num_unit_runs`（"+"跟着大数字走、单位另起小号）。"""

    def test_natural_spaced_and_plus_writings_become_stats(self):
        # 带空格 / 带"+"的常见写法 → 自动对调成 (大数字, 标签)
        cases = {
            "服务客户：1200+ 家": ("1200+ 家", "服务客户"),
            "品牌好评率：98 %": ("98 %", "品牌好评率"),
            "年营收：3.5 亿元": ("3.5 亿元", "年营收"),
            "新增门店：60+ 家": ("60+ 家", "新增门店"),
            "注册用户：20+ 万": ("20+ 万", "注册用户"),
        }
        for text, expect in cases.items():
            self.assertEqual(_stat_split(text), expect, f"『{text}』应被识别为大数字卡 {expect}")

    def test_tight_writings_still_work(self):
        # 零回归：原先就认的紧凑写法（无空格）必须仍认
        self.assertEqual(_stat_split("复购率：85%"), ("85%", "复购率"))
        self.assertEqual(_stat_split("营收同比：120%"), ("120%", "营收同比"))
        self.assertEqual(_stat_split("获客成本下降：30%"), ("30%", "获客成本下降"))

    def test_guards_still_reject_non_stats(self):
        # 护栏：电话长串 / 含词短语 / 倍数符号 / 格言口号——绝不误当数字卡
        for text in (
            "目标：做到极致",            # 格言，右侧无数字
            "联系电话：13800138000",     # 11 位长串，尾巴超 3 字
            "技术壁垒高：拥有50项专利",   # 右侧含词（拥有…专利）
            "服务时间：7×24小时",         # 含 × 与多字，非紧凑数值
            "客户分布：5 个工作日内响应",  # 数字后跟长短语（>3 字），非单位
            "我们的愿景是星辰大海",        # 整句无冒号无数字
        ):
            self.assertIsNone(_stat_split(text), f"『{text}』不该被误判成大数字卡")

    def test_num_unit_runs_keeps_plus_with_big_number(self):
        # "1200+ 家" 拆成「大号 1200+」+「小号 家」——"+"必须跟着大数字、不能掉到单位里
        runs = _num_unit_runs("1200+ 家", 40, "111111")
        self.assertEqual(len(runs), 1, "应是单行多 run")
        big, unit = runs[0][0], runs[0][1]
        self.assertEqual(big[0], "1200+", "大号段应含尾随的 +")
        self.assertEqual(unit[0], "家", "单位段只剩'家'，不含 + 或空格")
        self.assertGreater(big[1], unit[1], "数字字号应大于单位字号")

    def test_num_unit_runs_splits_spaced_unit(self):
        # "3.5 亿元" → 大号 3.5 + 小号 亿元（中间空格被吃掉、不残留）
        runs = _num_unit_runs("3.5 亿元", 40, "111111")
        big, unit = runs[0][0], runs[0][1]
        self.assertEqual(big[0], "3.5")
        self.assertEqual(unit[0], "亿元")

    def test_pure_number_stays_single_run(self):
        # 纯数字无单位 → 整体一号字（不强行拆）；带单位的"98%"才会拆成大数+小单位
        runs = _num_unit_runs("2000", 40, "111111")
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0][0], "2000", "纯数字整体一号字")
        self.assertEqual(len(_num_unit_runs("98%", 40, "111111")[0]), 2, "98% 应拆成大数 98 + 小单位 %")


class TestStatSplitDisplayWidthNotCharCount(unittest.TestCase):
    """大数字卡识别·"按显示宽度过滤、别按字符数误挡"（2026-07-12）。
    根因：`_STAT_PIPE_RE`/`_STAT_COLON_RE` 曾把左侧写死 `.{1,10}`（**字符数**≤10），比 `_stat_split` 里真正的
    **显示宽度**闸（值 _disp_len≤10、说明 _disp_len≤22）更严——如"净利润 8600 万元"共 11 字、但显示宽度只有 8.3
    （数字/西文算半宽），本该过闸却被字符上限误挡 → `_stat_split` 返回 None → 整页只要有一条这样漏判、
    is_stats 就不成立 → 大数字卡退化成普通要点/宫格卡。修法：正则只负责按分隔符切两半，长度过滤全交给显示宽度闸。
    钉死：①之前被字符上限误挡的合法数字卡现能认；②所有护栏零回归（超宽/非数字/长串/格言仍拒）；③整页端到端成数字卡。"""

    def test_long_char_but_narrow_width_value_now_parses(self):
        # 竖线强信号：左值 11 字但显示宽 8.3（≤10）→ 应认（曾被 10 字上限误挡成 None）
        self.assertEqual(_stat_split("净利润 8600 万元｜首次实现盈利"), ("净利润 8600 万元", "首次实现盈利"))
        self.assertEqual(_stat_split("GDP 12345 亿元｜区域第一"), ("GDP 12345 亿元", "区域第一"))

    def test_long_colon_label_with_clean_value_now_parses(self):
        # 冒号弱信号：标签 >10 字（显示宽≤22）、右侧是干净数值 → 对调让数值当主角、长标签退作小字幕
        self.assertEqual(_stat_split("本年度累计减少碳排放总量：120 万吨"), ("120 万吨", "本年度累计减少碳排放总量"))
        self.assertEqual(_stat_split("累计服务中小企业客户总数：1200 万"), ("1200 万", "累计服务中小企业客户总数"))

    def test_guards_unchanged_zero_regression(self):
        # 零回归：放开字符上限后，显示宽度闸/数字要求这些真护栏必须照旧把非数字卡挡住
        for t in (
            "这是一段很长的没有数字的普通描述文字然后有内容",  # 整句无数字、显示宽远超
            "参见：附录 A 第 3 节",                          # 冒号右侧非紧凑数值
            "联系电话：13800138000",                         # 长串电话
            "技术壁垒高：拥有50项专利",                       # 右侧含词
            "2024 年：完成 A 轮融资",                         # 年份前缀＋事件
            "目标：做到极致",                                # 格言，右侧无数字
        ):
            self.assertIsNone(_stat_split(t), f"『{t}』放开字符上限后仍绝不该被误判成数字卡")

    def test_short_stats_still_parse_backcompat(self):
        # 零回归：原先就认的短值写法一字未动
        self.assertEqual(_stat_split("营收 3.2 亿元｜同比增长 45%"), ("营收 3.2 亿元", "同比增长 45%"))
        self.assertEqual(_stat_split("复购率：85%"), ("85%", "复购率"))
        self.assertEqual(_stat_split("投资回收期：4 年"), ("4 年", "投资回收期"))

    def test_mixed_length_data_page_reliably_becomes_stats(self):
        # 端到端·本次真机症结：一页里三条数字，只因"净利润 8600 万元"字数超 10 被漏判，
        # 整页就从大数字卡退化成普通要点。修好后三条齐认 → is_stats 成立 → 版式=数字卡（stats）。
        md = ("# 关键经营数据\n- 营收 3.2 亿元｜同比增长 45%\n"
              "- 毛利率 62%｜行业领先水平\n- 净利润 8600 万元｜首次实现盈利\n")
        pg = _parse_outline("测试", md)["pages"][0]
        got = [b.get("stat") for b in pg["bullets"]]
        self.assertTrue(all(got), f"三条数字应全部认成大数字卡，实得：{got}")
        layout = annotate_pages_layout("测试", [pg])[0].get("layout")
        self.assertEqual(layout, "stats", f"混合长度的数字页应稳定成大数字卡，实得版式：{layout}")


class TestStatSplitDeclinesComparison(unittest.TestCase):
    """大数字卡·"标签A：X｜标签B：Y"是对比、不是数字卡（2026-07-12）。
    竖线本是"数值｜说明"的数字卡强信号，但"我们：全栈自研｜对手：外采拼装"这种**两边各是一对"标签：内容"**的写法
    其实是**对比**结构：竖线在这里分隔的是被比的两方，不是"值｜标签"。原先被 `_stat_split` 误当数字卡吃掉，
    整页"竞品对比"从对比版式退化成一排别扭的大数字卡（把"我们：全栈自研"整坨当大数字）。
    修法：数字卡的"值"永远是个值（数字/短名），绝不会自己也是"标签：内容"；两边都带冒号标签时判对比、返回 None，
    交回 compare 版式自然承接。钉死：①对比结构不再被误当数字卡；②只有一边带标签的正常数字卡零回归；③整页成 compare。"""

    def test_two_sided_labeled_pipe_is_not_a_stat(self):
        for t in ("我们：全栈自研｜对手：外采拼装", "我们：私有部署｜对手：仅公有云",
                  "旧方案：3天上线｜新方案：1天上线", "自研：完全可控｜外采：受制于人"):
            self.assertIsNone(_stat_split(t), f"『{t}』是两方对比、不该被误当大数字卡")

    def test_normal_number_cards_unaffected(self):
        # 零回归：值侧无冒号（或仅说明侧带冒号）的正常数字卡照旧成卡
        self.assertEqual(_stat_split("净利润 8600 万元｜首次实现盈利"), ("净利润 8600 万元", "首次实现盈利"))
        self.assertEqual(_stat_split("营收 3.2 亿元｜同比增长 45%"), ("营收 3.2 亿元", "同比增长 45%"))
        self.assertEqual(_stat_split("国网·南网｜定制供应"), ("国网·南网", "定制供应"))
        self.assertEqual(_stat_split("占比：60%｜市场第一"), ("占比：60%", "市场第一"))  # 仅左侧带冒号→仍是卡
        self.assertEqual(_stat_split("推理速度｜92"), ("92", "推理速度"))               # 写反自动对调仍在

    def test_comparison_page_routes_to_compare_not_stats(self):
        md = ("## 竞品对比\n- 我们：全栈自研｜对手：外采拼装\n"
              "- 我们：私有部署｜对手：仅公有云\n- 我们：7×24 服务｜对手：工单排队\n")
        pg = _parse_outline("测试", md)["pages"][0]
        self.assertTrue(all(b.get("stat") is None for b in pg["bullets"]), "对比条不该被挂成数字卡")
        layout = annotate_pages_layout("测试", [pg])[0].get("layout")
        self.assertEqual(layout, "compare", f"两方对比页应走对比版式，实得：{layout}")


class TestPersonRosterNaturalWriting(unittest.TestCase):
    """团队人物卡·人名册条目的自然分隔写法（#326，2026-06-26）。
    用户常把团队成员写成"张明 · 创始人兼 CEO：简介""李华｜首席技术官""王芳，首席运营官""赵雷 资深架构师"——
    姓名与头衔之间用 中点 / 竖线 / 逗号 / 空格 分隔。原先只认"姓名：头衔"这一种冒号窄式（`_label_split` 仅切冒号），
    其余自然写法全被漏判 → 整页人名册退化成"光秃宫格 + 不相干语义图标"，而不是头像卡。
    放宽后这些都能正确走人物卡；同时**双层门控照旧**：论述条（决策/规模/职责，首字非姓氏）绝不误判成人物卡。
    钉死三层：纯函数 `_person_split`（拆姓名/头衔/简介）、`_looks_person_entry`（认/拒）、整页渲染（头像章＋内容门控）。"""

    def test_person_split_parses_natural_separators(self):
        # 各种自然分隔写法都拆成 (姓名, 头衔, 简介)
        self.assertEqual(_person_split("张明 · 创始人兼 CEO：十五年企业服务经验"),
                         ("张明", "创始人兼 CEO", "十五年企业服务经验"))
        self.assertEqual(_person_split("李华｜首席技术官"), ("李华", "首席技术官", ""))
        self.assertEqual(_person_split("王芳，首席运营官"), ("王芳", "首席运营官", ""))
        self.assertEqual(_person_split("赵雷 资深架构师"), ("赵雷", "资深架构师", ""))
        self.assertEqual(_person_split("欧阳娜娜 · 形象大使"), ("欧阳娜娜", "形象大使", ""))

    def test_person_split_keeps_colon_form_backcompat(self):
        # 零回归：原先就支持的"姓名：头衔[，简介]"冒号写法照旧
        self.assertEqual(_person_split("张明：创始人兼CEO"), ("张明", "创始人兼CEO", ""))
        self.assertEqual(_person_split("张明：创始人兼CEO，十五年经验"),
                         ("张明", "创始人兼CEO", "十五年经验"))

    def test_person_split_returns_none_for_non_roster(self):
        # 整句无"姓名+分隔"形态 → (None, '', '')，由调用方兜底（整条作姓名）
        self.assertEqual(_person_split("我们追求极致的用户体验和长期价值"), (None, "", ""))
        self.assertEqual(_person_split(""), (None, "", ""))

    def test_looks_person_accepts_natural_writings(self):
        for t in ("张明 · 创始人兼 CEO：十五年企业服务经验", "李华｜首席技术官",
                  "王芳，首席运营官", "赵雷 资深架构师", "张明：创始人兼CEO"):
            self.assertTrue(_looks_person_entry(t), f"『{t}』应被认成人名册条目")

    def test_looks_person_still_rejects_essay_bullets(self):
        # 论述条：首字非姓氏（决/规/职/原…）→ 绝不误判成人物（哪怕标题是"核心团队"也只走宫格）
        for t in ("决策：快速响应市场", "规模：覆盖全国30省", "职责：统筹全局",
                  "原则：用户第一", "目标：做到极致", "我们追求极致的长期价值"):
            self.assertFalse(_looks_person_entry(t), f"『{t}』是论述条，不该被认成人物")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_natural_roster_renders_person_cards(self):
        # 端到端：自然写法的人名册 + "核心团队"标题 → 真走人物卡（3 个单字姓氏头像章），
        # 且姓名/头衔/简介各自成 run（不把整条糊成一坨当姓名）。
        md = ("## 核心团队\n- 张明 · 创始人兼 CEO：十五年企业服务经验\n"
              "- 李华｜首席技术官\n- 王芳，首席运营官\n")
        xml = TestFunnelPyramid._slide_xml(markdown_to_pptx("星辰科技企业介绍", md, with_images=False))
        badges = [m for m in re.findall(r"<a:t>([^<]{1,2})</a:t>", xml) if m in ("张", "李", "王")]
        self.assertEqual(sorted(set(badges)), ["张", "李", "王"], f"应有 3 个单字姓氏头像章，实得：{badges}")
        self.assertIn("创始人兼 CEO", xml, "头衔应单独落进页")
        self.assertIn("十五年企业服务经验", xml, "简介应单独落进页")
        self.assertNotIn("张明 · 创始人兼 CEO", xml.replace(" ", ""), "不该把整条糊成一坨当姓名")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_essay_bullets_under_team_title_stay_grid(self):
        # 内容门控：同是"核心团队"标题，但条目是论述条（首字非姓氏）→ 不走人物卡（无单字姓氏头像章）。
        md = "## 核心团队\n- 决策：快速响应市场\n- 规模：覆盖全国30省\n- 职责：统筹全局\n"
        xml = TestFunnelPyramid._slide_xml(markdown_to_pptx("星辰科技企业介绍", md, with_images=False))
        badges = [m for m in re.findall(r"<a:t>([^<]{1,2})</a:t>", xml) if m in ("决", "规", "职")]
        self.assertEqual(badges, [], f"论述条不该被做成头像卡，却出现单字徽标：{badges}")


class TestStatYearNotHero(unittest.TestCase):
    """大数字卡·"年份前缀"绝不当大数字主角（#327，2026-06-26）。
    "2024 年：完成 A 轮融资""2024 年：1.2 亿"这种"年份：事件/数值"是很自然的里程碑/预测写法，但原先被误当大数字卡、
    **把年份当成主角**（一排 2024/2025/2026 巨大数字喧宾夺主，真正的成就/数值反被挤成小字）。
    修法：年份是时间标签不是统计数字——右侧是干净数值则**对调让数值当主角、年份退作小字幕**（营收预测自然成卡）；
    右侧是事件/文字则**不做数字卡**、交回普通要点（年份当小标题、成就当正文）。
    钉死：年份不当主角、真 4 位数指标不被误伤、#325 自然数字卡零回归。"""

    def test_year_prefix_event_is_not_a_stat(self):
        # 年份 + 事件 → 不做数字卡（None），交回普通卡（成就当正文、不被巨大年份埋没）
        for t in ("2024 年：完成 A 轮融资", "2025 年：营收破亿，跻身行业前三",
                  "2026 年：启动 IPO，扬帆出海", "2018：公司成立"):
            self.assertIsNone(_stat_split(t), f"『{t}』年份前缀＋事件，不该做成大数字卡")

    def test_year_prefix_value_swaps_value_to_hero(self):
        # 年份 + 干净数值 → 对调：数值当大数字主角、年份退作小字幕
        self.assertEqual(_stat_split("2024 年：1.2 亿"), ("1.2 亿", "2024 年"))
        self.assertEqual(_stat_split("2025 年：3.5 亿"), ("3.5 亿", "2025 年"))
        self.assertEqual(_stat_split("2026 年：8.0 亿"), ("8.0 亿", "2026 年"))
        self.assertEqual(_stat_split("2024：1.2"), ("1.2", "2024"))

    def test_year_rule_does_not_eat_real_4digit_metrics(self):
        # 只在"左侧是纯年份"时才生效；右侧/普通的 4 位数真指标照旧当数字卡，绝不误伤
        self.assertEqual(_stat_split("客户数：2024"), ("2024", "客户数"))      # 2024 是客户数、不是年份
        self.assertEqual(_stat_split("服务客户：5000 家"), ("5000 家", "服务客户"))
        self.assertEqual(_stat_split("减碳：1200吨"), ("1200吨", "减碳"))

    def test_325_natural_stats_unaffected(self):
        # 零回归：#325 的自然数字卡识别一字不动
        self.assertEqual(_stat_split("服务客户：1200+ 家"), ("1200+ 家", "服务客户"))
        self.assertEqual(_stat_split("品牌好评率：98 %"), ("98 %", "品牌好评率"))
        self.assertEqual(_stat_split("年营收：3.5 亿元"), ("3.5 亿元", "年营收"))
        self.assertEqual(_stat_split("复购率：85%"), ("85%", "复购率"))

    def test_guards_still_rejected(self):
        for t in ("目标：做到极致", "联系电话：13800138000",
                  "技术壁垒高：拥有50项专利", "服务时间：7×24小时"):
            self.assertIsNone(_stat_split(t), f"『{t}』仍不该被误判成数字卡")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_year_milestone_under_neutral_title_keeps_event_not_giant_year(self):
        # 端到端：中性标题（非时间轴关键词）下的"年份：事件"——成就要完整可读，且年份**不被拆成大数字 + 小单位"年"**
        #（独立"年"小单位 run＝大数字卡把"2024 年"渲成"2024"大 + "年"小的指纹；修后应为 0）。
        md = "## 重要进展\n- 2024 年：完成 A 轮融资\n- 2025 年：营收破亿\n- 2026 年：启动 IPO\n"
        xml = TestFunnelPyramid._slide_xml(markdown_to_pptx("星辰科技 2026 招商路演", md, style="深色 大气", with_images=False))
        for kw in ("完成 A 轮融资", "营收破亿", "启动 IPO"):
            self.assertIn(kw, xml, f"成就『{kw}』应完整落进页、不被巨大年份埋没")
        runs = re.findall(r"<a:t>([^<]*)</a:t>", xml)
        self.assertEqual(runs.count("年"), 0, "年份不该被拆成大数字 + 小单位'年'（那是把年份当主角的指纹）")


class TestSpecialLayoutNotCardSplit(unittest.TestCase):
    """#329：版式判定**唯一真源** `_decide_layout`——拆页器(_parse_outline)与渲染(render_content_page)
    共用同一判定。长内容的特殊版式（象限/时间线/双栏/清单/问答/漏斗…）都是"自划版心、字号自适应、整页必放得下"，
    **绝不**被按竖卡高度误拆成"（续）"页；只有真按内容堆高、会溢出的竖卡(cards_*)才拆。这里钉死用户渲染里
    "SWOT 四象限被拆成两页（上半空、下半续）"那个真 bug，并同类一锅端，同时守住"普通长要点页仍正常拆"（零回归）。"""

    # 4 条都是"一整句长描述"的 SWOT（每条远超 26 显示字）——正是用户渲染里被误拆两页的那种
    _SWOT = [
        "优势：自研多模态引擎全栈可控，从获客到交付再到复购的全链路数据自动沉淀，形成别人难以复制的企业级资产壁垒",
        "劣势：品牌在三四线下沉市场的认知度仍然偏低，渠道铺设速度受制于本地化交付团队的人力规模与培训周期",
        "机会：中小企业数字化补贴政策密集落地，行业整体正从单点工具采购转向一体化智能中台，市场窗口正在打开",
        "威胁：头部大厂以低价捆绑策略快速圈地，同质化产品的价格战可能压缩利润空间，人才争夺也日趋白热化",
    ]

    # 5 条"一整句长描述"的普通要点（无任何特殊版式关键词、n=5 不触发双栏）——这就是该走竖卡、该被正常拆页的料
    _PROMISES = [
        "三天上线不跳票：标准化产品按模块拼装，复杂场景也只需配置不需从零开发，让您的客户最快一周内就能看到实打实的效果",
        "数据永远是您自己的：全流程数据沉淀进您自己的系统，离职不流失、随时可检索可复用，我们绝不碰绝不留绝不二次利用",
        "一对一专属陪跑：每家伙伴配一名资深顾问全程陪跑，从话术到案例再到风控规则倾囊相授，新人几天就能独立作业",
        "利润空间看得见：自动化替代重复人力，规模越大边际成本越低、毛利越稳，我们和您一起把蛋糕做大而不是互相挤压",
        "风险有人替您扛：规则与模型双重校验，异常自动预警，把可能的风险挡在发生之前，让您睡得着觉跑得安心",
    ]

    @staticmethod
    def _pts(texts):
        return [{"text": t, "level": 0} for t in texts]

    @staticmethod
    def _section_page_count(title, section, bullets):
        """走真·拆页器：返回该 section 最终落了几张内容页（含"（续）"）。"""
        md = "## " + section + "\n" + "\n".join("- " + b for b in bullets) + "\n"
        ol = _parse_outline(title, md)
        return sum(1 for pg in ol["pages"] if pg.get("section_title") == section)

    def test_decide_layout_is_the_single_source_predicate(self):
        # 唯一真源对各特殊版式都识别正确（关键词门控，不因内容过长而改判）——这是拆页器据以"整页不拆"的同一判定。
        d = _decide_layout
        self.assertEqual(d("SWOT 态势分析", self._pts(self._SWOT))[0], "quadrant")
        self.assertEqual(
            d("实施步骤", self._pts(["第一步：深入一线调研摸清现状" * 3, "第二步：据调研定制方案并评审" * 3,
                                  "第三步：分模块落地交付逐项验收" * 3, "第四步：上线后持续复盘迭代优化" * 3,
                                  "第五步：沉淀方法论形成标准动作" * 3]))[0], "timeline")
        self.assertEqual(
            d("上线检查清单", self._pts(["权限开通到位并双人复核确认无误" * 2, "各路接口联调通过且压测达标" * 2,
                                    "标准话术库导入并审校完成" * 2, "风控规则配置并验证生效" * 2,
                                    "回滚预案演练通过留存记录" * 2]))[0], "checklist")
        self.assertEqual(
            d("常见问题答疑", self._pts(["多久能上线？标准化模块拼装最快一周可见效果" * 2,
                                    "数据安全吗？全流程沉淀进您自己的系统绝不外泄" * 2,
                                    "需要技术团队吗？零代码配置一名顾问全程陪跑" * 2]))[0], "faq")
        self.assertEqual(
            d("方案对比", self._pts(["基础版：适合刚起步的小微团队按月付费灵活无压力" * 2,
                                  "旗舰版：适合规模化扩张的中大团队私有部署不限量" * 2]))[0], "compare")
        # 通用长要点（5 条、无任何特殊版式关键词）→ 竖卡，会进拆页逻辑（与上面特殊版式相反）。
        # 注意"标签：说明"且**恰好 2~3 条**会走双栏(twocol)——那也是自划版心、整页不拆的特殊版式，所以这里用 5 条避开。
        self.assertIn(
            d("我们对每一位伙伴的承诺", self._pts(self._PROMISES))[0], ("cards_left", "cards_right"))

    def test_long_swot_quadrant_kept_whole_one_page(self):
        # 真 bug 复现守门：4 条长描述 SWOT 原先被按竖卡高度拆成 优势+劣势 / 机会+威胁（续）两页（上半还空着）；
        # 修后象限自划 2×2 版心、字号自适应、整页必放得下 → **恰好一页**，再无"（续）"。
        self.assertEqual(
            self._section_page_count("星辰科技发布会", "SWOT 态势分析", self._SWOT), 1,
            "长描述 SWOT 必须整页一张 2×2 象限矩阵、绝不拆成两页")

    def test_long_timeline_and_checklist_kept_whole(self):
        # 同类一锅端：长步骤时间线 / 长检查清单也都是"自划版心"的特殊版式，整页不拆。
        steps = ["第一步：深入一线把现状摸清楚摸透彻不放过任何细节", "第二步：据调研逐条评审打磨方案到位",
                 "第三步：分模块落地交付每步都验收确认", "第四步：上线后持续复盘按数据迭代优化",
                 "第五步：沉淀方法论形成可复制的标准动作"]
        self.assertEqual(self._section_page_count("项目落地", "实施步骤与流程", steps), 1, "长步骤时间线整页不拆")
        items = ["账号权限开通到位并完成双人复核确认无误后再放行", "各路数据接口联调通过且压测达到目标阈值",
                 "标准话术库导入并逐条审校完成", "风控规则配置完毕并验证逐项生效", "回滚预案演练通过并留存记录"]
        self.assertEqual(self._section_page_count("上线准备", "上线检查清单", items), 1, "长清单整页不拆")

    def test_generic_long_cards_still_split_zero_regression(self):
        # 零回归：没有任何特殊版式关键词、5 条都是长段落 → 竖卡，必须照旧按高度拆成 ≥2 页（绝不因本次"特殊版式不拆"
        # 的改动而连普通长要点页也不拆、致内容溢出版心）。
        self.assertGreaterEqual(
            self._section_page_count("伙伴大会", "我们对每一位伙伴的承诺", self._PROMISES), 2,
            "普通长要点页仍须按竖卡高度正常拆页（零回归，绝不溢出）")

    # —— #626：拆页延续页上「落单的一条」不该被放大成聚焦大字（那只是被高度挤下来的余量、不是刻意的单点强调）——
    @staticmethod
    def _tall_bullets(count, frac=0.44):
        """造 count 条"每条约占 frac 页高"的长要点：真拆页器据 _card_h/BODY_CARD_H 算高，
        frac≈0.44 时**两条填满一页、第三条被挤到延续页落单**（[2][1]，上一页 2 条 < 3、防孤儿够不着）。
        随实际卡片几何常量自适应算长度，不写死字数、常量变了也不脆。"""
        from owlagent_engine.pptxgen import BODY_CARD_H, CARD_COL_W, CARD_GAP, _card_h
        target = int(BODY_CARD_H * frac)
        out = []
        for i in range(count):
            s = "第%d条·政策利好持续释放叠加区域下沉空间广阔需求侧结构升级带来确定性机会窗口" % (i + 1)
            while _card_h(s, CARD_COL_W) + CARD_GAP < target:
                s += "、又一项"  # 每次加 4 字逼近目标、几乎不过冲，稳稳落在 ~frac 页高
            out.append(s)
        return out

    def test_leftover_continuation_single_not_focus_decision(self):
        # 判定层直测（唯一真源里 #626 那处门控）：真正的单点小节仍走聚焦大字；拆页延续页落单的一条（continuation）不放大。
        d = _decide_layout
        one = self._pts(["区域下沉市场的空间还很大，需要我们持续深耕、把服务一点点做扎实"])
        self.assertEqual(d("市场机遇", one)[0], "focus", "真正的单点小节（本节首页）仍走聚焦大字")
        self.assertIn(d("市场机遇", one, continuation=True)[0], ("cards_left", "cards_right"),
                      "拆页延续页落单的一条：不放大成聚焦大字，按竖卡出")
        self.assertEqual(d("市场机遇", one, layout="cards_left", continuation=True)[0], "cards_left",
                         "延续页落单的一条沿用轮换给的左右方向、不无端换边")
        # 零回归：continuation 只管"落单一条"；短要点多条（延续页也可能出现）仍照旧走宫格，绝不被 continuation 带偏
        self.assertEqual(d("六大应用场景", self._pts(["获客", "转化", "交付", "复购", "裂变", "口碑"]),
                           continuation=True)[0], "grid", "延续页里的多条短要点仍走宫格（continuation 只影响落单一条）")

    def test_split_leftover_bullet_is_continuation_and_renders_as_card(self):
        # 真拆页复现：一节 3 条约半页高的长要点 → 按高度拆出"延续页·落单一条"(section_first=False)，
        #   渲染据此走竖卡而非聚焦大字（复现用户"落单一条被放大"的拆页美学问题，#626）。
        long3 = self._tall_bullets(3)
        md = "## 市场机遇\n" + "\n".join("- " + b for b in long3) + "\n"
        ol = _parse_outline("年度战略", md)
        secpg = [pg for pg in ol["pages"] if pg.get("section_title") == "市场机遇"]
        self.assertGreaterEqual(len(secpg), 2, "3 条约半页高的长要点应按竖卡高度拆成多页")
        leftovers = [pg for pg in secpg if len(pg["bullets"]) == 1 and not pg.get("section_first")]
        self.assertTrue(leftovers, "应拆出『延续页·落单一条』（section_first=False 且仅 1 条）")
        for pg in leftovers:
            lay = _decide_layout(pg["title"], pg["bullets"], continuation=not pg.get("section_first"))[0]
            self.assertIn(lay, ("cards_left", "cards_right"),
                          "延续页落单的一条按竖卡出、绝不放大成聚焦大字（实际 %s）" % lay)

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_split_leftover_bullet_rendered_left_aligned_not_center_focus(self):
        # 端到端·真渲染（7e 真跑一遍）：成品 .pptx 里落单那条的段落是**左对齐竖卡正文**，而非居中的聚焦大字
        #   （聚焦大字用 PP_ALIGN.CENTER、竖卡正文用默认左对齐）。直接证像素变了、渲染管线真把 continuation 传到位。
        import io
        from pptx import Presentation
        from pptx.enum.text import PP_ALIGN
        long3 = self._tall_bullets(3)
        md = "## 市场机遇\n" + "\n".join("- " + b for b in long3) + "\n"
        data = markdown_to_pptx("年度战略", md, with_images=False)
        prs = Presentation(io.BytesIO(data))
        probe = long3[2][:12]  # 第 3 条（落单那条）带序号的独特前缀，只它有
        hits = []
        for sl in prs.slides:
            for sh in sl.shapes:
                if not getattr(sh, "has_text_frame", False):
                    continue
                for para in sh.text_frame.paragraphs:
                    if probe in (para.text or ""):
                        hits.append(para)
        self.assertTrue(hits, "成品里应能找到落单那条要点的段落")
        for para in hits:
            self.assertNotEqual(para.alignment, PP_ALIGN.CENTER,
                                "落单一条按左对齐竖卡正文出、绝不是居中的聚焦大字（#626）")


class TestDiagramLegendNoDataLoss(unittest.TestCase):
    """图示版式（中心辐射 hub / 循环 cycle / 同心圆 concentric / 维恩 venn）——圈/环里只放得下短标签，
    但要点的「说明」绝不能被悄悄丢掉：必须靠底部统一图例补齐（§5d 绝不丢数据）。#330。
    根因：这四个版式原本 `lab = head if … else (head or body or …)`，body（说明）只当"标签为空时的兜底"，
    实际有冒号说明时说明文字被整段丢弃。修法：抽出唯一真源 `_diagram_descs`/`_legend_strip_h` + 共用
    `_reserve_legend`，要点带说明时在版心底部画图例、把说明完整列出；全是短标签则不画（大图清爽、零回归）。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile
        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    def test_diagram_descs_extracts_desc_else_empty(self):
        # 有「标签：说明」→ 抽出 (标签, 说明)；全是无说明短标签 → 返回 []（不画图例）。
        got = _diagram_descs([{"text": "优质内容：持续产出专业内容"}, {"text": "用户增长：流量沉淀为会员"}])
        self.assertEqual([(g[0], g[1]) for g in got],
                         [("优质内容", "持续产出专业内容"), ("用户增长", "流量沉淀为会员")])
        self.assertEqual(_diagram_descs([{"text": "研发"}, {"text": "营销"}, {"text": "交付"}]), [])
        # 部分有说明也要返回（缺说明的项说明留空，标签仍在，整体不丢）。
        mix = _diagram_descs([{"text": "核心：高价值人群"}, {"text": "外围"}])
        self.assertEqual(len(mix), 2)
        self.assertEqual(mix[1], ("外围", "", False))

    def test_diagram_item_routes_short_into_shape_long_into_legend(self):
        # 用户 2026-07-02 issue5：圆/环里绝不硬塞长句缩到看不清——长要点在形状里放「序号＋精简标题」、全文落图例。
        self.assertEqual(_CIRCLE_LABEL_MAX, 8)
        self.assertEqual(_CIRCLE_NUMS[0], "①")
        # ① 「标签：说明」→ 形状放标签、图例补说明（strong 透传）
        self.assertEqual(_diagram_item({"text": "优质内容：持续产出专业内容", "strong": True}, 0),
                         ("优质内容", "持续产出专业内容", True))
        # ② 纯短标签（≤8 显示宽）→ 整条进形状、不进图例
        self.assertEqual(_diagram_item({"text": "研发"}, 0), ("研发", "", False))
        self.assertEqual(_diagram_item({"text": "一二三四五六七八"}, 0), ("一二三四五六七八", "", False))  # 恰 8：仍进形状
        # ③ 纯长标签（>8、无冒号）→ 形状里放「序号＋精简标题」（用户 2026-07-30：绝不放光秃秃数字
        # 让人去图例里猜），全文落图例（按 idx 稳定编号、不丢内容）
        self.assertEqual(_diagram_item({"text": "一二三四五六七八九"}, 0), ("① 一二三四五六", "一二三四五六七八九", False))
        self.assertEqual(_diagram_item({"text": "很长的没有冒号的一句话要点内容", "strong": True}, 2),
                         ("③ 很长的没有冒", "很长的没有冒号的一句话要点内容", True))
        # 非法/空要点 → None（绝不塞垃圾进图）
        self.assertIsNone(_diagram_item("不是字典", 0))
        self.assertIsNone(_diagram_item({"text": ""}, 0))
        self.assertIsNone(_diagram_item({"text": "   "}, 0))

    def test_diagram_item_never_bare_number_2026_07_30(self):
        """★ 用户 2026-07-30「光秃秃数字」根治门禁：关系网络/思维导图/鱼骨图/同心圆/中心辐射/循环飞轮
        这六个版式形状里**绝不只留光秃秃序号**——长要点一律「序号＋精简标题」入形状、全文入图例，
        且图例标签回收成纯序号（不复读精简标题）。"""
        long_pts = [
            {"text": "提升品牌在行业内的知名度与美誉度"},
            {"text": "构建覆盖全国的高效渠道分销网络"},
            {"text": "打造端到端的数字化客户运营体系"},
        ]
        for idx, p in enumerate(long_pts):
            lab, desc, _strong = _diagram_item(p, idx)
            self.assertNotRegex(lab, r"^[①-⑮\d]+$", f"形状标签绝不光秃秃只剩序号：{lab!r}")
            self.assertTrue(lab.startswith("①②③"[idx]), "序号仍保留作图例交叉引用")
            self.assertGreater(len(lab), 2, "序号后必带内容梗概")
            self.assertEqual(desc, p["text"], "全文一字不落进图例（不丢数据）")
        # 图例标签回收成纯序号：不渲成「① 提升品牌：提升品牌是……」复读
        items = _diagram_descs(long_pts)
        self.assertEqual([g[0] for g in items], ["①", "②", "③"])
        self.assertEqual([g[1] for g in items], [p["text"] for p in long_pts])
        # 压缩助手本身：超宽截断、尾巴不留半句标点、短句原样、空串安全
        self.assertEqual(_compress_label("一二三四五六七八九"), "一二三四五六")
        self.assertEqual(_compress_label("增长，是关键，真的"), "增长，是关键")
        self.assertEqual(_compress_label("短句"), "短句")
        self.assertEqual(_compress_label(""), "")
        self.assertEqual(_compress_label(None), "")

    def test_legend_strip_h_positive_and_bounded(self):
        bh = 4467880
        for n in (2, 3, 4, 5, 6):
            h = _legend_strip_h(n, bh)
            self.assertGreater(h, 0)
            self.assertLessEqual(h, int(bh * 0.42), "图例高度须有上限、绝不挤扁上方图形")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_cycle_concentric_hub_venn_keep_descriptions(self):
        # 四个会"圈里只放短标签"的版式：要点说明必须出现在产出的 .pptx 里（落进底部图例），一个都不能丢。
        cases = {
            "持续增长飞轮": ["优质内容：持续产出打动人心的专业内容吸引精准流量",
                       "用户增长：流量沉淀转化为活跃的注册用户与付费会员",
                       "口碑传播：满意用户主动分享推荐带来更多的自然新客",
                       "数据沉淀：行为数据反哺产品迭代让体验越用越懂用户"],
            "用户运营圈层结构": ["核心圈：高净值忠诚用户贡献过半营收是压舱石",
                         "外围圈：低频尝鲜用户需要精细化运营逐步激活",
                         "潜在圈：尚未转化的兴趣人群是未来增长蓄水池"],
            "以客户为中心的服务生态圈": ["产品研发：以真实需求为牵引打磨好产品",
                            "营销获客：全渠道精准触达目标人群心智",
                            "客户成功：陪伴式服务让续约口碑双丰收"],
            "三方交集即核心竞争力": ["技术实力：十年沉淀的算法与工程能力",
                         "行业洞察：扎根一线积累别人难以复制",
                         "客户信任：长期兑现承诺换来稀缺资产"],
        }
        for title, bullets in cases.items():
            md = f"## {title}\n" + "\n".join(f"- {b}" for b in bullets) + "\n"
            xml = self._slide_xml(markdown_to_pptx(title, md, with_images=False))
            for b in bullets:
                desc = b.split("：", 1)[1]
                self.assertIn(desc, xml, f"【{title}】把要点说明丢了：{desc}")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_short_label_diagram_builds_clean(self):
        # 全是短标签的辐射图：不带说明 → 不画图例，但仍须正常产出（冒烟，零回归）。
        md = "## 中心辐射生态圈短标签版\n- 研发\n- 营销\n- 交付\n- 客户成功\n- 数据中台\n"
        data = markdown_to_pptx("辐射", md, with_images=False)
        self.assertGreater(len(data), 0)


class TestPageThemeText(unittest.TestCase):
    """逐页画面主题文本（用户 2026-07-02 issue1）：背景图要按**该页**文字内容定制、不再千篇一律。
    `_page_theme_text` 把「标题＋该页要点关键词」拼成一句更完整的主题文本喂给生图；无要点则回退用标题（零回归）。"""

    def test_theme_is_title_plus_bullet_keywords(self):
        pg = {"title": "数据增长概览", "bullets": [{"text": "营收同比增长 120%"}, {"text": "客户规模翻三倍"}]}
        theme = _page_theme_text(pg)
        self.assertTrue(theme.startswith("数据增长概览"), "主题文本应以该页标题打头（主体最重要）")
        self.assertIn("营收同比增长", theme, "应带上该页要点关键词、比光标题更贴内容")
        self.assertIn("客户规模翻三倍", theme)

    def test_colon_bullet_takes_head_keyword_only(self):
        # 「标签：说明」的要点只取标签作关键词（说明太长、进主题会冲淡主体）
        theme = _page_theme_text({"title": "服务体系", "bullets": [{"text": "售前：需求诊断与方案设计"}]})
        self.assertIn("售前", theme)
        self.assertNotIn("需求诊断与方案设计", theme, "长说明不进主题、只取标签关键词")

    def test_no_bullets_falls_back_to_title(self):
        self.assertEqual(_page_theme_text({"title": "纯标题页", "bullets": []}), "纯标题页")
        self.assertEqual(_page_theme_text({"title": "无要点", "bullets": [{"text": ""}, "不是字典"]}), "无要点")

    def test_keywords_capped_and_each_trimmed(self):
        pg = {"title": "T", "bullets": [{"text": f"关键词{i}"} for i in range(6)]}
        theme = _page_theme_text(pg)
        self.assertLessEqual(theme.count("、") + 1, 4, "关键词至多取 4 个、别把整页正文甩进提示词")
        # 单条超长要点只取前 12 字，绝不整段进主题
        long_pg = {"title": "T", "bullets": [{"text": "这是一段特别特别长的要点说明文字一定超过十二个字上限"}]}
        lt = _page_theme_text(long_pg)
        self.assertLessEqual(len(lt), 80, "主题文本整体有 80 字上限")
        self.assertNotIn("超过十二个字上限", lt, "超长要点被截到前 12 字、不整段进主题")


class TestProactiveLayoutSelect(unittest.TestCase):
    """主动选版式（#331·2026-06-26·用户「让大模型主动匹配主动使用这些版式」）：除了"把触发词写进标题"，
    现在可在某页标题下**单写一行『版式：X』/『布局：X』**主动点用任意版式。钉死：
      · _canon_forced 把中文名 / 英文 id / 别名都归一成标准版式 id，认不出的（含普通正文）→ None；
      · _decide_layout(forced=...) 只在**该版式装得下本页内容形状**时才采用（_fits 校验段数 / 结构信号，不校验标题词），
        装不下（5 段塞维恩、无人名册塞团队、3 段塞象限…）→ **忽略强制、回落自动判定**，绝不渲染崩坏版式；
      · _parse_outline 把『版式：X』解析进 pg['layout_hint']（可被 <!-- --> 包裹）；归一不出的值**不消费、当普通正文保留**；
      · 端到端：标题**不含**任何版式词、仅凭『版式：X』指令，渲染就走该版式（指令真驱动了渲染），装不下则回落。"""

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile
        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml"))

    @staticmethod
    def _pts(*texts):
        return [{"text": t, "level": 0} for t in texts]

    def test_canon_forced_resolves_aliases(self):
        # 中文名 / 英文 id / 同义词都认；认不出（含普通正文）→ None。
        cases = {
            "hub": "hub", "中心辐射": "hub", "枢纽": "hub",
            "价值链": "chain", "chain": "chain", "上下游": "chain",
            "蜂巢": "hexagon", "六边形": "hexagon",
            "甜蜜点": "venn", "维恩": "venn",
            "套餐": "compare", "定价对比": "compare",
            "团队": "team", "人物卡": "team",
            "循环图": "cycle", "飞轮": "cycle",
            "象限": "quadrant", "矩阵": "quadrant",
            "时间线": "timeline", "流程": "timeline",
            "组织架构": "orgtree", "FAQ": "faq", "并列双栏": "twocol",
            "象限版式": "quadrant",  # 带"版式"尾缀仍归一
            "竖卡": "cards_right",
        }
        for raw, want in cases.items():
            self.assertEqual(_canon_forced(raw), want, f"{raw!r} 应归一成 {want}")
        for bogus in ("要选对版式", "随便写的", "", None, 123):
            self.assertIsNone(_canon_forced(bogus), f"{bogus!r} 不该归一成任何版式")

    def test_every_catalog_name_canon(self):
        # 目录唯一真源反哺别名表（用户 2026-07-11 无头全版式体检抓到）：面板 / 大模型照目录写的**每个**「英文 id、
        # 中文名」都必须能被 _canon_forced 认出、归一回它自己的 id——否则：
        #   · 长中文名（关键数字卡 / 项目排期甘特图 / 同心圆圈层…）归一失败会**漏成一张正文卡片**，把「版式：X」这条
        #     版式指令泄漏进 PPT 可见内容（用户明令：版式描述绝不能出现在成品里）；
        #   · 短中文名（横排卡片 / 金句引用…）被当未知词丢弃、**回落自动版式**，用户显式点的版式被无视。
        # 这条把「目录 ↔ 别名表」永久咬死，谁新增版式忘了配别名当场红灯。
        for c in ppt_layout_catalog():
            cid, cname = c["id"], c["name"]
            if not cid:
                continue  # 「自动」项无 id
            self.assertEqual(_canon_forced(cname), cid, f"目录中文名『{cname}』必须归一回 {cid}（否则版式指令会泄漏/被无视）")
            self.assertEqual(_canon_forced(cid), cid, f"目录英文 id『{cid}』必须原样往返")
        # 护栏：裸「瀑布图 / 甘特图」刻意不收（护 #341 及 gantt 老自检）——目录名是「增减瀑布图 / 项目排期甘特图」，
        # 反哺只补全名、绝不补裸词，故裸词仍 → None（当未支持版式词丢弃、标题含词才自动触发）。
        for bare in ("瀑布图", "甘特图"):
            self.assertIsNone(_canon_forced(bare), f"裸词『{bare}』刻意仍不归一（护老自检），只认目录全名")

    def test_forced_full_catalog_name_not_leaked_into_body(self):
        # 端到端：用**目录全名**主动点数据/结构版式（此前长名漏成正文卡片的那批），成品里绝不出现「版式：X」字面。
        for name in ("关键数字卡", "对比条形图", "增减瀑布图", "四象限矩阵", "项目排期甘特图", "同心圆圈层", "维恩交集图", "正文＋数字卡"):
            md = (f"## 业务概览\n版式：{name}\n- 华东：820\n- 华南：1200\n- 华北：680\n- 西部：540\n")
            ol = _parse_outline("测试", md)
            pg0 = ol["pages"][0]
            self.assertEqual(_canon_forced(name), _canon_forced(name))  # 名可归一（前置）
            body = " ".join(b.get("text", "") for b in pg0["bullets"])
            self.assertNotIn("版式", body, f"『版式：{name}』必须被消费、绝不漏成正文（body={body!r}）")
            self.assertNotIn(name, body, f"版式名『{name}』不该出现在正文要点里")
            self.assertEqual(pg0.get("layout_hint"), _canon_forced(name), f"『{name}』应被解析进 layout_hint")

    def test_forced_layout_when_fits(self):
        # 标题不含任何版式词，靠 forced 主动点 → 装得下就采用。
        p3 = self._pts("甲：第一项说明很长一段", "乙：第二项说明很长一段", "丙：第三项说明很长一段")
        p2 = self._pts("前态：旧样子很啰嗦的一段", "后态：新样子很啰嗦的一段")
        self.assertEqual(_decide_layout("随便一个标题", p3, forced="hub")[0], "hub")
        self.assertEqual(_decide_layout("随便一个标题", p3, forced="循环")[0], "cycle")
        self.assertEqual(_decide_layout("随便一个标题", p3, forced="价值链")[0], "chain")
        self.assertEqual(_decide_layout("随便一个标题", p3, forced="蜂巢")[0], "hexagon")
        self.assertEqual(_decide_layout("随便一个标题", p3, forced="组织架构")[0], "orgtree")
        self.assertEqual(_decide_layout("随便一个标题", p3, forced="套餐")[0], "compare")
        self.assertEqual(_decide_layout("随便一个标题", p2, forced="前后对比")[0], "beforeafter")
        # #337：强制『前后对比』+ 多对多（2 前 2 后·能按前/后标签分组）也应判 beforeafter（真机渲漏成宫格的那条）
        p4 = self._pts("改造前：旧样子很啰嗦的一段", "改造前：另一桩旧毛病一段",
                       "改造后：新样子顺畅多了一段", "改造后：另一桩新成效一段")
        self.assertEqual(_decide_layout("随便一个标题", p4, forced="前后对比")[0], "beforeafter")

    def test_forced_timeline_short_goes_horizontal(self):
        # 强制时间线 + 步少且短 → 横向阶梯（与自动判定同口径，不依赖标题门控）。
        short = self._pts("第一步", "第二步", "第三步")
        self.assertEqual(_decide_layout("随便标题", short, forced="时间线")[0], "timeline_h")

    def test_forced_falls_back_when_unfit(self):
        # 装不下 → 忽略强制、回落自动判定，绝不渲成崩坏版式。
        p5 = self._pts("甲：说明", "乙：说明", "丙：说明", "丁：说明", "戊：说明")
        p3 = self._pts("甲：说明一段", "乙：说明一段", "丙：说明一段")
        # venn＝可扩行类（终裁探针实测 n=5 超容量不丢字）：5 段超旧闸也照用生效（2026-08-31 终裁口径）
        self.assertEqual(_decide_layout("随便标题", p5, forced="维恩")[0], "venn",
                         "维恩＝可扩行类：5 段超容量也照用生效")
        self.assertNotEqual(_decide_layout("随便标题", p3, forced="团队")[0], "team",
                            "无人名册塞团队卡应回落")
        self.assertNotEqual(_decide_layout("随便标题", p3, forced="象限")[0], "quadrant",
                            "3 段塞四象限(须恰好 4·槽位丢字类终裁实测)应回落")
        # 认不出的提示 → 当没给 forced，照常自动判定。
        got_bogus = _decide_layout("随便标题", p3, forced="瞎写的版式")[0]
        got_auto = _decide_layout("随便标题", p3)[0]
        self.assertEqual(got_bogus, got_auto, "认不出的版式提示应等同于不给 forced")

    def test_directive_parsed_into_layout_hint(self):
        # 『版式：X』/ <!-- 布局：X --> 解析进 pg['layout_hint']。
        md = ("## 我们怎么服务客户\n版式：hub\n- 甲：说明\n- 乙：说明\n- 丙：说明\n\n"
              "## 一年都做了什么\n<!-- 布局：循环 -->\n- 拉新：说明\n- 激活：说明\n- 留存：说明\n")
        ol = _parse_outline("测试", md)
        hint = {p["title"].split("（")[0]: p.get("layout_hint") for p in ol["pages"]}
        self.assertEqual(hint.get("我们怎么服务客户"), "hub")
        self.assertEqual(hint.get("一年都做了什么"), "cycle")

    def test_bogus_directive_not_swallowed(self):
        # 归一不出的『版式：…』不消费、当普通正文保留（§5d 绝不丢数据）。
        md = "## 谈谈版式选择\n版式：选对版式很重要\n- 甲：说明\n- 乙：说明\n"
        ol = _parse_outline("测试", md)
        pg0 = ol["pages"][0]
        self.assertIsNone(pg0.get("layout_hint"), "瞎写的指令不该误挂 layout_hint")
        joined = " ".join(b["text"] for b in pg0["bullets"])
        self.assertIn("选对版式很重要", joined, "瞎写的指令该当普通正文保留、不能吞掉")

    def test_looks_like_layout_word(self):
        # #341：短·单词·无句读的"版式名尝试"（含暂不支持/拼错的）→ True（该消费丢弃、回落自动版式）；
        #   成句正文 / 含空白或句读 / 过长 → False（该保留当正文，§5d 绝不丢数据）。
        for w in ("图表", "表格", "甘特图", "思维导图", "瀑布图", "雷达图", "饼图", "折线图"):
            self.assertTrue(_looks_like_layout_word(w), f"{w!r} 该判为版式名尝试")
        for w in ("选对版式很重要", "要选对版式", "这页要好看一点", "图 表", "图表，要清晰", "", None, 123):
            self.assertFalse(_looks_like_layout_word(w), f"{w!r} 不该判为版式名尝试")

    def test_unrecognized_short_directive_dropped_not_leaked(self):
        # #341：归一不出但**显是版式名**（图表/表格/甘特图/风车图…虚构名）的『版式：X』→ 消费丢弃、回落自动版式；
        #   绝不把"版式：图表"漏成一张正文卡片（实测那张漏卡还会顶掉 is_stats 的"整页同型"判定、把数字页打成宫格）。
        #   要点数据一字不丢（§5d）；丢掉漏卡后 4 张数字卡恢复自动判定走 stats。
        for word in ("图表", "表格", "甘特图", "风车图", "瀑布图"):
            md = f"## 季度营收趋势\n版式：{word}\n- Q1：2800 万\n- Q2：3500 万\n- Q3：4200 万\n- Q4：5100 万\n"
            ol = _parse_outline("测试", md)
            pg0 = ol["pages"][0]
            joined = " ".join(b["text"] for b in pg0["bullets"])
            self.assertIsNone(pg0.get("layout_hint"), f"版式：{word} 不该误挂 layout_hint")
            self.assertNotIn("版式", joined, f"版式：{word} 该被丢弃、绝不漏成正文卡片")
            self.assertNotIn(word, joined, f"版式：{word} 的指令词不该出现在要点里")
            for q in ("2800", "3500", "4200", "5100"):
                self.assertIn(q, joined, f"要点数据 {q} 不能因丢指令而丢失（§5d）")
            out = _decide_layout(pg0.get("title", ""), pg0["bullets"], forced=None)
            lay = out[0] if isinstance(out, (tuple, list)) else out
            self.assertEqual(lay, "stats", f"丢掉漏卡后 4 张数字卡该自动判 stats，实得 {lay!r}")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_unrecognized_directive_absent_from_rendered_pptx(self):
        # #341 端到端：『版式：图表』整行不该出现在产出的 .pptx 文本里（不漏成卡片），数字数据全部保留。
        md = "## 季度营收趋势\n版式：图表\n- Q1：2800 万\n- Q2：3500 万\n- Q3：4200 万\n- Q4：5100 万\n"
        data = markdown_to_pptx("营收", md, with_images=False)
        full = self._slide_xml(data)
        self.assertNotIn("版式", full, "『版式：图表』指令不该漏进渲染、变成一张卡片")
        for q in ("2800", "3500", "4200", "5100"):
            self.assertIn(q, full, f"要点数据 {q} 该完整保留在产出里")

    def test_looks_like_layout_word_synonym_and_acronym(self):
        # 用户 2026-07-10：模型常把版式写成"同义并列"（蜂巢/六边形、象限/矩阵、时间线/流程）或带缩写（EBAF结构）——
        #   这些都是版式描述、AI 的思考过程，须判为"版式名尝试"→True（消费丢弃、绝不漏进 PPT 可见内容）。
        for w in ("蜂巢/六边形", "象限/矩阵", "时间线/流程", "EBAF结构",
                  "蜂巢、六边形", "hub/辐射", "六边形／蜂巢"):
            self.assertTrue(_looks_like_layout_word(w), f"{w!r} 是版式描述、该判为版式名尝试（要消费丢弃）")
        # 成句正文 / 含句读 / 过长 仍须 False（§5d 绝不丢数据）——尤其"要选对版式"结尾也带"版式"但是正文，绝不误吞。
        for w in ("选对版式很重要", "要选对版式", "这页要好看一点", "图 表", "图表，要清晰",
                  "版式要选对、内容更要好", "", None, 123):
            self.assertFalse(_looks_like_layout_word(w), f"{w!r} 是正文、不该判为版式名尝试（要保留）")

    def test_leaked_layout_descriptors_not_swallowed_into_bullets(self):
        # 用户 2026-07-10：『版式：蜂巢/六边形』这类版式描述绝不能漏成可见要点（它是 AI 思考过程、不是 PPT 内容）。
        #   四种真机截到的漏法都要：不误挂 layout_hint、不出现在要点文字里，而真正的内容要点一字不丢（§5d）。
        for desc in ("蜂巢/六边形", "象限/矩阵", "时间线/流程", "EBAF结构"):
            md = f"## 我们的能力版图\n版式：{desc}\n- 研发：持续投入\n- 交付：稳定可靠\n- 服务：贴身响应\n"
            ol = _parse_outline("测试", md)
            pg0 = ol["pages"][0]
            joined = " ".join(b["text"] for b in pg0["bullets"])
            self.assertIsNone(pg0.get("layout_hint"), f"版式：{desc} 不该误挂 layout_hint")
            self.assertNotIn("版式", joined, f"版式：{desc} 该被消费、绝不漏成正文要点")
            self.assertNotIn(desc, joined, f"版式描述词 {desc} 不该出现在要点里")
            for kw in ("持续投入", "稳定可靠", "贴身响应"):
                self.assertIn(kw, joined, f"真正的内容要点 {kw} 不能因丢版式描述而丢失（§5d）")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_leaked_layout_descriptor_absent_from_rendered_pptx(self):
        # 端到端：『版式：蜂巢/六边形』整行绝不出现在产出的 .pptx 文本里（不漏成卡片），真正内容全部保留。
        md = "## 我们的能力版图\n版式：蜂巢/六边形\n- 研发：持续投入\n- 交付：稳定可靠\n- 服务：贴身响应\n"
        full = self._slide_xml(markdown_to_pptx("能力版图", md, with_images=False))
        self.assertNotIn("版式", full, "『版式：蜂巢/六边形』不该漏进渲染、变成一张卡片")
        self.assertNotIn("六边形", full, "版式描述词不该出现在产出里")
        for kw in ("持续投入", "稳定可靠", "贴身响应"):
            self.assertIn(kw, full, f"真正内容 {kw} 该完整保留")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_directive_drives_render_and_fallback(self):
        # 端到端：标题不含任何版式词，仅靠『版式：价值链』→ 渲染真出箭头链（chevron×(n-1)+homePlate×1）；
        # 去掉指令的同款页 → 不出箭头链（证明是指令驱动了渲染、而非标题）。
        body = "- 原料采购\n- 研发生产\n- 品牌营销\n- 渠道分销\n- 终端零售\n"
        md_forced = "## 这页标题完全不含版式词\n版式：价值链\n" + body
        xml = self._slide_xml(markdown_to_pptx("主动选版式验证", md_forced, with_images=False))
        self.assertEqual(xml.count('prst="chevron"'), 4, "强制价值链应出 4 个 V 形箭头")
        self.assertEqual(xml.count('prst="homePlate"'), 1, "强制价值链应出 1 个五边形起头")
        md_plain = "## 这页标题完全不含版式词\n" + body
        xml2 = self._slide_xml(markdown_to_pptx("对照", md_plain, with_images=False))
        self.assertEqual(xml2.count('prst="chevron"'), 0, "不给指令的同款页不该出箭头链")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_forced_unfit_render_does_not_break(self):
        # 端到端：标题不含版式词、强制维恩塞 5 段（装不下）→ 回落，仍正常出片、五个要点一字不丢。
        labels = ["甲板块", "乙板块", "丙板块", "丁板块", "戊板块"]
        md = "## 这页故意塞错版式\n版式：维恩\n" + "".join(f"- {x}：第{i}项说明文字\n" for i, x in enumerate(labels, 1))
        data = markdown_to_pptx("回落验证", md, with_images=False)
        self.assertGreater(len(data), 0)
        xml = self._slide_xml(data)
        for x in labels:
            self.assertIn(x, xml, f"回落后要点 {x} 不该丢")


class TestLayoutFillTranslucent(unittest.TestCase):
    """版式色块半透明（#331/#332·2026-06-26·用户「这些色块要半透明的」+ 透明度统一口径）：各特殊版式的主体
    色块统一走 _shape_fill（实色 + a:alpha），让背景图透出来一点。#332 把口径钉成：版式/文字等填充落在
    **15%~30% 透明带（alpha 70~85）**。这里验：无图时 hub/维恩主体块的 alpha 都落在 70~85 带内、且数量够多
    （证明确有多个"圆/块"在用半透明，而不是不透明死色块）。"""

    @staticmethod
    def _slide_with(data, needle):
        # 找出 XML 里含某页标题文字的那张 slide（不靠硬编下标，免随封面/目录页数变动而漂移）。
        import io
        import re as _re
        import zipfile
        z = zipfile.ZipFile(io.BytesIO(data))
        names = sorted([n for n in z.namelist()
                        if _re.match(r"ppt/slides/slide\d+\.xml$", n)],
                       key=lambda s: int(_re.search(r"(\d+)", s).group(1)))
        for n in names:
            xml = z.read(n).decode("utf-8", "ignore")
            if needle in xml:
                return xml
        return ""

    @staticmethod
    def _fill_band(xml):
        # 落在填充带 [70,85]（15%~30% 透明）里的所有 alpha——即版式/卡片的半透明实色填充。
        import re as _re
        return [a for a in (int(v) // 1000 for v in _re.findall(r'<a:alpha val="(\d+)"', xml))
                if 70 <= a <= 85]

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_hub_nodes_are_translucent(self):
        md = "## 我们怎么服务客户\n版式：hub\n- 甲：说明\n- 乙：说明\n- 丙：说明\n- 丁：说明\n"
        data = markdown_to_pptx("半透明验证", md, with_images=False)
        xml = self._slide_with(data, "我们怎么服务客户")
        # hub 主体＝核心圆 + 4 个外圈节点，统一走 _shape_fill→填充带[70,85]（半透明，背景透出来）。
        self.assertGreaterEqual(len(self._fill_band(xml)), 5,
                                "hub 多个主体色块应都带 15%~30% 半透明实色（alpha 落在 70~85）")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_venn_circles_are_translucent(self):
        md = "## 产品与市场的甜蜜点\n- 技术可行：自研能力稳定支撑\n- 市场需要：真实痛点强需求\n- 商业可持续：可规模化盈利\n"
        data = markdown_to_pptx("维恩半透明", md, with_images=False)
        xml = self._slide_with(data, "产品与市场的甜蜜点")
        # 维恩 3+ 个交叠圆都走 _shape_fill→填充带[70,85]；交叠处仍透出叠色＝交集（版式灵魂）。
        self.assertGreaterEqual(len(self._fill_band(xml)), 4,
                                "维恩各圆应都带 15%~30% 半透明（交叠处加深＝交集），绝非不透明死色块")


class TestTransparencyBands(unittest.TestCase):
    """透明度统一口径（#332·2026-06-26·用户定调，长期铁律）：背景遮罩 **35%~45% 透明(alpha 55~65)**、
    版式/文字等其它填充 **15%~30% 透明(alpha 70~85)**，且「背景图颜色越深→越透(alpha 越低)」。
    用合成纯色背景图（免配额、不依赖桌面样张）把这套口径连同"越深越透"的动态规则一起钉死。"""

    @staticmethod
    def _png(rgb):
        import io
        from PIL import Image
        b = io.BytesIO()
        Image.new("RGB", (160, 90), rgb).save(b, "PNG")
        return b.getvalue()

    def _content_alphas(self, rgb):
        # 用合成纯色图当整套背景，渲染一页 hub 内容页；返回 (遮罩带[55,65] 的 alpha, 填充带[70,85] 的 alpha)。
        import io
        import re as _re
        import zipfile
        import owlagent_engine.ppt_assets as pa
        png = self._png(rgb)
        _av, _ga = pa.available, pa.generate_all
        pa.available = lambda: True
        pa.generate_all = lambda s, t, zones=None, page_themes=None, *, deck_title="": (png, {x: png for x in (t or [])})
        try:
            md = ("## 我们怎么服务客户\n版式：hub\n- 贴身顾问：一对一\n- 快速响应：分钟级\n"
                  "- 闭环交付：到落地\n- 长期陪跑：持续\n")
            data = markdown_to_pptx("透明度口径", md, with_images=True)
        finally:
            pa.available, pa.generate_all = _av, _ga
        z = zipfile.ZipFile(io.BytesIO(data))
        for n in sorted(z.namelist()):
            if not _re.match(r"ppt/slides/slide\d+\.xml$", n):
                continue
            xml = z.read(n).decode("utf-8", "ignore")
            if "贴身顾问" in xml:
                al = [int(v) // 1000 for v in _re.findall(r'<a:alpha val="(\d+)"', xml)]
                return ([a for a in al if 55 <= a <= 65], [a for a in al if 70 <= a <= 85])
        return ([], [])

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_mask_and_fill_in_spec_bands(self):
        # 不论背景深浅，整页遮罩都落在 55~65（35%~45% 透明）、填充都落在 70~85（15%~30% 透明）。
        for rgb in [(16, 16, 16), (130, 130, 130), (225, 225, 225)]:
            masks, fills = self._content_alphas(rgb)
            self.assertTrue(masks, "内容页应有整页背景遮罩（alpha 落 55~65）")
            self.assertTrue(fills, "内容页应有半透明填充（alpha 落 70~85）")
            self.assertTrue(all(55 <= a <= 65 for a in masks),
                            f"遮罩透明度应统一在 35%~45%（alpha 55~65）：{masks}")
            self.assertTrue(all(70 <= a <= 85 for a in fills),
                            f"填充透明度应统一在 15%~30%（alpha 70~85）：{fills}")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_darker_bg_is_more_transparent(self):
        # 「背景图颜色越深，透明度越高」：更深背景→遮罩与填充的 alpha 都更低（更透）。
        dmask, dfill = self._content_alphas((16, 16, 16))     # 很暗
        lmask, lfill = self._content_alphas((235, 235, 235))  # 很亮
        self.assertLess(min(dmask), min(lmask),
                        f"更深背景的遮罩应更透（alpha 更低）：暗 {dmask} vs 亮 {lmask}")
        self.assertLess(min(dfill), min(lfill),
                        f"更深背景的填充应更透（alpha 更低）：暗 {dfill} vs 亮 {lfill}")


class TestChainCaptionNoOverlap(unittest.TestCase):
    """价值链注解不横向相撞（#331·2026-06-26）：注解宽 cw=0.86×单段步进(segw-overlap)、居中落在该段正下方，
    相邻注解间天然留 ~0.14×步进的缝。钉死：把 5 段价值链的注解逐个取真实 x / 宽，按 x 排序后**相邻两条
    绝不重叠**（前一条右缘 ≤ 后一条左缘）；同时五条注解一字不丢。"""

    @staticmethod
    def _caption_boxes(data, caps):
        # 从真 .pptx 的 OOXML 里逐个 <p:sp> 抽 (off.x, ext.cx, 文本)，挑出文本等于某条注解的方框。
        import io
        import re as _re
        import zipfile
        z = zipfile.ZipFile(io.BytesIO(data))
        xml = "".join(z.read(n).decode("utf-8", "ignore") for n in z.namelist()
                      if n.startswith("ppt/slides/slide") and n.endswith(".xml"))
        boxes = []
        for sp in _re.findall(r"<p:sp>.*?</p:sp>", xml, _re.S):
            mo = _re.search(r'<a:off x="(-?\d+)" y="(-?\d+)"/>', sp)
            me = _re.search(r'<a:ext cx="(\d+)" cy="(\d+)"/>', sp)
            if not mo or not me:
                continue
            txt = "".join(_re.findall(r"<a:t>(.*?)</a:t>", sp, _re.S))
            if txt in caps:
                boxes.append((int(mo.group(1)), int(me.group(1)), txt))
        return boxes

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_five_captions_do_not_overlap(self):
        caps = ["从全球甄选优质供应商", "自动化产线保障品质", "全渠道精准触达人群",
                "线上线下立体铺货", "贴心服务赢得复购"]
        names = ["原料采购", "研发生产", "品牌营销", "渠道分销", "终端零售"]
        md = "## 公司核心价值链全景\n" + "".join(f"- {nm}：{cp}\n" for nm, cp in zip(names, caps))
        data = markdown_to_pptx("价值链注解防撞", md, with_images=False)
        boxes = self._caption_boxes(data, caps)
        self.assertEqual(len(boxes), 5, f"应抽到 5 条注解方框，实得 {len(boxes)}：{[b[2] for b in boxes]}")
        boxes.sort(key=lambda b: b[0])  # 按左缘 x 排序
        for (x0, w0, t0), (x1, w1, t1) in zip(boxes, boxes[1:]):
            self.assertLessEqual(x0 + w0, x1 + 1,
                                 f"注解「{t0}」右缘({x0 + w0}) 撞进「{t1}」左缘({x1})——相邻注解重叠了")


class TestPageTakeaway(unittest.TestCase):
    """每页底部「收口金句 / 小结」一行（#333·2026-06-26·把用户那套企业会销 PPT「每页底部一句话收口」定为默认规范）：
    模型在某页内容末尾**单写一行『小结：X』/『金句：X』/『一句话：X』/『要义：X』/『takeaway: X』**（与「版式：X」同款机制），
    系统把 X 渲在该页**底部居中**作收口点睛、不当要点卡、不占版心。钉死：
      · _parse_outline 把指令解析进 pg['takeaway']；X 为空（光写「小结：」没内容）→ **不消费、当普通正文保留**（§5d 绝不丢数据）；
      · 拆页时只挂到本页**最后一张** emit 出的页（落在结论页），全片**只出现一次**、绝不在每张子页重复；
      · 端到端渲染：takeaway 文字真出现在片里；形如『前缀：正文』时**前缀走主题强调色**（深色＝鎏金 B89A5E）、正文走主题正文色；
      · 没写 takeaway 的页 → pg['takeaway'] 为 None、底部不画这行（零回归）。"""

    @staticmethod
    def _slide_xmls(data):
        import io
        import re as _re
        import zipfile
        z = zipfile.ZipFile(io.BytesIO(data))
        names = sorted([n for n in z.namelist() if _re.match(r"ppt/slides/slide\d+\.xml$", n)],
                       key=lambda s: int(_re.search(r"(\d+)", s).group(1)))
        return [z.read(n).decode("utf-8", "ignore") for n in names]

    @staticmethod
    def _run_color(xml, text):
        # 返回「含该文字的那个 run」的填充色＝紧贴该 <a:t> 前、中间既不跨另一个 <a:t>、也不跨另一个 srgbClr 的那个色
        # （即本 run 自己的 solidFill）。两道 (?!) 缺一不可：只挡 <a:t> 时，底部 takeaway 是末个文本元素，远处装饰性
        # 鎏金块(无自身文字)会一路前向够到它被 re.search 当成最左匹配误判；再挡 srgbClr 就只认最近那个＝本 run 真实色。
        import re as _re
        m = _re.search(r'srgbClr val="([0-9A-Fa-f]{6})"/>(?:(?!<a:t>)(?!srgbClr).)*?<a:t>' + _re.escape(text) + r"</a:t>",
                       xml, _re.S)
        return m.group(1).upper() if m else None

    def test_takeaway_synonyms_parsed(self):
        # 五种触发词都解析进 pg['takeaway']。
        md = ("## 甲页\n- 子：说明\n小结：第一句收口\n\n"
              "## 乙页\n- 子：说明\n金句：第二句收口\n\n"
              "## 丙页\n- 子：说明\n一句话：第三句收口\n\n"
              "## 丁页\n- 子：说明\n要义：第四句收口\n\n"
              "## 戊页\n- 子：说明\ntakeaway: 第五句收口\n")
        ol = _parse_outline("测试", md)
        got = {p["title"].split("（")[0]: p.get("takeaway") for p in ol["pages"]}
        self.assertEqual(got.get("甲页"), "第一句收口")
        self.assertEqual(got.get("乙页"), "第二句收口")
        self.assertEqual(got.get("丙页"), "第三句收口")
        self.assertEqual(got.get("丁页"), "第四句收口")
        self.assertEqual(got.get("戊页"), "第五句收口")

    def test_takeaway_directive_forms(self):
        # 允许 `- 小结：X`（带项目符）与 `<!-- 金句：X -->`（注释包裹）两种写法。
        md = ("## 甲页\n- 子：说明\n- 小结：带符号也认\n\n"
              "## 乙页\n- 子：说明\n<!-- 金句：注释包裹也认 -->\n")
        ol = _parse_outline("测试", md)
        got = {p["title"].split("（")[0]: p.get("takeaway") for p in ol["pages"]}
        self.assertEqual(got.get("甲页"), "带符号也认")
        self.assertEqual(got.get("乙页"), "注释包裹也认")

    def test_empty_takeaway_not_swallowed(self):
        # 光写「小结：」没内容 → 不消费、当普通正文保留（§5d 绝不丢数据）。
        md = "## 边界\n- 正常要点\n小结：\n- 另一要点\n"
        ol = _parse_outline("测试", md)
        pg0 = ol["pages"][0]
        self.assertIsNone(pg0.get("takeaway"), "空的『小结：』不该误挂 takeaway")
        joined = " ".join(b["text"] for b in pg0["bullets"])
        self.assertIn("小结：", joined, "空的『小结：』该当普通正文保留、不能吞掉")
        self.assertIn("另一要点", joined, "『小结：』后面的要点不能被连带吞掉")

    def test_plain_page_has_no_takeaway(self):
        # 没写收口句的页 → takeaway 为 None（零回归）。
        md = "## 普通页\n- 甲：说明\n- 乙：说明\n"
        ol = _parse_outline("测试", md)
        self.assertIsNone(ol["pages"][0].get("takeaway"))

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_takeaway_renders_with_gold_prefix(self):
        # 端到端（深色默认主题）：takeaway 真出现在片里；『前缀：正文』前缀走鎏金 B89A5E、正文不鎏金。
        md = "## 什么叫新的工作系统\n- 过去靠老板决策\n- 未来靠系统沉淀\n小结：核心转变：从人治到系统治\n"
        xmls = self._slide_xmls(markdown_to_pptx("路演收口", md, with_images=False))
        whole = "".join(xmls)
        self.assertIn("核心转变", whole, "takeaway 文字该出现在片里")
        self.assertIn("从人治到系统治", whole)
        hit = [x for x in xmls if "从人治到系统治" in x]
        self.assertTrue(hit, "应有一张片含 takeaway 正文")
        self.assertEqual(self._run_color(hit[0], "核心转变："), "B89A5E", "『前缀：』该走鎏金点睛")
        self.assertEqual(self._run_color(hit[0], "从人治到系统治"), "FFFFFF",
                         "正文走深色主题正文色纯白（用户 2026-07-03：深底文字不用灰白暖白、一律纯白）、不鎏金")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_plain_takeaway_no_false_prefix(self):
        # 不带『前缀：』的纯金句 → 整句单 run，不被鎏金前缀误切分。
        md = "## 老板每天被什么拖住\n- 重复沟通\n- 重复开会\n金句：把重复的事交给系统\n"
        xmls = self._slide_xmls(markdown_to_pptx("路演收口", md, with_images=False))
        whole = "".join(xmls)
        self.assertIn("把重复的事交给系统", whole)
        hit = [x for x in xmls if "把重复的事交给系统" in x]
        self.assertEqual(self._run_color(hit[0], "把重复的事交给系统"), "FFFFFF",
                         "句中无「短前缀：」结构 → 整句单 run 走正文色纯白，不被鎏金前缀误切")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_takeaway_once_when_page_splits(self):
        # 拆页时 takeaway 只落最后一张、全片只出现一次，绝不每张子页重复（§5d 不丢也不重复）。
        bullets = "".join(f"- 第{i}条要点：这是一段足够长的说明文字用来促使本页拆成多张子页呈现\n" for i in range(1, 11))
        md = "## 一个会拆页的长清单\n" + bullets + "小结：把长清单收口成一句话\n"
        xmls = self._slide_xmls(markdown_to_pptx("路演收口", md, with_images=False))
        whole = "".join(xmls)
        self.assertEqual(whole.count("把长清单收口成一句话"), 1,
                         "takeaway 全片只该出现一次（拆页时落最后一张、不重复）")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_light_theme_takeaway_body_not_invisible(self):
        # 浅色主题：takeaway 正文必须走「深色正文色」而非被重绑的浅背景色（#333 修过的隐形 bug 回归闸）。
        md = "## 什么叫新的工作系统\n- 过去靠老板决策\n- 未来靠系统沉淀\n小结：核心转变：从人治到系统治\n"
        xmls = self._slide_xmls(markdown_to_pptx("浅色收口", md, style="浅色", with_images=False))
        hit = [x for x in xmls if "从人治到系统治" in x]
        self.assertTrue(hit, "浅色主题下 takeaway 正文该出现在片里")
        xml = hit[0]
        # 浅色主题正文色＝石板蓝 44516B；浅背景色 F4F7FC 绝不能当文字色（否则白底上隐形）。
        col = self._run_color(xml, "从人治到系统治")
        self.assertEqual(col, "44516B", "浅色 takeaway 正文应走石板蓝 44516B（清晰可读）")
        self.assertNotEqual(col, "F4F7FC", "takeaway 正文绝不能用浅背景色 F4F7FC（会隐形）")

    @staticmethod
    def _shape_bottom_with_text(xml, text):
        # 取「含该文字的那个形状块 <p:sp>…</p:sp>」自己的 a:off y + a:ext cy = 该形状底边 Y（EMU）。
        import re as _re
        for blk in _re.findall(r"<p:sp(?:\s[^>]*)?>.*?</p:sp>", xml, _re.S):
            if text in blk:
                y = _re.search(r'<a:off\b[^>]*\by="(-?\d+)"', blk)
                cy = _re.search(r'<a:ext\b[^>]*\bcy="(\d+)"', blk)
                if y and cy:
                    return int(y.group(1)) + int(cy.group(1))
        return None

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_takeaway_has_breathing_gap_above_footer(self):
        # #334：收口金句框**底**与页脚分隔线（H-MARGIN_Y-250000，主循环 fy 同口径）之间必须留出呼吸空隙——
        #   原先 -350000 偏移把金句框底压到距分隔线仅约 20000 EMU(≈0.5mm)、贴着页脚品牌条，背景偏亮的页上糊成一团；
        #   现拉开到 ~120000(≈3.3mm)。这里钉死「≥80000 且 <220000」：太挤=回归老 bug，太远=飘进版心压住卡片。深浅两主题都查。
        from owlagent_engine import pptxgen as _pgmod
        divider_top = _pgmod.SLIDE_H - _pgmod.MARGIN_Y - 250000
        md = "## 什么叫新的工作系统\n- 过去靠老板决策\n- 未来靠系统沉淀\n小结：核心转变：从人治到系统治\n"
        for style, tag in [("", "深色"), ("浅色", "浅色")]:
            xmls = self._slide_xmls(markdown_to_pptx("收口间距", md, style=style, with_images=False))
            hit = [x for x in xmls if "从人治到系统治" in x]
            self.assertTrue(hit, f"{tag}主题该有一张片含 takeaway")
            bottom = self._shape_bottom_with_text(hit[0], "从人治到系统治")
            self.assertIsNotNone(bottom, f"{tag}主题该能取到 takeaway 形状底边")
            gap = divider_top - bottom
            self.assertGreaterEqual(
                gap, 80000,
                f"{tag}主题收口金句与页脚分隔线间距 {gap} EMU 太挤（应 ≥80000≈2mm，别回归 #334 前贴脚的老样子）")
            self.assertLess(
                gap, 220000,
                f"{tag}主题收口金句离页脚太远 {gap} EMU（应 <220000），别抬过头飘进版心压住卡片")


class TestYaheiEaWhitePureNoContinuation(unittest.TestCase):
    """用户 2026-07-03 三条 PPT 铁律门禁（真机截图抓的：表格宋体 / 深底灰白字 / 标题「（续）」）：
    ① **所有出现的文字默认字体＝微软雅黑 Light，且必须三通道**——python-pptx 的 `.font.name` 只写
       a:latin（西文通道），中文字形走 a:ea（东亚通道），漏设＝回落空白模板主题默认＝宋体（表格全宋体的正根）。
       表格单元格 run、图表 defRPr 都要 latin/ea/cs 齐；主题 theme1.xml 的 majorFont/minorFont
       （latin/ea/cs 与 `<a:font script="Hans/Hant">` 宋体兜底）也一并钉成雅黑 Light——日后在
       PowerPoint 里续编辑新打的中文也不回宋体。
    ② **深色主题正文/辅助文字一律纯白 FFFFFF**（暖白 F3EEE6 / 灰白 C8C8C8 在深底上看不清）；
       浅色主题的深灰正文原样；图表第三系列色与文字色**解耦**（仍中性灰，饼图白标签不至于白压白）。
    ③ **同一标题拆成多页时延续页标题原样复用**，全片绝无「（续）」。"""

    FONT = "Noto Sans SC Light"

    @staticmethod
    def _zipf(data):
        import io
        import zipfile
        return zipfile.ZipFile(io.BytesIO(data))

    @classmethod
    def _slide_xmls(cls, data):
        import re as _re
        z = cls._zipf(data)
        names = sorted([n for n in z.namelist() if _re.match(r"ppt/slides/slide\d+\.xml$", n)],
                       key=lambda s: int(_re.search(r"(\d+)", s).group(1)))
        return [z.read(n).decode("utf-8", "ignore") for n in names]

    @staticmethod
    def _run_color(xml, text):
        # 与 TestPageTakeaway._run_color 同法：紧贴 <a:t> 前、不跨别的 <a:t>/srgbClr 的那个色＝本 run 自己的字色。
        import re as _re
        m = _re.search(r'srgbClr val="([0-9A-Fa-f]{6})"/>(?:(?!<a:t>)(?!srgbClr).)*?<a:t>' + _re.escape(text) + r"</a:t>",
                       xml, _re.S)
        return m.group(1).upper() if m else None

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_table_cells_three_channel_yahei_and_body_pure_white(self):
        # 真渲染一张表：每个单元格 run 的 rPr 都要 latin+ea+cs 三通道雅黑 Light（缺 ea＝渲成宋体的老 bug）；
        # 深色主题下正文单元格字色＝纯白 FFFFFF（原暖白 F3EEE6 被用户抓「看不清」）。
        md = ("## 套餐对比\n"
              "| 套餐 | 价格 | 说明 |\n| --- | --- | --- |\n"
              "| 基础版 | 99元 | 适合个人起步 |\n| 旗舰版 | 999元 | 适合团队协作 |\n")
        data = markdown_to_pptx("价目方案", md, style="深色", with_images=False)
        hit = [x for x in self._slide_xmls(data) if "<a:tbl>" in x]
        self.assertTrue(hit, "该有一张原生表格页")
        import re as _re
        tbl = _re.search(r"<a:tbl>.*</a:tbl>", hit[0], _re.S).group(0)
        runs = tbl.count("<a:r>")
        self.assertGreater(runs, 0, "表格里该有文字 run")
        self.assertEqual(tbl.count('<a:ea typeface="%s"' % self.FONT), runs,
                         "每个单元格 run 都必须带 a:ea＝雅黑 Light（中文字形走东亚通道，缺了就回落宋体）")
        self.assertEqual(tbl.count('typeface="%s"' % self.FONT), runs * 3,
                         "每个单元格 run 都必须 latin/ea/cs 三通道齐（用户 2026-07-03 表格宋体 bug 门禁）")
        self.assertEqual(self._run_color(hit[0], "基础版"), "FFFFFF", "深色主题表格正文该是纯白")
        self.assertEqual(self._run_color(hit[0], "适合团队协作"), "FFFFFF", "深色主题表格正文该是纯白")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_chart_and_combo_text_three_channel_yahei(self):
        # 普通柱图与「柱+线」组合图的图表部件：所有写了雅黑 Light 的 latin 处都要有配对的 ea/cs
        # （chart.font/legend/轴刻度/数据标签是 Font 对象，只设 .name 就只有 latin——门禁钉死三通道帮手）。
        md = ("## 营收\n```chart\n类型: 柱状图\n标题: 季度营收\n类别: Q1, Q2, Q3\n营收: 10, 20, 30\n```\n"
              "## 营收与增长\n```chart\n类型: 组合图\n类别: Q1, Q2, Q3\n营收: 10, 20, 30\n增长率: 0.1, 0.5, 0.3\n```\n")
        z = self._zipf(markdown_to_pptx("经营分析", md, style="深色", with_images=False))
        charts = [n for n in z.namelist() if n.startswith("ppt/charts/") and n.endswith(".xml") and "chart" in n and "colors" not in n and "style" not in n]
        self.assertGreaterEqual(len(charts), 2, "柱图 + 组合图两个图表部件都该在")
        combo_seen = False
        for n in charts:
            xml = z.read(n).decode("utf-8", "ignore")
            if "<c:lineChart" in xml:
                combo_seen = True
            n_lat = xml.count('<a:latin typeface="%s"' % self.FONT)
            n_ea = xml.count('<a:ea typeface="%s"' % self.FONT)
            n_cs = xml.count('<a:cs typeface="%s"' % self.FONT)
            self.assertGreater(n_lat, 0, f"{n}: 图表该显式写了雅黑 Light")
            self.assertEqual(n_lat, n_ea, f"{n}: 每处 latin 都要配 a:ea（缺 ea＝图表中文回落宋体）")
            self.assertEqual(n_lat, n_cs, f"{n}: 每处 latin 都要配 a:cs")
        self.assertTrue(combo_seen, "组合图手术该真嫁接出 lineChart（其标签/次轴字体也要三通道）")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_theme_default_fonts_pinned_no_simsun(self):
        # 主题层根治：theme1.xml 的 majorFont/minorFont latin/ea/cs 全＝雅黑 Light，
        # script Hans/Hant 的「宋体/新細明體」兜底也改写——日后用户在 PowerPoint 里续编辑新打的中文不回宋体。
        md = "## 一页\n- 要点一\n- 要点二\n"
        z = self._zipf(markdown_to_pptx("主题字体", md, with_images=False))
        theme = z.read("ppt/theme/theme1.xml").decode("utf-8", "ignore")
        self.assertNotIn("宋体", theme, "主题里不许再有宋体兜底（script Hans 那条就是表格宋体的根）")
        self.assertEqual(theme.count('<a:latin typeface="%s"' % self.FONT), 2, "majorFont+minorFont 的 latin 都钉成雅黑 Light")
        self.assertEqual(theme.count('<a:ea typeface="%s"' % self.FONT), 2, "majorFont+minorFont 的 ea 都钉成雅黑 Light")
        self.assertEqual(theme.count('<a:cs typeface="%s"' % self.FONT), 2, "majorFont+minorFont 的 cs 都钉成雅黑 Light")
        self.assertEqual(theme.count('script="Hans" typeface="%s"' % self.FONT), 2, "简中 script 兜底也要改写")
        self.assertEqual(theme.count('script="Hant" typeface="%s"' % self.FONT), 2, "繁中 script 兜底也要改写")

    def test_dark_palettes_pure_white_light_untouched(self):
        # 色板源头门禁：深色主题（默认 _DARK、命名深色主题、品牌色深色派生）body/dim 一律纯白；
        # 浅色主题正文仍是深色调（纯白字上白底才真看不见）；**浅色主题辅助字 dim 也必须压在卡片底上读得清**
        #（用户铁律：辅助字/次要说明也要看得清——此前各浅色主题 dim 白底仅 2.0~2.7、把统计卡标签/页脚/次要说明糊住了，
        #  正是深色主题 2026-07-03「不用灰白、一律纯白」那条规则在浅色侧的对称缺口）；图表第三系列不再挂 MUTED（文字色/装饰色解耦）。
        from owlagent_engine import pptxgen as m

        def _lin(c):
            c = c / 255.0
            return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

        def _lum(hexc):
            s = hexc.lstrip("#")
            r, g, b = int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)
            return 0.2126 * _lin(r) + 0.7152 * _lin(g) + 0.0722 * _lin(b)

        def _contr(fg, bg):
            a, b = _lum(fg), _lum(bg)
            hi, lo = max(a, b), min(a, b)
            return (hi + 0.05) / (lo + 0.05)

        self.assertEqual(m.CREAM, "FFFFFF", "默认深色主题正文＝纯白")
        self.assertEqual(m.MUTED, "FFFFFF", "默认深色主题辅助字（页码/轴标签）＝纯白")
        # 内置浅色专业主题 _LIGHT：辅助字 dim 压在白卡上必须读得清（对比≥4.0），且仍浅于正文以保主次层级。
        self.assertGreaterEqual(_contr(m._LIGHT["dim"], m._LIGHT["card"]), 4.0,
                                "内置浅色主题辅助字 dim 压在卡片底上必须读得清（对比≥4.0）")
        self.assertGreater(_lum(m._LIGHT["dim"]), _lum(m._LIGHT["body"]),
                           "内置浅色主题 dim 仍须浅于 body 以保持主次层级")
        for t in m._THEMES:
            pal = t["pal"]
            if t["light"]:
                self.assertNotEqual(pal["body"], "FFFFFF", f"浅色主题「{t['name']}」正文必须保持深色调、不能被误刷白")
                self.assertNotEqual(pal["title"], "FFFFFF", f"浅色主题「{t['name']}」标题必须保持深色调")
                self.assertGreaterEqual(
                    _contr(pal["dim"], pal["card"]), 4.0,
                    f"浅色主题「{t['name']}」辅助字 dim 压在卡片底上必须读得清（对比≥4.0），当前={_contr(pal['dim'], pal['card']):.2f}")
                self.assertGreater(_lum(pal["dim"]), _lum(pal["body"]),
                                   f"浅色主题「{t['name']}」dim 仍须浅于 body 以保持主次层级")
            else:
                self.assertEqual(pal["body"], "FFFFFF", f"深色主题「{t['name']}」正文必须纯白（用户 2026-07-03）")
                self.assertEqual(pal["dim"], "FFFFFF", f"深色主题「{t['name']}」辅助字必须纯白")
        dark_bp = _brand_palette((30, 80, 160), light=False)
        self.assertEqual(dark_bp["body"], "FFFFFF", "品牌色深色派生正文＝纯白（真机截图那份 C5D0E6 淡蓝白就是这来的）")
        self.assertEqual(dark_bp["dim"], "FFFFFF", "品牌色深色派生辅助字＝纯白")
        light_bp = _brand_palette((30, 80, 160), light=True)
        self.assertNotEqual(light_bp["body"], "FFFFFF", "品牌色浅色派生正文保持深色调（零误伤）")
        self.assertGreaterEqual(_contr(light_bp["dim"], light_bp["card"]), 4.0,
                                "品牌色浅色派生辅助字 dim 压在白卡上必须读得清（对比≥4.0）")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_split_pages_reuse_title_no_continuation_suffix(self):
        # 长清单被拆成多页：同一标题原样出现在多张片上，全片一个「（续）」都不许有。
        bullets = "".join(f"- 第{i}条要点：这是一段足够长的说明文字用来促使本页拆成多张子页呈现出来\n" for i in range(1, 11))
        md = "## 一个会拆页的长清单\n" + bullets
        xmls = self._slide_xmls(markdown_to_pptx("拆页标题", md, with_images=False))
        whole = "".join(xmls)
        self.assertNotIn("（续）", whole, "用户 2026-07-03：多页同标题不加「（续）」，一个都不许出现")
        pages_with_title = [x for x in xmls if "一个会拆页的长清单" in x]
        self.assertGreaterEqual(len(pages_with_title), 2,
                                "该真拆成了多页且每页都原样复用同一标题（拆页机制不能因去（续）而失灵）")


class TestTitleSerialNumberStripped(unittest.TestCase):
    """用户 2026-07-10：制作 PPT 时**标题里不要出现自动数字编号**——模型（或所据文档）常给标题前缀
    「01 / 02 / 6.6 / 66 02」这类序号，一是有时会**重号**（截图那张「66 02 确定第一期试点」），二是**删一页
    就得把后面所有编号全改**，很麻烦。故内容页标题在解析处**统一剥掉开头的序号前缀**（与目录页早已用的
    `_strip_section_num` 同一套逻辑，只在此再补到内容页标题上），且能**连剥多重序号**（66 02 → 全去）。
    红线：只剥「数字/中文数字 + 明确分隔符」的**开头序号**，绝不误伤「2024年」「5G应用」「3大痛点」「一期试点」
    这类正文里正常带数字/数字词的标题（§5d 绝不丢内容）。"""

    def test_strip_section_num_multiple_and_safe(self):
        # 连剥多重开头序号（这是本次新增能力：单剥一层的老实现留不干净「66 02」这种重号）。
        self.assertEqual(_strip_section_num("66 02 确定第一期试点"), "确定第一期试点", "66 02 两重序号都要剥掉")
        self.assertEqual(_strip_section_num("6.6 确定第一期试点"), "确定第一期试点", "6.6 这种点分层级号也要剥净")
        self.assertEqual(_strip_section_num("01 02 03 收尾"), "收尾", "多重阿拉伯序号连剥到底")
        # 单层序号照旧剥（零回归）。
        self.assertEqual(_strip_section_num("01 背景"), "背景")
        self.assertEqual(_strip_section_num("一、公司简介"), "公司简介")
        self.assertEqual(_strip_section_num("3. 目标"), "目标")
        # 用户 2026-07-13 截图实测：标题「5 万元全案费用构成」被误吃掉开头的 5（数字与中文之间是排版间距空格，
        # 不是序号分隔符）。纯空格分隔的**单个非零填充数字**是真实数量，绝不能当序号剥掉。
        self.assertEqual(_strip_section_num("5 万元全案费用构成"), "5 万元全案费用构成", "「5 万元…」的 5 是真实数量、绝不能剥")
        self.assertEqual(_strip_section_num("3 年规划"), "3 年规划")
        self.assertEqual(_strip_section_num("10 万件目标"), "10 万件目标")
        # 点分小数是真实数量（不带空白），也绝不能被当层级序号剥（顺带修一类同源病）。
        self.assertEqual(_strip_section_num("转化率提升3.5倍"), "转化率提升3.5倍")
        self.assertEqual(_strip_section_num("3.5倍增长"), "3.5倍增长")
        self.assertEqual(_strip_section_num("6.6亿元营收"), "6.6亿元营收")
        # 正文里正常带数字/数字词的标题绝不误伤（红线）。
        for keep in ("2024年展望", "5G应用", "3大痛点", "确定第一期试点", "Q3业绩", "一期试点回顾",
                     "5 万元全案费用构成", "3 年规划", "10 万件目标", "转化率提升3.5倍"):
            self.assertEqual(_strip_section_num(keep), keep, f"{keep!r} 是正常标题、绝不能被当序号剥字")

    def test_content_page_title_strips_serial_number(self):
        # 端到端解析：内容页标题与目录条目都不该带开头序号，而正文要点一字不丢。
        md = "## 66 02 确定第一期试点\n- 甲：这里是甲的说明\n- 乙：这里是乙的说明\n"
        ol = _parse_outline("测试", md)
        pg = ol["pages"][0]
        self.assertEqual(pg["title"], "确定第一期试点", "内容页标题该剥净「66 02」这类自动编号")
        self.assertNotIn("66", pg["title"])
        self.assertNotIn("02", pg["title"])
        self.assertEqual(ol["toc"][0], "确定第一期试点", "目录条目同样不带开头序号")
        joined = " ".join(b["text"] for b in pg["bullets"])
        for kw in ("这里是甲的说明", "这里是乙的说明"):
            self.assertIn(kw, joined, f"真正的正文要点 {kw} 不能因剥编号而丢失（§5d）")

    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx 装配真 .pptx")
    def test_rendered_pptx_title_has_no_serial_number(self):
        # 端到端渲染：产出的 .pptx 里标题不再出现「66 02」开头编号，正文全保留。
        md = "## 66 02 确定第一期试点\n- 甲：这里是甲的说明\n- 乙：这里是乙的说明\n"
        full = "".join(self._slide_xmls(markdown_to_pptx("试点计划", md, with_images=False)))
        self.assertNotIn("66 02 确定第一期试点", full, "标题不该带「66 02」自动编号漏进渲染")
        self.assertNotIn("02 确定第一期试点", full, "连第二重编号也不许残留")
        self.assertIn("确定第一期试点", full, "真正的标题文字该完整保留")
        for kw in ("这里是甲的说明", "这里是乙的说明"):
            self.assertIn(kw, full, f"正文 {kw} 该完整保留")

    def _slide_xmls(self, data):
        import io as _io
        import zipfile as _zip
        out = []
        with _zip.ZipFile(_io.BytesIO(data)) as z:
            for n in sorted(z.namelist()):
                if n.startswith("ppt/slides/slide") and n.endswith(".xml"):
                    out.append(z.read(n).decode("utf-8", "replace"))
        return out


class TestLayoutCatalog(unittest.TestCase):
    """版式目录（PPT 可视化在线编辑用）回归——把「前端逐页可视化选版式」的数据契约钉死。

    在线编辑面板要给用户**逐页看到／改到**每页，并从「完整版式库」里**可视化挑一个**版式重渲成原生 .pptx。
    两个纯函数支撑它：
      · ppt_layout_catalog()：给前端一份**分组版式目录**（自动项 + 卡片/数据/对比/流程/叙述五组），每项含
        id（写回大纲的「版式：<id>」）、name（中文名）、group（分组名）、thumb（示意缩略图种类）。
      · annotate_pages_layout(deck_title, pages)：给每页算出**真实会用的版式 id + 中文名 + 是否结构锁定**
        （带原生表格/图表的页只改文字、不许换版式），与真实渲染**同源**（复用 _decide_layout 唯一真源）。

    钉死的铁律：
      ① 目录里每个可选 id 都是 _decide_layout 真能渲的标准版式 id（在 _LAYOUT_ALIASES 值域内、且 _canon_forced
         能原样往返）——绝不给前端一个"渲不出的假版式"，否则用户选了就崩坏（"好看又看得清"红线）。
      ② thumb 只用有限的示意图词表（前端据此画统一示意缩略图，绝不逐一手绘 40 种）。
      ③ 逐页版式标注与真实渲染同源：数字页判成 stats、带表格页 locked、上游给的「版式：X」形状装得下就采用。
      ④ 目录每次返回独立副本、annotate 不写脏输入——前端随便改，内部表纹丝不动（§5g 从根上不引入共享可变态）。
    """

    # 前端据此画统一示意缩略图的**有限词表**（新增一类缩略图须同步扩这里，防止 catalog 里冒出前端画不出的 thumb）。
    _THUMB_VOCAB = {
        "auto", "cards", "row", "grid", "focus", "bullets", "number",
        "bars", "line", "pie", "radar", "compare", "timeline",
        "funnel", "cycle", "tree",
        # 卡片·要点扩充（用户 2026-07-10「卡片要点分类太少」）：编号/支柱/主次/图标特性四类新示意图
        "steps", "pillars", "spotlight", "iconrows",
    }

    def test_catalog_nonempty_and_shape(self):
        cat = ppt_layout_catalog()
        self.assertTrue(cat, "版式目录不能为空")
        for e in cat:
            for k in ("id", "name", "group", "thumb"):
                self.assertIn(k, e, "每项都要有 %s 字段" % k)
            self.assertTrue(str(e["name"]).strip(), "每个版式都要有中文名")
            self.assertTrue(str(e["group"]).strip(), "每个版式都要归入一个分组")

    def test_catalog_has_single_auto_entry(self):
        autos = [e for e in ppt_layout_catalog() if e["id"] == ""]
        self.assertEqual(len(autos), 1, "恰有一个「自动（按内容智能选）」项，id 为空串")
        self.assertEqual(autos[0]["thumb"], "auto")

    def test_catalog_returns_independent_copy(self):
        a = ppt_layout_catalog()
        b = ppt_layout_catalog()
        a[0]["name"] = "PWNED"
        a.append({"id": "x", "name": "x", "group": "x", "thumb": "x"})
        self.assertNotEqual(b[0]["name"], "PWNED", "改动一次返回值绝不能污染下一次返回")
        self.assertNotEqual(len(a), len(b), "两次返回是独立列表副本")

    def test_every_offered_layout_is_renderable(self):
        vals = set(_LAYOUT_ALIASES.values())
        for e in ppt_layout_catalog():
            lid = e["id"]
            if not lid:
                continue  # 「自动」项：交给 _decide_layout 按内容判，无固定 id
            self.assertIn(lid, vals, "版式 %s 必须是 _decide_layout 真能渲的标准 id" % lid)
            self.assertEqual(_canon_forced(lid), lid,
                             "版式 %s 写回「版式：%s」必须能原样往返（round-trip 自洽）" % (lid, lid))

    def test_thumb_in_vocabulary(self):
        for e in ppt_layout_catalog():
            self.assertIn(e["thumb"], self._THUMB_VOCAB,
                          "缩略图种类 %s 不在前端可画的词表内" % e["thumb"])

    def test_no_duplicate_ids(self):
        ids = [e["id"] for e in ppt_layout_catalog()]
        self.assertEqual(len(ids), len(set(ids)), "版式目录里 id 不重复（含唯一的空串自动项）")

    def test_layout_display_name(self):
        self.assertTrue(str(_layout_display_name("stats")).strip(), "标准版式有中文名")
        # 认不出的 id 回退成 id 本身、绝不抛错（前端老数据/新引擎混用时兜底）
        self.assertEqual(_layout_display_name("__nope__"), "__nope__")

    def test_annotate_numbers_page_resolves_to_stats(self):
        pages = _parse_outline(
            "测试", "## 关键数据\n- 1200万｜年营收\n- 35%｜同比增长\n- 8000万｜累计用户")["pages"]
        out = annotate_pages_layout("测试", pages)
        self.assertEqual(len(out), 1)
        p = out[0]
        self.assertEqual(p.get("layout"), "stats", "清一色数字卡页应判为 stats（与真实渲染同源）")
        self.assertTrue(str(p.get("layout_name") or "").strip(), "逐页要带中文版式名供前端展示")
        self.assertFalse(p.get("locked"), "普通数字页不锁定，可自由换版式")

    def test_annotate_table_page_is_locked(self):
        # 带原生表格的页＝结构锁定（前端只让改文字、不许换版式，换了会丢表）
        pages = [{"title": "季度数据", "bullets": [],
                  "tables": [[["季度", "营收"], ["Q1", "100"], ["Q2", "120"]]]}]
        out = annotate_pages_layout("测试", pages)
        self.assertTrue(out[0].get("locked"), "有原生表格/图表的页必须 locked")

    def test_annotate_respects_fitting_layout_hint(self):
        # 用户在前端挑了「时间线」→ 写回 layout_hint=timeline；形状装得下就采用（与 _decide_layout forced 同源）
        pages = [{"title": "推进安排", "layout_hint": "timeline", "bullets": [
            {"text": "第一步：立项", "level": 0},
            {"text": "第二步：开发", "level": 0},
            {"text": "第三步：上线", "level": 0},
        ]}]
        out = annotate_pages_layout("测试", pages)
        self.assertIn(out[0].get("layout"), ("timeline", "timeline_h"),
                      "上游给的「版式：时间线」形状装得下时应被采用")

    def test_annotate_does_not_mutate_input(self):
        src = [{"title": "关键数据", "bullets": [
            {"text": "1200万｜营收", "level": 0, "stat": ("1200万", "营收")},
            {"text": "35%｜增长", "level": 0, "stat": ("35%", "增长")},
        ]}]
        annotate_pages_layout("测试", src)
        self.assertNotIn("layout", src[0], "annotate 绝不写脏原始 pages（返回的是加注副本）")

    def test_annotate_never_crashes_on_thin_pages(self):
        out = annotate_pages_layout("测试", [{"title": "x"}, {"title": "y", "bullets": []}])
        self.assertEqual(len(out), 2, "逐页都在、绝不吞页")
        for p in out:
            for k in ("layout", "layout_name", "locked"):
                self.assertIn(k, p, "每页都要带 %s（内容再稀薄也要有兜底标注）" % k)


class TestCreateEditLayoutParity(unittest.TestCase):
    """制作 PPT ↔ PPT 在线编辑「版式必须双向对齐」（用户 2026-07-10 明令）。

    用户原话：制作 PPT 时内置的很多版式，在线编辑里都要能挑到；在线编辑能换到的版式，制作时也要
    内置、真用得起来。拆成两条可验证铁律：
      ① **制作能生成/能强制的每个版式 → 都出现在在线编辑目录**：否则用户做出来的某种版式在编辑器里
         根本换不到、也认不出（direction a）。判据＝ _LAYOUT_ALIASES 的每个目标 id（模型/用户能点到的
         全部版式），经显示归一（换向/横竖变体 timeline_h→timeline、cards_left→cards_right）后都在
         ppt_layout_catalog() 里。
      ② **在线编辑能切换的每个版式 → 制作时的模型指引都「教过、点得出来」**：否则编辑器给了 40+ 种、
         模型做 PPT 时却只会用其中一部分（direction b）。模型靠在页标题下写『版式：X』主动点版式，X 须能被
         _canon_forced 认出——所以逐个可切换版式，检查它的某个中文/英文别名是否真出现在模型可见的
         TOOL_GUIDE 文案里（只有出现了，模型才可能把它抄进『版式：X』去点）。
    两条一起，把「制作与在线编辑版式对齐」钉成不可悄悄漂移的契约：日后往编辑目录加一个版式却忘了教模型、
    或加一个模型会点的版式却忘了放进编辑目录，都会当场变红。"""

    # 竖排卡片＝默认兜底版式（不点、自动就是它）；单点聚焦＝单条时自动放大成大卡；正文＋数字卡＝正文夹数字卡时
    # 自动成——这三种**内容形状到了就自动走**，模型无需在文案里「主动点」，故不纳入 direction b 的「必须教」清单
    # （它们仍在编辑目录里可供用户手动切换，direction a 照样覆盖）。
    _AUTO_REACHED = {"cards_right", "focus", "composite"}

    def test_every_creatable_layout_is_offered_for_editing(self):
        # direction a：每个能生成/能强制的版式都在在线编辑目录（换向/横竖变体按显示归一后再比）。
        from owlagent_engine.pptxgen import _LAYOUT_CANON_DISPLAY
        catalog_ids = {e["id"] for e in ppt_layout_catalog() if e["id"]}
        missing = []
        for canon_id in set(_LAYOUT_ALIASES.values()):
            shown = _LAYOUT_CANON_DISPLAY.get(canon_id, canon_id)
            if shown not in catalog_ids:
                missing.append(canon_id)
        self.assertEqual(sorted(missing), [],
                         "these creatable/forceable layouts are NOT offered for online editing: %s" % sorted(missing))

    def test_creation_prompt_teaches_every_switchable_layout(self):
        # direction b：在线编辑能切到的每个版式，制作提示里都要有它的某个别名（模型才点得出来）。
        from owlagent_engine.prompt import TOOL_GUIDE
        alias_by_id = {}
        for k, v in _LAYOUT_ALIASES.items():
            alias_by_id.setdefault(v, set()).add(k)
        not_taught = []
        for e in ppt_layout_catalog():
            lid = e["id"]
            if not lid or lid in self._AUTO_REACHED:
                continue
            names = alias_by_id.get(lid, set()) | {e["name"]}
            if not any(nm in TOOL_GUIDE for nm in names):
                not_taught.append(lid)
        self.assertEqual(sorted(not_taught), [],
                         "these switchable layouts are NOT taught to the model in the creation prompt: %s" % sorted(not_taught))

    def test_creation_prompt_teaches_every_switchable_style(self):
        # direction b「格式/风格」版：在线编辑「风格」下拉能选的每个命名主题（ppt_style_catalog，全部内置主题），
        #   制作提示里都要**报出这个主题名**——模型才可能主动写 `style="<主题名>"` 去精确点用（_pick_theme 按名
        #   精确命中该主题）。否则编辑器给了十几套专业主题、模型做 PPT 时却一个都不会主动选，只能千篇一律走默认。
        #   这条把「制作与在线编辑**格式**也双向对齐」钉死：日后往编辑主题库加一套却忘了教模型，就会当场变红。
        from owlagent_engine.pptxgen import ppt_style_catalog
        from owlagent_engine.prompt import TOOL_GUIDE
        not_taught = [th["name"] for th in ppt_style_catalog() if th["name"] not in TOOL_GUIDE]
        self.assertEqual(not_taught, [],
                         "these switchable named themes are NOT taught to the model in the creation prompt: %s" % not_taught)


class TestDeckLayoutVariety(unittest.TestCase):
    """整套 PPT **自动避免版式雷同**（用户 2026-07-10「继续优化制作PPT功能和PPT·在线编辑功能」）。

    痛点：公司介绍 / 工作汇报里，多张内容页常是「3~5 条短要点」这种**没有专属结构**的通用页，逐页各自
    按内容判版式时会**全撞成同一种**（清一色横排卡 row），连着翻像复读机、不像专业路演稿。
    治法：渲染前做一遍 deck 级「错开」——只对**通用回落页**，相邻两页若版式雷同就把后一页换成「装得下
    同款内容」的另一种**中性**版式（经典的宫格 / 横排 / 图标行 / 编号卡 / 竖卡，外加同样中性的卡片皮肤
    色带卡 / 便签卡 / 描边卡 / 侧栏清单 / 双列清单，让整套 PPT 自动用上更多好看卡片、连着翻不复读）。
    铁律见 _diversify_generic_layouts。

    钉死的铁律：
      ① 相邻通用页**绝不再同版式**（有可换的就换）——直接消灭雷同。
      ② 只碰通用页：**显式点了版式**的、**按内容判出专属版式**（数字卡 / 团队 / 时间线 / 漏斗 / 雷达…）的一律不动。
      ③ 换上去的版式必须**装得下本页内容**（过 _decide_layout 的 _fits 闸），绝不渲染畸形版式。
      ④ **确定性**：同一份大纲每次错开结果完全一致（纯函数、不掷骰子）。
      ⑤ annotate_pages_layout（面板「当前版式」）与真实渲染**同源**——错开后两者一致（编辑器显示＝真渲结果）。
    """

    @staticmethod
    def _mono_deck_md():
        # 6 张「3 条短要点」的通用公司介绍页：每页都会被自然判成 row（横排卡），连着翻全一样。
        secs = [
            ("公司概况", ["稳健经营多年", "深耕主营业务", "服务遍及全国"]),
            ("核心优势", ["技术自主可控", "成本管控到位", "交付快人一步"]),
            ("产品体系", ["硬件扎实可靠", "软件持续迭代", "生态开放共赢"]),
            ("服务范围", ["售前贴心咨询", "售中专业实施", "售后长期陪伴"]),
            ("企业文化", ["以客户为中心", "以奋斗者为本", "长期坚持诚信"]),
            ("未来展望", ["扎根国内市场", "稳步走向海外", "共创美好明天"]),
        ]
        body = "# 某某公司介绍\n"
        for t, pts in secs:
            body += "## %s\n" % t + "".join("- %s\n" % p for p in pts)
        return body

    def test_premise_generic_deck_would_be_monotonous(self):
        # 前提自证：不做错开的话，这份通用大纲**每页自然版式全一样**（痛点确实存在，否则没有'雷同'可消）。
        pages = _parse_outline("某某公司介绍", self._mono_deck_md())["pages"]
        nat = [_decide_layout(p.get("title", ""), p.get("bullets") or [],
                              forced=p.get("layout_hint"))[0] for p in pages]
        self.assertGreaterEqual(len(pages), 5, "这份大纲应有 ≥5 张通用内容页")
        self.assertEqual(len(set(nat)), 1,
                         "前提：每页自然版式本会全撞成一种（实得 %s），这才有'雷同'可消" % set(nat))

    def test_monotonous_generic_deck_is_diversified(self):
        # 【核心·本次要转绿的】错开后**相邻页版式绝不再相同**、整套出现多种版式（annotate 与真实渲染同源）。
        pages = _parse_outline("某某公司介绍", self._mono_deck_md())["pages"]
        lays = [p["layout"] for p in annotate_pages_layout("某某公司介绍", pages)]
        for i in range(1, len(lays)):
            self.assertNotEqual(lays[i], lays[i - 1],
                                "相邻通用页版式不该雷同：第 %d、%d 页都是 %s" % (i, i + 1, lays[i]))
        self.assertGreaterEqual(len(set(lays)), 3, "错开后整套应出现 ≥3 种版式、不再千篇一律")

    def test_diversified_layouts_all_fit_their_page(self):
        # 安全闸：错开选用的每个版式都必须「装得下本页内容」——forced 回喂 _decide_layout 原样吐回＝过了 _fits。
        from owlagent_engine.pptxgen import _LAYOUT_CANON_DISPLAY
        pages = _parse_outline("某某公司介绍", self._mono_deck_md())["pages"]
        for src, ann in zip(pages, annotate_pages_layout("某某公司介绍", pages)):
            lid = ann["layout"]
            got = _decide_layout(src.get("title", ""), src.get("bullets") or [], forced=lid)[0]
            got = _LAYOUT_CANON_DISPLAY.get(got, got)
            self.assertEqual(got, lid, "错开选用的版式 %s 必须装得下本页内容（过 _fits 闸、绝不畸形）" % lid)

    def test_diversification_is_deterministic(self):
        # 确定性：同一份大纲两次错开结果必须完全一致（纯函数、不掷骰子）。
        md = self._mono_deck_md()
        a = [p["layout"] for p in annotate_pages_layout("x", _parse_outline("x", md)["pages"])]
        b = [p["layout"] for p in annotate_pages_layout("x", _parse_outline("x", md)["pages"])]
        self.assertEqual(a, b, "同一份大纲错开结果必须完全一致")

    def test_explicit_layout_hint_pages_are_never_touched(self):
        # 零回归①：每页都**显式点了**版式（宫格）→ 即便相邻雷同也绝不插手，全是用户点的那个（尊重显式意图）。
        md = ("# 某某公司\n"
              "## 第一部分\n版式：宫格\n- 甲要点\n- 乙要点\n- 丙要点\n- 丁要点\n"
              "## 第二部分\n版式：宫格\n- 戊要点\n- 己要点\n- 庚要点\n- 辛要点\n"
              "## 第三部分\n版式：宫格\n- 壬要点\n- 癸要点\n- 子要点\n- 丑要点\n")
        pages = _parse_outline("某某公司", md)["pages"]
        self.assertTrue(all(p.get("layout_hint") == "grid" for p in pages), "三页都应挂 layout_hint=grid")
        lays = [p["layout"] for p in annotate_pages_layout("某某公司", pages)]
        self.assertEqual(lays, ["grid", "grid", "grid"],
                         "显式点了版式的页绝不被错开——用户点啥就是啥，即便相邻雷同")

    def test_content_driven_pages_are_never_diversified(self):
        # 零回归②：数字卡 / 时间线等**专属版式页绝不被错开**；孤立的单张通用页也不折腾（无相邻雷同可消）。
        md = ("# 混排\n"
              "## 关键数据\n- 1200万｜年营收\n- 35%｜同比增长\n- 8000万｜累计用户\n"   # → stats（数字卡）
              "## 三步走\n- 稳住基本盘\n- 做深高毛利\n- 拓展新区域\n"                    # 标题含「步走」→ timeline
              "## 核心优势\n- 稳健经营多年\n- 团队协作专业\n- 客户口碑至上\n")            # → row（唯一通用页）
        pages = _parse_outline("混排", md)["pages"]
        lays = [p["layout"] for p in annotate_pages_layout("混排", pages)]
        self.assertEqual(lays[0], "stats", "数字卡页不该被错开")
        self.assertEqual(lays[1], "timeline", "时间线页不该被错开")
        self.assertEqual(lays[2], "row", "孤立通用页无相邻雷同、应保持自然 row")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_monotonous_deck_renders_end_to_end_without_loss(self):
        # 真渲端到端（7e 亲跑）：错开后的整套仍能装配成真 .pptx、逐条要点文字一字不丢（§5d 绝不丢产出）。
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        data = markdown_to_pptx("某某公司介绍", self._mono_deck_md(), with_images=False)
        self.assertTrue(data and len(data) > 2000, "应装配出真 .pptx 字节")
        mani = layout_from_pptx_bytes(data)
        alltext = "".join(
            r.get("t") or ""
            for pg in mani.get("pages", [])
            for it in pg.get("shapes", [])
            for para in it.get("paras", [])
            for r in para.get("runs", []))
        for kw in ("稳健经营多年", "技术自主可控", "生态开放共赢", "售后长期陪伴", "以奋斗者为本", "共创美好明天"):
            self.assertIn(kw, alltext, "每页要点文字都要落进成品、绝不因错开丢内容：%s" % kw)

    # 新增中性卡片皮肤（用户「继续优化」）：这批卡片版式没有内容关键词、不走「版式：X」也该在制作长 PPT 时
    # 自动被 deck 级错开轮上来，让整套连着翻更好看。绶带卡/主张卡/锯齿卡等「挑内容结构」的皮肤刻意不入池。
    _NEW_CARD_SKINS = ("accentcards", "notecards", "framecards", "sidebar", "duolist")

    @staticmethod
    def _long_mono_deck_md(n=10):
        # n 张「3 条短要点」的通用页：每页自然版式都是 row，连着 n 页全撞成一种（放大版的复读机痛点）。
        secs = [
            ("公司概况", ["稳健经营多年", "深耕主营业务", "服务遍及全国"]),
            ("核心优势", ["技术自主可控", "成本管控到位", "交付快人一步"]),
            ("产品体系", ["硬件扎实可靠", "软件持续迭代", "生态开放共赢"]),
            ("服务范围", ["售前贴心咨询", "售中专业实施", "售后长期陪伴"]),
            ("企业文化", ["以客户为中心", "以奋斗者为本", "长期坚持诚信"]),
            ("团队风貌", ["专业各司其职", "协作默契顺畅", "斗志始终昂扬"]),
            ("质量管控", ["源头严选用料", "过程逐检把关", "成品全检出厂"]),
            ("客户口碑", ["复购稳步攀升", "推荐主动传播", "投诉持续走低"]),
            ("社会责任", ["绿色低碳生产", "带动就业增收", "回馈桑梓乡里"]),
            ("未来展望", ["扎根国内市场", "稳步走向海外", "共创美好明天"]),
        ]
        body = "# 某某公司长篇介绍\n"
        for t, pts in secs[:max(2, n)]:
            body += "## %s\n" % t + "".join("- %s\n" % p for p in pts)
        return body

    def test_new_card_skins_auto_appear_in_long_generic_deck(self):
        # 【本次要转绿的·卡片自动用上】一份连着十来页的通用大纲，错开后**至少用上一种新的中性卡片皮肤**
        # （色带卡/便签卡/描边卡/侧栏清单/双列清单），证明「新卡片版式在制作 PPT 时会被自动轮上来」、非只能手点。
        pages = _parse_outline("某某公司长篇介绍", self._long_mono_deck_md(10))["pages"]
        lays = [p["layout"] for p in annotate_pages_layout("某某公司长篇介绍", pages)]
        for i in range(1, len(lays)):        # 老铁律不破：相邻两页仍绝不雷同
            self.assertNotEqual(lays[i], lays[i - 1],
                                "相邻通用页版式不该雷同：第 %d、%d 页都是 %s" % (i, i + 1, lays[i]))
        used_cards = sorted(set(lays) & set(self._NEW_CARD_SKINS))
        self.assertTrue(used_cards,
                        "长通用大纲错开后应自动用上新的卡片皮肤（实得版式序列 %s，未见任何新卡片）" % lays)

    def test_no_layout_repeats_within_recent_window_in_long_deck(self):
        # 【本次要转绿的·连着翻更有层次】错开不止「相邻不雷同」，还避开**最近 _VARIETY_RECENT_WINDOW 页**——
        # 长通用大纲里同一种版式不再「隔一页又冒出来」（老毛病：横排卡每隔一页重现一次）。
        from owlagent_engine.pptxgen import _VARIETY_RECENT_WINDOW as W
        pages = _parse_outline("某某公司长篇介绍", self._long_mono_deck_md(10))["pages"]
        lays = [p["layout"] for p in annotate_pages_layout("某某公司长篇介绍", pages)]
        for i in range(len(lays)):
            recent = lays[max(0, i - W):i]
            self.assertNotIn(lays[i], recent,
                             "第 %d 页版式 %s 在最近 %d 页里又重复了（应连着翻 %d 页都不重样）：%s"
                             % (i + 1, lays[i], W, W + 1, lays))

    def test_variety_pool_card_skins_are_neutral_and_fit_gated(self):
        # 零回归护栏：池里新增的卡片皮肤都必须是「装得下就原样吐回」的中性标准版式——把每种当 forced 回喂
        # 唯一真源 _decide_layout，纯要点页(3 条短)都得原样采纳，绝不是「选了就崩坏/挑结构」的假中性。
        from owlagent_engine.pptxgen import _VARIETY_POOL, _LAYOUT_CANON_DISPLAY
        for skin in self._NEW_CARD_SKINS:
            self.assertIn(skin, _VARIETY_POOL, "新卡片皮肤 %s 应已进中性版式池" % skin)
        pts = [{"text": "要点甲说明", "level": 0}, {"text": "要点乙说明", "level": 0},
               {"text": "要点丙说明", "level": 0}, {"text": "要点丁说明", "level": 0}]
        for skin in self._NEW_CARD_SKINS:
            got = _decide_layout("本页要点", pts, forced=skin)[0]
            got = _LAYOUT_CANON_DISPLAY.get(got, got)
            self.assertEqual(got, skin, "中性卡片皮肤 %s 对纯要点页必须装得下、原样采纳（过 _fits 闸）" % skin)

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_long_deck_with_card_skins_renders_end_to_end_without_loss(self):
        # 真渲端到端（7e 亲跑）：用上新卡片皮肤的长大纲仍能装配成真 .pptx、逐条要点一字不丢（§5d 绝不丢产出）。
        from owlagent_engine.pptlayout import layout_from_pptx_bytes
        data = markdown_to_pptx("某某公司长篇介绍", self._long_mono_deck_md(10), with_images=False)
        self.assertTrue(data and len(data) > 2000, "应装配出真 .pptx 字节")
        mani = layout_from_pptx_bytes(data)
        alltext = "".join(
            r.get("t") or ""
            for pg in mani.get("pages", [])
            for it in pg.get("shapes", [])
            for para in it.get("paras", [])
            for r in para.get("runs", []))
        for kw in ("深耕主营业务", "斗志始终昂扬", "成品全检出厂", "推荐主动传播", "回馈桑梓乡里", "共创美好明天"):
            self.assertIn(kw, alltext, "长大纲每页要点都要落进成品、绝不因用上新卡片而丢内容：%s" % kw)


class TestCardLayouts(unittest.TestCase):
    """卡片·要点版式扩充（用户 2026-07-10「不论制作还是编辑 PPT 都增加更多卡片要点分类，现在太少了」）。

    在既有 6 种「卡片·要点」（竖排卡片 / 横排卡片 / 卡片宫格 / 单点聚焦 / 勾选清单 / 正文＋数字卡）之外，
    新增 4 种**轮廓各异、绝不雷同**的要点版式，两条路都能用上（制作＝大模型写「版式：X」/ 编辑＝面板可视化挑）：
      · numbers  编号要点  —— 大号鎏金序号（01 02 03…）领衔的编号卡阵（"逐条编号/依次列举"）。
      · pillars  支柱要点  —— 2~4 根带鎏金顶帽的立柱，讲"几大支柱/四梁八柱"。
      · spotlight 主次聚焦 —— 左一张主角大卡 + 右侧若干配角小卡（"重中之重/一主多次"）。
      · iconrows 图标特性 —— 整行"方形图标 + 标题 + 说明"的特性清单（"功能特性/六大特性"）。

    钉死的铁律（与既有版式同口径）：
      ① 四个 id 都进「卡片·要点」目录组，且是 _decide_layout 真能渲的标准 id（在 _LAYOUT_ALIASES 值域内、
         _canon_forced 原样往返）——绝不给前端一个"选了就崩坏/渲不出"的假版式（"好看又看得清"红线）。
      ② 中文名 / 常见别名都能被 _canon_forced 归一到标准 id（大模型主动点版式、面板写回都认）。
      ③ forced 强制**只在形状装得下时**采用；装不下（如"支柱要点"塞 6 段）回落自动判定，绝不硬渲崩坏版式。
      ④ 真渲成原生 .pptx：每条要点文字都落进页、能重新打开、绝不混进表格(<a:tbl)。
      ⑤ 标题含"编号要点/三大支柱/重中之重/六大特性"等**独特意图词**时自动触发，且**零回归**
         （不含这些词的普通要点页照旧走竖卡/宫格/横排，绝不被这四种误抢）。
    """

    _NEW = (
        ("numbers", "编号要点", "steps"),
        ("pillars", "支柱要点", "pillars"),
        ("spotlight", "主次聚焦", "spotlight"),
        ("iconrows", "图标特性", "iconrows"),
    )

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    def test_new_card_layouts_in_catalog_group(self):
        cat = {e["id"]: e for e in ppt_layout_catalog()}
        for lid, name, thumb in self._NEW:
            self.assertIn(lid, cat, "新版式 %s 必须进版式目录（编辑面板可挑）" % lid)
            e = cat[lid]
            self.assertEqual(e["group"], "卡片·要点", "%s 应归入「卡片·要点」组" % lid)
            self.assertEqual(e["name"], name, "%s 中文名应为 %s" % (lid, name))
            self.assertEqual(e["thumb"], thumb, "%s 缩略图种类应为 %s" % (lid, thumb))

    def test_new_card_ids_roundtrip(self):
        vals = set(_LAYOUT_ALIASES.values())
        for lid, _name, _thumb in self._NEW:
            self.assertIn(lid, vals, "%s 必须是 _decide_layout 真能渲的标准 id" % lid)
            self.assertEqual(_canon_forced(lid), lid,
                             "版式 %s 写回「版式：%s」必须能原样往返" % (lid, lid))

    def test_new_card_aliases_resolve(self):
        # 中文名 + 若干常见别名都归一到标准 id（大模型/面板写「版式：X」都认）
        cases = {
            "numbers": ["编号要点", "编号卡", "序号要点", "编号列表"],
            "pillars": ["支柱要点", "支柱", "三大支柱", "四大支柱"],
            "spotlight": ["主次聚焦", "主次", "重点聚焦", "一主多次"],
            "iconrows": ["图标特性", "图标要点", "特性要点", "特性列表"],
        }
        for lid, words in cases.items():
            for w in words:
                self.assertEqual(_canon_forced(w), lid, "别名『%s』应归一到 %s" % (w, lid))

    def test_new_card_layouts_forced_apply_and_fallback(self):
        # forced 装得下 → 采用；段数超出该版式容量 → 回落自动判定（绝不硬渲崩坏版式）
        pts4 = [{"text": "要点一：稳扎稳打"}, {"text": "要点二：步步为营"},
                {"text": "要点三：持续迭代"}, {"text": "要点四：闭环复盘"}]
        self.assertEqual(_decide_layout("随便标题", pts4, forced="编号要点")[0], "numbers",
                         "forced=编号要点 且 4 段 → 采用")
        self.assertEqual(_decide_layout("随便标题", pts4, forced="支柱要点")[0], "pillars",
                         "forced=支柱要点 且 4 段 → 采用")
        self.assertEqual(_decide_layout("随便标题", pts4, forced="图标特性")[0], "iconrows",
                         "forced=图标特性 且 4 段 → 采用")
        # 支柱最多 4 根：6 段硬塞装不下 → 回落，绝不还是 pillars
        pts6 = pts4 + [{"text": "要点五：控本增效"}, {"text": "要点六：稳健增长"}]
        self.assertNotEqual(_decide_layout("随便标题", pts6, forced="支柱要点")[0], "pillars",
                            "forced=支柱要点 但 6 段 → 形状装不下、回落，绝不硬塞第五第六根")
        # 主次聚焦要 3~5 段：2 段装不下 → 回落
        pts2 = [{"text": "要点一：主线"}, {"text": "要点二：辅线"}]
        self.assertNotEqual(_decide_layout("随便标题", pts2, forced="主次聚焦")[0], "spotlight",
                            "forced=主次聚焦 但仅 2 段 → 回落，主次结构立不住")

    def test_new_card_auto_triggers(self):
        # 标题含独特意图词 → 自动触发对应版式
        num_pts = [{"text": "第一：明确目标"}, {"text": "第二：拆解任务"}, {"text": "第三：复盘迭代"}]
        self.assertEqual(_decide_layout("项目推进·编号要点", num_pts)[0], "numbers",
                         "标题含『编号要点』→ 自动走编号卡阵")
        pil_pts = [{"text": "技术：自研内核"}, {"text": "产品：极致体验"}, {"text": "服务：贴身陪跑"}]
        self.assertEqual(_decide_layout("我们的三大支柱", pil_pts)[0], "pillars",
                         "标题含『三大支柱』→ 自动走支柱立柱")
        spo_pts = [{"text": "核心：现金流为王"}, {"text": "其次：控制成本"},
                   {"text": "再次：稳健扩张"}, {"text": "最后：团队建设"}]
        self.assertEqual(_decide_layout("经营的重中之重", spo_pts)[0], "spotlight",
                         "标题含『重中之重』→ 自动走主次聚焦")
        ico_pts = [{"text": "极速：秒级响应"}, {"text": "安全：端到端加密"},
                   {"text": "开放：全接口开放"}, {"text": "智能：AI 全程辅助"},
                   {"text": "稳定：99.99% 可用"}, {"text": "省心：一键部署"}]
        self.assertEqual(_decide_layout("产品六大特性", ico_pts)[0], "iconrows",
                         "标题含『六大特性』→ 自动走图标特性行")

    def test_new_card_layouts_zero_regression(self):
        # 零回归：不含这些独特意图词的普通要点页，绝不被四种新版式误抢（照旧走竖卡/宫格/横排等）
        plain3 = [{"text": "专注智能制造"}, {"text": "服务全国客户"}, {"text": "技术持续领先"}]
        self.assertNotIn(_decide_layout("公司优势", plain3)[0],
                         ("numbers", "pillars", "spotlight", "iconrows"),
                         "普通要点页绝不被新卡片版式误抢")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_new_card_layouts_render_real_pptx(self):
        # 逐个走「版式：<中文名>」强制路，真渲成原生 .pptx：文字落进页、能重开、不混表格
        import io as _io

        from pptx import Presentation

        specs = {
            "numbers": ("编号要点", "## 推进四步\n版式：编号要点\n- 立项：明确目标与边界\n- 开发：小步快跑\n- 联调：真机验证\n- 上线：灰度放量\n"),
            "pillars": ("支柱要点", "## 三大支柱\n版式：支柱要点\n- 技术：自研内核\n- 产品：极致体验\n- 服务：贴身陪跑\n"),
            "spotlight": ("主次聚焦", "## 经营要务\n版式：主次聚焦\n- 现金流为王\n- 控制成本\n- 稳健扩张\n- 团队建设\n"),
            "iconrows": ("图标特性", "## 产品特性\n版式：图标特性\n- 极速：秒级响应\n- 安全：端到端加密\n- 开放：全接口开放\n- 智能：AI 全程辅助\n"),
        }
        for lid, (name, md) in specs.items():
            pages = _parse_outline("交付物", md)["pages"]
            self.assertTrue(pages, "%s 大纲应解析出至少一页" % lid)
            pg = pages[-1]
            got = _decide_layout(pg.get("title", ""), pg.get("bullets", []),
                                 forced=pg.get("layout_hint"))[0]
            self.assertEqual(got, lid, "「版式：%s」应解析并判成 %s（实际 %s）" % (name, lid, got))
            data = markdown_to_pptx("交付物", md, with_images=False)
            Presentation(_io.BytesIO(data))  # 能重开＝文件没坏
            xml = self._slide_xml(data)
            self.assertNotIn("<a:tbl", xml, "%s 卡片页不该混进表格" % lid)
            # 每条要点的说明文字都要落进页
            for b in pg.get("bullets", []):
                frag = (b.get("text", "").split("：")[-1] or "").strip()[:4]
                if frag:
                    self.assertIn(frag, xml, "%s 页应包含要点文字『%s』" % (lid, frag))

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_numbers_shows_two_digit_ordinals(self):
        # 编号要点的**招牌特征**＝两位数序号 01/02/03…（与其它卡片版式区分开）
        md = "## 落地四步\n版式：编号要点\n- 立项\n- 开发\n- 联调\n- 上线\n"
        xml = self._slide_xml(markdown_to_pptx("交付物", md, with_images=False))
        for od in ("01", "02", "03", "04"):
            self.assertIn(od, xml, "编号要点应出现两位数序号 %s" % od)


class TestCardLayoutsExtra(unittest.TestCase):
    """卡片·要点再扩充 10 种（用户 2026-07-11「卡片·要点再加 10 种」）——在既有卡片版式之外再加 10 种轮廓各异
    的要点版式，全走**强制路**（模型写「版式：X」/ 面板可视化挑），不掺进自动判定链（零回归）：
      特性图卡 / 图文交错 / 色带卡片 / 侧栏要点 / 绶带卡片 / 便签卡 / 双列清单 / 图标横条 / 边框卡 / 主张要点。
    钉死同口径铁律：①都进「卡片·要点」目录组、是 _canon_forced 原样往返的真 id；②中文名/别名都归一到标准 id；
    ③forced 只在形状(段数)装得下时采用、装不下回落，绝不硬渲；④真渲成原生 .pptx、要点文字都落进页、不混表格；
    ⑤**只经强制路可达**——不含独特意图词的普通页绝不被这 10 种误抢（都不在自动判定链里）。"""

    _NEW = (
        ("featurecards", "特性图卡", "iconrows"),
        ("zigzag", "图文交错", "row"),
        ("accentcards", "色带卡片", "cards"),
        ("sidebar", "侧栏要点", "bullets"),
        ("ribboncards", "绶带卡片", "cards"),
        ("notecards", "便签卡", "grid"),
        ("duolist", "双列清单", "bullets"),
        ("iconband", "图标横条", "iconrows"),
        ("framecards", "边框卡", "cards"),
        ("statement", "主张要点", "focus"),
    )

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    def test_extra_card_layouts_in_catalog_group(self):
        cat = {e["id"]: e for e in ppt_layout_catalog()}
        for lid, name, thumb in self._NEW:
            self.assertIn(lid, cat, "新版式 %s 必须进版式目录（编辑面板可挑）" % lid)
            e = cat[lid]
            self.assertEqual(e["group"], "卡片·要点", "%s 应归入「卡片·要点」组" % lid)
            self.assertEqual(e["name"], name, "%s 中文名应为 %s" % (lid, name))
            self.assertEqual(e["thumb"], thumb, "%s 缩略图种类应为 %s" % (lid, thumb))

    def test_extra_card_ids_roundtrip(self):
        vals = set(_LAYOUT_ALIASES.values())
        for lid, _name, _thumb in self._NEW:
            self.assertIn(lid, vals, "%s 必须是 _decide_layout 真能渲的标准 id" % lid)
            self.assertEqual(_canon_forced(lid), lid,
                             "版式 %s 写回「版式：%s」必须能原样往返" % (lid, lid))

    def test_extra_card_aliases_resolve(self):
        cases = {
            "featurecards": ["特性图卡", "特性卡", "亮点卡", "图标卡墙"],
            "zigzag": ["图文交错", "左右交错", "交错图文", "图文流"],
            "accentcards": ["色带卡片", "色带卡", "边条卡", "彩条卡"],
            "sidebar": ["侧栏要点", "侧栏", "边栏要点", "边栏"],
            "ribboncards": ["绶带卡片", "绶带卡", "横幅卡", "标题带卡"],
            "notecards": ["便签卡", "便利贴", "贴纸卡", "标签卡"],
            "duolist": ["双列清单", "双栏清单", "两列清单", "两列要点"],
            "iconband": ["图标横条", "图标带", "图标条", "图标通栏"],
            "framecards": ["边框卡", "描边卡", "线框卡", "极简卡"],
            "statement": ["主张要点", "主张卡", "观点主张", "立论卡"],
        }
        for lid, words in cases.items():
            for w in words:
                self.assertEqual(_canon_forced(w), lid, "别名『%s』应归一到 %s" % (w, lid))

    def test_extra_card_layouts_forced_apply_and_fallback(self):
        pts4 = [{"text": "要点一：稳扎稳打"}, {"text": "要点二：步步为营"},
                {"text": "要点三：持续迭代"}, {"text": "要点四：闭环复盘"}]
        # 4 段落在各版式容量内 → 强制采用
        for name in ("特性图卡", "图文交错", "色带卡片", "侧栏要点", "绶带卡片",
                     "便签卡", "双列清单", "图标横条", "边框卡", "主张要点"):
            got = _decide_layout("随便标题", pts4, forced=name)[0]
            self.assertEqual(got, _canon_forced(name),
                             "forced=%s 且 4 段应采用（实际 %s）" % (name, got))
        # 段数超/欠容量：可扩行类（终裁探针实测不丢字）照用生效；槽位丢字类仍回落
        pts2 = [{"text": "要点一：主线"}, {"text": "要点二：辅线"}]
        self.assertEqual(_decide_layout("随便标题", pts2, forced="双列清单")[0], "duolist",
                         "双列清单＝可扩行类（终裁探针实测超容量不丢字）：2 段欠容量也照用生效（2026-08-31 终裁口径）")
        self.assertNotEqual(_decide_layout("随便标题", pts2, forced="图标横条")[0], "iconband",
                            "图标横条＝槽位丢字类（终裁探针实测 n=8 丢内容）：2 段欠容量仍回落")
        pts8 = pts4 + [{"text": "要点五：控本增效"}, {"text": "要点六：稳健增长"},
                       {"text": "要点七：品质为先"}, {"text": "要点八：以人为本"}]
        self.assertEqual(_decide_layout("随便标题", pts8, forced="特性图卡")[0], "featurecards",
                         "特性图卡＝可扩行类（终裁探针实测 n=8 不丢字）：8 段超容量也照用生效")
        self.assertEqual(_decide_layout("随便标题", pts8, forced="侧栏要点")[0], "sidebar",
                         "侧栏要点＝可扩行类（终裁探针实测 n=9 不丢字）：8 段超容量也照用生效")

    def test_extra_card_layouts_only_via_forced(self):
        # 零回归：这 10 种都**只经强制路**可达——不含意图词的普通要点页绝不被它们误抢（不在自动判定链里）
        ids = {lid for lid, _n, _t in self._NEW}
        for pts in (
            [{"text": "专注智能制造"}, {"text": "服务全国客户"}, {"text": "技术持续领先"}],
            [{"text": "第一：明确目标"}, {"text": "第二：拆解任务"}, {"text": "第三：复盘迭代"}, {"text": "第四：迭代优化"}],
        ):
            got = _decide_layout("公司优势", pts)[0]
            self.assertNotIn(got, ids, "普通页绝不被再扩充的卡片版式自动抢走（实际 %s）" % got)

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_extra_card_layouts_render_real_pptx(self):
        import io as _io

        from pptx import Presentation

        specs = {
            "featurecards": ("特性图卡", "## 三大亮点\n版式：特性图卡\n- 极速：秒级响应\n- 安全：全程加密\n- 智能：AI 辅助\n"),
            "zigzag": ("图文交错", "## 图文交错\n版式：图文交错\n- 起步：轻装上阵\n- 成长：稳步扩张\n- 成熟：体系闭环\n"),
            "accentcards": ("色带卡片", "## 三条主线\n版式：色带卡片\n- 战略：聚焦主业\n- 运营：降本增效\n- 组织：激发活力\n"),
            "sidebar": ("侧栏要点", "## 四项要点\n版式：侧栏要点\n- 明确目标\n- 拆解任务\n- 分工协作\n- 复盘迭代\n"),
            "ribboncards": ("绶带卡片", "## 三大荣誉\n版式：绶带卡片\n- 冠军：年度销冠\n- 认证：权威认证\n- 口碑：客户力荐\n"),
            "notecards": ("便签卡", "## 四条备忘\n版式：便签卡\n- 准备：物料到位\n- 执行：按表推进\n- 检查：逐项核对\n- 收尾：归档复盘\n"),
            "duolist": ("双列清单", "## 六项清单\n版式：双列清单\n- 需求评审\n- 方案设计\n- 编码实现\n- 联调测试\n- 灰度上线\n- 监控复盘\n"),
            "iconband": ("图标横条", "## 四大能力\n版式：图标横条\n- 极速\n- 安全\n- 开放\n- 智能\n"),
            "framecards": ("边框卡", "## 三个原则\n版式：边框卡\n- 简洁：少即是多\n- 一致：全局统一\n- 克制：留白呼吸\n"),
            "statement": ("主张要点", "## 我们的主张\n版式：主张要点\n- 长期主义才是护城河\n- 聚焦：只做最重要的事\n- 复利：让优势持续累积\n"),
        }
        for lid, (name, md) in specs.items():
            pages = _parse_outline("交付物", md)["pages"]
            self.assertTrue(pages, "%s 大纲应解析出至少一页" % lid)
            pg = pages[-1]
            got = _decide_layout(pg.get("title", ""), pg.get("bullets", []),
                                 forced=pg.get("layout_hint"))[0]
            self.assertEqual(got, lid, "「版式：%s」应解析并判成 %s（实际 %s）" % (name, lid, got))
            data = markdown_to_pptx("交付物", md, with_images=False)
            Presentation(_io.BytesIO(data))  # 能重开＝文件没坏
            xml = self._slide_xml(data)
            self.assertNotIn("<a:tbl", xml, "%s 卡片页不该混进表格" % lid)
            for b in pg.get("bullets", []):
                frag = (b.get("text", "").split("：")[-1] or "").strip()[:4]
                if frag:
                    self.assertIn(frag, xml, "%s 页应包含要点文字『%s』" % (lid, frag))


class TestDataLayoutsExtra(unittest.TestCase):
    """数据·图表再扩充 10 种（用户 2026-07-11「数据·图表再加 10 种」）——在既有数据版式之外再加 10 种把数字讲清楚的
    版式，全走**强制路**（模型写「版式：X」/ 面板可视化挑），不掺进自动判定链（零回归）：
      纵向柱状图 / 占比圆环图 / 进度条看板 / 棒棒糖图 / 数据排行榜 / 图形单位图 / 星级评分卡 / 指标矩阵 / 巨型数字 / 温度计进度。
    钉死同口径铁律：①都进「数据·图表」目录组、是 _canon_forced 原样往返的真 id；②中文名/别名都归一到标准 id；
    ③forced 只在**该版式真正的数据形状**（条形数值 / 占比 / 百分比 / 分值 / 数字卡）装得下时采用、形状对不上回落，绝不硬渲；
    ④真渲成原生 .pptx——图表类出原生柱/环图、其余用保真形状（圆角矩形/正圆/五角星），都不混表格；
    ⑤**只经强制路可达**——就算内容形状匹配，没点版式时也走既有版式（bars/stats/…），这 10 种绝不自动抢页。"""

    _NEW = (
        ("columnchart", "纵向柱状图", "bars"),
        ("donutchart", "占比圆环图", "pie"),
        ("progressbars", "进度条看板", "bars"),
        ("lollipop", "棒棒糖图", "bars"),
        ("rankbars", "数据排行榜", "bars"),
        ("pictograph", "图形单位图", "number"),
        ("scorecards", "星级评分卡", "radar"),
        ("kpigrid", "指标矩阵", "number"),
        ("bignumber", "巨型数字", "number"),
        ("thermometer", "温度计进度", "bars"),
    )

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _chart_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/charts/chart") and n.endswith(".xml")
        )

    # —— 各版式「真正装得下」的内容形状（与 _decide_layout 的 _fits 门槛同源）——
    @staticmethod
    def _bars(n):
        return [{"text": "类%d = %d" % (i, 100 * (i + 1)), "level": 0,
                 "bar": ("类%d" % i, float(100 * (i + 1)), str(100 * (i + 1)))} for i in range(n)]

    @staticmethod
    def _stats(n):
        return [{"text": "%d万｜指标%d" % (2000 + i * 100, i), "level": 0,
                 "stat": ("%d万" % (2000 + i * 100), "指标%d" % i)} for i in range(n)]

    @staticmethod
    def _share(n):
        return [{"text": "类%d %d%%" % (i, 10 * (i + 1)), "level": 0} for i in range(n)]

    @staticmethod
    def _pct(n):
        return [{"text": "类%d：%d%%" % (i, 60 + i * 5), "level": 0} for i in range(n)]

    @staticmethod
    def _score(n):
        return [{"text": "维度%d %d" % (i, 6 + (i % 4)), "level": 0} for i in range(n)]

    def test_data_layouts_in_catalog_group(self):
        cat = {e["id"]: e for e in ppt_layout_catalog()}
        for lid, name, thumb in self._NEW:
            self.assertIn(lid, cat, "新版式 %s 必须进版式目录（编辑面板可挑）" % lid)
            e = cat[lid]
            self.assertEqual(e["group"], "数据·图表", "%s 应归入「数据·图表」组" % lid)
            self.assertEqual(e["name"], name, "%s 中文名应为 %s" % (lid, name))
            self.assertEqual(e["thumb"], thumb, "%s 缩略图种类应为 %s" % (lid, thumb))

    def test_data_ids_roundtrip(self):
        vals = set(_LAYOUT_ALIASES.values())
        for lid, _name, _thumb in self._NEW:
            self.assertIn(lid, vals, "%s 必须是 _decide_layout 真能渲的标准 id" % lid)
            self.assertEqual(_canon_forced(lid), lid,
                             "版式 %s 写回「版式：%s」必须能原样往返" % (lid, lid))

    def test_data_aliases_resolve(self):
        cases = {
            "columnchart": ["纵向柱状图", "柱状图", "柱形图", "竖条图"],
            "donutchart": ["占比圆环图", "圆环图", "甜甜圈图", "空心饼图"],
            "progressbars": ["进度条看板", "进度条", "进度看板", "完成度条"],
            "lollipop": ["棒棒糖图", "棒棒糖", "糖果图", "点棒图"],
            "rankbars": ["数据排行榜", "排行榜", "排名榜", "名次榜"],
            "pictograph": ["图形单位图", "象形图", "图形计数", "单位图形"],
            "scorecards": ["星级评分卡", "评分卡", "星级评分", "打分卡"],
            "kpigrid": ["指标矩阵", "指标磁贴", "指标墙", "指标阵"],
            "bignumber": ["巨型数字", "超大数字", "大字数据", "醒目数字"],
            "thermometer": ["温度计进度", "温度计", "温度计图", "液柱进度"],
        }
        for lid, words in cases.items():
            for w in words:
                self.assertEqual(_canon_forced(w), lid, "别名『%s』应归一到 %s" % (w, lid))

    def test_data_layouts_forced_apply(self):
        # 各版式喂「真正装得下」的内容形状 + 强制点名 → 应采用该版式
        fit = {
            "columnchart": self._bars(3), "lollipop": self._bars(3),
            "rankbars": self._bars(3), "pictograph": self._bars(3),
            "donutchart": self._share(3), "progressbars": self._pct(3),
            "thermometer": self._pct(3), "scorecards": self._score(4),
            "kpigrid": self._stats(4), "bignumber": self._stats(3),
        }
        name_of = {lid: name for lid, name, _t in self._NEW}
        for lid, pts in fit.items():
            got = _decide_layout("本页", pts, forced=name_of[lid])[0]
            self.assertEqual(got, lid, "forced=%s 且形状匹配应采用（实际 %s）" % (name_of[lid], got))

    def test_data_layouts_shape_mismatch_fallback(self):
        # 形状对不上 → 忽略强制、回落，绝不硬渲畸形数据图（§好看又看得清红线）
        plain = [{"text": "甲", "level": 0}, {"text": "乙", "level": 0}, {"text": "丙", "level": 0}]
        for name, lid in (("纵向柱状图", "columnchart"), ("占比圆环图", "donutchart"),
                          ("进度条看板", "progressbars"), ("星级评分卡", "scorecards"),
                          ("指标矩阵", "kpigrid"), ("温度计进度", "thermometer")):
            self.assertNotEqual(_decide_layout("本页", plain, forced=name)[0], lid,
                                "%s 无对应数据形状应回落、不硬渲 %s" % (name, lid))
        # 星级评分卡认「分值」拒「百分比」：喂百分比→回落（与完成度环分工不抢）
        self.assertNotEqual(_decide_layout("本页", self._pct(3), forced="星级评分卡")[0], "scorecards",
                            "评分卡只认分值、百分比该回落")
        # 巨型数字上限 4：5 张数字卡装不下→回落
        self.assertNotEqual(_decide_layout("本页", self._stats(5), forced="巨型数字")[0], "bignumber",
                            "巨型数字要 2~4 张：5 张装不下 → 回落")

    def test_data_layouts_only_via_forced(self):
        # 零回归：这 10 种都**只经强制路**可达——即便内容形状匹配，没点版式时也走既有版式（bars/stats/…），绝不自动抢页
        ids = {lid for lid, _n, _t in self._NEW}
        for pts in (self._bars(3), self._stats(4), self._share(4), self._pct(3), self._score(4)):
            got = _decide_layout("本页要点", pts)[0]
            self.assertNotIn(got, ids, "没点版式时绝不被再扩充的数据版式自动抢走（实际 %s）" % got)

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_data_layouts_render_real_pptx(self):
        import io as _io

        from pptx import Presentation

        specs = {
            "columnchart": ("纵向柱状图", "## 各区营收\n版式：纵向柱状图\n- 华东 = 820\n- 华南 = 560\n- 华北 = 430\n",
                            "chart", ["<c:barChart", 'val="col"']),
            "donutchart": ("占比圆环图", "## 收入构成\n版式：占比圆环图\n- 华东 35%\n- 华南 28%\n- 华北 20%\n- 其他 17%\n",
                           "chart", ["<c:doughnutChart"]),
            "progressbars": ("进度条看板", "## 完成度\n版式：进度条看板\n- 华东：92%\n- 华南：78%\n- 华北：65%\n",
                             "slide", ["roundRect", "92%"]),
            "lollipop": ("棒棒糖图", "## 各区销量\n版式：棒棒糖图\n- 华东 = 820\n- 华南 = 560\n- 华北 = 430\n",
                         "slide", ["ellipse"]),
            "rankbars": ("数据排行榜", "## 销量排名\n版式：数据排行榜\n- 华东 = 820\n- 华南 = 560\n- 华北 = 430\n",
                         "slide", ["ellipse", "roundRect"]),
            "pictograph": ("图形单位图", "## 门店数量\n版式：图形单位图\n- 华东 = 8\n- 华南 = 5\n- 华北 = 3\n",
                           "slide", ["ellipse"]),
            "scorecards": ("星级评分卡", "## 能力评估\n版式：星级评分卡\n- 沟通表达 8\n- 专业技术 9\n- 团队协作 7\n- 抗压能力 6\n",
                           "slide", ["star5"]),
            "kpigrid": ("指标矩阵", "## 关键指标\n版式：指标矩阵\n- 2800万｜年营收\n- 35%｜同比增长\n- 8000万｜累计用户\n- 120家｜合作伙伴\n",
                        "slide", ["2800"]),
            "bignumber": ("巨型数字", "## 三大硬指标\n版式：巨型数字\n- 2800万｜年营收\n- 35%｜同比增长\n- 8000万｜累计用户\n",
                          "slide", ["2800"]),
            "thermometer": ("温度计进度", "## 目标进度\n版式：温度计进度\n- 华东：92%\n- 华南：78%\n- 华北：65%\n",
                            "slide", ["roundRect", "92%"]),
        }
        for lid, (name, md, where, marks) in specs.items():
            pages = _parse_outline("交付物", md)["pages"]
            self.assertTrue(pages, "%s 大纲应解析出至少一页" % lid)
            pg = pages[-1]
            got = _decide_layout(pg.get("title", ""), pg.get("bullets", []),
                                 forced=pg.get("layout_hint"))[0]
            self.assertEqual(got, lid, "「版式：%s」应解析并判成 %s（实际 %s）" % (name, lid, got))
            data = markdown_to_pptx("交付物", md, with_images=False)
            Presentation(_io.BytesIO(data))  # 能重开＝文件没坏
            slide_xml = self._slide_xml(data)
            self.assertNotIn("<a:tbl", slide_xml, "%s 数据页不该混进表格" % lid)
            hay = self._chart_xml(data) if where == "chart" else slide_xml
            for mk in marks:
                self.assertIn(mk, hay, "%s 应渲出标志『%s』" % (lid, mk))


class TestCompareLayoutsExtra(unittest.TestCase):
    """对比再扩充 10 种（用户 2026-07-11「对比再加 10 种」）——在既有对比版式（前后对比 / 双栏 / 套餐对比 /
    象限 / 痛点对策…）之外再加 10 种"把两方或多方摆到一起较量"的版式，全走**强制路**（模型写「版式：X」/ 面板
    可视化挑），不掺进自动判定链（零回归）：
      正面对决 / 利弊清单 / 天平权衡 / 一分为二 / 针锋相对 / 对照表 / 抉择卡 / 分级对比 / 谱系定位 / 取舍权衡。
    钉死同口径铁律：①都进「对比」目录组、是 _canon_forced 原样往返的真 id；②中文名/别名都归一到标准 id；
    ③forced 只在**该版式装得下的段数**（两方对峙类恰好 2 段、多方类各有 2~N 段上限）时采用、超界回落，绝不硬渲；
    ④真渲成原生 .pptx——全用保真形状（正圆 / 菱形 / 上下箭头 / 圆角矩形 / 色条），绝不混原生表格（对照表也是描边
    色条自绘、可逐条编辑）；⑤**两条路可达**（用户 2026-07-11「做 PPT 时也要像老版式一样按内容自动调用」）——「正面对决 /
      利弊清单 / 天平权衡 / 一分为二 / 针锋相对」这 5 种"两方对峙"版式，除强制路外、标题含专属独特词（利弊 /
      天平 / 正面对决 / 针锋相对 / 一分为二…）且恰好 2 段时也会**按内容自动命中**（正例见
      TestNewLayoutsAutoSelectByContent）；「对照表 / 抉择卡 / 分级对比 / 谱系定位 / 取舍权衡」这 5 种因其自然段形
      （2 段或带标签 3 段）与既有双栏 / 套餐对比重叠、为免抢页仍**只经强制路**。普通标题（无触发词）一律不误抢。"""

    _NEW = (
        ("versus", "正面对决", "对比", "compare"),
        ("proscons", "利弊清单", "对比", "compare"),
        ("scalebalance", "天平权衡", "对比", "compare"),
        ("splitpanel", "一分为二", "对比", "compare"),
        ("clash", "针锋相对", "对比", "compare"),
        ("comparetable", "对照表", "对比", "grid"),
        ("choicecards", "抉择卡", "对比", "compare"),
        ("tiercompare", "分级对比", "对比", "bars"),
        ("spectrum", "谱系定位", "对比", "timeline"),
        ("tradeoff", "取舍权衡", "对比", "compare"),
    )

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _pts(n):
        # 对比是"定性摆对"、不靠数据信号——只按段数决定装不装得下；每条给「标签：说明」形状，各 render 拆头条/正文
        return [{"text": "选项%d：要点甲、要点乙、要点丙" % (i + 1), "level": 0} for i in range(n)]

    def test_compare_layouts_in_catalog_group(self):
        cat = {e["id"]: e for e in ppt_layout_catalog()}
        for lid, name, group, thumb in self._NEW:
            self.assertIn(lid, cat, "新版式 %s 必须进版式目录（编辑面板可挑）" % lid)
            e = cat[lid]
            self.assertEqual(e["group"], group, "%s 应归入「%s」组" % (lid, group))
            self.assertEqual(e["name"], name, "%s 中文名应为 %s" % (lid, name))
            self.assertEqual(e["thumb"], thumb, "%s 缩略图种类应为 %s" % (lid, thumb))

    def test_compare_ids_roundtrip(self):
        vals = set(_LAYOUT_ALIASES.values())
        for lid, _name, _group, _thumb in self._NEW:
            self.assertIn(lid, vals, "%s 必须是 _decide_layout 真能渲的标准 id" % lid)
            self.assertEqual(_canon_forced(lid), lid,
                             "版式 %s 写回「版式：%s」必须能原样往返" % (lid, lid))

    def test_compare_aliases_resolve(self):
        cases = {
            "versus": ["正面对决", "对决", "对阵", "正面交锋", "两强对决", "擂台"],
            "proscons": ["利弊清单", "利弊", "优劣对比", "利与弊", "优缺点", "好处坏处"],
            "scalebalance": ["天平权衡", "天平", "权衡取舍", "利益权衡", "平衡对比"],
            "splitpanel": ["一分为二", "左右分立", "分屏对比", "一体两面", "分立两栏"],
            "clash": ["针锋相对", "双向对冲", "相向而行", "对撞", "上下对峙", "白热化"],
            "comparetable": ["对照表", "对比表", "对照表格", "比较表", "对比表格"],
            "choicecards": ["抉择卡", "抉择", "二选一", "多选一", "选择卡", "决策卡", "选项对比"],
            "tiercompare": ["分级对比", "段位对比", "等级对比", "分档对比", "梯度对比", "层级对比"],
            "spectrum": ["谱系定位", "光谱定位", "连续谱", "区间定位", "谱系对比", "程度谱"],
            "tradeoff": ["取舍权衡", "取舍", "得失对照", "有得有失", "利弊取舍", "得失账"],
        }
        for lid, words in cases.items():
            for w in words:
                self.assertEqual(_canon_forced(w), lid, "别名『%s』应归一到 %s" % (w, lid))

    def test_compare_layouts_forced_apply(self):
        # 各版式喂"装得下的段数" + 强制点名 → 应采用该版式
        fit = {
            "versus": 2, "proscons": 2, "scalebalance": 2, "splitpanel": 2, "clash": 2,
            "comparetable": 3, "choicecards": 3, "tiercompare": 3, "spectrum": 3, "tradeoff": 3,
        }
        name_of = {lid: name for lid, name, _g, _t in self._NEW}
        for lid, k in fit.items():
            got = _decide_layout("本页", self._pts(k), forced=name_of[lid])[0]
            self.assertEqual(got, lid, "forced=%s 且段数匹配应采用（实际 %s）" % (name_of[lid], got))

    def test_compare_layouts_size_mismatch_fallback(self):
        # 段数超出该版式承载 → 忽略强制、回落，绝不硬塞（§好看又看得清红线）
        name_of = {lid: name for lid, name, _g, _t in self._NEW}
        over = {
            "versus": 4, "proscons": 4, "scalebalance": 4, "splitpanel": 4, "clash": 4,
            "comparetable": 8, "choicecards": 5, "tiercompare": 7, "spectrum": 8, "tradeoff": 6,
        }
        for lid, k in over.items():
            self.assertNotEqual(_decide_layout("本页", self._pts(k), forced=name_of[lid])[0], lid,
                                "%s 段数超界应回落、不硬渲（喂了 %d 段）" % (name_of[lid], k))
        # 少于 2 段一律装不下（对比至少两方）→ 全部回落
        for lid, name, _g, _t in self._NEW:
            self.assertNotEqual(_decide_layout("本页", self._pts(1), forced=name)[0], lid,
                                "%s 只有 1 段（不足两方）应回落" % name)

    def test_compare_layouts_neutral_title_no_autofire(self):
        # 零回归：喂**中性标题**「本页要点」（不含任何专属触发词）时，绝不被这 10 种再扩充对比版式自动抢走——
        # 走既有版式（双栏 / 卡片 / 象限…）。专属触发词才自动命中的**正例**在 TestNewLayoutsAutoSelectByContent 钉死。
        ids = {lid for lid, _n, _g, _t in self._NEW}
        for k in (2, 3, 4, 5, 6):
            got = _decide_layout("本页要点", self._pts(k))[0]
            self.assertNotIn(got, ids, "中性标题绝不被再扩充的对比版式自动抢走（%d 段实际 %s）" % (k, got))

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_compare_layouts_render_real_pptx(self):
        import io as _io

        from pptx import Presentation

        specs = {
            "versus": ("正面对决",
                       "## 两条路线之争\n版式：正面对决\n- 自研路线：可控、壁垒高、周期长\n- 采购路线：上线快、依赖强\n",
                       ["VS", "ellipse"]),
            "proscons": ("利弊清单",
                         "## 利弊权衡\n版式：利弊清单\n- 优势：成本低、稳定、易维护\n- 不足：周期长、门槛高\n",
                         ["✓", "✗"]),
            "scalebalance": ("天平权衡",
                             "## 孰轻孰重\n版式：天平权衡\n- 短期收益：回本快、现金流稳\n- 长期价值：护城河深、复利大\n",
                             ["diamond"]),
            "splitpanel": ("一分为二",
                           "## 一体两面\n版式：一分为二\n- 机遇：市场空白、需求旺盛\n- 挑战：竞争加剧、成本上升\n",
                           ["机遇", "挑战"]),
            "clash": ("针锋相对",
                      "## 针锋相对\n版式：针锋相对\n- 正方主张：应当激进扩张、抢占份额\n- 反方主张：应当稳健收缩、保住现金\n",
                      ["焦点", "downArrow", "upArrow"]),
            "comparetable": ("对照表",
                             "## 逐项对照\n版式：对照表\n- 价格：低 ｜ 高\n- 交付：快 ｜ 慢\n- 服务：好 ｜ 一般\n",
                             ["对比项", "方案一"]),
            "choicecards": ("抉择卡",
                            "## 如何抉择\n版式：抉择卡\n- 方案甲：推荐，性价比最高、落地快\n- 方案乙：功能全但偏贵\n",
                            ["推荐", "备选", "ellipse"]),
            "tiercompare": ("分级对比",
                            "## 梯队分级\n版式：分级对比\n- 第一梯队：头部品牌、份额领先\n- 第二梯队：区域强者、增长稳\n- 第三梯队：新进入者、待观察\n",
                            ["ellipse", "第一梯队"]),
            "spectrum": ("谱系定位",
                         "## 由浅入深\n版式：谱系定位\n- 入门：了解概念\n- 熟练：独立上手\n- 精通：体系创新\n",
                         ["ellipse", "入门"]),
            "tradeoff": ("取舍权衡",
                         "## 取舍之道\n版式：取舍权衡\n- 更高性能：更高成本\n- 更快交付：更少功能\n- 更强定制：更长周期\n",
                         ["获得", "代价", "diamond"]),
        }
        for lid, (name, md, marks) in specs.items():
            pages = _parse_outline("交付物", md)["pages"]
            self.assertTrue(pages, "%s 大纲应解析出至少一页" % lid)
            pg = pages[-1]
            got = _decide_layout(pg.get("title", ""), pg.get("bullets", []),
                                 forced=pg.get("layout_hint"))[0]
            self.assertEqual(got, lid, "「版式：%s」应解析并判成 %s（实际 %s）" % (name, lid, got))
            data = markdown_to_pptx("交付物", md, with_images=False)
            Presentation(_io.BytesIO(data))  # 能重开＝文件没坏
            slide_xml = self._slide_xml(data)
            self.assertNotIn("<a:tbl", slide_xml, "%s 对比页不该混进原生表格" % lid)
            for mk in marks:
                self.assertIn(mk, slide_xml, "%s 应渲出标志『%s』" % (lid, mk))


class TestFlowLayoutsExtra(unittest.TestCase):
    """流程·结构再扩充 10 种（用户 2026-07-11「流程·结构再加 10 种」）——在既有结构版式（时间线 / 路线图 / 甘特 /
    漏斗 / 金字塔 / 循环 / 中心辐射 / 价值链 / 同心圆 / 维恩 / 蜂巢 / 组织架构…）之外再加 10 种"讲清顺序与关系"的
    版式，全走**强制路**（模型写「版式：X」/ 面板可视化挑），不掺进自动判定链（零回归）：
      蛇形流程 / 泳道流程 / 鱼骨图 / 流水线 / 分层架构 / 网格矩阵 / 思维导图 / 关系网络 / 阶段推进 / 分支决策。
    钉死同口径铁律：①都进「流程·结构」目录组、是 _canon_forced 原样往返的真 id；②中文名 / 别名都归一到标准 id；
    ③forced 只在**该结构装得下的段数**（各版式有 2~N 段容量上限）时采用、超界回落，绝不硬渲；④真渲成原生 .pptx——
    全用保真形状（正圆 / 菱形 / 圆角矩形 / 上圆角矩形 / 右向·缺口箭头 / 色条 + reverse-read 安全的直连接符），
    绝不混原生表格；⑤**两条路可达**（用户 2026-07-11「做 PPT 时也要像老版式一样按内容自动调用」）——「蛇形流程 /
      泳道流程 / 鱼骨图 / 流水线 / 分层架构 / 思维导图 / 关系网络 / 分支决策」这 8 种，除强制路外、标题含专属独特
      结构词（蛇形 / 泳道 / 鱼骨 / 流水线 / 分层架构 / 思维导图 / 关系网络 / 分支决策…）时也会**按内容自动命中**
      （正例见 TestNewLayoutsAutoSelectByContent）；「网格矩阵 / 阶段推进」这 2 种因与既有象限矩阵 / 时间线阶段撞词、
      为免抢页仍**只经强制路**。普通标题（无触发词）一律不误抢。"""

    _NEW = (
        ("snake", "蛇形流程", "流程·结构", "timeline"),
        ("swimlane", "泳道流程", "流程·结构", "timeline"),
        ("fishbone", "鱼骨图", "流程·结构", "tree"),
        ("pipeline", "流水线", "流程·结构", "timeline"),
        ("layers", "分层架构", "流程·结构", "grid"),
        ("gridmatrix", "网格矩阵", "流程·结构", "grid"),
        ("mindmap", "思维导图", "流程·结构", "tree"),
        ("network", "关系网络", "流程·结构", "cycle"),
        ("phases", "阶段推进", "流程·结构", "timeline"),
        ("branch", "分支决策", "流程·结构", "tree"),
    )

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _pts(n):
        # 结构是"定性"的顺序 / 关系——只按段数决定装不装得下；每条给「标签：说明」形状，各 render 拆头条 / 正文
        return [{"text": "选项%d：要点甲、要点乙、要点丙" % (i + 1), "level": 0} for i in range(n)]

    def test_flow_layouts_in_catalog_group(self):
        cat = {e["id"]: e for e in ppt_layout_catalog()}
        for lid, name, group, thumb in self._NEW:
            self.assertIn(lid, cat, "新版式 %s 必须进版式目录（编辑面板可挑）" % lid)
            e = cat[lid]
            self.assertEqual(e["group"], group, "%s 应归入「%s」组" % (lid, group))
            self.assertEqual(e["name"], name, "%s 中文名应为 %s" % (lid, name))
            self.assertEqual(e["thumb"], thumb, "%s 缩略图种类应为 %s" % (lid, thumb))

    def test_flow_ids_roundtrip(self):
        vals = set(_LAYOUT_ALIASES.values())
        for lid, _name, _group, _thumb in self._NEW:
            self.assertIn(lid, vals, "%s 必须是 _decide_layout 真能渲的标准 id" % lid)
            self.assertEqual(_canon_forced(lid), lid,
                             "版式 %s 写回「版式：%s」必须能原样往返" % (lid, lid))

    def test_flow_aliases_resolve(self):
        cases = {
            "snake": ["蛇形流程", "蛇形", "折返流程", "回环流程", "S形流程"],
            "swimlane": ["泳道流程", "泳道图", "泳道", "分道流程", "角色泳道"],
            "fishbone": ["鱼骨图", "鱼骨", "因果图", "石川图", "鱼刺图"],
            "pipeline": ["流水线", "管道流程", "管线", "处理管线", "数据管线"],
            "layers": ["分层架构", "分层", "架构分层", "层叠架构", "协议栈"],
            "gridmatrix": ["网格矩阵", "网格阵", "磁贴矩阵", "条目矩阵", "平铺网格"],
            "mindmap": ["思维导图", "脑图", "心智图", "发散图", "主题发散"],
            "network": ["关系网络", "网状图", "关系网", "网络图", "关系网状图"],
            "phases": ["阶段推进", "分阶段", "阶段图", "阶段柱", "分期推进"],
            "branch": ["分支决策", "决策分支", "分支图", "条件分支", "判定分流"],
        }
        for lid, words in cases.items():
            for w in words:
                self.assertEqual(_canon_forced(w), lid, "别名『%s』应归一到 %s" % (w, lid))

    def test_flow_layouts_forced_apply(self):
        # 各版式喂"装得下的段数" + 强制点名 → 应采用该版式
        fit = {
            "snake": 4, "swimlane": 3, "fishbone": 4, "pipeline": 4, "layers": 4,
            "gridmatrix": 6, "mindmap": 4, "network": 4, "phases": 3, "branch": 3,
        }
        name_of = {lid: name for lid, name, _g, _t in self._NEW}
        for lid, k in fit.items():
            got = _decide_layout("本页", self._pts(k), forced=name_of[lid])[0]
            self.assertEqual(got, lid, "forced=%s 且段数匹配应采用（实际 %s）" % (name_of[lid], got))

    def test_flow_layouts_size_mismatch_fallback(self):
        # 段数超出该版式承载 → 忽略强制、回落，绝不硬塞（§好看又看得清红线）
        name_of = {lid: name for lid, name, _g, _t in self._NEW}
        over = {
            "snake": 9, "swimlane": 5, "fishbone": 7, "pipeline": 7, "layers": 7,
            "gridmatrix": 10, "mindmap": 7, "network": 7, "phases": 5, "branch": 5,
        }
        for lid, k in over.items():
            self.assertNotEqual(_decide_layout("本页", self._pts(k), forced=name_of[lid])[0], lid,
                                "%s 段数超界应回落、不硬渲（喂了 %d 段）" % (name_of[lid], k))
        # 只有 1 段一律装不下（结构至少两方 / 两步）→ 全部回落
        for lid, name, _g, _t in self._NEW:
            self.assertNotEqual(_decide_layout("本页", self._pts(1), forced=name)[0], lid,
                                "%s 只有 1 段应回落" % name)

    def test_flow_layouts_neutral_title_no_autofire(self):
        # 零回归：喂**中性标题**「本页要点」（不含任何专属结构词）时，绝不被这 10 种再扩充结构版式自动抢走——
        # 走既有版式（时间线 / 宫格 / 循环…）。专属结构词才自动命中的**正例**在 TestNewLayoutsAutoSelectByContent 钉死。
        ids = {lid for lid, _n, _g, _t in self._NEW}
        for k in (2, 3, 4, 5, 6):
            got = _decide_layout("本页要点", self._pts(k))[0]
            self.assertNotIn(got, ids, "中性标题绝不被再扩充的结构版式自动抢走（%d 段实际 %s）" % (k, got))

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_flow_layouts_render_real_pptx(self):
        import io as _io

        from pptx import Presentation

        specs = {
            "snake": ("蛇形流程",
                      "## 上线流程\n版式：蛇形流程\n- 需求评审：确认范围、对齐目标\n- 设计开发：搭建实现、联调\n- 测试验收：查漏补缺\n- 发布上线：灰度放量\n",
                      ["ellipse", "<p:cxnSp"]),
            "swimlane": ("泳道流程",
                         "## 协作流程\n版式：泳道流程\n- 产品：调研、定义、评审\n- 研发：设计、编码、联调\n- 测试：用例、执行、回归\n",
                         ["roundRect", "<p:cxnSp"]),
            "fishbone": ("鱼骨图",
                         "## 根因分析\n版式：鱼骨图\n- 人员：培训不足、经验欠缺\n- 流程：环节缺失\n- 设备：老化失修\n- 环境：干扰偏多\n",
                         ["notchedRightArrow", "结果", "<p:cxnSp"]),
            "pipeline": ("流水线",
                         "## 数据管线\n版式：流水线\n- 采集：多源接入\n- 清洗：去噪归一\n- 加工：特征计算\n- 输出：服务下发\n",
                         ["ellipse", "roundRect"]),
            "layers": ("分层架构",
                       "## 技术架构\n版式：分层架构\n- 应用层：面向用户\n- 服务层：业务逻辑\n- 数据层：存储检索\n- 基础层：算力网络\n",
                       ["rect", "｜"]),
            "gridmatrix": ("网格矩阵",
                           "## 能力总览\n版式：网格矩阵\n- 模块一：功能甲\n- 模块二：功能乙\n- 模块三：功能丙\n- 模块四：功能丁\n- 模块五：功能戊\n- 模块六：功能己\n",
                           ["ellipse", "roundRect"]),
            "mindmap": ("思维导图",
                        "## 主题拆解\n版式：思维导图\n- 分支一：要点甲\n- 分支二：要点乙\n- 分支三：要点丙\n- 分支四：要点丁\n",
                        ["核心", "roundRect", "<p:cxnSp"]),
            "network": ("关系网络",
                        "## 生态关系\n版式：关系网络\n- 平台：中枢调度\n- 商家：供给侧\n- 用户：需求侧\n- 服务商：能力补充\n",
                        ["ellipse", "<p:cxnSp"]),
            "phases": ("阶段推进",
                       "## 分阶段推进\n版式：阶段推进\n- 启动：立项、组队、调研\n- 建设：开发、测试、试点\n- 推广：上线、运营、复盘\n",
                       ["round2SameRect", "rightArrow", "阶段"]),
            "branch": ("分支决策",
                       "## 决策分流\n版式：分支决策\n- 通过：进入下一环节\n- 驳回：退回修改\n- 挂起：等待补充材料\n",
                       ["决策", "diamond", "<p:cxnSp"]),
        }
        for lid, (name, md, marks) in specs.items():
            pages = _parse_outline("交付物", md)["pages"]
            self.assertTrue(pages, "%s 大纲应解析出至少一页" % lid)
            pg = pages[-1]
            got = _decide_layout(pg.get("title", ""), pg.get("bullets", []),
                                 forced=pg.get("layout_hint"))[0]
            self.assertEqual(got, lid, "「版式：%s」应解析并判成 %s（实际 %s）" % (name, lid, got))
            data = markdown_to_pptx("交付物", md, with_images=False)
            Presentation(_io.BytesIO(data))  # 能重开＝文件没坏
            slide_xml = self._slide_xml(data)
            self.assertNotIn("<a:tbl", slide_xml, "%s 结构页不该混进原生表格" % lid)
            for mk in marks:
                self.assertIn(mk, slide_xml, "%s 应渲出标志『%s』" % (lid, mk))


class TestNarrativeLayoutsExtra(unittest.TestCase):
    """叙述·收尾再扩充 10 种（用户 2026-07-11「叙述·收尾再加 10 种」）——在既有叙述 / 收尾版式（金句 / 常见问答 /
    客户评价 / 荣誉资质 / 团队…）之外再加 10 种"讲故事、做促动、收口"的版式，全走**强制路**（模型写「版式：X」/
    面板可视化挑），不掺进自动判定链（零回归）：
      行动号召 / 联系方式 / 要点回顾 / 愿景展望 / 故事弧线 / 人物名片 / 宣言主张 / 案例剖析 / 议程目录 / 致谢收束。
    钉死同口径铁律：①都进「叙述·收尾」目录组、是 _canon_forced 原样往返的真 id；②中文名 / 别名都归一到标准 id；
    ③forced 只在**该版式装得下的段数**（各有 2~N 段容量上限）时采用、超界回落，绝不硬渲；④真渲成原生 .pptx——
    全用保真形状（正圆 / 圆角矩形 / 上圆角矩形 / 色条 + reverse-read 安全的直连接符），绝不混原生表格；
    ⑤**两条路可达**（用户 2026-07-11「做 PPT 时也要像老版式一样按内容自动调用」）——这 10 种除强制路外、
    标题含各自专属独特词（致谢 / 行动号召 / 联系方式 / 要点回顾 / 愿景展望 / 故事弧线 / 宣言 / 案例剖析 / 议程 /
    人物名片…）且段数装得下时也会**按内容自动命中**（正例见 TestNewLayoutsAutoSelectByContent）；普通标题不误抢。
    另：结尾 / 目录相关刻意用 gratitude / agendarail 这类"加尾缀"的 id，绝不与系统自动页的 _CLOSING_TITLES /
    _TOC_TITLES 标题识别词（thanks / agenda…）撞车——那是按**页标题**判角色的另一套命名空间，与本表按「版式：X」
    归一各管各（本用例的 casestudy 页标题「某制造企业案例剖析」、gratitude 页标题「写在最后」都不会被系统当结构页丢弃）。"""

    _NEW = (
        ("cta", "行动号召", "叙述·收尾", "focus"),
        ("contact", "联系方式", "叙述·收尾", "row"),
        ("recap", "要点回顾", "叙述·收尾", "bullets"),
        ("vision", "愿景展望", "叙述·收尾", "focus"),
        ("story", "故事弧线", "叙述·收尾", "timeline"),
        ("profile", "人物名片", "叙述·收尾", "focus"),
        ("manifesto", "宣言主张", "叙述·收尾", "bullets"),
        ("casestudy", "案例剖析", "叙述·收尾", "compare"),
        ("agendarail", "议程目录", "叙述·收尾", "bullets"),
        ("gratitude", "致谢收束", "叙述·收尾", "focus"),
    )

    @staticmethod
    def _slide_xml(data):
        import io
        import zipfile

        z = zipfile.ZipFile(io.BytesIO(data))
        return "".join(
            z.read(n).decode("utf-8", "ignore") for n in z.namelist()
            if n.startswith("ppt/slides/slide") and n.endswith(".xml")
        )

    @staticmethod
    def _pts(n):
        # 叙述 / 收口是"定性"内容——只按段数决定装不装得下；每条给「标签：说明」形状，各 render 拆头条 / 正文
        return [{"text": "选项%d：要点甲、要点乙、要点丙" % (i + 1), "level": 0} for i in range(n)]

    def test_narrative_layouts_in_catalog_group(self):
        cat = {e["id"]: e for e in ppt_layout_catalog()}
        for lid, name, group, thumb in self._NEW:
            self.assertIn(lid, cat, "新版式 %s 必须进版式目录（编辑面板可挑）" % lid)
            e = cat[lid]
            self.assertEqual(e["group"], group, "%s 应归入「%s」组" % (lid, group))
            self.assertEqual(e["name"], name, "%s 中文名应为 %s" % (lid, name))
            self.assertEqual(e["thumb"], thumb, "%s 缩略图种类应为 %s" % (lid, thumb))

    def test_narrative_ids_roundtrip(self):
        vals = set(_LAYOUT_ALIASES.values())
        for lid, _name, _group, _thumb in self._NEW:
            self.assertIn(lid, vals, "%s 必须是 _decide_layout 真能渲的标准 id" % lid)
            self.assertEqual(_canon_forced(lid), lid,
                             "版式 %s 写回「版式：%s」必须能原样往返" % (lid, lid))

    def test_narrative_aliases_resolve(self):
        cases = {
            "cta": ["行动号召", "号召行动", "行动召唤", "呼吁行动", "行动呼吁"],
            "contact": ["联系方式", "联系我们", "联络方式", "联系卡", "联系信息"],
            "recap": ["要点回顾", "回顾总结", "内容回顾", "要点小结", "小结回顾"],
            "vision": ["愿景展望", "愿景", "未来愿景", "愿景蓝图", "远景展望"],
            "story": ["故事弧线", "故事线", "叙事弧", "故事曲线", "起承转合"],
            "profile": ["人物名片", "人物介绍", "个人名片", "人物简介", "嘉宾介绍"],
            "manifesto": ["宣言主张", "宣言", "主张宣言", "信条主张", "理念宣言"],
            "casestudy": ["案例剖析", "案例分析", "案例", "案例研究", "案例复盘"],
            "agendarail": ["议程目录", "议程", "议程安排", "分节导航", "章节索引"],
            "gratitude": ["致谢收束", "致谢页", "感谢聆听", "谢谢聆听", "感谢页"],
        }
        for lid, words in cases.items():
            for w in words:
                self.assertEqual(_canon_forced(w), lid, "别名『%s』应归一到 %s" % (w, lid))

    def test_narrative_no_clash_with_autopage_titles(self):
        # §5g 从根上避歧义：结尾 / 目录相关版式刻意不叫裸 thanks / agenda（那是系统按页标题判角色的词）——
        # 校验这两套命名空间互不串：agenda / thanks 归一后**绝不**落到本组任何版式 id（它们压根不是版式别名）。
        for w in ("agenda", "thanks", "目录", "谢谢", "谢谢观看"):
            self.assertNotIn(_canon_forced(w), {lid for lid, _n, _g, _t in self._NEW},
                             "系统自动页标题词『%s』绝不能被当成叙述·收尾版式（命名空间必须隔离）" % w)

    def test_narrative_layouts_forced_apply(self):
        # 各版式喂"装得下的段数" + 强制点名 → 应采用该版式
        fit = {
            "cta": 3, "contact": 4, "recap": 4, "vision": 3, "story": 4,
            "profile": 3, "manifesto": 4, "casestudy": 3, "agendarail": 5, "gratitude": 3,
        }
        name_of = {lid: name for lid, name, _g, _t in self._NEW}
        for lid, k in fit.items():
            got = _decide_layout("本页", self._pts(k), forced=name_of[lid])[0]
            self.assertEqual(got, lid, "forced=%s 且段数匹配应采用（实际 %s）" % (name_of[lid], got))

    def test_narrative_layouts_size_mismatch_fallback(self):
        # 段数超出该版式承载 → 忽略强制、回落，绝不硬塞（§好看又看得清红线）
        name_of = {lid: name for lid, name, _g, _t in self._NEW}
        # cta＝可扩行类（终裁探针实测 n=6 超容量不丢字）：超界也照用生效（2026-08-31 终裁口径）
        self.assertEqual(_decide_layout("本页", self._pts(5), forced=name_of["cta"])[0], "cta",
                         "cta＝可扩行类：5 段超容量也照用生效")
        over = {
            "contact": 7, "recap": 7, "vision": 5, "story": 7,
            "profile": 7, "manifesto": 7, "casestudy": 5, "agendarail": 9, "gratitude": 5,
        }
        for lid, k in over.items():
            self.assertNotEqual(_decide_layout("本页", self._pts(k), forced=name_of[lid])[0], lid,
                                "%s 段数超界应回落、不硬渲（喂了 %d 段·终裁探针实测超容量丢内容）" % (name_of[lid], k))
        # 只有 1 段：cta 可扩行照用；其余槽位类仍回落
        self.assertEqual(_decide_layout("本页", self._pts(1), forced=name_of["cta"])[0], "cta",
                         "cta＝可扩行类：1 段欠容量也照用生效")
        for lid, name, _g, _t in self._NEW:
            if lid == "cta":
                continue
            self.assertNotEqual(_decide_layout("本页", self._pts(1), forced=name)[0], lid,
                                "%s 只有 1 段应回落" % name)

    def test_narrative_layouts_neutral_title_no_autofire(self):
        # 零回归：喂**中性标题**「本页要点」（不含任何专属角色词）时，绝不被这 10 种再扩充叙述版式自动抢走——
        # 走既有版式（宫格 / 单点聚焦…）。专属角色词才自动命中的**正例**在 TestNewLayoutsAutoSelectByContent 钉死。
        ids = {lid for lid, _n, _g, _t in self._NEW}
        for k in (2, 3, 4, 5, 6):
            got = _decide_layout("本页要点", self._pts(k))[0]
            self.assertNotIn(got, ids, "中性标题绝不被再扩充的叙述版式自动抢走（%d 段实际 %s）" % (k, got))

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_narrative_layouts_render_real_pptx(self):
        import io as _io

        from pptx import Presentation

        specs = {
            "cta": ("行动号召",
                    "## 现在就开始\n版式：行动号召\n- 用 OwlAgent 重塑你的业务\n- 三分钟接入：无需改造现有系统\n- 立即免费试用\n",
                    ["roundRect", "立即免费试用"]),
            "contact": ("联系方式",
                        "## 联系我们\n版式：联系方式\n- 电话：400-800-1234\n- 邮箱：hello@owlagent.cn\n- 微信：OwlAgentAI\n- 地址：北京市海淀区\n",
                        ["ellipse", "电话"]),
            "recap": ("要点回顾",
                      "## 关键回顾\n版式：要点回顾\n- 效率提升：流程自动化\n- 成本下降：人力优化\n- 体验改善：响应更快\n- 增长可期：数据驱动\n",
                      ["ellipse", "效率提升"]),
            "vision": ("愿景展望",
                       "## 我们的愿景\n版式：愿景展望\n- 让每一家企业都拥有专属的 AI 业务大脑\n- 普惠：人人可用\n- 智能：越用越懂\n",
                       ["roundRect", "普惠"]),
            "story": ("故事弧线",
                      "## 客户故事\n版式：故事弧线\n- 起步艰难：市场空白\n- 逐步积累：口碑相传\n- 遭遇挑战：竞争加剧\n- 破局向上：技术领先\n",
                      ["<p:cxnSp", "起"]),
            "profile": ("人物名片",
                        "## 创始人介绍\n版式：人物名片\n- 王明：创始人兼 CEO\n- 十五年企业服务经验\n- 主导多个 AI 落地项目\n",
                        ["ellipse", "王明"]),
            "manifesto": ("宣言主张",
                          "## 我们的主张\n版式：宣言主张\n- 客户第一：一切以客户价值为先\n- 长期主义：不赚快钱\n- 持续创新：拒绝守成\n- 诚信为本：言行如一\n",
                          ["01", "长期主义"]),
            "casestudy": ("案例剖析",
                          "## 某制造企业案例剖析\n版式：案例剖析\n- 订单激增导致排产混乱、交期频繁延误\n- 引入智能排产系统、打通上下游数据\n- 交期准时率从 70% 提升到 98%\n",
                          ["round2SameRect", "挑战"]),
            "agendarail": ("议程目录",
                           "## 分享安排\n版式：议程目录\n- 市场趋势与机遇\n- 产品能力全景\n- 落地实施路径\n- 客户成功案例\n- 商务合作方案\n",
                           ["ellipse", "议程"]),
            "gratitude": ("致谢收束",
                          "## 写在最后\n版式：致谢收束\n- 感谢聆听\n- 期待与您携手同行\n- OwlAgent · 让业务更智能\n",
                          ["感谢聆听", "期待与您携手同行"]),
        }
        for lid, (name, md, marks) in specs.items():
            pages = _parse_outline("交付物", md)["pages"]
            self.assertTrue(pages, "%s 大纲应解析出至少一页" % lid)
            pg = pages[-1]
            got = _decide_layout(pg.get("title", ""), pg.get("bullets", []),
                                 forced=pg.get("layout_hint"))[0]
            self.assertEqual(got, lid, "「版式：%s」应解析并判成 %s（实际 %s）" % (name, lid, got))
            data = markdown_to_pptx("交付物", md, with_images=False)
            Presentation(_io.BytesIO(data))  # 能重开＝文件没坏
            slide_xml = self._slide_xml(data)
            self.assertNotIn("<a:tbl", slide_xml, "%s 叙述页不该混进原生表格" % lid)
            for mk in marks:
                self.assertIn(mk, slide_xml, "%s 应渲出标志『%s』" % (lid, mk))


class TestNewLayoutsAutoSelectByContent(unittest.TestCase):
    """新版式「做 PPT 时也按内容自动调用」正 / 负样本钉死（用户 2026-07-11「新增的新版式，制作 PPT 的时候也会
    和之前的旧版式一样，根据 PPT 内容自动调用吗」）——答案：**信号最清晰的那批已接进内容自动判定**，和老版式一样
    按页标题内容自动选中；数据图表类与卡片风格类刻意留在「显式点名 / 在线编辑切」两条路（前者要真数据形状、会与既有
    数据版式抢形状，后者只是同一「罗列要点」的视觉皮肤、无独特内容信号）。

    同口径钉死三件事：
      ①**正例·按内容自动命中**——23 种（叙述·收尾 10 + 流程·结构 8 + 对比 5）只要页标题含各自专属独特词、且段数
        装得下，_decide_layout **不给 forced** 就自动判成该版式（真做到「按内容自动调用」，与老版式同一套 _decide_layout）。
      ②**负例·中性内容不误抢**——数据·图表 10 + 卡片·要点 10 + 对比 / 结构里天生与既有版式撞形状的 7 种
        （对照表 / 抉择卡 / 分级对比 / 谱系定位 / 取舍权衡 / 网格矩阵 / 阶段推进），中性标题下**绝不自动命中**、
        仍走既有版式；它们只经「显式点名 / 面板挑」渲出（可渲性已由各自 …Extra 用例经强制路钉死），即"故意不自动"非"坏了 / 漏了"。
      ③**全链·真出片**——每个自动命中的版式，喂"标题含触发词、无「版式：X」指令"的大纲，经 markdown_to_pptx 都能
        装出可重开的 .pptx，且解析出的页仍自动判成该版式（parse→decide 端到端不掉链）。"""

    # 正例：(含专属触发词的页标题, 段数, 期望按内容自动命中的版式 id)——标题均刻意避开既有版式关键词与时间线路由词
    _AUTO = (
        # —— 叙述·收尾 10 ——
        ("感谢聆听与一路支持", 3, "gratitude"),
        ("现在就开始行动", 3, "cta"),
        ("联系方式", 4, "contact"),
        ("本章要点回顾", 4, "recap"),
        ("我们的未来愿景展望", 3, "vision"),
        ("产品故事弧线", 4, "story"),
        ("我们的品牌宣言", 3, "manifesto"),
        ("某制造企业案例剖析", 3, "casestudy"),
        ("今日分享议程", 5, "agendarail"),
        ("创始人物名片", 2, "profile"),
        # —— 流程·结构 8 ——
        ("系统上线蛇形流程", 5, "snake"),
        ("跨部门协作泳道流程", 3, "swimlane"),
        ("质量问题鱼骨图", 4, "fishbone"),
        ("数据处理流水线", 4, "pipeline"),
        ("平台系统分层架构", 4, "layers"),
        ("产品知识思维导图", 4, "mindmap"),
        ("生态伙伴关系网络", 4, "network"),
        ("投放渠道分支决策", 3, "branch"),
        # —— 对比（两方对峙）5 ——
        ("自研与采购的利弊", 2, "proscons"),
        ("成本与体验的天平权衡", 2, "scalebalance"),
        ("两强方案正面对决", 2, "versus"),
        ("多头与空头针锋相对", 2, "clash"),
        ("一分为二地看这件事", 2, "splitpanel"),
    )

    @staticmethod
    def _pts(n):
        return [{"text": "选项%d：要点甲、要点乙、要点丙" % (i + 1), "level": 0} for i in range(n)]

    # 全链渲染用的正文：**纯散句、无阿拉伯 / 中文数字、无「标签：数值」形**——否则大纲解析器会把 "要点1：…" 里的
    #  "1" 当成数据卡（stat）/条形（bar）挂上去，让整页被判成 stats/bars、盖过标题关键词的自动判定（那是测试数据要
    #  避开的坑：真叙述 / 收尾页本就不长成"要点1：数值"）。这几句刻意不含任何版式触发词，各条互不相同免被去重合并。
    _PROSE = (
        "把该讲的内容都讲清楚",
        "补充与之相关的具体说明",
        "展开必要而细致的说明",
        "给出便于理解的那个示例",
        "说明它在实际中的用处",
        "对前面内容做出简短小结",
        "回应大家普遍关注的点",
        "交代与此相关的背景情况",
    )

    @classmethod
    def _md(cls, title, n):
        body = "\n".join("- " + cls._PROSE[i] for i in range(n))
        return "## %s\n%s\n" % (title, body)

    def test_new_layouts_auto_select_by_title_content(self):
        # 正例：标题含专属触发词 + 段数装得下 → **无需 forced** 就自动判成该版式（与老版式同一套 _decide_layout 内容判定）
        for title, k, expect in self._AUTO:
            got = _decide_layout(title, self._pts(k))[0]
            self.assertEqual(got, expect,
                             "标题「%s」(%d 段) 应按内容自动命中版式「%s」（实际「%s」）" % (title, k, expect, got))

    def test_auto_triggers_are_23_and_in_catalog(self):
        # 钉死「清晰信号子集＝23 种」：叙述 10 + 结构 8 + 对比 5，且都是版式目录里真能渲的 id（在线编辑面板也挑得到）
        ids = [e[2] for e in self._AUTO]
        self.assertEqual(len(ids), 23, "自动命中子集应恰为 23 种")
        self.assertEqual(len(set(ids)), 23, "自动命中版式 id 不应重复")
        cat = {e["id"] for e in ppt_layout_catalog()}
        for lid in ids:
            self.assertIn(lid, cat, "自动版式 %s 必须同时在版式目录里（面板可挑）" % lid)

    def test_neutral_title_never_hits_auto_layouts(self):
        # 零回归：中性标题「本页要点」在 2~8 段下，绝不落进这 23 种自动版式（专属触发词才命中，普通页一律不误抢）
        auto_ids = {e[2] for e in self._AUTO}
        for k in (2, 3, 4, 5, 6, 7, 8):
            got = _decide_layout("本页要点", self._pts(k))[0]
            self.assertNotIn(got, auto_ids, "中性标题不该被自动版式抢走（%d 段实际 %s）" % (k, got))

    def test_data_card_and_collision_variants_stay_forced_only(self):
        # 负例：数据·图表 10 + 卡片·要点 10 + 对比 / 结构里撞形状的 7（对照表 / 抉择卡 / 分级对比 / 谱系定位 /
        #  取舍权衡 / 网格矩阵 / 阶段推进）——这 27 种**故意不接**内容自动判定，中性内容下绝不自动命中
        #  （可渲性已由各自 …Extra 用例经强制路钉死；此处只证"不会被内容自动抢走"）。
        compare_auto = {"versus", "proscons", "scalebalance", "splitpanel", "clash"}
        flow_auto = {"snake", "swimlane", "fishbone", "pipeline", "layers", "mindmap", "network", "branch"}
        excluded = set()
        excluded |= {e[0] for e in TestDataLayoutsExtra._NEW}                    # 数据·图表 10
        excluded |= {e[0] for e in TestCardLayoutsExtra._NEW}                    # 卡片·要点 10
        excluded |= {e[0] for e in TestCompareLayoutsExtra._NEW} - compare_auto  # 对比里没接的 5
        excluded |= {e[0] for e in TestFlowLayoutsExtra._NEW} - flow_auto        # 结构里没接的 2
        self.assertEqual(len(excluded), 27, "故意不自动的应为 数据10 + 卡片10 + 对比5 + 结构2 ＝ 27 种")
        # 也确认没有一个"自动子集"的 id 混进了"排除集"（两套彼此不相交，避免自相矛盾）
        self.assertEqual(excluded & {e[2] for e in self._AUTO}, set(), "自动子集与排除集必须互斥")
        for title in ("本页要点", "内容要点", "关键信息"):
            for k in (2, 3, 4, 5, 6):
                got = _decide_layout(title, self._pts(k))[0]
                self.assertNotIn(got, excluded,
                                 "「%s」(%d 段) 不该被留作强制路的版式自动抢走（实际 %s）" % (title, k, got))

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_auto_layouts_whole_chain_render_valid_pptx(self):
        import io as _io

        from pptx import Presentation

        for title, k, expect in self._AUTO:
            md = self._md(title, k)
            pages = _parse_outline("交付物", md)["pages"]
            self.assertTrue(pages, "「%s」大纲应解析出至少一页" % title)
            pg = pages[-1]
            got = _decide_layout(pg.get("title", ""), pg.get("bullets", []),
                                 forced=pg.get("layout_hint"))[0]
            self.assertEqual(got, expect,
                             "无「版式：X」指令时，「%s」解析后仍应按内容自动判成「%s」（实际「%s」）"
                             % (title, expect, got))
            data = markdown_to_pptx("交付物", md, with_images=False)
            Presentation(_io.BytesIO(data))  # 能重开＝文件没坏
            self.assertGreater(len(data), 0, "「%s」应产出非空 .pptx" % title)


class TestStyleCatalog(unittest.TestCase):
    """命名主题（「风格」）目录回归——把「前端『风格』下拉铺开全部内置主题」的数据契约钉死（用户 2026-07-09）。

    ppt_style_catalog() 给前端一份**全部内置主题**的目录（每项 {name, light, group}），下拉选中后把 name 原样当
    style 回传，_pick_theme **按名精确命中**该主题。钉死：目录=全部 _THEMES、顺序一致、每次独立副本、且**目录里每个
    名字都能被 _pick_theme 精确点名命中同名主题**（下拉↔选中闭环自洽，绝不给一个「选了不生效」的风格）。"""

    def test_style_catalog_covers_all_themes_in_order(self):
        cat = ppt_style_catalog()
        self.assertEqual([e["name"] for e in cat], [th["name"] for th in _THEMES],
                         "风格目录＝全部内置主题、且顺序与 _THEMES 一致（具体/强烈在前）")
        for e in cat:
            for k in ("name", "light", "group"):
                self.assertIn(k, e, "每项都要有 %s 字段" % k)
            self.assertTrue(str(e["name"]).strip(), "每个风格都要有名字")
            self.assertIsInstance(e["light"], bool)
            self.assertEqual(e["group"], "浅色系" if e["light"] else "深色系", "分组按深浅归")

    def test_style_catalog_returns_independent_copy(self):
        a = ppt_style_catalog()
        b = ppt_style_catalog()
        a[0]["name"] = "PWNED"
        a.append({"name": "x", "light": True, "group": "x"})
        self.assertNotEqual(b[0]["name"], "PWNED", "改动一次返回值绝不能污染下一次返回")
        self.assertNotEqual(len(a), len(b), "两次返回是独立列表副本")

    def test_every_catalog_style_is_pickable_by_exact_name(self):
        # 闭环自洽：目录里每个名字，_pick_theme 按名精确点名都得回**同名**主题——绝不出现「下拉能选、选了不生效」。
        for e in ppt_style_catalog():
            got = _pick_theme("任意标题", "任意正文", e["name"])
            self.assertIsNotNone(got, f"下拉里的「{e['name']}」必须能被点名命中")
            self.assertEqual(got["name"], e["name"], f"点名「{e['name']}」必须精确命中同名主题")
            self.assertEqual(bool(got["light"]), e["light"], f"{e['name']} 深浅须与目录一致")

    def test_no_duplicate_style_names(self):
        names = [e["name"] for e in ppt_style_catalog()]
        self.assertEqual(len(names), len(set(names)), "风格目录里主题名不重复（下拉按名精确命中的前提）")


class TestSkipTocDeckOption(unittest.TestCase):
    """用户 2026-07-12「目录页也可以删除」：markdown_to_pptx(skip_toc=True) ＝这份**不排目录页**。

    目录页本由系统按 ≥2 节自动排——逐页角色 role_sink 里留一条 {"role":"toc"}、并真出一页标着「目录」的幻灯片。
    skip_toc=True 时 ≥2 节也**不排**：role_sink 里不留 toc、也不多那一页，其余封面/内容页/结尾一字不动。
    默认 skip_toc=False 逐字节维持旧行为（零回归）。在线编辑右击目录缩略图「删除目录页」，翻的就是这个开关。"""

    # 三节内容（≥2 节 → 默认会排目录页），正文里没有任何一处出现「目录」二字，好让「目录页头」判定干净不误伤。
    _MD = (
        "# 年度经营方案\n让增长看得见\n"
        "## 一、市场概况\n- 规模持续扩大\n- 竞争加剧\n"
        "## 二、增长策略\n- 聚焦核心客户\n- 提升复购\n"
        "## 三、执行计划\n- 分季度推进\n- 责任到人"
    )

    @staticmethod
    def _has_toc_header(data) -> bool:
        """渲好的 .pptx 里有没有「一页的某个文本框正文恰好＝目录」——即真出了目录页页头。"""
        import io
        from pptx import Presentation

        prs = Presentation(io.BytesIO(data))
        for slide in prs.slides:
            for sh in slide.shapes:
                try:
                    if sh.has_text_frame and sh.text_frame.text.strip() == "目录":
                        return True
                except Exception:  # noqa: BLE001
                    pass
        return False

    @staticmethod
    def _slide_count(data) -> int:
        import io
        from pptx import Presentation

        return len(Presentation(io.BytesIO(data)).slides)

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_default_generates_toc_slide_and_role(self):
        # 默认（skip_toc 缺省=False）：≥2 节 → 逐页角色里有一条 toc、且真出一页标着「目录」（旧行为零回归）
        roles = []
        data = markdown_to_pptx("年度经营方案", self._MD, with_images=False, role_sink=roles)
        self.assertIn({"role": "toc"}, roles, "≥2 节默认排目录页：role_sink 里应有一条 {'role':'toc'}")
        self.assertTrue(self._has_toc_header(data), "默认应真出一页页头写着「目录」的幻灯片")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_skip_toc_omits_toc_slide_and_role(self):
        # skip_toc=True：≥2 节也不排目录——role_sink 不留 toc、也没有那页「目录」
        roles = []
        data = markdown_to_pptx("年度经营方案", self._MD, with_images=False, role_sink=roles, skip_toc=True)
        self.assertNotIn({"role": "toc"}, roles, "skip_toc=True：role_sink 里绝不留 toc 角色")
        self.assertFalse(self._has_toc_header(data), "skip_toc=True：不该再有「目录」那一页")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_skip_toc_removes_exactly_one_slide_rest_intact(self):
        # 删目录＝只少那一页：开/关两版页数正好差 1（封面/内容页/结尾一页不多不少）、内容页角色数不变
        roles_on, roles_off = [], []
        d_on = markdown_to_pptx("年度经营方案", self._MD, with_images=False, role_sink=roles_on)
        d_off = markdown_to_pptx("年度经营方案", self._MD, with_images=False, role_sink=roles_off, skip_toc=True)
        self.assertEqual(self._slide_count(d_on) - self._slide_count(d_off), 1, "删目录只少一页（其余封面/内容/结尾原样）")
        content_on = [r for r in roles_on if r.get("role") == "content"]
        content_off = [r for r in roles_off if r.get("role") == "content"]
        self.assertEqual(len(content_on), len(content_off), "内容页角色数不因删目录而变（只少 toc 那条）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_single_section_deck_unaffected(self):
        # 只有 1 节的 PPT 本就不排目录（<2 节）：skip_toc 开不开都一样、都无 toc（不误伤、不多此一举）
        one = "# 简报\n就一节\n## 唯一章节\n- 要点一\n- 要点二"
        roles_a, roles_b = [], []
        markdown_to_pptx("简报", one, with_images=False, role_sink=roles_a)
        markdown_to_pptx("简报", one, with_images=False, role_sink=roles_b, skip_toc=True)
        self.assertNotIn({"role": "toc"}, roles_a, "单节 PPT 本就无目录页（<2 节）")
        self.assertNotIn({"role": "toc"}, roles_b, "单节 PPT 开了 skip_toc 也一样无目录（不无中生有）")


class TestCoverAlignDeckOption(unittest.TestCase):
    """用户 2026-07-12「第一页可以更改三个排版：靠左/居中/靠右」：markdown_to_pptx(cover_align=...) 定封面标题的排版。

    "left"＝封面标题/鎏金条靠左、"center"＝居中、"right"＝靠右；显式指定就**盖过**引擎按背景重心的自动判断。
    默认 "auto" ＝维持自动（短标题居中）、逐字节零回归。在线编辑选中封面右键就能切这三档。"""

    _TITLE = "年度经营方案"  # 短标题（显示字 <13）：auto 恒居中——好把「显式三选盖过自动」钉干净
    _MD = "## 一、市场概况\n- 规模持续扩大\n- 竞争加剧\n## 二、增长策略\n- 聚焦核心客户\n- 提升复购"

    @staticmethod
    def _cover_title_align(data):
        """渲好的 .pptx 里找到封面大标题框（name='owl:cover_title'），返回它首段的对齐（PP_ALIGN 或 None）。"""
        import io
        from pptx import Presentation

        prs = Presentation(io.BytesIO(data))
        for slide in prs.slides:
            for sh in slide.shapes:
                if getattr(sh, "name", "") == "owl:cover_title":
                    return sh.text_frame.paragraphs[0].alignment
        return None

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_explicit_left_center_right_align_cover_title(self):
        # 显式三选：封面大标题真按 靠左/居中/靠右 落
        from pptx.enum.text import PP_ALIGN

        d_left = markdown_to_pptx(self._TITLE, self._MD, with_images=False, cover_align="left")
        d_center = markdown_to_pptx(self._TITLE, self._MD, with_images=False, cover_align="center")
        d_right = markdown_to_pptx(self._TITLE, self._MD, with_images=False, cover_align="right")
        self.assertEqual(self._cover_title_align(d_left), PP_ALIGN.LEFT, "cover_align=left → 封面标题靠左")
        self.assertEqual(self._cover_title_align(d_center), PP_ALIGN.CENTER, "cover_align=center → 封面标题居中")
        self.assertEqual(self._cover_title_align(d_right), PP_ALIGN.RIGHT, "cover_align=right → 封面标题靠右")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_auto_matches_default_zero_regression(self):
        # "auto" ＝不传参：同一封面排版（短标题居中）——逐字节零回归的凭据
        from pptx.enum.text import PP_ALIGN

        d_default = markdown_to_pptx(self._TITLE, self._MD, with_images=False)  # 不传 cover_align
        d_auto = markdown_to_pptx(self._TITLE, self._MD, with_images=False, cover_align="auto")
        self.assertEqual(self._cover_title_align(d_default), self._cover_title_align(d_auto),
                         "cover_align='auto' 与不传参一致（维持自动判断·零回归）")
        self.assertEqual(self._cover_title_align(d_auto), PP_ALIGN.CENTER, "短标题 auto → 居中（既有默认行为不变）")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_unknown_value_falls_back_to_auto(self):
        # 冗余健壮：给个不认得的值（空串/乱码）不该崩、也不乱对齐——落回 auto（短标题＝居中）
        from pptx.enum.text import PP_ALIGN

        d = markdown_to_pptx(self._TITLE, self._MD, with_images=False, cover_align="bogus")
        self.assertEqual(self._cover_title_align(d), PP_ALIGN.CENTER, "认不得的 cover_align 值 → 落回 auto（短标题居中·不崩不乱排）")


def _t128_ppt_png(w: int = 600, h: int = 400) -> bytes:
    """造一张**真·合法 PNG**（含正确 CRC）——T128 配图用例绝不用假字节测真功能。"""
    import struct as _st
    import zlib as _zl

    def chunk(typ, data):
        c = typ + data
        return _st.pack(">I", len(data)) + c + _st.pack(">I", _zl.crc32(c) & 0xFFFFFFFF)

    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = _st.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + b"\x80\x40\x20" * w for _ in range(h))
    return sig + chunk(b"IHDR", ihdr) + chunk(b"IDAT", _zl.compress(raw)) + chunk(b"IEND", b"")



# ======================== T128·四格式嵌图（PPT 档） ========================

class TestPptxEmbeddedImages(unittest.TestCase):
    """门禁：`![说明](图的位置)` 在 PPT 里必须**单独成页、整幅放进版心**（T128）。

    ★铁律 0：背景图可裁（那只是氛围），**用户正文配图一个像素都不能裁**——那是内容，裁了就是丢数据；
      故配图走 place_contain_picture（contain，不写 srcRect），绝不复用会裁切的 place_cover_picture。
    ★绝不丢产出：pages ↔ markdown 往返不许把整页图弄丢（在线编辑「结构化表单 → 重渲」走的就是这条路）。
    ★JSON 安全：pages 要序列化发给前端面板，里面只许放 {"ref","alt"}，混进图片字节当场炸。
    """

    def setUp(self):
        import tempfile

        from owlagent_engine import docimages

        self._d = docimages
        self.tmp = tempfile.mkdtemp(prefix="owl-t128-ppt-")
        self._old = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        self.p = os.path.join(self.tmp, "a.png")
        with open(self.p, "wb") as f:
            f.write(_t128_ppt_png(600, 400))
        docimages.reset_ledger()
        docimages.reset_generated()

    def tearDown(self):
        if self._old is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old
        self._d.reset_ledger()
        self._d.reset_generated()

    @staticmethod
    def _slide_xmls(data):
        import io as _io
        import re as _re
        import zipfile as _zf

        z = _zf.ZipFile(_io.BytesIO(data))
        return {n: z.read(n).decode("utf-8", "ignore")
                for n in z.namelist() if _re.match(r"ppt/slides/slide\d+\.xml$", n)}

    def _md(self):
        return "# 演示\n副标题一句\n\n## 效果\n\n![流程](%s)\n\n## 收尾\n- 一条要点\n- 两条要点\n" % self.p

    # —— 解析层（不需要 python-pptx）——
    def test_outline_collects_images_json_safe(self):
        """★页里挂上配图，且**只放 {ref,alt} 纯 JSON**（pages 要序列化发前端在线编辑面板）。"""
        import json

        from owlagent_engine import docimages

        md, pool = docimages.resolve_all(self._md())
        docimages.set_pool(pool)
        outline = _parse_outline("演示", md)
        pages = outline["pages"]
        got = [pg for pg in pages if pg.get("image")]
        self.assertEqual(len(got), 1, "配图必须单独成一页")
        self.assertEqual(got[0]["image"], {"ref": self.p, "alt": "流程"})
        json.dumps(annotate_pages_layout("演示", pages))  # 混进 bytes 这里当场炸

    def test_image_page_is_locked(self):
        """有图页同表格页：只让改文字、不许换版式。"""
        from owlagent_engine import docimages

        md, pool = docimages.resolve_all(self._md())
        docimages.set_pool(pool)
        pages = annotate_pages_layout("演示", _parse_outline("演示", md)["pages"])
        self.assertTrue([pg for pg in pages if pg.get("image") and pg.get("locked")], "配图页必须锁版式")

    def test_roundtrip_does_not_lose_images(self):
        """★往返不丢：pages → markdown → pages，配图一张不少（在线编辑重渲走的就是这条）。"""
        from owlagent_engine import docimages
        from owlagent_engine.pptxgen import pages_to_markdown

        md, pool = docimages.resolve_all(self._md())
        docimages.set_pool(pool)
        pages = _parse_outline("演示", md)["pages"]
        back = pages_to_markdown(pages)
        self.assertIn("![流程](%s)" % self.p, back, "逆序列化必须把图写回去，否则重渲整页图就没了")
        md2, pool2 = docimages.resolve_all(back)
        docimages.set_pool(pool2)
        pages2 = _parse_outline("演示", md2)["pages"]
        self.assertEqual([pg["image"] for pg in pages if pg.get("image")],
                         [pg["image"] for pg in pages2 if pg.get("image")])

    def test_no_prescan_no_image_page_zero_regression(self):
        """零回归：没预解析（老路径直接调 _parse_outline）→ 一张图都不抽，行为逐字不变。"""
        from owlagent_engine import docimages

        docimages.set_pool({})
        pages = _parse_outline("演示", self._md())["pages"]
        self.assertFalse([pg for pg in pages if pg.get("image")])

    # —— 渲染层 ——
    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_pptx_page_has_content_picture_not_cropped(self):
        """★卡片验收②：该页含 picture shape；且它**不是**满幅背景图、**没有** srcRect（＝一个像素都没裁）。"""
        import io as _io
        import re as _re
        import zipfile as _zf

        data = markdown_to_pptx("演示", self._md(), with_images=False)
        with open(self.p, "rb") as _f:
            _src = _f.read()
        with _zf.ZipFile(_io.BytesIO(data)) as _z:
            self.assertIn(_src, [_z.read(n) for n in _z.namelist() if n.startswith("ppt/media/")],
                          "包里必须真有用户那张图的原始字节，而不是别的什么图")
        xmls = self._slide_xmls(data)
        hit = None
        for n, xml in sorted(xmls.items()):
            if "<p:pic>" in xml and "效果" in xml:
                hit = xml
                break
        self.assertIsNotNone(hit, "配图页上必须真有一个 picture shape")
        pics = _re.findall(r"<p:pic>.*?</p:pic>", hit, _re.S)
        self.assertEqual(len(pics), 1, "配图页就一张图")
        self.assertNotIn('<a:ext cx="%d" cy="%d"' % (SLIDE_W, SLIDE_H), pics[0], "内容图绝不能画成满幅背景")
        self.assertNotIn("<a:srcRect", pics[0], "contain 不裁切——绝不写 srcRect（那是 cover 的裁切属性）")
        self.assertIn("流程", hit, "alt 当图注落在图下方，文字仍在")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_unreachable_image_does_not_create_blank_page(self):
        """★取不到（内网地址）→ 不多也不少一页，且那页仍有文字内容（绝不留一页空白）。"""
        from owlagent_engine import net

        md_ok = "# 演示\n副标题\n\n## 效果\n- 一条要点\n\n## 收尾\n- 一条要点\n"
        base = len(self._slide_xmls(markdown_to_pptx("演示", md_ok, with_images=False)))
        with mock.patch.object(net, "is_safe_url", return_value=False):
            md_bad = "# 演示\n副标题\n\n## 效果\n- 一条要点\n\n![效果图](http://10.0.0.1/x.png)\n\n## 收尾\n- 一条要点\n"
            xmls = self._slide_xmls(markdown_to_pptx("演示", md_bad, with_images=False))
        self.assertEqual(len(xmls), base, "取不到图不该凭空多出一页（更不该是空白页）")
        self.assertIn("效果图", "".join(xmls.values()), "退回成文字，绝不把这一行整个吞掉")

    @unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
    def test_no_images_path_still_pure_gradient(self):
        """零回归护栏：不生图时整套仍是纯渐变底——内容配图绝不能画成满幅（画满幅这条当场红）。"""
        import re as _re

        xmls = self._slide_xmls(markdown_to_pptx("演示", self._md(), with_images=False))
        needle = '<a:ext cx="%d" cy="%d"' % (SLIDE_W, SLIDE_H)
        for n, xml in xmls.items():
            self.assertFalse(any(needle in pic for pic in _re.findall(r"<p:pic>.*?</p:pic>", xml, _re.S)),
                             f"{n} 不生图时不该出现整页背景图（配图必须落在版心矩形里）")


if __name__ == "__main__":
    unittest.main()
