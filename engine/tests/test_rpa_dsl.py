# -*- coding: utf-8 -*-
"""RPA 插件 DSL 合同测试：节点校验·流程校验·映射层·成功判定·内置原语。"""
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.rpa import dsl, actions  # noqa: E402


def _node(kind="browser.click", nid="n1", risk="low", **kw):
    """造一个合法节点（可覆写字段）。"""
    n = {
        "id": nid, "kind": kind, "risk": risk,
        "success_check": {"not_empty": True},
        "on_error": "retry",
        "locator": {"stable_id": "#submit-btn"},
        "params": {"text": "保存"},
        **kw,
    }
    return n


class TestDslValidation(unittest.TestCase):
    def test_valid_node_passes(self):
        self.assertTrue(dsl.validate_node(_node()))

    def test_unknown_kind_rejected(self):
        with self.assertRaises(dsl.DslError):
            dsl.validate_node(_node(kind="not.a.kind"))

    def test_missing_locator_rejected(self):
        # 桌面动作仍必须带定位器（浏览器动作链 2026-08-17 起改吃 params.text，见下）
        with self.assertRaises(dsl.DslError) as ctx:
            dsl.validate_node(_node(kind="desktop.click", locator={}))
        self.assertIn("locator", str(ctx.exception))

    def test_desktop_type_without_locator_passes(self):
        """打字打在「当前焦点」上（2026-08-18 用户真机「录制保存失败」根治）：录键盘输入抓不到焦点元素，
        转出的 desktop.type 步骤天然无定位器；此前 NEEDS_LOCATOR 圈住它，任何简单录制都过不了草稿校验、
        一保存就失败。放行＝与执行器一致（operate_computer 不带 target 就是往当前焦点打）；带定位器照旧支持。"""
        self.assertTrue(dsl.validate_node(_node(kind="desktop.type", locator={}, params={"value": "wwwbaiducom"})),
                        "无定位器的 type＝打在当前焦点，必须放行（录制链路的一票否决 bug）")
        self.assertTrue(dsl.validate_node(_node(kind="desktop.type", locator={"nearby_text": "搜索框"},
                                                params={"value": "nihao"})),
                        "带定位器的 type（先点后打）照旧支持")
        self.assertTrue(dsl.validate_node(_node(kind="desktop.hotkey", locator={}, params={"keys": "enter"})),
                        "热键无定位器照旧合法")

    def test_recording_draft_saves_end_to_end(self):
        """录制→保存整链（真机事故回归）：用真机同款事件形态（click 带 nearby_text、type/hotkey 无定位器）
        走 record-convert 的产出形态过 validate_flow——此前第二步 type 就被「必须提供 locator」拦死。"""
        from owlagent_engine.rpa import recorder as rpa_recorder

        evs = [
            {"type": "click", "target": {"x": 541, "y": 19, "label": "OwlAgent · AI业务助手", "button": "left"},
             "window": "w1", "shot": "shot_1.png", "timestamp": 1787065045867},
            {"type": "navigate", "target": {"window": "w2"}, "window": "w2", "timestamp": 1787065045867},
            {"type": "input", "value": "wwwbaiducom", "target": {"window": "w2"}, "window": "w2", "timestamp": 1787065052206},
            {"type": "hotkey", "value": "enter", "target": {"window": "w2"}, "window": "w2", "timestamp": 1787065052206},
        ]
        draft = rpa_recorder.create_flow_from_recording(evs, "端到端保存门禁")
        self.assertTrue(dsl.validate_flow(draft), "录制草稿必须能直接过校验落库（此前 type 步一票否决）")

    def test_recording_carries_window_and_ime_flag(self):
        """2026-08-19 保真度补全：桌面步骤把「当时哪个窗口」随 params 带上（回放先切窗）；
        经输入法录入的打字带 ime 标（按键流≠上屏字，界面据此提醒核对）。"""
        from owlagent_engine.rpa import recorder as rpa_recorder
        evs = [
            {"type": "click", "target": {"x": 390, "y": 306, "window": "百度一下 - Edge", "label": "", "button": "left"},
             "window": "百度一下 - Edge", "timestamp": 1},
            {"type": "input", "value": "nihao ", "window": "百度一下 - Edge",
             "target": {"window": "百度一下 - Edge"}, "timestamp": 2, "ime": True},
            {"type": "hotkey", "value": "enter", "window": "百度一下 - Edge",
             "target": {"window": "百度一下 - Edge"}, "timestamp": 3},
        ]
        steps = rpa_recorder.events_to_dsl_steps(evs)
        self.assertEqual(len(steps), 3)
        self.assertEqual(steps[0]["params"]["window"], "百度一下 - Edge")
        self.assertEqual(steps[1]["params"]["value"], "nihao ")
        self.assertTrue(steps[1]["params"].get("ime"), "输入法录入的打字必须带 ime 标")
        self.assertEqual(steps[2]["params"]["window"], "百度一下 - Edge")
        # 没带 ime 标的打字不补标（绝不冤枉英文输入）
        evs2 = [{"type": "input", "value": "hello", "window": "w", "target": {"window": "w"}, "timestamp": 4}]
        self.assertNotIn("ime", rpa_recorder.events_to_dsl_steps(evs2)[0]["params"])

    def test_input_merge_preserves_ime_and_window(self):
        """连续输入合并时 ime 标与窗口不丢（合并是正常优化，信号必须带走）。"""
        from owlagent_engine.rpa import recorder as rpa_recorder
        evs = [
            {"type": "input", "value": "nihao", "window": "百度一下 - Edge",
             "target": {"window": "百度一下 - Edge"}, "timestamp": 1000, "ime": True},
            {"type": "input", "value": "nihao ", "window": "百度一下 - Edge",
             "target": {"window": "百度一下 - Edge"}, "timestamp": 1300},
        ]
        steps = rpa_recorder.events_to_dsl_steps(rpa_recorder.denoise_events(evs))
        self.assertEqual(len(steps), 1, "两段连续输入合并成一步")
        self.assertTrue(steps[0]["params"].get("ime"), "合并后 ime 标必须保留")
        self.assertEqual(steps[0]["params"]["window"], "百度一下 - Edge")

    def test_action_chain_text_is_locator(self):
        """动作链（2026-08-17）：browser.click/input/select 的「定位」就是 params 里的可见文字——
        不带 locator 合法（编排器/AI 生成的步骤都这样），没给文字才拒。"""
        self.assertTrue(dsl.validate_node(_node(locator=None, params={"text": "Learn more"})))
        with self.assertRaises(dsl.DslError) as ctx:
            dsl.validate_node(_node(locator=None, params={}))
        self.assertIn("params.text", str(ctx.exception))
        with self.assertRaises(dsl.DslError) as ctx2:
            dsl.validate_node(_node(kind="browser.select", locator=None, params={"text": "x"}))
        self.assertIn("params.option", str(ctx2.exception))

    def test_container_fields_must_be_dicts(self):
        """类型闸（2026-08-17 真机：AI 把 success_check 写成字符串，过了非空闸、执行时撞 'str' object has no attribute 'get'）。"""
        with self.assertRaises(dsl.DslError) as ctx:
            dsl.validate_node(_node(success_check="页面打开成功"))
        self.assertIn("success_check 必须是对象", str(ctx.exception))
        with self.assertRaises(dsl.DslError) as ctx2:
            dsl.validate_node(_node(params="打开网页"))
        self.assertIn("params 必须是对象", str(ctx2.exception))
        with self.assertRaises(dsl.DslError) as ctx3:
            dsl.validate_node(_node(kind="browser.navigate", locator="https://example.com", params={"url": "https://example.com"}))
        self.assertIn("locator 必须是对象", str(ctx3.exception))

    def test_high_risk_needs_idempotency_key(self):
        with self.assertRaises(dsl.DslError) as ctx:
            dsl.validate_node(_node(risk="high"))
        self.assertIn("idempotency_key", str(ctx.exception))

    def test_high_risk_with_key_passes(self):
        self.assertTrue(dsl.validate_node(_node(risk="high", idempotency_key="order-{order_id}")))

    def test_missing_success_check_rejected(self):
        with self.assertRaises(dsl.DslError) as ctx:
            dsl.validate_node(_node(success_check=None))
        self.assertIn("success_check", str(ctx.exception))

    def test_unknown_on_error_rejected(self):
        with self.assertRaises(dsl.DslError):
            dsl.validate_node(_node(on_error="explode"))

    def test_builtin_kind_no_locator_needed(self):
        self.assertTrue(dsl.validate_node(_node(kind="wait.timeout", locator=None, params={"seconds": 5})))


class TestFlowValidation(unittest.TestCase):
    def _flow(self, steps=None, **kw):
        return {"name": "测试流程", "steps": steps or [_node()], **kw}

    def test_valid_flow_passes(self):
        self.assertTrue(dsl.validate_flow(self._flow()))

    def test_empty_name_rejected(self):
        with self.assertRaises(dsl.DslError):
            dsl.validate_flow({"name": "", "steps": [_node()]})

    def test_empty_steps_rejected(self):
        with self.assertRaises(dsl.DslError) as ctx:
            dsl.validate_flow({"name": "x", "steps": []})
        self.assertIn("至少一步", str(ctx.exception))

    def test_duplicate_step_id_rejected(self):
        with self.assertRaises(dsl.DslError) as ctx:
            dsl.validate_flow(self._flow(steps=[_node(nid="a"), _node(nid="a")]))
        self.assertIn("重复", str(ctx.exception))

    def test_irreversible_step_needs_flow_level(self):
        with self.assertRaises(dsl.DslError) as ctx:
            dsl.validate_flow(self._flow(steps=[_node(risk="irreversible", idempotency_key="k")]))
        self.assertIn("irreversible", str(ctx.exception))

    def test_json_roundtrip(self):
        flow = self._flow()
        text = dsl.flow_to_json(flow)
        back = dsl.flow_from_json(text)
        self.assertEqual(back["name"], "测试流程")


class TestActionMapping(unittest.TestCase):
    def test_browser_action_chain_maps(self):
        """2026-08-17 浏览器动作链上线：click/input/select 映射到浏览器工具的 click/type/choose。
        安全不变：授权闸（无 browser 权限照样拒）+ 后果闸（发布/支付/提交类文字引擎侧拦）。"""
        tool, args = actions.resolve_node(_node(kind="browser.click", locator=None, params={"text": "下一页"}))
        self.assertEqual(tool, "browser")
        self.assertEqual(args.get("action"), "click")
        self.assertEqual(args.get("text"), "下一页")
        # 点击文字也可从定位器取（录制器落的就是 locator）
        _t, a2 = actions.resolve_node(_node(kind="browser.click", locator={"nearby_text": "展开更多"}, params={}))
        self.assertEqual(a2.get("text"), "展开更多")
        # 输入：text/into/enter 全带
        _t, a3 = actions.resolve_node(_node(kind="browser.input", locator=None,
                                            params={"text": "关键词", "into": "搜索", "enter": True}))
        self.assertEqual(a3.get("action"), "type")
        self.assertEqual(a3.get("text"), "关键词")
        self.assertEqual(a3.get("into"), "搜索")
        self.assertTrue(a3.get("enter"))
        # 下拉选择
        _t, a4 = actions.resolve_node(_node(kind="browser.select", locator=None, params={"option": "按最新排序"}))
        self.assertEqual(a4.get("action"), "choose")
        self.assertEqual(a4.get("option"), "按最新排序")

    def test_browser_navigate_sends_action_open(self):
        """navigate 必须显式 action=open——不传等于从没打开网页、只读空白页（真机踩坑）。"""
        tool, args = actions.resolve_node(_node(
            kind="browser.navigate", locator=None, params={"url": "https://example.com"}))
        self.assertEqual(tool, "browser")
        self.assertEqual(args.get("action"), "open")
        self.assertEqual(args.get("url"), "https://example.com")

    def test_browser_scroll_up_negative_dy(self):
        tool, args = actions.resolve_node(_node(
            kind="browser.scroll", locator=None,
            params={"direction": "up", "amount": 400}))
        self.assertEqual(tool, "browser")
        self.assertEqual(args.get("dy"), -400)

    def test_file_write_maps_to_write_file(self):
        tool, args = actions.resolve_node(_node(
            kind="file.write", locator=None,
            params={"path": "D:/out/report.docx", "content": "Hello"}))
        self.assertEqual(tool, "write_file")
        self.assertEqual(args.get("path"), "D:/out/report.docx")

    def test_builtin_returns_none(self):
        tool, args = actions.resolve_node(_node(kind="wait.timeout", locator=None, params={"seconds": 3}))
        self.assertIsNone(tool)
        self.assertIsNone(args)

    def test_unmapped_kind_raises(self):
        with self.assertRaises(ValueError):
            actions.resolve_node({"kind": "alien.action"})

    def test_execute_step_success(self):
        """映射→执行→成功判定全链。"""
        def fake_tool(name, args):
            return ("订单已提交，编号 ORD-2026-001", {})
        node = _node(kind="file.read", locator=None, params={"path": "D:/x.txt"},
                     success_check={"contains": "ORD-"})
        result = actions.execute_step(node, run_tool_fn=fake_tool)
        self.assertEqual(result["status"], "succeeded")

    def test_execute_step_pending_check(self):
        """成功条件不含实际文本→pending_check（不虚报成功）。"""
        def fake_tool(name, args):
            return ("读取完成", {})
        node = _node(kind="file.read", locator=None, params={"path": "D:/x.txt"},
                     success_check={"contains": "订单号"})
        result = actions.execute_step(node, run_tool_fn=fake_tool)
        self.assertEqual(result["status"], "pending_check")

    def test_execute_step_failed(self):
        def fake_tool(name, args):
            raise RuntimeError("页面加载超时")
        node = _node(kind="file.read", locator=None, params={"path": "D:/x.txt"})
        result = actions.execute_step(node, run_tool_fn=fake_tool)
        self.assertEqual(result["status"], "failed")

    def test_execute_step_blocks_unresolved_placeholder_in_path(self):
        """X-11（2026-09-12）：路径参数带没解析的 ${…} 占位 → 这一步如实失败、工具绝不被调到
        （原先会真写出一个名叫「${output_path}」的垃圾文件）。"""
        called = []
        def fake_tool(name, args):
            called.append((name, args))
            return ("ok", {})
        node = _node(kind="file.write", locator=None, params={"path": "${output_path}", "content": "结案报告"})
        result = actions.execute_step(node, run_tool_fn=fake_tool)
        self.assertEqual(result["status"], "failed")
        self.assertEqual(called, [], "带未解析占位的路径绝不允许到达工具（绝不落垃圾件）")
        self.assertIn("没有值", result["detail"])
        self.assertIn("没执行", result["detail"])

    def test_execute_step_allows_unresolved_placeholder_in_text(self):
        """X-11 不误伤：文本参数（content）带占位原样放行是既定语义（后续 assert 如实失败、不编造）。"""
        seen = {}
        def fake_tool(name, args):
            seen.update(args)
            return ("已写入", {})
        node = _node(kind="file.write", locator=None, params={"path": "D:/ok.txt", "content": "前缀 ${没值的变量} 后缀"},
                     success_check={"contains": "已写入"})
        result = actions.execute_step(node, run_tool_fn=fake_tool)
        self.assertEqual(result["status"], "succeeded", "文本参数里的占位不拦（既定语义零回归）")
        self.assertIn("${没值的变量}", seen.get("content", ""), "文本占位原样透传（不编造、不静默吞）")

    def test_execute_step_browser_click_reaches_tool(self):
        """动作链真到工具层（2026-08-17）：browser.click 真调 browser 工具（不再只读拒绝）；
        未授权时照旧 failed+指路（授权闸不弱化）。"""
        seen = []

        def fake_tool(name, args):
            seen.append((name, args))
            return "已点击「下一页」。", {}

        node = _node(kind="browser.click", locator=None, params={"text": "下一页"})
        result = actions.execute_step(node, run_tool_fn=fake_tool)
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(seen[0][0], "browser")
        self.assertEqual(seen[0][1].get("action"), "click")
        # 授权闸：工具侧拒识 → 步骤 failed + 指路（不弱化）
        refused = actions.execute_step(node, run_tool_fn=lambda n, a: ("「browser」这项能力当前未开启或未授权、不可用。", {"refused": True}))
        self.assertEqual(refused["status"], "failed")
        self.assertIn("用户管理", refused["detail"])

    def test_action_chain_failure_receipt_is_failed(self):
        """动作链诚实失败回执绝不假成功（2026-08-17 真机：click 文字对不上回「没点成…」，
        非空文本被 not_empty 误判成功）。没点成/没打进/没选中 → failed、自救指路原样带上。"""
        node = _node(kind="browser.click", locator=None, params={"text": "不存在的按钮"})
        r = actions.execute_step(node, run_tool_fn=lambda n, a: ("没点成「不存在的按钮」——页面上多半没有正好这个文字。先用 action=links 看可点文字。", {}))
        self.assertEqual(r["status"], "failed")
        self.assertIn("没点成", r["detail"])
        self.assertIn("action=links", r["detail"], "自救指路要原样带上")
        # 正当的非空回执不误伤
        ok = actions.execute_step(node, run_tool_fn=lambda n, a: ("已点击「下一页」。", {}))
        self.assertEqual(ok["status"], "succeeded")


class TestSuccessCheck(unittest.TestCase):
    def test_contains(self):
        self.assertTrue(actions._match_success({"contains": "成功"}, "操作成功完成"))

    def test_not_empty(self):
        self.assertTrue(actions._match_success({"not_empty": True}, "有内容"))
        self.assertFalse(actions._match_success({"not_empty": True}, "  "))


if __name__ == "__main__":
    unittest.main()


class TestVariableDefaults(unittest.TestCase):
    """变量默认值（2026-08-18）：流程里声明 default → 对话/定时/API 触发没传时引擎侧照用（前端填参弹层也预填）；
    运行时实参永远优先；凭据型不落默认（防明文密码进 DSL）。"""

    def test_default_applies_when_not_passed(self):
        from owlagent_engine.rpa import runner as rpa_runner
        flow = {"id": "t_def", "name": "默认值门禁", "variables": {"秒数": {"default": "1"}},
                "steps": [{"id": "w1", "kind": "wait.timeout", "risk": "low", "params": {"seconds": "${秒数}"}}]}
        res = rpa_runner.run_flow(flow)
        self.assertEqual(res.status, "succeeded", "没传变量时用默认值替换（${秒数}→1），等待步必须真成功")

    def test_runtime_value_overrides_default(self):
        from owlagent_engine.rpa import runner as rpa_runner
        flow = {"id": "t_ovr", "name": "实参优先", "variables": {"秒数": {"default": "1"}},
                "steps": [{"id": "w1", "kind": "wait.timeout", "risk": "low", "params": {"seconds": "${秒数}"}}]}
        res = rpa_runner.run_flow(flow, variables={"秒数": "2"})
        self.assertEqual(res.status, "succeeded", "运行时实参覆盖默认值")
        self.assertEqual(res.input_vars.get("秒数"), "2", "入账的是实参不是默认值")
