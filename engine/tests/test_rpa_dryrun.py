# -*- coding: utf-8 -*-
"""RPA 干跑（dry run）合同测试：按执行顺序推演·绝不执行动作·变量替换与真跑同一口径。"""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.rpa import dryrun  # noqa: E402


def _node(kind="assert.state", nid="n1", risk="low", **kw):
    n = {
        "id": nid, "kind": kind, "risk": risk,
        "success_check": {"not_empty": True},
        "on_error": "abort",
        "params": {"expected": "ok", "actual": "ok"},
        **kw,
    }
    return n


def _flow(steps, name="干跑测试流程", variables=None):
    f = {"name": name, "risk_level": "low", "steps": steps}
    if variables:
        f["variables"] = variables
    return f


class TestDryRun(unittest.TestCase):
    def test_valid_flow_all_passed(self):
        r = dryrun.dry_run(_flow([_node(), _node(nid="n2")]))
        self.assertEqual(r["total"], 2)
        self.assertEqual(r["issues"], 0)
        self.assertTrue(all(s["status"] == "passed" for s in r["steps"]))

    def test_no_side_effects_never_calls_tools(self):
        """铁律：干跑绝不执行任何动作——patch 动作网关与工具注册表，被调到即失败。"""
        with patch("owlagent_engine.rpa.actions.execute_step", side_effect=AssertionError("干跑竟真执行了动作")):
            r = dryrun.dry_run(_flow([_node(kind="browser.click", nid="b1",
                                            params={"text": "保存"}, locator={"nearby_text": "保存"})]))
        self.assertEqual(r["issues"], 0)

    def test_unknown_kind_flagged_in_chinese(self):
        r = dryrun.dry_run(_flow([_node(kind="not.a.kind")]))
        self.assertEqual(r["issues"], 1)
        self.assertIn("未知 kind", r["steps"][0]["notes"][0])

    def test_unresolved_variable_flagged(self):
        r = dryrun.dry_run(_flow([_node(nid="v1", params={"expected": "${不存在}", "actual": "ok"})]))
        self.assertEqual(r["issues"], 1)
        self.assertTrue(any("不存在" in n and "没有值" in n for n in r["steps"][0]["notes"]))

    def test_variable_resolves_with_default_and_input(self):
        # 流程默认值能解析；实参覆盖默认值（与 runner 同口径：实参优先）
        f = _flow([_node(nid="v1", params={"expected": "${查询词}", "actual": "ok"})],
                  variables={"查询词": {"type": "text", "default": "默认词"}})
        r1 = dryrun.dry_run(f)
        self.assertEqual(r1["issues"], 0)
        self.assertIn("expected=默认词", r1["steps"][0]["params_brief"])
        r2 = dryrun.dry_run(f, variables={"查询词": "实参词"})
        self.assertIn("expected=实参词", r2["steps"][0]["params_brief"])

    def test_credential_default_not_used(self):
        # 凭据型变量默认值不落（防明文·与 runner 同口径）→ 干跑如实报没值
        f = _flow([_node(nid="c1", params={"expected": "${密码}", "actual": "ok"})],
                  variables={"密码": {"type": "credential", "default": "明文不该来"}})
        r = dryrun.dry_run(f)
        self.assertEqual(r["issues"], 1)
        self.assertTrue(any("密码" in n and "没有值" in n for n in r["steps"][0]["notes"]))

    def test_loop_expansion_by_order(self):
        steps = [
            _node(kind="loop.forEach", nid="L", params={"list": "a, b, c", "var": "item"},
                  success_check={"not_empty": True}),
            _node(nid="body", params={"expected": "${item}", "actual": "ok"}),
        ]
        r = dryrun.dry_run(_flow(steps))
        # 1 个循环节 + 3 项 × 1 个子步骤 = 4 行推演
        self.assertEqual(r["total"], 4)
        self.assertEqual(r["issues"], 0)

    def test_condition_guard_skips_next(self):
        steps = [
            _node(kind="condition.if", nid="c", params={"actual": "abc", "check": "contains", "value": "xyz"}),
            _node(nid="after"),
        ]
        r = dryrun.dry_run(_flow(steps))
        self.assertEqual(r["total"], 2)
        self.assertTrue(any("跳过" in n for n in r["steps"][1]["notes"]))

    def test_disabled_step_marked_skipped(self):
        r = dryrun.dry_run(_flow([_node(nid="d1", disabled=True), _node(nid="d2")]))
        self.assertTrue(any("禁用" in n for n in r["steps"][0]["notes"]))
        self.assertEqual(r["issues"], 0)

    def test_high_risk_called_out(self):
        r = dryrun.dry_run(_flow([_node(nid="h1", risk="high", idempotency_key="k1")]))
        self.assertTrue(any("高危" in n for n in r["steps"][0]["notes"]))

    def test_subprocess_inlined_via_loader(self):
        sub = _flow([_node(nid="sub1")], name="子流程A")
        steps = [_node(kind="subprocess.call", nid="sp", params={"flow": "子流程A"})]
        r = dryrun.dry_run(_flow(steps), flow_loader=lambda ref: sub if ref == "子流程A" else None)
        self.assertEqual(r["total"], 2)  # 调用步 + 内联子步骤
        self.assertEqual(r["issues"], 0)

    def test_subprocess_not_found_flagged(self):
        r = dryrun.dry_run(_flow([_node(kind="subprocess.call", nid="sp", params={"flow": "没有的"})]),
                           flow_loader=lambda ref: None)
        self.assertEqual(r["issues"], 1)
        self.assertTrue(any("找不到子流程" in n for n in r["steps"][0]["notes"]))

    def test_plugin_call_unknown_tool_flagged(self):
        r = dryrun.dry_run(_flow([_node(kind="plugin.call", nid="p1",
                                        params={"tool": "绝对不存在的工具_xyz", "args": {}})]))
        self.assertEqual(r["issues"], 1)
        self.assertTrue(any("不在引擎工具注册表" in n for n in r["steps"][0]["notes"]))

    def test_locator_resolved_to_empty_flagged(self):
        # browser.scroll 需要定位器；${} 没值 → 替换后定位器空 → 干跑发现问题
        r = dryrun.dry_run(_flow([_node(kind="browser.scroll", nid="sc",
                                        locator={"nearby_text": "${锚文本}"})]))
        self.assertEqual(r["issues"], 1)
        self.assertTrue(any("定位器" in n and "没有值" in n for n in r["steps"][0]["notes"]))

    def test_builtin_wait_and_approval_notes(self):
        r = dryrun.dry_run(_flow([
            _node(kind="wait.timeout", nid="w1", params={"seconds": 2}),
            _node(kind="approval.request", nid="a1", params={"reason": "确认下单"}),
        ]))
        self.assertEqual(r["issues"], 0)
        self.assertTrue(any("暂停" in n for n in r["steps"][1]["notes"]))


if __name__ == "__main__":
    unittest.main()
