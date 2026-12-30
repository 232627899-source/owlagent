# -*- coding: utf-8 -*-
"""门禁：字体回退（2026-10-22·按参考程序《通用培训课件生成程序》的规则）。

钉四件事：
  ① 思源黑体在本机装着 → 原样用；
  ② 没装 → 换本机字体（Windows 微软雅黑）并给一句实话；
  ③ 用户自己写的其它字体名 → 一个字不改、也不检测；
  ④ 只认黑体（Sans），思源宋体（Serif）不算已装。
"""
import os
import sys
import tempfile
import unittest
from unittest import mock

from owlagent_engine import fontcheck


class TestFontCheck(unittest.TestCase):
    def test_installed_keeps_font(self):
        with mock.patch.object(fontcheck, 'has_source_han', return_value=True):
            name, note = fontcheck.resolve_font('思源黑体 Light')
        self.assertEqual(name, '思源黑体 Light')
        self.assertEqual(note, '')

    def test_missing_falls_back_with_note(self):
        with mock.patch.object(fontcheck, 'has_source_han', return_value=False):
            name, note = fontcheck.resolve_font('思源黑体 Light')
        self.assertTrue(name and note, '换没换都要给一句实话')
        if sys.platform == 'linux' and not fontcheck.fallback_font():
            self.assertEqual(name, '思源黑体 Light')
            self.assertIn('没找到中文字体', note)
            return
        if sys.platform != 'linux':
            self.assertEqual(name, '微软雅黑' if sys.platform == 'win32' else 'PingFang SC')
        self.assertIn('没装思源黑体', note)

    def _linux(self, listing):
        done = mock.Mock(stdout=listing.encode('utf-8'))
        return mock.patch.object(fontcheck.sys, 'platform', 'linux'), mock.patch.object(fontcheck.procutil, 'run', return_value=done)

    def test_linux_uses_a_font_it_really_has(self):
        for listing, want in (('DejaVu Sans\nWenQuanYi Zen Hei,文泉驿正黑\nNoto Sans CJK SC\n', 'Noto Sans CJK SC'),
                              ('WenQuanYi Zen Hei,文泉驿正黑\n', 'WenQuanYi Zen Hei'), ('某款中文字体\n', '某款中文字体')):
            plat, run = self._linux(listing)
            with plat, run, mock.patch.object(fontcheck, 'has_source_han', return_value=False):
                name, note = fontcheck.resolve_font('思源黑体 Light')
            self.assertEqual(name, want)
            self.assertIn(want, note)

    def test_linux_without_chinese_font_says_so(self):
        plat, run = self._linux('')
        with plat, run, mock.patch.object(fontcheck, 'has_source_han', return_value=False):
            name, note = fontcheck.resolve_font('思源黑体 Light')
        self.assertEqual(name, '思源黑体 Light')
        self.assertIn('没找到中文字体', note)
        plat, _run = self._linux('')
        with plat, mock.patch.object(fontcheck.procutil, 'run', side_effect=FileNotFoundError('fc-list')):
            self.assertIsNone(fontcheck.fallback_font(), '没有 fc-list 也不能崩')

    def test_linux_finds_fonts_in_nested_folders(self):
        with tempfile.TemporaryDirectory() as d:
            nested = os.path.join(d, 'opentype', 'adobe')
            os.makedirs(nested)
            with mock.patch.object(fontcheck.sys, 'platform', 'linux'), mock.patch.object(fontcheck, '_font_dirs', return_value=[d]):
                self.assertFalse(fontcheck.has_source_han())
                open(os.path.join(nested, 'SourceHanSansSC-Light.otf'), 'wb').close()
                self.assertTrue(fontcheck.has_source_han())

    def test_custom_font_untouched(self):
        with mock.patch.object(fontcheck, 'has_source_han', return_value=False):
            name, note = fontcheck.resolve_font('方正小标宋')
        self.assertEqual(name, '方正小标宋')
        self.assertEqual(note, '')

    def test_empty_returns_none(self):
        name, note = fontcheck.resolve_font('')
        self.assertIsNone(name)
        self.assertEqual(note, '')


if __name__ == '__main__':
    unittest.main()