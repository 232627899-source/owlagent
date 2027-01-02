# -*- coding: utf-8 -*-
"""RWR-S03 · 能力与资源边界（CapabilityPermit）：把工具可访问的 文件/网络/进程/命令 收敛为可审计授予。

铁律（文档卡）：
 · 最小范围 + 显式动作 + 过期时间；**先规范化、再比对**（路径 realpath/分隔符/大小写、网络主机名/IP 规整）；
 · 路径逃逸与**符号链接逃逸**（realpath 解到根外）一律拒；越界写入一律拒；
 · 网络仅允许授予域（严格后缀防李鬼）；**内网/回环/链路本地地址默认禁**（重定向到内网也拦在门口）；
 · 子进程必须**声明**（可执行名清单）；命令一律**参数数组**、绝不拼接字符串（参数注入从根上断）；
 · 拒绝产生去敏审计（动作/原因码/规范化后的目标摘要），绝不带资源内容；
 · 未设置许可（permit 为 None）＝该层不启用（既有红线 fsafety/net 各自照旧，零回归）；
   一旦设置（外部通道/无人值守场景）＝**fail-closed**：不在授予内的全拒。
"""
import json
import os
import re
import time
import threading
from urllib.parse import urlparse

from ..net import resolved_ips_blocked as _resolved_ips_blocked  # SSRF 判定单一真源（含 fake-IP 两全）

_audit = []
_permit = None  # None=未启用；dict=已授予（见 set_permit）


_lease_lock = threading.Lock()
_renew_fs = None
_file_deadline = 0.0


def set_permit(permit=None, *, renew_fs=None):
    """cli 注入：payload.capabilityPermit = {"expires_at":..., "fs": {...}, "net": {...}, "procs": {...}}。"""
    global _permit, _renew_fs, _file_deadline
    with _lease_lock:
        _permit = permit if isinstance(permit, dict) else None
        _renew_fs = renew_fs
        _file_deadline = 0.0
        _audit.clear()


def _expires_s():
    """过期时间统一成秒（黑盒报告 BUG-02：后端发毫秒 Date.now()、引擎按秒比——不归一就永不过期）。"""
    raw = float((_permit or {}).get("expires_at") or 0)
    return raw / 1000.0 if raw > 1e11 else raw  # >1e11 必是毫秒（秒级时间戳 2001 年才 1e9）


def permit_active():
    return isinstance(_permit, dict) and _expires_s() > time.time()


def _file_lease_active():
    """普通云端账号的长任务在原文件许可到期后才回问服务。失败保持拒绝，不触及网络、进程或一次性工具票。"""
    global _file_deadline
    if _renew_fs is None:
        return False
    with _lease_lock:
        if _renew_fs is None:
            return False
        now = time.time()
        if _file_deadline > now:
            return True
        try:
            until = float(_renew_fs()) / 1000.0
        except Exception:  # noqa: BLE001 本机服务不可达也不得扩大文件权限
            return False
        if not time.time() < until <= time.time() + 1801:
            return False
        _file_deadline = until
        return True


def _gate(seg):
    """三段统一闸：返回 None=许可启用中（继续细查）；否则直接定案 (ok, reason)。
    · 层未启用（permit 为 None）→ 直通（零回归）；
    · 许可**已过期**→ 启用的段 fail-closed（拒绝），未启用的段照旧直通（逐段灰度不变）——
      黑盒报告 BUG-02：原先过期=整层 inactive=全部段直通（fail-open），已焊死；
    · 启用中但段未启用 → 直通留痕。"""
    if not isinstance(_permit, dict):
        return True, ""
    seg_cfg = _permit.get(seg) or {}
    if not permit_active():
        if seg_cfg.get("enabled"):
            if seg == "fs" and _file_lease_active():
                return None
            return _deny(seg, "permit-expired", "")
        return _allow(seg + ".not-configured", "")
    if not seg_cfg.get("enabled"):
        return _allow(seg + ".not-configured", "")
    return None


def _deny(action, reason, target):
    _audit.append({"action": action, "decision": "denied", "reason": reason,
                   "target": str(target)[:120]})
    return False, reason


def _allow(action, target):
    _audit.append({"action": action, "decision": "allowed", "target": str(target)[:120]})
    return True, ""


def audit_trail():
    return list(_audit)


def delegate_permit(*, read, workspace=None):
    """只快照父轮已授予的能力。子任务没有续签凭据，文件期限只由父进程确认。"""
    from copy import deepcopy

    parent = _permit
    if workspace and not check_path("write", workspace)[0]:
        raise PermissionError("子任务工作区不在本轮写入许可范围内。")
    if not isinstance(parent, dict):
        return None
    child = {key: deepcopy(parent[key]) for key in ("expires_at", "net", "procs") if key in parent}
    fs = parent.get("fs") or {}
    if fs.get("enabled"):
        # 仅文件段启用时，允许父进程核对当前期限。绝不借文件续期延长其它段。
        if not permit_active() and not any((child.get(k) or {}).get("enabled") for k in ("net", "procs")):
            if _file_lease_active():
                child["expires_at"] = int(_file_deadline * 1000)
        actions = fs.get("actions") or ["read"]
        allowed = ["read"] if read and "read" in actions else []
        if workspace and "write" in actions:
            allowed.append("write")
        # check_path 对空动作列表默认授予 read，因此无动作时还要清空根目录。
        child["fs"] = {"enabled": True, "actions": allowed,
                       "roots": [normalize_path(r) for r in (fs.get("roots") or []) if r] if allowed else []}
    if parent is not _permit:
        raise PermissionError("本轮已结束，无法派发子任务。")
    return child


def project_note_allowed(path, allow_read):
    """本地项目说明属于启动上下文。受限工作区要同时满足读文件授权和本轮目录许可。"""
    scoped = ((_permit or {}).get("fs") or {}).get("enabled")
    if not allow_read and (scoped or os.environ.get("OWLAGENT_PUBLIC_MODE") == "1"):
        return False
    return (os.path.basename(path) == "项目说明.md" and not os.path.islink(path)
            and check_path("read", path)[0] and os.path.isfile(path))


def delegated_file_clock(permit):
    """子任务只能通过原管道询问同一父轮的文件截止时间，不接受路径、权限或期限。"""
    owner = _permit
    if (_renew_fs is None or not permit or not (permit.get("fs") or {}).get("roots")
            or any((permit.get(k) or {}).get("enabled") for k in ("net", "procs"))):
        return None

    def deadline():
        if owner is not _permit or permit_active() or not _file_lease_active():
            return 0
        with _lease_lock:
            return int(_file_deadline * 1000) if owner is _permit else 0

    return deadline


# ─────────────────────── 路径：逃逸/软链逃逸/越界写入 ───────────────────────
def normalize_path(p):
    """规整：绝对化+realpath（解析符号链接与 ..）+统一分隔符；不存在的前段用 abspath 兜底。"""
    p = os.path.abspath(os.path.normpath(str(p or "")))
    try:
        p = os.path.realpath(p)
    except OSError:
        pass
    return os.path.normcase(p)


def check_path(action, path):
    """action ∈ read/write/delete。授予根内的真实路径放行；逃逸（含软链解析到根外）拒绝。
    段未启用（fs.enabled 缺省/false）＝该段直通留痕（逐段灰度，不一刀切）。"""
    # 子任务的写入范围还必须与本次独立工作区取交集，主进程合并文件不受影响。
    if action != "read" and os.environ.get("OWLAGENT_SUBAGENT") == "1":
        folder = os.environ.get("OWLAGENT_FS_ROOT")
        root = normalize_path(folder) if folder else ""
        target = normalize_path(path)
        if not root or not (target == root or target.startswith(root.rstrip("\\/") + os.sep)):
            return _deny("fs." + action, "out-of-root-write", target)
    g = _gate("fs")
    if g is not None:
        ok, _why = g
        return (ok, "") if ok else (False, "许可已过期（" + action + "）")
    fs = _permit.get("fs") or {}
    roots = [normalize_path(r) for r in (fs.get("roots") or [])]
    acts = fs.get("actions") or ["read"]
    if action not in acts:
        return _deny("fs." + action, "action-not-granted", path)
    np = normalize_path(path)
    for root in roots:
        if np == root or np.startswith(root.rstrip("\\/") + os.sep):
            return _allow("fs." + action, np)
    return _deny("fs." + action, "path-escape" if action == "read" else "out-of-root-write", np)


# ─────────────────────── 网络：授予域 + 内网禁 ───────────────────────
# 判定收口到 net.resolved_ips_blocked（改一处即全链一致·principle_change_whole_chain）：
# 原先这里自写 _host_ips/_is_private_ip，与 net 的 _ip_is_blocked 是两把尺——fake-IP 形态下
# net 放行了、check_net 又拒一次（is_safe_url 里会串调 check_net），等于白改。收口后同一把尺、
# 顺带继承 net 更严的三条：坏 IP 串从严拦、0.0.0.0 也拦、IPv4-mapped IPv6 拆内层判（只增不减）。
def check_net(url):
    """仅授予域（严格后缀）可达；任何解析到内网/回环/链路本地的目标一律拒（重定向前就拦）。"""
    g = _gate("net")
    if g is not None:
        ok, _why = g
        return (ok, "") if ok else (False, "许可已过期（net）")
    net = _permit.get("net") or {}
    allow = [str(d).lower().lstrip(".") for d in (net.get("allow_domains") or [])]
    try:
        host = (urlparse(str(url)).hostname or "").lower()
    except ValueError:
        host = ""
    if not host:
        return _deny("net", "invalid-url", url)
    # 内网/回环：即便在授予域清单里也默认禁（要内网须显式 net.allow_private=true）。
    # fake-IP（VPN 虚拟地址）形态下 198.18.0.0/15 按公网处理——与 net.is_safe_url 同一把尺，绝不再拒一次。
    if not net.get("allow_private") and _resolved_ips_blocked(host):
        return _deny("net", "private-address", host)
    if host in [h.lstrip(".") for h in allow]:
        return _allow("net", host)
    for d in allow:
        if host == d or host.endswith("." + d):
            return _allow("net", host)
    return _deny("net", "domain-not-granted", host)


# ─────────────────────── 进程：声明制 + 参数数组 ───────────────────────
_SHELL_METACHARS = re.compile(r"[&|;<>\r\n`$]|%")


def check_proc(argv):
    """命令必须给**参数数组**；可执行名必须已声明；无 shell 时参数含元字符且未显式允许即拒（防注入）。"""
    g = _gate("procs")
    if g is not None:
        ok, _why = g
        return (ok, "") if ok else (False, "许可已过期（procs）")
    procs = _permit.get("procs") or {}
    if isinstance(argv, str):
        return _deny("proc", "string-command-rejected", argv)  # 字符串命令＝拼接入口，一律拒
    if not isinstance(argv, (list, tuple)) or not argv:
        return _deny("proc", "argv-required", "")
    exe = os.path.basename(str(argv[0])).lower()
    allowed = [str(a).lower() for a in (procs.get("allowed") or [])]
    if exe not in allowed:  # 空声明表＝什么都不许（fail-closed），要跑必须显式声明
        return _deny("proc", "subprocess-not-declared", exe)
    if not procs.get("allow_metachars"):
        for a in argv[1:]:
            if isinstance(a, str) and _SHELL_METACHARS.search(a):
                return _deny("proc", "arg-injection-suspected", str(a)[:60])
    return _allow("proc", exe)


def to_engine_audit_json():
    """把审计轨迹带进运行日志（去敏：动作/决定/原因/目标摘要）。"""
    return json.dumps(_audit, ensure_ascii=False)
