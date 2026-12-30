# -*- coding: utf-8 -*-
"""流程用到的密码不写进记录：步骤说明、报错、确认卡、审计里的原文换成 ***。

哪些变量算凭据由 runner 判定，这里只管把原文从文字里抹干净。
只抹给人看的那一份。交给下一步的值、产物和它的名字、成功回执里供复用的 output 都不经过这里。
"""
import json
import re
from contextlib import contextmanager
from contextvars import ContextVar
from urllib.parse import unquote, unquote_plus

MARK = "***"
# 比这还短的原文（一两个字、三位数字）到处都可能碰巧出现，只在明确用到它的步骤里抹
SHORT = 4
_NOW = ContextVar("rpa_hide_now", default=frozenset())  # 正在执行的这一步要抹掉的原文


def words(value):
    """一个凭据会以哪些样子写出来：原文、去掉首尾空白的、列表里的每一项，还有放进列表和 JSON 里的样子。网址里的写法由 scrub 认。"""
    out, todo = set(), [value]
    while todo:
        v = todo.pop()
        if isinstance(v, (list, tuple, dict)):
            todo += v.values() if isinstance(v, dict) else v
            if not v:
                continue
        text = "" if v is None or isinstance(v, bool) else str(v)
        if text.strip(" *\t\r\n"):  # 只有空格或星号的，抹了等于没抹
            out |= {text, text.strip(), repr(text)[1:-1], json.dumps(text, ensure_ascii=False)[1:-1]}
    return frozenset(out)


def _in_url(word):
    """网址里每个字可能编码过，也可能没有，浏览器各处的规矩还不一样。所以逐字两种都认，等于解码后再比。"""
    return re.compile("".join("(?:%s|(?i:%s)%s)" % (
        re.escape(c), "".join("%%%02x" % b for b in c.encode("utf-8", "replace")), r"|\+" if c == " " else "") for c in word))


# 先截断过的话断在哪：省略号；或者一百多字之后接着「（该动作未执行）」这类附注、「　〔产出」，或者就此结束
_CUT = re.compile(r"…|(?<=.{120})(?:（|　〔|\Z)", re.S)


def _cut_short(text, word):
    """工具自己先截断过的话（「输入“前二十个字…”」）、没做成时只交给下一步的前一百多字，会剩下密码的前半截，也换掉。"""
    for m in reversed(list(_CUT.finditer(text))):
        at = m.start()
        n = next((n for n in range(min(len(word) - 1, at), SHORT - 1, -1) if text.endswith(word[:n], 0, at)), 0)
        if n:
            text = text[:at - n] + MARK + text[at:]
    return text


def scrub(text, secrets):
    """把这些原文换成 ***。"""
    text = str(text)
    decoded = unquote(text) + "\n" + unquote_plus(text) if secrets and ("%" in text or "+" in text) else ""
    for word in sorted(secrets, key=len, reverse=True):  # 长的先换，免得短的把长的拆散
        text = text.replace(word, MARK)
        if word in decoded:
            text = _in_url(word).sub(MARK, text)
        if word[:SHORT] in text:
            text = _cut_short(text, word)
    return text


def _deep(value, secrets):
    if isinstance(value, str):
        return scrub(value, secrets)
    if isinstance(value, dict):
        return {k: _deep(v, secrets) for k, v in value.items()}
    if isinstance(value, list):
        return [_deep(v, secrets) for v in value]
    return value


def record(rec, secrets):
    """就地抹一条步骤记录里给人看的话：说明和确认卡。产物和它的名字不动。"""
    for key in ("detail", "confirmation"):
        if secrets and rec.get(key):
            rec[key] = _deep(rec[key], secrets)
    return rec


@contextmanager
def during(secrets):
    """这一步执行期间，now() 会抹掉这些原文。"""
    token = _NOW.set(frozenset(secrets))
    try:
        yield
    finally:
        _NOW.reset(token)


def now(text):
    """写说明和审计的地方先过这里再截断：先截的话，长密码会剩下半截认不出来。不在流程步骤里、或这一步没有凭据时原样返回。"""
    return scrub(text, _NOW.get()) if text and _NOW.get() else text


def told(status, say):
    """一步的回执。detail 是原文，照旧可能交给下一步用；这一步有凭据时另写一份 shown，记录里用的是它。
    say(show) 拼出这句话：变量值先过 show 再截断。"""
    r = {"status": status, "detail": say(str)}
    return {**r, "shown": say(now)} if _NOW.get() else r


def amend(r, change):
    """给回执补一句话，两份都补。change(原来的话, show) 返回新的话。"""
    r["detail"] = change(str(r.get("detail", "")), str)
    if "shown" in r:
        r["shown"] = change(str(r["shown"]), now)
