# -*- coding: utf-8 -*-
"""长工具心跳（T122·从 tools.py 拆出的独立小族，tools.py 已封顶不再堆新代码）。

真机病根：单张生图要几分钟、一批要几十分钟，或一次超长生成——引擎在工具里一声不吭，
后端「连续 15 分钟零输出＝卡死」的看门狗就把**还在正常干活**的引擎当卡死杀了（批量出图本来就长时间不吭声）。
根治：工具执行期间每 _TOOL_HEARTBEAT_S 秒发一条 {"type":"heartbeat","tool":…,"elapsedMs":…}——
后端任何一行输出都刷新 lastActivityAt（chat/jobs.ts 的 onChildLines chunk 回调），于是「正在真出图」
这个事实本身就是判据，不必再立第二套"按工具类型算超时"的口径。心跳在 handleLine 里被拦下，绝不转发前端。

止损没丢：心跳**只在工具执行期间**发、工具一返回立刻停——工具真挂死时心跳自然断，看门狗照常响；
工具自身的超时（生图 timeout、瞬时错重试、致命超时）仍是权威止损。
协议名 `heartbeat` 沿用引擎既有约定（知识库编纂的心跳同名，后端 kbcompile 执行器已认这个 type）。
没注入 _TASK_EVENT（RPA 回放 / 创作台 / 独立跑）→ tools._task_event 静默 no-op ＝ 零回归。
"""
import contextlib
import os
import threading
import time

_TOOL_HEARTBEAT_S = 30.0  # 默认心跳间隔（秒）：远小于后端无进展阈值，又稀疏到几乎没噪音


def heartbeat_interval() -> float:
    """心跳间隔（秒）：环境变量 OWLAGENT_TOOL_HEARTBEAT_S 可调（测试把它调到 0.05 秒跑快档）。"""
    try:
        v = float((os.environ.get("OWLAGENT_TOOL_HEARTBEAT_S") or "").strip() or _TOOL_HEARTBEAT_S)
        return max(0.01, v)
    except Exception:  # noqa: BLE001
        return _TOOL_HEARTBEAT_S


@contextlib.contextmanager
def heartbeat_scope(name):
    """工具执行期间的心跳（daemon 线程；工具一返回立刻停）。
    快工具（不到一个间隔就返回）一条都不发＝零噪音；心跳发送本身任何异常都吞（绝不连累工具执行）。"""
    stop = threading.Event()
    t0 = time.time()

    def _loop():
        iv = heartbeat_interval()
        while not stop.wait(iv):
            try:
                from . import tools as _tools  # 运行时导入：避免与 tools 顶部互引成环

                _tools._task_event({"type": "heartbeat", "tool": name,
                                    "elapsedMs": int((time.time() - t0) * 1000)})
            except Exception:  # noqa: BLE001 心跳绝不连累生产
                return

    th = threading.Thread(target=_loop, daemon=True)
    th.start()
    try:
        yield
    finally:
        stop.set()


def hidden_stream_progress():
    """只在实际收到未向用户展示的非空增量时调用。无独立定时器，连接保活不能冒充进展。"""
    from .execution_state import current_run_scope

    last = time.monotonic()
    scope = current_run_scope()

    def note(fragment):
        nonlocal last
        if not fragment:
            return
        now = time.monotonic()
        if now - last < 20 or (scope is not None and not scope.active):
            return
        last = now
        from . import tools
        tools._task_event({"type": "heartbeat"})

    return note
