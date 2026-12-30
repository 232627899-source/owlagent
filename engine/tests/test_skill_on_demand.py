# -*- coding: utf-8 -*-
"""技能命中太多时先只列名字（2026-09-23·自检方案 MEM-01）引擎侧门禁。

后端把「本轮只列了名字」的技能全文随负载 skills_on_demand 带来；这里钉死：
  ① load_rules(name="技能：名字") 取回的是负载里那份全文（含专属知识库），只写名字也认；
  ② 逐轮集中清：上一轮的技能全文绝不被下一轮（可能是别的账号）取到；负载形状不对的一律不认；
  ③ 取不了全文的这一轮（快通道没工具 / load_rules 被本角色关掉 / 不知道有哪些工具）→ 全文直接附进易变段，一条不丢；
     能取的时候不附（这正是省下来的那部分）；
  ④ cli_chat 每轮按负载重设。
"""
import inspect
import unittest

from owlagent_engine import tools  # 先进 tools（避免先导子模块的循环导入）
from owlagent_engine import prompt as P

SK = [{"name": "开场问诊", "text": "- 技能「开场问诊」：先问三件事\n  ↳ 技能专属知识库：KNOW_OPENING_全文"}]


def _run(name):
    out = tools.run_tool("load_rules", {"name": name})
    return out[0] if isinstance(out, tuple) else out


class TestOnDemandSkills(unittest.TestCase):
    def setUp(self):
        P.set_on_demand_skills(None)

    def tearDown(self):
        P.set_on_demand_skills(None)

    def test_load_by_skill_name(self):
        P.set_on_demand_skills(SK)
        self.assertIn("KNOW_OPENING_全文", _run("技能：开场问诊"), "取回负载里那份全文（含专属知识库）")
        self.assertIn("KNOW_OPENING_全文", _run("技能:开场问诊"))
        self.assertIn("KNOW_OPENING_全文", _run("开场问诊"), "只写名字也认")
        miss = _run("技能：不存在")
        self.assertIn("没有叫", miss)
        self.assertIn("技能：开场问诊", miss, "叫不出名字时如实列出本轮有哪些")

    def test_round_reset_clears(self):
        P.set_on_demand_skills(SK)
        tools.reset_round_state()
        self.assertNotIn("KNOW_OPENING_全文", _run("技能：开场问诊"), "上一轮的技能全文绝不带进这一轮")

    def test_bad_shapes_ignored(self):
        P.set_on_demand_skills([None, {"name": ""}, {"name": "空的"}, {"text": "没名字"}, "字符串"])
        self.assertEqual(P._ON_DEMAND_SKILLS, {})

    def test_fallback_when_cannot_load(self):
        P.set_on_demand_skills(SK)
        _, vol = P.build_system_prompt_parts(fast_lane=True)
        self.assertIn("KNOW_OPENING_全文", vol, "快通道没有工具：全文直接附上")
        _, vol2 = P.build_system_prompt_parts(exposed_tools={"make_document", "web_search"}, rule_packs=[])
        self.assertIn("KNOW_OPENING_全文", vol2, "load_rules 被关掉：全文直接附上")
        st3, vol3 = P.build_system_prompt_parts(exposed_tools={"make_document", "load_rules"}, rule_packs=[])
        self.assertNotIn("KNOW_OPENING_全文", st3 + vol3, "能取的时候不附（省下来的就是这部分）")

    def test_cli_chat_sets_from_payload(self):
        from owlagent_engine import cli_chat
        self.assertIn('_set_od_skills(req.get("skills_on_demand"))', inspect.getsource(cli_chat), "每轮按负载重设")


if __name__ == "__main__":
    unittest.main()
