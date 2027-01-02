"""真实工具目录和两种模型循环共用的按需加载契约。"""
import json
import os
import unittest
from unittest.mock import patch

from owlagent_engine import agent, tools
from owlagent_engine.tool_menu import ToolMenu


def messages(text):
    return [{"role": "user", "content": text}]


def menu(text="你好", **options):
    args = dict(adaptive=True, messages=messages(text), packs=[], files=[], skills="")
    args.update(options)
    return ToolMenu(tools.visible_catalog(), **args)


def names(specs):
    return {item.get("function", item)["name"] for item in specs}


class TestToolMenu(unittest.TestCase):
    def setUp(self):
        for change in (
            patch.dict(os.environ, OWLAGENT_TOOL_MODE="auto", OWLAGENT_PROMPT_PROFILE="auto"),
            patch.object(tools, "_DISABLED_TOOLS", set()),
            patch.object(tools, "_FAST_LANE", False),
        ):
            change.start()
            self.addCleanup(change.stop)

    def test_lazy_render_and_wire_cache(self):
        with patch.object(tools, "_current_media_spec", wraps=tools._current_media_spec) as render:
            m = menu()
            self.assertFalse(render.called)
            first = m.specs()
            self.assertNotIn("make_document", names(first))
            self.assertIn("make_document", first[-1]["function"]["description"])
            self.assertNotIn("make_document", [call.args[0] for call in render.call_args_list])
            self.assertIs(m.specs(), first)
            second = m.specs(anthropic=True)
            self.assertIs(m.specs(anthropic=True), second)
            self.assertEqual(names(first), names(second))
            self.assertEqual(render.call_count, len(m.names))
            self.assertLess(len(json.dumps(first)), len(json.dumps(tools.tool_specs_openai())) // 3)

    def test_followup_and_context(self):
        self.assertIn("make_document", menu(messages=messages("生成 PPT") + messages("继续")).names)
        self.assertIn("make_document", menu(files=[{"name": "年度报告.docx"}]).names)
        self.assertIn("delegate_task", menu(skills="请调用 delegate_task").names)
        self.assertIn("make_document", menu(packs=["ppt"]).names)
        self.assertNotIn("coding_plan", menu("早上好").names)
        self.assertIn("coding_plan", menu("优化项目的测试脚本").names)
        self.assertIn("web_fetch", menu().names)

    @patch.object(tools, "_ALLOW_FS_READ", True)
    def test_traditional_chinese_routes_without_editing_messages(self):
        from owlagent_engine.prompt import select_rule_packs
        from owlagent_engine.routing_zh import routing_zh
        for phrase, tool in [
            ("製作簡報", "make_document"), ("製作試算表", "make_document"),
            ("請幫產品圖片去背", "cutout_image"), ("調整三維堆高機輪胎與懸吊", "rig_vehicle"),
            ("請剪接影片與配樂", "trim_video"), ("請幫我審查程式碼", "coding_plan"),
            ("查詢資料夾中的檔案", "list_dir"), ("整理知識庫", "organize_folder_to_knowledge"),
        ]:
            self.assertIn(tool, menu(phrase).names, phrase)
        history = messages("用「原始碼與檔案.docx」製作一份簡報") + messages("繼續")
        untouched = json.dumps(history, ensure_ascii=False)
        self.assertIn("make_document", menu(messages=history).names)
        self.assertIn("ppt", select_rule_packs(history, set(tools.TOOLS)))
        self.assertEqual(json.dumps(history, ensure_ascii=False), untouched)
        self.assertEqual(routing_zh("請幫我審查程式碼"), "请帮我审查代码")
        self.assertNotIn("coding_plan", menu("您好").names)
        with patch.object(tools, "_ALLOW_FS_READ", False):
            self.assertNotIn("rig_vehicle", menu("調整三維堆高機輪胎與懸吊").names)
        tools.set_disabled_tools(["make_document"])
        self.assertNotIn("make_document", menu("製作簡報").names)

    def test_catalog_is_a_ceiling_not_an_execution_grant(self):
        tools.set_disabled_tools(["make_document", "remember"])
        m = menu("记住，生成PPT")
        self.assertNotIn("make_document", m.catalog)
        self.assertNotIn("remember", m.catalog)
        first = m.specs()
        with patch.object(tools, "run_tool") as run:
            for invalid in ("", "[]", "bad json", {"names": [42]}, {"names": []},
                            {"names": ["merge_documents", "remember"]}, {"names": ["no_such_tool"]}):
                self.assertTrue(m.load(invalid)[1]["error"])
                self.assertIs(m.specs(), first)
            run.assert_not_called()
        tools.set_disabled_tools(["load_tools"])
        self.assertEqual(names(menu().specs()), names(tools.tool_specs_openai()))

    def test_legacy_full_and_empty(self):
        self.assertEqual(menu(adaptive=False).specs(), tools.tool_specs_openai())
        with patch.dict(os.environ, OWLAGENT_TOOL_MODE="full"):
            self.assertEqual(names(menu().specs()), names(tools.tool_specs_openai()))
        with patch.object(tools, "_FAST_LANE", True):
            self.assertEqual(menu().specs(), [])
            self.assertEqual(menu().specs(True), [])

    def test_expansion_is_atomic_idempotent_and_turn_local(self):
        m = menu()
        before = m.specs(True)
        payload = {"names": ["make_document", "remember", "remember"]}
        self.assertFalse(m.load(payload)[1])
        after = m.specs(True)
        self.assertEqual(names(after) - names(before), {"make_document", "remember"})
        self.assertEqual(len(after), len(before) + 2)
        m.load(payload)
        self.assertIs(m.specs(True), after)
        self.assertNotIn("remember", menu().exposed)
        self.assertEqual(m.exposed, names(m.specs()))
        m.load({"names": list(m.catalog)})
        self.assertEqual(m.exposed, set(m.catalog))
        self.assertEqual(names(m.specs()), set(m.catalog))

    def test_both_loops_execute_then_reuse_expanded_schemas(self):
        for protocol in ("openai", "anthropic"):
            with self.subTest(protocol=protocol):
                seen = []

                def respond(*args, **kwargs):
                    seen.append(kwargs["tool_specs"])
                    if len(seen) == 1:
                        inp = {"names": ["remember", "make_document"]}
                        tc = {"id":"a_1", "name":"load_tools", "arguments":json.dumps(inp)}
                        use = {"type":"tool_use","id":"a_1","name":"load_tools","input":inp}
                        return ("", [tc], [use]) if protocol == "anthropic" else ("", [tc])
                    yield {"type":"text", "text":"好"}
                    return ("好", [], []) if protocol == "anthropic" else ("好", [])

                with patch.object(agent, "_one_" + protocol + "_call", respond), \
                     patch.object(agent, "run_tool", side_effect=AssertionError("加载定义不执行工具")):
                    evs = list(agent.run_agent([{"type":protocol, "baseURL":"https://example.invalid",
                                                 "model":"gpt-5"}], messages("你好")))
                self.assertEqual(evs[-1]["type"], "done")
                self.assertEqual(len(seen), 2)
                self.assertEqual(names(seen[1]) - names(seen[0]), {"remember", "make_document"})
                self.assertTrue(any(ev["type"] == "tool_result" and "已加载" in ev["summary"] for ev in evs))
                self.assertTrue(all(("input_schema" in s) == (protocol == "anthropic") for s in seen[1]))
