# -*- coding: utf-8 -*-
"""长命令仅用于文本对照。比较逐词解析与只读解析的结果、来源和剩余预算。"""
from collections.abc import MutableMapping
import os
import re
import unittest
from unittest import mock

from owlagent_engine import cmdrules, csafety, fsafety, shellscan


def _meaning(segments):
    return [(s.program, s.at, s.wrappers, s.words, s.reads, s.writes, s.cwd, s.shell_cwd,
             s.fed, s.piped, s.fetched, s.called, s.inside, s.source, s.envs,
             s.box and _meaning([s.box])) for s in segments]


class TestRepeatedCommands(unittest.TestCase):
    def compare(self, text, windows=False, budget=(12000, 12000), cwd="/srv/work/repo"):
        def read(readonly):
            state = shellscan._Around(host=windows, windows=windows, budget=list(budget))
            return shellscan.parse(text, cwd, _around=state, _readonly=readonly), state.budget

        expected, before = read(False)
        actual, after = read(True)
        self.assertEqual(before, after)
        self.assertEqual(_meaning(expected), _meaning(actual))
        return actual

    def test_each_process_substitution_keeps_its_own_list(self):
        for form in ("$(ls)", "<(ls)", "$(find . -name x)"):
            with self.subTest(form=form):
                parts = self.compare("cat " + (form + " ") * 60 + "> result", budget=(100, 0))
                names = [w.listed for w in parts[0].args]
                self.assertEqual(60, len({id(n) for n in names}))
                self.assertTrue(all(names))
                self.assertEqual("result", parts[0].writes[0].text)

    def test_nested_reads_keep_each_refeed_and_expansion(self):
        for name in ("item", "long_variable_name_for_budget"):
            for budget in ((-1, 60), (81, 2), (720, 1), (12000, 12000)):
                for windows in (False, True):
                    with self.subTest(name=name, budget=budget, windows=windows):
                        parts = self.compare(f"while read {name}; do " * 9 + f"echo ${name}; "
                                             + "done < <(find . -name x); " * 9 + f"echo ${name}", windows, budget)
                        reads = [w.listed for s in parts for w in s.reads]
                        self.assertEqual(9, len({id(n) for n in reads}))
                        self.assertTrue(all(reads))
                        self.assertTrue(all(type(w.marked) is str for s in parts for w in s.words))

    def test_background_separator_preserves_attached_redirections(self):
        for op in ("&>", "&>>"):
            for gap in ("", " "):
                with self.subTest(operator=op, gap=gap):
                    parts = self.compare(("echo one" + gap + "&") * 30 + "echo one" + gap + op + " note")
                    self.assertEqual(31, len(parts))
                    self.assertEqual(["note"], [w.text for w in parts[-1].writes])

    def test_pipeline_filters_keep_each_source_and_downstream_flags(self):
        for prefix in ("find .", "ls", "curl input"):
            for stage in ("grep pattern", "grep -v pattern", "ls", "timeout 2 cat", "head -n 2"):
                with self.subTest(prefix=prefix, stage=stage):
                    parts = self.compare(prefix + " | " + (stage + " | ") * 36 + "xargs echo")
                    if prefix == "find ." and stage in ("grep pattern", "head -n 2", "ls"):
                        self.assertEqual(37, len({id(s.source) for s in parts[1:]}))

    def test_each_tilde_uses_the_current_home(self):
        homes = ["/first", "/second", "/folder with spaces", "/x=y"] * 10
        text = "sort " + "~/example " * len(homes)
        with mock.patch.object(shellscan, "_home", side_effect=homes):
            parts = shellscan.parse(text, "/srv/work", False, _readonly=True)
        self.assertEqual([h + "/example" for h in homes], [w.text for w in parts[0].args])

    def test_partial_variable_prefix_returns_to_the_original_word_boundary(self):
        with mock.patch.dict(os.environ, OWL_TEST_WORDS="two words", OWL_TEST_EMPTY=""):
            for windows in (False, True):
                for value in ("$PWD:/w ", "$OWL_TEST_EMPTY ", "$OWL_TEST_WORDS ", "$PWD/sub "):
                    with self.subTest(windows=windows, value=value):
                        self.compare("case " + value * 60 + "'quoted text'; echo next", windows, (125, 10))
                self.compare("cat " + "$PWD/sub " * 40 + "> result", windows, (80, 5),
                             "/srv/work/repo/long/directory")
                self.compare("set X=dist&echo $X " * 25, windows)

    def test_mounts_keep_options_order_and_the_same_number_of_directory_checks(self):
        text = "docker run " + "-v $PWD:/w " * 30 + "--volume /tmp/test:/data -- alpine sh -c 'echo ok'"
        parts = self.compare(text)
        with mock.patch.object(cmdrules, "is_critical_dir", return_value=False) as check:
            cmdrules._outside(parts[0])
        self.assertEqual(30, check.call_args_list.count(mock.call("/srv/work/repo")))
        self.assertIn(mock.call("/tmp/test"), check.call_args_list)

    def test_function_budget_can_change_the_directory_between_identical_calls(self):
        for text in ("f() { f; f; }; f", "f() { g; g; }; g() { f; f; }; f",
                     "f() { " + "ls; " * 24 + "}; " + "f; " * 8,
                     "f() { " + "echo; note; note; label; " * 6 + "}; " + "f; " * 8):
            for budget in (81, 12000):
                with self.subTest(text=text[:32], budget=budget):
                    self.compare(text, budget=(budget, 640))

    def test_loop_arguments_keep_expansions_in_order_and_preserve_empty_arguments(self):
        text = "for t in " + "x x y y " * 32 + '; do echo "out$t"; done'
        for windows in (False, True):
            with self.subTest(windows=windows):
                self.compare(text, windows)
                self.compare("echo " + 'a""b "" x"" ' * 36 + '""tail', windows)
                self.compare((" ; | && ||| \t\n" * 28), windows)
                self.compare("{a,b}" * 65, windows)
                for quoted in ('$t', '"$t"', '"out$t.ext"', '"out$té"', '"head$t_1"', '"$t/$t"'):
                    self.compare("for t in one two three; do echo " + quoted + "; done", windows, (180, 1))

    def test_repeated_targets_still_check_each_location(self):
        text = "for %i in (" + "tmp " * 36 + ") do rd /s /q %i"
        parts = self.compare(text, True, cwd="D:/work/repo")
        with mock.patch.object(cmdrules, "_is_home_folder", side_effect=[False] * 35 + [True]) as check:
            reason = cmdrules._confirm_kind(text, lambda: parts, None, None, None, None)
        self.assertEqual(cmdrules.KIND_HOME, reason)
        self.assertEqual([mock.call("D:/work/repo/tmp")] * 36, check.call_args_list)

    def test_contiguous_word_check_keeps_all_twelve_possible_offsets(self):
        word = "(xXx)\u3000"
        for index in range(12):
            for invalid in ("THE ", "aa ", "abcdefghi ", "abc-def ", "中文 "):
                with self.subTest(index=index, invalid=invalid):
                    prefix = word * index + invalid
                    self.assertFalse(csafety._looks_like_seed_phrase(prefix + word * 11))
                    self.assertTrue(csafety._looks_like_seed_phrase(prefix + word * 12))
                    self.assertFalse(csafety._looks_like_seed_phrase((word * 11 + invalid) * 14))

    def test_long_quoted_dollars_need_real_expansion_at_the_boundary(self):
        for tail in (r"\$PWD", "$PWD", r"\\$PWD", r'\"$PWD', "`pwd`", "$(pwd)"):
            for windows in (False, True):
                with self.subTest(tail=tail, windows=windows):
                    self.compare('echo "' + r"\$HOME/" * 44 + tail + '"', windows)

    def test_startup_check_tracks_the_resolved_home(self):
        with mock.patch.object(os.path, "expanduser", return_value="/home/link"), \
             mock.patch.object(os.path, "realpath", side_effect=["/home/one", "/home/two", "/home/one"]):
            self.assertTrue(fsafety.is_startup_file("/home/one/.zshrc", False))
            self.assertFalse(fsafety.is_startup_file("/home/one/.zshrc", False))
            self.assertTrue(fsafety.is_startup_file("/home/one/Library/LaunchAgents/test.plist", False))

    def test_nested_shells_keep_positional_and_exported_arguments(self):
        text = "su -c app " * 40 + "su -c 'echo $1' _ last"
        for windows in (False, True):
            with self.subTest(windows=windows):
                parts = self.compare(text, windows)
                self.assertEqual(40, sum(s.program == "app" for s in parts))
                self.assertEqual("last", parts[-1].words[-1].text)
        self.compare("export OUT=first; " + "sudo bash -c 'echo $OUT'; " * 9
                     + "export OUT=second; " + "sudo bash -c 'echo $OUT'; " * 9)

    def test_powershell_keeps_actual_environment_changes(self):
        text = "pwsh -c 'ri -r $env:OWL_TEST_DIR/output';"
        with mock.patch.dict(os.environ, OWL_TEST_DIR="old"):
            seg = shellscan.parse(text, "/srv/work", False)[0]
            memo = {}
            around = shellscan._Around()
            first = shellscan._removals_inside(seg, around, memo)
            os.environ["OWL_TEST_DIR"] = "new"
            second = shellscan._removals_inside(seg, around, memo)
            fresh = shellscan._removals_inside(seg, around)
        self.assertNotEqual(_meaning(first), _meaning(second))
        self.assertEqual(_meaning(fresh), _meaning(second))

    def test_cmd_delete_words_match_original_separators_and_quotes(self):
        for separator in (" ", "\t", "\n", "\v", "\x1c", "\xa0", "\u2003", "\u3000", ",", ";", "="):
            for length in range(8):
                quotes = '"' * length
                text = '/s /q 文件' + quotes + separator + '夹' + quotes
                for raw in (text, text + ' "带 空格"', 'a""b' + separator + 'c""d'):
                    self.assertEqual(shellscan._CMD_ARG.findall(raw), shellscan._cmd_delete_words(raw))
        rest = '/s /q 文""件 文""件 项目'
        cmd = shellscan._Cmd("D:/one", shellscan._windows_env(), True, [], [1200],
                             around=shellscan._Around(host=True, readonly=True))
        cmd.setup()
        for cwd in ("D:/one", "D:/two"):
            cmd.cwd = cwd
            cmd.deletes("rd", [], rest)
            self.assertEqual([cwd + "/文件", cwd + "/文件", cwd + "/项目"],
                             [w.text for w in cmd.out[-1].words[-3:]])

    def test_inner_shell_edits_never_reach_environment_templates(self):
        def state(env):
            return env.look("OWL_TEST_DIR"), dict(env.own), env.fold, env.open

        def change(shell, *args):
            seen.append(state(shell.env))
            shell.env.put("OWL_TEST_DIR", "changed")
            shell.env.fold = not shell.env.fold
            shell.env.open = True

        with mock.patch.dict(os.environ, OWL_TEST_DIR="before"):
            seg = shellscan.parse("pwsh -c 'ri -r $env:OWL_TEST_DIR/output'", "/srv/work", False)[0]
            memo, seen = {}, []
            initial = [state(env) for env in shellscan._envs_inside(seg, False)]
            with mock.patch.object(shellscan._Cmd, "outside", change):
                for _ in range(2):
                    shellscan._removals_inside(seg, shellscan._Around(), memo)
            self.assertEqual(seen, initial * 2)
            exposed = list(shellscan._envs_inside(seg, False, memo))
            exposed[0].put("OWL_TEST_DIR", "again")
            self.assertEqual(initial, [state(env) for env in shellscan._envs_inside(seg, False, memo)])

    def test_powershell_foreach_keeps_the_original_step_limit(self):
        def read(text, readonly, budget):
            around = shellscan._Around(host=True, readonly=readonly)
            shell = shellscan._PowerShell("D:/repo", shellscan._windows_env(), True, [], [budget], around=around)
            shell.start(text)
            return shell.budget, shell.i, shell.cwd, shell.vars, _meaning(shell.out)

        for values in ("1,2,3", " 1, 02, 3", "1,$x,3", '"1","2"', "1..3"):
            text = (f"foreach ($a in {values}) " + "{ ") * 4 + "ri -r out/$a " + "}" * 4
            for limit in (20, 62, 4000, 4001, 4200, 32000):
                with self.subTest(values=values, limit=limit):
                    self.assertEqual(read(text, False, limit), read(text, True, limit))

    def test_alternate_environment_mapping_needs_no_private_fields_or_copy_method(self):
        class Variables(MutableMapping):
            def __init__(self):
                self.data = {"HOME": "/srv/users/me", "USERPROFILE": "D:/users/me"}

            def __getitem__(self, name):
                return self.data[name]

            def __setitem__(self, name, value):
                self.data[name] = value

            def __delitem__(self, name):
                del self.data[name]

            def __len__(self):
                return len(self.data)

            def __iter__(self):
                return iter(self.data)

        memo, seg = {}, shellscan.Segment(cwd="/srv/work")
        with mock.patch.object(os, "environ", Variables()):
            check = fsafety.CommandCheck("echo $OWL_COMPAT", "/srv/work", False)
            for value in ("old", "new"):
                os.environ["APPDATA"] = "D:/work/" + value
                os.environ["OWL_COMPAT"] = value
                self.assertEqual(value, check._parse()[0].args[-1].text)
                self.assertTrue(cmdrules._is_home_folder("D:/work/" + value))
                self.assertEqual(list(shellscan._envs_inside(seg, False)),
                                 list(shellscan._envs_inside(seg, False, memo)))

    def test_windows_directory_names_are_fresh_for_every_occurrence(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertFalse(cmdrules.is_critical_dir("D:/work/data"))
            self.assertFalse(cmdrules._is_home_folder("D:/work/data"))
            os.environ.update(PROGRAMDATA="D:/work/data", APPDATA="D:/work/data")
            self.assertTrue(cmdrules.is_critical_dir("D:/work/data"))
            self.assertTrue(cmdrules._is_home_folder("D:/work/data"))
            del os.environ["PROGRAMDATA"]
            del os.environ["APPDATA"]
            self.assertFalse(cmdrules.is_critical_dir("D:/work/data"))
            self.assertFalse(cmdrules._is_home_folder("D:/work/data"))

    def test_windows_nested_lists_and_late_deletions_keep_spending_and_targets(self):
        def read(text, readonly, budget):
            around = shellscan._Around(host=True, readonly=readonly)
            shell = shellscan._Cmd("D:/repo", shellscan._windows_env(), True, [], [budget], around=around)
            shell.start(text)
            return shell.budget, shell.cwd, shell.meant, _meaning(shell.out)

        for text in ("for %i in (x y) do " * 12 + "rd /s /q %i",
                     "cmd /c " * 48 + "rd /s /q last",
                     "cmd /c " * 48 + "pwsh -Command ri -r path",
                     " && ||| \t\n; " * 45,
                     "cd folder; " * 36, "pushd " + "sub folder; " * 25,
                     "for %i in (" + "x " * 150 + "y) do rd /s /q %i",
                     "echo " + "notes " * 60 + "& rd /s /q last",
                     "curl x | " + "sudo A=1 " * 40 + "x",
                     "app " + "more " * 60 + " | copy src dst",
                     "pwsh " + "x " * 150 + "\ncopy x y"):
            for budget in (32, 2400, 36000):
                with self.subTest(text=text[:32], budget=budget):
                    self.assertEqual(read(text, False, budget), read(text, True, budget))

    def test_find_placeholders_newlines_groups_and_quoted_tail(self):
        for text in ("find . " + r"-exec echo {} \; " * 32 + r"-exec pwd \;",
                     "find . " + r"\( " * 65 + "-name sample " + r"\) " * 65 + "-print",
                     "cat <<EOF\nhello\nEOF\n" + "echo ok\n" * 40 + "pwd",
                     "(" * 50 + "cd sub; echo $PWD" + ")" * 50 + "; echo $PWD",
                     "for x in one two three; do echo " + '"prefix/$x.txt"; done',
                     "echo hi | " + "sudo A=1 " * 35 + "env"):
            for windows in (False, True):
                with self.subTest(text=text[:32], windows=windows):
                    self.compare(text, windows)

    def test_long_text_keeps_secret_rule_order_and_runtime_changes(self):
        pad = "。 " * 160
        demo = "sk-" + "x" * 16
        header = "-----BEGIN PRIVATE KEY-----"
        for sample in (demo, header, demo + " " + header):
            expected = csafety.check_text_to_type(sample)
            self.assertFalse(expected[0])
            self.assertEqual(expected, csafety.check_text_to_type(pad + sample))
        self.assertTrue(csafety.check_text_to_type(pad + "词" + demo)[0])
        with mock.patch.object(csafety, "_SECRET_SHAPES", csafety._SECRET_SHAPES.copy()) as rules:
            rules.insert(0, (re.compile(r"\bexample\b", re.I), "测试标签"))
            self.assertIn("测试标签", csafety.check_text_to_type(pad + "EXAMPLE")[1])
            rules[:] = [(re.compile(r"(\bnote\b) \1"), "重复标记")]
            self.assertIn("重复标记", csafety.check_text_to_type(pad + "note note")[1])

    def test_long_rule_sets_match_their_unfiltered_expressions(self):
        groups = [(fsafety._CATASTROPHIC, fsafety._CATASTROPHIC_CHECKS),
                  (fsafety._OBFUSCATED_EXEC, fsafety._OBFUSCATED_CHECKS),
                  (fsafety._DANGEROUS, fsafety._DANGEROUS_CHECKS)]
        groups.extend((original, checks) for (original, _), (checks, _)
                      in zip(fsafety._PLAN_CONFIRM_KINDS, fsafety._PLAN_CHECKS))
        for sample in ("MKFS.ext4", "mke2fs", "shutdown", "init 1", "TELINIT 6", "cipher.exe /w",
                       "diskpart", "Invoke-WebRequest -Me Post", "Invoke-RestMethod -InFile demo",
                       "Curl -T data", "CURL -t data", "WGET --body-file x", "wget --body-FILE x",
                       "IEX (iwr test)", "CuKl -T sample", "dİskpart", "pwsh -ec", "pwsh -EncodedCommand abc",
                       "Invoke-Expression x", "eval $item", "eval plain", "ınvoke-expressİon"):
            text = "echo word; " * 30 + sample
            with self.subTest(sample=sample):
                for original, checks in groups:
                    self.assertEqual(any(p.search(text) for p in original), fsafety._matches(text, checks))


if __name__ == "__main__":
    unittest.main()
