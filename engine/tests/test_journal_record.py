# -*- coding: utf-8 -*-
"""RWR-R07 · JournalRecord 合同测试（引擎 Python 侧）——用同一份 v1.json，
与 TypeScript 侧产生**相同结果**（合法全过·非法全拒·版本拒·序号单调·recordId 幂等·前向兼容）。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.runtime import journal_record as jr  # noqa: E402


class TestJournalRecordContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fx = jr.load_shared_fixture()

    def test_valid_records_all_pass(self):
        ok, errors = jr.validate_stream(self.fx["valid"])
        self.assertTrue(ok, f"14 条合法记录应全过，实际错：{errors}")
        self.assertGreaterEqual(len(self.fx["valid"]), 13, "至少 13 条（覆盖全部 kind）")

    def test_invalid_records_all_rejected(self):
        for item in self.fx["invalid"]:
            rec = {**item["record"], "version": jr.JOURNAL_VERSION}
            ok, err = jr.validate_record(rec)
            self.assertFalse(ok, f"应拒（{item['reason']}）")
            self.assertTrue(err, "拒绝必须带原因")

    def test_version_rejection(self):
        base = self.fx["valid"][0]
        for bad in [0, 2, None, "1"]:
            ok, _ = jr.validate_record({**base, "version": bad})
            self.assertFalse(ok, f"version={bad} 应拒")

    def test_ordinal_monotonic_and_idempotent(self):
        stream = []
        r1 = {**self.fx["valid"][0], "recordId": "r1", "ordinal": 1}
        r2 = {**self.fx["valid"][0], "recordId": "r2", "ordinal": 2}
        ok, appended, _ = jr.append_to_stream(stream, r1)
        self.assertTrue(ok); self.assertTrue(appended)
        ok, appended, _ = jr.append_to_stream(stream, r2)
        self.assertTrue(ok); self.assertTrue(appended)
        # 跳号
        ok, _, err = jr.append_to_stream(stream, {**self.fx["valid"][0], "recordId": "r3", "ordinal": 4})
        self.assertFalse(ok); self.assertIn("序号", err)
        # 倒退
        ok, _, _ = jr.append_to_stream(stream, {**self.fx["valid"][0], "recordId": "r3", "ordinal": 1})
        self.assertFalse(ok)
        # recordId 幂等（重放安全·不追加不报错）
        ok, appended, _ = jr.append_to_stream(stream, {**self.fx["valid"][0], "recordId": "r1", "ordinal": 2})
        self.assertTrue(ok); self.assertFalse(appended)
        self.assertEqual(len(stream), 2)
        # 恰好 +1
        ok, appended, _ = jr.append_to_stream(stream, {**self.fx["valid"][0], "recordId": "r3", "ordinal": 3})
        self.assertTrue(ok); self.assertTrue(appended)
        self.assertEqual(len(stream), 3)

    def test_forward_compatible_unknown_fields_preserved(self):
        rec = self.fx["valid"][-1]  # 最后一条带 futureField
        self.assertIn("futureField", rec, "共享样例最后一条应带未知字段")
        ok, _ = jr.validate_record(rec)
        self.assertTrue(ok, "未知可选字段不拒（前向兼容）")
        self.assertEqual(rec["futureField"], "未知字段——前向兼容·保留不丢")

    def test_all_13_kinds_covered(self):
        kinds_seen = {r["kind"] for r in self.fx["valid"]}
        for k in jr.KINDS:
            self.assertIn(k, kinds_seen, f"缺少 kind 样例：{k}")
        self.assertEqual(len(jr.KINDS), 13)

    def test_both_sides_same_result(self):
        """双端一致性：Python 侧的合法/非法判定必须与 TS 侧样例的 valid/invalid 分组完全一致（同一份 fixture 做仲裁）。"""
        ok, errors = jr.validate_stream(self.fx["valid"])
        self.assertTrue(ok, f"合法组应全过：{errors}")
        for item in self.fx["invalid"]:
            ok2, _ = jr.validate_record({**item["record"], "version": jr.JOURNAL_VERSION})
            self.assertFalse(ok2)


if __name__ == "__main__":
    unittest.main()
