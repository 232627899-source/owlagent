# -*- coding: utf-8 -*-
"""流程校验步不许「没核就判成功」（2026-09-26 自检：生成的草稿把期望写在 text 里，expected 落空，
执行时 "" in "" 恒真、这步判了成功，整单回执「全部成功」；第一步的「待核对」也被算进了成功）。钉死：
① 草稿校验：assert.text / assert.state / assert.count 必须给 expected；② AI 常写的 text / contains / value 自动挪进 expected；
③ 执行：expected 为空一律判失败；actual 不写＝核对上一步的回执；④ 有「待核对」步时回执不说「全部成功」，状态写中文。"""
import sys
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402  先导 tools（它会带出 rpatools；反过来先导 rpatools 会循环导入）
from owlagent_engine import rpatools  # noqa: E402
from owlagent_engine.rpa import runner  # noqa: E402
from owlagent_engine.rpa import store as rpa_store  # noqa: E402
from owlagent_engine.rpa.dsl import DslError, normalize_steps, validate_node  # noqa: E402
from tests.test_rpa_chat_tools import _TmpDataRoot  # noqa: E402


def _assert_step(params, kind="assert.text", sid="s2"):
    return {"id": sid, "kind": kind, "risk": "low", "params": params,
            "success_check": {"not_empty": True}, "on_error": "abort"}


class TestDraftValidation(unittest.TestCase):
    def test_assert_without_expected_is_rejected(self):
        for kind in ("assert.text", "assert.state", "assert.count"):
            with self.assertRaises(DslError) as cm:
                validate_node(_assert_step({"actual": "${last_output}"}, kind=kind))
            self.assertIn("expected", str(cm.exception))

    def test_ai_spellings_move_into_expected(self):
        out = normalize_steps([_assert_step({"text": "Example Domain"})])
        self.assertEqual(out[0]["params"], {"expected": "Example Domain"})
        validate_node(out[0])
        kept = normalize_steps([_assert_step({"expected": "甲", "text": "乙"})])
        self.assertEqual(kept[0]["params"]["expected"], "甲", "expected 给了就不动")

    def test_string_success_check_message_lists_the_usable_forms(self):
        with self.assertRaises(DslError) as cm:
            validate_node({"id": "s1", "kind": "browser.navigate", "risk": "low", "params": {"url": "https://a.com"},
                           "success_check": "页面标题非空", "on_error": "abort"})
        self.assertIn("contains", str(cm.exception))


class TestExecution(unittest.TestCase):
    def test_empty_expected_fails_instead_of_passing(self):
        r = runner._exec_builtin(_assert_step({"expected": "", "actual": ""}), {"last_output": ""})
        self.assertEqual(r["status"], "failed")
        self.assertIn("expected", r["detail"])

    def test_actual_defaults_to_last_output(self):
        ok = runner._exec_builtin(_assert_step({"expected": "Example Domain"}), {"last_output": "页面标题：Example Domain"})
        self.assertEqual(ok["status"], "succeeded")
        bad = runner._exec_builtin(_assert_step({"expected": "Example Domain"}), {"last_output": "404 Not Found"})
        self.assertEqual(bad["status"], "failed")

    def test_explicit_actual_is_used_even_when_empty(self):
        r = runner._exec_builtin(_assert_step({"expected": "好", "actual": ""}), {"last_output": "好"})
        self.assertEqual(r["status"], "failed", "写了 actual 就照写的核（变量解析成空也不改拿上一步回执冒充）")


class TestReceipt(unittest.TestCase):
    def test_unverified_steps_do_not_read_as_all_success(self):
        res = types.SimpleNamespace(status="succeeded", unverified=1, error="", steps=[
            {"kind": "browser.navigate", "status": "pending_check", "detail": "已打开"},
            {"kind": "assert.text", "status": "succeeded", "detail": "校验通过"},
        ])
        text = rpatools._rpa_run_receipt(res, {"name": "x"})
        self.assertFalse(text.startswith("全部成功"))
        self.assertIn("1 步", text.split("\n", 1)[0])
        self.assertIn("待核对", text)
        self.assertNotIn("pending_check", text)
        clean = types.SimpleNamespace(status="succeeded", unverified=0, error="", steps=[])
        self.assertTrue(rpatools._rpa_run_receipt(clean, {"name": "x"}).startswith("全部成功"))

    def test_stopped_run_says_so(self):
        """对话里跑流程时按了急停：照实说被停止，不能报成工具出错。"""
        res = types.SimpleNamespace(status="stopped", unverified=0, error="用户按了急停", steps=[
            {"kind": "browser.navigate", "status": "succeeded", "detail": "已打开"}])
        text = rpatools._rpa_run_receipt(res, {"name": "x"})
        self.assertTrue(text.startswith("被停止"))
        self.assertIn("用户按了急停", text)


class TestGenerateFlowEndToEnd(unittest.TestCase):
    def test_generate_with_text_key_is_saved_with_expected(self):
        with _TmpDataRoot() as ctx:
            out = tools.run_tool("rpa_generate_flow", {"name": "读网页并核对标题", "steps": [
                {"id": "s1", "kind": "browser.navigate", "risk": "low", "params": {"url": "https://example.com"},
                 "success_check": {"not_empty": True}, "on_error": "abort"},
                _assert_step({"text": "Example Domain"}),
            ]})
            self.assertIn("已保存", out[0])
            flow = [f for f in rpa_store.FlowStore(ctx.d).list_all() if f["name"] == "读网页并核对标题"][0]
            self.assertEqual(flow["steps"][1]["params"].get("expected"), "Example Domain")

    def test_generate_with_nothing_to_check_is_rejected(self):
        with _TmpDataRoot():
            out = tools.run_tool("rpa_generate_flow", {"name": "空校验", "steps": [_assert_step({}, sid="s1")]})
            self.assertIn("没通过校验", out[0])
            self.assertIn("expected", out[0])


if __name__ == "__main__":
    unittest.main()
