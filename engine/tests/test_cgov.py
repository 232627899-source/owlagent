# -*- coding: utf-8 -*-
"""篇19 操作电脑·聊天软件行为治理（cgov）门禁——纯逻辑 + 可注入时钟的小状态台 → 输出完全确定可断言。

钉死的契约：
  ① 消息归一 normalize_message：折叠空白 + 去首尾 + 小写 + 截断；同一句（多空格/大小写不同）归一后相同；空/坏 → ""。
  ② 频率限速 advise_wait：与上一次动作间隔 < min_interval → 建议补足到 min_interval；够开了 → 0。
  ③ 群发识别：同一条内容在窗口内 ≥ repeat_warn 次 → 警示「群发」；不同内容不并计；超窗口的旧记录不算。
  ④ 频率警示：最近 60 秒动作数 ≥ warn_per_min → 警示「太频繁」。
  ⑤ 绝不硬拦、绝不抛：坏入参一律安全默认（advise_wait=0、level='ok'）；历史里混坏元素也不炸。
  ⑥ 状态台 Governor：可注入时钟、note/assess/reset、历史有界（封顶不无限涨）。
诚实边界：只**降低**被风控识别概率、绝不保证不被封号；真正把限速停顿发出去的是 cexec.HumanizingSink（同一逻辑只留一处）。"""
import unittest

from owlagent_engine import cgov


class TestNormalize(unittest.TestCase):
    def test_collapse_and_lower(self):
        self.assertEqual(cgov.normalize_message("  Hello   World \n"), "hello world")

    def test_same_after_norm(self):
        self.assertEqual(cgov.normalize_message("买课程"), cgov.normalize_message(" 买课程 "))
        self.assertEqual(cgov.normalize_message("HI"), cgov.normalize_message("hi"))

    def test_empty_and_bad(self):
        self.assertEqual(cgov.normalize_message(""), "")
        self.assertEqual(cgov.normalize_message(None), "")

    def test_truncate(self):
        self.assertEqual(len(cgov.normalize_message("a" * 500)), 200)


class TestAssessPure(unittest.TestCase):
    def test_empty_history_ok(self):
        a = cgov.assess([], 1000.0, "type", "hi")
        self.assertEqual(a["level"], "ok")
        self.assertEqual(a["advise_wait"], 0.0)

    def test_advise_wait_when_too_soon(self):
        # 上一次在 now-0.2s（< min_interval 1.2）→ 建议补 1.0s。
        a = cgov.assess([(1000.0, "type", "a")], 1000.2, "type", "b")
        self.assertAlmostEqual(a["advise_wait"], 1.0, places=3)

    def test_no_wait_when_spaced_enough(self):
        a = cgov.assess([(1000.0, "type", "a")], 1005.0, "type", "b")  # 隔 5s > 1.2
        self.assertEqual(a["advise_wait"], 0.0)

    def test_repeat_warns_group_send(self):
        # 同一句已发 3 次，这一下第 4 次 → 群发警示。
        ev = [(1000.0, "type", "买课"), (1000.5, "type", "买课"), (1001.0, "type", "买课")]
        a = cgov.assess(ev, 1001.5, "type", "买课")
        self.assertEqual(a["level"], "warn")
        self.assertIn("群发", a["reason"])
        self.assertEqual(a["signals"]["repeat"], 4)

    def test_repeat_below_threshold_ok(self):
        ev = [(1000.0, "type", "hi"), (1000.5, "type", "hi")]
        a = cgov.assess(ev, 1001.0, "type", "hi")            # 第 3 次 < 4
        self.assertEqual(a["level"], "ok")

    def test_different_messages_not_grouped(self):
        ev = [(1000.0, "type", "a"), (1000.5, "type", "b"), (1001.0, "type", "c")]
        a = cgov.assess(ev, 1001.5, "type", "d")
        self.assertEqual(a["signals"]["repeat"], 1)
        self.assertEqual(a["level"], "ok")

    def test_rate_warns_too_frequent(self):
        ev = [(1000.0 + i * 0.5, "click", "") for i in range(50)]   # 50 次都在最近 25s
        a = cgov.assess(ev, 1025.5, "click", "")
        self.assertEqual(a["level"], "warn")
        self.assertIn("频繁", a["reason"])

    def test_old_repeats_drop_out_of_window(self):
        ev = [(1000.0, "type", "x"), (1001.0, "type", "x"), (1002.0, "type", "x")]
        a = cgov.assess(ev, 1200.0, "type", "x")             # 都在 ~200s 前 > 120
        self.assertEqual(a["signals"]["repeat"], 1)
        self.assertEqual(a["level"], "ok")

    def test_non_type_action_no_repeat(self):
        ev = [(1000.0, "click", ""), (1000.5, "click", "")]
        a = cgov.assess(ev, 1001.0, "click", "")
        self.assertEqual(a["signals"]["repeat"], 0)

    def test_bad_inputs_never_raise(self):
        self.assertEqual(cgov.assess(None, None, "type", None)["level"], "ok")
        self.assertEqual(cgov.assess("garbage", "x", "type", "y")["advise_wait"], 0.0)
        a = cgov.assess([("bad", "x"), (1000.0, "type", "a")], 1000.1, "type", "a")
        self.assertIn("level", a)

    def test_deterministic(self):
        ev = [(1000.0, "type", "a"), (1000.3, "type", "a")]
        self.assertEqual(cgov.assess(ev, 1000.6, "type", "a"),
                         cgov.assess(ev, 1000.6, "type", "a"))


class TestAssessHighRisk(unittest.TestCase):
    """高危批量动作（加好友 / 群发）跨动作累计：同类在 highrisk_window 内做 ≥ highrisk_warn(默认 5) 次 → 警示「极易触发封控」。
    种类码由 crisk.classify_action 按落点控件标签认出、经 kind 传进来；普通动作种类不在 HIGH_RISK 表里 → 不计。"""

    def test_addfriend_warns_at_threshold(self):
        ev = [(1000.0 + i, "addfriend", "") for i in range(4)]   # 已 4 次
        a = cgov.assess(ev, 1004.0, "addfriend", "")             # 这一下第 5 次 → 到阈值
        self.assertEqual(a["level"], "warn")
        self.assertIn("加好友", a["reason"])
        self.assertIn("封控", a["reason"])
        self.assertEqual(a["signals"]["highrisk"], 5)

    def test_below_threshold_ok(self):
        ev = [(1000.0 + i, "addfriend", "") for i in range(3)]   # 已 3 次
        a = cgov.assess(ev, 1003.0, "addfriend", "")             # 第 4 次 < 5
        self.assertEqual(a["level"], "ok")
        self.assertEqual(a["signals"]["highrisk"], 4)

    def test_groupsend_warns_with_its_own_name(self):
        ev = [(1000.0 + i, "groupsend", "") for i in range(4)]
        a = cgov.assess(ev, 1004.0, "groupsend", "")
        self.assertEqual(a["level"], "warn")
        self.assertIn("群发", a["reason"])
        self.assertEqual(a["signals"]["highrisk"], 5)

    def test_different_high_risk_kinds_not_combined(self):
        # 4 次群发 + 这一下加好友 → 加好友只算它自己 1 次，绝不与群发并计。
        ev = [(1000.0 + i, "groupsend", "") for i in range(4)]
        a = cgov.assess(ev, 1004.0, "addfriend", "")
        self.assertEqual(a["signals"]["highrisk"], 1)
        self.assertEqual(a["level"], "ok")

    def test_old_high_risk_drops_out_of_window(self):
        ev = [(1000.0 + i, "addfriend", "") for i in range(5)]
        a = cgov.assess(ev, 2000.0, "addfriend", "")            # ~1000s 后 > 600 窗口 → 旧的全不算
        self.assertEqual(a["signals"]["highrisk"], 1)
        self.assertEqual(a["level"], "ok")

    def test_ordinary_action_not_counted_as_high_risk(self):
        # 普通点击种类不在 HIGH_RISK 表里 → highrisk 恒 0、绝不警示「封控」。
        ev = [(1000.0 + i, "addfriend", "") for i in range(8)]
        a = cgov.assess(ev, 1008.0, "click", "")
        self.assertEqual(a["signals"]["highrisk"], 0)
        self.assertNotIn("封控", a["reason"])

    def test_high_risk_threshold_configurable(self):
        # 自定义阈值：highrisk_warn=2 → 第 2 次即警示。
        a = cgov.assess([(1000.0, "addfriend", "")], 1001.0, "addfriend", "", limits={"highrisk_warn": 2})
        self.assertEqual(a["level"], "warn")
        self.assertIn("加好友", a["reason"])


class TestGovernor(unittest.TestCase):
    def test_note_then_assess_warns(self):
        g = cgov.Governor()
        for t in (1000.0, 1000.3, 1000.6):
            g.note("type", "hi", now=t)
        a = g.assess("type", "hi", now=1000.9)               # 第 4 次同句
        self.assertEqual(a["level"], "warn")
        self.assertIn("群发", a["reason"])

    def test_reset_clears(self):
        g = cgov.Governor()
        g.note("type", "x", now=1.0)
        g.reset()
        self.assertEqual(g.assess("type", "x", now=1.5)["signals"]["repeat"], 1)

    def test_history_bounded(self):
        g = cgov.Governor(limits={"max_events": 10})
        for i in range(50):
            g.note("click", "", now=float(i))
        self.assertLessEqual(len(g._events), 10)

    def test_clock_injection(self):
        seq = {"t": 100.0}
        g = cgov.Governor(clock=lambda: seq["t"])
        self.assertEqual(g.note("type", "a"), 100.0)
        seq["t"] = 222.0
        self.assertEqual(g.note("type", "a"), 222.0)


class TestSingleton(unittest.TestCase):
    def setUp(self):
        cgov.reset()

    def tearDown(self):
        cgov.reset()
        cgov.set_clock(None)

    def test_note_assess_now_warns(self):
        cgov.set_clock(lambda: 500.0)
        for _ in range(3):
            cgov.note("type", "hi")
        self.assertEqual(cgov.assess_now("type", "hi")["level"], "warn")   # 第 4 次

    def test_reset_clears_singleton(self):
        cgov.set_clock(lambda: 1.0)
        cgov.note("type", "x")
        cgov.reset()
        self.assertEqual(cgov.assess_now("type", "x")["signals"]["repeat"], 1)


if __name__ == "__main__":
    unittest.main()
