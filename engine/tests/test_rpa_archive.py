# -*- coding: utf-8 -*-
"""RPA 流程归档·引擎单测（2026-08-18）：
归档/恢复往返真落盘·主列表与「已归档」两口径互不见·老流程无字段兼容（当未归档）·
链式指向归档流程被拒（中文提示先解链或换目标）·被人链指的流程归档被拒·
归档流程不能改不能跑（update 拒）·归档流程可删（整理动作）。"""
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.rpa import store  # noqa: E402


def _flow(name="归档测流程"):
    return {
        "name": name, "risk_level": "low",
        "steps": [{"id": "s1", "kind": "wait.timeout", "risk": "low",
                   "params": {"seconds": 0.1}, "success_check": {"not_empty": True}, "on_error": "retry"}],
    }


class TestArchive(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="oa_rpa_arch_")
        self.st = store.FlowStore(self.dir)
        self.a = self.st.create(_flow("甲"))
        self.b = self.st.create(_flow("乙"))

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_archive_and_unarchive_roundtrip(self):
        f = self.st.archive(self.a["id"])
        self.assertTrue(f.get("archived"))
        self.assertTrue(self.st.get(self.a["id"]).get("archived"))  # 真落盘
        # 主列表不见、归档口径可见
        main_ids = [x["id"] for x in self.st.list_all()]
        arch_ids = [x["id"] for x in self.st.list_all(archived=True)]
        self.assertNotIn(self.a["id"], main_ids)
        self.assertIn(self.a["id"], arch_ids)
        self.assertIn(self.b["id"], main_ids)
        # 重复归档被拒
        with self.assertRaises(store.FlowStoreError) as cm:
            self.st.archive(self.a["id"])
        self.assertIn("已经", str(cm.exception))
        # 恢复：一键回主列表（archived 字段摘掉·老格式回归）
        r = self.st.unarchive(self.a["id"])
        self.assertNotIn("archived", r)
        self.assertIn(self.a["id"], [x["id"] for x in self.st.list_all()])
        self.assertEqual([], self.st.list_all(archived=True))
        with self.assertRaises(store.FlowStoreError):
            self.st.unarchive(self.a["id"])  # 没归档过的恢复被拒

    def test_legacy_flow_without_field_is_active(self):
        # 老流程盘上没有 archived 字段（绝不迁移）→ 读出来当「未归档」，出现在主列表
        import json
        p = self.st._file(self.a["id"])
        raw = json.loads(p.read_text(encoding="utf-8"))
        raw.pop("archived", None)
        p.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
        self.assertIsNone(self.st.get(self.a["id"]).get("archived"))
        self.assertIn(self.a["id"], [x["id"] for x in self.st.list_all()])
        self.assertEqual([], self.st.list_all(archived=True))

    def test_chain_to_archived_rejected(self):
        self.st.archive(self.b["id"])
        with self.assertRaises(store.FlowStoreError) as cm:
            self.st.update(self.a["id"], {"on_success_flow": self.b["id"]})
        self.assertIn("已归档", str(cm.exception))
        self.assertIn("恢复", str(cm.exception))  # 提示里讲清出路（恢复它或换目标）
        self.assertNotIn("on_success_flow", self.st.get(self.a["id"]))  # 没设上

    def test_archive_flow_that_is_chained_to_rejected(self):
        self.st.update(self.a["id"], {"on_success_flow": self.b["id"]})
        with self.assertRaises(store.FlowStoreError) as cm:
            self.st.archive(self.b["id"])
        self.assertIn("链式指向", str(cm.exception))  # 先解链或换目标
        # 解链后可归档
        self.st.update(self.a["id"], {"on_success_flow": ""})
        self.assertTrue(self.st.archive(self.b["id"]).get("archived"))

    def test_archived_flow_cannot_update_but_can_delete(self):
        self.st.archive(self.a["id"])
        with self.assertRaises(store.FlowStoreError) as cm:
            self.st.update(self.a["id"], {"name": "改名"})
        self.assertIn("恢复", str(cm.exception))
        # 归档流程可删（整理动作·不受生命周期「先停用+归档」限制）
        self.assertTrue(self.st.delete(self.a["id"]))
        self.assertIsNone(self.st.get(self.a["id"]))

    def test_update_cannot_set_archived_field(self):
        # archived 只能走 archive/unarchive 专用口，update 里塞了也被摘掉
        f = self.st.update(self.a["id"], {"archived": True})
        self.assertNotIn("archived", f)


if __name__ == "__main__":
    unittest.main()
