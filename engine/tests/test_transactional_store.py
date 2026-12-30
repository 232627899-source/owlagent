# -*- coding: utf-8 -*-
"""RWR-D17 · 事务存储与旧数据导入合同测试：多文件原子事务·失败回滚·旧数据导入不覆盖较新。"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.runtime.transactional_store import TransactionalStore, DataMigrator  # noqa: E402


def tmp_dir():
    return tempfile.mkdtemp(prefix="oa_d17_")


class TestTransaction(unittest.TestCase):
    def test_commit_all_operations(self):
        """正常提交：两个写+一个删，全部原子落盘。"""
        d = tmp_dir()
        try:
            # 准备初始数据
            store = TransactionalStore(d)
            store.begin().commit()  # 空事务（建目录）
            (Path(d) / "old.json").write_text(json.dumps({"x": 1}), encoding="utf-8")

            txn = store.begin()
            txn.write("a.json", {"name": "A"})
            txn.write("b.json", {"name": "B"})
            txn.delete("old.json")
            txn.commit()

            self.assertTrue(txn.committed)
            self.assertEqual(store.read("a.json")["name"], "A")
            self.assertEqual(store.read("b.json")["name"], "B")
            self.assertIsNone(store.read("old.json"))  # 已删
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)

    def test_rollback_restores_original(self):
        """失败回滚：写了一半崩了 → 目录恢复到事务起点。"""
        d = tmp_dir()
        try:
            store = TransactionalStore(d)
            store.begin().commit()
            (Path(d) / "existing.json").write_text(json.dumps({"v": "原始值"}), encoding="utf-8")

            txn = store.begin()
            txn.write("new.json", {"v": "新写入"})
            txn.delete("existing.json")
            txn.rollback()

            # 回滚后：existing 恢复、new 不存在
            self.assertEqual(store.read("existing.json")["v"], "原始值")
            self.assertIsNone(store.read("new.json"))
            self.assertFalse(txn.committed)
            self.assertTrue(txn.rolled_back)
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)

    def test_double_commit_rejected(self):
        d = tmp_dir()
        try:
            store = TransactionalStore(d)
            txn = store.begin()
            txn.write("x.json", {})
            txn.commit()
            with self.assertRaises(RuntimeError):
                txn.commit()
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)

    def test_commit_after_rollback_rejected(self):
        d = tmp_dir()
        try:
            store = TransactionalStore(d)
            txn = store.begin()
            txn.rollback()
            with self.assertRaises(RuntimeError):
                txn.commit()
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)


class TestDataMigrator(unittest.TestCase):
    def test_import_new_items(self):
        """全新导入：旧数据全进新存储。"""
        d = tmp_dir()
        try:
            store = TransactionalStore(d)
            mig = DataMigrator(store)
            legacy = [{"id": "a", "v": 1}, {"id": "b", "v": 2}, {"id": "c", "v": 3}]
            r = mig.import_legacy(legacy, "data.json")
            self.assertEqual(r["imported"], 3)
            self.assertEqual(r["skipped"], 0)
            self.assertEqual(len(store.read("data.json")), 3)
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)

    def test_skip_existing_keys(self):
        """已在目标里的按 key 判重→跳过不覆盖（绝不覆盖较新数据）。"""
        d = tmp_dir()
        try:
            store = TransactionalStore(d)
            # 预置已有数据
            txn = store.begin()
            txn.write("data.json", [{"id": "a", "v": "新版本"}, {"id": "b", "v": "新版本"}])
            txn.commit()

            mig = DataMigrator(store)
            legacy = [
                {"id": "a", "v": "旧版本"},  # 已有 → 跳过
                {"id": "b", "v": "旧版本"},  # 已有 → 跳过
                {"id": "c", "v": "全新"},     # 没有 → 导入
            ]
            r = mig.import_legacy(legacy, "data.json")
            self.assertEqual(r["imported"], 1)
            self.assertEqual(r["skipped"], 2)
            data = store.read("data.json")
            a = next(x for x in data if x["id"] == "a")
            self.assertEqual(a["v"], "新版本", "已有数据不被覆盖")
            self.assertEqual(len(data), 3)
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)

    def test_invalid_items_reported_not_crash(self):
        """非对象/缺 key 的条目跳过并报错——不连累整批。"""
        d = tmp_dir()
        try:
            store = TransactionalStore(d)
            mig = DataMigrator(store)
            legacy = [{"id": "ok", "v": 1}, "not_a_dict", {"v": "no_id"}]
            r = mig.import_legacy(legacy, "data.json")
            self.assertEqual(r["imported"], 1)
            self.assertEqual(len(r["errors"]), 2)
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)

    def test_empty_import(self):
        d = tmp_dir()
        try:
            store = TransactionalStore(d)
            mig = DataMigrator(store)
            r = mig.import_legacy([], "data.json")
            self.assertEqual(r["imported"], 0)
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)

    def test_non_list_rejected(self):
        d = tmp_dir()
        try:
            store = TransactionalStore(d)
            mig = DataMigrator(store)
            r = mig.import_legacy({"not": "a list"}, "data.json")
            self.assertEqual(r["imported"], 0)
            self.assertTrue(r["errors"])
        finally:
            import shutil; shutil.rmtree(d, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
