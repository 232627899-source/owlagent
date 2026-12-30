# -*- coding: utf-8 -*-
"""搜索结果带前后几行（2026-09-26）：过去命中的地方只给那一行，看不到前后，模型还得再去读一次文件。钉死：
① 不带 context：回执与原先一字不差（只给命中行）；
② context=N：每处命中前后各带 N 行——命中行「行号: 原文」、前后行「行号- 原文」，隔开的两段之间一行「…」，挨着的窗口并成一段；
③ 结果多、另存成文件时，文件里每处命中也带上前后行，回执里的预览同样带；
④ 先不带、再带 context 搜同一个词：不被「刚搜过」挡回上一次的结果；行数超出 1~10 按 10 算、写错按 0 算。"""
import os
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402

LINES = ["第%d行 普通内容" % i for i in range(1, 31)]
LINES[4] = "第5行 关键词在这"
LINES[6] = "第7行 关键词又来"
LINES[19] = "第20行 关键词第三处"


def _text(out):
    return out.get("text", "") if isinstance(out, dict) else out


def _rows(out):
    """回执里的结果行（去掉资料边界说明）：「行号: 原文」「行号- 原文」「…」。"""
    return [ln.strip() for ln in out.splitlines() if re.match(r"\s+(\d+[:\-] |…$)", ln)]


class TestSearchContext(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_search_ctx_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp})
        self._env.start()
        Path(self.tmp, "资料.txt").write_text("\n".join(LINES) + "\n", encoding="utf-8")
        tools._SEARCH_SERVED.clear()

    def tearDown(self):
        tools._SEARCH_SERVED.clear()
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def search(self, **kw):
        return _text(tools.tool_search_files(dict({"query": "关键词", "path": self.tmp}, **kw)))

    def test_without_context_only_the_hit_lines(self):
        out = self.search()
        self.assertEqual(_rows(out), ["5: 第5行 关键词在这", "7: 第7行 关键词又来", "20: 第20行 关键词第三处"])
        self.assertNotIn("前后各带", out)

    def test_context_lines_around_each_hit(self):
        out = self.search(context=2)
        self.assertIn("每处命中前后各带 2 行", out)
        self.assertEqual(_rows(out), [
            "3- 第3行 普通内容", "4- 第4行 普通内容", "5: 第5行 关键词在这", "6- 第6行 普通内容",
            "7: 第7行 关键词又来", "8- 第8行 普通内容", "9- 第9行 普通内容",  # 5 与 7 的窗口挨着：并成一段
            "…",
            "18- 第18行 普通内容", "19- 第19行 普通内容", "20: 第20行 关键词第三处", "21- 第21行 普通内容", "22- 第22行 普通内容",
        ])

    def test_asking_again_with_context_is_not_short_circuited(self):
        self.search()
        out = self.search(context=1)
        self.assertIn("4- 第4行 普通内容", out, "带了前后行再搜：不能被「刚搜过」挡回上一次只有命中行的结果")

    def test_bounds(self):
        many = self.search(context=99)
        self.assertIn("前后各带 10 行", many)
        self.assertIn("1- 第1行 普通内容", many)
        tools._SEARCH_SERVED.clear()
        self.assertEqual(_rows(self.search(context="几行")), _rows(self.search()), "写错按 0 算：与不带一样")

    def test_big_results_keep_context_in_the_saved_file(self):
        body = []
        for i in range(1, 181):
            body.append(("第%d行 关键词" % i) if i % 3 == 0 else ("第%d行 普通内容" % i))
        Path(self.tmp, "大文件.txt").write_text("\n".join(body) + "\n", encoding="utf-8")
        out = self.search(context=1)
        m = re.search(r"完整结果已全部写入（一条不漏）：(.+?\.md)", out)
        self.assertIsNotNone(m, "命中多：另存成文件")
        saved = Path(m.group(1).strip()).read_text(encoding="utf-8")
        self.assertIn("- 第 3 行：第3行 关键词", saved)
        self.assertIn("  - 第 2 行（前后）：第2行 普通内容", saved, "文件里每处命中也带前后行")
        self.assertIn("  - 第 4 行（前后）：第4行 普通内容", saved)
        self.assertIn("前后各带 1 行", out)
        self.assertRegex(out, r"\s2- 第2行 普通内容", "回执里的预览同样带前后行")


if __name__ == "__main__":
    unittest.main()
