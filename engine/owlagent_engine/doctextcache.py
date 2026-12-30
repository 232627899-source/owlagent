# -*- coding: utf-8 -*-
"""文档抽字结果的磁盘缓存。

2026-09-30 真机用量账：搜文件是最慢的一档工具（单次 266~592 秒），大头是每个
Word/PDF/幻灯片第一次遇到都要现场抽字；抽完只放在引擎进程的内存里，进程一换
（空闲回收、重启、换对话）就清零重来。这一层把抽好的文字落到应用数据根的
doc-text-cache/ 目录：进程换了、隔天再搜都直接命中；文件改过一个字（大小或
改动时间变了）键就对不上、自动作废重抽。

性质（派生数据，随时可删可重建，删了只是下次重抽）：
· 不进每日备份（后端备份排除表已登记）、不进账号改名的残留扫描；
· 条目三重封顶：单条字数、条目个数、目录总字节，满了按最久未用淘汰；
· 只存抽出的文字本身——能到这一层的只有文档类扩展名（读文件那侧的抽字入口），
  凭据类文件（.token/.json 等）根本不走这里；文件名是键的散列，看不出原文档名；
· 没有模块级可变状态（跨进程、跨轮次共享正是本意），每轮复位不需要碰它。
"""
import hashlib
import json
import os
import time

MAX_FILES = 2000                    # 条目数上限（超过就淘汰到九成）
EVICT_TO = 1800
MAX_TOTAL_BYTES = 128 * 1000 * 1000  # 目录总占用上限（淘汰到线内）
MAX_TEXT_CHARS = 2_000_000           # 单条超过这个字数就不缓存（超大文档重抽一次也就几十秒，不值得占盘）
_SWEEP_P = 16                        # 写入时按 1/16 概率抽查占用（免得每次都列目录）
_TMP_STALE_S = 3600                  # 写了一半的临时文件超过一小时还没被收走，按废弃物清掉


def _dir():
    base = (os.environ.get("OWLAGENT_APP_DATA") or "").strip()
    if not base:
        return None
    d = os.path.join(base, "doc-text-cache")
    try:
        os.makedirs(d, exist_ok=True)
        return d
    except OSError:
        return None


def _entry_path(d, key):
    path, _size, _mtime, ext, rownums = key
    h = hashlib.sha1(("%s\x00%s\x00%s" % (os.path.normcase(str(path)), ext, bool(rownums))).encode("utf-8", "replace")).hexdigest()
    return os.path.join(d, h[:24] + ".json")


def disk_get(key):
    """键命中返回抽好的文字；任何对不上 / 读不了都当没缓存（返回 None，绝不抛）。"""
    d = _dir()
    if not d:
        return None
    p = _entry_path(d, key)
    try:
        with open(p, "r", encoding="utf-8") as f:
            o = json.load(f)
    except Exception:
        return None
    if not isinstance(o, dict) or o.get("k") != list(key) or not isinstance(o.get("t"), str):
        return None
    try:
        os.utime(p, None)  # 命中即续命：文件时间＝最后使用时刻，淘汰按它排
    except OSError:
        pass
    return o["t"]


def disk_put(key, text):
    if not isinstance(text, str) or len(text) < 8 or len(text) > MAX_TEXT_CHARS:
        return
    d = _dir()
    if not d:
        return
    p = _entry_path(d, key)
    tmp = "%s.tmp-%d" % (p, os.getpid())
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"k": list(key), "t": text}, f, ensure_ascii=False)
        os.replace(tmp, p)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return
    if (time.time_ns() >> 20) % _SWEEP_P == 0:
        _sweep(d)


def _sweep(d):
    """占用抽查：条目数或总字节超线，就按最久未用删到线内；顺手清走写一半的旧临时件。"""
    try:
        names = os.listdir(d)
    except OSError:
        return
    ents = []
    total = 0
    now = time.time()
    for n in names:
        p = os.path.join(d, n)
        try:
            st = os.stat(p)
        except OSError:
            continue
        if ".tmp-" in n:
            if now - st.st_mtime > _TMP_STALE_S:
                try:
                    os.unlink(p)
                except OSError:
                    pass
            continue
        if not n.endswith(".json"):
            continue
        ents.append((st.st_mtime, st.st_size, p))
        total += st.st_size
    if len(ents) <= MAX_FILES and total <= MAX_TOTAL_BYTES:
        return
    ents.sort()
    over_n = len(ents) - EVICT_TO
    while ents and (over_n > 0 or total > MAX_TOTAL_BYTES):
        _mtime, size, p = ents.pop(0)
        try:
            os.unlink(p)
            total -= size
            over_n -= 1
        except OSError:
            continue
