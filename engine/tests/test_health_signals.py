# -*- coding: utf-8 -*-
"""RWR-O18 · 运行信号与可验证发布合同测试：四层健康·指标有界·信号传播·发布摘要一致。"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.runtime.health_signals import (  # noqa: E402
    HealthStatus, MetricsCollector, SignalBus,
    release_manifest, verify_manifest,
)


class TestHealthStatus(unittest.TestCase):
    def test_four_layers_all_healthy(self):
        hs = HealthStatus()
        d = tempfile.mkdtemp(prefix="oa_h_")
        try:
            hs.set_data_dir(d)
            hs.set_ready(True)
            hs.set_dependency("model_store", True)
            hs.set_dependency("media_store", True)
            snap = hs.snapshot()
            self.assertTrue(snap["alive"])
            self.assertTrue(snap["ready"])
            self.assertTrue(snap["deps_ready"])
            self.assertTrue(snap["data_writable"])
            self.assertTrue(snap["healthy"])
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)

    def test_not_ready_reported_honestly(self):
        """ready=False → healthy=False（不冒充就绪）。"""
        hs = HealthStatus()
        d = tempfile.mkdtemp(prefix="oa_h_")
        try:
            hs.set_data_dir(d)
            hs.set_ready(False)  # 业务没初始化完
            snap = hs.snapshot()
            self.assertTrue(snap["alive"], "进程活着")
            self.assertFalse(snap["ready"], "但还没就绪")
            self.assertFalse(snap["healthy"], "活着≠健康（如实报告）")
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)

    def test_data_not_writable_reported(self):
        """数据目录不可写 → data_writable=False → healthy=False。
        用同名文件挡路模拟不可写（Windows 管理员对 chmod 只读目录照样能写——用文件挡更可移植）。"""
        d = tempfile.mkdtemp(prefix="oa_h_")
        try:
            blocker = Path(d) / "blocked"
            blocker.write_text("I am a file", encoding="utf-8")  # 文件占了目录位置
            hs = HealthStatus()
            hs.set_ready(True)
            hs.set_data_dir(str(blocker / "sub"))  # blocker 是文件 → mkdir 会 ENOTDIR
            snap = hs.snapshot()
            self.assertFalse(snap["data_writable"])
            self.assertFalse(snap["healthy"])
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)

    def test_dependency_not_ready_reported(self):
        """任一依赖不就绪 → deps_ready=False。"""
        hs = HealthStatus()
        hs.set_dependency("db", True)
        hs.set_dependency("cache", False)
        snap = hs.snapshot()
        self.assertFalse(snap["deps_ready"])
        self.assertFalse(snap["healthy"])


class TestMetricsCollector(unittest.TestCase):
    def test_counters(self):
        m = MetricsCollector()
        m.inc("requests_total")
        m.inc("requests_total")
        m.inc("recovery_count", 3)
        snap = m.snapshot()
        self.assertEqual(snap["counters"]["requests_total"], 2)
        self.assertEqual(snap["counters"]["recovery_count"], 3)

    def test_gauges(self):
        m = MetricsCollector()
        m.gauge("queue_depth", 5)
        m.gauge("running_count", 3)
        m.gauge("memory_watermark_mb", 512)
        snap = m.snapshot()
        self.assertEqual(snap["gauges"]["queue_depth"], 5)
        self.assertEqual(snap["gauges"]["running_count"], 3)

    def test_timers_with_percentiles(self):
        """计时观测：环形缓冲 + 百分位统计（p50/p95/max）。"""
        m = MetricsCollector(buffer_size=100)
        for i in range(1, 21):  # 1..20ms
            m.observe("tool_duration_ms", i * 10)
        snap = m.snapshot()
        t = snap["timers"]["tool_duration_ms"]
        self.assertEqual(t["count"], 20)
        self.assertEqual(t["min_ms"], 10)
        self.assertEqual(t["max_ms"], 200)
        self.assertGreater(t["p95_ms"], t["p50_ms"])
        self.assertGreater(t["p50_ms"], t["min_ms"])

    def test_buffer_bounded(self):
        """环形缓冲有界：写 200 条只留最近 100 条（内存不无限涨）。"""
        m = MetricsCollector(buffer_size=100)
        for i in range(200):
            m.observe("storage_write_ms", i)
        snap = m.snapshot()
        self.assertEqual(snap["timers"]["storage_write_ms"]["count"], 100, "只留最近 100 条")
        self.assertEqual(snap["timers"]["storage_write_ms"]["max_ms"], 199, "是最新的值")


class TestSignalBus(unittest.TestCase):
    def test_emit_exact_match(self):
        bus = SignalBus()
        received = []
        bus.subscribe("run.started", lambda n, d: received.append((n, d)))
        bus.emit("run.started", {"runId": "r1"})
        self.assertEqual(len(received), 1)
        self.assertEqual(received[0][0], "run.started")
        self.assertEqual(received[0][1]["runId"], "r1")

    def test_wildcard_subscription(self):
        bus = SignalBus()
        received = []
        bus.subscribe("*", lambda n, d: received.append(n))
        bus.emit("run.started", None)
        bus.emit("tool.finished", None)
        bus.emit("other.signal", None)
        self.assertEqual(len(received), 3, "通配 * 收到全部信号")

    def test_subscriber_exception_not_propagate(self):
        """订阅者异常不连累主流程（emit 后正常返回）。"""
        bus = SignalBus()
        ok = []
        bus.subscribe("test", lambda n, d: 1 / 0)  # 会炸
        bus.subscribe("test", lambda n, d: ok.append(n))  # 炸了不影响这个
        bus.emit("test")  # 不抛异常
        self.assertEqual(ok, ["test"], "第二个订阅者照常执行")


class TestReleaseManifest(unittest.TestCase):
    def test_manifest_and_verify(self):
        """清单生成＋校验一致→通过。"""
        d = tempfile.mkdtemp(prefix="oa_rel_")
        try:
            f1 = Path(d) / "app.js"
            f2 = Path(d) / "style.css"
            f1.write_text("console.log('hello')", encoding="utf-8")
            f2.write_text("body{}", encoding="utf-8")
            manifest = release_manifest([f1, f2])
            self.assertIn("app.js", manifest["files"])
            self.assertIn("style.css", manifest["files"])
            self.assertTrue(len(manifest["files"]["app.js"]["digest"]) >= 32)
            ok, errs = verify_manifest(manifest, [f1, f2])
            self.assertTrue(ok, str(errs))
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)

    def test_verify_detects_tampering(self):
        """文件被改 → 摘要不一致 → 校验拒。"""
        d = tempfile.mkdtemp(prefix="oa_rel_")
        try:
            f = Path(d) / "app.js"
            f.write_text("original", encoding="utf-8")
            manifest = release_manifest([f])
            f.write_text("tampered!", encoding="utf-8")  # 篡改
            ok, errs = verify_manifest(manifest, [f])
            self.assertFalse(ok)
            self.assertTrue(any("不一致" in e for e in errs))
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)

    def test_missing_file_in_manifest(self):
        d = tempfile.mkdtemp(prefix="oa_rel_")
        try:
            f = Path(d) / "missing.js"
            manifest = release_manifest([f])
            self.assertEqual(manifest["files"]["missing.js"]["error"], "not_found")
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
