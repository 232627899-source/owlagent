# -*- coding: utf-8 -*-
"""依赖锁里的环境标记，两处验证脚本都要认得（2026-12-23）。
缘起：numpy 一行写成「>= '3.11' and < '3.12'」之后，Windows 干净环境验证里的 marker_ok 不认 and，探针中途退出，
整个包判失败、不产出。这里把两处脚本里真正在用的判断原样取出来，拿仓库当前的锁逐行过一遍：
每一档 Python 下，每个库恰好命中一行——漏了一档、两行重叠、写成认不出的形状，都当场红。"""
import os
import re
import types
import unittest

ENGINE_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOLS = os.path.join(os.path.dirname(ENGINE_ROOT), "发行工具")
PYTHONS = [(3, 10), (3, 11), (3, 12), (3, 13), (3, 14)]


def _read(*parts):
    with open(os.path.join(*parts), encoding="utf-8-sig") as f:
        return f.read()


def _windows_marker_ok(version):
    """_verify-cleanroom.ps1 探针里的 marker_ok，换上指定的 Python 版本。"""
    source = re.search(r"^def marker_ok\(text\):\n.*?(?=^\S)", _read(TOOLS, "_verify-cleanroom.ps1").replace("\r\n", "\n"), re.S | re.M)
    space = {"re": re, "sys": types.SimpleNamespace(version_info=version + (0,))}
    exec(source.group(0), space)
    return space["marker_ok"]


def _unix_marker_ok(version):
    """verify-unix.mjs 探针里判断标记的那几行，换上指定的 Python 版本。"""
    source = re.search(r"^( +)if marker:\n(.*?)^ +if not ok: continue\n", _read(TOOLS, "verify-unix.mjs"), re.S | re.M)
    body = source.group(2)
    indent = re.match(r" +", body).group(0)
    code = compile("\n".join(line[len(indent):] for line in body.splitlines()), "verify-unix", "exec")

    def check(marker):
        if not marker:
            return True
        space = {"re": re, "sys": types.SimpleNamespace(version_info=version + (0,)), "marker": marker}
        exec(code, space)
        return space["ok"]

    return check


def _lock_lines():
    """(库名, 标记)，只要运行时库；切法与两处脚本相同：先去掉行尾注释，再按第一个分号切。"""
    for line in _read(ENGINE_ROOT, "requirements.lock").splitlines():
        text = line.strip()
        if not text or text.startswith("#") or "dev-only" in text:
            continue
        spec, _, marker = text.split("#")[0].partition(";")
        yield spec.split("==")[0].strip().lower(), marker.strip()


class LockMarkerTests(unittest.TestCase):
    def test_every_runtime_library_matches_exactly_one_line(self):
        lines = list(_lock_lines())
        names = {name for name, _ in lines}
        self.assertGreater(len(names), 10)
        for where, make in (("Windows", _windows_marker_ok), ("macOS / Linux", _unix_marker_ok)):
            for version in PYTHONS:
                ok = make(version)
                hits = [name for name, marker in lines if ok(marker)]
                with self.subTest(where=where, python=version):
                    self.assertEqual(sorted(hits), sorted(names))

    def test_probes_reject_shapes_they_cannot_judge(self):
        for where, make in (("Windows", _windows_marker_ok), ("macOS / Linux", _unix_marker_ok)):
            ok = make((3, 14))
            self.assertTrue(ok("python_version >= '3.11' and python_version < '3.15'"), where)
            self.assertFalse(ok("python_version >= '3.11' and python_version < '3.12'"), where)
            # 前一段已经为假，后一段认不出，也要报出来，不能悄悄跳过
            for marker in ("sys_platform == 'win32'", "python_version < '3.11' and sys_platform == 'win32'",
                           "python_version < '3.11' or python_version >= '3.12'", "python_version >= '3.11' and"):
                with self.subTest(where=where, marker=marker), self.assertRaises((ValueError, AssertionError)):
                    ok(marker)


if __name__ == "__main__":
    unittest.main()
