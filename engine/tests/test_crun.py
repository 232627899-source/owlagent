# -*- coding: utf-8 -*-
"""门禁：篇19「操作电脑·回合执行器」crun —— cloop（裁断）与 cexec（真发）之间唯一的桥。
真按是 gated 的最后一里，所以这里把"什么才配真发"钉死：① 只有 ready / 已确认的 confirm 才真发；
② confirm 没拿到核过的确认就**一个原语都不发**（防"没确认就真按"）；③ 动手前再独立查一次急停（纵深防御）；
④ 步骤原样穿透、绝不被改写或重排；⑤ blocked / observe / done / 脏入参 / 空步骤一律拒发。
全程用 CollectorSink 只记录、绝不真碰外设；并接真 cloop 端到端走一遍真实的闸。"""
import unittest

from owlagent_engine import cexec, cloop, crun, csafety


class _FakeSafety:
    """可注入的假急停：is_stopped 第 (stop_after+1) 次被问起时才说"停了"，用来精确测"crun 闸三 + cexec 逐步"在第几次被踩死。"""
    def __init__(self, stop_after=None, reason="测试急停"):
        self.checks = 0
        self.stop_after = stop_after
        self._reason = reason

    def is_stopped(self):
        self.checks += 1
        return self.stop_after is not None and self.checks > self.stop_after

    def stop_reason(self):
        return self._reason


def _plan(steps, *, executable=True, action="click", params=None):
    return {"action": action, "params": params or {}, "executable": executable, "steps": steps}


def _ready(steps, **kw):
    return {"phase": "ready", "plan": _plan(steps, **kw)}


def _confirm(steps, **kw):
    return {"phase": "confirm", "plan": _plan(steps, **kw), "token": "tok"}


_CLICK = [("move", (120, 340)), ("mouse_down", "left"), ("mouse_up", "left")]
_CLICK_CALLS = [("move", 120, 340), ("mouse_down", "left"), ("mouse_up", "left")]


# ============== ① 放行真发：ready / 已确认的 confirm ==============
class TestFires(unittest.TestCase):
    def test_ready_fires(self):
        s = cexec.CollectorSink()
        out = crun.fire(_ready(_CLICK), sink=s, safety=_FakeSafety())
        self.assertTrue(out["ok"] and out["executed"])
        self.assertFalse(out["refused"] or out["stopped"])
        self.assertEqual(out["fired"], 3)
        self.assertEqual(s.calls, _CLICK_CALLS)

    def test_confirm_with_verified_ok_fires(self):
        s = cexec.CollectorSink()
        out = crun.fire(_confirm(_CLICK), sink=s, confirm_result={"ok": True}, safety=_FakeSafety())
        self.assertTrue(out["executed"])
        self.assertEqual(s.calls, _CLICK_CALLS)

    def test_returns_action_and_params_for_note_outcome(self):
        out = crun.fire(_ready(_CLICK, action="click", params={"point": [120, 340]}),
                        sink=cexec.CollectorSink(), safety=_FakeSafety())
        self.assertEqual(out["action"], "click")
        self.assertEqual(out["params"], {"point": [120, 340]})
        self.assertEqual(out["steps"], 3)


# ============== ② 拒发闸（攻击样本）：什么都不配真发就一个原语都不发 ==============
class TestRefuses(unittest.TestCase):
    def _refused_fires_nothing(self, decision, sink, out):
        self.assertTrue(out["refused"])
        self.assertEqual(out["fired"], 0)
        self.assertFalse(out["executed"])
        self.assertEqual(sink.calls, [])

    def test_confirm_without_proof_fires_nothing(self):
        # 核心攻击样本：到了 confirm 这步，没有"核过的确认"，绝不能真按——一个原语都不发。
        s = cexec.CollectorSink()
        out = crun.fire(_confirm(_CLICK), sink=s, safety=_FakeSafety())   # 没传 confirm_result
        self._refused_fires_nothing(_confirm(_CLICK), s, out)
        self.assertIn("确认", out["error"])

    def test_confirm_with_ok_false_fires_nothing(self):
        s = cexec.CollectorSink()
        out = crun.fire(_confirm(_CLICK), sink=s, confirm_result={"ok": False, "reason": "防偷换"},
                        safety=_FakeSafety())
        self._refused_fires_nothing(_confirm(_CLICK), s, out)

    def test_confirm_with_truthy_nondict_fires_nothing(self):
        # 防 "ok=True 之外的含糊真值" 蒙混：confirm_result 必须是字典且 ok is True。
        for bad in (True, 1, "yes", ["ok"], {"ok": 1}, {"ok": "True"}):
            s = cexec.CollectorSink()
            out = crun.fire(_confirm(_CLICK), sink=s, confirm_result=bad, safety=_FakeSafety())
            self._refused_fires_nothing(_confirm(_CLICK), s, out)

    def test_blocked_phase_fires_nothing(self):
        s = cexec.CollectorSink()
        out = crun.fire({"phase": "blocked", "plan": _plan(_CLICK)}, sink=s, safety=_FakeSafety())
        self._refused_fires_nothing(None, s, out)

    def test_observe_phase_fires_nothing(self):
        s = cexec.CollectorSink()
        out = crun.fire({"phase": "observe", "plan": _plan([], executable=False)}, sink=s, safety=_FakeSafety())
        self._refused_fires_nothing(None, s, out)

    def test_done_and_stopped_phase_fire_nothing(self):
        for ph in ("done", "stopped", "weird", None):
            s = cexec.CollectorSink()
            out = crun.fire({"phase": ph, "plan": _plan(_CLICK)}, sink=s, safety=_FakeSafety())
            self._refused_fires_nothing(None, s, out)

    def test_ready_but_not_executable_fires_nothing(self):
        s = cexec.CollectorSink()
        out = crun.fire(_ready(_CLICK, executable=False), sink=s, safety=_FakeSafety())
        self._refused_fires_nothing(None, s, out)

    def test_ready_but_empty_steps_fires_nothing(self):
        s = cexec.CollectorSink()
        out = crun.fire(_ready([]), sink=s, safety=_FakeSafety())
        self._refused_fires_nothing(None, s, out)

    def test_non_dict_decision_fires_nothing(self):
        for bad in (None, "ready", 123, ["phase", "ready"]):
            s = cexec.CollectorSink()
            out = crun.fire(bad, sink=s, safety=_FakeSafety())
            self._refused_fires_nothing(None, s, out)

    def test_missing_or_bad_plan_fires_nothing(self):
        for dec in ({"phase": "ready"}, {"phase": "ready", "plan": None}, {"phase": "ready", "plan": "x"}):
            s = cexec.CollectorSink()
            out = crun.fire(dec, sink=s, safety=_FakeSafety())
            self._refused_fires_nothing(None, s, out)


# ============== ③ 急停纵深防御：动手前这一刻再查一次 ==============
class TestEmergencyStopAtFireMoment(unittest.TestCase):
    def setUp(self):
        csafety.reset_stop()

    def tearDown(self):
        csafety.reset_stop()

    def test_real_stop_before_fire_blocks_ready(self):
        # 一个本来 ready 的决定，真发前一刻被踩下急停（真 csafety 内存通道）——一个原语都不发。
        csafety.request_stop("fire 前踩停")
        s = cexec.CollectorSink()
        out = crun.fire(_ready(_CLICK), sink=s)        # 默认 safety=csafety
        self.assertTrue(out["stopped"])
        self.assertFalse(out["executed"])
        self.assertEqual(out["fired"], 0)
        self.assertEqual(s.calls, [])
        self.assertIn("踩停", out["error"])

    def test_stop_right_at_first_step(self):
        # 闸三放过（第1次查未停），cexec 第一步前第2次查就停——fired 0、stopped。
        s = cexec.CollectorSink()
        out = crun.fire(_ready(_CLICK), sink=s, safety=_FakeSafety(stop_after=1))
        self.assertTrue(out["stopped"])
        self.assertEqual(out["fired"], 0)
        self.assertEqual(s.calls, [])

    def test_stop_midway_fires_only_prefix(self):
        # 闸三吃掉1次查（stop_after=3）→ cexec 发完前2步、第3步前被踩死：只发前缀、executed=True。
        steps = [("move", (i, i)) for i in range(6)]
        s = cexec.CollectorSink()
        out = crun.fire(_ready(steps), sink=s, safety=_FakeSafety(stop_after=3))
        self.assertTrue(out["stopped"])
        self.assertTrue(out["executed"])
        self.assertEqual(out["fired"], 2)
        self.assertEqual(s.calls, [("move", 0, 0), ("move", 1, 1)])


# ============== ④ 步骤原样穿透：crun 绝不改写 / 重排 ==============
class TestStepsPassThroughUntouched(unittest.TestCase):
    def test_multi_kind_sequence_passed_verbatim(self):
        steps = [("move", (1, 2)), ("key_down", "ctrl"), ("key_down", "s"),
                 ("key_up", "s"), ("key_up", "ctrl"), ("type_text", "你好"), ("scroll_v", -360)]
        s = cexec.CollectorSink()
        out = crun.fire(_ready(steps), sink=s, safety=_FakeSafety())
        self.assertTrue(out["ok"])
        self.assertEqual(out["fired"], 7)
        self.assertEqual(s.calls, [("move", 1, 2), ("key_down", 0x11), ("key_down", 0x53),
                                   ("key_up", 0x53), ("key_up", 0x11), ("type_text", "你好"),
                                   ("scroll", 0, -360)])


# ============== ⑤ 接真 cloop 端到端：走真实的闸 ==============
class _Sink:
    def __init__(self):
        self.records = []

    def __call__(self, audit, *, executed=False):
        self.records.append((audit, executed))


class TestEndToEndWithRealCloop(unittest.TestCase):
    def setUp(self):
        csafety.reset_stop()
        self.sess = cloop.OperateSession(audit_sink=_Sink())

    def tearDown(self):
        csafety.reset_stop()

    def test_click_confirm_then_fire(self):
        r = self.sess.decide('{"action":"click","point":[120,340]}', 2560, 1600)
        self.assertEqual(r["phase"], "confirm")
        v = self.sess.confirm(r["token"], "click", r["plan"]["params"])
        self.assertTrue(v["ok"])
        s = cexec.CollectorSink()
        out = crun.fire(r, sink=s, confirm_result=v)
        self.assertTrue(out["executed"] and out["ok"])
        self.assertFalse(out["refused"])
        self.assertEqual([c[0] for c in s.calls], ["move", "mouse_down", "mouse_up"])
        self.assertEqual(s.calls[1], ("mouse_down", "left"))
        self.assertEqual(s.calls[2], ("mouse_up", "left"))

    def test_confirm_phase_without_confirming_fires_nothing(self):
        # 端到端复刻核心攻击样本：拿到 confirm 决定，但**没走确认**就想真按——一个原语都不发。
        r = self.sess.decide('{"action":"click","point":[120,340]}', 2560, 1600)
        self.assertEqual(r["phase"], "confirm")
        s = cexec.CollectorSink()
        out = crun.fire(r, sink=s)
        self.assertTrue(out["refused"])
        self.assertEqual(s.calls, [])

    def test_observe_refused(self):
        r = self.sess.decide('{"action":"screenshot"}')
        self.assertEqual(r["phase"], "observe")
        s = cexec.CollectorSink()
        out = crun.fire(r, sink=s)
        self.assertTrue(out["refused"])
        self.assertEqual(out["fired"], 0)
        self.assertEqual(s.calls, [])

    def test_blocked_refused(self):
        r = self.sess.decide("只是随便聊聊，没有要执行的操作。")
        self.assertEqual(r["phase"], "blocked")
        out = crun.fire(r, sink=cexec.CollectorSink())
        self.assertTrue(out["refused"])

    def test_done_refused(self):
        r = self.sess.decide('{"action":"done"}')
        self.assertEqual(r["phase"], "done")
        out = crun.fire(r, sink=cexec.CollectorSink())
        self.assertTrue(out["refused"])

    def test_confirmed_but_stop_pressed_before_fire(self):
        r = self.sess.decide('{"action":"click","point":[10,10]}', 2560, 1600)
        v = self.sess.confirm(r["token"], "click", r["plan"]["params"])
        self.assertTrue(v["ok"])
        csafety.request_stop("确认后、真按前又踩停")
        s = cexec.CollectorSink()
        out = crun.fire(r, sink=s, confirm_result=v)
        self.assertTrue(out["stopped"])
        self.assertEqual(s.calls, [])


if __name__ == "__main__":
    unittest.main()
