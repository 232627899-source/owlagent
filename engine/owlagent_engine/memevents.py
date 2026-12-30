# -*- coding: utf-8 -*-
"""
memevents —— 记忆/画像/遗忘/待办·工具调用事件桥族（2026-08-25 从 tools.py 等价拆出）：
memory_event（remember → 记忆回写事件·分类语义与 applies_when(蛇形)→appliesWhen(驼峰) 的单点映射——全仓只在此处做一次；
delivery 分类另带 format/location 两个结构化字段，同样只在此处归一一次）、
profile_event（update_profile → 画像事件）、forget_event（forget → 遗忘事件）、todo_event（manage_todo → 待办事件·action 归一）。
纯函数、零状态、无副作用：是「工具调用 → 循环事件」的唯一翻译处，事件键与后端消费方（MemoryExtra/TodoStore）逐字段对齐；
tools.py 原样再导出（agent 循环与 tests 的 tools.memory_event 等直引零改动——含 test_autoextract 的「候选形状逐字节对齐」隐蔽契约）。
"""
import json
import re
import time



def _args_dict(arguments):
    """工具入参统一成 dict（模型偶尔把 arguments 传成 JSON 字符串）——四个事件桥共用这一处（评审复用项归一）。"""
    if isinstance(arguments, str):
        try:
            arguments = json.loads(arguments or "{}")
        except json.JSONDecodeError:
            arguments = {}
    return arguments if isinstance(arguments, dict) else None


_MASKS = (
    (re.compile(r"(?<![\dXx])(\d{6})\d{8}(\d{3}[\dXx])(?![\dXx])"), r"\1********\2"),  # 身份证
    (re.compile(r"(?<!\d)(\d{4})\d{8,11}(\d{4})(?!\d)"), r"\1********\2"),                  # 银行卡（16~19 位）
    (re.compile(r"(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)"), r"\1****\2"),                       # 手机号
)


_ROUND_MEMORY = {"text": ""}  # 这一轮带进来的记忆块：每轮由 cli_chat 按请求无条件重设（remember 回执据此认出「已有同样一条」）


def set_round_memory(block) -> None:
    _ROUND_MEMORY["text"] = str(block or "")


_ROUND_REMEMBERED = {}  # 这一轮 remember 过的：规整后的原文 -> 类别（每轮由 roundreset 清·2026-09-28 本机自检 F-20：刚记过的再记，回执照说「我记住了」）


def _mem_kind(args) -> str:
    """remember 记成哪一类（与后端分桶一致：交付偏好一律归偏好·memory_event 与回执共用这一处）。"""
    a = args or {}
    return "preference" if (a.get("kind") == "preference" or a.get("category") == "delivery") else "fact"


def _mem_norm(s) -> str:
    """与后端记忆去重同一把尺（memory/dup-merge 的 normText：小写、去空白）。"""
    return re.sub(r"\s+", "", str(s or "")).lower()


def _already_in_round(text, kind) -> bool:
    """这一轮带进来的记忆里，同一类（事实 / 偏好）有没有哪一条已经包含这句——有，后端就并进那一条、不另存
    （dup-merge 的「同一句 / 旧的更全」）。只认「- 」开头的条目行、按所在小节认类别；认不准就当没有（宁可少说一句，不说错）。"""
    key = _mem_norm(str(text or "")[:300])
    if len(key) < 4:
        return False
    sec = ""
    for ln in _ROUND_MEMORY["text"].splitlines():
        s = ln.strip()
        if not s:
            sec = ""
        elif s == "用户偏好：" or s.startswith("【交付口径"):
            sec = "preference"
        elif s == "已知事实：" or s.startswith("角色工作原则"):
            sec = "fact"
        elif s.startswith("- "):
            if sec == kind and key in _mem_norm(s[2:]):
                return True
        else:
            sec = ""  # 别的小节（画像、知识库资料、对话摘要……）不认
    return False


def remember_receipt(args) -> str:
    """remember 的回执（2026-09-26 本机自检 F-15 + 云端 F-16）：写明记成了哪种时效；到期日已经过去照记、但提醒；
    手机 / 证件 / 银行卡号在回执里打码（回执会进会话记录与日志；记忆里存的是原文、一个字不少）。"""
    text = str((args or {}).get("text") or "").strip()
    if not text:
        return "没有要记住的内容。"
    shown = text
    for rx, rep in _MASKS:
        shown = rx.sub(rep, shown)
    v, topic, until = (str((args or {}).get(k) or "").strip() for k in ("validity", "topic", "valid_until"))
    how = {"situational": "一事一议" + (f"·{topic}" if topic else ""), "temporal": "有时限" + (f"·到 {until}" if until else "")}.get(v, "")
    out = "好的，我记住了：" + shown + (f"（记为：{how}）" if how else "")
    _key, _kind = _mem_norm(text[:300]), _mem_kind(args)
    if (args or {}).get("category") != "delivery" and len(_key) >= 4:  # 2026-09-27 本机自检 F-11：同一条再记，后端只更新那一条
        _where = ("这一轮带进来的记忆里就有" if _already_in_round(text, _kind)
                  else "这一轮前面刚记过" if _ROUND_REMEMBERED.get(_key) == _kind else "")
        if _where:
            out = (f"已有同样一条记忆（{_where}），没重复存：" + shown
                   + "——按这次的更新了记下的时间" + (f"，时效改为：{how}" if how else "") + "。")
        _ROUND_REMEMBERED.setdefault(_key, _kind)
    if shown != text:
        out += "（号码在回执里打了码，记忆里存的是原文）"
    m = re.fullmatch(r"(\d{4})-(\d{1,2})-(\d{1,2})", until) if v == "temporal" else None
    if m and "%04d-%02d-%02d" % tuple(int(x) for x in m.groups()) < time.strftime("%Y-%m-%d"):
        out += f"——注意：到期日 {until} 已经过去，这条记下后不会生效；日期写错了就改个日期再记一次。"
    return out


def memory_event(name, arguments):
    """若是 remember 调用，返回 {kind, text, important[, category, rationale, appliesWhen]} 供循环发记忆回写事件；否则 None。

    记忆一·分类语义（可选）：模型给了合法 category(feedback/project/reference) 或 rationale/applies_when 时带上，
    缺省即等同现状（后端消费方读到 undefined → 走老路，逐字节零回归）。**model 面 applies_when(蛇形)→事件 appliesWhen(驼峰)
    的映射只在此处做一次**，事件键与后端 add() 的 MemoryExtra 完全对齐，各通道消费方直接透传、绝不各映射一遍。
    """
    if name != "remember":
        return None
    arguments = _args_dict(arguments)
    if arguments is None:
        return None
    text = (arguments.get("text") or "").strip()
    if not text:
        return None
    cat = arguments.get("category")
    # 交付偏好（T127）：category=delivery 一律归 preference 桶——它天然是「偏好」，模型偶尔误标 fact 也纠回来。
    kind = _mem_kind(arguments)
    ev = {"kind": kind, "text": text[:300], "important": bool(arguments.get("important"))}
    if cat in ("feedback", "project", "reference", "delivery"):
        ev["category"] = cat
    if cat == "delivery":
        fmt = (arguments.get("format") or "").strip().lower()
        if fmt in ("docx", "pdf", "pptx", "xlsx"):
            ev["deliveryFormat"] = fmt
        loc = (arguments.get("location") or "").strip().lower()
        if loc in ("desktop", "folder", "download"):
            ev["deliveryLocation"] = loc
    rationale = (arguments.get("rationale") or "").strip()
    if rationale:
        ev["rationale"] = rationale[:200]
    applies_when = (arguments.get("applies_when") or "").strip()
    if applies_when:
        ev["appliesWhen"] = applies_when[:200]
    # 时效 / 情境（2026-09-21）：validity 只认三档；topic / valid_until 只在给了时带上（缺省零回归）；
    #   valid_until(蛇形)→validUntil(驼峰) 的映射同样**只在此处做一次**，后端消费方只认驼峰；到期原话的解析在后端（认不出绝不编日期）。
    validity = arguments.get("validity")
    if validity in ("durable", "situational", "temporal"):
        ev["validity"] = validity
    topic = (arguments.get("topic") or "").strip()
    if topic:
        ev["topic"] = topic[:60]
    valid_until = str(arguments.get("valid_until") or "").strip()
    if valid_until:
        ev["validUntil"] = valid_until[:40]
    return ev


def profile_event(name, arguments):
    """若是 update_profile 调用，返回 {text} 供循环发 memory_profile 事件；否则 None。"""
    if name != "update_profile":
        return None
    arguments = _args_dict(arguments)
    if arguments is None:
        return None
    text = (arguments.get("text") or "").strip()
    return {"text": text[:1500]} if text else None


def forget_event(name, arguments):
    """若是 forget 调用，返回 {query} 供循环发 memory_forget 事件给后端真删；否则 None。

    记忆六·严格遗忘：query 兼容 query/text 两键（模型偶尔沿用 remember 形状）；空 query 不发事件
    （后端对空 query 也返回空 removed、不留墓碑，逐字节零副作用）。字段与后端 forget(query) 完全对齐。
    """
    if name != "forget":
        return None
    arguments = _args_dict(arguments)
    if arguments is None:
        return None
    query = (arguments.get("query") or arguments.get("text") or "").strip()
    return {"query": query[:300]} if query else None


def todo_event(name, arguments):
    """若是 manage_todo 调用，返回 {action, text} 供循环发 todo 事件给后端增/改/删待办；否则 None。

    06 篇 §四「管理待办」：action 归一到 add/done/remove（非法 → None，不发事件、绝不误改）；
    text 必填非空、截断到 200；兼容 text/item/todo 三键（模型偶尔换叫法）。
    字段与后端 TodoStore.add/done/remove 的入参完全对齐——一处映射，各通道透传、绝不各映射一遍。
    """
    if name != "manage_todo":
        return None
    arguments = _args_dict(arguments)
    if arguments is None:
        return None
    action = (arguments.get("action") or "").strip().lower()
    if action not in ("add", "done", "remove"):
        return None
    text = (arguments.get("text") or arguments.get("item") or arguments.get("todo") or "").strip()
    if not text:
        return None
    return {"action": action, "text": text[:200]}


