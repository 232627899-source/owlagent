# -*- coding: utf-8 -*-
"""深层列目录（list_dir deep）的「整理建议」（2026-09-25·自检 F-14）。

报告：① 编号出错——前面几类（地图文件 / 重复拷贝 / 成系列）一个都没认出时，第一条就成了「1. 然后照这份清单…」；
② 小目录（一眼就看得完）也套一份整理计划，是噪声——文件超过 20 个才出这段。另按同一条「只教走得通的路」（F-04）：
③ 「用写文件往同一份成稿续写」只在本轮真能写文件时才教。家底清单本身（逐个点名、归类计数）一个字不少。
"""
import os
import re
import tempfile
import unittest
from pathlib import Path

from owlagent_engine import tools

WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo",
         "lima", "mike", "november", "oscar", "papa", "quebec", "romeo", "sierra", "tango", "uniform", "victor"]


class DeepListingSuggestionsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self._old = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = str(self.root)
        self._r, self._w = tools._ALLOW_FS_READ, tools._ALLOW_FS_WRITE
        tools.set_fs_read(True)
        tools.set_fs_write(False)

    def tearDown(self):
        if self._old is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old
        tools.set_fs_read(self._r)
        tools.set_fs_write(self._w)
        self._tmp.cleanup()

    def _dir(self, n, extra=(), name="材料"):
        d = self.root / name  # 同一目录原样再列会被「列过、没变」短路：要比两种开关就换个目录
        d.mkdir(exist_ok=True)
        for w in WORDS[:n]:  # 名字互不成系列、都不像目录、都很小（不算重复拷贝）：前三类一个都认不出
            (d / (w + ".txt")).write_text(w, encoding="utf-8")
        for fn in extra:
            (d / fn).write_text("x", encoding="utf-8")
        out = tools.tool_list_dir({"path": str(d), "deep": True})
        return out if isinstance(out, str) else out.get("text", "")

    def test_1_前面没有步骤时第一条不以然后开头(self):
        out = self._dir(21)
        self.assertIn("整理建议", out)
        self.assertRegex(out, r"\n  1\. 照这份清单从头到尾覆盖全部 21 个文件")
        self.assertNotRegex(out, r"\n  1\. 然后", "第一条前面什么都没有，不许说「然后」")

    def test_2_前面有步骤时照旧说然后(self):
        out = self._dir(20, extra=["目录.md"])
        self.assertRegex(out, r"\n  1\. 先用「读文件」单独读那 1 个")
        self.assertRegex(out, r"\n  2\. 然后照这份清单从头到尾覆盖全部 21 个文件")

    def test_3_二十个以内不出整理建议_家底照列(self):
        out = self._dir(20)
        self.assertNotIn("整理建议", out, "一眼就看得完的小目录不套整理计划")
        self.assertNotIn("批量整理成知识库」长任务最稳妥", out)
        for w in WORDS[:20]:
            self.assertRegex(out, r"📄 " + re.escape(w) + r"\.txt", "家底清单逐个点名一个不少")
        self.assertIn("整理建议", self._dir(21), "第 21 个起照出")

    def test_4_写文件续写只在能写文件时才教(self):
        out = self._dir(21)
        self.assertIn("通读文件夹", out)
        self.assertNotIn("append=true", out, "本轮没开通写文件：不教一条走不通的路")
        self.assertIn("的进度）；直到进度走到 第21／共21 个", out, "去掉那一句后前后照样接得上")
        tools.set_fs_write(True)
        out2 = self._dir(21, name="材料二")
        self.assertIn("用「写文件」的 append=true 往**同一份成稿**末尾续写", out2)


if __name__ == "__main__":
    unittest.main()
