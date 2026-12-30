# -*- coding: utf-8 -*-
"""2026-10-18 审查（P2-5）：「自动补目录页码」整条链此前零单测——起进程→转 PDF→逐页抽字→回填，任何一步坏都只在真机暴露。

这里把纯逻辑（_map_headings_to_pages）从 IO 里拆出来，钉住最要紧的三条规则：
  ① 全命中才回填；② 少一条就整份不填（宁可不填也不写错页码）；③ 目录页自己也印着标题 → 从目录的下一页开始找。
另外用打桩把 _docx_page_map 的两条失败路径也跑一遍（没装 LibreOffice / 转不出 PDF）——都不许抛，一律回空表。"""
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from owlagent_engine import docgen  # noqa: E402


class TestMapHeadingsToPages(unittest.TestCase):
    def test_all_hit(self) -> None:
        pages = [['目录'], ['一、产品概述'], ['二、报价'], ['二、报价', '正文']]
        got = docgen._map_headings_to_pages(pages, [(1, '一、产品概述'), (1, '二、报价')])
        self.assertEqual(got, {'一、产品概述': 2, '二、报价': 3})

    def test_missing_one_returns_empty(self) -> None:
        pages = [['目录'], ['一、产品概述'], ['别的']]
        got = docgen._map_headings_to_pages(pages, [(1, '一、产品概述'), (1, '二、报价')])
        self.assertEqual(got, {}, '少一条就整份不填（绝不写错页码）')

    def test_toc_page_titles_are_not_counted(self) -> None:
        # 目录页里也印着两个标题：必须从目录的下一页开始找，否则页码全错成第 1 页
        pages = [['目录', '一、产品概述', '二、报价'], ['一、产品概述'], ['二、报价']]
        got = docgen._map_headings_to_pages(pages, [(1, '一、产品概述'), (1, '二、报价')])
        self.assertEqual(got, {'一、产品概述': 2, '二、报价': 3})

    def test_blank_heading_returns_empty(self) -> None:
        got = docgen._map_headings_to_pages([['目录'], ['x']], [(1, '   ')])
        self.assertEqual(got, {})

    def test_whitespace_contract(self) -> None:
        # 契约：pages 传进来时已是「去掉空白后的行」（_docx_page_map 抽完字就归一），本函数只管比对
        pages = [['目录'], ['一、产品概述']]
        got = docgen._map_headings_to_pages(pages, [(1, '一、产品概述')])
        self.assertEqual(got, {'一、产品概述': 2})
        # 标题一侧的空格由本函数自己归一（_demark_cell + 去空白），所以标题写成「一 、 产品概述」也能命中
        got2 = docgen._map_headings_to_pages(pages, [(1, '一 、 产品概述')])
        self.assertEqual(got2, {'一 、 产品概述': 2})


class TestDocxPageMapFailures(unittest.TestCase):
    def test_no_soffice_returns_empty(self) -> None:
        with mock.patch.object(docgen, '_find_soffice', return_value=None):
            self.assertEqual(docgen._docx_page_map(b'x', [(1, 'A')]), {})

    def test_conversion_produces_no_pdf_returns_empty(self) -> None:
        with mock.patch.object(docgen, '_find_soffice', return_value='C:/fake/soffice.exe'), mock.patch(
            'owlagent_engine.office_runtime.convert_to_pdf', side_effect=RuntimeError('no pdf')
        ):
            self.assertEqual(docgen._docx_page_map(b'x', [(1, 'A')]), {}, '转不出 PDF → 不填，且绝不抛')

    def test_poppler_pipeline_returns_pages(self) -> None:
        with mock.patch.object(docgen, '_find_soffice', return_value='C:/fake/soffice.exe'), mock.patch(
            'owlagent_engine.office_runtime.convert_to_pdf', return_value='a.pdf'
        ), mock.patch('owlagent_engine.office_runtime.pdf_info', return_value={'pages': 3}), mock.patch(
            'owlagent_engine.office_runtime.pdf_text_pages', return_value=[['目录'], ['第一章'], ['第二章']]
        ):
            got = docgen._docx_page_map(b'x', [(1, '第一章'), (1, '第二章')])
            self.assertEqual(got, {'第一章': 2, '第二章': 3})

    def test_no_headings_returns_empty(self) -> None:
        self.assertEqual(docgen._docx_page_map(b'x', []), {})


if __name__ == '__main__':
    unittest.main()
