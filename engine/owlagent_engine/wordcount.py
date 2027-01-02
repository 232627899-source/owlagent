# -*- coding: utf-8 -*-
"""字数/页数目标族（T125·2026-09-05）：
「不少于 N 字」「14 页 PPT」这类**明确的量化目标**，从用户原话/交付口径记忆里认出来，注入成本轮模块变量，
供 make_document / transform_document 当默认值；成品出完按**去记号计字**如实对账，差额落进本族的差额账
（cli_chat 据此自动续写并入同一份文件——数出来不够就接着写，不是数出来不够只报个数）。
纯 stdlib、零依赖、可全离线单测；状态全在本模块自己的全局里（tools.py 只再导出函数，绝不搬变量）。

★口径纪律：「字数」这把尺全仓只有这一处真源（plain_len）——make_document 的回执字数、transform_document 的
  回执字数、差额判定、聊天窗自动补写的阈值，全吃同一把尺，绝不各写一份（T129 已定死的表格数值口径同理：
  表格单元格里的字**照计**，只去掉 | 与分隔行本身）。
"""
import re

# —— 用户明确的字数要求（T22·2026-09-03 从 cli_chat 原样搬入，正则一个字不改）——
# 「不少于8000字」「至少1万字」「3000字以上」。只认明确数字，模糊词（详细点/多写点）不算。
WORD_REQ_RE = re.compile(r"(?:不少于|至少|起码|最少)\s*([0-9]+(?:\.[0-9]+)?)\s*(万)?\s*字|([0-9]+(?:\.[0-9]+)?)\s*(万)?\s*字以上")
# ★chat-core-14（2026-09-12 审查发现）：中文数字（「至少一万字」「不少于三千五百字」）原先不触发成品纪律补写——
#   同一判定、补中文数字一路；阿拉伯数字路径逐字节零回归。
WORD_REQ_CN_RE = re.compile(r"(?:不少于|至少|起码|最少)\s*([零一二三四五六七八九十百千万两]+)\s*(万)?\s*字|([零一二三四五六七八九十百千万两]+)\s*(万)?\s*字以上")

_CN_DIGIT = {"零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}


def _cn_to_int(s: str) -> int:
    """中文数字 → 整数（一~九/两、十、百、千、万；「十万」「三千五百」「两万」都成立）。解析不出 → 0（不认不误报）。"""
    s = (s or "").strip()
    if not s:
        return 0
    total, section, num = 0, 0, 0
    for ch in s:
        if ch in _CN_DIGIT:
            num = _CN_DIGIT[ch]
        elif ch == "十":
            section += (num or 1) * 10
            num = 0
        elif ch == "百":
            section += (num or 1) * 100
            num = 0
        elif ch == "千":
            section += (num or 1) * 1000
            num = 0
        elif ch == "万":
            total += (section + num) * 10000
            section = num = 0
        else:
            return 0
    return total + section + num

# —— Word / 演示文稿页数目标（T125）——只在同一段话里**同时**出现对应文档意图词时才认，
#    否则「翻到第 3 页」「这个要求有 14 页」会被误当成页数目标（误触＝弱化）。
PAGE_REQ_RE = re.compile(r"([0-9]{1,3})\s*页")
_PAGE_ORDINAL_RE = re.compile(r"第\s*[0-9]+\s*页")          # 「第 3 页」是序号不是目标，先剔掉再数
_PAGE_INTENT_RE = re.compile(r"ppt|pptx|幻灯|演示|slide|word|docx|文档|报告|手册", re.I)
_PAGE_MIN, _PAGE_MAX = 1, 200                              # 1~200 之外一律不认（防「1000页」这类明显不是页数目标的数）

# 「写够了」的判定阈值：与 cli_chat 聊天窗自动补写层同值＝**同一把尺**（改这里两边一起变，绝不各写一份）。
SHORTFALL_RATIO = 0.92

# —— 本轮注入值 + 差额账（模块级·逐轮由 roundreset._files() 清）——
_WORD_TARGET = 0   # 本轮字数目标（0＝用户没给·逐字节零回归）
_PAGE_TARGET = 0   # 本轮Word / 演示文稿页数目标（0＝没给）
_DOC_GAP = {}      # 本轮文档差额账：{"kind","unit","target","actual","gap","name","path","fmt"}


# 只规范化篇幅提示中的量词和部分繁体字，不改写用户交付内容。
_LENGTH_CHARS = str.maketrans("於萬兩頁報檔燈冊碼", "于万两页报档灯册码")
_CONTINUE_DRAFT = re.compile(
    r"(?:[请請]?(?:(?:继续|繼續|接[着著]|往下)(?:[写寫]|完成|[写寫]完|正文)?|[续續][写寫])"
    r"|(?:please\s+)?(?:continue|keep going|go on))[。！!.…\s]*", re.I)


def draft_targets(messages, *, plan_continuation=False):
    """以最新实质请求为准。仅明确续写时才继承目标，并扣除同一稿已交付的文字。"""
    from .agentthink import _strip_think

    history = reversed(messages or [])
    continuing = False
    # 后端明确标记的最后一句是调度指令，不是新的用户要求。不要通过匹配文本猜测。
    if plan_continuation and messages and messages[-1].get("role") == "user":
        next(history)
        continuing = True
    written = 0
    for msg in history:
        role, text = msg.get("role") or "user", msg.get("content")
        if role == "assistant" and continuing and isinstance(text, str):
            written += plain_len(_strip_think(text))
        if role != "user":
            continue
        if not isinstance(text, str) or not text.strip():
            break
        if not msg.get("images") and _CONTINUE_DRAFT.fullmatch(text.strip()):
            continuing = True
            continue
        return word_count_target([text]), page_count_target([text]), written
    return 0, 0, 0


def word_count_target(texts) -> int:
    """从用户文本里提取最高的明确字数要求（0＝没有明确要求）。中文数字与阿拉伯数字同权（chat-core-14）。"""
    best = 0
    for t in texts or []:
        if not isinstance(t, str):
            continue
        t = t.translate(_LENGTH_CHARS)
        for m in WORD_REQ_RE.finditer(t):
            for num, wan in ((m.group(1), m.group(2)), (m.group(3), m.group(4))):
                if num:
                    n = float(num) * (10000.0 if wan else 1.0)
                    best = max(best, int(n))
        for m in WORD_REQ_CN_RE.finditer(t):
            for num, wan in ((m.group(1), m.group(2)), (m.group(3), m.group(4))):
                if num:
                    n = _cn_to_int(num) * (10000 if wan else 1)
                    best = max(best, n)
    return best


def page_count_target(texts) -> int:
    """从用户文本里提取Word / 演示文稿页数目标（0＝没有明确要求）。

    只在**同一段话**里同时出现 Word / 演示文稿意图词时才认；「第 N 页」这类序号先剔掉；
    多处出现取最大（「先做 20 页」「改成 24 页」→ 24）；1~200 之外一律不认。
    """
    best = 0
    for t in texts or []:
        if not isinstance(t, str):
            continue
        t = t.translate(_LENGTH_CHARS)
        if not _PAGE_INTENT_RE.search(t):
            continue
        for m in PAGE_REQ_RE.finditer(_PAGE_ORDINAL_RE.sub("", t)):
            n = int(m.group(1))
            if _PAGE_MIN <= n <= _PAGE_MAX:
                best = max(best, n)
    return best


def plain_len(md) -> int:
    """去记号计字：Markdown 成稿里**真正会变成正文的字**有多少个（≈Word 的「字符数(不计空格)」）。

    只去记号、**绝不去正文**（铁律 0）：代码围栏行删掉但围栏内的代码正文照计（那些字真的会进 Word）；
    表格只去掉 | 与分隔行本身、单元格里的文字照计；链接只留显示文字；图片整体不计（图不是字）。
    """
    t = (md or "")
    if not isinstance(t, str):
        return 0
    t = t.replace("\r\n", "\n").replace("\r", "\n")
    t = re.sub(r"^\s*```.*$", "", t, flags=re.M)                    # 代码围栏行（围栏内正文照计）
    t = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", t)                      # 图片整体不计
    t = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", t)                  # 链接只留显示文字
    t = re.sub(r"^\s*[-*_]{3,}\s*$", "", t, flags=re.M)             # 分隔线整行
    t = re.sub(r"^\s{0,3}#{1,6}\s+", "", t, flags=re.M)             # 标题井号
    t = re.sub(r"^\s*>\s?", "", t, flags=re.M)                      # 引用符
    t = re.sub(r"^\s*(?:[-*+]|\d+[.、)])\s+", "", t, flags=re.M)    # 列表符 / 序号
    t = re.sub(r"^\s*\|?[\s:|-]*\|[\s:|-]*$", "", t, flags=re.M)    # 表格分隔行整行
    t = t.replace("|", "")                                          # 表格竖线（单元格文字保留）
    t = re.sub(r"~~(.+?)~~", r"\1", t)                              # 行内记号：去壳留字
    t = re.sub(r"\*\*(.+?)\*\*", r"\1", t)
    t = re.sub(r"\*(.+?)\*", r"\1", t)
    t = re.sub(r"`([^`]+?)`", r"\1", t)
    return len(re.sub(r"\s+", "", t))


def set_word_target(n) -> None:
    """注入本轮字数目标（非法/负数一律归 0＝没有目标）。"""
    global _WORD_TARGET
    try:
        _WORD_TARGET = max(0, int(n or 0))
    except (TypeError, ValueError):
        _WORD_TARGET = 0


def word_target() -> int:
    return _WORD_TARGET


def set_page_target(n) -> None:
    """注入本轮Word / 演示文稿页数目标（非法/负数一律归 0）。"""
    global _PAGE_TARGET
    try:
        _PAGE_TARGET = max(0, int(n or 0))
    except (TypeError, ValueError):
        _PAGE_TARGET = 0


def page_target() -> int:
    return _PAGE_TARGET


def set_doc_gap(info) -> None:
    """记一笔本轮差额账（就地改键·绝不重新赋值，见 roundreset 的别名铁规矩）。"""
    _DOC_GAP.clear()
    _DOC_GAP.update(info or {})


def doc_gap() -> dict:
    """取本轮差额账**副本**（外面怎么改都动不到内部账）。"""
    return dict(_DOC_GAP)


def clear_doc_gap() -> None:
    _DOC_GAP.clear()


def continue_instruction(gap) -> str:
    """把差额账渲成给模型的一句续写指令：接着往**同一份**里写，绝不另起一份、绝不用空话凑字。"""
    g = dict(gap or {})
    name = g.get("name") or "成品"
    path = g.get("path") or ""
    target = int(g.get("target") or 0)
    actual = int(g.get("actual") or 0)
    need = int(g.get("gap") or max(0, target - actual))
    fmt = g.get("fmt") or "docx"
    if g.get("kind") == "pages":
        where = ("当前大纲已存到「%s」——请用 write_file(append=true) 往它追加 %d 个新的 ## 小节"
                 "（每节 3~5 条要点、内容不得与已有页重复），写完再调 "
                 "make_document(source_path=\"%s\", title=\"%s\", format=\"pptx\", target_pages=%d) 重出这一份。"
                 % (path, need, path, name, target)) if path else (
                 "请在原有内容之上补 %d 个新的 ## 小节（内容不得与已有页重复），再整份重出一次。" % need)
        return ("你刚生成的《%s》只有 %d 页，用户要的是 %d 页，还差 %d 页。%s"
                "绝不另起一份新文件、绝不靠拆散已有要点凑页数。" % (name, actual, target, need, where))
    where = ("当前成稿已存到「%s」——请用 write_file(append=true) 往「%s」**追加**至少 %d 字的新内容"
             "（从断点接着续写、不重复已写内容、不道歉、不解释），写完再调 "
             "make_document(source_path=\"%s\", title=\"%s\", format=\"%s\", target_words=%d) 重出这一份。"
             % (path, path, need, path, name, fmt, target)) if path else (
             "请从断点接着续写这 %d 字的新内容、把整份写全，再重出一次。" % need)
    return ("你刚生成的《%s》正文只有 %d 字（去记号计字），用户要的是不少于 %d 字，还差 %d 字。%s"
            "绝不另起一份新文件、绝不用复读或空话凑字。" % (name, actual, target, need, where))


def _section_heads(lines):
    """逐行扫出小节标题行的下标（# ~ ###### 都算一节的起点）。"""
    return [i for i, l in enumerate(lines) if re.match(r"^\s{0,3}#{1,6}\s+\S", l or "")]


def _is_bullet(line) -> bool:
    return bool(re.match(r"^\s*(?:[-*+]|\d+[.、)])\s+\S", line or ""))


def split_sections_for_pages(md, need) -> str:
    """确定性补页拆节：把要点最多的小节对半切成两节，逐轮重复直到补够 need 节。

    铁律 0：**只重排行 + 插一行续节标题，原文一行不删、一个字不改**（补页是为了让页数够，不是为了改内容）；
    need<=0 或再没有可拆的节（要点 <4）一律**逐字节原样返回**。
    """
    try:
        need = int(need or 0)
    except (TypeError, ValueError):
        need = 0
    if need <= 0 or not md:
        return md or ""
    lines = str(md).replace("\r\n", "\n").replace("\r", "\n").split("\n")
    for _ in range(need):
        heads = _section_heads(lines)
        if not heads:
            break
        best_i, best_bullets, best_head = -1, [], ""
        for k, h in enumerate(heads):
            end = heads[k + 1] if k + 1 < len(heads) else len(lines)
            bullets = [j for j in range(h + 1, end) if _is_bullet(lines[j])]
            if len(bullets) >= 4 and len(bullets) > len(best_bullets):
                best_i, best_bullets, best_head = h, bullets, lines[h]
        if best_i < 0:
            break  # 再没有「要点 ≥4」的节可拆——原样收手，绝不为了凑页数去拆碎正文
        cut = best_bullets[len(best_bullets) // 2]
        m = re.match(r"^(\s{0,3}#{1,6}\s+)(.*)$", best_head)
        prefix, titletext = (m.group(1), m.group(2).rstrip()) if m else ("## ", best_head.strip())
        lines[cut:cut] = ["", prefix + titletext + "（续）", ""]
    return "\n".join(lines)
