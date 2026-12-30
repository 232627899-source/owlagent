# -*- coding: utf-8 -*-
"""⭐ 插件化四件套门禁（用户 2026-08-15 目标落地）：
①propose_plans 工具：三方案+推荐 → side.plans（agent 循环转 plans 事件）；坏参如实拒绝不瞎做。
②能力自知：cli 把 payload.capabilityBrief 并进系统提示（有才并、没有零影响）。
③agent 两条协议循环都有 side.plans → plans 事件（源码闸）。
④prompt 有「复杂任务先给方案」规则（源码闸）。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402


class TestProposePlans(unittest.TestCase):
    def setUp(self):
        tools.set_unattended(False)  # 方案卡的判据依赖有人档；别让前面模块漏下的无人值守（分片并行会换邻居）把本类判错

    def test_three_plans_with_recommendation(self):
        r = tools.tool_propose_plans({
            "question": "怎么宣传新品",
            "plans": [
                {"title": "快出简版", "detail": "一页海报，10 分钟"},
                {"title": "全面完整版", "detail": "海报+推文+视频，1 小时"},
                {"title": "创意加分版", "detail": "互动活动方案，半天"},
            ],
            "recommended": 1,
        })
        self.assertIsInstance(r, dict)
        self.assertIn("side", r)
        pl = r["side"]["plans"]
        self.assertEqual(len(pl["items"]), 3)
        self.assertEqual(pl["recommended"], 1)
        self.assertEqual(pl["items"][1]["title"], "全面完整版")
        self.assertIn("推荐", r["text"])

    def test_too_few_plans_honest(self):
        r = tools.tool_propose_plans({"question": "q", "plans": [{"title": "只有一个"}]})
        self.assertIsInstance(r, str) and self.assertIn("至少要给两个", r)

    def test_bad_recommended_index_clamped(self):
        r = tools.tool_propose_plans({
            "question": "q",
            "plans": [{"title": "A"}, {"title": "B"}],
            "recommended": 9,
        })
        self.assertEqual(r["side"]["plans"]["recommended"], 0)  # 越界收回 0，绝不抛

    def test_registered_in_tool_table(self):
        spec = tools.TOOLS.get("propose_plans")
        self.assertIsNotNone(spec, "propose_plans 必须注册进工具表（模型知道的能力等于存在）")
        self.assertIn("方案", spec["description"])
        self.assertEqual(spec["danger"], "low")

    def test_schema_advertises_steps(self):
        """model-first（2026-08-17 真机教训）：execute 支持 steps 但 schema 不写=模型根本不知道有多步形态。
        谁把 steps 从 schema 里删掉，这条当场红灯。"""
        props = tools.TOOLS["propose_plans"]["parameters"]["properties"]
        self.assertIn("steps", props, "schema 必须把 steps 多步形态亮给模型")
        self.assertIn("plans", props, "单步兼容形态也要留着")
        self.assertEqual(tools.TOOLS["propose_plans"]["parameters"].get("required"), [],
                         "两种形态二选一，required 绝不能锁死其中一种")

    def test_multi_step_wizard(self):
        r = tools.tool_propose_plans({
            "steps": [
                {"question": "知识库整体结构怎么组织？", "options": [
                    {"title": "按业务线分", "detail": "销售/产品/服务各一区"},
                    {"title": "按资料类型分", "detail": "文档/话术/案例各一区"},
                ], "recommended": 0},
                {"question": "汇编成什么形式？", "options": [
                    {"title": "一份十万字 Word", "detail": "分章扩写"},
                    {"title": "先出目录再扩写", "detail": "两步走"},
                ]},
            ],
        })
        pl = r["side"]["plans"]
        self.assertEqual(len(pl["steps"]), 2, "多步形态 side.plans.steps 必须带全")
        self.assertEqual(pl["steps"][1]["question"], "汇编成什么形式？")
        # 兼容字段=首步（老前端/老链路读这三个）
        self.assertEqual(pl["question"], "知识库整体结构怎么组织？")
        self.assertEqual(len(pl["items"]), 2)
        self.assertIn("2 步", r["text"])

    def test_multi_step_bad_step_skipped(self):
        r = tools.tool_propose_plans({
            "steps": [
                {"question": "废步", "options": []},
                {"question": "好步", "options": [{"title": "甲"}, {"title": "乙"}]},
            ],
        })
        pl = r["side"]["plans"]
        self.assertEqual(len(pl["steps"]), 1, "没选项的废步丢弃，留好步")
        self.assertEqual(pl["question"], "好步")

    def test_unattended_text_fallback(self):
        """无人值守（外部通道/定时任务/RPA 回放·2026-08-17 三面共用对齐）：出不了卡片也没人等 30 秒——
        退回编号文字列表（用户回数字即选），绝不出 side.plans 死卡。"""
        tools.set_unattended(True)
        try:
            r = tools.tool_propose_plans({
                "question": "怎么宣传", "plans": [{"title": "快版", "detail": "10分钟"}, {"title": "全版", "detail": "1小时"}], "recommended": 1,
            })
            self.assertIsInstance(r, str, "无人值守必须回纯文本（不带 side.plans 卡）")
            self.assertIn("1. 快版", r) and self.assertIn("2. 全版（推荐）", r)
            self.assertIn("回复数字", r)
            # 恢复有人档：卡片照常
            tools.set_unattended(False)
            r2 = tools.tool_propose_plans({"question": "q", "plans": [{"title": "甲"}, {"title": "乙"}]})
            self.assertIsInstance(r2, dict) and self.assertIn("plans", r2["side"])
        finally:
            tools.set_unattended(False)

    def test_cli_wires_unattended(self):
        _base = Path(__file__).resolve().parent.parent / "owlagent_engine"  # 2026-08-23 cmd_chat 拆出 cli_chat.py + 2026-08-24 build_parser 拆出 cli_parser.py——合并读
        s = (
            _base.joinpath("cli.py").read_text(encoding="utf-8")
            + _base.joinpath("cli_chat.py").read_text(encoding="utf-8")
            + _base.joinpath("cli_parser.py").read_text(encoding="utf-8")
        )
        self.assertIn('_tools.set_unattended(bool(req.get("unattended"', s, "chat 必须把 unattended 接进 tools（方案卡降级闸）")
        self.assertIn("_t.set_unattended(True)", s, "RPA 回放必须按无人值守接（面板没有方案卡界面）")


class TestCapabilityBriefWiring(unittest.TestCase):
    """cli 并入 capabilityBrief + agent 三循环 plans 事件 + prompt 规则（源码闸）。"""

    def test_cli_appends_brief(self):
        _base = Path(__file__).resolve().parent.parent / "owlagent_engine"  # 2026-08-23 cmd_chat 拆出 cli_chat.py——合并读
        s = _base.joinpath("cli.py").read_text(encoding="utf-8") + _base.joinpath("cli_chat.py").read_text(encoding="utf-8")
        self.assertIn('req.get("capabilityBrief")', s, "cli 必须读 payload.capabilityBrief 并进系统提示")

    def test_agent_loops_emit_plans(self):
        src = (Path(__file__).resolve().parent.parent / "owlagent_engine" / "agent.py").read_text(encoding="utf-8")
        self.assertEqual(src.count('side.get("plans")'), 2, "两条协议循环都要有 side.plans → plans 事件")
        self.assertEqual(src.count('{"type": "plans"'), 2)
        self.assertEqual(src.count("_plans_sent = False"), 2, "两条循环都要有一次性旗标初始化")
        self.assertEqual(src.count("_plans_sent = True"), 2, "两条循环都要真的落闸（模型一轮重复调 propose_plans 不重发卡）")

    def test_prompt_has_plans_rule(self):
        src = (Path(__file__).resolve().parent.parent / "owlagent_engine" / "prompt.py").read_text(encoding="utf-8")
        self.assertIn("复杂任务先给方案", src, "系统提示必须有「复杂且需求不明确先给三方案」规则")
        self.assertIn("propose_plans", src)


if __name__ == "__main__":
    unittest.main()
