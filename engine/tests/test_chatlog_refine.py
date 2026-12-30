# -*- coding: utf-8 -*-
"""聊天记录·成品精炼（chatlog_refine）回归测试——把这几条「铁律」永久钉死。

纯 stdlib unittest（引擎 zero-dep），用记录式假补全离线跑，不连真模型。
跑法（在 engine/ 目录下）：
    python -m unittest tests.test_chatlog_refine -v
    或直接：python tests/test_chatlog_refine.py

钉住的铁律（改 chatlog_refine.py 时这些必须仍绿）：
  · 没内容 / 全炼不出 → 返回 []（上层回退「原始档案」，绝不假装成品、绝不丢内容）
  · target_words＝成品总篇幅软目标，按会话消息量加权分到速览＋每一节（不是只改速览）
  · 长会话：map 抽取阶段不限字、只在成稿(reduce)处约束篇幅
  · 全局速览：会话多到要点超长时靠 map-reduce 活下来，绝不静默消失
  · 提示词硬禁用户点名的废话套话与「版本分析」
"""
import io
import os
import sys
import threading
import unittest
import zipfile

# 让本测试无论怎么调起都能 import 到引擎包（把 engine/ 放进 sys.path）。
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from chatlog_organizer.models import Message, Conversation  # noqa: E402
from chatlog_organizer import chatlog_refine as R  # noqa: E402


def mk_conv(cid, name, n, body="内容", base_ts=1_700_000_000):
    """造一个有 n 条消息的会话。"""
    msgs = [
        Message("wechat", cid, name, f"u{i % 2}", f"发言人{i % 2}", base_ts + i * 60, f"{body}#{i}")
        for i in range(n)
    ]
    return Conversation(cid, name, msgs)


class RecLLM:
    """记录式假补全：记下每次 (system, user)，按 system 类别回不同内容；线程安全（会话级并发要用）。"""

    def __init__(self, conv_reply="本会话要点：要点内容。", fail=False):
        self.calls = []
        self.lock = threading.Lock()
        self.conv_reply = conv_reply
        self.fail = fail

    def __call__(self, system, user):
        with self.lock:
            self.calls.append((system, user))
        if self.fail:
            return ""
        k = self.kind(system)
        if k == "global_map":
            return "阶段要点：概述。"
        if k == "global":
            return "全局速览：合成完毕。"
        if k == "conv_map":
            return "要点。"
        if k == "conv_reduce":
            return "合并后要点。"
        return self.conv_reply  # conv_single

    @staticmethod
    def kind(system):
        if system == R._GLOBAL_SYS:
            return "global"
        if system == R._GLOBAL_MAP_SYS:
            return "global_map"
        if system.startswith("下面是一段较长"):
            return "conv_map"
        if system.startswith("下面是同一个聊天对象"):
            return "conv_reduce"
        if system.startswith("你在帮用户"):
            return "conv_single"
        return "other"

    def of(self, k):
        return [(s, u) for (s, u) in self.calls if self.kind(s) == k]


class TestFallbacks(unittest.TestCase):
    def test_empty_convs_returns_empty(self):
        empties = [Conversation("c1", "空", []), Conversation("c2", "空2", [])]
        self.assertEqual(R.refine_conversations(empties, complete_fn=RecLLM()), [])

    def test_all_refine_fail_returns_empty(self):
        # 模型整段失败（处处回空）→ []（绝不假装成品）
        convs = [mk_conv("c1", "张三", 3)]
        self.assertEqual(R.refine_conversations(convs, complete_fn=RecLLM(fail=True)), [])

    def test_produces_docx_with_title(self):
        convs = [mk_conv("c1", "张三", 3), mk_conv("c2", "群1", 4)]
        files = R.refine_conversations(convs, complete_fn=RecLLM(), base_title="测试成品")
        self.assertEqual(len(files), 1)
        name, data = files[0]
        self.assertEqual(name, "测试成品.docx")
        self.assertGreater(len(data), 500)
        self.assertEqual(data[:2], b"PK")  # docx 即 zip（OOXML），必以 PK 开头

    def test_raw_excerpt_truncates(self):
        big = mk_conv("c", "长", 500, body="一二三四五六七八九十")
        ex = R._raw_excerpt(big, limit=300)
        self.assertLessEqual(len(ex), 300 + 60)  # 截断到 limit + 一句标注
        self.assertIn("原文较长", ex)


class TestBudgetAllocation(unittest.TestCase):
    def test_none_target_all_none(self):
        convs = [mk_conv("a", "A", 3), mk_conv("b", "B", 9)]
        ov, per = R._alloc_budgets(convs, None)
        self.assertIsNone(ov)
        self.assertEqual(per, [None, None])

    def test_weighted_by_message_count(self):
        convs = [mk_conv("a", "A", 3), mk_conv("b", "B", 30)]
        ov, per = R._alloc_budgets(convs, 8000)
        self.assertEqual(ov, max(150, int(8000 * 0.15)))  # 速览占 ~15%
        self.assertGreater(per[1], per[0])                 # 大会话分到更多字
        self.assertGreater(per[1], per[0] * 5)             # 30:3 加权显著
        self.assertLessEqual(ov + sum(per), 8000)          # 不超目标

    def test_min_floor_protects_tiny_sections(self):
        convs = [mk_conv(f"c{i}", f"C{i}", 1) for i in range(100)]  # 100 个迷你会话
        ov, per = R._alloc_budgets(convs, 1000)
        self.assertTrue(all(p >= 40 for p in per))  # 每节至少 40 字、免被压成一行

    def test_budget_hint_text(self):
        self.assertEqual(R._budget_hint(None), "")
        self.assertEqual(R._budget_hint(0), "")
        self.assertIn("300", R._budget_hint(300))
        self.assertIn("注水", R._budget_hint(300))  # 防注水叮嘱必须在


class TestBudgetReachesPrompts(unittest.TestCase):
    def test_target_words_hits_every_section(self):
        small = mk_conv("s", "小张", 3, "小")
        big = mk_conv("b", "大群", 30, "大")
        llm = RecLLM()
        R.refine_conversations([small, big], complete_fn=llm, target_words=8000)
        singles = llm.of("conv_single")
        self.assertEqual(len(singles), 2)
        for s, _u in singles:
            self.assertIn("字上下", s)  # 每节系统提示都带篇幅预算
        gs = llm.of("global")
        self.assertEqual(len(gs), 1)
        self.assertIn("字上下", gs[0][1])  # 速览预算进最终合成的 user

    def test_no_target_no_hint_anywhere(self):
        convs = [mk_conv("s", "小张", 3), mk_conv("b", "大群", 5)]
        llm = RecLLM()
        R.refine_conversations(convs, complete_fn=llm, target_words=None)
        for s, u in llm.calls:
            self.assertNotIn("字上下", s)
            self.assertNotIn("字上下", u)


class TestLongConversation(unittest.TestCase):
    def test_long_conv_map_unconstrained_reduce_constrained(self):
        body = "这是一句用于撑长会话的内容反复出现以超过单块上限。" * 6
        huge = mk_conv("h", "长聊", 80, body)
        llm = RecLLM()
        R.refine_conversations([huge], complete_fn=llm, target_words=5000)
        self.assertGreaterEqual(len(llm.of("conv_map")), 2)  # 触发分块抽取
        self.assertEqual(len(llm.of("conv_reduce")), 1)       # 一次合并成稿
        for s, _u in llm.of("conv_map"):
            self.assertNotIn("字上下", s)  # 抽取阶段不限字（要抽全）
        self.assertIn("字上下", llm.of("conv_reduce")[0][0])  # 成稿阶段才约束篇幅


class TestGlobalOverviewScaling(unittest.TestCase):
    def test_empty_digests(self):
        self.assertEqual(R._global_overview([], RecLLM(), None), "")

    def test_small_single_synthesis(self):
        digests = ["【A】\n要点", "【B】\n要点"]
        llm = RecLLM()
        ov = R._global_overview(digests, llm, ov_budget=1200)
        self.assertTrue(ov)
        self.assertEqual(len(llm.of("global_map")), 0)  # 不必分批缩
        self.assertEqual(len(llm.of("global")), 1)
        self.assertIn("1200", llm.of("global")[0][1])

    def test_large_map_reduce_survives(self):
        long = "甲乙丙丁戊己庚辛壬癸" * 40  # 400 字
        digests = [f"【对象{i}】\n要点：" + long for i in range(40)]  # 拼起来 > GLOBAL_CHUNK_CHARS
        llm = RecLLM()
        ov = R._global_overview(digests, llm, ov_budget=2000)
        self.assertTrue(ov)  # 关键铁律：规模化时速览必须仍非空、不静默消失
        self.assertGreaterEqual(len(llm.of("global_map")), 1)  # 分批缩
        self.assertEqual(len(llm.of("global")), 1)             # 一次最终合成
        for _s, u in llm.of("global_map"):
            self.assertNotIn("字上下", u)  # 分批缩阶段不带速览预算
        self.assertIn("2000", llm.of("global")[0][1])


class TestPromptDiscipline(unittest.TestCase):
    """钉死用户的硬规矩：提示词必须明令禁掉废话套话与『版本分析』。"""

    def test_conv_prompt_bans_filler(self):
        for phrase in ["根据资料显示", "综上所述", "统一口径", "版本分析"]:
            self.assertIn(phrase, R._CONV_SYS)

    def test_global_prompt_bans_version_analysis(self):
        self.assertIn("版本分析", R._GLOBAL_SYS)


class TestProductForm(unittest.TestCase):
    """钉死用户定调的成品形态③：一篇 Word 里必含『自动目录 + 全局要点速览 + 各会话分节』。

    只验 test_produces_docx_with_title 那种「是不是合法 docx」是不够的——若有人重构时把速览或
    目录弄丢了，那种测试照样绿。这里拆开 docx 直接看 document.xml，把这三件套焊死。"""

    @staticmethod
    def _docx_xml(data: bytes) -> str:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            return z.read("word/document.xml").decode("utf-8")

    def test_product_has_toc_overview_and_sections(self):
        a = mk_conv("a", "客户甲", 3, "甲")
        b = mk_conv("b", "项目群乙", 4, "乙")
        files = R.refine_conversations([a, b], complete_fn=RecLLM(), base_title="成品形态测试")
        self.assertEqual(len(files), 1)
        xml = self._docx_xml(files[0][1])
        self.assertIn("TOC", xml)            # 自动目录：Word TOC 域必须在
        self.assertIn("全局要点速览", xml)    # 开篇全局速览那一节必须在
        self.assertIn("客户甲", xml)          # 每个会话各自成节（小标题进目录）
        self.assertIn("项目群乙", xml)


if __name__ == "__main__":
    unittest.main(verbosity=2)
