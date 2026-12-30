# -*- coding: utf-8 -*-
"""RWR-R14 · 统一运行目录合同测试：唯一 ID·父子谱系·取消传播·类型校验·谱系查询。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.runtime.run_directory import RunDirectory, RunRecord  # noqa: E402


class TestRunDirectory(unittest.TestCase):
    def setUp(self):
        self.dir = RunDirectory()

    def test_unique_ids(self):
        """每个 Run 的 runId 全局唯一且不可猜测（非下标/时间戳）。"""
        ids = set()
        for _ in range(100):
            r = self.dir.register("chat")
            self.assertNotIn(r.run_id, ids, "runId 绝不重复")
            ids.add(r.run_id)
        self.assertEqual(len(ids), 100)
        # 不可猜测：前缀 run_ + 16 位十六进制
        for rid in ids:
            self.assertRegex(rid, r"^run_[0-9a-f]{16}$")

    def test_all_kinds_registerable(self):
        """七种运行类型都能登记。"""
        for kind in ["chat", "scheduled", "channel", "kb-compile", "materials", "coding", "delegate"]:
            r = self.dir.register(kind)
            self.assertEqual(r.kind, kind)

    def test_unknown_kind_rejected(self):
        with self.assertRaises(ValueError):
            self.dir.register("unknown_kind")

    def test_parent_child_and_root(self):
        """父子谱系：父 → 子 → 孙，root 都是同一个（最顶层）。"""
        parent = self.dir.register("chat", subject="alice")
        child = self.dir.register("delegate", parent_run_id=parent.run_id, subject="子任务A")
        grandchild = self.dir.register("delegate", parent_run_id=child.run_id, subject="孙任务")

        self.assertIsNone(parent.parent_run_id)
        self.assertEqual(child.parent_run_id, parent.run_id)
        self.assertEqual(grandchild.parent_run_id, child.run_id)

        # root 继承：三个的 root 都是 parent
        self.assertEqual(parent.root_run_id, parent.run_id, "无父 → 自己是 root")
        self.assertEqual(child.root_run_id, parent.run_id)
        self.assertEqual(grandchild.root_run_id, parent.run_id)

    def test_lineage(self):
        """谱系查询：从 root 到当前的完整链。"""
        root = self.dir.register("chat")
        mid = self.dir.register("delegate", parent_run_id=root.run_id)
        leaf = self.dir.register("coding", parent_run_id=mid.run_id)

        chain = self.dir.lineage(leaf.run_id)
        self.assertEqual(len(chain), 3)
        self.assertEqual(chain[0].run_id, root.run_id, "链头=root")
        self.assertEqual(chain[1].run_id, mid.run_id)
        self.assertEqual(chain[2].run_id, leaf.run_id, "链尾=自己")

        # root 自己的谱系只有自己
        self.assertEqual(len(self.dir.lineage(root.run_id)), 1)

    def test_cancel_propagation(self):
        """取消父 Run → 全部子/孙递归取消。"""
        parent = self.dir.register("chat")
        c1 = self.dir.register("delegate", parent_run_id=parent.run_id)
        c2 = self.dir.register("delegate", parent_run_id=parent.run_id)
        gc = self.dir.register("coding", parent_run_id=c1.run_id)

        n = self.dir.cancel_root(parent.run_id)
        self.assertEqual(n, 4, "取消影响 4 个（父+两子+一孙）")
        for rec in [parent, c1, c2, gc]:
            self.assertEqual(rec.status, "cancelled")

    def test_cancel_does_not_affect_other_trees(self):
        """取消一棵树不影响另一棵。"""
        tree_a = self.dir.register("chat", subject="user_a")
        tree_b = self.dir.register("chat", subject="user_b")
        self.dir.cancel_root(tree_a.run_id)
        self.assertEqual(tree_a.status, "cancelled")
        self.assertEqual(tree_b.status, "created", "另一棵树不受影响")

    def test_new_child_of_cancelled_root_auto_cancelled(self):
        """取消后再派生的子 Run 也自动取消（传播检查在 register 时做）。"""
        parent = self.dir.register("chat")
        self.dir.cancel_root(parent.run_id)
        late_child = self.dir.register("delegate", parent_run_id=parent.run_id)
        self.assertEqual(late_child.status, "cancelled", "取消后新子也标取消")

    def test_done_not_overwritten_by_cancel(self):
        """已完成的 Run 不被取消覆盖（终局不可变）。"""
        r = self.dir.register("chat")
        self.dir.mark_status(r.run_id, "done")
        self.dir.cancel_root(r.run_id)
        self.assertEqual(r.status, "done", "终局 done 不被覆盖为 cancelled")

    def test_descendants_recursive(self):
        """全部后代（递归）。"""
        root = self.dir.register("chat")
        c1 = self.dir.register("delegate", parent_run_id=root.run_id)
        c2 = self.dir.register("delegate", parent_run_id=root.run_id)
        gc = self.dir.register("coding", parent_run_id=c1.run_id)

        desc = self.dir.descendants(root.run_id)
        self.assertEqual(len(desc), 3, "root 有 3 个后代（两子+一孙）")
        desc_ids = {d.run_id for d in desc}
        self.assertEqual(desc_ids, {c1.run_id, c2.run_id, gc.run_id})

    def test_list_by_kind(self):
        self.dir.register("chat", subject="a")
        self.dir.register("chat", subject="b")
        self.dir.register("scheduled")
        chats = self.dir.list_by_kind("chat")
        self.assertEqual(len(chats), 2)
        scheduled = self.dir.list_by_kind("scheduled")
        self.assertEqual(len(scheduled), 1)


if __name__ == "__main__":
    unittest.main()
