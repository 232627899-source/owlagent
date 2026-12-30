# -*- coding: utf-8 -*-
"""门禁：篇19「操作电脑·一回合编排」cloop —— 把急停→进展守卫→安全计划→确认→留痕按唯一正确顺序串成一回合。
重点钉：① 急停先于一切（连解析都不做、不留痕）；② 只读动作 observe 直接做、改动类 confirm 发令牌；
③ 解析失败/被拦→blocked、模型说完→done；④ 确认核对接住偷换；⑤ 进展守卫回告后下一回合 decide 收手；
⑥ 留痕是旁路（sink 抛错也不连累决策）；⑦ reset 清守卫＋确认闸。留痕用注入收集器、绝不碰磁盘。"""
import unittest

from owlagent_engine import cloop, csafety


class _Sink:
    """注入式留痕收集器：记下 (audit, executed)，测试里替掉真落盘。"""
    def __init__(self):
        self.records = []

    def __call__(self, audit, *, executed=False):
        self.records.append((audit, executed))


def _boom(audit, *, executed=False):
    raise RuntimeError("sink 故意炸")


class _Base(unittest.TestCase):
    def setUp(self):
        csafety.reset_stop()
        self.sink = _Sink()
        self.sess = cloop.OperateSession(audit_sink=self.sink)

    def tearDown(self):
        csafety.reset_stop()


class TestDecidePhases(_Base):
    def test_emergency_stop_short_circuits(self):
        csafety.request_stop("用户点了停止")
        r = self.sess.decide('{"action":"click","point":[10,10]}', 2560, 1600)
        self.assertEqual(r["phase"], "stopped")
        self.assertIsNone(r["plan"])
        self.assertIn("紧急停止", r["reason"])
        self.assertEqual(len(self.sink.records), 0)      # 急停先于一切、连留痕都不做

    def test_readonly_is_observe(self):
        r = self.sess.decide('{"action":"screenshot"}')
        self.assertEqual(r["phase"], "observe")
        self.assertTrue(r["plan"]["ok"])
        self.assertFalse(r["plan"]["executable"])
        self.assertEqual(len(self.sink.records), 1)       # 留了一笔计划痕
        self.assertIs(self.sink.records[0][1], False)     # executed=False

    def test_ensure_foreground_is_ready_not_dropped(self):
        # 发送前的"只核实仍在窗口"是安全类（无需逐次确认），**但确有要发出的步骤**——
        # 编排层必须判成 ready（会真发出去核实那一下），**绝不能当只读 observe 丢掉**。
        # 否则这道"按回车发消息前先确认没切错窗口"的发送守卫就成了摆设、照样能把话打进别的窗口。
        # 与上一条 screenshot→observe 正好成对照：同是安全类，但一个无步骤(看)、一个有步骤(核实)。
        r = self.sess.decide('{"action":"ensure_foreground","target":"飞书"}')
        self.assertEqual(r["phase"], "ready")          # 关键：ready（会发出），不是 observe（被丢）
        self.assertTrue(r["plan"]["executable"])       # 确有可发出的步骤
        self.assertFalse(r["plan"]["needs_confirm"])   # 但属安全类、不必逐次确认
        self.assertEqual(r["plan"]["steps"], [("ensure_foreground", "飞书")])

    def test_click_needs_confirm_with_token(self):
        r = self.sess.decide('{"action":"click","point":[120,340]}', 2560, 1600)
        self.assertEqual(r["phase"], "confirm")
        self.assertTrue(r["token"])
        self.assertTrue(r["human"])

    def test_parse_failure_is_blocked(self):
        r = self.sess.decide("只是随便聊聊，没有要执行的操作。")
        self.assertEqual(r["phase"], "blocked")
        self.assertTrue(r["reason"])

    def test_done_action(self):
        r = self.sess.decide('{"action":"done"}')
        self.assertEqual(r["phase"], "done")


class TestConfirmFlow(_Base):
    def test_confirm_matches_and_swap_rejected(self):
        r = self.sess.decide('{"action":"click","point":[120,340]}', 2560, 1600)
        params = r["plan"]["params"]
        self.assertTrue(self.sess.confirm(r["token"], "click", params)["ok"])
        # 同一枚已一次性作废；换一枚新的来验偷换
        r2 = self.sess.decide('{"action":"click","point":[200,200]}', 2560, 1600)
        swap = self.sess.confirm(r2["token"], "click", {"point": [1, 2]})
        self.assertFalse(swap["ok"])
        self.assertIn("不一致", swap["reason"])


class TestGuardFeedbackStops(_Base):
    def test_no_progress_then_next_decide_stops(self):
        # 改动类做完屏幕一直没变 → 第 3 个判没进展；下一回合 decide 收手。
        v = None
        for i in range(3):
            v = self.sess.note_outcome("click", {"point": [i, i]}, screen_signature="SAME")
        self.assertTrue(v["stop"])
        self.assertEqual(v["kind"], "no_progress")
        r = self.sess.decide('{"action":"click","point":[9,9]}', 2560, 1600)
        self.assertEqual(r["phase"], "stopped")

    def test_looping_then_next_decide_stops(self):
        # 连点同一个死按钮（不给屏幕指纹、单独验打转）→ 第 4 次判打转；下一回合收手。
        v = None
        for _ in range(4):
            v = self.sess.note_outcome("click", {"point": [5, 5]})
        self.assertTrue(v["stop"])
        self.assertEqual(v["kind"], "looping")
        self.assertEqual(self.sess.decide('{"action":"screenshot"}')["phase"], "stopped")

    def test_note_outcome_audits_executed(self):
        self.sess.note_outcome("click", {"point": [1, 1]}, screen_signature="S1", executed=True)
        self.assertEqual(len(self.sink.records), 1)
        self.assertIs(self.sink.records[0][1], True)      # executed=True 落了痕


class TestRobust(_Base):
    def test_garbage_model_text_blocked_not_thrown(self):
        for bad in (None, "", 12345, "}{ 坏 json"):
            r = self.sess.decide(bad)
            self.assertIn(r["phase"], ("blocked", "done"))   # 解析不出一律拦、绝不抛

    def test_audit_sink_throwing_does_not_break_decide(self):
        sess = cloop.OperateSession(audit_sink=_boom)
        r = sess.decide('{"action":"screenshot"}')           # sink 抛错也不连累决策
        self.assertEqual(r["phase"], "observe")

    def test_reset_clears_guard_and_confirm(self):
        # 触发守卫收手 + 留一枚待确认令牌，reset 后都清掉。
        for _ in range(4):
            self.sess.note_outcome("click", {"point": [7, 7]})
        self.assertEqual(self.sess.decide('{"action":"screenshot"}')["phase"], "stopped")
        r = self.sess.decide('{"action":"click","point":[3,3]}', 2560, 1600)  # 已停，不会发令牌
        token_before = r.get("token", "")
        self.sess.reset()
        # 守卫清了：现在 click 又能正常进入 confirm
        r2 = self.sess.decide('{"action":"click","point":[3,3]}', 2560, 1600)
        self.assertEqual(r2["phase"], "confirm")
        # 确认闸也清了：旧令牌（若有）一律不认
        if token_before:
            self.assertFalse(self.sess.confirm(token_before, "click", {"point": [3, 3]})["ok"])


# ============== 无人在场会话：需确认的改动直接拒（篇18 §7.2，经 cplan 这一处裁断） ==============
class TestUnattendedSession(unittest.TestCase):
    def setUp(self):
        csafety.reset_stop()
        self.sink = _Sink()
        self.sess = cloop.OperateSession(audit_sink=self.sink, attended=False)

    def tearDown(self):
        csafety.reset_stop()

    def test_mutating_click_blocked_when_unattended(self):
        # 无人在场会话里，改动类点击不再发确认令牌——直接 blocked。
        r = self.sess.decide('{"action":"click","point":[120,340]}', 2560, 1600)
        self.assertEqual(r["phase"], "blocked")
        self.assertFalse(r["token"])
        self.assertEqual(r["plan"]["verdict"]["kind"], "unattended_blocked")
        self.assertIn("无人", r["reason"])

    def test_readonly_still_observe_when_unattended(self):
        # 只读动作不受影响：无人在场也照常直接做。
        r = self.sess.decide('{"action":"screenshot"}')
        self.assertEqual(r["phase"], "observe")

    def test_attended_session_still_confirms(self):
        # 反向哨兵：默认（有人在场）会话照旧走 confirm，证明只是无人会话才更严。
        sess = cloop.OperateSession(audit_sink=_Sink())     # attended 缺省 True
        r = sess.decide('{"action":"click","point":[120,340]}', 2560, 1600)
        self.assertEqual(r["phase"], "confirm")


if __name__ == "__main__":
    unittest.main()
