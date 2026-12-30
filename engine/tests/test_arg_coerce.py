# -*- coding: utf-8 -*-
"""工具参数按说明书类型规整（2026-09-23·工具冒烟抓到）的门禁：
  ① 纯函数：开关认 "false"/"0"/"否"/"true"/"1"/"是"、认不出的原样；数字当文字传转成文字；"12" 当数字传转成数字；
     JSON 形状的文字按列表 / 对象解析；类型本就对的、说明书里没有的、None 一个字不动；不改入参对象。
  ② 统一入口真生效：字符串 "false" 不再把续写 / 允许整体重写当成开（此前会把本该覆盖的文件重复追加、绕过整篇写丢护栏）；
     路径传成数字回的是中文提示不是英文程序报错；列表传成一段 JSON 文字照样挂得上计划；试运行开关传 "false" 照常真做。
  ③ 离线的文件 / 搜索 / 计划类工具把参数类型全传错，回执里都没有英文程序报错。
全程临时目录、离线。
"""
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from owlagent_engine import tools
from owlagent_engine.argcoerce import arg_error_hint, coerce_tool_args


class TestCoercePure(unittest.TestCase):
    S = {"properties": {
        "b": {"type": "boolean"}, "s": {"type": "string"}, "i": {"type": "integer"}, "n": {"type": "number"},
        "arr": {"type": "array", "items": {"type": "string"}}, "objs": {"type": "array", "items": {"type": "object"}},
        "o": {"type": "object"}, "any": {},
    }}

    def test_booleans(self):
        for raw, want in (("false", False), ("False", False), ("0", False), ("no", False), ("否", False), ("", False),
                          ("true", True), ("TRUE", True), ("1", True), ("yes", True), ("是", True), (0, False), (1, True)):
            self.assertIs(coerce_tool_args(self.S, {"b": raw})["b"], want, repr(raw))
        self.assertEqual(coerce_tool_args(self.S, {"b": "auto"})["b"], "auto", "认不出的原样交给工具自己报")

    def test_scalars(self):
        out = coerce_tool_args(self.S, {"s": 2026, "i": "12", "n": "3.5"})
        self.assertEqual(out, {"s": "2026", "i": 12, "n": 3.5})
        self.assertEqual(coerce_tool_args(self.S, {"s": 1.0, "i": 7.0, "n": "4"}), {"s": "1", "i": 7, "n": 4})
        self.assertEqual(coerce_tool_args(self.S, {"s": True})["s"], "true")
        self.assertEqual(coerce_tool_args(self.S, {"i": "812-830", "n": "五"}), {"i": "812-830", "n": "五"}, "换不了的原样")

    def test_arrays_objects(self):
        out = coerce_tool_args(self.S, {"arr": '["甲", 2]', "objs": '[{"old": "a"}]', "o": '{"k": 1}'})
        self.assertEqual(out, {"arr": ["甲", "2"], "objs": [{"old": "a"}], "o": {"k": 1}})
        self.assertEqual(coerce_tool_args(self.S, {"arr": "甲公司"})["arr"], "甲公司", "一段普通文字不擅自包成列表")
        self.assertEqual(coerce_tool_args(self.S, {"arr": "[不是 JSON"})["arr"], "[不是 JSON")

    def test_untouched(self):
        args = {"b": True, "s": "x", "i": 3, "arr": ["a"], "any": 5, "extra": "false", "none": None, "s2": None}
        self.assertEqual(coerce_tool_args(self.S, args), args, "类型本就对的、说明书里没有的、None 都不动")
        raw = {"b": "false"}
        coerce_tool_args(self.S, raw)
        self.assertEqual(raw, {"b": "false"}, "不改入参对象")
        self.assertEqual(coerce_tool_args(None, {"b": "false"}), {"b": "false"})

    def test_error_hint_only_for_arg_shaped_errors(self):
        self.assertIn("参数", arg_error_hint(AttributeError("'int' object has no attribute 'strip'")))
        self.assertEqual(arg_error_hint(OSError("磁盘满了")), "", "别的错误原样报、不瞎指路")


class _Root(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="owl-argcoerce-"))
        self._env = {k: os.environ.get(k) for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = str(self.root)
        os.environ["OWLAGENT_APP_DATA"] = str(self.root / "_app")
        self._saved = (tools._ALLOW_FS_READ, tools._ALLOW_FS_WRITE, list(tools._CODING_PLAN), tools._PLAN_LOADED)
        tools.set_fs_read(True)
        tools.set_fs_write(True)
        tools._CODING_PLAN.clear()
        tools._READ_SERVED.clear()
        tools._SEARCH_SERVED.clear()
        self._hints, self._changed, self._cwd = list(tools._EXPLORE_HINTS), list(tools._FILES_CHANGED_TURN), tools._LAST_CWD
        tools._EXPLORE_HINTS.clear()  # 前面测试留下的探查路径会被当成项目根线索（挂着编程计划读文件就会扫那棵树）
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""

    def tearDown(self):
        tools._EXPLORE_HINTS[:] = self._hints
        tools._FILES_CHANGED_TURN[:] = self._changed
        tools._LAST_CWD = self._cwd
        tools.set_fs_read(self._saved[0])
        tools.set_fs_write(self._saved[1])
        tools._CODING_PLAN[:] = self._saved[2]
        tools._PLAN_LOADED = self._saved[3]
        tools._READ_SERVED.clear()
        tools._SEARCH_SERVED.clear()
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


class TestDispatcherCoerces(_Root):
    def test_append_false_string_overwrites(self):
        self._run("write_file", {"path": "稿.md", "content": "第一版\n"})
        self._run("write_file", {"path": "稿.md", "content": "第二版\n", "append": "false"})
        self.assertEqual((self.root / "稿.md").read_text(encoding="utf-8"), "第二版\n", "append=\"false\" 是覆盖，不是续写")

    def test_allow_rewrite_false_string_keeps_guard(self):
        (self.root / "长稿.md").write_text("原文正文。" * 3000, encoding="utf-8")
        tools._CODING_PLAN.append({"text": "改代码", "status": "doing"})  # 这道护栏管的是编程任务里的整体覆盖
        tools._READ_SERVED.clear()
        self._run("read_file", {"path": "长稿.md"})
        out = self._run("write_file", {"path": "长稿.md", "content": "只剩一句", "allow_rewrite": "false"})
        self.assertIn("allow_rewrite", out, "字符串 \"false\" 不能绕过「改局部却整篇写丢」的护栏")
        self.assertTrue((self.root / "长稿.md").read_text(encoding="utf-8").startswith("原文正文。"), "原文一个字没丢")

    def test_path_as_number_gets_chinese_receipt(self):
        out = self._run("read_file", {"path": 123})
        self.assertNotIn("object has no attribute", out)
        self.assertIn("123", out)

    def test_steps_as_json_string(self):
        out = self._run("coding_plan", {"action": "set", "steps": '["归集资料", "生成 Word 册子"]', "kind": "office"})
        self.assertNotIn("错误", out)
        self.assertEqual([s["text"] for s in tools._CODING_PLAN][:2], ["归集资料", "生成 Word 册子"], "列表传成 JSON 文字照样挂得上")

    def test_dry_run_false_string_runs_for_real(self):
        saved_exec, saved_gen = tools.TOOLS["make_image"]["execute"], tools._IMAGE_GEN
        try:
            tools.set_image_gen({"type": "openai", "model": "gpt-image-1", "apiKey": "k", "baseURL": "https://x.invalid"})
            tools.TOOLS["make_image"]["execute"] = lambda a: "REAL"
            self.assertEqual(self._run("make_image", {"prompt": "猫", "dry_run": "false"}), "REAL")
            self.assertIn("试运行", self._run("make_image", {"prompt": "猫", "dry_run": "true"}))
        finally:
            tools.TOOLS["make_image"]["execute"] = saved_exec
            tools._IMAGE_GEN = saved_gen


class TestWrongTypesNoEnglishCrash(_Root):
    OFFLINE = ("read_file", "write_file", "edit_file", "list_dir", "search_files", "read_folder", "copy_file",
               "delete_file", "coding_plan", "clarify", "send_file")

    def test_all_wrong_types(self):
        (self.root / "a.txt").write_text("正文", encoding="utf-8")
        for name in self.OFFLINE:
            props = (tools.TOOLS[name].get("parameters") or {}).get("properties") or {}
            wrong = {k: (123 if (v or {}).get("type") == "string" else "abc") for k, v in props.items()}
            out = self._run(name, wrong)
            for bad in ("object has no attribute", "unexpected keyword", "Traceback"):
                self.assertNotIn(bad, out, "%s 回了英文程序报错：%s" % (name, out[:160]))


if __name__ == "__main__":
    unittest.main()
