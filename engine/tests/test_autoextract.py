# -*- coding: utf-8 -*-
"""门禁：记忆三b·会话后台自动提取——引擎侧纯提取原语 autoextract。

需求/开发文档第三章「记忆·自动提取」：对话里模型没顺手 remember、却值得长期记住的稳定事实/偏好，
由后台异步回顾近段对话、用轻量模型抽成候选，交回后端过 filterUncovered 去重后再 add。

这张门禁离线、确定、零副作用（模型补全经回调注入，不连网、不起子进程），钉死三条命门：
  ① **候选形状与 tools.memory_event 逐字节对齐**——这是隐蔽契约：后端把候选直接喂 memory.add，
     哪天有人把 autoextract 的 kind/text/important/category/rationale/appliesWhen 改叫别的、或漏了截断，
     自动记忆就会与手动 remember 记出两种脏形状，后端消费方集体读错。故用「同一内容跑 memory_event 与
     _normalize_candidate 结果必须相等」当锚点，一次焊死两处。
  ② **只抽稳定、绝不编造**：解析不出/非数组/模型没返回 → []（绝不塞脏数据、绝不抛、绝不连累对话）。
  ③ **有界**：text≤300、rationale/appliesWhen≤200、批内去重、限量、回顾字数有上限。
"""
import unittest

from owlagent_engine import autoextract
from owlagent_engine import tools


class TestParseCandidates(unittest.TestCase):
    def test_clean_json_array(self):
        """干净 JSON 数组 → 规整候选，字段齐、形状对。"""
        out = autoextract.parse_candidates(
            '[{"kind":"fact","text":"用户的老板姓王","important":true,"category":"project"}]'
        )
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["kind"], "fact")
        self.assertEqual(out[0]["text"], "用户的老板姓王")
        self.assertIs(out[0]["important"], True)
        self.assertEqual(out[0]["category"], "project")

    def test_strips_markdown_fences(self):
        """模型爱裹 ```json … ``` 围栏 → 照样解析出来（去栏后取最外层数组）。"""
        out = autoextract.parse_candidates(
            '```json\n[{"kind":"preference","text":"汇报要 Word 不要 PPT"}]\n```'
        )
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["kind"], "preference")

    def test_garbage_returns_empty(self):
        """不是 JSON / 坏 JSON / 空 → []（绝不编造、绝不抛）。"""
        self.assertEqual(autoextract.parse_candidates("这段对话没什么好记的"), [])
        self.assertEqual(autoextract.parse_candidates("[坏 json"), [])
        self.assertEqual(autoextract.parse_candidates(""), [])
        self.assertEqual(autoextract.parse_candidates(None), [])

    def test_object_not_array_returns_empty(self):
        """返回的是对象而非数组 → []（形状不符，绝不硬塞）。"""
        self.assertEqual(autoextract.parse_candidates('{"kind":"fact","text":"x"}'), [])

    def test_invalid_items_dropped(self):
        """数组里混着无 text / 非 dict 的脏项 → 只留合格的，脏项丢弃。"""
        out = autoextract.parse_candidates(
            '[{"kind":"fact","text":"用户主营外贸"},{"kind":"fact"},"乱字符串",{"text":"  "}]'
        )
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["text"], "用户主营外贸")

    def test_kind_normalized_to_fact(self):
        """kind 非法/缺省 → 归一到 fact（与 memory_event 同规则），只有 preference 才是 preference。"""
        out = autoextract.parse_candidates('[{"kind":"weird","text":"a"},{"text":"b"}]')
        self.assertEqual([c["kind"] for c in out], ["fact", "fact"])

    def test_category_enum_filtered(self):
        """category 只收 feedback/project/reference；越界值直接丢字段（不塞非法分类）。"""
        out = autoextract.parse_candidates('[{"kind":"fact","text":"a","category":"随便写的"}]')
        self.assertNotIn("category", out[0])

    def test_length_caps(self):
        """text≤300、rationale/appliesWhen≤200——有界，绝不把巨串塞给后端。"""
        out = autoextract.parse_candidates(
            '[{"kind":"fact","text":"'
            + "长" * 500
            + '","rationale":"'
            + "由" * 400
            + '","appliesWhen":"'
            + "时" * 400
            + '"}]'
        )
        self.assertEqual(len(out[0]["text"]), 300)
        self.assertEqual(len(out[0]["rationale"]), 200)
        self.assertEqual(len(out[0]["appliesWhen"]), 200)

    def test_applies_when_snake_alias(self):
        """模型偶尔用蛇形 applies_when（remember 工具参数名）→ 也认，归一到驼峰 appliesWhen。"""
        out = autoextract.parse_candidates('[{"kind":"fact","text":"a","applies_when":"客户要报价"}]')
        self.assertEqual(out[0]["appliesWhen"], "客户要报价")

    def test_intra_batch_dedup(self):
        """同一句（忽略空白/大小写）在一批里只留一条——批内去重（后端还会再跨库去重）。"""
        out = autoextract.parse_candidates(
            '[{"kind":"fact","text":"用户的老板姓王"},{"kind":"fact","text":"用户的老板姓王 "}]'
        )
        self.assertEqual(len(out), 1)

    def test_max_candidates_cap(self):
        """限量：一次最多 max_candidates 条，防模型一口气吐一大串把记忆冲脏。"""
        arr = ",".join('{"kind":"fact","text":"事实%d"}' % i for i in range(20))
        out = autoextract.parse_candidates("[" + arr + "]", max_candidates=8)
        self.assertEqual(len(out), 8)


class TestShapeContractWithMemoryEvent(unittest.TestCase):
    """①【最关键·隐蔽契约】autoextract 候选形状必须与 tools.memory_event 逐字节一致。

    锚点法：同一份内容，一路走 memory_event（手动 remember 的事件），一路走 _normalize_candidate
    （后台自动抽的候选），两者结果必须完全相等——这样后端把两种来源的记忆喂给 memory.add 时形状恒一致。
    """

    def test_full_shape_equals_memory_event(self):
        # remember 工具参数（model 面：applies_when 蛇形）
        remember_args = {
            "kind": "preference",
            "text": "汇报要 Word 不要 PPT",
            "important": True,
            "category": "feedback",
            "rationale": "老板不看 PPT",
            "applies_when": "日常业务汇报",
        }
        ev = tools.memory_event("remember", remember_args)
        # autoextract 候选（模型面：appliesWhen 驼峰，与我们要求模型输出的键一致）
        cand = autoextract._normalize_candidate(
            {
                "kind": "preference",
                "text": "汇报要 Word 不要 PPT",
                "important": True,
                "category": "feedback",
                "rationale": "老板不看 PPT",
                "appliesWhen": "日常业务汇报",
            }
        )
        self.assertEqual(cand, ev, "自动提取候选与手动 remember 事件形状必须逐字节一致")

    def test_minimal_shape_equals_memory_event(self):
        """最小形状（只有 kind/text/important）也要一致——可选字段缺省时两路都不带。"""
        ev = tools.memory_event("remember", {"kind": "fact", "text": "用户主营外贸"})
        cand = autoextract._normalize_candidate({"kind": "fact", "text": "用户主营外贸"})
        self.assertEqual(cand, ev)
        # 断言不带可选键（缺省即零回归）
        self.assertEqual(set(cand.keys()), {"kind", "text", "important"})


class TestBuildTranscript(unittest.TestCase):
    def test_only_user_and_assistant(self):
        """只认 user/assistant 的非空文本；system、工具事件、空串一律不进回顾。"""
        t = autoextract.build_transcript(
            [
                {"role": "system", "content": "你是助手"},
                {"role": "user", "content": "我老板姓王"},
                {"role": "assistant", "content": "记住了"},
                {"role": "user", "content": "   "},
                {"role": "tool", "content": "工具输出"},
            ]
        )
        self.assertIn("用户：我老板姓王", t)
        self.assertIn("助手：记住了", t)
        self.assertNotIn("你是助手", t)
        self.assertNotIn("工具输出", t)

    def test_order_preserved(self):
        """回顾按时间正序拼接（用户在前、助手在后）。"""
        t = autoextract.build_transcript(
            [{"role": "user", "content": "甲"}, {"role": "assistant", "content": "乙"}]
        )
        self.assertLess(t.index("甲"), t.index("乙"))

    def test_char_cap_keeps_recent(self):
        """超上限时从末尾往回保留最近的（近段优先），不至无界。"""
        msgs = [{"role": "user", "content": "第%d条内容" % i} for i in range(1000)]
        t = autoextract.build_transcript(msgs, max_chars=200)
        self.assertLessEqual(len(t), 260)  # 约束在上限附近（含最后一条整条）
        self.assertIn("第999条内容", t)  # 最近的一定在
        self.assertNotIn("第0条内容", t)  # 最早的被截掉

    def test_non_list_returns_empty(self):
        self.assertEqual(autoextract.build_transcript(None), "")
        self.assertEqual(autoextract.build_transcript("不是列表"), "")


class TestExtractCandidates(unittest.TestCase):
    def test_end_to_end_with_injected_model(self):
        """注入一个返回固定 JSON 的 complete_fn → 抽出规整候选（证明 system/user 拼装→解析整链通）。"""
        called = {}

        def fake_complete(system, user):
            called["system"] = system
            called["user"] = user
            return '[{"kind":"fact","text":"用户的公司主营跨境电商","category":"project"}]'

        out = autoextract.extract_candidates(
            [{"role": "user", "content": "我们公司主要做跨境电商"}], fake_complete
        )
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["text"], "用户的公司主营跨境电商")
        self.assertIn("跨境电商", called["user"])  # 对话确实拼进了提取提示

    def test_existing_threaded_into_prompt(self):
        """把「已经记住的」清单透进提取提示：existing 里的内容明列给模型 + 语义去重强指令在场
        （记忆页痛点·意思相同换个说法也别再抽）。缺省不传 existing 时行为不变（其它用例已守）。"""
        seen = {}

        def fake_complete(system, user):
            seen["user"] = user
            return "[]"

        autoextract.extract_candidates(
            [{"role": "user", "content": "我们公司主要做跨境电商"}],
            fake_complete,
            existing=["用户的公司主营跨境电商"],
        )
        self.assertIn("用户的公司主营跨境电商", seen["user"])  # 已记内容确实透进提示
        self.assertIn("意思相同", seen["user"])                # 语义去重强指令在场

    def test_empty_messages_skips_model(self):
        """对话为空 → 直接 []，绝不空跑模型（complete_fn 都不该被调）。"""
        hit = {"n": 0}

        def fake_complete(system, user):
            hit["n"] += 1
            return "[]"

        self.assertEqual(autoextract.extract_candidates([], fake_complete), [])
        self.assertEqual(hit["n"], 0)

    def test_model_none_returns_empty(self):
        """模型没返回（None，如无可用模型/全限流）→ []（绝不编造）。"""
        self.assertEqual(
            autoextract.extract_candidates([{"role": "user", "content": "x"}], lambda s, u: None),
            [],
        )

    def test_model_raises_returns_empty(self):
        """模型通道抛异常 → []（后台任务绝不把异常抛给对话）。"""
        def boom(system, user):
            raise RuntimeError("网络断了")

        self.assertEqual(
            autoextract.extract_candidates([{"role": "user", "content": "x"}], boom), []
        )


if __name__ == "__main__":
    unittest.main()
