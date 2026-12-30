"""聊天记录整理·统一导出（平台无关编排）。

按平台取「统一消息」→ 整理引擎（去重 / 按人 / 按会话 / 按时间段筛、分组排序）→ 出 Word 原始档案
（分册 + 总目录）。返回 [(文件名, docx字节), …]，**不落盘**——由调用方决定下载 / 存桌面 / 入知识库（隐私可控）。

微信先接（复用 run_wechat 的「定位→取钥→解密→提取」）；企业微信 / 钉钉 / 飞书各补一个 _gather 分支即并入本编排，
出档 / 校验 / 筛选全平台共用，写一次。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable

from .organize import organize
from .chatlog_doc import build_archive, verify_archive, render_plain
from .experience import build_handbook
from .models import Conversation, Message, safe_localtime

# 平台代号 → 中文名（出档标题 / 状态文案 / 友好报错用）。
PLATFORM_LABELS = {
    "wechat": "微信",
    "wecom": "企业微信",
    "dingtalk": "钉钉",
    "feishu": "飞书",
}

# 取不到聊天库钥匙时给用户的出路（2026-09-15 优化盘点·唯一真源：对话工具回执 / 取钥失败的报错共用这一句）。
#   老话术只会让人「在微信里点开一个聊天再试」——可在较新版本的微信（4.1 起）上这招已被实证无效
#   （钥匙不再明文驻留内存，2026-06-19 四种取法穷尽），用户照做还是失败、以为产品坏了。现在如实说清，
#   再给一条真走得通的路：微信资料整理（不需要钥匙）。较早版本微信「点开聊天再试」照旧有效，这半句也留着（铁律 0）。
WECHAT_KEY_HINT = (
    "如果是没取到聊天库的解密钥匙：较新版本的微信（4.1 起）已把钥匙收紧，点开聊天、重启微信也取不到，不是操作的问题——"
    "可以改用「微信资料整理」（organize_materials，不需要钥匙），把微信里收发过的文件、图片、文档、音视频原件归集出来并抽成文字；"
    "较早版本的微信，可以在微信里点开任意一个聊天后再整理一次。"
)

StatusFn = Callable[[str], None]


@dataclass
class ExportStats:
    platform: str
    raw: int = 0
    after_dedup: int = 0
    after_filter: int = 0
    conversations: int = 0
    contacts: int = 0
    span_from: str = ""
    span_to: str = ""
    refined: bool = False  # True＝出的是「成品」（全局速览+分节+目录）；False＝逐条「原始档案」
    archived_ok: bool | None = None
    archived_expected: int = 0
    archived_readback: int = 0
    warnings: list[str] = field(default_factory=list)


def _noop(_t: str) -> None:
    pass


def _stream_text(text: str, on_text: StatusFn, chunk_chars: int = 200_000) -> None:
    """把整篇纯文本档案按行切成 ≤chunk_chars 的块逐块回吐（绝不在行中间切，免截断某条消息）。"""
    if not text:
        return
    buf: list[str] = []
    size = 0
    for ln in text.split("\n"):
        add = len(ln) + 1
        if size + add > chunk_chars and buf:
            on_text("\n".join(buf))
            buf, size = [], 0
        buf.append(ln)
        size += add
    if buf:
        on_text("\n".join(buf))


def _gather(platform: str, *, on_status: StatusFn, wait_seconds: float, restart_client: bool = False
            ) -> tuple[list[Message], int, list[str]]:
    """按平台取统一消息。返回（消息列表, 联系人数, 预警）。未接入的平台抛 RuntimeError（友好文案）。

    restart_client=True：微信平台取钥前先「重启一次微信」（最稳的让密钥回内存的触发方式），供「一键重启再抓」。
    """
    if platform == "wechat":
        from .run_wechat import gather_messages

        def _keycb(attempt: int, remain: float) -> None:
            if attempt == -2:
                on_status("正在重启微信…（若弹出登录界面，请在微信里点一下『进入微信』，随后会自动抓取）")
            elif attempt == -1:
                on_status("正在用兜底法校验数据库密钥（约 1~3 分钟）…")
            else:
                on_status(f"正在获取数据库密钥，剩余 {remain:.0f} 秒…（较早版本的微信点开任意一个聊天可加快；较新版本可能取不到）")

        on_status("正在定位微信数据并读取本地消息库…")
        msgs, st = gather_messages(keep_decrypted=False, wait_seconds=wait_seconds,
                                   on_status=_keycb, restart_client=restart_client)
        return msgs, st.contacts, list(st.warnings)

    label = PLATFORM_LABELS.get(platform, platform)
    raise RuntimeError(f"{label}聊天记录整理还在开发中，当前先支持个人微信。")


# 成品精炼器：(整理好的会话, 标题) -> [(文件名, docx字节)]；由调用方注入（内部用对话模型一次次补全）。
RefineFn = Callable[[list[Conversation], str], list[tuple[str, bytes]]]


def export_chatlog(platform: str, *, since: int | None = None, until: int | None = None,
                   chat: str | None = None, sender: str | None = None,
                   target_words: int | None = None, base_title: str | None = None,
                   refine_fn: RefineFn | None = None, with_handbook: bool = False,
                   on_status: StatusFn | None = None, on_text: StatusFn | None = None,
                   wait_seconds: float = 90.0, restart_client: bool = False
                   ) -> tuple[list[tuple[str, bytes]], ExportStats]:
    """整理某平台聊天记录成 Word（优先「成品」，没精炼器/精炼失败则退回「原始档案」）。

    filters：
      · since/until：时间段（Unix 秒，含两端），供"最近一年/某段时间"。
      · chat：只整理某个会话——1 对 1（联系人名）或群（群名）都走这里，对应"和某某沟通的 / 某某群聊的"。
      · sender：只保留某人发的消息（按发送人显示名），较少用。
    refine_fn：注入的「成品精炼器」(convs, 标题)->[(文件名,docx)]；给了就先出成品（全局速览+分节+目录），
      target_words 等详略控制由调用方在 refine_fn 闭包里落实。炼不出（返回空/抛错）→ 自动退回原始档案，绝不空手、绝不假装。
    with_handbook：再附一本「工作经验手册」（按 8 大业务主题归类、手机号脱敏），就着本次筛过的会话提炼，
      作为额外一项追加在产出末尾；它只增不减、出错也吞掉，绝不影响主产出与对账。
    返回（[(文件名, docx字节)…], 统计）。原始档案末尾一项是总目录；成品是单篇带目录。
    """
    on_status = on_status or _noop
    msgs, contacts, warns = _gather(platform, on_status=on_status, wait_seconds=wait_seconds,
                                    restart_client=restart_client)

    on_status("正在整理（去重 · 按对象/时间筛选 · 分组排序）…")
    convs, ostats = organize(
        msgs,
        since=since, until=until,
        sender_names={sender} if sender else None,
        chat_names={chat} if chat else None,
    )

    label = PLATFORM_LABELS.get(platform, platform)
    # 优先「成品」：注入了精炼器且有会话就先炼；炼不出（返回空/抛错）→ 落回逐条「原始档案」，绝不假装、绝不空手。
    files: list[tuple[str, bytes]] = []
    refined = False
    if refine_fn is not None and convs:
        on_status("正在把整理好的会话精炼成『成品』（逐段读、点要害，请耐心）…")
        title = (base_title or f"{label}聊天整理成品").strip() or f"{label}聊天整理成品"
        try:
            files = refine_fn(convs, title) or []
        except Exception:  # noqa: BLE001 精炼整体失败 → 回退原始档案
            files = []
        refined = bool(files)

    if not files:
        title = (base_title or f"{label}聊天原始档案").strip() or f"{label}聊天原始档案"
        on_status("正在生成 Word 档案…")
        files = build_archive(convs, base_title=title)

    # 对账校验只对「原始档案」做（逐条回读计数）；成品是提炼稿、条数本就不守恒，跳过此校验。
    # 必须在追加「工作经验手册」之前算完——手册不是聊天逐条、不该进对账计数。
    if refined:
        ok, expected, got = None, 0, 0
    else:
        ok, expected, got = verify_archive(files, convs)

    # 追加「工作经验手册」（可选）：就着本次筛过的会话提炼，已脱敏。只增不减——出错也吞掉，绝不连累主产出。
    if with_handbook and convs:
        on_status("正在把这批聊天沉淀成『工作经验手册』（已脱敏）…")
        try:
            flat = [m for c in convs for m in c.messages]
            hb_title = f"{label}工作经验手册"
            files.append((f"{hb_title}.docx", build_handbook(flat, title=hb_title)))
        except Exception:  # noqa: BLE001 手册是附赠品，失败绝不影响主产出
            warns.append("工作经验手册生成失败，已跳过（不影响聊天档案产出）。")

    # 纯文本档案（逐条不删减，与「原始档案」同源）流式回吐，供调用方落盘后「一键导入知识库」长期检索。
    # 注意：导入知识库始终用逐条全文（检索要全），与下载的是成品还是原始档案无关。
    if on_text is not None:
        _stream_text(render_plain(convs), on_text)

    ts = [m.timestamp for c in convs for m in c.messages if m.timestamp]
    _sf = safe_localtime(min(ts)) if ts else None  # 越界/损坏时间戳→None，跨度显示留空而非崩掉整份导出
    _st = safe_localtime(max(ts)) if ts else None
    stats = ExportStats(
        platform=platform,
        raw=ostats.raw,
        after_dedup=ostats.after_dedup,
        after_filter=ostats.after_filter,
        conversations=ostats.conversations,
        contacts=contacts,
        span_from=_sf.strftime("%Y-%m-%d") if _sf else "",
        span_to=_st.strftime("%Y-%m-%d") if _st else "",
        refined=refined,
        archived_ok=ok,
        archived_expected=expected,
        archived_readback=got,
        warnings=warns,
    )
    return files, stats
