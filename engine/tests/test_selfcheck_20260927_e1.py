# -*- coding: utf-8 -*-
"""2026-09-27 第四轮两份自检报告（云端 v2 提示词跑的 14 条 + 本机 18 条）——引擎这一侧：
① 用户要什么格式：描述性 / 否定 / 举例 / 引号里的格式名不算；长消息只看开头和结尾；强改时回执引用原话、模型再坚持一次就照它的；
② 子代理没传交付格式时的兜底写明依据、标题用各子任务名拼；③ 改文档 / 发文件本来就在子文件夹里的，根目录不再多放一份；
④ 发文件的卡片名不带扩展名（不再「报告.md.md」）；⑤ 命令完整输出统一 UTF-8；⑥ 缺库时本系统 Python 里有就点明；
⑦ 联网搜索「没结果」和「连不上」分开说；⑧ 会诊试运行带密钥巡检结论；⑨ 定时任务试运行写明查重结论；
⑩ 技能里写了这里没有的工具要点出；⑪ 流程核对回执给命中处；⑫ 读文件可以只读一小段；⑬ 批量抠图按文件头认图；
⑭ 体检写明这一轮能试运行哪几件、OwlAgent 自己的地址；⑮ 兜底中间稿放系统记录夹；⑯ 改文档也进改动卡；⑰ 品牌那句按条件附。"""
import io
import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

from owlagent_engine import tools  # noqa: F401  先导 tools（真实加载顺序）
from owlagent_engine import (agentdraft, brandstyle, checkuptool, cmdtools, coding_workbench, convmirror, cutouttools,  # noqa: F401
                             fileread, fsafety, rpa, roundreset, sidetools, webtools)
from owlagent_engine.rpa import runner as rpa_runner


class _Ws(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_e1_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp})
        self._env.start()

    def tearDown(self):
        roundreset.reset_round_state()
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)


class TestFormatHint(unittest.TestCase):
    def test_real_requests_still_forced(self):
        d = tools.detect_user_format_hint_ex
        self.assertEqual(d("帮我把这份资料做成PPT发我")[0], "pptx")
        self.assertEqual(d("导出pdf给我")[0], "pdf")
        self.assertIn("做成PPT", d("帮我把这份资料做成PPT发我")[1], "回执要引用的原话")

    def test_negation_example_quotes_not_requests(self):
        d = tools.detect_user_format_hint
        self.assertEqual(d("别做成 PDF，做成 Word 发我"), "docx", "否定的那个不算，另一个照认")
        self.assertIsNone(d("不要出PPT"))
        self.assertIsNone(d("比如做成 PPT 那种效果就不要了"))
        self.assertIsNone(d("把「导出PDF」按钮的文字改成「下载」"), "引号里是在说这几个字")

    def test_long_message_only_head_and_tail(self):
        d = tools.detect_user_format_hint
        mid = "材料。" * 400 + "出 PDF 时标题尾部的格式词被去掉：设计如此。" + "说明。" * 400 + "最后请写成一份 Markdown 报告。"
        self.assertIsNone(d(mid), "自检提示词那种：中间一句描述，不是在要 PDF")
        self.assertEqual(d("材料。" * 700 + "请把上面的内容做成PPT"), "pptx", "结尾提的要求照认")
        self.assertEqual(d("帮我做成Word：" + "材料。" * 700), "docx", "开头提的要求照认")


class TestForcedFormatReceipt(_Ws):
    def test_quote_and_second_call_honored(self):
        tools.set_user_format_hint("pdf", "…导出pdf给我…")
        out = tools.tool_make_document({"format": "docx", "title": "测试", "content": "# 标题\n\n正文。"})
        self.assertEqual(out["side"]["file"]["ext"], "pdf", "第一次照旧按用户原话纠正")
        self.assertIn("「…导出pdf给我…」", out["text"], "回执引用命中的原话")
        self.assertIn("再调一次就按 docx 出，不用去问用户", out["text"])
        self.assertNotIn("先跟用户确认", out["text"])
        out2 = tools.tool_make_document({"format": "docx", "title": "测试", "content": "# 标题\n\n正文。"})
        self.assertEqual(out2["side"]["file"]["ext"], "docx", "模型核对后再坚持一次：照它的来")
        self.assertIn("第二次仍给 docx", out2["text"])
        tools.set_user_format_hint("pdf", "…导出pdf给我…")  # 新一轮：重新纠正
        out3 = tools.tool_make_document({"format": "docx", "title": "测试", "content": "# 标题\n\n正文。"})
        self.assertEqual(out3["side"]["file"]["ext"], "pdf")


class TestDelegateFallback(_Ws):
    def setUp(self):
        super().setUp()
        self._old = tools._CHAT_PROVIDERS
        tools._CHAT_PROVIDERS = [{"type": "openai", "baseURL": "http://test", "apiKey": "k", "model": "m"}]

    def tearDown(self):
        tools._CHAT_PROVIDERS = self._old
        super().tearDown()

    def test_auto_deliver_names_quote_and_title(self):
        tools.set_user_format_hint("docx", "…分头调研三家竞品，做成Word…")

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            return ("结果：" + prompt, None)
        with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
            out = tools.tool_delegate_task({"tasks": [{"title": "甲公司", "prompt": "查甲"}, {"title": "乙公司", "prompt": "查乙"}]})
        self.assertIsInstance(out, dict)
        self.assertIn("用户原话「…分头调研三家竞品，做成Word…」点名了 docx", out["text"])
        self.assertEqual(out["side"]["file"]["name"], "甲公司、乙公司", "标题用各子任务名拼，不再只取第一个")

    def test_no_hint_no_file(self):
        tools.set_user_format_hint(None)

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            return ("结果：" + prompt, None)
        with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
            out = tools.tool_delegate_task({"tasks": [{"title": "口语说法", "prompt": "问天气"}]})
        self.assertIsInstance(out, str, "没传交付格式、用户也没点名格式：只回中间稿")


class TestNoRootCopy(_Ws):
    def test_file_already_in_subfolder_not_copied_to_root(self):
        sub = os.path.join(self.tmp, "自检临时")
        os.makedirs(sub)
        p = os.path.join(sub, "样本.docx")
        with open(p, "wb") as f:
            f.write(b"PK-fake")
        import base64
        convmirror._mirror_output_docs_to_workspace({"file": {"name": "样本", "ext": "docx", "b64": base64.b64encode(b"PK-fake").decode(), "src_path": p}})
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "样本.docx")), "根目录不再多放一份")
        self.assertIsNotNone(convmirror.saved_in_workspace("样本.docx"), "按名字照样找得到")

    def test_send_file_card_name_has_no_extension(self):
        with open(os.path.join(self.tmp, "报告.md"), "w", encoding="utf-8") as f:
            f.write("# 报告")
        out = sidetools.tool_send_file({"path": "报告.md"})
        card = out["side"]["file"]
        self.assertEqual((card["name"], card["ext"]), ("报告", "md"), "下载时按 ext 补扩展名，不再成「报告.md.md」")


class TestCommandOutput(_Ws):
    def test_spill_file_is_all_utf8(self):
        with tempfile.TemporaryFile() as of, tempfile.TemporaryFile() as ef:
            of.write("C:\\Users\\某人\\OwlAgent-云服务器部署版\\a.txt\r\n".encode("gbk"))
            of.seek(0, 2)
            so = of.tell()
            dest = cmdtools._spill_full_output('dir "C:\\OwlAgent-云服务器部署版"', of, so, ef, 0)
        with open(dest, "rb") as fh:
            data = fh.read().decode("utf-8")  # 整份按 UTF-8 解得开
        self.assertIn("$ dir \"C:\\OwlAgent-云服务器部署版\"", data, "首行命令原文不乱码")
        self.assertIn("OwlAgent-云服务器部署版\\a.txt", data, "控制台代码页写的输出也转成 UTF-8")

    def test_own_python_note(self):
        notes = cmdtools._cmd_err_notes("", "ModuleNotFoundError: No module named 'json'")
        self.assertTrue(any("本系统自带的 Python" in s for s, _h in notes))
        self.assertEqual(cmdtools._cmd_err_notes("", "No module named 'zz_no_such_mod_qq'"), [], "本系统也没有就不说")


class TestWebSearchReceipt(unittest.TestCase):
    def test_no_results_vs_unreachable(self):
        with mock.patch.object(tools, "_web_search_engines", return_value=[("bing_cn", lambda q, timeout=12: [])]):
            a = webtools.tool_web_search({"query": "某个冷门词"})
        self.assertIn("国内直连的搜索引擎都连上了", a)
        self.assertNotIn("网络波动", a)

        def boom(q, timeout=12):
            raise OSError("连接超时")
        with mock.patch.object(tools, "_web_search_engines", return_value=[("duckduckgo", boom)]):
            b = webtools.tool_web_search({"query": "某个词"})
        self.assertIn("都没连上", b)
        self.assertIn("换关键词没用", b)


class TestConsultAndScheduleDryRun(unittest.TestCase):
    def test_consult_dry_run_shows_key_check(self):
        import time
        old = tools._CHAT_PROVIDERS
        now = time.time() * 1000
        tools._CHAT_PROVIDERS = [
            {"type": "openai", "baseURL": "http://a", "apiKey": "k", "model": "甲模型", "keyCheck": {"ok": True, "keyInvalid": False, "at": now}},
            {"type": "openai", "baseURL": "http://b", "apiKey": "k", "model": "乙模型", "keyCheck": {"ok": False, "keyInvalid": True, "at": now}},
        ]
        try:
            out = tools.run_tool("consult_models", {"question": "测试", "dry_run": True})
        finally:
            tools._CHAT_PROVIDERS = old
        text = out[0] if isinstance(out, tuple) else str(out)
        self.assertIn("甲模型：密钥：0 分钟前的巡检能连通", text)
        self.assertIn("「乙模型」的巡检请求被拒", text)
        self.assertIn("如果这些模型的实际调用也被拒，最多有1个模型能参与", text)
        self.assertIn("少于2个模型能回答时会退回普通回答", text)
        self.assertNotIn("密钥失效", text)
        self.assertNotIn("预计 1 个能答", text)

    def test_schedule_dry_run_states_dup_check(self):
        old = list(tools._SCHEDULED_TASKS)
        old_allow = tools._ALLOW_SCHED
        tools._ALLOW_SCHED = True  # 这一面允许建定时任务（网页对话默认开）
        try:
            tools._SCHEDULED_TASKS[:] = [{"name": "每日简报", "schedule": "0 8 * * *", "prompt": "总结昨天"}]
            out = tools.run_tool("create_scheduled_task", {"name": "周报", "prompt": "写周报", "schedule": "0 8 * * *", "dry_run": True})
            text = out[0] if isinstance(out, tuple) else str(out)
            self.assertIn("和已有的 1 条定时任务都不重复", text)
            self.assertIn("同一时间还有「每日简报」", text)
            tools._SCHEDULED_TASKS[:] = []
            out2 = tools.run_tool("create_scheduled_task", {"name": "周报", "prompt": "写周报", "schedule": "0 9 * * 1", "dry_run": True})
            self.assertIn("现在还没有已登记的定时任务，不会重复", out2[0] if isinstance(out2, tuple) else str(out2))
        finally:
            tools._SCHEDULED_TASKS[:] = old
            tools._ALLOW_SCHED = old_allow


class TestSkillUnknownTool(unittest.TestCase):
    def test_unknown_tool_named(self):
        refs = sidetools.skill_foreign_refs("每天用 NotionSync 工具同步表格，再用 make_image 工具画图。")
        self.assertTrue(any("这里没有的工具 NotionSync" in r for r in refs), refs)
        self.assertFalse(any("make_image" in r for r in refs), "这里有的工具不算")


class TestRpaAssertReceipt(unittest.TestCase):
    def test_hit_context_and_failure_head(self):
        fn = rpa_runner._exec_builtin
        long = "页头" * 200 + "测试猪料A 上架" + "页尾" * 50
        ok = fn({"kind": "assert.text", "params": {"expected": "测试猪料A", "actual": long}}, {})
        self.assertEqual(ok["status"], "succeeded")
        self.assertIn("实际（命中处）「…", ok["detail"])
        self.assertIn("测试猪料A 上架", ok["detail"])
        bad = fn({"kind": "assert.text", "params": {"expected": "不存在的字", "actual": "甲" * 300}}, {})
        self.assertEqual(bad["status"], "failed")
        self.assertIn("甲" * 200 + "…", bad["detail"], "失败给实际文字的前 200 字")


class TestReadLength(_Ws):
    def test_offset_plus_length(self):
        with open(os.path.join(self.tmp, "big.txt"), "w", encoding="utf-8") as f:
            f.write("".join("第%06d字行。\n" % i for i in range(20000)))
        out = tools.tool_read_file({"path": "big.txt", "offset": 1000, "length": 300})
        text = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("第 1001 到 1300 字", text)
        self.assertIn("offset 设为 1300", text, "后面的照样能接着读")
        self.assertEqual(fileread._READ_LEN.get(), 0, "读完就撤，不影响别的读")


class TestCutoutSniff(_Ws):
    def test_batch_counts_misnamed_images(self):
        png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
        for n, b in (("a.png", png), ("扩展名错的图.txt", png), ("真文本.txt", b"hello")):
            with open(os.path.join(self.tmp, n), "wb") as f:
                f.write(b)
        text = cutouttools.cutout_dry_run("cutout_batch", {"dir": self.tmp})
        self.assertIn("2 张图片逐张抠", text)
        self.assertIn("其中 1 个扩展名不对、按文件头看其实是图片（扩展名错的图.txt）", text)


class TestCheckupRoundNote(unittest.TestCase):
    def test_lists_this_rounds_dry_run_tools_and_address(self):
        with mock.patch.dict(os.environ, {"OWLAGENT_PORT": "8799"}):
            note = checkuptool._round_note()
        self.assertIn("能带 dry_run 试运行的", note)
        self.assertIn("本会话没有此项", note)
        self.assertIn("http://127.0.0.1:8799", note)


class TestAutodeliverDraftPlace(_Ws):
    def test_draft_in_system_folder(self):
        p = agentdraft._final_text_as_draft("## 标题\n\n- 要点\n" + "正文。" * 500)
        self.assertIsNotNone(p)
        self.assertIn(fsafety.SYSTEM_RECORD_DIR, p, "中间稿放系统记录夹，不混进用户文件")
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "_autodeliver_reply.md")))


class TestEditLocation(unittest.TestCase):
    def test_ppt_receipt_names_the_page(self):
        from pptx import Presentation
        from owlagent_engine import docedit_ops as O

        prs = Presentation()
        for t in ("封面标题", "第二页：2024 年计划"):
            sl = prs.slides.add_slide(prs.slide_layouts[1])
            sl.shapes.title.text = t
        buf = io.BytesIO()
        prs.save(buf)
        r = O.edit_pptx(buf.getvalue(), [{"op": "replace_text", "find": "2024 年计划", "text": "2025 年计划"}])
        self.assertEqual(r["applied"], ["replace_text（第 2 页）"], "回执写明改在第几页")

    def test_word_cross_paragraph_find_is_called_out(self):
        from docx import Document
        from owlagent_engine import docedit_ops as O

        d = Document()
        for t in ("第一段：读回核对（已改）。", "第二段：就地修改。"):
            d.add_paragraph(t)
        buf = io.BytesIO()
        d.save(buf)
        r = O.edit_docx(buf.getvalue(), [{"op": "replace_text", "find": "读回核对（已改）。\n第二段：就地修改。", "text": "x"}])
        self.assertTrue(r["failed"])
        self.assertIn("跨了第", r["failed"][0], "find 里有换行：直接说跨了哪几段、拆成几条")


class TestChangesCardAndBrandNote(_Ws):
    def test_edit_document_goes_on_changes_card(self):
        ev = coding_workbench.files_changed_event("edit_document", {"path": "报价.docx"})
        self.assertEqual(ev["op"], "edit")

    def test_brand_note_is_conditional(self):
        import inspect
        from owlagent_engine import doctools
        src = inspect.getsource(doctools.tool_make_document)
        self.assertIn("限定了（如只回几行）就照用户的来", src)
        self.assertNotIn("请在回复用户时附上一句", src)


if __name__ == "__main__":
    unittest.main()
