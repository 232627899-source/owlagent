# -*- coding: utf-8 -*-
"""门禁：读老版二进制 .doc（OLE2）+ 嗅探"扩展名说谎"的伪装格式——docbin 模块的铁律。

用户 2026-06-25 真机：上传「公司简介.doc」让 AI 读，AI 却说"没找到这个文件"。根因＝老版 .doc 是 OLE2
复合二进制（不是 .docx 那种 zip+xml），引擎原先压根不读它 → 附件抽不出文字 → 模型拿不到内容 → 改去当磁盘
文件 read_file → 找不到 → 用户看到"明明上传了，说找不到"。这里把修复钉成常驻断言：
  ① extract_doc_text：能从**真**构造的最小 OLE2 .doc（FIB→片段表→UTF-16 片段）抽出正文；非 OLE2/垃圾 → None；
  ② sniff_format：按**真实字节**认出 ole2/zip/pdf/rtf/html/text/unknown（扩展名常说谎）；
  ③ rtf_to_text：**连续 \\'XX 字节攒成一段按 cp936 解**（中文 GBK 双字节，逐字节解会全乱码——这正是当时的坑）；
       跳过 fonttbl 等非正文目的地；
  ④ html_to_text：去 <head>/<style>/Word 条件注释 <xml> 设置块，只留正文；
  ⑤ decode_text_bytes：GBK/UTF-8(BOM)/UTF-16 都认。
全程纯标准库、离线、不连网、不调任何模型；OLE2 fixture 由本测试**手工构造**字节，确定可复现。
"""
import struct
import unittest

from owlagent_engine import docbin


def _build_min_ole_doc(text="测试正文ABC"):
    """手工拼一个**最小但合法**的 OLE2 .doc：含 WordDocument(带 FIB + UTF-16 正文) 与 1Table(CLX 片段表)。

    布局（扇区 512B；两条流都 ≥4096B 故走主 FAT，避开迷你流）：
      扇区 0-7   WordDocument(4096B)   扇区 8-15  1Table(4096B)
      扇区 16    目录(1 扇区)          扇区 17    FAT(1 扇区)
    单片段、未压缩 UTF-16LE，fc 指向 WordDocument 内 0x200 处的正文字节。"""
    ENDOFCHAIN, FREESECT, FATSECT = 0xFFFFFFFE, 0xFFFFFFFF, 0xFFFFFFFD
    tb = text.encode("utf-16-le")
    cch = len(text)

    wd = bytearray(4096)
    struct.pack_into("<H", wd, 0x00, 0xA5EC)   # wIdent
    struct.pack_into("<H", wd, 0x0A, 0x0200)   # flags：fWhichTblStm → 用 1Table
    struct.pack_into("<I", wd, 0x18, 0)        # fcMin=0 / fcMac=0 → 强制走片段表（Word97+ 本就如此）
    struct.pack_into("<I", wd, 0x1C, 0)
    struct.pack_into("<I", wd, 0x4C, cch)      # ccpText
    struct.pack_into("<I", wd, 0x01A2, 0)      # fcClx = 0（CLX 在 1Table 起始）
    text_off = 0x200
    wd[text_off:text_off + len(tb)] = tb

    aCP = struct.pack("<II", 0, cch)
    aPcd = struct.pack("<HIH", 0x0000, text_off, 0x0000)  # flags / fc_raw(未压缩,无0x40000000) / prm
    pcdt = aCP + aPcd
    clx = b"\x02" + struct.pack("<I", len(pcdt)) + pcdt
    struct.pack_into("<I", wd, 0x01A6, len(clx))  # lcbClx

    tbl = bytearray(4096)
    tbl[0:len(clx)] = clx

    def dirent(name, etype, start, size):
        e = bytearray(128)
        nm = name.encode("utf-16-le")
        e[0:len(nm)] = nm
        struct.pack_into("<H", e, 0x40, len(nm) + 2)  # name length incl. null（字节）
        e[0x42] = etype
        e[0x43] = 1
        struct.pack_into("<I", e, 0x44, FREESECT)
        struct.pack_into("<I", e, 0x48, FREESECT)
        struct.pack_into("<I", e, 0x4C, FREESECT)
        struct.pack_into("<I", e, 0x74, start)
        struct.pack_into("<I", e, 0x78, size)
        return bytes(e)

    directory = bytearray(512)
    directory[0:128] = dirent("Root Entry", 5, ENDOFCHAIN, 0)
    directory[128:256] = dirent("WordDocument", 2, 0, 4096)
    directory[256:384] = dirent("1Table", 2, 8, 4096)

    fat = [FREESECT] * 128
    for i in range(0, 7):
        fat[i] = i + 1
    fat[7] = ENDOFCHAIN
    for i in range(8, 15):
        fat[i] = i + 1
    fat[15] = ENDOFCHAIN
    fat[16] = ENDOFCHAIN
    fat[17] = FATSECT
    fat_sec = b"".join(struct.pack("<I", v) for v in fat)

    hdr = bytearray(512)
    hdr[0:8] = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
    struct.pack_into("<H", hdr, 0x1A, 0x0003)  # major version 3 → 512B 扇区
    struct.pack_into("<H", hdr, 0x1C, 0xFFFE)  # byte order
    struct.pack_into("<H", hdr, 0x1E, 9)       # sector shift → 512
    struct.pack_into("<H", hdr, 0x20, 6)       # mini sector shift → 64
    struct.pack_into("<I", hdr, 0x2C, 1)       # num FAT sectors
    struct.pack_into("<I", hdr, 0x30, 16)      # dir start sector
    struct.pack_into("<I", hdr, 0x38, 4096)    # mini stream cutoff
    struct.pack_into("<I", hdr, 0x3C, ENDOFCHAIN)
    struct.pack_into("<I", hdr, 0x44, ENDOFCHAIN)
    struct.pack_into("<I", hdr, 0x4C, 17)      # DIFAT[0] = FAT 扇区号
    for i in range(1, 109):
        struct.pack_into("<I", hdr, 0x4C + i * 4, FREESECT)

    return bytes(hdr) + bytes(wd) + bytes(tbl) + bytes(directory) + fat_sec


class TestExtractDocText(unittest.TestCase):
    def test_real_min_ole_doc_extracts_body(self):
        raw = _build_min_ole_doc("常州市晋缘公司简介ABC")
        out = docbin.extract_doc_text(raw)
        self.assertIsNotNone(out)
        self.assertIn("常州市晋缘公司简介", out)
        self.assertIn("ABC", out)

    def test_non_ole2_returns_none(self):
        self.assertIsNone(docbin.extract_doc_text(b"PK\x03\x04 this is a zip not a doc"))
        self.assertIsNone(docbin.extract_doc_text(b"<html>not a doc</html>"))
        self.assertIsNone(docbin.extract_doc_text(b""))
        self.assertIsNone(docbin.extract_doc_text(b"\x00" * 600))  # 像样大小但非 OLE2 签名

    def test_garbage_ole_header_no_crash(self):
        # 只有 OLE 签名、后面全是垃圾：绝不抛、绝不编造，安全返回 None
        bad = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\x00" * 600
        self.assertIsNone(docbin.extract_doc_text(bad))

    def test_encrypted_doc_returns_none(self):
        raw = bytearray(_build_min_ole_doc("机密正文"))
        # 把 WordDocument 流首扇区(文件偏移 512)的 FIB flags 置 fEncrypted(0x0100)
        struct.pack_into("<H", raw, 512 + 0x0A, 0x0200 | 0x0100)
        self.assertIsNone(docbin.extract_doc_text(bytes(raw)))


def _difat_selfloop(num_difat):
    """畸形 OLE2：唯一的 DIFAT 扇区(扇区 0)的"下一个 DIFAT"指针指向自己(自指成环)，
    并把头里的 num_difat 填成攻击者选定的值。目录/迷你 FAT 均置空。仅 1KB(2 扇区)。"""
    hdr = bytearray(512)
    hdr[0:8] = docbin._OLE_SIG
    struct.pack_into("<H", hdr, 0x1E, 9)            # 扇区 512
    struct.pack_into("<H", hdr, 0x20, 6)            # 迷你 64
    struct.pack_into("<I", hdr, 0x30, 0xFFFFFFFE)   # dir_start = ENDOFCHAIN(空目录)
    struct.pack_into("<I", hdr, 0x38, 4096)
    struct.pack_into("<I", hdr, 0x3C, 0xFFFFFFFE)   # minifat_start = ENDOFCHAIN
    struct.pack_into("<I", hdr, 0x44, 0)            # difat_start = 扇区 0
    struct.pack_into("<I", hdr, 0x48, num_difat)    # num_difat：文件里可填的天文数字
    for i in range(109):
        struct.pack_into("<I", hdr, 0x4C + i * 4, 0xFFFFFFFF)  # 头内 DIFAT 槽全 FREE
    sec0 = bytearray(512)
    for i in range(127):
        struct.pack_into("<I", sec0, i * 4, 0xFFFFFFFF)
    struct.pack_into("<I", sec0, 508, 0)            # 下一个 DIFAT 扇区 = 0(自指)
    return bytes(hdr) + bytes(sec0)


def _difat_two_sector_chain():
    """合法的两段 DIFAT 链：difat_start→扇区0(列 FAT 扇区#2，链到扇区1)→扇区1(列 FAT 扇区#3，ENDOFCHAIN)。
    正确跟随后 fat 应含 2 个 FAT 扇区 × 128 = 256 项。用于确认修复没把正常的多段 DIFAT 链读漏。"""
    SS, FREE, ENDO = 512, 0xFFFFFFFF, 0xFFFFFFFE
    per = SS // 4

    def sect(entry, tail):
        b = bytearray(SS)
        for i in range(per - 1):
            struct.pack_into("<I", b, i * 4, entry if i == 0 else FREE)
        struct.pack_into("<I", b, (per - 1) * 4, tail)
        return bytes(b)

    hdr = bytearray(512)
    hdr[0:8] = docbin._OLE_SIG
    struct.pack_into("<H", hdr, 0x1E, 9)
    struct.pack_into("<H", hdr, 0x20, 6)
    struct.pack_into("<I", hdr, 0x30, ENDO)   # 空目录
    struct.pack_into("<I", hdr, 0x38, 4096)
    struct.pack_into("<I", hdr, 0x3C, ENDO)
    struct.pack_into("<I", hdr, 0x44, 0)      # difat_start = 扇区 0
    struct.pack_into("<I", hdr, 0x48, 2)      # 老实填 2 段
    for i in range(109):
        struct.pack_into("<I", hdr, 0x4C + i * 4, FREE)
    s0 = sect(2, 1)       # 列 FAT 扇区#2，链到扇区 1
    s1 = sect(3, ENDO)    # 列 FAT 扇区#3，结束
    return bytes(hdr) + s0 + s1 + bytes(SS) + bytes(SS)  # 补足扇区 2、3


class TestDifatChainBounded(unittest.TestCase):
    """畸形 .doc 上传绝不能卡死：DIFAT 扇区链的跟随步数只由文件真实扇区数 + 查环决定，
    绝不拿头里的 num_difat(文件可填 0xFFFFFFFF ≈ 43 亿)当上限——否则一个 1KB 的自指文件就能空转十几小时。"""

    def test_selfloop_difat_is_physically_bounded(self):
        data = _difat_selfloop(0xFFFFFFFF)  # 攻击者把 num_difat 顶满
        calls = {"n": 0}
        orig = docbin._Ole._read_sector

        def counting(self, sid):
            calls["n"] += 1
            return orig(self, sid)

        docbin._Ole._read_sector = counting
        try:
            docbin._Ole(data)  # 必须瞬间返回；若又拿 num_difat 当上限会读扇区约 43 亿次
        finally:
            docbin._Ole._read_sector = orig
        # 1KB(2 扇区)文件，整个构造过程的扇区读取应是个位/十位量级，绝不能是天文数字。
        self.assertLess(calls["n"], 50,
                        "DIFAT 跟随未被物理封顶——疑似又拿 num_difat 当步数上限")

    def test_extract_on_selfloop_difat_returns_none_fast(self):
        # 端到端：即便文件其余部分是垃圾，也应安全返回 None（而不是卡死）
        self.assertIsNone(docbin.extract_doc_text(_difat_selfloop(0xFFFFFFFF)))

    def test_legit_multi_sector_difat_chain_fully_followed(self):
        # 回归护栏：正常的两段 DIFAT 链仍要被完整跟随（两个 FAT 扇区 → 256 项）
        ole = docbin._Ole(_difat_two_sector_chain())
        self.assertEqual(len(ole.fat), 256)


class TestSniffFormat(unittest.TestCase):
    def test_each_kind(self):
        self.assertEqual(docbin.sniff_format(_build_min_ole_doc()[:1024]), "ole2")
        self.assertEqual(docbin.sniff_format(b"PK\x03\x04\x14\x00"), "zip")
        self.assertEqual(docbin.sniff_format(b"%PDF-1.7\n%abc"), "pdf")
        self.assertEqual(docbin.sniff_format(b"{\\rtf1\\ansi\\ansicpg936 hi}"), "rtf")
        self.assertEqual(docbin.sniff_format(b"<html><body>hi</body></html>"), "html")
        self.assertEqual(docbin.sniff_format(b"<!DOCTYPE html><html>"), "html")
        self.assertEqual(docbin.sniff_format("这是一段纯中文文本内容".encode("utf-8")), "text")
        self.assertEqual(docbin.sniff_format(b"\x89PNG\r\n\x1a\n" + b"\x00" * 80), "unknown")

    def test_mht_recognized_as_html(self):
        head = b"MIME-Version: 1.0\r\nContent-Type: text/html; charset=gb2312\r\n"
        self.assertEqual(docbin.sniff_format(head), "html")


class TestRtfToText(unittest.TestCase):
    def test_cp936_chinese_double_byte(self):
        """核心回归：cp936 的中文是连续双字节 \\'XX——必须攒起来一起解，否则全是乱码。"""
        # 你=GBK C4E3, 好=GBK BAC3
        rtf = (b"{\\rtf1\\ansi\\ansicpg936\\uc1 "
               b"\\'c4\\'e3\\'ba\\'c3 world\\par done}")
        out = docbin.rtf_to_text(rtf)
        self.assertIsNotNone(out)
        self.assertIn("你好", out)
        self.assertIn("world", out)
        self.assertNotIn("�", out)  # 绝不留替换符（逐字节解会满屏 �）

    def test_skips_fonttbl_destination(self):
        rtf = (b"{\\rtf1\\ansi\\ansicpg936"
               b"{\\fonttbl{\\f0\\froman SHOULDNOTAPPEAR;}}"
               b"\\'d5\\'fd\\'ce\\'c4}")  # 正文 = 正文? d5fd=正, cec4=文
        out = docbin.rtf_to_text(rtf)
        self.assertIsNotNone(out)
        self.assertIn("正文", out)
        self.assertNotIn("SHOULDNOTAPPEAR", out)

    def test_unicode_escape(self):
        rtf = b"{\\rtf1\\ansi\\uc0\\u20320\\u22909 }"  # 你好
        out = docbin.rtf_to_text(rtf)
        self.assertIn("你好", out or "")

    def test_non_rtf_returns_none(self):
        self.assertIsNone(docbin.rtf_to_text(b"not rtf at all"))
        self.assertIsNone(docbin.rtf_to_text(b""))


class TestHtmlToText(unittest.TestCase):
    def test_word_html_junk_stripped(self):
        html = (b"<html><head><title>SHOULD_NOT_APPEAR</title>"
                b"<style>.x{mso-foo:bar}</style>"
                b"<!--[if gte mso 9]><xml><w:WordDocument><w:View>Print</w:View>"
                b"</w:WordDocument></xml><![endif]-->"
                b"</head><body><p>\xe5\xa7\x93\xe5\x90\x8d</p><p>visible body</p></body></html>")
        out = docbin.html_to_text(html)
        self.assertIsNotNone(out)
        self.assertIn("姓名", out)            # UTF-8 正文
        self.assertIn("visible body", out)
        self.assertNotIn("SHOULD_NOT_APPEAR", out)  # <head>/<title> 去掉
        self.assertNotIn("Print", out)              # Word 条件注释里的 <xml> 设置去掉
        self.assertNotIn("mso-foo", out)            # <style> 去掉

    def test_entities_unescaped(self):
        out = docbin.html_to_text(b"<p>a &amp; b &lt;c&gt;</p>")
        self.assertIn("a & b <c>", out or "")


class TestHtmlDeclaredCharset(unittest.TestCase):
    """网页自报编码（<meta charset> / http-equiv / xml encoding）必须被认——
    否则 big5/shift_jis/euc-kr 的网页会被 gb18030 兜底"看似解开实则满屏乱码"（绝不灌乱码给模型）。"""

    @staticmethod
    def _meta(body, cs):
        return ('<html><head><meta charset="%s"></head><body><p>%s</p></body></html>' % (cs, body))

    def test_big5_traditional_chinese_via_meta(self):
        raw = self._meta("台灣繁體中文報告", "big5").encode("big5")
        self.assertIn("台灣繁體中文報告", docbin.html_to_text(raw) or "")

    def test_shift_jis_japanese_via_meta(self):
        raw = self._meta("日本語のテスト文書", "shift_jis").encode("shift_jis")
        self.assertIn("日本語のテスト文書", docbin.html_to_text(raw) or "")

    def test_euc_kr_korean_via_meta(self):
        raw = self._meta("한국어 테스트 문서", "euc-kr").encode("euc-kr")
        self.assertIn("한국어 테스트 문서", docbin.html_to_text(raw) or "")

    def test_big5_via_http_equiv_content_type(self):
        raw = ('<html><head><meta http-equiv="Content-Type" content="text/html; charset=big5">'
               '</head><body><p>繁體網頁存檔</p></body></html>').encode("big5")
        self.assertIn("繁體網頁存檔", docbin.html_to_text(raw) or "")

    def test_xhtml_xml_encoding_declaration(self):
        raw = ('<?xml version="1.0" encoding="big5"?>'
               '<html><body><p>繁體XHTML</p></body></html>').encode("big5")
        self.assertIn("繁體XHTML", docbin.html_to_text(raw) or "")

    def test_declared_utf8_unaffected(self):
        raw = self._meta("声明UTF8的简体中文", "utf-8").encode("utf-8")
        self.assertIn("声明UTF8的简体中文", docbin.html_to_text(raw) or "")

    def test_declared_gbk_routes_through_smart_decode(self):
        raw = self._meta("声明GBK的简体中文", "gbk").encode("gbk")
        self.assertIn("声明GBK的简体中文", docbin.html_to_text(raw) or "")

    def test_no_declaration_gbk_still_works(self):
        raw = "<html><body><p>无声明的中文正文</p></body></html>".encode("gbk")
        self.assertIn("无声明的中文正文", docbin.html_to_text(raw) or "")

    def test_misdeclared_charset_falls_back_not_mojibake(self):
        # 声明 big5 实则 utf-8（上游错标）：按 big5 解会失败 → 退回智能解码，绝不糊成乱码
        raw = ('<html><head><meta charset="big5"></head><body><p>实际是UTF8的内容</p></body></html>'
               ).encode("utf-8")
        self.assertIn("实际是UTF8的内容", docbin.html_to_text(raw) or "")

    def test_bogus_charset_name_falls_back(self):
        # 编造的编码名 → codecs.lookup 失败 → 退回智能解码，绝不抛
        raw = self._meta("乱填编码名的中文", "x-not-a-real-encoding").encode("gbk")
        self.assertIn("乱填编码名的中文", docbin.html_to_text(raw) or "")

    def test_utf16_bom_html_unaffected_by_meta_path(self):
        raw = "<html><body><p>带BOM十六位</p></body></html>".encode("utf-16")
        self.assertIn("带BOM十六位", docbin.html_to_text(raw) or "")


class TestDecodeTextBytes(unittest.TestCase):
    def test_encodings(self):
        self.assertEqual(docbin.decode_text_bytes("国标中文".encode("gbk")), "国标中文")
        self.assertEqual(docbin.decode_text_bytes("utf八文本".encode("utf-8")), "utf八文本")
        self.assertEqual(docbin.decode_text_bytes(b"\xef\xbb\xbf" + "带BOM".encode("utf-8")), "带BOM")
        self.assertEqual(docbin.decode_text_bytes("十六位".encode("utf-16")), "十六位")
        self.assertIsNone(docbin.decode_text_bytes(b""))


class TestExtractAttachmentIntegration(unittest.TestCase):
    """收口：把构造的 .doc 当对话附件(dataUrl)过 enrich——f["text"] 必须被填上正文（就是当时失败的那条路）。"""

    def test_enrich_fills_text_for_doc(self):
        import base64
        from owlagent_engine import tools

        raw = _build_min_ole_doc("品牌定位正文内容ABC")
        du = "data:application/msword;base64," + base64.b64encode(raw).decode("ascii")
        msgs = [{"role": "user", "content": "读这个 doc",
                 "files": [{"name": "公司简介.doc", "mime": "application/msword", "dataUrl": du}]}]
        tools.enrich_attachments_in_messages(msgs)
        self.assertIn("品牌定位正文内容", msgs[0]["files"][0].get("text") or "")


if __name__ == "__main__":
    unittest.main()
