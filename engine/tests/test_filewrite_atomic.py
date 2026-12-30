# -*- coding: utf-8 -*-
"""chat-core-21/22（2026-09-12 审查发现）：
- 非 UTF-8（GBK）老文件改完被顺带转成 UTF-8 → 能无损就按原编码写回；
- 写回非原子（崩溃留半截）→ 同目录 .tmp + os.replace；整夹复制同名覆盖不备份 → copy_function 先留「覆盖前备份」。
全部在临时受管根上真跑，零污染。"""
import multiprocessing
import os
from pathlib import Path
import tempfile
import unittest

from owlagent_engine import filewrite, fsafety, tools


def _write_process(full, payload, barrier, results):
    try:
        from pathlib import Path

        original = Path.write_bytes

        def synchronized_write(target, data):
            barrier.wait(timeout=15)
            result = original(target, data)
            results.put(("ok", payload.decode("utf-8"), str(target)))
            return result

        Path.write_bytes = synchronized_write
        filewrite._write_back(full, payload.decode("utf-8"), b"", True)
    except Exception as exc:  # noqa: BLE001
        results.put(("error", f"{type(exc).__name__}: {exc}", str(full)))


class TestEditKeepsOriginalEncoding(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self._old = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp.name

    def tearDown(self):
        if self._old is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old
        self.tmp.cleanup()

    def test_gbk_file_stays_gbk_after_edit(self):
        full = fsafety.resolve_in_root("老文件.txt")
        full.parent.mkdir(parents=True, exist_ok=True)
        full.write_bytes("旧的一行\n第二行照旧\n".encode("gb18030"))  # GBK 老文件
        out = tools.tool_edit_file({"path": "老文件.txt", "old": "第二行照旧", "new": "第二行改了"})
        self.assertIn("打补丁", out, f"编辑应成功：{out}")
        data = full.read_bytes()
        decoded = data.decode("gb18030")  # 写回后仍是 GBK 可解码（没被转成 UTF-8）
        self.assertIn("第二行改了", decoded)
        self.assertIn("无损写回", out, "回执必须注明按原编码无损写回")
        self.assertNotIn("转存", out, "能无损就不许再提转存 UTF-8")

    def test_gbk_unencodable_char_falls_back_to_utf8_with_note(self):
        # gb18030 能覆盖全 Unicode——所谓「有损」路径其实是「任何内容都不许丢」：
        # 写回的字节按嗅探编码解码回来，新加的内容必须一字不差地在。
        full = fsafety.resolve_in_root("老文件2.txt")
        full.parent.mkdir(parents=True, exist_ok=True)
        full.write_bytes("旧内容一行\n".encode("gb18030"))
        out = tools.tool_edit_file({"path": "老文件2.txt", "old": "旧内容一行", "new": "新加了 GBK 编不了的 emoji 🔥"})
        self.assertIn("打补丁", out, f"编辑应成功：{out}")
        data = full.read_bytes()
        enc = tools._sniff_encoding(data[:65536])
        self.assertIn("🔥", data.decode(enc), f"按 {enc} 解码回来新内容必须一字不差")
        self.assertTrue("无损写回" in out or "转存为 UTF-8" in out, "回执必须如实注明走的哪条写回路")

    def test_write_back_is_atomic_no_tmp_residue(self):
        full = fsafety.resolve_in_root("原子.txt")
        full.parent.mkdir(parents=True, exist_ok=True)
        full.write_bytes("原文 a\n".encode("utf-8"))
        out = tools.tool_edit_file({"path": "原子.txt", "old": "原文 a", "new": "原文 b"})
        self.assertIn("打补丁", out)
        leftovers = [p for p in os.listdir(full.parent) if p.endswith(".tmp") or "owlagent-edit" in p]
        self.assertEqual(leftovers, [], "写完后绝不残留 .tmp")

    def test_write_back_failure_keeps_original_intact(self):
        # 模拟落盘失败（桩 os.replace 抛错）→ 原文件一个字节都不能动、失败如实报
        import os as _os
        full = fsafety.resolve_in_root("护原文.txt")
        full.parent.mkdir(parents=True, exist_ok=True)
        original = "原文不能动\n".encode("utf-8")
        full.write_bytes(original)
        real_replace = _os.replace

        def _boom(*_a, **_kw):
            raise OSError("模拟落盘失败")

        _os.replace = _boom
        try:
            out = tools.tool_edit_file({"path": "护原文.txt", "old": "原文不能动", "new": "别动"})
        finally:
            _os.replace = real_replace
        self.assertIn("失败", out, "写不进必须如实报失败")
        self.assertEqual(full.read_bytes(), original, "写失败时原文件一个字节都不许变")
        leftovers = [p for p in os.listdir(full.parent) if p.endswith(".tmp") or "owlagent-edit" in p]
        self.assertEqual(leftovers, [], "失败后也不留 .tmp 残骸")


    def test_two_processes_never_share_a_write_temp_file(self):
        full = fsafety.resolve_in_root("并行写回.txt")
        full.parent.mkdir(parents=True, exist_ok=True)
        full.write_bytes(b"original")
        ctx = multiprocessing.get_context("spawn")
        barrier = ctx.Barrier(2)
        results = ctx.Queue()
        processes = [ctx.Process(target=_write_process, args=(full, payload, barrier, results))
                     for payload in (b"writer-A", b"writer-B")]
        try:
            for process in processes:
                process.start()
            for process in processes:
                process.join(timeout=30)
            self.assertFalse(any(process.is_alive() for process in processes), "两个写进程都必须正常收尾")
            rows = [results.get(timeout=3) for _ in processes]
        finally:
            for process in processes:
                if process.is_alive():
                    process.terminate()
                process.join(timeout=5)
            results.close()
            results.join_thread()
        self.assertEqual([row[0] for row in rows], ["ok", "ok"], rows)
        self.assertNotEqual(rows[0][2], rows[1][2], "两个进程不能使用同一个临时文件")
        self.assertIn(full.read_bytes(), (b"writer-A", b"writer-B"), "成品只能是某一份完整写入，不能混写")
        self.assertEqual([name for name in os.listdir(full.parent) if name.endswith(".owlagent-edit.tmp")], [])


class TestCopytreeBackup(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self._old = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp.name

    def tearDown(self):
        if self._old is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old
        self.tmp.cleanup()

    def test_copytree_overwrite_leaves_backup(self):
        # 源夹与目标夹各有同名文件 → 整夹复制 → 目标的旧文件进「覆盖前备份」
        src = fsafety.resolve_in_root("源夹")
        dst = fsafety.resolve_in_root("目标夹")
        src.mkdir(parents=True)
        dst.mkdir(parents=True)
        (src / "同名.txt").write_text("新的内容", encoding="utf-8")
        (dst / "同名.txt").write_text("旧的原文", encoding="utf-8")
        out = tools.tool_copy_file({"src": "源夹", "dst": "目标夹"})
        self.assertIn("已复制", out, f"整夹复制应成功：{out}")
        self.assertIn("覆盖前备份", out, "同名覆盖必须留备份并在回执里说")
        self.assertEqual((dst / "同名.txt").read_text(encoding="utf-8"), "新的内容", "目标已被新内容覆盖")
        # 备份里还是旧原文（版本备份子夹在目标夹里：目标夹/版本备份/同名.覆盖前备份.txt）
        import glob as _g
        baks = _g.glob(str(dst / "版本备份" / "*同名*"))
        self.assertTrue(baks, "版本备份目录里必须有那份旧文件")
        self.assertIn("旧的原文", Path(baks[0]).read_text(encoding="utf-8"), "备份里是旧原文")


if __name__ == "__main__":
    unittest.main()
