# -*- coding: utf-8 -*-
"""RWR-T11 · 有界工具调度合同测试：并发超限排队不执行·队列可观测·取消排队项·动态调整上限。"""
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.tooling.tool_scheduler import ToolScheduler  # noqa: E402


class TestToolScheduler(unittest.TestCase):
    def test_concurrency_limit_enforced(self):
        """并发上限 2：同时提交 4 个慢调用→只有 2 个在跑、2 个排队（新请求不执行）。"""
        s = ToolScheduler(max_concurrency=2)
        running = []
        done = []

        def slow(tag):
            running.append(tag)
            time.sleep(0.15)
            done.append(tag)
            return f"done_{tag}"

        items = [s.submit(slow, i) for i in range(4)]
        time.sleep(0.05)  # 等前两个开始跑

        self.assertEqual(s.active_count(), 2, "同时只跑 2 个")
        self.assertEqual(s.queue_depth(), 2, "另外 2 个排队")
        self.assertEqual(len(running), 2, "只有 2 个真正开始执行")
        self.assertEqual(len(done), 0)

        # 等全部完成
        for it in items:
            it.event.wait()
        self.assertEqual(len(done), 4, "最终全部完成")
        self.assertEqual(s.queue_depth(), 0)
        self.assertEqual(s.active_count(), 0)
        self.assertEqual(s.stats()["total_executed"], 4)

    def test_fifo_order(self):
        """FIFO：先来先执行（同并发上限 1 时严格顺序）。"""
        s = ToolScheduler(max_concurrency=1)
        order = []

        def fast(tag):
            order.append(tag)
            return tag

        for i in range(5):
            s.submit_sync(fast, i)
        self.assertEqual(order, [0, 1, 2, 3, 4], "严格 FIFO")

    def test_queue_observability(self):
        """队列长度＋最老等待时间可观测。"""
        s = ToolScheduler(max_concurrency=1)

        def slow():
            time.sleep(0.2)
            return "ok"

        s.submit(slow)  # 占住唯一名额
        queued = s.submit(slow)  # 排队
        time.sleep(0.1)  # 等一下让排队时间累积

        self.assertEqual(s.queue_depth(), 1)
        wait1 = s.oldest_wait_ms()
        self.assertGreater(wait1, 50, f"最老等待应 ≥50ms，实际 {wait1}ms")
        stats = s.stats()
        self.assertEqual(stats["queue_depth"], 1)
        self.assertGreater(stats["oldest_wait_ms"], 50)
        queued.event.wait()

    def test_cancel_queued_item(self):
        """取消排队项：还在排队→取消成功（返回 True）；已在执行→不可取消（返回 False）。"""
        s = ToolScheduler(max_concurrency=1)

        def slow():
            time.sleep(0.15)
            return "ok"

        running_item = s.submit(slow)  # 占住
        queued_item = s.submit(slow)   # 排队
        time.sleep(0.03)

        # 取消排队的 → True
        self.assertTrue(s.cancel(queued_item))
        self.assertTrue(queued_item.cancelled)
        self.assertTrue(queued_item.event.is_set(), "取消后 Event 置位（调用方不再等")

        # 取消正在跑的 → False（已在执行）
        self.assertFalse(s.cancel(running_item))
        running_item.event.wait()

    def test_dynamic_adjust(self):
        """动态调整上限：调大→排队的立即开跑；调小→不打断在跑的。"""
        s = ToolScheduler(max_concurrency=1)
        running = []

        def slow(tag):
            running.append(tag)
            time.sleep(0.1)
            return tag

        items = [s.submit(slow, i) for i in range(4)]
        time.sleep(0.03)
        self.assertEqual(s.active_count(), 1)

        # 调大到 3 → 排队的立即开跑
        s.set_max_concurrency(3)
        time.sleep(0.05)
        self.assertEqual(s.active_count(), 3, "调大后 3 个在跑")

        for it in items:
            it.event.wait()
        self.assertEqual(s.max_concurrency, 3)

    def test_never_exceeds_limit_under_pressure(self):
        """压力下不无限创建：始终 active ≤ max。"""
        s = ToolScheduler(max_concurrency=2)
        peak = 0

        def track():
            nonlocal peak
            current = s.active_count()
            if current > peak:
                peak = current
            time.sleep(0.01)
            return "ok"

        items = [s.submit(track) for _ in range(20)]
        for it in items:
            it.event.wait()
        self.assertLessEqual(peak, 2, f"峰值并发 {peak} 绝不超上限 2")


if __name__ == "__main__":
    unittest.main()
