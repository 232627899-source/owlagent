# -*- coding: utf-8 -*-
"""rpa/repair.py 失败步骤修复闭环（离线确定性）：
· 正常：模型回带围栏/废话的 JSON 都解析得出、安全闸放行、validate_node 过；
· 安全闸：风险升高 → 拒；幂等/失败策略被 AI 改动 → 拒收该字段沿用原值并明说；步骤 id 被改 → 还原；
· 诚实边界：模型弃修（give_up）/解析不出 JSON/输出非法 DSL（validate_node 不过）→ ok=False 如实拒，绝不硬造。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.rpa import repair  # noqa: E402


def _step():
    return {
        "id": "s1",
        "kind": "browser.click",
        "params": {"text": "提交"},
        "risk": "medium",
        "idempotency_key": "order-20260818-001",
        "on_error": "abort",
        "success_check": {"text_contains": "成功"},
    }


def _llm_returning(obj_or_text):
    def fn(system, prompt):
        if isinstance(obj_or_text, str):
            return obj_or_text
        import json
        return json.dumps(obj_or_text, ensure_ascii=False)
    return fn


class TestParseRepair(unittest.TestCase):
    def test_plain_json(self):
        r = repair.parse_repair('{"kind": "browser.click"}')
        self.assertEqual(r["kind"], "browser.click")

    def test_fenced_and_noisy(self):
        r = repair.parse_repair('修复建议：\n```json\n{"kind": "browser.click"}\n```\n以上。')
        self.assertEqual(r["kind"], "browser.click")

    def test_garbage_returns_none(self):
        self.assertIsNone(repair.parse_repair("我没把握修好"))
        self.assertIsNone(repair.parse_repair(""))
        self.assertIsNone(repair.parse_repair(None))
        self.assertIsNone(repair.parse_repair("[1,2,3]"))


class TestSanitizeRepair(unittest.TestCase):
    def test_happy_path_passes_validate(self):
        merged, warns = repair.sanitize_repair(_step(), {
            "id": "s1", "kind": "browser.click", "params": {"text": "确 定"},
            "risk": "medium", "idempotency_key": "order-20260818-001",
            "on_error": "abort", "success_check": {"text_contains": "成功"},
        })
        self.assertEqual(merged["params"]["text"], "确 定")
        self.assertEqual(warns, [])

    def test_validate_node_rejects_bad_suggestion(self):
        # 修复建议缺 success_check → validate_node 不过 → 拒收（绝不硬造存不进去的步骤）
        bad = {"id": "s1", "kind": "browser.click", "params": {"text": "提交"}, "risk": "low"}
        with self.assertRaises(repair.RepairRejected) as cm:
            repair.sanitize_repair(_step(), bad)
        self.assertIn("success_check", str(cm.exception))

    def test_risk_elevation_rejected(self):
        with self.assertRaises(repair.RepairRejected) as cm:
            repair.sanitize_repair(_step(), {**_step(), "risk": "high"})
        self.assertIn("风险", str(cm.exception))

    def test_risk_decrease_allowed(self):
        merged, _ = repair.sanitize_repair(_step(), {**_step(), "risk": "low"})
        self.assertEqual(merged["risk"], "low")

    def test_unknown_risk_rejected(self):
        with self.assertRaises(repair.RepairRejected):
            repair.sanitize_repair(_step(), {**_step(), "risk": "extreme"})

    def test_protected_fields_rejected_and_restored(self):
        merged, warns = repair.sanitize_repair(_step(), {
            **_step(),
            "idempotency_key": "ai-forged-key",
            "on_error": "skip",
        })
        self.assertEqual(merged["idempotency_key"], "order-20260818-001")
        self.assertEqual(merged["on_error"], "abort")
        self.assertTrue(any("idempotency_key" in w for w in warns))
        self.assertTrue(any("on_error" in w for w in warns))

    def test_id_change_restored(self):
        merged, warns = repair.sanitize_repair(_step(), {**_step(), "id": "s999"})
        self.assertEqual(merged["id"], "s1")
        self.assertTrue(any("ID" in w for w in warns))

    def test_give_up_rejected(self):
        with self.assertRaises(repair.RepairRejected):
            repair.sanitize_repair(_step(), {"give_up": True, "reason": "信息不足"})

    def test_non_dict_rejected(self):
        with self.assertRaises(repair.RepairRejected):
            repair.sanitize_repair(_step(), None)


class TestRepairStep(unittest.TestCase):
    def test_happy_path(self):
        r = repair.repair_step(_step(), "点击后没出现「成功」", _llm_returning({
            "id": "s1", "kind": "browser.click", "params": {"text": "确定提交"},
            "risk": "medium", "idempotency_key": "order-20260818-001",
            "on_error": "abort", "success_check": {"text_contains": "成功"},
        }))
        self.assertTrue(r["ok"])
        self.assertEqual(r["step"]["params"]["text"], "确定提交")
        self.assertIn("确定提交", r["step"]["params"]["text"])

    def test_prompt_carries_step_and_error(self):
        seen = {}

        def fn(system, prompt):
            seen["prompt"] = prompt
            return '{"give_up": true, "reason": "x"}'
        r = repair.repair_step(_step(), "超时没点到", fn)
        self.assertIn("browser.click", seen["prompt"])
        self.assertIn("超时没点到", seen["prompt"])
        self.assertFalse(r["ok"])

    def test_model_gives_up_honest(self):
        r = repair.repair_step(_step(), "err", _llm_returning({"give_up": True, "reason": "错误原因看不懂"}))
        self.assertFalse(r["ok"])
        self.assertIn("看不懂", r["error"])

    def test_non_json_output_honest(self):
        r = repair.repair_step(_step(), "err", _llm_returning("抱歉，我修不了这步"))
        self.assertFalse(r["ok"])
        self.assertIn("解析不出", r["error"])

    def test_bad_suggestion_rejected_by_validate(self):
        # 修复建议本身是非法 DSL（缺 success_check）→ validate_node 拒 → ok=False
        bad = {k: v for k, v in _step().items() if k != "success_check"}
        r = repair.repair_step(_step(), "err", _llm_returning(bad))
        self.assertFalse(r["ok"])
        self.assertIn("DSL", r["error"])

    def test_no_llm_honest(self):
        r = repair.repair_step(_step(), "err", None)
        self.assertFalse(r["ok"])

    def test_llm_raises_honest(self):
        def boom(s, p):
            raise RuntimeError("模型超时")
        r = repair.repair_step(_step(), "err", boom)
        self.assertFalse(r["ok"])
        self.assertIn("超时", r["error"])


if __name__ == "__main__":
    unittest.main()
