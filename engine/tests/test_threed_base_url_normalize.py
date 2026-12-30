# -*- coding: utf-8 -*-
"""门禁：火山方舟 3D「接入地址」归一 + 建任务参数——照 API 文档把完整端点整段填进来也能用，
绝不把 /contents/generations/tasks 拼两遍；且 --subdivisionlevel / --fileformat 按官方格式下发。

3D 与视频**共用**同一条火山方舟异步端点（POST /contents/generations/tasks），故这条归一容错必须同样钉死
（真机线索同视频：用户自配模型时「接入地址」爱填完整端点，生图/视频都踩过拼两遍的坑）。另钉：
  · 产物格式归一 _norm_format（空 / 认不出一律回退 glb）；
  · 建任务 content 里带 --subdivisionlevel <level> --fileformat <fmt>（官方 canonical 例）；
  · 给了图 → content 追加 image_url（图生3D）；没给图 → 只有 text 一段（文生3D）。

全程离线：build_opener 换成假 opener，建任务回「无任务 id」的 JSON 让流程当场停下（走到 `if not tid: raise`），
只捕获建任务 URL / 请求体断言——不真联网、不进轮询 sleep、不走下载。
"""
import base64
import io
import json
import unittest
import urllib.error
import zipfile

from owlagent_engine import threed
from owlagent_engine.tools import (
    _friendly_threed_error,
    tool_make_3d,
    set_threed_gen,
    set_video_source,
)


class _FakeResp:
    def __init__(self, payload):
        self._b = payload

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self):
        return self._b


class _CaptureOpener:
    """捕获 generate_3d 真正发出的建任务 URL 与请求体（不联网）；回「无任务 id」JSON 让流程立即停下。"""

    def __init__(self):
        self.urls = []
        self.bodies = []

    def open(self, req, timeout=None):
        self.urls.append(req.full_url)
        try:
            self.bodies.append(json.loads(req.data.decode("utf-8")) if req.data else None)
        except Exception:
            self.bodies.append(None)
        return _FakeResp(b"{}")  # 无 id → generate_3d 走到 `if not tid: raise`，只留下建任务 URL/body 供断言


_VOLCES = "https://ark.cn-beijing.volces.com/api/v3"
_ENDPOINT = _VOLCES + "/contents/generations/tasks"


class TestThreedVolcesTasksBase(unittest.TestCase):
    def test_strips_full_endpoint(self):
        self.assertEqual(threed._volces_tasks_base(_ENDPOINT), _VOLCES)

    def test_base_only_unchanged(self):
        self.assertEqual(threed._volces_tasks_base(_VOLCES), _VOLCES)

    def test_tolerates_whitespace_and_trailing_slash(self):
        self.assertEqual(threed._volces_tasks_base("  " + _ENDPOINT + "/  "), _VOLCES)


class TestNormFormat(unittest.TestCase):
    def test_known_formats_kept(self):
        for f in ("glb", "obj", "stl", "fbx", "usd", "usdz", "gltf"):
            self.assertEqual(threed._norm_format(f), f)

    def test_case_and_dot_tolerated(self):
        self.assertEqual(threed._norm_format(".GLB"), "glb")
        self.assertEqual(threed._norm_format("  OBJ "), "obj")

    def test_unknown_or_empty_falls_back_glb(self):
        self.assertEqual(threed._norm_format(""), "glb")
        self.assertEqual(threed._norm_format(None), "glb")
        self.assertEqual(threed._norm_format("step"), "glb")  # 火山方舟不产 step → 回退 glb


class TestGenerate3dURL(unittest.TestCase):
    def setUp(self):
        self.opener = _CaptureOpener()
        self._orig = threed.build_opener
        threed.build_opener = lambda url, *a: self.opener

    def tearDown(self):
        threed.build_opener = self._orig

    def _fire(self, base, image_b64=None, fileformat="glb"):
        # 建任务回「无 id」→ generate_3d 走到 `if not tid: raise` 当场停；此前已捕获建任务 URL/body（不进轮询）。
        with self.assertRaises(RuntimeError):
            threed.generate_3d(
                base, "KEY", "doubao-seed3d-1-0-250928", "一把木椅",
                image_b64=image_b64, fileformat=fileformat, poll_timeout=1, poll_interval=1,
            )

    def test_full_endpoint_not_doubled(self):
        """填了完整端点 → 建任务 URL 只有一段 /contents/generations/tasks，绝不翻倍。"""
        self._fire(_ENDPOINT)
        self.assertEqual(self.opener.urls[0], _ENDPOINT)
        self.assertNotIn("tasks/contents/generations/tasks", self.opener.urls[0])

    def test_base_only_still_works(self):
        """填基地址 → 照旧拼出正确端点（不回归）。"""
        self._fire(_VOLCES)
        self.assertEqual(self.opener.urls[0], _ENDPOINT)

    def test_whitespace_and_trailing_slash(self):
        self._fire("  " + _ENDPOINT + "/  ")
        self.assertEqual(self.opener.urls[0], _ENDPOINT)

    def test_content_carries_3d_params(self):
        """建任务 content 里带 --subdivisionlevel / --fileformat（官方参数格式）。"""
        self._fire(_VOLCES)
        body = self.opener.bodies[0]
        self.assertEqual(body["model"], "doubao-seed3d-1-0-250928")
        text = body["content"][0]["text"]
        self.assertIn("--subdivisionlevel", text)
        self.assertIn("--fileformat glb", text)

    def test_unknown_format_downgrades_to_glb_in_flags(self):
        """填了火山方舟不产的格式（step）→ --fileformat 归一成 glb 再下发，绝不发非法值。"""
        self._fire(_VOLCES, fileformat="step")
        text = self.opener.bodies[0]["content"][0]["text"]
        self.assertIn("--fileformat glb", text)

    def test_image_appends_image_url(self):
        """给了图 → content 追加一段 image_url（图生3D），且是 data: 内联图。"""
        self._fire(_VOLCES, image_b64="QUJD")  # "ABC" 的 base64
        body = self.opener.bodies[0]
        types = [part.get("type") for part in body["content"]]
        self.assertIn("image_url", types)
        img = next(p for p in body["content"] if p.get("type") == "image_url")
        self.assertTrue(img["image_url"]["url"].startswith("data:image/"))

    def test_text_only_has_no_image(self):
        """没给图 → 纯文生3D，content 只有 text 一段，不夹 image_url。"""
        self._fire(_VOLCES)
        body = self.opener.bodies[0]
        types = [part.get("type") for part in body["content"]]
        self.assertNotIn("image_url", types)


class TestFindModelUrl(unittest.TestCase):
    """从「3D 任务已完成」响应里取下载地址：已知字段优先，字段名对不上也能按 URL 形态扫出来——
    保护用户开通 3D 后的第一次真机：不因平台字段名与我们预期不同就报「已生成但没返回地址」。"""

    def test_known_field_video_url(self):
        st = {"status": "succeeded", "content": {"video_url": "https://tos.example/a.glb?sig=1"}}
        self.assertEqual(threed._find_model_url(st), "https://tos.example/a.glb?sig=1")

    def test_known_field_model_url(self):
        st = {"content": {"model_url": "https://tos.example/b.obj"}}
        self.assertEqual(threed._find_model_url(st), "https://tos.example/b.obj")

    def test_unexpected_field_scanned_by_shape(self):
        # 火山方舟万一把地址放在预期外的字段名下（result_url 之类）——照样按 .glb 扫得出来，不误判"没出片"
        st = {"status": "succeeded", "data": {"result_url": "https://tos.example/c.glb?X-Tos-Algo=xx"}}
        self.assertEqual(threed._find_model_url(st), "https://tos.example/c.glb?X-Tos-Algo=xx")

    def test_scans_into_list(self):
        st = {"content": {"note": "done"}, "outputs": ["https://tos.example/d.usdz"]}
        self.assertEqual(threed._find_model_url(st), "https://tos.example/d.usdz")

    def test_no_url_returns_empty(self):
        st = {"status": "succeeded", "content": {"note": "ok"}}
        self.assertEqual(threed._find_model_url(st), "")

    def test_non_dict_safe(self):
        self.assertEqual(threed._find_model_url(None), "")
        self.assertEqual(threed._find_model_url("oops"), "")


class TestFriendlyThreedErrorChinese(unittest.TestCase):
    """用户 2026-07-10：make_3d 的运行提示一律中文，绝不把火山方舟的英文原文 / 代码抛给用户。
    尤其 404「The model or endpoint ... does not exist, or you do not have access to it」这类原文——
    它其实就是「这把密钥没开通 / 套餐不含 3D」，要翻成"去火山方舟控制台开通 3D"的中文人话。"""

    def _assert_no_english_sentence(self, out):
        low = out.lower()
        for bad in ("does not exist", "do not have access", "not found",
                    "the model or endpoint", "unauthorized", "invalid api key",
                    "no access", "endpoint"):
            self.assertNotIn(bad, low, "错误提示里不该出现英文原文：%s" % bad)

    def test_no_access_404_translated_to_chinese_actionable(self):
        # 引擎 threed.generate_3d 对 404 抛的正是这条（火山方舟原文照抄进 RuntimeError）——这是用户真机看到的那句。
        e = RuntimeError(
            "3D 接口 404：The model or endpoint doubao-seed3d-1-0-250928 does not exist, "
            "or you do not have access to it（模型 doubao-seed3d-1-0-250928）"
        )
        out = _friendly_threed_error(e)
        self._assert_no_english_sentence(out)
        self.assertTrue("开通" in out or "控制台" in out, "要给「去火山方舟控制台开通 3D」的可照做指引")

    def test_unknown_error_still_chinese_no_english_dump(self):
        # 兜底分支也得是中文人话，不把英文原文整段抛出去。
        out = _friendly_threed_error(RuntimeError("Some totally unexpected backend failure XYZ 500"))
        self.assertNotIn("Some totally unexpected", out)
        self.assertTrue(any("一" <= ch <= "鿿" for ch in out), "兜底提示也要是中文")


class TestToolMake3dGates(unittest.TestCase):
    """工具层 tool_make_3d 的「先别真调接口」友好闸——用户开通 Seed3D 后最可能第一下就踩的三条，
    全钉成中文人话、且绝不偷偷把注定被平台拒的请求硬发出去：
      ① 没配 3D 模型 → 如实说做不了 + 指路，绝不去真调接口；
      ② 配了只支持「图生3D」的模型（如豆包 Seed3D）却没给图 → 退回"先给我一张图"，绝不拿纯文字硬发一个注定 400/失败的请求（守"不假装/不悄悄退化"）；
      ③ 配好 + 会话里有图 → 真出一张 .glb 下载卡片，且确实把那张图当参照传了下去（图生3D）。
    全程离线：generate_3d 换成假函数（记录是否被调用），不联网、不出片。"""

    def setUp(self):
        self._orig_gen = threed.generate_3d
        self.calls = []

        def _spy(*a, **kw):
            self.calls.append((a, kw))
            return {"b64": "TU9ERUw=", "mime": "model/gltf-binary", "ext": "glb"}

        threed.generate_3d = _spy  # tool_make_3d 内部 `from .threed import generate_3d` 会取到这个假函数

    def tearDown(self):
        threed.generate_3d = self._orig_gen
        set_threed_gen(None)      # 复位模块级上下文，绝不污染其它用例
        set_video_source(None)

    def _assert_chinese_no_english(self, out):
        self.assertIsInstance(out, str, "友好闸应回一句中文人话（str），不是结构化产物")
        low = out.lower()
        for bad in ("does not exist", "not support", "unsupported", "image", "endpoint", "error", "400", "401"):
            self.assertNotIn(bad, low, "友好闸提示里不该出现英文原文 / 代码：%s" % bad)
        self.assertTrue(any("一" <= ch <= "鿿" for ch in out), "友好闸提示要是中文")

    def test_no_config_friendly_chinese_and_no_api_call(self):
        set_threed_gen(None)
        out = tool_make_3d({"prompt": "一把木椅"})
        self._assert_chinese_no_english(out)
        self.assertIn("没有配置", out)
        self.assertEqual(self.calls, [], "没配 3D 模型时绝不去真调接口")

    def test_image_only_model_without_image_asks_for_image_and_does_not_call_api(self):
        # 只支持图生3D 的 Seed3D（型号不含 hyper3d → 非文生3D）+ 会话里没有图：
        # 应如实让先给一张图，且**绝不**把纯文字硬发出去（否则平台必拒、用户看到的又是一句看不懂的报错）。
        set_threed_gen({"baseURL": _VOLCES, "apiKey": "KEY", "model": "doubao-seed3d-1-0-250928"})
        set_video_source(None)
        out = tool_make_3d({"prompt": "一把木椅"})
        self._assert_chinese_no_english(out)
        self.assertIn("图生3D", out)
        self.assertIn("图", out)  # 明确要用户"先给/发一张图"
        self.assertEqual(self.calls, [], "只支持图生3D又没图时，绝不真调接口发一个注定被平台拒的请求（不偷偷退化）")

    def test_with_image_returns_glb_download_card_and_passes_the_image(self):
        set_threed_gen({"baseURL": _VOLCES, "apiKey": "KEY", "model": "doubao-seed3d-1-0-250928"})
        set_video_source({"b64": "QUJD", "mime": "image/png"})  # 会话里最近一张图
        out = tool_make_3d({"prompt": "一把木椅", "title": "木椅"})
        self.assertIsInstance(out, dict, "成功应回结构化产物（带下载卡片）")
        f = out["side"]["file"]
        self.assertEqual(f["ext"], "glb")
        self.assertEqual(f["mime"], "model/gltf-binary")
        self.assertTrue(f["b64"], "下载卡片必须带文件字节")
        # 真把会话里的图当参照传了下去（图生3D），而不是丢掉图只发文字
        self.assertEqual(len(self.calls), 1)
        _, kw = self.calls[0]
        self.assertEqual(kw.get("image_b64"), "QUJD", "图生3D 必须把会话里的图作参照传给 generate_3d")


class TestFinalizeThreedPayload(unittest.TestCase):
    """用户 2026-07-10 真机根因②：Seed3D **2.0** 出的其实是一个 **zip 压缩包**（里面才是带材质的 .glb），
    我们却一律硬当 .glb 交付——用户下载下来根本打不开。这里钉死「按下载到的真实字节定扩展名/MIME」：
      · zip 里只此一个自包含模型文件（.glb 等）→ 解出来直接当它交付（下载即能打开）；
      · zip 里多文件（模型+外挂贴图/材质）→ 整包 .zip 交付，让用户解压后配套用；
      · 裸模型文件 → 按地址真实扩展名交付（.obj 就是 .obj，绝不误标成 .glb）。"""

    @staticmethod
    def _zip_bytes(entries):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            for name, data in entries.items():
                z.writestr(name, data)
        return buf.getvalue()

    def test_zip_single_glb_extracted_and_delivered_as_glb(self):
        inner = b"glTF-binary-bytes-here"  # 冒充 .glb 内容
        data = self._zip_bytes({"pbr/mesh_textured_pbr.glb": inner})  # 与真机 Seed3D 2.0 同构：单个 glb 装在包里
        out = threed._finalize_threed_payload(data, "https://tos.example/model-xyz.zip?X-Tos-Sig=1", "glb")
        self.assertEqual(out["ext"], "glb", "包里只此一个自包含 glb → 解出来直接当 glb 交付")
        self.assertEqual(out["mime"], "model/gltf-binary")
        self.assertEqual(base64.b64decode(out["b64"]), inner, "交付的必须是包内那个 glb 的真实字节，不是整包 zip")

    def test_zip_multi_files_delivered_as_zip(self):
        data = self._zip_bytes({"scene.obj": b"o", "scene.mtl": b"m", "tex.png": b"p"})  # 模型+材质+贴图，得配套
        out = threed._finalize_threed_payload(data, "https://tos.example/bundle.zip?sig=1", "glb")
        self.assertEqual(out["ext"], "zip", "多文件（含外挂材质/贴图）→ 整包交付，绝不只挑一个致瘸腿")
        self.assertEqual(out["mime"], "application/zip")
        self.assertEqual(base64.b64decode(out["b64"]), data)

    def test_zip_detected_by_magic_even_without_zip_ext(self):
        inner = b"binary-glb"
        data = self._zip_bytes({"a.glb": inner})
        # 地址结尾不是 .zip，但字节头是 PK\x03\x04 → 照样认出是压缩包
        out = threed._finalize_threed_payload(data, "https://tos.example/download?token=abc", "glb")
        self.assertEqual(out["ext"], "glb")
        self.assertEqual(base64.b64decode(out["b64"]), inner)

    def test_raw_glb_kept_as_glb(self):
        data = b"glTF\x02\x00\x00\x00rest"  # 裸 glb（非 zip）
        out = threed._finalize_threed_payload(data, "https://tos.example/a.glb?sig=1", "glb")
        self.assertEqual(out["ext"], "glb")
        self.assertEqual(out["mime"], "model/gltf-binary")
        self.assertEqual(base64.b64decode(out["b64"]), data)

    def test_raw_obj_honors_url_ext_not_forced_glb(self):
        data = b"# Wavefront OBJ\nv 0 0 0\n"
        out = threed._finalize_threed_payload(data, "https://tos.example/thing.obj?sig=1", "glb")
        self.assertEqual(out["ext"], "obj", "地址真实扩展名是 .obj → 按 obj 交付，绝不硬标成 glb")
        self.assertEqual(out["mime"], "model/obj")

    def test_unknown_ext_falls_back_to_requested_fmt(self):
        data = b"some-bytes"
        out = threed._finalize_threed_payload(data, "https://tos.example/blob?sig=1", "stl")
        self.assertEqual(out["ext"], "stl", "地址认不出扩展名 → 回退到请求的 fileformat（这里 stl）")
        self.assertEqual(out["mime"], "model/stl")


class _CtxResp:
    """下载用响应桩：支持 with 上下文 + 有界 read(amt)，一次性吐出全部字节。"""

    def __init__(self, payload):
        self._p = payload

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self, amt=None):
        return self._p if amt is None else self._p[:amt]


class _CtxOpener:
    def __init__(self, payload):
        self._p = payload

    def open(self, req, timeout=None):
        return _CtxResp(self._p)


class TestThreedPollRobustness(unittest.TestCase):
    """用户 2026-07-10 真机根因①：平台其实约 8 分钟就出片，我们却因轮询中途接连读不到、
    把 HTTPError「悄悄咽下去」当没事一路空转，直到 20 分钟报「假超时/失败」。这里钉死：
      · 连续多次查询失败 → 当场如实报「网络/权限」问题，绝不再空转到假超时；
      · 瞬时几次失败后又查到了 → 计数归零、照常出片（真·瞬时波动要容忍）；
      · 平台把任务判成 expired（超时过期）→ 也当终态如实报，绝不当没看见继续空转。
    全程离线：桩替 threed._req（建任务发 id、轮询按脚本回/抛）+ time.sleep 置空，秒级跑完。"""

    def setUp(self):
        self._orig_sleep = threed.time.sleep
        threed.time.sleep = lambda *a, **k: None  # 轮询不真睡，测试秒级完成

    def tearDown(self):
        threed.time.sleep = self._orig_sleep

    @staticmethod
    def _httperr(url, code=502, body=b'{"message":"upstream down"}'):
        return urllib.error.HTTPError(url, code, "err", {}, io.BytesIO(body))

    def test_persistent_poll_errors_surface_honestly_not_fake_timeout(self):
        failures = []

        def _req(url, api_key, body=None, method="POST", timeout=60):
            if url.endswith("/tasks"):
                return {"id": "t1"}
            failures.append(self._httperr(url))
            raise failures[-1]  # 每次轮询都失败（模拟持续网络/网关故障）
        orig = threed._req
        threed._req = _req
        try:
            with self.assertRaises(RuntimeError) as cm:
                threed.generate_3d(_VOLCES, "KEY", "doubao-seed3d-2-0-260328", "机器人",
                                   image_b64="QUJD", poll_timeout=1000, poll_interval=1)
        finally:
            threed._req = orig
        msg = str(cm.exception)
        self.assertIn("upstream down", msg, "应先读完错误正文再关闭响应")
        self.assertIs(cm.exception.__cause__, failures[-1])
        self.assertTrue(all(err.closed for err in failures), "连续失败时最后一次响应也要关闭")
        self.assertIn("连续", msg, "接连失败要如实说『连续 N 次查询失败』，而不是一句含糊的超时")
        self.assertNotIn("等待时间内完成", msg, "这是网络故障，绝不能伪装成『还在生成/超时』那套话术")

    def test_expired_status_is_terminal_and_honest(self):
        def _req(url, api_key, body=None, method="POST", timeout=60):
            if url.endswith("/tasks"):
                return {"id": "t1"}
            return {"status": "expired"}
        orig = threed._req
        threed._req = _req
        try:
            with self.assertRaises(RuntimeError) as cm:
                threed.generate_3d(_VOLCES, "KEY", "doubao-seed3d-2-0-260328", "机器人",
                                   image_b64="QUJD", poll_timeout=1000, poll_interval=1)
        finally:
            threed._req = orig
        self.assertIn("过期", str(cm.exception), "expired 要当终态、翻成中文『过期』如实说，绝不空转到假超时")

    def test_transient_errors_then_success_recovers_and_extracts_glb(self):
        inner = b"real-glb-bytes"
        zbuf = io.BytesIO()
        with zipfile.ZipFile(zbuf, "w") as z:
            z.writestr("pbr/mesh_textured_pbr.glb", inner)  # Seed3D 2.0 同构：zip 里单个 glb
        zbytes = zbuf.getvalue()
        state = {"n": 0}
        failures = []

        def _req(url, api_key, body=None, method="POST", timeout=60):
            if url.endswith("/tasks"):
                return {"id": "t1"}
            if failures:
                self.assertTrue(failures[-1].closed, "新一轮查询前应关闭上一轮失败的响应")
            state["n"] += 1
            if state["n"] <= 3:  # 前 3 次瞬时失败——之后要能归零恢复，绝不因几次波动就放弃
                failures.append(self._httperr(url, 500))
                raise failures[-1]
            return {"status": "succeeded", "content": {"file_url": "https://tos.example/m.zip?sig=1"}}

        orig_req, orig_safe, orig_opener = threed._req, threed.is_safe_url, threed.safe_web_opener
        threed._req = _req
        threed.is_safe_url = lambda u: True
        threed.safe_web_opener = lambda u: _CtxOpener(zbytes)
        try:
            out = threed.generate_3d(_VOLCES, "KEY", "doubao-seed3d-2-0-260328", "机器人",
                                     image_b64="QUJD", poll_timeout=1000, poll_interval=1)
        finally:
            threed._req, threed.is_safe_url, threed.safe_web_opener = orig_req, orig_safe, orig_opener
        self.assertEqual(out["ext"], "glb", "瞬时失败后恢复→成功出片，且 zip 里的 glb 被正确解出交付")
        self.assertEqual(base64.b64decode(out["b64"]), inner)


class TestCreate3dTask(unittest.TestCase):
    """建任务（只建、不轮询、不下载）核心——「后台好了自动发回窗口」的第一步：
      · 填完整端点也归一回基地址、绝不拼两遍，content 带 --fileformat；
      · 成功返回 {taskId, base(已归一), model, format}；
      · 429/5xx 退避重试后仍失败或没返回 id → 抛友好中文（绝不静默返回空）。
    全程离线：桩替 threed._req + time.sleep 置空。"""

    def setUp(self):
        self._orig_sleep = threed.time.sleep
        threed.time.sleep = lambda *a, **k: None  # 重试不真睡

    def tearDown(self):
        threed.time.sleep = self._orig_sleep

    def test_returns_task_handle_with_normalized_base(self):
        cap = {}

        def _req(url, api_key, body=None, method="POST", timeout=60):
            cap["url"], cap["body"] = url, body
            return {"id": "task-123"}

        orig = threed._req
        threed._req = _req
        try:
            r = threed.create_3d_task(_ENDPOINT, "KEY", "doubao-seed3d-2-0-260328", "机器人",
                                      image_b64="QUJD", fileformat="glb")
        finally:
            threed._req = orig
        self.assertEqual(r["taskId"], "task-123")
        self.assertEqual(r["base"], _VOLCES, "填完整端点 → base 归一回基地址（供后端持久化，轮询时不再拼两遍）")
        self.assertEqual(r["model"], "doubao-seed3d-2-0-260328")
        self.assertEqual(r["format"], "glb")
        self.assertEqual(cap["url"], _ENDPOINT, "建任务 URL 只有一段 /tasks，绝不翻倍")
        self.assertIn("--fileformat glb", cap["body"]["content"][0]["text"])

    def test_no_id_raises_friendly(self):
        orig = threed._req
        threed._req = lambda *a, **k: {}
        try:
            with self.assertRaises(RuntimeError) as cm:
                threed.create_3d_task(_VOLCES, "KEY", "m", "x")
        finally:
            threed._req = orig
        self.assertIn("任务", str(cm.exception), "没返回 id 要如实报『任务创建失败』，绝不假装建成")

    def test_retries_on_5xx_then_succeeds(self):
        state = {"n": 0}

        def _req(url, api_key, body=None, method="POST", timeout=60):
            state["n"] += 1
            if state["n"] <= 2:
                raise urllib.error.HTTPError(url, 503, "busy", {}, io.BytesIO(b'{"message":"busy"}'))
            return {"id": "t-ok"}

        orig = threed._req
        threed._req = _req
        try:
            r = threed.create_3d_task(_VOLCES, "KEY", "m", "x")
        finally:
            threed._req = orig
        self.assertEqual(r["taskId"], "t-ok")
        self.assertEqual(state["n"], 3, "前两次 503 退避重试，第三次成功")

    def test_hard_404_raises_immediately_with_code(self):
        def _req(url, api_key, body=None, method="POST", timeout=60):
            raise urllib.error.HTTPError(url, 404, "nf", {}, io.BytesIO(b'{"error":{"message":"no access"}}'))

        orig = threed._req
        threed._req = _req
        try:
            with self.assertRaises(RuntimeError) as cm:
                threed.create_3d_task(_VOLCES, "KEY", "doubao-seed3d-2-0-260328", "x")
        finally:
            threed._req = orig
        self.assertIn("404", str(cm.exception), "非 429/5xx 硬错误立即抛（不空转重试），且带上状态码")


class TestPoll3dTaskOnce(unittest.TestCase):
    """单次轮询核心（后端扫描器 & 同步 generate_3d 共用）：
      · 还在跑（running/queued/未知非终态）→ {status, file:None}，绝不误判失败；
      · 成功 → 下载 + 按真实字节定格式 → {status:"succeeded", file:{b64,mime,ext}}；
      · 平台终态（failed/cancelled/expired）→ 抛 RuntimeError（终结）；
      · 查询本身的网络错误（HTTPError/URLError）**直接向上抛**，交调用方计数容忍——绝不在这层吞掉。
    全程离线：桩替 threed._req + 下载 opener。"""

    def test_running_returns_no_file(self):
        orig = threed._req
        threed._req = lambda *a, **k: {"status": "running"}
        try:
            r = threed.poll_3d_task_once(_VOLCES, "KEY", "t1", "glb")
        finally:
            threed._req = orig
        self.assertEqual(r["status"], "running")
        self.assertIsNone(r["file"])

    def test_queued_treated_as_still_running(self):
        orig = threed._req
        threed._req = lambda *a, **k: {"status": "queued"}
        try:
            r = threed.poll_3d_task_once(_VOLCES, "KEY", "t1", "glb")
        finally:
            threed._req = orig
        self.assertIsNone(r["file"], "queued 也当还在跑，绝不误判失败")

    def test_succeeded_downloads_and_finalizes_zip_to_glb(self):
        inner = b"real-glb-bytes"
        zbuf = io.BytesIO()
        with zipfile.ZipFile(zbuf, "w") as z:
            z.writestr("pbr/mesh_textured_pbr.glb", inner)  # Seed3D 2.0 同构：zip 内单个 glb
        zbytes = zbuf.getvalue()
        orig_req, orig_safe, orig_opener = threed._req, threed.is_safe_url, threed.safe_web_opener
        threed._req = lambda *a, **k: {"status": "succeeded", "content": {"file_url": "https://tos.example/m.zip?sig=1"}}
        threed.is_safe_url = lambda u: True
        threed.safe_web_opener = lambda u: _CtxOpener(zbytes)
        try:
            r = threed.poll_3d_task_once(_VOLCES, "KEY", "t1", "glb")
        finally:
            threed._req, threed.is_safe_url, threed.safe_web_opener = orig_req, orig_safe, orig_opener
        self.assertEqual(r["status"], "succeeded")
        self.assertEqual(r["file"]["ext"], "glb")
        self.assertEqual(base64.b64decode(r["file"]["b64"]), inner, "交付包内那个 glb 的真实字节")

    def test_failed_status_raises_terminal(self):
        orig = threed._req
        threed._req = lambda *a, **k: {"status": "failed", "error": {"message": "boom"}}
        try:
            with self.assertRaises(RuntimeError) as cm:
                threed.poll_3d_task_once(_VOLCES, "KEY", "t1", "glb")
        finally:
            threed._req = orig
        self.assertIn("失败", str(cm.exception))

    def test_network_error_propagates_for_caller_to_count(self):
        def _req(*a, **k):
            raise urllib.error.HTTPError("u", 502, "bad", {}, io.BytesIO(b"{}"))

        orig = threed._req
        threed._req = _req
        try:
            # 关键契约：单次轮询绝不吞网络错误，让调用方（同步内联计数 / 后端扫描器持久化计数）自己决定容忍几次
            with self.assertRaises(urllib.error.HTTPError) as caught:
                threed.poll_3d_task_once(_VOLCES, "KEY", "t1", "glb")
            self.addCleanup(caught.exception.close)
            self.assertEqual(caught.exception.read(), b"{}", "单次查询的响应仍应交给调用方读取")
        finally:
            threed._req = orig


class TestToolMake3dAsyncBranch(unittest.TestCase):
    """用户 2026-07-10「后台好了自动发回窗口」：threedGen.asyncDeliver 为真时，tool_make_3d 只**建任务**、
    立刻回一条『在后台生成了』的话 + side.pending3d（带 taskId），**绝不**死等 generate_3d（那会一次对话卡十几分钟）。
    对照：不设 asyncDeliver 时仍走同步内联出 side.file（零回归）。全程离线：桩替 create_3d_task / generate_3d。"""

    def setUp(self):
        self._orig_create = threed.create_3d_task
        self._orig_gen = threed.generate_3d
        self.created = []
        self.gen_calls = []

        def _fake_create(base_url, api_key, model, prompt, **kw):
            self.created.append({"base_url": base_url, "model": model, "prompt": prompt, **kw})
            return {"taskId": "task-async-1", "base": _VOLCES, "model": model, "format": "glb"}

        def _fake_gen(*a, **kw):
            self.gen_calls.append((a, kw))
            return {"b64": "TU9ERUw=", "mime": "model/gltf-binary", "ext": "glb"}

        threed.create_3d_task = _fake_create
        threed.generate_3d = _fake_gen

    def tearDown(self):
        threed.create_3d_task = self._orig_create
        threed.generate_3d = self._orig_gen
        set_threed_gen(None)
        set_video_source(None)

    def test_async_deliver_emits_pending3d_and_does_not_block(self):
        set_threed_gen({"baseURL": _VOLCES, "apiKey": "KEY",
                        "model": "doubao-seed3d-2-0-260328", "asyncDeliver": True})
        set_video_source({"b64": "QUJD", "mime": "image/png"})  # 会话里最近一张图（图生3D）
        out = tool_make_3d({"prompt": "一个机器人", "title": "机器人"})
        self.assertIsInstance(out, dict)
        p = out["side"]["pending3d"]
        self.assertEqual(p["taskId"], "task-async-1")
        self.assertEqual(p["format"], "glb")
        self.assertEqual(p["title"], "机器人")
        self.assertTrue(p["hasImage"], "图生3D：pending3d 要记录『带了图』")
        self.assertIn("后台", out["text"], "要如实告诉用户『在后台生成了，不用守着等』")
        self.assertEqual(len(self.created), 1, "异步路径只建任务一次")
        self.assertEqual(self.created[0].get("image_b64"), "QUJD", "把会话里的图当参照传下去")
        self.assertEqual(self.gen_calls, [], "异步路径绝不调用同步 generate_3d 死等")
        self.assertNotIn("file", out["side"], "异步此刻还没有文件，只有 pending3d（文件由扫描器取回后自动投递）")

    def test_without_async_deliver_stays_synchronous(self):
        set_threed_gen({"baseURL": _VOLCES, "apiKey": "KEY", "model": "doubao-seed3d-2-0-260328"})
        set_video_source({"b64": "QUJD", "mime": "image/png"})
        out = tool_make_3d({"prompt": "一个机器人"})
        self.assertIn("file", out["side"], "不设 asyncDeliver → 仍同步内联出下载卡片（零回归）")
        self.assertNotIn("pending3d", out["side"])
        self.assertEqual(len(self.gen_calls), 1, "同步路径走 generate_3d 死等拿结果")
        self.assertEqual(self.created, [], "同步路径不走『只建任务』")


class TestMediaPollCli(unittest.TestCase):
    """后端扫描器要调的 media-poll 子命令：把 poll_3d_task_once 的结果翻成一条 media_task 事件，
    并把「查询本身的网络/权限错误」分成 transient（可再试）/ terminal（真不通别空转）——
    这是后端『连续失败几次才放弃』计数的依据，绝不因一次瞬时抖动误杀仍在后台跑的任务。全程离线。"""

    def _run(self, req):
        from owlagent_engine import cli
        emitted = []
        orig_emit, orig_stdin = cli._emit, cli.sys.stdin
        cli._emit = lambda payload: emitted.append(payload)
        cli.sys.stdin = io.StringIO(json.dumps(req))
        try:
            cli.cmd_media_poll(None)
        finally:
            cli._emit, cli.sys.stdin = orig_emit, orig_stdin
        return emitted

    def _task_event(self, emitted):
        return next(e for e in emitted if e.get("type") == "media_task")

    def test_running_emits_running(self):
        orig = threed.poll_3d_task_once
        threed.poll_3d_task_once = lambda *a, **k: {"status": "running", "file": None}
        try:
            ev = self._task_event(self._run({"kind": "threed", "baseURL": _VOLCES, "apiKey": "K", "taskId": "t1"}))
        finally:
            threed.poll_3d_task_once = orig
        self.assertEqual(ev["status"], "running")

    def test_succeeded_emits_file(self):
        orig = threed.poll_3d_task_once
        threed.poll_3d_task_once = lambda *a, **k: {
            "status": "succeeded", "file": {"b64": "QUJD", "mime": "model/gltf-binary", "ext": "glb"}}
        try:
            ev = self._task_event(self._run({"baseURL": _VOLCES, "apiKey": "K", "taskId": "t1"}))
        finally:
            threed.poll_3d_task_once = orig
        self.assertEqual(ev["status"], "succeeded")
        self.assertEqual(ev["file"]["ext"], "glb")
        self.assertEqual(ev["file"]["b64"], "QUJD")

    def test_platform_terminal_emits_failed(self):
        orig = threed.poll_3d_task_once

        def _raise(*a, **k):
            raise RuntimeError("3D 生成失败：boom")

        threed.poll_3d_task_once = _raise
        try:
            ev = self._task_event(self._run({"baseURL": _VOLCES, "apiKey": "K", "taskId": "t1"}))
        finally:
            threed.poll_3d_task_once = orig
        self.assertEqual(ev["status"], "failed")
        self.assertIn("失败", ev["error"])

    def test_http_404_is_terminal_not_transient(self):
        orig = threed.poll_3d_task_once

        def _raise(*a, **k):
            raise urllib.error.HTTPError("u", 404, "nf", {}, io.BytesIO(b'{"message":"no access"}'))

        threed.poll_3d_task_once = _raise
        try:
            ev = self._task_event(self._run({"baseURL": _VOLCES, "apiKey": "K", "taskId": "t1"}))
        finally:
            threed.poll_3d_task_once = orig
        self.assertEqual(ev["status"], "error")
        self.assertFalse(ev["transient"], "404＝密钥没权限/任务不存在，判 terminal 别再空转")

    def test_http_502_is_transient(self):
        orig = threed.poll_3d_task_once

        def _raise(*a, **k):
            raise urllib.error.HTTPError("u", 502, "bad", {}, io.BytesIO(b"{}"))

        threed.poll_3d_task_once = _raise
        try:
            ev = self._task_event(self._run({"baseURL": _VOLCES, "apiKey": "K", "taskId": "t1"}))
        finally:
            threed.poll_3d_task_once = orig
        self.assertEqual(ev["status"], "error")
        self.assertTrue(ev["transient"], "502＝平台/网关抖动，判 transient 可再试")

    def test_urlerror_is_transient(self):
        orig = threed.poll_3d_task_once

        def _raise(*a, **k):
            raise urllib.error.URLError("timed out")

        threed.poll_3d_task_once = _raise
        try:
            ev = self._task_event(self._run({"baseURL": _VOLCES, "apiKey": "K", "taskId": "t1"}))
        finally:
            threed.poll_3d_task_once = orig
        self.assertEqual(ev["status"], "error")
        self.assertTrue(ev["transient"])

    def test_missing_taskid_errors_terminal(self):
        ev = self._task_event(self._run({"baseURL": _VOLCES, "apiKey": "K"}))
        self.assertEqual(ev["status"], "error")
        self.assertFalse(ev["transient"], "缺 taskId＝调用参数就不对，terminal 别空转重试")

    def test_unsupported_kind_rejected(self):
        ev = self._task_event(self._run({"kind": "video", "baseURL": _VOLCES, "apiKey": "K", "taskId": "t1"}))
        self.assertEqual(ev["status"], "error")
        self.assertFalse(ev["transient"], "暂不支持的类型如实拒，绝不假装能轮询")


if __name__ == "__main__":
    unittest.main()
