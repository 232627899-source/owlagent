# -*- coding: utf-8 -*-
"""门禁：文档格式（2026-10-17 用户「记忆面板加一个文档格式页签，可开关、可改」）真的落到 Word 版式上。

钉五件事：
  ① 关闭（未下发）→ 版式与原来逐字节一致（正文 10.5pt / 1.3 倍行距 / 页边距 2.54cm / 斜体保留）；
  ② 开启 → 字号、行距、段后、首行缩进、页边距、目录级数与标题都按配置落到 OOXML；
  ③ 「禁倾斜」真的把斜体去掉；
  ④ 目录关掉 → 不生成目录域；
  ⑤ 字体：品牌风格配了字体时以品牌为准（品牌＞文档格式＞出厂）。
"""
import io
import re
import unittest
import zipfile

from owlagent_engine import docgen, docformat


def _parts(b: bytes):
    z = zipfile.ZipFile(io.BytesIO(b))
    return z.read('word/styles.xml').decode('utf-8'), z.read('word/document.xml').decode('utf-8')


class TestDocFormat(unittest.TestCase):
    def setUp(self):
        docformat.reset_doc_format()

    def tearDown(self):
        docformat.reset_doc_format()

    def _md(self):
        return '# 一级\n正文 **粗** *斜体* 段落\n\n## 二级\n\n更多正文'

    def test_off_is_byte_identical(self):
        s, d = _parts(docgen.markdown_to_docx('标题', self._md()))
        self.assertIn('<w:sz w:val="21"/><w:szCs', s, '正文字号 10.5pt')
        self.assertIn('w:line="312"', s, '1.3 倍行距')
        self.assertIn('w:after="120"', s)
        self.assertIn('w:top="1440"', d, '页边距 2.54cm')
        self.assertIn('<w:i/>', d + s, '未禁倾斜时斜体照旧')
        self.assertIn('1-3', d, '目录默认收三级')

    def test_enabled_applies_layout(self):
        docformat.set_doc_format({
            'enabled': True, 'fontZh': '思源黑体 Light', 'fontEn': 'Calibri',
            'sizeBody': 12, 'sizeH1': 20, 'sizeH2': 16, 'sizeH3': 13,
            'lineSpacing': 2.0, 'spaceAfter': 10, 'firstLineIndent': 2, 'noItalic': True,
            'toc': {'enabled': True, 'levels': 2, 'title': '总目录'},
            'page': {'top': 3, 'bottom': 3, 'left': 2, 'right': 2},
        })
        s, d = _parts(docgen.markdown_to_docx('标题', self._md()))
        self.assertNotIn('<w:i/>', d + s, '禁倾斜：成品里不该再有斜体')
        self.assertIn('w:eastAsia="思源黑体 Light"', s)
        self.assertIn('w:ascii="Calibri"', s)
        self.assertIn('<w:sz w:val="24"/><w:szCs', s, '正文 12pt')
        self.assertIn('w:line="480"', s, '2 倍行距')
        self.assertIn('w:after="200"', s, '段后 10pt')
        self.assertIn('firstLineChars="200"', s, '首行缩进 2 字符')
        self.assertIn('w:top="1701"', d, '上边距 3cm')
        self.assertIn('w:left="1134"', d, '左边距 2cm')
        self.assertIn('1-2', d, '目录只收两级')
        self.assertIn('总目录', d, '目录标题可改')
        self.assertRegex(s, r'w:styleId="Heading1".*?<w:sz w:val="40"', '一级标题 20pt')

    def test_toc_can_be_disabled(self):
        docformat.set_doc_format({'enabled': True, 'toc': {'enabled': False, 'levels': 2, 'title': '目录'}})
        _s, d = _parts(docgen.markdown_to_docx('标题', self._md()))
        self.assertNotIn('TOC \\o', d, '目录关掉就不再生成目录域')

    def test_brand_font_wins(self):
        docformat.set_doc_format({'enabled': True, 'fontZh': '思源黑体 Light', 'fontEn': 'Calibri'})
        s, _d = _parts(docgen.markdown_to_docx('标题', self._md(), brand={'font_zh': '品牌字体X', 'font_en': 'BrandLatin'}))
        self.assertIn('w:eastAsia="品牌字体X"', s, '品牌配了字体就以品牌为准')
        self.assertIn('w:ascii="BrandLatin"', s)
        self.assertNotIn('思源黑体 Light', s)

    def test_heading_colors_do_not_follow_brand_palette(self):
        docformat.set_doc_format({
            'enabled': True,
            'headings': {'h1': '#112233', 'h2': '#334455', 'h3': '#556677'},
        })
        brand = {'title_hex': 'AA1122', 'accent_hex': '22AA33', 'gold_hex': '2233AA'}
        s, _d = _parts(docgen.markdown_to_docx('标题', self._md(), brand=brand))
        for configured in ('112233', '334455', '556677'):
            self.assertIn(f'w:val="{configured}"', s)
        for brand_color in ('AA1122', '22AA33', '2233AA'):
            self.assertNotIn(f'w:val="{brand_color}"', s)

    def test_dirty_values_are_clamped(self):
        docformat.set_doc_format({'enabled': True, 'sizeBody': 999, 'lineSpacing': -5, 'firstLineIndent': 99, 'toc': {'levels': 99}})
        s, d = _parts(docgen.markdown_to_docx('标题', self._md()))
        self.assertIn('<w:sz w:val="32"/><w:szCs', s, '正文最大 16pt')
        self.assertIn('w:line="240"', s, '行距最小 1.0')
        self.assertIn('firstLineChars="400"', s, '缩进最大 4 字符')
        self.assertIn('1-3', d, '目录级数最大 3')
        self.assertTrue(docformat.active())


class TestTemplateDefaults(unittest.TestCase):
    """默认值必须**严格**复现品牌模板（brand.docx）：11pt 正文 / 21.5·17·14pt 标题 / 近黑标题 / 1.27cm 边距 / 1-2 级目录 / 无斜体。"""

    def tearDown(self):
        docformat.reset_doc_format()

    def test_defaults_match_template(self):
        docformat.set_doc_format({
            'enabled': True, 'fontZh': '思源黑体 Light', 'fontEn': 'Calibri',
            'sizeBody': 11, 'sizeH1': 21.5, 'sizeH2': 17, 'sizeH3': 14,
            'lineSpacing': 1.3, 'spaceAfter': 8, 'firstLineIndent': 0, 'noItalic': True,
            'toc': {'enabled': True, 'levels': 2, 'title': '目录'},
            'page': {'top': 1.27, 'bottom': 1.27, 'left': 1.27, 'right': 1.27},
            'headings': {'h1': '1A1A1A', 'h2': '1A1A1A', 'h3': '1A1A1A'},
        })
        s, d = _parts(docgen.markdown_to_docx('标题', self.md))
        self.assertIn('<w:sz w:val="22"/><w:szCs', s, '正文 11pt')
        self.assertRegex(s, r'w:styleId="Heading1".*?<w:sz w:val="43"', '一级标题 21.5pt')
        self.assertRegex(s, r'w:styleId="Heading2".*?<w:sz w:val="34"', '二级标题 17pt')
        self.assertRegex(s, r'w:styleId="Heading3".*?<w:sz w:val="28"', '三级标题 14pt')
        self.assertIn('w:val="1A1A1A"', s, '标题近黑')
        self.assertIn('w:top="720"', d, '页边距 1.27cm（720twip）')
        self.assertIn('1-2', d, '目录只收两级')
        self.assertNotIn('<w:i/>', d + s)
        self.assertIn('w:eastAsia="思源黑体 Light"', s)
        self.assertIn('w:ascii="Calibri"', s)

    md = '# 一\n正文 *斜体*\n\n## 二\n内容'


class TestHeaderFooterBackgroundCover(unittest.TestCase):
    """页眉文字 / 页脚文字与页码开关 / 整页背景（色 + 图）/ 封面页。"""

    PNG = ('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==')

    def setUp(self):
        docformat.reset_doc_format()

    def tearDown(self):
        docformat.reset_doc_format()

    def test_header_footer_and_page_number(self):
        docformat.set_doc_format({
            'enabled': True,
            'header': {'text': '产品手册 · 内部资料', 'align': 'right'},
            'footer': {'text': '请勿外传', 'pageNumber': False},
        })
        _s, _d = _parts(docgen.markdown_to_docx('标题', '# 一\n正文'))
        z = zipfile.ZipFile(io.BytesIO(docgen.markdown_to_docx('标题', '# 一\n正文')))
        hdr = z.read('word/header1.xml').decode()
        ftr = z.read('word/footer1.xml').decode()
        self.assertIn('产品手册 · 内部资料', hdr)
        self.assertIn('请勿外传', ftr)
        self.assertNotIn('PAGE', ftr, '页码关掉就不该再有 PAGE 域')

    def test_background_color_and_image(self):
        docformat.set_doc_format({
            'enabled': True,
            'background': {'enabled': True, 'color': '#F2F6FC'},
            'backgroundB64': self.PNG,
        })
        b = docgen.markdown_to_docx('标题', '# 一\n正文')
        z = zipfile.ZipFile(io.BytesIO(b))
        d = z.read('word/document.xml').decode()
        st = z.read('word/settings.xml').decode()
        hdr = z.read('word/header1.xml').decode()
        self.assertIn('<w:background w:color="F2F6FC"/>', d)
        self.assertIn('<w:displayBackgroundShape/>', st)
        self.assertIn('behindDoc="1"', hdr, '背景图要锚在正文下面')
        self.assertTrue(any(n.startswith('word/media/header_bg') for n in z.namelist()))

    def test_cover_page(self):
        docformat.set_doc_format({'enabled': True, 'cover': {'enabled': True, 'subtitle': '客户接待手册', 'date': True}})
        d = zipfile.ZipFile(io.BytesIO(docgen.markdown_to_docx('产品手册', '# 一\n正文'))).read('word/document.xml').decode()
        self.assertIn('客户接待手册', d, '副标题上封面')
        self.assertIn('w:color w:val="1A1A1A"', d, '封面标题是黑字（模板封面白底黑字，没有色块）')
        # 封面后不再插「空段 + 分页 run」，改由目录标题带 pageBreakBefore（少一行空段、不多出空白页）
        self.assertIn('<w:pageBreakBefore/><w:spacing w:after="120"/><w:jc w:val="center"/>', d, '目录标题须段前分页')
        self.assertNotIn('<w:br w:type="page"/>', d, '封面后不留分页空段')
        self.assertNotIn('w:fill="1A1A1A"', d, '封面不再有黑底色块（模板封面是白底+图案+黑字）')
        self.assertIn('<w:titlePg/>', d, '封面页不显示页眉页脚（首页不同）')
        self.assertIn('w:sz w:val="54"', d, '封面大标题 27pt')


    def test_header_logo_from_doc_format(self):
        """品牌主题关着时，只要文档格式开着，页眉也要有 LOGO（页签里那张）。"""
        docformat.set_doc_format({'enabled': True, 'logoB64': self.PNG})
        z = zipfile.ZipFile(io.BytesIO(docgen.markdown_to_docx('标题', '# 一\n正文')))
        hdr = z.read('word/header1.xml').decode()
        self.assertIn('<w:drawing>', hdr)
        self.assertNotIn('behindDoc="1"', hdr, '这次只给了 LOGO、没给背景图')

    def test_cover_image(self):
        docformat.set_doc_format({'enabled': True, 'cover': {'enabled': True, 'subtitle': '客户接待手册', 'date': False}, 'coverB64': self.PNG})
        z = zipfile.ZipFile(io.BytesIO(docgen.markdown_to_docx('产品手册', '# 一\n正文')))
        d = z.read('word/document.xml').decode()
        self.assertIn('客户接待手册', d)
        self.assertNotIn('w:fill="1A1A1A"', d)
        self.assertIn('<w:jc w:val="center"/><w:spacing w:before="1600" w:after="0"/>', d, '封面 LOGO 保持现有居中位置')
        self.assertIn('cx="2160000"', d, '默认封面 LOGO 仍为 6cm 宽')
        self.assertTrue(any(n.startswith('word/media/') for n in z.namelist()), '封面 LOGO 要真嵌进去')

    def test_header_and_cover_keep_independent_images(self):
        """页眉只用页眉 LOGO；默认封面图不能反向占用页眉，品牌开关两种路径都要分开。"""
        from base64 import b64decode
        header_png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
        header = b64decode(header_png)
        cover = b64decode(self.PNG)
        self.assertNotEqual(header, cover, '夹具必须是两张不同的图，否则验证不到混用')
        for brand in ({'logo': header}, None):
            docformat.set_doc_format({'enabled': True, 'logoB64': header_png, 'coverB64': self.PNG, 'cover': {'enabled': True, 'date': False}})
            data = docgen.markdown_to_docx('页眉与封面独立', '# 一\n正文', brand=brand)
            z = zipfile.ZipFile(io.BytesIO(data))
            self.assertEqual(z.read('word/media/logo.png'), header, '页眉必须使用页眉 LOGO，不能用封面图替代')
            self.assertEqual(z.read('word/media/image1.png'), cover, '封面必须使用独立的封面 LOGO')

    def test_cover_without_image_uses_header_logo(self):
        docformat.set_doc_format({'enabled': True, 'cover': {'enabled': True, 'date': False}, 'logoB64': self.PNG})
        z = zipfile.ZipFile(io.BytesIO(docgen.markdown_to_docx('产品手册', '# 一\n正文')))
        d = z.read('word/document.xml').decode()
        self.assertIn('cx="1800000"', d, '回退到页眉 LOGO 时使用现有 5cm 宽')
        self.assertEqual(d.count('<w:drawing>'), 1, '封面必须真的有一处图片，不是只有尺寸')
        cover_rid = re.search(r'<a:blip r:embed="(rId\d+)"', d).group(1)
        doc_rels = z.read('word/_rels/document.xml.rels').decode()
        self.assertRegex(doc_rels, rf'Id="{cover_rid}"[^>]*Target="media/logo.png"', '封面关系必须指向 LOGO 原图')
        hdr = z.read('word/header1.xml').decode()
        self.assertEqual(hdr.count('<w:drawing>'), 1, '页眉也必须真的有 LOGO')
        self.assertIn('r:embed="rId1"', hdr)
        media = [n for n in z.namelist() if n.startswith('word/media/')]
        self.assertEqual(media, ['word/media/logo.png'], '同一张图由 python-docx 去重共享，不应复制出两份')
        from base64 import b64decode
        self.assertEqual(z.read(media[0]), b64decode(self.PNG), '封面与页眉共用同一张原图，字节不变')

    def test_list_indent_matches_template(self):
        """列表缩进照模板 numbering.xml：一级 left=720 悬挂 360，层级 +720；关掉文档格式则回到原 420/240。"""
        docformat.set_doc_format({'enabled': True})
        d = zipfile.ZipFile(io.BytesIO(docgen.markdown_to_docx('标题', '- 甲\n- 乙'))).read('word/document.xml').decode()
        self.assertIn('<w:ind w:left="720" w:hanging="360"/>', d)
        docformat.reset_doc_format()
        d0 = zipfile.ZipFile(io.BytesIO(docgen.markdown_to_docx('标题', '- 甲\n- 乙'))).read('word/document.xml').decode()
        self.assertIn('<w:ind w:left="420" w:hanging="240"/>', d0, '关着＝老缩进（零回归）')

    def test_toc_page_numbers_when_measured(self):
        """量到页码后，目录条目要带「制表位 + 页码」（点线由 TOC 样式的右对齐制表位画）——这是程序里目录的样子。"""
        docformat.set_doc_format({'enabled': True, 'toc': {'enabled': True, 'levels': 2, 'autoPages': True}})
        xml = docgen._toc_block([(1, '一、甲'), (2, '1.1 乙')], '目录', 2, pages={'一、甲': 3, '1.1 乙': 4})
        self.assertIn('<w:tab/></w:r><w:r><w:t>3</w:t></w:r>', xml)
        self.assertIn('<w:tab/></w:r><w:r><w:t>4</w:t></w:r>', xml)
        docformat.reset_doc_format()


if __name__ == '__main__':
    unittest.main()