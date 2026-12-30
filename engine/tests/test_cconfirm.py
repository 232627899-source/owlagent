# -*- coding: utf-8 -*-
"""门禁：篇19「操作电脑·确认指纹与核对」cconfirm —— 确认的是哪一步、真按的就必须是同一步，绝不许偷换。
重点钉：① 指纹**精确**（坐标差一像素就不同，与 cguard 的"四舍五入算同一个"相反）、与键序无关、不泄露密钥；
② 偷换防线：确认 A 却要按 B → 拒，且不作废、真正的 A 还能按；③ 一次性：核过即作废、不能重放；
④ 有效期：确认隔太久过期作废；⑤ 各种脏参数不崩。纯逻辑、不发出任何动作。"""
import unittest
from datetime import datetime, timedelta

from owlagent_engine import cconfirm


class TestFingerprint(unittest.TestCase):
    def test_same_action_key_order_independent(self):
        a = cconfirm.fingerprint("click", {"point": [120, 340], "button": "left"})
        b = cconfirm.fingerprint("CLICK", {"button": "left", "point": [120, 340]})   # 键序不同、动作名大小写不同
        self.assertEqual(a, b)

    def test_precise_not_rounded(self):
        # 与 cguard 相反：差一个像素就是不同的指纹（防偷换必须精确）。
        self.assertNotEqual(cconfirm.fingerprint("click", {"point": [120, 340]}),
                            cconfirm.fingerprint("click", {"point": [120, 341]}))

    def test_different_text_or_keys_differ(self):
        self.assertNotEqual(cconfirm.fingerprint("type", {"text": "hello"}),
                            cconfirm.fingerprint("type", {"text": "hella"}))
        self.assertNotEqual(cconfirm.fingerprint("hotkey", {"keys": "ctrl+c"}),
                            cconfirm.fingerprint("hotkey", {"keys": "ctrl+v"}))

    def test_secret_not_leaked_in_fingerprint(self):
        secret = "sk-ABCDEFGHIJKLMNOP1234567890"
        fp = cconfirm.fingerprint("type", {"text": secret})
        self.assertNotIn(secret, fp)            # 是哈希、不含原文
        self.assertEqual(len(fp), 64)           # sha256 十六进制

    def test_matches_helper(self):
        fp = cconfirm.fingerprint("click", {"point": [5, 6]})
        self.assertTrue(cconfirm.matches(fp, "click", {"point": [5, 6]}))
        self.assertFalse(cconfirm.matches(fp, "click", {"point": [5, 7]}))
        self.assertFalse(cconfirm.matches(None, "click", {"point": [5, 6]}))

    def test_garbage_params_never_throw(self):
        for a, p in [(None, None), ("", {}), ("click", {"point": object()}),
                     ("type", {"text": None}), ("x", [1, 2]), ("scroll", "bad")]:
            fp = cconfirm.fingerprint(a, p)
            self.assertIsInstance(fp, str)
            self.assertEqual(len(fp), 64)


class TestConfirmGate(unittest.TestCase):
    def test_issue_then_verify_same_ok(self):
        g = cconfirm.ConfirmGate()
        t = g.issue("click", {"point": [120, 340]})
        r = g.verify(t, "click", {"point": [120, 340]})
        self.assertTrue(r["ok"], r["reason"])

    def test_swap_rejected_but_real_one_still_works(self):
        # 攻击样本：确认的是 A，却拿来按 B → 拒；且这枚确认**不作废**，真正的 A 随后仍能按。
        g = cconfirm.ConfirmGate()
        t = g.issue("click", {"point": [120, 340]})
        bad = g.verify(t, "click", {"point": [999, 999]})
        self.assertFalse(bad["ok"])
        self.assertIn("不一致", bad["reason"])
        good = g.verify(t, "click", {"point": [120, 340]})   # 真正确认的那一步照常放行
        self.assertTrue(good["ok"], good["reason"])

    def test_single_use_no_replay(self):
        g = cconfirm.ConfirmGate()
        t = g.issue("type", {"text": "hi"})
        self.assertTrue(g.verify(t, "type", {"text": "hi"})["ok"])
        again = g.verify(t, "type", {"text": "hi"})          # 重放
        self.assertFalse(again["ok"])
        self.assertIn("找不到", again["reason"])

    def test_expired_rejected(self):
        g = cconfirm.ConfirmGate(ttl_seconds=120)
        t0 = datetime(2026, 6, 21, 9, 0, 0)
        t = g.issue("click", {"point": [1, 1]}, now=t0)
        late = g.verify(t, "click", {"point": [1, 1]}, now=t0 + timedelta(seconds=121))
        self.assertFalse(late["ok"])
        self.assertIn("过期", late["reason"])
        self.assertEqual(g.pending_count(), 0)               # 过期即清掉

    def test_within_ttl_ok(self):
        g = cconfirm.ConfirmGate(ttl_seconds=120)
        t0 = datetime(2026, 6, 21, 9, 0, 0)
        t = g.issue("click", {"point": [1, 1]}, now=t0)
        ok = g.verify(t, "click", {"point": [1, 1]}, now=t0 + timedelta(seconds=119))
        self.assertTrue(ok["ok"], ok["reason"])

    def test_unknown_token_rejected(self):
        g = cconfirm.ConfirmGate()
        r = g.verify("deadbeef", "click", {"point": [1, 1]})
        self.assertFalse(r["ok"])
        self.assertIn("找不到", r["reason"])

    def test_cancel_invalidates(self):
        g = cconfirm.ConfirmGate()
        t = g.issue("click", {"point": [1, 1]})
        self.assertEqual(g.pending_count(), 1)
        g.cancel(t)
        self.assertEqual(g.pending_count(), 0)
        self.assertFalse(g.verify(t, "click", {"point": [1, 1]})["ok"])

    def test_two_gates_do_not_cross_talk(self):
        g1, g2 = cconfirm.ConfirmGate(), cconfirm.ConfirmGate()
        t = g1.issue("click", {"point": [1, 1]})
        self.assertFalse(g2.verify(t, "click", {"point": [1, 1]})["ok"])   # g2 不认 g1 发的令牌


if __name__ == "__main__":
    unittest.main()
