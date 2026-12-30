# -*- coding: utf-8 -*-
"""门禁：中转站生图模型补充参数目录（lingke_catalog_extra·2026-09-23·TT Image 2.5 官转）。

用户发来中转站生图模型的 API 文档截图；主目录（由 docx 生成、请勿手改）里没有 tt-image-2.5 系，
没登记时出图只发提示词、比例 / 分辨率 / 画质 / 透明底一个都不传，面板「参数配置」也是空的。本门禁钉死：
  ① 三个有文档的 -token 型号登记齐（参考图 / 比例 14 种 / 分辨率 / 画质 / 背景 / 自定义尺寸；只有 -token 通用款带「版本」）；
     在线目录补充了不带 -token 的型号；
  ② 引擎取参数表与面板取 schema 都认补充目录；主目录已有的以主目录为准；
  ③ 自动填参只下发「比例」（按出图尺寸就近选；没给尺寸＝自适应），其余没选就不发——尤其背景绝不默认 opaque
     （否则要透明底时被压成不透明）；要透明底时照样带 transparent；面板里选了分辨率 / 画质照带。
"""
import base64
import unittest
from unittest import mock

from owlagent_engine import lingke
from owlagent_engine import lingke_catalog
from owlagent_engine import lingke_catalog_extra as extra

_ROOT = "https://api.lk888.ai/v1"


def _names(ps):
    return [p["name"] for p in ps]


class TestExtraCatalog(unittest.TestCase):
    def test_three_token_models_registered(self):
        for m in ("tt-image-2.5-token", "tt-image-2.5-flare-token", "tt-image-2.5-sunburst-token"):
            ps = lingke._fetch_schema(_ROOT, "K", m)
            self.assertTrue(ps, m)
            for n in ("images", "aspect_ratio", "resolution", "quality", "background", "size"):
                self.assertIn(n, _names(ps), (m, n))
        self.assertIn("version", _names(lingke._fetch_schema(_ROOT, "K", "tt-image-2.5-token")))
        self.assertNotIn("version", _names(lingke._fetch_schema(_ROOT, "K", "tt-image-2.5-flare-token")))
        ar = next(p for p in lingke._fetch_schema(_ROOT, "K", "tt-image-2.5-token") if p["name"] == "aspect_ratio")
        self.assertEqual(len(ar["options"]), 15)  # 新增自定义尺寸 custom
        self.assertIn("version", _names(lingke._fetch_schema(_ROOT, "K", "tt-image-2.5")))

    def test_panel_schema_uses_extra(self):
        s = lingke.fetch_media_schema(_ROOT, "K", "tt-image-2.5-token")
        self.assertEqual(s["display_name"], "TT Image 2.5 官转")
        self.assertIsNone(lingke.fetch_media_schema("https://other.example/v1", "K", "tt-image-2.5-token"), "非中转站不给 schema")

    def test_main_catalog_wins(self):
        with mock.patch.dict(extra.EXTRA_CATALOG, {"gpt-image-2": extra.EXTRA_CATALOG["tt-image-2.5-token"]}):
            self.assertEqual(lingke._fetch_schema(_ROOT, "K", "gpt-image-2"), lingke_catalog.params_for("gpt-image-2"))

    def test_auto_params_only_ratio(self):
        ps = lingke._fetch_schema(_ROOT, "K", "tt-image-2.5-token")
        self.assertEqual(lingke._build_params(ps, kind="image", ratio="1:1", resolution="1024x1024"), {"aspect_ratio": "1:1"})
        self.assertEqual(lingke._build_params(ps, kind="image", ratio="adaptive", resolution=""), {"aspect_ratio": "auto"})
        up = lingke._build_params(ps, kind="image", ratio="16:9", resolution="1792x1024",
                                  user_params={"resolution": "2K", "quality": "high"})
        self.assertEqual(up.get("aspect_ratio"), "16:9")
        self.assertEqual(up.get("resolution"), "2K")
        self.assertEqual(up.get("quality"), "high")
        self.assertNotIn("background", up, "背景没选就不发（绝不默认 opaque）")

    def test_transparent_still_requested(self):
        seen = {}

        def create(root, key, model, prompt, params):
            seen["params"] = params
            return "t1"

        with mock.patch.object(lingke, "_create_task", create), \
                mock.patch.object(lingke, "_poll", lambda *a, **k: {"result_url": "https://cdn.example/x.png"}), \
                mock.patch.object(lingke, "_download_with_retry", lambda *a, **k: base64.b64decode(
                    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")):
            lingke.generate_image(_ROOT, "K", "tt-image-2.5-token", "透明底图标", size="1024x1024", background="transparent")
        self.assertEqual(seen["params"].get("background"), "transparent")
        self.assertEqual(seen["params"].get("aspect_ratio"), "1:1")


if __name__ == "__main__":
    unittest.main()
