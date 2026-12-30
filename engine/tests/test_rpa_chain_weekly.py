# -*- coding: utf-8 -*-
"""RPA 链式触发 + 使用周报·引擎单测：
链式设置门禁（可设/可取消/目标不存在拒/自链拒/循环链拒/超 3 层拒·老流程无字段兼容）+ 周报统计真计量。"""
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.rpa import store, weekly  # noqa: E402


def _flow(name="链测流程"):
    return {
        "name": name, "risk_level": "low",
        "steps": [{"id": "s1", "kind": "wait.timeout", "risk": "low",
                   "params": {"seconds": 0.1}, "success_check": {"not_empty": True}, "on_error": "retry"}],
    }


def _tmp_store():
    d = tempfile.mkdtemp(prefix="oa_rpa_chain_")
    return store.FlowStore(d), d


class TestChainSetting(unittest.TestCase):
    def setUp(self):
        self.st, self.dir = _tmp_store()
        self.a = self.st.create(_flow("甲"))
        self.b = self.st.create(_flow("乙"))
        self.c = self.st.create(_flow("丙"))

    def tearDown(self):
        import shutil; shutil.rmtree(self.dir, ignore_errors=True)

    def test_set_and_clear(self):
        f = self.st.update(self.a["id"], {"on_success_flow": self.b["id"]})
        self.assertEqual(f.get("on_success_flow"), self.b["id"])
        self.assertEqual(self.st.get(self.a["id"]).get("on_success_flow"), self.b["id"])  # 真落盘
        f2 = self.st.update(self.a["id"], {"on_success_flow": ""})  # 空值＝取消链
        self.assertNotIn("on_success_flow", f2)
        self.assertNotIn("on_success_flow", self.st.get(self.a["id"]))

    def test_missing_target_rejected(self):
        with self.assertRaises(store.FlowStoreError) as cm:
            self.st.update(self.a["id"], {"on_success_flow": "rpa_nope"})
        self.assertIn("不存在", str(cm.exception))

    def test_self_chain_rejected(self):
        with self.assertRaises(store.FlowStoreError) as cm:
            self.st.update(self.a["id"], {"on_success_flow": self.a["id"]})
        self.assertIn("自己", str(cm.exception))

    def test_cycle_rejected(self):
        self.st.update(self.a["id"], {"on_success_flow": self.b["id"]})
        with self.assertRaises(store.FlowStoreError) as cm:
            self.st.update(self.b["id"], {"on_success_flow": self.a["id"]})  # B→A 绕回＝循环链
        self.assertIn("循环", str(cm.exception))

    def test_chain_depth_max_3(self):
        d = self.st.create(_flow("丁"))
        self.st.update(self.a["id"], {"on_success_flow": self.b["id"]})
        self.st.update(self.b["id"], {"on_success_flow": self.c["id"]})
        self.st.update(self.c["id"], {"on_success_flow": d["id"]})  # 甲→乙→丙→丁 恰 3 层可设
        e = self.st.create(_flow("戊"))
        with self.assertRaises(store.FlowStoreError) as cm:
            self.st.update(d["id"], {"on_success_flow": e["id"]})  # 第 4 层当场拒
        self.assertIn("3 层", str(cm.exception))

    def test_legacy_flow_without_field(self):
        # 老流程没有 on_success_flow 字段：普通改名等 patch 一切照旧（兼容不迁移）
        f = self.st.update(self.a["id"], {"name": "甲改"})
        self.assertNotIn("on_success_flow", f)
        self.assertEqual(f["name"], "甲改")


class TestWeeklyStats(unittest.TestCase):
    def setUp(self):
        self.st, self.dir = _tmp_store()

    def tearDown(self):
        import shutil; shutil.rmtree(self.dir, ignore_errors=True)

    def test_weekly_stats_measures(self):
        f1 = self.st.create(_flow("周报常跑"))
        f2 = self.st.create(_flow("周报常败"))
        _, end_ms = weekly._week_window()
        in_week = end_ms - 86400_000  # 上周内某刻
        out_week = end_ms + 1000  # 本周（不该计入）
        # f1 跑 3 次成 2 败 1；f2 跑 1 次必败（带失败步原因）＋ 1 次本周（不计）
        for i, st_ in enumerate(["succeeded", "succeeded", "stopped"]):
            self.st.record_run(f1["id"], {"status": st_, "started_at": in_week - i, "vision_calls": 2, "steps": []})
        self.st.record_run(f2["id"], {"status": "failed", "started_at": in_week - 1, "vision_calls": 0,
                                      "error": "", "steps": [{"status": "failed", "detail": "等待超时"}]})
        self.st.record_run(f2["id"], {"status": "failed", "started_at": in_week, "vision_calls": 1,
                                      "error": "", "steps": [{"status": "failed", "detail": "校验失败：期望「好」实际「坏」"}]})
        self.st.record_run(f2["id"], {"status": "succeeded", "started_at": out_week, "steps": []})
        # 最新一次失败的原因优先：校验失败那句（等待超时是上一次）
        s = weekly.weekly_stats(self.st)
        self.assertEqual(s["total"], 5)
        self.assertEqual(s["ok"], 2)
        self.assertEqual(s["failed"], 3)  # 1 个 stopped + 2 个 failed
        self.assertEqual(s["vision_calls"], 7)  # 2+2+2+1（本周那次不计）
        self.assertEqual(s["top"][0]["name"], "周报常跑")
        self.assertEqual(s["most_failed"]["count"], 2)
        self.assertIn("校验失败", s["most_failed"]["reason"])
        self.assertIn("周报常败", s["most_failed"]["name"])

    def test_weekly_empty(self):
        s = weekly.weekly_stats(self.st)
        self.assertEqual(s["total"], 0)
        self.assertIsNone(s["success_rate"])
        self.assertIsNone(s["most_failed"])

    def test_week_window_is_last_monday(self):
        start_ms, end_ms = weekly._week_window()
        start = time.localtime(start_ms / 1000)
        end = time.localtime(end_ms / 1000)
        self.assertEqual(start.tm_wday, 0)  # 周一
        self.assertEqual(end.tm_wday, 0)
        self.assertEqual(end_ms - start_ms, 7 * 86400 * 1000)


if __name__ == "__main__":
    unittest.main()
