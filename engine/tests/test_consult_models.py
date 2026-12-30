# -*- coding: utf-8 -*-
"""门禁：多模型会诊工具 consult_models（MoA·多轮交叉研讨）。

按《多模型协作模式需求与开发文档》升级为**两阶段·可多轮**：①参考阶段各模型并行独立作答；②研讨阶段各模型互看
（匿名）同行观点后再打磨若干轮；③汇总阶段由汇总模型综合成「共识/分歧/综合建议」并以用户目标为先。

注入假补全 digest._complete（按 system 区分「独立作答 / 交叉研讨 / 聚合」、按 provider['model'] 路由不同回答），钉死：
- ≥2 个不同模型 → 并行作答 + 默认 1 轮交叉研讨 + 汇总，产出含各模型名、含综合、含研讨后各家回答、含「会诊/研讨」进度；
- 交叉研讨时每个模型确实看到了**匿名的**同行上一版观点（专家一/二…），且看不到自己被当成同行；
- 防「过早收敛」：研讨后**改了口径**的模型，其「研讨前独立初判」随汇总材料保留给汇总方甄别（别让少数派分歧/风险在趋同中被磨平）；
  没实质改动 / 研讨失败退回原答 / rounds=0 → 不附研讨前初判（防噪·省长度）；
- 研讨轮抛错/空 → 退回该模型上一版原答，绝不把一家的声音抹没；
- rounds=0 → 跳过研讨、用「原始回答」标签，绝不谎称研讨过；rounds 越界 → 夹到 [0, MOA_MAX_ROUNDS]；
- 只配 1 个模型 → 如实告知需 ≥2、不假装会诊（且根本不去调模型编答案）；
- 同 model+baseURL 重复 → 去重只算一个模型；没配模型 / 空问题 → 友好告知；
- 某个模型抛错（限流/超时/网络等）→ 不连累整场，且回执**如实分类披露**谁没参与、为什么（需求九·可记录异常、不暴露杂乱错误）；
  掉队原因分「请求超时 / 额度或限流 / 网络异常 / 调用失败」，返回空的归「未给出有效回答」；全部失败 → 如实说没答上并列出各自原因、绝不编造；
- 工具在注册表挂载无误、无副作用、非 terminal、带放宽的 max_out；rounds 为可选参数。
纯离线：绝不触网（digest._complete 全程被替身接管）。
"""
import unittest

from owlagent_engine import tools
from owlagent_engine import digest


def _providers(*models):
    return [{"type": "openai", "model": m, "baseURL": f"http://{m}", "apiKey": "k"} for m in models]


class _Base(unittest.TestCase):
    def setUp(self):
        self._orig_complete = digest._complete
        self._progress = []
        tools.set_task_progress(lambda t: self._progress.append(t))

    def tearDown(self):
        digest._complete = self._orig_complete
        tools.set_chat_providers(None)
        tools.set_task_progress(None)


class TestConsultModels(_Base):
    def test_multi_model_consult_synthesizes(self):
        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "【共识】三家都主张先做小步验证。【分歧】推广节奏快慢不一。【综合建议】先小步验证再放量。"
            if system == tools.MOA_DELIBERATE_SYS:
                return f"{provider['model']}（研讨后）仍主张：先做小步验证再推广。"
            return f"{provider['model']} 认为：先做小步验证再推广。"

        digest._complete = fake
        tools.set_chat_providers(_providers("gpt-x", "claude-y", "deepseek-z"))
        out = tools.tool_consult_models({"question": "这个功能该怎么推进？"})
        self.assertIsInstance(out, str)
        for m in ("gpt-x", "claude-y", "deepseek-z"):
            self.assertIn(m, out, f"每个参与会诊的模型名都应在结果里露出：缺 {m}")
        self.assertIn("综合建议", out, "应含主模型聚合出的综合结论")
        # 默认 rounds=1：有交叉研讨，面板标签是「各模型经交叉研讨后的回答」，抬头也点明研讨了 1 轮。
        self.assertIn("各模型经交叉研讨后的回答", out, "默认会研讨，附上研讨后的各家回答")
        self.assertIn("经 1 轮交叉研讨", out, "抬头应如实点明经过几轮交叉研讨")
        self.assertIn("耗时", out, "抬头应如实告知本次会诊耗时（需求十·让用户感知等待原因）")
        self.assertTrue(any("会诊" in t for t in self._progress), "应有会诊进度播报（不黑屏干等）")
        self.assertTrue(any("研讨" in t for t in self._progress), "应有交叉研讨进度播报")

    def test_progress_messages_keep_parallelism_visible(self):
        # 用户"感觉一个一个来"的根因＝进度状态行是逐条替换显示的：若每条只写「『X』已作答（k/n）」，
        # 那个 k/n 计数看着就像"正在处理第 k 个"、像排队。钉死：凡带「k/n」完成计数的会诊进度，
        # 都必须在同一句里强调"并行/同时"——无论用户瞥见哪一条，"多个模型一起在跑"都是主印象，
        # 绝不退回让人误以为串行的纯计数措辞（本用例＝改前必红：老措辞「『X』已作答（k/n）」不含"并行/同时"）。
        import re

        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            if system == tools.MOA_DELIBERATE_SYS:
                return f"{provider['model']}（研讨后）"
            return f"{provider['model']} 的回答"

        digest._complete = fake
        tools.set_chat_providers(_providers("gpt-x", "claude-y", "deepseek-z"))
        tools.tool_consult_models({"question": "怎么推进？"})
        counted = [t for t in self._progress if re.search(r"\d+\s*/\s*\d+", t)]
        self.assertTrue(counted, "应有带完成进度（k/n）的会诊播报")
        for t in counted:
            self.assertTrue(
                ("并行" in t) or ("同时" in t),
                f"带 k/n 计数的会诊进度必须同句强调并行/同时（防退回像排队的纯计数措辞）：{t!r}",
            )

    def test_synthesizer_sees_the_original_question(self):
        # 汇总模型必须看到用户的原始问题，才能真正「以用户目标为最高优先」（否则是在对一个未知问题的答案瞎综合）。
        seen = {}

        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                seen["synth_user"] = user
                return "综合。"
            return f"{provider['model']} 的回答"

        digest._complete = fake
        tools.set_chat_providers(_providers("a", "b"))
        q = "请问快照隔离和串行化隔离到底差在哪儿？"
        tools.tool_consult_models({"question": q, "rounds": 0})
        self.assertIn(q, seen.get("synth_user", ""), "汇总阶段喂给汇总模型的材料里必须含用户的原始问题")

    def test_long_answer_clipped_into_synthesizer_but_full_for_user(self):
        # 需求八·长度控制：个别模型长篇大论 → 喂给汇总模型的**内部材料**被裁并标注节选；但用户看到的原始回答完整不裁。
        tail = "【尾部专属结论XYZ】"
        # 约 1.2 万字：超过材料预算放宽后的封顶 8000 字（2026-09-20 起表里认不出的模型按百万窗口算，
        #   会诊材料预算随之放宽到封顶；6000 字已在预算内不再节选——这里要钉的是「超长照样会裁」，所以样本放到封顶之上）
        big = "废话废话" * 3000 + tail
        seen = {}

        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                seen["synth_user"] = user
                return "综合。"
            return big if provider["model"] == "verbose" else "短答"

        digest._complete = fake
        tools.set_chat_providers(_providers("verbose", "concise"))
        out = tools.tool_consult_models({"question": "q", "rounds": 0})
        su = seen.get("synth_user", "")
        self.assertIn("节选", su, "超长回答喂给汇总模型前应被裁并如实标注")
        self.assertNotIn(tail, su, "内部材料应只喂前 N 字、截断尾部，不把超长全文塞给汇总模型")
        self.assertIn(tail, out, "但用户看到的各模型原始回答应完整（透明·不裁）")

    def test_long_peer_clipped_in_deliberation(self):
        # 研讨时给同行看的超长观点也要有界（需求八），免得撑爆上下文/拖慢。
        tail = "【尾部专属结论XYZ】"
        big = "废话废话" * 3000 + tail  # 约 1.2 万字：超过放宽后的封顶 8000 字（见上一条的说明）
        seen = []

        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            if system == tools.MOA_DELIBERATE_SYS:
                seen.append(user)
                return f"{provider['model']} 研讨后"
            return big if provider["model"] == "verbose" else "短答"

        digest._complete = fake
        tools.set_chat_providers(_providers("verbose", "concise"))
        tools.tool_consult_models({"question": "q", "rounds": 1})
        self.assertTrue(any("节选" in u for u in seen), "研讨时给同行看的超长观点应被裁并标注节选")
        self.assertFalse(any(tail in u for u in seen), "研讨材料里超长内容的尾部应被截断，不整篇塞进去")

    def test_deliberation_preserves_changed_models_initial_view_for_synth(self):
        # 防「过早收敛」：某模型首答提了独特风险，研讨后趋同把它丢了 → 汇总材料里仍应保留它「研讨前的独立初判」，
        # 让汇总方看得到这个在相互趋同中被弱化的风险、由它最终裁决，绝不让少数派声音被无声抹掉（§三点一/步骤五/§二）。
        RISK = "独特风险R：迁移期间并发写会丢数据"
        seen = {}

        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                seen["synth_user"] = user
                return "综合。"
            if system == tools.MOA_DELIBERATE_SYS:
                return f"{provider['model']}：大家一致，先小步验证。"  # 研讨后都改口趋同、把首答独特风险丢了
            if provider["model"] == "dissenter":
                return f"我有保留。{RISK}。"  # 参考首答：只有它提了这个独特风险
            return "先小步验证再推广。"

        digest._complete = fake
        tools.set_chat_providers(_providers("dissenter", "mainstream"))
        tools.tool_consult_models({"question": "怎么推进？", "rounds": 1})
        su = seen.get("synth_user", "")
        self.assertIn("研讨前的独立初判", su, "研讨改了口径的模型，其研讨前初判应随汇总材料保留给汇总方甄别")
        self.assertIn(RISK, su, "被趋同磨平的独特风险，汇总方仍应看得到（不因研讨趋同而丢失少数派风险）")

    def test_no_evolution_note_when_deliberation_unchanged(self):
        # 研讨后没实质改动（这里用研讨失败退回原答来触发"没变"）→ 不附"研讨前初判"，免得给汇总添噪、白占长度。
        seen = {}

        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                seen["synth_user"] = user
                return "综合。"
            if system == tools.MOA_DELIBERATE_SYS:
                raise RuntimeError("研讨限流")  # 失败 → 保留首答不变（first==final）
            return f"{provider['model']} 的稳定回答"

        digest._complete = fake
        tools.set_chat_providers(_providers("a", "b"))
        tools.tool_consult_models({"question": "q", "rounds": 1})
        self.assertNotIn("研讨前的独立初判", seen.get("synth_user", ""), "没实质改动就不该附研讨前初判（防噪·省长度）")

    def test_rounds_zero_has_no_evolution_note(self):
        # rounds=0 压根没研讨、没有"研讨前后"之分 → 绝不出现"研讨前初判"。
        seen = {}

        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                seen["synth_user"] = user
                return "综合。"
            return f"{provider['model']} 的回答"

        digest._complete = fake
        tools.set_chat_providers(_providers("a", "b"))
        tools.tool_consult_models({"question": "q", "rounds": 0})
        self.assertNotIn("研讨前的独立初判", seen.get("synth_user", ""), "没研讨就没有『研讨前初判』一说")

    def test_deliberation_lets_models_see_anonymized_peers(self):
        # 默认 rounds=1：作答后必有一轮研讨，且每个模型在研讨时确实看到了**匿名的**同行上一版回答。
        seen_delib = {}  # model -> 研讨时收到的 user 材料

        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            if system == tools.MOA_DELIBERATE_SYS:
                seen_delib[provider["model"]] = user
                return f"{provider['model']} 修订后的回答"
            return f"{provider['model']} 的初版回答"

        digest._complete = fake
        tools.set_chat_providers(_providers("alpha", "beta"))
        out = tools.tool_consult_models({"question": "q"})
        self.assertEqual(set(seen_delib), {"alpha", "beta"}, "默认 1 轮研讨，2 个模型各研讨一次")
        for user in seen_delib.values():
            self.assertIn("专家一", user, "研讨材料里同行应被匿名编号（专家一/二…）")
        # 互看：alpha 的研讨材料含 beta 的上一版内容，反之亦然。
        self.assertIn("beta 的初版回答", seen_delib["alpha"], "alpha 研讨时应看到 beta 的观点")
        self.assertIn("alpha 的初版回答", seen_delib["beta"], "beta 研讨时应看到 alpha 的观点")
        # 自己不该作为「同行」编号进自己的材料（自己的上一版单列在「你上一版的回答」里）。
        self.assertNotIn("【专家一的观点】\nalpha 的初版回答", seen_delib["alpha"], "不能把自己当成同行")
        self.assertIn("修订后的回答", out, "最终面板应是研讨后的版本")

    def test_deliberation_failure_falls_back_to_prior_answer(self):
        # 模型 round1 答上了，但研讨轮抛错 → 保留它 round1 的原答，绝不把这家的声音抹没。
        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            if system == tools.MOA_DELIBERATE_SYS:
                raise RuntimeError("研讨时限流了")
            return f"{provider['model']} 的初版回答"

        digest._complete = fake
        tools.set_chat_providers(_providers("p1", "p2"))
        out = tools.tool_consult_models({"question": "q"})
        self.assertIn("p1 的初版回答", out, "研讨失败应退回 round1 原答，不能抹空")
        self.assertIn("p2 的初版回答", out)
        self.assertIn("综合", out, "个别研讨失败不影响后续汇总")

    def test_rounds_zero_skips_deliberation(self):
        systems = []

        def fake(provider, system, user, timeout=150):
            systems.append(system)
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            return f"{provider['model']} 的回答"

        digest._complete = fake
        tools.set_chat_providers(_providers("a", "b"))
        out = tools.tool_consult_models({"question": "q", "rounds": 0})
        self.assertNotIn(tools.MOA_DELIBERATE_SYS, systems, "rounds=0 时绝不进入研讨阶段")
        self.assertIn("各模型原始回答", out, "无研讨时用『原始回答』标签")
        self.assertNotIn("交叉研讨", out, "rounds=0 时抬头/标签都不得谎称研讨过")
        self.assertIn("综合", out, "rounds=0 仍照常汇总")

    def test_rounds_clamped_to_max(self):
        # rounds 远超上限 → 只研讨 MOA_MAX_ROUNDS 轮（有界·防慢防费额度）。
        delib = []

        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            if system == tools.MOA_DELIBERATE_SYS:
                delib.append(provider["model"])
            return f"{provider['model']} ok"

        digest._complete = fake
        tools.set_chat_providers(_providers("a", "b"))
        tools.tool_consult_models({"question": "q", "rounds": 99})
        self.assertEqual(len(delib), 2 * tools.MOA_MAX_ROUNDS, "2 个模型 × 至多 MOA_MAX_ROUNDS 轮，研讨轮数应被夹住")

    def test_single_model_is_honest_not_faked(self):
        # 只配 1 个模型：如实告知需 ≥2，绝不假装会诊——连模型都不该去调（省额度、更不编造多方答案）。
        digest._complete = lambda *a, **k: (_ for _ in ()).throw(AssertionError("单模型时绝不该调用模型"))
        tools.set_chat_providers(_providers("only-one"))
        out = tools.tool_consult_models({"question": "行不行？"})
        self.assertIsInstance(out, str)
        self.assertIn("至少 2 个", out)
        self.assertIn("only-one", out, "应如实点出当前只有哪个模型")

    def test_dedup_same_model_counts_as_one(self):
        # 回退链里同一个 model+baseURL 出现两次 → 只算一个模型 → 仍判「不足 2 个」，绝不拿同一个模型冒充两家会诊。
        digest._complete = lambda *a, **k: "x"
        tools.set_chat_providers(_providers("same") + _providers("same"))
        out = tools.tool_consult_models({"question": "q"})
        self.assertIn("至少 2 个", out)

    def test_no_providers_friendly(self):
        tools.set_chat_providers(None)
        out = tools.tool_consult_models({"question": "q"})
        self.assertIn("没有可用的对话模型", out)

    def test_empty_question_friendly(self):
        tools.set_chat_providers(_providers("a", "b"))
        out = tools.tool_consult_models({"question": "   "})
        self.assertIn("问题", out)

    def test_one_model_errors_others_still_used(self):
        # 三家里「bad」限流抛错 → 不连累整场；good1/good2 照常作答、研讨并综合。
        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "综合：两家一致，见各家原答。"
            if provider["model"] == "bad":
                raise RuntimeError("429 限流")
            return f"{provider['model']} 的回答"

        digest._complete = fake
        tools.set_chat_providers(_providers("good1", "bad", "good2"))
        out = tools.tool_consult_models({"question": "q"})
        self.assertIsInstance(out, str)
        self.assertIn("good1", out)
        self.assertIn("good2", out)
        self.assertIn("综合", out, "有 ≥2 家答上就应给出综合，个别模型失败不影响")

    def test_all_fail_no_fabrication(self):
        def boom(*a, **k):
            raise RuntimeError("all down")

        digest._complete = boom
        tools.set_chat_providers(_providers("a", "b"))
        out = tools.tool_consult_models({"question": "q"})
        self.assertIn("都没答上来", out)
        self.assertNotIn("【共识】", out, "全部失败时绝不编造综合")

    def test_only_one_answers_reports_honestly(self):
        # 两家里只有一家答上 → 不进研讨、不硬凑综合，如实说「只有 X 答上来了」并给它的原答。
        def fake(provider, system, user, timeout=150):
            if provider["model"] == "up":
                return "up 的回答"
            raise RuntimeError("down")

        digest._complete = fake
        tools.set_chat_providers(_providers("up", "down"))
        out = tools.tool_consult_models({"question": "q"})
        self.assertIn("只有", out)
        self.assertIn("up 的回答", out)

    def test_timed_out_model_disclosed_in_receipt(self):
        # 需求九：某模型超时掉队，不能像以前那样在回执里被悄悄抹掉——要如实、分类地告诉用户它没参与、为什么。
        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            if provider["model"] == "slow":
                raise TimeoutError("request timed out")
            return f"{provider['model']} 的回答"

        digest._complete = fake
        tools.set_chat_providers(_providers("g1", "slow", "g2"))
        out = tools.tool_consult_models({"question": "q"})
        self.assertIn("未能参与", out, "掉队的模型要如实披露，不能悄悄抹掉（需求九）")
        self.assertIn("slow", out, "要点名是哪个模型没参与")
        self.assertIn("请求超时", out, "异常要分类成干净原因，不暴露杂乱堆栈")
        self.assertIn("g1", out)
        self.assertIn("g2", out)
        self.assertIn("综合", out, "掉队一个不影响其余两家继续会诊")

    def test_rate_limited_model_disclosed(self):
        # 429/限流/额度类异常单独归成「额度或限流」，比笼统的「调用失败」更可操作（该充值还是稍后再试）。
        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            if provider["model"] == "poor":
                raise RuntimeError("429 Too Many Requests")
            return f"{provider['model']} 的回答"

        digest._complete = fake
        tools.set_chat_providers(_providers("g1", "poor", "g2"))
        out = tools.tool_consult_models({"question": "q"})
        self.assertIn("poor", out)
        self.assertIn("额度或限流", out, "429/限流应归为『额度或限流』类")

    def test_empty_answer_model_disclosed_as_no_valid_answer(self):
        # 空结果（模型没抛错但返回空白）也是「没能参与」的一种，要如实归类披露（§四点四·对空结果分类记录）。
        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            if provider["model"] == "mute":
                return "   "  # 没抛错，但空白 → 视为没给出有效回答
            return f"{provider['model']} 的回答"

        digest._complete = fake
        tools.set_chat_providers(_providers("g1", "mute", "g2"))
        out = tools.tool_consult_models({"question": "q"})
        self.assertIn("未能参与", out)
        self.assertIn("mute", out)
        self.assertIn("未给出有效回答", out, "空结果应归为『未给出有效回答』，与超时/网络区分开")

    def test_all_participate_no_missed_note(self):
        # 全部模型都答上了 → 回执里绝不该出现「未能参与」字样（别无中生有）。
        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            return f"{provider['model']} 的回答"

        digest._complete = fake
        tools.set_chat_providers(_providers("a", "b", "c"))
        out = tools.tool_consult_models({"question": "q"})
        self.assertNotIn("未能参与", out, "全员参与就不该报『未能参与』")

    def test_all_fail_lists_classified_reasons(self):
        # 全部掉队 → 除「都没答上来」外，如实分类列出各自原因（一个超时、一个网络），便于判断该重试还是换配置。
        def fake(provider, system, user, timeout=150):
            if provider["model"] == "slow":
                raise TimeoutError("timed out")
            raise ConnectionError("connection refused")

        digest._complete = fake
        tools.set_chat_providers(_providers("slow", "neterr"))
        out = tools.tool_consult_models({"question": "q"})
        self.assertIn("都没答上来", out)
        self.assertIn("请求超时", out, "超时的那家应如实标注超时")
        self.assertIn("网络异常", out, "网络失败的那家应如实标注网络异常")
        self.assertNotIn("【共识】", out, "全失败绝不编造综合")

    def test_only_one_answers_discloses_missed_reason(self):
        # 只有一家答上时，也要如实说另一家为什么没上（超时），而不是笼统一句「其余没响应」。
        def fake(provider, system, user, timeout=150):
            if provider["model"] == "up":
                return "up 的回答"
            raise TimeoutError("timed out")

        digest._complete = fake
        tools.set_chat_providers(_providers("up", "down"))
        out = tools.tool_consult_models({"question": "q"})
        self.assertIn("只有", out)
        self.assertIn("up 的回答", out)
        self.assertIn("down", out, "另一家没上也要点名")
        self.assertIn("请求超时", out, "并给出分类原因")

    def test_registry_wired(self):
        spec = tools.TOOLS["consult_models"]
        self.assertIs(spec["execute"], tools.tool_consult_models)
        self.assertFalse(spec.get("side_effect", False), "纯咨询工具无副作用")
        self.assertFalse(spec["terminal"])
        self.assertEqual(spec.get("danger"), "low")
        self.assertIsNone(spec.get("gated"), "会诊无需高危授权，属常规工具（应始终暴露）")
        props = spec["parameters"]["properties"]
        self.assertIn("question", props)
        self.assertIn("question", spec["parameters"]["required"])
        self.assertIn("rounds", props, "应暴露可选的研讨轮数参数 rounds")
        self.assertNotIn("rounds", spec["parameters"]["required"], "rounds 是可选的，缺省即默认轮数")

    def test_caps_at_moa_max_models(self):
        # 配了远超上限的模型数 → 只会诊前 MOA_MAX_MODELS 家；含研讨轮的总调用数也有界。
        non_synth = []

        def fake(provider, system, user, timeout=150):
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            non_synth.append(provider["model"])
            return f"{provider['model']} ok"

        digest._complete = fake
        tools.set_chat_providers(_providers(*[f"m{i}" for i in range(10)]))
        tools.tool_consult_models({"question": "q"})
        self.assertLessEqual(len(set(non_synth)), tools.MOA_MAX_MODELS, "参与的不同模型数绝不超过 MOA_MAX_MODELS")
        self.assertLessEqual(
            len(non_synth), tools.MOA_MAX_MODELS * (1 + tools.MOA_MAX_ROUNDS),
            "作答+研讨的总调用数应有界（模型数上限 × (1+轮数上限)）",
        )


class TestMoaConcurrency(_Base):
    """用户 2026-07-04：多模型会诊，用户勾选的**所有**模型必须**同时并发**发出，绝不能一个一个来（那样太慢）。
    用 threading.Barrier(n) 死证「真·同时在飞」：n 个参考调用必须**同时到齐**才放行——倘若是串行执行，
    第一个调用会一直卡在 barrier 上（第二个根本没机会开始）→ 超时 → BrokenBarrierError → 那几家全算失败，
    于是「n 家全答上 / passed==n」这个断言只有在它们**真并发**时才成立。比"睡一会数峰值"更硬：串行必然当场失败。"""

    def _run_with_barrier(self, n, deep_iters):
        import threading
        providers = _providers(*[f"m{i + 1}" for i in range(n)])
        barrier = threading.Barrier(n, timeout=10)  # n 家参考调用必须同时到齐，否则超时判失败
        passed = {"count": 0}
        lock = threading.Lock()

        def fake(provider, system, user, timeout=150):
            # 只有"参考阶段独立作答 / 循环深度思考首答"才卡 barrier（这正是"把问题同时发给各模型"那一波）
            if system in (tools.MOA_ANSWER_SYS, tools.DEEP_THINK_ANSWER_SYS):
                barrier.wait()  # 串行会永远卡死在这里→超时抛错→该家掉队→断言必红
                with lock:
                    passed["count"] += 1
                return f"{provider['model']}-答"
            if system == tools.DEEP_THINK_REFINE_SYS:
                return "无需修改"  # 深思第二轮立刻收敛，别拖长
            if system == tools.MOA_DELIBERATE_SYS:
                return f"{provider['model']}-研讨"
            if system == tools.MOA_SYNTH_SYS:
                return "综合。"
            return "x"

        digest._complete = fake
        result = tools._moa_consult(providers, "q", 0, deep_iters=deep_iters)  # rounds=0：只验参考波的并发
        return result, passed["count"], n

    def test_reference_phase_fires_all_models_concurrently(self):
        result, passed, n = self._run_with_barrier(5, 1)
        self.assertEqual(passed, n, "5 个模型的参考调用必须同时在飞（barrier 全到齐才放行）——否则就是串行、必然卡超时")
        self.assertEqual(len(result["labels_ok"]), n, "并发放行后 5 家都应答上、无一掉队")

    def test_many_models_still_concurrent_no_batching(self):
        # 去掉 4 家上限后，勾很多个也必须"全部一次性并发"，绝不排队分批（max_workers=模型数）。
        result, passed, n = self._run_with_barrier(8, 1)
        self.assertEqual(passed, n, "勾 8 个也必须 8 家同时并发，绝不封顶/排队分批")
        self.assertEqual(len(result["labels_ok"]), n)

    def test_deep_stacked_reference_still_concurrent(self):
        # 会诊 + 循环深度思考叠加时，各模型的"深度思考首答"也必须同时并发（每家内部再各自迭代，家与家之间并行）。
        result, passed, n = self._run_with_barrier(5, tools.DEEP_ITERS_IN_MOA)
        self.assertEqual(passed, n, "会诊叠加循环深度思考时，各模型的深度思考首答也必须同时并发")
        self.assertEqual(len(result["labels_ok"]), n)


class TestMoaHelpers(unittest.TestCase):
    def test_moa_clamp_rounds(self):
        self.assertEqual(tools._moa_clamp_rounds(None), tools.MOA_DEFAULT_ROUNDS)
        self.assertEqual(tools._moa_clamp_rounds(""), tools.MOA_DEFAULT_ROUNDS)
        self.assertEqual(tools._moa_clamp_rounds("abc"), tools.MOA_DEFAULT_ROUNDS)
        self.assertEqual(tools._moa_clamp_rounds(-5), 0)
        self.assertEqual(tools._moa_clamp_rounds(99), tools.MOA_MAX_ROUNDS)
        self.assertEqual(tools._moa_clamp_rounds(0), 0)
        self.assertEqual(tools._moa_clamp_rounds(1), 1)
        self.assertEqual(tools._moa_clamp_rounds("2"), 2)

    def test_moa_peer_panel_anonymizes_excludes_self_skips_empty(self):
        answers = ["A的答", "B的答", "", "D的答"]
        live = [0, 1, 2, 3]
        panel = tools._moa_peer_panel(answers, live, 1)  # 自己是 index1（B）
        self.assertNotIn("B的答", panel, "同行面板应排除自己")
        self.assertIn("A的答", panel)
        self.assertIn("D的答", panel)
        self.assertIn("专家一", panel)
        self.assertIn("专家二", panel)  # A、D 两位（跳过空的 index2）
        self.assertNotIn("专家三", panel, "空回答的同行不占编号")
        self.assertEqual(tools._moa_peer_panel(["x"], [0], 0), "", "没有同行时返回空串")

    def test_cn_num(self):
        self.assertEqual(tools._cn_num(1), "一")
        self.assertEqual(tools._cn_num(4), "四")
        self.assertEqual(tools._cn_num(11), "11")  # 超出十退成阿拉伯数字

    def test_moa_clip(self):
        # 长度控制（需求八）：预算<=0 或未超长都不裁；超长则保留前 N 字 + 如实标注节选与原文字数；空串安全。
        self.assertEqual(tools._moa_clip("abc", 0), "abc", "预算<=0 不裁")
        self.assertEqual(tools._moa_clip("abc", -1), "abc", "负预算不裁")
        self.assertEqual(tools._moa_clip("abc", 10), "abc", "未超长不裁")
        long = "x" * 100
        clipped = tools._moa_clip(long, 20)
        self.assertTrue(clipped.startswith("x" * 20), "应保留前 budget 个字")
        self.assertIn("节选", clipped, "裁剪后应如实标注是节选")
        self.assertIn("100", clipped, "应如实标注原文约多少字")
        self.assertLess(len(clipped.replace("……（此处节选，原文约 100 字）", "")), 100, "正文确实被截短")
        self.assertEqual(tools._moa_clip("", 5), "", "空串安全返回空串")
        self.assertEqual(tools._moa_clip(None, 5), "", "None 安全返回空串")

    def test_moa_same_gist(self):
        # 只做"有没有变"的粗判：去掉所有空白后相等即视为没实质改动（离线·确定性）。
        self.assertTrue(tools._moa_same_gist("先做\n小步  验证", "先做小步验证"), "只差空白应视为没变")
        self.assertTrue(tools._moa_same_gist("", ""))
        self.assertTrue(tools._moa_same_gist(None, ""), "None 当空串")
        self.assertFalse(tools._moa_same_gist("先小步验证", "先大规模推广"), "内容不同即视为改了口径")

    def test_moa_evolution_note(self):
        # 研讨前初判：首答空 / 没实质变化 → 空串（不添噪）；改了口径 → 附上被裁的研讨前初判。
        self.assertEqual(tools._moa_evolution_note("", "final", 100), "", "首答为空 → 不附")
        self.assertEqual(tools._moa_evolution_note("  同样内容 ", "同样内容", 100), "", "没实质变化 → 不附")
        note = tools._moa_evolution_note("我提了独特风险X", "已改口", 100)
        self.assertIn("研讨前的独立初判", note, "改了口径应附研讨前初判")
        self.assertIn("独特风险X", note, "初判原意应带出")
        # 首答超长 → 附的初判也有界（需求八），尾部被裁掉。
        longfirst = "废" * 500 + "尾巴Z"
        note2 = tools._moa_evolution_note(longfirst, "已改口", 50)
        self.assertIn("研讨前的独立初判", note2)
        self.assertIn("节选", note2, "超长初判应被裁并标注节选")
        self.assertNotIn("尾巴Z", note2, "超长初判的尾部应被截断")

    def test_moa_fail_reason(self):
        # 把参考阶段的异常归成干净的四类，绝不暴露原始堆栈；看不准就老实归「调用失败」。
        self.assertEqual(tools._moa_fail_reason(TimeoutError("request timed out")), "请求超时")
        self.assertEqual(tools._moa_fail_reason(RuntimeError("Read timeout after 30s")), "请求超时")
        self.assertEqual(tools._moa_fail_reason(RuntimeError("429 Too Many Requests")), "额度或限流")
        self.assertEqual(tools._moa_fail_reason(RuntimeError("insufficient quota")), "额度或限流")
        self.assertEqual(tools._moa_fail_reason(ConnectionError("connection refused")), "网络异常")
        self.assertEqual(tools._moa_fail_reason(RuntimeError("SSL handshake failed")), "网络异常")
        self.assertEqual(tools._moa_fail_reason(ValueError("something odd")), "调用失败")

    def test_moa_missed_note(self):
        # 掉队模型如实、分类列出；全参与→空串；有异常按异常分类，没异常（空结果）→未给出有效回答；参与了的不该上榜。
        labels = ["甲", "乙", "丙"]
        self.assertEqual(tools._moa_missed_note(3, [0, 1, 2], {}, labels), "", "全部参与 → 不报未能参与")
        note = tools._moa_missed_note(3, [0], {2: TimeoutError("timed out")}, labels)
        self.assertIn("未能参与", note)
        self.assertIn("乙（未给出有效回答）", note, "没异常的空结果归为『未给出有效回答』")
        self.assertIn("丙（请求超时）", note, "有异常的按异常分类")
        self.assertNotIn("甲", note, "参与了的模型不该出现在未参与名单")


class TestVerifyTruthMethodInMoaAndDeep(unittest.TestCase):
    """门禁·用户 2026-07-05：「验证真实性的方法」不止普通回答要有——**多模型会诊的汇总**、**循环深度思考**
    这两个功能的最终产出里也必须遵循。三段系统提示（会诊汇总 / 深思首答 / 深思修订）都得把这条焊进去，
    且必须是**同一条**（单一真源 prompt.VERIFY_TRUTH_CLAUSE，改一处全链一致），绝不各写一份、日久走样。
    这张门禁离线、确定：只读常量本身，不调模型。"""

    def test_synth_prompt_carries_verify_clause(self):
        # 会诊汇总（MOA_SYNTH_SYS）产出的就是用户最终看到的「共识/分歧/综合建议」——必须在其后附上验证真实性的方法。
        self.assertIn(tools.VERIFY_TRUTH_CLAUSE, tools.MOA_SYNTH_SYS, "会诊汇总提示必须内嵌『验证真实性的方法』单一真源")
        self.assertIn("验证真实性的方法", tools.MOA_SYNTH_SYS)

    def test_deep_answer_prompt_carries_verify_clause(self):
        # 循环深度思考·首答（DEEP_THINK_ANSWER_SYS）——同样把验证方法焊进最终回答。
        self.assertIn(tools.VERIFY_TRUTH_CLAUSE, tools.DEEP_THINK_ANSWER_SYS, "深度思考首答提示必须内嵌『验证真实性的方法』")

    def test_deep_refine_prompt_keeps_verify_and_escape(self):
        # 循环深度思考·修订（DEEP_THINK_REFINE_SYS）：修订版完整回答要保留验证方法；但绝不能破坏「无需修改」这条收敛出口。
        self.assertIn("验证真实性的方法", tools.DEEP_THINK_REFINE_SYS, "深度思考修订版必须提醒保留『验证真实性的方法』")
        self.assertIn("无需修改", tools.DEEP_THINK_REFINE_SYS, "『无需修改』收敛出口绝不能被这条改动破坏（否则深思永不收敛）")

    def test_verify_clause_is_single_source_from_prompt(self):
        # 单一真源：tools 里用的就是 prompt.py 那一条，绝不是另抄一份（防日久两处走样）。
        from owlagent_engine import prompt
        self.assertEqual(tools.VERIFY_TRUTH_CLAUSE, prompt.VERIFY_TRUTH_CLAUSE, "会诊/深思用的验证方法必须与统一应答协议同源同字")
        self.assertIn("看起来正确", tools.VERIFY_TRUTH_CLAUSE, "核心是点破 AI 会产出『看起来正确、实则错误』的输出")


if __name__ == "__main__":
    unittest.main()
