# -*- coding: utf-8 -*-
"""门禁：06 篇 §四「任务/待办：创建定时任务、管理待办」的**管理待办**那一半。

定时任务（到点自动跑）已由 create_scheduled_task 承担；这里补另一半——用户口头交办、要 AI 替他记着回头做的事
（「记一下：明天上午给王总发报价单」→ 记进清单；「那条做完了」→ 勾掉；「删掉那条」→ 删除）。

与 remember/forget 完全同构（引擎子进程没有回连后端的通道）：
  ① manage_todo 工具只回执给模型（真正增/改/删由后端消费 todo 事件来做，见后端 jobs.ts / TodoStore）；
  ② todo_event(name, arguments) 把一次 manage_todo 调用规整成 {action, text} 事件（字段与后端入参对齐、一处映射）；
  ③ 非法 action / 空 text / 非 manage_todo 名 → None：绝不发事件、绝不误改；
  ④ manage_todo 已注册进 TOOLS、带 todo:True 标记（循环据此发事件）、且无 gated → 始终对模型暴露；
  ⑤ 未完成待办由后端每轮注入上下文，模型直接看得见——故本工具**不**提供也无需「查询清单」动作。
全程离线：只调纯函数，绝不连网、绝不落盘。
"""
import json
import unittest

from owlagent_engine import tools


class TestManageTodoRegistered(unittest.TestCase):
    def test_registered_and_exposed_to_model(self):
        self.assertIn("manage_todo", tools.TOOLS, "manage_todo 必须注册进 TOOLS")
        spec = tools.TOOLS["manage_todo"]
        self.assertTrue(callable(spec.get("execute")), "必须挂上可执行的 execute")
        self.assertTrue(spec.get("todo"), "必须带 todo:True 标记（循环据此发 todo 事件给后端增/改/删）")
        self.assertEqual(spec["parameters"]["required"], ["action", "text"], "action/text 必填")
        # 无 gated → 始终对模型暴露（用户随时能让 AI 记待办）；两种接口口径都要在。
        names_oai = [s["function"]["name"] for s in tools.tool_specs_openai()]
        names_resp = [s["name"] for s in tools.tool_specs_responses()]
        self.assertIn("manage_todo", names_oai, "manage_todo 必须在给模型的工具清单里(openai)")
        self.assertIn("manage_todo", names_resp, "manage_todo 必须在给模型的工具清单里(responses)")


class TestManageTodoReceipt(unittest.TestCase):
    def test_receipts_are_honest(self):
        self.assertIn("给王总发报价单", tools.tool_manage_todo({"action": "add", "text": "给王总发报价单"}))
        self.assertIn("完成", tools.tool_manage_todo({"action": "done", "text": "报价单"}))
        self.assertIn("删", tools.tool_manage_todo({"action": "remove", "text": "报价单"}))

    def test_bad_input_receipts_do_not_fake_success(self):
        self.assertIn("错误", tools.tool_manage_todo({"action": "foo", "text": "x"}), "非法 action → 错误提示，不假装成功")
        self.assertIn("错误", tools.tool_manage_todo({"action": "add", "text": "   "}), "空 text → 错误提示")

    def test_run_tool_end_to_end(self):
        # 经 run_tool（模型真正调用的入口）跑一遍：回执正常、side 为 dict、绝不抛。
        out, side = tools.run_tool("manage_todo", {"action": "add", "text": "跟进李经理的合同"})
        self.assertIn("跟进李经理的合同", out)
        self.assertIsInstance(side, dict)


class TestTodoEvent(unittest.TestCase):
    def test_three_actions(self):
        self.assertEqual(
            tools.todo_event("manage_todo", {"action": "add", "text": "给王总发报价单"}),
            {"action": "add", "text": "给王总发报价单"},
        )
        self.assertEqual(
            tools.todo_event("manage_todo", {"action": "done", "text": "报价单"}),
            {"action": "done", "text": "报价单"},
        )
        self.assertEqual(
            tools.todo_event("manage_todo", {"action": "remove", "text": "报价单"}),
            {"action": "remove", "text": "报价单"},
        )

    def test_alt_keys_and_json_string_args(self):
        # 兼容 item/todo 两个别名键（模型偶尔换叫法）。
        self.assertEqual(tools.todo_event("manage_todo", {"action": "add", "item": "买礼品"})["text"], "买礼品")
        self.assertEqual(tools.todo_event("manage_todo", {"action": "add", "todo": "订机票"})["text"], "订机票")
        # arguments 是 JSON 字符串也照样解析。
        self.assertEqual(
            tools.todo_event("manage_todo", json.dumps({"action": "add", "text": "打电话"})),
            {"action": "add", "text": "打电话"},
        )

    def test_rejects_bad_input_no_side_effect(self):
        self.assertIsNone(tools.todo_event("remember", {"action": "add", "text": "x"}), "非 manage_todo 名 → None")
        self.assertIsNone(tools.todo_event("manage_todo", {"action": "foo", "text": "x"}), "非法 action → None，绝不误改")
        self.assertIsNone(tools.todo_event("manage_todo", {"action": "add", "text": "  "}), "空 text → None，不发事件")
        self.assertIsNone(tools.todo_event("manage_todo", {"text": "缺 action"}), "缺 action → None")
        self.assertIsNone(tools.todo_event("manage_todo", "not-json"), "坏 JSON 字符串 → 解析成空 dict → None")
        self.assertIsNone(tools.todo_event("manage_todo", 123), "非 dict/str 参数 → None")

    def test_truncates_long_text(self):
        ev = tools.todo_event("manage_todo", {"action": "add", "text": "喂" * 500})
        self.assertEqual(len(ev["text"]), 200, "text 截断到 200，防超长撑爆")


if __name__ == "__main__":
    unittest.main()
