# -*- coding: utf-8 -*-
"""命令解析的纯文本回归。只检查拆词、变量和路径，不启动外壳。"""
import os
import unittest
from unittest import mock

from owlagent_engine import shellscan as scan


class TestWindowsText(unittest.TestCase):
    def test_empty_arguments_and_both_quote_modes(self):
        text = """a　"" "b  c"\t'd e' "f'g" """
        self.assertEqual(scan._argv(text), ["a", "", "b  c", "'d", "e'", "f'g"])
        self.assertEqual(scan._argv(text, "\"'"), ["a", "", "b  c", "d e", "f'g"])
        self.assertEqual(scan._argv("one\ttwo　three\\\\"), ["one", "two", "three\\\\"])

    def test_backslashes_before_a_quote(self):
        for n in range(8):
            with self.subTest(backslashes=n):
                prefix = "a" + "\\" * (n // 2)
                expected = [prefix + '"b', "c"] if n % 2 else [prefix + "b c"]
                self.assertEqual(scan._argv("a" + "\\" * n + '"b c"'), expected)

    def test_paths_with_and_without_trimming(self):
        base = "C:/文档/项目"
        self.assertEqual(scan.windows_path("图 1/f.txt", base), base + "/图 1/f.txt")
        self.assertEqual(scan.windows_path("..//图 1. /f.txt. ", base), "C:/文档/图 1/f.txt")
        self.assertEqual(scan.windows_path("..", "C:/"), "C:/")


class TestSegmentState(unittest.TestCase):
    def test_program_tracks_appended_and_rewritten_words(self):
        seg = scan.Segment([scan.Word("env"), scan.Word("NOTE=one")])
        self.assertEqual(seg.program, "")
        seg.words.append(scan.Word(r"C:\bin\EchO.EXE"))
        self.assertEqual(seg.at, 2)
        self.assertEqual(seg.program, "echo")
        seg.words[2].text = "printf"
        self.assertEqual(seg.program, "printf")

    def test_export_decisions_are_local_to_this_parser_and_prefix(self):
        prefix = [scan.Word("sudo")]
        with mock.patch.dict(os.environ, OA_SAMPLE="sample"):
            parser = scan._Parser("", None, scan._Around())
            cleared, kept = parser.exported(prefix)
            self.assertEqual(cleared["assigned"]["OA_SAMPLE"], "")
            self.assertNotIn("OA_SAMPLE", kept["assigned"])
            self.assertNotIn("OA_SAMPLE", parser.exported(prefix + [scan.Word("--preserve-env=OA_SAMPLE")])[0]["assigned"])
            cleared["assigned"]["OA_SAMPLE"] = "changed"
            self.assertEqual(parser.exported(prefix)[0]["assigned"]["OA_SAMPLE"], "")
            os.environ["OA_NEXT_SAMPLE"] = "next"
            fresh = scan._Parser("", None, scan._Around())
            self.assertEqual(fresh.exported(prefix)[0]["assigned"]["OA_NEXT_SAMPLE"], "")
