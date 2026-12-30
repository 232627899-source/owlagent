# -*- coding: utf-8 -*-
"""门禁：Claude 通道把 PDF 原件当**原生 document 块**读（文字＋图片＋版式一起），而不是只报个文件名。

用户 2026-06-20 真机：上传 1.pdf 要"把里面的文字全部翻译成中文"，模型却说"读不到"、跑去硬盘乱找、
还让他重新上传（其实上传根本没失败）。根因＝anthropic_chat.build_messages 原先对「无 text、带 dataUrl」的
附件只塞「【附件：name】」一句、把 PDF 原始字节整个丢了。修复＝带 PDF 字节的附件转成 Anthropic 原生
document 块（base64 application/pdf），Claude 直读其全部文字与图片与版式（用户：PDF 里除了文字还有图片）。

本文件把这条钉成断言：日后谁动 build_messages，若把 PDF 又退回"只报文件名"、或错把别的类型当 PDF 塞 document 块，红灯。
全程离线：只构造消息物料、断言其结构，绝不发任何网络请求。
"""
import base64
import unittest

from owlagent_engine import anthropic_chat as ac


def _b64(data):
    return base64.b64encode(data).decode("ascii")


def _pdf_data_url(data=b"%PDF-1.4 fake"):
    return "data:application/pdf;base64," + _b64(data)


class TestDocumentBlock(unittest.TestCase):
    def test_pdf_to_document_block(self):
        b64 = _b64(b"%PDF-1.4 fake")
        blk = ac._document_block(
            {"name": "1.pdf", "mime": "application/pdf", "dataUrl": "data:application/pdf;base64," + b64}
        )
        self.assertIsInstance(blk, dict)
        self.assertEqual(blk["type"], "document")
        self.assertEqual(blk["source"]["type"], "base64")
        self.assertEqual(blk["source"]["media_type"], "application/pdf")
        self.assertEqual(blk["source"]["data"], b64)  # data: 前缀已剥、就是纯 base64

    def test_pdf_by_extension_only(self):
        """mime 缺失/不准也能据 .pdf 扩展名认出（前端有时只给个文件名）。"""
        b64 = _b64(b"%PDF")
        blk = ac._document_block({"name": "report.PDF", "dataUrl": "data:application/octet-stream;base64," + b64})
        self.assertIsNotNone(blk)
        self.assertEqual(blk["source"]["media_type"], "application/pdf")
        self.assertEqual(blk["source"]["data"], b64)

    def test_non_pdf_returns_none(self):
        b64 = _b64(b"PK\x03\x04")
        self.assertIsNone(ac._document_block({"name": "a.docx", "dataUrl": "data:application/zip;base64," + b64}))

    def test_no_or_bad_dataurl_returns_none(self):
        self.assertIsNone(ac._document_block({"name": "a.pdf"}))
        self.assertIsNone(ac._document_block({"name": "a.pdf", "dataUrl": "http://x/a.pdf"}))
        self.assertIsNone(ac._document_block("not a dict"))
        self.assertIsNone(ac._document_block({"name": "a.pdf", "dataUrl": "data:application/pdf;base64,"}))  # 空字节


class TestBuildMessagesFiles(unittest.TestCase):
    def _content(self, msg):
        out = ac.build_messages([msg])
        self.assertEqual(len(out), 1)
        return out[0]["content"]

    def test_pdf_file_becomes_document_block_plus_note(self):
        msg = {
            "role": "user",
            "content": "把里面的文字全部翻译成中文",
            "files": [{"name": "1.pdf", "mime": "application/pdf", "dataUrl": _pdf_data_url()}],
        }
        content = self._content(msg)
        docs = [b for b in content if isinstance(b, dict) and b.get("type") == "document"]
        self.assertEqual(len(docs), 1)
        self.assertEqual(docs[0]["source"]["media_type"], "application/pdf")
        texts = [b for b in content if isinstance(b, dict) and b.get("type") == "text"]
        self.assertTrue(any("翻译" in b["text"] for b in texts))  # 用户的话还在
        self.assertTrue(any("PDF 原件" in b["text"] for b in texts))  # 附件提示在
        # 绝不出现空白 text 块（Anthropic 接口会 400）
        self.assertTrue(all(b["text"].strip() for b in texts))

    def test_textfile_becomes_text_no_document(self):
        msg = {"role": "user", "content": "看附件", "files": [{"name": "a.txt", "text": "已抽好的正文"}]}
        content = self._content(msg)
        self.assertFalse(any(isinstance(b, dict) and b.get("type") == "document" for b in content))
        self.assertTrue(
            any(isinstance(b, dict) and b.get("type") == "text" and "已抽好的正文" in b["text"] for b in content)
        )

    def test_nonpdf_notext_falls_back_to_filename_note(self):
        """无 text、又不是 PDF 字节（比如 .zip）→ 只报文件名，绝不硬造 document 块。"""
        msg = {
            "role": "user",
            "content": "x",
            "files": [{"name": "pkg.zip", "dataUrl": "data:application/zip;base64," + _b64(b"PK\x03\x04")}],
        }
        content = self._content(msg)
        self.assertFalse(any(isinstance(b, dict) and b.get("type") == "document" for b in content))
        self.assertTrue(
            any(isinstance(b, dict) and b.get("type") == "text" and "pkg.zip" in b["text"] for b in content)
        )


if __name__ == "__main__":
    unittest.main()
