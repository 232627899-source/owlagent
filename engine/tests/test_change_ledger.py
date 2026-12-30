import unittest
from unittest.mock import patch
from owlagent_engine import tools


class ChangeLedger(unittest.TestCase):
    def test_first_order_last_op_on_repeat(self):
        with patch.object(tools, "_FILES_CHANGED_TURN", []):
            tools.record_changed_file("A.txt", "write", 1)
            tools.record_changed_file("a.txt", "write")
            tools.record_changed_file("A.txt", "edit", 3)
            tools.record_changed_file("a.txt", "copy", 4)
            self.assertEqual(tools._FILES_CHANGED_TURN, [
                {"path": "A.txt", "op": "edit", "at": 1},
                {"path": "a.txt", "op": "copy", "at": 4},
            ])
