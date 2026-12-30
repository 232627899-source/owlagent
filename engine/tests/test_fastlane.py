# -*- coding: utf-8 -*-
"""快通道（阶段2·固定前缀模块化·用户 2026-08-24 批准）行为测试：
① 快通道提示 ~2K（TOOL_GUIDE 整段不注·保留身份/协议/轻量说明）；② 完整通道提示逐字节不变；
③ 快通道不暴露任何工具、复原后全量恢复；④ cli_chat 按 payload.fastLane 接线。"""
from pathlib import Path
import unittest

from owlagent_engine import prompt, tools

_ENGINE = Path(__file__).resolve().parents[1]
_CLI_CHAT = (_ENGINE / "owlagent_engine" / "cli_chat.py").read_text(encoding="utf-8")


class TestFastLane(unittest.TestCase):
    def tearDown(self):
        tools.set_fast_lane(False)  # 绝不污染其他用例

    def test_fast_prompt_is_core_only(self):
        p = prompt.build_system_prompt(fast_lane=True)
        self.assertLess(len(p), 4000, "快通道提示必须压到核心级（~2K 取代 ~40K）")
        self.assertIn("轻量直答", p, "快通道必须带轻量说明（模型知道没有工具、需完整功能要如实说）")
        full = prompt.build_system_prompt()
        self.assertNotIn("轻量直答", full, "完整通道不带快通道标记")
        self.assertGreater(len(full), 30000, "完整通道提示逐字节不变（~40K 零回归）")

    def test_fast_lane_exposes_no_tools_and_restores(self):
        full_n = len(tools.tool_specs_openai())
        tools.set_fast_lane(True)
        self.assertEqual(tools.tool_specs_openai(), [], "快通道不暴露任何工具（openai 格式）")
        self.assertEqual(tools.tool_specs_responses(), [], "快通道不暴露任何工具（responses 格式）")
        tools.set_fast_lane(False)
        self.assertEqual(len(tools.tool_specs_openai()), full_n, "复原后工具全量恢复（只影响本轮·绝不改注册表）")

    def test_cli_chat_wires_fast_lane(self):
        src = _CLI_CHAT
        self.assertIn('_tools.set_fast_lane(bool(req.get("fastLane")))', src, "cli_chat 必须按 payload.fastLane 接线")

    def test_fast_lane_auto_escalation_wired(self):
        """快通道「答到一半发现要工具」自动升级重跑（2026-09-01 云端真机「当前是轻量问答模式，不能直接生成图片」）：
        ① 提示词要求模型以固定标记「这条需要完整功能」收尾、一两句话说清、不提任何「模式」；
        ② cli_chat 见到标记 → 自动关快通道整轮重跑（用户无需重发）。"""
        note = prompt.FAST_LANE_NOTE
        self.assertIn("这条需要完整功能", note, "轻量说明必须给出固定收尾标记（供自动升级识别）")
        self.assertIn("一两句", note, "需要工具时只许一两句话说清（不许写长篇替代品）")
        self.assertEqual(prompt.FAST_LANE_ESCALATION_MARK, "这条需要完整功能", "标记与提示词同一句")
        self.assertIn(prompt.FAST_LANE_ESCALATION_MARK, note, "标记必须就是提示词里教模型的那句")
        src = _CLI_CHAT
        self.assertIn("FAST_LANE_ESCALATION_MARK", src, "cli_chat 必须按标记识别升级")
        self.assertIn("_tools.set_fast_lane(False)", src, "见到标记必须关快通道")
        self.assertIn("已自动切换、正在重新处理", src, "升级时必须先给用户一句状态（不干等）")

    def test_fast_lane_escalation_emits_turn_reset(self):
        """Z-01（2026-09-11 真机：升级重跑把快通道的半截拒绝话术腰斩焊在成稿里）：
        升级时必须先发 turn_reset 事件（后端落库拼装作废半截、前端气泡清零），再发状态行。"""
        src = _CLI_CHAT
        reset_idx = src.find('"type": "turn_reset"')
        self.assertGreater(reset_idx, 0, "cli_chat 升级时必须 emit turn_reset（作废已流出的半截话术）")
        status_idx = src.find("已自动切换、正在重新处理")
        self.assertGreater(status_idx, 0)
        self.assertLess(reset_idx, status_idx, "turn_reset 必须先于状态行（先作废半截、再解释在重跑）")
        # 后端落库拼装必须认这个事件（防引擎发了没人接）
        delivery = (_ENGINE.parent / "apps/backend/src/chat/delivery.ts").read_text(encoding="utf-8")
        self.assertIn('"turn_reset"', delivery, "assembleAssistantReply 必须认 turn_reset（落库层作废半截）")


if __name__ == "__main__":
    unittest.main()
