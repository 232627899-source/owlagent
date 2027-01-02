"""跨引擎进程限制高负载工具。不同资源各自排队，不占用普通文档的名额。"""
from __future__ import annotations

import os
import re
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from contextvars import ContextVar
from functools import lru_cache
from pathlib import Path

from . import filelock


def _windows_cpu_count():
    """Windows 上的 process_cpu_count 可能把进程无权使用的逻辑处理器也算进去。"""
    import ctypes

    mask = ctypes.c_size_t()
    system = ctypes.c_size_t()
    if ctypes.windll.kernel32.GetProcessAffinityMask(
        ctypes.c_void_p(-1), ctypes.byref(mask), ctypes.byref(system)
    ):
        return mask.value.bit_count()
    return 0


def _quota_cpus(folder="/sys/fs/cgroup"):
    """Linux 容器 / 服务限了 CPU 用量时折成几核（向上取整）；没限或不是 Linux 回 0。系统报的核数是宿主机的，照它开线程会互相挤。"""
    for files in (("cpu.max",), ("cpu/cpu.cfs_quota_us", "cpu/cpu.cfs_period_us")):
        try:
            quota, period = " ".join(Path(folder, f).read_text() for f in files).split()[:2]
            if quota != "max" and int(quota) > 0:
                return max(1, -(-int(quota) // int(period)))
        except (OSError, ValueError, ZeroDivisionError):
            continue
    return 0


def cores():
    count = max(1, getattr(os, "process_cpu_count", os.cpu_count)() or 1)
    if sys.platform == "linux":
        return min(count, _quota_cpus() or count)
    if os.name == "nt":
        try:
            available = _windows_cpu_count()
        except (OSError, ImportError, AttributeError):
            return count
        if available:
            return min(count, available)
    return count


def limit(name, default, maximum):
    try:
        return max(1, min(maximum, int(os.environ.get(name, default))))
    except ValueError:
        return default


def _windows_memory(index):
    import ctypes

    # MEMORYSTATUSEX 头部是两个 DWORD，其后为七个 64 位数。
    record = (ctypes.c_uint64 * 8)()
    record[0] = ctypes.sizeof(record)
    if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(record)):
        return int(record[index])
    return 0


@lru_cache(maxsize=1)
def _physical_memory():
    """各个工作进程使用同一物理内存上限，避免按瞬时可用内存来回增减名额。"""
    try:
        if os.name == "nt":
            return _windows_memory(1)
        else:
            n = os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")
            # Linux 容器的宿主机内存可能远大于该实例上限。
            for filename in ("/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"):
                try:
                    quota = int(Path(filename).read_text().strip())
                    if quota > 0:
                        n = min(n, quota)
                except (OSError, ValueError):
                    pass
            return n
    except (AttributeError, ImportError, OSError, ValueError):
        pass
    return 0


def video_jobs():
    total = _physical_memory()
    slots = max(1, min(3, cores() // 6))
    if total:
        slots = min(slots, 1 if total < 11 * 2**30 else 2 if total < 21 * 2**30 else 3)
    return limit("OWLAGENT_VIDEO_CONCURRENCY", slots, 16)


def video_threads():
    n = cores()
    jobs = video_jobs()
    # 大任务同时进行时避免单个编码器铺满所有核心，至少给交互和其他任务留出余量。
    budget = min(n - 1, (2 * n) // 3)
    return max(1, min(6, budget // jobs))


def render_threads():
    return limit("OWLAGENT_RENDER_THREADS", max(1, cores() // 2), cores())


def root():
    # 不随会话工作区变化，和后端下发的第一数据根对齐。
    value = os.getenv("OWLAGENT_DATA_ROOTS", "").split(os.pathsep)[0] or os.getenv("OWLAGENT_APP_DATA")
    return Path(value) / "engine-slots" if value else None


_local = {}


class QueueTimeout(TimeoutError):
    """只指等待名额超时，不含编解码耗时。"""


_LABELS = {
    "frame-preview": "三维预览", "office": "文档转换",
    "video": "视频处理", "blender": "三维渲染", "wheel-rig": "轮组装配", "audio-fit": "配乐处理",
    "decode": "成片复核", "promo-render": "宣传片合成", "local-image": "本地生图", "remote-image": "远程生图",
}
_local_queue = {}
_queue_lock = threading.Lock()


class _ThreadTicket:
    """没有跨进程数据目录（如独立的本地工具）时，仍按同一进程的到达顺序排队。"""
    def __init__(self, resource):
        self.resource = resource
        with _queue_lock:
            _local_queue.setdefault(resource, []).append(self)

    def close(self):
        with _queue_lock:
            queue = _local_queue.get(self.resource)
            if queue and self in queue:
                queue.remove(self)
                if not queue:
                    del _local_queue[self.resource]


@contextmanager
def _wait_ticket(folder, resource):
    """不落用户路径、命令或其他会话信息。进程异常终止时系统释放票据或其锁。"""
    import tempfile

    if resource not in _LABELS:
        yield None
        return
    if not folder:
        ticket = _ThreadTicket(resource)
        try:
            yield ticket
        finally:
            ticket.close()
        return
    with tempfile.NamedTemporaryFile(dir=folder, prefix=f"{resource}-{time.monotonic_ns():020d}-", suffix=".wait") as ticket:
        if os.name != "nt":
            import fcntl
            fcntl.flock(ticket, fcntl.LOCK_EX)
        yield ticket


def _ahead(folder, resource, ticket):
    """只计入仍由进程持有的早到任务。断电后遗留的普通文件不会阻塞后续请求。"""
    if not ticket:
        return 0
    if isinstance(ticket, _ThreadTicket):
        with _queue_lock:
            return _local_queue[resource].index(ticket)
    own = os.path.basename(ticket.name)
    count = 0
    with os.scandir(folder) as items:
        for entry in items:
            if entry.name >= own or not entry.name.startswith(resource + "-") or not entry.name.endswith(".wait"):
                continue
            try:
                if not entry.is_file(follow_symlinks=False):
                    continue
                # Windows 处于 delete-on-close 状态的文件不能以普通方式打开。
                with open(entry.path, "rb") as handle:
                    if os.name != "nt":
                        import fcntl
                        fcntl.flock(handle, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except (PermissionError, BlockingIOError) as exc:
                if (os.name == "nt" and getattr(exc, "winerror", None) in (None, 32, 33)) or isinstance(exc, BlockingIOError):
                    count += 1
            except FileNotFoundError:
                pass
    return count


@contextmanager
def _reserve(folder, resource, count):
    """非阻塞地尝试占用一个名额。无论调用方正常结束还是报错，都释放线程锁和文件锁。"""
    for index in range(count):
        lock = _local.setdefault((resource, index), threading.Lock())
        if not lock.acquire(blocking=False):
            continue
        try:
            if not folder:
                yield True
                return
            ticket = filelock.try_lock(folder / f"{resource}-{index}.lock")
            if ticket is None:
                continue
            with ticket:
                yield True
                return
        finally:
            lock.release()
    yield False


_queue_status = ContextVar("media_queue_status", default=None)


@contextmanager
def report_queue(status):
    """只在当前调用期间接收底层资源排队进度，任务切换时恢复原回调。"""
    token = _queue_status.set(status)
    try:
        yield
    finally:
        _queue_status.reset(token)


@contextmanager
def slot(resource, count, status=None, *, timeout=None, idle_timeout=None, standby=None, queue_dir=None, reserve=None):
    """排队和执行分别计时。接到名额后立即移出队列，下一个任务可并行使用其他空闲名额。"""
    folder = root() if queue_dir is None else queue_dir
    if folder:
        folder.mkdir(parents=True, exist_ok=True)
    start = time.monotonic()
    # 总等待上限与无进展上限分开。只有前方任务数达到新低时才续等，心跳或反复抖动不计。
    end = start + timeout if timeout is not None else float("inf")
    idle_end = start + idle_timeout if idle_timeout is not None else float("inf")
    best_pos = None
    last, last_pos = start, None
    next_probe = start
    label = _LABELS.get(resource, "媒体处理")
    if status is None:
        status = _queue_status.get()
    with _wait_ticket(folder, resource) as ticket:
        while True:
            ahead = _ahead(folder, resource, ticket)
            if not ahead:
                with (reserve or _reserve)(folder, resource, count) as held:
                    if held:
                        if ticket:
                            ticket.close()
                        if status and last_pos is not None:
                            status(f"排队结束，开始{label}。")
                        yield held if reserve else None
                        return
            now = time.monotonic()
            if best_pos is None:
                best_pos = ahead
            elif ahead < best_pos:
                best_pos = ahead
                if idle_timeout is not None:
                    idle_end = now + idle_timeout
            left = min(end, idle_end) - now
            if left <= 0:
                raise QueueTimeout(f"等待{label}名额超时")
            # 保持原排队位置。长片开始时不足的内存可能随着其他任务结束而恢复。
            if standby and now >= next_probe:
                next_probe = now + 5
                spare = standby()
                if spare:
                    if ticket:
                        ticket.close()
                    yield spare
                    return
            if status and (last_pos is None or now-last >= 30 or (last_pos != ahead and now-last >= 1)):
                pos = f"排队第 {ahead+1} 位，" if ticket else ""
                elapsed = f"已等待 {int(now-start)} 秒，" if now-start >= 10 else ""
                status(f"正在等待{label}，{pos}{elapsed}轮到后自动开始。")
                last, last_pos = now, ahead
            # 队首尽快接手，队尾放慢目录扫描，避免长队频繁互相打开文件。
            delay = min(.7, .09 + .045 * ahead) if ahead else .07
            time.sleep(min(delay, left))


def _vm_stat_free(text):
    """macOS 的 vm_stat 输出 → 现在能腾出来的字节数（空闲 + 不活跃 + 预读 + 可清除；与「活动监视器」同一算法的近似）。"""
    page = re.search(r"page size of (\d+) bytes", text)
    pages = dict(re.findall(r"^Pages (free|inactive|speculative|purgeable):\s+(\d+)", text, re.M))
    return int(page.group(1)) * sum(map(int, pages.values())) if page and "free" in pages else 0


def _free_memory():
    """预览借用空闲 CPU 前才读取瞬时余量。查不到或容器余量不足时继续串行。"""
    try:
        if os.name == "nt":
            return _windows_memory(2)
        if sys.platform == "darwin":
            done = subprocess.run(["/usr/bin/vm_stat"], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=5)
            return min(_vm_stat_free(done.stdout), _physical_memory())
        stat = Path("/proc/meminfo").read_text(encoding="ascii")
        available = next(
            int(line.split()[1]) * 1024 for line in stat.splitlines() if line.startswith("MemAvailable:")
        )
        for folder, high, used in (
            ("/sys/fs/cgroup", "memory.max", "memory.current"),
            ("/sys/fs/cgroup/memory", "memory.limit_in_bytes", "memory.usage_in_bytes"),
        ):
            cap = Path(folder, high)
            if cap.exists():
                limit_text = cap.read_text().strip()
                if limit_text != "max":
                    available = min(available, int(limit_text) - int(Path(folder, used).read_text()))
        return max(0, available)
    except (AttributeError, ImportError, OSError, ValueError, StopIteration, IndexError, subprocess.SubprocessError):
        return 0


def _preview_threads():
    active = render_threads()
    count = min(3, active, cores() - active - 1)
    if count < 1 or active < 2 or _physical_memory() < 14 * 2**30 or _free_memory() < 6 * 2**30:
        return 0
    return count


@contextmanager
def vehicle_slot(preview, status=None):
    """整片仍独占 Blender 渲染位。预览一次限一张，长片忙碌时才使用受限 CPU。"""
    if not preview:
        with slot("blender", 1, status):
            yield 0
        return
    with slot("frame-preview", 1, status):
        with slot("blender", 1, status, standby=_preview_threads) as threads:
            if threads and status:
                status(f"三维渲染正在进行，已用 {threads} 个 CPU 线程单独生成预览。")
            yield threads or 0


def ffmpeg_cmd(cmd):
    """限制单次滤镜、解码、编码线程。短操作也不再按整台机器的核数开线程。"""
    threads = video_threads()
    decode = 1 if cmd.count("-i") > 2 else min(threads, 2)
    out = [cmd[0], "-filter_threads", str(threads), "-filter_complex_threads", str(threads)]
    for arg in cmd[1:]:
        if arg == "-i":
            out.extend(["-threads:v", str(decode)])
        out.append(arg)
    if "libx264" in cmd and "-threads" not in cmd and "-threads:v" not in cmd:
        out[-1:-1] = ["-threads:v", str(threads)]
    return out


class _EncodingProgress:
    """FFmpeg 会定时写 progress=continue，即使它卡住了。仅比较实际帧数、时间戳、输出字节。"""

    def __init__(self, path, status):
        self.path = path
        self.status = status
        self.counters = {"frame": 0, "out_time_us": 0, "total_size": 0}

    def __call__(self):
        try:
            with self.path.open("rb") as f:
                size = f.seek(0, os.SEEK_END)
                f.seek(max(0, size - 4096))
                tail = f.read(4096)
        except OSError:
            return False
        previous = self.counters.copy()
        for key, value in re.findall(rb"(?m)^(frame|out_time_us|total_size)=\s*([0-9]{1,20})\r?\n", tail):
            name = key.decode("ascii")
            if int(value) > self.counters[name]:
                self.counters[name] = int(value)
        advanced = self.counters != previous
        if advanced and self.status:
            # 音轨拖尾或封装时帧数可能不变。外层按状态去重，须显示实际前进的那一项。
            if self.counters["frame"] > previous["frame"]:
                detail = f"已处理 {self.counters['frame']} 帧"
            elif self.counters["out_time_us"] > previous["out_time_us"]:
                seconds = f"{self.counters['out_time_us'] / 1_000_000:.6f}".rstrip("0").rstrip(".")
                detail = f"已处理 {seconds} 秒"
            else:
                detail = f"已输出 {self.counters['total_size']:,} 字节"
            try:
                self.status("音视频处理中，" + detail)
            except Exception:  # noqa: BLE001 展示进度失败不应中止成片
                pass
        return advanced


def run_ffmpeg(cmd, *, timeout, **options):
    """外层创作台和内层编码进程采用相同的进展信号。进度单独写入，不污染原有音视频管道。"""
    import tempfile
    from . import procutil

    args = ffmpeg_cmd(cmd)
    options.update(capture_output=True, bind_lifetime=True, timeout=timeout)
    try:
        tmp = tempfile.TemporaryDirectory(prefix="oa-encode-", ignore_cleanup_errors=True)
    except OSError:
        # 临时位置不可写时，保留原来的超时保护和命令。
        return procutil.run(args, **options)
    with tmp as folder:
        path = Path(folder).resolve() / "progress"
        args[1:1] = ["-progress", str(path)]
        return procutil.run(args, progress=_EncodingProgress(path, _queue_status.get()), **options)
