# -*- coding: utf-8 -*-
"""会话日志里的工具回执留得更全（2026-09-26 本机自检 F-23：只留约一行，查「回执里的英文报错」只能碰运气）。钉死：
① 步骤卡照旧用 120 字短摘要；长回执另带一份「详细摘要」（前 300 字 + 后面的报错 / 失败行），短回执不另给；
② 真跑一遍对话循环（脚本扮演大模型），工具结果事件真带着这份详细摘要；两条协议循环都带。"""
import copy
import os
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import agent  # noqa: E402

LONG = "第一段回执" * 80 + "\n中间很多行\n" + "Traceback (most recent call last): ValueError: 表格第 5 行格式不对\n" + "尾巴" * 20


class TestDetailHelper(unittest.TestCase):
    def test_short_receipts_get_no_detail(self):
        self.assertEqual(agent._detail("已写入 3 行"), {})

    def test_long_receipt_keeps_head_and_error_lines(self):
        d = agent._detail(LONG)["detail"]
        self.assertTrue(d.startswith("第一段回执"))
        self.assertIn("ValueError: 表格第 5 行格式不对", d, "300 字之后的报错行也留下")
        self.assertLessEqual(len(d.split("\n")[0]), 301)
        self.assertLessEqual(len(agent._summary(LONG)), 121, "步骤卡照旧短摘要")

    def test_all_loops_attach_the_detail(self):
        src = Path(agent.__file__).read_text(encoding="utf-8")
        ys = re.findall(r'yield \{"type": "tool_result", "name": [^\n]+', src)
        self.assertEqual(len(ys), 2)
        for y in ys:
            self.assertIn("**_detail(out)", y)


class _Scripted:
    def __init__(self, script):
        self._script = list(script)

    def __call__(self, url, api_key, model, messages, allow_tools=True, temperature=None, _state=None, **_kw):
        text, tool_calls = self._script.pop(0) if self._script else ("好了。", [])

        def _gen():
            if text:
                yield {"type": "text", "text": text}
            return text, copy.deepcopy(tool_calls)

        return _gen()


class TestLoopCarriesTheDetail(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_jdetail_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp, "OWLAGENT_APP_DATA": os.path.join(self.tmp, "app")})
        self._env.start()
        self._orig = agent._one_openai_call

    def tearDown(self):
        agent._one_openai_call = self._orig
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_tool_result_event_has_detail_for_the_journal(self):
        agent._one_openai_call = _Scripted([("我查一下。", [{"id": "c1", "name": "list_dir", "arguments": "{}"}]), ("查完了。", [])])
        with mock.patch.object(agent, "run_tool", return_value=(LONG, {})):
            events = list(agent.run_agent([{"type": "openai", "baseURL": "http://stub.invalid/v1", "apiKey": "k", "model": "m"}],
                                          [{"role": "user", "content": "列一下目录"}]))
        tr = [e for e in events if e.get("type") == "tool_result"]
        self.assertEqual(len(tr), 1)
        self.assertIn("ValueError: 表格第 5 行格式不对", tr[0]["detail"])
        self.assertLessEqual(len(tr[0]["summary"]), 121)


if __name__ == "__main__":
    unittest.main()
