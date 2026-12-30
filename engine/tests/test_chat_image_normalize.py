# -*- coding: utf-8 -*-
"""对话来图规范化门禁（2026-08-29·铁律0 对齐主对话）：外部通道来图是平台原图，超高分辨率/超大字节
直进模型 API 会撞硬限 400；主对话前端上传前已压 1568px（attachments.resizeImage 同口径）。
attachops.normalize_chat_images 在 enrich 入口一处统一压——全通道（企微/飞书/钉钉/个人微信/定时任务）受益。

钉死的铁律：
  ① 超边图（3200x2000 PNG）→ 等比压到最长边 ≤1568，且仍是可解码的图；
  ② 小图（≤1568px 且 ≤4MB）原样零改动（主对话常态不烧 CPU）；
  ③ GIF 原样（动图重编码丢帧）；非 data: 的 http URL 原样；
  ④ 坏 base64 / 非字符串 → 原样、绝不抛（绝不因规范化让图读不了）；
  ⑤ enrich_attachments_in_messages 末尾真调它（接线在位·不是死代码）。
全程离线、绝不连网、绝不调模型。"""
import base64
import io
import unittest

from owlagent_engine import tools  # 先 tools（族内环形引用的既定次序·与 test_attachment_extract 同款）

_CHAT_IMG_MAX_EDGE = tools._CHAT_IMG_MAX_EDGE
_normalize_one_chat_image = tools._normalize_one_chat_image
normalize_chat_images = tools.normalize_chat_images
enrich_attachments_in_messages = tools.enrich_attachments_in_messages


def _png_data_url(w, h, color=(200, 30, 30)):
    try:
        from PIL import Image
    except Exception:  # noqa: BLE001
        raise unittest.SkipTest("PIL 不可用——本测试依赖 PIL 造图/验图")
    im = Image.new("RGB", (w, h), color)
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def _jpeg_data_url(w, h):
    from PIL import Image

    im = Image.new("RGB", (w, h), (30, 30, 200))
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=95)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def _size_of(du):
    from PIL import Image

    raw = base64.b64decode(du.split(",", 1)[1])
    return Image.open(io.BytesIO(raw)).size


class TestNormalizeChatImages(unittest.TestCase):
    def test_big_png_scaled_to_1568(self):
        big = _png_data_url(3200, 2000)
        out = _normalize_one_chat_image(big)
        self.assertNotEqual(out, big, "超边图必须被压")
        w, h = _size_of(out)
        self.assertLessEqual(max(w, h), _CHAT_IMG_MAX_EDGE, "最长边 ≤1568")
        self.assertEqual(round(w / h), round(3200 / 2000), "等比（宽高比不变）")

    def test_big_jpeg_scaled(self):
        out = _normalize_one_chat_image(_jpeg_data_url(2000, 3000))
        w, h = _size_of(out)
        self.assertLessEqual(max(w, h), _CHAT_IMG_MAX_EDGE, "JPEG 超边同样压")
        self.assertTrue(out.startswith("data:image/jpeg;"), "JPEG 保持原 MIME")

    def test_small_untouched(self):
        small = _png_data_url(100, 100)
        self.assertEqual(_normalize_one_chat_image(small), small, "小图原样零改动（主对话常态）")

    def test_gif_and_url_untouched(self):
        gif = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
        self.assertEqual(_normalize_one_chat_image(gif), gif, "GIF 跳过（动图重编码丢帧）")
        url = "https://example.com/a.jpg"
        self.assertEqual(_normalize_one_chat_image(url), url, "http URL 原样")

    def test_garbage_never_raises(self):
        for bad in ["data:image/png;base64,!!!not-base64!!!", "", None, 123, "data:image/png;base64,"]:
            self.assertEqual(_normalize_one_chat_image(bad), bad, "坏输入原样返回、绝不抛")

    def test_exif_upright_portrait_photo(self):
        """★竖拍照片 EXIF 方向转正（2026-08-29·真机识图质量）：外部通道原图直进引擎没转正 → 竖拍在模型眼里横倒。"""
        from PIL import Image

        # 造一张「存储为 800x600 横、EXIF Orientation=6（应转成 600x800 竖）」的照片——正是手机竖拍的存储形态
        im = Image.new("RGB", (800, 600), (30, 30, 220))
        exif = Image.Exif()
        exif[274] = 6  # Orientation
        buf = io.BytesIO()
        im.save(buf, format="JPEG", exif=exif)
        du = "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
        out = _normalize_one_chat_image(du)
        self.assertNotEqual(out, du, "带 EXIF 方向的图必须被重编码转正（小图也不例外）")
        w, h = _size_of(out)
        self.assertEqual((w, h), (600, 800), "Orientation=6 → 转成 600x800 竖版（模型看到正的）")
        # 转正后不再带 EXIF 方向（防下游二次转）
        im2 = Image.open(io.BytesIO(base64.b64decode(out.split(",", 1)[1])))
        self.assertNotEqual((im2.getexif() or {}).get(274), 6, "转正后 EXIF 方向已剥除")

    def test_exif_upright_direct(self):
        """_exif_upright 单元：正常图原样、无 EXIF 原样。"""
        from PIL import Image

        im = Image.new("RGB", (50, 40))
        self.assertIs(tools._exif_upright(im), im, "无 EXIF 的图原样返回（零开销）")

    def test_messages_inplace_and_role_scoped(self):
        big = _png_data_url(2600, 400)
        small = _png_data_url(80, 80)
        msgs = [
            {"role": "user", "content": "看图", "images": [big, small]},
            {"role": "assistant", "content": "……", "images": [big]},  # 助手历史不动
            {"role": "user", "content": "没图"},
        ]
        normalize_chat_images(msgs)
        self.assertNotEqual(msgs[0]["images"][0], big, "用户大图被压")
        self.assertEqual(msgs[0]["images"][1], small, "用户小图原样")
        self.assertEqual(msgs[1]["images"][0], big, "助手历史图不动")
        self.assertNotIn("images", msgs[2], "无图消息不添乱")

    def test_wired_into_enrich(self):
        """enrich 末尾真调 normalize（接线在位·防回归成死代码）。"""
        big = _png_data_url(3200, 2400)
        f = {"name": "图.png", "mime": "image/png", "dataUrl": big}
        msgs = [{"role": "user", "content": "（看这张）", "images": [big], "files": [f]}]
        try:
            enrich_attachments_in_messages(msgs)
        except Exception:  # noqa: BLE001 enrich 内部桩依赖缺啥都不能炸这条断言
            pass
        self.assertLessEqual(max(_size_of(msgs[0]["images"][0])), _CHAT_IMG_MAX_EDGE,
                             "enrich 走完：用户大图已被规范化")


if __name__ == "__main__":
    unittest.main()
