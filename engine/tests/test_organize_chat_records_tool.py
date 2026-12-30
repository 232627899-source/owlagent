# -*- coding: utf-8 -*-
"""门禁：对话工具 organize_chat_records（聊天记录整理）跑起来别「静默几分钟」。

取钥 / 解密 → 去重筛选 → 逐会话精炼成稿这一整趟要跑上几分钟，先前在对话里是**静默**的——
面板路径早有进度、这条对话工具漏接（与 #453 make_knowledge_base_doc、#455 organize_materials 同类，
一类毛病同类处一起修）。底层 export_chatlog / refine_conversations 本就自带 on_status 富进度
（解密取钥、去重整理、逐会话「第 k / 共 n」、生成档案），只差把它接到对话进度通道。
这里钉死：工具必把 on_status 一路接到 _task_status——既接 export_chatlog（各阶段），
也接 refine_conversations（逐会话精炼那最长的几分钟）。少接一条，那几分钟就有一段是黑的。

底层需活微信取钥、脱机没法真跑，故在**模块边界**打桩：验证 on_status 被一路传进去、进度真落到对话通道。
跑法（engine/ 目录下）：python -m unittest tests.test_organize_chat_records_tool -v
"""
import types
import unittest

from owlagent_engine import tools
import chatlog_organizer.export as _export_mod
import chatlog_organizer.chatlog_refine as _refine_mod


class TestOrganizeChatRecordsProgress(unittest.TestCase):
    def setUp(self):
        self._orig_export = _export_mod.export_chatlog
        self._orig_refine = _refine_mod.refine_conversations
        self.captured = []
        tools.set_task_progress(lambda t: self.captured.append(t))
        # 「成品精炼器」只在有对话模型时才装配（refine_fn）；给个占位链让它成形（桩不会真调模型）。
        tools.set_chat_providers([{"placeholder": True}])

    def tearDown(self):
        _export_mod.export_chatlog = self._orig_export
        _refine_mod.refine_conversations = self._orig_refine
        tools.set_task_progress(None)
        tools.set_chat_providers(None)

    def test_progress_wired_through_export_and_refine(self):
        seen = {}

        def fake_refine(convs, *, complete_fn=None, target_words=None,
                        base_title="", on_status=None):
            # 逐会话精炼是最长那几分钟——验证工具把 on_status 一路接了进来（绝不静默）
            seen["refine_on_status"] = on_status
            if on_status:
                on_status("正在精炼成品… 第 1/共 2 个会话")
            return [("成品.docx", b"PKfake")]

        def fake_export(platform, *, since=None, until=None, chat=None, sender=None,
                        target_words=None, base_title=None, refine_fn=None,
                        on_status=None, wait_seconds=90.0, **kw):
            seen["export_on_status"] = on_status
            if on_status:
                on_status("正在整理（去重 · 按对象/时间筛选 · 分组排序）…")
            # 真链路里 export 会同步回调注入的精炼器——桩里照样调，才能验证 refine 那条 on_status 也接上了。
            if refine_fn:
                refine_fn([], base_title or "微信聊天整理成品")
            stats = types.SimpleNamespace(
                refined=True, conversations=2, after_filter=100,
                span_from="2024-01-01", span_to="2024-06-01", archived_ok=True)
            return [("微信聊天整理成品.docx", b"PKfake-docx")], stats

        _export_mod.export_chatlog = fake_export
        _refine_mod.refine_conversations = fake_refine

        out = tools.tool_organize_chat_records({"platform": "wechat"})

        # 接线没把返回契约搞坏：仍出成品下载卡片
        self.assertIsInstance(out, dict, "正常仍应出带下载卡片的成品结构")
        evs = out["side"]["files"]
        self.assertEqual(len(evs), 1)
        self.assertEqual(evs[0]["ext"], "docx")

        # 两条 on_status 都被工具接了进去（少接一条，那几分钟就有一段是黑的）
        self.assertIsNotNone(
            seen.get("export_on_status"),
            "工具必须把 on_status 接到 export_chatlog（解密 / 整理 / 生成档案阶段别静默）")
        self.assertIsNotNone(
            seen.get("refine_on_status"),
            "工具必须把 on_status 接到 refine_conversations（逐会话精炼最长那几分钟别静默）")
        # 且进度真落到了对话进度通道（_task_status）——不是接了个寂寞
        self.assertTrue(
            any("正在整理" in t for t in self.captured),
            "export 阶段进度应实时播到对话通道")
        self.assertTrue(
            any(("精炼" in t and "会话" in t) for t in self.captured),
            "逐会话精炼进度应实时播到对话通道（第 k / 共 n 个会话）")


if __name__ == "__main__":
    unittest.main()
