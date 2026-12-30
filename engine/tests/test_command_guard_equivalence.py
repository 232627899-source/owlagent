# -*- coding: utf-8 -*-
"""长输入和重复解析应保留同一判定、词序、目录和展开预算。样本只作为文本检查。"""
import os
import re
import unittest
from unittest import mock

from owlagent_engine import fsafety, shellscan


WS = "/w/proj"


class ExpansionBudget(list):
    """观察原有两项预算。即使展开值为空，也要记录这一轮。"""

    def __init__(self):
        super().__init__([12000, 28])
        self.sizes = []

    def __setitem__(self, key, value):
        if key == 1:
            self.sizes.append(self[key] - value)
        super().__setitem__(key, value)


class TestCommandGuardEquivalence(unittest.TestCase):
    def test_rule_indexes_cannot_be_changed_between_checks(self):
        for index in (fsafety._REQUIRED, fsafety._BRANCHES):
            self.assertTrue(index)
            key = next(iter(index))
            with self.assertRaises(TypeError):
                index[key] = index[key]
        for names, _, branches in fsafety._BRANCHES.values():
            self.assertIsInstance(names, tuple)
            self.assertIsInstance(branches, tuple)
            self.assertTrue(all(isinstance(words, tuple) for _, words in branches))

    def test_long_commands_keep_case_sensitive_flags_unicode_and_priority(self):
        samples = [
            ("pwd", "ok", ""),
            ("curl -t file", "ok", ""),
            ("curl -T file", "dangerous", "往外发数据"),
            ("SCP", "dangerous", "往外发数据"),
            ("ſcp", "dangerous", "往外发数据"),
            ("git push", "dangerous", "对外发布"),
            ("gİt push", "dangerous", "对外发布"),
            ("MOUNT", "dangerous", "改系统设置"),
            ("Stop-Service", "dangerous", "改系统设置"),
            ("git push; scp", "dangerous", "往外发数据"),
            ("Clear-Disk", "catastrophic", ""),
            ("Clear-DiſK", "catastrophic", ""),
        ]
        for cmd, expected, kind in samples:
            for windows in (False, True):
                for pad in ("", " " * 320):
                    with self.subTest(cmd=cmd, windows=windows, length=len(pad + cmd)):
                        check = fsafety.CommandCheck(pad + cmd, WS, windows)
                        self.assertEqual(check.classify(), expected)
                        self.assertEqual(check.plan_confirm_kind().partition("（")[0], kind)

    def test_quotes_and_empty_fields_follow_the_current_variable(self):
        line = """echo "$X" $X '$X'; """
        cmd = 'X="alpha beta"; ' + line + "X=; " + line + "X=z; " + line
        budget = ExpansionBudget()
        parts = shellscan.parse(cmd, WS, _around=shellscan._Around(budget=budget))
        args = [seg.args for seg in parts if seg.program == "echo"]
        self.assertEqual([[w.text for w in words] for words in args],
                         [["alpha beta", "alpha", "beta", "$X"], ["", "$X"], ["z", "z", "$X"]])
        self.assertEqual([w.raw for w in args[1]], ['"$X"', "'$X'"])
        self.assertFalse(any(w.opaque for words in args for w in words))
        self.assertEqual(budget.sizes, [10, 10, 0, 0, 1, 1])
        self.assertEqual(budget, [12000, 6])

    def test_each_child_uses_current_export_and_directory_even_for_empty_values(self):
        child = "sh -c 'echo $Y/item'; "
        cmd = "export Y=; " + child * 5 + "cd sub; export Y=z; " + child * 4
        budget = ExpansionBudget()
        parts = shellscan.parse(cmd, WS, _around=shellscan._Around(budget=budget))
        args = [(s.cwd, s.args[0].text) for s in parts if s.program == "echo"]
        self.assertEqual(args, [(WS, "/item")] * 5 + [(WS + "/sub", "z/item")] * 4)
        self.assertEqual(budget.sizes, [0] * 5 + [1] * 4)
        self.assertEqual(budget, [12000, 24])

    def test_repeated_inputs_have_distinct_lists_and_repeat_charges(self):
        line = "while read item; do echo $item; done < <(find . -name demo); "
        budget = ExpansionBudget()
        parts = shellscan.parse(line * 3, WS, _around=shellscan._Around(budget=budget))
        emitted = [s.args[0] for s in parts if s.program == "echo"]
        self.assertEqual([(w.text, w.opaque) for w in emitted], [("$item", True)] * 3)
        self.assertEqual([w.listed.cwd for w in emitted], [WS] * 3)
        self.assertEqual(len({id(w.listed) for w in emitted}), 3)
        self.assertEqual([s.program for s in parts].count("find"), 3)
        self.assertEqual(budget.sizes, [0, 5, 7, 5] * 3)
        self.assertEqual(budget, [12000 - 3 * 80, 28 - 3 * 17])

    def test_same_sudo_prefix_uses_current_values_and_directory(self):
        child = "sudo --preserve-env=QAKEEP sh -c 'echo $QAKEEP/item'; "
        text = "export QAKEEP=a QADROP=x; " + child * 2 + "cd sub; export QAKEEP=b QADROP=y; " + child * 2
        budget = ExpansionBudget()
        with mock.patch.dict(os.environ, {"QAHOST": "outer"}, clear=True):
            parts = shellscan.parse(text, WS, _around=shellscan._Around(budget=budget), _readonly=True)
        pairs = [s.envs for s in parts if s.program == "sh"]
        self.assertEqual(len(pairs), 4)
        self.assertEqual(len({id(way["assigned"]) for pair in pairs for way in pair}), 8)
        for pair, keep, drop in zip(pairs, "aabb", "xxyy"):
            cleared, full = [way["assigned"] for way in pair]
            self.assertEqual((cleared["QAKEEP"], full["QAKEEP"], full["QADROP"]), (keep, keep, drop))
            self.assertNotIn("QADROP", cleared)
            self.assertEqual(cleared["QAHOST"], "")
            self.assertIs(cleared["export QADROP"], False)
        args = [(s.cwd, s.args[0].text) for s in parts if s.program == "echo"]
        self.assertEqual(args, [(WS, "a/item")] * 4 + [(WS + "/sub", "b/item")] * 4)
        self.assertEqual(budget.sizes, [1] * 8)

    def test_opaque_prefix_and_engine_environment_are_rechecked(self):
        with mock.patch.dict(os.environ, {"QAHOST": "outer"}, clear=True):
            parser = shellscan._Parser("", WS, shellscan._Around(assigned={"QADROP": "local", "export QADROP": True}))
            words = [shellscan.Word("sudo"), shellscan.Word("env"), shellscan.Word("arg")]

            def cleared(opaque):
                words[-1].opaque = opaque
                return parser.exported(words)[0]

            first = cleared(False)
            os.environ["QADROP"] = "host"
            second = cleared(True)
            del os.environ["QADROP"]
            third = cleared(False)
        self.assertEqual([w["loaded"] for w in (first, second, third)], [False, True, False])
        self.assertNotIn("QADROP", first["assigned"])
        self.assertEqual(second["assigned"]["QADROP"], "")
        self.assertNotIn("QADROP", third["assigned"])
        self.assertTrue(all(w["assigned"]["QAHOST"] == "" for w in (first, second, third)))

    def test_prefilter_never_excludes_an_optional_digit_or_an_alternative(self):
        samples = (
            (r"\bitem2?\b|\bnext\b", ("item", "item2", "next")),
            (r"\b(?:alpha3?|beta|omega)-log\b", ("alpha-log", "alpha3-log", "beta-log", "omega-log")),
            (r"\bfirst\b|(?:other|third)", ("first", "other", "third")),
        )
        for expr, words in samples:
            pattern = re.compile(expr, re.I)
            prefixes = fsafety._starts(pattern)
            for word in words:
                with self.subTest(expression=expr, word=word):
                    text = " " * 300 + word.upper()
                    self.assertIsNotNone(pattern.search(text))
                    self.assertTrue(not prefixes or any(prefix in text.lower() for prefix in prefixes))
        self.assertFalse(fsafety._starts(re.compile(r"\bfirst\b|(?:other|third)", re.I)))
        self.assertFalse(fsafety._starts(re.compile(r"\bword[abc]|\bother(.)", re.I)))
