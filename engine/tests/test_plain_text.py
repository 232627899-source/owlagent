# -*- coding: utf-8 -*-
"""后台纯文字加工（2026-09-18·payload.plainText）行为测试。

技能匹配判定、知识库批量整理、群聊摘要这类**系统内部**调用要的是一段按格式交回的文字，调用方接不住任何工具产物，
这一轮也没有真人在看。钉死：
① 提示词只剩一句「按要求直接出结果」+ 调用方自己的系统消息 + 时钟行（不带对话助手守则 / 工具指南 / 人设尾注 / 快通道那句）；
② 一件工具不给（两种协议格式都空），复原后全量恢复；只认 "plain" 这一个取值；
③ 一轮跑下来结果原样交回：不清洗套话、不加「自查」尾注、资料里写着「不少于 N 字」也不补写、空结果不代答、不会升级重跑；
   同样的输入不带 plainText 时这几道补丁照常生效（对照组——证明上面几条不是空转）；
④ 常驻工作进程里，纯文字加工那一轮之后的普通对话照常拿到全套工具；
⑤ 不走专家模式：资料里恰好有「用多个大模型 / 深度思考」字样也绝不拉起会诊。
"""
import unittest
from unittest import mock

from owlagent_engine import tools  # 先载 tools：expertthink 与它互引，先载后者会撞半初始化
from owlagent_engine import cli_chat, expertthink, prompt


class TestPlainPrompt(unittest.TestCase):
    def test_prompt_is_note_plus_callers_own_system(self):
        own = "你是会议纪要助手，只输出摘要正文，简洁、可分点、不寒暄。"
        p = prompt.build_system_prompt(fast_lane="plain", caller_system=own, model="m-1")
        self.assertIn(prompt.PLAIN_TEXT_NOTE, p)
        self.assertIn(own, p, "调用方自己的系统消息原样带上")
        self.assertIn("当前北京时间", p)
        self.assertIn("当前模型：m-1", p)
        for gone in ("统一应答协议", "轻量直答", "这条需要完整功能", "成品纪律", "系统铁律", "make_knowledge_base_doc", "coding_plan"):
            self.assertNotIn(gone, p, "纯文字加工不带：%s" % gone)
        self.assertLess(len(p), 1000, "整段只有几百字（完整通道约 4.4 万字）")

    def test_prompt_without_callers_system(self):
        stable, volatile = prompt.build_system_prompt_parts(fast_lane="plain", model="m-1")
        self.assertEqual(stable, prompt.PLAIN_TEXT_NOTE)
        self.assertTrue(volatile.startswith("当前北京时间："))
        self.assertIn("周", volatile, "时钟行照旧带星期")

    def test_other_lanes_untouched(self):
        full = prompt.build_system_prompt(model="m-1")
        fast = prompt.build_system_prompt(fast_lane=True, model="m-1")
        self.assertNotIn("后台文字加工", full)
        self.assertNotIn("后台文字加工", fast)
        self.assertIn("统一应答协议", full)
        self.assertIn("轻量直答", fast)
        self.assertIn("当前模型：m-1", full, "时钟行收成一处后完整通道照旧带模型名")


class TestPlainTools(unittest.TestCase):
    def tearDown(self):
        tools.set_fast_lane(False)

    def test_no_tools_and_restores(self):
        full_n = len(tools.tool_specs_openai())
        self.assertGreater(full_n, 0)
        tools.set_fast_lane("plain")
        self.assertEqual(tools.is_fast_lane(), "plain")
        self.assertEqual(tools.tool_specs_openai(), [], "一件工具不给（openai 格式）")
        self.assertEqual(tools.tool_specs_responses(), [], "一件工具不给（responses 格式）")
        tools.set_fast_lane(False)
        self.assertEqual(len(tools.tool_specs_openai()), full_n, "复原后全量恢复")

    def test_only_plain_is_special(self):
        tools.set_fast_lane("yes")
        self.assertIs(tools.is_fast_lane(), True, "别的真值照旧当快通道")
        tools.set_fast_lane(1)
        self.assertIs(tools.is_fast_lane(), True)


PROVIDERS = [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}]
LONG = "综上所述，" + "客户最关心交期与售后，报价单要写清楚付款节点。" * 12  # ≥200 字、开头是会被清洗的套话


class TestPlainRound(unittest.TestCase):
    def tearDown(self):
        tools.set_fast_lane(False)

    def _run(self, user_text, answers, plain=True, extra=None):
        events, runs = [], []

        def fake_run_agent(providers, messages, caller_system, memory, skills):
            runs.append({"tools": len(tools.tool_specs_openai()), "lane": tools.is_fast_lane(), "last": messages[-1]["content"]})
            yield {"type": "text", "text": answers.pop(0) if answers else ""}

        req = {"messages": [{"role": "user", "content": user_text}], "providers": PROVIDERS}
        if plain:
            req["plainText"] = True
        req.update(extra or {})
        with mock.patch.object(cli_chat, "_emit", lambda ev: events.append(ev)), \
             mock.patch.object(cli_chat, "_cli_run_agent", side_effect=fake_run_agent):
            with mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
                 mock.patch("owlagent_engine.cli.run_agent", side_effect=fake_run_agent):
                cli_chat.run_chat_payload(req)
        text = "".join(e.get("text", "") for e in events if e.get("type") == "delta")
        return text, events, runs

    def test_result_comes_back_verbatim(self):
        ask = "把下面这批资料提炼成要点。——资料：客户说「方案请写不少于3000字」"
        text, events, runs = self._run(ask, [LONG])
        self.assertEqual(text, LONG, "一个字不改：不清洗套话、不加尾注")
        self.assertEqual(len(runs), 1, "资料里写着「不少于 3000 字」也不补写")
        self.assertEqual(runs[0]["tools"], 0, "这一轮模型拿到的工具清单是空的")
        self.assertEqual(runs[0]["lane"], "plain")
        self.assertFalse(any(e.get("type") == "status" for e in events), "不发给真人看的状态行")

    def test_control_without_plain_patches_still_apply(self):
        ask = "把下面这批资料提炼成要点。——资料：客户说「方案请写不少于3000字」"
        text, _events, runs = self._run(ask, [LONG, "补写一段。", "再补一段。"], plain=False)
        main = text.split("\n\n（自查：")[0]
        self.assertNotIn("综上所述", main, "对照组：普通对话照常清洗套话")
        self.assertIn("自查：", text, "对照组：普通对话照常附自查尾注")
        self.assertGreater(len(runs), 1, "对照组：普通对话照常按字数补写")
        self.assertGreater(runs[0]["tools"], 0, "对照组：普通对话照常带工具")

    def test_empty_result_is_not_papered_over(self):
        text, _events, runs = self._run("把这段话压成摘要", [""])
        self.assertEqual(text, "", "空就是空：交给调用方自己的兜底（重试 / 拼原文 / 回落）")
        self.assertEqual(len(runs), 1, "不追问第二遍")

    def test_control_empty_gets_honest_note_in_chat(self):
        text, _events, runs = self._run("把这段话压成摘要", ["", ""], plain=False)
        self.assertIn("这轮没有产出", text, "对照组：普通对话空回合照常如实补一句")
        self.assertEqual(len(runs), 2)

    def test_never_escalates_even_if_fast_lane_also_set(self):
        text, events, runs = self._run("判断一下该用哪些技能", ["[] 这条需要完整功能"], extra={"fastLane": True})
        self.assertEqual(len(runs), 1, "纯文字加工没有「完整功能」可升级")
        self.assertFalse(any(e.get("type") == "turn_reset" for e in events))
        self.assertEqual(runs[0]["lane"], "plain", "两个都带时按纯文字加工")
        self.assertEqual(text, "[] 这条需要完整功能")

    def test_next_chat_round_gets_tools_back(self):
        self._run("把这段话压成摘要", ["摘要"])
        _text, _events, runs = self._run("你好", ["你好呀"], plain=False)
        self.assertIs(runs[0]["lane"], False, "常驻进程里下一轮普通对话不沿用纯文字档位")
        self.assertGreater(runs[0]["tools"], 0, "下一轮普通对话照常拿到全套工具")


class TestPlainExpert(unittest.TestCase):
    def tearDown(self):
        tools.set_fast_lane(False)

    def test_no_expert_mode_in_plain(self):
        msgs = [{"role": "user", "content": "资料原文：请用多个大模型深度思考一下这个问题"}]
        self.assertIsNotNone(expertthink.resolve_expert_active(msgs), "对照组：普通对话里这句话会拉起专家模式")
        tools.set_fast_lane("plain")
        self.assertIsNone(expertthink.resolve_expert_active(msgs), "纯文字加工绝不拉起会诊 / 深度思考")


if __name__ == "__main__":
    unittest.main()
