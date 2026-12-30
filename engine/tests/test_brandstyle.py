# -*- coding: utf-8 -*-
"""门禁（模块 E·开发文档第七章）：品牌风格中枢 brandstyle.py 的装配契约——
取后端下发的 brandStyle，在「出图/出稿入口」一处装配成设计令牌（落点单一），各生成器只消费。

钉死的铁律：
  · §7.2 主开关：enabled 决定是否套品牌色/字体/LOGO/调性；
  · §7.4 任务判定：只有"设计/视觉类"提示词才 is_design_image（画只猫不染品牌色）；
  · §7.5 来源水印：独立子开关、默认关、与品牌主题相互独立；关→返回 None（零回归）；
  · §7.3 落点单一：doc_tokens 只在 make_document 出稿区间内（_DOC_ACTIVE）才返回，其它路径拿不到（绝不误染聊天存档）。
全程纯函数/模块级状态，无并发（引擎每条消息一个进程）。每个用例自管 set_brand_style 注入与复位。
"""
import json
import unittest

from owlagent_engine import brandstyle


# 与出厂种子(apps/backend/seed/brand-style.json)同源的一组品牌色/字体，便于和真实默认对齐。
_FULL_CFG = {
    "enabled": True,
    "colors": {"deep": "#163A7A", "brand": "#1E4A92", "gold": "#F2B91F"},
    "fonts": {"zh": "思源黑体", "en": "Montserrat"},
    "tone": "稳重专业、值得信赖",
    "voice": "云栖科技 · 让智能触手可及",
    "forbidden": ["低俗", "夸大宣传", "山寨感"],
}


class TestBrandStyleCore(unittest.TestCase):
    def tearDown(self):
        brandstyle.set_brand_style(None)  # 复位，绝不漏到别的用例（模块级状态）
        brandstyle.set_batch_target(0)    # 批量目标也复位，绝不漏到别的用例

    # —— §7.2 主开关 ——
    def test_disabled_when_not_injected(self):
        brandstyle.set_brand_style(None)
        self.assertFalse(brandstyle.enabled())
        self.assertEqual(brandstyle.image_clause(), "")
        self.assertIsNone(brandstyle.watermark())
        self.assertIsNone(brandstyle.brand_hex())

    def test_enabled_flag_respected(self):
        brandstyle.set_brand_style({**_FULL_CFG, "enabled": False})
        self.assertFalse(brandstyle.enabled())          # 主题关
        self.assertEqual(brandstyle.image_clause(), "")  # 关了不出品牌子句
        brandstyle.set_brand_style(_FULL_CFG)
        self.assertTrue(brandstyle.enabled())

    # —— 颜色规范化 ——
    def test_hex_normalization(self):
        self.assertEqual(brandstyle._norm_hex("1e4a92"), "#1E4A92")   # 无 # / 小写 → 补 #、大写
        self.assertEqual(brandstyle._norm_hex("#F2b91F"), "#F2B91F")
        self.assertIsNone(brandstyle._norm_hex("不是颜色"))
        self.assertIsNone(brandstyle._norm_hex(None))

    def test_brand_deep_gold(self):
        brandstyle.set_brand_style(_FULL_CFG)
        self.assertEqual(brandstyle.brand_hex(), "#1E4A92")
        self.assertEqual(brandstyle.deep_hex(), "#163A7A")
        self.assertEqual(brandstyle.gold_hex(), "#F2B91F")

    def test_brand_hex_falls_back_to_deep(self):
        brandstyle.set_brand_style({"enabled": True, "colors": {"deep": "#163A7A"}})
        self.assertEqual(brandstyle.brand_hex(), "#163A7A")  # 缺主色取深色兜底

    def test_fonts(self):
        brandstyle.set_brand_style(_FULL_CFG)
        self.assertEqual(brandstyle.fonts(), {"zh": "思源黑体", "en": "Montserrat"})
        brandstyle.set_brand_style({"enabled": True, "fonts": {"zh": "思源黑体"}})
        self.assertEqual(brandstyle.fonts(), {"zh": "思源黑体"})  # 缺字段不返回该键

    # —— §7.4 任务类型判定 ——
    def test_is_design_image_hits_keywords(self):
        for p in ("帮我做张海报", "设计一个 poster", "公司主视觉 KV", "活动封面图", "朋友圈推广图", "易拉宝展架"):
            self.assertTrue(brandstyle.is_design_image(p), p)

    def test_is_design_image_misses_ordinary(self):
        for p in ("画一只在窗台晒太阳的橘猫", "生成一张星空夜景", "来张写实的山水风景", ""):
            self.assertFalse(brandstyle.is_design_image(p), p)

    # —— §7.4 会话级设计意图（用户 2026-07-05 真机：批量海报里模型给单张写的 prompt 漏了「海报」字样 → LOGO 中途掉）——
    #     把“是不是设计任务”从“模型给单张的转述”上抬到“本轮用户实质请求”，续写（继续/接着画）也继承意图。
    _KEYWORDLESS = "国潮插画风格，大红与描金配色，一条盘旋的金龙腾于祥云之间，庄重喜庆。"  # 单看不含任何设计关键词

    def test_keywordless_prompt_is_not_design_alone(self):
        # 自证前提：这条 prompt 单看确实判不出是设计类（正是批量里会漏 LOGO 的那种）
        self.assertFalse(brandstyle.is_design_image(self._KEYWORDLESS))

    def test_session_design_from_texts_direct_request(self):
        self.assertTrue(brandstyle.session_design_from_texts(["设计100张记录中国品牌栏目的海报，完全不同风格"]))
        self.assertFalse(brandstyle.session_design_from_texts(["帮我画一只橘猫"]))
        self.assertFalse(brandstyle.session_design_from_texts([]))
        self.assertFalse(brandstyle.session_design_from_texts(None))

    def test_logo_safe_area_clause_keeps_all_content_away(self):
        clause = brandstyle.logo_safe_area_clause("设计一张品牌宣传海报")
        for text in ("标题", "文字", "图标", "装饰", "主体", "连续的背景", "左上角", "不要画 LOGO"):
            self.assertIn(text, clause)
        self.assertLess(len(clause), 110, "海报只追加一条简短避让规则，不再叠长提示")
        for banned in ("【品牌规范】", "【画面质感要求】", "预留", "那块区域", "四分之一宽", "顶部约 15%", "15% 高"):
            self.assertNotIn(banned, clause)
        self.assertEqual(brandstyle.logo_safe_area_clause("画一只橘猫"), "")

    def test_session_design_inherits_through_continue_cues(self):
        # 「设计海报」→「继续」→「继续」：最新实质请求仍是海报 → 整轮算设计会话（续写批次不掉 LOGO）
        self.assertTrue(brandstyle.session_design_from_texts(["设计一批开业海报", "继续", "继续"]))
        self.assertTrue(brandstyle.session_design_from_texts(["设计一批开业海报", "接着画", "下一批"]))
        # 「设计海报」→「继续」→「画只猫」：最新实质请求是猫 → 非设计会话（那只猫绝不硬套品牌）
        self.assertFalse(brandstyle.session_design_from_texts(["设计一批开业海报", "继续", "帮我画一只橘猫"]))
        # 全是承接口令、或只有非设计请求 → False（保守不误套）
        self.assertFalse(brandstyle.session_design_from_texts(["继续", "接着"]))

    def test_continue_cue_only_short_pure_cues(self):
        self.assertTrue(brandstyle._is_continue_cue("继续"))
        self.assertTrue(brandstyle._is_continue_cue("接着画"))
        self.assertFalse(brandstyle._is_continue_cue("继续设计一张双十一促销海报"))  # 带实质内容、且这句本就含设计词
        self.assertFalse(brandstyle._is_continue_cue(""))

    # —— 批量出图目标张数（用户 2026-07-05 真机：连续设计 95 张海报，做一两张就自停、要不断提醒）——
    #     供 agent 在模型做几张就停时自动接着做完；与 session_design 同一套「找最新实质请求」口径。
    def test_parse_img_count_picks_largest(self):
        self.assertEqual(brandstyle._parse_img_count("把剩下的95张全部设计发我"), 95)
        self.assertEqual(brandstyle._parse_img_count("先来 3 张看看"), 3)
        self.assertEqual(brandstyle._parse_img_count("做10个封面和5张海报"), 10)  # 取最大
        self.assertEqual(brandstyle._parse_img_count("帮我设计一张海报"), 0)      # 中文「一」不强求
        self.assertEqual(brandstyle._parse_img_count("随便画点东西"), 0)

    def test_batch_target_real_95_poster_request(self):
        # 用户真机原话：明确「95 张」＋「海报」＋「一张一张」→ 目标 95（agent 会一张张接着做到 95）
        real = "把剩下的95张全部设计发我，和代理商有关的都改成经销商。已经设计过的风格和内容不要重复设计了，一张一张海报设计发我"
        self.assertEqual(brandstyle.batch_design_target_from_texts([real]), 95)

    def test_batch_target_inherits_through_continue_cues(self):
        # 「设计95张海报」→「继续」→「接着画」：最新实质请求仍是那条 → 目标 95（续写批次不丢目标）
        self.assertEqual(brandstyle.batch_design_target_from_texts(["设计95张海报", "继续", "接着画"]), 95)

    def test_batch_target_all_cue_returns_sentinel(self):
        # 要「一整批全做完」但没给准数 → -1（靠模型自然收尾＋上限兜底，不靠张数闸停）
        self.assertEqual(brandstyle.batch_design_target_from_texts(["把这一套开业海报全部设计出来"]), -1)
        self.assertEqual(brandstyle.batch_design_target_from_texts(["一张一张地把海报都画出来"]), -1)

    def test_batch_target_zero_is_the_zero_regression_gate(self):
        # 非批量 / 非设计 / 判不出 → 0：agent 绝不自动接续，行为与旧版逐字节一致（这是零回归的关键闸）
        self.assertEqual(brandstyle.batch_design_target_from_texts(["帮我设计一张海报"]), 0)   # 单张设计
        self.assertEqual(brandstyle.batch_design_target_from_texts(["画一只橘猫"]), 0)         # 非设计
        self.assertEqual(brandstyle.batch_design_target_from_texts(["设计95张海报", "继续", "帮我画只猫"]), 0)  # 最新实质请求转成非设计
        self.assertEqual(brandstyle.batch_design_target_from_texts([]), 0)
        self.assertEqual(brandstyle.batch_design_target_from_texts(None), 0)
        self.assertEqual(brandstyle.batch_design_target_from_texts(["继续", "接着"]), 0)  # 全是承接口令

    def test_set_and_get_batch_target(self):
        brandstyle.set_batch_target(95)
        self.assertEqual(brandstyle.batch_target(), 95)
        brandstyle.set_batch_target(-1)
        self.assertEqual(brandstyle.batch_target(), -1)
        brandstyle.set_batch_target(None)   # 容错：None → 0
        self.assertEqual(brandstyle.batch_target(), 0)
        brandstyle.set_batch_target("坏值")  # 容错：非数 → 0（绝不抛）
        self.assertEqual(brandstyle.batch_target(), 0)

    def test_is_design_context_or_session_or_prompt(self):
        brandstyle.set_brand_style(_FULL_CFG)  # 会先把 _SESSION_DESIGN 复位为 False
        # 会话未置位：只看单张 prompt（与旧版 is_design_image 一致）
        self.assertFalse(brandstyle.session_design())
        self.assertFalse(brandstyle.is_design_context(self._KEYWORDLESS))
        self.assertTrue(brandstyle.is_design_context("做一张海报"))
        # 会话置位（本轮是海报会话）：单张没带设计词也算设计类 → 兜住 LOGO
        brandstyle.set_session_design(True)
        self.assertTrue(brandstyle.session_design())
        self.assertTrue(brandstyle.is_design_context(self._KEYWORDLESS))
        # set_brand_style 会重置会话意图（每条消息一处，绝不漏到下条）
        brandstyle.set_brand_style(_FULL_CFG)
        self.assertFalse(brandstyle.session_design())

    # —— §7.3 出图品牌子句 ——
    def test_image_clause_carries_color_tone_forbidden(self):
        brandstyle.set_brand_style(_FULL_CFG)
        clause = brandstyle.image_clause()
        self.assertIn("【品牌规范】", clause)
        self.assertIn("#1E4A92", clause)          # 品牌主色
        self.assertIn("#F2B91F", clause)          # 强调色（金）
        self.assertIn("#163A7A", clause)          # 深色底（三色齐全，扩散模型才能复刻「深底＋主色＋金强调」）
        self.assertIn("稳重专业", clause)          # 调性
        self.assertIn("低俗", clause)             # 禁用项
        self.assertIn("山寨感", clause)

    def test_image_clause_carries_quality_floor_and_exclusions(self):
        """模型无关的兜底：不论哪个大模型写提示词，都强注入「通用质量底线 + 硬性排除」——
        弱模型全靠这段把水准拉到专业海报、且绝不自己画 LOGO/二维码（那些是生成后合成的）。"""
        brandstyle.set_brand_style(_FULL_CFG)
        clause = brandstyle.image_clause()
        self.assertIn("层次分明", clause)          # 通用质量底线（专业高级、层次分明…）
        self.assertIn("清晰工整", clause)          # 中文清晰工整、不乱码
        self.assertIn("二维码", clause)            # 硬性排除：别自己画 LOGO/二维码
        self.assertIn("LOGO", clause)

    def test_image_clause_carries_shape_and_font(self):
        """造型语言(shape)此前一直没拼进出图子句——正是弱模型最缺的图标/圆角/留白指引；中文字体作气质倾向。"""
        brandstyle.set_brand_style({**_FULL_CFG, "shape": "圆润饱满几何、柔和高光、适度留白"})
        clause = brandstyle.image_clause()
        self.assertIn("造型语言", clause)
        self.assertIn("圆润饱满几何", clause)       # 用户在品牌风格页设的形状语言，原样带进出图
        self.assertIn("思源黑体", clause)           # 中文字体气质倾向

    def test_image_clause_empty_when_disabled(self):
        brandstyle.set_brand_style({**_FULL_CFG, "enabled": False})
        self.assertEqual(brandstyle.image_clause(), "")

    def test_declaration_text(self):
        self.assertIn("品牌风格", brandstyle.declaration())
        self.assertIn("关闭", brandstyle.declaration())  # 可见可关

    # —— §7.5 来源水印（独立子开关、默认关） ——
    def test_watermark_off_by_default(self):
        brandstyle.set_brand_style(_FULL_CFG)           # 主题开、但没配 sourceWatermark
        self.assertIsNone(brandstyle.watermark())       # 默认关 → None（零回归）

    def test_watermark_independent_of_theme(self):
        # 主题关、但水印开 → 仍返回水印（相互独立）
        brandstyle.set_brand_style({
            "enabled": False,
            "sourceWatermark": {"enabled": True, "text": "云栖科技出品", "position": "tr", "opacity": 0.2},
        })
        self.assertFalse(brandstyle.enabled())
        wm = brandstyle.watermark()
        self.assertIsNotNone(wm)
        self.assertEqual(wm["text"], "云栖科技出品")
        self.assertEqual(wm["position"], "tr")
        self.assertAlmostEqual(wm["opacity"], 0.2, places=3)

    def test_watermark_empty_text_is_none(self):
        brandstyle.set_brand_style({"sourceWatermark": {"enabled": True, "text": "   "}})
        self.assertIsNone(brandstyle.watermark())       # 开了但没文字 → 当作没水印

    def test_watermark_position_and_opacity_clamped(self):
        brandstyle.set_brand_style({"sourceWatermark": {"enabled": True, "text": "x", "position": "怪", "opacity": 9}})
        wm = brandstyle.watermark()
        self.assertEqual(wm["position"], "br")          # 非法位置回落右下
        self.assertLessEqual(wm["opacity"], 0.6)        # 过浓收进上限
        brandstyle.set_brand_style({"sourceWatermark": {"enabled": True, "text": "x", "opacity": 0}})
        self.assertGreaterEqual(brandstyle.watermark()["opacity"], 0.04)  # 过淡收进下限

    # —— §7.3 落点单一：doc_tokens 只在出稿区间内返回 ——
    def test_doc_tokens_none_outside_doc_output(self):
        brandstyle.set_brand_style(_FULL_CFG)           # 即使品牌开
        self.assertIsNone(brandstyle.doc_tokens())      # 不在 make_document 出稿区间 → None（聊天存档等绝不染品牌）

    def test_doc_tokens_brand_on_inside_doc_output(self):
        brandstyle.set_brand_style(_FULL_CFG)
        with brandstyle.doc_output():
            self.assertTrue(brandstyle.doc_active())
            tok = brandstyle.doc_tokens()
            self.assertIsNotNone(tok)
            self.assertEqual(tok["title_hex"], "163A7A")   # 深色作标题色、不带 #（OOXML 直接用）
            self.assertEqual(tok["accent_hex"], "1E4A92")  # 主色作强调
            self.assertEqual(tok["gold_hex"], "F2B91F")
            self.assertEqual(tok["font_zh"], "思源黑体")
            self.assertEqual(tok["font_en"], "Montserrat")
            self.assertTrue(tok["footer_line"])            # 页脚品牌线取 voice/tone
        self.assertFalse(brandstyle.doc_active())          # 退出即复位
        self.assertIsNone(brandstyle.doc_tokens())

    def test_doc_tokens_none_when_brand_and_watermark_both_off(self):
        brandstyle.set_brand_style({**_FULL_CFG, "enabled": False})  # 主题关、无水印
        with brandstyle.doc_output():
            self.assertIsNone(brandstyle.doc_tokens())     # 两者全关 → None → 生成器走原逻辑、逐字节零回归

    def test_doc_tokens_watermark_only(self):
        brandstyle.set_brand_style({
            "enabled": False,
            "sourceWatermark": {"enabled": True, "text": "内部资料", "position": "center", "opacity": 0.15},
        })
        with brandstyle.doc_output():
            tok = brandstyle.doc_tokens()
            self.assertIsNotNone(tok)
            self.assertIsNotNone(tok["watermark"])         # 只带水印
            self.assertEqual(tok["watermark"]["text"], "内部资料")
            self.assertIsNone(tok["title_hex"])            # 颜色/字体/LOGO 一律不动
            self.assertIsNone(tok["font_zh"])
            self.assertIsNone(tok["logo"])

    # —— 标准 LOGO 解码 + 品牌 LOGO 标记 ——
    def test_logo_b64_decoded(self):
        import base64 as _b64
        raw = b"\x89PNG\r\n\x1a\n" + b"x" * 120  # >=64 字节才算数
        brandstyle.set_brand_style({"enabled": True, "logoB64": _b64.b64encode(raw).decode("ascii")})
        self.assertTrue(brandstyle.has_logo())
        self.assertEqual(brandstyle.logo_bytes(), raw)

    def test_tiny_logo_rejected(self):
        import base64 as _b64
        brandstyle.set_brand_style({"enabled": True, "logoB64": _b64.b64encode(b"tiny").decode("ascii")})
        self.assertFalse(brandstyle.has_logo())          # <64 字节当作没有（防把损坏/占位当真 LOGO）

    def test_bad_logo_b64_does_not_crash(self):
        brandstyle.set_brand_style({"enabled": True, "logoB64": "@@@不是合法base64@@@"})
        self.assertFalse(brandstyle.has_logo())          # 解码失败不影响其它品牌能力
        self.assertTrue(brandstyle.enabled())

    def test_mark_logo_pushed_resets_each_inject(self):
        brandstyle.set_brand_style(_FULL_CFG)
        self.assertFalse(brandstyle.logo_is_brand())     # 初始未接线
        brandstyle.mark_logo_pushed(True)
        self.assertTrue(brandstyle.logo_is_brand())
        brandstyle.set_brand_style(_FULL_CFG)            # 重新注入（每条消息一次）→ 复位
        self.assertFalse(brandstyle.logo_is_brand())


class TestParseBrandSuggestion(unittest.TestCase):
    """AI 看 LOGO 自动生成品牌风格建议的**纯解析**（PRD §4.3）：把视觉模型返回的文本清洗+归一成建议 dict。
    铁律：解析不出 → None（绝不编造假配色假字体）；认得出的字段才留；上限对齐后端（5e 串接）。"""

    def test_plain_json(self):
        out = brandstyle.parse_brand_suggestion(
            '{"colors":{"brand":"#1E4A92","gold":"#F2B91F","deep":"#163A7A"},'
            '"fonts":{"zh":"思源黑体","en":"Montserrat"},'
            '"shape":"圆角克制","tone":"专业克制","voice":"真诚简洁",'
            '"forbidden":["拉伸 LOGO","低俗"]}'
        )
        self.assertEqual(out["colors"], {"brand": "#1E4A92", "gold": "#F2B91F", "deep": "#163A7A"})
        self.assertEqual(out["fonts"], {"zh": "思源黑体", "en": "Montserrat"})
        self.assertEqual(out["shape"], "圆角克制")
        self.assertEqual(out["tone"], "专业克制")
        self.assertEqual(out["voice"], "真诚简洁")
        self.assertEqual(out["forbidden"], ["拉伸 LOGO", "低俗"])

    def test_strips_markdown_fences_and_prose(self):
        # 模型常把 JSON 包在 ```json``` 里、前后还带解释——都要兜住。
        text = "好的，这是建议：\n```json\n{\"colors\":{\"brand\":\"1E4A92\"}}\n```\n希望有帮助"
        out = brandstyle.parse_brand_suggestion(text)
        self.assertEqual(out["colors"], {"brand": "#1E4A92"})  # 裸 hex 也归一成 #RRGGBB

    def test_alias_keys(self):
        # 不同模型用 primary/accent/dark、chinese/english 等同义词——映射到规范键。
        out = brandstyle.parse_brand_suggestion(
            '{"colors":{"primary":"#102030","accent":"#a0b0c0","dark":"#010203"},'
            '"fonts":{"chinese":"宋体","english":"Arial"}}'
        )
        self.assertEqual(out["colors"], {"brand": "#102030", "gold": "#A0B0C0", "deep": "#010203"})
        self.assertEqual(out["fonts"], {"zh": "宋体", "en": "Arial"})

    def test_invalid_color_dropped_never_faked(self):
        # 认不出的颜色直接丢，绝不塞默认假色；本例只有 brand 有效。
        out = brandstyle.parse_brand_suggestion('{"colors":{"brand":"#1E4A92","gold":"金色","deep":""}}')
        self.assertEqual(out["colors"], {"brand": "#1E4A92"})

    def test_not_json_returns_none(self):
        self.assertIsNone(brandstyle.parse_brand_suggestion("我看不出这张图的配色，抱歉"))
        self.assertIsNone(brandstyle.parse_brand_suggestion(""))
        self.assertIsNone(brandstyle.parse_brand_suggestion("```json\n这不是JSON\n```"))

    def test_empty_object_returns_none(self):
        # 合法 JSON 但一个有效字段都没有 → None（让调用方如实告知"没识别出来"）。
        self.assertIsNone(brandstyle.parse_brand_suggestion("{}"))
        self.assertIsNone(brandstyle.parse_brand_suggestion('{"colors":{},"forbidden":[]}'))

    def test_forbidden_as_string_split(self):
        # 模型把禁用项写成一个分号/换行分隔的串 → 也拆成列表。
        out = brandstyle.parse_brand_suggestion('{"shape":"x","forbidden":"拉伸LOGO；低俗\\n山寨感"}')
        self.assertEqual(out["forbidden"], ["拉伸LOGO", "低俗", "山寨感"])

    def test_caps_align_backend(self):
        # 上限对齐后端（5e）：禁用项 ≤40 条、单条 ≤200 字、字体名 ≤60 字。
        many = ["禁用" + str(i) for i in range(60)]
        out = brandstyle.parse_brand_suggestion(
            '{"forbidden":' + json.dumps(many, ensure_ascii=False) +
            ',"fonts":{"zh":"' + ("字" * 100) + '"},"shape":"' + ("形" * 300) + '"}'
        )
        self.assertEqual(len(out["forbidden"]), 40)
        self.assertEqual(len(out["fonts"]["zh"]), 60)
        self.assertEqual(len(out["shape"]), 200)


class TestDesignNotes(unittest.TestCase):
    """★本会话设计约定（2026-08-30 真机痛点：同一对话里「标题居中，别被LOGO盖住」连说 5 遍）。
    设计纠偏要约束本会话后续每一张出图——引擎侧攒起来逐张带上，说一遍管到底。"""

    def setUp(self):
        brandstyle.set_design_notes([])

    def tearDown(self):
        brandstyle.set_design_notes([])

    def test_extracts_real_corrections(self):
        # 真机对话原句：只挑出纠偏，批量请求/承接/进度复述全不进
        texts = [
            "基于我发你的文档内容，设计100张海报，每张海报要求风格和内容不要重复",
            "继续",
            "已完成到第 86 张，继续从第 87 张往第 100 张补齐",
            "标题居中，不要被LOGO盖住",
            "底纹去掉",
            "黑色字改成白色的",
            "白色底纹框删掉",
        ]
        out = brandstyle.design_notes_from_texts(texts)
        self.assertEqual(out, ["标题居中，不要被LOGO盖住", "底纹去掉", "黑色字改成白色的", "白色底纹框删掉"])

    def test_non_design_chat_zero(self):
        # 非设计对话挑不出（无元素词）＝空表＝每张生图零影响（零回归闸）
        self.assertEqual(brandstyle.design_notes_from_texts(["帮我把表格里的公司电话找出来发我", "继续", "翻译：reduer"]), [])

    def test_long_request_not_misread_as_note(self):
        # >60 字的完整需求（哪怕含「不要重叠」）不进——那是新需求、不是对某要素的短纠偏
        long_req = "帮我设计一张面向高端制造业客户的品牌宣传海报，风格要大气克制，" + "内容围绕智能制造与可靠交付展开，" * 5 + "元素不要重叠。"
        self.assertNotIn(long_req, brandstyle.design_notes_from_texts([long_req]))

    def test_cap_keeps_latest(self):
        # 超上限只留最新 8 条（防无限增长）
        elems = ["标题", "底纹", "LOGO", "字体", "背景", "水印", "颜色", "边框", "标语", "留白", "图案", "口号"]
        texts = ["%s调整一下" % e for e in elems]
        out = brandstyle.design_notes_from_texts(texts)
        self.assertEqual(len(out), 8)
        self.assertEqual(out[-1], "口号调整一下")

    def test_clause_format_and_empty(self):
        # 空表 → 空串（零回归）；有约定 → 带标题与编号、每条可见
        self.assertEqual(brandstyle.design_notes_clause(), "")
        brandstyle.set_design_notes(["标题居中，别被LOGO盖住", "底纹去掉"])
        c = brandstyle.design_notes_clause()
        self.assertIn("本会话设计约定", c)
        self.assertIn("1. 标题居中", c)
        self.assertIn("2. 底纹去掉", c)
        self.assertIn("必须遵守", c)

    def test_change_of_mind_supersedes_same_element(self):
        # ★改主意治理（2026-08-30 续·上轮交付交代的体验缺口收口）：同元素只留最新——
        # 「底纹去掉」改口「底纹加回来」→ 只留新；「标题居中」→「标题靠左」→ 只留新。
        self.assertEqual(brandstyle.design_notes_from_texts(["设计100张海报", "底纹去掉", "底纹加回来"]), ["底纹加回来"])
        self.assertEqual(brandstyle.design_notes_from_texts(["标题居中", "标题靠左"]), ["标题靠左"])

    def test_change_of_mind_keeps_compound_note(self):
        # 部分重叠＝共存：复合约定「标题居中，别被LOGO盖住」不被后来的「LOGO放大」整条顶掉
        # （没被改到的「标题居中」不能丢；改到的 LOGO 模型按列表里更新的那条理解）。
        out = brandstyle.design_notes_from_texts(["标题居中，别被LOGO盖住", "LOGO放大"])
        self.assertEqual(out, ["标题居中，别被LOGO盖住", "LOGO放大"])

    def test_change_of_mind_reset_cue(self):
        # 清空口令：明确宣布「之前的设计约定全部作废」→ 清掉此前、只留之后新说的；
        # 「继续」「重新设计一下」绝不误清（从严判定·防误清）。
        self.assertEqual(
            brandstyle.design_notes_from_texts(["标题居中", "底纹去掉", "之前的设计约定全部作废", "黑色字改成白色的"]),
            ["黑色字改成白色的"],
        )
        self.assertEqual(brandstyle.design_notes_from_texts(["标题居中", "继续"]), ["标题居中"])
        self.assertEqual(brandstyle.design_notes_from_texts(["标题居中", "帮我重新设计一下这张海报"]), ["标题居中"])

    def test_wired_into_chat_and_make_image(self):
        # 接线门禁：cli_chat 每轮置位 + tool_make_image 逐张带上（漏一处＝「说一遍管到底」断链）
        import inspect
        from owlagent_engine import cli_chat, mediatools
        self.assertIn("set_design_notes", inspect.getsource(cli_chat), "cli_chat 必须每轮置位设计约定")
        self.assertIn("design_notes_clause", inspect.getsource(mediatools), "tool_make_image 必须逐张带上设计约定")
        # 编程素材豁免：与品牌豁免同口径（用户 2026-07-31）
        self.assertIn("_notes_clause = \"\" if _direct_design else (brandstyle.design_notes_clause() if (brandstyle.is_design_context(prompt) and not _coding_active) else \"\")",
                      inspect.getsource(mediatools), "海报不再注入设计约定长提示；其它图像维持原行为")



class TestBatchCountParsingT122(unittest.TestCase):
    """T122·批量出图的「数量口径」三件事：序号不当数量、并列版式求和、纯数量补充语能被认出来。

    为什么必须钉：配上「达标不超发」闸，这三处任一判歪，用户要么重画被整个拦死、要么加量一张都出不来——
    那是把本来能做的事变成做不到（铁律 0）。"""

    def tearDown(self):
        brandstyle.set_batch_made(0)
        brandstyle.set_last_image_error("")

    def test_ordinal_is_not_a_count(self):
        # 「第 3 张」是序号不是数量——否则「把第3张海报重画」被判成"要3张"，达标闸反倒把这次重画拦死
        self.assertEqual(brandstyle._parse_img_count("把第3张海报重画一下"), 0)
        self.assertEqual(brandstyle._parse_img_count("第 7 张的标题改一下"), 0)
        self.assertEqual(brandstyle._parse_img_count("100张海报里第3张重画"), 100)  # 序号剥掉、真数量还在

    def test_compound_orientation_sums(self):
        self.assertEqual(brandstyle._parse_img_count("100张横版100张竖版"), 200)
        self.assertEqual(brandstyle._parse_img_count("做 50 张横图 30 张竖图"), 80)

    def test_compound_without_spec_still_max(self):
        # 没有版式词的并列绝不求和（零回归：既有断言就是 10）
        self.assertEqual(brandstyle._parse_img_count("做10个封面和5张海报"), 10)
        self.assertEqual(brandstyle._parse_img_count("100 张海报，每张 3 个卖点"), 100)
        self.assertEqual(brandstyle._parse_img_count("把剩下的95张全部设计发我"), 95)
        self.assertEqual(brandstyle._parse_img_count("先来 3 张看看"), 3)
        self.assertEqual(brandstyle._parse_img_count("帮我设计一张海报"), 0)

    def test_count_amendment_absolute_and_increment(self):
        self.assertEqual(brandstyle._count_amendment("一共67张图片"), ("abs", 67))
        self.assertEqual(brandstyle._count_amendment("再来20张"), ("inc", 20))
        self.assertEqual(brandstyle._count_amendment("再画5幅"), ("inc", 5))
        self.assertIsNone(brandstyle._count_amendment("继续"))
        # 超 20 字＝带实质内容，走原路、绝不当纯数量补充
        self.assertIsNone(brandstyle._count_amendment("帮我把这10张海报的标题都改成蓝色再重新做一遍看看效果"))

    def test_target_from_messages_absolute(self):
        msgs = [{"role": "user", "content": "帮我设计一批开业海报"},
                {"role": "user", "content": "一共67张图片"}]
        self.assertEqual(brandstyle.batch_target_from_messages(msgs), 67)

    def test_target_from_messages_increment_adds_to_done(self):
        msgs = [{"role": "user", "content": "设计10张海报"}]
        msgs += [{"role": "assistant", "content": "第%d张" % i, "images": ["u%d" % i]} for i in range(1, 11)]
        msgs += [{"role": "user", "content": "再来20张"}]
        self.assertEqual(brandstyle.batch_target_from_messages(msgs), 30)  # 已产 10 + 新增 20，不是 20

    def test_increment_never_below_existing_target(self):
        # 「再加5张」没被当成承接口令时，历史已产数会读回 0——目标绝不能塌成 5（比已产还少＝把后续全拦死）
        msgs = [{"role": "user", "content": "设计10张海报"}, {"role": "user", "content": "再加5张"}]
        self.assertEqual(brandstyle.batch_target_from_messages(msgs), 15)

    def test_target_from_messages_zero_regression(self):
        # 没有数量补充语时与旧口径逐字节同值
        for texts in (["设计95张海报"], ["设计95张海报", "继续"], ["画一只橘猫"], ["帮我设计一张海报"], []):
            msgs = [{"role": "user", "content": t} for t in texts]
            self.assertEqual(brandstyle.batch_target_from_messages(msgs),
                             brandstyle.batch_design_target_from_texts(texts), texts)

    def test_amendment_not_taken_in_non_design_session(self):
        # 非设计会话里的「再来20张」不认（零回归：画只猫绝不被拉进批量）
        msgs = [{"role": "user", "content": "画一只橘猫"}, {"role": "user", "content": "再来20张"}]
        self.assertEqual(brandstyle.batch_target_from_messages(msgs), 0)

    def test_single_canvas_clause(self):
        c = brandstyle.single_canvas_clause("设计一张开业海报")
        self.assertIn("一图一稿", c)
        self.assertIn("绝不拼贴", c)
        # ★用户自己要拼版 → 空串（九宫格/分镜是正当需求，禁掉就是弱化能力）
        self.assertEqual(brandstyle.single_canvas_clause("做一张九宫格拼图"), "")
        self.assertEqual(brandstyle.single_canvas_clause("出个四格漫画分镜"), "")
        self.assertEqual(brandstyle.single_canvas_clause("做张产品对比图"), "")

    def test_collage_fix_enters_design_notes(self):
        # 「别把几张拼在一起」这类纠偏要能攒进会话设计约定（过去元素词表没有「拼」，说了白说）
        notes = brandstyle.design_notes_from_texts(["设计10张海报", "别把几张拼在一起"])
        self.assertTrue(any("拼" in n for n in notes), notes)

    def test_batch_made_shared_cell(self):
        brandstyle.set_batch_made(0)
        self.assertEqual(brandstyle.batch_made(), 0)
        brandstyle.set_batch_made(7)
        self.assertEqual(brandstyle.batch_made(), 7)
        brandstyle.set_batch_made(-3)
        self.assertEqual(brandstyle.batch_made(), 0)  # 负数夹回 0，绝不把闸算成"已超发"

    def test_last_image_error_cell(self):
        brandstyle.set_last_image_error("这次没画成：生图额度用完了或被限流。")
        self.assertIn("限流", brandstyle.last_image_error())
        brandstyle.set_last_image_error("")
        self.assertEqual(brandstyle.last_image_error(), "")

    def test_cli_wires_new_target_and_resets_cells(self):
        import inspect
        from owlagent_engine import cli_chat, mediatools
        src = inspect.getsource(cli_chat)
        self.assertIn("batch_target_with_source(user_messages)", src, "cli 必须走认数量补充语的那条口径（with_source＝同款判定+出处·2026-09-30 F-10）")
        self.assertIn("set_batch_made(0)", src, "每轮必须复位已出张数（常驻工作进程跨轮不许污染）")
        self.assertIn("brandstyle.single_canvas_clause(prompt)", inspect.getsource(mediatools),
                      "一图一稿子句必须真装进每张出图 prompt")



if __name__ == "__main__":
    unittest.main()
