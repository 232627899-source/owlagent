# -*- coding: utf-8 -*-
"""读回保真（2026-09-23·「正常用法」冒烟抓到：表里写着 88%，读文件读回成 0.88——出完读回核对对不上，AI 还会把 0.88 报给用户）：
  ① 百分比格式的数按百分数显示（小数位照格式：0 必显、# 可省），只有日期的时间去掉 00:00:00；
  ② 只改读给模型看的文字——文件里的值一个不动；没用到百分比格式的表走原来只取值的快路子（大表不白白变慢）；
  ③ 真走 make_document 出一份 Excel 再 read_file 读回，看到的是 101% / 88.5%。
"""
import base64
import datetime
import os
import shutil
import tempfile
import unittest
from unittest import mock

from owlagent_engine import tools  # 先导 tools（先导子模块会循环引入）
from owlagent_engine import attachops


class TestDisplay(unittest.TestCase):
    def test_formats(self):
        d = attachops._xlsx_display
        self.assertEqual(d(1.01, "0.##%"), "101%")
        self.assertEqual(d(0.885, "0.##%"), "88.5%")
        self.assertEqual(d(0.88, "0%"), "88%")
        self.assertEqual(d(0.8812, "0.00%"), "88.12%")
        self.assertEqual(d(0.5, "0.0#%"), "50.0%")
        self.assertEqual(d(12, "General"), "12")
        self.assertEqual(d("abc", "0%"), "abc", "文字格不动")
        self.assertEqual(d(True, "0%"), "True", "布尔不当数算")
        self.assertEqual(d(datetime.datetime(2026, 9, 23), None), "2026-09-23")
        self.assertEqual(d(datetime.datetime(2026, 9, 23, 14, 30), None), "2026-09-23 14:30:00")


class TestReadBack(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="owl-readback-")
        self._env = {k: os.environ.get(k) for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = self.root
        os.environ["OWLAGENT_APP_DATA"] = os.path.join(self.root, "_app")
        self._saved_read = tools._ALLOW_FS_READ
        tools.set_fs_read(True)
        tools._READ_SERVED.clear()

    def tearDown(self):
        tools.set_fs_read(self._saved_read)
        tools._READ_SERVED.clear()
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.root, ignore_errors=True)

    def _make_xlsx(self, content, name):
        out = tools.run_tool("make_document", {"title": "t", "content": content, "format": "xlsx"})
        with open(os.path.join(self.root, name), "wb") as f:
            f.write(base64.b64decode(out[1]["file"]["b64"]))

    def _read(self, name):
        out = tools.tool_read_file({"path": name})
        return out["text"] if isinstance(out, dict) else out

    def test_generated_percentages_read_back_as_shown(self):
        self._make_xlsx("| 区域 | 达成率 |\n| --- | --- |\n| 华东 | 101% |\n| 西南 | 88.5% |\n", "达成率.xlsx")
        got = self._read("达成率.xlsx")
        self.assertIn("101%", got)
        self.assertIn("88.5%", got)
        self.assertNotIn("1.01", got)
        self.assertNotIn("0.885", got)

    def test_no_percent_format_takes_fast_path(self):
        self._make_xlsx("| 区域 | 签约数 |\n| --- | --- |\n| 华东 | 15 |\n", "签约.xlsx")
        with mock.patch.object(attachops, "_xlsx_has_percent_format", return_value=False) as chk:
            got = self._read("签约.xlsx")
        self.assertTrue(chk.called)
        self.assertIn("华东,15", got, "没用到百分比格式的表照旧读、结果一样")


if __name__ == "__main__":
    unittest.main()
