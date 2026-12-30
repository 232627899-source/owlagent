# -*- coding: utf-8 -*-
"""模型流、工具结果、Run 代际与资源回收共用的执行状态。"""
import contextlib
import contextvars
import copy
import json
import os
import threading
import uuid
from dataclasses import dataclass, field, replace


@dataclass(frozen=True)
class ToolOutcome:
    """一次工具调用的结构化结局；receipt 是回灌模型的原始文本回执。"""
    status: str
    refused: bool = False
    error: bool = False
    receipt: str = ""
    side: dict = field(default_factory=dict, compare=False)
    reused: bool = False

    @property
    def succeeded(self):
        return self.status == "succeeded" and not self.refused and not self.error

    @classmethod
    def from_result(cls, result, failed_check=None):
        if isinstance(result, tuple) and len(result) >= 2:
            receipt, side = result[0], result[1]
        else:
            receipt, side = result, {}
        side = side if isinstance(side, dict) else {}
        receipt = receipt if isinstance(receipt, str) else str(receipt or "")
        refused = bool(side.get("refused"))
        error = bool(side.get("error") or (failed_check and failed_check(receipt, side)))
        if side.get("confirm"):
            status = "pending_confirmation"
        elif refused:
            status = "refused"
        elif error:
            status = "failed"
        else:
            status = "succeeded"
        return cls(status=status, refused=refused, error=error,
                   receipt=receipt, side=copy.deepcopy(side))

    def as_result(self):
        return self.receipt, copy.deepcopy(self.side)

    def for_reuse(self):
        return replace(self, side=copy.deepcopy(self.side), reused=True)


@dataclass
class RunScope:
    """一个逻辑 Run；provider 交棒只增加 hop，不改变防重放代际。"""
    run_id: str
    workspace: str
    generation: int
    provider_hop: int = 0
    request_prefix: tuple | None = field(default=None, init=False, repr=False, compare=False)
    _receipts: dict = field(default_factory=dict)
    _resources: list = field(default_factory=list)
    _active: bool = True
    _lock: object = field(default_factory=threading.RLock)
    _closed: object = field(default_factory=threading.Event)

    @property
    def active(self):
        return self._active

    def receipt_key(self, name, arguments):
        return (str(name or ""), canonical_arguments(arguments), self.workspace, self.generation)

    def successful_receipt(self, key):
        """换了一家模型接手后，它把上一家已经做成的调用原样又发了一遍——这才复用回执，不真做第二遍。

        只管「交棒后的重放」这一种，而且每个回执每一棒只复用一次：
          · 同一家模型自己再调一次同样的工具，是有意为之（改完文件再跑一遍、网页再点一次下一页、
            上一步失败后改了输入重试），必须真执行——2026-11-20 真机：三维动画插件改对了产品文件再重试，
            拿回来的却是第一次的原文（用时 0.0 秒），模型以为此路不通，整轮跑偏；
          · 接手的那家重放过一次之后，它再调同样的工具，同样是有意为之。"""
        with self._lock:
            entry = self._receipts.get(key)
            if entry is None:
                return None
            outcome, hop = entry
            if hop >= self.provider_hop:
                return None
            self._receipts[key] = (outcome, self.provider_hop)
            return outcome.for_reuse()

    def save_successful_receipt(self, key, outcome):
        if not outcome.succeeded:
            return
        with self._lock:
            self._receipts[key] = (outcome, self.provider_hop)

    def note_handoff(self):
        with self._lock:
            self.provider_hop += 1

    def track(self, resource):
        with self._lock:
            if not self._active:
                close_resource(resource)
                return False
            if resource not in self._resources:
                self._resources.append(resource)
            return True

    def untrack(self, resource):
        with self._lock:
            try:
                self._resources.remove(resource)
            except ValueError:
                pass

    def close(self):
        with self._lock:
            if not self._active:
                return
            self._active = False
            resources = list(reversed(self._resources))
            self._resources.clear()
            self.request_prefix = None
            self._closed.set()
        for resource in resources:
            close_resource(resource)

    def wait_closed(self, timeout):
        return self._closed.wait(timeout)


def close_resource(resource):
    try:
        close = getattr(resource, "close", None)
        if callable(close):
            close()
    except Exception:  # noqa: BLE001 回收必须继续，且不能盖住致命超时
        pass


def canonical_arguments(arguments):
    if isinstance(arguments, str):
        try:
            arguments = json.loads(arguments or "{}")
        except (TypeError, ValueError):
            arguments = {"__raw__": arguments}
    try:
        return json.dumps(arguments, ensure_ascii=False, sort_keys=True,
                          separators=(",", ":"), default=str)
    except (TypeError, ValueError):
        return repr(arguments)


def canonical_workspace(workspace=None):
    if workspace is None:
        try:
            from . import fsafety
            workspace = fsafety.managed_root()
        except Exception:  # noqa: BLE001
            workspace = os.environ.get("OWLAGENT_FS_ROOT") or ""
    return os.path.normcase(os.path.normpath(os.path.realpath(str(workspace or ""))))


_CURRENT_RUN = contextvars.ContextVar("owlagent_run_scope", default=None)
_GENERATION_LOCK = threading.Lock()
_GENERATION = 0


def current_run_scope():
    return _CURRENT_RUN.get()


def begin_run(workspace=None, run_id=None):
    global _GENERATION
    with _GENERATION_LOCK:
        _GENERATION += 1
        generation = _GENERATION
    return RunScope(run_id=str(run_id or os.environ.get("OWLAGENT_JOB_ID") or uuid.uuid4().hex),
                    workspace=canonical_workspace(workspace), generation=generation)


def activate_run(scope):
    return _CURRENT_RUN.set(scope)


def reset_run(token):
    _CURRENT_RUN.reset(token)


def clear_run():
    scope = _CURRENT_RUN.get()
    if scope is not None:
        scope.close()
    _CURRENT_RUN.set(None)


@contextlib.contextmanager
def use_run(scope):
    token = activate_run(scope)
    try:
        yield scope
    finally:
        reset_run(token)


@contextlib.contextmanager
def run_scope(workspace=None, run_id=None):
    scope = begin_run(workspace=workspace, run_id=run_id)
    with use_run(scope):
        try:
            yield scope
        finally:
            scope.close()


def process_restart_required(exc):
    return bool(getattr(exc, "process_restart_required", False))


def parallel_indexed(indices, fn, on_done=None, errors=None, max_workers=None):
    """按索引并发执行；普通异常按项返回 None，致命异常关闭整代际并原样上抛。"""
    import queue

    idx = list(indices)
    out = {}
    if not idx:
        return out
    parent = current_run_scope()
    owned = parent is None
    scope = parent if parent is not None else begin_run()
    jobs = queue.Queue()
    done = queue.Queue()
    for i in idx:
        jobs.put(i)

    def invoke():
        with use_run(scope):
            while True:
                try:
                    i = jobs.get_nowait()
                except queue.Empty:
                    return
                try:
                    done.put((i, fn(i), None))
                except Exception as exc:  # noqa: BLE001 交主线程区分普通失败与致命重启
                    done.put((i, None, exc))

    count = min(len(idx), max(1, int(max_workers or len(idx))))
    threads = [threading.Thread(target=invoke, daemon=True) for _ in range(count)]
    for thread in threads:
        thread.start()
    try:
        for k, _ in enumerate(idx, 1):
            i, value, exc = done.get()
            if exc is not None:
                if process_restart_required(exc):
                    scope.close()
                    raise exc
                out[i] = None
                if errors is not None:
                    errors[i] = exc
            else:
                out[i] = value
            if on_done:
                on_done(i, k, len(idx))
        return out
    finally:
        if owned:
            scope.close()


def reset_execution_state(state=None):
    """清空并开始一次执行；传入 dict 时原地复用，返回同一个对象。"""
    if state is None:
        state = {}
    else:
        state.clear()
    state.update({
        "answered": False,
        "partial": "",
        "done_seen": False,
        "error": None,
        "exit_code": None,
        "terminal": None,
    })
    return state


def init_execution_state(state=None):
    """补齐状态键但不清空已有进度；没有传入 dict 时创建一份。"""
    if state is None:
        return reset_execution_state()
    for key, value in (
        ("answered", False), ("partial", ""), ("done_seen", False),
        ("error", None), ("exit_code", None), ("terminal", None),
    ):
        state.setdefault(key, value)
    return state


class StreamReply:
    """正文逐片发送。读流结束或异常退出时再拼一次，用同一份文本返回和断点续写。"""

    def __init__(self, state):
        self.state = state
        self.parts = []
        self.text = ""

    def __enter__(self):
        return self

    def append(self, delta):
        self.state["answered"] = True
        self.parts.append(delta)

    def __exit__(self, *_):
        if self.parts:
            self.text = "".join(self.parts)
            self.parts.clear()
            self.state["partial"] += self.text


def mark_terminal(state, terminal, reason=None):
    """记录协议正常终态；终端种类与原因保留给恢复决策，不推断成功。"""
    state["done_seen"] = True
    state["terminal"] = terminal
    if reason is not None:
        state["terminal_reason"] = reason


def mark_error(state, error):
    """记录真实错误；调用方据此让错误优先于任何已收到的半截正文。"""
    state["error"] = str(error)


def has_normal_terminal(state):
    return bool(state.get("done_seen")) and not state.get("error")


def execution_complete(state, *, require_product=False, require_exit_zero=False):
    """统一完成谓词；半截、错误、缺终态、非零退出都不能被标成完成。"""
    if not has_normal_terminal(state):
        return False
    if require_exit_zero and state.get("exit_code") != 0:
        return False
    if require_product and not str(state.get("partial") or "").strip():
        return False
    return True
