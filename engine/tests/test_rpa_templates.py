# -*- coding: utf-8 -*-
"""RPA 插件模板（WP6）合同测试：列出/取用/实例化 + 每个模板的 DSL 必须过校验。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.rpa import templates, dsl  # noqa: E402


class TestTemplates(unittest.TestCase):
    def test_list_has_four_templates(self):
        items = templates.list_templates()
        self.assertEqual(len(items), 4)
        for t in items:
            for key in ("id", "name", "desc", "risk_level", "step_count", "variables"):
                self.assertIn(key, t, f"模板摘要缺字段 {key}")
            self.assertGreater(t["step_count"], 0)

    def test_get_existing(self):
        tpl = templates.get_template("tpl_daily_report")
        self.assertIsNotNone(tpl)
        self.assertEqual(tpl["name"], "每日数据报表")
        self.assertIn("steps", tpl)

    def test_get_missing_returns_none(self):
        self.assertIsNone(templates.get_template("tpl_no_such"))

    def test_instantiate_from_custom_dict(self):
        """一键存为模板（2026-08-18）：自定义模板 dict 与内置模板走同一条 instantiate_from 链路。"""
        tpl = {
            "id": "tpl_custom_x", "name": "团队模板", "desc": "由流程存成",
            "risk_level": "low",
            "variables": {"u": {"type": "string", "desc": "网址"}},
            "steps": [{"id": "s1", "kind": "browser.navigate", "risk": "low",
                       "params": {"url": "${u}"}, "success_check": {"not_empty": True}, "on_error": "retry"}],
        }
        flow = templates.instantiate_from(tpl, variables={"u": "https://example.com"})
        self.assertNotIn("id", flow)
        self.assertEqual(flow["name"], "团队模板")
        self.assertEqual(flow["steps"][0]["params"]["url"], "https://example.com")
        flow2 = templates.instantiate_from(tpl, variables={})
        self.assertEqual(flow2["steps"][0]["params"]["url"], "${u}")  # 没给值保留占位

    def test_every_template_passes_dsl_validation(self):
        """铁律：内置模板自身必须是合法 DSL——模板都过不了校验就绝不能上架。"""
        for t in templates.TEMPLATES:
            try:
                dsl.validate_flow(t)
            except dsl.DslError as e:
                self.fail(f"内置模板 {t['id']} 未通过 DSL 校验：{e}")

    def test_instantiate_replaces_variables(self):
        flow = templates.instantiate_template(
            "tpl_daily_report",
            variables={"login_url": "https://bi.example.com"},
            name_suffix="（市场部）")
        self.assertIsNotNone(flow)
        self.assertEqual(flow["name"], "每日数据报表（市场部）")
        self.assertEqual(flow["status"], "draft")
        self.assertEqual(flow["version"], 1)
        # 变量已被替换
        urls = [s["params"]["url"] for s in flow["steps"] if s["kind"] == "browser.navigate"]
        self.assertEqual(urls, ["https://bi.example.com"])
        # 登录这步是人工审批（2026-08-17 安全收口：账号密码绝不由流程代输入·csafety 同一闸）
        approvals = [s for s in flow["steps"] if s["kind"] == "approval.request"]
        self.assertTrue(approvals and "登录" in str(approvals[0]["params"].get("note", "")), "登录必须交给本人（人工审批步）")
        self.assertFalse(any(s["kind"] == "browser.input" for s in flow["steps"]), "模板里不许再有代输账号密码的步骤")

    def test_instantiate_does_not_mutate_template(self):
        before = templates.get_template("tpl_daily_report")
        templates.instantiate_template("tpl_daily_report", variables={"username": "x"})
        after = templates.get_template("tpl_daily_report")
        self.assertEqual(before, after)

    def test_instantiate_missing_returns_none(self):
        self.assertIsNone(templates.instantiate_template("tpl_no_such"))

    def test_instantiated_flow_passes_dsl_validation(self):
        """带全量变量实例化后的流程也必须是合法 DSL（可直接保存/校验/发布）。"""
        flow = templates.instantiate_template("tpl_competitor_check", variables={
            "competitor_urls": ["https://a.com", "https://b.com"]})
        try:
            dsl.validate_flow(flow)
        except dsl.DslError as e:
            self.fail(f"实例化流程未通过 DSL 校验：{e}")

    def test_instantiate_list_variable_keeps_type(self):
        """list 型变量整值替换必须保持 list 类型（回放引擎的循环靠真列表迭代）。"""
        flow = templates.instantiate_template("tpl_competitor_check", variables={
            "competitor_urls": ["https://a.com", "https://b.com"]})
        loop = flow["steps"][0]
        self.assertIsInstance(loop["params"]["list"], list)
        self.assertEqual(loop["params"]["list"], ["https://a.com", "https://b.com"])

    def test_competitor_check_produces_excel_via_make_document(self):
        """2026-08-18 扩容合同：竞品价格采集必须以 make_document 出 Excel（不再只写死文本文件）。"""
        flow = templates.instantiate_template("tpl_competitor_check", variables={
            "competitor_urls": ["https://a.com"]})
        docs = [s for s in flow["steps"] if s["kind"] == "plugin.call"
                and s["params"].get("tool") == "make_document"]
        self.assertTrue(docs, "模板必须含 make_document 步骤")
        self.assertEqual(docs[0]["params"]["args"].get("format"), "xlsx")
        self.assertTrue(docs[0].get("idempotency_key"), "出文件的步骤必须带幂等键")

    def test_customer_archive_template_shape(self):
        """2026-08-18 新增合同：客户资料归档＝read_folder 深读（截图识读）→ ai.generate 整理 → make_document 出 Word。"""
        flow = templates.instantiate_template("tpl_customer_archive", variables={
            "folder": "D:/资料/客户A", "customer_name": "客户A"})
        kinds = [s["kind"] for s in flow["steps"]]
        self.assertEqual(kinds, ["plugin.call", "ai.generate", "plugin.call"])
        tools = [s["params"]["tool"] for s in flow["steps"] if s["kind"] == "plugin.call"]
        self.assertEqual(tools, ["read_folder", "make_document"])
        last = flow["steps"][-1]["params"]["args"]
        self.assertEqual(last.get("format"), "docx")
        self.assertIn("客户A", last.get("title", ""))

    def test_no_high_risk_actions_in_templates(self):
        """安全合同：内置模板绝不出现 high/irreversible 步骤（高危动作不进模板）。"""
        for t in templates.TEMPLATES:
            for s in t["steps"]:
                self.assertIn(s.get("risk", "low"), ("low", "medium"),
                              f"模板 {t['id']} 的步骤 {s.get('id')} 风险级别过高：{s.get('risk')}")


class TestSubstitute(unittest.TestCase):
    """${变量} 解析的合同测试（整值保类型·插值·未提供保留原样）。"""

    def test_whole_ref_keeps_type(self):
        from owlagent_engine.rpa import runner
        out = runner.substitute("${items}", {"items": [1, 2, 3]})
        self.assertEqual(out, [1, 2, 3])

    def test_interpolation_inside_string(self):
        from owlagent_engine.rpa import runner
        out = runner.substitute("report-${date}.xlsx", {"date": "2026-08-16"})
        self.assertEqual(out, "report-2026-08-16.xlsx")

    def test_unknown_ref_kept_verbatim(self):
        from owlagent_engine.rpa import runner
        out = runner.substitute({"a": "${nope}", "b": ["${x}"]}, {})
        self.assertEqual(out, {"a": "${nope}", "b": ["${x}"]})

    def test_nested_dict_and_list(self):
        from owlagent_engine.rpa import runner
        node = {"params": {"url": "${u}", "list": "${items}"}, "locator": ["${sel}"]}
        out = runner.substitute(node, {"u": "https://x", "items": [1], "sel": "#btn"})
        self.assertEqual(out["params"]["url"], "https://x")
        self.assertEqual(out["params"]["list"], [1])
        self.assertEqual(out["locator"], ["#btn"])

    def test_coerce_list_variants(self):
        from owlagent_engine.rpa import runner
        self.assertEqual(runner.coerce_list(["a", "b"]), ["a", "b"])
        self.assertEqual(runner.coerce_list('["a","b"]'), ["a", "b"])
        self.assertEqual(runner.coerce_list("a, b ,c"), ["a", "b", "c"])
        self.assertEqual(runner.coerce_list("single"), ["single"])
        self.assertEqual(runner.coerce_list(None), [])


class TestRunnerVariablesAndLoop(unittest.TestCase):
    """回放引擎的变量解析 + 循环展开合同测试。"""

    def test_run_with_variables(self):
        from owlagent_engine.rpa import runner
        calls = []

        def fake_tool(name, args):
            calls.append((name, args))
            return (f"打开成功 {args.get('url', '')}", {})

        flow = {
            "name": "变量流程", "steps": [
                {"id": "s1", "kind": "browser.navigate", "risk": "low",
                 "params": {"url": "${login_url}"},
                 "success_check": {"not_empty": True}, "on_error": "abort"},
            ],
        }
        result = runner.run_flow(flow, run_tool_fn=fake_tool, variables={"login_url": "https://bi.example.com"})
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(calls[0][1]["url"], "https://bi.example.com")

    def test_loop_foreach_iterates_following_steps(self):
        from owlagent_engine.rpa import runner
        urls_seen = []

        def fake_tool(name, args):
            urls_seen.append(args.get("url", ""))
            return (f"页面内容 含 ¥ 价格", {})

        flow = {
            "name": "循环流程", "steps": [
                {"id": "s1", "kind": "loop.forEach", "risk": "low",
                 "params": {"list": ["https://a.com", "https://b.com", "https://c.com"], "var": "url"},
                 "success_check": {"not_empty": True}, "on_error": "abort"},
                {"id": "s2", "kind": "browser.navigate", "risk": "low",
                 "params": {"url": "${url}"},
                 "success_check": {"not_empty": True}, "on_error": "skip"},
                {"id": "s3", "kind": "assert.text", "risk": "low",
                 "params": {"expected": "¥", "actual": "${last_output}"},
                 "success_check": {"not_empty": True}, "on_error": "abort"},
            ],
        }
        result = runner.run_flow(flow, run_tool_fn=fake_tool)
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(urls_seen, ["https://a.com", "https://b.com", "https://c.com"])
        # 步骤记录含循环展开：1 个循环头 + 3×(navigate+assert) = 7 条
        self.assertEqual(len(result.steps), 7)
        for s in result.steps:
            self.assertNotEqual(s.get("status"), "failed")

    def test_loop_empty_list_skips_body(self):
        from owlagent_engine.rpa import runner
        ran = []

        def fake_tool(name, args):
            ran.append(name)
            return ("ok", {})

        flow = {
            "name": "空循环", "steps": [
                {"id": "s1", "kind": "loop.forEach", "risk": "low",
                 "params": {"list": [], "var": "url"},
                 "success_check": {"not_empty": True}, "on_error": "abort"},
                {"id": "s2", "kind": "browser.navigate", "risk": "low",
                 "params": {"url": "${url}"},
                 "success_check": {"not_empty": True}, "on_error": "skip"},
            ],
        }
        result = runner.run_flow(flow, run_tool_fn=fake_tool)
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(ran, [])  # 空列表 → 子步骤一个都不执行
        self.assertEqual(len(result.steps), 1)

    def test_loop_body_failure_abort_stops(self):
        from owlagent_engine.rpa import runner

        def fake_tool(name, args):
            if args.get("url") == "https://bad.com":
                raise RuntimeError("这一页打不开")
            return ("ok", {})

        flow = {
            "name": "循环失败", "steps": [
                {"id": "s1", "kind": "loop.forEach", "risk": "low",
                 "params": {"list": ["https://good.com", "https://bad.com", "https://never.com"], "var": "url"},
                 "success_check": {"not_empty": True}, "on_error": "abort"},
                {"id": "s2", "kind": "browser.navigate", "risk": "low",
                 "params": {"url": "${url}"},
                 "success_check": {"not_empty": True}, "on_error": "abort"},
            ],
        }
        result = runner.run_flow(flow, run_tool_fn=fake_tool)
        self.assertEqual(result.status, "failed")
        self.assertIn("打不开", result.error)

    def test_instantiated_template_runs_end_to_end(self):
        """铁律：实例化出来的流程必须真能被回放引擎跑通（模板→DSL→执行全链）。
        ai.generate 步骤需要真实模型链（无注入时如实失败），故本测试剥掉它只验浏览器采集链路；
        make_document 链路由 test_competitor_check_produces_excel_via_make_document 钉合同。"""
        from owlagent_engine.rpa import runner
        flow = templates.instantiate_template("tpl_competitor_check", variables={
            "competitor_urls": ["https://a.com", "https://b.com"]})
        flow["steps"] = [s for s in flow["steps"] if s["kind"] != "ai.generate"]

        def fake_tool(name, args):
            return (f"页面 ¥99 内容", {})

        result = runner.run_flow(flow, run_tool_fn=fake_tool)
        self.assertEqual(result.status, "succeeded")
        navigates = [s for s in result.steps if s["kind"] == "browser.navigate"]
        self.assertEqual(len(navigates), 2)

    def test_every_variable_referenced(self):
        """P1-02（黑盒报告）：模板声明的变量必须被步骤引用——wechat_target 式「声明了没人用」的虚假承诺不许再来。"""
        import json as _json
        for t in templates.TEMPLATES:
            blob = _json.dumps(t.get("steps") or [], ensure_ascii=False)
            for var in (t.get("variables") or {}):
                self.assertIn("${" + var + "}", blob, f"模板 {t['id']} 的变量 {var} 未被任何步骤引用")


if __name__ == "__main__":
    unittest.main(verbosity=2)
