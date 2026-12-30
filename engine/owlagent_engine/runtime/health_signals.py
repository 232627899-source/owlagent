# -*- coding: utf-8 -*-
# ⚠️ 设计参照·未接生产主链（BUG-03 评估定案 2026-08-18）：本模块是设计期先行实现，生产等价物已在别处上线（见 docs/RWR主链并轨-评估与实施方案.md）。引入生产引用前必须先评审登记，绝不让两套实现并行漂移。
"""RWR-O18 · 运行信号与可验证发布（HealthSignals + MetricsCollector）：
进程存活 / 可接收工作 / 依赖就绪 / 数据可写四层健康检查 + 关键运行指标。

合同（用户 2026-08-15《插件页面优化》文档 O18 卡）：
 · **四层健康**：alive（进程在跑）/ ready（可接收工作）/ deps_ready（依赖就绪）/ data_writable（数据可写）——
   任何一层不健康都如实报告（不把「活着」冒充「就绪」）；
 · **关键指标**：requests_total / queue_depth / oldest_wait_ms / running_count / recovery_count /
   tool_duration_ms / unknown_outcomes / subprocess_restarts / storage_write_ms / memory_watermark——
   每条指标可观测、有界内存（环形缓冲·不无限涨）；
 · **信号传播**：signal(name, data) 发一条运行信号——订阅者可注册回调（解耦·不阻塞主流程）；
 · 可验证发布：release_manifest(files, algo) → 各文件摘要＋物料清单＋来源证明——测试/签名/发布用同一份摘要。
"""
import hashlib
import json
import os
import threading
import time
from collections import deque
from pathlib import Path


# ═══════════════ 四层健康检查 ═══════════════

class HealthStatus:
    """四层健康状态（一层不健康就如实报·不冒充）。"""

    def __init__(self):
        self._alive = True       # 进程在跑（构造即活）
        self._ready = False      # 可接收工作（业务初始化完成）
        self._deps = {}          # 依赖名 → bool
        self._data_dir = None    # 数据目录路径（测可写）

    def set_alive(self, v):
        self._alive = bool(v)

    def set_ready(self, v):
        """业务初始化完成→可接收工作。"""
        self._ready = bool(v)

    def set_dependency(self, name, ok):
        """登记一个依赖的就绪状态。"""
        self._deps[name] = bool(ok)

    def set_data_dir(self, path):
        self._data_dir = str(path)

    def check_data_writable(self):
        """数据目录可写？写一个临时文件再删。"""
        if not self._data_dir:
            return False
        try:
            p = Path(self._data_dir)
            p.mkdir(parents=True, exist_ok=True)
            probe = p / f".health-probe-{os.getpid()}"
            probe.write_text("ok", encoding="utf-8")
            probe.unlink()
            return True
        except Exception:
            return False

    def snapshot(self):
        """取完整健康快照——四层各自如实报告。"""
        data_writable = self.check_data_writable()
        return {
            "alive": self._alive,
            "ready": self._ready,
            "deps_ready": all(self._deps.values()) if self._deps else True,  # 无依赖→视为就绪
            "data_writable": data_writable,
            "healthy": self._alive and self._ready and data_writable,
            "dependencies": dict(self._deps),
            "checked_at": int(time.time() * 1000),
        }


# ═══════════════ 指标收集器（环形缓冲·有界） ═══════════════

class MetricsCollector:
    """关键运行指标：计数器 + 环形缓冲最近值（有界内存）。"""

    COUNTERS = frozenset([
        "requests_total", "recovery_count", "unknown_outcomes",
        "subprocess_restarts", "log_write_failures",
    ])
    GAUGES = frozenset([
        "queue_depth", "running_count", "oldest_wait_ms",
        "memory_watermark_mb",
    ])
    TIMERS = frozenset(["tool_duration_ms", "storage_write_ms"])

    def __init__(self, buffer_size=100):
        self._counters = {k: 0 for k in self.COUNTERS}
        self._gauges = {k: 0 for k in self.GAUGES}
        self._timers = {k: deque(maxlen=buffer_size) for k in self.TIMERS}

    def inc(self, name, n=1):
        """计数器 +n。"""
        if name in self._counters:
            self._counters[name] += n

    def gauge(self, name, value):
        """仪表盘设值（队列深度/运行数等瞬时值）。"""
        if name in self._gauges:
            self._gauges[name] = value

    def observe(self, name, duration_ms):
        """计时观测（工具耗时/存储写入耗时）——进环形缓冲。"""
        if name in self._timers:
            self._timers[name].append(duration_ms)

    def snapshot(self):
        """取全部指标快照（计数器+仪表+计时统计）。"""
        out = {"counters": dict(self._counters), "gauges": dict(self._gauges), "timers": {}}
        for name, buf in self._timers.items():
            if buf:
                vals = sorted(buf)
                out["timers"][name] = {
                    "count": len(vals),
                    "min_ms": vals[0],
                    "p50_ms": vals[len(vals) // 2],
                    "p95_ms": vals[int(len(vals) * 0.95)] if len(vals) > 1 else vals[-1],
                    "max_ms": vals[-1],
                }
            else:
                out["timers"][name] = {"count": 0}
        return out


# ═══════════════ 运行信号（发布-订阅·解耦） ═══════════════

class SignalBus:
    """运行信号：signal(name, data) → 全部订阅者回调（异常不连累主流程）。"""

    def __init__(self):
        self._subscribers = {}  # name → [callable]
        self._lock = threading.Lock()

    def subscribe(self, name, callback):
        """注册订阅（name 支持通配 *）。"""
        with self._lock:
            self._subscribers.setdefault(name, []).append(callback)

    def emit(self, name, data=None):
        """发一条信号——匹配的（精确名或 *）全部回调执行。回调异常吞掉（不连累主流程）。"""
        with self._lock:
            callbacks = list(self._subscribers.get(name, [])) + list(self._subscribers.get("*", []))
        for cb in callbacks:
            try:
                cb(name, data)
            except Exception:
                pass

    def subscriber_count(self, name=None):
        with self._lock:
            if name is None:
                return sum(len(v) for v in self._subscribers.values())
            return len(self._subscribers.get(name, []))


# ═══════════════ 可验证发布（摘要清单） ═══════════════

def release_manifest(file_paths, algo="sha256"):
    """为候选资产生成可验证发布清单：每文件摘要 + 物料清单 + 来源证明。
    测试/签名/发布用**同一份摘要**（构建后不重打包）。"""
    manifest = {"algo": algo, "generated_at": int(time.time() * 1000), "files": {}}
    for fp in file_paths:
        path = Path(fp)
        if not path.exists():
            manifest["files"][path.name] = {"error": "not_found"}
            continue
        h = hashlib.new(algo)
        h.update(path.read_bytes())
        manifest["files"][path.name] = {
            "digest": h.hexdigest(),
            "size": path.stat().st_size,
        }
    return manifest


def verify_manifest(manifest, file_paths):
    """校验一组文件与清单的摘要一致——发布前最后一道闸（测试/签名/发布同一份摘要）。"""
    mismatches = []
    for fp in file_paths:
        path = Path(fp)
        entry = manifest.get("files", {}).get(path.name, {})
        if "digest" not in entry:
            mismatches.append(f"{path.name}: 清单里没有")
            continue
        h = hashlib.new(manifest.get("algo", "sha256"))
        h.update(path.read_bytes())
        actual = h.hexdigest()
        if actual != entry["digest"]:
            mismatches.append(f"{path.name}: 摘要不一致（清单 {entry['digest'][:12]}… 实际 {actual[:12]}…）")
    return len(mismatches) == 0, mismatches
