# -*- coding: utf-8 -*-
"""门禁：多图上传的**角色标签**——一次传几张图，要能分清哪张是 LOGO、哪张是产品图、哪张只是参考。

病根（真机）：图片进 images 时只剩 dataUrl 字符串，文件名当场丢了；后端 resolveLogo 取的是 images[0]——
传「背景图 + 公司logo.png」两张，贴到海报左上角的是**背景图**。这里把整条链钉死：
  · 文件名/透明底 → 角色推断（20 组样本 ≥90%）；
  · LOGO 走「贴真图」而不是让生图模型重画，且贴的是**角色判出来的那张**、不再是第一张；
  · 模型给的 image_roles 覆盖表以模型为准（系统判错能一句话纠正）；
  · 单张图＝今天的语义，一个字都不改（零回归）；
  · 角色旁注注入的是**正文**——两条通道自动都带上，绝不是只改了 openai 那一条。
"""
import base64
import io
import unittest

from owlagent_engine import agent, anthropic_chat, tools


def _png(w, h, alpha=False):
    from PIL import Image

    im = Image.new("RGBA" if alpha else "RGB", (w, h), (255, 0, 0, 0) if alpha else (12, 34, 56))
    buf = io.BytesIO()
    im.save(buf, "PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


_SAMPLES = [
    ("公司logo.png", "logo"),
    ("品牌标识-透明底.png", "logo"),
    ("世昌商标.jpg", "logo"),
    ("LOGO_final_v2.PNG", "logo"),
    ("企业标志（新）.png", "logo"),
    ("收款二维码.png", "qr"),
    ("微信付款码.jpg", "qr"),
    ("参考图1.jpg", "reference"),
    ("风格参考.png", "reference"),
    ("moodboard-2.jpg", "reference"),
    ("竞品案例截图.png", "reference"),
    ("产品实拍A.jpg", "product"),
    ("主图.png", "product"),
    ("商品白底图.jpg", "product"),
    ("SKU-8842.png", "product"),
    ("要改的原图.png", "edit_target"),
    ("原稿-待改.jpg", "edit_target"),
    ("海报原图.png", "edit_target"),
    ("IMG_2043.JPG", ""),
    ("DSC00871.jpeg", ""),
]


class TestRoleInference(unittest.TestCase):
    def test_20_samples_accuracy(self):
        """20 组样本准确率 ≥90%（卡面验收线）。走 infer_image_roles 全链，不是只测关键词表。"""
        names = [n for n, _ in _SAMPLES]
        urls = [_png(800, 600) for _ in _SAMPLES]
        got = tools.infer_image_roles(names, urls)
        hits = [i for i, (n, want) in enumerate(_SAMPLES) if got[i]["role"] == want]
        miss = [(_SAMPLES[i][0], got[i]["role"], _SAMPLES[i][1])
                for i in range(len(_SAMPLES)) if i not in hits]
        self.assertGreaterEqual(len(hits), 18, "20 组样本命中 %d 组（<18＝低于 90%%）；错判：%s" % (len(hits), miss))

    def test_transparent_small_png_is_logo_without_name(self):
        """没有文件名时靠像素：透明底小图＝标志的强特征。"""
        roles = tools.infer_image_roles(["", ""], [_png(2400, 1600), _png(300, 120, alpha=True)])
        self.assertEqual(roles[1]["role"], "logo")
        self.assertTrue(roles[1]["confident"])

    def test_large_opaque_is_not_logo(self):
        """防把背景大图当 LOGO 贴上去：大尺寸不透明图绝不判 logo，且不给高置信。"""
        roles = tools.infer_image_roles(["", ""], [_png(2400, 1600), _png(300, 120, alpha=True)])
        self.assertNotEqual(roles[0]["role"], "logo")
        self.assertFalse(roles[0]["confident"])

    def test_single_image_no_inference(self):
        """单图＝今天的语义：不推断、零开销、零改动。"""
        roles = tools.infer_image_roles(["公司logo.png"], [_png(300, 120, alpha=True)])
        self.assertEqual(roles[0]["role"], "")

    def test_note_empty_when_all_unknown(self):
        roles = tools.infer_image_roles(["IMG_1.jpg", "IMG_2.jpg"], [_png(800, 600), _png(800, 600)])
        self.assertEqual(tools.image_roles_note(roles), "")


class TestRolePoolAndLogoPick(unittest.TestCase):
    def setUp(self):
        tools.set_uploaded_image_roles([], [])

    def tearDown(self):
        tools.set_uploaded_image_roles([], [])

    def test_logo_bytes_come_from_role_not_index0(self):
        """钉死「不再是 imgs[0]」：传「背景图 + 公司logo.png」，取到的 LOGO 字节是**第二张**。"""
        bg, lg = _png(2400, 1600), _png(300, 120, alpha=True)
        roles = tools.infer_image_roles(["背景.jpg", "公司logo.png"], [bg, lg])
        tools.set_uploaded_image_roles([bg, lg], roles)
        self.assertEqual(tools.role_image_bytes("logo"), base64.b64decode(lg.split(",", 1)[1]))
        self.assertNotEqual(tools.role_image_bytes("logo"), base64.b64decode(bg.split(",", 1)[1]))

    def test_model_override_wins(self):
        """系统判错时以模型给的 image_roles 为准。"""
        a, b = _png(2400, 1600), _png(300, 120, alpha=True)
        roles = tools.infer_image_roles(["背景.jpg", "公司logo.png"], [a, b])
        tools.set_uploaded_image_roles([a, b], roles)
        self.assertEqual(tools.role_image_bytes("logo", {"1": "logo"}),
                         base64.b64decode(a.split(",", 1)[1]))

    def test_logo_and_qr_both_available(self):
        """今天「LOGO 图与二维码图二选一」的限制解除：两张各取各的。"""
        lg, qr = _png(300, 120, alpha=True), _png(400, 400)
        roles = tools.infer_image_roles(["公司logo.png", "收款二维码.png"], [lg, qr])
        tools.set_uploaded_image_roles([lg, qr], roles)
        self.assertEqual(tools.role_image_bytes("logo"), base64.b64decode(lg.split(",", 1)[1]))
        self.assertEqual(tools.role_image_bytes("qr"), base64.b64decode(qr.split(",", 1)[1]))

    def test_missing_role_returns_none_not_wrong_image(self):
        """没有该角色的图 → None（调用方回落今天的取图），绝不随手拿一张顶上。"""
        a, b = _png(800, 600), _png(800, 600)
        tools.set_uploaded_image_roles([a, b], tools.infer_image_roles(["IMG_1.jpg", "IMG_2.jpg"], [a, b]))
        self.assertIsNone(tools.role_image_bytes("logo"))

    def test_pool_reset_each_round(self):
        """每轮重置：上一轮的角色绝不带到这一轮。"""
        lg = _png(300, 120, alpha=True)
        tools.set_uploaded_image_roles([lg, _png(800, 600)],
                                       tools.infer_image_roles(["公司logo.png", "x.jpg"], [lg, _png(800, 600)]))
        self.assertIsNotNone(tools.role_image_bytes("logo"))
        tools.set_uploaded_image_roles([], [])
        self.assertIsNone(tools.role_image_bytes("logo"))


class TestRoleNoteAllChannels(unittest.TestCase):
    """角色旁注注入的是**正文**，所以两条通道自动都带上——钉死"不是只改了 openai 那一条"。"""

    def _msgs_with_note(self):
        lg, pd = _png(300, 120, alpha=True), _png(2400, 1600)
        roles = tools.infer_image_roles(["公司logo.png", "产品实拍.jpg"], [lg, pd])
        note = tools.image_roles_note(roles)
        self.assertTrue(note)
        return [{"role": "user", "content": "做张海报\n\n" + note, "images": [lg, pd]}], note

    def test_note_reaches_all_channels(self):
        msgs, note = self._msgs_with_note()
        key = "本条消息的图片角色"
        a_text = "\n".join(b.get("text", "") for b in anthropic_chat.build_messages(msgs)[0]["content"]
                           if b.get("type") == "text")
        o = agent._openai_messages("系统提示", msgs)[1]["content"]
        o_text = o if isinstance(o, str) else "\n".join(c.get("text", "") for c in o if c.get("type") == "text")
        for name, txt in (("anthropic", a_text), ("openai", o_text)):
            self.assertIn(key, txt, name)
            self.assertIn("图1＝LOGO", txt, name)
            self.assertIn("图2＝产品图", txt, name)
        self.assertIn("判错", note)  # 可纠正：明说判错了怎么办


class TestMakeImageUsesRoleLogo(unittest.TestCase):
    """LOGO 走「合成真图」而不是让生图模型重画；且贴的是角色判出来的那张。"""

    def setUp(self):
        from owlagent_engine import brandstyle, ppt_assets

        self.lg, self.bg = _png(300, 120, alpha=True), _png(2400, 1600)
        tools.set_uploaded_image_roles([self.bg, self.lg],
                                       tools.infer_image_roles(["背景.jpg", "公司logo.png"], [self.bg, self.lg]))
        ppt_assets.set_logo(base64.b64decode(self.bg.split(",", 1)[1]))  # 后端 resolveLogo 递来的是 images[0]＝背景图
        brandstyle.set_brand_style(None)

    def tearDown(self):
        from owlagent_engine import ppt_assets

        tools.set_uploaded_image_roles([], [])
        ppt_assets.set_logo(None)

    def test_logo_composited_from_role_and_prompt_has_no_draw_logo(self):
        from unittest import mock

        from owlagent_engine import mediatools

        seen = {}

        def _fake_gen(base_url, api_key, model, prompt, size="", **kw):
            seen["prompt"] = prompt
            return [{"b64": _png(1024, 1024).split(",", 1)[1], "mime": "image/png"}]

        used = {}

        def _fake_comp(image_b64, logo_bytes):
            used["logo"] = logo_bytes
            return image_b64 + "X"

        from owlagent_engine import image as _image_mod

        tools.set_image_gen({"type": "openai", "baseURL": "http://x", "apiKey": "k", "model": "gpt-image"})
        try:
            with mock.patch.object(mediatools, "_composite_logo_b64", _fake_comp), \
                    mock.patch.object(_image_mod, "generate_image", _fake_gen):
                out = mediatools.tool_make_image({"prompt": "开业海报，主标题写「盛大开业」", "logo": True})
        finally:
            tools.set_image_gen(None)
        # 贴的是**角色判出来的那张 LOGO**，不是后端递来的 images[0]（背景图）
        self.assertEqual(used.get("logo"), base64.b64decode(self.lg.split(",", 1)[1]))
        self.assertNotEqual(used.get("logo"), base64.b64decode(self.bg.split(",", 1)[1]))
        # 生图 prompt 里绝不让模型自己画 LOGO
        low = (seen.get("prompt") or "").lower()
        for bad in ("画一个 logo", "画一个logo", "draw a logo", "logo 占位", "logo占位"):
            self.assertNotIn(bad, low)
        text = out["text"] if isinstance(out, dict) else str(out)
        self.assertIn("如有误请告诉我", text)  # 回执可纠正


class TestEndToEndThroughRunChatPayload(unittest.TestCase):
    """跑**真** run_chat_payload 预处理：角色旁注只注一次、真进了最后一条用户消息，且 LOGO 按角色改取。"""

    def test_role_note_injected_once_and_logo_overridden(self):
        from unittest import mock

        from owlagent_engine import cli_chat, ppt_assets

        lg, bg = _png(300, 120, alpha=True), _png(2400, 1600)
        seen = []

        def fake_run_agent(providers, messages, caller_system, memory, skills):
            seen.append([dict(m) for m in messages])
            yield {"type": "text", "text": "好的"}

        req = {
            "messages": [{"role": "user", "content": "做张海报", "images": [bg, lg],
                          "imageNames": ["背景.jpg", "公司logo.png"]}],
            "providers": [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}],
        }
        ppt_assets.set_logo(base64.b64decode(bg.split(",", 1)[1]))  # 后端 resolveLogo 递来的是 images[0]＝背景图
        try:
            with mock.patch.object(cli_chat, "_emit", lambda ev: None), \
                 mock.patch.object(cli_chat, "_cli_run_agent", side_effect=fake_run_agent), \
                 mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
                 mock.patch("owlagent_engine.cli.run_agent", side_effect=fake_run_agent):
                cli_chat.run_chat_payload(req)
            content = seen[-1][-1]["content"]
            self.assertEqual(content.count("本条消息的图片角色"), 1, "旁注只能注一次")
            self.assertIn("图2＝LOGO", content)
            self.assertIn("做张海报", content)
            # LOGO 通道已按角色改取第二张（不再是后端递来的 images[0]＝背景图）
            self.assertEqual(ppt_assets.logo_bytes(), base64.b64decode(lg.split(",", 1)[1]))
            self.assertEqual(tools.role_image_bytes("logo"), base64.b64decode(lg.split(",", 1)[1]))
        finally:
            ppt_assets.set_logo(None)
            tools.set_uploaded_image_roles([], [])

    def test_single_image_leaves_content_untouched(self):
        """单图＝今天的语义：正文一个字都不加、LOGO 通道原样不动（零回归）。"""
        from unittest import mock

        from owlagent_engine import cli_chat, ppt_assets

        bg = _png(2400, 1600)
        seen = []

        def fake_run_agent(providers, messages, caller_system, memory, skills):
            seen.append([dict(m) for m in messages])
            yield {"type": "text", "text": "好的"}

        req = {"messages": [{"role": "user", "content": "看图", "images": [bg], "imageNames": ["公司logo.png"]}],
               "providers": [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}]}
        ppt_assets.set_logo(base64.b64decode(bg.split(",", 1)[1]))
        try:
            with mock.patch.object(cli_chat, "_emit", lambda ev: None), \
                 mock.patch.object(cli_chat, "_cli_run_agent", side_effect=fake_run_agent), \
                 mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
                 mock.patch("owlagent_engine.cli.run_agent", side_effect=fake_run_agent):
                cli_chat.run_chat_payload(req)
            self.assertNotIn("本条消息的图片角色", seen[-1][-1]["content"])
            self.assertIsNone(tools.role_image_bytes("logo"))
        finally:
            ppt_assets.set_logo(None)
            tools.set_uploaded_image_roles([], [])


class TestLogoAndQrTogether(unittest.TestCase):
    """「一张 LOGO 图 + 一张二维码图」两张都能贴（今天是二选一）；贴不上的一律如实说，绝不闷声留空位。"""

    def _run(self, names, args):
        from unittest import mock

        from owlagent_engine import brandstyle, image as _image_mod, mediatools, ppt_assets

        urls = [_png(300, 120, alpha=True), _png(400, 400)]
        tools.set_uploaded_image_roles(urls, tools.infer_image_roles(names, urls))
        ppt_assets.set_logo(base64.b64decode(urls[0].split(",", 1)[1]))
        brandstyle.set_brand_style(None)
        hits = {"logo": 0, "qr": 0}
        tools.set_image_gen({"type": "openai", "baseURL": "http://x", "apiKey": "k", "model": "gpt-image"})
        try:
            with mock.patch.object(mediatools, "_composite_logo_b64", lambda b, lb: (hits.__setitem__("logo", hits["logo"] + 1), b + "L")[1]), \
                    mock.patch.object(mediatools, "_composite_qr_b64", lambda b, qb: (hits.__setitem__("qr", hits["qr"] + 1), b + "Q")[1]), \
                    mock.patch.object(_image_mod, "generate_image",
                                      lambda *a, **k: [{"b64": _png(1024, 1024).split(",", 1)[1], "mime": "image/png"}]):
                out = mediatools.tool_make_image(args)
        finally:
            tools.set_image_gen(None)
            tools.set_uploaded_image_roles([], [])
            ppt_assets.set_logo(None)
        return hits, (out["text"] if isinstance(out, dict) else str(out))

    def test_both_pasted_when_roles_clear(self):
        hits, text = self._run(["公司logo.png", "收款二维码.png"], {"prompt": "开业海报", "logo": True, "qr": True})
        self.assertEqual(hits["logo"], 1)
        self.assertEqual(hits["qr"], 1)
        self.assertIn("LOGO", text)

    def test_missing_qr_image_said_honestly(self):
        """只认出 LOGO、模型却要贴二维码 → 如实说「二维码没贴上」并给出下一步，绝不拿 LOGO 冒充二维码。"""
        hits, text = self._run(["公司logo.png", "背景大图.jpg"], {"prompt": "开业海报", "logo": True, "qr": True})
        self.assertEqual(hits["qr"], 0)
        self.assertIn("二维码没贴上", text)
        self.assertEqual(hits["logo"], 1)  # LOGO 照贴，不受牵连


class TestSchemaDocumented(unittest.TestCase):
    def test_image_roles_documented(self):
        d = (((tools.TOOLS["make_image"].get("parameters") or {}).get("properties") or {})
             .get("image_roles") or {}).get("description") or ""
        self.assertTrue(d.strip())
        for kw in ("logo", "reference", "product", "edit_target", "edit_image"):
            self.assertIn(kw, d)

    def test_prompt_has_multi_image_role_rule(self):
        from owlagent_engine import prompt

        self.assertIn("多图上传按角色理解", prompt.TOOL_GUIDE)
        self.assertIn("edit_image", prompt.TOOL_GUIDE)


if __name__ == "__main__":
    unittest.main()
