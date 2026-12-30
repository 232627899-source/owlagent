# -*- coding: utf-8 -*-
"""门禁：专家模式（多模型会诊 + 循环深度思考 + 临时口令 + 使用痕迹）。用户 2026-07-04。

覆盖三件事，全离线（digest._complete 全程被替身接管、绝不触网）：
- 循环深度思考 _deep_think：先深入作答一版，再一轮轮回头审视、给修订版；自适应停止（"无需修改"/实质没变）、
  有界（cap≤DEEP_MAX_ITERS）、首答失败如实返回 ("",0)、某轮审视失败保留上一版稳答；
- 会诊 + 深度思考叠加 _moa_consult(deep_iters>1)：参考阶段每个模型先各自循环深度思考再拿出答案；
  「汇总模型」synth_provider 可指定（默认自动＝主模型），并如实记录到 synth_label；
- 临时口令 _detect_expert_triggers / resolve_expert_active：双开关都关时，用户一句话里出现「多个大模型 / 深度思考」
  才本轮临时启用（下轮不提即失效）；持久开关优先、按 用户/角色 隔离的 providers/synthProvider 正确解出；
- 答前思考管线 run_expert_thinking：yield 出 consult_models / deep_think 使用痕迹事件（前端据此渲染卡片），
  以 return 交回结论；只选 1 个模型时如实收尾不假装、可退给单模型深度思考；拿不到结论 return None。
"""
import unittest

from owlagent_engine import tools
from owlagent_engine import digest


def _providers(*models):
    return [{"type": "openai", "model": m, "baseURL": f"http://{m}", "apiKey": "k"} for m in models]


def _run_gen(gen):
    """把生成器 run_expert_thinking 跑完：收集所有 yield 出的事件，并取 return 的结论（StopIteration.value）。"""
    events = []
    try:
        while True:
            events.append(next(gen))
    except StopIteration as e:
        return events, e.value


class _Base(unittest.TestCase):
    def setUp(self):
        self._orig_complete = digest._complete
        self._progress = []
        tools.set_task_progress(lambda t: self._progress.append(t))

    def tearDown(self):
        digest._complete = self._orig_complete
        tools.set_chat_providers(None)
        tools.set_task_progress(None)
        tools.set_expert_mode(None)


# ───────────────────────── 循环深度审视的收敛判定（离线·不调模型） ─────────────────────────
class TestDeepNoChange(_Base):
    def test_recognizes_no_change_confirmations(self):
        for t in ("无需修改", "无需改动", "无须修改", "没有需要修改", "不需要改动", "保持不变", "维持原答"):
            self.assertTrue(tools._deep_no_change(t), f"应识别为「无需修改」的确认句：{t}")

    def test_long_answer_is_not_no_change(self):
        big = "首先我们要重新审视这个结论，因为上一版忽略了并发写入下的边界情况，需要补充……" * 3
        self.assertFalse(tools._deep_no_change(big), "正常的长修订答案绝不能被误判成「无需修改」")

    def test_real_revision_is_not_no_change(self):
        self.assertFalse(tools._deep_no_change("需要大改：把方案换成先小步验证"), "带实质修改的短句不算无需修改")

    def test_empty_is_not_no_change(self):
        self.assertFalse(tools._deep_no_change(""))
        self.assertFalse(tools._deep_no_change(None))


# ───────────────────────── 临时口令探测（离线正则） ─────────────────────────
class TestDetectTriggers(_Base):
    def test_moa_only(self):
        self.assertEqual(tools._detect_expert_triggers("这个问题用多个大模型回答"), (True, False))

    def test_deep_only(self):
        self.assertEqual(tools._detect_expert_triggers("深度思考这个问题再回复我"), (False, True))

    def test_both(self):
        self.assertEqual(tools._detect_expert_triggers("用多个大模型深度思考后再回答我"), (True, True))

    def test_neither(self):
        self.assertEqual(tools._detect_expert_triggers("帮我写一封请假邮件"), (False, False))

    def test_moa_synonyms(self):
        for s in ("会诊一下", "集思广益", "兼听则明", "综合多个模型的意见", "几个大模型都看看"):
            self.assertTrue(tools._detect_expert_triggers(s)[0], f"应识别为会诊口令：{s}")

    def test_deep_synonyms(self):
        for s in ("深入分析一下", "反复推敲这个方案", "深思熟虑后回复", "循环深度思考这题"):
            self.assertTrue(tools._detect_expert_triggers(s)[1], f"应识别为深度思考口令：{s}")


# ───────────────────────── 单模型循环深度思考 _deep_think ─────────────────────────
class TestDeepThink(_Base):
    def test_refines_and_caps_at_max_iters(self):
        calls = {"refine": 0}

        def fake(provider, system, user, timeout=150):
            if system == tools.DEEP_THINK_ANSWER_SYS:
                return "v1"
            if system == tools.DEEP_THINK_REFINE_SYS:
                calls["refine"] += 1
                return f"v{calls['refine'] + 1}"  # v2, v3, v4… 每轮都实质改动
            return "x"

        digest._complete = fake
        ans, iters = tools._deep_think(_providers("m")[0], "q", 99)  # 请求很多轮，但必须有界
        self.assertEqual(iters, tools.DEEP_MAX_ITERS, "循环深度思考的轮数必须封顶在 DEEP_MAX_ITERS")
        self.assertEqual(ans, f"v{tools.DEEP_MAX_ITERS}", "应返回最后一轮的完整修订答案")
        self.assertEqual(calls["refine"], tools.DEEP_MAX_ITERS - 1, "首答 1 轮 + 精修 cap-1 轮")

    def test_stops_on_no_change_confirmation(self):
        def fake(provider, system, user, timeout=150):
            if system == tools.DEEP_THINK_ANSWER_SYS:
                return "第一版就挺好的答案"
            if system == tools.DEEP_THINK_REFINE_SYS:
                return "无需修改"
            return "x"

        digest._complete = fake
        ans, iters = tools._deep_think(_providers("m")[0], "q", 3)
        self.assertEqual((ans, iters), ("第一版就挺好的答案", 1), "模型明确说无需修改→提前停，保留第一版")

    def test_stops_on_same_gist(self):
        def fake(provider, system, user, timeout=150):
            if system == tools.DEEP_THINK_ANSWER_SYS:
                return "同样的答案"
            if system == tools.DEEP_THINK_REFINE_SYS:
                return "同样的答案"  # 实质没变（仅可能空白差异）
            return "x"

        digest._complete = fake
        ans, iters = tools._deep_think(_providers("m")[0], "q", 3)
        self.assertEqual((ans, iters), ("同样的答案", 1), "修订版与上一版实质一致→自适应停止")

    def test_first_answer_empty_returns_zero(self):
        digest._complete = lambda p, s, u, timeout=150: ""
        self.assertEqual(tools._deep_think(_providers("m")[0], "q", 3), ("", 0), "首答为空→如实返回 ('',0)")

    def test_first_answer_exception_returns_zero(self):
        def boom(p, s, u, timeout=150):
            raise RuntimeError("network")

        digest._complete = boom
        self.assertEqual(tools._deep_think(_providers("m")[0], "q", 3), ("", 0), "首答抛错→如实返回 ('',0)、绝不编造")

    def test_refine_exception_keeps_last_stable_answer(self):
        def fake(provider, system, user, timeout=150):
            if system == tools.DEEP_THINK_ANSWER_SYS:
                return "稳答v1"
            raise RuntimeError("refine boom")

        digest._complete = fake
        ans, iters = tools._deep_think(_providers("m")[0], "q", 3)
        self.assertEqual((ans, iters), ("稳答v1", 1), "某轮审视失败→保留上一版稳答、提前停，绝不丢已得好答案")

    def test_on_step_callback_reports_progress(self):
        steps = []

        def fake(provider, system, user, timeout=150):
            if system == tools.DEEP_THINK_ANSWER_SYS:
                return "v1"
            if system == tools.DEEP_THINK_REFINE_SYS:
                return "无需修改"
            return "x"

        digest._complete = fake
        tools._deep_think(_providers("m")[0], "q", 3, on_step=lambda k, n: steps.append((k, n)))
        self.assertEqual(steps, [(1, tools.DEEP_MAX_ITERS)], "首答上报一次进度；随即收敛→不再上报")


# ───────────────────────── 会诊 + 深度思考叠加 / 汇总模型 ─────────────────────────
class TestMoaConsultDeepAndSynth(_Base):
    def test_deep_iters_routes_reference_through_deepthink(self):
        systems = []

        def fake(provider, system, user, timeout=150):
            systems.append(system)
            if system == tools.DEEP_THINK_ANSWER_SYS:
                return f"{provider['model']}-深答"
            if system == tools.DEEP_THINK_REFINE_SYS:
                return f"{provider['model']}-深修"
            if system == tools.MOA_DELIBERATE_SYS:
                return f"{provider['model']}-研讨后"
            if system == tools.MOA_SYNTH_SYS:
                return "【综合建议】统一口径先小步验证。"
            return f"{provider['model']}-普通答"

        digest._complete = fake
        result = tools._moa_consult(_providers("a", "b"), "问题", tools.MOA_DEFAULT_ROUNDS, deep_iters=2)
        self.assertIn(tools.DEEP_THINK_ANSWER_SYS, systems, "deep_iters>1 时参考阶段应走循环深度思考首答")
        self.assertIn(tools.DEEP_THINK_REFINE_SYS, systems, "deep_iters>1 时参考阶段应有循环深度审视")
        self.assertNotIn(tools.MOA_ANSWER_SYS, systems, "deep 模式下参考阶段不应再走普通独立作答（同一逻辑只走一条）")
        self.assertIn("综合建议", result["text"])

    def test_default_reference_is_plain_answer_not_deepthink(self):
        systems = []

        def fake(provider, system, user, timeout=150):
            systems.append(system)
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            if system == tools.MOA_DELIBERATE_SYS:
                return f"{provider['model']}-研讨后"
            return f"{provider['model']}-答"

        digest._complete = fake
        tools._moa_consult(_providers("a", "b"), "q", tools.MOA_DEFAULT_ROUNDS, deep_iters=1)
        self.assertIn(tools.MOA_ANSWER_SYS, systems, "缺省（deep_iters=1）参考阶段走普通独立作答")
        self.assertNotIn(tools.DEEP_THINK_ANSWER_SYS, systems, "缺省不应触发循环深度思考")

    def test_synth_provider_overrides_and_records_label(self):
        seen = {}

        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                seen["model"] = provider["model"]
                return "【综合建议】以裁判为准。"
            return f"{provider['model']}-答"

        digest._complete = fake
        judge = _providers("judge")[0]
        result = tools._moa_consult(_providers("a", "b"), "q", 0, synth_provider=judge)
        self.assertEqual(seen.get("model"), "judge", "应由指定的「汇总模型」来综合，而不是主模型")
        self.assertEqual(result["synth_label"], "judge", "synth_label 应如实记指定的汇总模型名")

    def test_default_synth_is_first_live_provider(self):
        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            return f"{provider['model']}-答"

        digest._complete = fake
        result = tools._moa_consult(_providers("a", "b"), "q", 0)
        self.assertEqual(result["synth_label"], "a", "默认汇总模型＝第一个成功作答者（正常即主模型）")

    def test_empty_synth_model_falls_back_to_main(self):
        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            return f"{provider['model']}-答"

        digest._complete = fake
        bad = {"type": "openai", "model": "   ", "baseURL": "http://x", "apiKey": "k"}
        result = tools._moa_consult(_providers("a", "b"), "q", 0, synth_provider=bad)
        self.assertEqual(result["synth_label"], "a", "汇总模型名为空/空白→退回主模型汇总，绝不拿空模型去汇总")

    def test_text_byte_identical_to_tool_default_path(self):
        # DRY 关键回归：deep_iters=1 且 synth_provider=None 时，_moa_consult 的 text 必须与 tool_consult_models 逐字节一致。
        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "【综合建议】先小步验证再放量。"
            if system == tools.MOA_DELIBERATE_SYS:
                return f"{provider['model']}（研讨后）仍主张先小步验证。"
            return f"{provider['model']} 认为先小步验证。"

        digest._complete = fake
        tools.set_chat_providers(_providers("gpt-x", "claude-y"))
        via_tool = tools.tool_consult_models({"question": "这功能怎么推进？"})
        via_core = tools._moa_consult(_providers("gpt-x", "claude-y"), "这功能怎么推进？", tools.MOA_DEFAULT_ROUNDS)["text"]
        # 抬头含耗时，两次调用耗时可能差 1 秒；把「约耗时 N 秒」归一后再比，其余必须逐字一致。
        import re as _re
        norm = lambda s: _re.sub(r"约耗时 \d+ 秒", "约耗时 X 秒", s)
        self.assertEqual(norm(via_tool), norm(via_core), "工具入口与共用核心的 text 必须一致（DRY·保 34 条会诊门禁不破）")


# ───────────────────────── 会诊「汇总阶段」也要播报进度（别在研讨后让状态行定格像卡住·同类一起修） ─────────────────────────
class TestMoaSynthProgress(_Base):
    """门禁：会诊的**汇总阶段**也必须播报进度。来龙去脉（承接 #416 长思考"别对着转圈干等"·同一体验同类一起修）：
    参考阶段、每一轮交叉研讨都逐档刷了进度，唯独最后的**汇总**——单模型一次性综合所有回答、常是整场里最慢的一步——
    此前一条状态都不发；用户在"研讨完成"后会对着定格的状态行干等十几秒、以为卡住了。这里盯死：真正进到汇总这步前，
    必发一条含「综合」的状态；而只有 1 个模型答上来（根本没进汇总）时，绝不能谎报"正在综合各方观点"。"""

    def _fake(self, provider, system, user, timeout=150):
        if system == tools.MOA_SYNTH_SYS:
            return "【综合建议】先小步验证。"
        if system == tools.MOA_DELIBERATE_SYS:
            return f"{provider['model']}-研讨后"
        return f"{provider['model']}-答"

    def test_synth_stage_emits_progress(self):
        digest._complete = self._fake
        tools._moa_consult(_providers("a", "b"), "q", tools.MOA_DEFAULT_ROUNDS)
        self.assertTrue(
            any("综合" in t for t in self._progress),
            f"会诊汇总阶段必须播报『正在综合』进度，别让状态行在研讨完成后定格像卡住：{self._progress!r}")

    def test_synth_progress_even_without_deliberation(self):
        # 即便 rounds=0（不交叉研讨、参考完直接汇总），汇总这步照样要吭声。
        digest._complete = self._fake
        tools._moa_consult(_providers("a", "b"), "q", 0)
        self.assertTrue(any("综合" in t for t in self._progress),
                        f"rounds=0 时汇总阶段也要播报进度：{self._progress!r}")

    def test_no_synth_progress_when_nothing_to_synthesize(self):
        # 只有 1 个模型答上来（不进汇总、早退）时，绝不能谎报"正在综合各方观点"（诚实：没综合就别说综合）。
        def only_one(provider, system, user, timeout=150):
            if provider["model"] == "a":
                return "只有我答上来"
            raise RuntimeError("b 掉线")

        digest._complete = only_one
        tools._moa_consult(_providers("a", "b"), "q", tools.MOA_DEFAULT_ROUNDS)
        self.assertFalse(any("综合各方观点" in t for t in self._progress),
                         f"只有一个模型答上来、根本没进汇总，绝不能谎报正在综合：{self._progress!r}")


# ───────────────────────── resolve_expert_active（持久开关 + 临时口令 + 隔离解出） ─────────────────────────
class TestResolveExpertActive(_Base):
    def test_none_when_both_off_and_no_trigger(self):
        tools.set_expert_mode({"moaOn": False, "deepOn": False})
        tools.set_chat_providers(_providers("a", "b"))
        self.assertIsNone(tools.resolve_expert_active([{"role": "user", "content": "帮我写封邮件"}]),
                          "双关都关、又没口令→返回 None（普通回答·零开销零回归）")

    def test_none_when_cfg_missing_and_no_trigger(self):
        tools.set_expert_mode(None)
        tools.set_chat_providers(_providers("a", "b"))
        self.assertIsNone(tools.resolve_expert_active([{"role": "user", "content": "你好呀"}]))

    def test_persistent_moa(self):
        tools.set_expert_mode({"moaOn": True, "deepOn": False})
        tools.set_chat_providers(_providers("a", "b"))
        act = tools.resolve_expert_active([{"role": "user", "content": "随便问问"}])
        self.assertTrue(act["moa"])
        self.assertFalse(act["deep"])
        self.assertFalse(act["temp_moa"], "持久开启不是临时启用")

    def test_persistent_deep(self):
        tools.set_expert_mode({"moaOn": False, "deepOn": True})
        tools.set_chat_providers(_providers("a", "b"))
        act = tools.resolve_expert_active([{"role": "user", "content": "随便问问"}])
        self.assertTrue(act["deep"])
        self.assertFalse(act["moa"])

    def test_temp_moa_when_both_off(self):
        tools.set_expert_mode({"moaOn": False, "deepOn": False})
        tools.set_chat_providers(_providers("a", "b"))
        act = tools.resolve_expert_active([{"role": "user", "content": "这题用多个大模型回答"}])
        self.assertTrue(act["moa"])
        self.assertTrue(act["temp_moa"])
        self.assertFalse(act["deep"])

    def test_temp_both_when_both_off(self):
        tools.set_expert_mode({"moaOn": False, "deepOn": False})
        tools.set_chat_providers(_providers("a", "b"))
        act = tools.resolve_expert_active([{"role": "user", "content": "用多个大模型深度思考后再回答我"}])
        self.assertTrue(act["moa"] and act["deep"])
        self.assertTrue(act["temp_moa"] and act["temp_deep"])

    def test_temp_ignored_when_a_toggle_persistently_on(self):
        # 需求：临时口令只在「双开关都关」时才猜；只要有一个持久开着，就不再看这句话里的口令。
        tools.set_expert_mode({"moaOn": True, "deepOn": False})
        tools.set_chat_providers(_providers("a", "b"))
        act = tools.resolve_expert_active([{"role": "user", "content": "顺便深度思考一下这题"}])
        self.assertTrue(act["moa"])
        self.assertFalse(act["deep"], "有持久开关在时，不临时叠加口令里的深度思考")
        self.assertFalse(act["temp_deep"])

    def test_providers_prefer_moa_providers(self):
        tools.set_expert_mode({"moaOn": True, "moaProviders": _providers("x", "y", "z")})
        tools.set_chat_providers(_providers("a", "b"))
        act = tools.resolve_expert_active([{"role": "user", "content": "hi"}])
        self.assertEqual([p["model"] for p in act["providers"]], ["x", "y", "z"],
                         "会诊模型应优先用后端按 用户/角色 解析好的 moaProviders")

    def test_providers_fallback_to_chat_when_moa_empty(self):
        tools.set_expert_mode({"moaOn": True})  # 没给 moaProviders
        tools.set_chat_providers(_providers("a", "b"))
        act = tools.resolve_expert_active([{"role": "user", "content": "hi"}])
        self.assertEqual([p["model"] for p in act["providers"]], ["a", "b"],
                         "没配 moaProviders 时退回对话模型回退链")

    def test_explicit_moa_providers_not_capped(self):
        # 用户 2026-07-04：勾了 5 个（含中转站的 claude-opus-4-8），会诊却只用了 4 个＝显式选择被悄悄截断。
        # 修复后：显式勾选（moaProviders）勾几个就解出几个，绝不封顶在 MOA_MAX_MODELS。
        n = tools.MOA_MAX_MODELS + 1  # 故意比自动兜底上限多一个（真机是 5 个 vs 上限 4）
        picked = _providers(*[f"m{i + 1}" for i in range(n)])
        tools.set_expert_mode({"moaOn": True, "moaProviders": picked})
        tools.set_chat_providers(_providers("a", "b"))
        act = tools.resolve_expert_active([{"role": "user", "content": "hi"}])
        self.assertEqual([p["model"] for p in act["providers"]], [f"m{i + 1}" for i in range(n)],
                         "显式勾选的会诊模型必须一个不少地全部解出、保序，绝不截断到 MOA_MAX_MODELS")

    def test_fallback_chat_chain_still_capped(self):
        # 防过度纠正：没显式选（没配 moaProviders）而退回对话模型回退链时，仍按 MOA_MAX_MODELS 收口——
        # 那是自动兜底（防越取越慢越费额度），不是用户的明确意图，收口行为必须保持不变。
        n = tools.MOA_MAX_MODELS + 2
        chain = _providers(*[f"c{i + 1}" for i in range(n)])
        tools.set_expert_mode({"moaOn": True})  # 没给 moaProviders
        tools.set_chat_providers(chain)
        act = tools.resolve_expert_active([{"role": "user", "content": "hi"}])
        self.assertEqual([p["model"] for p in act["providers"]],
                         [f"c{i + 1}" for i in range(tools.MOA_MAX_MODELS)],
                         "退回对话回退链时仍按 MOA_MAX_MODELS 收口、取前几个保序（自动兜底不是显式意图）")

    def test_synth_provider_extracted(self):
        tools.set_expert_mode({"moaOn": True, "synthProvider": _providers("judge")[0]})
        tools.set_chat_providers(_providers("a", "b"))
        act = tools.resolve_expert_active([{"role": "user", "content": "hi"}])
        self.assertEqual(act["synthProvider"]["model"], "judge")

    def test_synth_provider_none_when_blank(self):
        tools.set_expert_mode({"moaOn": True, "synthProvider": {"model": "   "}})
        tools.set_chat_providers(_providers("a", "b"))
        act = tools.resolve_expert_active([{"role": "user", "content": "hi"}])
        self.assertIsNone(act["synthProvider"], "汇总模型为空白→视作「自动（主模型）」，即 None")


# ───────────────────────── 答前思考管线 run_expert_thinking（含使用痕迹事件） ─────────────────────────
class TestRunExpertThinking(_Base):
    def test_moa_yields_traces_and_returns_synth(self):
        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "【综合建议】先小步验证再放量。"
            if system == tools.MOA_DELIBERATE_SYS:
                return f"{provider['model']}-研讨后"
            return f"{provider['model']}-答"

        digest._complete = fake
        active = {"moa": True, "deep": False, "providers": _providers("a", "b"),
                  "synthProvider": None, "temp_moa": False, "temp_deep": False}
        events, concl = _run_gen(tools.run_expert_thinking(active, [{"role": "user", "content": "这功能怎么推进"}]))
        names = [(e.get("type"), e.get("name")) for e in events]
        self.assertIn(("tool", "consult_models"), names, "应 yield 出会诊的使用痕迹（tool 事件）")
        self.assertIn(("tool_result", "consult_models"), names, "应 yield 出会诊完成的 tool_result 事件")
        self.assertIn("综合建议", concl, "结论应取汇总模型综合出的正文")

    def test_moa_deep_flag_and_deepthink_in_reference(self):
        systems = []

        def fake(provider, system, user, timeout=150):
            systems.append(system)
            if system == tools.DEEP_THINK_ANSWER_SYS:
                return f"{provider['model']}-深答"
            if system == tools.DEEP_THINK_REFINE_SYS:
                return f"{provider['model']}-深修"
            if system == tools.MOA_DELIBERATE_SYS:
                return f"{provider['model']}-研讨"
            if system == tools.MOA_SYNTH_SYS:
                return "【综合建议】OK。"
            return f"{provider['model']}-普通"

        digest._complete = fake
        active = {"moa": True, "deep": True, "providers": _providers("a", "b"),
                  "synthProvider": None, "temp_moa": False, "temp_deep": False}
        events, concl = _run_gen(tools.run_expert_thinking(active, [{"role": "user", "content": "q"}]))
        tool_ev = next(e for e in events if e["type"] == "tool" and e["name"] == "consult_models")
        self.assertTrue(tool_ev["args"]["deep"], "会诊+深度思考叠加时，使用痕迹里 deep 应为真")
        self.assertIn(tools.DEEP_THINK_ANSWER_SYS, systems, "叠加时参考阶段应真的走了循环深度思考")

    def test_moa_and_deep_shows_both_chips(self):
        # 用户 2026-07-04 截图：同时开了「多模型会诊」和「循环深度思考」，对话窗口却只显示会诊标识、
        # 深度思考标识没出来。修复后：两个都开→两张使用痕迹卡片（consult_models + deep_think）都要 yield 出来。
        def fake(provider, system, user, timeout=150):
            if system == tools.DEEP_THINK_ANSWER_SYS:
                return f"{provider['model']}-深答"
            if system == tools.DEEP_THINK_REFINE_SYS:
                return f"{provider['model']}-深修"
            if system == tools.MOA_DELIBERATE_SYS:
                return f"{provider['model']}-研讨"
            if system == tools.MOA_SYNTH_SYS:
                return "【综合建议】OK。"
            return f"{provider['model']}-普通"

        digest._complete = fake
        active = {"moa": True, "deep": True, "providers": _providers("a", "b"),
                  "synthProvider": None, "temp_moa": False, "temp_deep": True}
        events, concl = _run_gen(tools.run_expert_thinking(active, [{"role": "user", "content": "q"}]))
        names = [(e.get("type"), e.get("name")) for e in events]
        self.assertIn(("tool", "consult_models"), names, "两个都开→应有会诊的使用痕迹")
        self.assertIn(("tool", "deep_think"), names, "两个都开→循环深度思考的标识也必须显示（用户截图：它没出来）")
        self.assertIn(("tool_result", "consult_models"), names, "会诊要有完成回执")
        self.assertIn(("tool_result", "deep_think"), names, "循环深度思考也要有完成回执，绝不让它永远转圈")
        deep_tool = next(e for e in events if e["type"] == "tool" and e["name"] == "deep_think")
        self.assertTrue(deep_tool["args"]["in_moa"], "会诊中的深度思考痕迹应标注 in_moa=True（区别于单模型深度思考）")
        self.assertTrue(deep_tool["args"]["temporary"], "临时启用应在痕迹里标注 temporary=True")
        deep_res = next(e for e in events if e["type"] == "tool_result" and e["name"] == "deep_think")
        self.assertIn("会诊", deep_res["summary"], "深度思考回执应说明是在会诊过程中进行的")
        self.assertIn("综合建议", concl)

    def test_moa_only_has_no_deepthink_chip(self):
        # 诚实：只开会诊、没开循环深度思考→绝不凭空多出一张深度思考卡片（没做的别显示）。
        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "【综合建议】OK。"
            if system == tools.MOA_DELIBERATE_SYS:
                return f"{provider['model']}-研讨"
            return f"{provider['model']}-答"

        digest._complete = fake
        active = {"moa": True, "deep": False, "providers": _providers("a", "b"),
                  "synthProvider": None, "temp_moa": False, "temp_deep": False}
        events, concl = _run_gen(tools.run_expert_thinking(active, [{"role": "user", "content": "q"}]))
        names = [(e.get("type"), e.get("name")) for e in events]
        self.assertIn(("tool", "consult_models"), names)
        self.assertNotIn(("tool", "deep_think"), names, "没开深度思考→绝不冒出深度思考标识（没做的别显示）")
        self.assertNotIn(("tool_result", "deep_think"), names)

    def test_moa_all_selected_models_consulted_beyond_cap(self):
        # 用户 2026-07-04：明明勾了 5 个模型（含中转站的 claude-opus-4-8），会诊却只用了 4 个。
        # 修复后：用户显式选的模型「勾几个用几个」，即便超过自动兜底上限 MOA_MAX_MODELS 也全部会诊，绝不截断。
        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            if system == tools.MOA_DELIBERATE_SYS:
                return f"{provider['model']}-研讨"
            return f"{provider['model']}-答"

        digest._complete = fake
        n = tools.MOA_MAX_MODELS + 1  # 故意比自动兜底上限多一个（真机是 5 个 vs 上限 4）
        picked = _providers(*[f"m{i + 1}" for i in range(n)])
        active = {"moa": True, "deep": False, "providers": picked,
                  "synthProvider": None, "temp_moa": False, "temp_deep": False}
        events, concl = _run_gen(tools.run_expert_thinking(active, [{"role": "user", "content": "q"}]))
        tool_ev = next(e for e in events if e["type"] == "tool" and e["name"] == "consult_models")
        model_list = tool_ev["args"]["models"].split("、")  # 精确按分隔符切，避免 m1 撞 m10 之类子串误判
        for i in range(n):
            self.assertIn(f"m{i + 1}", model_list,
                          f"显式勾选的模型 m{i + 1} 必须参与会诊，绝不截断（勾了 {n} 个就得会诊 {n} 个）")

    def test_moa_uses_configured_synth_provider(self):
        seen = {}

        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                seen["synth"] = provider["model"]
                return "【综合建议】以裁判为准。"
            if system == tools.MOA_DELIBERATE_SYS:
                return f"{provider['model']}-研讨"
            return f"{provider['model']}-答"

        digest._complete = fake
        active = {"moa": True, "deep": False, "providers": _providers("a", "b"),
                  "synthProvider": _providers("judge")[0], "temp_moa": False, "temp_deep": False}
        events, concl = _run_gen(tools.run_expert_thinking(active, [{"role": "user", "content": "q"}]))
        self.assertEqual(seen.get("synth"), "judge", "指定了汇总模型→由它汇总")
        res = next(e for e in events if e["type"] == "tool_result" and e["name"] == "consult_models")
        self.assertIn("judge", res["summary"], "使用痕迹摘要里应点明由「judge」汇总")

    def test_moa_single_model_is_honest(self):
        digest._complete = lambda p, s, u, timeout=150: "不该被调用"
        active = {"moa": True, "deep": False, "providers": _providers("only"),
                  "synthProvider": None, "temp_moa": False, "temp_deep": False}
        events, concl = _run_gen(tools.run_expert_thinking(active, [{"role": "user", "content": "q"}]))
        self.assertIsNone(concl, "只选 1 个模型→无法会诊、返回 None，绝不假装会诊")
        res = next(e for e in events if e["type"] == "tool_result" and e["name"] == "consult_models")
        self.assertIn("无法多模型会诊", res["summary"])

    def test_moa_single_falls_through_to_single_deep(self):
        def fake(provider, system, user, timeout=150):
            if system == tools.DEEP_THINK_ANSWER_SYS:
                return "深思答v1"
            if system == tools.DEEP_THINK_REFINE_SYS:
                return "无需修改"
            return "x"

        digest._complete = fake
        active = {"moa": True, "deep": True, "providers": _providers("only"),
                  "synthProvider": None, "temp_moa": False, "temp_deep": True}
        events, concl = _run_gen(tools.run_expert_thinking(active, [{"role": "user", "content": "q"}]))
        self.assertEqual(concl, "深思答v1", "会诊模型不足 2 个但要求了深度思考→退给单模型循环深度思考")
        names = [(e["type"], e["name"]) for e in events]
        self.assertIn(("tool", "deep_think"), names, "应退到 deep_think 并留下痕迹")

    def test_deep_only_returns_answer_and_trace(self):
        def fake(provider, system, user, timeout=150):
            if system == tools.DEEP_THINK_ANSWER_SYS:
                return "初版答"
            if system == tools.DEEP_THINK_REFINE_SYS:
                return "改进版答"
            return "x"

        digest._complete = fake
        active = {"moa": False, "deep": True, "providers": _providers("solo"),
                  "synthProvider": None, "temp_moa": False, "temp_deep": False}
        events, concl = _run_gen(tools.run_expert_thinking(active, [{"role": "user", "content": "q"}]))
        self.assertEqual(concl, "改进版答")
        tool_ev = next(e for e in events if e["type"] == "tool" and e["name"] == "deep_think")
        self.assertEqual(tool_ev["args"]["model"], "solo")
        self.assertEqual(tool_ev["args"]["max_iters"], tools.DEEP_MAX_ITERS)

    def test_deep_only_streams_per_round_progress(self):
        # 盯死"进度看得见"：单模型循环深度思考本质串行（第 k 版看着第 k-1 版改），每轮都是一次真实模型调用、耗时可能不短。
        # 标准的 run_expert_thinking 管线必须借 _deep_think 的 on_step 逐轮播报"循环深度思考：已完成第 k 版…"，
        # 绝不能整段只亮一张转圈卡片、状态行一动不动让用户以为卡住了（回归护栏：接反 on_step / 只留卡片就红）。
        def fake(provider, system, user, timeout=150):
            if system == tools.DEEP_THINK_ANSWER_SYS:
                return "初版答"
            if system == tools.DEEP_THINK_REFINE_SYS:
                return "改进版答"  # 与初版不同→被采纳、逼出第 2 版；第 3 轮同文触发"实质没变"而收敛
            return "x"

        digest._complete = fake
        active = {"moa": False, "deep": True, "providers": _providers("solo"),
                  "synthProvider": None, "temp_moa": False, "temp_deep": False}
        self._progress.clear()
        _run_gen(tools.run_expert_thinking(active, [{"role": "user", "content": "q"}]))
        hits = [t for t in self._progress if "循环深度思考" in t]
        self.assertTrue(hits, "标准单模型深度思考管线必须发出'循环深度思考…'进度，别让用户对着转圈卡片干等")
        self.assertTrue(any(("版" in t) or ("轮" in t) for t in hits),
                        f"进度里应体现逐轮/逐版推进（已完成第 k 版）：{hits!r}")

    def test_deep_first_answer_fail_returns_none(self):
        def fake(provider, system, user, timeout=150):
            if system == tools.DEEP_THINK_ANSWER_SYS:
                return ""  # 首答失败
            return "x"

        digest._complete = fake
        active = {"moa": False, "deep": True, "providers": _providers("solo"),
                  "synthProvider": None, "temp_moa": False, "temp_deep": False}
        events, concl = _run_gen(tools.run_expert_thinking(active, [{"role": "user", "content": "q"}]))
        self.assertIsNone(concl, "首答失败→返回 None（上层据此改普通回答，绝不假装思考过）")
        res = next(e for e in events if e["type"] == "tool_result" and e["name"] == "deep_think")
        self.assertIn("未能完成", res["summary"])

    def test_deep_uses_chat_provider_when_no_picked(self):
        def fake(provider, system, user, timeout=150):
            if system == tools.DEEP_THINK_ANSWER_SYS:
                return f"{provider['model']}-答"
            if system == tools.DEEP_THINK_REFINE_SYS:
                return "无需修改"
            return "x"

        digest._complete = fake
        tools.set_chat_providers(_providers("mainchat", "backup"))
        active = {"moa": False, "deep": True, "providers": [],
                  "synthProvider": None, "temp_moa": False, "temp_deep": False}
        events, concl = _run_gen(tools.run_expert_thinking(active, [{"role": "user", "content": "q"}]))
        self.assertEqual(concl, "mainchat-答", "没有选定模型时退回对话主模型做深度思考")

    def test_temp_flag_surfaces_in_deep_trace(self):
        def fake(provider, system, user, timeout=150):
            if system == tools.DEEP_THINK_ANSWER_SYS:
                return "答"
            if system == tools.DEEP_THINK_REFINE_SYS:
                return "无需修改"
            return "x"

        digest._complete = fake
        active = {"moa": False, "deep": True, "providers": _providers("solo"),
                  "synthProvider": None, "temp_moa": False, "temp_deep": True}
        events, concl = _run_gen(tools.run_expert_thinking(active, [{"role": "user", "content": "深度思考一下"}]))
        tool_ev = next(e for e in events if e["type"] == "tool" and e["name"] == "deep_think")
        self.assertTrue(tool_ev["args"]["temporary"], "临时启用应在使用痕迹里标注 temporary=True")

    def test_no_user_message_returns_none_without_events(self):
        active = {"moa": True, "deep": True, "providers": _providers("a", "b"),
                  "synthProvider": None, "temp_moa": False, "temp_deep": False}
        events, concl = _run_gen(tools.run_expert_thinking(active, [{"role": "assistant", "content": "hi"}]))
        self.assertIsNone(concl)
        self.assertEqual(events, [], "没有用户消息→连痕迹都不发，直接不启用")


# ───────────────────────── 取文本 / 拼问题 ─────────────────────────
class TestExpertQuestionBuilding(_Base):
    def test_msg_text_from_list_content(self):
        m = {"role": "user", "content": [{"type": "text", "text": "第一段"}, {"type": "image"}, {"type": "text", "text": "第二段"}]}
        self.assertEqual(tools._expert_msg_text(m), "第一段  第二段")

    def test_latest_user_skips_assistant(self):
        msgs = [{"role": "user", "content": "早先"}, {"role": "assistant", "content": "回复"}, {"role": "user", "content": "最新"}]
        self.assertEqual(tools._expert_latest_user(msgs), "最新")

    def test_build_question_latest_only(self):
        self.assertEqual(tools._expert_build_question([{"role": "user", "content": "就这一句"}]), "就这一句")

    def test_build_question_includes_background(self):
        msgs = [
            {"role": "user", "content": "背景问题一"},
            {"role": "assistant", "content": "助手回答一"},
            {"role": "user", "content": "最新的问题"},
        ]
        q = tools._expert_build_question(msgs)
        self.assertIn("最新的问题", q)
        self.assertIn("背景问题一", q)
        self.assertIn("对话背景", q)

    def test_build_question_empty_when_no_user(self):
        self.assertEqual(tools._expert_build_question([{"role": "assistant", "content": "hi"}]), "")


if __name__ == "__main__":
    unittest.main()
