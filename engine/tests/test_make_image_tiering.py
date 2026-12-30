# -*- coding: utf-8 -*-
"""门禁（用户 2026-07-02·海报按生图模型强弱分档）：

背景：之前几轮把「强制九节详细模板 + 统一设计系统重规范」注进**全局** make_image 描述，对所有生图模型一视同仁。
  gpt 这类**强模型**会照着长模板逐条执行→构图被框死、留白被填满→千篇一律，反而拉低了用户满意的 gpt 出图。

分档修法钉死：
  ① image_model_tier：**先强后弱、默认强**——gpt-image/dall-e/gemini/imagen/ideogram/flux-pro 等判**强**；
     minimax/海螺/**豆包 seedream·seededit**/万相/可图/SD 等判**弱**（用户 2026-07-03：seedream/seededit 是字节
     「豆包」的生图/改图模型，与国产那批同属弱档，正需详细模板 + 1000 字上限，绝不能当强档放它裸奔）；
     未知模型/没配 → **强**（回到精简基线、不把新强模型重新框死）。
  ② ~~_clamp_weak_prompt~~〔2026-09-01 用户明令撤销〕：弱档 1000 字压缩闸整体删除（函数/常量/弱档精简版），
     任何档位、任何长度的提示词都**全量原样转发、绝不截断**（本机与打包版一致）。
  ③ brandstyle.image_clause(tier)：**强档只留品牌 DNA + 硬性排除**（不叠两段「统一设计系统」重规范，免把强模型框死）；
     **弱档给全**（弱模型全靠这两段把水准拉到专业海报）。
  ④ build_system_prompt(image_tier=…)：把「当前生图模型档位」如实注进 system，让对话模型把 prompt 写对档。
全程离线（桩替真生图接口）。
"""
import copy
import unittest
from owlagent_engine import mediatools as _mt  # ★2026-08-29 新契约：无风格提示词末尾追加默认实拍子句


def _expect(base):
    from owlagent_engine import brandstyle as _bs
    return base + _bs.logo_safe_area_clause(base)


from owlagent_engine import tools
from owlagent_engine import image as image_mod
from owlagent_engine import ppt_assets
from owlagent_engine import brandstyle
from owlagent_engine import agent
from owlagent_engine.prompt import build_system_prompt


class TestImageModelTier(unittest.TestCase):
    """① 分档判定：先强后弱、默认强；豆包 seedream/seededit 归弱档。"""

    def test_strong_models(self):
        for m in ("gpt-image-1", "dall-e-3", "gemini-2.5-flash-image", "nano-banana",
                  "ideogram-v2", "recraft-v3", "flux-pro-1.1"):
            self.assertEqual(tools.image_model_tier({"model": m}), "strong", m)

    def test_weak_models(self):
        for m in ("minimax-image", "abab-image-01", "image-01", "hailuo-image", "海螺生图",
                  "doubao-vision", "seedream-3.0", "doubao-seedream-3-0-t2i", "doubao-seedream-5.0-lite",
                  "seededit", "doubao-seededit", "wanx-v1", "kolors", "可图", "cogview-3",
                  "stable-diffusion-xl", "sdxl-turbo", "sd3-medium"):
            self.assertEqual(tools.image_model_tier({"model": m}), "weak", m)

    def test_doubao_seedream_is_weak(self):
        """〔用户 2026-07-03〕核心：seedream 就是字节「豆包」的生图模型，归**弱档**——套详细模板 + 压 1000 字，
        绝不能当强档放它裸奔。含 doubao 或 seedream（大小写不敏感）都判弱；早先「先强后弱把它判强」是错的、已纠正。"""
        for m in ("doubao-seedream", "DouBao-SeeDream", "seedream", "doubao-seedream-5.0-lite"):
            self.assertEqual(tools.image_model_tier({"model": m}), "weak", m)

    def test_unknown_and_missing_default_strong(self):
        self.assertEqual(tools.image_model_tier({"model": "some-new-model-2027"}), "strong")
        self.assertEqual(tools.image_model_tier({"model": ""}), "strong")
        self.assertEqual(tools.image_model_tier({}), "strong")
        self.assertEqual(tools.image_model_tier(None), "strong")

    def test_any_gpt_is_strong(self):
        """〔用户 2026-07-10〕硬规则：**只要是 gpt 模型**（gpt-5.6-*、上一代 gpt-5.5、以及中转站里的各种 gpt）
        一律判**强档**——设计海报放手让它自己发挥、绝不套 1000 字提示词约束（「就和 gpt5.5 之前生图一样」）。
        含中转站给 gpt 起的**带弱关键词的怪名字**（如 gpt-4o-sd3-preview 里撞上 'sd3'）——gpt 优先级高于弱关键词，仍判强。"""
        gpt_names = (
            # 新一代三档 + 大小写变体
            "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "GPT-5.6-Sol",
            # 保留的上一代世代
            "gpt-5.5", "gpt-5.4", "gpt-5.4-mini",
            # 通用 gpt 家族
            "gpt-4o", "gpt-4.1", "gpt-image-1", "gpt-4o-mini",
            # 中转站的 gpt 模型：即使名字里撞上弱关键词（sd3/sdxl/doubao…）也仍判强（gpt 优先）
            "gpt-4o-sd3-preview", "gpt-image-sdxl", "one-api/gpt-4o-doubao-bridge",
        )
        for m in gpt_names:
            self.assertEqual(tools.image_model_tier({"model": m}), "strong", m)

    def test_reads_global_when_no_cfg(self):
        try:
            tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://x/v1",
                                 "apiKey": "K", "model": "minimax-image"})
            self.assertEqual(tools.image_model_tier(), "weak")
            self.assertTrue(tools.image_gen_configured())
        finally:
            tools.set_image_gen(None)
        self.assertFalse(tools.image_gen_configured())
        self.assertEqual(tools.image_model_tier(), "strong")  # 没配 → 默认强


class TestPromptNeverTruncated(unittest.TestCase):
    """②〔2026-09-01 用户明令：撤销弱档 1000 字压缩闸（本机与打包版一致）〕——任何档位、任何长度，
    提示词都**全量原样转发、绝不截断**（截掉设计稿的损失大于「写太长」的风险；压缩函数与弱档精简版一并删除）。"""

    def test_clamp_function_and_constant_removed(self):
        self.assertFalse(hasattr(tools, "_clamp_weak_prompt"), "压缩函数已随明令删除")
        self.assertFalse(hasattr(tools, "_WEAK_DESIGN_PROMPT_MAX"), "压缩闸常量已随明令删除")

    def test_any_tier_never_truncates(self):
        """端到端：弱档模型也拿到完整长提示词（含结尾标记）——不截断、不压字数。"""
        calls = []
        _orig = image_mod.generate_image

        def fake_std(base_url, api_key, model, prompt, size="", timeout=180, **_kw):
            calls.append((model, prompt))
            return [{"b64": "ZmFrZS1pbWFnZQ==", "mime": "image/png"}]

        image_mod.generate_image = fake_std
        try:
            tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://x/v1",
                                 "apiKey": "K", "model": "minimax-image"})  # 弱档
            ppt_assets.set_logo(None)
            brandstyle.set_brand_style(None)
            head = "主标题：盛大开业 全场五折"
            tail = "【结尾标记·任何档位都不许截掉】"
            long_prompt = head + "。" + ("背景丰富有层次、配色统一、主视觉唯一突出、文字清晰无乱码。" * 60) + tail
            self.assertGreater(len(long_prompt), 1500)
            tools.tool_make_image({"prompt": long_prompt})
            _m, sent = calls[0]
            self.assertIn(head, sent, "开头文案必须在")
            self.assertIn(tail, sent, "结尾内容也必须在（绝不截断）")
        finally:
            image_mod.generate_image = _orig
            tools.set_image_gen(None)
            ppt_assets.set_logo(None)
            brandstyle.set_brand_style(None)
            ppt_assets.set_logo(None)
            brandstyle.set_brand_style(None)


class TestTierEndToEndInMakeImage(unittest.TestCase):
    """②' 端到端：任何档位模型 make_image 送出的 prompt 都**全量不截断**（2026-09-01 明令撤销压缩闸）。"""

    def setUp(self):
        # 与实际工作进程一样，从新的一轮开始。前一条编程计划不应压制本轮的设计提示。
        tools.reset_round_state()
        self.calls = []
        self._orig = image_mod.generate_image

        def fake_std(base_url, api_key, model, prompt, size="", timeout=180, **_kw):
            self.calls.append((model, prompt))
            return [{"b64": "ZmFrZS1pbWFnZQ==", "mime": "image/png"}]

        image_mod.generate_image = fake_std
        ppt_assets.set_logo(None)
        brandstyle.set_brand_style(None)  # 品牌关：sent 就等于（可能被压过的）用户 prompt，隔离出「截断」这一件事

    def tearDown(self):
        image_mod.generate_image = self._orig
        tools.set_image_gen(None)
        ppt_assets.set_logo(None)
        brandstyle.set_brand_style(None)

    def _long_prompt(self):
        head = "主标题：盛大开业 全场五折；副标题：手冲精品 · 限时三天"
        tail = "【结尾标记·弱档必截掉】"
        return head + "。" + ("背景丰富有层次、配色统一、主视觉唯一突出、文字清晰无乱码。" * 45) + tail

    def test_weak_model_forwards_full_too(self):
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://x/v1",
                             "apiKey": "K", "model": "minimax-image"})
        long = self._long_prompt()
        tools.tool_make_image({"prompt": long})
        _m, sent = self.calls[0]
        self.assertIn("主标题：盛大开业 全场五折", sent, "最前的文案必须在")
        self.assertIn("弱档必截掉", sent, "弱档也不再截断（明令撤销压缩闸）——结尾内容必须在")

    def test_strong_model_forwards_full(self):
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://x/v1",
                             "apiKey": "K", "model": "gpt-image-1"})   # 真强档（doubao-seedream 已归弱档）
        long = self._long_prompt()
        tools.tool_make_image({"prompt": long})
        _m, sent = self.calls[0]
        # 强档：整段原样送出、绝不截断（放手让强模型发挥）——品牌关时 sent 就等于原 prompt
        self.assertEqual(sent, _expect(long.strip()))  # _expect 已含「无风格默认实拍子句」与 T122 一图一稿子句（两者都可能为空串）
        self.assertIn("弱档必截掉", sent, "强档不截断，结尾内容也在")

    def test_gpt_model_forwards_full_even_with_weak_substring(self):
        """〔用户 2026-07-10〕中转站的 gpt 模型（名字里恰好撞上 'sd3' 弱关键词）设计海报时，
        make_image 的长 prompt 也**原样放行、绝不压 1000 字**——只要是 gpt 就放手发挥。"""
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://relay/v1",
                             "apiKey": "K", "model": "gpt-4o-sd3-preview"})   # 中转站 gpt、名字撞弱词
        long = self._long_prompt()
        tools.tool_make_image({"prompt": long})
        _m, sent = self.calls[0]
        self.assertTrue(sent.startswith(long.strip()[:200]), "gpt 模型即使名字撞弱词也整段原样送出、绝不截断")
        self.assertIn("弱档必截掉", sent, "gpt 不截断，结尾内容也在")


class TestBrandClauseTiering(unittest.TestCase):
    """③ 品牌子句分档：强档只留 DNA + 排除（不叠两段重规范）；弱档给全。"""

    _CFG = {
        "enabled": True,
        "colors": {"deep": "#163A7A", "brand": "#1E4A92", "gold": "#F2B91F"},
        "fonts": {"zh": "思源黑体"},
        "tone": "稳重专业、值得信赖",
        "forbidden": ["低俗", "山寨感"],
    }

    def tearDown(self):
        brandstyle.set_brand_style(None)

    def test_strong_keeps_dna_drops_heavy(self):
        brandstyle.set_brand_style(self._CFG)
        c = brandstyle.image_clause("strong")
        # DNA + 排除仍在（强弱都给）
        self.assertIn("【品牌规范】", c)
        self.assertIn("#1E4A92", c)       # 品牌主色
        self.assertIn("稳重专业", c)       # 调性
        self.assertIn("低俗", c)          # 禁用项
        self.assertIn("二维码", c)         # 硬性排除：别自己画 LOGO/二维码
        # 两段「统一设计系统」重规范**不叠**（免把强模型构图框死、千篇一律）
        self.assertNotIn("层次分明", c)
        self.assertNotIn("统一的设计系统", c)

    def test_weak_keeps_everything(self):
        brandstyle.set_brand_style(self._CFG)
        c = brandstyle.image_clause("weak")
        self.assertIn("#1E4A92", c)
        self.assertIn("层次分明", c)         # 通用质量底线（弱模型全靠它）
        self.assertIn("统一的设计系统", c)    # 第二段重规范

    def test_default_is_weak_full(self):
        """默认参数＝'weak'＝全给——各处 no-arg 调用（含 test_brandstyle）零回归。"""
        brandstyle.set_brand_style(self._CFG)
        self.assertEqual(brandstyle.image_clause(), brandstyle.image_clause("weak"))

    def test_strong_shorter_than_weak(self):
        brandstyle.set_brand_style(self._CFG)
        self.assertLess(len(brandstyle.image_clause("strong")), len(brandstyle.image_clause("weak")))

    def test_disabled_empty_regardless_of_tier(self):
        brandstyle.set_brand_style(None)
        self.assertEqual(brandstyle.image_clause("strong"), "")
        self.assertEqual(brandstyle.image_clause("weak"), "")


class TestSystemPromptTierHint(unittest.TestCase):
    """④ system 注入「当前生图模型档位」，让对话模型把 make_image prompt 写对档。"""

    def test_strong_hint(self):
        sp = build_system_prompt(image_tier="strong")
        self.assertNotIn("当前生图模型档位", sp)
        self.assertNotIn("精简放手", sp)

    def test_weak_hint(self):
        sp = build_system_prompt(image_tier="weak")
        self.assertNotIn("当前生图模型档位", sp)
        self.assertNotIn("1000 字以内", sp)

    def test_none_no_hint(self):
        sp = build_system_prompt(image_tier=None)
        self.assertNotIn("当前生图模型档位", sp)


class _ScriptedModel:
    """脚本大模型：monkeypatch 掉 agent._one_openai_call（唯一对外拨号点），捕获每次「看到」的 messages
    （含 system），随即空手收尾（不发任何工具调用）。其余 run_agent→_loop_openai 全是真生产码。"""

    def __init__(self):
        self.seen = []

    def __call__(self, url, api_key, model, messages, allow_tools=True, temperature=None, _state=None, **_kw):
        self.seen.append(copy.deepcopy(messages))

        def _gen():
            yield {"type": "text", "text": "好的，完成。"}
            return "好的，完成。", []   # 生成器返回值 = (正文, 无工具调用) → 循环收尾

        return _gen()


class TestAgentInjectsTierHintEndToEnd(unittest.TestCase):
    """④' 端到端把「④ system 注档位」这半层钉死：真跑 run_agent，验证它据「当前配的生图模型」
    算出档位、并把提示真注进模型看到的 system。这是离线单测（TestSystemPromptTierHint 直调
    build_system_prompt）盖不到的**接线缝**——agent.py 那两行若被重构掉，档位提示在生产里就
    悄悄失效、而所有隔离单测照样全绿（正是本仓库反复强调的「绿≠真能用」）。"""

    PROVIDER = {"type": "openai", "baseURL": "http://stub.invalid/v1",
                "apiKey": "stub-key", "model": "stub-chat"}   # type=openai → 走 _loop_openai

    def setUp(self):
        self._orig_call = agent._one_openai_call
        brandstyle.set_brand_style(None)   # 隔离品牌，只验档位提示

    def tearDown(self):
        agent._one_openai_call = self._orig_call
        tools.set_image_gen(None)
        brandstyle.set_brand_style(None)

    def _system_text_model_saw(self):
        """真跑一遍 run_agent，返回第一次「模型」被调用时它看到的全部消息文本（system 在其中）。"""
        model = _ScriptedModel()
        agent._one_openai_call = model
        try:
            list(agent.run_agent([self.PROVIDER], [{"role": "user", "content": "帮我设计一张开业海报"}]))
        finally:
            agent._one_openai_call = self._orig_call
        self.assertTrue(model.seen, "run_agent 至少应拨号一次")
        parts = []
        for m in model.seen[0]:
            c = m.get("content")
            if isinstance(c, str):
                parts.append(c)
            elif isinstance(c, list):   # 多模态消息：把文本段拼进来
                parts += [seg.get("text", "") for seg in c if isinstance(seg, dict)]
        return "\n".join(parts)

    def test_weak_model_no_longer_injects_tier_hint(self):
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://x/v1",
                             "apiKey": "K", "model": "minimax-image"})
        seen = self._system_text_model_saw()
        self.assertNotIn("当前生图模型档位", seen)
        self.assertNotIn("1000 字以内", seen)

    def test_strong_model_no_longer_injects_tier_hint(self):
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://x/v1",
                             "apiKey": "K", "model": "gpt-image-1"})
        seen = self._system_text_model_saw()
        self.assertNotIn("当前生图模型档位", seen)
        self.assertNotIn("精简放手", seen)

    def test_no_image_model_no_hint(self):
        tools.set_image_gen(None)                        # 没配生图模型 → 不注入这行（make_image 也不暴露）
        seen = self._system_text_model_saw()
        self.assertNotIn("当前生图模型档位", seen)


if __name__ == "__main__":
    unittest.main()
