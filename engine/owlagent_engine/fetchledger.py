"""网页抓取·临时进度台账（去重 + 断点续抓 + 完事自动清理）。

痛点（用户 2026-07-15 真机）：批量抓网页时爬虫「老是重复抓取、在原地打转」——反复抓同一批页面、
永远抓不完。根因＝web_fetch **无状态**：不记得抓过谁，模型一旦丢了上下文就重抓同一页；每轮对话又是
全新子进程，模块级变量天然按轮清空，连"刚抓过什么"都留不住。

对策（用户定的机制）：给每个抓取任务开一个**临时台账夹**，落在受管根下的「网页抓取临时」里——
  · 每抓成功一页就在夹里存一份 .md（正文原样），并记进「抓取索引.json」（按规整网址去重）；
  · web_fetch 抓之前先查台账：**抓过的直接跳过、不再重复联网**（这条就是"原地打转"的解药）；
  · 第二层去重（用户 2026-07-15 再提）：不单整条网址，**同一页里的内容**（典型如一级/二级评论，翻页 /
    不同入口里常重复冒出来）此前抓过的也别再重复收录——把正文按"块级换行"切成一段段，对够长的段落存一份
    指纹（「内容指纹.txt」）；下次抓到同样的段落就滤掉、只留新内容。指纹随整座临时台账一起 TTL 自动清；
  · 台账落盘、跨轮持久 → 随时能"接着上次进度继续抓"还没抓过的；
  · 另出一份人话「抓取进度.md」，用户随时能打开看抓了哪些、各多少字。
**完事自动清理**：这套是**临时**的——一旦一个抓取任务闲置超过 TTL（默认 12 小时，视作已完成/放弃），
下次一有对话就把整座临时台账夹连 .md 带索引一起删掉，绝不长期占磁盘（用户："防止不断占用磁盘空间"）。
另给 `cleanup()` 供"任务明确结束"时立刻清。

设计为**纯文件操作、零网络零模型依赖**，便于脱机把去重 / 续抓 / 原子写 / 过期清理每条都验透。
任何一步失败都**吞掉不抛、绝不假装**——台账只是加速器，坏了也绝不能拖垮正经抓取。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import time
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

from . import fsafety

# 临时台账夹名（落在受管根下·用户能打开看进度）。
_LEDGER_DIRNAME = "网页抓取临时"
_INDEX_NAME = "抓取索引.json"
_PROGRESS_NAME = "抓取进度.md"
_PAGES_DIRNAME = "pages"
_FPRINT_NAME = "内容指纹.txt"  # 已抓过的**内容块**指纹（每行一个 sha1[:16]）——治"同一页里重复的评论也别再抓"

# 只对"够长、几乎不会两条不同评论偶然逐字相同"的内容块做块级去重；更短的行（赞 / 回复 / 日期 / 纯数字 /
# 两条不同用户的短评）一律放行、绝不误删——宁可漏去一点重复，绝不错删一句新内容（用户："不偷工不谎报"）。
_MIN_BLOCK_LEN = 12

# 闲置多久算"任务已完成/放弃"→ 下次活动时自动清掉（用户："完事就删、别占磁盘"）。
# 取 12 小时：够长——同一工作时段（含午休/短暂断线）里"接着上次进度继续抓"都还认得出；
# 够短——抓完当天再一用程序就回收，绝不长期堆积。
_TTL_SECONDS = 12 * 3600


def _dir() -> Path:
    """临时台账夹（不存在则建）。取用前先扫一遍过期自动清理（幂等·极廉价）。"""
    _sweep_stale()
    d = fsafety.managed_root() / _LEDGER_DIRNAME
    try:
        d.mkdir(parents=True, exist_ok=True)
    except Exception:  # noqa: BLE001
        pass
    return d


def _index_path() -> Path:
    return _dir() / _INDEX_NAME


def progress_path() -> Path:
    """人话「抓取进度.md」的路径（供 web_fetch 在跳过重复时指给模型 / 用户看）。"""
    return _dir() / _PROGRESS_NAME


def _pages_dir() -> Path:
    p = _dir() / _PAGES_DIRNAME
    try:
        p.mkdir(parents=True, exist_ok=True)
    except Exception:  # noqa: BLE001
        pass
    return p


def normalize_url(url) -> str:
    """把网址规整成**去重键**：小写 scheme + 主机、去掉 #fragment，path/query 原样保留
    （分页常靠 query 区分，绝不能抹）。解析不出合法 http(s) → 空串（调用方按"不去重"处理）。"""
    u = (url or "").strip()
    if not u:
        return ""
    try:
        sp = urlsplit(u)
    except Exception:  # noqa: BLE001
        return ""
    if sp.scheme.lower() not in ("http", "https") or not sp.netloc:
        return ""
    return urlunsplit((sp.scheme.lower(), sp.netloc.lower(), sp.path, sp.query, ""))


def _page_name(key: str) -> str:
    """按规整网址算**确定性**文件名 `<主机>_<12位指纹>.md`——同一网址永远映到同一文件（重抓即覆盖·天然不重复堆）。"""
    h = hashlib.sha1(key.encode("utf-8", "replace")).hexdigest()[:12]
    host = ""
    try:
        host = urlsplit(key).netloc.lower()
    except Exception:  # noqa: BLE001
        host = ""
    base = re.sub(r"[^\w一-鿿.-]+", "_", host or "网页")[:40].strip("_") or "网页"
    return "%s_%s.md" % (base, h)


def _load_index() -> dict:
    try:
        p = fsafety.managed_root() / _LEDGER_DIRNAME / _INDEX_NAME
        if not p.exists():
            return {}
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:  # noqa: BLE001
        return {}


def _save_index(idx: dict) -> None:
    try:
        p = _index_path()
        tmp = p.with_name(p.name + ".tmp")
        tmp.write_text(json.dumps(idx, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, p)  # 原子替换：中途断电也不会读到半份坏索引
    except Exception:  # noqa: BLE001
        pass


def _md_header(url, truncated) -> str:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    if truncated:
        return ("# 网页正文（注意：未抓全）\n\n> 来源：%s\n> 抓取时间：%s\n"
                "> 这页超大、超出单页抓取上限，后文没读全——这里是**已抓到的部分**。\n\n---\n\n" % (url, ts))
    return "# 网页正文\n\n> 来源：%s\n> 抓取时间：%s\n\n---\n\n" % (url, ts)


def lookup(url):
    """这个网址**抓过没**？抓过且那份 .md 还在 → 返回台账条目（含 abs_file 绝对路径）；
    没抓过 / 文件已被删 / 台账已过期清空 → None（按"没抓过"处理，可正常抓）。"""
    key = normalize_url(url)
    if not key:
        return None
    _sweep_stale()  # 过期（任务闲置超 TTL）先清掉——过期台账一律按"没抓过"处理，让内容有机会刷新
    idx = _load_index()
    ent = idx.get(key)
    if not isinstance(ent, dict):
        return None
    rel = (ent.get("file") or "").strip()
    if not rel:
        return None
    abs_file = fsafety.managed_root() / rel
    try:
        if not abs_file.exists():
            return None
    except Exception:  # noqa: BLE001
        return None
    out = dict(ent)
    out["abs_file"] = str(abs_file)
    out["key"] = key
    return out


def record(url, text, *, truncated: bool = False, title: str = ""):
    """记一次**成功**抓取：正文原样存进临时夹的一份 .md，更新索引 + 刷新人话进度表。
    返回那份 .md 的 Path（失败 → None，绝不抛、绝不假装成功）。只在真抓到正文时调（空页 / 抓失败别调）。"""
    key = normalize_url(url)
    if not key:
        return None
    try:
        pages = _pages_dir()
        md_path = pages / _page_name(key)
        md_path.write_text(_md_header(url, truncated) + (text or ""), encoding="utf-8")
        root = fsafety.managed_root()
        try:
            rel = str(md_path.resolve().relative_to(root.resolve()))
        except Exception:  # noqa: BLE001
            rel = str(md_path)
        idx = _load_index()
        idx[key] = {
            "url": (url or "").strip(),
            "file": rel.replace("\\", "/"),
            "chars": len(text or ""),
            "truncated": bool(truncated),
            "title": (title or "").strip()[:120],
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
        }
        _save_index(idx)
        _write_progress(idx)
        _register_blocks(text or "")  # 顺带把这页里够长的内容块指纹登记进去（块级去重用）
        return md_path
    except Exception:  # noqa: BLE001
        return None


def _write_progress(idx: dict) -> None:
    """把索引渲染成人话「抓取进度.md」——用户随时打开就能看抓了哪些、还能接着抓。"""
    try:
        lines = [
            "# 网页抓取进度",
            "",
            "> 这里按抓取时间记着**已经抓过的网址**：抓过的会自动跳过、绝不重复联网；",
            "> 随时可以接着抓还没抓过的。抓取任务闲置超过 12 小时会自动整座清掉、不占磁盘。",
            "> 共 **%d** 个网址已抓。" % len(idx),
            "",
            "| # | 抓取时间 | 字数 | 网址 | 正文文件 |",
            "| --- | --- | --- | --- | --- |",
        ]
        rows = sorted(idx.values(), key=lambda e: e.get("time", ""))
        for i, e in enumerate(rows, 1):
            u = (e.get("url") or "").replace("|", "\\|")
            f = (e.get("file") or "").replace("|", "\\|")
            note = "（未抓全）" if e.get("truncated") else ""
            lines.append("| %d | %s | %d%s | %s | %s |" % (i, e.get("time", ""), int(e.get("chars", 0) or 0), note, u, f))
        (fsafety.managed_root() / _LEDGER_DIRNAME / _PROGRESS_NAME).write_text("\n".join(lines) + "\n", encoding="utf-8")
    except Exception:  # noqa: BLE001
        pass


# —— 内容块级去重（用户 2026-07-15）：不单整条网址抓过就跳过，**同一页里的内容**（典型如一级/二级评论，
#    常在翻页 / 不同入口里重复冒出来）此前抓过的也别再重复收录。按"块级换行"把正文切成一段段，对够长的段落
#    存 16 位指纹；下次抓到同样段落就滤掉、只留新内容。指纹文件随整座临时台账一起 TTL 自动清、绝不长期占磁盘。

def _fprint_path() -> Path:
    return _dir() / _FPRINT_NAME


def _block_fingerprint(norm_block: str) -> str:
    """规整后的内容块 → 16 位指纹。规整＝空白折叠 + 去首尾（同段落换个空白排布仍判为同一段）。"""
    return hashlib.sha1((norm_block or "").encode("utf-8", "replace")).hexdigest()[:16]


def _iter_blocks(text: str):
    """把正文按块级换行切成一段段，逐段产出（原始段, 规整段）——过滤 / 登记共用同一套切法（口径一致）。"""
    for block in (text or "").split("\n"):
        yield block, re.sub(r"\s+", " ", block).strip()


def load_seen_blocks() -> set:
    """读"此前已抓过的内容块指纹"集合（跨网页 / 跨轮判重用）。文件缺失 / 损坏 → 空集，绝不抛。"""
    seen = set()
    try:
        p = _fprint_path()
        if p.exists():
            for ln in p.read_text(encoding="utf-8").splitlines():
                ln = ln.strip()
                if ln:
                    seen.add(ln)
    except Exception:  # noqa: BLE001
        pass
    return seen


def _register_blocks(text: str) -> None:
    """把这页里够长的内容块指纹追加进指纹文件（append-only、集合内幂等）。record() 成功记一页时顺带调。失败自吞。"""
    try:
        seen = load_seen_blocks()
        add = []
        for _, norm in _iter_blocks(text):
            if len(norm) < _MIN_BLOCK_LEN:
                continue
            fp = _block_fingerprint(norm)
            if fp not in seen:
                seen.add(fp)
                add.append(fp)
        if add:
            with open(_fprint_path(), "a", encoding="utf-8") as f:
                f.write("\n".join(add) + "\n")
    except Exception:  # noqa: BLE001
        pass


def filter_seen_blocks(text: str):
    """把这页正文里**此前已抓过**的内容块（够长、几乎不会偶然逐字相同的段落，典型如一级/二级评论）滤掉，
    只留新内容。返回（新正文, 被滤掉的段数）。此前无指纹 / 无重叠 → **原样返回**、0（首抓 / 无重叠零回归）。
    铁律：只在"登记本页之前"调才对——否则会把本页自己的段落当成"已抓过"整页滤空。"""
    if not text:
        return text, 0
    seen = load_seen_blocks()
    if not seen:
        return text, 0
    out, dropped = [], 0
    for block, norm in _iter_blocks(text):
        if len(norm) >= _MIN_BLOCK_LEN and _block_fingerprint(norm) in seen:
            dropped += 1
            continue
        out.append(block)
    if not dropped:
        return text, 0
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out)).strip(), dropped


def summary() -> str:
    """一句话进度（供工具在跳过重复 / 收尾时点给模型）。空台账 → 空串。"""
    idx = _load_index()
    n = len(idx)
    if n <= 0:
        return ""
    return "（本次抓取任务已抓 %d 个网址，抓过的会自动跳过、不重复联网；进度表见「%s」。）" % (n, progress_path())


def count() -> int:
    """当前台账里已抓多少个网址（测试 / 汇报用）。"""
    return len(_load_index())


def _dir_mtime(d: Path) -> float:
    """临时台账"最后活动时间"：优先看索引文件的 mtime（每记一页都会重写它）；没索引就看夹本身。取不到→0。"""
    try:
        idx = d / _INDEX_NAME
        if idx.exists():
            return idx.stat().st_mtime
        return d.stat().st_mtime
    except Exception:  # noqa: BLE001
        return 0.0


def _sweep_stale() -> bool:
    """过期自动清理：临时台账闲置超过 TTL（视作任务已完成/放弃）→ 整座夹连 .md 带索引一起删掉，返回是否真删了。
    正在抓的任务索引 mtime 是新的 → 不动（续抓不受影响）。任何异常都吞掉（清理失败绝不能拖垮抓取）。"""
    try:
        d = fsafety.managed_root() / _LEDGER_DIRNAME
        if not d.exists():
            return False
        age = time.time() - _dir_mtime(d)
        if age <= _TTL_SECONDS:
            return False
        shutil.rmtree(d, ignore_errors=True)
        return True
    except Exception:  # noqa: BLE001
        return False


def sweep_stale() -> bool:
    """对外的过期清理入口（cli 每轮对话开场调一次·极廉价）：过期就清、没过期就啥也不做。"""
    return _sweep_stale()


def cleanup() -> bool:
    """任务明确结束时立刻清空整座临时台账（不看 TTL）。返回是否真删了。异常吞掉。"""
    try:
        d = fsafety.managed_root() / _LEDGER_DIRNAME
        if not d.exists():
            return False
        shutil.rmtree(d, ignore_errors=True)
        return True
    except Exception:  # noqa: BLE001
        return False
