import io
import json
import os
import tempfile
import unittest
from unittest import mock

from owlagent_engine import agent, agentcompress, fileread, filewrite, pptwrite, tools, videoformat
from owlagent_engine.runtime import tool_authorization


class CodingAgentUpgrades20261122Tests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.orig_cwd = os.getcwd()
        self.orig_read = getattr(tools, "_ALLOW_FS_READ", False)
        self.orig_write = getattr(tools, "_ALLOW_FS_WRITE", False)
        tools._ALLOW_FS_READ = True
        tools._ALLOW_FS_WRITE = True
        os.chdir(self.tmp.name)

    def tearDown(self):
        tools._ALLOW_FS_READ = self.orig_read
        tools._ALLOW_FS_WRITE = self.orig_write
        os.chdir(self.orig_cwd)
        self.tmp.cleanup()

    def test_ts_symbol_replace_handles_typed_return_generics_and_comments(self):
        src = (
            "export async function loadData<T extends { id: string }>(\r\n"
            "  opts: { limit?: number; tag?: string } = {}, // inline brace }\r\n"
            "): Promise<{ items: T[]; total: number }> {\r\n"
            "  /* body comment { } */\r\n"
            "  return { items: [], total: opts.limit ?? 0 };\r\n"
            "}\r\n"
            "\r\n"
            "export const keepAfter = 42;\r\n"
        )
        p = os.path.join(self.tmp.name, "service.ts")
        with open(p, "wb") as f:
            f.write(src.encode("utf-8"))

        res = filewrite.tool_edit_file({
            "path": p,
            "symbol": "loadData",
            "new": "export async function loadData(): Promise<{ items: never[]; total: number }> {\n  return { items: [], total: 1 };\n}",
        })
        self.assertIn("loadData", res)
        with open(p, "rb") as f:
            raw = f.read()
        self.assertIn(b"\r\n", raw, "原文件 CRLF 行尾应完整保留")
        text = raw.decode("utf-8")
        self.assertIn("total: 1", text)
        self.assertIn("export const keepAfter = 42;", text)

    def test_python_ast_symbol_extent_decorators_qualified_and_ambiguous(self):
        src = (
            "class Alpha:\n"
            "    @staticmethod\n"
            "    def run(x: int) -> int:\n"
            "        return x + 1\n\n"
            "class Beta:\n"
            "    def run(self, x: int) -> int:\n"
            "        return x + 2\n"
        )
        p = os.path.join(self.tmp.name, "mod.py")
        with open(p, "w", encoding="utf-8") as f:
            f.write(src)

        amb = filewrite.tool_edit_file({"path": p, "symbol": "run", "new": "    def run(self):\n        return 0"})
        self.assertIn("多处同名定义", amb)

        ok = filewrite.tool_edit_file({
            "path": p,
            "symbol": "Alpha.run",
            "new": "    @staticmethod\n    def run(x: int) -> int:\n        return x + 10",
        })
        self.assertIn("Alpha.run", ok)
        with open(p, "r", encoding="utf-8") as f:
            after = f.read()
        self.assertIn("return x + 10", after)
        self.assertIn("return x + 2", after)

    def test_fuzzy_replace_preserves_crlf_and_matches_uniform_indent_delta(self):
        src = "def outer():\r\n    if True:\r\n        val = compute(1)\r\n        return val + 2\r\n"
        new_text, mode = filewrite._fuzzy_replace_once(
            src,
            "    val = compute(1)\n    return val + 2",
            "    val = compute(10)\n    return val + 20",
        )
        self.assertIsNotNone(mode)
        self.assertIn("        val = compute(10)\r\n        return val + 20\r\n", new_text)

    def test_edit_file_at_lines_descending_sort_overlap_guard_and_atomic_rollback(self):
        p = os.path.join(self.tmp.name, "lines.txt")
        with open(p, "wb") as f:
            f.write(b"L1\r\nL2\r\nL3\r\nL4\r\nL5\r\n")

        res = filewrite.tool_edit_file({
            "path": p,
            "edits": [
                {"at_lines": "2-2", "new": "L2_NEW"},
                {"at_lines": "4-4", "new": "L4_NEW"},
            ],
        })
        self.assertIn("2", res)
        with open(p, "rb") as f:
            self.assertEqual(f.read(), b"L1\r\nL2_NEW\r\nL3\r\nL4_NEW\r\nL5\r\n")

        overlap = filewrite.tool_edit_file({
            "path": p,
            "edits": [
                {"at_lines": "2-3", "new": "A"},
                {"at_lines": "3-4", "new": "B"},
            ],
        })
        self.assertIn("重叠", overlap)

        with open(p, "rb") as f:
            before = f.read()
        atomic_fail = filewrite.tool_edit_file({
            "path": p,
            "atomic": True,
            "edits": [
                {"old": "L1", "new": "CHANGED"},
                {"old": "NO_SUCH_TEXT", "new": "X"},
            ],
        })
        self.assertIn("atomic", atomic_fail)
        with open(p, "rb") as f:
            self.assertEqual(f.read(), before)

    def test_copy_file_blocks_copying_dir_into_own_subdir(self):
        src_dir = os.path.join(self.tmp.name, "pkg")
        os.makedirs(src_dir, exist_ok=True)
        with open(os.path.join(src_dir, "a.txt"), "w", encoding="utf-8") as f:
            f.write("ok")
        res = filewrite.tool_copy_file({"src": src_dir, "dst": os.path.join(src_dir, "sub", "copy")})
        self.assertIn("复制到它自己", res)

    def test_search_files_supports_file_pattern_brace_globs(self):
        os.makedirs(os.path.join(self.tmp.name, "src"), exist_ok=True)
        with open(os.path.join(self.tmp.name, "src", "a.ts"), "w", encoding="utf-8") as f:
            f.write("export const needleToken = 1;\n")
        with open(os.path.join(self.tmp.name, "src", "b.py"), "w", encoding="utf-8") as f:
            f.write("needleToken = 2\n")

        ts_only = fileread.tool_search_files({"query": "needleToken", "path": self.tmp.name, "file_pattern": "*.{ts,vue}"})
        self.assertIn("a.ts", ts_only)
        self.assertNotIn("b.py", ts_only)

    def test_tool_authorization_copy_file_scope_uses_dst(self):
        scope = tool_authorization.scope_of("copy_file", {"src": "a.txt", "dst": "out/b.txt"})
        self.assertEqual(scope, "out/b.txt")

    def test_agentcompress_user_filter_and_coding_working_set(self):
        self.assertTrue(agentcompress._is_real_user_openai({"role": "user", "content": "重构登录模块"}))
        self.assertFalse(agentcompress._is_real_user_openai({"role": "assistant", "content": "收到"}))

        prev_plan = list(tools._CODING_PLAN)
        prev_files = list(tools._FILES_CHANGED_TURN)
        prev_cmd = tools._LAST_RAN_CMD
        try:
            tools._CODING_PLAN[:] = [{"text": "拆解接口", "status": "done"}, {"text": "补齐单测", "status": "doing"}]
            tools._FILES_CHANGED_TURN[:] = [{"path": "src/auth.ts", "op": "edit"}]
            tools._LAST_RAN_CMD = "npm test"
            note = agentcompress._archive_note([{"role": "user", "content": "重构认证并跑测试"}], 1, "archive.jsonl")
            self.assertIn("补齐单测", note)
            self.assertIn("src/auth.ts", note)
        finally:
            tools._CODING_PLAN[:] = prev_plan
            tools._FILES_CHANGED_TURN[:] = prev_files
            tools._LAST_RAN_CMD = prev_cmd

    def test_parallel_prerun_executes_readonly_prefix_around_coding_plan(self):
        p1 = os.path.join(self.tmp.name, "one.txt")
        p2 = os.path.join(self.tmp.name, "two.txt")
        with open(p1, "w", encoding="utf-8") as f:
            f.write("hello-1")
        with open(p2, "w", encoding="utf-8") as f:
            f.write("hello-2")
        calls = [
            {"name": "coding_plan", "arguments": {"steps": [{"text": "读文件", "status": "doing"}]}},
            {"name": "read_file", "arguments": {"path": p1}},
            {"name": "read_file", "arguments": {"path": p2}},
            {"name": "write_file", "arguments": {"path": os.path.join(self.tmp.name, "three.txt"), "content": "x"}},
        ]
        par = agent._parallel_prerun_readonly(calls)
        self.assertIsNotNone(par)
        self.assertNotIn(0, par, "coding_plan 留在主线程执行")
        self.assertIn(1, par)
        self.assertIn(2, par)
        self.assertNotIn(3, par, "遇到写操作立即停在屏障前")
        self.assertIn("hello-1", str(par[1]))
        self.assertIn("hello-2", str(par[2]))

    def test_pptwrite_inserts_run_before_endParaRPr_and_videoformat_zero_fps(self):
        from pptx import Presentation
        from pptx.util import Inches

        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        box = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1))
        box.text_frame.text = "旧标题"
        pptwrite._replace_substring_in_frame(box.text_frame, "旧标题", "新标题")
        for p_el in box.text_frame._txBody.findall(pptwrite._qn("a:p")):
            tags = [child.tag.split("}")[-1] for child in list(p_el)]
            if "endParaRPr" in tags:
                self.assertEqual(tags[-1], "endParaRPr", "a:endParaRPr 必须保持为段落最后一个子节点")

        fake_ffprobe = mock.Mock(
            returncode=0,
            stdout=json.dumps({
                "streams": [{
                    "codec_type": "video",
                    "codec_name": "h264",
                    "pix_fmt": "yuv420p",
                    "width": 1920,
                    "height": 1080,
                    "avg_frame_rate": "0/0",
                }],
            }).encode("utf-8"),
        )
        with mock.patch.object(videoformat.subprocess, "run", return_value=fake_ffprobe):
            self.assertFalse(videoformat._can_remux("ffmpeg", "dummy.mp4", 1920, 1080, 30))


if __name__ == "__main__":
    unittest.main()
