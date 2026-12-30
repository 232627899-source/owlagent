# -*- coding: utf-8 -*-
# ⚠️ 设计参照·未接生产主链（BUG-03 评估定案 2026-08-18）：本模块是设计期先行实现，生产等价物已在别处上线（见 docs/RWR主链并轨-评估与实施方案.md）。引入生产引用前必须先评审登记，绝不让两套实现并行漂移。
"""RWR-R14 · 统一运行目录与父子关系（RunDirectory）：
各类后台任务（对话/定时/外部通道/知识库编译/微信资料整理/编程工作台/子代理）建立统一运行身份与谱系。

合同（用户 2026-08-15《插件页面优化》文档 R14 卡）：
 · 每个 Run 全局唯一 runId（不可猜测·非下标/时间戳/进程号）；
 · 五级对象：workId → runId → attemptId → stepId → callId（R07 合同）；
 · 父子谱系：parentRunId / rootRunId——子代理派生的 Run 挂在父 Run 下；
   取消父 Run 传播到全部子 Run（递归）；
 · 运行种类 kind：chat / scheduled / channel / kb-compile / materials / coding / delegate；
 · 谱系可查：lineage(runId) 返回从 root 到当前的完整链；children(runId) 返回直接子 Run。
"""
import time
from collections import defaultdict


def _new_id(prefix="run"):
    """生成不可猜测的全局唯一 ID（前缀＋时间熵＋随机熵——绝不用数组下标/进程号/时间戳单独充当）。"""
    import secrets
    return f"{prefix}_{secrets.token_hex(8)}"


class RunRecord:
    """一次运行的登记记录（不可变字段在创建时冻结）。"""
    __slots__ = ("run_id", "work_id", "kind", "parent_run_id", "root_run_id",
                 "subject", "created_at", "status", "metadata")

    def __init__(self, kind, parent_run_id=None, subject="", work_id=None, metadata=None):
        self.run_id = _new_id("run")
        self.work_id = work_id or _new_id("work")
        self.kind = kind
        self.parent_run_id = parent_run_id
        self.root_run_id = parent_run_id or self.run_id  # 无父 → 自己就是 root
        self.subject = subject
        self.created_at = int(time.time() * 1000)
        self.status = "created"
        self.metadata = metadata or {}

    def to_dict(self):
        return {
            "run_id": self.run_id,
            "work_id": self.work_id,
            "kind": self.kind,
            "parent_run_id": self.parent_run_id,
            "root_run_id": self.root_run_id,
            "subject": self.subject,
            "created_at": self.created_at,
            "status": self.status,
            "metadata": self.metadata,
        }


class RunDirectory:
    """统一运行目录：登记/查询/取消传播。"""

    KINDS = frozenset([
        "chat", "scheduled", "channel", "kb-compile", "materials", "coding", "delegate",
    ])

    def __init__(self):
        self._runs = {}  # runId → RunRecord
        self._children = defaultdict(list)  # parentRunId → [runId]
        self._cancelled_roots = set()  # 已取消的 rootRunId（子 Run 据此判传播）

    def register(self, kind, parent_run_id=None, subject="", work_id=None, metadata=None):
        """登记一个新 Run。kind 必须在 KINDS 里；有 parent 则 root 继承父的 root。"""
        if kind not in self.KINDS:
            raise ValueError(f"未知运行类型「{kind}」（合法：{', '.join(sorted(self.KINDS))}）")
        rec = RunRecord(kind, parent_run_id, subject, work_id, metadata)
        # 有父：root 继承父的 root（不是父的 runId——root 是最顶层那个）
        if parent_run_id and parent_run_id in self._runs:
            rec.root_run_id = self._runs[parent_run_id].root_run_id
        # 父已取消 → 子也标取消（传播）
        if rec.root_run_id in self._cancelled_roots:
            rec.status = "cancelled"
        self._runs[rec.run_id] = rec
        if parent_run_id:
            self._children[parent_run_id].append(rec.run_id)
        return rec

    def get(self, run_id):
        return self._runs.get(run_id)

    def children(self, run_id):
        """直接子 Run（不含孙）。"""
        return [self._runs[rid] for rid in self._children.get(run_id, []) if rid in self._runs]

    def lineage(self, run_id):
        """从 root 到当前的完整链（含自己）。runId 不存在返回空列表。"""
        chain = []
        current = self._runs.get(run_id)
        while current:
            chain.insert(0, current)
            if current.parent_run_id and current.parent_run_id in self._runs:
                current = self._runs[current.parent_run_id]
            else:
                break
        return chain

    def descendants(self, run_id):
        """全部后代（递归）。"""
        out = []
        for child in self.children(run_id):
            out.append(child)
            out.extend(self.descendants(child.run_id))
        return out

    def cancel_root(self, run_id):
        """取消一个 Run 及其全部后代（递归传播）。返回受影响的记录数。"""
        root = self._runs.get(run_id)
        if not root:
            return 0
        affected = [root] + self.descendants(run_id)
        for rec in affected:
            if rec.status not in ("done", "error"):
                rec.status = "cancelled"
        self._cancelled_roots.add(root.root_run_id)
        return len(affected)

    def mark_status(self, run_id, status):
        """更新运行状态（done/error/cancelled/running）。"""
        rec = self._runs.get(run_id)
        if rec:
            rec.status = status

    def list_by_kind(self, kind):
        """按运行类型列（新在前）。"""
        return sorted(
            [r for r in self._runs.values() if r.kind == kind],
            key=lambda r: r.created_at, reverse=True,
        )

    def list_by_subject(self, subject):
        """按主体列。"""
        return [r for r in self._runs.values() if r.subject == subject]

    @property
    def total(self):
        return len(self._runs)
