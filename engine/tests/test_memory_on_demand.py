# -*- coding: utf-8 -*-
"""敏感记忆按需给（2026-09-25·自检 F-09）引擎侧门禁。

报告：一轮「系统审查」里，记忆里的银行账号、电话也被整段塞进提示。后端现在对这一轮用不着的敏感记忆先不放进记忆块，
全文随负载 memory_on_demand 带来；这里钉死：
  ① load_rules(name="记忆：敏感信息") 取回负载里那份全文（只写「敏感信息」也认）；叫不出名字时如实列出有哪些；
  ② 能取的轮次只留一句名目（写明涉及哪几类、怎么取），全文不进提示——这正是要省下、不外带的那部分；
  ③ 快通道、禁用 load_rules 或未知能力的轮次不自动暴露敏感内容。
  ④ 逐轮集中清：上一轮（可能是别的账号）的绝不被下一轮取到；负载形状不对的一律不认；cli_chat 每轮按负载重设。
"""
import argparse
import contextlib
import io
import json
import sys
import unittest

from owlagent_engine import cli, tools  # 先进 tools（避免先导子模块的循环导入）
from owlagent_engine import prompt as P

MEM = [{"name": "敏感信息", "text": "- 我的银行卡号 6222 0212 3456 7890 123\n- 张总手机 13912345678", "note": "2 条·银行卡 / 账号、电话"}]


def _run(name):
    out = tools.run_tool("load_rules", {"name": name})
    return out[0] if isinstance(out, tuple) else out


class OnDemandMemoryTest(unittest.TestCase):
    def setUp(self):
        P.set_on_demand_memory(None)

    def tearDown(self):
        P.set_on_demand_memory(None)

    def test_1_load_rules取回全文(self):
        P.set_on_demand_memory(MEM)
        self.assertIn("6222 0212 3456 7890 123", _run("记忆：敏感信息"))
        self.assertIn("13912345678", _run("记忆:敏感信息"))
        self.assertIn("13912345678", _run("敏感信息"), "只写名字也认")
        miss = _run("记忆：不存在")
        self.assertIn("没有叫", miss)
        self.assertIn("记忆：敏感信息", miss, "叫不出名字时如实列出本轮有哪些")

    def test_2_能取的轮次只留名目(self):
        P.set_on_demand_memory(MEM)
        st, vol = P.build_system_prompt_parts(memory_block="用户偏好：\n- 喜欢简洁", exposed_tools={"make_document", "load_rules"}, rule_packs=[])
        self.assertIn("另有记忆涉及2 条·银行卡 / 账号、电话", vol)
        self.assertIn("name 填「记忆：敏感信息」取全文", vol)
        self.assertNotIn("6222", st + vol, "全文不进提示（只在真用得着时取）")
        self.assertLess(vol.index("【已知的长期记忆】"), vol.index("另有记忆涉及"), "名目紧跟在记忆块后面")

    def test_3_取不了全文不能自动展开敏感信息(self):
        P.set_on_demand_memory(MEM)
        for options in (dict(fast_lane=True), dict(exposed_tools={"make_document", "web_search"}, rule_packs=[]),
                        dict(rule_packs=[]), dict(fast_lane=True, prompt_profile="adaptive"),
                        dict(fast_lane="plain"), dict(prompt_profile="adaptive", exposed_tools=set())):
            with self.subTest(**options):
                st, vol = P.build_system_prompt_parts(memory_block="只显示公开偏好", **options)
                self.assertNotIn("6222 0212 3456 7890 123", st + vol)
                self.assertNotIn("13912345678", st + vol)
                self.assertNotIn("另有记忆涉及", st + vol)
                if options.get("fast_lane") != "plain":
                    self.assertIn("只显示公开偏好", vol)
        self.assertIn("13912345678", _run("记忆：敏感信息"), "本地记录仍可供同轮获准的工具读取")

    def test_4_轮间清空_形状不对不认(self):
        P.set_on_demand_memory(MEM)
        tools.reset_round_state()
        self.assertNotIn("6222", _run("记忆：敏感信息"), "上一轮的敏感记忆绝不带进这一轮")
        P.set_on_demand_memory([None, {"name": ""}, {"name": "空的"}, {"text": "没名字"}, "字符串"])
        self.assertEqual(P._ON_DEMAND_MEMORY, {})
        _, vol = P.build_system_prompt_parts(exposed_tools={"load_rules"}, rule_packs=[])
        self.assertNotIn("另有记忆涉及", vol, "没有先不展开的记忆：一个字不加")


def _drive_chat(payload_extra):
    """真跑 cli.cmd_chat（run_agent 换假桩）：在假桩被调那一刻看 load_rules 能不能取到这一轮的敏感记忆。"""
    seen = {}

    def fake_run_agent(providers, msgs, system, memory, skills):
        seen["text"] = P.load_rule_text("记忆：敏感信息")
        return iter(())

    req = {"providers": [{"type": "openai", "baseURL": "http://127.0.0.1:1", "apiKey": "x", "model": "m"}],
           "messages": [{"role": "user", "content": "你好"}]}
    req.update(payload_extra)
    orig, old_stdin = cli.run_agent, sys.stdin
    cli.run_agent = fake_run_agent
    sys.stdin = io.StringIO(json.dumps(req))
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            cli.cmd_chat(argparse.Namespace())
    finally:
        cli.run_agent = orig
        sys.stdin = old_stdin
    return seen.get("text", "")


class OnDemandMemoryWiringTest(unittest.TestCase):
    def tearDown(self):
        P.set_on_demand_memory(None)
        tools.set_scheduling(False)
        tools.set_skill_creation(False)

    def test_对话入口每轮按负载重设(self):
        self.assertIn("13912345678", _drive_chat({"memory_on_demand": MEM}), "对话入口要把负载里那一包交给 load_rules")
        self.assertNotIn("13912345678", _drive_chat({}), "下一轮负载里没有：必须逐轮无条件重设")


if __name__ == "__main__":
    unittest.main()
