"""
微信 4.x 本地库解密（接入层·平台专属）。

工作原理（与开发文档一致，只讲原理、不展开敏感细节）：微信本地库用 SQLCipher 加密，
读取所需的密钥只有在「本人微信正在运行且已登录」时才存在于其进程内存里。本模块在该前提下，
从微信进程内存中找出这把密钥，再按 SQLCipher4 的页式结构把库解密成可读的标准 SQLite。

要点：
  · 密钥按「库文件首页的盐」与「内存中扫到的盐」配对，确保每个库用对自己的密钥；
  · 密钥全程只在内存，绝不打印、绝不落盘、绝不外传；
  · 解密产物默认只写进调用方给的临时工作目录，用完即弃（清理由上层负责）。

本实现移植自本机已验证可用的旧版导出脚本（曾成功解密并提取 14.5 万条消息），未改动其加解密算法。
仅支持 Windows / 微信 4.x（v4）。其它平台或版本由各自接入层另行实现。
"""
from __future__ import annotations

import ctypes
import hashlib
import hmac
import os
import re
import struct
import sys
from ctypes import wintypes
from typing import Optional

try:
    from Cryptodome.Cipher import AES
except Exception:  # pragma: no cover
    AES = None  # 解密时再报错，定位/扫描阶段不依赖它


# ── SQLCipher4 参数（微信 4.x 实测值）────────────────────────────────────────
PAGE_SIZE = 4096
SALT_SIZE = 16
IV_SIZE = 16
HMAC_SIZE = 64
KEY_SIZE = 32
RESERVE = ((IV_SIZE + HMAC_SIZE + 15) // 16) * 16
SQLITE_HEADER = b"SQLite format 3\x00"

# ── Windows 进程内存读取常量 ─────────────────────────────────────────────────
PROCESS_QUERY_INFORMATION = 0x0400
PROCESS_VM_READ = 0x0010
MEM_COMMIT = 0x1000
MEM_PRIVATE = 0x20000
PAGE_NOACCESS = 0x01
PAGE_GUARD = 0x100
_WRITABLE_PROTECT = {0x04, 0x08, 0x40, 0x80}  # RW / WriteCopy / ExecRW / ExecWriteCopy


class _MEMORY_BASIC_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BaseAddress", ctypes.c_void_p),
        ("AllocationBase", ctypes.c_void_p),
        ("AllocationProtect", ctypes.c_ulong),
        ("RegionSize", ctypes.c_size_t),
        ("State", ctypes.c_ulong),
        ("Protect", ctypes.c_ulong),
        ("Type", ctypes.c_ulong),
    ]


def _win_api():
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k.OpenProcess.restype = wintypes.HANDLE
    k.ReadProcessMemory.argtypes = [
        wintypes.HANDLE, wintypes.LPCVOID, wintypes.LPVOID,
        ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t),
    ]
    k.ReadProcessMemory.restype = wintypes.BOOL
    k.VirtualQueryEx.argtypes = [
        wintypes.HANDLE, wintypes.LPCVOID,
        ctypes.POINTER(_MEMORY_BASIC_INFORMATION), ctypes.c_size_t,
    ]
    k.VirtualQueryEx.restype = ctypes.c_size_t
    k.CloseHandle.argtypes = [wintypes.HANDLE]
    k.CloseHandle.restype = wintypes.BOOL
    return k


def _read_memory(k, handle, address, size):
    buf = ctypes.create_string_buffer(size)
    n = ctypes.c_size_t(0)
    ok = k.ReadProcessMemory(handle, ctypes.c_void_p(address), buf, size, ctypes.byref(n))
    if not ok:
        return b""
    return buf.raw[: n.value]


def _iter_regions(k, handle):
    mbi = _MEMORY_BASIC_INFORMATION()
    address = 0
    while k.VirtualQueryEx(handle, ctypes.c_void_p(address), ctypes.byref(mbi), ctypes.sizeof(mbi)):
        base = mbi.BaseAddress or 0
        size = mbi.RegionSize
        protect = mbi.Protect
        if mbi.State == MEM_COMMIT and not (protect & PAGE_NOACCESS) and not (protect & PAGE_GUARD):
            yield base, size
        nxt = base + size
        if nxt <= address:
            break
        address = nxt


def _iter_writable_private(k, handle):
    """只枚举『可写的私有已提交』内存区域——数据库密钥就活在这种堆里。"""
    mbi = _MEMORY_BASIC_INFORMATION()
    address = 0
    while k.VirtualQueryEx(handle, ctypes.c_void_p(address), ctypes.byref(mbi), ctypes.sizeof(mbi)):
        base = mbi.BaseAddress or 0
        size = mbi.RegionSize
        if (mbi.State == MEM_COMMIT and mbi.Type == MEM_PRIVATE
                and (mbi.Protect & 0xFF) in _WRITABLE_PROTECT
                and not (mbi.Protect & PAGE_NOACCESS) and not (mbi.Protect & PAGE_GUARD)):
            yield base, size
        nxt = base + size
        if nxt <= address:
            break
        address = nxt


# 暴力校验法用的块大小：每个并行任务最多读这么多字节（带 KEY_SIZE 重叠防跨块漏检）。
_BRUTE_CHUNK = 8 * 1024 * 1024


def _plan_brute_tasks(pids: list[int], reference_first_page: bytes, step: int,
                      writable_only: bool) -> list[tuple]:
    """枚举待扫描的内存块清单（不读内容，只列 pid/base/size），供并行 worker 各自去读。"""
    tasks: list[tuple] = []
    k = _win_api()
    for pid in pids:
        h = k.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
        if not h:
            continue
        try:
            regions = _iter_writable_private(k, h) if writable_only else _iter_regions(k, h)
            for base, size in regions:
                off = 0
                while off < size:
                    csize = min(_BRUTE_CHUNK, size - off)
                    read_size = min(csize + KEY_SIZE, size - off)  # 重叠，防密钥跨块
                    tasks.append((pid, base + off, read_size, reference_first_page, step))
                    off += csize
        finally:
            k.CloseHandle(h)
    return tasks


def _scan_block_for_key(task: tuple) -> Optional[bytes]:
    """单个内存块的暴力校验：滑窗 32 字节，先用一次 AES 块快速预筛（解出的明文须含 SQLite 头特征字节），
    通过预筛者再做一次完整 HMAC 终判。预筛把每个候选的代价从 ~63 个 SHA512 块降到 ~1 个 AES 块。"""
    pid, base, size, first_page, step = task
    if AES is None:
        return None
    k = _win_api()
    h = k.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
    if not h:
        return None
    try:
        data = _read_memory(k, h, base, size)
    finally:
        k.CloseHandle(h)
    if not data or len(data) < KEY_SIZE:
        return None
    mac_salt = bytes(x ^ 0x3A for x in first_page[:SALT_SIZE])
    body = first_page[SALT_SIZE:PAGE_SIZE - RESERVE + IV_SIZE]
    expected = first_page[PAGE_SIZE - RESERVE + IV_SIZE:PAGE_SIZE - RESERVE + IV_SIZE + HMAC_SIZE]
    iv = first_page[PAGE_SIZE - RESERVE:PAGE_SIZE - RESERVE + IV_SIZE]
    c0 = first_page[SALT_SIZE:SALT_SIZE + 16]  # 首页第一段密文（对应原库偏移 16~31）
    tail = struct.pack("<I", 1)
    new_aes = AES.new
    pbkdf2 = hashlib.pbkdf2_hmac
    n = len(data) - KEY_SIZE
    j = 0
    while j <= n:
        cand = data[j:j + KEY_SIZE]
        # 预筛：用候选密钥解首页第一段密文，明文须是标准 SQLite 头尾部（页大小 4096、保留区 80、负载分数 40/20/20）
        p0 = new_aes(cand, AES.MODE_CBC, iv).decrypt(c0)
        if p0[0] == 0x10 and p0[1] == 0x00 and p0[4] == 0x50 and p0[5] == 0x40 and p0[6] == 0x20 and p0[7] == 0x20:
            mac_key = pbkdf2("sha512", cand, mac_salt, 2, KEY_SIZE)
            mac = hmac.new(mac_key, body, hashlib.sha512)
            mac.update(tail)
            if mac.digest() == expected:
                return cand
        j += step
    return None


def find_raw_key(pids: list[int], reference_first_page: bytes,
                 step: int = 8, workers: int | None = None) -> Optional[bytes]:
    """版本无关的稳健取钥：在微信进程内存里暴力校验，找出能解开参考库首页的 32 字节 raw key。

    不依赖任何易失字面量（不同微信版本/时机都可能没有 x'...' 这种 SQL 字面量），
    只依赖『微信在跑时密钥必驻留内存』这一事实。先扫『可写私有堆』（命中率最高、量最小），
    扫不到再放宽到全部可读区域；用多核并行，一旦校验通过立刻收工。

    返回找到的 raw key（bytes，32 字节），找不到返回 None。
    """
    if sys.platform != "win32" or not pids:
        return None
    if len(reference_first_page) < PAGE_SIZE:
        return None

    import multiprocessing as _mp

    if workers is None:
        workers = max(2, min(24, (os.cpu_count() or 4)))

    for writable_only in (True, False):  # 先窄后宽：可写私有堆 → 全部可读区域
        tasks = _plan_brute_tasks(pids, reference_first_page, step, writable_only)
        if not tasks:
            continue
        # 任务很少时不值得起进程池
        if len(tasks) <= 2 or workers <= 1:
            for t in tasks:
                key = _scan_block_for_key(t)
                if key:
                    return key
            continue
        with _mp.Pool(processes=min(workers, len(tasks))) as pool:
            try:
                for key in pool.imap_unordered(_scan_block_for_key, tasks):
                    if key:
                        pool.terminate()
                        return key
            finally:
                pool.close()
                pool.join()
    return None


def scan_raw_keys(pids: list[int]) -> dict[bytes, tuple[bytes, str]]:
    """扫描微信进程内存，找出所有候选 raw key。返回 {盐: (密钥, 十六进制)}。

    微信把「密钥+盐」以 SQLite 字面量 x'<96 个十六进制字符>' 的形态留在内存里
    （前 64 位是 32 字节密钥，后 32 位是 16 字节盐）。按盐归档，供按库配对。
    """
    if sys.platform != "win32":
        return {}
    k = _win_api()
    pattern = re.compile(rb"x'([0-9A-Fa-f]{96})'")
    found: dict[bytes, tuple[bytes, str]] = {}
    for pid in pids:
        handle = k.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
        if not handle:
            continue
        try:
            for base, size in _iter_regions(k, handle):
                offset = 0
                tail = b""
                while offset < size:
                    chunk = min(8 * 1024 * 1024, size - offset)
                    data = _read_memory(k, handle, base + offset, chunk)
                    if data:
                        blob = tail + data
                        if b"x'" in blob:
                            for m in pattern.finditer(blob):
                                hexv = m.group(1).decode("ascii").lower()
                                key = bytes.fromhex(hexv[:64])
                                salt = bytes.fromhex(hexv[64:])
                                found.setdefault(salt, (key, hexv))
                        tail = blob[-128:]
                    offset += chunk
        finally:
            k.CloseHandle(handle)
    return found


def _verify_raw_key(raw_key: bytes, first_page: bytes) -> bool:
    if len(first_page) < PAGE_SIZE:
        return False
    salt = first_page[:SALT_SIZE]
    mac_salt = bytes(x ^ 0x3A for x in salt)
    mac_key = hashlib.pbkdf2_hmac("sha512", raw_key, mac_salt, 2, KEY_SIZE)
    mac = hmac.new(mac_key, first_page[SALT_SIZE : PAGE_SIZE - RESERVE + IV_SIZE], hashlib.sha512)
    mac.update(struct.pack("<I", 1))
    expected = first_page[PAGE_SIZE - RESERVE + IV_SIZE : PAGE_SIZE - RESERVE + IV_SIZE + HMAC_SIZE]
    return mac.digest() == expected


def _decrypt_page(raw_key: bytes, page: bytes, page_number: int, db_salt: bytes) -> bytes:
    if len(page) < PAGE_SIZE:
        return page
    offset = SALT_SIZE if page_number == 1 else 0
    mac_salt = bytes(x ^ 0x3A for x in db_salt)
    mac_key = hashlib.pbkdf2_hmac("sha512", raw_key, mac_salt, 2, KEY_SIZE)
    mac = hmac.new(mac_key, page[offset : PAGE_SIZE - RESERVE + IV_SIZE], hashlib.sha512)
    mac.update(struct.pack("<I", page_number))
    expected = page[PAGE_SIZE - RESERVE + IV_SIZE : PAGE_SIZE - RESERVE + IV_SIZE + HMAC_SIZE]
    if mac.digest() != expected:
        raise ValueError(f"HMAC 校验失败 page {page_number}")
    iv = page[PAGE_SIZE - RESERVE : PAGE_SIZE - RESERVE + IV_SIZE]
    cipher = AES.new(raw_key, AES.MODE_CBC, iv)
    decrypted = cipher.decrypt(page[offset : PAGE_SIZE - RESERVE])
    if page_number == 1:
        return SQLITE_HEADER + decrypted + page[PAGE_SIZE - RESERVE :]
    return decrypted + page[PAGE_SIZE - RESERVE :]


def decrypt_db(raw_key: bytes, src: str, dst: str) -> None:
    """用 raw_key 把单个加密库 src 解密成标准 SQLite 写到 dst。"""
    if AES is None:
        raise RuntimeError("缺少解密依赖（pycryptodomex）。")
    os.makedirs(os.path.dirname(dst) or ".", exist_ok=True)
    with open(src, "rb") as f:
        first_page = f.read(PAGE_SIZE)
    db_salt = first_page[:SALT_SIZE]
    if not _verify_raw_key(raw_key, first_page):
        raise ValueError(f"密钥未通过校验：{os.path.basename(src)}")
    with open(src, "rb") as fin, open(dst, "wb") as fout:
        page_number = 1
        while True:
            page = fin.read(PAGE_SIZE)
            if not page:
                break
            if len(page) < PAGE_SIZE or all(b == 0 for b in page):
                fout.write(page)
            else:
                fout.write(_decrypt_page(raw_key, page, page_number, db_salt))
            page_number += 1


def _salt_of(db_path: str) -> bytes:
    with open(db_path, "rb") as f:
        return f.read(SALT_SIZE)


def decrypt_files(db_paths: list[str], keys_by_salt: dict[bytes, tuple[bytes, str]], out_dir: str) -> dict[str, str]:
    """把一批加密库解密到 out_dir。返回 {原路径: 解密后路径}；取不到密钥的库跳过并记录。"""
    result: dict[str, str] = {}
    for src in db_paths:
        try:
            salt = _salt_of(src)
        except OSError:
            continue
        item = keys_by_salt.get(salt)
        if not item:
            continue  # 这个库没配到密钥（上层会据缺失情况提示）
        raw_key, _ = item
        dst = os.path.join(out_dir, os.path.basename(src))
        try:
            decrypt_db(raw_key, src, dst)
            result[src] = dst
        except Exception:
            continue
    return result


def _first_page_of(db_path: str) -> bytes:
    with open(db_path, "rb") as f:
        return f.read(PAGE_SIZE)


def acquire_keys(pids: list[int], db_paths: list[str], wait_seconds: float = 0.0,
                 poll_interval: float = 2.0, brute_fallback: bool = True,
                 on_status=None, pid_provider=None) -> set[bytes]:
    """取数据库密钥（一组通过校验的 raw key）。

    关键前提：密钥只有在『微信在运行、且有打开着的库连接』时才驻留其进程内存——也就是用户
    刚用过微信、刚点开过聊天的时候。空闲很久后微信会松开连接，内存里就没有密钥了。

    取钥流程（先快后稳）：
      1) 已验证的 x' 字面量法：微信开库时会在内存留下 PRAGMA key='x'…'' 这串，直接捞（最快）。
      2) 等待窗口：wait_seconds 内每隔 poll_interval 反复扫，等用户在微信里点开任意聊天
         （触发一次库访问），密钥随即出现即收。
      3) 暴力校验兜底：窗口内仍取不到，再扫内存逐 32 字节用库首页 HMAC 校验——这一步不依赖任何
         SQL 字面量，专为『将来某版微信改用 C 接口下钥、内存里不再有 x' 串』兜底。

    pid_provider：可选回调，每轮轮询前调用以拿到『当前』微信进程号。最可靠的取钥触发是『重启微信』
    （登录瞬间给所有库重新开锁、密钥必驻留内存），但重启后进程号会变；有了它，等待窗口里就能跟上
    新进程、在用户重启微信的那一刻抓到钥，不必预先掐准时机。不传则一直用初始 pids。

    一个账号通常只有一把钥，能解开自己名下所有库。返回去重后的候选密钥集合。
    """
    import time
    refs: list[bytes] = []
    for p in db_paths:
        try:
            fp = _first_page_of(p)
            if len(fp) >= PAGE_SIZE:
                refs.append(fp)
        except OSError:
            continue
    if not refs:
        return set()

    def _cur_pids() -> list[int]:
        if pid_provider:
            try:
                live = pid_provider()
                if live:
                    return list(live)
            except Exception:
                pass
        return pids

    def _from_literals(cur_pids: list[int]) -> set[bytes]:
        keys: set[bytes] = set()
        for _salt, (key, _hex) in scan_raw_keys(cur_pids).items():
            if any(_verify_raw_key(key, fp) for fp in refs):
                keys.add(key)
        return keys

    deadline = time.time() + max(0.0, wait_seconds)
    attempt = 0
    last_pids = pids
    while True:
        attempt += 1
        last_pids = _cur_pids()
        keys = _from_literals(last_pids)
        if keys:
            return keys
        remain = deadline - time.time()
        if remain <= 0:
            break
        if on_status:
            on_status(attempt, remain)
        time.sleep(min(poll_interval, remain))

    if brute_fallback:
        if on_status:
            on_status(-1, 0.0)  # 约定：-1 表示进入暴力校验兜底
        key = find_raw_key(_cur_pids(), refs[0])
        if key:
            return {key}
    return set()


def decrypt_files_with_keys(db_paths: list[str], candidate_keys, out_dir: str) -> dict[str, str]:
    """用候选密钥集解一批库：每个库各自挑一把能通过其首页校验的钥来解（一钥通常通用全库）。
    返回 {原路径: 解密后路径}；没有任何候选钥能解开的库跳过。"""
    keys = list(candidate_keys)
    result: dict[str, str] = {}
    for src in db_paths:
        try:
            first = _first_page_of(src)
        except OSError:
            continue
        use = next((kk for kk in keys if _verify_raw_key(kk, first)), None)
        if not use:
            continue
        dst = os.path.join(out_dir, os.path.basename(src))
        try:
            decrypt_db(use, src, dst)
            result[src] = dst
        except Exception:
            continue
    return result
