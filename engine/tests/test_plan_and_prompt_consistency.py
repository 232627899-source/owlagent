# -*- coding: utf-8 -*-
"""计划收尾核对不丢 + 提示词前后一致（2026-09-26·自检 F-03 / F-04 / F-08 / F-09④ 收尾）。

钉死：
  ① 计划收尾一定有「读回核对 / 跑验证」这一步：只有最后一步本身就是核对 / 验证时才不追加——
     原先只要**任何一步**字面带「核对 / 真跑」就不追加，中间一步「实测：真跑一遍」就能让整份计划没有收尾核对；
  ② 编程计划的「跑验证」闸只在本会话真能跑命令或开浏览器时强制（定时任务 / 外部通道没这两样，强卡＝计划永远卡死）；
  ③ 人设尾注里「先挂计划」那句只在本轮真有 coding_plan 时才说（没有这件工具就不教——只教走得通的路）；
  ④ 先后表写清：人设只定口吻与专长；工具说明 / 回执里「简短说一句」就是应答协议「出文件的回合」那种短收尾；
     项目说明和长期记忆冲突时以项目说明为准（与先后表一致，不再说「同等效力」）；
  ⑤ 在检查 / 测试系统本身的一轮，带人设时加一句用平实口吻作答（角色知识照常可用）；业务请求一个字不加；轮间清。
"""
import os
import tempfile
import unittest

from owlagent_engine import tools  # 先进 tools（避免先导子模块的循环导入）
from owlagent_engine import prompt as P
from owlagent_engine import roundreset


class _PlanBase(unittest.TestCase):
    def setUp(self):
        self._snap = {k: getattr(tools, k) for k in ("_CODING_PLAN", "_PLAN_KIND", "_PLAN_SET_AT", "_ALLOW_SHELL",
                                                      "_ALLOW_BROWSER", "_ALLOW_FS_READ", "_PLAN_LOADED")}
        self._snap_ran = dict(tools._LAST_RAN_CMD or {}) if isinstance(tools._LAST_RAN_CMD, dict) else tools._LAST_RAN_CMD
        self._d = tempfile.TemporaryDirectory()
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._d.name
        tools._CODING_PLAN = []
        tools._PLAN_LOADED = True
        tools._MEDIA_MADE_TURN.clear()
        tools._FILES_CHANGED_TURN.clear()

    def tearDown(self):
        for k, v in self._snap.items():
            setattr(tools, k, v)
        tools._LAST_RAN_CMD = self._snap_ran
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        self._d.cleanup()


class PlanClosingStepTest(_PlanBase):
    def test_1_中间步带核对词_收尾照样追加读回核对(self):
        tools.tool_coding_plan({"action": "set", "kind": "office",
                                "steps": ["实测：文件/检索/联网类工具真跑一遍", "整理实测结果", "生成审查报告"]})
        self.assertEqual(len(tools._CODING_PLAN), 4, "最后一步不是核对 → 追加收尾读回核对")
        self.assertIn("read_file", tools._CODING_PLAN[-1]["text"])

    def test_2_编程计划中间写测试_收尾照样追加跑验证(self):
        tools.tool_coding_plan({"action": "set", "kind": "coding", "steps": ["补单元测试", "改代码", "提交"]})
        self.assertEqual(len(tools._CODING_PLAN), 4)
        self.assertIn("跑验证", tools._CODING_PLAN[-1]["text"])

    def test_3_最后一步本身是核对_不重复追加(self):
        tools.tool_coding_plan({"action": "set", "kind": "office", "steps": ["生成手册", "核对手册内容"]})
        self.assertEqual(len(tools._CODING_PLAN), 2)

    def test_4_没法跑命令也没浏览器_编程验证步不卡死(self):
        tools._ALLOW_SHELL = False
        tools._ALLOW_BROWSER = False
        tools.tool_coding_plan({"action": "set", "kind": "coding", "steps": ["改代码", "跑测试"]})
        tools.tool_coding_plan({"action": "done", "index": 1})
        self.assertIn("已标记为 done", tools.tool_coding_plan({"action": "done", "index": 2}))

    def test_5_能跑命令时_没真跑照旧拦(self):
        tools._ALLOW_SHELL = True
        tools._ALLOW_BROWSER = False
        tools._LAST_RAN_CMD = {}
        tools.tool_coding_plan({"action": "set", "kind": "coding", "steps": ["改代码", "跑测试"]})
        tools.tool_coding_plan({"action": "done", "index": 1})
        out = tools.tool_coding_plan({"action": "done", "index": 2})
        self.assertIn("还没看到你真跑过验证", out)
        self.assertNotEqual(tools._CODING_PLAN[1]["status"], "done")

    def test_6_实测步放行后下一步自动点亮(self):
        tools._ALLOW_FS_READ = True
        tools.tool_coding_plan({"action": "set", "kind": "office",
                                "steps": ["实测：各工具真跑一遍", "整理实测结果", "生成审查报告"]})
        self.assertIn("已标记为 done", tools.tool_coding_plan({"action": "done", "index": 1}))
        self.assertEqual(tools._CODING_PLAN[1]["status"], "doing", "放行之后下一步照常自动点亮")


class PromptConsistencyTest(unittest.TestCase):
    PERSONA = "你是「首席品牌官」。"

    def tearDown(self):
        P.set_meta_turn(None)
        tools.set_disabled_tools([])

    def _stable(self, exposed):
        return P.build_system_prompt_parts(caller_system=self.PERSONA, exposed_tools=exposed, rule_packs=[])[0]

    def test_7_人设尾注_没有计划工具就不教挂计划(self):
        self.assertIn("coding_plan", self._stable(["coding_plan", "read_file"]).split(self.PERSONA, 1)[1])
        tail = self._stable(["read_file"]).split(self.PERSONA, 1)[1]
        self.assertNotIn("coding_plan", tail)
        self.assertIn("不要向用户复述", tail, "别的叮嘱照旧在")

    def test_8_先后表补上人设与简短收尾两句_项目说明不再说同等效力(self):
        full = P.build_system_prompt(exposed_tools=None)
        self.assertIn("角色设定（人设）只定口吻与专长", P.RESPONSE_PROTOCOL)
        self.assertIn("「简短说一句」", P.RESPONSE_PROTOCOL)
        self.assertNotIn("与记忆/知识库同等效力", full)
        self.assertIn("和长期记忆冲突时以项目说明为准", full)

    def test_9_检查系统本身的一轮_带人设时加平实口吻一句(self):
        P.set_meta_turn([{"role": "user", "content": "帮我自测一下你的各个工具能不能用"}])
        vol = P.build_system_prompt_parts(caller_system=self.PERSONA, exposed_tools=["read_file"], rule_packs=[])[1]
        self.assertIn("【这一轮是在检查 / 测试系统本身】", vol)
        no_persona = P.build_system_prompt_parts(caller_system=None, exposed_tools=["read_file"], rule_packs=[])[1]
        self.assertNotIn("【这一轮是在检查 / 测试系统本身】", no_persona, "没人设就不必说")

    def test_10_业务请求一个字不加_轮间清(self):
        for text in ("帮我审查这份合同", "检查一下这篇文案有没有错别字", "测试一下这句广告语的效果", "设计一张系统集成商的海报"):
            P.set_meta_turn([{"role": "user", "content": text}])
            vol = P.build_system_prompt_parts(caller_system=self.PERSONA, exposed_tools=["read_file"], rule_packs=[])[1]
            self.assertNotIn("检查 / 测试系统本身", vol, text)
        P.set_meta_turn([{"role": "user", "content": "系统审查：把所有工具试运行一遍"}])
        roundreset.reset_round_state()
        vol = P.build_system_prompt_parts(caller_system=self.PERSONA, exposed_tools=["read_file"], rule_packs=[])[1]
        self.assertNotIn("检查 / 测试系统本身", vol, "上一轮的标记绝不带进这一轮")

    def test_11_对话入口每轮按本轮用户话设标记(self):
        from unittest import mock
        from owlagent_engine import cli_chat

        seen = []

        def fake_run_agent(providers, messages, caller_system, memory, skills):
            seen.append(P._META_TURN["on"])
            yield {"type": "text", "text": "好"}

        for text, want in (("系统审查：把所有工具试运行一遍", True), ("帮我审查这份合同", False)):
            req = {"messages": [{"role": "user", "content": text}],
                   "providers": [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}]}
            with mock.patch.object(cli_chat, "_emit", lambda ev: None), \
                 mock.patch.object(cli_chat, "_cli_run_agent", side_effect=fake_run_agent), \
                 mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
                 mock.patch("owlagent_engine.cli.run_agent", side_effect=fake_run_agent):
                cli_chat.run_chat_payload(req)
            self.assertEqual(seen[-1], want, text)

    def test_12_海报设计直接做_不开放任务计划(self):
        from unittest import mock
        from owlagent_engine import cli_chat

        seen = []

        def fake_run_agent(providers, messages, caller_system, memory, skills):
            seen.append(set(tools._DISABLED_TOOLS))
            yield {"type": "text", "text": "好"}

        for text, poster in (("设计一张 OwlAgent 系统的宣传海报", True), ("整理资料并生成一份三步报告", False)):
            tools.set_disabled_tools(["custom_tool"])
            req = {"messages": [{"role": "user", "content": text}],
                   "disabled_tools": ["custom_tool"],
                   "providers": [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}]}
            with mock.patch.object(cli_chat, "_emit", lambda ev: None), \
                 mock.patch.object(cli_chat, "_cli_run_agent", side_effect=fake_run_agent), \
                 mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
                 mock.patch("owlagent_engine.cli.run_agent", side_effect=fake_run_agent):
                cli_chat.run_chat_payload(req)
            disabled = seen[-1]
            self.assertIn("custom_tool", disabled, "角色原有工具禁用项必须保留")
            self.assertEqual("coding_plan" in disabled, poster, text)
            exposed = {s["function"]["name"] for s in tools.tool_specs_openai()}
            self.assertEqual("coding_plan" in exposed, not poster, text)
            guide = P.tool_guide_for(exposed)
            self.assertEqual("多步任务起手先挂" in guide, not poster, text)


if __name__ == "__main__":
    unittest.main()
