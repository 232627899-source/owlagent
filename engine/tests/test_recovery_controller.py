# -*- coding: utf-8 -*-
"""RWR-R12 · 停止与恢复控制器合同测试：可等待取消·代际令牌·冻结快照·内容寻址去重。"""
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.runtime.recovery_controller import (  # noqa: E402
    GenerationToken, CancellationHandle, freeze_input, verify_input_snapshot,
    ContentAddressedStore, RecoveryController,
)


class TestGenerationToken(unittest.TestCase):
    def test_generation_increments(self):
        t = GenerationToken()
        self.assertEqual(t.current, 0)
        g1 = t.next_generation()
        self.assertEqual(g1, 1)
        self.assertTrue(t.is_current(1))
        g2 = t.next_generation()
        self.assertEqual(g2, 2)
        self.assertFalse(t.is_current(1), "旧代不再当前")
        self.assertTrue(t.is_current(2))

    def test_zombie_write_rejected(self):
        """代际令牌防僵尸：进程 A（gen=1）崩溃 → 接管产生 gen=2 → A 的写入被拒。"""
        t = GenerationToken()
        gen_a = t.next_generation()  # A 启动
        t.next_generation()          # A 崩了，B 接管
        self.assertFalse(t.is_current(gen_a), "A 的代已过期，写入应被拒")
        self.assertTrue(t.is_current(2), "B 的代当前，写入放行")


class TestCancellationHandle(unittest.TestCase):
    def test_graceful_stop(self):
        h = CancellationHandle()
        self.assertFalse(h.cancelled)
        h.request_stop("graceful", "user-cancel")
        self.assertTrue(h.cancelled)
        self.assertEqual(h.level, "graceful")
        self.assertEqual(h.reason, "user-cancel")
        self.assertTrue(h.wait(0), "已取消 → wait 立即返回 True")

    def test_double_stop_idempotent(self):
        h = CancellationHandle()
        self.assertTrue(h.request_stop("graceful"))
        self.assertFalse(h.request_stop("forceful"), "第二次请求取消返回 False（幂等）")
        self.assertEqual(h.level, "graceful", "级别不被第二次覆盖")

    def test_wait_timeout(self):
        h = CancellationHandle()
        self.assertFalse(h.wait(0.05), "未被取消 → 超时返回 False")


class TestFrozenInputSnapshot(unittest.TestCase):
    def test_freeze_and_verify(self):
        msgs = [{"role": "user", "content": "帮我做一份报告"}]
        snap = freeze_input(msgs, system="你是助手", memory="用户偏好")
        self.assertEqual(len(snap["digest"]), 16)
        self.assertTrue(verify_input_snapshot(snap, msgs, "你是助手", "用户偏好"),
                        "同输入 → digest 一致")

    def test_input_change_detected(self):
        msgs = [{"role": "user", "content": "原始指令"}]
        snap = freeze_input(msgs)
        changed = [{"role": "user", "content": "被改过的指令"}]
        self.assertFalse(verify_input_snapshot(snap, changed),
                         "输入变了 → digest 不一致 → 恢复时应拒（不静默跑出不同结果）")

    def test_snapshot_is_frozen(self):
        """冻结后改原列表不影响快照（浅拷贝切断顶层别名）。"""
        msgs = [{"role": "user", "content": "A"}]
        snap = freeze_input(msgs)
        msgs[0]["content"] = "B"  # 改原字典
        # 快照的第一层列表是新的（但里面的 dict 是共享的——浅拷贝只切顶层）
        # 深层改不影响 digest 校验结果吗？——不影响：freeze 时就序列化了，digest 是当时的
        self.assertTrue(verify_input_snapshot(snap, [{"role": "user", "content": "A"}]),
                        "快照仍校验通过（digest 是冻结时的）")


class TestContentAddressedStore(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="oa_r12_")
        self.store = ContentAddressedStore(self.dir)

    def tearDown(self):
        import shutil
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_put_get_roundtrip(self):
        r = self.store.put("Hello, 世界", ext="txt")
        self.assertEqual(len(r["digest"]), 16)
        got = self.store.get(r["digest"])
        self.assertEqual(got, "Hello, 世界".encode("utf-8"))

    def test_same_content_dedup(self):
        """同内容只存一份（去重）：两次 put 同内容→同 digest·同路径。"""
        r1 = self.store.put("相同内容", ext="txt")
        r2 = self.store.put("相同内容", ext="txt")
        self.assertEqual(r1["digest"], r2["digest"])
        self.assertEqual(r1["path"], r2["path"])

    def test_different_content_different_digest(self):
        r1 = self.store.put("A", ext="txt")
        r2 = self.store.put("B", ext="txt")
        self.assertNotEqual(r1["digest"], r2["digest"])

    def test_has_and_missing(self):
        r = self.store.put("X")
        self.assertTrue(self.store.has(r["digest"]))
        self.assertFalse(self.store.has("ffffffffffffffff"))


class TestRecoveryController(unittest.TestCase):
    def test_full_lifecycle(self):
        """完整生命周期：start_run（冻结快照+代）→ request_stop → take_over（新代）。"""
        rc = RecoveryController()
        run = rc.start_run(
            [{"role": "user", "content": "做视频"}],
            system="你是助手",
        )
        self.assertEqual(run["generation"], 0)
        self.assertTrue(run["snapshot"]["digest"])

        # 停止
        rc.request_stop("graceful", "user-cancel")
        self.assertTrue(rc.handle.cancelled)

        # 接管（新代）
        new_gen = rc.take_over()
        self.assertEqual(new_gen, 1)
        self.assertTrue(rc.should_accept_write(1), "新代写入放行")
        self.assertFalse(rc.should_accept_write(0), "旧代写入拒绝（防僵尸）")


if __name__ == "__main__":
    unittest.main()
