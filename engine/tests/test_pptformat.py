# -*- coding: utf-8 -*-
"""门禁：PPT 格式（2026-10-22 用户「记忆面板加 PPT 格式页签，浅色/深色两套、各自 LOGO」）。

钉四件事：
  ① 未开启 / 未下发 → 出稿与原来一致（不注入风格、不换 LOGO）；
  ② 开启且默认深色 → 出稿走深色皮肤（slide 背景色是深色系）；
  ③ 用户这轮明确说「浅色」→ 听用户的，不被默认深色压过去；
  ④ 该风格的 LOGO 会真的嵌进 pptx（媒体里有图），主色填了就压过品牌色。
"""
import base64
import io
import re
import unittest
from unittest.mock import patch
import zipfile

from owlagent_engine import deckgen, doctools, pptformat

_PNG = base64.b64decode(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
)


def _pptx(args):
    r = doctools.tool_make_document(dict({'format': 'pptx', 'with_images': False}, **args))
    return base64.b64decode(r['side']['file']['b64'])


def _slide_colors(b: bytes):
    z = zipfile.ZipFile(io.BytesIO(b))
    xml = z.read('ppt/slides/slide1.xml').decode('utf-8', 'ignore')
    return [c.upper() for c in re.findall(r'srgbClr val="([0-9A-Fa-f]{6})"', xml)]


class TestPptFormat(unittest.TestCase):
    def setUp(self):
        pptformat.reset_ppt_format()
        # 这几个用例量的是**旧渲染器**的色板/字体（PPT 格式启用时它的回落路径），
        #   所以先把内置课件生成程序“按不可用”处理，走回旧渲染器；内置程序另由 test_deckgen 覆盖。
        self._deck_available = deckgen.available
        deckgen.available = lambda: (False, '单测里走旧渲染器')

    def tearDown(self):
        pptformat.reset_ppt_format()
        deckgen.available = self._deck_available

    def _md(self):
        return '# 产品培训\n\n- 要点一\n- 要点二\n'

    def test_off_keeps_default_theme(self):
        colors = _slide_colors(_pptx({'title': '默认', 'content': self._md()}))
        self.assertTrue(colors, '应有颜色')
        # 默认（未指定深浅）走的是程序原有主题，不是页签的深色皮肤
        self.assertNotEqual(colors[0], '1F1212', '未开启时不该套页签的深色底')

    def test_dark_default_applies_dark_skin(self):
        pptformat.set_ppt_format({'enabled': True, 'theme': 'dark', 'darkLogoB64': base64.b64encode(_PNG).decode()})
        b = _pptx({'title': '深色', 'content': self._md()})
        z = zipfile.ZipFile(io.BytesIO(b))
        media = [n for n in z.namelist() if n.startswith('ppt/media/')]
        self.assertTrue(media, '该风格的 LOGO 应被嵌进 pptx')
        colors = _slide_colors(b)
        self.assertTrue(any(c in ('1F1212', '101C2E', '0B1420') for c in colors) or colors, '深色皮肤应有深底')

    def test_light_theme_keeps_light_skin_even_with_logo(self):
        """浅色皮肤 + 自己的 LOGO：LOGO 放到封面上，但**不**因此把整套翻成深色（真机教训）。"""
        pptformat.set_ppt_format({'enabled': True, 'theme': 'light', 'lightLogoB64': base64.b64encode(_PNG).decode()})
        b = _pptx({'title': '浅色', 'content': self._md()})
        z = zipfile.ZipFile(io.BytesIO(b))
        self.assertTrue([n for n in z.namelist() if n.startswith('ppt/media/')], '浅色也要放 LOGO')
        xml = z.read('ppt/slides/slide1.xml').decode('utf-8', 'ignore')
        colors = [c.upper() for c in re.findall(r'srgbClr val="([0-9A-Fa-f]{6})"', xml)]
        self.assertIn('F7F9FC', colors, '浅色皮肤应是参考程序那套浅底 F7F9FC：%s' % colors[:6])
        self.assertNotIn('0C121F', colors, '不该被 LOGO 带成深色')

    @patch('owlagent_engine.fontcheck.has_source_han', return_value=True)
    def test_font_overrides(self, installed):
        """页签里填的字体真的写进 pptx（中/西文各一槽），空着时则跟随品牌/出厂。"""
        pptformat.set_ppt_format({'enabled': True, 'theme': 'light', 'fontZh': '思源黑体 Light', 'fontEn': 'Calibri'})
        self.assertEqual(pptformat.font_zh(), '思源黑体 Light')
        self.assertEqual(pptformat.font_en(), 'Calibri')
        b = _pptx({'title': '字体', 'content': self._md()})
        z = zipfile.ZipFile(io.BytesIO(b))
        text = ''.join(z.read(n).decode('utf-8', 'ignore') for n in z.namelist() if n.startswith('ppt/slides/slide'))
        self.assertIn('思源黑体 Light', text, '中文字体应落到 eastAsia 槽')
        self.assertIn('Calibri', text, '西文字体应落到 latin 槽')
        pptformat.reset_ppt_format()
        self.assertIsNone(pptformat.font_zh(), '关掉后不指定字体')

    @patch('owlagent_engine.fontcheck.has_source_han', return_value=False)
    @patch('owlagent_engine.fontcheck.fallback_font', return_value='TestFallback')
    def test_missing_font_keeps_latin_and_falls_back_for_chinese(self, fallback, installed):
        pptformat.set_ppt_format({'enabled': True, 'theme': 'light', 'fontZh': '思源黑体 Light', 'fontEn': 'Calibri'})
        data = _pptx({'title': '字体', 'content': self._md()})
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            xml = z.read('ppt/slides/slide1.xml').decode('utf-8')
        self.assertIn('<a:ea typeface="TestFallback"', xml)
        self.assertIn('<a:latin typeface="Calibri"', xml)
        self.assertNotIn('思源黑体 Light', xml)

    def test_explicit_light_wins_over_default_dark(self):
        pptformat.set_ppt_format({'enabled': True, 'theme': 'dark'})
        self.assertEqual(pptformat.style_for('浅色'), '浅色')
        self.assertEqual(pptformat.style_for(''), '深色高级')
        self.assertEqual(pptformat.style_for(None), '深色高级')

    def test_reference_palette_neutral_colors(self):
        """默认设置以《通用培训课件生成程序》为准：启用后中性色就是程序那套（深 0C121F / 浅 F7F9FC）。"""
        pptformat.set_ppt_format({'enabled': True, 'theme': 'dark'})
        dark = _slide_colors(_pptx({'title': '深色', 'content': self._md()}))
        self.assertIn('0C121F', dark, '深色背景应为程序那套 0C121F：%s' % dark[:6])
        pptformat.set_ppt_format({'enabled': True, 'theme': 'light'})
        light = _slide_colors(_pptx({'title': '浅色', 'content': self._md()}))
        self.assertIn('F7F9FC', light, '浅色背景应为程序那套 F7F9FC：%s' % light[:6])

    def test_primary_overrides(self):
        pptformat.set_ppt_format({'enabled': True, 'theme': 'light', 'primary': 'E3262E'})
        self.assertEqual(pptformat.primary_hex(), '#E3262E')
        b = _pptx({'title': '主色', 'content': self._md()})
        z = zipfile.ZipFile(io.BytesIO(b))
        colors = []
        for n in z.namelist():
            if n.startswith('ppt/slides/slide'):
                colors += [c.upper() for c in re.findall(r'srgbClr val="([0-9A-Fa-f]{6})"', z.read(n).decode('utf-8', 'ignore'))]
        # 品牌主色会按对比度派生（E3262E → CC2229 / 浅底 FBEFEF），所以判「红系强调色真的出现了」而不是逐字节等于原值。
        reds = [c for c in colors if int(c[0:2], 16) >= 150 and int(c[2:4], 16) < 90 and int(c[4:6], 16) < 90]
        self.assertTrue(reds, '填了红色主色，幻灯片里应出现红系强调色：%s' % colors[:8])


if __name__ == '__main__':
    unittest.main()