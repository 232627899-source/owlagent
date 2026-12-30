# -*- coding: utf-8 -*-
"""RWR-M16 · 计划版本与原子切换合同测试：四阶段·原子切换·乐观锁·在飞 Run 用旧修订。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.runtime.config_switcher import ConfigSwitcher, RevisionState  # noqa: E402


class TestFourPhaseLifecycle(unittest.TestCase):
    def test_create_verify_stage_select(self):
        cs = ConfigSwitcher()
        pv = cs.create({"model": "doubao", "tools": ["web_search"]})
        self.assertEqual(pv.state, RevisionState.DRAFT)

        cs.verify(pv.revision_id)
        self.assertEqual(pv.state, RevisionState.VERIFIED)

        cs.stage(pv.revision_id)
        self.assertEqual(pv.state, RevisionState.STAGED)

        r = cs.select(pv.revision_id)
        self.assertEqual(r["selected"], pv.revision_id)
        self.assertEqual(pv.state, RevisionState.SELECTED)
        self.assertEqual(cs.current_selection().revision_id, pv.revision_id)

    def test_verify_with_validator_rejects_bad_config(self):
        cs = ConfigSwitcher()
        pv = cs.create({"model": "", "tools": []})
        def validate(cfg):
            errs = []
            if not cfg.get("model"):
                errs.append("model 不能为空")
            if not cfg.get("tools"):
                errs.append("tools 至少要有一个")
            return errs
        with self.assertRaises(ValueError) as ctx:
            cs.verify(pv.revision_id, validator=validate)
        self.assertIn("model", str(ctx.exception))
        self.assertIn("tools", str(ctx.exception))

    def test_cannot_skip_phases(self):
        """跳阶段拒绝：DRAFT 直接 select → 拒；DRAFT 直接 stage → 拒。"""
        cs = ConfigSwitcher()
        pv = cs.create({"x": 1})
        with self.assertRaises(ValueError):
            cs.select(pv.revision_id)
        with self.assertRaises(ValueError):
            cs.stage(pv.revision_id)


class TestAtomicSwitch(unittest.TestCase):
    def test_inflight_run_keeps_old_revision(self):
        """在飞 Run 用创建时固定的旧修订——切换后不影响它。"""
        cs = ConfigSwitcher()
        v1 = cs.create({"model": "旧模型", "temperature": 0.7})
        cs.verify(v1.revision_id)
        cs.stage(v1.revision_id)
        cs.select(v1.revision_id)

        # 在飞 Run 创建时冻结 v1
        run_frozen = cs.current_selection()

        # 切到 v2
        v2 = cs.create({"model": "新模型", "temperature": 0.9})
        cs.verify(v2.revision_id)
        cs.stage(v2.revision_id)
        cs.select(v2.revision_id)

        # 新 Run 读的是 v2
        self.assertEqual(cs.current_selection().config["model"], "新模型")
        # 但在飞 Run 冻结的 v1 **不变**（get 按 ID 取——即使 v1 已退役）
        self.assertEqual(run_frozen.config["model"], "旧模型")
        self.assertEqual(cs.get(v1.revision_id).state, RevisionState.ARCHIVED)
        self.assertEqual(cs.get(v1.revision_id).config["model"], "旧模型", "退役修订照常可读（在飞 Run 引用）")

    def test_config_snapshot_immutable(self):
        """修订的 config 是冻结快照——后续改原 dict 不影响修订。"""
        cs = ConfigSwitcher()
        original = {"model": "A", "nested": {"x": 1}}
        pv = cs.create(original)
        original["model"] = "B"  # 改原 dict
        original["nested"]["x"] = 999  # 改嵌套
        self.assertEqual(pv.config["model"], "A", "浅层不受影响")
        self.assertEqual(pv.config["nested"]["x"], 1, "深层也不受影响（深拷贝）")


class TestOptimisticLock(unittest.TestCase):
    def test_cas_conflict_detected(self):
        """乐观锁：两个调用方同时读 selected=A → 第一个切到 B → 第二个也试图切到 C → CAS 冲突拒。"""
        cs = ConfigSwitcher()
        va = cs.create({"tag": "A"})
        cs.verify(va.revision_id)
        cs.stage(va.revision_id)
        cs.select(va.revision_id)

        vb = cs.create({"tag": "B"})
        cs.verify(vb.revision_id)
        cs.stage(vb.revision_id)
        vc = cs.create({"tag": "C"})
        cs.verify(vc.revision_id)
        cs.stage(vc.revision_id)

        # 两个调用方都读到当前是 va
        expected = cs.current_selection().revision_id  # 双方都读到这里

        # 第一个切到 B（成功——expected 匹配）
        cs.select(vb.revision_id, expected_selection=expected)

        # 第二个也试图切到 C（expected 还是 va——但实际已是 vb → CAS 冲突）
        with self.assertRaises(ValueError) as ctx:
            cs.select(vc.revision_id, expected_selection=expected)
        self.assertIn("冲突", str(ctx.exception))

    def test_select_without_expected_works_first_time(self):
        """首切不带 expected → 直接切（没有旧值可比）。"""
        cs = ConfigSwitcher()
        pv = cs.create({"x": 1})
        cs.verify(pv.revision_id)
        cs.stage(pv.revision_id)
        r = cs.select(pv.revision_id)  # 不带 expected
        self.assertEqual(r["selected"], pv.revision_id)


class TestArchive(unittest.TestCase):
    def test_archive_non_selected(self):
        cs = ConfigSwitcher()
        v1 = cs.create({"v": 1})
        cs.verify(v1.revision_id)
        cs.stage(v1.revision_id)
        cs.select(v1.revision_id)
        v2 = cs.create({"v": 2})
        cs.verify(v2.revision_id)
        cs.stage(v2.revision_id)
        # v2 未被选中 → 可以退役
        cs.archive(v2.revision_id)
        self.assertEqual(v2.state, RevisionState.ARCHIVED)

    def test_cannot_archive_selected(self):
        """当前选中的不能退役——先切到别的。"""
        cs = ConfigSwitcher()
        v1 = cs.create({"v": 1})
        cs.verify(v1.revision_id)
        cs.stage(v1.revision_id)
        cs.select(v1.revision_id)
        with self.assertRaises(ValueError):
            cs.archive(v1.revision_id)

    def test_version_numbers_increment(self):
        cs = ConfigSwitcher()
        v1 = cs.create({"n": 1})
        v2 = cs.create({"n": 2})
        v3 = cs.create({"n": 3})
        self.assertEqual(v1.version, 1)
        self.assertEqual(v2.version, 2)
        self.assertEqual(v3.version, 3)


if __name__ == "__main__":
    unittest.main()
