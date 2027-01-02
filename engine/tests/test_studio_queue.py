"""成片在等待生图时持续回报队列位置，任务间隔离，完成/异常后回收。"""
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from owlagent_engine import media_budget as budget


class StudioQueueTest(unittest.TestCase):
    def test_wait_per_request(self):
        for resource, label in [("local-image", "本地生图"), ("remote-image", "远程生图")]:
            with self.subTest(resource=resource), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                with patch.object(budget, "root", return_value=root):
                    first, second, seen = threading.Event(), threading.Event(), []
                    threads = []
                    def run(tag, ready):
                        def report(text):
                            seen.append((tag, text))
                            ready.set()
                        with budget.report_queue(report):
                            with budget.slot(resource, 1, timeout=8):
                                seen.append((tag, "running"))
                    with budget.slot(resource, 1):
                        for tag, ready in [("a", first), ("b", second)]:
                            thread = threading.Thread(target=run, args=(tag, ready))
                            threads.append(thread)
                            thread.start()
                            self.assertTrue(ready.wait(4))
                    for thread in threads:
                        thread.join(10)
                        self.assertFalse(thread.is_alive())
                    self.assertEqual([tag for tag, msg in seen if msg == "running"], ["a", "b"])
                    self.assertIn(("a", f"正在等待{label}，排队第 1 位，轮到后自动开始。"), seen)
                    self.assertIn(("b", f"正在等待{label}，排队第 2 位，轮到后自动开始。"), seen)
                    self.assertIn(("b", f"排队结束，开始{label}。"), seen)
                    self.assertFalse(list(root.glob("*.wait")))

    def test_scoped_callback_is_not_retained(self):
        a, b = [], []
        with patch.object(budget, "root", return_value=None):
            with budget.slot("local-image", 1):
                with budget.report_queue(a.append):
                    with self.assertRaises(budget.QueueTimeout), budget.report_queue(b.append):
                        with budget.slot("local-image", 1, timeout=.02):
                            self.fail("不可越过已在使用的名额")
                    with self.assertRaises(budget.QueueTimeout), budget.slot("local-image", 1, timeout=.02):
                        pass
                with self.assertRaises(budget.QueueTimeout), budget.slot("local-image", 1, timeout=.02):
                    pass
        self.assertEqual(len(a), 1)
        self.assertEqual(len(b), 1)
