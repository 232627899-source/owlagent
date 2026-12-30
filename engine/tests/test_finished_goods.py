# -*- coding: utf-8 -*-
"""成品纪律（T22·2026-09-03《升级优化开发方案》P1·用户真机痛点「不少于10000字」同类叮嘱累计 64 次）：
① 字数要求提取：明确数字才认、多重要求取最大；② 提示词默认层在完整通道、快通道不掺和；
③ 自动补写验收层：纯文本作答没写够 92% → 自动追加「从断点续写」再交（出了文件不掺和、最多补 2 轮）。"""
import io
import unittest
from unittest import mock

from owlagent_engine import cli_chat, prompt, wordcount
from owlagent_engine.cli_chat import _word_count_target


class TestWordCountTarget(unittest.TestCase):
    def test_explicit_numbers(self):
        self.assertEqual(_word_count_target(["写一份不少于10000字的方案"]), 10000)
        self.assertEqual(_word_count_target(["至少 8000 字，要成品"]), 8000)
        self.assertEqual(_word_count_target(["3000字以上"]), 3000)
        self.assertEqual(_word_count_target(["不少于1万字"]), 10000)
        self.assertEqual(_word_count_target(["起码 2.5 万字"]), 25000)

    def test_vague_or_none(self):
        self.assertEqual(_word_count_target(["写详细点，别草草了事"]), 0, "模糊要求不算（自动补写层只认明确数字）")
        self.assertEqual(_word_count_target(["你好"]), 0)
        self.assertEqual(_word_count_target([]), 0)

    def test_multiple_take_max(self):
        self.assertEqual(_word_count_target(["先来个3000字以上的大纲", "正文不少于8000字"]), 8000)


class TestPromptLayer(unittest.TestCase):
    def test_discipline_in_full_not_fast(self):
        full = prompt.build_system_prompt()
        fast = prompt.build_system_prompt(fast_lane=True)
        self.assertIn("成品纪律", full, "完整通道必须带成品纪律")
        self.assertIn("绝不交缩水稿", full)
        self.assertNotIn("成品纪律", fast, "快通道是轻量直答，不掺和（字数类请求会自动升级）")


class TestAutoContinue(unittest.TestCase):
    """自动补写验收层：mock run_agent 首轮交短稿 → 断言自动追加了续写指令并重跑。"""

    def _run_payload(self, user_text, answers):
        events = []

        def fake_run_agent(providers, messages, caller_system, memory, skills):
            # 每次被调就吐出一段文本（模拟模型作答），并记录当时的 messages 供断言
            events.append({"n_msgs": len(messages), "last": messages[-1]["content"] if messages else ""})
            yield {"type": "text", "text": answers.pop(0)}

        req = {
            "messages": [{"role": "user", "content": user_text}],
            "providers": [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}],
        }
        with mock.patch.object(cli_chat, "_emit", lambda ev: events.append(ev)), \
             mock.patch.object(cli_chat, "_cli_run_agent", side_effect=fake_run_agent):
            with mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
                 mock.patch("owlagent_engine.cli.run_agent", side_effect=fake_run_agent):
                cli_chat.run_chat_payload(req)
        return events

    def test_short_answer_triggers_continue(self):
        ev = self._run_payload(
            "写一份不少于2000字的行业分析，直接在对话里给我全文",
            ["太短了。", "还是短。", "依然短——但最多补 2 轮就交，绝不打转。"],
        )
        # 首轮短稿 → 自动补写追加（最多 2 轮）；最后一次跑模型收到的必须是「继续把成稿写完」
        runs = [e for e in ev if "n_msgs" in e]
        self.assertGreaterEqual(len(runs), 2, "短稿必须触发自动补写重跑")
        self.assertLessEqual(len(runs), 3, "最多补 2 轮（1 首发 + 2 补写），绝不无限打转")
        self.assertIn("继续把成稿写完", runs[-1]["last"], "补写指令必须是「从断点续写、写够为止」")

    def test_file_delivery_skips_continue(self):
        ev = self._run_payload(
            "写一份不少于2000字的报告，出 Word 文件给我",
            ["已生成 成品.docx，内容齐了。"],
        )
        runs = [e for e in ev if "n_msgs" in e]
        self.assertEqual(len(runs), 1, "交付物是文件时绝不在聊天窗逼字数（文档链路负责）")

    def test_long_enough_no_continue(self):
        ev = self._run_payload(
            "写不少于500字的要点，直接对话里给",
            ["够长的" * 200],  # 800 字 ≥ 92%
        )
        runs = [e for e in ev if "n_msgs" in e]
        self.assertEqual(len(runs), 1, "写够了绝不强行多跑")


class TestDocWordCountClosure(unittest.TestCase):
    """★T125 文件字数闭环：**数出来不够就接着写**（续写并入同一份），不是数出来不够只报个数。"""

    def setUp(self):
        wordcount.clear_doc_gap()
        wordcount.set_word_target(0)
        wordcount.set_page_target(0)

    tearDown = setUp

    def _run(self, user_text, answers, gap_on_run=None, memory=None):
        events, runs = [], {"n": 0}

        def fake_run_agent(providers, messages, caller_system, memory_arg, skills):
            i = runs["n"]
            runs["n"] += 1
            events.append({"n_msgs": len(messages), "last": messages[-1]["content"] if messages else ""})
            if gap_on_run is not None and i == gap_on_run[0]:
                wordcount.set_doc_gap(gap_on_run[1])  # 模拟 make_document 记下的那笔差额账
            yield {"type": "text", "text": answers[min(i, len(answers) - 1)]}

        req = {
            "messages": [{"role": "user", "content": user_text}],
            "providers": [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}],
        }
        if memory is not None:
            req["memory"] = memory
        with mock.patch.object(cli_chat, "_emit", lambda ev: events.append(ev)), \
             mock.patch.object(cli_chat, "_cli_run_agent", side_effect=fake_run_agent):
            with mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
                 mock.patch("owlagent_engine.cli.run_agent", side_effect=fake_run_agent):
                cli_chat.run_chat_payload(req)
        return events, runs["n"]

    def test_shortfall_drives_continue_into_same_file(self):
        gap = {"kind": "words", "unit": "字", "target": 10000, "actual": 6000, "gap": 4000,
               "name": "行业分析", "path": "成稿-行业分析.md", "fmt": "docx"}
        ev, n = self._run(
            "写一份不少于10000字的行业分析，出 Word 文件",
            ["已生成 行业分析.docx。", "已补齐，重出了一版。"],
            gap_on_run=(0, gap),
        )
        self.assertEqual(n, 2, "文件出了但没写够 → 必须自动再跑一轮把它写够（闭环＝接着写）")
        last = [e for e in ev if "n_msgs" in e][-1]["last"]
        for k in ("续写", "成稿-行业分析.md", "append", "绝不另起一份"):
            self.assertIn(k, last, "续写指令必须指向**同一份**成稿")
        self.assertTrue(any("差 4000 字" in (e.get("text") or "") for e in ev if e.get("type") == "status"),
                        "补写过程要如实播报差多少字")

    def test_gap_persisting_stops_at_two_rounds_and_stays_honest(self):
        # 补不齐（每轮都还差）→ 最多补 2 轮就收手，绝不无限打转；差额已在工具回执里如实报过
        gap = {"kind": "words", "unit": "字", "target": 50000, "actual": 1000, "gap": 49000,
               "name": "大报告", "path": "成稿-大报告.md", "fmt": "docx"}
        ev, n = self._run("写一份不少于5万字的报告，出 Word", ["已生成 报告.docx。"], gap_on_run=None)
        self.assertEqual(n, 1, "没有差额账时逐字节维持 T22 老逻辑（出了文件就收工）")
        runs = {"n": 0}

        def always_gap(providers, messages, caller_system, memory_arg, skills):
            runs["n"] += 1
            wordcount.set_doc_gap(gap)
            yield {"type": "text", "text": "已生成 大报告.docx。"}

        req = {"messages": [{"role": "user", "content": "写一份不少于5万字的报告，出 Word"}],
               "providers": [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}]}
        with mock.patch.object(cli_chat, "_emit", lambda ev2: None), \
             mock.patch.object(cli_chat, "_cli_run_agent", side_effect=always_gap):
            with mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
                 mock.patch("owlagent_engine.cli.run_agent", side_effect=always_gap):
                cli_chat.run_chat_payload(req)
        self.assertEqual(runs["n"], 3, "1 首发 + 最多 2 轮续写，绝不无限打转")

    def test_file_delivery_without_gap_still_skips_continue(self):
        # T22 老用例的零回归复核：没差额账时「出了文件就 break」一字不变
        ev, n = self._run("写一份不少于2000字的报告，出 Word 文件给我", ["已生成 成品.docx，内容齐了。"])
        self.assertEqual(n, 1)

    def test_memory_target_never_triggers_chat_continue(self):
        # 交付口径记忆里长期写着「不少于 10000 字」→ 只作文档链路默认篇幅，绝不把一句「今天几号」逼成万字文
        ev, n = self._run("今天几号", ["今天是 9 月 5 日。"], memory="交付口径：成品不少于 10000 字")
        self.assertEqual(n, 1, "记忆来源的字数目标绝不误触聊天窗自动补写")

    def test_memory_target_reaches_document_chain(self):
        # 但它必须真的注进文档链路（模型没填 target_words 时当默认值）
        captured = {}

        def peek(providers, messages, caller_system, memory_arg, skills):
            captured["word"] = wordcount.word_target()
            yield {"type": "text", "text": "好的。"}

        req = {"messages": [{"role": "user", "content": "帮我出个 Word"}],
               "memory": "交付口径：成品不少于 10000 字",
               "providers": [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}]}
        with mock.patch.object(cli_chat, "_emit", lambda ev: None), \
             mock.patch.object(cli_chat, "_cli_run_agent", side_effect=peek):
            with mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
                 mock.patch("owlagent_engine.cli.run_agent", side_effect=peek):
                cli_chat.run_chat_payload(req)
        self.assertEqual(captured.get("word"), 10000)


class TestMakeDocumentWordAccounting(unittest.TestCase):
    """回执字数＝去记号计字（与 Word 的「字符数(不计空格)」同一把尺）；没写够也**先把文件交出去**。"""

    def setUp(self):
        wordcount.clear_doc_gap()
        wordcount.set_word_target(0)
        wordcount.set_page_target(0)

    tearDown = setUp

    def test_reports_plain_words(self):
        from owlagent_engine import doctools

        content = "# T\n\n- **甲**\n- 乙\n"
        res = doctools.tool_make_document({"format": "docx", "title": "字数口径", "content": content})
        self.assertIsInstance(res, dict)
        self.assertIn("去记号计字", res["text"])
        self.assertIn("正文 %d 字" % wordcount.plain_len(content), res["text"])
        self.assertEqual(wordcount.doc_gap(), {}, "没给目标就没有差额账（零回归）")

    def test_shortfall_keeps_the_file(self):
        from owlagent_engine import doctools

        res = doctools.tool_make_document({"format": "docx", "title": "短稿", "content": "# T\n\n- 甲\n- 乙\n",
                                           "target_words": 10000})
        self.assertIsInstance(res, dict)
        self.assertTrue(res.get("side", {}).get("file"), "★没写够也必须先把文件交出去（绝不换成一句「做不到」）")
        self.assertIn("差 ", res["text"])
        self.assertIn("绝不另起一份", res["text"])
        gap = wordcount.doc_gap()
        self.assertEqual(gap.get("kind"), "words")
        self.assertEqual(gap.get("target"), 10000)

    def test_module_target_used_when_model_omits_it(self):
        from owlagent_engine import doctools

        wordcount.set_word_target(10000)  # cli_chat 从用户原话注进来的同源值
        res = doctools.tool_make_document({"format": "docx", "title": "默认目标", "content": "# T\n\n- 甲\n"})
        self.assertEqual(wordcount.doc_gap().get("target"), 10000, "模型没填就吃本轮注入的目标")

    def test_camel_case_arg_accepted(self):
        from owlagent_engine import doctools

        doctools.tool_make_document({"format": "docx", "title": "驼峰", "content": "# T\n\n- 甲\n",
                                     "targetWords": 8000})
        self.assertEqual(wordcount.doc_gap().get("target"), 8000)

    def test_draft_never_clobbers_someone_elses_file(self):
        """★绝不丢字：同名文件不是上一轮那份的延续 → 另起编号写旁边，原文件一个字不动。"""
        from owlagent_engine import doctools, fsafety

        victim = fsafety.resolve_in_root("成稿-占位稿.md")
        victim.write_text("这是别人的重要文稿，一个字都不许被覆盖。", encoding="utf-8")
        res = doctools.tool_make_document({"format": "docx", "title": "占位稿", "content": "# T\n\n- 甲\n",
                                           "target_words": 9000})
        self.assertEqual(victim.read_text(encoding="utf-8"), "这是别人的重要文稿，一个字都不许被覆盖。")
        self.assertEqual(wordcount.doc_gap().get("path"), "成稿-占位稿-2.md", "换号写旁边")
        self.assertIn("成稿-占位稿-2.md", res["text"])

    def test_draft_overwrites_own_continuation(self):
        """续写那份（旧内容已含在新成稿里）＝同一份，照旧原地更新，绝不越写越多份。"""
        from owlagent_engine import doctools, fsafety

        p = fsafety.resolve_in_root("成稿-续写稿.md")
        p.write_text("# T\n\n- 甲\n", encoding="utf-8")
        doctools.tool_make_document({"format": "docx", "title": "续写稿",
                                     "content": "# T\n\n- 甲\n- 乙\n", "target_words": 9000})
        self.assertEqual(wordcount.doc_gap().get("path"), "成稿-续写稿.md")
        self.assertIn("- 乙", p.read_text(encoding="utf-8"))


class TestEmptyRoundGuard(unittest.TestCase):
    """T115 空回合守卫：一轮什么都没说 → 追一句「请直接给出结果」再跑 1 轮；仍空 → 落一条诚实正文，绝不留空气泡。"""

    def _run(self, answers, extra_events=None, user_text="帮我把这段整理一下"):
        events = []

        def fake_run_agent(providers, messages, caller_system, memory, skills):
            events.append({"n_msgs": len(messages), "last": messages[-1]["content"] if messages else ""})
            for ev in (extra_events.pop(0) if extra_events else []):
                yield ev
            yield {"type": "text", "text": answers.pop(0)}

        req = {
            "messages": [{"role": "user", "content": user_text}],
            "providers": [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}],
        }
        with mock.patch.object(cli_chat, "_emit", lambda ev: events.append(ev)),              mock.patch.object(cli_chat, "_cli_run_agent", side_effect=fake_run_agent):
            with mock.patch("owlagent_engine.cli._wire_capability_contexts"),                  mock.patch("owlagent_engine.cli.run_agent", side_effect=fake_run_agent):
                cli_chat.run_chat_payload(req)
        return events

    @staticmethod
    def _runs(ev):
        return [e for e in ev if "n_msgs" in e]

    @staticmethod
    def _deltas(ev):
        return [e for e in ev if e.get("type") == "delta"]

    def test_empty_answer_triggers_one_retry(self):
        ev = self._run(["", ""])
        runs = self._runs(ev)
        self.assertEqual(len(runs), 2, "空回合必须补跑一轮，且只补一轮（绝不打转）")
        self.assertIn("请直接给出结果", runs[-1]["last"], "补跑指令必须是「请直接给出结果」")
        self.assertTrue(any("这轮没有产出" in (d.get("text") or "") for d in self._deltas(ev)),
                        "两轮都空 → 必须落一条诚实正文，绝不留空气泡")

    def test_promise_only_answer_triggers_retry(self):
        ev = self._run(["正在生成 PPT，稍候片刻。", "已按你的要求成稿，共 12 页，要点如下……"])
        self.assertEqual(len(self._runs(ev)), 2, "只回了句空承诺＝空回合，必须补跑")
        self.assertFalse(any("这轮没有产出" in (d.get("text") or "") for d in self._deltas(ev)),
                         "第二轮有实质内容就收工，不再补那句诚实说明")

    def test_product_round_not_triggered(self):
        ev = self._run(["正在生成，稍候"], extra_events=[[{"type": "file", "name": "方案.docx", "url": "/m/a.docx"}]])
        self.assertEqual(len(self._runs(ev)), 1, "出了产物就绝不判空回合（成品在文件里）")
        self.assertFalse(any("这轮没有产出" in (d.get("text") or "") for d in self._deltas(ev)))

    def test_error_round_not_triggered(self):
        ev = self._run(["", ""], extra_events=[[{"type": "error", "error": "模型连不上"}]])
        self.assertEqual(len(self._runs(ev)), 1, "诚实错误已送达 → 绝不再烧一次调用")
        self.assertFalse(any("这轮没有产出" in (d.get("text") or "") for d in self._deltas(ev)))

    def test_long_answer_not_triggered(self):
        ev = self._run(["这是一段实打实的回答，逐条说清了口径与做法，绝不是一句空承诺。" * 3])
        self.assertEqual(len(self._runs(ev)), 1, "正文够长绝不误判成空回合")

    def test_is_empty_round_pure(self):
        self.assertTrue(cli_chat._is_empty_round("", {}))
        self.assertTrue(cli_chat._is_empty_round("正在生成，稍候", {}))
        self.assertFalse(cli_chat._is_empty_round("正在生成，稍候", {"products": True}))
        self.assertFalse(cli_chat._is_empty_round("正在生成，稍候", {"tools": True}))
        self.assertFalse(
            cli_chat._is_empty_round("正在生成，稍候。" + "这里是实打实的正文内容，逐条把口径说清楚。" * 4, {}),
            "超过 60 字＝有内容，绝不误判",
        )
        self.assertFalse(cli_chat._is_empty_round("好的，已确认。", {}), "短但不是承诺语＝有内容")
        self.assertFalse(
            cli_chat._is_empty_round("好的，我这就把三份纪要按你说的口径逐条核对完再交付。", {}),
            "短但有实质的回答绝不当空回合（承诺语只收「正在生成/稍候」这类明摆着的空话）",
        )


class TestForbiddenPhrases(unittest.TestCase):
    """T121·禁用表达读回核对：真源唯一 / 就地清洗不丢实义字 / 不可安全删的只报不删 / 无命中零打扰。"""

    def test_source_is_single(self):
        self.assertIn("根据资料显示", prompt.FORBIDDEN_PHRASES, "禁用短语真源必须含内置清单")
        self.assertIn("根据资料显示", prompt.build_system_prompt(), "提示词与核对同吃一份真源")
        self.assertNotIn("统一口径", prompt.FORBIDDEN_SCAN, "正经业务词不进扫描（防误伤正常成稿）")
        self.assertIn("统一口径", prompt.FORBIDDEN_PHRASES, "但提示词照旧列它（提示词一个字不弱化）")
        self.assertIn("统一口径", prompt.build_system_prompt(), "提示词里那句话措辞不缩水")

    def test_strip_keeps_every_substantive_char(self):
        raw = "根据资料显示，A 市规模 100 亿。从资料中看出，B 增速第一。综上所述，应先做 A。"
        out, hit = prompt.strip_forbidden(raw)
        self.assertEqual(len(hit), 3, "三处套话全部命中")
        for kw in ("A 市规模 100 亿", "B 增速第一", "应先做 A"):
            self.assertIn(kw, out, "实义内容一个字都不许丢：" + kw)
        self.assertEqual(out, "A 市规模 100 亿。B 增速第一。应先做 A。")

    def test_unsafe_phrase_reported_not_deleted(self):
        raw = "本章主要分析了行业格局。" + "正文" * 200
        out, hit = prompt.strip_forbidden(raw)
        self.assertEqual(hit, [], "整句旁白不可安全删 → 不删（绝不缩字数）")
        self.assertEqual(out, raw, "一字未动")
        self.assertIn("本章主要分析了", prompt.scan_forbidden(out), "但必须被扫出来、如实报")

    def test_user_declared_phrase_scanned(self):
        self.assertIn("赋能", prompt.scan_forbidden("我们要赋能客户。", ["赋能"]), "用户自己声明的禁用短语也要核对")
        self.assertEqual(prompt.scan_forbidden("我们要帮助客户。", ["赋能"]), [], "没命中就别报")
        self.assertEqual(prompt.scan_forbidden("干净的成稿。"), [], "干净成稿零命中")

    def test_forbidden_from_memory(self):
        self.assertEqual(cli_chat._forbidden_from_memory("交付口径：不要「赋能」这类说辞。"), ["赋能"])
        self.assertEqual(cli_chat._forbidden_from_memory(None), [], "没有交付口径段 → 空列表（零回归）")


class TestForbiddenInStream(unittest.TestCase):
    """流式就地清洗：跨 chunk 的短语不漏网、发出去的成稿 0 命中、末尾一个字都不吞、短问答不加自查噪音。"""

    def _run(self, chunks):
        events = []

        def fake_run_agent(providers, messages, caller_system, memory, skills):
            for c in chunks:
                yield {"type": "text", "text": c}

        req = {"messages": [{"role": "user", "content": "写一份行业分析，直接在对话里给我"}],
               "providers": [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}]}
        with mock.patch.object(cli_chat, "_emit", lambda ev: events.append(ev)), \
             mock.patch.object(cli_chat, "_cli_run_agent", side_effect=fake_run_agent):
            with mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
                 mock.patch("owlagent_engine.cli.run_agent", side_effect=fake_run_agent):
                cli_chat.run_chat_payload(req)
        return "".join(e.get("text", "") for e in events if e.get("type") == "delta"), events

    def test_three_phrases_cleaned_zero_left(self):
        body = "行业格局清晰。" * 40  # 撑过 200 字自查门槛
        out, _ = self._run(["根据资料显", "示，", body, "从资料中看出，", body, "综上所述，", body])
        self.assertIn("自查", out, "清掉了什么要如实报")
        main = out.split("\n\n（自查：")[0]  # 自查那句会点名它清掉了哪几个短语，核对成稿只看正文
        self.assertNotIn("根据资料显示", main, "跨 chunk 切断的短语也要清掉（回看窗口生效）")
        self.assertNotIn("从资料中看出", main)
        self.assertNotIn("综上所述", main)
        self.assertGreaterEqual(main.count("行业格局清晰。"), 120, "实义正文一句不少（只少了套话本身）")

    def test_no_hit_no_noise_and_no_tail_loss(self):
        body = "行业格局清晰。" * 40 + "收尾一句话。"
        out, _ = self._run([body])
        self.assertEqual(out, body, "没有禁用表达 → 输出逐字节等同（零回归·末尾一个字都不吞）")
        self.assertNotIn("自查", out, "无命中绝不加自查噪音")

    def test_tail_flushed_across_chunks(self):
        chunks = ["甲乙丙丁", "戊己庚辛", "壬癸"]
        out, _ = self._run(chunks)
        self.assertEqual(out, "".join(chunks), "回看窗口暂扣的尾部必须补发（绝不丢字）")

    def test_short_answer_not_annotated(self):
        out, _ = self._run(["综上所述，好的。"])
        self.assertNotIn("综上所述", out, "短答也照清")
        self.assertNotIn("自查", out, "一两句轻量直答不加自查行")

    def test_unremovable_phrase_reported_in_stream(self):
        out, _ = self._run(["本章主要分析了行业格局。" + "实义正文一句。" * 40])
        self.assertIn("本章主要分析了", out, "不能安全删的旁白**一字不删**（不缩字数）")
        self.assertIn("自查", out, "但要如实报出来，交用户/模型定夺")


if __name__ == "__main__":
    unittest.main()
