"""
共用整理引擎——把「统一消息」整理成可出文档的结构。平台无关。

接入层（微信 / 企业微信 / 钉钉 / 飞书…）各自产出 Message 列表，本引擎只认 Message：
去重 → （可选）按人 / 按会话筛选 → 会话内按时间排序 → 按会话分组。写一次，四平台共用。

注：正文清洗已在接入层 clean_text 完成，这里不再重复清洗，只做「整理」。
"""
from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass

from .models import Conversation, Message


def dedup(messages: list[Message]) -> list[Message]:
    """去掉完全重复的消息（同会话+同时间+同发送人+同正文）。保持原有先后顺序。"""
    seen: set[tuple] = set()
    out: list[Message] = []
    for m in messages:
        key = m.dedup_key()
        if key in seen:
            continue
        seen.add(key)
        out.append(m)
    return out


def sort_within_chat(messages: list[Message]) -> list[Message]:
    """同一会话内：先按发送时间，再按平台内序号（同秒消息保序）。"""
    return sorted(messages, key=lambda m: (m.timestamp, m.sort_seq))


def filter_by_sender(messages: list[Message], *, ids: set[str] | None = None,
                     names: set[str] | None = None) -> list[Message]:
    """只保留指定发送人的消息（按内部标识或显示名匹配，命中其一即可）。"""
    if not ids and not names:
        return list(messages)
    ids = ids or set()
    names = names or set()
    return [m for m in messages if m.sender_id in ids or m.sender_name in names]


def filter_by_chat(messages: list[Message], *, ids: set[str] | None = None,
                   names: set[str] | None = None) -> list[Message]:
    """只保留指定会话的消息（按会话标识或会话名匹配）。"""
    if not ids and not names:
        return list(messages)
    ids = ids or set()
    names = names or set()
    return [m for m in messages if m.chat_id in ids or m.chat_name in names]


def filter_by_time(messages: list[Message], *, since: int | None = None,
                   until: int | None = None) -> list[Message]:
    """只保留时间落在 [since, until] 内的消息（Unix 秒，含两端）。任一端为 None 即不设该端。

    时间戳为 0/缺失的消息：仅当未设任何时间界时才保留——设了范围就说明用户要某段时间，无时间的丢掉免污染。
    """
    if since is None and until is None:
        return list(messages)
    out: list[Message] = []
    for m in messages:
        if not m.timestamp:
            continue
        if since is not None and m.timestamp < since:
            continue
        if until is not None and m.timestamp > until:
            continue
        out.append(m)
    return out


def group_by_chat(messages: list[Message]) -> list[Conversation]:
    """按会话分组：组内按时间排序，组间按『最近一条消息时间』倒序（最近活跃的排前面）。"""
    buckets: "OrderedDict[str, Conversation]" = OrderedDict()
    for m in messages:
        conv = buckets.get(m.chat_id)
        if conv is None:
            conv = Conversation(chat_id=m.chat_id, chat_name=m.chat_name or m.chat_id)
            buckets[m.chat_id] = conv
        conv.messages.append(m)
    convs = list(buckets.values())
    for conv in convs:
        conv.messages = sort_within_chat(conv.messages)
    convs.sort(key=lambda c: c.time_range[1], reverse=True)
    return convs


@dataclass
class OrganizeStats:
    raw: int               # 进来的原始条数
    after_dedup: int       # 去重后条数
    duplicates: int        # 去掉的重复条数
    after_filter: int      # 按人/会话筛选后条数
    conversations: int     # 会话数
    senders: int           # 发言人数
    system: int            # 系统提示条数


def organize(messages: list[Message], *, drop_system: bool = False,
             sender_ids: set[str] | None = None, sender_names: set[str] | None = None,
             chat_ids: set[str] | None = None, chat_names: set[str] | None = None,
             since: int | None = None, until: int | None = None
             ) -> tuple[list[Conversation], OrganizeStats]:
    """一站式整理：去重 →（可选）丢系统提示 →（可选）按人/按会话筛 →（可选）按时间段筛 → 分组排序。

    since/until：Unix 秒，只留这段时间内的消息（含两端），供"最近一年/某段时间"用。
    返回（会话列表, 统计）。会话列表已是「最近活跃在前、组内时间升序」的可出文档结构。
    """
    raw = len(messages)
    msgs = dedup(messages)
    after_dedup = len(msgs)

    if drop_system:
        msgs = [m for m in msgs if not m.is_system]
    if sender_ids or sender_names:
        msgs = filter_by_sender(msgs, ids=sender_ids, names=sender_names)
    if chat_ids or chat_names:
        msgs = filter_by_chat(msgs, ids=chat_ids, names=chat_names)
    if since is not None or until is not None:
        msgs = filter_by_time(msgs, since=since, until=until)
    after_filter = len(msgs)

    convs = group_by_chat(msgs)
    stats = OrganizeStats(
        raw=raw,
        after_dedup=after_dedup,
        duplicates=raw - after_dedup,
        after_filter=after_filter,
        conversations=len(convs),
        senders=len({m.sender_id for m in msgs}),
        system=sum(1 for m in msgs if m.is_system),
    )
    return convs, stats
