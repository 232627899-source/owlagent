# -*- coding: utf-8 -*-
"""方案卡倒计时到点、系统按推荐自动补齐的那一轮：要花钱的先问（2026-09-25·自检 F-21）。

报告：propose_plans 30 秒没选完会按推荐自动执行——推荐方案里要是有生图 / 视频 / 3D / 音乐 / 配音 / 精准线索，
用户一次都没点过就花了钱。前端自动补齐时发的那句带着固定开头「（超时未选完，系统已按推荐补齐）」，
引擎按它确定性地认出这一轮（不靠模型记得给方案打标）。钉的是：
  ① 自动补齐的一轮：计费工具不执行、回一句「先问」；试运行（dry_run）照常放行（它本来就不花钱）；
  ② 用户亲手选的（点选 / 点 ✕ 都不带那句）照常执行——绝不多拦；不花钱的工具一律不受影响；
  ③ 后端把手动选用的技能块拼在这句话前面时照样认得出；只看本轮最后一条用户话（上一轮的不串过来）；
  ④ 这一路压根没配（真调也一分钱不花、当场说「没配」）不必先问；
  ⑤ 对话入口每轮按本轮消息重设，常驻进程的轮间重置也清掉它。
"""
import argparse
import contextlib
import io
import json
import sys
import unittest

from owlagent_engine import cli, tools  # 先 tools：引擎模块互相引用，反过来先导子模块会循环导入
from owlagent_engine import mediatools as M
from owlagent_engine import roundreset

MARK = M.AUTO_PLAN_MARK
AUTO = MARK + "我的选择：①「风格」选 水彩；②「出图」选 画一张——请直接按这些执行，不要再反问。"
MINE = "我的选择：①「风格」选 水彩；②「出图」选 画一张——请直接按这些执行，不要再反问。"
IMG = {"type": "openai-compatible", "baseURL": "https://x/v1", "model": "tt-image-2.5", "providerName": "中转站"}


def _user(text):
    return [{"role": "user", "content": "画点什么吧"}, {"role": "assistant", "content": "（方案卡）"}, {"role": "user", "content": text}]


class AutoPlanPaidHoldTest(unittest.TestCase):
    def setUp(self):
        roundreset.reset_round_state()  # 清掉其他用例留下的备用模型提示，避免被本组工具桩当成真实输出
        self._img = tools._IMAGE_GEN
        self._exec = tools.TOOLS["make_image"]["execute"]
        self.calls = []
        tools.TOOLS["make_image"]["execute"] = lambda args: (self.calls.append(args), "已生成 1 张图片。")[1]
        tools._IMAGE_GEN = dict(IMG)
        tools._FAIL_STREAK.pop("make_image", None)

    def tearDown(self):
        tools._IMAGE_GEN = self._img
        tools.TOOLS["make_image"]["execute"] = self._exec
        tools._FAIL_STREAK.pop("make_image", None)
        M.set_auto_plan_turn([])

    def test_1_自动补齐的一轮_计费工具先问不执行(self):
        M.set_auto_plan_turn(_user(AUTO))
        out, side = tools.run_tool("make_image", {"prompt": "水彩猫"})
        self.assertEqual(self.calls, [], "一分钱都不许花：真执行一次都不许发生")
        self.assertTrue(side.get("refused"))
        self.assertIn("make_image", out)
        self.assertIn("要花钱", out)
        self.assertIn("确认", out)

    def test_2_试运行照常放行(self):
        M.set_auto_plan_turn(_user(AUTO))
        out, _ = tools.run_tool("make_image", {"prompt": "水彩猫", "dry_run": True})
        self.assertIn("生图模型：中转站 · tt-image-2.5", out, "试运行不花钱，自动补齐的一轮也能先核对")
        self.assertEqual(self.calls, [])

    def test_3_用户亲手选的照常执行_不花钱的工具不受影响(self):
        M.set_auto_plan_turn(_user(MINE))
        out, side = tools.run_tool("make_image", {"prompt": "水彩猫"})
        self.assertEqual(out, "已生成 1 张图片。")
        self.assertEqual(len(self.calls), 1, "亲手点选（或点 ✕）的方案绝不多拦")
        self.assertFalse(side.get("refused"))
        M.set_auto_plan_turn(_user(AUTO))
        for free in ("web_search", "make_document", "read_file", "propose_plans"):
            self.assertIsNone(M.auto_plan_hold(free), free + " 不花钱，自动补齐的一轮照常做")

    def test_4_技能块拼在前面也认得出_只看本轮最后一条(self):
        M.set_auto_plan_turn(_user("【本轮选用的技能】写作规范……\n\n" + AUTO))
        self.assertIsNotNone(M.auto_plan_hold("make_image"), "后端把手动选用的技能拼在这句前面：照样认得出")
        M.set_auto_plan_turn([{"role": "user", "content": [{"type": "text", "text": AUTO}]}])
        self.assertTrue(M._AUTO_PLAN["on"], "多段内容（文字 + 图）的写法也认得出")
        M.set_auto_plan_turn([{"role": "user", "content": AUTO}, {"role": "assistant", "content": "好的，已按推荐出图。"},
                              {"role": "user", "content": "再画一张狗"}])
        self.assertIsNone(M.auto_plan_hold("make_image"), "上一轮是自动补齐、这一轮是用户亲口说的——不串过来")

    def test_5_这一路没配就不必先问(self):
        M.set_auto_plan_turn(_user(AUTO))
        tools._IMAGE_GEN = None
        self.assertIsNone(M.auto_plan_hold("make_image"), "没配＝真调时当场说「没配」、一分钱不花")
        old = tools._BIGDATA_CTX
        try:
            tools._BIGDATA_CTX = None
            self.assertIsNone(M.auto_plan_hold("find_kp_contacts"))
            tools._BIGDATA_CTX = {"enabled": True}
            self.assertIsNotNone(M.auto_plan_hold("find_kp_contacts"), "精准线索按家计费：配好了就要先问")
        finally:
            tools._BIGDATA_CTX = old

    def test_6_常驻进程轮间重置清掉它(self):
        M.set_auto_plan_turn(_user(AUTO))
        self.assertTrue(M._AUTO_PLAN["on"])
        roundreset.reset_round_state()
        self.assertFalse(M._AUTO_PLAN["on"], "上一轮的「自动补齐」标记绝不带进下一轮")


def _drive_chat(messages):
    """真跑 cli.cmd_chat（run_agent 换假桩）：在假桩被调那一刻快照「自动补齐」标记。"""
    snap = {}

    def fake_run_agent(providers, msgs, system, memory, skills):
        snap["on"] = M._AUTO_PLAN["on"]
        return iter(())

    req = {"providers": [{"type": "openai", "baseURL": "http://127.0.0.1:1", "apiKey": "x", "model": "m"}], "messages": messages}
    orig, old_stdin = cli.run_agent, sys.stdin
    cli.run_agent = fake_run_agent
    sys.stdin = io.StringIO(json.dumps(req))
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            cli.cmd_chat(argparse.Namespace())
    finally:
        cli.run_agent = orig
        sys.stdin = old_stdin
    return snap


class AutoPlanWiringTest(unittest.TestCase):
    def tearDown(self):
        M.set_auto_plan_turn([])
        tools.set_scheduling(False)
        tools.set_skill_creation(False)

    def test_对话入口每轮按本轮消息重设(self):
        self.assertTrue(_drive_chat(_user(AUTO)).get("on"), "对话入口要把本轮消息交给它认")
        self.assertFalse(_drive_chat(_user("再画一张狗")).get("on"), "下一轮用户亲口说的：必须逐轮无条件重设")


if __name__ == "__main__":
    unittest.main()
