# -*- coding: utf-8 -*-
"""门禁：出图带参考图（make_image reference_images·2026-09-23·用户云端真机）。

真机：3 张产品实拍 + 2 张风格参考 + 提示词文档，让 AI 做 5 张电商主图。模型看得到图之后，出图工具却只把**文字**交给
生图模型——产品外形只能凭文字想象（模型自己都说「不能凭文字虚构产品外观」）；改图也只能拿一张。
中转站生图接口（媒体协议 images 参数）一次收 1~16 张参考图、支持 data URL；gpt-image 改图接口 image[] 多张；
火山方舟 seedream 收图片数组。本门禁钉死：
  ① 图号解析：[1,3] / "1,3" / "图1、图3" 都认；去重保序；图号与【图N】同一套（本条消息上传的第 N 张）；
     本条没带图时指最近一次带图的那条用户消息；超过 16 张 / 合计太大如实记下没带上的；
  ② 点名了参考图却一张都没找到 → 不出图、不花钱、如实说；找到了 → 原图按顺序交给生图，提示词末尾说明「第几张＝图几（产品/风格）」，
     回执写明带了哪几张；带了参考图时 gpt-image 失败**不退** dall-e-3（它收不了参考图，退过去等于悄悄丢图）；
  ③ 各通道真把图带上：中转站 params.images（按参数目录的上传项名）、OpenAI 兼容 /images/edits 多个 image[]、
     火山方舟 body.image 数组；海螺收不了 → 如实报错，绝不悄悄只按文字出图；
  ④ 没点名参考图：各通道请求一个字节不变；
  ⑤ 试运行也报参考图（找不到就拦）。
全程离线：生图接口一律打桩。
"""
import base64
import io
import json
import unittest
from unittest import mock

from owlagent_engine import tools
from owlagent_engine import image as image_mod
from owlagent_engine import lingke
from owlagent_engine import mediatools as mt


def _png_b64(color=(200, 30, 30)):
    from PIL import Image

    im = Image.new("RGB", (64, 48), color)
    buf = io.BytesIO()
    im.save(buf, "PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


_P = [_png_b64((200, 30, 30)), _png_b64((30, 160, 60)), _png_b64((40, 80, 220)), _png_b64((230, 150, 20)), _png_b64((140, 50, 180))]
_DU = ["data:image/png;base64," + b for b in _P]


class _Base(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self._orig = image_mod.generate_image
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://api.lk888.ai/v1", "apiKey": "K", "model": "tt-image-2.5-token"})
        tools.set_conv_images([])
        tools.set_video_sources([])
        roles = [{"role": "product", "confident": True}] * 3 + [{"role": "reference", "confident": True}] * 2
        tools.set_uploaded_image_roles(list(_DU), roles)

    def tearDown(self):
        image_mod.generate_image = self._orig
        tools.set_image_gen(None)
        tools.set_conv_images([])
        tools.set_video_sources([])
        tools.set_uploaded_image_roles([], [])

    def fake(self, result=True):
        def _f(base_url, api_key, model, prompt, size="", timeout=180, **kw):
            self.calls.append({"model": model, "prompt": prompt, "kw": kw})
            return [{"b64": _P[0], "mime": "image/png"}] if result else []
        return _f


class TestParseAndResolve(_Base):
    def test_parse_numbers(self):
        self.assertEqual(mt._parse_ref_numbers([1, 3]), [1, 3])
        self.assertEqual(mt._parse_ref_numbers("1,3"), [1, 3])
        self.assertEqual(mt._parse_ref_numbers("图1、图3、图1"), [1, 3])
        self.assertEqual(mt._parse_ref_numbers(["图2", 2, "x", 0, -1]), [2])
        self.assertEqual(mt._parse_ref_numbers(None), [])
        self.assertEqual(mt._parse_ref_numbers([]), [])

    def test_resolve_current_message(self):
        refs, used, skip, hist = mt._resolve_reference_images({"reference_images": [1, 3, 9]})
        self.assertEqual(refs, [_DU[0], _DU[2]])
        self.assertEqual(used, [1, 3])
        self.assertEqual([n for n, _ in skip], [9])
        self.assertFalse(hist)

    def test_resolve_falls_back_to_last_image_message(self):
        tools.set_uploaded_image_roles([], [])  # 本条没带图
        tools.set_conv_images([
            {"b64": _P[4], "mime": "image/png", "from": "user", "msg": 0},
            {"b64": _P[3], "mime": "image/png", "from": "ai", "msg": 1},
            {"b64": _P[0], "mime": "image/png", "from": "user", "msg": 2},
            {"b64": _P[1], "mime": "image/png", "from": "user", "msg": 2},
        ])
        refs, used, _skip, hist = mt._resolve_reference_images({"reference_images": [2, 1]})
        self.assertTrue(hist)
        self.assertEqual(refs, ["data:image/png;base64," + _P[1], "data:image/png;base64," + _P[0]], "图号指最近一次带图的那条消息、顺序照点名")
        self.assertEqual(used, [2, 1])

    def test_cap_sixteen(self):
        tools.set_uploaded_image_roles([_DU[0]] * 18, [])
        refs, used, skip, _h = mt._resolve_reference_images({"reference_images": list(range(1, 19))})
        self.assertEqual(len(refs), 16)
        self.assertEqual([n for n, _ in skip], [17, 18])


class TestMakeImageWithRefs(_Base):
    def test_refs_passed_in_order_with_clause_and_receipt(self):
        image_mod.generate_image = self.fake()
        out = mt.tool_make_image({"prompt": "电商主图，白底，产品居中", "size": "1:1", "reference_images": [1, 2, 3, 4]})
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0]["kw"].get("reference_images"), _DU[:4])
        p = self.calls[0]["prompt"]
        self.assertIn("【参考图】本次随附 4 张参考图", p)
        self.assertIn("图1（产品实拍）", p)
        self.assertIn("图4（风格参考）", p)
        self.assertIn("已把图1、图2、图3、图4当参考图交给生图模型", out["text"])

    def test_missing_refs_no_generation_no_charge(self):
        image_mod.generate_image = self.fake()
        out = mt.tool_make_image({"prompt": "主图", "reference_images": [7, 8]})
        self.assertEqual(self.calls, [], "一张都没找到：绝不出图、不花钱")
        self.assertIn("一张都没找到", out)
        self.assertIn("没花钱", out)

    def test_no_refs_request_unchanged(self):
        image_mod.generate_image = self.fake()
        mt.tool_make_image({"prompt": "画一只猫"})
        self.assertNotIn("reference_images", self.calls[0]["kw"])
        self.assertNotIn("【参考图】", self.calls[0]["prompt"])

    def test_no_dalle_fallback_with_refs(self):
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://img.example/v1", "apiKey": "K", "model": "gpt-image-1"})
        image_mod.generate_image = self.fake(result=False)
        mt.tool_make_image({"prompt": "主图", "reference_images": [1]})
        self.assertEqual([c["model"] for c in self.calls], ["gpt-image-1"], "带参考图时绝不退到收不了参考图的 dall-e-3")

    def test_dry_run_reports_refs(self):
        ok = mt.paid_dry_run("make_image", {"prompt": "主图", "reference_images": [1, 5]})
        self.assertIn("参考图：图1、图5", ok)
        bad = mt.paid_dry_run("make_image", {"prompt": "主图", "reference_images": [9]})
        self.assertIn("一张都没找到", bad)


class _Resp:
    def __init__(self, obj):
        self._b = json.dumps(obj).encode("utf-8")

    def read(self):
        return self._b


class TestChannelsCarryRefs(unittest.TestCase):
    def test_lingke_params_images(self):
        seen = {}

        def create(root, key, model, prompt, params):
            seen["params"] = params
            return "t1"

        with mock.patch.object(lingke, "_create_task", create), \
                mock.patch.object(lingke, "_poll", lambda *a, **k: {"result_url": "https://cdn.example/x.png"}), \
                mock.patch.object(lingke, "_download_with_retry", lambda *a, **k: base64.b64decode(_P[0])):
            out = image_mod.generate_image("https://api.lk888.ai/v1", "K", "tt-image-2.5-token", "主图", "1:1", reference_images=_DU[:3])
        self.assertEqual(seen["params"].get("images"), _DU[:3])
        self.assertTrue(out and out[0]["b64"])

    def test_lingke_without_refs_no_images_param(self):
        seen = {}

        def create(root, key, model, prompt, params):
            seen["params"] = params
            return "t1"

        with mock.patch.object(lingke, "_create_task", create), \
                mock.patch.object(lingke, "_poll", lambda *a, **k: {"result_url": "https://cdn.example/x.png"}), \
                mock.patch.object(lingke, "_download_with_retry", lambda *a, **k: base64.b64decode(_P[0])):
            image_mod.generate_image("https://api.lk888.ai/v1", "K", "tt-image-2.5-token", "主图", "1:1")
        self.assertNotIn("images", seen["params"])

    def test_openai_compatible_multi_image_edits(self):
        seen = {}

        def fake_open(req, model, url, timeout):
            seen["url"] = url
            seen["body"] = req.data
            seen["ct"] = req.headers.get("Content-type") or req.headers.get("Content-Type")
            return {"data": [{"b64_json": _P[0]}]}

        with mock.patch.object(image_mod, "_open_images_request", fake_open):
            out = image_mod.generate_image("https://relay.example/v1", "K", "gpt-image-1", "主图", "1792x1024", reference_images=_DU[:3])
        self.assertTrue(seen["url"].endswith("/images/edits"))
        self.assertEqual(seen["body"].count(b'name="image[]"'), 3, "三张参考图都按 image[] 上传")
        self.assertIn(b"1536x1024", seen["body"], "gpt-image 尺寸就近换档")
        self.assertTrue(out)

    def test_volces_image_array(self):
        seen = {}

        def fake_open(req, model, url, timeout):
            seen["body"] = json.loads(req.data.decode("utf-8"))
            return {"data": [{"b64_json": _P[0]}]}

        with mock.patch.object(image_mod, "_open_images_request", fake_open):
            image_mod.generate_image("https://ark.cn-beijing.volces.com/api/v3", "K", "doubao-seedream-4-0", "主图", "", reference_images=_DU[:2])
        self.assertEqual(seen["body"]["image"], _DU[:2])

    def test_minimax_refuses_honestly(self):
        with self.assertRaises(RuntimeError) as cm:
            image_mod.generate_image("https://api.minimaxi.com/v1", "K", "image-01", "主图", "", reference_images=_DU[:1])
        self.assertIn("参考图", str(cm.exception))



if __name__ == "__main__":
    unittest.main()
