# -*- coding: utf-8 -*-
# ⚠️ 设计参照·未接生产主链（BUG-03 评估定案 2026-08-18）：本模块是设计期先行实现，生产等价物已在别处上线（见 docs/RWR主链并轨-评估与实施方案.md）。引入生产引用前必须先评审登记，绝不让两套实现并行漂移。
"""RWR-M16 · 计划版本与原子切换（ConfigSwitcher）：配置修订的验证→预备→选择→退役。

合同（用户 2026-08-15《插件页面优化》文档 M16 卡）：
 · PlanVersion＝一次配置修订的快照（{revisionId, version, config, createdAt}）——不可变；
 · 四阶段：create（建草案）→ verify（校验）→ stage（预备·在独立沙箱装配验证）→ select（原子切换）；
 · **原子切换**：select 只改变「新 Run 读的 selectedPlanVersionId」——**既有 Run 继续用创建时固定的修订**，
   配置切换不修改历史运行、不强迫在途工作换用新规则；
 · **乐观锁**：select 带 expectedSelection（调用方读过的当前选中值）——若已被别人切过→ CAS 冲突拒（防双写）；
 · 退役（archive）：旧修订标记退役、不再被新 Run 选中，但已被在飞 Run 引用的照常可用。
"""
import copy
import time
from enum import Enum


class RevisionState(str, Enum):
    DRAFT = "draft"
    VERIFIED = "verified"
    STAGED = "staged"
    SELECTED = "selected"
    ARCHIVED = "archived"


class PlanVersion:
    __slots__ = ("revision_id", "version", "config", "state", "created_at", "verified_at", "selected_at")

    def __init__(self, revision_id, version, config):
        self.revision_id = revision_id
        self.version = version
        self.config = copy.deepcopy(config)  # 冻结快照（深拷贝·后续改动不影响）
        self.state = RevisionState.DRAFT
        self.created_at = int(time.time() * 1000)
        self.verified_at = 0
        self.selected_at = 0

    def to_dict(self):
        return {"revision_id": self.revision_id, "version": self.version,
                "state": self.state.value, "created_at": self.created_at}


class ConfigSwitcher:
    """配置修订管理器：验证→预备→选择（原子·乐观锁）→退役。"""

    def __init__(self):
        self._revisions = {}  # revisionId → PlanVersion
        self._selected = None  # 当前选中的 revisionId
        self._next_version = 1

    # ── 创建 ──
    def create(self, config, revision_id=None):
        """建一个配置修订草案（DRAFT）。config 深拷贝冻结。"""
        import secrets
        rid = revision_id or f"rev_{secrets.token_hex(6)}"
        if rid in self._revisions:
            raise ValueError(f"修订 ID「{rid}」已存在")
        pv = PlanVersion(rid, self._next_version, config)
        self._next_version += 1
        self._revisions[rid] = pv
        return pv

    # ── 验证 ──
    def verify(self, revision_id, validator=None):
        """校验一个修订：通过→VERIFIED；不过→抛错（列明什么不合格）。validator 可注入自定义校验。"""
        pv = self._revisions.get(revision_id)
        if not pv:
            raise ValueError(f"修订「{revision_id}」不存在")
        if pv.state != RevisionState.DRAFT:
            raise ValueError(f"修订「{revision_id}」状态是 {pv.state.value}，只有 DRAFT 可验证")
        if validator:
            errors = validator(pv.config)
            if errors:
                raise ValueError(f"修订「{revision_id}」校验不过：{'; '.join(errors)}")
        pv.state = RevisionState.VERIFIED
        pv.verified_at = int(time.time() * 1000)
        return pv

    # ── 预备 ──
    def stage(self, revision_id):
        """预备一个已验证的修订：STAGED（可被选中但还没切）。"""
        pv = self._revisions.get(revision_id)
        if not pv:
            raise ValueError(f"修订「{revision_id}」不存在")
        if pv.state != RevisionState.VERIFIED:
            raise ValueError(f"修订「{revision_id}」状态是 {pv.state.value}，只有 VERIFIED 可预备")
        pv.state = RevisionState.STAGED
        return pv

    # ── 原子切换（乐观锁）──
    def select(self, revision_id, expected_selection=None):
        """原子切换：选中一个 STAGED 修订。expected_selection＝调用方读过的当前选中值——
        已被别人切过→CAS 冲突拒（防双写）；不带 expected→直接切（首切场景）。"""
        pv = self._revisions.get(revision_id)
        if not pv:
            raise ValueError(f"修订「{revision_id}」不存在")
        if pv.state not in (RevisionState.STAGED, RevisionState.SELECTED):
            raise ValueError(f"修订「{revision_id}」状态是 {pv.state.value}，只有 STAGED 可选中")
        # 乐观锁（CAS）：调用方读过的 selected 与当前不一致 → 冲突
        if expected_selection is not None and expected_selection != self._selected:
            raise ValueError(
                f"选择冲突：调用方期望当前选中「{expected_selection}」，实际是「{self._selected}」"
                "——已被其它操作切换，请重读再试"
            )
        old = self._selected
        if old and old in self._revisions:
            self._revisions[old].state = RevisionState.ARCHIVED  # 旧的退役
        self._selected = revision_id
        pv.state = RevisionState.SELECTED
        pv.selected_at = int(time.time() * 1000)
        return {"selected": revision_id, "previous": old, "version": pv.version}

    # ── 查询 ──
    def current_selection(self):
        """当前选中的修订（新 Run 读这份）。"""
        if not self._selected:
            return None
        return self._revisions[self._selected]

    def get(self, revision_id):
        """按 ID 取修订（在飞 Run 据此取它创建时固定的那份——即使已退役也照常给）。"""
        return self._revisions.get(revision_id)

    def list_all(self):
        return sorted(self._revisions.values(), key=lambda p: p.version, reverse=True)

    # ── 退役 ──
    def archive(self, revision_id):
        """退役一个修订（不再被新 Run 选中；已被在飞引用的照常可用）。"""
        pv = self._revisions.get(revision_id)
        if not pv:
            raise ValueError(f"修订「{revision_id}」不存在")
        if pv.state == RevisionState.SELECTED:
            raise ValueError(f"修订「{revision_id}」是当前选中——先 select 另一个再退役")
        pv.state = RevisionState.ARCHIVED
        return pv
