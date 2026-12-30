# -*- coding: utf-8 -*-
"""「刚读过不再重贴」不能把模型已经没有的内容藏起来（2026-09-26 云端自检：长任务里上下文压缩过一次，
read_file 仍回「你前面刚完整读过、内容没变」，连带 offset 重读也被挡——模型拿不到数据只能另写脚本去读）。钉死：
① 同一轮里真·重复读照旧短路（省上下文的老能力还在）；② 压缩裁掉过旧轮之后，同一段再读就照常整段给；
③ 回执里给一个可照抄的 reread:true，带上它随时能强制整段重读；④ 裁掉旧轮那一步真的会推进压缩纪元。"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402
from owlagent_engine import agentcompress  # noqa: E402


def _text(out):
    return out.get("text", "") if isinstance(out, dict) else out


class TestRereadAfterCompaction(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="oa_reread_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self._tmp})
        self._env.start()
        self._f = Path(self._tmp) / "用量台账.json"
        self._f.write_text('{"model": "deepseek-flash", "ttftMs": 690}', encoding="utf-8")
        tools._READ_SERVED.clear()
        self._epoch = agentcompress.COMPACT_EPOCH

    def tearDown(self):
        agentcompress.COMPACT_EPOCH = self._epoch
        tools._READ_SERVED.clear()
        self._env.stop()
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_same_round_repeat_still_short_circuits(self):
        first = _text(tools.tool_read_file({"path": str(self._f)}))
        self.assertIn("deepseek-flash", first)
        again = _text(tools.tool_read_file({"path": str(self._f)}))
        self.assertIn("刚完整读过", again)
        self.assertNotIn("deepseek-flash", again)
        self.assertIn("reread:true", again, "回执里给一个能照抄的强制重读写法")

    def test_after_compaction_the_content_is_given_again(self):
        tools.tool_read_file({"path": str(self._f)})
        agentcompress.COMPACT_EPOCH += 1  # 上下文压缩裁掉了旧轮
        again = _text(tools.tool_read_file({"path": str(self._f)}))
        self.assertIn("deepseek-flash", again)
        self.assertNotIn("刚完整读过", again)

    def test_reread_true_forces_a_full_read(self):
        tools.tool_read_file({"path": str(self._f)})
        forced = _text(tools.tool_read_file({"path": str(self._f), "reread": True}))
        self.assertIn("deepseek-flash", forced)

    def test_dropping_rounds_advances_the_epoch(self):
        before = agentcompress.COMPACT_EPOCH
        agentcompress._spill_dropped([{"role": "tool", "content": "旧工具回执"}])
        self.assertEqual(agentcompress.COMPACT_EPOCH, before + 1)
        agentcompress._spill_dropped([])
        self.assertEqual(agentcompress.COMPACT_EPOCH, before + 1, "什么都没裁就不算")

    def test_reread_is_documented_in_the_tool_schema(self):
        self.assertIn("reread", tools.TOOLS["read_file"]["parameters"]["properties"])


if __name__ == "__main__":
    unittest.main()
