"""
微信「资料整理」——不靠密钥、直接从硬盘归集明文资料（用户 2026-06-19 大需求）。

为什么要这条路：聊天「正文」存在 SQLCipher 加密库里，必须趁微信在跑、从内存抓到密钥才能解密
（这一步一直卡在「活微信临门一脚」）。但微信收发的**附件本身**——图片、Word/PDF/PPT/Excel、
语音、视频——绝大多数是以**明文原件**直接躺在硬盘上的（FileStorage / msg 等目录下），根本不用解密。
本模块就走这条不依赖密钥的稳路：

  ① 归集 harvest_materials：遍历账号目录里所有明文原件，按「文档/图片/音频/视频/其它」分类，
     去重（同一份附件常被微信存好几份）后**拷贝**（绝不移动/删除原件）到用户指定位置的「微信资料整理」文件夹；
  ② 提取 extract_to_markdown：把文档类原件抽成 markdown（复用已验的 batchextract 提取层，
     Word/Excel/PPT/PDF/文本/RTF/邮件/电子书/字幕… 全支持）；音视频若装了转写大模型再出文案、
     没装就如实点名、跳过、绝不报错卡住（用户明确要求）；
  ③ 汇编：再由上层长任务把 markdown 喂给现成的「文件夹→知识库」流水线（篇18），汇编成用户要的
     知识库 Word（销售/产品知识库，十万字不限）。

本模块只做 ①②（纯文件系统逻辑、零网络零模型，可脱机验透）；③ 复用既有流水线。
全程只读源目录、只写目标文件夹；敏感文件（密钥/凭据）一律不收（过 fsafety 闸）；绝不碰微信原件。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import time
from dataclasses import dataclass, field, asdict
from pathlib import Path

from owlagent_engine import fsafety
from owlagent_engine.batchextract import _extract_one


# ── 分类：按扩展名归到「文档/图片/音频/视频/其它」，或判为内部噪声直接跳过 ───────────────
# 用户说「不限于」这几类——故已知类型各归其位，其余有正常扩展名的也照收进「其它」、绝不漏掉真资料；
# 只把微信**内部状态文件**（库/索引/缓存/锁/校验）当噪声跳过，免得几千个 .db/.crc 把资料夹淹了。
_DOC_EXTS = {
    "doc", "docx", "pdf", "ppt", "pptx", "xls", "xlsx", "csv", "txt", "md", "markdown",
    "rtf", "odt", "ods", "odp", "epub", "wps", "et", "dps",          # 含 WPS/OpenDocument/电子书
    "html", "htm", "xhtml", "mht", "mhtml", "eml", "ipynb",          # 网页存档/邮件/笔记本
    "srt", "vtt", "ass", "ssa",                                       # 字幕也算文字资料
}
_IMG_EXTS = {"jpg", "jpeg", "png", "gif", "bmp", "webp", "tiff", "tif", "heic", "heif", "svg", "ico"}
_AUDIO_EXTS = {"mp3", "wav", "m4a", "aac", "flac", "ogg", "wma", "amr", "silk", "slk", "spx", "opus"}
_VIDEO_EXTS = {"mp4", "mov", "avi", "mkv", "wmv", "flv", "webm", "m4v", "3gp", "mpg", "mpeg", "ts", "rmvb"}
_ARCHIVE_EXTS = {"zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "cab", "z"}

# 内部噪声：微信的库/预写日志/索引/缓存/锁/校验/序列化态——不是用户资料，跳过（绝不灌进资料夹）。
_JUNK_EXTS = {
    "db", "db-wal", "db-shm", "db-journal", "wal", "shm", "journal",   # SQLite/SQLCipher 库与日志
    "crc", "sig", "ldb", "sst", "log", "ini", "cfg", "dblock", "lock",  # leveldb/校验/锁/配置/日志
    "tmp", "temp", "fts", "idx", "index", "meta", "pb", "pak", "bin", "sav", "trace",
}
# .dat = 微信把图片/缩略图做了轻度异或混淆后存的专用格式（不是 SQLCipher 那种强加密）。
# 单字节异或：原图以已知图片头开头（JPEG/PNG/GIF），用「头一个字节 XOR 已知魔数」即可反推出密钥、再 XOR 回整图。
# 能还原的就收进「图片」；反推不出已知图片头的（多为新版加密 .dat / 非图片）一律安静跳过、绝不误当图片、绝不报错。
_DAT_EXT = "dat"
# (魔数前缀, 还原后扩展名)：只认 ≥3~4 个区分度高的魔数字节，把误判压到极低（宁可少还原、绝不错还原）。
_DAT_MAGICS = (
    (b"\xff\xd8\xff", "jpg"),          # JPEG
    (b"\x89PNG", "png"),               # PNG（89 50 4E 47）
    (b"GIF8", "gif"),                  # GIF
)

_CATEGORIES = ("文档", "图片", "音频", "视频", "其它")


def classify_ext(ext: str) -> str | None:
    """按扩展名（不含点、小写）归类。返回 文档/图片/音频/视频/其它，或 None＝当作内部噪声跳过。"""
    ext = (ext or "").lstrip(".").lower()
    if not ext or ext in _JUNK_EXTS or ext == _DAT_EXT:
        return None
    if ext in _DOC_EXTS:
        return "文档"
    if ext in _IMG_EXTS:
        return "图片"
    if ext in _AUDIO_EXTS:
        return "音频"
    if ext in _VIDEO_EXTS:
        return "视频"
    if ext in _ARCHIVE_EXTS:
        return "其它"
    return "其它"  # 有正常扩展名但不在已知清单 → 照收进「其它」，不漏真资料（用户：不限于这几类）


def decode_wechat_dat(data: bytes):
    """把微信 .dat 单字节异或混淆图还原成原图字节。返回 (原图bytes, 扩展名) 或 None（认不出已知图片头）。

    原理：原图以固定魔数开头（JPEG=FF D8 FF / PNG=89 50 4E 47 / GIF="GIF8"），整图被同一个字节 K 异或。
    取 K = data[0] XOR 魔数[0]，再逐字节核验整段魔数都对得上才认定，并用 K 还原整图——核验 ≥3~4 字节、
    误判概率极低；认不出的（新版加密 .dat / 非图片）返回 None，由调用方安静跳过、绝不误当图片。
    """
    if not data or len(data) < 4:
        return None
    first = data[0]
    for magic, ext in _DAT_MAGICS:
        if len(data) < len(magic):
            continue
        key = first ^ magic[0]
        if all((data[i] ^ key) == magic[i] for i in range(len(magic))):
            if key == 0:
                return bytes(data), ext              # 未混淆（极少见）：原样即图
            table = bytes(i ^ key for i in range(256))
            return data.translate(table), ext        # 整图逐字节 XOR 回去（translate 走 C、快）
    return None


def _dedup_key_bytes(data: bytes) -> tuple:
    """对**内存里的字节**算去重键，口径与 _dedup_key（对文件）逐位一致：
    这样 .dat 还原出的图，若与某张已收的明文图内容相同，必然命中同一键、不重复收。"""
    sample = 512 * 1024
    size = len(data)
    h1 = hashlib.blake2b(digest_size=16)
    h2 = hashlib.blake2b(digest_size=16)
    h1.update(data[:sample])
    if size > sample:
        h2.update(data[max(size - sample, 0):])
    return (size, h1.hexdigest(), h2.hexdigest())


# 对外稳定契约：归集根文件夹名 + 抽出的 markdown 子目录名。汇编工具
# （owlagent_engine/tools.make_knowledge_base_doc）回头要据这两个名字找料——故定为公开常量、单一真源；
# 谁日后改名字，写入端与读取端一起动（读取端 import 这里），绝不各写各的字面量致静默断链。
BASE_FOLDER = "微信资料整理"
MD_FOLDER = "提取文字"
_BASE_FOLDER = BASE_FOLDER  # 模块内沿用旧私名，零改动
_MD_FOLDER = MD_FOLDER
_ILLEGAL = '<>:"/\\|?*'


def _safe_name(name: str) -> str:
    """把文件名洗成各系统都能落盘的合法名：去控制字符、把路径非法字符换成下划线、去首尾点和空格。"""
    name = "".join(("_" if (ord(c) < 32 or c in _ILLEGAL) else c) for c in (name or ""))
    name = name.strip().strip(".")
    return name or "未命名"


def _dedup_key(path: Path, size: int) -> tuple:
    """同一份附件常被微信存好几份——用 (字节数, 头 512KB 指纹, 尾 512KB 指纹) 当去重键：
    完全相同的复制件必然命中，巨型视频也不必整文件读两遍。小文件头尾重叠＝整文件指纹、判定精确。"""
    sample = 512 * 1024
    h1 = hashlib.blake2b(digest_size=16)
    h2 = hashlib.blake2b(digest_size=16)
    with open(path, "rb") as f:
        h1.update(f.read(sample))
        if size > sample:
            f.seek(max(size - sample, 0))
            h2.update(f.read(sample))
    return (size, h1.hexdigest(), h2.hexdigest())


@dataclass
class HarvestStats:
    """归集结果（对外如实汇报的数字，绝不谎报）。"""
    source_roots: list[str] = field(default_factory=list)
    dest_dir: str = ""
    scanned: int = 0                 # 走过的文件总数
    collected: int = 0               # 实际拷进资料夹的份数
    duplicates: int = 0              # 内容重复、已收过、跳过的份数
    skipped_junk: int = 0            # 内部噪声（库/索引/缓存/无扩展名 blob）跳过
    skipped_sensitive: int = 0       # 命中敏感黑名单（密钥/凭据）一律不收
    copy_failed: int = 0             # 被占用/无权限等拷贝失败（已记数、不中断）
    dat_images: int = 0              # 见到的 .dat 微信混淆图总数（含已还原的、去重的、没认出的）
    dat_recovered: int = 0           # 其中已成功异或还原、收进「图片」的新图张数
    dat_undecodable: int = 0         # 其中认不出图片头（新版加密格式/非图片）、真还不出的张数——
                                     # 「暂未能还原」只数这些；解出来但与已收图重复（去重）的绝不混进来误报
    bytes_collected: int = 0
    by_category: dict = field(default_factory=lambda: {c: 0 for c in _CATEGORIES})
    notes: list[str] = field(default_factory=list)


def _iter_files(roots: list[str], dest_abs: str):
    """按确定序遍历各源根下的所有文件；自动跳过目标文件夹本身（防把刚拷进去的又当源收一遍）。"""
    for root in roots:
        if not root or not os.path.isdir(root):
            continue
        for dirpath, dirnames, filenames in os.walk(root):
            # 不往目标文件夹里钻（dest 可能就建在某个源根下面）——两边都取绝对路径比，相对源根也挡得住
            dirnames[:] = sorted(
                d for d in dirnames
                if os.path.normcase(os.path.abspath(os.path.join(dirpath, d))).rstrip("\\/") != dest_abs
            )
            for fn in sorted(filenames):
                yield Path(dirpath) / fn


def _seed_from_existing(base: str, seen_keys: set, used_names: dict, st: HarvestStats, records: list) -> None:
    """重跑即续传：把**已经归集在 dest 里**的文件先认领一遍——按内容算键记进 seen_keys（再遇到同内容的源文件
    就判「已收过」跳过、绝不再翻倍出 _2 副本），文件名占位进 used_names，并按文件夹里**实有的**计进
    collected / 字节 / 分类与清单。这样中途中止后再点一次「继续整理」，就是接着上次往下收剩下的，
    而不是从头把已收的重拷一遍（旧版每次重跑都把整批又拷成 _2 副本，越滚越多）。只读 dest、不改不删。"""
    for cat in _CATEGORIES:
        folder = os.path.join(base, cat)
        if not os.path.isdir(folder):
            continue
        for fn in sorted(os.listdir(folder)):
            fp = os.path.join(folder, fn)
            if not os.path.isfile(fp):
                continue
            try:
                size = os.path.getsize(fp)
                key = _dedup_key(Path(fp), size)
            except OSError:
                continue
            if key in seen_keys:
                continue
            seen_keys.add(key)
            used_names[cat].add(fn.lower())
            st.collected += 1
            st.by_category[cat] = st.by_category.get(cat, 0) + 1
            st.bytes_collected += size
            records.append({"category": cat, "name": fn, "bytes": size,
                            "mtime": _mtime(Path(fp)), "source": "（先前已归集）"})


def harvest_progress_text(e) -> str | None:
    """把 harvest_materials 的 on_event 事件翻成一句给用户看的中文进度（非 progress 事件 → None）。

    归集进度这句文案是**单一真源**：面板长任务（cli.py 的 knowledge-base）与对话工具（tools.py 的
    make_knowledge_base_doc 先归集再汇编那条）两条路都调它，绝不各写各的字面量——否则改了一处措辞另一处
    静默不同步（同一逻辑只留一处）。事件形状见 harvest_materials：{"type":"progress","scanned","collected"}。"""
    if not isinstance(e, dict) or e.get("type") != "progress":
        return None
    return f"归集资料中：已扫 {e.get('scanned', 0)} 个文件、收下 {e.get('collected', 0)} 份…"


def extract_progress_text(e) -> str | None:
    """把 extract_to_markdown / extract_materials_to_markdown 的 on_event 事件翻成中文进度（非 progress → None）。

    与 harvest_progress_text 同理作单一真源、两路共用。事件三形：文档 {"seen","written"}、
    音视频 {"media_seen","media_transcribed"}、图片 {"img_seen","img_described"}
    （有图片在识别时优先报识别进度、其次是转写——那才是慢的几段）。"""
    if not isinstance(e, dict) or e.get("type") != "progress":
        return None
    if e.get("scanpdf_page"):
        return f"识别扫描PDF「{e.get('scanpdf_name', '')}」中：第 {e.get('scanpdf_page', 0)}/{e.get('scanpdf_pages', 0)} 页…"
    if e.get("docimg_i"):  # 文档内嵌图逐张心跳（用户 2026-08-03：一份 PDF 内嵌 221 张图识图几十分钟，看门狗看得见）
        return f"识别文档插图中：「{e.get('docimg_name', '')}」第 {e.get('docimg_i', 0)}/{e.get('docimg_n', 0)} 张…"
    if e.get("img_seen"):
        return f"识别图片中：已识别 {e.get('img_described', 0)} / 已看 {e.get('img_seen', 0)} 张…"
    if e.get("media_seen"):
        if e.get("media_start"):  # 逐文件心跳（防「10 个慢文件磨 40 分钟零进展被误杀」死循环·用户 2026-08-03）
            return f"抽取文字稿中：正在处理音/视频「{e.get('media_start', '')}」…（已转写 {e.get('media_transcribed', 0)} 个）"
        return f"抽取文字稿中：已转写 {e.get('media_transcribed', 0)} 个音/视频…"
    if e.get("doc_start"):  # 文档逐文件心跳（用户 2026-08-03「知识库在跑但抽取没有增加」——大 PDF 慢读/扫描件慢识别）
        return f"抽取文字稿中：正在抽取「{e.get('doc_start', '')}」…（已看 {e.get('seen', 0)} 篇、抽出 {e.get('written', 0)} 篇）"
    return f"抽取文字稿中：已看 {e.get('seen', 0)} 篇、抽出 {e.get('written', 0)} 篇…"


def harvest_materials(source_roots, dest_root, *, on_event=None, copy: bool = True) -> HarvestStats:
    """把 source_roots 下的明文资料原件分类、去重后拷到 <dest_root>/微信资料整理/<类别>/。

    纯文件系统逻辑（不定位微信、不取密钥），便于脱机验：定位由 harvest_from_wechat 负责喂入源根。
    copy=False 时只扫描分类计数、不真落盘（供「先估个量」预览）。绝不移动/删除任何原件——只读源、只拷出。
    """
    on = on_event or (lambda e: None)
    roots = [os.path.normpath(r) for r in (source_roots or []) if r]
    base = os.path.join(dest_root, _BASE_FOLDER)
    dest_abs = os.path.normcase(os.path.abspath(base)).rstrip("\\/")
    st = HarvestStats(source_roots=list(roots), dest_dir=base)

    if not roots:
        st.notes.append("没有可归集的源目录（没找到微信数据目录）。")
        on({"type": "done", **_done_payload(st)})
        return st
    if copy:
        os.makedirs(base, exist_ok=True)

    on({"type": "start", "roots": roots, "dest": base})

    seen_keys: set = set()
    used_names: dict[str, set] = {c: set() for c in _CATEGORIES}
    records: list[dict] = []
    if copy:
        # 重跑即续传：先把已经归集在 dest 里的认领进来，这一轮只补收剩下的（不翻倍）
        _seed_from_existing(base, seen_keys, used_names, st, records)

    for p in _iter_files(roots, dest_abs):
        st.scanned += 1
        try:
            if fsafety.is_sensitive(p):
                st.skipped_sensitive += 1
                continue
            ext = p.suffix.lstrip(".").lower()
            if ext == _DAT_EXT:
                st.dat_images += 1
                if copy:
                    _try_recover_dat(p, base, used_names, seen_keys, st, records)
                continue
            cat = classify_ext(ext)
            if cat is None:
                st.skipped_junk += 1
                continue
            try:
                size = p.stat().st_size
            except OSError:
                st.skipped_junk += 1
                continue
            try:
                key = _dedup_key(p, size)
            except OSError:
                st.copy_failed += 1
                continue
            if key in seen_keys:
                st.duplicates += 1
                continue
            seen_keys.add(key)

            if copy:
                target = _place(base, cat, p.name, used_names[cat])
                try:
                    shutil.copy2(p, target)
                except Exception:  # noqa: BLE001  被占用/无权限等：记数、继续，绝不中断整轮
                    st.copy_failed += 1
                    continue
            st.collected += 1
            st.by_category[cat] += 1
            st.bytes_collected += size
            records.append({"category": cat, "name": p.name, "bytes": size,
                            "mtime": _mtime(p), "source": str(p)})
        except Exception:  # noqa: BLE001  单个坏文件（怪路径/权限等）只记数、继续，绝不拖垮整轮
            st.copy_failed += 1
        if st.scanned % 50 == 0:
            on({"type": "progress", "scanned": st.scanned, "collected": st.collected})

    if st.dat_images:
        recovered, undec = st.dat_recovered, st.dat_undecodable
        # 「暂未能还原」只数真认不出图片头的（undec），绝不把「解出来了但与已收图重复（去重）」的算进去误报。
        if recovered:
            msg = f"已从 .dat 微信图片还原 {recovered} 张、收进「图片」"
            if undec > 0:
                msg += f"；另有 {undec} 张暂未能还原（多为新版加密格式或非图片，本次未收）"
            st.notes.append(msg + "。")
        elif undec:
            st.notes.append(
                f"见到 {undec} 张 .dat 文件暂未能还原（多为新版加密格式或非图片，需另走一步解码，本次未收）。")
        # 余下情形＝.dat 都解出来了但内容与已收图片重复（已去重）：内容都在、无需另报，绝不谎称「没还原」。
    if copy:
        _write_manifest(base, st, records)
    on({"type": "done", **_done_payload(st)})
    return st


def _place(base: str, cat: str, name: str, used: set) -> str:
    """给某类别下的一份资料定一个不冲突的落盘路径：同名但不同内容的，自动加 _2/_3…，绝不互相覆盖。"""
    folder = os.path.join(base, cat)
    os.makedirs(folder, exist_ok=True)
    safe = _safe_name(name)
    stem, dot, ext = safe.rpartition(".")
    if not dot:
        stem, ext = safe, ""
    cand = safe
    n = 2
    while cand.lower() in used or os.path.exists(os.path.join(folder, cand)):
        cand = f"{stem}_{n}{('.' + ext) if ext else ''}"
        n += 1
    used.add(cand.lower())
    return os.path.join(folder, cand)


def _try_recover_dat(p: Path, base: str, used_names: dict, seen_keys: set,
                     st: "HarvestStats", records: list) -> None:
    """试着把一张 .dat 微信混淆图异或还原成真图、收进「图片」。

    能还原（认出 JPEG/PNG/GIF 头）就 XOR 回原图、按内容去重（与明文版同图不重复收）、落进「图片/」并如实计数；
    认不出的（新版加密格式 / 非图片）安静返回、绝不报错——上层照旧把它计进 dat_images（如实点名「见到了、没还原」）。
    只读源、只往 dest 写还原图，绝不动原件。"""
    try:
        with open(p, "rb") as f:
            data = f.read()
    except OSError:
        return
    out = decode_wechat_dat(data)
    if out is None:
        st.dat_undecodable += 1  # 认不出图片头（新版加密/非图片）：这才是真·「暂未能还原」
        return
    decoded, ext = out
    key = _dedup_key_bytes(decoded)
    if key in seen_keys:
        return  # 同一张图已收过（很可能明文版也在）——内容已收、不重复收，绝不当作「没还原出来」误报
    seen_keys.add(key)
    name = (Path(p.name).stem or "图片") + "." + ext
    target = _place(base, "图片", name, used_names["图片"])
    try:
        with open(target, "wb") as f:
            f.write(decoded)
    except Exception:  # noqa: BLE001  被占用/无权限等：记数、继续，绝不中断整轮
        st.copy_failed += 1
        return
    st.collected += 1
    st.dat_recovered += 1
    st.by_category["图片"] += 1
    st.bytes_collected += len(decoded)
    records.append({"category": "图片", "name": name, "bytes": len(decoded),
                    "mtime": _mtime(p), "source": str(p) + "（.dat 还原）"})


def _mtime(p: Path) -> str:
    try:
        return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(p.stat().st_mtime))
    except OSError:
        return ""


def _done_payload(st: HarvestStats) -> dict:
    return {"scanned": st.scanned, "collected": st.collected, "duplicates": st.duplicates,
            "skipped_junk": st.skipped_junk, "skipped_sensitive": st.skipped_sensitive,
            "copy_failed": st.copy_failed, "dat_images": st.dat_images,
            "dat_recovered": st.dat_recovered, "dat_undecodable": st.dat_undecodable,
            "bytes_collected": st.bytes_collected, "by_category": dict(st.by_category)}


def _human_size(n: int) -> str:
    f = float(n)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if f < 1024 or unit == "TB":
            return f"{f:.0f} {unit}" if unit == "B" else f"{f:.1f} {unit}"
        f /= 1024
    return f"{n} B"


def _write_manifest(base: str, st: HarvestStats, records: list[dict]) -> None:
    """写两份清单：清单.md（给人看的概览＋逐份明细）＋ 清单.json（给上层程序消费）。绝不谎报数字。"""
    nl = "\n"
    lines = [
        "# 微信资料整理 · 清单", "",
        f"- 生成时间：{time.strftime('%Y-%m-%d %H:%M:%S')}",
        f"- 走过文件：{st.scanned} 个",
        f"- 收进资料夹：**{st.collected} 份**（{_human_size(st.bytes_collected)}）",
        f"- 内容重复跳过：{st.duplicates} 份",
        f"- 内部噪声跳过：{st.skipped_junk} 个（微信的库/索引/缓存等，非资料）",
        f"- 敏感文件不收：{st.skipped_sensitive} 个（密钥/凭据，绝不外泄）",
    ]
    if st.copy_failed:
        lines.append(f"- 拷贝失败：{st.copy_failed} 份（多半正被占用，可稍后重跑补齐）")
    lines.append("")
    lines.append("## 各类别份数")
    for c in _CATEGORIES:
        lines.append(f"- {c}：{st.by_category.get(c, 0)} 份")
    for note in st.notes:
        lines.append("")
        lines.append("> " + note)
    lines.append("")
    lines.append("## 逐份明细")
    lines.append("")
    lines.append("| 类别 | 文件名 | 大小 | 修改时间 | 来源 |")
    lines.append("| --- | --- | --- | --- | --- |")
    for r in records:
        nm = str(r["name"]).replace("|", "/")
        src = str(r["source"]).replace("|", "/")
        lines.append(f"| {r['category']} | {nm} | {_human_size(r['bytes'])} | {r['mtime']} | {src} |")
    try:
        with open(os.path.join(base, "清单.md"), "w", encoding="utf-8") as f:
            f.write(nl.join(lines) + nl)
    except OSError:
        pass
    try:
        with open(os.path.join(base, "清单.json"), "w", encoding="utf-8") as f:
            json.dump({"stats": asdict(st), "files": records}, f, ensure_ascii=False, indent=2)
    except OSError:
        pass


# ── 适配器：定位微信账号目录 → 喂给上面的纯归集逻辑 ─────────────────────────────────
def _wechat_source_roots() -> tuple[list[str], list[str]]:
    """用 wechat_locate 找出该机上微信账号的数据目录（明文资料就散落在其中）。
    返回（源根列表, 人类可读提示）。取不到不报错——返回空列表，由上层如实告知用户。"""
    notes: list[str] = []
    try:
        from . import wechat_locate
        loc = wechat_locate.locate()
    except Exception as e:  # noqa: BLE001
        return [], [f"定位微信目录时出错：{e}"]
    roots: list[str] = []
    for acc in (loc.accounts or []):
        if acc.profile_dir and os.path.isdir(acc.profile_dir):
            roots.append(acc.profile_dir)
    if not roots:
        # 没认出账号 profile，就退一步用数据根目录兜底（至少能扫到 FileStorage 等明文资料）
        for r in (loc.data_roots or []):
            if r and os.path.isdir(r):
                roots.append(r)
    if not roots:
        notes.append("；".join(loc.messages) or "没找到微信数据目录——请告诉我微信资料所在的文件夹。")
    # 去重 + 去掉互相嵌套的根（避免重复遍历）
    roots = _dedup_roots(roots)
    return roots, notes


def _dedup_roots(roots: list[str]) -> list[str]:
    norm = []
    seen: set[str] = set()
    for r in roots:
        k = os.path.normcase(os.path.abspath(r)).rstrip("\\/")
        if k not in seen:
            seen.add(k)
            norm.append((k, r))
    out: list[str] = []
    for k, r in norm:
        if any(k != o and (k + os.sep).startswith(o + os.sep) for o, _ in norm):
            continue  # k 落在另一个根之下 → 由那个父根一并遍历，跳过
        out.append(r)
    return out


def harvest_from_wechat(dest_root, *, on_event=None) -> HarvestStats:
    """一键：定位微信账号目录 → 归集明文资料到 <dest_root>/微信资料整理/。不需要密钥。"""
    roots, notes = _wechat_source_roots()
    st = harvest_materials(roots, dest_root, on_event=on_event)
    for n in notes:
        if n not in st.notes:
            st.notes.append(n)
    return st


# ── Part ②：把归集来的「文档」原件抽成 markdown ────────────────────────────────────
@dataclass
class ExtractMdStats:
    materials_dir: str = ""
    md_dir: str = ""
    docs_seen: int = 0
    md_written: int = 0
    doc_skipped: int = 0
    media_seen: int = 0              # 见到的音/视频文件总数
    media_transcribed: int = 0       # 已转成文字稿、并入「提取文字」的音/视频数
    media_pending: int = 0           # 音视频未转写（本机没探到转写大模型，或这次没转出文字）
    img_seen: int = 0                # 见到的图片总数
    img_described: int = 0           # 已识图转成文字稿、并入「提取文字」的图片数
    img_pending: int = 0             # 图片未识别（没配能识图的对话模型/当前模型纯文本，或这张没识别出）
    skip_reasons: dict = field(default_factory=dict)
    notes: list[str] = field(default_factory=list)


# ── 图片 → markdown（用户 2026-07-22「图片格式也能转 markdown 吗」）────────────────────
# 走「用户选的对话模型」那口识图（与扫描图纸 OCR 同一个后端·值守重试·限流不丢）：
# 能识图就逐张转录图上文字+说明这是什么图，写进「提取文字」；没配/纯文本模型就如实计 pending、跳过、绝不报错。
_IMG_DESCRIBE_PROMPT = (
    "这是一张从资料文件夹里收集的图片，要做成资料库的文字记录。请："
    "① 把图片里能看清的文字**原样转录**（名称/编号/型号/数字一字不差；看不清的别编造）；"
    "② 用一两句说明这是什么（和什么产品/业务/场景相关）；"
    "③ 图里有表格/清单/规格参数的，按条列清。直接输出内容，别客套、别加「这张图片」之类的开场白。"
)
_IMG_DESCRIBE_PROMPT_SLICED = (
    "这几张图是同一张**长截图**从上到下（或从左到右）的连续切片（相邻切片有少量重叠），"
    "请把它们**按顺序拼成完整的一段**来做资料记录："
    "① 把图里能看清的文字**按顺序原样转录**（重叠处的重复内容只写一遍；名称/编号/数字一字不差；看不清的别编造）；"
    "② 用一两句说明这是什么（和什么产品/业务/场景相关）；"
    "③ 图里有表格/清单/规格参数的，按条列清。直接输出内容，别客套。"
)


_HEIC_READY = None  # pillow-heif 注册结果（None=还没试过；装了则 HEIC 也能识）


def _jpeg_data_url(img, quality: int = 85) -> str:
    import base64
    import io

    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=quality)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def _image_to_data_urls(p: Path, max_side: int = 1568):
    """图片 → [JPEG data_url]（读不出/不支持 → None）。

    长截图（微信聊天长截屏一类，长宽比 ≥2.2 且长边超 max_side）：**按长边切片**（相邻重叠 120px 防断行），
    逐片一张 data_url——整长图硬缩到 max_side 会把字压到识不出（真机隐患：长截图转录全变糊字）。
    普通图：缩到 max_side 内、单张。HEIC/HEIF 装了 pillow-heif 就支持；读不了如实 None。"""
    global _HEIC_READY
    if _HEIC_READY is None:
        try:
            import pillow_heif

            pillow_heif.register_heif_opener()
            _HEIC_READY = True
        except Exception:  # noqa: BLE001
            _HEIC_READY = False
    try:
        from PIL import Image

        img = Image.open(p)
        img.load()
        if img.mode not in ("RGB", "L"):
            img = img.convert("RGB")
        w, h = img.size
        long_side, short_side = max(w, h), min(w, h)
        if long_side > max_side and short_side > 0 and long_side / short_side >= 2.2:
            # 长截图切片（竖长沿 y 切、横长沿 x 切；每片长边 ≤ max_side、相邻重叠 120px）
            overlap = 120
            step = max_side - overlap
            out = []
            if h >= w:
                y = 0
                while y < h:
                    out.append(_jpeg_data_url(img.crop((0, y, w, min(h, y + max_side)))))
                    y += step
            else:
                x = 0
                while x < w:
                    out.append(_jpeg_data_url(img.crop((x, 0, min(w, x + max_side), h))))
                    x += step
            return out or None
        img.thumbnail((max_side, max_side))
        return [_jpeg_data_url(img)]
    except Exception:  # noqa: BLE001  坏图/svg 等 PIL 吃不了的格式：如实 None（上层计「读不出」）
        return None


def _is_tiny_image(p: Path, floor: int = 160) -> bool:
    """小图（图标/表情/贴纸）判定：长边 < floor px → True。这类图没有资料价值、专为省识别额度跳过；
    读不出尺寸的（坏图）不当小图（交给识图路径如实计「读不出」）。"""
    try:
        from PIL import Image

        with Image.open(p) as img:
            return max(img.size) < floor
    except Exception:  # noqa: BLE001
        return False


def _is_tiny_image_bytes(data: bytes, floor: int = 160) -> bool:
    """同上，对内存字节判（.dat 还原出的图用）。"""
    import io as _io

    try:
        from PIL import Image

        with Image.open(_io.BytesIO(data)) as img:
            return max(img.size) < floor
    except Exception:  # noqa: BLE001
        return False


# ── 识别结果全局缓存（2026-07-22 继续优化）────────────────────────────────
# 同一张图在「微信资料整理」和「批量整理知识库」两条流里、换目标文件夹重跑时，会被重复识别、重复烧
# 模型额度。按**内容指纹**在本机（managed_root/imgdesc_cache/）缓存识别结果：第二条流/重跑零模型调用。
# 只存成功结果（失败不缓存、下次重试）；用户换识图模型后想重识别，删掉这个缓存夹即可。
def _imgdesc_cache_dir() -> Path:
    from owlagent_engine import fsafety as _fs

    d = Path(_fs.managed_root()) / "imgdesc_cache"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _imgdesc_cache_get(key):
    """内容指纹 → 缓存的识别文字；没有/坏了 → None（绝不把坏缓存当结果）。"""
    try:
        h = hashlib.blake2b(repr(key).encode(), digest_size=16).hexdigest()
        t = (_imgdesc_cache_dir() / (h + ".txt")).read_text(encoding="utf-8")
        return t if t.strip() else None
    except Exception:  # noqa: BLE001
        return None


def _imgdesc_cache_put(key, text):
    """写入识别结果（原子替换防半截文件；写失败只静默跳过——缓存是省钱的，绝不影响主流程）。"""
    try:
        h = hashlib.blake2b(repr(key).encode(), digest_size=16).hexdigest()
        dst = _imgdesc_cache_dir() / (h + ".txt")
        tmp = dst.with_suffix(".tmp")
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, dst)
    except Exception:  # noqa: BLE001
        pass


def _describe_cached(key, p, image_describer):
    """先查缓存、没有再真识别并写缓存。返回 (text|None, reason, from_cache)。"""
    cached = _imgdesc_cache_get(key)
    if cached is not None:
        return cached, "", True
    text, reason = image_describer(p)
    if text and text.strip():
        _imgdesc_cache_put(key, text.strip())
        return text.strip(), "", False
    return None, reason, False


_DESCRIBE_WORKERS = None  # 惰性读环境变量（默认 2 路·保守不撞限流；1=回到串行）


def _describe_workers() -> int:
    global _DESCRIBE_WORKERS
    if _DESCRIBE_WORKERS is None:
        try:
            _DESCRIBE_WORKERS = max(1, min(4, int(os.environ.get("OWLAGENT_IMGDESC_WORKERS", "2"))))
        except ValueError:
            _DESCRIBE_WORKERS = 2
    return _DESCRIBE_WORKERS


def _describe_images_parallel(tasks, image_describer, on_result):
    """独立图片并发识别（2026-07-22 继续优化·整理速度）：tasks=[(describe_path, key, out, tag, display_name)]，
    有界并发（默认 2 路，保守不撞限流；限流由 _vision_describe 值守重试兜底）。
    每张完成都在**主线程**交 on_result(describe_path, key, out, tag, display_name, text, reason, from_cache) 回填
    （统计/落盘/m dd 命名不竞态、仍按内容指纹确定）。单张炸只炸那张、绝不影响其余。"""
    from concurrent.futures import ThreadPoolExecutor

    def _one(task):
        dp, key, _out, _tag, _name = task
        try:
            return task + _describe_cached(key, dp, image_describer)
        except Exception as exc:  # noqa: BLE001  普通坏图只炸该张；不可取消的模型墙钟超时必须交 KB CLI 重启进程
            if getattr(exc, "process_restart_required", False):
                raise
            return task + (None, "识图异常", False)

    if len(tasks) <= 1 or _describe_workers() <= 1:
        for task in tasks:
            on_result(*_one(task))
        return
    with ThreadPoolExecutor(max_workers=_describe_workers()) as ex:
        for done in ex.map(_one, tasks):
            on_result(*done)


def _describe_scanned_pdf(pdf_path: Path, image_describer, dpi: int = 150, on_event=None):
    """扫描型 PDF（没有可抽文字层）→ 逐页渲染、**有界并发**喂识图器，把每页文字转录拼成一篇 markdown。

    铁律：某页渲染/识别失败 → 那页如实标注「没识别出」、绝不丢页、绝不编造、绝不中断整份；
    识别出的内容**按页序**拼接（页间标页码·并发不乱序）；每页都报进度（大扫描件几十页，绝不让进度条十几分钟不动）。
    返回 (text|None, reason)。
    """
    import tempfile as _tf

    try:
        import pypdfium2 as pdfium
    except ImportError:
        return None, "缺 pypdfium2"
    try:
        pdf = pdfium.PdfDocument(str(pdf_path))
    except Exception:  # noqa: BLE001
        return None, "打不开 PDF"
    tasks = []
    tmp_cleanup = []
    failed_pages = []
    try:
        n = len(pdf)
        for i in range(n):
            try:
                img = pdf[i].render(scale=max(1.0, float(dpi) / 72.0)).to_pil().convert("RGB")
                fd, tmp_img = _tf.mkstemp(suffix=".png")
                os.close(fd)
                img.save(tmp_img, "PNG")
                tasks.append((Path(tmp_img), ("scanpdf", str(pdf_path), i), i, "", ""))
                tmp_cleanup.append(tmp_img)
            except Exception:  # noqa: BLE001  单页渲染炸：那页如实标注、不中断整份
                failed_pages.append(i)
    finally:
        pdf.close()

    results: dict[int, tuple] = {}
    total = len(tasks)

    def _page_done(dp, key, idx, _tag, _name, text, reason, _c):
        results[idx] = (text, reason)
        if on_event:
            on_event({"type": "progress", "scanpdf_page": len(results), "scanpdf_pages": total,
                      "scanpdf_name": pdf_path.name})

    try:
        if tasks:
            _describe_images_parallel(tasks, image_describer, _page_done)
    finally:
        for t in tmp_cleanup:
            try:
                os.unlink(t)
            except OSError:
                pass

    parts = []
    for i in range(n):
        if i in failed_pages:
            parts.append(f"## 第 {i + 1} 页\n\n（本页渲染失败、没识别出内容——原 PDF 这一页仍在、未动）")
            continue
        text, _r = results.get(i, (None, ""))
        if text and text.strip():
            parts.append(f"## 第 {i + 1} 页\n\n{text.strip()}")
        else:
            parts.append(f"## 第 {i + 1} 页\n\n（本页没识别出内容——可能是纯图形页或识别失败，原 PDF 这一页仍在、未动）")
    body = "\n\n".join(parts).strip()
    if not body:
        return None, "整份没识别出内容"
    return body, ""


def _iter_doc_embedded_images(p: Path):
    """从 docx/pptx/pdf 里逐个取内嵌图字节（zip 媒体夹 / pypdf 图片对象）。取不出 → 空（不阻断正文抽取）。"""
    import io as _io
    import zipfile

    ext = p.suffix.lstrip(".").lower()
    try:
        if ext in ("docx", "pptx"):
            prefix = "word/media/" if ext == "docx" else "ppt/media/"
            with zipfile.ZipFile(p) as z:
                for name in sorted(z.namelist()):
                    if name.startswith(prefix) and name.rsplit(".", 1)[-1].lower() in _IMG_EXTS:
                        try:
                            yield name.rsplit("/", 1)[-1], z.read(name)
                        except Exception:  # noqa: BLE001
                            continue
        elif ext == "pdf":
            from pypdf import PdfReader

            reader = PdfReader(_io.BytesIO(p.read_bytes()))
            for page in reader.pages:
                try:
                    for im in page.images:
                        yield im.name or "image", im.data
                except Exception:  # noqa: BLE001  单页图片取不出：只跳那页
                    continue
    except Exception:  # noqa: BLE001  文档解析异常：当没有内嵌图（正文抽取不受影响）
        return


def _describe_doc_images(p: Path, image_describer, on=None, floor: int = 160):
    """把一份文档的内嵌图逐张识图成「插图 N（图片识别）」小节。返回 (小节文本, 识别张数)。
    表情/图标类小图照样为省额度跳过；单张失败只跳那张、绝不带崩整份文档。
    ★ 逐张心跳（用户 2026-08-03 真机「抽取没有增加」）：一份产品介绍 PDF 内嵌 221 张图，
    逐张识图要磨几十分钟——原先一个事件都不发，撞 30 分钟看门狗被杀、续跑又从头识同一批
    （md 没写成就没断点·西西弗斯）。on 给了就逐张报「插图 i/N」。"""
    import tempfile as _tf

    sections = []
    described = 0
    cache_hits = 0
    _imgs = list(_iter_doc_embedded_images(p))
    _n = len(_imgs)
    for idx, (name, data) in enumerate(_imgs, start=1):
        if on:  # 逐张心跳：看门狗看得见活着、用户看得见进度
            on({"type": "progress", "docimg_name": p.name, "docimg_i": idx, "docimg_n": _n})
        if _is_tiny_image_bytes(data, floor):
            continue
        tmp_img = None
        try:
            fd, tmp_img = _tf.mkstemp(suffix="." + (name.rsplit(".", 1)[-1].lower() or "png"))
            with os.fdopen(fd, "wb") as fh:
                fh.write(data)
            text, _r, _c = _describe_cached(_dedup_key_bytes(data), Path(tmp_img), image_describer)
            if _c:
                cache_hits += 1
        except Exception:  # noqa: BLE001  单张再怎么炸也不许带崩整份
            text = None
        finally:
            if tmp_img:
                try:
                    os.unlink(tmp_img)
                except OSError:
                    pass
        if text and text.strip():
            described += 1
            sections.append(f"## 插图 {idx}（图片识别）\n\n{text.strip()}")
    return ("\n\n".join(sections), described, cache_hits)


def _video_keyframes(p: Path, n: int = 3):
    """从视频均匀抽 n 帧（25%/50%/75%…）成 JPEG 字节列表。ffmpeg 不在/抽不出 → []（不阻断转写）。"""
    import tempfile as _tf

    from owlagent_engine import procutil
    from owlagent_engine.screencut import _ffmpeg_bin

    ff = _ffmpeg_bin()  # 与剪辑、字幕同一处定位（原先自己拼路径、少退了一级目录，随包的 ffmpeg 永远找不到，视频画面悄悄丢掉）
    try:
        probe = procutil.run([ff, "-hide_banner", "-i", str(p)], capture_output=True, text=True,
                               errors="replace", timeout=60)
        m = re.search(r"Duration: (\d+):(\d+):(\d+(?:\.\d+)?)", (probe.stderr or "") + (probe.stdout or ""))
        if not m:
            return []
        dur = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
        if dur <= 0.5:
            return []
        out = []
        for k in range(1, n + 1):
            t = dur * k / (n + 1)
            fd, tmp = _tf.mkstemp(suffix=".jpg")
            os.close(fd)
            try:
                procutil.run([ff, "-y", "-ss", f"{t:.2f}", "-i", str(p), "-frames:v", "1",
                                "-q:v", "3", tmp], capture_output=True, timeout=120)
                with open(tmp, "rb") as fh:
                    data = fh.read()
                if data[:2] == b"\xff\xd8":
                    out.append(data)
            finally:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
        return out
    except Exception:  # noqa: BLE001
        return []


def _describe_video_frames(p: Path, image_describer, n: int = 3):
    """视频关键帧识图成「画面 N（视频帧识别）」小节（静音演示/宣传视频的画面也进知识库）。
    返回 (小节文本, 识别帧数)；帧级也走识别缓存（同一视频重跑/跨流不重烧）。"""
    import tempfile as _tf

    sections = []
    described = 0
    hits = 0
    for idx, data in enumerate(_video_keyframes(p, n), start=1):
        tmp_img = None
        try:
            fd, tmp_img = _tf.mkstemp(suffix=".jpg")
            with os.fdopen(fd, "wb") as fh:
                fh.write(data)
            text, _r, _c = _describe_cached(_dedup_key_bytes(data), Path(tmp_img), image_describer)
            if _c:
                hits += 1
        except Exception:  # noqa: BLE001  单帧再怎么炸也不许带崩整个视频
            text = None
        finally:
            if tmp_img:
                try:
                    os.unlink(tmp_img)
                except OSError:
                    pass
        if text and text.strip():
            described += 1
            sections.append(f"## 画面 {idx}（视频帧识别）\n\n{text.strip()}")
    return ("\n\n".join(sections), described, hits)


def make_image_describer(providers):
    """用「用户选的对话模型」造一个图片识别器 path → (text|None, reason)；造不出返回 (None, 原因人话)。

    两层如实（绝不白跑、绝不编造）：
      · 没配任何对话模型（无 baseURL+model）→ (None, "没配能识图的对话模型")；
      · 当前模型确定纯文本不识图（model_lacks_vision 白名单）→ (None, "当前模型是纯文本模型、不具备识图能力")。
    """
    usable = [p for p in (providers or []) if isinstance(p, dict) and p.get("baseURL") and p.get("model")]
    if not usable:
        return None, "没配能识图的对话模型"
    from owlagent_engine import imagedesc

    if imagedesc.model_lacks_vision(usable[0].get("model")):
        return None, "当前模型是纯文本模型、不具备识图能力（请切换到能识图的模型）"

    def describe(p: Path):
        urls = _image_to_data_urls(p)
        if not urls:
            return None, "读不出图片"
        from owlagent_engine.digest import _vision_describe

        prompt = _IMG_DESCRIBE_PROMPT_SLICED if len(urls) > 1 else _IMG_DESCRIBE_PROMPT
        text = _vision_describe(usable, "", prompt, urls)
        if not text or not str(text).strip():
            return None, "识别模型没返回内容"
        return str(text).strip(), ""

    return describe, ""


def _default_media_transcriber():
    """探本机有没有转写大模型（本地 ASR）可用：
    在跑（或没在跑但能按需自动启动——ensure_asr 会现场拉起、空闲自退省内存）→ 返回转写器
    （复用已验的 videotranscribe.transcribe_file）；
    没在跑且拉不起 / 探测出错 → 返回 None（上层据此跳过音视频、绝不报错——用户：没装识别模型就不提取）。"""
    try:
        from owlagent_engine import videotranscribe as vt
        if not vt.ensure_asr():
            return None
        return vt.transcribe_file
    except Exception:  # noqa: BLE001  探测本身出任何岔子都按「没模型」处理，绝不连累归集/抽取
        return None


def _lazy_media_transcriber():
    """★惰性转写器（2026-08-30 真机提速）：**首次真正遇到音视频文件**才探测本机 ASR（ensure_asr）。
    此前整理入口无条件预探测——资料里一个音视频都没有（纯图片/文档）也白等探测，
    后端没起时 connect 超时实测 ~4s/次（也把 80 条测试拖成 151s）。能力分毫不变：
    真有音视频时照常探测/自动拉起/转写；探测结果一次整理内缓存（绝不重复探）。"""
    state = {"probed": False, "fn": None}

    def transcribe(path, *a, **kw):
        if not state["probed"]:
            state["probed"] = True
            state["fn"] = _default_media_transcriber()
        if state["fn"] is None:
            return None, "本机没装语音识别模型，跳过音视频转写"
        return state["fn"](path, *a, **kw)

    return transcribe


def extract_to_markdown(materials_dir, *, on_event=None, max_file_mb: int = 300,
                        media_transcriber=None, image_describer=None) -> ExtractMdStats:
    """把 <materials_dir>/文档/ 里的原件逐个抽成 markdown，写到 <materials_dir>/提取文字/。
    复用 batchextract._extract_one（Word/Excel/PPT/PDF/文本/RTF/邮件/电子书/字幕… 全支持、已验）。

    音/视频：本机探到转写大模型(ASR)就逐个转成文字稿、一并写进「提取文字」；没探到就如实点名、跳过、
    绝不报错卡住（用户铁律：没装识别模型就不提取）。media_transcriber 是可注入的 path→(text|None,reason)
    转写器，缺省＝自动探测本地 ASR（便于脱机测试时注入假转写器，不触网、可定）。

    图片（用户 2026-07-22「图片格式也能转 markdown 吗」）：给了 image_describer（path→(text|None,reason)，
    通常由 make_image_describer(providers) 造）就逐张识图——转录图上文字+说明是什么图，写进「提取文字」；
    没给就如实计 img_pending、跳过、绝不报错（与音视频同一条「没模型就不提取」铁律）。

    幂等（断点重续「继续整理」·用户实机点名的坑）：md 落点按『源文件名＋内容指纹』确定，已抽过的（同名 md 已在）
    直接跳过——「继续整理」只补抽新增、绝不重抽、绝不堆 _2/_3 副本，尤其绝不重复转写音视频/重复识图（贵）。
    """
    on = on_event or (lambda e: None)
    st = ExtractMdStats(materials_dir=str(materials_dir),
                        md_dir=os.path.join(materials_dir, _MD_FOLDER))
    doc_dir = os.path.join(materials_dir, "文档")
    used: dict[str, str] = {}  # 小写 md 名 → 该名所属内容指纹（同名不同内容缀指纹岔开，落点确定、可续）
    on({"type": "start", "dir": doc_dir})

    def _bump(reason: str) -> None:
        st.skip_reasons[reason] = st.skip_reasons.get(reason, 0) + 1

    if os.path.isdir(doc_dir):
        os.makedirs(st.md_dir, exist_ok=True)
        for dirpath, dirnames, filenames in os.walk(doc_dir):
            dirnames[:] = sorted(dirnames)
            for fn in sorted(filenames):
                p = Path(dirpath) / fn
                st.docs_seen += 1
                try:
                    key = _dedup_key(p, p.stat().st_size)
                except OSError:
                    st.doc_skipped += 1
                    _bump("读不到")
                    continue
                out = _md_target(st.md_dir, p.stem, key, used)
                if os.path.exists(out):  # 断点重续：上一轮已抽过 → 跳过，绝不重抽、不堆 _2 副本
                    _bump("已抽过(跳过)")
                    continue
                # ★ 逐文件心跳（与批量整理那条流同款——大 PDF 慢读时 25 篇一报会磨出半小时零事件撞看门狗）
                on({"type": "progress", "seen": st.docs_seen, "written": st.md_written, "doc_start": p.name})
                text, reason = _extract_one(p, max_file_mb)
                _scan_tag = ""
                if (not text or not text.strip()) and p.suffix.lower() == ".pdf" and image_describer is not None:
                    # 扫描型 PDF（没有文字层）：逐页渲染喂识图器转录（扫描合同/图纸/证书也能进知识库）
                    scan_text, _sr = _describe_scanned_pdf(p, image_describer, on_event=on)
                    if scan_text and scan_text.strip():
                        text, _scan_tag = scan_text, "（扫描PDF识别）"
                        _bump("扫描PDF已识别")
                if text and text.strip():
                    _body = text.strip()
                    # 文档内嵌插图（产品图/参数截图）也识图转录、附在正文后（扫描 PDF 已按整页识别过、绝不重复烧钱）
                    if image_describer is not None and not _scan_tag and p.suffix.lstrip(".").lower() in ("docx", "pptx", "pdf"):
                        _img_sec, _img_n, _img_c = _describe_doc_images(p, image_describer, on=on)
                        if _img_n:
                            _body += "\n\n" + _img_sec
                            st.img_seen += _img_n
                            st.img_described += _img_n
                            _bump("文档内嵌图已识别")
                        if _img_c:
                            st.skip_reasons["识别缓存命中"] = st.skip_reasons.get("识别缓存命中", 0) + _img_c
                    try:
                        with open(out, "w", encoding="utf-8") as f:
                            f.write(f"# {p.name}{_scan_tag}\n\n{_body}\n")
                        st.md_written += 1
                    except OSError:
                        st.doc_skipped += 1
                        _bump("写出失败")
                else:
                    st.doc_skipped += 1
                    _bump(reason or "空文件")
                if st.docs_seen % 25 == 0:
                    on({"type": "progress", "seen": st.docs_seen, "written": st.md_written})

    # 音/视频：探到转写大模型就逐个转成文字稿、并入「提取文字」；没探到就如实点名跳过、绝不报错（用户要求）。
    # 视频的画面（2026-07-22 继续优化）：给了识图器就抽关键帧识图成「画面 N（视频帧识别）」小节——
    # 静音演示/宣传视频的画面也进知识库；转写没成/没装 ASR 时，视频仍能靠帧识别出文字稿（转写缺席如实计 pending）。
    transcriber = media_transcriber if media_transcriber is not None else _lazy_media_transcriber()  # 惰性：首遇音视频才探测（纯图片/文档整理零等待）
    media_dirs = [c for c in ("音频", "视频") if os.path.isdir(os.path.join(materials_dir, c))]
    if media_dirs and (transcriber is not None or image_describer is not None):
        os.makedirs(st.md_dir, exist_ok=True)
    for cat in media_dirs:
        label = "语音转写" if cat == "音频" else "视频转写"
        for dirpath, dirnames, filenames in os.walk(os.path.join(materials_dir, cat)):
            dirnames[:] = sorted(dirnames)
            for fn in sorted(filenames):
                p = Path(dirpath) / fn
                st.media_seen += 1
                # ★ 逐文件心跳（用户 2026-08-03 真机「批量整理知识库 9 小时没进展」）：原先每 10 个音视频才报一次
                #   进展——大视频走网盘慢读+逐帧识图，10 个慢文件能磨 40 分钟零事件，撞上 30 分钟看门狗被杀、
                #   断点重续又从头磨同一批（没成品就没断点）→ 西西弗斯死循环。改为每处理一个文件先报心跳，
                #   看门狗看得见「活着」，单文件再慢也不误杀。
                on({"type": "progress", "media_seen": st.media_seen,
                    "media_transcribed": st.media_transcribed, "media_start": fn})
                try:
                    key = _dedup_key(p, p.stat().st_size)
                except OSError:
                    st.media_pending += 1
                    _bump("读不到")
                    continue
                out = _md_target(st.md_dir, p.stem, key, used)
                if os.path.exists(out):  # 断点重续：已转写过 → 跳过，绝不重复转写（贵）、不堆 _2 副本
                    _bump("已抽过(跳过)")
                    continue
                text, reason = "", ""
                if transcriber is None:  # 没装识别模型 → 转写如实缺席（不报错、不白读音视频大文件）
                    reason = "没装识别模型"
                else:
                    try:
                        text, reason = transcriber(str(p))
                    except Exception:  # noqa: BLE001  转写器再怎么炸也不许带崩整轮（用户：绝不报错卡住）
                        text, reason = None, "转写器异常"
                _tr_ok = bool(text and text.strip())
                _body = text.strip() if _tr_ok else ""
                if cat == "视频" and image_describer is not None:
                    _vf, _vn, _vc = _describe_video_frames(p, image_describer)
                    if _vn:
                        _body = (_body + "\n\n" + _vf) if _body else _vf
                        st.img_seen += _vn
                        st.img_described += _vn
                        st.skip_reasons["视频帧已识别"] = st.skip_reasons.get("视频帧已识别", 0) + _vn
                        if _vc:
                            st.skip_reasons["识别缓存命中"] = st.skip_reasons.get("识别缓存命中", 0) + _vc
                if _tr_ok:
                    st.media_transcribed += 1
                else:
                    st.media_pending += 1  # 转写没成（没装模型/没转出）——如实计；视频有帧时 md 仍出
                if _body:
                    tag = label if _tr_ok else "视频帧识别"
                    try:
                        with open(out, "w", encoding="utf-8") as f:
                            f.write(f"# {p.name}（{tag}）\n\n{_body}\n")
                    except OSError:
                        _bump("写出失败")
                elif not _tr_ok:
                    _bump(reason or "未转出文字")
                if st.media_seen % 10 == 0:
                    on({"type": "progress", "media_seen": st.media_seen,
                        "media_transcribed": st.media_transcribed})

    # 图片：给了识图器就识图成文字稿、并入「提取文字」（有界并发·默认 2 路）；没给就如实计 pending、跳过
    img_dir = os.path.join(materials_dir, "图片")
    if os.path.isdir(img_dir):
        if image_describer is not None:
            os.makedirs(st.md_dir, exist_ok=True)
        tasks = []
        for dirpath, dirnames, filenames in os.walk(img_dir):
            dirnames[:] = sorted(dirnames)
            for fn in sorted(filenames):
                p = Path(dirpath) / fn
                if p.suffix.lstrip(".").lower() not in _IMG_EXTS:
                    continue
                st.img_seen += 1
                if image_describer is None:  # 没配能识图的模型 → 如实计待识别、跳过（绝不白读大图）
                    st.img_pending += 1
                    continue
                if _is_tiny_image(p):  # 表情/图标类小图：没有资料价值、为省识别额度跳过（如实计数）
                    _bump("小图(图标/表情)")
                    continue
                try:
                    key = _dedup_key(p, p.stat().st_size)
                except OSError:
                    st.img_pending += 1
                    _bump("读不到")
                    continue
                out = _md_target(st.md_dir, p.stem, key, used)
                if os.path.exists(out):  # 断点重续：已识别过 → 跳过，绝不重复识图（贵）
                    _bump("已抽过(跳过)")
                    continue
                tasks.append((p, key, out, "图片识别", p.name))

        def _img_done(dp, key, out, tag, name, text, reason, _c):
            if _c:
                _bump("识别缓存命中")
            if text and text.strip():
                try:
                    with open(out, "w", encoding="utf-8") as f:
                        f.write(f"# {name}（{tag}）\n\n{text.strip()}\n")
                    st.img_described += 1
                except OSError:
                    st.img_pending += 1
                    _bump("写出失败")
            else:
                st.img_pending += 1
                _bump(reason or "没识别出内容")
            on({"type": "progress", "img_seen": st.img_seen, "img_described": st.img_described})  # 逐张都报

        _describe_images_parallel(tasks, image_describer, _img_done)

    if st.media_transcribed:
        st.notes.append(f"已把 {st.media_transcribed} 个音/视频转成文字稿、并入「提取文字」。")
    if st.media_pending:
        if transcriber is None:
            st.notes.append(
                f"另有 {st.media_pending} 个音/视频未转写——本机没探到语音/视频识别大模型(ASR)，"
                f"已按你的要求跳过、未转（装好模型后再跑一遍即可出文字）。")
        else:
            st.notes.append(f"另有 {st.media_pending} 个音/视频这次没转出文字（详见跳过原因）。")
    if st.img_described:
        st.notes.append(f"已把 {st.img_described} 张图片识别成文字稿、并入「提取文字」。")
    if st.img_pending:
        if image_describer is None:
            st.notes.append(
                f"另有 {st.img_pending} 张图片未识别——当前没配能识图的对话模型（或当前模型是纯文本不识图），"
                f"已按你的要求跳过、未转（切换到能识图的模型后再跑一遍即可补出）。")
        else:
            st.notes.append(f"另有 {st.img_pending} 张图片这次没识别出内容（详见跳过原因）。")
    _tiny = st.skip_reasons.get("小图(图标/表情)", 0)
    if _tiny:
        st.notes.append(f"表情/图标类小图 {_tiny} 张未识别（这类图没有资料价值、为省识别额度跳过）。")
    _scanpdf = st.skip_reasons.get("扫描PDF已识别", 0)
    if _scanpdf:
        st.notes.append(f"其中 {_scanpdf} 份扫描型 PDF（没有文字层）已逐页识别转录成文字稿。")
    _emb = st.skip_reasons.get("文档内嵌图已识别", 0)
    if _emb:
        st.notes.append(f"其中 {_emb} 张文档内嵌插图（产品图/截图）也已识图转录。")
    _vf = st.skip_reasons.get("视频帧已识别", 0)
    if _vf:
        st.notes.append(f"其中 {_vf} 个视频关键帧（演示/宣传视频的画面）也已识图转录。")
    _chit = st.skip_reasons.get("识别缓存命中", 0)
    if _chit:
        st.notes.append(f"其中 {_chit} 张命中此前的识别结果缓存、没有重复调用模型（省钱）。")
    on({"type": "done", "docs_seen": st.docs_seen, "md_written": st.md_written,
        "doc_skipped": st.doc_skipped, "media_seen": st.media_seen,
        "media_transcribed": st.media_transcribed, "media_pending": st.media_pending,
        "img_seen": st.img_seen, "img_described": st.img_described, "img_pending": st.img_pending,
        "skip_reasons": dict(st.skip_reasons)})
    return st


def _md_target(md_dir: str, stem: str, key, used: dict) -> str:
    """给一份源文件定一个**确定**的 md 落点：同名同内容→恒同名；同名不同内容→缀内容指纹岔开。
    确定性来自内容指纹（key=_dedup_key 的返回，key[1]＝头部指纹），故每次重跑分配一致，
    可凭『目标 md 已存在』判定『已抽过』而跳过（断点重续不重抽、不堆 _2 副本）。
    「微信资料整理」(extract_to_markdown) 与「批量整理知识库」(extract_materials_to_markdown) 共用此落点规则。"""
    safe = _safe_name(stem) or "未命名"
    name = safe + ".md"
    low = name.lower()
    if low in used and used[low] != key[1]:
        name = f"{safe}~{key[1][:6]}.md"
        low = name.lower()
    used[low] = key[1]
    return os.path.join(md_dir, name)


def extract_materials_to_markdown(source_roots, dest_root, *, on_event=None,
                                  max_file_mb: int = 300, media_transcriber=None,
                                  image_describer=None) -> ExtractMdStats:
    """「批量整理知识库」专用：直接从 source_roots 里的原件抽 markdown 到 <dest_root>/提取文字/，
    **不**把原件分类拷进导出夹、**不**写「微信资料整理 · 清单」——导出夹里只留「提取文字/」(上层再汇编出 Word)。

    与「微信资料整理」面板那条（harvest_materials＋extract_to_markdown）的区别（用户 2026-06-19 实机点明
    「两个功能不要共用同一条流」「批量整理知识库不需要把原文件分类导入导出夹、只要 md＋最后的知识库 Word」）：
      · 那条要把明文原件先归集成「微信资料整理/<类别>/」留底、再从留底抽 md（导出夹里会多出一份原件副本＋清单）；
      · 这条是给「批量整理知识库」用——只读源、直接把文档/音视频抽成文字稿，绝不拷原件、绝不建「微信资料整理」夹、不写清单。

    图片（用户 2026-07-22「图片格式也能转 markdown 吗」）：给了 image_describer 就逐张识图成文字稿
    （转录图上文字+说明是什么图），没给就如实计 img_pending、跳过——与音视频同一条「没模型就不提取」铁律。

    幂等（断点重续友好·用户要的「继续整理」）：md 落点按『源文件名＋内容指纹』确定，已抽过的（同名 md 已在）
    直接跳过——「继续整理」只补抽新增、不重抽、不堆 _2 副本，尤其绝不重复转写音视频/重复识图（贵）。
    privacy：敏感文件（密钥/凭据）一律不碰（过 fsafety 闸）；.dat 混淆图单独计数、本步不抽；只读源、只写「提取文字/」。
    """
    on = on_event or (lambda e: None)
    roots = [os.path.normpath(r) for r in (source_roots or []) if r]
    md_dir = os.path.join(dest_root, _MD_FOLDER)
    st = ExtractMdStats(materials_dir=str(dest_root), md_dir=md_dir)
    dest_abs = os.path.normcase(os.path.abspath(md_dir)).rstrip("\\/")
    on({"type": "start", "dir": md_dir, "roots": roots})
    if not roots:
        st.notes.append("没有可抽取的源目录。")
        on({"type": "done", "docs_seen": 0, "md_written": 0, "doc_skipped": 0,
            "media_seen": 0, "media_transcribed": 0, "media_pending": 0, "skip_reasons": {}})
        return st

    os.makedirs(md_dir, exist_ok=True)
    transcriber = media_transcriber if media_transcriber is not None else _lazy_media_transcriber()  # 惰性：首遇音视频才探测（纯图片/文档整理零等待）
    seen_keys: set = set()
    used: dict[str, str] = {}  # 小写 md 名 → 该名所属内容指纹（同名不同内容时缀指纹岔开，确保确定、可续）

    def _bump(reason: str) -> None:
        st.skip_reasons[reason] = st.skip_reasons.get(reason, 0) + 1

    img_tasks: list = []      # 独立图片/.dat 识别任务（遍历完统一有界并发识别——整理速度）
    _tmp_cleanup: list = []   # .dat 还原出的暂存真图（识别完统一清）

    for p in _iter_files(roots, dest_abs):
        try:
            if fsafety.is_sensitive(p):
                _bump("敏感不碰")
                continue
            ext = p.suffix.lstrip(".").lower()
            if ext == _DAT_EXT:
                if image_describer is None:
                    _bump(".dat 混淆图(本步不抽)")
                    continue
                # 有识图器：先 XOR 还原成图、暂存当真图收进并发识别批（批量整理直接指到微信 FileStorage 也能收图）；
                # 认不出图片头的（新版加密/非图片）如实点名、安静跳过，绝不误当图片。
                try:
                    dec = decode_wechat_dat(p.read_bytes())
                except OSError:
                    _bump("读不到")
                    continue
                if dec is None:
                    _bump(".dat 认不出(新版加密/非图片)")
                    continue
                decoded, dext = dec
                if _is_tiny_image_bytes(decoded):  # 表情/贴纸类小 .dat：同样为省额度跳过
                    _bump("小图(图标/表情)")
                    continue
                key = _dedup_key_bytes(decoded)
                if key in seen_keys:
                    _bump("内容重复")
                    continue
                seen_keys.add(key)
                st.img_seen += 1
                out = _md_target(md_dir, p.stem, key, used)
                if os.path.exists(out):  # 断点重续：已识别过 → 跳过，绝不重复识图（贵）
                    _bump("已抽过(跳过)")
                    continue
                try:
                    import tempfile as _tf

                    fd, tmp_img = _tf.mkstemp(suffix="." + dext)
                    with os.fdopen(fd, "wb") as fh:
                        fh.write(decoded)
                    img_tasks.append((Path(tmp_img), key, out, "微信图片识别", p.name))
                    _tmp_cleanup.append(tmp_img)
                except Exception:  # noqa: BLE001  暂存失败：这张只计 pending、不连累整批
                    st.img_pending += 1
                    _bump("读不到")
                continue
            cat = classify_ext(ext)
            if cat not in ("文档", "音频", "视频", "图片"):
                # 压缩包 / 其它二进制：抽不出文字稿，跳过
                continue
            if cat == "图片" and image_describer is None:
                # 没配能识图的模型：图片如实计待识别、跳过（绝不白读大图；与音视频「没模型就不提取」同一条铁律）
                st.img_seen += 1
                st.img_pending += 1
                continue
            try:
                size = p.stat().st_size
            except OSError:
                _bump("读不到")
                continue
            try:
                key = _dedup_key(p, size)
            except OSError:
                _bump("读不到")
                continue
            if key in seen_keys:
                _bump("内容重复")
                continue
            seen_keys.add(key)
            out = _md_target(md_dir, p.stem, key, used)
            if os.path.exists(out):
                # 上一轮已抽过（断点重续）：跳过，绝不重抽、绝不重复转写音视频/重复识图
                if cat == "文档":
                    st.docs_seen += 1
                elif cat == "图片":
                    st.img_seen += 1
                else:
                    st.media_seen += 1
                _bump("已抽过(跳过)")
                continue

            if cat == "图片":
                st.img_seen += 1
                if _is_tiny_image(p):  # 表情/图标类小图：没有资料价值、为省识别额度跳过（如实计数）
                    _bump("小图(图标/表情)")
                    continue
                img_tasks.append((p, key, out, "图片识别", p.name))
                continue
            if cat == "文档":
                st.docs_seen += 1
                # ★ 逐文件心跳（用户 2026-08-03「知识库在跑但抽取文字稿没有增加」——大 PDF 走网盘慢读/扫描件
                #   逐页识图，25 篇才报一次能磨半小时零事件撞看门狗被杀、续跑又从头磨（西西弗斯）。每篇抽取前先报。
                on({"type": "progress", "seen": st.docs_seen, "written": st.md_written, "doc_start": p.name})
                text, reason = _extract_one(p, max_file_mb)
                _scan_tag = ""
                if (not text or not text.strip()) and p.suffix.lower() == ".pdf" and image_describer is not None:
                    # 扫描型 PDF（没有文字层）：逐页渲染喂识图器转录（扫描合同/图纸/证书也能进知识库）
                    scan_text, _sr = _describe_scanned_pdf(p, image_describer, on_event=on)
                    if scan_text and scan_text.strip():
                        text, _scan_tag = scan_text, "（扫描PDF识别）"
                        _bump("扫描PDF已识别")
                if text and text.strip():
                    _body = text.strip()
                    # 文档内嵌插图（产品图/参数截图）也识图转录、附在正文后（扫描 PDF 已按整页识别过、绝不重复烧钱）
                    if image_describer is not None and not _scan_tag and p.suffix.lstrip(".").lower() in ("docx", "pptx", "pdf"):
                        _img_sec, _img_n, _img_c = _describe_doc_images(p, image_describer, on=on)
                        if _img_n:
                            _body += "\n\n" + _img_sec
                            st.img_seen += _img_n
                            st.img_described += _img_n
                            _bump("文档内嵌图已识别")
                        if _img_c:
                            st.skip_reasons["识别缓存命中"] = st.skip_reasons.get("识别缓存命中", 0) + _img_c
                    try:
                        with open(out, "w", encoding="utf-8") as f:
                            f.write(f"# {p.name}{_scan_tag}\n\n{_body}\n")
                        st.md_written += 1
                    except OSError:
                        st.doc_skipped += 1
                        _bump("写出失败")
                else:
                    st.doc_skipped += 1
                    _bump(reason or "空文件")
                if st.docs_seen % 25 == 0:
                    on({"type": "progress", "seen": st.docs_seen, "written": st.md_written})
            else:  # 音频 / 视频
                st.media_seen += 1
                # ★ 逐文件心跳（与 extract_to_markdown 同款·批量整理这条流也补上——10 个慢文件磨 40 分钟零事件
                #   撞看门狗的西西弗斯死循环，两条流一起断根）
                on({"type": "progress", "media_seen": st.media_seen,
                    "media_transcribed": st.media_transcribed, "media_start": p.name})
                label = "语音转写" if cat == "音频" else "视频转写"
                text, reason = "", ""
                if transcriber is None:  # 没装识别模型 → 转写如实缺席（绝不报错卡住，用户铁律）
                    reason = "没装识别模型"
                else:
                    try:
                        text, reason = transcriber(str(p))
                    except Exception:  # noqa: BLE001  转写器再怎么炸也不许带崩整轮
                        text, reason = None, "转写器异常"
                _tr_ok = bool(text and text.strip())
                _body = text.strip() if _tr_ok else ""
                if cat == "视频" and image_describer is not None:
                    # 视频的画面：抽关键帧识图成「画面 N（视频帧识别）」小节（静音演示/宣传视频也进知识库）
                    _vf, _vn, _vc = _describe_video_frames(p, image_describer)
                    if _vn:
                        _body = (_body + "\n\n" + _vf) if _body else _vf
                        st.img_seen += _vn
                        st.img_described += _vn
                        st.skip_reasons["视频帧已识别"] = st.skip_reasons.get("视频帧已识别", 0) + _vn
                        if _vc:
                            st.skip_reasons["识别缓存命中"] = st.skip_reasons.get("识别缓存命中", 0) + _vc
                if _tr_ok:
                    st.media_transcribed += 1
                else:
                    st.media_pending += 1  # 转写没成（没装模型/没转出）——如实计；视频有帧时 md 仍出
                if _body:
                    tag = label if _tr_ok else "视频帧识别"
                    try:
                        with open(out, "w", encoding="utf-8") as f:
                            f.write(f"# {p.name}（{tag}）\n\n{_body}\n")
                    except OSError:
                        _bump("写出失败")
                elif not _tr_ok:
                    _bump(reason or "未转出文字")
                if st.media_seen % 10 == 0:
                    on({"type": "progress", "media_seen": st.media_seen,
                        "media_transcribed": st.media_transcribed})
        except Exception:  # noqa: BLE001  单个坏文件（怪路径/权限等）只记数、继续，绝不拖垮整轮
            _bump("读不到")

    # 独立图片/.dat 统一并发识别（有界·默认 2 路；遍历已按确定序收任务，结果回填主线程）
    if img_tasks:

        def _img_done(dp, key, out, tag, name, text, reason, _c):
            if _c:
                _bump("识别缓存命中")
            if text and text.strip():
                try:
                    with open(out, "w", encoding="utf-8") as f:
                        f.write(f"# {name}（{tag}）\n\n{text.strip()}\n")
                    st.img_described += 1
                except OSError:
                    st.img_pending += 1
                    _bump("写出失败")
            else:
                st.img_pending += 1
                _bump(reason or "没识别出内容")
            on({"type": "progress", "img_seen": st.img_seen, "img_described": st.img_described})

        try:
            _describe_images_parallel(img_tasks, image_describer, _img_done)
        finally:
            for tmp_img in _tmp_cleanup:  # .dat 暂存真图：识别完统一清掉（绝不留垃圾）
                try:
                    os.unlink(tmp_img)
                except OSError:
                    pass

    if st.media_transcribed:
        st.notes.append(f"已把 {st.media_transcribed} 个音/视频转成文字稿、并入「提取文字」。")
    if st.media_pending:
        if transcriber is None:
            st.notes.append(
                f"另有 {st.media_pending} 个音/视频未转写——本机没探到语音/视频识别大模型(ASR)，"
                f"已按你的要求跳过、未转（装好模型后再跑一遍即可出文字）。")
        else:
            st.notes.append(f"另有 {st.media_pending} 个音/视频这次没转出文字（详见跳过原因）。")
    if st.img_described:
        st.notes.append(f"已把 {st.img_described} 张图片识别成文字稿、并入「提取文字」。")
    if st.img_pending:
        if image_describer is None:
            st.notes.append(
                f"另有 {st.img_pending} 张图片未识别——当前没配能识图的对话模型（或当前模型是纯文本不识图），"
                f"已按你的要求跳过、未转（切换到能识图的模型后再跑一遍即可补出）。")
        else:
            st.notes.append(f"另有 {st.img_pending} 张图片这次没识别出内容（详见跳过原因）。")
    _tiny = st.skip_reasons.get("小图(图标/表情)", 0)
    if _tiny:
        st.notes.append(f"表情/图标类小图 {_tiny} 张未识别（这类图没有资料价值、为省识别额度跳过）。")
    _scanpdf = st.skip_reasons.get("扫描PDF已识别", 0)
    if _scanpdf:
        st.notes.append(f"其中 {_scanpdf} 份扫描型 PDF（没有文字层）已逐页识别转录成文字稿。")
    _emb = st.skip_reasons.get("文档内嵌图已识别", 0)
    if _emb:
        st.notes.append(f"其中 {_emb} 张文档内嵌插图（产品图/截图）也已识图转录。")
    _vf = st.skip_reasons.get("视频帧已识别", 0)
    if _vf:
        st.notes.append(f"其中 {_vf} 个视频关键帧（演示/宣传视频的画面）也已识图转录。")
    _chit = st.skip_reasons.get("识别缓存命中", 0)
    if _chit:
        st.notes.append(f"其中 {_chit} 张命中此前的识别结果缓存、没有重复调用模型（省钱）。")
    on({"type": "done", "docs_seen": st.docs_seen, "md_written": st.md_written,
        "doc_skipped": st.doc_skipped, "media_seen": st.media_seen,
        "media_transcribed": st.media_transcribed, "media_pending": st.media_pending,
        "img_seen": st.img_seen, "img_described": st.img_described, "img_pending": st.img_pending,
        "skip_reasons": dict(st.skip_reasons)})
    return st
