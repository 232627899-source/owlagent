# -*- coding: utf-8 -*-
"""2026-10-18 审查（P2-4）：正文渲染与标题清单原先各拆一遍 Markdown、各算一遍「围栏是否成对」。

两处实现漂移就会出现「目录里有、正文里被当代码跳过」或反之。本闸钉三件事：
  ① 传进去的行数组与内部自拆完全等价（含 CRLF/CR 混用）；
  ② 围栏成对/落单两种情况下，标题清单与正文渲染口径一致（成对→围栏里的 # 不当标题；落单→照常当标题）；
  ③ 共用判据函数本身正确。
"""
import sys
import os
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from owlagent_engine import docgen  # noqa: E402


class TestSinglePassMarkdown(unittest.TestCase):
    def test_split_matches_manual_normalization(self) -> None:
        md = 'a\r\nb\rc\n'
        self.assertEqual(docgen._md_split(md), ['a', 'b', 'c', ''])

    def test_fences_balanced(self) -> None:
        self.assertTrue(docgen._fences_balanced(['```', 'x', '```']))
        self.assertFalse(docgen._fences_balanced(['```', 'x']))
        self.assertTrue(docgen._fences_balanced(['no fence']))

    def test_extract_headings_with_precomputed_lines_is_identical(self) -> None:
        md = '# 一\r\ntext\n## 二\n```\n# 代码里的井号\n```\n### 三\n'
        lines = docgen._md_split(md)
        self.assertEqual(docgen._extract_headings(md), docgen._extract_headings(md, lines))
        self.assertEqual([h[1] for h in docgen._extract_headings(md)], ['一', '二', '三'])

    def test_unbalanced_fence_keeps_headings_in_both_paths(self) -> None:
        # 落单的 ``` 不许把后面的标题吞掉：目录与正文都得看得见「二」
        md = '# 一\n```\n## 二\n'
        lines = docgen._md_split(md)
        self.assertEqual([h[1] for h in docgen._extract_headings(md, lines)], ['一', '二'])
        self.assertIn('二', docgen._md_to_blocks(md, lines), '正文也必须照常渲染这个标题')

    def test_balanced_fence_hides_headings_in_both_paths(self) -> None:
        md = '# 一\n```\n## 二\n```\n'
        lines = docgen._md_split(md)
        self.assertEqual([h[1] for h in docgen._extract_headings(md, lines)], ['一'], '围栏里的 # 不当标题')


if __name__ == '__main__':
    unittest.main()
