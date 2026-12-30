# -*- coding: utf-8 -*-
"""门禁：聊天记录整理取不到钥匙时，别再只指一条走不通的路（2026-09-15 优化盘点）。

较新版本的微信（4.1 起）把聊天库钥匙收紧了，「在微信里点开一个聊天再试」已被实证无效——老回执只会这么说，
用户照做还是失败、以为产品坏了。钉死三件：
  ① 「整理失败」「没找到记录」两条回执都给出真走得通的路：微信资料整理（organize_materials，不需要钥匙）；
  ② 较早版本微信「点开聊天再试」这条老出路照样保留（铁律 0：能用的路一条不砍）；
  ③ 非微信平台不夹带微信话术。
底层要活微信、脱机没法真跑——在模块边界打桩（与 test_organize_chat_records_tool 同款）。
跑法（engine/ 目录下）：python -m unittest tests.test_wechat_key_hint -v
"""
import types
import unittest

from owlagent_engine import tools
import chatlog_organizer.export as _export_mod


class TestWechatKeyHint(unittest.TestCase):
    def setUp(self):
        self._orig_export = _export_mod.export_chatlog
        tools.set_chat_providers(None)  # 不装精炼器：只看回执话术，不碰模型

    def tearDown(self):
        _export_mod.export_chatlog = self._orig_export

    def _assert_real_way_out(self, out):
        self.assertIsInstance(out, str)
        self.assertIn("微信资料整理", out, "要给用户一条真走得通的路")
        self.assertIn("organize_materials", out, "回执要让模型知道接着能调哪个工具（开发为模型而做）")
        self.assertIn("较早版本", out, "较早版本微信「点开聊天再试」的老出路不许砍（铁律 0）")

    def test_export_failure_points_to_materials(self):
        def boom(platform, **kw):
            raise ValueError("读本地消息库失败")

        _export_mod.export_chatlog = boom
        out = tools.tool_organize_chat_records({"platform": "wechat"})
        self._assert_real_way_out(out)
        self.assertIn("读本地消息库失败", out, "真因照旧带出（诊断不丢）")

    def test_no_records_points_to_materials(self):
        def empty(platform, **kw):
            return [], types.SimpleNamespace(
                refined=False, conversations=0, after_filter=0, span_from="", span_to="", archived_ok=True)

        _export_mod.export_chatlog = empty
        out = tools.tool_organize_chat_records({"platform": "wechat"})
        self._assert_real_way_out(out)

    def test_other_platform_has_no_wechat_hint(self):
        def boom(platform, **kw):
            raise ValueError("没接入")

        _export_mod.export_chatlog = boom
        out = tools.tool_organize_chat_records({"platform": "dingtalk"})
        self.assertIsInstance(out, str)
        self.assertNotIn("微信资料整理", out, "钉钉的失败回执不许夹带微信的出路")

    def test_single_source_hint_covers_both_ways(self):
        hint = _export_mod.WECHAT_KEY_HINT
        self.assertIn("organize_materials", hint)
        self.assertIn("较早版本", hint)


if __name__ == "__main__":
    unittest.main()
