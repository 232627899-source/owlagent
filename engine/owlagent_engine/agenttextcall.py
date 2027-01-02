# -*- coding: utf-8 -*-
"""写进正文里的工具调用（2026-09-26 云端微信通道真机：对方收到的回复只有一句
`<tool_call>{"name": "read_file", "arguments": {"path": "…docx"}}</tool_call>`，活也没干）。

有的模型（多见于经中转站接入的开源模型）偶尔不走接口的「工具调用」字段，而是按自己训练时的格式把调用写进正文。
过去引擎只认字段、不认正文 → 这串原文当成答复发给了用户。两处收口，同一把尺（parse_tail）：

- 完整通道（各条协议循环）：guard() 包在每次模型调用外面——正文里一出现调用的开头就先扣住不发；
  这一段读完若确实是「正文结尾处的调用、名字是系统里真有的工具」，就转成真正的工具调用交给执行入口（用户只看到前面的正常文字）——
  这一轮没开的权限、本角色关掉的工具，执行入口照旧拦下并如实回给模型「这一轮用不了」，绝不执行（与模型走接口字段硬调同一道关卡）；
  否则把扣住的原样补发（一个字不丢，只是晚到一会儿）。
- 快通道（这一轮本就不带工具）：模型写出调用＝这条需要工具 → cli_chat 按「这条需要完整功能」同一条路升级重跑。

只认「结尾处」的调用：放在代码块 / 思考块里的、后面还接着写解释的，都当示例看，绝不替示例执行工具。
"""
import json
import re
import uuid

# 各家模型把调用写进正文时的开头（按训练格式）：通用尖括号式 / 直接写函数名式 / 两种分段式
OPENERS = (
    "<tool_call>", "<tool_calls>", "<function_call>", "<function=",
    "<|tool_calls_section_begin|>", "<|tool_call_begin|>",
    "<｜tool▁calls▁begin｜>", "<｜tool▁call▁begin｜>",
)
_MAX_OPENER = max(len(o) for o in OPENERS)
_PAIRS = (("<tool_call>", "</tool_call>"), ("<tool_calls>", "</tool_calls>"), ("<function_call>", "</function_call>"))
_FN = re.compile(r"<function=(?P<name>[^>\s]+)>(?P<body>.*?)(?:</function>|\Z)", re.S)
_PARAM = re.compile(r"<parameter=(?P<k>[^>\s]+)>(?P<v>.*?)</parameter>", re.S)
_KV = re.compile(r"<arg_key>(?P<k>.*?)</arg_key>\s*<arg_value>(?P<v>.*?)</arg_value>", re.S)
_SEC_A = ("<|tool_calls_section_begin|>", "<|tool_calls_section_end|>")
_ONE_A = re.compile(r"<\|tool_call_begin\|>\s*(?P<name>[^<]+?)\s*<\|tool_call_argument_begin\|>(?P<args>.*?)(?:<\|tool_call_end\|>|\Z)", re.S)
_SEC_B = ("<｜tool▁calls▁begin｜>", "<｜tool▁calls▁end｜>")
_ONE_B = re.compile(r"<｜tool▁call▁begin｜>(?P<body>.*?)(?:<｜tool▁call▁end｜>|\Z)", re.S)
_SEP_B = "<｜tool▁sep｜>"
_FENCE = re.compile(r"\A```[\w-]*[ \t]*\n?(?P<b>.*?)\n?```\Z", re.S)
_NAME_OK = re.compile(r"\A[\w.\-:]+\Z")
_HEAD = re.compile(r"\A([\w.\-:]+)\s*(.*)\Z", re.S)


def _name(n):
    """规整工具名（去掉「functions.」前缀与「:序号」后缀）；不像工具名＝None。"""
    n = str(n or "").strip()
    if n.startswith("functions."):
        n = n[len("functions."):]
    n = re.sub(r":\d+\Z", "", n)
    return n if n and _NAME_OK.match(n) else None


def _args(raw):
    """参数必须是一个对象（或能解析成对象的字符串）；空＝无参数；别的都不认（宁可不转，也不瞎执行）。"""
    if raw is None:
        return {}
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        s = _unfence(raw.strip())
        if not s:
            return {}
        try:
            o = json.loads(s)
        except ValueError:
            return None
        return o if isinstance(o, dict) else None
    return None


def _unfence(s):
    m = _FENCE.match(s)
    return m.group("b").strip() if m else s


def _from_obj(o):
    if not isinstance(o, dict):
        return None
    fn = o.get("function") if isinstance(o.get("function"), dict) else {}
    name = _name(o.get("name") or fn.get("name")) if isinstance(o.get("name") or fn.get("name"), str) else None
    raw = next((o[k] for k in ("arguments", "parameters", "args", "input") if k in o), None)
    if raw is None:
        raw = next((fn[k] for k in ("arguments", "parameters") if k in fn), None)
    a = _args(raw)
    return None if a is None or not name else (name, a)


def _consume(s, rx):
    """s 必须整段由 rx 的若干次匹配组成（之间只许空白）；是＝匹配列表，否则 None。"""
    out, i, n = [], 0, len(s)
    while True:
        while i < n and s[i].isspace():
            i += 1
        if i >= n:
            return out or None
        m = rx.match(s, i)
        if not m or m.end() == i:
            return None
        out.append(m)
        i = m.end()


def _strip_nl(v):
    """参数值两头各去一个换行（这类格式习惯把值另起一行写）；值里本身的空白一个不动。"""
    if v.startswith("\n"):
        v = v[1:]
    return v[:-1] if v.endswith("\n") else v


def _fn_call(m):
    body = m.group("body").strip()
    if body.startswith("{"):
        a = _args(body)
    elif not body:
        a = {}
    else:
        ps = _consume(body, _PARAM)
        a = {p.group("k"): _strip_nl(p.group("v")) for p in ps} if ps else None
    name = _name(m.group("name"))
    return None if a is None or not name else (name, a)


def _inner(body):
    """一对尖括号里面那段：一个或一组对象 / 函数名式 / 「名字 + 参数对」式 / 「名字 + 参数对象」式。"""
    s = _unfence(body.strip())
    if s[:1] in ("{", "["):
        try:
            o = json.loads(s)
        except ValueError:
            return None
        items = o if isinstance(o, list) else [o]
        got = [_from_obj(x) for x in items]
        return got if got and all(got) else None
    if s.startswith("<function="):
        ms = _consume(s, _FN)
        got = [_fn_call(m) for m in ms] if ms else None
        return got if got and all(got) else None
    m = _HEAD.match(s)
    name = _name(m.group(1)) if m else None
    if not name:
        return None
    rest = m.group(2).strip()
    if not rest:
        return [(name, {})]
    if rest.startswith("<arg_key>"):
        kv = _consume(rest, _KV)
        return [(name, {x.group("k").strip(): _strip_nl(x.group("v")) for x in kv})] if kv else None
    a = _args(rest)
    return None if a is None else [(name, a)]


def _b_call(m):
    left, sep, right = m.group("body").partition(_SEP_B)
    if not sep:
        return None
    if left.strip() == "function":  # 老写法：function<sep>名字\n```json {…}```
        name, _nl, right = right.partition("\n")
    else:
        name = left
    a, name = _args(right), _name(name)
    return None if a is None or not name else (name, a)


def _section(s, i, sec, one_rx, conv):
    op, cl = sec
    j = s.find(cl, i + len(op))
    body, end = (s[i + len(op):j], j + len(cl)) if j >= 0 else (s[i + len(op):], len(s))
    ms = _consume(body, one_rx)
    got = [conv(m) for m in ms] if ms else None
    return (got, end) if got and all(got) else None


def _a_call(m):
    a, name = _args(m.group("args")), _name(m.group("name"))
    return None if a is None or not name else (name, a)


def _one_at(s, i):
    for op, cl in _PAIRS:
        if s.startswith(op, i):
            j = s.find(cl, i + len(op))
            body, end = (s[i + len(op):j], j + len(cl)) if j >= 0 else (s[i + len(op):], len(s))
            got = _inner(body)
            return (got, end) if got else None
    if s.startswith("<function=", i):
        m = _FN.match(s, i)
        c = _fn_call(m) if m else None
        return ([c], m.end()) if c else None
    if s.startswith(_SEC_A[0], i):
        return _section(s, i, _SEC_A, _ONE_A, _a_call)
    if s.startswith("<|tool_call_begin|>", i):
        m = _ONE_A.match(s, i)
        c = _a_call(m) if m else None
        return ([c], m.end()) if c else None
    if s.startswith(_SEC_B[0], i):
        return _section(s, i, _SEC_B, _ONE_B, _b_call)
    if s.startswith("<｜tool▁call▁begin｜>", i):
        m = _ONE_B.match(s, i)
        c = _b_call(m) if m else None
        return ([c], m.end()) if c else None
    return None


def _parse_seq(s):
    """从 s 开头起，整段都是调用（一个或几个相连、之间只许空白）→ [(名字, 参数), …]；否则 None。"""
    calls, i, n = [], 0, len(s)
    while True:
        while i < n and s[i].isspace():
            i += 1
        if i >= n:
            return calls or None
        got = _one_at(s, i)
        if not got:
            return None
        calls.extend(got[0])
        i = got[1]


def _hidden(text, p):
    """p 处在代码块或思考块里（示例 / 思考过程，不是真要执行的调用）。"""
    before = text[:p]
    if before.count("```") % 2:
        return True
    low = before.lower()
    return low.rfind("<think") > low.rfind("</think")


def opener_at(s, start=0):
    """s 里第一个调用开头的位置；没有＝-1。"""
    hits = [j for j in (s.find(o, start) for o in OPENERS) if j >= 0]
    return min(hits) if hits else -1


def parse_tail(text, known=None):
    """正文结尾处是一段（或几段相连的）工具调用 → (起点, [(工具名, 参数对象), …])；否则 None。

    known：系统里真有的工具名集合——有一个不在里面就整段不认（认不出的名字多半是示例，宁可原样显示）；
    None＝不查名字（快通道只用来判「要不要升级」，不执行任何东西）。"""
    if not text or "<" not in text:
        return None
    p = opener_at(text)
    while p >= 0:
        if not _hidden(text, p):
            calls = _parse_seq(text[p:])
            if calls:
                if known is not None and any(n not in known for n, _a in calls):
                    return None
                return p, calls
        p = opener_at(text, p + 1)
    return None


def leaked(text):
    """快通道：答复结尾写出了工具调用（不论哪个工具）＝这条要用工具 → 交给 cli_chat 升级成完整功能重跑。"""
    from .agentthink import _strip_think
    return parse_tail(_strip_think(text or "")) is not None


def interrupted_call(text):
    """中断时只丢弃未交付的调用指令。已闭合且后接讲解的示例照常保留。"""
    if leaked(text):
        return True
    for opener, closer in (*_PAIRS, _SEC_A, _SEC_B, ("<function=", "</function>"),
                           ("<|tool_call_begin|>", "<|tool_call_end|>"),
                           ("<｜tool▁call▁begin｜>", "<｜tool▁call▁end｜>")):
        if text.rfind(opener) > text.rfind(closer):
            return True
    return False


def partial_len(s):
    """s 末尾有多长可能是某个开头的前半截（跨块切开的开头先压着，等下一块拼上再判）。"""
    k = s.rfind("<", max(0, len(s) - _MAX_OPENER))
    while k >= 0:
        tail = s[k:]
        if any(o.startswith(tail) for o in OPENERS):
            return len(s) - k
        k = s.rfind("<", max(0, len(s) - _MAX_OPENER), k)
    return 0


def _known():
    """系统里真有的工具名（内置 + 本轮接上的外部工具）。转成真调用后由执行入口把关：本角色关掉的、没授权的一律拦下、
    如实回给模型，绝不执行。只认「本轮清单」会漏掉最常见的那种（2026-09-26 云端微信：外部通道本就不给读文件，
    模型把读文件写成文字，这串原文就原样发给了对方）——交给执行入口，模型拿到「这一轮用不了」就会改用人话回答。"""
    from . import tools as _tools
    return set(_tools.TOOLS) | set(_tools._MCP_TOOLS)


def _rebuild(res, proto, text, found):
    calls, blocks = [], []
    for name, a in found:
        tid = uuid.uuid4().hex[:16]
        arg = json.dumps(a, ensure_ascii=False)
        calls.append({"id": ("toolu_txt" if proto == "anthropic" else "call_txt") + tid, "name": name, "arguments": arg})
    if proto != "anthropic":
        return text, calls
    # 这家协议的助手消息要把调用写成 tool_use 块回灌：思考块原样在前，正文一块，调用块在后（与真调用同一形状）
    blocks = [b for b in (res[2] if len(res) > 2 else None) or [] if b.get("type") in ("thinking", "redacted_thinking")]
    if text:
        blocks.append({"type": "text", "text": text})
    blocks += [{"type": "tool_use", "id": c["id"], "name": c["name"], "input": a} for c, (_n, a) in zip(calls, found)]
    return text, calls, blocks


def guard(gen, allow=True, proto="openai"):
    """包在一次模型调用（_one_*_call 生成器）外面，返回值形状不变（openai 两项、anthropic 三项）。

    - 思考流（单独成块的 <think>…</think>）照常透传；正文里出现调用开头 → 从那儿起扣住不发；
    - 调用读完：是结尾处的调用、名字都是系统里真有的工具、模型也没走接口字段 → 转成真正的调用（id 自带 txt 标记）交给循环，
      由执行入口按权限把关（没开的照旧拦下、如实回给模型）；
    - 不是（后面还接着写、示例、认不出的名字、解析不了）→ 扣住的原样补发，结果原样返回（与没有这层时逐字一致，只是晚到）；
    - 中途出错 → 先把扣住的补发再抛（与没有这层时用户看到的一样）。
    本轮不给工具（兜底最后一轮）或快通道 → 整个透传，一个字节不碰。"""
    from . import tools as _tools
    if not allow or _tools.is_fast_lane():
        return (yield from gen)
    held, pend, seen, reasoning = None, "", [], False
    try:
        while True:
            try:
                ev = next(gen)
            except StopIteration as stop:
                res = stop.value
                break
            if not (isinstance(ev, dict) and ev.get("type") == "text"):
                yield ev
                continue
            c = ev.get("text") or ""
            if c == "<think>" or (reasoning and c != "</think>"):
                reasoning = True
                yield ev
                continue
            if c == "</think>":
                reasoning = False
                yield ev
                continue
            if held is not None:
                held.append(c)
                continue
            data = pend + c
            i = opener_at(data)
            if i >= 0:
                base = "".join(seen)
                while i >= 0 and _hidden(base + data, len(base) + i):
                    i = opener_at(data, i + 1)
            if i >= 0:
                out, held, pend = data[:i], [data[i:]], ""
            else:
                k = partial_len(data)
                out, pend = data[:len(data) - k], data[len(data) - k:]
            if out:
                seen.append(out)
                yield dict(ev, text=out)
    except Exception:
        rest = pend + "".join(held or [])
        if rest:
            yield {"type": "text", "text": rest}
        raise
    finally:
        gen.close()
    rest = pend + "".join(held or [])
    text = res[0] if isinstance(res, tuple) and res else None
    conv = None
    if held is not None and isinstance(text, str) and not res[1] and text.endswith(rest):
        hp = len(text) - len(rest)
        got = parse_tail(text, _known())
        if got and got[0] >= hp:
            conv = got
    if conv is None:
        if rest:
            yield {"type": "text", "text": rest}
        return res
    p, found = conv
    vis = text[hp:p].rstrip()
    if vis:
        yield {"type": "text", "text": vis}
    return _rebuild(res, proto, text[:p].rstrip(), found)
