# -*- coding: utf-8 -*-
"""文本解析对照。这里只比较命令段，不运行样本。"""
import unittest

from owlagent_engine import fsafety, shellscan


def meaning(segments):
    # 程序、参数、读写对象和来源信息均应一致，允许只读调用共享相同的词。
    return [(s.at, s.program, s.words, s.writes, s.reads, s.cwd, s.shell_cwd, s.piped,
             s.inside, s.fed, s.fetched, s.source, s.box, s.called, s.envs) for s in segments]


class TestCommandGuardChains(unittest.TestCase):
    def compare(self, text, cwd="D:/project", windows=True):
        expected = shellscan.parse(text, cwd, windows)
        observed = fsafety.CommandCheck(text, cwd, windows)._parse()
        self.assertTrue(expected)
        self.assertEqual(meaning(expected), meaning(observed))
        return observed

    def test_relative_directory_each_step_has_its_own_origin(self):
        for cwd in ("D:/project", "D:\\code\\p", "/", "/srv/tool", None):
            for part in ("src", "资料", "part-01"):
                with self.subTest(root=cwd, part=part):
                    actual = self.compare("Cd " + part + "&" + ("Cd " + part + "&") * 63, cwd)
                    self.assertEqual(64, len(actual))
                    self.assertEqual(["cd"] * 64, [s.program for s in actual])
                    if cwd == "D:/project":
                        self.assertEqual([cwd + ("/" + part) * i for i in range(64)], [s.cwd for s in actual])

    def test_repeated_options_preserve_quotes_order_and_duplicates(self):
        options = ' /s /q "out foo" out2'
        parsed = self.compare('rd' + options * 40)
        operations = [s for s in parsed if s.program == "rm"]
        self.assertEqual(1, len(operations))
        self.assertEqual([word.text for word in operations[0].words[-4:]],
                         ["D:/project/out foo", "D:/project/out2"] * 2)
        for style in ('rd /s /q""', 'rd /s "tmp" ', 'del /f /q out1, out2 '):
            with self.subTest(style=style):
                self.compare(style * 40)

    def test_quotes_switches_redirections_and_tail_are_not_lost(self):
        for tail in (" -Recurse", ' "tmp folder"', " >note.txt", " & echo next", " | echo next"):
            with self.subTest(tail=tail):
                self.compare("rd" + " /s temp" * 40 + tail)
        text = "echo " + "ready " * 50
        self.assertEqual(["result.txt"], [w.text for w in self.compare(text + ">result.txt")[0].writes])
        self.assertIn("pwd", [s.program for s in self.compare(text + "& pwd")])

    def test_cwd_dependent_words_are_not_shared_across_directories(self):
        for windows in (True, False):
            for unit in ("echo ok; pwd; ", "cd src; echo report; ", 'echo "a b"; ', "export F=x; echo $F; "):
                with self.subTest(windows=windows, unit=unit):
                    self.compare(unit * 36, windows=windows)

    def test_public_parse_returns_independent_mutable_words(self):
        text = "echo ok&" * 60
        entries = shellscan.parse(text, "D:/project", True)
        self.assertEqual(60, len(entries))
        entries[0].words[-1].text = "edit"
        self.assertEqual("ok", entries[1].words[-1].text)
        self.assertEqual("ok", self.compare(text)[0].words[-1].text)

    def test_empty_quotes_in_long_arguments_keep_position_text_and_raw_spelling(self):
        for quote in ('""', "''"):
            for windows in (True, False):
                text = ("echo " + ("a" + quote + "b\t" + quote + " " + quote + "c ") * 48).rstrip()
                parts = self.compare(text, windows=windows)
                self.assertEqual([(w.text, w.raw) for w in parts[0].args],
                                 [("ab", "a" + quote + "b"), ("", quote), ("c", quote + "c")] * 48)

    def test_mixed_quotes_variables_and_redirects_keep_their_own_meaning(self):
        for end in ("'\"\"'", "\"''\"", "'a b'", '"$PWD"', "a\\ b", "> output", "\necho end"):
            with self.subTest(end=end):
                self.compare('echo ' + 'ab""cd ' * 48 + end, windows=False)

    def test_empty_shell_payload_keeps_each_outer_call(self):
        for windows in (True, False):
            parts = self.compare("sh -c ''; " * 40 + "echo end", windows=windows)
            self.assertEqual(sum(s.program == "sh" for s in parts), 40)
            self.assertTrue(any(s.program == "echo" and s.args[-1].text == "end" for s in parts))

    def test_repeated_loops_keep_scope_order_and_trailing_commands(self):
        for block in ("for item in a b; do ", "for item in x y z; do "):
            text = block * 34 + 'echo "$item"; ' + "done; " * 34 + "pwd"
            parts = self.compare(text, windows=False)
            self.assertEqual(parts[-1].program, "pwd")
            self.assertTrue(any(s.program == "echo" for s in parts))
        self.compare("for %i in (a b) do " * 27 + "echo %i", windows=True)

    def test_nested_function_boundaries_ignore_quoted_and_escaped_braces(self):
        for inner in ("echo note", "echo '}'", 'echo "{"', "echo \\}", "echo x <<EOF\n}\nEOF\n"):
            with self.subTest(body=inner):
                text = "f() { " * 20 + inner + "; " + "} " * 20 + "; f; echo end"
                parts = self.compare(text, windows=False)
                self.assertTrue(any(s.program == "echo" and s.args and s.args[-1].text == "end" for s in parts))
