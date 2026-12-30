# -*- coding: utf-8 -*-
"""命令输出解码（2026-09-27 云端自检 F-05：`dir /b 自检临时` 回来满屏乱码「OwlAgent�Լ��Ż�����」——控制台按代码页 936 写中文，
我们按 UTF-8 解、解不开就「替换成问号」，模型据此误判）。钉死 procutil.decode_output（唯一真源）：
① 整段是 UTF-8 / 控制台代码页（中文系统 936）/ GB18030 都认得出；
② UTF-8 与 GBK 混在一起（dir 的输出后面接着 python 的输出）逐行各按各的解；
③ 截在半个字上：那一行照旧按它本来的编码解，解不开的那一两个字节写成 \\xNN——一个字节不丢、不出现「�」；
④ 真跑命令：cmd 的 dir 列出中文文件名不再乱码（只在中文 Windows 上跑）。"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402  先载 tools（cmdtools 与它互引）
from owlagent_engine import cmdtools  # noqa: E402
from owlagent_engine.procutil import decode_output  # noqa: E402

S = "OwlAgent自检优化报告 名字 带空格 & 特殊#字符"


class TestDecode(unittest.TestCase):
    def test_whole_output_in_any_common_encoding(self):
        for enc in ("utf-8", "gbk", "gb18030"):
            self.assertEqual(decode_output(S.encode(enc)), S, enc)
        self.assertEqual(decode_output("﻿" .encode("utf-8") + S.encode("utf-8")), S, "开头的 BOM 去掉")
        self.assertEqual(decode_output(b""), "")
        self.assertEqual(decode_output(None), "")

    def test_mixed_lines_each_decode_their_own_way(self):
        mixed = S.encode("gbk") + b"\r\n" + S.encode("utf-8") + b"\n"
        self.assertEqual(decode_output(mixed), S + "\r\n" + S + "\n")

    def test_cut_mid_character_keeps_every_byte_visible(self):
        u, g = S.encode("utf-8"), S.encode("gbk")
        self.assertEqual(decode_output(u[:-1]), S[:-1] + "\\xe7\\xac", "UTF-8 截在半个字上：前面照常、残字节写成 \\xNN")
        self.assertEqual(decode_output(g[:-1]), S[:-1] + "\\xb7", "GBK 截在半个字上同理")
        self.assertEqual(decode_output(b"\xff\xfe\x00abc"), "\\xff\\xfe\x00abc")
        for b in (u[:-1], g[:-1], S.encode("gbk") + b"\n" + u[:-2]):
            self.assertNotIn("�", decode_output(b), "不用「�」冒充")

    def test_command_head_and_tail_windows_use_the_same_decoder(self):
        self.assertEqual(cmdtools._decode_cmd_bytes(S.encode("gbk")), S)


@unittest.skipUnless(os.name == "nt", "只在 Windows 上跑")
class TestRealCommand(unittest.TestCase):
    def setUp(self):
        try:
            ok = "测试".encode("oem") == "测试".encode("gbk")
        except (LookupError, UnicodeEncodeError):
            ok = False
        if not ok:
            self.skipTest("控制台代码页不是中文（936），dir 本来就写不出中文")
        self.tmp = tempfile.mkdtemp(prefix="oa_cmd_decode_")
        Path(self.tmp, "自检优化报告 & 特殊#字符.txt").write_text("x", encoding="utf-8")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_dir_lists_chinese_names_readably(self):
        out = tools._run_shell(f'dir /b "{self.tmp}"', {})
        text = out["text"] if isinstance(out, dict) else out
        self.assertIn("自检优化报告 & 特殊#字符.txt", text)


if __name__ == "__main__":
    unittest.main()
