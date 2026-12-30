# -*- coding: utf-8 -*-
"""生图默认规范门禁（用户 2026-08-29）：①用户不指定尺寸——横版默认 16:9、竖版内容 9:16、方图内容 1:1；
②用户不指定风格——苹果手机实拍质感 + 有人物默认中国人面孔（与 PPT 背景同一真源）；用户写了风格/管理员配了
全局风格后缀 → 尊重不硬加。全程离线（只测判定与提示词组装，绝不调模型）。"""
import unittest
from unittest import mock

from owlagent_engine import tools  # 先 tools（族内环形引用的既定次序）
from owlagent_engine import image, mediatools

_ = tools


class TestDefaultImageRatio(unittest.TestCase):
    def test_landscape_default(self):
        self.assertEqual(mediatools._default_image_ratio("画一只猫在草地上"), "16:9")
        self.assertEqual(mediatools._default_image_ratio("新能源汽车发布会主视觉"), "16:9")

    def test_portrait_hints(self):
        for p in ("做一张奶茶店促销海报", "手机海报：新品上市", "小红书封面图", "抖音封面", "易拉宝", "名片设计", "全身照"):
            self.assertEqual(mediatools._default_image_ratio(p), "9:16", p)

    def test_square_hints(self):
        for p in ("画一个头像", "设计一个 App 图标", "表情包", "正方形方图"):
            self.assertEqual(mediatools._default_image_ratio(p), "1:1", p)

    def test_square_beats_portrait(self):
        self.assertEqual(mediatools._default_image_ratio("竖版海报头像"), "1:1", "方图信号优先（内容天然方形）")


class TestDefaultImageStyle(unittest.TestCase):
    def test_no_style_gets_iphone_and_chinese(self):
        c = mediatools._default_image_style_clauses("画一个女孩在咖啡店看书", "")
        self.assertIn("iPhone", c, "默认加苹果手机实拍质感")
        self.assertIn("Chinese", c, "默认加中国人面孔")

    def test_explicit_style_respected(self):
        for p in ("画一张卡通风格的猫", "3D 渲染一个机器人", "水彩风小屋", "设计一个 logo", "插画风格海报"):
            self.assertEqual(mediatools._default_image_style_clauses(p, ""), "", p)

    def test_admin_suffix_respected(self):
        self.assertEqual(mediatools._default_image_style_clauses("画一只猫", "管理员全局风格：国潮插画"), "", "管理员配了全局风格后缀则不加默认")


    def test_product_photography_style_not_overwritten(self):
        for prompt in ("A studio product photo of a robotic arm", "A photograph of a blue warehouse", "白底棚拍机械臂"):
            self.assertEqual(mediatools._default_image_style_clauses(prompt, ""), "")

    def test_game_asset_style_words_respected(self):
        """编程/游戏素材词（立绘/原画/sprite）＝已指定美术风格 → 不加实拍默认（用户 2026-08-30 边界补强）。"""
        for p in ("一个游戏主角立绘", "画一张场景原画", "a pixel-art game sprite"):
            self.assertEqual(mediatools._default_image_style_clauses(p, ""), "", p)

    def test_foreign_people_keyword_respected(self):
        c = mediatools._default_image_style_clauses("画一位欧美模特在街头", "")
        self.assertNotIn("Chinese", c, "用户点名外国模特 → 尊重不强制中国人")


class TestResolveSizeHint(unittest.TestCase):
    def test_ratio_to_px(self):
        self.assertEqual(image._resolve_size_hint("16:9"), "1792x1024")
        self.assertEqual(image._resolve_size_hint("9:16"), "1024x1792")
        self.assertEqual(image._resolve_size_hint("1:1"), "1024x1024")

    def test_plain_px_passthrough(self):
        self.assertEqual(image._resolve_size_hint("1920x1080"), "1920x1080")
        self.assertEqual(image._resolve_size_hint(""), "")

    def test_volces_maps_to_compliant(self):
        # 火山方舟面积下限映射器：1792x1024(1.83M) → 就近合规档 2560x1440（正好 16:9）
        self.assertEqual(image._volces_image_size("1792x1024"), "2560x1440")
        self.assertEqual(image._volces_image_size("1024x1792"), "1440x2560")

    def test_minimax_aspect(self):
        self.assertEqual(image._minimax_aspect("1792x1024"), "16:9")
        self.assertEqual(image._minimax_aspect("1024x1792"), "9:16")



class TestCmdImageDefaults(unittest.TestCase):
    """后端直连生图命令（画图面板等入口）同守新规范：不传 size → 按内容定横竖；不传风格 → 实拍+中国人子句。"""

    def _run(self, payload, prompt_kw=None):
        import argparse
        import io as _io
        import json as _json
        from owlagent_engine import cli_image
        captured = {}

        def fake_gen(base_url, api_key, model, prompt, size, **kw):
            captured["prompt"] = prompt
            captured["size"] = size
            return [{"b64": "aGk=", "mime": "image/png"}]

        buf = _io.StringIO(_json.dumps(payload))
        with mock.patch.object(cli_image, "_cli_generate_image", fake_gen), \
             mock.patch.object(cli_image, "_emit", lambda o: None), \
             mock.patch("sys.stdin", buf):
            cli_image.cmd_image(argparse.Namespace())
        return captured

    def test_short_clip_poster_keeps_user_copy_and_compacts_only_the_added_hint(self):
        full = "横版海报 16:9 " + "用户指定内容、" * 210 + "最后一行不得遗漏"
        for model in ("sdxs-512-dreamshaper", "vendor/SDXL-base-1.0", "stable-diffusion-v1-5"):
            sent = self._run({"model": model, "baseURL": "http://x", "prompt": full})
            self.assertEqual(sent["prompt"], full + ", unobstructed upper left, continuous background")
            self.assertEqual(sent["size"], "16:9")
        for model in ("gpt-image-1", "alpha-sdxl", "sd3.5-large", "sdxlsuffix", "other"):
            prompt = self._run({"model": model, "baseURL": "http://x", "prompt": full})["prompt"]
            self.assertTrue(prompt.startswith(full))
            self.assertIn("左上角只保留", prompt)
        text = "A photograph of an empty garage"
        self.assertEqual(self._run({"model": "sdxs-512", "baseURL": "http://x", "prompt": text})["prompt"], text)

    def test_no_size_landscape_and_style(self):
        c = self._run({"baseURL": "https://api.example.com/v1", "model": "dall-e-3", "prompt": "画一座雪山下的湖"})
        self.assertEqual(c["size"], "16:9", "普通画图默认横版 16:9（不再是方图）")
        self.assertIn("Chinese", c["prompt"], "默认中国人子句")

    def test_no_size_poster_portrait(self):
        c = self._run({"baseURL": "https://api.example.com/v1", "model": "dall-e-3", "prompt": "奶茶店促销海报"})
        self.assertEqual(c["size"], "9:16", "海报默认竖版 9:16")

    def test_explicit_size_respected(self):
        c = self._run({"baseURL": "https://api.example.com/v1", "model": "dall-e-3", "prompt": "画一只猫", "size": "1024x1024"})
        self.assertEqual(c["size"], "1024x1024", "显式给的尺寸原样尊重")

    def test_explicit_style_no_default_clause(self):
        c = self._run({"baseURL": "https://api.example.com/v1", "model": "dall-e-3", "prompt": "画一张卡通风格的猫"})
        self.assertNotIn("Chinese", c["prompt"], "用户写了风格 → 不加实拍/中国人默认")

if __name__ == "__main__":
    unittest.main()
