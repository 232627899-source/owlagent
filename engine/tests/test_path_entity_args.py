# -*- coding: utf-8 -*-
"""路径里的网页转义还原（2026-09-27 云端自检 F-04：某对话模型经中转站把工具参数里的「&」写成「&amp;」，
文件真的落成「名字 带空格 &amp; 特殊#字符（中文）.txt」——再按原名读 / 发 / 合并就找不到；换一个模型就没有这事）。钉死：
① 只动路径类参数（path / paths / src / dst / save_to …）、只认带分号的严格写法（&amp; &lt; &#38; &#x26;），&copy 这种老写法不认；
② 原样那个路径本来就存在（真有这么个名字）就不动；文件内容、命令、改前改后的原文一律不碰；不改入参对象；
③ 统一入口真生效：write_file 落盘的就是用户给的原名、内容里的 &amp; 原样留着、回执说明还原过；
   按原名再读得到；真叫「a &amp; b.txt」的老文件照样读得到。全程临时目录、离线。"""
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from owlagent_engine import tools
from owlagent_engine.argcoerce import unescape_path_args


class TestPure(unittest.TestCase):
    def test_only_path_args_and_only_strict_entities(self):
        args = {"path": "自检临时/名字 带空格 &amp; 特殊#字符（中文）.txt", "content": "A &amp; B <b>", "command": "echo a &amp; b"}
        out, changed = unescape_path_args(args, lambda p: False)
        self.assertEqual(out["path"], "自检临时/名字 带空格 & 特殊#字符（中文）.txt")
        self.assertEqual(out["content"], "A &amp; B <b>", "文件内容一字不碰")
        self.assertEqual(out["command"], "echo a &amp; b", "命令不碰")
        self.assertEqual(changed, ["path"])
        self.assertEqual(args["path"], "自检临时/名字 带空格 &amp; 特殊#字符（中文）.txt", "不改入参对象")
        for raw, want in (("a&#38;b.txt", "a&b.txt"), ("a&#x26;b.txt", "a&b.txt"), ("R&amp;amp;D.txt", "R&amp;D.txt"),
                          ("a&copy.txt", "a&copy.txt"), ("a & b.txt", "a & b.txt"), ("a&amp b.txt", "a&amp b.txt")):
            self.assertEqual(unescape_path_args({"path": raw}, lambda p: False)[0]["path"], want, raw)

    def test_lists_and_other_path_keys(self):
        out, changed = unescape_path_args({"paths": ["a&amp;b.docx", "c.docx", 3], "save_to": "报告&amp;附件", "dir": "x"}, lambda p: False)
        self.assertEqual(out["paths"], ["a&b.docx", "c.docx", 3])
        self.assertEqual(out["save_to"], "报告&附件")
        self.assertEqual(changed, ["paths", "save_to"])

    def test_existing_literal_path_is_kept(self):
        out, changed = unescape_path_args({"path": "a &amp; b.txt"}, lambda p: p == "a &amp; b.txt")
        self.assertEqual((out["path"], changed), ("a &amp; b.txt", []), "真叫这个名字的文件原样用")

    def test_untouched_args_are_the_same_object(self):
        args = {"path": "a.txt", "content": "x &amp; y"}
        self.assertIs(unescape_path_args(args, lambda p: False)[0], args)


class TestDispatcher(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="owl-entity-"))
        self._env = {k: os.environ.get(k) for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = str(self.root)
        os.environ["OWLAGENT_APP_DATA"] = str(self.root / "_app")
        self._saved = (tools._ALLOW_FS_READ, tools._ALLOW_FS_WRITE)
        tools.set_fs_read(True)
        tools.set_fs_write(True)
        tools._READ_SERVED.clear()

    def tearDown(self):
        tools.set_fs_read(self._saved[0])
        tools.set_fs_write(self._saved[1])
        tools._READ_SERVED.clear()
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.root, ignore_errors=True)

    @staticmethod
    def _run(name, args):
        out = tools.run_tool(name, args)
        text = out[0] if isinstance(out, tuple) else out
        return text["text"] if isinstance(text, dict) else str(text)

    def test_write_file_lands_on_the_real_name_and_content_is_untouched(self):
        receipt = self._run("write_file", {"path": "自检临时/名字 带空格 &amp; 特殊#字符（中文）.txt", "content": "A &amp; B"})
        names = os.listdir(self.root / "自检临时")
        self.assertEqual(names, ["名字 带空格 & 特殊#字符（中文）.txt"], "落盘的就是原名")
        self.assertEqual((self.root / "自检临时" / names[0]).read_text(encoding="utf-8"), "A &amp; B", "内容里的 &amp; 原样留着")
        self.assertIn("已按原字还原", receipt)
        self.assertIn("名字 带空格 & 特殊#字符（中文）.txt", receipt)
        again = self._run("read_file", {"path": "自检临时/名字 带空格 & 特殊#字符（中文）.txt"})
        self.assertIn("A &amp; B", again, "按原名读得到")

    def test_a_real_file_named_with_amp_is_still_read_as_is(self):
        (self.root / "a &amp; b.txt").write_text("真叫这个名字", encoding="utf-8")
        out = self._run("read_file", {"path": "a &amp; b.txt"})
        self.assertIn("真叫这个名字", out)
        self.assertNotIn("已按原字还原", out)


if __name__ == "__main__":
    unittest.main()
