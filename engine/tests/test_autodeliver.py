# -*- coding: utf-8 -*-
"""门禁：文档兜底交付（_maybe_autodeliver 家族）——"我会生成"绝不变空话，且绝不串到别的对话的旧稿。

用户 2026-06-18 真机两记血泪，这张门禁钉死：
  · 串档事故：新对话只问了句"你是什么大模型"，模型把"我能生成 Word/PPT/Excel/PDF"当能力介绍，却被旧逻辑
    误当成"已交付文档"，把上一个对话生成的十万字 Word 错发出来。根治＝是否"该交付文档"只看【用户】整段对话
    有没有真要过文档（_DOC_INTENT_RE 扫用户消息），绝不被模型收尾话术里的能力自夸（final_text）带偏。
  · "本轮头一次要、模型一个字没写"时绝不退旧稿（最近的旧稿极可能是别的对话留的）；只有【更早某轮就要过】＝
    确属跨轮追问历史成稿（_doc_requested_earlier）才允许动用旧稿退路。

这里只测纯决策逻辑（_user_doc_request / _doc_requested_earlier，无网络、无磁盘）＋ _maybe_autodeliver 编排
（把"取稿/真出文档"打桩，只验三道短路闸与产出顺序），全部对照引擎现行 regex/逻辑实证，不臆测。
"""
import unittest

from owlagent_engine import agent


class TestDocumentReceipt(unittest.TestCase):
    def receipt(self, *statuses, fmt="docx", location=""):
        from unittest.mock import patch
        files = [{"ext": fmt, "quality": {"status": status}} for status in statuses]
        side = {"file": files[0]} if len(files) == 1 else {"files": files}
        with patch("owlagent_engine.tools.tool_make_document", return_value={"side": side}) as make:
            events, note = agent._auto_deliver_doc({"fmt": fmt, "save_to": location}, "sample.md")
        self.assertEqual(make.call_args.args[0]["save_to"], location)
        self.assertEqual(events, files)
        self.assertIn("文档已生成", note)
        self.assertIn("下载", note)
        self.assertNotIn("上方", note)
        return note

    def test_render_failure_visible_without_raw_error(self):
        note = self.receipt("error", location="桌面")
        self.assertIn("排版检查未完成", note)
        self.assertIn("打开文件核对", note)
        self.assertNotIn("已保存到桌面", note)

    def test_warn_and_partial_check_on_multiple_volumes(self):
        self.assertIn("排版有提示", self.receipt("warn"))
        note = self.receipt("passed", "warn", "error")
        self.assertIn("3卷", note)
        self.assertIn("排版检查未完成", note)
        self.assertIn("排版有提示", note)
        self.assertEqual(note.count("打开文件核对"), 1)

    def test_no_guessed_delivery_or_inspection_status(self):
        for status, fmt in (("passed", "docx"), (None, "pdf")):
            note = self.receipt(status, fmt=fmt, location="桌面")
            self.assertNotIn("已保存到桌面", note)
            self.assertNotIn("排版", note)
            self.assertIn("PDF" if fmt == "pdf" else "Word", note)


class TestUserDocRequest(unittest.TestCase):
    """`_user_doc_request`：本轮是否"该出一份 Word/PDF 却没出成"。是→{fmt,save_to}；否→None。"""

    def test_input_materials_are_not_output_requests(self):
        for text in ("只用以下材料，禁止调用工具、读写文件、联网或发送消息。",
                     "根据这些材料解释文件上传失败的原因。",
                     "请审核这份PDF文件，指出错误。", "CSS的word-break怎么用？",
                     "这份文档中提到的文件在哪里？", "阅读报告，列出文件名"):
            with self.subTest(text=text):
                self.assertIsNone(agent._user_doc_request([{"content": text}]))
                self.assertFalse(agent._doc_requested_earlier([{"content": text}, {"content": "下载"}]))

    def test_explicit_veto_precedes_history_claim_and_preference(self):
        from unittest.mock import patch
        from owlagent_engine import tools
        for text in ("禁止调用工具、读写文件，只用这些材料写一份报告。",
                     "不要生成任何文件", "不要出 Word 文档", "不用工具，只回复正文",
                     "只在对话里回答", "仅返回纯文本", "别写入文件", "不需要附件",
                     "不生成文件，写一份年度总结", "Do not write files. Reply in chat only."):
            with self.subTest(text=text), patch.object(tools, "delivery_preference",
                    return_value={"format": "docx", "location": "desktop"}):
                msgs = [{"content": "生成Word文档存桌面"}, {"content": [{"type": "text", "text": text}]}]
                self.assertIsNone(agent._user_doc_request(msgs, "已生成 Word 文档"))
                self.assertFalse(agent._doc_requested_earlier(msgs + [{"content": "下载"}]))

    def test_no_tools_in_plain_chinese(self):
        for veto in ("不要用工具", "别用任何工具", "禁止读取或写入文件", "不要读文件"):
            with self.subTest(veto=veto):
                self.assertIsNone(agent._user_doc_request([{"content": veto + "，写一份报告。"}], "已生成 Word 文档"))

    def test_unrelated_file_after_request(self):
        history = [{"content": "做一份 Word 文档"}]
        for followup in ("新问题，解释文件上传失败的原因", "word-break 有什么用？"):
            self.assertIsNone(agent._user_doc_request(history + [{"content": followup}], "已生成文件"))
        for followup in ("文档呢", "没收到文件", "桌面上没有啊，下载不了"):
            self.assertEqual(agent._user_doc_request(history + [{"content": followup}])["fmt"], "docx")

    def test_reply_cannot_change_format_or_destination(self):
        self.assertEqual(agent._user_doc_request([{"content": "把结果导出为 PDF"}], "已保存Word到桌面"),
                         {"fmt": "pdf", "save_to": ""})

    def test_veto_blocks_disk_access_even_on_long_reply(self):
        from unittest.mock import patch
        msgs = [{"content": "只用以下材料，禁止调用工具、读写文件、联网或发送消息。"}]
        with patch.object(agent, "_pick_draft") as pick, patch.object(agent, "_final_text_as_draft") as write:
            pick.return_value = write.return_value = None
            self.assertEqual(list(agent._maybe_autodeliver(msgs, False, 0, "# 审核\n" + "- 交付项\n"*300)), [])
            pick.assert_not_called()
            write.assert_not_called()

    def test_new_request_after_veto_does_not_reuse_old_destination_or_draft(self):
        msgs = [{"content": "生成Word报告保存到桌面"}, {"content": "取消，不要文件"},
                {"content": "把结果导出为PDF"}]
        self.assertEqual(agent._user_doc_request(msgs), {"fmt": "pdf", "save_to": ""})
        self.assertFalse(agent._doc_requested_earlier(msgs))

    def test_explicit_file_request_preserved(self):
        for text, fmt in (("按材料做一份报告供下载", "docx"), ("把材料整理成 Word", "docx"),
                          ("不要修改原文件，另存为 PDF", "pdf"), ("导出PDF，不要保存到桌面", "pdf"),
                          ("将说明书转成pdf文件", "pdf"), ("请给我一份word文档", "docx")):
            with self.subTest(text=text):
                self.assertEqual(agent._user_doc_request([{"content": text}]), {"fmt": fmt, "save_to": ""})


    # 防串档核心（用户亲遇）：用户从没要过文档、只是模型把"能生成 Word/PDF"当能力自夸 → 绝不认领交付之责。
    def test_capability_boast_is_not_a_delivery_duty(self):
        msgs = [{"role": "user", "content": "你是什么大模型"}]
        final = "我可以帮你生成 Word、PPT、Excel、PDF 文档，还能联网搜索。"
        self.assertIsNone(
            agent._user_doc_request(msgs, final),
            "用户没要过文档时，模型的能力自夸绝不能被当成'已交付'而去发旧稿（防串档根因）",
        )

    # 模型谎称已交付（嘴上说"已生成好 Word 文档"）+ 用户确实要过 → 认领、补出 Word。
    def test_model_claims_delivery_triggers_docx(self):
        msgs = [{"role": "user", "content": "帮我把这份资料整理成word文档"}]
        final = "已经生成好 Word 文档了，请在下载卡片查收。"
        self.assertEqual(agent._user_doc_request(msgs, final), {"fmt": "docx", "save_to": ""})

    # 用户末句还在追这份文档（following up，点到了 pdf/下载）+ 全程要过 → 认领；模型没自夸也照兜。
    def test_followup_triggers_request(self):
        msgs = [{"role": "user", "content": "把内容导出成pdf"}]
        self.assertEqual(agent._user_doc_request(msgs, ""), {"fmt": "pdf", "save_to": ""})

    # 格式判定：明确点名 pdf 且没点 word → 出 PDF；同时点了 word → 尊重 word（默认 docx）。
    def test_format_pdf_only_when_named(self):
        self.assertEqual(
            agent._user_doc_request([{"role": "user", "content": "做成pdf下载"}], "")["fmt"], "pdf"
        )
        self.assertEqual(
            agent._user_doc_request(
                [{"role": "user", "content": "做成word，最好也能pdf下载"}], ""
            )["fmt"],
            "docx",
        )

    # 桌面保存意图被识别（用户或模型话术里点到"桌面"）。
    def test_desktop_save_detected(self):
        self.assertEqual(
            agent._user_doc_request(
                [{"role": "user", "content": "生成word保存到桌面"}], "已存到桌面"
            ),
            {"fmt": "docx", "save_to": "桌面"},
        )

    # 纯 PPT/演示文稿：不兜（要重新结构化，硬塞长稿会做出烂版）——"文稿"刻意不进长文白名单，绝不被"演示文稿"蹭中。
    def test_ppt_only_not_delivered(self):
        msgs = [{"role": "user", "content": "做个演示文稿，能下载吗"}]
        self.assertIsNone(agent._user_doc_request(msgs, ""), "纯 PPT 不走 Word/PDF 兜底")

    # PPT + 同时要 Word：仍兜 Word（命中长文白名单 → 不被 PPT 排除）。
    def test_ppt_plus_word_still_delivers_word(self):
        msgs = [{"role": "user", "content": "把方案做成word，再配个ppt"}]
        self.assertEqual(agent._user_doc_request(msgs, "")["fmt"], "docx")

    # 全程没要过文档：None（轻问答绝不平白发文件）。
    def test_no_doc_intent_returns_none(self):
        self.assertIsNone(
            agent._user_doc_request([{"role": "user", "content": "今天天气怎么样"}], "今天晴。")
        )

    # 要过文档、但末句既不追问、模型也没自夸 → 不认领（避免把无关追问误判成"还要文档"）。
    def test_intent_but_no_claim_no_followup_returns_none(self):
        msgs = [
            {"role": "user", "content": "先写个word报告"},
            {"role": "user", "content": "顺便讲个笑话"},
        ]
        self.assertIsNone(agent._user_doc_request(msgs, "从前有座山……"))


class TestDocRequestedEarlier(unittest.TestCase):
    """`_doc_requested_earlier`：用户是否在【非最后一条】消息里就要过文档（＝跨轮追问，可动用旧稿退路）。"""

    # 跨轮追问：上一轮要了 word、这一轮在追"桌面怎么没有" → True（那份旧稿就是本对话前几轮写的，放行）。
    def test_earlier_turn_requested_is_true(self):
        msgs = [
            {"role": "user", "content": "帮我写个word文档"},
            {"role": "assistant", "content": "好的，正在写……"},
            {"role": "user", "content": "桌面上怎么没有啊"},
        ]
        self.assertTrue(agent._doc_requested_earlier(msgs))

    # 本轮头一次要文档（只在末句）→ False：绝不退旧稿，防抓到别的对话留下的旧成稿（防串档）。
    def test_only_last_turn_requested_is_false(self):
        msgs = [
            {"role": "user", "content": "你好"},
            {"role": "user", "content": "帮我写个word文档"},
        ]
        self.assertFalse(agent._doc_requested_earlier(msgs))

    # 全程没要过：False。
    def test_never_requested_is_false(self):
        msgs = [{"role": "user", "content": "你好"}, {"role": "user", "content": "再见"}]
        self.assertFalse(agent._doc_requested_earlier(msgs))

    # 多模态消息（content 为分块数组）里更早一轮要过文档：也要识别到（True）。
    def test_list_content_earlier_turn_is_true(self):
        msgs = [
            {"role": "user", "content": [
                {"type": "text", "text": "做个pdf报告"},
                {"type": "image_url", "image_url": {"url": "x"}},
            ]},
            {"role": "user", "content": "好了吗"},
        ]
        self.assertTrue(agent._doc_requested_earlier(msgs))


class TestMaybeAutodeliverOrchestration(unittest.TestCase):
    """`_maybe_autodeliver` 编排：三道短路闸（已发过/没要过/无成稿）任一不过都静默不产出；happy 路产出 状态→文件→中文确认。
    把"取稿"(_pick_draft) 与"真出文档"(_auto_deliver_doc) 打桩，专验编排，不碰磁盘/不真生成。"""

    def _drain(self, msgs, delivered_file, final_text, pick=None, deliver=None, text_draft=None):
        op, oa = agent._pick_draft, agent._auto_deliver_doc
        oft = agent._final_text_as_draft
        if pick is not None:
            agent._pick_draft = pick
        if deliver is not None:
            agent._auto_deliver_doc = deliver
        if text_draft is not None:
            agent._final_text_as_draft = text_draft
        try:
            return list(agent._maybe_autodeliver(msgs, delivered_file, 0.0, final_text))
        finally:
            agent._pick_draft, agent._auto_deliver_doc = op, oa
            agent._final_text_as_draft = oft

    # 本轮已给过文件 → 绝不重复发卡（第一道闸：哪怕磁盘有稿也不动）。
    def test_already_delivered_no_duplicate(self):
        msgs = [{"role": "user", "content": "生成word文档下载"}]
        evs = self._drain(
            msgs, True, "已生成 word 文档",
            pick=lambda *a, **k: "/should/not/matter.md",
            deliver=lambda *a, **k: ([{"name": "x.docx"}], "note"),
        )
        self.assertEqual(evs, [], "本轮已发过文件，绝不重复发卡")

    # 用户全程没要过文档 → 静默（第二道闸：req=None 先短路，哪怕磁盘有旧稿也不发）。
    def test_no_doc_request_is_silent(self):
        msgs = [{"role": "user", "content": "今天天气怎么样"}]
        evs = self._drain(
            msgs, False, "今天晴。",
            pick=lambda *a, **k: "/should/not/matter.md",
            deliver=lambda *a, **k: ([{"name": "x.docx"}], "note"),
        )
        self.assertEqual(evs, [], "没要过文档就绝不平白发文件/旧稿")

    # 该交付、但工作区没有像样成稿 → 静默（第三道闸：无从兜起，绝不假装成功）。
    def test_request_but_no_draft_is_silent(self):
        msgs = [{"role": "user", "content": "生成word文档下载"}]
        evs = self._drain(msgs, False, "已生成 word", pick=lambda *a, **k: None)
        self.assertEqual(evs, [], "没有像样成稿就静默、绝不假装成功")

    # —— 长文兜底（用户 2026-08-14 真机坑「要 Word 却只回了文字」）——
    # 用户要 Word，模型没落盘草稿、但把一大段结构化文档正文直接写成了对话回复 → 把这段回复转成 Word 交付。
    def test_long_structured_reply_falls_back_to_text_draft(self):
        """磁盘无草稿 + 回复是长结构化正文 → 用回复本身兜底出文档（调 _final_text_as_draft）。"""
        msgs = [{"role": "user", "content": "今日AI新闻，整理成word文档发我"}]
        long_reply = "# 要闻\n\n## 章节\n\n" + "- 要点\n" * 200  # 长且结构化
        note = "\n\n文档已生成（Word），请在上方下载卡片查看。"
        evs = self._drain(
            msgs, False, long_reply,
            pick=lambda *a, **k: None,                                   # 磁盘没草稿
            text_draft=lambda ft: "/x/_autodeliver_reply.md",            # 长文回复被兜成草稿
            deliver=lambda req, draft: ([{"name": "成稿.docx", "b64": "AA"}], note) if draft.endswith(".md") else (None, None),
        )
        types = [e.get("type") for e in evs]
        self.assertIn("file", types, "长文回复必须兜底产出 Word 下载卡")

    def test_short_or_unstructured_reply_not_drafted(self):
        """磁盘无草稿 + 回复短/无结构 → _final_text_as_draft 返回 None → 静默不兜（绝不误拿普通回复做文档）。"""
        msgs = [{"role": "user", "content": "今日AI新闻，整理成word文档发我"}]
        for short in ("好的，已帮你查了。", "这是没有结构的长回复。" * 100):
            evs = self._drain(
                msgs, False, short,
                pick=lambda *a, **k: None,
                text_draft=lambda ft: None,  # 短/无结构 → 不兜
                deliver=lambda *a, **k: self.fail("短回复绝不能走到真出文档这一步"),
            )
            self.assertEqual(evs, [], f"短/无结构回复必须静默不兜：{short[:20]}…")

    def test_text_draft_gate_pure_function(self):
        """_final_text_as_draft 纯函数判定：长+结构化 → 落盘返回路径；短/无结构 → None。"""
        import os as _os
        import tempfile as _tf
        old = _os.environ.get("OWLAGENT_FS_ROOT")
        _os.environ["OWLAGENT_FS_ROOT"] = _tf.mkdtemp()
        try:
            long_reply = "# 标题\n\n## 章节\n\n" + "- 要点内容\n" * 200
            p = agent._final_text_as_draft(long_reply)
            self.assertTrue(p and _os.path.exists(p), "长结构化回复必须落盘成草稿")
            self.assertIsNone(agent._final_text_as_draft("好的"))                       # 太短
            self.assertIsNone(agent._final_text_as_draft("没有结构的纯文字。" * 200))     # 长但无结构
        finally:
            if old is None:
                _os.environ.pop("OWLAGENT_FS_ROOT", None)
            else:
                _os.environ["OWLAGENT_FS_ROOT"] = old

    # happy 路：三道闸全过 → 先一句"正在生成"状态、再 file 事件、最后中文确认（带 _auto_deliver_doc 的载荷）。
    def test_happy_path_emits_status_file_then_note(self):
        msgs = [{"role": "user", "content": "生成word文档下载"}]
        note = "\n\n文档已生成（Word），请在上方下载卡片查看。"
        evs = self._drain(
            msgs, False, "已生成好 word 文档",
            pick=lambda *a, **k: "/x/draft.md",
            deliver=lambda req, draft: ([{"name": "成稿.docx", "b64": "AA"}], note),
        )
        types = [e.get("type") for e in evs]
        self.assertEqual(types[0], "status", "应先给一句'正在生成'状态")
        self.assertIn("file", types, "应产出 file 事件")
        self.assertEqual(evs[-1].get("type"), "text")
        self.assertEqual(evs[-1].get("text"), note, "末尾是中文交付确认")
        fe = next(e for e in evs if e.get("type") == "file")
        self.assertEqual(fe.get("name"), "成稿.docx", "file 事件应带上真出文档给的文件载荷")

    # 真出文档失败（_auto_deliver_doc 返回空）→ 静默，绝不只发一句"正在生成"就没了下文。
    def test_deliver_failure_emits_nothing(self):
        msgs = [{"role": "user", "content": "生成word文档下载"}]
        evs = self._drain(
            msgs, False, "已生成 word",
            pick=lambda *a, **k: "/x/draft.md",
            deliver=lambda req, draft: (None, None),
        )
        self.assertEqual(evs, [], "出文档失败就整体静默、不留半句'正在生成'")




class TestDeliveryPreferenceBackstop(unittest.TestCase):
    """T127·交付偏好兜底：设过偏好 + 成篇长产出请求 → 同样负「该交付文档」之责；没设过逐字节零回归。"""

    def setUp(self):
        from owlagent_engine import tools as _t

        self._t = _t

    def tearDown(self):
        self._t.set_delivery_preference(None)  # 绝不污染别的用例（模块级全局）

    def test_no_pref_longform_is_not_a_duty(self):
        self.assertIsNone(agent._user_doc_request([{"role": "user", "content": "做个品牌定位"}], ""),
                          "没设过交付偏好 → 老路一字不变（零回归）")

    def test_pref_longform_claims_duty(self):
        self._t.set_delivery_preference({"format": "docx", "location": "desktop", "first": False})
        self.assertEqual(agent._user_doc_request([{"role": "user", "content": "做个品牌定位"}], ""),
                         {"fmt": "docx", "save_to": "桌面"})

    def test_pref_short_answer_no_duty(self):
        self._t.set_delivery_preference({"format": "docx", "location": "desktop", "first": False})
        for q in ("1+1=?", "今天星期几", "你好"):
            self.assertIsNone(agent._user_doc_request([{"role": "user", "content": q}], ""),
                              "短答绝不认领交付之责：" + q)

    def test_pref_pptx_not_backstopped(self):
        self._t.set_delivery_preference({"format": "pptx", "location": "desktop", "first": False})
        self.assertIsNone(agent._user_doc_request([{"role": "user", "content": "做个品牌定位"}], ""),
                          "pptx/xlsx 要重新结构化、不在兜底范围（边界如实钉死，不假装全覆盖）")

    def test_pref_fills_location_when_user_silent(self):
        """老路（用户点名要 Word）也吃偏好位置：他没说存哪 → 按长期口径落桌面。"""
        self._t.set_delivery_preference({"format": "docx", "location": "desktop", "first": False})
        self.assertEqual(agent._user_doc_request([{"role": "user", "content": "帮我把这份资料整理成word文档"}], "已生成 Word"),
                         {"fmt": "docx", "save_to": "桌面"})


if __name__ == "__main__":
    unittest.main()
