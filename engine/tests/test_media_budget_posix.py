# -*- coding: utf-8 -*-
"""CPU 与内存余量：容器限了用量要按限额算；macOS 上读得到空闲内存（原先恒为 0，预览永远借不到空闲的 CPU）。"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import media_budget as mb

VM_STAT = """Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10000.
Pages active:                            400000.
Pages inactive:                          300000.
Pages speculative:                         5000.
Pages throttled:                              0.
Pages wired down:                        150000.
Pages purgeable:                           1000.
"Translation faults":                 123456789.
"""


class TestQuota(unittest.TestCase):
    def _cpus(self, **files):
        with tempfile.TemporaryDirectory() as d:
            for name, text in files.items():
                p = Path(d, name.replace("__", "/").replace("_max", ".max").replace("cfs", "cpu.cfs"))
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(text)
            return mb._quota_cpus(d)

    def test_limits(self):
        self.assertEqual(self._cpus(cpu_max="200000 100000\n"), 2)
        self.assertEqual(self._cpus(cpu_max="150000 100000\n"), 2, "一核半按两核算")
        self.assertEqual(self._cpus(cpu_max="20000 100000\n"), 1)
        self.assertEqual(self._cpus(cpu_max="max 100000\n"), 0, "没限")
        self.assertEqual(self._cpus(cpu_max="乱写"), 0)
        self.assertEqual(self._cpus(), 0)
        self.assertEqual(self._cpus(cpu__cfs_quota_us="300000\n", cpu__cfs_period_us="100000\n"), 3, "旧版内核的写法")
        self.assertEqual(self._cpus(cpu__cfs_quota_us="-1\n", cpu__cfs_period_us="100000\n"), 0)

    def test_cores_takes_the_smaller(self):
        with mock.patch.object(mb.sys, "platform", "linux"), mock.patch.object(mb.os, "process_cpu_count", return_value=16, create=True):
            for quota, want in ((2, 2), (0, 16), (64, 16)):
                with mock.patch.object(mb, "_quota_cpus", return_value=quota):
                    self.assertEqual(mb.cores(), want)


class TestFreeMemory(unittest.TestCase):
    def test_vm_stat_text(self):
        self.assertEqual(mb._vm_stat_free(VM_STAT), 16384 * 316000)
        for bad in ("", "Pages free: 1.", "page size of 16384 bytes"):
            self.assertEqual(mb._vm_stat_free(bad), 0)

    if sys.platform == "darwin":
        def test_real_machine(self):
            free = mb._free_memory()
            self.assertGreater(free, 0)
            self.assertLessEqual(free, mb._physical_memory())


if __name__ == "__main__":
    unittest.main()
