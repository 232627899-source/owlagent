# -*- coding: utf-8 -*-
# ⚠️ 设计参照·未接生产主链（BUG-03 评估定案 2026-08-18）：本模块是设计期先行实现，生产等价物已在别处上线（见 docs/RWR主链并轨-评估与实施方案.md）。引入生产引用前必须先评审登记，绝不让两套实现并行漂移。
"""RWR-D17 · 事务存储与旧数据导入（TransactionalStore + DataMigrator）：
D05/D06 的存储接口迁入事务边界，不改变调用方语义。

合同（用户 2026-08-15《插件页面优化》文档 D17 卡）：
 · **事务**：多个存储操作（读修订→改→写）打包为一个原子单元——**全部成功或全部回滚**；
   绝不出现「改了一半崩了、另一半还是旧值」的中间态；
 · **旧数据导入**：import_legacy(json_bytes, expected_type) → {imported, skipped, errors}——
   旧格式读入→校验→写入新存储→核对；**不覆盖已有较新数据**（跳过并报告）；
 · **调用方语义不变**：D05 的 RevisionStore / D06 的 AttemptStore 接口不变——本模块在它们之下提供事务包装。
"""
import json
import os
import shutil
import time
from pathlib import Path


class Transaction:
    """一个事务：begin → 多个操作 → commit（全过）| rollback（任一失败回滚到 begin 前状态）。"""

    def __init__(self, store_dir):
        self.store_dir = Path(store_dir)
        self._backup_dir = None
        self._operations = []
        self._committed = False
        self._rolled_back = False

    @property
    def committed(self):
        return self._committed

    @property
    def rolled_back(self):
        return self._rolled_back

    def _begin(self):
        """快照当前目录（事务起点）。"""
        self._backup_dir = self.store_dir.parent / f".txn-backup-{int(time.time()*1000)}"
        if self.store_dir.exists():
            shutil.copytree(self.store_dir, self._backup_dir)

    def write(self, filename, data):
        """在事务内写一个 JSON 文件（暂存·commit 时才落盘）。"""
        self._operations.append(("write", filename, data))

    def delete(self, filename):
        """在事务内删一个文件。"""
        self._operations.append(("delete", filename, None))

    def commit(self):
        """提交：按序执行全部操作。任一失败→自动 rollback。"""
        if self._committed or self._rolled_back:
            raise RuntimeError("事务已结束（commit 或 rollback）")
        try:
            self.store_dir.mkdir(parents=True, exist_ok=True)
            for op, filename, data in self._operations:
                fp = self.store_dir / filename
                if op == "write":
                    tmp = fp.with_suffix(".txn-tmp")
                    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
                    tmp.replace(fp)  # 原子替换
                elif op == "delete":
                    if fp.exists():
                        fp.unlink()
            self._committed = True
            # 成功→清备份
            if self._backup_dir and self._backup_dir.exists():
                shutil.rmtree(self._backup_dir, ignore_errors=True)
            return True
        except Exception:
            self.rollback()
            raise

    def rollback(self):
        """回滚：恢复到事务起点的快照。"""
        if self._committed:
            raise RuntimeError("已 commit 的事务不能 rollback")
        if self._rolled_back:
            return
        if self._backup_dir and self._backup_dir.exists():
            if self.store_dir.exists():
                shutil.rmtree(self.store_dir)
            shutil.copytree(self._backup_dir, self.store_dir)
            shutil.rmtree(self._backup_dir, ignore_errors=True)
        self._rolled_back = True


class TransactionalStore:
    """事务存储：在 D05 RevisionStore 之上提供多文件原子事务。"""

    def __init__(self, store_dir):
        self.store_dir = Path(store_dir)
        self.store_dir.mkdir(parents=True, exist_ok=True)

    def begin(self):
        """开一个事务。"""
        txn = Transaction(self.store_dir)
        txn._begin()
        return txn

    def read(self, filename, fallback=None):
        """读一个 JSON 文件（事务外快读）。"""
        fp = self.store_dir / filename
        try:
            return json.loads(fp.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError):
            return fallback

    def list_files(self):
        """列出存储目录下全部 JSON 文件。"""
        return sorted(f.name for f in self.store_dir.glob("*.json"))


class DataMigrator:
    """旧数据导入：旧 JSON → 校验 → 新存储；不覆盖较新数据。"""

    def __init__(self, store):
        self.store = store

    def import_legacy(self, legacy_data, target_file, merge_key="id"):
        """导入旧数据到新存储。已在目标里的（按 merge_key 判）**跳过不覆盖**。

        返回 {imported: N, skipped: N, errors: [str]}。
        """
        result = {"imported": 0, "skipped": 0, "errors": []}
        if not isinstance(legacy_data, list):
            result["errors"].append(f"旧数据应为列表，实际 {type(legacy_data).__name__}")
            return result

        existing = self.store.read(target_file, [])
        existing_keys = {str(item.get(merge_key, "")) for item in existing if isinstance(item, dict)}

        txn = self.store.begin()
        try:
            new_items = list(existing)
            for i, item in enumerate(legacy_data):
                if not isinstance(item, dict):
                    result["errors"].append(f"[{i}] 非对象，跳过")
                    continue
                key = str(item.get(merge_key, ""))
                if not key:
                    result["errors"].append(f"[{i}] 缺 {merge_key}，跳过")
                    continue
                if key in existing_keys:
                    result["skipped"] += 1
                    continue
                new_items.append(item)
                existing_keys.add(key)
                result["imported"] += 1
            txn.write(target_file, new_items)
            txn.commit()
        except Exception as e:
            txn.rollback()
            result["errors"].append(f"导入失败已回滚：{e}")
            result["imported"] = 0
            result["skipped"] = 0
        return result
