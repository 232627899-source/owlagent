# -*- coding: utf-8 -*-
"""对话与 RPA 共用的 CapabilityPermit 安装、校验和轮末清理。"""
import os

from .tooling import policy


class CapabilityPermitError(ValueError):
    pass


def _refresh_file_lease(job, key):
    """只向同机服务索取当前轮的截止时间。此连接不使用代理、不跟随重定向、不接收路径。"""
    import http.client
    import json
    from .procutil import internal_secret

    secret = internal_secret()
    if not secret:
        return None
    port = int(os.environ.get("OWLAGENT_PORT") or "8787")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=4)
    try:
        conn.request("POST", "/api/engine-internal/renew-files",
                     body=json.dumps({"job": job, "key": key}).encode("utf-8"),
                     headers={"Content-Type": "application/json", "X-OwlAgent-Internal": secret})
        with conn.getresponse() as result:
            if result.status != 200:
                return None
            return json.loads(result.read(256))["expires_at"]
    finally:
        conn.close()


def delegated_pipe():
    return os.environ.get("OWLAGENT_SUBAGENT") == "1" and os.environ.get("OWLAGENT_FILE_PIPE") == "1"


def _parent_deadline():
    """管道仅由父进程持有。没有回复、格式异常或拒绝均由 policy 按过期处理。"""
    import sys
    from .cli import _emit

    if sys.stdin.closed:
        return None
    # 第一行请求已读完，只有本次发问之后父进程才会写回期限。静默父进程不能锁住所有文件操作。
    fd = sys.stdin.fileno()
    _emit({"type": "parent_file_deadline"})
    until = _read_deadline(fd, 8)
    if until is None:
        sys.stdin.close()  # 超时后的迟到回复不能被下次请求认领。
    return until


def _read_deadline(fd, timeout):
    import time

    # Windows 3.10/3.11 不支持对管道调用 os.set_blocking。先看可读字节数，
    # 只有当前线程读父管道，没数据就等下一次检查，绝不在 read 上无限等待。
    if os.name == "nt":
        import msvcrt
        from _winapi import PeekNamedPipe

        handle = msvcrt.get_osfhandle(fd)
    else:
        os.set_blocking(fd, False)
    expires = time.monotonic() + timeout
    reply = bytearray()
    while time.monotonic() < expires and len(reply) < 32:
        try:
            size = 32 - len(reply)
            if os.name == "nt":
                size = min(size, PeekNamedPipe(handle, 0)[0])
                if not size:
                    time.sleep(.04)
                    continue
            block = os.read(fd, size)
        except BlockingIOError:
            time.sleep(.04)
            continue
        except OSError:
            return None
        if not block:
            return None
        reply.extend(block)
        if b"\n" in reply:
            return int(reply[:-1]) if reply.endswith(b"\n") and reply[:-1].isdigit() else None
    return None


def apply_capability_permit(req):
    permit = req.get("capabilityPermit") if isinstance(req, dict) else None
    permit = permit if isinstance(permit, dict) else None
    key = req.get("fileLease") if permit else None
    job = req.get("job_id") if permit else None
    if delegated_pipe() and permit and (permit.get("fs") or {}).get("enabled"):
        policy.set_permit(permit, renew_fs=_parent_deadline)
    elif isinstance(key, str) and key and isinstance(job, str) and job:
        policy.set_permit(permit, renew_fs=lambda: _refresh_file_lease(job, key))
    else:
        policy.set_permit(permit)
    return permit


def clear_capability_permit():
    policy.set_permit(None)


def apply_rpa_capability_permit(req):
    """公开 RPA 缺有效文件卡即拒；本机无卡及显式 fs.enabled=false 保持原语义。"""
    permit = apply_capability_permit(req)
    if os.environ.get("OWLAGENT_PUBLIC_MODE") != "1":
        return permit
    fs = permit.get("fs") if isinstance(permit, dict) else None
    if isinstance(fs, dict) and fs.get("enabled") is False:
        return permit
    if not isinstance(fs, dict) or fs.get("enabled") is not True:
        raise CapabilityPermitError("公开模式缺少有效文件许可，本次 RPA 未执行。")
    try:
        active = policy.permit_active()
    except (TypeError, ValueError, OverflowError):
        active = False
    if not active:
        raise CapabilityPermitError("文件许可无效或已过期，本次 RPA 未执行。")
    return permit
