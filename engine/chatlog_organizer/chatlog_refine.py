"""聊天记录·成品精炼：把整理好的会话（逐条原文）→ 通俗易懂、点到要害的「成品」Word。

成品形态（用户定调·形态③）：**一篇「全局要点速览」 + 各重要会话分节细说 + 自动目录**。
详尽但不啰嗦，直说实质；严禁"根据资料显示/综上所述/统一口径"之类废话，严禁做"版本分析"。

本模块**不直接调模型**——由调用方注入 `complete_fn(system, user) -> str`（一次 LLM 补全，含回退链），
本模块只管「把会话切块 → 提炼要点 → 拼装成品」。任何一段提炼失败都**保留该会话原文**、绝不丢内容；
整体一条都炼不出来时返回空，由调用方回退到「原始档案」（绝不假装成品、绝不编造）。
"""
from __future__ import annotations

import concurrent.futures as cf
import re
from typing import Callable

from owlagent_engine.docgen import markdown_to_docx

from .models import Conversation, safe_localtime

CompleteFn = Callable[[str, str], str]

# 单个会话喂给模型的单块上限（字符；中文≈1字1token）。超过则对这个会话内部做 map-reduce。
CHUNK_CHARS = 7000
# 会话级并发路数（远程模型）：多个会话同时炼，提速；与 digest 的 map 并发同量级。
CONV_WORKERS = 4
# 一个会话最多切多少块（极长会话兜底，防单会话烧太多次调用）。
MAX_CHUNKS_PER_CONV = 40
# 「全局速览」输入上限（字符）：会话一多、各节要点拼起来会很长，超过就先分批缩再合成，
# 免得单次提示词撑爆模型上下文、被截断或整段失败（那样速览会静默消失）。
GLOBAL_CHUNK_CHARS = 12000

# —— 提炼单个会话的要点（用户硬要求写进系统提示）——
_CONV_SYS = (
    "你在帮用户把一段聊天记录整理成「通俗易懂的成品纪要」。这段是他和某个联系人或某个群的往来。"
    "请提炼这段聊天里真正有用的实质内容：聊了哪些事、谈成/确定了什么、有什么待办或承诺、"
    "以及关键信息（金额、时间、地点、数量、电话/微信、人名公司名等）。"
    "要求：点到要害、详尽但不啰嗦、像给老板看的纪要那样清楚。用简短小标题＋要点条目组织。"
    "严禁出现『根据资料显示/从资料中看出/综上所述/统一口径/由此可见』这类废话套话；"
    "严禁做『版本分析』或复述聊天格式；直接讲事情本身。这段确实没什么实质内容，就只回一句『（本段无重点）』。"
)
_CONV_MAP_SYS = (
    "下面是一段较长聊天记录的其中一部分（可能不完整、有口语和重复）。"
    "只提炼这一部分里的关键信息：聊了什么事、结论/决定、待办/承诺、关键数据（金额/时间/地点/数量/联系方式/人名公司）。"
    "用简洁要点输出，别复述原文、别加套话；这部分没重点就只回『（本段无重点）』。"
)
_CONV_REDUCE_SYS = (
    "下面是同一个聊天对象、按时间先后分段提炼出的要点。请合并成一份条理清楚、不重复的成品纪要："
    "用小标题分组（按实际内容取舍，如『谈的事』『结论与决定』『待办与承诺』『关键信息』），"
    "合并同类、去掉重复、保留所有要紧信息，按逻辑顺序组织。只输出纪要正文，通俗易懂、点到要害，不要任何套话。"
)
# —— 汇成「全局要点速览」——
_GLOBAL_SYS = (
    "下面是用户各个聊天对象/群各自的要点纪要。请汇成一段『全局要点速览』，放在成品最前面："
    "这段时间里最要紧的事、主要进展、达成的结论、还没了结的待办、值得记住的人和关键数字，挑最值得关注的讲。"
    "通俗易懂、点到要害，像开场摘要那样让人三两分钟看懂大局；细节在后面各节，这里不必逐条复述。"
    "严禁废话套话和『版本分析』。只输出速览正文。"
)
# 速览·分批缩（会话太多时先把一批要点浓成一小段，再交给上面的 _GLOBAL_SYS 合成总速览）
_GLOBAL_MAP_SYS = (
    "下面是用户其中一部分聊天对象的要点纪要。先把这一批浓缩成一小段『阶段要点』："
    "挑出这批里最要紧的事、主要进展、达成的结论、还没了结的待办、值得记住的人和关键数字，简洁成段。"
    "别逐条复述、别加套话——这是为后面合成『全局速览』做准备。只输出这段阶段要点。"
)


def _fmt_ts(ts: int) -> str:
    t = safe_localtime(ts)
    return t.strftime("%Y-%m-%d %H:%M") if t else "??"


def _conv_text(conv: Conversation) -> str:
    """把一个会话的逐条消息拼成给模型看的纯文本（时间 发送人：正文）。"""
    lines: list[str] = []
    for m in conv.messages:
        body = (m.text or "").replace("\n", " ")
        tag = "［系统］" if m.is_system else ""
        lines.append(f"{_fmt_ts(m.timestamp)} {m.sender_name}：{tag}{body}")
    return "\n".join(lines)


def _chunk(text: str, size: int) -> list[str]:
    """按行/句末切，再贪心攒到约 size 一块；无标点的超长串硬切，绝不无限长。"""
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


def _budget_hint(budget: int | None) -> str:
    """把"本节目标字数"变成一句温和的详略提示（不注水、不硬凑、空则不加）。"""
    if budget and budget > 0:
        return (f" 这一节在成品里大致占 {budget} 字上下，请据此把握详略——"
                "要紧的多写、平淡的精简，但绝不为凑字数注水或复述原文。")
    return ""


def _alloc_budgets(convs: list[Conversation], target_words: int | None):
    """把总目标字数按各会话消息量加权，分到「全局速览 + 各会话节」。

    返回 (速览预算, [各会话预算...])；target_words 为空 → 全 None（不限，行为同旧版）。
    """
    n = len(convs)
    if not target_words or target_words <= 0:
        return None, [None] * n
    ov = max(150, int(target_words * 0.15))  # 速览占 ~15%（至少 150 字）
    body = max(0, target_words - ov)
    weights = [max(1, c.count) for c in convs]  # 按消息条数加权：大会话分到更多字
    wsum = sum(weights) or 1
    per = [max(40, int(body * w / wsum)) for w in weights]  # 每节至少 40 字、免被压成一行
    return ov, per


def _refine_one(conv: Conversation, complete_fn: CompleteFn,
                budget: int | None = None) -> str | None:
    """把一个会话炼成成品纪要正文（markdown 片段）。失败返回 None（由上层保留原文兜底）。"""
    text = _conv_text(conv)
    if not text.strip():
        return None
    hint = _budget_hint(budget)  # 篇幅旋钮：把本节字数目标揉进系统提示（map 抽取阶段不限，只在成稿处约束）
    try:
        if len(text) <= CHUNK_CHARS:
            return (complete_fn(_CONV_SYS + hint, text) or "").strip() or None
        # 会话太长：切块逐块提炼（map）→ 合并（reduce）
        chunks = _chunk(text, CHUNK_CHARS)[:MAX_CHUNKS_PER_CONV]
        parts: list[str] = []
        for c in chunks:
            r = (complete_fn(_CONV_MAP_SYS, c) or "").strip()
            if r and "本段无重点" not in r:
                parts.append(r)
        if not parts:
            return None
        combined = "\n".join(parts)
        return (complete_fn(_CONV_REDUCE_SYS + hint, combined) or "").strip() or combined
    except Exception:  # noqa: BLE001 单会话提炼失败 → 让上层保留原文，绝不整篇崩
        return None


def _raw_excerpt(conv: Conversation, limit: int = 4000) -> str:
    """提炼失败时的兜底：保留该会话原文片段（绝不丢内容），超长截断并标注。"""
    text = _conv_text(conv)
    if len(text) > limit:
        text = text[:limit] + f"\n…（原文较长，此处保留前 {limit} 字；完整逐条请用「原始档案」）"
    return text


def _span(conv: Conversation) -> str:
    lo, hi = conv.time_range
    a, b = safe_localtime(lo), safe_localtime(hi)
    if not a:
        return "时间未知"
    return f"{a:%Y-%m-%d} ~ {(b or a):%Y-%m-%d}"


def _safe_complete(complete_fn: CompleteFn, system: str, user: str) -> str:
    """跑一次补全、吞掉异常返回空串（速览这种"锦上添花"步骤失败不该带崩整篇）。"""
    try:
        return (complete_fn(system, user) or "").strip()
    except Exception:  # noqa: BLE001
        return ""


def _global_overview(digests: list[str], complete_fn: CompleteFn, ov_budget: int | None) -> str:
    """把各会话要点汇成『全局速览』。会话很多、要点拼起来太长时先分批缩再合成，
    绝不让单次提示词撑爆模型上下文（否则速览会被截断或静默消失——那恰恰是用户最看重的开篇摘要）。"""
    if not digests:
        return ""
    note = (f"（这段『全局速览』大致写 {ov_budget} 字上下，详略得当、不要注水。）\n\n"
            if ov_budget else "")
    joined = "\n\n".join(digests)
    if len(joined) <= GLOBAL_CHUNK_CHARS:
        return _safe_complete(complete_fn, _GLOBAL_SYS, note + joined)
    # 太长：分批把每批要点缩成『阶段要点』(map)，必要时再缩几层，直到能一次合成
    combined = joined
    for _ in range(4):  # 有限层，防极端规模下死循环
        mids = [m for m in (_safe_complete(complete_fn, _GLOBAL_MAP_SYS, c)
                            for c in _chunk(combined, GLOBAL_CHUNK_CHARS)) if m]
        if not mids:
            return ""  # 一段都没缩出来 → 放弃速览（各节成品不受影响）
        nxt = "\n\n".join(mids)
        if len(nxt) <= GLOBAL_CHUNK_CHARS or nxt == combined:
            combined = nxt
            break
        combined = nxt
    # 合成总速览（reduce）；万一这次也失败，至少返回缩好的中间稿，绝不丢速览
    return _safe_complete(complete_fn, _GLOBAL_SYS, note + combined) or combined


def refine_conversations(convs: list[Conversation], *, complete_fn: CompleteFn,
                         target_words: int | None = None, on_status=None,
                         base_title: str = "微信聊天整理成品") -> list[tuple[str, bytes]]:
    """整理好的会话 → 「成品」Word（全局速览 + 各会话分节 + 自动目录）。

    complete_fn：注入的一次 LLM 补全 (system, user)->str。
    target_words：成品总目标字数（soft 软目标）。会按各会话消息量加权分到速览与每一节，
        让整篇详略跟着旋钮走（不是只改开篇速览）；None 则不限、按内容自然详略。
    返回 [(文件名, docx字节)]。**一条都没炼出来返回 []**（调用方据此回退原始档案）。
    """
    convs = [c for c in convs if c.messages]
    if not convs:
        return []
    total = len(convs)
    if on_status:
        on_status(f"正在把 {total} 个会话逐个精炼成成品（这一步要逐段读、请耐心）…")

    # 篇幅旋钮：把总目标字数按消息量加权，分到速览与各会话节（空＝不限）
    ov_budget, conv_budgets = _alloc_budgets(convs, target_words)

    # 逐会话并发提炼
    refined: list[str | None] = [None] * total
    done = 0
    with cf.ThreadPoolExecutor(max_workers=CONV_WORKERS) as ex:
        futs = {ex.submit(_refine_one, convs[i], complete_fn, conv_budgets[i]): i for i in range(total)}
        for fut in cf.as_completed(futs):
            i = futs[fut]
            try:
                refined[i] = fut.result()
            except Exception:  # noqa: BLE001
                refined[i] = None
            done += 1
            if on_status:
                on_status(f"正在精炼成品… 第 {done}/共 {total} 个会话")

    ok = sum(1 for r in refined if r and r.strip())
    if ok == 0:
        return []  # 全军覆没 → 让调用方回退「原始档案」，绝不假装成品

    # 全局速览：拿炼出来的各会话要点合成开篇（带会话名，便于模型抓重点）
    if on_status:
        on_status("正在提炼『全局要点速览』…")
    digest_for_global: list[str] = []
    for i, c in enumerate(convs):
        if refined[i] and refined[i].strip():
            digest_for_global.append(f"【{c.chat_name}】\n{refined[i].strip()}")
    overview = _global_overview(digest_for_global, complete_fn, ov_budget)

    # 拼装 markdown：大标题 → 目录(由各 ## 标题自动生成) → 全局速览 → 各会话分节
    md: list[str] = []
    if overview:
        md.append("## 全局要点速览")
        md.append("")
        md.append(overview)
        md.append("")
    for i, c in enumerate(convs):
        md.append(f"## {c.chat_name}（{c.count} 条 · {_span(c)}）")
        md.append("")
        if refined[i] and refined[i].strip():
            md.append(refined[i].strip())
        else:
            md.append("> （这段没能自动精炼，下面保留原文，便于你自行查阅）")
            md.append("")
            md.append(_raw_excerpt(c))
        md.append("")

    data = markdown_to_docx(base_title, "\n".join(md))
    return [(f"{base_title}.docx", data)]
