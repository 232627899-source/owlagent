# -*- coding: utf-8 -*-
"""门禁：引擎「按标注改图」(image+指令 → 改后图) 的请求构造、解析与 CLI 契约。

这是画布功能(右键生成图→画布标注→『重绘』)的引擎底座。硬约束：
  ① 改图就是改图——火山方舟图生图走 /images/generations 带 image(data URL)+watermark False；
     OpenAI gpt-image 走 /images/edits 多部件、原图作二进制文件上传；自适应尺寸不带 size、保原图比例。
  ② **改图绝不退化成文生图**：missing 原图 / 接口报错 / 模型没出图——一律如实报错，且**全程绝不调用文生图**
     (image.generate_image)，那会丢原图、违背"改这张图"本意、并可能跨家计费。
全程离线：把 image.build_opener 换成假 opener 捕获请求、返回桩 JSON，改图函数换成探针，绝不真连任何生图接口。
"""
import argparse
import base64
import contextlib
import io
import json
import sys
import unittest

from owlagent_engine import cli
from owlagent_engine import image as image_mod


_SRC_B64 = base64.b64encode(b"PNG-source-bytes").decode()          # 待改的原图字节(任意合法 base64)
_RESP_B64 = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"x" * 24).decode()  # 接口"返回"的改后图(带 PNG 魔数→sniff 成 png)


class _FakeResp:
    def __init__(self, payload: bytes):
        self._b = payload

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self):
        return self._b


class _FakeOpener:
    def __init__(self, sink, payload):
        self._sink = sink
        self._payload = payload

    def open(self, req, timeout=None):
        self._sink["req"] = req
        self._sink["timeout"] = timeout
        return _FakeResp(self._payload)


class _OpenerStubbed(unittest.TestCase):
    """把 image.build_opener 换成假 opener：捕获实际发出的 urllib Request，返回一份桩响应 JSON。"""

    def setUp(self):
        self.sink = {}
        payload = json.dumps({"data": [{"b64_json": _RESP_B64}]}).encode("utf-8")
        self._orig_opener = image_mod.build_opener
        self._orig_interval = image_mod._MIN_INTERVAL
        image_mod._MIN_INTERVAL = 0.0  # 关掉错峰，单测不等 2.5s

        def fake_build_opener(url, *extra):
            self.sink["url"] = url
            return _FakeOpener(self.sink, payload)

        image_mod.build_opener = fake_build_opener

    def tearDown(self):
        image_mod.build_opener = self._orig_opener
        image_mod._MIN_INTERVAL = self._orig_interval

    def _body_json(self):
        return json.loads(self.sink["req"].data.decode("utf-8"))

    def _body_bytes(self):
        return self.sink["req"].data


class TestVolcesEditRequest(_OpenerStubbed):
    def test_i2i_goes_to_generations_with_image_data_url(self):
        """火山方舟改图：打 /images/generations、把原图作 data URL 放进 image、不加水印、要 b64_json。"""
        out = image_mod.edit_image(
            "https://ark.cn-beijing.volces.com/api/v3", "KEY", "doubao-seededit",
            "把标注处改成红色", _SRC_B64, "image/png", size="",
        )
        req = self.sink["req"]
        self.assertTrue(req.full_url.endswith("/images/generations"), req.full_url)
        body = self._body_json()
        self.assertEqual(body["image"], f"data:image/png;base64,{_SRC_B64}")
        self.assertIs(body["watermark"], False)
        self.assertEqual(body["response_format"], "b64_json")
        self.assertEqual(body["prompt"], "把标注处改成红色")
        # 没显式给尺寸 → 不带 size，让 seededit 自适应保持原图尺寸/比例
        self.assertNotIn("size", body)
        # Authorization 头按 key 设
        self.assertEqual(req.get_header("Authorization"), "Bearer KEY")
        # 解析出改后图
        self.assertEqual(out, [{"b64": _RESP_B64, "mime": "image/png"}])

    def test_adaptive_size_is_dropped(self):
        """size='adaptive' 视同自适应 → 同样不带 size（绝不把它当成具体尺寸塞给接口）。"""
        image_mod.edit_image(
            "https://ark.cn-beijing.volces.com/api/v3", "KEY", "doubao-seededit",
            "改一下", _SRC_B64, "image/png", size="adaptive",
        )
        self.assertNotIn("size", self._body_json())

    def test_small_size_is_mapped_up_to_volces_minimum(self):
        """显式给了过小尺寸 → 映射到火山方舟合规尺寸(面积≥3.68M)，绝不原样发 512x512 触发 InvalidParameter。"""
        image_mod.edit_image(
            "https://ark.cn-beijing.volces.com/api/v3", "KEY", "doubao-seededit",
            "改一下", _SRC_B64, "image/png", size="512x512",
        )
        self.assertEqual(self._body_json()["size"], "2048x2048")


class TestOpenAIEditRequest(_OpenerStubbed):
    def test_gptimage_goes_to_edits_multipart(self):
        """OpenAI gpt-image 改图：打 /images/edits、multipart/form-data、原图作二进制文件字段 image 上传。"""
        out = image_mod.edit_image(
            "https://api.openai.com/v1", "SK", "gpt-image-1",
            "remove the red marks and apply them", _SRC_B64, "image/png", size="",
        )
        req = self.sink["req"]
        self.assertTrue(req.full_url.endswith("/images/edits"), req.full_url)
        ctype = req.get_header("Content-type") or req.get_header("Content-Type")
        self.assertTrue(ctype.startswith("multipart/form-data; boundary="), ctype)
        body = self._body_bytes()
        self.assertIn(b'name="model"', body)
        self.assertIn(b"gpt-image-1", body)
        self.assertIn(b'name="prompt"', body)
        self.assertIn(b'name="image"; filename="image.png"', body)
        # 原图原始字节真的进了 multipart 体里（不是 base64 字符串）
        self.assertIn(base64.b64decode(_SRC_B64), body)
        self.assertEqual(out, [{"b64": _RESP_B64, "mime": "image/png"}])

    def test_explicit_size_passed_through_for_openai(self):
        """OpenAI 接受具名尺寸 → 显式给了就原样带上 size 字段（不做火山方舟那套放大映射）。"""
        image_mod.edit_image(
            "https://api.openai.com/v1", "SK", "gpt-image-1",
            "edit", _SRC_B64, "image/png", size="1024x1024",
        )
        self.assertIn(b'name="size"', self._body_bytes())
        self.assertIn(b"1024x1024", self._body_bytes())


class TestExtractImages(unittest.TestCase):
    def test_b64_and_url_both_extracted(self):
        """解析接口返回：b64_json → {b64,mime}(按真字节头定 mime)；url 直通。"""
        obj = {"data": [{"b64_json": _RESP_B64}, {"url": "https://x/y.png"}]}
        self.assertEqual(
            image_mod._extract_images(obj),
            [{"b64": _RESP_B64, "mime": "image/png"}, {"url": "https://x/y.png"}],
        )

    def test_empty_yields_empty(self):
        self.assertEqual(image_mod._extract_images({}), [])
        self.assertEqual(image_mod._extract_images(None), [])


def _run_edit(req, *, edit_ret=None, edit_exc=None):
    """喂 stdin 跑 cmd_image_edit、捕获 stdout 事件；把两个"出图"函数都换成探针并计数：
      · edit = 火山方舟/OpenAI 改图 (cli.edit_image)
      · gen  = 文生图 (cli.generate_image)——改图绝不退化成它，必须恒为 0。
    改图入口按 edit_ret/edit_exc 行为；文生图入口一旦被调用就是踩了"退化"的雷。
    返回 (事件列表, calls 字典{edit,gen})。"""
    calls = {"edit": 0, "gen": 0}

    def _make_edit(key):
        def fake_edit(*a, **k):
            calls[key] += 1
            if edit_exc is not None:
                raise edit_exc
            return edit_ret if edit_ret is not None else [{"b64": _RESP_B64, "mime": "image/png"}]
        return fake_edit

    def _make_gen(key):
        def fake_gen(*a, **k):  # 一旦被调用就是踩了"退化成文生图"的雷
            calls[key] += 1
            return [{"b64": "SHOULD-NOT-HAPPEN", "mime": "image/png"}]
        return fake_gen

    orig = (cli.edit_image, cli.generate_image)
    cli.edit_image = _make_edit("edit")
    cli.generate_image = _make_gen("gen")
    old_stdin = sys.stdin
    sys.stdin = io.StringIO(req if isinstance(req, str) else json.dumps(req))
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            cli.cmd_image_edit(argparse.Namespace())
    finally:
        (cli.edit_image, cli.generate_image) = orig
        sys.stdin = old_stdin
    events = [json.loads(ln) for ln in buf.getvalue().splitlines() if ln.strip()]
    return events, calls


class TestCmdImageEdit(unittest.TestCase):
    _BASE = {"baseURL": "https://ark.cn-beijing.volces.com/api/v3", "model": "doubao-seededit",
             "apiKey": "KEY", "prompt": "按标注改图", "image": {"b64": _SRC_B64, "mime": "image/png"}}

    def test_happy_emits_image_then_done(self):
        events, calls = _run_edit(self._BASE)
        self.assertEqual([e["type"] for e in events], ["image", "done"])
        self.assertEqual(events[0]["images"], [{"b64": _RESP_B64, "mime": "image/png"}])
        self.assertEqual(calls["edit"], 1)
        self.assertEqual(calls["gen"], 0)  # 改图就是改图，绝不滑去文生图

    def test_missing_image_errors_without_calling_anything(self):
        req = dict(self._BASE)
        req.pop("image")
        events, calls = _run_edit(req)
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("原图", events[-1]["error"])
        self.assertEqual(sum(calls.values()), 0)

    def test_missing_required_fields_error(self):
        req = dict(self._BASE)
        req.pop("prompt")
        events, calls = _run_edit(req)
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(sum(calls.values()), 0)

    def test_provider_runtime_error_is_reported_not_faked(self):
        """接口抛 RuntimeError → 如实把错误带出来；绝不静默退化成文生图。"""
        events, calls = _run_edit(self._BASE, edit_exc=RuntimeError("图像接口 400：尺寸不合规"))
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("400", events[-1]["error"])
        self.assertEqual(calls["edit"], 1)
        self.assertEqual(calls["gen"], 0)

    def test_empty_result_is_reported_not_faked(self):
        """接口正常返回但没图 → 如实报"没成功"，绝不退化成文生图。"""
        events, calls = _run_edit(self._BASE, edit_ret=[])
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(calls["gen"], 0)

    def test_bad_json_errors(self):
        events, calls = _run_edit("{not json")
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(sum(calls.values()), 0)


if __name__ == "__main__":
    unittest.main()
