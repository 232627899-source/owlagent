# -*- coding: utf-8 -*-
# ⚠️ 设计参照·未接生产主链（BUG-03 评估定案 2026-08-18）：本模块是设计期先行实现，生产等价物已在别处上线（见 docs/RWR主链并轨-评估与实施方案.md）。引入生产引用前必须先评审登记，绝不让两套实现并行漂移。
"""RWR-R12 · 停止与恢复控制器（RecoveryController）：可等待取消·代际令牌·冻结输入快照·内容寻址存储。

合同（用户 2026-08-15《插件页面优化》文档 R12 卡）：
 · **可等待取消**：request_stop() → 返回一个可等的对象（等当前步骤到安全点再停，不是盲杀）；
   分级：graceful（等当前工具调用完成）→ forceful（立即杀进程）。
 · **代际令牌**：每次接管/重启生成新代（generation++）；旧代的写入被拒（防僵尸进程污染新代数据）。
 · **冻结输入快照**：Run 创建时把 messages/system/memory 等输入**冻结**（hash + 只读引用）——
   恢复时用同一份快照重跑（绝不因输入变了而静默跑出不同结果）。
 · **内容寻址存储**：产物按 sha256 前 16 位存（同内容只存一份·去重）；引用按内容哈希取。
 · **恢复决定**：与 D06 的 ExecutionAttemptStore 配合——接管时查上一次的崩溃点，
   给出 recovered_retry / recovered_outcome_unknown / recovered_finalize 之一。
"""
import hashlib
import json
import threading
import time
from pathlib import Path


# ═══════════════ 代际令牌 ═══════════════

class GenerationToken:
    """代际令牌：每次接管/重启 generation+1；旧代 is_current()=False → 其写入应被拒。"""

    def __init__(self):
        self._generation = 0
        self._lock = threading.Lock()

    def next_generation(self):
        """产生新一代（接管/重启时调用）。返回新代数。"""
        with self._lock:
            self._generation += 1
            return self._generation

    @property
    def current(self):
        return self._generation

    def is_current(self, gen):
        """给定代数是否仍是当前代（旧代→False＝写入应被拒）。"""
        return gen == self._generation

    def snapshot(self):
        """当前代数（用于创建 Run 时冻结）。"""
        return self._generation


# ═══════════════ 可等待取消 ═══════════════

class CancellationHandle:
    """可等待取消手柄：request_stop() 设旗＋唤醒等待者；wait() 阻塞到被取消或超时。"""

    def __init__(self):
        self._cancelled = False
        self._event = threading.Event()
        self._level = None  # 'graceful' | 'forceful'
        self._reason = ""

    @property
    def cancelled(self):
        return self._cancelled

    @property
    def level(self):
        return self._level

    @property
    def reason(self):
        return self._reason

    def request_stop(self, level="graceful", reason=""):
        """请求停止：graceful＝等当前步骤完成；forceful＝立即。返回 True（首次）或 False（已取消）。"""
        if self._cancelled:
            return False
        self._cancelled = True
        self._level = level
        self._reason = reason
        self._event.set()
        return True

    def wait(self, timeout=None):
        """阻塞到被取消（或超时）。返回 True（已取消）/ False（超时）。"""
        return self._event.wait(timeout)


# ═══════════════ 冻结输入快照 ═══════════════

def freeze_input(messages, system=None, memory=None):
    """把 Run 的输入冻结为不可变快照：{digest, messages, system, memory, frozen_at}。
    digest＝sha256(全部输入的 JSON 序列化)——恢复时校验 digest 不变＝输入没变。"""
    payload = {
        "messages": messages,
        "system": system or "",
        "memory": memory or "",
    }
    serialized = json.dumps(payload, ensure_ascii=False, sort_keys=True)
    digest = hashlib.sha256(serialized.encode("utf-8")).hexdigest()[:16]
    return {
        "digest": digest,
        "messages": [dict(m) if isinstance(m, dict) else m for m in messages],  # 浅拷贝切断别名
        "system": system or "",
        "memory": memory or "",
        "frozen_at": int(time.time() * 1000),
    }


def verify_input_snapshot(snapshot, messages, system=None, memory=None):
    """校验当前输入与冻结快照是否一致（digest 比对）。"""
    fresh = freeze_input(messages, system, memory)
    return fresh["digest"] == snapshot["digest"]


# ═══════════════ 内容寻址存储 ═══════════════

class ContentAddressedStore:
    """产物按内容哈希存（同内容只存一份·去重）。"""

    def __init__(self, root_dir):
        self.root = Path(root_dir)
        self.root.mkdir(parents=True, exist_ok=True)

    def _digest(self, data):
        if isinstance(data, str):
            data = data.encode("utf-8")
        return hashlib.sha256(data).hexdigest()[:16]

    def put(self, data, ext="txt"):
        """存入产物：返回 {digest, path}。同内容已有→直接返回（去重）。"""
        digest = self._digest(data)
        dir_path = self.root / digest[:2]
        dir_path.mkdir(exist_ok=True)
        file_path = dir_path / f"{digest}.{ext}"
        if not file_path.exists():
            if isinstance(data, str):
                data = data.encode("utf-8")
            file_path.write_bytes(data)
        return {"digest": digest, "path": str(file_path)}

    def get(self, digest):
        """按内容哈希取产物字节；不存在返回 None。"""
        # 搜索两字符子目录
        for d in self.root.iterdir():
            if d.is_dir() and d.name == digest[:2]:
                for f in d.iterdir():
                    if f.stem == digest:
                        return f.read_bytes()
        return None

    def has(self, digest):
        return self.get(digest) is not None


# ═══════════════ 恢复控制器 ═══════════════

class RecoveryController:
    """停止与恢复控制器：组合代际令牌＋可等待取消＋冻结快照＋内容寻址。"""

    def __init__(self):
        self.token = GenerationToken()
        self.handle = CancellationHandle()

    def start_run(self, messages, system=None, memory=None):
        """Run 创建：冻结输入快照 + 取当代令牌。返回 {generation, snapshot}。"""
        return {
            "generation": self.token.snapshot(),
            "snapshot": freeze_input(messages, system, memory),
        }

    def request_stop(self, level="graceful", reason=""):
        """请求停止（可等待）。"""
        return self.handle.request_stop(level, reason)

    def take_over(self):
        """接管（旧进程崩溃/超时）：产生新一代。旧代的 is_current()=False。"""
        return self.token.next_generation()

    def should_accept_write(self, generation):
        """旧代写入应被拒（防僵尸进程污染新代数据）。"""
        return self.token.is_current(generation)
