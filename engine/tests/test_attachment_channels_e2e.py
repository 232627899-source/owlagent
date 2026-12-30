# -*- coding: utf-8 -*-
"""端到端门禁：一份「真 PDF」+「真·带内嵌图的 Word」走完整管道，三条对话通道各自产出正确的块。

这是「别让用户当测试员」的整管道证明——单元测试各自证了管道的一截（抽文字 / 抽内嵌图 / enrich 注入 /
各通道构造器），但没人证过「真文件经引擎预处理后、在**各条通道上都**变成模型真能读的块」。本文件用**真**
fixtures 端到端跑一遍：

  fixtures（全程离线现造、绝不连网、绝不调任何模型）：
    · 真 PDF —— reportlab 现写一页文字（仿用户上传的 1.pdf）；
    · 真 docx —— python-docx 写正文 + add_picture 嵌入一张真 PNG（PIL 现造的噪声图，>3072 字节，仿
      用户那句「PDF/Word 里除了文字还有图片」）。

  管道：enrich_attachments_in_messages（cmd_chat 进主循环前那一步）→ 分别喂给
    · anthropic_chat.build_messages（Claude 通道）
    · agent._openai_messages（openai 兼容通道）

  钉死的铁律：
    ① PDF 在 enrich 后仍无 text、不进 images（留给 Claude 通道原生 document 块连图带字一起读）；
       Claude 通道 → document 块（原始字节一字不少）；openai 兼容 → 文件名+「无法读取」附注。
    ② 带图的 Word：文字被抽出注入 f["text"]、内嵌图被取出挂到该条消息 images；
       两通道都把那张图当**视觉块**渲染（image / image_url），且文字都进得去。
    ③ 全链高保真：PDF 原字节、内嵌图原字节经管道后**逐字节相等**，绝不被截断/丢失。

  谁日后把 PDF 改成纯抽文字（丢图）、把 office 内嵌图丢掉、或哪条通道少渲染一种块，这里当场红灯。
"""
import base64
import io
import unittest

from owlagent_engine import agent, anthropic_chat, tools

_PDF_MIME = "application/pdf"
_DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


def _data_url(mime, raw):
    return "data:%s;base64,%s" % (mime, base64.b64encode(raw).decode("ascii"))


def _real_png_over_3kb():
    """PIL 现造一张噪声 PNG：噪声难压缩 → 远超 3072 字节门槛，且是 python-docx 能嵌入的真 PNG。"""
    import random

    from PIL import Image

    rnd = random.Random(20260620)
    img = Image.new("RGB", (120, 120))
    img.putdata([(rnd.randrange(256), rnd.randrange(256), rnd.randrange(256)) for _ in range(120 * 120)])
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def _real_docx_with_image(text, png):
    """真 docx：一段正文 + 一张真嵌入图（python-docx 把原始 PNG 原样存进 word/media/）。"""
    from docx import Document

    d = Document()
    d.add_paragraph(text)
    d.add_picture(io.BytesIO(png))
    buf = io.BytesIO()
    d.save(buf)
    return buf.getvalue()


def _real_pdf_bytes(text):
    """真 PDF：reportlab 现写一页文字（引擎侧不解析其字节，纯当原件原样递给 Claude 通道）。"""
    from reportlab.pdfgen import canvas as rl_canvas

    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(595, 842))
    c.setFont("Helvetica", 12)
    c.drawString(72, 770, text)
    c.showPage()
    c.save()
    return buf.getvalue()


class TestEndToEndAllChannels(unittest.TestCase):
    """真 PDF + 真·带图 Word，经 enrich 预处理后，各通道各自产出正确块（含全链字节级保真）。"""

    @classmethod
    def setUpClass(cls):
        cls.png = _real_png_over_3kb()
        # 自证 fixture 站得住：内嵌图必须真的超过「碎图」门槛，否则 enrich 会（正确地）把它当碎图丢掉，
        # 那样这个端到端就名存实亡了。
        assert len(cls.png) > tools._ATTACH_IMG_MIN_BYTES, len(cls.png)
        cls.docx = _real_docx_with_image(
            "这是合同正文：甲方与乙方约定如下，请将全部文字翻译成中文。", cls.png
        )
        cls.pdf = _real_pdf_bytes("Original PDF text that should be translated into Chinese.")

    def _fresh_msgs(self):
        return [
            {
                "role": "user",
                "content": "把这些文件里的文字全部翻译成中文",
                "files": [
                    {"name": "1.pdf", "mime": _PDF_MIME, "dataUrl": _data_url(_PDF_MIME, self.pdf)},
                    {"name": "2.docx", "mime": _DOCX_MIME, "dataUrl": _data_url(_DOCX_MIME, self.docx)},
                ],
            }
        ]

    # ---------- 预处理（两通道共用的那一步） ----------
    def test_enrich_pdf_kept_docx_text_and_image_lifted(self):
        msgs = self._fresh_msgs()
        tools.enrich_attachments_in_messages(msgs)
        pdf_f, docx_f = msgs[0]["files"]
        # PDF：仍无 text、不进 images（留给原生 document 块）
        self.assertIsNone(pdf_f.get("text"))
        # docx：文字抽出注入
        self.assertIn("甲方与乙方", docx_f.get("text") or "")
        # 内嵌图：取出挂到该条消息 images，且字节与原图逐字节相等（没被压/截）
        imgs = msgs[0].get("images")
        self.assertTrue(imgs and len(imgs) == 1, imgs)
        self.assertTrue(imgs[0].startswith("data:image/png;base64,"))
        self.assertEqual(base64.b64decode(imgs[0].split(",", 1)[1]), self.png)

    # ---------- 整条 cmd_chat 进主循环前的预处理全跑一遍（真生产路径） ----------
    def test_full_preloop_anthropic_channel_survives(self):
        """单独的 builder 测试跳过了中间两步——这条把 cmd_chat 进主循环前的**完整预处理**跑一遍：
        enrich → condense_media（短文不压、纯本地不调模型）→ describe_images_for_textonly（视觉模型 early-return），
        证真 PDF + 真·带图 Word 走完三步在 Claude 通道上仍各就各位（document 块 + image 块 + docx 文字俱全）。"""
        from owlagent_engine import digest, imagedesc

        msgs = self._fresh_msgs()
        provs = [{"type": "anthropic", "model": "claude-sonnet-4"}]  # 视觉模型
        tools.enrich_attachments_in_messages(msgs)
        digest.condense_media(provs, msgs, None)  # 短文（远低于阈值）+ 视觉意图：纯本地、不触发任何模型调用
        imagedesc.describe_images_for_textonly(provs, msgs)  # 视觉模型 → 原样不动，内嵌图保留

        pdf_f, docx_f = msgs[0]["files"]
        self.assertIsNone(pdf_f.get("text"))  # PDF 三步都没被抽成文字（留给 document 块连图读）
        self.assertIn("甲方与乙方", docx_f.get("text") or "")  # docx 文字仍在
        self.assertEqual(len(msgs[0].get("images") or []), 1)  # 内嵌图没被三步里任何一步丢掉

        blocks = anthropic_chat.build_messages(msgs)[0]["content"]
        self.assertEqual(len([b for b in blocks if b.get("type") == "document"]), 1)
        self.assertEqual(len([b for b in blocks if b.get("type") == "image"]), 1)
        self.assertIn(
            "甲方与乙方", "\n".join(b.get("text", "") for b in blocks if b.get("type") == "text")
        )

    # ---------- 通道一：Claude（anthropic Messages） ----------
    def test_anthropic_channel_blocks(self):
        msgs = self._fresh_msgs()
        tools.enrich_attachments_in_messages(msgs)
        out = anthropic_chat.build_messages(msgs)
        self.assertEqual(len(out), 1)
        blocks = out[0]["content"]
        kinds = [b.get("type") for b in blocks]

        # PDF → 恰一个原生 document 块，媒体类型 application/pdf，原始字节一字不少
        docs = [b for b in blocks if b.get("type") == "document"]
        self.assertEqual(len(docs), 1, kinds)
        self.assertEqual(docs[0]["source"]["media_type"], "application/pdf")
        self.assertEqual(base64.b64decode(docs[0]["source"]["data"]), self.pdf)

        # 内嵌图 → 恰一个 image 块（base64 png），字节逐字节相等
        imgs = [b for b in blocks if b.get("type") == "image"]
        self.assertEqual(len(imgs), 1, kinds)
        self.assertEqual(imgs[0]["source"]["type"], "base64")
        self.assertEqual(imgs[0]["source"]["media_type"], "image/png")
        self.assertEqual(base64.b64decode(imgs[0]["source"]["data"]), self.png)

        # docx 文字进了某个 text 块；PDF 有附注提示通读
        all_text = "\n".join(b.get("text", "") for b in blocks if b.get("type") == "text")
        self.assertIn("甲方与乙方", all_text)
        self.assertIn("1.pdf", all_text)
        # 绝不把 PDF 抽成纯文字塞进 text（那会丢图）——PDF 的英文原文不该出现在任何 text 块里
        self.assertNotIn("Original PDF text", all_text)

    # ---------- 通道二：openai 兼容 ----------
    def test_openai_compatible_channel_blocks(self):
        msgs = self._fresh_msgs()
        tools.enrich_attachments_in_messages(msgs)
        out = agent._openai_messages("系统提示", msgs)
        # out[0] = system，out[1] = 这条用户消息
        self.assertEqual(out[0]["role"], "system")
        user = out[1]
        self.assertEqual(user["role"], "user")
        # 有内嵌图 → content 应是数组（vision 形态），而非纯字符串
        self.assertIsInstance(user["content"], list)

        imgs = [c for c in user["content"] if c.get("type") == "image_url"]
        self.assertEqual(len(imgs), 1)
        self.assertEqual(base64.b64decode(imgs[0]["image_url"]["url"].split(",", 1)[1]), self.png)

        texts = [c for c in user["content"] if c.get("type") == "text"]
        joined = "\n".join(c.get("text", "") for c in texts)
        # docx 文字读得到；PDF 这条通道无原生读 PDF 能力 → 如实附注「无法读取」，绝不谎称读到了
        self.assertIn("甲方与乙方", joined)
        self.assertIn("1.pdf", joined)
        self.assertIn("无法读取", joined)
        self.assertNotIn("Original PDF text", joined)


class TestPlainChannelPdfText(unittest.TestCase):
    """T123-d：**没有原生 PDF 直读**的通道（openai 兼容/ollama）也要读到 PDF 的文字。

    钉死三条：
      ① 传了 channel="openai-compatible" → PDF 正文进 f["text"]，openai 兼容通道的文本里真有正文、不再是「无法读取」；
      ② 同一批消息再喂 Claude 构造器 → **仍发原生 document 块**且原字节逐字节相等（回退换家零掉能力）；
      ③ 不传 channel（缺省）与 Claude 通道 → 一个字都不抽（与今天逐字节一致）。
    """

    @classmethod
    def setUpClass(cls):
        cls.pdf = _real_pdf_bytes("Original PDF text that should be translated into Chinese.")

    def _msgs(self):
        return [
            {
                "role": "user",
                "content": "读一下这份 PDF",
                "files": [{"name": "1.pdf", "mime": _PDF_MIME, "dataUrl": _data_url(_PDF_MIME, self.pdf)}],
            }
        ]

    def test_openai_channel_pdf_text_extracted(self):
        msgs = self._msgs()
        tools.enrich_attachments_in_messages(msgs, channel="openai-compatible")
        pdf_f = msgs[0]["files"][0]
        self.assertIn("Original PDF text", pdf_f.get("text") or "")
        self.assertTrue(pdf_f.get("pdfNative"))
        out = agent._openai_messages("系统提示", msgs)
        joined = out[1]["content"] if isinstance(out[1]["content"], str) else "\n".join(
            c.get("text", "") for c in out[1]["content"]
        )
        self.assertIn("Original PDF text", joined)  # 本通道真读到了 PDF 正文
        self.assertNotIn("无法读取", joined)        # 不再是「收到了但读不了」

    def test_anthropic_zero_regression_under_openai_channel(self):
        """铁律 0 钉子：openai 通道抽过字的同一批消息，回退切到 Claude 仍走原生 document 块（连图带版式）。"""
        msgs = self._msgs()
        tools.enrich_attachments_in_messages(msgs, channel="openai-compatible")
        blocks = anthropic_chat.build_messages(msgs)[0]["content"]
        docs = [b for b in blocks if b.get("type") == "document"]
        self.assertEqual(len(docs), 1, [b.get("type") for b in blocks])
        self.assertEqual(base64.b64decode(docs[0]["source"]["data"]), self.pdf)
        all_text = "\n".join(b.get("text", "") for b in blocks if b.get("type") == "text")
        self.assertNotIn("Original PDF text", all_text)  # 原生块已含全文，抽的那段文字不重复塞

    def test_channel_none_is_todays_behavior(self):
        msgs = self._msgs()
        tools.enrich_attachments_in_messages(msgs)  # 缺省 channel＝今天的行为，一字不改
        self.assertIsNone(msgs[0]["files"][0].get("text"))
        self.assertIsNone(msgs[0]["files"][0].get("pdfNative"))

    def test_native_channel_not_extracted(self):
        for ch in ("anthropic",):
            msgs = self._msgs()
            tools.enrich_attachments_in_messages(msgs, channel=ch)
            self.assertIsNone(msgs[0]["files"][0].get("text"), ch)  # 有原生直读 → 不白烧 pdfminer

    def test_unreadable_pdf_says_so_honestly(self):
        """扫描件/抽不出字：如实说「没能提取出文字」，绝不静默吞掉、绝不编造。"""
        from unittest import mock

        msgs = self._msgs()
        with mock.patch.object(tools, "_pdf_text_for_plain_channel", return_value=None):
            tools.enrich_attachments_in_messages(msgs, channel="openai-compatible")
        txt = msgs[0]["files"][0].get("text") or ""
        self.assertIn("没能从中提取出文字", txt)
        self.assertIn("1.pdf", txt)


if __name__ == "__main__":
    unittest.main()
