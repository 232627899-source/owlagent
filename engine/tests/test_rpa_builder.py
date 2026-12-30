# -*- coding: utf-8 -*-
"""RPA 可视化编排（用户 2026-08-16「全能力拖拽子模块」）引擎侧钉子测试：
①plugin.call 通用能力节点：DSL 校验 + 经 run_tool 执行 + 拒识信号 + 产物 outputs 捕获；
②ai.generate：对话模型链补全（没注入=如实报错绝不假装）；
③模块目录：rpa tools 全量 schema、rpa modules 原语目录齐全且 kind 都在白名单；
④validate 支持内联 flow（未保存草稿的即时校验）；
⑤能力对等装配：_wire_capability_contexts 与对话同一套（媒体五类/品牌/工具覆盖/模型链都真注入）。
"""
import io
import json
import os
import sys
import unittest
from contextlib import redirect_stdout

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from owlagent_engine.rpa import dsl, actions  # noqa: E402
from owlagent_engine.rpa.dsl import DslError  # noqa: E402


def _plugin_node(tool="make_document", args=None):
    return {"id": "p1", "kind": "plugin.call", "risk": "low",
            "params": {"tool": tool, "args": args or {}},
            "success_check": {"not_empty": True}, "on_error": "abort"}


class _stdin:
    """临时替换 sys.stdin（cmd_rpa 从 sys.stdin.read() 读负载）。"""
    def __init__(self, text):
        self.text = text
    def __enter__(self):
        import sys as _s
        self._old = _s.stdin
        _s.stdin = io.StringIO(self.text)
        return self
    def __exit__(self, *a):
        import sys as _s
        _s.stdin = self._old


class TestPluginCallDsl(unittest.TestCase):
    def test_valid_node_passes(self):
        self.assertTrue(dsl.validate_node(_plugin_node()))

    def test_missing_tool_rejected(self):
        node = _plugin_node()
        node["params"] = {"args": {}}
        with self.assertRaises(DslError) as cm:
            dsl.validate_node(node)
        self.assertIn("params.tool", str(cm.exception))

    def test_args_must_be_object(self):
        node = _plugin_node()
        node["params"] = {"tool": "make_document", "args": "不是对象"}
        with self.assertRaises(DslError):
            dsl.validate_node(node)

    def test_ai_generate_missing_prompt_rejected(self):
        node = {"id": "a1", "kind": "ai.generate", "risk": "low", "params": {},
                "success_check": {"not_empty": True}, "on_error": "abort"}
        with self.assertRaises(DslError) as cm:
            dsl.validate_node(node)
        self.assertIn("prompt", str(cm.exception))

    def test_ai_generate_valid(self):
        node = {"id": "a1", "kind": "ai.generate", "risk": "low",
                "params": {"prompt": "总结一下"}, "success_check": {"not_empty": True}, "on_error": "abort"}
        self.assertTrue(dsl.validate_node(node))


class TestPluginCallExec(unittest.TestCase):
    def test_resolves_to_tool_and_args(self):
        tool, args = actions.resolve_node(_plugin_node("make_document", {"content": "# 标题"}))
        self.assertEqual(tool, "make_document")
        self.assertEqual(args, {"content": "# 标题"})

    def test_execute_success_via_run_tool(self):
        r = actions.execute_step(_plugin_node("make_document"), run_tool_fn=lambda n, a: ("文档已生成：日报.docx", {}))
        self.assertEqual(r["status"], "succeeded")

    def test_refusal_carries_guidance(self):
        # plugin.call 调 browser 被权限闸拒 → failed + 该动作未执行（结构化信号·绝不假成功）
        r = actions.execute_step(_plugin_node("browser"),
                                 run_tool_fn=lambda n, a: ("「browser」这项能力当前未开启或未授权、不可用。", {"refused": True}))
        self.assertEqual(r["status"], "failed")
        self.assertIn("该动作未执行", r["detail"])

    def test_outputs_captured_from_side(self):
        side = {"file": {"b64": "QUJD", "name": "报表.docx", "mime": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "ext": "docx"},
                "images": [{"b64": "QUJD", "mime": "image/png"}]}
        r = actions.execute_step(_plugin_node("make_document"), run_tool_fn=lambda n, a: ("已生成", side))
        self.assertEqual(r["status"], "succeeded")
        outs = r.get("outputs", [])
        self.assertEqual(len(outs), 2, "文件+图片都要捕获")
        self.assertEqual(outs[0]["type"], "file")
        self.assertEqual(outs[0]["name"], "报表.docx")
        self.assertIn("产出", r["detail"])

    def test_ai_generate_without_providers_honest(self):
        from owlagent_engine import tools as _t
        _t.set_chat_providers(None)
        node = {"id": "a1", "kind": "ai.generate", "risk": "low", "params": {"prompt": "写三行"},
                "success_check": {"not_empty": True}, "on_error": "abort"}
        r = actions.execute_step(node)
        self.assertEqual(r["status"], "failed")
        self.assertIn("模型", r["detail"])


class TestDesktopActionContract(unittest.TestCase):
    """2026-08-19 用户真机「录好点执行·8 步全绿但一个动作没做」根修门禁：
    录制器落盘的 desktop.* 步骤必须把动词经 extra_args 塞进 operate_computer 的 action 参数
    （原先 param_map 写 "params.action":"click" 只是把值改名成叫 click 的参数，工具要的 action
    一直为空，每步都回帮助文案）；绝对坐标 "x,y"（含全角逗号）拆成 x/y；空动作帮助文案
    绝不被 success_check:not_empty 误判成功。全程打桩 run_tool，绝不真按键真移鼠标。"""

    def _node(self, kind, locator=None, params=None):
        return {"id": "d1", "kind": kind, "risk": "low",
                "locator": locator or {}, "params": params or {},
                "success_check": {"not_empty": True}, "on_error": "abort"}

    def test_click_absolute_coords_split(self):
        tool, args = actions.resolve_node(self._node("desktop.click", locator={"absolute": "390,306"}))
        self.assertEqual(tool, "operate_computer")
        self.assertEqual(args.get("action"), "click")
        self.assertEqual((args.get("x"), args.get("y")), (390, 306))

    def test_click_fullwidth_comma(self):
        _tool, args = actions.resolve_node(self._node("desktop.click", locator={"absolute": "1708，178"}))
        self.assertEqual((args.get("x"), args.get("y")), (1708, 178))

    def test_click_nearby_text_maps_target(self):
        _tool, args = actions.resolve_node(self._node("desktop.click", locator={"nearby_text": "OwlAgent · AI业务助手"}))
        self.assertEqual(args.get("action"), "click")
        self.assertEqual(args.get("target"), "OwlAgent · AI业务助手")

    def test_type_maps_text_with_action(self):
        _tool, args = actions.resolve_node(self._node("desktop.type", params={"value": "wwwbaiducom"}))
        self.assertEqual(args.get("action"), "type")
        self.assertEqual(args.get("text"), "wwwbaiducom")

    def test_hotkey_maps_keys_action(self):
        _tool, args = actions.resolve_node(self._node("desktop.hotkey", params={"keys": "enter"}))
        self.assertEqual(args.get("action"), "key")
        self.assertEqual(args.get("keys"), "enter")

    def test_empty_action_help_is_failure_not_success(self):
        help_text = ("没说要做什么操作（action 为空）。可填 click／double_click／right_click／type／key／"
                     "scroll／move／drag／switch_window／ensure_foreground／maximize_window")
        r = actions.execute_step(self._node("desktop.click", locator={"absolute": "1,2"}),
                                 run_tool_fn=lambda n, a: (help_text, {}))
        self.assertEqual(r["status"], "failed")
        self.assertIn("未执行", r["detail"])

    def test_window_switch_attempt_before_desktop_action(self):
        """回放带 window 的桌面步骤先切到当时录的窗口：切成功如实在回执里注记（2026-08-19 保真度补全）。"""
        calls = []

        def fake_run(tool, a):
            calls.append(dict(a))
            return ("已切换", {})
        node = self._node("desktop.click", locator={"absolute": "10,20"},
                          params={"action": "click", "window": "百度一下 - Edge"})
        r = actions.execute_step(node, run_tool_fn=fake_run)
        self.assertEqual(calls[0].get("action"), "switch_window")
        self.assertEqual(calls[0].get("window"), "百度一下 - Edge")
        self.assertEqual(calls[1].get("action"), "click")
        self.assertIn("已切到", r["detail"])

    def test_window_missing_soft_degrade_honest(self):
        """当时的窗口没找到（标题随内容变了/已关）→ 不判死整个步骤，按当前前台继续、如实注记。"""
        def fake_run(tool, a):
            if a.get("action") == "switch_window":
                return ("切窗口失败：没找到名为「不存在的窗口」的窗口", {})
            return ("已执行", {})
        node = self._node("desktop.type", params={"value": "x", "window": "不存在的窗口"})
        r = actions.execute_step(node, run_tool_fn=fake_run)
        self.assertEqual(r["status"], "succeeded")
        self.assertIn("没能切到前台", r["detail"])

    def test_no_window_no_switch_attempt(self):
        """没录到窗口的步骤不白切（多一次切窗是多一次扰动）。"""
        calls = []
        def fake_run(tool, a):
            calls.append(dict(a))
            return ("已执行", {})
        node = self._node("desktop.hotkey", params={"keys": "enter"})
        actions.execute_step(node, run_tool_fn=fake_run)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0].get("action"), "key")

    def test_replay_of_real_recorded_flow_fires_right_args(self):
        # 用用户真机那条录制的头三步（点标签→输入域名→回车）真走映射（打桩执行·绝不真按）
        steps = [
            self._node("desktop.click", locator={"nearby_text": "OwlAgent · AI业务助手"}),
            self._node("desktop.type", params={"value": "wwwbaiducom"}),
            self._node("desktop.hotkey", params={"keys": "enter"}),
        ]
        seen = []

        def fake_run(tool, a):
            seen.append((tool, dict(a)))
            return ("已执行", {})
        for s in steps:
            r = actions.execute_step(s, run_tool_fn=fake_run)
            self.assertEqual(r["status"], "succeeded")
        self.assertEqual([a.get("action") for _t, a in seen], ["click", "type", "key"])


def _run_rpa_cli(sub, payload, env_data_root=None):
    """真跑引擎 CLI 子命令（子进程·7e 口径）：python -m owlagent_engine.cli rpa <sub>，stdin 喂 JSON。"""
    import subprocess, tempfile
    env = dict(os.environ)
    tmp = env_data_root or tempfile.mkdtemp(prefix="oa_rpa_cli_")
    env["OWLAGENT_APP_DATA"] = tmp
    env["PYTHONUTF8"] = "1"
    proc = subprocess.run([sys.executable, "-m", "owlagent_engine.cli", "rpa", sub],
                          input=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                          capture_output=True, cwd=os.path.abspath(os.path.join(os.path.dirname(__file__), "..")), env=env, timeout=60)
    out_text = proc.stdout.decode("utf-8", "replace")
    line = [l for l in out_text.splitlines() if l.strip()][-1]
    return json.loads(line)


class TestModulesCatalog(unittest.TestCase):
    def test_tools_subcommand_full_catalog(self):
        ev = _run_rpa_cli("tools", {"sub": "tools"})
        self.assertEqual(ev["type"], "result")
        tools = ev["data"]
        names = {t["name"] for t in tools}
        self.assertGreater(len(tools), 40, "全量引擎工具都要在（能力模块的 schema 单一真源）")
        for must in ("make_document", "make_image", "make_video", "web_search", "browser", "read_file", "run_command"):
            self.assertIn(must, names, must)
        md = next(t for t in tools if t["name"] == "make_document")
        self.assertIn("properties", md["parameters"], "参数 schema 要带上（表单自动生成用）")

    def test_modules_subcommand_primitives(self):
        ev = _run_rpa_cli("modules", {"sub": "modules"})
        mods = ev["data"]
        kinds = {m["kind"] for m in mods}
        self.assertGreaterEqual(len(mods), 15, "原语模块要齐（等待/校验/循环/审批/浏览器/文件/命令/AI）")
        for must in ("browser.navigate", "file.read", "file.write", "shell.exec", "loop.forEach",
                     "approval.request", "wait.timeout", "assert.text", "ai.generate"):
            self.assertIn(must, kinds, must)
        for m in mods:
            self.assertTrue(all(f.get("key") for f in m.get("fields", [])), "字段必须有 key")
            self.assertIn(m["kind"], dsl.NODE_KINDS)

    def test_validate_inline_flow(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            flow = {"name": "内联草稿", "risk_level": "low", "steps": [_plugin_node()]}
            ev = _run_rpa_cli("validate", {"flow": flow}, env_data_root=d)
            self.assertEqual(ev["type"], "result")
            self.assertTrue(ev["data"]["valid"])
            bad = {"name": "坏草稿", "steps": [{"id": "x", "kind": "plugin.call", "risk": "low",
                                               "params": {}, "success_check": {"not_empty": True}}]}
            ev2 = _run_rpa_cli("validate", {"flow": bad}, env_data_root=d)
            self.assertFalse(ev2["data"]["valid"])
            self.assertIn("params.tool", ev2["data"]["errors"])


class TestCapabilityParityWiring(unittest.TestCase):
    """★ 能力对等（R2 的命根）：_wire_capability_contexts 与对话同一套装配——媒体五类/品牌/工具覆盖/模型链真注入。"""

    def test_wires_all_contexts(self):
        from owlagent_engine import cli as _cli, tools as _t
        from owlagent_engine import ppt_assets, brandstyle, tooloverrides
        try:
            req = {
                "providers": [{"type": "openai", "baseURL": "http://x", "apiKey": "k", "model": "m"}],
                "imageGen": {"type": "openai", "baseURL": "http://x", "model": "img-1"},
                "videoGen": {"type": "openai", "baseURL": "http://x", "model": "vid-1"},
                "threedGen": {"type": "openai", "baseURL": "http://x", "model": "3d-1"},
                "musicGen": {"type": "openai", "baseURL": "http://x", "model": "mus-1"},
                "speechGen": {"type": "openai", "baseURL": "http://x", "model": "sp-1"},
                "harness": {"proDataset": True, "planKey": "pk"},
                "brandStyle": {"enabled": True},
                "tool_overrides": {"make_document": {"font": "Noto Sans SC"}},
            }
            _cli._wire_capability_contexts(req, req["providers"])
            self.assertEqual(_t._IMAGE_GEN and _t._IMAGE_GEN.get("model"), "img-1")
            self.assertEqual(_t._VIDEO_GEN and _t._VIDEO_GEN.get("model"), "vid-1")
            self.assertEqual(_t._THREED_GEN and _t._THREED_GEN.get("model"), "3d-1")
            self.assertEqual(_t._MUSIC_GEN and _t._MUSIC_GEN.get("model"), "mus-1")
            self.assertEqual(_t._SPEECH_GEN and _t._SPEECH_GEN.get("model"), "sp-1")
            self.assertEqual(_t._HARNESS_CTX.get("planKey"), "pk")
            self.assertEqual(_t._CHAT_PROVIDERS and _t._CHAT_PROVIDERS[0].get("model"), "m")
        finally:
            # 复位（模块级状态绝不外泄到其它测试）
            _cli._wire_capability_contexts({}, None)
            _t.set_chat_providers(None)


if __name__ == "__main__":
    unittest.main()
