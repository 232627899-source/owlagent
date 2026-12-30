"""微信资料整理·第③步：把抽出来的 markdown 资料汇编成「知识库」Word（销售/产品…·指定篇幅）。

用户需求的收尾一环——①归集 ②抽 markdown 之后，"根据 md 文档里面的内容整理成用户要求的 word 文档，
比如整理销售知识库还是产品知识库，10万字还是多少字"。

本模块**不直接调模型**——由调用方注入 `complete_fn(system, user) -> str`（一次 LLM 补全、含回退链），
与现有 chatlog_refine / digest 同一套契约，便于离线桩验。流程：
  读「提取文字/」下所有 md（文档抽取＋音视频转写稿）
  → 每份资料按知识库视角提炼成知识点（map，长则内部 map-reduce）
  → 把全部要点压成一份可喂的「要点汇总」
  → 规划章节大纲（outline）
  → 逐章按目标字数扩写（expand）——十万字靠"多章×每章数千字"撑起来，而非一次生成
  → 拼成带自动目录的知识库 markdown → 出 Word。

处处兜底、绝不假装：单份炼不出就跳过、大纲炼不出退回内置章节框架、逐章全失败就把已炼要点原样汇成一篇
（绝不丢已得的料），一份资料都没料时返回 []（由上层告知用户、绝不编造空知识库）。
"""
from __future__ import annotations

import concurrent.futures as cf
import hashlib
import json
import math
import os
import re
import tempfile
import time
import uuid
from typing import Callable

from owlagent_engine.docgen import markdown_to_docx

CompleteFn = Callable[[str, str], str]

_MD_FOLDER = "提取文字"

# —— 上下文预算（用户 2026-08「对话大模型 1M 上下文，别再按小模型碎切」）——
#   旧默认(7000/12000/3000/4)是给小上下文模型的：几千份小文件碎切→几百次串行归并→上百节串行扩写＝几小时+反复挂。
#   1M 模型下一次能吃十几万字，按「均衡档」放大：一次喂 ~8 万字提炼、合并后 ~12 万字才再降一层、单节目标放到 6000
#   （节数减半，再叠加下面的并行扩写）。仍保留 map-reduce/分层归并做超大语料兜底，绝不硬截。
#   全部可用环境变量按实际模型上下文调（小模型部署调回 7000/12000/3000/4 即可，不改代码）。
def _env_int(name: str, default: int) -> int:
    try:
        v = int(os.environ.get(name, "") or 0)
        return v if v > 0 else default
    except (TypeError, ValueError):
        return default


DISTILL_CHUNK_CHARS = _env_int("OWL_KB_DISTILL_CHUNK_CHARS", 80000)      # 单份资料喂模型的单块上限（超过则该份内部 map-reduce）
CONDENSE_CHUNK_CHARS = _env_int("OWL_KB_CONDENSE_CHUNK_CHARS", 120000)   # 全局要点压缩的单块上限（防提示词撑爆上下文）
WORKERS = _env_int("OWL_KB_WORKERS", 8)                                 # 逐份提炼/分节扩写的并发路数（远程模型提速）
CHARS_PER_CHAPTER = 6000        # 估章节数用：目标字数 ÷ 此值 ≈ 章节数
MAX_SECTION_TARGET_CHARS = _env_int("OWL_KB_SECTION_TARGET_CHARS", 6000) # 单次扩写目标上限：百万字拆成有界小节，避免一次大调用或数万次碎调用
CHECKPOINT_VERSION = 2
PROMPT_VERSION = "kb-resilience-v2"
MAX_REDUCTION_LEVELS = 32
PARTIAL_SNAPSHOT_EVERY = 10


class ReductionCoverageError(RuntimeError):
    """归并/提炼未覆盖全部输入时显式失败；绝不硬截或跳过后假装完整。"""


class ExpansionCoverageError(RuntimeError):
    """任何规划小节扩写失败或为空时显式失败；绝不产出缺章少节的成功成品。"""


class CheckpointOwnershipError(RuntimeError):
    """检查点已被另一运行尝试接管，旧尝试不得继续写。"""


class FatalCompileError(Exception):
    """必须中止当前编译尝试、交给上层从检查点重启的致命错误。"""
    process_restart_required = True

# 不同知识库视角：决定从资料里提炼什么、章节往哪个方向分
_ANGLES = {
    "销售": "客户是谁与需求痛点、产品卖点与价值主张、报价与成交条件、客户异议与应对话术、成交/丢单案例、竞品对比、可复用的沟通与跟进技巧",
    "产品": "功能与规格、使用场景与操作步骤、常见问题与解决办法、参数与限制条件、版本与更新要点、用户反馈与改进方向",
}
_ANGLE_DEFAULT = "关键事实与结论、可复用的方法与经验、重要数据与指标、注意事项与风险、常见问题与解答"
_CHAPTER_HINTS = {
    "销售": "如『客户与需求』『产品卖点』『报价与成交』『异议处理话术』『典型案例』『竞品对比』『跟进技巧』",
    "产品": "如『功能总览』『使用场景与操作』『常见问题』『参数与限制』『版本要点』",
}
_CHAPTER_HINT_DEFAULT = "按知识的内在主题分章"
_FALLBACK_CHAPTERS = {
    "销售": ["客户与需求", "产品卖点与价值", "报价与成交", "异议处理话术", "典型案例", "竞品对比"],
    "产品": ["功能总览", "使用场景与操作", "常见问题", "参数与限制", "版本要点"],
}
_FALLBACK_DEFAULT = ["知识要点", "常见问题", "经验与方法"]


def _angle(kb_type: str) -> str:
    return _ANGLES.get(kb_type, _ANGLE_DEFAULT)


def _chapter_hint(kb_type: str) -> str:
    return _CHAPTER_HINTS.get(kb_type, _CHAPTER_HINT_DEFAULT)


def _fallback_chapters(kb_type: str) -> list[str]:
    return list(_FALLBACK_CHAPTERS.get(kb_type, _FALLBACK_DEFAULT))


# ── 提示词（随知识库视角参数化）──────────────────────────────────────────────
def _distill_sys(kb_type: str) -> str:
    return (f"你在帮用户把资料整理进「{kb_type}知识库」。下面是一份资料的正文（可能是文档，也可能是录音/视频"
            f"转成的文字稿）。请从「{kb_type}」角度提炼这份资料里**可沉淀、可复用**的知识点：{_angle(kb_type)}。"
            f"逐条列出、点到实质、能直接拿来用；与「{kb_type}知识库」无关的内容跳过。确无可沉淀知识点就只回"
            "『（无可沉淀知识点）』。严禁套话废话、严禁复述原文。")


def _distill_map_sys(kb_type: str) -> str:
    return (f"下面是一份较长资料的其中一部分。只从「{kb_type}」角度提炼这一部分里可沉淀、可复用的知识点，"
            "简洁要点输出，别复述原文、别加套话；这部分没有就只回『（无可沉淀知识点）』。")


def _distill_reduce_sys(kb_type: str) -> str:
    return (f"下面是同一份资料分段提炼出的「{kb_type}」知识点。合并成一份不重复、条理清楚的要点清单："
            "合并同类、去重、保留所有要紧信息。只输出要点。")


def _condense_sys(kb_type: str) -> str:
    return (f"下面是一批资料各自提炼出的「{kb_type}」知识点。请压缩成一份更紧凑的『知识要点汇总』："
            "合并同类项、去重，保留所有不同的知识点与关键数据，别加套话。只输出汇总要点。")


def _outline_sys(kb_type: str, title: str, n_hint: str) -> str:
    return (f"下面是为《{title}》（一本「{kb_type}知识库」）收集的全部知识要点。请规划一个清晰、不重复、可检索的"
            f"章节目录：{_chapter_hint(kb_type)}，章名简洁、覆盖全部要点、彼此不重叠；只给主题式章名，"
            f"不要带『第几章／第几节』之类的编号字样。{n_hint}"
            "只输出章节标题列表，一行一个、可带序号；不要正文、不要解释。")


def _expand_sys(kb_type: str, title: str, chapter: str, budget,
                section_index: int = 1, section_total: int = 1) -> str:
    section_hint = ""
    if section_total > 1:
        section_hint = (f"本章分成 {section_total} 节连续编写；当前只写第 {section_index}/{section_total} 节。"
                        "与前后节分工衔接，直接写本节内容，不重复前节、不提前代写后节。")
    return (f"你在编写《{title}》（一本「{kb_type}知识库」）中的一章：**{chapter}**。{section_hint}下面给你这本知识库的全部"
            f"要点素材。请**只**就「{chapter}」这一章该讲的内容，写成条理清楚、通俗易懂、可直接上手用的知识库正文："
            f"用小标题＋要点/段落把相关知识点系统化、去重、讲透；既要注重细节、又要突出重点。{_budget_hint(budget)}"
            "直接给成品正文：不要在开头重复本章标题、不要写『本章将介绍／下面分析／综上所述』之类的过渡铺垫，"
            "也不要在章末附加『本章小结／本章总结／小结：…』之类的回顾段落（正文把知识点讲透即可、不必再总结一遍，"
            "更不能有的章配了小结、有的章没有，显得半成品），"
            "不要做『章节分析』。本章内部的小标题要自成体系地编号（小节用『一、二、三…』，更细的层级用『1.1／1.2』），"
            "**绝不照抄原始素材里形如『第五章』『5.1』『4.2』『5.1.1』这种跨章节的旧编号**——那是别处文档的章号，"
            "照搬进来会让人误以为这本书是从第五章开始、前面缺了几章。严禁出现『根据资料显示、从资料中看出、从资料中可以看出、由此可见、综上所述、"
            "统一口径、如上所述、如下所述』这类不像成品的套话；严禁堆与本章无关的内容、严禁编造素材里没有的事实。"
            "只输出这一章的正文。")


def _budget_hint(budget) -> str:
    if budget and budget > 0:
        return (f"这一章篇幅不少于 {budget} 字（可以更多）——靠把知识点讲透、把案例／步骤／话术／数据写全来达到，"
                "要紧的多写、次要的精简，但绝不为凑字数注水或复述无关内容。")
    return ""


# ── 通用小工具 ───────────────────────────────────────────────────────────
def _chunk(text: str, size: int) -> list[str]:
    """按句末/换行切，再贪心攒到约 size 一块；无标点的超长串硬切，绝不无限长。"""
    pieces = re.split(r"(?<=[。！？!?\n])", text)
    chunks, cur = [], ""
    for p in pieces:
        if cur and len(cur) + len(p) > size:
            chunks.append(cur)
            cur = p
        else:
            cur += p
        while len(cur) > int(size * 1.6):
            chunks.append(cur[:size])
            cur = cur[size:]
    if cur.strip():
        chunks.append(cur)
    return [c for c in chunks if c.strip()]


def _safe(complete_fn: CompleteFn, system: str, user: str) -> str:
    """跑一次补全、吞异常返回空串（汇编里的某一步失败不该带崩整本）。
    唯独 **致命·须重启** 类（process_restart_required，如 FatalModelTimeout：单次调用越过墙钟硬超时、
    urllib 线程仍卡在系统 I/O）绝不吞——原样上抛，好让上层（面板 CLI → recoverable_restart+退出重启；
    对话工具 → 从断点有界续做）真正接手。否则「正在汇总知识要点」这类**用 _safe 的 reduce 阶段**里挂死的
    模型调用会被吞成空串、再被误判成 ReductionCoverageError，既丢了「该重启续做」的信号、又让任务在一次
    永不返回的调用上无声干等（用户 2026-08-08 真机：汇总阶段挂死近一小时、0 CPU 死等代理）。"""
    try:
        return (complete_fn(system, user) or "").strip()
    except BaseException as exc:  # noqa: BLE001 fatal(须重启)原样越过；其余照旧吞成空串
        if _is_fatal(exc):
            raise
        return ""


# 剥行首「章号」：列表符/第X + 数字 + **必须跟一个分隔符或空格**才算章号。
# 末尾的分隔/空格**不可省**——否则数字会连着正文一起被吃：章名本身以「数字紧贴字母/汉字」开头的
# 很常见（3D打印、5G应用、4S店、2B业务、第三方支付、第一代产品…），旧写法把分隔符也设成可选，
# 就把开头那个「3/5/第三」当章号剥了，剩下「D打印」「方支付」这种缺字残句。加了「必须有分隔/空格」后：
# 「1. 客户」「二、产品」「5 售后」「第五章 架构」照剥；「3D打印」「第三方支付」原样留住。
_OUTLINE_PREFIX = re.compile(r"^[\s#>*\-•·]*(?:第)?[\d０-９一二三四五六七八九十]+(?:\s*[、.\．:：)）章节]+\s*|\s+)")


def _parse_outline(raw: str) -> list[str]:
    """从模型返回的目录文本解析出章节标题：剥掉行首的列表符/编号，去空、去超长(疑似正文)、去重保序。"""
    chapters: list[str] = []
    seen: set[str] = set()
    for line in (raw or "").splitlines():
        s = line.strip()
        if not s:
            continue
        s = _OUTLINE_PREFIX.sub("", s).strip(" 　#>*-•·、.：:")
        if not s or len(s) > 40:  # 太长八成是正文不是章名，跳过
            continue
        k = s.lower()
        if k in seen:
            continue
        seen.add(k)
        chapters.append(s)
        if len(chapters) >= 30:
            break
    return chapters


# 模型逐章扩写时，常在正文开头「回声」一遍章标题（甚至带『第五章』，那是从源文里抄来的章号）；
# 流水线随后又加一行 `## {章名}`，于是标题印两遍、源文章号还互相撞号。贴正文前先剥掉这种开头回声标题。
_MD_HEAD_LINE = re.compile(r"^\s{0,3}#{1,6}\s*(.+?)\s*$")
_CHAP_NUM_LINE = re.compile(r"^\s{0,3}#{0,6}\s*第\s*[\d０-９一二三四五六七八九十百零两]+\s*[章节篇]")
_TITLE_PUNCT = re.compile(r"[\s　,，。.、:：;；!！?？“”\"'’‘()（）【】\[\]<>《》〈〉~～·*_—\-]+")


def _norm_title(s: str) -> str:
    """归一标题文本用于回声比对：剥行首记号与『第X章』式前缀、去标点空白、转小写。"""
    s = re.sub(r"^[\s#>*\-•·　]+", "", s or "")
    s = _OUTLINE_PREFIX.sub("", s)
    return _TITLE_PUNCT.sub("", s).lower()


def _is_echo_title(line: str, chap_key: str) -> bool:
    """这一行是不是「章标题的回声」（该剥）：『第X章／节』式编号行，或文字与章名相等／高度重合的标题行。
    只认短行（≤40 字，像标题不像正文）；『部分重合』要求必须是带 # 的标题行，以免误删正文里的小标题。"""
    s = (line or "").strip()
    if not s or len(s) > 40:
        return False
    if _CHAP_NUM_LINE.match(s):
        return True
    m = _MD_HEAD_LINE.match(s)
    key = _norm_title(m.group(1) if m else s)
    if not key or not chap_key:
        return False
    if key == chap_key:
        return True
    if (key in chap_key or chap_key in key) and abs(len(key) - len(chap_key)) <= 6:
        return bool(m)
    return False


def _strip_echo_heading(body: str, chapter: str) -> str:
    """剥掉模型在本章正文开头回声的章标题（流水线已加唯一的 `## 章名`，免得标题印两遍／源文章号撞号）。
    最多剥前 2 段（应对『第五章』与章名分两行写的情形）；只动开头，正文一字不删。"""
    if not body or not body.strip():
        return body
    chap_key = _norm_title(chapter)
    lines = body.splitlines()
    for _ in range(2):
        j = 0
        while j < len(lines) and not lines[j].strip():
            j += 1
        if j < len(lines) and _is_echo_title(lines[j], chap_key):
            del lines[: j + 1]
        else:
            break
    return "\n".join(lines).strip()


def _read_materials(materials_dir) -> list[tuple[str, str]]:
    """读 <materials_dir>/提取文字/ 下所有 md，剥掉抽取层写的首行『# 名字』，返回 [(名字, 正文)]，按文件名定序。"""
    md_dir = os.path.join(str(materials_dir), _MD_FOLDER)
    out: list[tuple[str, str]] = []
    if not os.path.isdir(md_dir):
        return out
    for fn in sorted(os.listdir(md_dir)):
        if not fn.lower().endswith(".md"):
            continue
        try:
            with open(os.path.join(md_dir, fn), encoding="utf-8") as f:
                raw = f.read()
        except OSError:
            continue
        m = re.match(r"^#\s+(.*?)\n+", raw)
        name = m.group(1).strip() if m else os.path.splitext(fn)[0]
        body = raw[m.end():] if m else raw
        if body.strip():
            out.append((name, body.strip()))
    return out


# —— 大资料量两道闸（用户 2026-08-04「成千上万个 markdown 塞给大模型整理百万字 Word 会失败」）——
_BUNDLE_SMALL = DISTILL_CHUNK_CHARS // 2   # 小于半块的「小文件」才打包；≥半块的大文件照旧单份内部 map-reduce
_DISTILL_CACHE_DIR = ".distill_cache"    # 提炼结果落盘处：<materials_dir>/提取文字/.distill_cache/（子夹·不占导出夹顶层——
                                         #   「批量整理只留提取文字」的契约不破；_read_materials 只读顶层 md、碰不到它）


def _distill_cache_root(materials_dir) -> str:
    return os.path.join(str(materials_dir), _MD_FOLDER, _DISTILL_CACHE_DIR)


def _bundle_boundary(text: str, chunk: int) -> bool:
    """内容定界（用户 2026-08-11）：是否在这份小文件之后切一个包，**只由这份文件自身内容的哈希**决定、
    与它在列表中的位置无关。切概率≈len/chunk（一份越长越可能收尾），于是包平均仍≈chunk 字、不失打包降调用量之利；
    但因边界锚在各文件自身内容上，新增/删改一个小文件只会扰动**它所在的那个包**，不再像旧的「按累计长度贪心切」那样
    让其后所有包的成员整体重排、提炼缓存指纹全变——断点续做/重跑的缓存命中率不再因动一个小文件而骤降。"""
    h = int.from_bytes(hashlib.blake2b(text.encode("utf-8", "ignore"), digest_size=8).digest(), "big")
    return (h % chunk) < len(text)


def _bundle_materials(mats, chunk=DISTILL_CHUNK_CHARS, small=_BUNDLE_SMALL):
    """小文件打包提炼（用户 2026-08-04）：小于半块的小 md（图片识别稿/短页/碎片文档）按定序合并成
    ~DISTILL_CHUNK_CHARS 字的「包」一次提炼——几千份小文件从几千次模型调用降到几百次；
    包内逐份带【文件名】标注（提炼出的要点能指回出处）；≥半块的大文件照旧单份、绝不乱拼。
    包边界用**内容定界**（_bundle_boundary，锚在各文件自身内容哈希·与位置无关），叠加一道硬上限（超 chunk 必切·防单包超模型上下文）。
    返回 [(显示名, 合并文本, 成员列表)]——成员列表留给「打包失败拆回逐份」用（隔离坏文件）。绝不丢字。"""
    units: list[tuple[str, str, list]] = []
    buf: list[str] = []
    buf_len = 0
    buf_names: list[str] = []
    buf_members: list[tuple[str, str]] = []

    def flush():
        nonlocal buf, buf_len, buf_names, buf_members
        if buf:
            if len(buf_names) == 1:
                disp = buf_names[0]
            elif len(buf_names) <= 3:
                disp = "、".join(buf_names)
            else:
                disp = "、".join(buf_names[:3]) + f" 等 {len(buf_names)} 份"
            units.append((disp, "\n\n".join(buf), list(buf_members)))
            buf, buf_len, buf_names, buf_members = [], 0, [], []

    for name, text in mats:
        if len(text) >= small:
            flush()
            units.append((name, text, [(name, text)]))
            continue
        seg = f"【{name}】\n{text}"
        if buf and buf_len + len(seg) + 2 > chunk:
            flush()  # 硬上限：加它会超块 → 先把已攒的切出（防单包超模型上下文）
        buf.append(seg)
        buf_len += len(seg) + 2
        buf_names.append(name)
        buf_members.append((name, text))
        if _bundle_boundary(text, chunk):
            flush()  # 内容定界：这份自身内容触发收尾 → 切包（与位置无关，改一处不连累后面所有包）
    flush()
    return units


def _fp(text: str, *, prompt_version: str = PROMPT_VERSION) -> str:
    """提炼缓存指纹：完整内容 + 提示词版本；内容任意位置变化或提示升级都自然失效。"""
    h = hashlib.blake2b(digest_size=16)
    h.update(prompt_version.encode("utf-8"))
    h.update(b"\0")
    h.update(text.encode("utf-8", "ignore"))
    return h.hexdigest()


def _distill_fp(text: str, kb_type: str) -> str:
    return _fp(text, prompt_version=f"{PROMPT_VERSION}:{kb_type}")


def _load_distill_cache(materials_dir) -> dict:
    """读提炼缓存：{指纹: (显示名, 要点)}。目录不存在/坏文件 → 跳过（那几份下次自然重炼）。"""
    out = {}
    d = _distill_cache_root(materials_dir)
    if not os.path.isdir(d):
        return out
    for fn in sorted(os.listdir(d)):
        if not fn.endswith(".md"):
            continue
        try:
            with open(os.path.join(d, fn), encoding="utf-8") as f:
                raw = f.read()
            head, _, body = raw.partition("\n")
            name = head[2:].strip() if head.startswith("# ") else ""
            if body.strip():
                out[os.path.splitext(fn)[0]] = (name, body.strip())
        except OSError:
            continue
    return out


def _atomic_write_text(path: str, text: str) -> None:
    """同目录唯一临时名写入并 replace；并发写同一目标也不会争用固定 .tmp。"""
    folder = os.path.dirname(path) or "."
    os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=os.path.basename(path) + ".", suffix="." + uuid.uuid4().hex + ".tmp", dir=folder)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        for attempt in range(8):
            try:
                os.replace(tmp, path)
                break
            except PermissionError:
                if attempt == 7:
                    raise
                time.sleep(0.01 * (attempt + 1))
    finally:
        try:
            if os.path.exists(tmp):
                os.unlink(tmp)
        except OSError:
            pass


def _save_distill(materials_dir, fp: str, name: str, points: str) -> None:
    """单份提炼结果落盘（**只存成功的**；失败不存——下次自然重试、绝不把失败也缓存）。"""
    try:
        d = _distill_cache_root(materials_dir)
        _atomic_write_text(os.path.join(d, fp + ".md"), f"# {name}\n\n{points}\n")
    except OSError:
        pass


def _reduce_all(text: str, complete_fn: CompleteFn, system: str, limit: int) -> str:
    """把任意长文本逐层归并到 limit 内；每层覆盖全部分块，无输出就显式失败、绝不硬截。

    压不动时（某层归并后没比上一层更短）分两种，**绝不再把「大语料本就装不下」误判成失败**
    （用户 2026-08-08 真机：资料一多，「汇总知识要点」阶段频繁报『归并未能缩小到模型上下文范围』直接汇编失败）：
      ① 从第一层起就没压动（cur 仍是原文长度）＝模型在做无效归并（恒等/复读）→ 抛错（这才是真出问题、绝不硬截冒充）。
      ② 已把原文实实在在压小过、只是到了「互不相同的知识点本就多于 limit」的自然下限 → **接受这份已尽力压缩、
         一个字没截的最小稿**当 digest。它只作「规划章节 / 逐节扩写」的通览材料，比 limit 略大也无妨（现代模型上下文
         完全吃得下）；硬要再压进 limit 只能靠丢知识点，反而违背「全量不漏料」。这不是硬截——返回的是模型产出的完整超集。
    """
    original_len = len(text)
    cur = text
    for _ in range(MAX_REDUCTION_LEVELS):
        if len(cur) <= limit:
            return cur
        outputs: list[str] = []
        for chunk in _chunk(cur, limit):
            out = _safe(complete_fn, system, chunk)
            if not out:
                raise ReductionCoverageError("归并有分块失败，未覆盖全部输入")
            outputs.append(out)
        nxt = "\n\n".join(outputs)
        if len(nxt) >= len(cur):
            if len(cur) >= original_len:
                # 一层都没压动＝模型无效归并（恒等/复读）→ 真失败，绝不硬截冒充完整。
                raise ReductionCoverageError("归并未能缩小到模型上下文范围，已停止且未截断任何输入")
            # 已压小过、到了互异知识点的自然下限 → 接受这份未截断的最小稿（大语料照样能成书、绝不漏料）。
            return cur
        cur = nxt
    # 到层数上限仍在稳步缩小（每层都更短，否则早从上面返回了）→ 返回已尽力的最小稿；有界、未截断、绝不空转判死。
    return cur


def _distill_one(name: str, text: str, complete_fn: CompleteFn, kb_type: str) -> str | None:
    """把一份资料炼成知识点要点（markdown 片段）。失败/无料返回 None。长资料内部 map-reduce。"""
    try:
        if len(text) <= DISTILL_CHUNK_CHARS:
            r = (complete_fn(_distill_sys(kb_type), text) or "").strip()
            return None if (not r or "无可沉淀知识点" in r) else r
        parts: list[str] = []
        for c in _chunk(text, DISTILL_CHUNK_CHARS):
            r = (complete_fn(_distill_map_sys(kb_type), c) or "").strip()
            if not r:
                raise ReductionCoverageError("长资料有 map 分块返回空，整份覆盖不完整")
            if "无可沉淀知识点" not in r:
                parts.append(r)
        if not parts:
            return None
        combined = "\n".join(parts)
        if len(combined) <= CONDENSE_CHUNK_CHARS:
            return (complete_fn(_distill_reduce_sys(kb_type), combined) or "").strip() or combined
        return _reduce_all(combined, complete_fn, _distill_reduce_sys(kb_type), CONDENSE_CHUNK_CHARS)
    except ReductionCoverageError:
        raise
    except Exception as exc:  # noqa: BLE001
        if _is_fatal(exc):
            raise
        return None


def _condense_points(points_text: str, complete_fn: CompleteFn, kb_type: str) -> str:
    """递归归并全部要点；每层覆盖每个输入块，无法缩小则显式失败，绝不硬截。"""
    return _reduce_all(points_text, complete_fn, _condense_sys(kb_type), CONDENSE_CHUNK_CHARS)


def _plan_sections(chapters: list[str], target_words) -> list[dict]:
    """把每章预算拆成 ≤3000 字的编号小节；百万字约 334 次有界调用，而非数万次碎调用。"""
    if not chapters:
        return []
    target = int(target_words) if target_words and target_words > 0 else 0
    if not target:
        return [{"chapter": ch, "chapter_index": i, "section_index": 1, "section_total": 1, "budget": 0}
                for i, ch in enumerate(chapters)]
    base, rem = divmod(target, len(chapters))
    out: list[dict] = []
    for ci, chapter in enumerate(chapters):
        chapter_budget = base + (1 if ci < rem else 0)
        total = max(1, math.ceil(chapter_budget / MAX_SECTION_TARGET_CHARS))
        sec_base, sec_rem = divmod(chapter_budget, total)
        for si in range(total):
            out.append({"chapter": chapter, "chapter_index": ci, "section_index": si + 1,
                        "section_total": total, "budget": sec_base + (1 if si < sec_rem else 0)})
    return out


def _source_signature(mats: list[tuple[str, str]]) -> str:
    h = hashlib.sha256()
    for name, text in mats:
        h.update(name.encode("utf-8", "ignore")); h.update(b"\0")
        h.update(text.encode("utf-8", "ignore")); h.update(b"\0")
    return h.hexdigest()


def _pipeline_signature(kb_type: str, title: str, target_words) -> str:
    raw = json.dumps({"kb_type": kb_type, "title": title, "target_words": target_words or 0,
                      "prompt_version": PROMPT_VERSION}, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _read_json(path: str):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError, TypeError):
        return None


def _hash_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _verified_artifact(checkpoint_dir: str, meta) -> str | None:
    if not isinstance(meta, dict) or not meta.get("path") or not meta.get("sha256"):
        return None
    try:
        with open(os.path.join(checkpoint_dir, meta["path"]), encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return None
    if not text.strip() or _hash_text(text) != meta["sha256"]:
        return None
    return text


def _checkpoint_init(checkpoint_dir: str, source_sig: str, pipeline_sig: str) -> dict:
    os.makedirs(checkpoint_dir, exist_ok=True)
    path = os.path.join(checkpoint_dir, "manifest.json")
    old = _read_json(path)
    valid = (isinstance(old, dict) and old.get("version") == CHECKPOINT_VERSION
             and old.get("source_signature") == source_sig and old.get("pipeline_signature") == pipeline_sig
             and isinstance(old.get("generation"), str))
    if valid:
        old.setdefault("artifacts", {"sections": {}})
        old["artifacts"].setdefault("sections", {})
        return old
    previous_generation = old.get("generation") if isinstance(old, dict) else None
    for name in os.listdir(checkpoint_dir):
        p = os.path.join(checkpoint_dir, name)
        try:
            if os.path.isfile(p): os.unlink(p)
            elif os.path.isdir(p):
                import shutil
                shutil.rmtree(p)
        except OSError:
            pass
    manifest = {"version": CHECKPOINT_VERSION, "source_signature": source_sig,
                "pipeline_signature": pipeline_sig, "generation": uuid.uuid4().hex,
                "previous_generation": previous_generation, "owner_run_id": "",
                "checkpoint_seq": 0, "completed": [], "artifacts": {"sections": {}}}
    _atomic_write_text(path, json.dumps(manifest, ensure_ascii=False, indent=2))
    return manifest


def _checkpoint_claim(checkpoint_dir: str, manifest: dict, run_id: str) -> dict:
    current = _read_json(os.path.join(checkpoint_dir, "manifest.json"))
    if not isinstance(current, dict) or current.get("generation") != manifest.get("generation"):
        raise CheckpointOwnershipError("检查点 generation 已变化")
    current["owner_run_id"] = run_id
    _atomic_write_text(os.path.join(checkpoint_dir, "manifest.json"), json.dumps(current, ensure_ascii=False, indent=2))
    manifest.clear(); manifest.update(current)
    return manifest


def _checkpoint_save(checkpoint_dir: str, manifest: dict, *, expected_run_id: str | None = None) -> None:
    current = _read_json(os.path.join(checkpoint_dir, "manifest.json"))
    if not isinstance(current, dict) or current.get("generation") != manifest.get("generation"):
        raise CheckpointOwnershipError("检查点 generation 已变化")
    owner = expected_run_id if expected_run_id is not None else manifest.get("owner_run_id")
    if owner and current.get("owner_run_id") != owner:
        raise CheckpointOwnershipError("检查点已被新运行接管")
    _atomic_write_text(os.path.join(checkpoint_dir, "manifest.json"), json.dumps(manifest, ensure_ascii=False, indent=2))


def _section_path(checkpoint_dir: str, index: int) -> str:
    return os.path.join(checkpoint_dir, "sections", f"{index:06d}.md")


def _is_fatal(exc: BaseException) -> bool:
    return bool(getattr(exc, "process_restart_required", False))


def _distill_units_bounded(units, distilled, materials_dir, complete_fn, kb_type,
                           disps=None, on_status=None):
    """最多 WORKERS 个 in-flight；fatal 时不再补提交，取消 pending 并立即 shutdown。"""
    todo = [i for i, value in enumerate(distilled) if not value]
    if not todo:
        return
    iterator = iter(todo)
    ex = cf.ThreadPoolExecutor(max_workers=WORKERS)
    futures: dict = {}

    def submit_one() -> bool:
        try:
            i = next(iterator)
        except StopIteration:
            return False
        futures[ex.submit(_distill_one, units[i][0], units[i][1], complete_fn, kb_type)] = i
        return True

    for _ in range(min(WORKERS, len(todo))):
        submit_one()
    done_count = 0
    try:
        while futures:
            finished, _ = cf.wait(futures, return_when=cf.FIRST_COMPLETED)
            for fut in finished:
                i = futures.pop(fut)
                try:
                    distilled[i] = fut.result()
                except BaseException as exc:  # fatal 必须原样越过普通单份兜底
                    if _is_fatal(exc) or isinstance(exc, ReductionCoverageError):
                        for pending in futures: pending.cancel()
                        ex.shutdown(wait=False, cancel_futures=True)
                        raise
                    distilled[i] = None
                if distilled[i] and str(distilled[i]).strip():
                    disp = disps[i] if disps else units[i][0]
                    _save_distill(materials_dir, _distill_fp(units[i][1], kb_type), disp,
                                  str(distilled[i]).strip())
                done_count += 1
                if on_status:
                    on_status(f"提炼中… 新炼 {done_count}/{len(todo)} 份（缓存已命中 {len(units) - len(todo)} 份）")
                submit_one()
    finally:
        if futures:
            for pending in futures: pending.cancel()
        ex.shutdown(wait=not futures, cancel_futures=True)


def _plan_chapters(digest: str, complete_fn: CompleteFn, kb_type: str,
                   title: str, target_words) -> list[str]:
    n_hint = ""
    if target_words and target_words > 0:
        n = min(24, max(4, round(target_words / CHARS_PER_CHAPTER)))
        n_hint = f"大约分 {n} 章；"
    return _parse_outline(_safe(complete_fn, _outline_sys(kb_type, title, n_hint), digest))


def compile_knowledge_base(materials_dir, *, complete_fn: CompleteFn, kb_type: str = "销售",
                           target_words=None, on_status=None, title: str | None = None,
                           on_markdown=None, checkpoint_dir: str | None = None,
                           on_progress=None, run_id: str = "") -> list[tuple[str, bytes]]:
    """把 <materials_dir>/提取文字/ 下的 markdown 资料汇编成一本「{kb_type}知识库」Word。

    complete_fn：注入的一次 LLM 补全 (system, user)->str（含回退链）。
    on_markdown：可选回调，成稿时回吐整本「正文 markdown」（供上层「一键导入知识库」切条入库；失败绝不连累出 Word）。
    kb_type：销售/产品/…，决定提炼视角与章节倾向。target_words：成品总篇幅软目标（按章均摊到每章）。
    返回 [(文件名, docx字节)]；**一份资料都没料时返回 []**（上层据此告知用户、绝不编造）。
    """
    title = title or f"{kb_type}知识库"
    mats = _read_materials(materials_dir)
    if not mats:
        return []
    manifest = None
    if checkpoint_dir:
        manifest = _checkpoint_init(checkpoint_dir, _source_signature(mats),
                                    _pipeline_signature(kb_type, title, target_words))
        _checkpoint_claim(checkpoint_dir, manifest, run_id or f"local-{uuid.uuid4().hex}")
    # 大资料量两道闸（用户 2026-08-04「成千上万个 md 塞给大模型会失败」）：
    #   ①小文件打包（小 md 合并成 ~7000 字的包，调用量降一个数量级）②提炼结果逐份落盘缓存
    #   （挂死/重续只炼新的、绝不从头重炼——「继续整理」是真接着做）。
    units = _bundle_materials(mats)
    cache = _load_distill_cache(materials_dir)
    if on_status:
        on_status(f"正在从 {len(mats)} 份资料（小文件已打包成 {len(units)} 份）里提炼「{kb_type}」知识点…"
                  + (f"——已命中缓存 {len(cache)} 份、只炼新的" if cache else ""))

    # 1) 逐份提炼（并发；已缓存的直接认、只炼没炼过的）
    distilled: list[str | None] = [None] * len(units)
    disps: list[str] = [u[0] for u in units]  # 出处名（成功提炼的包/文件用它）；整包失败改走下方 salvaged 逐份救回、各用成员名
    todo: list[int] = []
    for i, (_disp, utext, _members) in enumerate(units):
        hit = cache.get(_distill_fp(utext, kb_type))
        if hit:
            distilled[i] = hit[1]
        else:
            todo.append(i)
    _distill_units_bounded(units, distilled, materials_dir, complete_fn, kb_type,
                           disps=disps, on_status=on_status)
    for i in todo:
        if not (distilled[i] and distilled[i].strip()) and len(units[i][1]) > DISTILL_CHUNK_CHARS:
            raise ReductionCoverageError(f"长资料「{units[i][0]}」提炼失败或为空，未覆盖全部输入")
    # 打包失败拆回逐份（用户 2026-08-04 立的承诺 → 2026-08-11 真正落地）：一个「包」是十几份小文件合并成的，
    #   整包提炼失败/为空会把这十几份的内容**一起静默丢掉**（此前 _members 字段留了却从没被用、承诺是死代码）。
    #   这里把失败的「包」拆回逐个成员单独重炼，隔离真正无料的那一份，其余成员照常留用——绝不因一份坏文件连累整包
    #   内容消失（守住「绝不丢字」）。单份单元（大文件或独立小文件）失败＝这份真无料，按原逻辑跳过（大文件已在上方 raise 覆盖）。
    #   走 per-member 缓存（读+写）：拆份结果同样落盘，重续时直接命中、不再重炼。fatal 异常照旧经 _distill_one 向上传播。
    salvaged: dict[int, list[str]] = {}
    for i in range(len(units)):
        if distilled[i] and distilled[i].strip():
            continue
        members = units[i][2]
        if len(members) <= 1:
            continue  # 本就是单份：失败即真无料，跳过（无整包连累问题）
        if on_status:
            on_status(f"「{units[i][0]}」整包未出料，拆成 {len(members)} 份逐个重试以隔离无料文件…")
        got: list[str] = []
        for m_name, m_text in members:
            m_fp = _distill_fp(m_text, kb_type)
            hit = cache.get(m_fp)
            m_points = hit[1].strip() if (hit and hit[1] and hit[1].strip()) else None
            if not m_points:
                one = _distill_one(m_name, m_text, complete_fn, kb_type)
                if one and one.strip():
                    m_points = one.strip()
                    _save_distill(materials_dir, m_fp, m_name, m_points)
            if m_points:
                got.append(f"【{m_name}】\n{m_points}")
        if got:
            salvaged[i] = got
    pieces: list[str] = []
    for i in range(len(units)):
        if distilled[i] and distilled[i].strip():
            pieces.append(f"【{disps[i]}】\n{distilled[i].strip()}")  # 成功提炼的包/文件：用原显示名
        elif i in salvaged:
            pieces.extend(salvaged[i])  # 整包失败但拆份救回了部分成员：按成员各自的名字逐份并入（保持源顺序）
    if not pieces:
        return []  # 全无料 → 让上层回退、绝不假装出一本空知识库

    all_points = "\n\n".join(pieces)
    if on_status:
        on_status("正在汇总知识要点…")
    digest = None
    if checkpoint_dir and manifest:
        digest = _verified_artifact(checkpoint_dir, manifest.get("artifacts", {}).get("digest"))
    if digest is None:
        digest = _condense_points(all_points, complete_fn, kb_type)
        if checkpoint_dir and manifest is not None:
            rel = "digest.md"
            _atomic_write_text(os.path.join(checkpoint_dir, rel), digest)
            manifest["artifacts"]["digest"] = {"path": rel, "sha256": _hash_text(digest)}
            _checkpoint_save(checkpoint_dir, manifest, expected_run_id=manifest["owner_run_id"])

    # 2) 规划章节（失败退回内置框架，保证仍能成书）
    if on_status:
        on_status("正在规划知识库章节…")
    chapters = None
    outline_text = _verified_artifact(checkpoint_dir, manifest.get("artifacts", {}).get("outline")) if checkpoint_dir and manifest else None
    if outline_text:
        try:
            outline = json.loads(outline_text)
        except ValueError:
            outline = None
        if isinstance(outline, list) and all(isinstance(x, str) and x for x in outline):
            chapters = outline
    if chapters is None:
        chapters = _plan_chapters(digest, complete_fn, kb_type, title, target_words) or _fallback_chapters(kb_type)
        if checkpoint_dir and manifest is not None:
            text = json.dumps(chapters, ensure_ascii=False)
            rel = "outline.json"
            _atomic_write_text(os.path.join(checkpoint_dir, rel), text)
            manifest["artifacts"]["outline"] = {"path": rel, "sha256": _hash_text(text)}
            _checkpoint_save(checkpoint_dir, manifest, expected_run_id=manifest["owner_run_id"])

    # 3) 按章节内编号小节扩写；每节目标有界且成功即落盘，重续跳过已验证小节。
    #    并行化（用户 2026-08「别一节一节死等」）：各节都基于同一份 digest、彼此独立，
    #    故用 WORKERS 路并发扩写；但**所有落盘/manifest 改动只在主收集循环里做**（worker 只调模型、无副作用），
    #    沿用提炼那套「收集循环串行写盘」的模式——无需加锁、断点续写与原来完全一致。
    plan = _plan_sections(chapters, target_words)
    results: list[str] = [""] * len(plan)
    completed = set(manifest.get("completed", [])) if manifest else set()

    def _emit_partial() -> None:
        if not checkpoint_dir:
            return
        partial: list[str] = []
        for ci, chapter in enumerate(chapters):
            partial.extend([f"## {chapter}", ""])
            partial.extend([results[j].strip() for j, s in enumerate(plan)
                            if s["chapter_index"] == ci and results[j].strip()])
            partial.append("")
        _atomic_write_text(os.path.join(checkpoint_dir, "book.partial.md"), "\n".join(partial))
    # 3a) 续写预扫：已验证的小节直接认（填进 results），其余进 todo 待并发扩写。
    todo: list[int] = []
    for idx in range(len(plan)):
        key = str(idx)
        if key in completed and checkpoint_dir and manifest:
            cached = _verified_artifact(checkpoint_dir, manifest["artifacts"]["sections"].get(key)) or ""
            if cached:
                results[idx] = cached
                continue
            completed.discard(key)
            manifest["completed"] = sorted(completed, key=int)
            manifest["artifacts"]["sections"].pop(key, None)
        todo.append(idx)

    # 3b) worker 只调模型、不碰盘（副作用全留给主收集循环，无需加锁）。
    def _expand_one(i: int) -> str:
        sec = plan[i]
        body = (complete_fn(_expand_sys(kb_type, title, sec["chapter"], sec["budget"],
                                        sec["section_index"], sec["section_total"]), digest) or "").strip()
        if not body:
            raise ExpansionCoverageError(f"第 {i + 1}/{len(plan)} 节扩写返回空内容")
        return body

    # 3c) WORKERS 路并发；每完成一节即在主线程落盘＋记 manifest＋播报，边界与原串行版完全一致。
    #     进度文案必带「编写」+「章」二词：前端 timedStatus.ts 靠这两词把"逐章扩写"这最长一段认作长阶段、
    #     持续显示已用时；任何一条不含关键词的状态都会把计时当场归零，故每条播报都得带（跨文件契约）。
    if todo:
        if on_status:
            on_status(f"正在逐章编写各小节（共 {len(plan)} 节并发跑，"
                      f"已续写命中 {len(plan) - len(todo)} 节）…")
        iterator = iter(todo)
        ex = cf.ThreadPoolExecutor(max_workers=WORKERS)
        futures: dict = {}

        def _submit_one() -> bool:
            try:
                i = next(iterator)
            except StopIteration:
                return False
            futures[ex.submit(_expand_one, i)] = i
            return True

        for _ in range(min(WORKERS, len(todo))):
            _submit_one()
        try:
            while futures:
                finished, _ = cf.wait(futures, return_when=cf.FIRST_COMPLETED)
                for fut in finished:
                    idx = futures.pop(fut)
                    try:
                        body = fut.result()
                    except BaseException as exc:  # fatal（超时/取消）原样越过；其余转扩写失败
                        for pending in futures:
                            pending.cancel()
                        ex.shutdown(wait=False, cancel_futures=True)
                        if _is_fatal(exc):
                            raise
                        raise ExpansionCoverageError(
                            f"第 {idx + 1}/{len(plan)} 节扩写失败：{exc}") from exc
                    results[idx] = body
                    key = str(idx)
                    if checkpoint_dir and manifest is not None:
                        p = _section_path(checkpoint_dir, idx)
                        _atomic_write_text(p, body)
                        completed.add(key)
                        manifest["completed"] = sorted(completed, key=int)
                        manifest["checkpoint_seq"] = int(manifest.get("checkpoint_seq", 0)) + 1
                        manifest["artifacts"]["sections"][key] = {
                            "path": os.path.relpath(p, checkpoint_dir).replace("\\", "/"),
                            "sha256": _hash_text(body)}
                        _checkpoint_save(checkpoint_dir, manifest, expected_run_id=manifest["owner_run_id"])
                    durable_completed = len(completed) if manifest else sum(1 for r in results if r.strip())
                    if on_status:
                        sec = plan[idx]
                        # 含「编写」+「章」：让前端 timedStatus 全程认作长阶段、不把已用时归零。
                        on_status(f"正在逐章编写：{sec['chapter']}（第 {sec['section_index']}/{sec['section_total']} 节"
                                  f"）——已写完 {durable_completed}/{len(plan)} 节")
                    if checkpoint_dir and (durable_completed % PARTIAL_SNAPSHOT_EVERY == 0
                                           or durable_completed == len(plan)):
                        _emit_partial()
                    if on_progress:
                        on_progress("expand", durable_completed, len(plan),
                                    int(manifest.get("checkpoint_seq", 0)) if manifest else durable_completed,
                                    manifest.get("generation", "") if manifest else "")
                    _submit_one()
        finally:
            for pending in futures:
                pending.cancel()
            ex.shutdown(wait=False, cancel_futures=True)

    joined_bodies = ["\n\n".join(results[j] for j, s in enumerate(plan) if s["chapter_index"] == ci)
                     for ci in range(len(chapters))]
    if any(not b.strip() for b in joined_bodies):
        raise ExpansionCoverageError("规划章节未全部生成，拒绝产出不完整知识库")
    md: list[str] = []
    for ch, body in zip(chapters, joined_bodies):
        md.append(f"## {ch}")
        md.append("")
        md.append(_strip_echo_heading(body, ch))
        md.append("")

    full_md = "\n".join(md)
    if on_markdown:
        try:
            on_markdown(full_md)
        except Exception:  # noqa: BLE001 — 回吐正文仅供「一键导入知识库」，失败绝不连累出 Word
            pass
    data = markdown_to_docx(title, full_md)
    return [(f"{title}.docx", data)]
