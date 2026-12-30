# -*- coding: utf-8 -*-
"""搜索文件默认略过运行环境 / 依赖包 / 缓存目录（2026-09-26 云端自检 F-07：一次搜 342 秒，扫的大多是 prebuilt-venv /
site-packages 这类运行环境）。钉死：① 默认不下钻这些目录、回执点名略过了哪些；② include_all=true 连它们一起搜
（原先 node_modules / .git 永远搜不到，现在能搜——能力只增不减）；③ 先普通搜、再 include_all 搜，不被「刚搜过」短路挡掉。"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402


def _text(out):
    return out.get("text", "") if isinstance(out, dict) else out


class TestSearchSkipsHeavyDirs(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_search_heavy_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp})
        self._env.start()
        for rel in ("资料/偏好.txt", "node_modules/pkg/readme.txt", "runtime/prebuilt-venv/lib/x.txt", "py/site-packages/y.txt", ".git/z.txt"):
            p = Path(self.tmp, rel)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("这里写着用户偏好与要求\n", encoding="utf-8")
        tools._SEARCH_SERVED.clear()

    def tearDown(self):
        tools._SEARCH_SERVED.clear()
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_heavy_dirs_are_skipped_and_named(self):
        out = _text(tools.tool_search_files({"query": "用户偏好", "path": self.tmp}))
        self.assertIn("偏好.txt", out)
        for bad in ("readme.txt", "x.txt", "y.txt", "z.txt"):
            self.assertNotIn(bad, out)
        self.assertIn("已略过运行环境", out)
        for name in ("node_modules", "prebuilt-venv", "site-packages", ".git"):
            self.assertIn(name, out, "回执点名略过了哪些")
        self.assertIn("include_all=true", out)

    def test_include_all_searches_everything_even_right_after_a_normal_search(self):
        tools.tool_search_files({"query": "用户偏好", "path": self.tmp})
        out = _text(tools.tool_search_files({"query": "用户偏好", "path": self.tmp, "include_all": True}))
        for f in ("偏好.txt", "readme.txt", "x.txt", "y.txt", "z.txt"):
            self.assertIn(f, out, "连运行环境 / 依赖 / 缓存一起搜（不被「刚搜过」短路挡掉）")
        self.assertNotIn("已略过运行环境", out)

    def test_the_model_is_told_about_include_all(self):
        desc = tools.TOOLS["search_files"]["parameters"]["properties"]["include_all"]["description"]
        self.assertIn("node_modules", desc)


if __name__ == "__main__":
    unittest.main()
