"""
聊天存档·出文档：整理好的会话 → 多本 Word「原始档案」+ 一份「总目录」。

· 忠实存档：每条消息「时间 + 发送人 + 正文原样」落一段，正文绝不被当 Markdown 解析（聊天原文常含 # | * ` 等记号）。
· 分册：消息量大时按「每册条数预算」拆成多本 Word，免单文件过大打不开（与旧版一次几万条分多份同理）。
· 总目录：另出一本，列清每本各装哪些会话（名称 / 条数 / 时间跨度），跨册导航。

复用 owlagent_engine.docgen：与全平台报告共用同一套字体 / 页脚页码 / 目录自动刷新。本模块只排版，不碰解密/提取。
"""
from __future__ import annotations

import io
import re
import zipfile

from owlagent_engine.docgen import archive_to_docx, markdown_to_docx

from .models import Conversation, safe_localtime

# 每本档案的消息条数预算：超过就开新一本（单本太大 Word 打开慢/易报损）。
MESSAGES_PER_FILE = 25000

# 正文消息行的开头：时间戳（或时间未知占位）+ 两个空格，用于反向读回时只数正文、不数标题/目录。
_MSG_LINE_RE = re.compile(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}|-{5}\?\?-\?\?)  ")
_WT_RE = re.compile(r"<w:t[^>]*>(.*?)</w:t>", re.S)
_UNESC = (("&lt;", "<"), ("&gt;", ">"), ("&quot;", '"'), ("&#39;", "'"), ("&amp;", "&"))


def _fmt_ts(ts: int) -> str:
    t = safe_localtime(ts)
    # 占位「-----??-??」两头都认（反向读回正则 _MSG_LINE_RE 依赖它）——越界/损坏时间戳也走这条占位，绝不崩。
    return t.strftime("%Y-%m-%d %H:%M") if t else "-----??-??"


def _span(conv: Conversation) -> tuple[str, str]:
    lo, hi = conv.time_range
    a, b = safe_localtime(lo), safe_localtime(hi)
    if not a:
        return ("", "")
    return (a.strftime("%Y-%m-%d"), (b or a).strftime("%Y-%m-%d"))


def _conv_section(conv: Conversation) -> tuple[str, list[str]]:
    """一个会话 → (小标题, 逐条正文行)。小标题进目录，正文行原样落段。"""
    lo, hi = _span(conv)
    span_txt = f"{lo} ~ {hi}" if lo else "时间未知"
    title = f"{conv.chat_name}（{conv.count} 条 · {span_txt}）"
    lines: list[str] = []
    for m in conv.messages:
        body = m.text.replace("\n", "  ⏎  ")  # 多行正文并成一行，保留软回车标记，绝不丢内容
        tag = "［系统］" if m.is_system else ""
        lines.append(f"{_fmt_ts(m.timestamp)}  {m.sender_name}：{tag}{body}")
    return title, lines


def render_plain(convs: list[Conversation]) -> str:
    """整理好的会话 → 纯文本档案（供「导入知识库」用，与 Word 同源同内容、逐条不删减）。
    每个会话一个『【会话名（N 条 · 跨度）】』块 + 逐条正文行；会话间空一行。"""
    blocks: list[str] = []
    for c in convs:
        title, lines = _conv_section(c)
        blocks.append("【" + title + "】\n" + "\n".join(lines))
    return "\n\n".join(blocks)


def split_into_files(convs: list[Conversation], budget: int = MESSAGES_PER_FILE
                     ) -> list[list[Conversation]]:
    """把会话按『条数预算』贪心打包成多本（会话整本不拆开；最近活跃的在前，沿用整理引擎给的顺序）。"""
    files: list[list[Conversation]] = []
    cur: list[Conversation] = []
    cur_n = 0
    for c in convs:
        if cur and cur_n + c.count > budget:
            files.append(cur)
            cur, cur_n = [], 0
        cur.append(c)
        cur_n += c.count
    if cur:
        files.append(cur)
    return files


def build_archive(convs: list[Conversation], base_title: str = "微信聊天原始档案"
                  ) -> list[tuple[str, bytes]]:
    """整理好的会话 → [(文件名, .docx字节), ...]。末尾一项是『总目录』。

    返回字节，不落盘——由调用方决定写到哪（隐私可控）。
    """
    files = split_into_files(convs)
    total = len(files)
    out: list[tuple[str, bytes]] = []

    for idx, group in enumerate(files, 1):
        sections = [_conv_section(c) for c in group]
        suffix = f"（第 {idx}/{total} 册）" if total > 1 else ""
        data = archive_to_docx(base_title + suffix, sections)
        out.append((f"{base_title}_{idx:02d}.docx", data))

    # 总目录（用 markdown 表格排版，跨册一览）
    n_conv = sum(len(g) for g in files)
    n_msg = sum(c.count for g in files for c in g)
    md: list[str] = [f"# {base_title}·总目录", "",
                     f"共 **{n_conv}** 个会话、**{n_msg}** 条消息，分 **{total}** 册存档。", ""]
    for idx, group in enumerate(files, 1):
        md.append(f"## 第 {idx} 册：{base_title}_{idx:02d}.docx")
        md.append("")
        md.append("| 会话 | 条数 | 时间跨度 |")
        md.append("| --- | --- | --- |")
        for c in group:
            lo, hi = _span(c)
            nm = (c.chat_name or c.chat_id).replace("|", "／").replace("\n", " ")
            md.append(f"| {nm} | {c.count} | {lo}~{hi} |")
        md.append("")
    index_data = markdown_to_docx(base_title + "·总目录", "\n".join(md))
    out.append((f"{base_title}_00_总目录.docx", index_data))
    return out


def _count_msg_lines(docx_bytes: bytes) -> int:
    """从一本 Word 字节里数出『正文消息行』数：解开 docx → 读 document.xml → 数开头是时间戳的段落。"""
    with zipfile.ZipFile(io.BytesIO(docx_bytes)) as z:
        xml = z.read("word/document.xml").decode("utf-8")
    n = 0
    for frag in _WT_RE.findall(xml):
        for a, b in _UNESC:
            frag = frag.replace(a, b)
        if _MSG_LINE_RE.match(frag):
            n += 1
    return n


def count_archived_messages(files: list[tuple[str, bytes]]) -> int:
    """反向读回：把已生成的各册档案再读一遍，数出落盘的正文消息总条数（跳过总目录册）。"""
    return sum(_count_msg_lines(data) for name, data in files if "总目录" not in name)


def verify_archive(files: list[tuple[str, bytes]], convs: list[Conversation]) -> tuple[bool, int, int]:
    """对账：出档前应有的条数 vs. 从成品 Word 反读回的条数。返回（是否相符, 期望, 实读）。"""
    expected = sum(c.count for c in convs)
    got = count_archived_messages(files)
    return (expected == got, expected, got)
