# -*- coding: utf-8 -*-
"""真·逐段全文输出（用户 2026-06-20「两边都要」第二步）。

逐字 / 逐段 / 翻译 / 校对 / 润色 这类活的本质是"输出和原文一样长、每段都要忠实处理"——
绝不能像 digest 那样压成纪要（那是"通览全文再产出"类[做PPT/综述]上下文塞不下时才不得已走的路）。
这里把原文按句切段、每段交给模型**全文转换**（翻译/校对/润色/逐字规整）、再**按原序拼回整本**，
输出 ≥ 原文、一字不缩水。靠注入的对话模型逐段处理（complete_fn）；某段失败就退回该段原文
（绝不丢内容），整本照出。段间独立、可并发提速，但产出严格按原序回填、绝不乱序。
每段产出还会过一道「是否被写成摘要 / 是否明显缩水」的自检：疑似就换更硬的提示重做一次；
确凿不达标（空 / 形似摘要 / 跌破硬地板）才退回该段原文，并**逐段记账**（info.fallbacks），回执如实列出是哪几段——
宁可老实说「第 7、12 段没能补齐」，也绝不静默交一份缩水的成稿。拼回按**原切点边界**还原（不再无脑塞空行）。

与 digest 的分工（"两边都要"的两条腿）：
  · digest.condense_media —— "压"：通览合成类上下文塞不下时，高保真提炼成更短的料喂进对话。
  · fulldoc.transform_fulltext —— "不压、全转"：逐字/翻译/校对/润色，整本输出、不缩水。

纯 stdlib、不直接连模型（complete_fn 由调用方注入）→ 可全离线单测。
"""

from __future__ import annotations

import os
import re
import threading

from .digest import _chunk  # 复用：按句切、无标点硬切（切法一字不改；纯空白块丢失由 _segment 逐字兜回，见其 docstring）

SEG_CHARS = 6000  # 每段源字数。比 digest 的 7000 略小——逐段是"输出≈等长"，留足输出空间不超窗。
MAX_WORKERS = 4   # 并发路数（段间独立可并发；输出按原序回填、绝不乱序）。


def _env_ratio(name, default):
    """读环境变量里的比例：读不到 / 解析不了 → 用默认；越界钳到 [0, 1]（>1 等于要求产出比原文还长，荒唐）。"""
    try:
        v = float((os.environ.get(name) or "").strip())
    except (TypeError, ValueError):
        return default
    if v != v:  # NaN
        return default
    return max(0.0, min(1.0, v))


# 缩水判定阈值：产出字符数 < 原段 × 比例 → 判「疑似缩水」，换硬提示重试一次（只是多试一次，绝不据此丢产出）。
SHRINK_RATIO = _env_ratio("OWLAGENT_FULLDOC_SHRINK_RATIO", 0.6)
# 翻译按目标语种放宽 / 收紧「疑似」线：中→英字符会变多（0.45 就够低）、英→中字符会大幅变少（必须放到 0.3），
# 日文与中文字符数相当（0.8 更敏感）。**这条线只决定「要不要多试一次」，绝不决定「要不要丢掉产出」**（见 _HARD_FLOOR_FACTOR）。
# 键同时收中文名 / 英文名 / ISO 码——classify_op 抠出来的 target 是「英文 / 日文 / english」这类任意串，
# 只认 'en'/'ja' 会全部落回全局值、英译中必然误判。查表前统一 strip().lower()，查不到落回 SHRINK_RATIO（安全侧）。
_LANG_RATIO = {
    "en": 0.45, "english": 0.45, "英文": 0.45, "英语": 0.45,
    "ja": 0.8, "japanese": 0.8, "日文": 0.8, "日语": 0.8,
    "ko": 0.6, "korean": 0.6, "韩文": 0.6, "韩语": 0.6,
    "fr": 0.5, "french": 0.5, "法文": 0.5, "法语": 0.5,
    "de": 0.5, "german": 0.5, "德文": 0.5, "德语": 0.5,
    "ru": 0.5, "russian": 0.5, "俄文": 0.5, "俄语": 0.5,
    "es": 0.5, "spanish": 0.5, "西班牙文": 0.5, "西班牙语": 0.5,
    "zh": 0.3, "chinese": 0.3, "中文": 0.3, "汉语": 0.3, "简体中文": 0.3, "繁体中文": 0.3,
}
# 硬地板系数：只有跌破「疑似线 × 本系数」（或空 / 形似摘要）才判定为真缩水、退回原段。
# 介于硬地板与疑似线之间的产出**照样采用**——它多半是一份合格但偏紧凑的译文 / 校对稿，
# 丢掉它换回一段没翻译的原文，才是把「本来能做到的事」换成「做不到」（铁律 0）。
_HARD_FLOOR_FACTOR = 0.5
_HARD_FLOOR_MIN, _HARD_FLOOR_MAX = 0.10, 0.45

_RETRY_SUFFIX = (
    "【二次强调·上一次产出明显短于原文，被判为概括】"
    "这一次必须**逐句翻译 / 逐句处理、一句都不省略**，不得概括、不得合并句子、不得只挑重点、"
    "不得写「以下是…」这类说明；产出篇幅必须与原文相当。"
)

_SUMMARY_HEAD_RE = re.compile(
    r"^\s*(?:以下是|下面是|这段(?:主要)?(?:讲|说|介绍)|本段(?:主要)?(?:讲|说|介绍|内容|大意)"
    r"|摘要|内容摘要|总结如下|概要如下|内容概要|简要总结|要点如下"
    r"|Here(?:'s| is)\s+(?:a\s+)?summary|Summary\s*[:：])"
)

_SEG = threading.local()  # 本线程正在处理的段号 / 总段数 / 是否重试轮（供调用方播报进度、补重试提示）


def current_segment():
    """当前线程正在处理的 (段序号从 1 起, 总段数)；不在逐段处理里返回 (0, 0)。
    给注入的 complete_fn 用：它据此把「第 i/共 N 段」写进限流退避的进度播报里（否则界面上是几分钟的死等）。"""
    return getattr(_SEG, "cur", 0), getattr(_SEG, "total", 0)


def retry_hint():
    """当前线程这一次调用是否是「缩水后的重试轮」；是则返回要追加进 system 的硬提示，否则空串。
    给自带 system 的调用方用（如 filewrite 的重排管线会丢掉 fulldoc 给的 system，靠这个把重试要求补回去）。"""
    return _RETRY_SUFFIX if getattr(_SEG, "retry", False) else ""


def _segment(text, size):
    """切段 + 记住原文边界。返回 (chunks, seps, head)：
      · chunks —— 喂模型的段，**与 digest._chunk 逐字一致**（切法一个字不改）；
      · seps[i] —— 原文里「第 i 段之后、第 i+1 段之前」被 _chunk 丢掉的那段纯空白（通常是 ''）；
      · head —— 第 0 段之前被丢掉的空白。
    恒等式：head + Σ(chunks[i] + seps[i]) == text（逐字节）。

    为什么要这层：_chunk 末行 `[c for c in chunks if c.strip()]` 会把**纯空白块整块丢掉**
    （实测：'甲乙丙。' + '\\n'*20000 + '丁戊己。' 丢一万多个换行）。原先拼回用 "\\n\\n".join 时这洞被噪声掩盖，
    改成按原边界拼回之后就是**真丢字**——绝不丢字是本管线的命根，故在这里逐字兜回，
    且**不改 digest._chunk**（它给 map-reduce 用，丢空白块正是省掉无意义模型调用的既有优化，别去弱化它）。"""
    chunks = _chunk(text, size)
    seps = [""] * len(chunks)
    head = ""
    pos = 0
    try:
        for i, c in enumerate(chunks):
            j = text.index(c, pos)
            gap = text[pos:j]
            if i == 0:
                head = gap
            else:
                seps[i - 1] += gap
            pos = j + len(c)
        if pos < len(text):
            if chunks:
                seps[-1] += text[pos:]
            else:
                head = text
    except ValueError:  # 理论上不可能（chunks 都来自 text）——真出意外就退回「无边界信息」，行为等同旧版，绝不抛
        return chunks, [""] * len(chunks), ""
    return chunks, seps, head


def _suspect_ratio(op, target):
    """这一类活「产出短到什么程度就值得再试一次」的线。translate 按目标语种查表，其余用全局 SHRINK_RATIO。"""
    if op == "translate" and target:
        key = str(target).strip().lower()
        if key in _LANG_RATIO:
            return _LANG_RATIO[key]
    return SHRINK_RATIO


def _looks_like_summary(out, src):
    """产出首行像不像「摘要开场白」。**只有在产出还比原文短时**才算数，且**原段自己就这么开头**的不算
    （原文里本来就有「以下是本次会议议程…」，误判会把一段好好的校对稿丢掉换回原文＝弱化能力）。"""
    if not out:
        return False
    if len(out) >= len((src or "").strip()):  # 与原段**正文**比（产出已 strip 过，拿含空白的原段比会虚高）
        return False
    head = out.lstrip().split("\n", 1)[0][:80]
    if not _SUMMARY_HEAD_RE.search(head):
        return False
    src_head = (src or "").lstrip().split("\n", 1)[0][:80]
    if _SUMMARY_HEAD_RE.search(src_head):
        return False
    return True


# —— op 分类 ——
_TRANSLATE_RE = re.compile(r"翻译|译成|译为|翻成|英译|中译|日译|韩译|法译|德译|译文|translate|translation", re.I)
_PROOFREAD_RE = re.compile(r"校对|校正|勘误|纠错|挑错别字")
_POLISH_RE = re.compile(r"润色|润饰|提升文笔|美化文字|改写得更")
_VERBATIM_RE = re.compile(r"逐字|逐句|逐段|逐条|逐页|誊抄|抄录|规整|整理成规范|整理成正式")


def _detect_lang(t):
    """从"译成X文 / 翻译成X / X译"里抠出目标语言（抠不到返回 None，由调用方兜默认）。"""
    m = re.search(r"(?:翻?译\s*成|翻\s*成|译\s*为|译到)\s*([A-Za-z]{2,12}|[一-鿿]{1,4}?文|[一-鿿]{1,3}语)", t)
    if m:
        return m.group(1).strip()
    if re.search(r"英译|译成英|翻成英|english", t, re.I):
        return "英文"
    if re.search(r"中译|译成中|翻成中|译为中文", t):
        return "中文"
    if re.search(r"日译|译成日|译为日", t):
        return "日文"
    return None


def classify_op(instruction):
    """从用户这句话判断逐段操作类型与（翻译时的）目标语言。
    返回 (op, target)；op ∈ translate/proofread/polish/verbatim；target 为目标语言或 None。
    优先级：翻译 > 校对 > 润色 > 逐字规整（拿不准也归 verbatim：最忠实、原样规范化不增删）。"""
    t = instruction or ""
    if _TRANSLATE_RE.search(t):
        return "translate", _detect_lang(t)
    if _PROOFREAD_RE.search(t):
        return "proofread", None
    if _POLISH_RE.search(t):
        return "polish", None
    return "verbatim", None


# —— 每段"全文输出"系统提示（铁律：只处理本段、输出本段全文、绝不概括/缩写/省略/加按语）——
_COMMON_RULES = (
    "下面给你的是一份长文档的**其中一段**（可能从句中开始或结束）。"
    "只处理这一段、**输出处理后的这一段全文**，硬性要求："
    "①一句不漏、一段不删——原文有多少内容，产出就有多少，篇幅与原文相当；"
    "②**绝不概括、绝不缩写、绝不写成摘要 / 要点 / 纪要**；"
    "③只输出正文本身，不要加「以下是…」「这段讲的是…」之类说明，不要加你的评论、按语或小标题编号；"
    "④原样保留数字、金额、日期、专有名词、条款、列表与段落结构。"
)


def build_op_system(op, target=None):
    """据操作类型生成"逐段全文输出"的系统提示。"""
    if op == "translate":
        lang = target or "英文"
        return (
            f"你是专业笔译。把这一段**完整翻译成{lang}**，忠实传达原意、不漏译不增译、不夹注解。"
            + _COMMON_RULES
            + f"产出就是这一段的{lang}译文本身。"
        )
    if op == "proofread":
        return (
            "你是专业校对。**逐字校对**这一段：改正错别字、标点、明显语病与不通顺处，"
            "但**不改变原意、不删减内容、不重写风格**，没问题的地方原样保留。"
            + _COMMON_RULES
            + "产出是校对订正后的这一段全文。"
        )
    if op == "polish":
        return (
            "你是资深文字编辑。**润色**这一段：让表达更通顺、专业、得体，"
            "但**保留全部信息与原意、不删减事实、不缩短篇幅**。"
            + _COMMON_RULES
            + "产出是润色后的这一段全文。"
        )
    # verbatim：逐字规整（也是拿不准时的兜底——最忠实）
    return (
        "把这一段**逐字规整**成规范、整洁的正文：纠正明显错别字与错乱标点、整理好段落与分行，"
        "**逐字保留全部内容、不改原意、不增不删、不概括**（这是『逐字 / 逐段』活，宁可照抄也绝不省略）。"
        + _COMMON_RULES
        + "产出是规整后的这一段全文。"
    )


def _restore_edges(src, out):
    """把模型产出的首尾空白换成**原段的**首尾空白——这就是「按原切点边界拼回」：
    原段末尾有换行就补回换行（标题 / 列表的行结构不被拼回处糊掉），原段末尾没换行就一个字不加。"""
    lead = src[: len(src) - len(src.lstrip())]
    tail = src[len(src.rstrip()):] if src.strip() else ""
    return lead + out + tail


# 只认「左边是句末标点 + 右边是新句开头」这一种黏连：
# 左边刻意**不收字母数字**——_chunk 对无标点超长串会硬切，切点可能落在词中间，
# 那时补空格等于把一个词劈成两半（丢的是可读性、也是"不弱化"的一部分）。
_GLUE_L = re.compile(r"[.!?;:。！？；：\)\]\"'》」]$")
_GLUE_R = re.compile(r"^[A-Z\(\[\"'《「]")


def _assemble(results, used_model, seps, head):
    """按原文边界拼回：head + Σ(results[i] + seps[i])。
    唯一的例外＝**拉丁文黏连保护**：两段之间原文没有任何空白、两侧又都是拉丁字母 / 数字、且至少一侧是模型产出时，
    补一个半角空格（否则译文会出现 '…is complete.This clause…'）。两段都是原文回填时**一个字不加**（保原文逐字）。"""
    parts = [head]
    n = len(results)
    for i in range(n):
        cur = results[i]
        parts.append(cur)
        sep = seps[i] if i < len(seps) else ""
        if not sep and i + 1 < n:
            nxt = results[i + 1]
            both_raw = (not used_model[i]) and (not used_model[i + 1])
            if (not both_raw) and cur and nxt and _GLUE_L.search(cur[-1:]) and _GLUE_R.search(nxt[:1]):
                sep = " "
        parts.append(sep)
    return "".join(parts)


def transform_fulltext(complete_fn, text, op, target=None, status_cb=None, seg_chars=SEG_CHARS,
                       shrink_ratio=None, summary_guard=True):
    """逐段全文转换：切段 → 每段 complete_fn 全文处理（带缩水自检 + 一次重试）→ 按**原切点边界**拼回。

    返回 (整本产出文本, 段数, 失败退回原文的段数, info)。
    info = {"fallbacks": [{"index": 0 起段号, "chars": 该段原文字数}], "retries": 触发过重试的段数,
            "short": [{"index": .., "ratio": 实际比例}]（采用了但偏短的段·如实备案）, "total": 段数}
    complete_fn(system, user) -> str；某段返回空 / 抛错 / 确凿缩水 → 退回该段原文（绝不丢内容）。

    缩水判定分两层，**绝不把「合格但偏紧凑」的产出丢掉**（铁律 0）：
      · 疑似线（_suspect_ratio）只决定**要不要多试一次**——便宜，试错代价只有一次调用；
      · 硬地板（疑似线 × _HARD_FLOOR_FACTOR）与「形似摘要」才决定**要不要丢弃改用原段**。
        介于两者之间的产出照样采用（英译中天然只有原文三五成字数，丢了它换回一段没翻译的英文才是弱化能力），
        另记进 info["short"] 供回执如实说明。

    shrink_ratio：显式指定「疑似缩水」线；给 0（或 0.0）＝关掉长度判定（调用方本来就要求改写变短时用，
        如 edit_document 的「精简 / 重排」——那里的变短是用户要的，判它缩水就是拒绝干活）。None ＝按 op/target 自动取。
    summary_guard：是否启用「形似摘要」判定；同理，明确要摘要 / 要精简的调用方传 False。
    """
    text = text or ""
    empty_info = {"fallbacks": [], "retries": 0, "short": [], "total": 0}
    if not text.strip():
        return "", 0, 0, empty_info
    system = build_op_system(op, target)
    chunks, seps, head = _segment(text, seg_chars)
    total = len(chunks)
    if total == 0:
        return "", 0, 0, empty_info

    ratio = _suspect_ratio(op, target) if shrink_ratio is None else max(0.0, min(1.0, float(shrink_ratio)))
    hard = max(_HARD_FLOOR_MIN, min(_HARD_FLOOR_MAX, ratio * _HARD_FLOOR_FACTOR)) if ratio > 0 else 0.0

    def _call(i, retry):
        """调一次模型。段号 / 重试标记挂到线程本地，供 complete_fn 播报进度、补重试提示。"""
        _SEG.cur, _SEG.total, _SEG.retry = i + 1, total, retry
        try:
            return (complete_fn(system + (_RETRY_SUFFIX if retry else ""), chunks[i]) or "").strip()
        except Exception:  # noqa: BLE001 单段失败 → 交给下面判定（按空产出走）
            return ""
        finally:
            _SEG.cur, _SEG.total, _SEG.retry = 0, 0, False

    def _one(i):
        """返回 (采用的产出或 ''，是否重试过，实际比例)。'' 表示这一段确凿不达标 → 上层退回原段。"""
        src = chunks[i]
        # 拿**去掉首尾空白后**的原段长度当分母：产出已 strip 过，若用含大段空白的原段比，
        # 一段「四个字 + 六千个换行」的原文会被误判成缩水、白白退回原段（那段空白由 _restore_edges 原样补回，不该算进正文）。
        n = len(src.strip()) or 1
        out = _call(i, False)
        suspect = (not out) or (ratio > 0 and len(out) < n * ratio) or (summary_guard and _looks_like_summary(out, src))
        if not suspect:
            return out, False, len(out) / n
        if status_cb:
            status_cb(f"逐段处理中… 第 {i + 1}/共 {total} 段产出偏短，正在换更严格的要求重做一次…")
        out2 = _call(i, True)
        best = out2 if len(out2) > len(out) else out  # 两次里挑更长的那份（更长＝更可能是全文而非摘要）
        if not best:
            return "", True, 0.0
        if summary_guard and _looks_like_summary(best, src):
            return "", True, len(best) / n     # 确凿写成了摘要 → 退回原段，绝不拿摘要冒充全文
        if hard > 0 and len(best) < n * hard:
            return "", True, len(best) / n     # 跌破硬地板（如 6000 字的段只回 200 字）→ 退回原段
        return best, True, len(best) / n       # 偏短但成立 → **照样采用**（丢了它才是弱化能力），另记进 short

    if status_cb:
        status_cb(f"开始逐段处理（共 {total} 段、全文输出不缩水）…")

    results = [None] * total
    used_model = [False] * total   # 该段用的是模型产出（True）还是原段回填（False）
    fails = 0
    retries = 0
    fallbacks = []
    short = []

    def _collect(i, r, retried, rt):
        nonlocal fails, retries
        if retried:
            retries += 1
        if not r:
            results[i] = chunks[i]          # 退回原段：逐字原样，绝不留空洞、绝不丢内容
            used_model[i] = False
            fails += 1
            fallbacks.append({"index": i, "chars": len(chunks[i])})
        else:
            results[i] = _restore_edges(chunks[i], r)
            used_model[i] = True
            if ratio > 0 and rt < ratio:
                short.append({"index": i, "ratio": round(rt, 3)})

    if total == 1:
        r, retried, rt = _one(0)
        _collect(0, r, retried, rt)
        if status_cb:
            status_cb("逐段处理中… 第 1/共 1 段")
    else:
        import concurrent.futures as cf

        with cf.ThreadPoolExecutor(max_workers=min(MAX_WORKERS, total)) as ex:
            futs = {ex.submit(_one, i): i for i in range(total)}
            done = 0
            for fut in cf.as_completed(futs):
                i = futs[fut]
                try:
                    r, retried, rt = fut.result()
                except Exception:  # noqa: BLE001
                    r, retried, rt = "", False, 0.0
                _collect(i, r, retried, rt)
                done += 1
                if status_cb:
                    status_cb(f"逐段处理中… 第 {done}/共 {total} 段")

    out_text = _assemble(results, used_model, seps, head)
    fallbacks.sort(key=lambda d: d["index"])
    short.sort(key=lambda d: d["index"])
    info = {"fallbacks": fallbacks, "retries": retries, "short": short, "total": total}
    if status_cb:
        if fails:
            status_cb(f"已逐段处理完（{total} 段，其中 {fails} 段保留原文）。正在生成文件…")
        else:
            status_cb(f"已逐段处理完（共 {total} 段）。正在生成文件…")
    return out_text, total, fails, info
