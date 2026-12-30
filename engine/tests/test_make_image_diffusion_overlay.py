# -*- coding: utf-8 -*-
"""门禁：海报——生图模型自己画整张海报（含中文），逐字转发提示词（用户 2026-07-02 撤销「无字背景＋排版叠字」）。

来龙去脉：早先把生图模型从 gpt-image-2 换成扩散模型后，中文糊成乱码，于是做了「扩散模型只画无字背景、
中文文案由 poster_layout 用系统字体叠上」的兜底。但用户实测那条**排版非常单一**；且他切到的
doubao-seedream-5.0-lite **本身就能识别中文排版**。于是撤销叠字路：**所有**生图通道（兼容/扩散一视同仁）都把
对话模型写好的**完整逐字提示词原样**交给生图模型自行出图，达到 gpt-image 那种丰富版式。gpt5.5+gpt-image-2
那套（配合极好）保持不变。

这里钉死三条红线：
  ① 扩散通道 ＋ 海报类 ＋ 有对话模型（正是旧叠字路的触发条件）：**绝不**再咨询对话模型拆文案、**绝不**注入"无文字"
     约束、**绝不**脚本叠字——把用户/对话模型写的完整提示词（含中文标题）**原样**交给生图模型，出图字节不被改写。
  ③ 旧叠字路的实现（_POSTER_PLAN_SYS / _parse_poster_plan / _plan_poster / _composite_poster_text_b64 与
     poster_layout 模块）已**整体删除**（5g：不该做的直接删本体，不是留着再门禁盯它）。
"""
import importlib.util
import io
import unittest
from owlagent_engine import mediatools as _mt  # ★2026-08-29 新契约：无风格提示词末尾追加默认实拍子句（强档英文/弱档精简中文）


def _assert_defaulted(tc, sent, base, msg=""):
    """海报只保留原文与简短避让；普通图像维持原默认质感子句。"""
    tc.assertTrue(sent.startswith((base or "").rstrip()), "原文逐字在前：" + msg)
    from owlagent_engine import brandstyle
    if brandstyle.is_design_image(base):
        tc.assertIn("左上角", sent)
        tc.assertNotIn("【画面质感要求】", sent)
    else:
        tc.assertTrue(("中国人" in sent) or ("Chinese" in sent), "普通图像默认子句仍在：" + msg)


from owlagent_engine import mediatools as _mt  # ★2026-08-29 新契约：无风格提示词末尾追加默认实拍子句


def _expect(base):
    return base + _mt._default_image_style_clauses(base, "")


from owlagent_engine import tools
from owlagent_engine import image as image_mod
from owlagent_engine import digest as digest_mod
from owlagent_engine import ppt_assets


_POSTER_PROMPT = "为科技公司设计一张主视觉海报，主标题：智能未来，风格现代科技感，突出多模型能力。"
# 桩：即便对话模型「能」返回一份拆好的文案，撤销后也绝不会被调用（下面断言 summarize 0 次）。
_PLAN_JSON = (
    '{"scene": "A luminous modern tech skyline", "title": "智能未来",'
    ' "points": ["一键出海报", "多模型自由切换"], "footer": "OwlAgent 出品"}'
)


def _png_b64(w, h, color=(50, 70, 120)):
    import base64

    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (w, h), color).save(buf, "PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _need_pil():
    try:
        from PIL import Image  # noqa: F401

        return True
    except Exception:  # noqa: BLE001
        return False


class _Base(unittest.TestCase):
    def setUp(self):
        self.calls = []          # 走 image.generate_image（扩散/兼容）收到的 (model, prompt)
        self.summarize_calls = []
        self._orig_std = image_mod.generate_image
        self._orig_sum = digest_mod._summarize
        self.bg_b64 = _png_b64(1024, 1024) if _need_pil() else "QUJD"  # 无 PIL 也能验逐字转发（不校验字节）

        def fake_std(base_url, api_key, model, prompt, size="", timeout=180, **_kw):
            self.calls.append((model, prompt))
            return [{"b64": self.bg_b64, "mime": "image/png"}]

        image_mod.generate_image = fake_std
        # 关键：设一个对话模型——正是旧叠字路的触发条件之一；撤销后它必须**一次都不被调**。
        tools.set_chat_providers([{"baseURL": "https://chat.example/v1", "apiKey": "K", "model": "gpt5.5"}])

    def tearDown(self):
        image_mod.generate_image = self._orig_std
        digest_mod._summarize = self._orig_sum
        tools.set_image_gen(None)
        tools.set_chat_providers(None)
        ppt_assets.set_logo(None)

    def _stub_summarize(self, ret):
        def fake_sum(providers, system, user, status_cb=None):
            self.summarize_calls.append((system, user))
            return ret

        digest_mod._summarize = fake_sum


class TestDiffusionForwardsFullPrompt(_Base):
    def _set_diffusion(self, model="doubao-seedream-5.0-lite"):
        tools.set_image_gen({
            "type": "openai-compatible",
            "baseURL": "https://ark.example/api/plan/v3",
            "apiKey": "KEY-ARK",
            "model": model,
        })

    def test_diffusion_poster_forwards_verbatim_no_overlay_no_consult(self):
        """① 核心：扩散通道 ＋ 海报 ＋ 有对话模型（旧叠字路触发条件）→ 现在把整条提示词**原样**交给生图模型：
        对话模型 0 次咨询、不注入无文字约束、中文标题直达生图模型、出图字节不被脚本改写。"""
        self._set_diffusion()
        self._stub_summarize(_PLAN_JSON)  # 即便桩能返回拆好的文案，也不该被调
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT})
        self.assertEqual(len(self.summarize_calls), 0, "撤销叠字后绝不再咨询对话模型拆文案")
        self.assertEqual(len(self.calls), 1, self.calls)
        _model, sent = self.calls[0]
        _assert_defaulted(self, sent, _POSTER_PROMPT, "逐字转发+默认子句")
        self.assertIn("智能未来", sent, "中文标题直接进生图提示词（doubao 能识中文排版）")
        self.assertNotIn(ppt_assets._NO_TEXT, sent, "绝不再注入『无文字』约束")
        imgs = out.get("side", {}).get("images")
        self.assertTrue(imgs)
        self.assertEqual(imgs[0]["b64"], self.bg_b64, "无脚本叠字：出图字节原样（本例未贴 LOGO）")
        self.assertEqual(imgs[0]["mime"], "image/png", "未被改写为 jpeg（没有叠字这道后处理）")

    def test_diffusion_minimax_also_verbatim(self):
        """另一款扩散模型（MiniMax）同样逐字转发、不咨询对话模型（不因模型不同而分叉）。"""
        self._set_diffusion(model="abab-image")
        tools.set_image_gen({
            "type": "openai-compatible",
            "baseURL": "https://api.minimaxi.com/v1",
            "apiKey": "K",
            "model": "image-01",
        })
        self._stub_summarize(_PLAN_JSON)
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT})
        self.assertEqual(len(self.summarize_calls), 0)
        _model, sent = self.calls[0]
        _assert_defaulted(self, sent, _POSTER_PROMPT, "逐字转发+默认子句")
        self.assertTrue(out.get("side", {}).get("images"))

    def test_gpt_image_via_compatible_forwards_verbatim(self):
        """gpt-image（哪怕走 openai-compatible）一如既往逐字转发、不咨询对话模型（这套本就好，保持不变）。"""
        tools.set_image_gen({
            "type": "openai-compatible",
            "baseURL": "https://api.openai.example/v1",
            "apiKey": "K",
            "model": "gpt-image-1",
        })
        self._stub_summarize(_PLAN_JSON)
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT})
        self.assertEqual(len(self.summarize_calls), 0)
        _model, sent = self.calls[0]
        _assert_defaulted(self, sent, _POSTER_PROMPT, "原文在前+默认子句")
        self.assertTrue(out.get("side", {}).get("images"))

    def test_non_poster_prompt_forwards_verbatim(self):
        """非海报/设计类（画只猫）→ 一样逐字转发、不咨询对话模型（绝不劫持普通出图）。"""
        self._set_diffusion()
        self._stub_summarize(_PLAN_JSON)
        cat = "画一只趴在窗台上晒太阳的橘猫，阳光洒进来，温馨写实。"
        out = tools.tool_make_image({"prompt": cat})
        self.assertEqual(len(self.summarize_calls), 0)
        _model, sent = self.calls[0]
        _assert_defaulted(self, sent, cat, "普通画图同样带默认子句")
        self.assertTrue(out.get("side", {}).get("images"))


class TestOverlayFullyRemoved(unittest.TestCase):
    """③ 5g：旧叠字路的实现整体删除，而不是留着再拿门禁盯它——本类钉死它真的没了。"""

    def test_overlay_symbols_gone_from_tools(self):
        for sym in ("_POSTER_PLAN_SYS", "_parse_poster_plan", "_plan_poster", "_composite_poster_text_b64"):
            self.assertFalse(hasattr(tools, sym), "旧叠字符号仍在 tools：" + sym)

    def test_poster_layout_module_deleted(self):
        self.assertIsNone(
            importlib.util.find_spec("owlagent_engine.poster_layout"),
            "poster_layout 模块应已删除（5g：删本体）",
        )


if __name__ == "__main__":
    unittest.main()
