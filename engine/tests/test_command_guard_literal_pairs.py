"""Compare the batched and ordinary parser. Inputs are text only."""
import unittest
from unittest import mock

from owlagent_engine import cmdrules, shellscan
from tests.test_command_guard_batches import Costs, segments


def inspect_fields(text, win, directory, size, readonly):
    budget = Costs(size)
    around = shellscan._Around(windows=win, host=win, budget=budget)
    parts = shellscan.parse(text, directory, _around=around, _readonly=readonly)
    return segments(parts), list(budget), budget.charges


class TestLiteralPairs(unittest.TestCase):
    def test_repeated_fields_keep_per_word_cost(self):
        for win in (False, True):
            for count in (15, 16, 17, 32):
                for size in (0, 20, 12000):
                    text = "echo " + "argument\t$PWD/sample " * count + "next $PWD/last"
                    with self.subTest(win=win, count=count, size=size):
                        wanted = inspect_fields(text, win, "/w/project", size, False)
                        actual = inspect_fields(text, win, "/w/project", size, True)
                        self.assertEqual(wanted, actual)
                        self.assertEqual(actual[2], [10] * (count + 1))

    def test_changed_suffix_and_final_field_stop_the_run(self):
        for win in (False, True):
            for length in (19, 20, 21, 40):
                cwd = "/" + "p" * (length - 1)
                for tail in ("item $PWD/path2", "item $PWD/path\tlast", "item $PWD/path", "other $PWD/end", "item $PWD/pathX"):
                    text = "echo " + "item $PWD/path " * 24 + tail
                    with self.subTest(win=win, length=length, tail=tail):
                        args = (text, win, cwd, length * 7)
                        self.assertEqual(inspect_fields(*args, True), inspect_fields(*args, False))

    def test_mount_checks_observe_late_changes_after_repeated_pairs(self):
        count = 40
        text = "docker run " + "-v $PWD:/work " * count + "image sh -c 'echo ok'"
        box = shellscan.parse(text, "/w/project", False, _readonly=True)[0]
        with mock.patch.object(cmdrules, "is_critical_dir", side_effect=[False] * (count - 1) + [True]) as critical:
            self.assertEqual(cmdrules._one_command(cmdrules._outside)(box), "")
            self.assertEqual(critical.call_args_list, [mock.call("/w/project")] * count)

