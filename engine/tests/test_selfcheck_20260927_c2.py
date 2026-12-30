# -*- coding: utf-8 -*-
"""9/27 本机自检（第三份）引擎侧小件：
  ① 路径不存在说清是哪一级没有（F-17）：往上第一个在的文件夹、里面有什么（密钥类不列）；文件夹在、只是文件没有时不多嘴；
  ② 「改文件 + 发文件」同一步后连拦两次（F-23）：发文件时工作区里就是同一份就不重写；系统自己写的刷新基准；
     拦下时递「要改的那一带」而不是固定开头 6000 字；CRLF 文件按 LF 写的 old 也对得上；批量补丁没打上的写明第几条；
  ③ 输入回执写明输进了哪个框（F-18）：按名字对上的 / 没对上落到第一个可填框（醒目提醒）/ 对得上好几个。"""
import base64
import json
import os
import shutil
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

from owlagent_engine import tools  # 先导 tools（真实加载顺序）
from owlagent_engine import browser


def _text(out):
    return out.get("text", "") if isinstance(out, dict) else out


class _Root(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="oa_c2_")
        self._old = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp
        self.root = Path(self._tmp)
        tools._FILE_STATE.clear()
        tools._READ_SERVED.clear()
        tools._UPLOADED_FILES.clear()

    def tearDown(self):
        tools._FILE_STATE.clear()
        tools._READ_SERVED.clear()
        if self._old is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old
        shutil.rmtree(self._tmp, ignore_errors=True)


class TestMissingLevel(_Root):
    def setUp(self):
        super().setUp()
        (self.root / "资料").mkdir()
        (self.root / "报价单.xlsx").write_bytes(b"PK")
        (self.root / ".env").write_text("K=V", encoding="utf-8")

    def test_read_missing_folder_names_the_level(self):
        out = _text(tools.tool_read_file({"path": "不存在的夹/子夹/某文件.docx"}))
        self.assertIn("没找到这个文件", out)
        self.assertIn("不存在的夹」这个文件夹就不存在", out, "说清是哪一级没有（第一个不存在的那级）")
        self.assertIn("往上第一个在的是「%s」" % self.root, out)
        self.assertIn("里面有：资料\\、报价单.xlsx", out, "文件夹在前、再列文件")
        self.assertNotIn(".env", out, "密钥类 / 点开头的不列")

    def test_folder_exists_only_file_missing_no_level_note(self):
        out = _text(tools.tool_read_file({"path": "资料/没有这份.docx"}))
        self.assertIn("没找到这个文件", out)
        self.assertNotIn("这个文件夹就不存在", out)

    def test_list_dir_and_search_and_read_folder(self):
        for out in (tools.tool_list_dir({"path": "不存在的夹"}),
                    tools.tool_search_files({"query": "x", "path": "不存在的夹/更深"}),
                    tools.tool_read_folder({"path": "不存在的夹"})):
            self.assertIn("「%s」这个文件夹就不存在" % (self.root / "不存在的夹"), _text(out))


class TestEditAfterSend(_Root):
    def _read(self, name):
        return tools.tool_read_file({"path": name, "reread": True})

    def test_send_same_file_does_not_rewrite_or_block_next_edit(self):
        p = self.root / "报告.md"
        p.write_bytes("第一行\n统计表、正式稿\n".encode("utf-8"))
        self._read("报告.md")
        mt = p.stat().st_mtime_ns
        side = {"file": {"name": "报告.md", "ext": "md", "b64": base64.b64encode(p.read_bytes()).decode("ascii")}}
        tools._mirror_output_docs_to_workspace(side)
        self.assertEqual(p.stat().st_mtime_ns, mt, "工作区里就是这一份：不重写（不改修改时间）")
        out = tools.tool_edit_file({"path": "报告.md", "old": "统计表、正式稿", "new": "统计表、正式稿、原始记录"})
        self.assertNotIn("先别改", out)
        self.assertIn("原始记录", p.read_text(encoding="utf-8"))

    def test_mirror_new_bytes_refreshes_base(self):
        p = self.root / "报告.md"
        p.write_text("旧的\n", encoding="utf-8")
        self._read("报告.md")
        side = {"file": {"name": "报告.md", "ext": "md", "b64": base64.b64encode("新生成的一份\n".encode("utf-8")).decode("ascii")}}
        tools._mirror_output_docs_to_workspace(side)
        self.assertEqual(p.read_text(encoding="utf-8"), "新生成的一份\n")
        out = tools.tool_edit_file({"path": "报告.md", "old": "新生成的一份", "new": "新生成的一份（改）"})
        self.assertNotIn("先别改", out, "系统自己镜像写的不算外部改动")

    def test_blocked_receipt_shows_the_region_to_edit_then_passes(self):
        p = self.root / "长报告.md"
        lines = ["第 %d 行 内容内容内容内容内容内容内容" % i for i in range(1, 2001)]
        p.write_text("\n".join(lines) + "\n", encoding="utf-8")
        self._read("长报告.md")
        with open(p, "a", encoding="utf-8") as f:  # 外部（脚本）改过
            f.write("脚本追加的一行\n")
        old = "第 1800 行 内容内容内容内容内容内容内容"
        out = tools.tool_edit_file({"path": "长报告.md", "old": old, "new": old + "（已核）"})
        self.assertIn("先别改", out)
        self.assertIn(old, out, "拦下时递的是要改的那一带（第 1800 行在里面）")
        self.assertRegex(out, r"从第 \d+ 行起")
        self.assertNotIn("第 1 行 内容", out, "不再固定给开头")
        out2 = tools.tool_edit_file({"path": "长报告.md", "old": old, "new": old + "（已核）"})
        self.assertNotIn("先别改", out2, "基准已刷新：第二次直接改成")

    def test_blocked_receipt_region_on_crlf_file(self):
        p = self.root / "脚本写的.md"
        p.write_bytes("\r\n".join("第 %d 行 内容内容内容内容内容内容内容" % i for i in range(1, 2001)).encode("utf-8") + b"\r\n")
        self._read("脚本写的.md")
        with open(p, "ab") as f:
            f.write("追加\r\n".encode("utf-8"))
        old = "第 1500 行 内容内容内容内容内容内容内容\n第 1501 行"  # 两行、按 LF 写
        out = tools.tool_edit_file({"path": "脚本写的.md", "old": old, "new": "x"})
        self.assertIn("先别改", out)
        self.assertIn("第 1500 行 内容", out, "文件是 CRLF、old 按 LF 写，也递得到要改的那一带")
        self.assertRegex(out, r"从第 1[34]\d\d 行起")

    def test_crlf_file_with_lf_old_mid_line(self):
        p = self.root / "合成稿.md"
        p.write_bytes("- 扫描件、统计0927.py、合成0927.py\r\n下一行\r\n".encode("utf-8"))
        self._read("合成稿.md")
        out = tools.tool_edit_file({"path": "合成稿.md", "old": "统计0927.py、合成0927.py\n", "new": "统计0927.py、合成0927.py、原始记录0927.md\n"})
        self.assertNotIn("没找到", out)
        self.assertEqual(p.read_bytes(), "- 扫描件、统计0927.py、合成0927.py、原始记录0927.md\r\n下一行\r\n".encode("utf-8"),
                         "按文件的 CRLF 行尾替换，不混行尾")

    def test_batch_failure_says_which_entry(self):
        p = self.root / "草稿.md"
        p.write_text("甲\n乙\n", encoding="utf-8")
        self._read("草稿.md")
        out = tools.tool_edit_file({"path": "草稿.md", "edits": [{"old": "甲", "new": "甲1"}, {"old": "不存在的原文", "new": "x"}]})
        self.assertIn("打上 1/2 处", out)
        self.assertIn("第 2 条没找到原文", out)


class _FakeType(BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802
        n = int(self.headers.get("Content-Length") or 0)
        self.server.got = json.loads(self.rfile.read(n) or b"{}")
        body = json.dumps({"ok": True, "field": self.server.field}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


class TestTypedWhere(unittest.TestCase):
    def test_wording(self):
        self.assertEqual(browser._typed_where(None, "公司名称"), "已输入：", "老后端没给：与原先逐字一样")
        self.assertEqual(browser._typed_where({"how": "placeholder", "label": "公司名称", "matches": 1}, "公司"), "已在「公司名称」框里输入：")
        self.assertEqual(browser._typed_where({"how": "name", "label": "", "matches": 3}, "城市"),
                         "已在「城市」框里输入（页面上有 3 个对得上的框，输进的是第 1 个）：")
        w = browser._typed_where({"how": "first", "label": "搜索", "matches": 2}, "公司名称")
        self.assertTrue(w.startswith("⚠️ 页面上没有对得上「公司名称」的输入框，输进的是第一个可填的框「搜索」"), w)
        self.assertIn("action=fields", w)
        self.assertIn("搜索框", browser._typed_where({"how": "searchbox", "label": ""}, "关键词"))
        self.assertEqual(browser._typed_where({"how": "focus", "label": ""}, ""), "已往当前光标所在的框输入：")

    def test_receipt_through_tool(self):
        srv = HTTPServer(("127.0.0.1", 0), _FakeType)
        srv.field = {"how": "first", "label": "搜索", "matches": 1}
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        env = {k: os.environ.get(k) for k in ("OWLAGENT_PORT", "OWLAGENT_INTERNAL_TOKEN")}
        os.environ["OWLAGENT_PORT"] = str(srv.server_address[1])
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "t"
        try:
            out = tools.tool_browser({"action": "type", "text": "自检测试公司", "into": "公司名称"})
        finally:
            srv.shutdown()
            srv.server_close()
            for k, v in env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        self.assertIn("⚠️ 页面上没有对得上「公司名称」的输入框", out)
        self.assertIn("已输入：自检测试公司。", out)


if __name__ == "__main__":
    unittest.main()
