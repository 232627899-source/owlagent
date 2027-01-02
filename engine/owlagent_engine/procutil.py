# -*- coding: utf-8 -*-
"""子进程统一隐藏控制台窗口（Windows）。

真机实证（2026-08-15·本机 pythonw 实测）：无控制台父进程 spawn 控制台子程序（ffmpeg/python/cmd）
时，Windows 会给子进程**新配一个可见控制台窗口**（GetConsoleWindow≠0）——用户桌面一闪一个黑窗、
一跑媒体管线闪一串。引擎主体是后端 windowsHide 无窗口拉起的，故引擎内部一切子进程都要带
CREATE_NO_WINDOW；GUI 子系统程序（记事本等）不受影响照样显示。

同一逻辑只留一处（5g）：全引擎 spawn 控制台程序统一走这里的 run/popen，
绝不再各处裸写 subprocess.run/Popen 忘带 flag（子代理 spawn 曾踩过、已修）。
"""
import os
import re
import signal
import subprocess
import threading
import time

CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0


def hidden_kwargs(kw=None):
    """给 subprocess 关键字参数补上 CREATE_NO_WINDOW（已有 creationflags 的尊重原值——如刻意 DETACHED 的）。"""
    kw = dict(kw or {})
    if CREATE_NO_WINDOW:
        kw.setdefault("creationflags", CREATE_NO_WINDOW)
    return kw


# 系统内部通信用的令牌（后端 → 引擎回调内置浏览器 / 知识库等内部接口时带）：只给引擎自己和子代理（同一套引擎代码）用。
#   2026-09-27 自检深挖：跑命令的子进程、第三方 MCP 插件进程原先原样继承——模型写一条命令、或装的插件里一行代码，
#   就能拿着它绕过引擎自己的安全检查直接驱动内部接口。交给这两类进程的环境一律剥掉；用户自己的环境变量一个不动。
INTERNAL_SECRET_ENV = ("OWLAGENT_INTERNAL_TOKEN",)
# 后端拉起引擎时只给引擎自己加的「不读用户目录里的第三方库」（PYTHONNOUSERSITE，见后端 engineSpawnConfig·2026-09-27）带这个标记：
#   交给命令 / 插件时连同开关一起摘掉，还用户原来的环境（它们照旧读得到用户自己装的库）；用户自己设过开关的没有标记、原样不动。
ENGINE_ONLY_NOUSERSITE = "OWLAGENT_ENGINE_NOUSERSITE"
# 后端拉起引擎时带的「自成一个进程组」标记（只在 macOS / Linux 用，见 own_process_group）；同样只给引擎自己。
ENGINE_ONLY_PGROUP = "OWLAGENT_ENGINE_PGROUP"
ENGINE_ONLY_BLAS = "OWLAGENT_ENGINE_OPENBLAS"


def own_process_group():
    """macOS / Linux：由后端拉起时，引擎自己当进程组组长，它起的 ffmpeg、命令等都留在组里。

    Windows 用 taskkill /T 收整棵树；这边父进程一退出，子进程就改挂到 1 号进程名下、再也认不出归属，
    只有「整组结束」收得干净。只认后端给的标记：在终端里手动跑引擎时不换组，否则它会读不到键盘输入。"""
    if os.name == "nt" or os.environ.pop(ENGINE_ONLY_PGROUP, "") != "1":
        return False
    try:
        if os.getpgrp() != os.getpid():
            os.setpgid(0, 0)
        return True
    except OSError:
        return False


_INTERNAL_SECRETS = {}  # 引擎启动时从进程环境里收走的令牌，只留在内存


def seal_internal_secrets():
    """引擎启动后第一件事：把系统内部令牌从进程环境里收走，只留在内存里（之后用 internal_secret 取）。

    macOS / Linux 上，同一个用户的任何程序都能看到别的进程「启动那一刻」的环境变量（ps eww、/proc/<进程号>/environ），
    模型写一条 ps 就能拿到令牌。只从 os.environ 里删没有用：那只是把指针摘掉，原来那段内存里的字还在，系统照样读得到
    （本机实测）。所以要找到那段内存、把值就地抹掉，再摘变量。Windows 上改了就是改了，摘掉即可。"""
    for name in INTERNAL_SECRET_ENV:
        value = os.environ.get(name)
        if not value:
            continue
        _INTERNAL_SECRETS[name] = value
        if os.name != "nt":
            _wipe_initial_env(name)
        os.environ.pop(name, None)


def _wipe_initial_env(name):
    try:
        import ctypes

        libc = ctypes.CDLL(None)
        libc.getenv.restype = ctypes.c_void_p
        libc.getenv.argtypes = [ctypes.c_char_p]
        at = libc.getenv(name.encode("ascii"))
        if at:
            ctypes.memset(at, ord("x"), len(ctypes.string_at(at)))  # 填成 x 而不是清零：清零会让 ps 连后面的变量都不显示，排查问题时看不全
    except Exception:  # noqa: BLE001 抹不掉也绝不拦引擎启动：命令那头还有 ps 不进只读白名单、/proc/*/environ 按敏感文件拒这两道
        pass


def internal_secret(name="OWLAGENT_INTERNAL_TOKEN"):
    """引擎自己回调后端内部接口时用的令牌；没有回空串。"""
    return os.environ.get(name) or _INTERNAL_SECRETS.get(name, "")


def engine_env():
    """给子代理（同一套引擎代码）用的环境：令牌要接着传下去，它启动后同样会先收走。"""
    env = dict(os.environ)
    env.update({k: v for k, v in _INTERNAL_SECRETS.items() if not env.get(k)})
    return env


def public_env(base=None):
    """给「模型写的命令 / 第三方插件」用的环境副本：剥掉系统内部令牌；只给引擎自己加的「不读用户目录里的库」也摘掉；其余原样。"""
    env = dict(os.environ if base is None else base)
    # 工作进程的并发预算不应改变用户命令和第三方插件的线程设置。
    if env.pop(ENGINE_ONLY_BLAS, None) == "1" and env.get("OPENBLAS_NUM_THREADS") == "1":
        del env["OPENBLAS_NUM_THREADS"]
    mark = False
    for k in list(env):
        if k.upper() in INTERNAL_SECRET_ENV:
            env.pop(k, None)
        elif k.upper() == ENGINE_ONLY_NOUSERSITE:
            mark = bool(env.pop(k, None))
        elif k.upper() == ENGINE_ONLY_PGROUP:
            env.pop(k, None)
    if mark:
        for k in [k for k in env if k.upper() == "PYTHONNOUSERSITE"]:
            env.pop(k, None)
    return env


def _policy_gate(cmd):
    """RWR-S03：能力层启用时对子进程收口——字符串命令拒（要参数数组）、未声明可执行拒、参数元字符拒。
    未启用＝零回归（直接放行）。拒绝抛 PermissionError（调用方如实向上报，绝不偷偷执行）。"""
    try:
        from .tooling import policy as _cp

        ok, reason = _cp.check_proc(cmd)
        if not ok:
            raise PermissionError("这个子进程不在本次任务允许的范围内（%s）。" % reason)
    except PermissionError:
        raise
    except Exception:  # noqa: BLE001 能力层异常不连累既有执行链
        pass


def _output_codecs():
    """命令输出可能用的编码：UTF-8 优先；Windows 上再试控制台代码页（oem·中文系统是 936）、系统 ANSI 代码页（mbcs）；最后 GB18030（GBK 的超集）。"""
    return ("utf-8-sig", "oem", "mbcs", "gb18030") if os.name == "nt" else ("utf-8-sig", "gb18030")


def decode_output(b):
    """子进程输出字节 → 文本（唯一真源·2026-09-27 云端自检 F-05：`dir` 按控制台代码页写中文，按 UTF-8 解成满屏乱码，模型据此误判）。
    整段是 UTF-8 就整段解；不是就逐行解，每行按上面的顺序（UTF-8 优先）——连着写的命令里 Python 打的是 UTF-8、`dir` 打的是
    控制台代码页，整段按代码页解会把 UTF-8 那几行解成「椤圭洰」这种乱码（代码页几乎什么字节都解得动·2026-09-28 本机自检 F-17）；
    逐行也解不开的字节写成 \\xNN——一个字节不丢、也不冒充成别的字。"""
    if not b:
        return ""
    codecs = _output_codecs()
    try:
        return b.decode(codecs[0])
    except (UnicodeDecodeError, LookupError):
        pass
    out = []
    for line in b.splitlines(keepends=True):
        for enc in codecs:
            try:
                out.append(line.decode(enc))
                break
            except (UnicodeDecodeError, LookupError):
                continue
        else:
            cut = _utf8_cut_tail(line)
            out.append(cut if cut is not None else min((_lenient(line, "utf-8"), _lenient(line, "gb18030")), key=lambda r: r[0])[1])
    return "".join(out)


def _utf8_cut_tail(line):
    """截在半个字上的 UTF-8（输出被截断、最后一个字只剩一两个字节）：去掉末尾 1~3 个字节后是干净的 UTF-8、且里面真有非 ASCII 字
    → 按 UTF-8 解、末尾那几个字节写成 \\xNN；否则 None。原先两种编码各按「解不开的字节数」比，截掉两个字节的 UTF-8 输给了 GBK，
    整行被解成错字（2026-09-28 本机自检 F-17 顺带查出）。"""
    for k in (1, 2, 3):
        if len(line) > k:
            try:
                head = line[:-k].decode("utf-8")
            except UnicodeDecodeError:
                continue
            if any(ord(ch) > 127 for ch in head):
                return head + "".join("\\x%02x" % c for c in line[-k:])
    return None


def _lenient(line, enc):
    """按 enc 解一行、解不开的字节写成 \\xNN；返回 (解不开的字节数, 文本)——两种编码各解一遍，挑解不开得少的那种（截在半个字上的 UTF-8
    整行还是 UTF-8，不至于整行被当 GBK 解成错字）。"""
    t = line.decode(enc, "surrogateescape")
    bad = sum(1 for ch in t if "\udc80" <= ch <= "\udcff")
    return bad, "".join(("\\x%02x" % (ord(ch) - 0xDC00)) if "\udc80" <= ch <= "\udcff" else ch for ch in t)


# ─────────────── 查找路径与语言环境（macOS / Linux） ───────────────
def tool_dirs():
    """命令行工具常见的安装位置（只回真实存在的目录）。

    从图形界面、launchd、systemd 启动的程序拿到的 PATH 只有系统目录，用户在终端里天天用的 node、git、ffmpeg
    （装在 /opt/homebrew/bin、/usr/local/bin、~/.local/bin）一个都找不到。"""
    home = os.path.expanduser("~")
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # 程序根
    dirs = ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    listed = ["/etc/paths"]  # macOS：终端里的 PATH 就是照这两处拼的
    try:
        listed += sorted(os.path.join("/etc/paths.d", f) for f in os.listdir("/etc/paths.d"))
    except OSError:
        pass
    for file in listed:
        try:
            with open(file, encoding="utf-8") as fh:
                dirs += [ln.strip() for ln in fh if ln.strip().startswith("/")]
        except (OSError, UnicodeDecodeError):
            pass
    dirs += ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/home/linuxbrew/.linuxbrew/bin", "/snap/bin",
             os.path.join(home, ".local", "bin"), os.path.join(home, ".cargo", "bin"),
             os.path.join(os.path.dirname(root), "runtime", "node", "bin")]
    return [d for d in dict.fromkeys(dirs) if os.path.isdir(d)]


def merged_path(path=None):
    """原来的 PATH 在前（用户自己的安排优先），后面补上 tool_dirs() 里缺的。"""
    cur = os.environ.get("PATH", "") if path is None else path
    parts = [p for p in cur.split(os.pathsep) if p]
    return os.pathsep.join(parts + [d for d in tool_dirs() if d not in parts])


def prepare_process_env(command=None):
    """在导入重型工具前设置对话进程的线程预算，macOS / Linux 另补齐路径与语言环境。"""
    # 每个用户都有独立进程。文档校验首次导入 NumPy 时，OpenBLAS 默认按整机
    # 核数在每个进程里各建一套线程池。只为未指定预算的对话进程设置默认值。
    if command in ("chat", "chat-serve") and not any(
        name in os.environ for name in ("OPENBLAS_NUM_THREADS", "OPENBLAS_DEFAULT_NUM_THREADS", "GOTO_NUM_THREADS", "OMP_NUM_THREADS")
    ):
        os.environ["OPENBLAS_NUM_THREADS"] = "1"
        os.environ[ENGINE_ONLY_BLAS] = "1"
    if os.name == "nt":
        return
    os.environ["PATH"] = merged_path()
    codec = os.environ.get("LC_ALL") or os.environ.get("LC_CTYPE") or os.environ.get("LANG") or ""
    if not re.search(r"utf-?8", codec, re.I) and not os.environ.get("LC_ALL"):  # 没设或是 C：命令输出的中文会变成问号
        import sys

        os.environ["LC_CTYPE"] = "en_US.UTF-8" if sys.platform == "darwin" else "C.UTF-8"


# ─────────────── 整棵进程树的终止 ───────────────
_TREE_GRACE_S = 2.0
_POPEN = subprocess.Popen  # 留住真的类：测试会把 subprocess.Popen 换成替身
_ACTIVE = set()  # 正在跑、要随引擎一起结束的子进程号
_active_lock = threading.Lock()


def _stat_row(text):
    """/proc/<进程号>/stat 的一行；进程名写在括号里、里面可以有空格和括号，从最后一个右括号往后切。"""
    f = text.rpartition(")")[2].split()
    return int(text.split(None, 1)[0]), int(f[1]), int(f[2]), f[0] == "Z"


def process_table():
    """[(进程号, 父进程号, 进程组, 是不是僵尸)]；查不到回空表。Linux 读 /proc（精简系统里常常没有 ps），macOS 用 ps。"""
    if os.path.isdir("/proc/self"):
        out = []
        for name in os.listdir("/proc"):
            if not name.isdigit():
                continue
            try:
                with open("/proc/%s/stat" % name, encoding="utf-8", errors="replace") as fh:
                    out.append(_stat_row(fh.read()))
            except (OSError, ValueError, IndexError):  # 查表期间退出的
                continue
        return out
    try:
        raw = subprocess.run(["/bin/ps", "-axo", "pid=,ppid=,pgid=,stat="], stdin=subprocess.DEVNULL, capture_output=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    out = []
    for line in raw.decode("ascii", "replace").splitlines():
        f = line.split()
        if len(f) >= 4 and f[0].isdigit():
            out.append((int(f[0]), int(f[1]), int(f[2]), f[3].startswith("Z")))
    return out


def _tree_members(pid, table):
    """pid、它的全部后代、以它为组长的整组（父进程先退了、孩子改挂到 1 号名下的那些只有按组才认得出）。绝不含引擎自己。"""
    kids = {}
    for p, parent, _group, _z in table:
        kids.setdefault(parent, []).append(p)
    members, queue = [], [pid]
    while queue:
        p = queue.pop(0)
        if p not in members:
            members.append(p)
            queue += kids.get(p, [])
    if os.getpgrp() != pid:
        members += [p for p, _parent, group, _z in table if group == pid and p not in members]
    return [p for p in members if p > 1 and p != os.getpid()]


def _signal_all(pids, sig):
    for p in reversed(pids):
        try:
            os.kill(p, sig)
        except OSError:
            pass


def kill_tree(proc, grace=_TREE_GRACE_S):
    """结束一个子进程和它拉起的所有进程；返回还没停下来的进程号（正常是空列表）。

    只杀直接子进程不够：命令由外壳再起 python / npm / ffmpeg，外壳死了它们照跑，还占着端口和文件。
    macOS / Linux：先请它们退（让程序来得及收尾），过了 grace 秒还在就强制结束；Windows：taskkill /T /F。"""
    if not isinstance(proc, _POPEN):  # 测试替身：没有真进程，绝不拿它编的进程号去发信号
        proc.kill()
        return []
    pid = proc.pid
    if os.name == "nt":
        try:
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(pid)], stdin=subprocess.DEVNULL, capture_output=True, timeout=20,
                           **hidden_kwargs())
        except (OSError, subprocess.SubprocessError):
            pass
        return _reap(proc)
    members = _tree_members(pid, process_table()) or [pid]
    for sig, wait in ((signal.SIGTERM, grace), (signal.SIGKILL, 3.0)):
        _signal_all(members, sig)
        deadline = time.monotonic() + wait
        while True:
            proc.poll()
            table = process_table()
            alive = {p for p, _parent, _group, zombie in table if not zombie}
            # 收信号的当口又冒出来的后代也算进来
            members += [p for m in list(members) if m in alive for p in _tree_members(m, table) if p not in members]
            left = [p for p in members if p in alive]
            if not left or time.monotonic() >= deadline:
                break
            time.sleep(0.05)
        if not left:
            break
        members = left
    _reap(proc)
    return left


def _reap(proc):
    try:
        proc.kill()
    except OSError:
        pass
    try:
        proc.wait(timeout=5)
        return []
    except subprocess.TimeoutExpired:
        return [proc.pid]


def track_child(proc):
    """登记一个要随引擎一起结束的子进程（macOS / Linux；Windows 由作业对象管）。用完调 untrack_child。"""
    if os.name != "nt" and isinstance(proc, _POPEN):
        with _active_lock:
            _ACTIVE.add(proc.pid)


def untrack_child(proc):
    with _active_lock:
        _ACTIVE.discard(getattr(proc, "pid", None))


def stop_active_children():
    """引擎要退了：把还在跑的命令、剪辑、子代理连同它们的后代一起结束。"""
    with _active_lock:
        pids = list(_ACTIVE)
        _ACTIVE.clear()
    if not pids:
        return
    table = process_table()
    members = [p for pid in pids for p in (_tree_members(pid, table) or [pid])]
    _signal_all(members, signal.SIGKILL)


def arm_exit_cleanup():
    """macOS / Linux：引擎被要求退出（后端发 SIGTERM）或自己退出时，不留还在跑的子进程。

    Windows 靠作业对象「父死子随」；这边系统没有等价机制，后端多处是直接结束引擎这一个进程，它拉起的 ffmpeg、命令会接着跑。
    收尾后按默认方式退出，后端看到的仍是「被信号结束」。"""
    if os.name == "nt" or threading.current_thread() is not threading.main_thread():
        return

    def on_term(signum, _frame):
        stop_active_children()
        signal.signal(signum, signal.SIG_DFL)
        os.kill(os.getpid(), signum)

    try:
        import atexit

        atexit.register(stop_active_children)
        for sig in (signal.SIGTERM, signal.SIGHUP):
            if signal.getsignal(sig) == signal.SIG_DFL:
                signal.signal(sig, on_term)
    except (OSError, ValueError):
        pass


# 只关联由引擎独占的后台进程。保留一个不可继承的作业句柄到引擎退出，不干预用户自行打开的程序。
_JOB_HANDLE = None
_job_lock = threading.Lock()


def _job_handle(k32):
    import ctypes
    from ctypes import wintypes

    class _BASIC(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserMemoryLimit", ctypes.c_int64),
            ("PerJobUserMemoryLimit", ctypes.c_int64),
            ("LimitFlags", wintypes.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wintypes.DWORD),
            ("SchedulingClass", wintypes.DWORD),
        ]

    class _IOC(ctypes.Structure):
        _fields_ = [(f, ctypes.c_uint64) for f in (
            "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
            "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

    class _EXT(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", _BASIC),
            ("IoInfo", _IOC),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    info = _EXT()
    info.BasicLimitInformation.LimitFlags = 0x00002000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    k32.CreateJobObjectW.restype = wintypes.HANDLE
    handle = k32.CreateJobObjectW(None, None)
    if not handle:
        return None
    job = wintypes.HANDLE(handle)
    if not k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
        k32.CloseHandle(job)
        return None
    return job


def link_child(proc):
    """让长任务在 Windows 父引擎意外结束时随之退出。宿主不允许嵌套作业时保留超时兜底。"""
    global _JOB_HANDLE
    if os.name != "nt":
        return False
    try:
        import ctypes
        from ctypes import wintypes
        handle = getattr(proc, "_handle", None)
        if not isinstance(handle, int) or not handle:
            return False
        kernel = ctypes.WinDLL("kernel32")
        with _job_lock:
            if _JOB_HANDLE is None:
                _JOB_HANDLE = _job_handle(kernel)
        return bool(_JOB_HANDLE and kernel.AssignProcessToJobObject(_JOB_HANDLE, wintypes.HANDLE(handle)))
    except (AttributeError, OSError, TypeError, ImportError, ValueError):
        return False


def _communicate_active(child, timeout, progress):
    """普通程序仍按总时间退出。可观察的编码任务只在实际进度前进时重新计时。"""
    if progress is None or not timeout or timeout <= 0:
        return child.communicate(timeout=timeout)
    interval = min(20.0, max(0.05, timeout / 4))
    deadline = time.monotonic() + timeout
    while True:
        remaining = max(0.001, deadline - time.monotonic())
        try:
            return child.communicate(timeout=min(interval, remaining))
        except subprocess.TimeoutExpired as exc:
            if progress():
                deadline = time.monotonic() + timeout
            elif time.monotonic() >= deadline:
                exc.timeout = timeout
                raise


def _run_linked(cmd, *, timeout=None, check=False, progress=None, **kw):
    """与 run(capture_output=True) 一致，启动后立即与引擎绑定。回收超时任务和它的两个输出管道。"""
    # Windows 满载时，强制降级会让 ffprobe 和短转码长时间拿不到时间片。
    # 由 media_budget 限制并发和线程数，保留调用方原有标志及默认的隐藏窗口行为。
    with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **hidden_kwargs(kw)) as child:
        link_child(child)
        track_child(child)
        if os.name != "nt":
            try:
                os.setpriority(os.PRIO_PROCESS, child.pid, 10)
            except OSError:
                pass
        try:
            stdout, stderr = _communicate_active(child, timeout, progress)
        except subprocess.TimeoutExpired as exc:
            kill_tree(child)  # PATH 里的 ffmpeg 可能只是个启动壳：只结束壳的话，真正的那个还攥着输出管道，下面会一直等
            exc.stdout, exc.stderr = child.communicate()
            raise
        except BaseException:
            child.kill()
            child.wait()
            raise
        finally:
            untrack_child(child)
        result = subprocess.CompletedProcess(cmd, child.returncode, stdout, stderr)
        if check:
            result.check_returncode()
        return result


def _no_inherited_stdin(kw):
    """子进程默认读不到引擎的标准输入：那是后端往引擎发对话请求的管道，命令里一个不带文件的 python / sort / cat
    就会把下一轮请求读走，自己也一直等到超时。真要喂输入的（input= 或 stdin=）照旧。"""
    if "stdin" not in kw and kw.get("input") is None:
        kw["stdin"] = subprocess.DEVNULL
    return kw


def _run_tree(cmd, *, timeout=None, **kw):
    """跑一条命令，超时就结束整棵进程树；没停干净的进程号记在异常的 survivors 上。输出由调用方接到文件里（不接管道）。"""
    kw = _no_inherited_stdin(hidden_kwargs(kw))
    if os.name != "nt":
        kw.setdefault("start_new_session", True)  # 自成一组才认得全；也读不到终端，问口令的命令当场报错而不是干等
    child = subprocess.Popen(cmd, **kw)
    track_child(child)
    try:
        code = child.wait(timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        exc.survivors = kill_tree(child)
        raise
    except BaseException:
        kill_tree(child, grace=0.2)
        raise
    finally:
        untrack_child(child)
    return subprocess.CompletedProcess(cmd, code)


def run(cmd, *, bind_lifetime=False, whole_tree=False, **kw):
    _policy_gate(cmd)
    if whole_tree:
        return _run_tree(cmd, **kw)
    if bind_lifetime:
        if not kw.pop("capture_output", False):
            raise ValueError("绑定生命周期的后台处理需要接收进程输出")
        return _run_linked(cmd, **_no_inherited_stdin(kw))
    return subprocess.run(cmd, **_no_inherited_stdin(hidden_kwargs(kw)))


def popen(cmd, **kw):
    _policy_gate(cmd)
    return subprocess.Popen(cmd, **_no_inherited_stdin(hidden_kwargs(kw)))
