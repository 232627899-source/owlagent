# -*- coding: utf-8 -*-
"""门禁：篇19「操作电脑·留痕落盘」caudit —— append-only、可回查、**机密绝不落盘**。
重点钉：① 一条计划/动作如实落盘、读得回、时间戳由落盘层盖；② append-only 多条按序读回；
③ **纵深防御**：哪怕上游没抹、把生密钥/卡号塞进记录（含嵌套 list/dict），写到盘上的也只有 ***、绝无原文；
④ 满 5MB 轮换出 .1、当前日志从空写起；⑤ 各种脏输入（非 dict、不可 JSON 化、坏行、缺日志）都不崩。
全程把 OWLAGENT_APP_DATA 指到临时目录，绝不碰真实审计区。"""
import json
import os
import shutil
import tempfile
import unittest
from datetime import datetime

from owlagent_engine import caudit

# 有明确形状、必被 csafety/cplan 抹掉的攻击样本（正常打字几乎撞不上这些前缀）。
SK = "sk-ABCDEFGHIJKLMNOP1234567890"      # OpenAI 形态 API 密钥
AKIA = "AKIAIOSFODNN7EXAMPLE"             # AWS 访问密钥 ID（AKIA + 16）
CARD = "4111111111111111"                # 过 Luhn 的 Visa 测试卡号


class _Base(unittest.TestCase):
    def setUp(self):
        self._old = os.environ.get("OWLAGENT_APP_DATA")
        self._tmp = tempfile.mkdtemp(prefix="owlagent_audit_test_")
        os.environ["OWLAGENT_APP_DATA"] = self._tmp

    def tearDown(self):
        if self._old is None:
            os.environ.pop("OWLAGENT_APP_DATA", None)
        else:
            os.environ["OWLAGENT_APP_DATA"] = self._old
        shutil.rmtree(self._tmp, ignore_errors=True)

    def _raw_log_bytes(self):
        with open(caudit._log_path(), "rb") as f:
            return f.read()


class TestPersist(_Base):
    def test_record_and_read_back(self):
        r = caudit.record({"action": "click", "thought": "点登录", "human": "在 (10,20) 单击一次"})
        self.assertTrue(r["ok"], r.get("error"))
        self.assertTrue(os.path.exists(r["path"]))
        recs = caudit.read_recent()
        self.assertEqual(len(recs), 1)
        self.assertEqual(recs[0]["action"], "click")
        self.assertIn("time", recs[0])          # 时间戳由落盘层盖上
        self.assertIn("executed", recs[0])

    def test_append_only_keeps_order(self):
        caudit.record({"action": "a"})
        caudit.record({"action": "b"})
        caudit.record({"action": "c"})
        recs = caudit.read_recent()
        self.assertEqual([x["action"] for x in recs], ["a", "b", "c"])   # 从旧到新、只追加不改写

    def test_timestamp_and_executed_stamped_by_layer(self):
        fixed = datetime(2026, 6, 21, 8, 30, 0)
        # 上游就算自带了 time / executed，也以落盘层为准（职责分明）。
        r = caudit.record({"action": "type", "time": "OLD", "executed": "瞎填"},
                          executed=True, now=fixed)
        self.assertTrue(r["ok"])
        rec = caudit.read_recent()[-1]
        self.assertEqual(rec["time"], "2026-06-21T08:30:00")
        self.assertIs(rec["executed"], True)

    def test_default_executed_is_false(self):
        caudit.record({"action": "wait"})
        self.assertIs(caudit.read_recent()[-1]["executed"], False)


class TestSecretNeverHitsDisk(_Base):
    """安全命门：durable 盘上绝不留任何机密明文——纵深防御，连上游漏抹也兜得住。"""

    def test_plain_secret_redacted_on_disk(self):
        caudit.record({"action": "type", "typed": "密钥是 " + SK + " 填进去"})
        raw = self._raw_log_bytes()
        self.assertNotIn(SK.encode(), raw)       # 原文绝不落盘
        self.assertIn("***".encode(), raw)       # 已抹成 ***
        # 读回来也是 ***、不是原文
        self.assertNotIn(SK, json.dumps(caudit.read_recent(), ensure_ascii=False))

    def test_nested_secret_redacted(self):
        # 机密藏在嵌套 list / dict 里也要被递归抹掉。
        caudit.record({"action": "type",
                       "steps": [["type_text", AKIA]],
                       "meta": {"note": "卡号 " + CARD}})
        raw = self._raw_log_bytes()
        self.assertNotIn(AKIA.encode(), raw)
        self.assertNotIn(CARD.encode(), raw)
        self.assertIn("***".encode(), raw)

    def test_secret_in_non_dict_input_redacted(self):
        # 直接喂一个含机密的字符串（非 dict）——包成 {"raw":...} 时也得抹。
        caudit.record("我的令牌 " + SK)
        self.assertNotIn(SK.encode(), self._raw_log_bytes())


class TestRotation(_Base):
    def test_rotates_at_cap(self):
        old = caudit._ROTATE_BYTES
        caudit._ROTATE_BYTES = 50           # 临时调小，逼出轮换
        try:
            caudit.record({"action": "first-record-makes-file-exceed-fifty-bytes-easily"})
            caudit.record({"action": "second"})   # 写前发现已超 50B → 转存 .1、当前从空写起
            self.assertTrue(os.path.exists(caudit._log_path() + ".1"))
            recs = caudit.read_recent()           # 当前日志只剩第二条
            self.assertEqual([x["action"] for x in recs], ["second"])
        finally:
            caudit._ROTATE_BYTES = old


class TestRobust(_Base):
    def test_non_dict_wrapped(self):
        caudit.record(None)
        caudit.record("一句话")
        caudit.record(12345)
        recs = caudit.read_recent()
        self.assertEqual(len(recs), 3)
        for x in recs:
            self.assertIn("raw", x)

    def test_unserializable_value_falls_back(self):
        # set / bytes 不可 JSON 化——退一步 str() 化再抹，绝不抛、绝不丢痕。
        r = caudit.record({"action": "x", "bad": {1, 2, 3}, "b": b"\x00\x01"})
        self.assertTrue(r["ok"], r.get("error"))
        recs = caudit.read_recent()
        self.assertEqual(len(recs), 1)
        self.assertIn("raw", recs[0])           # 走了兜底分支

    def test_read_recent_missing_log_is_empty(self):
        self.assertEqual(caudit.read_recent(), [])

    def test_read_recent_skips_corrupt_lines(self):
        caudit.record({"action": "good1"})
        with open(caudit._log_path(), "a", encoding="utf-8") as f:
            f.write("{这不是合法 json\n")       # 手插一行坏的
        caudit.record({"action": "good2"})
        recs = caudit.read_recent()
        self.assertEqual([x["action"] for x in recs], ["good1", "good2"])   # 坏行跳过、好行照读

    def test_limit_zero_reads_all(self):
        for i in range(5):
            caudit.record({"action": "n%d" % i})
        self.assertEqual(len(caudit.read_recent(limit=0)), 5)
        self.assertEqual(len(caudit.read_recent(limit=2)), 2)


if __name__ == "__main__":
    unittest.main()
