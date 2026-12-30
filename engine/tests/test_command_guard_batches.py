# -*- coding: utf-8 -*-
"""核对长命令拆词、环境快照和消耗的步数。命令只当作文本解析。"""
import os
import unittest
from unittest import mock

from owlagent_engine import cmdrules, fsafety, shellscan, shellsyntax


def segments(parts):
    return [(s.program, s.at, s.wrappers, s.words, s.reads, s.writes, s.cwd, s.shell_cwd,
             s.source, s.fed, s.piped, s.fetched, s.envs, s.inside, s.called) for s in parts]


class Costs(list):
    def __init__(self, limit=20):
        super().__init__([12000, limit])
        self.charges = []

    def __setitem__(self, key, value):
        if key == 1:
            self.charges.append(self[key] - value)
        super().__setitem__(key, value)


class TestCommandBatches(unittest.TestCase):
    def test_nested_literal_loops_keep_names_steps_and_partial_closures(self):
        def trace(text, windows):
            budget = Costs(401)
            parser = shellscan._Parser(text, "/work", shellscan._Around(windows=windows, budget=budget), True)
            parser.run()
            stack = [(f.name, tuple(f.values), f.again, f.refed) for f in parser.loops]
            return (segments(parser.segments), parser.assigned, parser.repeats, stack, budget,
                    budget.charges, parser.pos, parser.seg_start, parser.marks)

        for windows in (True, False):
            for opening in ("for a in x y; do ", "select a in x y; do "):
                for tail in ("", "echo $a; ", "while read n; do echo $n; done; ", "for a in (x) do (echo x)"):
                    text = opening * 29 + "select b in p q; do " * 18 + "echo hi; " + "done; " * 14 + tail
                    text += "done; " * 25 + "echo $a $b; done; done; echo $b"
                    with self.subTest(windows=windows, opening=opening, tail=tail):
                        expected = trace(text, windows)
                        with mock.patch.object(shellscan._Parser, "_repeat_literal_loops", lambda _, i, *_a: i):
                            self.assertEqual(trace(text, windows), expected)

    def test_named_loops_keep_the_outer_replay(self):
        for windows in (False, True):
            body = "for i in x y z; do " * 28 + "echo $i; " + "done; " * 28
            self.compare("for d in alpha beta; do " + body + "echo $d; done; echo $d", windows, 400)

    def test_path_callbacks_start_at_first_write_and_stay_local(self):
        text = "echo first; echo again; echo item > note; echo other > note"
        items = shellscan.parse(text, "/w/project", False, _readonly=True)
        writes = mock.Mock(side_effect=[False, True])
        self.assertEqual(cmdrules._confirm_kind(text, lambda: items, writes, None, None, None), "")
        self.assertEqual(writes.call_count, 1)
        self.assertEqual(cmdrules._confirm_kind(text, lambda: items, writes, None, None, None), cmdrules.KIND_SYSTEM)
        self.assertEqual(writes.call_args_list, [mock.call("/w/project/note")] * 2)

    def test_native_windows_environment_matches_a_fresh_decoded_copy(self):
        with mock.patch.dict(os.environ, {"Owl_Tracker": "first", "OWL_RESULT": "second"}):
            for value in ("Hello", "目录 A", ""):
                os.environ["Owl_Tracker"] = value
                self.assertEqual(shellscan._windows_env(), shellscan._windows_env(dict(os.environ)))

    def test_shared_header_keeps_distinct_arguments_and_redirections(self):
        first, second = shellscan.parse("rm -rf cache; rm -rf /", "/w/project", False)
        second._head = first._head
        self.assertFalse(cmdrules._wipes_segments([first], None))
        self.assertTrue(cmdrules._wipes_segments([first, second], None))
        reason = cmdrules._confirm_kind("", lambda: [first, second], lambda p: p == "/", None, None, None)
        self.assertEqual(reason, cmdrules.KIND_SYSTEM)
        self.assertTrue(fsafety._can_reuse_words([first, second]))
        second.words[-1].listed = shellscan.Names([], 0, "/w/project")
        self.assertFalse(fsafety._can_reuse_words([first, second]))
        second.words = first.words
        second.reads.append(shellscan.Word("input", listed=shellscan.Names([], 0, "/w/project")))
        self.assertFalse(fsafety._can_reuse_words([first, second]))

    def test_empty_groups_keep_scope_and_word_boundaries(self):
        for windows in (False, True):
            for token in ("{ ", "}\t", "{ } ", "{\t{ } ", "} { } "):
                for readonly in (False, True):
                    budget = Costs(200)
                    around = shellscan._Around(windows=windows, host=windows, budget=budget)
                    self.assertEqual(shellscan.parse(token * 140, "/w/project", _around=around, _readonly=readonly), [])
                    self.assertEqual(budget.charges, [])
                for tail in ("{name}", "echo {x,y}", "cd sub; } echo $PWD", "echo x | cat", "echo $x > file"):
                    with self.subTest(windows=windows, token=token, tail=tail):
                        self.compare(token * 140 + tail, windows, 200)

    def test_assignment_fields_keep_directory_and_budget(self):
        for windows in (False, True):
            for row in ("X=$X$X;", "X=$PWD$X;", "X=$X$Y$Z;", "cd=$X$Y;", "X=$X$X > out;"):
                for budget in (0, 1, 21, 512):
                    code = "Y=a; Z=b; X=abc; " + row * 16 + "echo $X"
                    with self.subTest(windows=windows, row=row, budget=budget):
                        self.compare(code, windows, budget)

    def test_repeated_name_scan_preserves_all_declared_names(self):
        same = "while read sample; do echo ok; done; "
        for middle in ("read other;", "printf -v item;", "for X in x; do echo ok; done;", "((left; right));"):
            text = same * 36 + middle + same * 33
            parser = shellscan._Parser(text, "/w/project", shellscan._Around(), True)
            expected = {n for a, e in shellsyntax._READ_NAMES.findall(text) for n in shellscan._NAME.findall(a or e)}
            self.assertEqual(parser.read_names, expected)
            self.assertEqual(parser.unset_unknown, expected | set(shellsyntax._LOOP_NAMES.findall(text)))

    def test_quoted_script_preserves_substitutions_and_nested_programs(self):
        for windows in (False, True):
            for words, tail in (("same same later", "echo $v"), ("x x sh", "$v"), ("ok ok -s", "$v"),
                                ("a b c", "echo $v; echo %v%"), ("aa bbb cc", "echo $v/output"),
                                ("x y z", "echo $v $v"), ("one two", "echo $(echo $v)")):
                for limit in (0, 1, 20, 200):
                    with self.subTest(windows=windows, tail=tail, limit=limit):
                        self.compare(f'for v in {words}; do bash -c "{tail}"; done', windows, limit)

    def test_quoted_script_reads_current_environment_each_round(self):
        code = 'for i in a b c; do sh -c "echo $QA_VARIABLE"; done'
        lookup = shellscan._Parser.lookup

        def capture(readonly):
            seen = []
            values = iter(("first", "first", "changed"))

            def changing(parser, name):
                if name == "QA_VARIABLE":
                    seen.append(name)
                    return next(values)
                return lookup(parser, name)

            with mock.patch.object(shellscan._Parser, "lookup", changing):
                parts = shellscan.parse(code, "/w/project", False, _readonly=readonly)
            self.assertEqual(seen, ["QA_VARIABLE"] * 3)
            return [s.args[0].text for s in parts if s.program == "echo"]

        self.assertEqual(capture(False), ["first", "first", "changed"])
        self.assertEqual(capture(True), ["first", "first", "changed"])

    def test_pipeline_wrappers_retain_assignments_and_actual_program(self):
        for end in ("pwd", "sudo", "env", "command", "sh", "--", "tool.exe"):
            for windows in (False, True):
                line = "echo ok | " + "env A=1 doas A=2 sudo B=this " * 12 + end
                with self.subTest(windows=windows, end=end):
                    self.compare(line, windows)

    def test_long_delete_fallback_checks_token_boundaries_and_unicode(self):
        for sample in ("text only", "remove-item", "rmdir", "DEL", "Ri", "rİ", "p::Delete", "xrm", "rmx", "markerase"):
            code = "x " * 170 + sample
            shell = shellscan._Cmd("D:/work", shellscan._windows_env(), True, [], [0])
            with self.subTest(sample=sample), mock.patch.object(shell, "run", side_effect=OverflowError):
                shell.start(code)
                self.assertEqual(bool(shell.out), bool(shellsyntax._DELETES.search(code)))

    def test_nonadjacent_deletes_still_recheck_path_and_readonly(self):
        text, cwd = "rm -rf scratch", "D:/work/repo"
        first = shellscan.parse(text, cwd, False, _readonly=True)
        spacer = shellscan.parse("echo ok", cwd, False, _readonly=True)
        parts = (first + spacer) * 4
        with mock.patch.object(cmdrules, "is_critical_dir", side_effect=[False] * 3 + [True]) as critical:
            self.assertTrue(cmdrules._wipes_segments(parts, None))
            self.assertEqual(critical.call_args_list, [mock.call(cwd + "/scratch")] * 4)
        readonly = mock.Mock(side_effect=[True, True, True, False])
        reason = cmdrules._confirm_kind(text, lambda: parts, None, lambda p: p == cwd, readonly, None)
        self.assertEqual(reason, cmdrules.KIND_SYSTEM)
        self.assertEqual(readonly.call_args_list, [mock.call(text)] * 4)

    def test_repeated_volume_uses_latest_mount_status(self):
        code = "docker run " + "-v $PWD:/work " * 8 + "image sh -c 'echo ok'"
        parts = shellscan.parse(code, "/w/project", False, _readonly=True)
        with mock.patch.object(cmdrules, "is_critical_dir", side_effect=[False] * 7 + [True]) as critical:
            self.assertEqual(cmdrules._one_command(cmdrules._outside)(parts[0]), "")
            self.assertEqual(critical.call_args_list, [mock.call("/w/project")] * 8)

    def test_volume_options_keep_order_duplicates_and_option_boundaries(self):
        for flags in ("-v ./a:/w -v ./a:/w", "-v -v ./z:/w", "-v", "-v ./b:/b -- -v ./c:/c",
                      "-v./a:/w --volume=./b:/b", "--volume ./a:/a -v ./b:/b"):
            box = shellscan.parse("docker run " + flags, "/w/project", False)[0]
            expected = cmdrules._option_values(box.args, "v", ("--volume",))
            with self.subTest(flags=flags), mock.patch.object(cmdrules, "_mounted", return_value="yes") as check:
                self.assertEqual(cmdrules._outside(box), "yes")
                self.assertEqual(check.call_args_list, [mock.call(w, box.shell_cwd) for w in expected])

    def test_powershell_empty_blocks_keep_values_steps_and_comments(self):
        for body in ("; <# label #> ;", "echo $n; # comment\n", "ri -r ./work/$n", "foreach ($m in 1,2) { echo $m }"):
            text = f"foreach ($n in 1,2,3) {{ {body} }}; echo done"

            def run(readonly, text=text):
                around = shellscan._Around(host=True, readonly=readonly)
                shell = shellscan._PowerShell("C:/work", shellscan._windows_env(), True, [], [9000], around=around)
                shell.start(text)
                return shell.i, shell.budget, shell.cwd, segments(shell.out)

            with self.subTest(body=body):
                self.assertEqual(run(True), run(False))

    def compare(self, text, windows=False, limit=20):
        def parse(readonly):
            budget = Costs(limit)
            around = shellscan._Around(windows=windows, host=windows, budget=budget)
            parts = shellscan.parse(text, "/w/project", _around=around, _readonly=readonly)
            return segments(parts), budget, budget.charges

        expected = parse(False)
        self.assertTrue(expected[0])
        self.assertEqual(parse(True), expected)
        return expected

    def test_pipelines_preserve_the_last_operator_and_output(self):
        for count in (15, 16, 17, 32, 63):
            for name, tail in (("ls", "| cat"), ("head", " tail"), ("sort", "| pwd")):
                with self.subTest(name=name, count=count):
                    self.compare("ls | " + (name + " | ") * count + name + " |" + tail)
            for end in ("& echo done", "> note", " echo last"):
                self.compare("pwd &" * count + end)

    def test_plain_and_mixed_arrays_keep_all_words_in_order(self):
        for end in ("", "a", "'a b'", '"$PWD"', "literal=val", "ab" * 15):
            for quote in ('"prefix/@.txt"', '@'):
                source = "X=(" + "项目\tnote\n" * 37 + end + "); echo " + quote.replace("@", "$" + "{X[@]}")
                with self.subTest(tail=end, quoted=quote):
                    parts, _, costs = self.compare(source)
                    self.assertGreaterEqual(len(costs), 74)
                    self.assertEqual(parts[0][0], "")

    def test_wrapper_assignments_and_exported_names(self):
        prefix = "echo text | " + "env NAME=甲 sudo OTHER=note doas X= " * 19
        for end in ("pwd", "env", "echo", "env X=two echo", "sh"):
            self.compare(prefix + end)
            self.compare(prefix + end, windows=True)

    def test_each_native_line_spends_steps_before_following_statements(self):
        def state(line, limit, readonly):
            around = shellscan._Around(host=True, readonly=readonly)
            shell = shellscan._Cmd("C:/work", shellscan._windows_env(), True, [], [limit], around=around)
            shell.start(line)
            return shell.budget, shell.cwd, segments(shell.out)

        for line in ("dir | " * 64 + "type file", "ls\n" * 144 + "pwd", "pwd&" * 72 + "bash -c pwd",
                     "dir | " * 45 + "cd next", "dir | " * 64 + "type file > note"):
            for limit in (0, 1, 15, len(line) - 1, len(line), len(line) + 1, 4096):
                with self.subTest(length=len(line), budget=limit):
                    self.assertEqual(state(line, limit, True), state(line, limit, False))

    def test_outer_cmd_wrapper_preserves_arguments_and_budget(self):
        def trace(text, limit, readonly):
            around = shellscan._Around(host=True, readonly=readonly)
            cmd = shellscan._Cmd("C:/work", shellscan._windows_env(), True, [], [limit], around=around)
            with mock.patch.object(cmd, "posix", wraps=cmd.posix) as handoff:
                try:
                    cmd.run(text)
                    exhausted = False
                except OverflowError:
                    exhausted = True
                return handoff.call_args_list, list(cmd.budget), exhausted, cmd.cwd, segments(cmd.out)

        for prefix, tail in (("env " * 64, "-S 'echo   hello world'"), ("\tEnV ", "-S 'unfinished"),
                             ("env ", "echo 'a' & cd next"), ("env ", "echo 'file' > out"),
                             ("env ", "echo '%CD%'"), ("sudo ", "env echo 'word'")):
            text = prefix + "note " * 52 + tail
            cost = len(text) + 1
            for limit in (0, cost - 1, cost, cost + 1, 4096):
                with self.subTest(prefix=prefix, tail=tail, budget=limit):
                    self.assertEqual(trace(text, limit, True), trace(text, limit, False))

    def test_nested_groups_return_to_the_outer_word(self):
        for op, close in (("(", ")"), ("{", "}")):
            plain = ("part " + op) * 80 + "body"
            for body in (plain + close * 80, plain + (close + "word") * 80, plain + "'" + close + "'" + close * 80,
                         plain + "\\" + close + close * 80, "word" * 80):
                with self.subTest(length=len(body), close=close):
                    self.assertEqual(shellsyntax._balanced(body + close + "tail", 0, close), len(body))
            self.assertEqual(shellsyntax._balanced(plain, 0, close), len(plain))
        doc = "word " * 72 + "<<EOF\n)\nEOF\n"
        self.assertEqual(shellsyntax._balanced(doc + ")end", 0, ")", docs=True), len(doc))

    def test_environment_change_during_parse_prevents_reuse(self):
        original = shellscan.parse
        seen = []

        def change(*args, **kwargs):
            result = original(*args, **kwargs)
            seen.append(result[0].args[0].text)
            os.environ["OWL_BATCH_NAME"] = "now"
            return result

        with mock.patch.dict(os.environ, OWL_BATCH_NAME="before"):
            check = fsafety.CommandCheck("echo $OWL_BATCH_NAME", "/w/project", False)
            with mock.patch.object(shellscan, "parse", change):
                check.is_catastrophic()
                check.plan_confirm_kind()
                check.plan_confirm_kind()
            self.assertEqual(seen, ["before", "now"])

    def test_windows_paths_follow_environment_replacement(self):
        class Folder(str):
            __hash__ = None

        with mock.patch.dict(os.environ, APPDATA=Folder("D:/测试/设置"), PROGRAMDATA=Folder("D:/测试/公共")):
            self.assertTrue(cmdrules._is_home_folder("D:/测试/设置"))
            self.assertTrue(cmdrules.is_critical_dir("D:/测试/公共"))
        for replacement in ({}, {"APPDATA": Folder("D:/测试/设置"), "PROGRAMDATA": Folder("D:/测试/公共")}):
            with mock.patch.object(os, "environ", dict(replacement)):
                self.assertEqual(cmdrules._is_home_folder("D:/测试/设置"), bool(replacement))
                self.assertEqual(cmdrules.is_critical_dir("D:/测试/公共"), bool(replacement))

    def test_assignments_do_not_remove_permission_or_redirection_checks(self):
        prefix = "".join(f"NAME{i}=ready; " for i in range(60))
        self.assertEqual(cmdrules.confirm_kind(prefix, "/w/project", windows=False), "")
        self.assertEqual(cmdrules.confirm_kind(prefix + "sudo", "/w/project", windows=False), cmdrules.KIND_ADMIN)
        check = mock.Mock(return_value=True)
        reason = cmdrules.confirm_kind(prefix + "RESULT=ok > report", "/w/project", writes_system=check, windows=False)
        self.assertEqual(reason, cmdrules.KIND_SYSTEM)
        check.assert_called_once_with("/w/project/report")

    def test_repeated_fields_preserve_charges_and_whole_paths(self):
        value = "left middle right " * 12
        text = "FILES='" + value + "'; " + "cat $FILES; " * 32 + "echo end"
        for windows in (False, True):
            for limit in (len(value) - 1, len(value), 3 * len(value), 12000):
                with self.subTest(windows=windows, limit=limit):
                    _, _, charges = self.compare(text, windows, limit)
                    self.assertEqual(charges.count(len(value)), 32)

    def test_changed_scalar_and_shell_arguments_are_rescanned(self):
        for value in ("", "two words", "abc* def", "sh", "a/b", "a " * 200):
            text = "X='first'; " + "echo $X; " * 16 + "X='" + value + "'; " + "echo $X; " * 18
            for mode in (False, True):
                with self.subTest(value=value[:12], windows=mode):
                    self.compare(text + 'echo "$X"; echo end', mode, 12000)
        self.compare("X=first; " + "ls $X; " * 40 + "X=second; cat $X; echo end")

    def test_late_change_to_repeated_path_still_blocks(self):
        text = "ITEM=note; " + "rm -rf $ITEM; " * 40
        parts = shellscan.parse(text, "/w/project", False, _readonly=True)
        with mock.patch.object(cmdrules, "is_critical_dir", side_effect=[False] * 39 + [True]) as check:
            self.assertTrue(cmdrules._wipes_segments(parts, None))
        self.assertEqual(check.call_args_list, [mock.call("/w/project/note")] * 40)

    def test_reused_words_do_not_hide_later_redirections(self):
        for name in ("reads", "writes"):
            first, second = shellscan.parse("echo a; echo a", "/w/project", False)
            second.words = first.words
            self.assertTrue(fsafety._can_reuse_words([first, second]))
            group = shellscan.Names([], 0, "/w/project")
            getattr(second, name).append(shellscan.Word("target", listed=group))
            self.assertFalse(fsafety._can_reuse_words([first, second]))

    def test_export_names_are_looked_up_each_time(self):
        key = "OWL_TEST_EXPORT_LOOKUP"
        with mock.patch.dict(os.environ, {key: ""}):
            self.assertTrue(shellscan._environment_has(key))
            del os.environ[key]
            self.assertFalse(shellscan._environment_has(key))
            with mock.patch.object(os, "environ", {key: "present"}):
                self.assertTrue(shellscan._environment_has(key))
                os.environ.clear()
                self.assertFalse(shellscan._environment_has(key))

    def test_powershell_lists_still_copy_and_limit_values(self):
        for count in (0, 1, 199, 200, 201, 400):
            values = [str(i) for i in range(count)]
            result = shellscan._items(values, True)
            self.assertTrue(result.part)
            self.assertEqual(result, values[:200] + ([shellscan._HOLE] if count > 200 else []))
            values.append("later")
            self.assertNotIn("later", result)


    def test_cmd_nested_lists_preserve_steps_and_shadowing(self):
        def state(text, limit, readonly):
            around = shellscan._Around(host=True, readonly=readonly)
            shell = shellscan._Cmd("C:/work", shellscan._windows_env(), True, [], [limit], around=around)
            shell.start(text)
            return shell.budget, shell.cwd, segments(shell.out)

        for count in (27, 28, 45):
            for tail in ("rd /s /q %i", "for %j in (one two) do rd /s /q %j"):
                text = "for %i in (a b) do " * count + tail
                for limit in (81, len(text) + 1999, len(text) + 2000, 7000):
                    with self.subTest(count=count, tail=tail, limit=limit):
                        self.assertEqual(state(text, limit, True), state(text, limit, False))

    def test_cmd_repeated_values_still_observe_directory_and_variable_changes(self):
        def targets(body):
            around = shellscan._Around(host=True, readonly=True)
            env = shellscan._windows_env()
            env["OWL_CMD_CHANGE"] = "first"
            shell = shellscan._Cmd("C:/work", env, True, [], [7000], around=around)
            shell.start("for %i in (a b a) do " + body)
            return [part.words[-1].text for part in shell.out]

        self.assertEqual(targets("rd /s /q %i & cd %i"), ["C:/work/a", "C:/work/a/b", "C:/work/a/b/a"])
        self.assertEqual(targets("rd /s /q %OWL_CMD_CHANGE% & set OWL_CMD_CHANGE=%i"),
                         ["C:/work/first", "C:/work/a", "C:/work/b"])

    def test_last_target_follows_updated_app_and_system_directories(self):
        text = "rm -rf tmp"
        cwd = "D:/work/repo"
        path = cwd + "/tmp"
        parts = shellscan.parse(text, cwd, False, _readonly=True) * 36
        for key, name in (("APPDATA", "_is_home_folder"), ("LOCALAPPDATA", "_is_home_folder"),
                          ("PROGRAMDATA", "is_critical_dir"), ("WINDIR", "is_critical_dir")):
            seen = []
            original = getattr(cmdrules, name)

            def changed(target):
                seen.append(target)
                if len(seen) == 36:
                    os.environ[key] = target
                return original(target)

            with self.subTest(key=key), mock.patch.dict(os.environ, {key: "D:/other"}), \
                    mock.patch.object(cmdrules, name, changed):
                if name == "_is_home_folder":
                    reason = cmdrules._confirm_kind(text, lambda: parts, None, None, None, None)
                    self.assertEqual(reason, cmdrules.KIND_HOME)
                else:
                    self.assertTrue(cmdrules._wipes_segments(parts, None))
                self.assertEqual(seen, [path] * 36)
                os.environ[key] = ""
                self.assertFalse(original(path))

    def test_repeat_rechecks_readonly_before_editing_startup_or_flow(self):
        text = "rm -rf tmp"
        cwd = "D:/work/repo"
        parts = shellscan.parse(text, cwd, False, _readonly=True) * 4
        def matches(path):
            return path == cwd

        for startup, flow, expected in ((matches, None, cmdrules.KIND_SYSTEM),
                                        (None, matches, cmdrules.KIND_FLOW)):
            with self.subTest(kind=expected):
                readonly = mock.Mock(side_effect=[True, True, True, False])
                reason = cmdrules._confirm_kind(text, lambda: parts, None, startup, readonly, flow)
                self.assertEqual(expected, reason)
                self.assertEqual(readonly.call_args_list, [mock.call(text)] * 4)

    def test_repeated_word_uses_current_directory(self):
        one, = shellscan.parse("rm -rf tmp", "D:/work/before", False, _readonly=True)
        two, = shellscan.parse("rm -rf tmp", "D:/work/after", False, _readonly=True)
        two.words[-1] = one.words[-1]
        with mock.patch.object(cmdrules, "is_critical_dir", side_effect=[False, True]) as check:
            self.assertTrue(cmdrules._wipes_segments([one, two], None))
        self.assertEqual(check.call_args_list, [mock.call("D:/work/before/tmp"), mock.call("D:/work/after/tmp")])


class TestParserReuse(unittest.TestCase):
    def compare(self, text, windows, limit=12000):
        def parse(readonly):
            budget = [limit, 12000]
            around = shellscan._Around(windows=windows, host=windows, budget=budget)
            parts = shellscan.parse(text, "D:/work" if windows else "/w/work", _around=around, _readonly=readonly)
            return segments(parts), budget

        expected = parse(False)
        self.assertTrue(expected[0])
        self.assertEqual(parse(True), expected)
        return expected

    def test_each_function_call_spends_its_budget(self):
        text = "f() { " + "ls; " * 20 + "}; " + "f; " * 160 + "pwd"
        for windows in (False, True):
            for limit in (0, 1, 80, 81, 82, 12000):
                with self.subTest(windows=windows, limit=limit):
                    parts, budget = self.compare(text, windows, limit)
                    self.assertLessEqual(budget[0], 0)
                    self.assertEqual(sum(part[0] == "f" for part in parts), 160)

    def test_function_context_keeps_reads_loops_and_redefinitions(self):
        for tail in ("read A; f; echo \"$A\"", "for A in a b; do f; echo \"$A\"; done",
                     "f; f() { echo \"$A\"; }; f", "g() { echo \"$A\"; }; f; g",
                     "A=two; f; cd sub; f; echo \"$A\"", "f | echo done"):
            with self.subTest(tail=tail):
                self.compare("A=one; f() { ls; }; " + tail, False)

    def test_windows_sets_apply_every_expansion(self):
        # 同一行反复覆盖同一个变量，后面的展开必须读到前一段留下的值。
        for count in (21, 60):
            text = "set A=ab& " + "SeT A=%A%%A%& " * count + 'bash -c \'echo "$A"\''
            calls = []
            percent = shellscan._Parser.percent

            def observe(parser, raw):
                result = percent(parser, raw)
                calls.append(result)
                return result

            with self.subTest(count=count), mock.patch.object(shellscan._Parser, "percent", observe):
                self.compare(text, True)
                half = len(calls) // 2
                self.assertGreaterEqual(half, count + 1)
                self.assertEqual(calls[:half], calls[half:])
                self.assertEqual(calls[:3], ["A=ab", "A=abab", "A=abababab"])

    def test_windows_sets_stop_before_shell_syntax(self):
        prefix = "set A=x&\t" + "set B=%A%& " * 28
        for tail in ('set "B=two words"& echo %B%', "set B=a&& echo next", "set B=x&>out",
                     "set B=x^& echo next", "set B=~/notes& echo %B%", "set B=$HOME& echo %B%",
                     "set B=one& cd /d D:/docs& echo %CD%", "set B=& echo %B%", "echo ok | more"):
            with self.subTest(tail=tail):
                self.compare(prefix + tail, True)

    def test_windows_sets_read_the_current_environment(self):
        key = "OWLAGENT_PARSER_SAMPLE"
        text = ("set A=%" + key + "%& ") * 14 + "echo %A%"
        for value in ("first", "second"):
            with self.subTest(value=value), mock.patch.dict(os.environ, {key: value}):
                around = shellscan._Around(windows=True, host=True)
                parser = shellscan._Parser(text, "D:/work", around, True)
                parser.run()
                self.assertEqual(parser.assigned["A"], value)
                self.assertTrue(parser.assigned["export A"])


class TestRepeatedInputs(unittest.TestCase):
    def test_quoted_variables_recheck_value_and_splice_budget(self):
        def result(text, win, limit, readonly):
            cost = Costs(limit)
            around = shellscan._Around(windows=win, host=win, budget=cost)
            parts = shellscan.parse(text, "D:/work" if win else "/work", _around=around, _readonly=readonly)
            return segments(parts), list(cost), cost.charges

        for win in (False, True):
            for body in ('echo "out$i";', 'echo "$i"; echo "$i/s";', 'echo "$i"; echo $i;'):
                for names, limit in (("a a a b b sh", 12000), (("x" * 25 + " ") * 5, 75)):
                    text = "for i in " + names + "; do " + body + " done"
                    with self.subTest(win=win, body=body, limit=limit):
                        expected = result(text, win, limit, False)
                        self.assertTrue(expected[2])
                        self.assertEqual(result(text, win, limit, True), expected)

    def test_adjacent_redirects_keep_last_target_and_command(self):
        for win in (False, True):
            for marker in ("> ", "<\t"):
                for tail in ('"a b"', '2>out', '<in | cat', '>>out', '$(echo a)', '; echo b'):
                    text = "echo start 2" + marker * 23 + tail
                    with self.subTest(win=win, marker=marker, tail=tail):
                        full = shellscan.parse(text, "/work", win)
                        compact = shellscan.parse(text, "/work", win, _readonly=True)
                        self.assertEqual(segments(compact), segments(full))

    def test_redirect_only_cmd_preserves_each_step(self):
        def trace(text, limit, readonly):
            around = shellscan._Around(host=True, readonly=readonly)
            cmd = shellscan._Cmd("D:/work", shellscan._windows_env(), True, [], [limit], around=around)
            with mock.patch.object(cmd, "spend", wraps=cmd.spend) as spend:
                cmd.start(text)
                return spend.call_args_list, list(cmd.budget), segments(cmd.out)

        for text in ("> " * 128, "<>\t><   " * 64, "> " * 128 + "dest"):
            for limit in (0, 1, 127, 128, 129):
                with self.subTest(text=text[:4], limit=limit):
                    self.assertEqual(trace(text, limit, True), trace(text, limit, False))


if __name__ == "__main__":
    unittest.main()
