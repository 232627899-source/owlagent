# -*- coding: utf-8 -*-
"""门禁：附件「已读回执」——用户传了文件，回复里要能证明「我真读到了」，不是含糊带过。

用户的痛点：传了三个文件过去，模型直接开口答，没人知道它到底读到没有、读到几个、每个读到多少字。
这里把回执钉成常驻断言：
  · 逐个附件报名字与字数，字数与 f["text"] 长度**逐个对得上**（不是拍脑袋的约数）；
  · **档次按「模型到底读没读到」判、不按「有没有 f['text']」判**——上限内的 PDF 在 Claude 通道上是刻意不抽字的
    （留给原生 document 块连图带版式直读），谁把它播报成「未能提取」，当场红灯（那是假话，还会害用户重传）；
  · 读不出来的如实说「未能提取」，绝不静默吞掉、绝不含糊带过；
  · 只报最后一条用户消息（这一轮上传的东西），历史轮不重复播报。
"""
import base64
import io
import unittest

from owlagent_engine import tools

_PDF_MIME = "application/pdf"
_DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


def _data_url(mime, raw):
    return "data:%s;base64,%s" % (mime, base64.b64encode(raw).decode("ascii"))


def _real_docx(text):
    from docx import Document

    d = Document()
    d.add_paragraph(text)
    buf = io.BytesIO()
    d.save(buf)
    return buf.getvalue()


def _real_pdf(text):
    from reportlab.pdfgen import canvas as rl_canvas

    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(595, 842))
    c.setFont("Helvetica", 12)
    c.drawString(72, 770, text)
    c.showPage()
    c.save()
    return buf.getvalue()


class TestAttachmentReceipt(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.docx = _real_docx("这是合同正文：甲方与乙方约定如下，共计若干条款。")
        cls.pdf = _real_pdf("Original PDF text for receipt test.")

    def test_counts_match_extracted_text(self):
        """三个附件 → 「已读取 3 个附件」，且每个报的字数与 f["text"] 长度**逐个相等**。"""
        msgs = [
            {
                "role": "user",
                "content": "看看这些",
                "files": [
                    {"name": "合同.docx", "mime": _DOCX_MIME, "dataUrl": _data_url(_DOCX_MIME, self.docx)},
                    {"name": "说明.txt", "mime": "text/plain", "dataUrl": _data_url("text/plain", "一二三四五".encode("utf-8"))},
                    {"name": "报价.md", "mime": "text/markdown", "text": "报价明细共 12 项"},
                ],
            }
        ]
        tools.enrich_attachments_in_messages(msgs)
        text, n = tools.attachment_receipt_lines(msgs)
        self.assertEqual(n, 3)
        self.assertIn("已读取 3 个附件", text)
        for f in msgs[0]["files"]:
            self.assertIn("%s（%s 字）" % (f["name"], format(len(f["text"]), ",")), text)

    def test_inlimit_pdf_reported_as_native_not_failed(self):
        """铁律 0 钉子：上限内的 PDF 刻意不抽字（留给原生块）→ 必须报「随消息直读」，**绝不能说成「未能提取」**。"""
        msgs = [{"role": "user", "content": "读 PDF", "files": [
            {"name": "说明.pdf", "mime": _PDF_MIME, "dataUrl": _data_url(_PDF_MIME, self.pdf)}]}]
        tools.enrich_attachments_in_messages(msgs)  # 缺省通道＝原生直读口径，不抽字
        text, n = tools.attachment_receipt_lines(msgs)
        self.assertIn("说明.pdf（PDF 原件·随消息直读，含图与版式）", text)
        self.assertNotIn("未能提取", text)

    def test_pdf_extracted_reported_with_chars(self):
        """没有原生直读的通道抽了字 → 报「PDF·已提取 N 字」，字数与 f["text"] 一致。"""
        msgs = [{"role": "user", "content": "读 PDF", "files": [
            {"name": "说明.pdf", "mime": _PDF_MIME, "dataUrl": _data_url(_PDF_MIME, self.pdf)}]}]
        tools.enrich_attachments_in_messages(msgs, channel="openai-compatible")
        text, _n = tools.attachment_receipt_lines(msgs)
        self.assertIn("说明.pdf（PDF·已提取 %s 字）" % format(len(msgs[0]["files"][0]["text"]), ","), text)

    def test_unreadable_attachment_is_honest(self):
        """老版 .ppt 二进制假字节：抽不出文字 → 如实「未能提取：…」，绝不含糊带过。"""
        msgs = [{"role": "user", "content": "看看", "files": [
            {"name": "旧版.ppt", "mime": "application/vnd.ms-powerpoint",
             "dataUrl": _data_url("application/vnd.ms-powerpoint", b"\xd0\xcf\x11\xe0" + b"\x00" * 600)}]}]
        tools.enrich_attachments_in_messages(msgs)
        text, _n = tools.attachment_receipt_lines(msgs)
        self.assertIn("旧版.ppt（未能提取：", text)

    def test_images_counted_and_named(self):
        msgs = [{"role": "user", "content": "看图", "images": [
            "data:image/png;base64,AAAA", "data:image/png;base64,BBBB"]}]
        text, n = tools.attachment_receipt_lines(msgs)
        self.assertEqual(n, 0)
        self.assertIn("已读取 2 张图片", text)
        msgs[0]["imageNames"] = ["公司logo.png", "背景.jpg"]
        text2, _ = tools.attachment_receipt_lines(msgs)
        self.assertIn("公司logo.png", text2)
        self.assertIn("背景.jpg", text2)

    def test_files_and_images_together(self):
        msgs = [{"role": "user", "content": "一起看", "files": [{"name": "a.md", "text": "abc"}],
                 "images": ["data:image/png;base64,AAAA"]}]
        text, n = tools.attachment_receipt_lines(msgs)
        self.assertEqual(n, 1)
        self.assertIn("已读取 1 个附件", text)
        self.assertIn("另附 1 张图片", text)

    def test_no_attachment_is_empty(self):
        text, n = tools.attachment_receipt_lines([{"role": "user", "content": "纯文字提问"}])
        self.assertEqual((text, n), ("", 0))

    def test_only_last_user_message(self):
        """历史轮也有附件 → 只报最后一条用户消息那几个，绝不把上一轮的再播报一遍。"""
        msgs = [
            {"role": "user", "content": "上一轮", "files": [{"name": "旧的.md", "text": "old"}]},
            {"role": "assistant", "content": "好的"},
            {"role": "user", "content": "这一轮", "files": [{"name": "新的.md", "text": "new"}]},
        ]
        text, n = tools.attachment_receipt_lines(msgs)
        self.assertEqual(n, 1)
        self.assertIn("新的.md", text)
        self.assertNotIn("旧的.md", text)

    def test_receipt_emitted_before_any_model_call(self):
        """回执必须发在 condense_media（可能真调模型）之前——源码序钉死，防日后被挪到模型调用后面。"""
        import inspect

        from owlagent_engine import cli_chat

        src = inspect.getsource(cli_chat.run_chat_payload)
        self.assertLess(src.index("attachment_receipt_lines"), src.index("digest.condense_media("),
                        "附件已读回执必须在 condense_media（可能调模型）之前发出")


class TestReceiptOnTheWire(unittest.TestCase):
    """跑**真** run_chat_payload：回执作为 status 事件真发出去了，且排在任何模型 token 之前。"""

    def test_status_event_emitted_before_first_model_call(self):
        from unittest import mock

        from owlagent_engine import cli_chat

        events = []

        def fake_run_agent(providers, messages, caller_system, memory, skills):
            events.append({"model_call": True})
            yield {"type": "text", "text": "读完了"}

        docx = _real_docx("这是合同正文：甲方与乙方约定如下。")
        req = {
            "messages": [{"role": "user", "content": "读这两个文件", "files": [
                {"name": "合同.docx", "mime": _DOCX_MIME, "dataUrl": _data_url(_DOCX_MIME, docx)},
                {"name": "说明.md", "mime": "text/markdown", "text": "说明正文"},
            ]}],
            "providers": [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}],
        }
        with mock.patch.object(cli_chat, "_emit", lambda ev: events.append(ev)), \
             mock.patch.object(cli_chat, "_cli_run_agent", side_effect=fake_run_agent), \
             mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
             mock.patch("owlagent_engine.cli.run_agent", side_effect=fake_run_agent):
            cli_chat.run_chat_payload(req)
        rcpt = [i for i, e in enumerate(events)
                if e.get("type") == "status" and "已读取 2 个附件" in (e.get("text") or "")]
        self.assertEqual(len(rcpt), 1, "回执必须发且只发一条：%s" % events[:6])
        first_model = next(i for i, e in enumerate(events) if e.get("model_call"))
        self.assertLess(rcpt[0], first_model, "回执必须出现在任何模型调用之前")
        self.assertIn("合同.docx（", events[rcpt[0]]["text"])
        self.assertIn("说明.md（", events[rcpt[0]]["text"])

    def test_no_attachment_no_status(self):
        from unittest import mock

        from owlagent_engine import cli_chat

        events = []

        def fake_run_agent(providers, messages, caller_system, memory, skills):
            yield {"type": "text", "text": "好"}

        req = {"messages": [{"role": "user", "content": "纯文字提问"}],
               "providers": [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}]}
        with mock.patch.object(cli_chat, "_emit", lambda ev: events.append(ev)), \
             mock.patch.object(cli_chat, "_cli_run_agent", side_effect=fake_run_agent), \
             mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
             mock.patch("owlagent_engine.cli.run_agent", side_effect=fake_run_agent):
            cli_chat.run_chat_payload(req)
        self.assertFalse([e for e in events if "已读取" in (e.get("text") or "")], "没附件就别发回执（别加噪音）")


if __name__ == "__main__":
    unittest.main()
