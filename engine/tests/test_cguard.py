# -*- coding: utf-8 -*-
"""门禁：篇19「操作电脑·进展守卫与动作上限」cguard —— 防打转、防跑飞、到点收手。纯逻辑、零 I/O。
重点钉：① 步数上限到点收手；② 连续重复同一动作判"打转"；③ 改动类动作做完屏幕没变判"无进展"
（且 wait/observe 等非改动类、未提供屏幕签名、屏幕在变 都不误判）；④ 判停后保持停、reset 后清零；⑤ 各种脏参数不崩。
"""
import unittest

from owlagent_engine import cguard


def _click(pt):
    return ("click", {"point": pt})


class TestStepCap(unittest.TestCase):
    def test_under_cap_ok(self):
        g = cguard.ActionGuard(max_steps=5)
        for i in range(4):
            r = g.record("click", {"point": [i, i]})   # 各不相同、屏幕不传
            self.assertFalse(r["stop"], "第%d步不该停" % (i + 1))
        self.assertEqual(g.count, 4)

    def test_hits_cap_stops(self):
        g = cguard.ActionGuard(max_steps=5)
        last = None
        for i in range(5):
            last = g.record("click", {"point": [i, i]})
        self.assertTrue(last["stop"])
        self.assertEqual(last["kind"], "over_steps")
        self.assertIn("步数上限", last["reason"])

    def test_should_stop_reflects(self):
        g = cguard.ActionGuard(max_steps=2)
        g.record("click", {"point": [1, 1]})
        g.record("click", {"point": [2, 2]})
        stop, reason = g.should_stop()
        self.assertTrue(stop)
        self.assertTrue(reason)


class TestLooping(unittest.TestCase):
    def test_same_action_repeated_is_looping(self):
        g = cguard.ActionGuard(max_repeat=4)
        r = None
        for _ in range(4):
            r = g.record("click", {"point": [5, 5]})   # 同一个点、屏幕不传(避免被无进展先截)
        self.assertTrue(r["stop"])
        self.assertEqual(r["kind"], "looping")

    def test_different_actions_not_looping(self):
        g = cguard.ActionGuard(max_repeat=3)
        for i in range(6):
            r = g.record("click", {"point": [i, i]})   # 坐标都不同
            self.assertFalse(r["stop"])

    def test_point_rounding_counts_as_same(self):
        g = cguard.ActionGuard(max_repeat=2)
        g.record("click", {"point": [5.0, 5.0]})
        r = g.record("click", {"point": [5, 5]})       # 取整后同一个点
        self.assertTrue(r["stop"])
        self.assertEqual(r["kind"], "looping")


class TestNoProgress(unittest.TestCase):
    def test_mutating_same_screen_is_no_progress(self):
        g = cguard.ActionGuard(max_idle=3, max_repeat=99)   # 抬高 repeat 以单独验无进展
        r = None
        for i in range(3):
            r = g.record("click", {"point": [i, i]}, screen_signature="SAME")  # 点不同→不算打转
        self.assertTrue(r["stop"])
        self.assertEqual(r["kind"], "no_progress")

    def test_screen_changing_not_no_progress(self):
        g = cguard.ActionGuard(max_idle=3, max_repeat=99)
        for i in range(5):
            r = g.record("click", {"point": [i, i]}, screen_signature="S%d" % i)
            self.assertFalse(r["stop"])

    def test_observe_same_screen_not_no_progress(self):
        # 非改动类（看屏幕 / 等待）屏幕不变是正常的，不该判无进展。
        g = cguard.ActionGuard(max_idle=2, max_repeat=99)
        for _ in range(5):
            r = g.record("screenshot", {}, screen_signature="SAME")
            self.assertFalse(r["stop"])

    def test_no_screen_signature_no_no_progress(self):
        g = cguard.ActionGuard(max_idle=2, max_repeat=99)
        for i in range(5):
            r = g.record("click", {"point": [i, i]})   # 不传屏幕签名
            self.assertFalse(r["stop"])

    def test_wait_does_not_count_toward_idle(self):
        # 改动类点击两次屏幕没变，中间夹着 wait（非改动类）——无进展只数改动类，dwell 的 wait 不掺进来。
        g = cguard.ActionGuard(max_idle=3, max_repeat=99)
        g.record("click", {"point": [1, 1]}, screen_signature="SAME")
        g.record("wait", {"seconds": 1}, screen_signature="SAME")
        g.record("click", {"point": [2, 2]}, screen_signature="SAME")
        r = g.record("wait", {"seconds": 1}, screen_signature="SAME")
        self.assertFalse(r["stop"])                    # 改动类只有 2 个 < max_idle(3)
        r2 = g.record("click", {"point": [3, 3]}, screen_signature="SAME")
        self.assertTrue(r2["stop"])                    # 第 3 个改动类 → 无进展
        self.assertEqual(r2["kind"], "no_progress")


class TestStateAndRobust(unittest.TestCase):
    def test_stays_stopped_and_count_frozen(self):
        g = cguard.ActionGuard(max_steps=2)
        g.record("click", {"point": [1, 1]})
        r = g.record("click", {"point": [2, 2]})       # 触发 over_steps
        self.assertTrue(r["stop"])
        c = g.count
        r2 = g.record("click", {"point": [3, 3]})      # 已停，不再累加
        self.assertTrue(r2["stop"])
        self.assertEqual(g.count, c)

    def test_reset_clears(self):
        g = cguard.ActionGuard(max_steps=2)
        g.record("click", {"point": [1, 1]})
        g.record("click", {"point": [2, 2]})
        self.assertTrue(g.should_stop()[0])
        g.reset()
        self.assertFalse(g.should_stop()[0])
        self.assertEqual(g.count, 0)
        r = g.record("click", {"point": [9, 9]})
        self.assertFalse(r["stop"])

    def test_garbage_params_never_throw(self):
        g = cguard.ActionGuard()
        for act, pr in [(None, None), ("", {}), ("click", {"point": "bad"}),
                        ("type", {"text": None}), ("click", {"point": [1]}),
                        ("scroll", {"direction": 5})]:
            r = g.record(act, pr, screen_signature=["unhashable", "list"])
            self.assertIn("stop", r)
            self.assertIsInstance(r["stop"], bool)


if __name__ == "__main__":
    unittest.main()
