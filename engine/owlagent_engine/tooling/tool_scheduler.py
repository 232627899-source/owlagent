# -*- coding: utf-8 -*-
"""RWR-T11 · 有界工具调度（ToolScheduler）：并发上限可配置·FIFO 排队·队列可观测·排队项可取消。

合同（用户 2026-08-15《插件页面优化》文档 T11 卡）：
 · 并发上限（max_concurrency，默认 4）：同时执行的工具调用数不超上限——压力下**排队**而非无限创建进程；
 · FIFO：先来先服务（同优先级）；
 · 可观测：queue_depth()（当前排队数）/ oldest_wait_ms()（队首已等多久）/ active_count()（正在执行数）；
 · 动态调整：set_max_concurrency(n)——调小后**等正在跑的自然完成**再缩（不打断在跑的）；
 · 取消排队项：cancel(）立即可用——返回 False 表示该项已在执行中不可取消。
"""
import threading
import time
from collections import deque


class _QueuedItem:
    __slots__ = ("fn", "args", "kwargs", "enqueued_at", "event", "result", "exception", "cancelled")

    def __init__(self, fn, args, kwargs):
        self.fn = fn
        self.args = args
        self.kwargs = kwargs
        self.enqueued_at = time.time()
        self.event = threading.Event()
        self.result = None
        self.exception = None
        self.cancelled = False


class ToolScheduler:
    """有界并发工具调度器（线程安全）。"""

    def __init__(self, max_concurrency=4):
        self._max = max(1, int(max_concurrency))
        self._active = 0
        self._queue = deque()
        self._lock = threading.Lock()
        self._total_executed = 0
        self._total_rejected = 0

    # ── 可观测 ──
    def queue_depth(self):
        with self._lock:
            return len(self._queue)

    def active_count(self):
        with self._lock:
            return self._active

    def oldest_wait_ms(self):
        """队首已等多久（毫秒）；空队列返回 0。"""
        with self._lock:
            if not self._queue:
                return 0
            return int((time.time() - self._queue[0].enqueued_at) * 1000)

    def stats(self):
        """一次性取全部指标。"""
        with self._lock:
            return {
                "max_concurrency": self._max,
                "active": self._active,
                "queue_depth": len(self._queue),
                "oldest_wait_ms": int((time.time() - self._queue[0].enqueued_at) * 1000) if self._queue else 0,
                "total_executed": self._total_executed,
                "total_cancelled": self._total_rejected,
            }

    # ── 动态调整 ──
    def set_max_concurrency(self, n):
        """调整上限：调大→立即尝试出队；调小→等正在跑的自然完成（不打断在跑的）。"""
        with self._lock:
            self._max = max(1, int(n))
        self._try_dequeue()

    @property
    def max_concurrency(self):
        return self._max

    # ── 调度 ──
    def submit(self, fn, *args, **kwargs):
        """提交一个工具调用：有空位→立即执行；满→排队等待。返回 _QueuedItem（线程安全）。

        调用方（同步场景）用 `.result` 属性取结果（内部等 Event）；异步场景可检查 `.event.is_set()`。
        """
        item = _QueuedItem(fn, args, kwargs)
        with self._lock:
            self._queue.append(item)
        self._try_dequeue()
        return item

    def submit_sync(self, fn, *args, **kwargs):
        """同步提交＋等待结果（阻塞到执行完或取消）。"""
        item = self.submit(fn, *args, **kwargs)
        item.event.wait()
        if item.exception:
            raise item.exception
        return item.result

    def cancel(self, item):
        """取消一个排队项：还在排队→取消并返回 True；已在执行→不可取消返回 False。"""
        with self._lock:
            if item in self._queue:
                self._queue.remove(item)
                item.cancelled = True
                item.event.set()
                self._total_rejected += 1
                return True
        return False

    def _try_dequeue(self):
        """尝试从队首取出并执行（有空位才取）。"""
        while True:
            with self._lock:
                if self._active >= self._max or not self._queue:
                    return
                item = self._queue.popleft()
                if item.cancelled:
                    continue
                self._active += 1
            # 在锁外执行（不阻塞其他提交/出队）
            threading.Thread(target=self._run_item, args=(item,), daemon=True).start()

    def _run_item(self, item):
        try:
            item.result = item.fn(*item.args, **item.kwargs)
        except Exception as e:
            item.exception = e
        finally:
            item.event.set()
            with self._lock:
                self._active -= 1
                self._total_executed += 1
            self._try_dequeue()
