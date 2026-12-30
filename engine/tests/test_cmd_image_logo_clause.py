# -*- coding: utf-8 -*-
"""门禁：独立 image 直出命令(cli.cmd_image)的「带 LOGO」话术，必须与对话出图 tool_make_image 完全同口径。

背景（用户 2026-06-29「r7 复盘·5g 从根源解决」）：只要向生图模型描述一处**带尺寸的预留区域**
  （如「左上角约四分之一宽、顶部约 15% 高留给 LOGO」），弱模型（doubao 等）就会照着这个矩形画出一块
  面板/色块——正是海报左上角冒出浅蓝框的病根。真实 LOGO 由系统出图后合成到左上角，故 `prompt` 里
  绝不该提任何"预留/那块区域/几分宽几分高"。左上角只保留连续背景，标题、文字、图标、装饰和产品主体都避开，
  真实 LOGO 由系统出图后合成到那里。

  当初那次根治**只改了对话出图 tool_make_image**（其回归样本在 test_make_image_poster_copy.py），
  **漏了独立的 image 直出命令 cmd_image**——而且 cmd_image 这条路当时**没有任何门禁看着**，于是老话术
  一直留着、悄悄回潮（同一句提示词在两条出图路径上各说各的）。本文件把 cmd_image 这条路也钉成回归样本，
  从根上堵住"改一条路漏另一条、又没测试拦"的漂移：
    ① 无论有没有 LOGO，左上角都只保留连续背景，不放其它设计内容；
    ② 绝不再出现「预留 / 那块区域 / 几分宽几分高」这类会被弱模型画成面板的带尺寸措辞。
  谁日后让 cmd_image 与 tool_make_image 的 LOGO 话术再次漂移，这里当场红灯。
全程离线（桩替真生图接口；假图字节合成失败会优雅退回原图，不需要 PIL）。
"""
import argparse
import contextlib
import io
import json
import sys
import unittest
from owlagent_engine import mediatools as _mt  # ★2026-08-29 新契约：无风格提示词末尾追加默认实拍子句


def _assert_defaulted(tc, sent, base, msg=""):
    tc.assertTrue(sent.startswith((base or "").rstrip()), "原文逐字在前：" + msg)
    tc.assertIn("左上角", sent)
    tc.assertNotIn("【品牌规范】", sent)
    tc.assertNotIn("【画面质感要求】", sent)



from owlagent_engine import cli
from owlagent_engine import brandstyle


# 1x1 透明 PNG（只为让 has_logo() 为真、触发 LOGO 分支；合成到假图会解码失败并优雅退回，不影响话术校验）
_LOGO_PNG_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)

_REQ = {
    "baseURL": "https://ark.example/v1",
    "model": "doubao-seedream",
    "apiKey": "K",
    "prompt": "为『云栖咖啡馆』设计一张竖版开业海报，暖棕色调、温馨文艺，文字醒目排版进画面。",
    "size": "1024x1024",
    "brandStyle": {
        "enabled": True,
        "colors": {"deep": "#163A7A", "brand": "#1E4A92", "gold": "#F2B91F"},
        "fonts": {"zh": "思源黑体"},
        "tone": "稳重专业、值得信赖",
        "forbidden": ["低俗"],
        "logoB64": _LOGO_PNG_B64,   # 有标准 LOGO → cmd_image 自动走「带 LOGO」分支
    },
}

# 会被弱模型照着画成面板/色块的「带尺寸预留区域」措辞——两条出图路径都必须永远删除。
#   （不含「占位」：品牌子句里「不要画…占位框」是正确的**排除**指令、本就该在，不能误伤。）
_BANNED_RESERVED_AREA = ("留给 LOGO", "那块区域", "四分之一宽", "顶部约 15%", "15% 高", "预留区域", "预留")


def _run_cmd_image(req, probe=None):
    """喂 stdin 跑 cli.cmd_image；把标准文生图函数换成探针、捕获真正送给生图模型的 gen_prompt。
    返回 (事件列表, gen_prompt)；probe 可选接住参考图等请求参数。"""
    sent = {}

    def fake_gen(base_url, api_key, model, prompt, size="", timeout=180, **_kw):
        sent["prompt"] = prompt
        if probe is not None:
            probe.update(_kw)
        return [{"b64": "ZmFrZS1pbWFnZQ==", "mime": "image/png"}]

    orig = cli.generate_image
    cli.generate_image = fake_gen
    old_stdin = sys.stdin
    sys.stdin = io.StringIO(req if isinstance(req, str) else json.dumps(req))
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            cli.cmd_image(argparse.Namespace())
    finally:
        cli.generate_image = orig
        sys.stdin = old_stdin
        brandstyle.set_brand_style(None)   # 复位品牌状态，绝不漏到别的用例
    events = [json.loads(ln) for ln in buf.getvalue().splitlines() if ln.strip()]
    return events, sent.get("prompt", "")


class TestCmdImageLogoClause(unittest.TestCase):
    def test_logo_branch_triggered_and_guidance_present(self):
        """带 LOGO 也只追加简短避让，不再注入品牌或默认风格长提示。"""
        events, sent = _run_cmd_image(_REQ)
        self.assertIn("image", [e["type"] for e in events])
        self.assertIn("左上角", sent)
        self.assertIn("标题", sent)
        self.assertIn("不要画 LOGO", sent)
        self.assertNotIn("【品牌规范】", sent)
        self.assertNotIn("【画面质感要求】", sent)

    def test_no_dimensioned_reserved_area_phrasing(self):
        """〔r7·5g 回归样本〕cmd_image 绝不再出现带尺寸的"预留区域"措辞——与 tool_make_image 同口径。"""
        _events, sent = _run_cmd_image(_REQ)
        self.assertTrue(sent, "gen_prompt 不该为空")
        for banned in _BANNED_RESERVED_AREA:
            self.assertNotIn(
                banned, sent,
                f"cmd_image 的带尺寸预留区域措辞『{banned}』会被弱模型画成面板/色块，必须永远删除、与 make_image 一致",
            )

    def test_brand_off_still_keeps_logo_safe_area(self):
        """没配置品牌或 LOGO 也要避开左上角；只不追加「系统稍后叠加真实 LOGO」那条。"""
        req = dict(_REQ)
        req.pop("brandStyle")
        _events, sent = _run_cmd_image(req)
        _assert_defaulted(self, sent, _REQ["prompt"], "原文在前+默认子句（2026-08-29 新契约）")
        self.assertIn("左上角", sent)
        self.assertIn("标题", sent)
        self.assertNotIn("叠加你的真实 LOGO", sent)

    def test_brand_logo_reference_bytes_follow_switch(self):
        probe = {}
        _events, sent = _run_cmd_image(_REQ, probe)
        refs = probe.get("reference_images") or []
        self.assertEqual(len(refs), 1)
        self.assertTrue(refs[0].startswith("data:image/png;base64,"))
        self.assertTrue(refs[0].endswith(_LOGO_PNG_B64))
        self.assertIn("仅作风格参考", sent)
        self.assertIn("自主规划", sent)

        req = dict(_REQ)
        req["brandStyle"] = {**_REQ["brandStyle"], "enabled": False}
        probe = {}
        _events, sent = _run_cmd_image(req, probe)
        self.assertNotIn("reference_images", probe)
        self.assertNotIn("仅作风格参考", sent)


if __name__ == "__main__":
    unittest.main()
