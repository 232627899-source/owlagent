# -*- coding: utf-8 -*-
"""2026-10-18 审查（P1-17）：生成图别名必须**每轮清**。

病根：docimages._GENERATED 每张存整字节，全仓只有测试调 reset_generated()，生产路径一次都不清——
常驻 chat-serve 进程里一批海报就是几十~几百 MB 不释放；更糟的是上一轮的别名这一轮仍有效，
模型写 ![](生成图1) 会取到上一轮、甚至上一个对话的那张图。
本闸从 reset_round_state() 入口验：清完之后 _GENERATED 空、且旧的别名再也解析不回来。
"""
import base64
import sys
import os
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from owlagent_engine import docimages, roundreset  # noqa: E402

PNG_1x1 = base64.b64decode(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg=='
)


class TestRoundResetGeneratedImages(unittest.TestCase):
    def tearDown(self) -> None:
        docimages.reset_generated()
        docimages.reset_ledger()

    def test_alias_resolves_before_reset(self) -> None:
        name = docimages.register_generated(base64.b64encode(PNG_1x1).decode('ascii'), 'image/png')
        self.assertTrue(name.startswith('生成图'), '别名主名必须是「生成图N」')
        asset, why = docimages._resolve_asset(name)
        self.assertIsNotNone(asset, '登记后必须取得到：%s' % why)

    def test_reset_round_state_clears_generated(self) -> None:
        name = docimages.register_generated(base64.b64encode(PNG_1x1).decode('ascii'), 'image/png')
        self.assertIsNotNone(docimages._resolve_asset(name)[0])
        roundreset.reset_round_state()
        self.assertEqual(docimages._GENERATED, {}, '跨轮必须清空生成图别名表（整张图字节跟着释放）')
        asset, why = docimages._resolve_asset(name)
        self.assertIsNone(asset, '清完之后上一轮的别名绝不能再解析回旧图（实得 %r）' % (why,))

    def test_second_round_alias_starts_from_one(self) -> None:
        docimages.register_generated(base64.b64encode(PNG_1x1).decode('ascii'), 'image/png')
        roundreset.reset_round_state()
        first = docimages.register_generated(base64.b64encode(PNG_1x1).decode('ascii'), 'image/png')
        self.assertEqual(first, '生成图1', '新一轮的别名从 1 开始（不与上一轮撞号）')


if __name__ == '__main__':
    unittest.main()
