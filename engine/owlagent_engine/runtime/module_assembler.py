# -*- coding: utf-8 -*-
# ⚠️ 设计参照·未接生产主链（BUG-03 评估定案 2026-08-18）：本模块是设计期先行实现，生产等价物已在别处上线（见 docs/RWR主链并轨-评估与实施方案.md）。引入生产引用前必须先评审登记，绝不让两套实现并行漂移。
"""RWR-M15 · 模块目录与装配器（ModuleAssembler）：声明→校验→依赖序启动→就绪→排空→停止·BROKEN 诊断。

合同（用户 2026-08-15《插件页面优化》文档 M15 卡）：
 · ModuleSpec＝模块声明：{id, name, kind, deps[], provides, start(), drain(), stop()}——声明优先于实现；
 · 生命周期：DECLARED → CHECKED（声明校验通过）→ STARTING（依赖全 READY 后启动）→ READY → DRAINING（停止前排空在飞请求）→ STOPPED；
 · 依赖解析：拓扑排序（被依赖者先启动）；**循环依赖拒绝**（DECLARED 都不给过）；
 · 排空：停止前先 drain（等在飞请求完成·有超时），drain 完成→stop→释放资源；
 · BROKEN：启动或停止异常 → 状态标 BROKEN 并保留诊断信息（**绝不伪装为已停止**）；
 · 能力（provides）：模块声明它提供什么能力（如 'chat' / 'image' / 'video'）——装配器据此构建能力目录。
"""
import time
from enum import Enum


class ModuleState(str, Enum):
    DECLARED = "declared"
    CHECKED = "checked"
    STARTING = "starting"
    READY = "ready"
    DRAINING = "draining"
    STOPPED = "stopped"
    BROKEN = "broken"


class ModuleSpec:
    """模块声明（不可变字段在注册时冻结；可变字段仅状态与诊断）。"""
    __slots__ = ("id", "name", "kind", "deps", "provides",
                 "_start", "_drain", "_stop", "state", "diagnostic", "started_at", "stopped_at")

    def __init__(self, id, name="", kind="tool", deps=None, provides=None,
                 start=None, drain=None, stop=None):
        self.id = str(id)
        self.name = name or id
        self.kind = kind  # model / tool / skill / session / sandbox / storage / loop / sched / ui
        self.deps = list(deps or [])
        self.provides = list(provides or [])
        self._start = start
        self._drain = drain
        self._stop = stop
        self.state = ModuleState.DECLARED
        self.diagnostic = ""
        self.started_at = 0
        self.stopped_at = 0

    def to_dict(self):
        return {"id": self.id, "name": self.name, "kind": self.kind,
                "deps": self.deps, "provides": self.provides,
                "state": self.state.value, "diagnostic": self.diagnostic}


class ModuleAssembler:
    """模块装配器：声明校验 → 依赖序启动 → 就绪 → 排空停止 → BROKEN 诊断。"""

    def __init__(self):
        self._modules = {}  # id → ModuleSpec
        self._start_order = []  # 拓扑排序后的启动序

    # ── 注册与校验 ──
    def register(self, spec):
        """登记一个模块声明。ID 重复拒绝。"""
        if spec.id in self._modules:
            raise ValueError(f"模块 ID「{spec.id}」已注册——绝不重复登记")
        self._modules[spec.id] = spec
        return spec

    def validate(self):
        """校验全部声明：依赖存在 + 无循环。通过→全部标 CHECKED；不过→抛错（列明缺什么/循环链）。"""
        # ①依赖存在
        for m in self._modules.values():
            for dep in m.deps:
                if dep not in self._modules:
                    raise ValueError(f"模块「{m.id}」依赖「{dep}」但该模块未注册")
        # ②循环检测（DFS 三色标记）
        WHITE, GRAY, BLACK = 0, 1, 2
        color = {mid: WHITE for mid in self._modules}

        def dfs(mid, path):
            color[mid] = GRAY
            for dep in self._modules[mid].deps:
                if color[dep] == GRAY:
                    cycle = path + [mid, dep]
                    raise ValueError(f"循环依赖：{' → '.join(cycle)}")
                if color[dep] == WHITE:
                    dfs(dep, path + [mid])
            color[mid] = BLACK

        for mid in self._modules:
            if color[mid] == WHITE:
                dfs(mid, [])
        # 全过 → 标 CHECKED + 计算拓扑启动序
        self._start_order = self._topo_sort()
        for m in self._modules.values():
            m.state = ModuleState.CHECKED
        return self._start_order

    def _topo_sort(self):
        """拓扑排序（被依赖者在前·Kahn 算法）。"""
        in_deg = {mid: 0 for mid in self._modules}
        for m in self._modules.values():
            for dep in m.deps:
                in_deg[m.id] += 1
        queue = sorted([mid for mid, d in in_deg.items() if d == 0])
        order = []
        while queue:
            mid = queue.pop(0)
            order.append(mid)
            for m in self._modules.values():
                if mid in m.deps:
                    in_deg[m.id] -= 1
                    if in_deg[m.id] == 0:
                        queue.append(m.id)
                        queue.sort()
        return order

    # ── 启动与停止 ──
    def start_all(self, timeout_ms=30_000):
        """按依赖序启动全部模块：被依赖者先 READY，依赖者后启动。
        启动异常 → 该模块标 BROKEN（诊断保留），依赖它的跳过（不启动）。返回成功启动的模块列表。"""
        if not self._start_order:
            self.validate()
        started = []
        broken = set()   # 启动失败的
        skipped = set()  # 被连坐跳过的（依赖 BROKEN 或被跳过）——它们的依赖者同样跳过
        for mid in self._start_order:
            m = self._modules[mid]
            # 依赖有 BROKEN 或被跳过 → 本模块也跳过（不启动·不标 BROKEN——被连坐）
            if any(dep in broken or dep in skipped for dep in m.deps):
                m.diagnostic = f"依赖模块已 BROKEN/跳过，本模块跳过启动"
                skipped.add(mid)
                continue
            m.state = ModuleState.STARTING
            try:
                if m._start:
                    m._start()
                m.state = ModuleState.READY
                m.started_at = int(time.time() * 1000)
                started.append(m)
            except Exception as e:
                m.state = ModuleState.BROKEN
                m.diagnostic = f"启动失败：{e}"
                broken.add(mid)
        return started

    def stop_all(self, drain_timeout_ms=5_000):
        """按**逆依赖序**停止全部模块：先 drain（等在飞请求·有超时），drain 完→stop→释放。
        停止异常 → BROKEN 诊断（绝不伪装为已停止）。返回成功停止的模块列表。"""
        stopped = []
        for mid in reversed(self._start_order):
            m = self._modules[mid]
            if m.state not in (ModuleState.READY, ModuleState.STARTING):
                continue
            m.state = ModuleState.DRAINING
            try:
                if m._drain:
                    m._drain(drain_timeout_ms)
                if m._stop:
                    m._stop()
                m.state = ModuleState.STOPPED
                m.stopped_at = int(time.time() * 1000)
                stopped.append(m)
            except Exception as e:
                m.state = ModuleState.BROKEN
                m.diagnostic = f"停止失败：{e}"
        return stopped

    # ── 查询 ──
    def get(self, mid):
        return self._modules.get(mid)

    def ready_modules(self):
        return [m for m in self._modules.values() if m.state == ModuleState.READY]

    def capabilities(self):
        """能力目录：全部 READY 模块的 provides 合并。"""
        caps = set()
        for m in self.ready_modules():
            caps.update(m.provides)
        return sorted(caps)

    @property
    def start_order(self):
        return list(self._start_order)

    @property
    def total(self):
        return len(self._modules)
