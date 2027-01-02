# -*- coding: utf-8 -*-
"""agentturn —— 主循环·工具回合边界与工作记录族 + HTTP 错误归类人话
（2026-09-05 T111 从 agent.py 等价拆出·第六族；前五族＝agentdraft 草稿兜底 / agentretry 连接重试 /
  agentcoding 编程参数 / agentthink 思考剥离 / agentcompress 上下文压缩）。

为什么要有「回合边界」：run_agent 的 emitted 只表示「产出过任何事件」（tool / tool_result / status 都算），
于是「第 3 个工具回合刚做完就 401」会被当成「已吐正文不能换人」，把 3 轮已经做成的活整轮报废。
真正不能重来的只有**已经给用户看过的正文**（和已经交付出去的图/文件）。本族给出更精确的两个判据：
  · mark_answer_started() —— 模型开始吐最终正文（三个 _one_*_call 里与 _state['answered'] 同处置位）
  · mark_boundary()       —— 本轮工具结果已全部回灌、下一次调用的正文尚未开始
两者合起来＝at_boundary()：此刻换家绝不会重复正文，且已成功的工具一个都不用重跑（靠 work_log 交棒）。

patch 面：agent.py 里 `from . import agentturn` 后按 agentturn.XXX 调用；_HTTP_BRIEF / _friendly_http_msg
在 agent 命名空间原样再导出（打桩 agent._friendly_http_msg 照旧穿透）。
"""
import json
import re
import sys

from .agentnotes import append_work_note
from .execution_state import ToolOutcome, current_run_scope

# HTTP 错误的人话简述（2026-08-15·报错文案友好化）：原文 JSON（如 {"error":{"message":...}}）
# 不再整坨砸给用户——给一句中文人话 + 抽出厂商 message 层做细节，诊断价值不丢。
# （2026-09-05 T111 迁入本族，并补 402 / 405 / 409 三条。）
_HTTP_BRIEF = {
    400: "请求被对方拒绝（内容或参数不符合要求）",
    401: "访问凭证被拒（密钥无效或已过期）",
    402: "账户余额不足或未开通付费（需去服务商控制台充值或开通，等它不会自己好）",
    403: "无权访问这个模型（密钥没这个权限，或所在地区受限）",
    404: "没找到这个模型或接口（模型名或接口地址可能填错）",
    405: "接口地址或方法不对（多半是中转地址/网关配置问题）",
    408: "对方响应超时",
    409: "请求冲突，稍后重试",
    413: "内容太大，对方拒收（把材料拆小一点再试）",
    422: "对方不接受这个请求的参数",
    429: "被限流或额度用尽，稍后再试或换个模型",
    500: "对方服务器出错，稍后再试或换个模型",
    502: "对方网关出错，稍后再试或换个模型",
    503: "对方服务暂不可用，稍后再试",
    504: "对方网关超时，稍后再试",
    529: "对方服务器过载，稍后再试",
}
# ★ 402 那句**刻意不含**「额度 / 限流 / 欠费」——这三个是前端 friendlyError 的触发词，含了会被「翻人话」
#   劫持成「过一会儿再试」，正好把「欠费不会自己好」说反（与「满负荷」「地区受限」两条同款纪律·门禁钉死）。


def _friendly_http_msg(code, body):
    """HTTPError 的展示文案：一句中文人话 + 厂商 message 层细节（原文 JSON 不整坨直出）。"""
    detail = ""
    try:
        j = json.loads(body or "")
        m = j.get("error") if isinstance(j, dict) else None
        if isinstance(m, dict):
            detail = str(m.get("message") or "")
        elif m is not None:
            detail = str(m)
        if not detail and isinstance(j, dict):
            detail = str(j.get("message") or "")
    except Exception:  # noqa: BLE001 不是 JSON 就取原文
        detail = (body or "").strip()
    detail = detail.strip().replace("\n", " ")[:200]
    brief = _HTTP_BRIEF.get(code, "对方服务返回了错误")
    return f"{brief}（HTTP {code}{('：' + detail) if detail else ''}）"


def http_error_text(code, body, provider=None):
    """run_agent 给 HTTP 错误取那句话的唯一入口：上下文超窗（2026-09-15 优化盘点）先说清真因、再附原始报错（状态码与厂商原话一个字不丢）；
    归档失败附真实原因，绝不谎称已存档或已自动压缩重发。其余照旧＝人话简述 + 厂商 message 层。
    经 agent 命名空间取 _friendly_http_msg / _provider_label（打桩照旧穿透）。"""
    from . import agent as _ag
    from .agentretry import is_context_overflow
    overflow = is_context_overflow(code, body)
    archive_failure = ""
    if overflow:
        from .agentcompress import CTX_ARCHIVE_FAILURE
        suffix = "\n" + CTX_ARCHIVE_FAILURE
        if isinstance(body, str) and body.endswith(suffix):
            body = body[:-len(suffix)]
            archive_failure = CTX_ARCHIVE_FAILURE
    msg = _ag._friendly_http_msg(code, body)
    if not overflow:
        return msg
    cur = _ag._provider_label(provider) if provider else ""
    return (
        (f"「{cur}」" if cur else "当前模型")
        + "这次要处理的内容超出了它一次能读的上限（上下文窗口），本次未能继续处理。"
        + archive_failure
        + "可以换一个上下文更大的模型，或新开一个对话、把任务拆小一点再做。"
        + (f"（原始报错：{msg}）" if msg else "")
    )


# ── 回合边界与工作记录（换家交棒）──
_ARG_CAP = 200            # 每轮工具「参数摘要」上限
_OUT_CAP = 200            # 每轮工具「结果摘要」上限
_SAYS_CAP = 4000          # 「已经展示给用户看过的话」渲染预算（超了取末尾——最近说的那段才是下一家要接的）
_LOG_TEXT_BUDGET = 8000   # 交棒文本预算：超了只折叠明细，绝不丢步骤（步骤名清单永远全列）
_HEAD_KEEP = 3            # 折叠时保留的开头条数

# 本轮（本 provider）的工作记录：一个进程一轮对话（与 _IMG_REJECT_MEMO / pop_pending_sources 同款模块级状态）。
# 常驻工作进程靠 run_agent 每个 provider 开头调 reset() 清零；跨轮兜底登记在 roundreset.reset_round_state()。
_TURN = {"log": [], "says": [], "boundary": False, "shown": False}


def reset():
    """换一个 provider 就清零（run_agent 每轮 provider 开头调）。"""
    _TURN["log"] = []
    _TURN["says"] = []
    _TURN["boundary"] = False
    _TURN["shown"] = False


def _clip(v, cap):
    try:
        s = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False)
    except Exception:  # noqa: BLE001
        s = str(v)
    s = (s or "").strip().replace("\n", " ")
    return s[:cap] + "…" if len(s) > cap else s


def note_tool_turn(name, args, out):
    """记录真实工具结局；旧调用方传字符串时按既有的成功回执处理。"""
    try:
        outcome = out if isinstance(out, ToolOutcome) else ToolOutcome("succeeded", receipt=str(out or ""))
        _TURN["log"].append({
            "name": str(name or ""), "args": _clip(args, _ARG_CAP),
            "out": _clip(outcome.receipt, _OUT_CAP), "status": outcome.status,
            "reused": outcome.reused,
        })
    except Exception:  # noqa: BLE001 记账失败绝不影响主流程
        pass


def note_assistant_text(text):
    """记一段**已经给用户看过**的正文（换家时告诉下一家别重复说）。"""
    t = (text or "").strip()
    if t:
        # 交棒只需要最近一段正文。长期任务不在内存再复制一整份历史。
        says = _TURN["says"]
        recent = (says[0] + "\n" if says else "") + t[-(_SAYS_CAP + 1):]
        says[:] = [recent[-(_SAYS_CAP + 1):]]


def mark_boundary():
    """本轮工具结果已全部回灌、下一次调用的正文尚未开始 → 置边界真。"""
    _TURN["boundary"] = True


def mark_answer_started():
    """开始吐最终正文（或已交付不可重复的产出）→ 解除工具回合边界：此后换家会重复内容，绝不许换。"""
    _TURN["boundary"] = False
    _TURN["shown"] = True


def at_boundary() -> bool:
    """此刻是不是「工具结果刚回灌完、新正文一个字都还没吐」的安全换家点。"""
    return bool(_TURN["boundary"])


def nothing_shown() -> bool:
    """本 provider 到此为止，模型**一个字正文、一张图都没给用户看过**（只吐过重连播报/工具播报这类过程事件）。

    run_agent 的 `emitted`（产出过任何事件）在这里太粗：就地重连播报一句「正在自动重连…」就把 emitted 置真，
    于是「首字都没吐就一直失败」也被当成「已吐正文不能换人」，链里排着的好模型一个都不试＝整轮白干。
    此刻换家绝不会重复任何已展示内容。"""
    return not _TURN["shown"]


def can_switch() -> bool:
    """能不能在这里换家**交棒**接着做：既在回合边界上，又确有已完成的活可以交给下一家。"""
    return bool(_TURN["boundary"] and _TURN["log"])


def safe_to_switch() -> bool:
    """此刻换家安不安全＝「什么都还没给用户看过」或「正停在工具回合边界（已完成的活能交棒）」。"""
    return nothing_shown() or can_switch()


def _steps_line():
    """小清单逐步列全，长清单先按相同工具与状态的连续区间折叠。"""
    log = _TURN["log"]

    def label(it):
        return it["name"] + ("" if it.get("status") == "succeeded" else "（" + _outcome_label(it) + "）")

    labels = [label(it) for it in log]
    steps = " ".join("%d.%s" % (i + 1, name) for i, name in enumerate(labels))
    if len(steps) <= 3800:
        return "【全部步骤，依次为】" + steps
    groups = []
    start = 0
    for i in range(1, len(labels) + 1):
        if i == len(labels) or labels[i] != labels[start]:
            span = str(i) if i == start + 1 else "%d~%d" % (start + 1, i)
            groups.append("%s.%s" % (span, labels[start]))
            start = i
    result = " ".join(groups)
    if len(result) <= 3800:
        return "【全部步骤，依次为】" + result
    # 交错执行数千步时，准备可检索的全清单。归档失败仍保留回执。
    from .agentcompress import _spill_dropped

    path = _spill_dropped([{"role": "user", "content": "【工具步骤清单】" + steps}])
    if not path:
        return "【全部步骤，依次为】" + result
    incomplete = [(i + 1, name) for i, name in enumerate(labels) if log[i].get("status") != "succeeded"]
    recent = " ".join("%d.%s" % pair for pair in incomplete[-20:])
    return ("【共 %d 步，未成功 %d 步。完整步骤与状态见 %s】" % (len(log), len(incomplete), path)
            + ("\n最近未成功的步骤：" + recent if recent else ""))


def all_tools_succeeded():
    return all(it.get("status", "succeeded") == "succeeded" for it in _TURN["log"])


def has_successful_tools():
    return any(it.get("status", "succeeded") == "succeeded" for it in _TURN["log"])


def _outcome_label(item):
    if item.get("status") == "succeeded":
        return "成功（沿用原回执，未重复执行）" if item.get("reused") else "成功"
    return {
        "refused": "未成功·已拒绝",
        "failed": "未成功·执行失败",
        "pending_confirmation": "未成功·等待确认",
    }.get(item.get("status"), "未成功·待重做")


def work_log_text(head=None) -> str:
    """按步骤交出成功回执与待重做项，绝不把失败或待确认写成全部成功。"""
    log = _TURN["log"]
    if not log:
        return ""
    if head is None:
        head = ("【本轮已完成的工作记录】（上一个模型没接上，换我接着做。以下每一步**都已经成功执行完毕**，"
                "请勿重复调用；直接从「还没做的部分」往下做，做完按用户原始要求收尾。）") if all_tools_succeeded() else (
                "【本轮工具执行记录】（上一个模型没接上，换我接着做。只有标「成功」的步骤可沿用原回执、不得重跑；"
                "标「未成功」的步骤没有完成，先核对回执。等待确认和已拒绝的操作不得擅自重试。）")
    steps = _steps_line()
    lines = ["%d. %s　状态：%s　参数：%s　结果：%s" % (
        i + 1, it["name"], _outcome_label(it), it["args"], it["out"])
        for i, it in enumerate(log)]
    body = "\n".join(lines)
    if len(body) > _LOG_TEXT_BUDGET:
        keep_head = lines[:_HEAD_KEEP]
        used = sum(len(x) + 1 for x in keep_head)
        tail = []
        for ln in reversed(lines[_HEAD_KEEP:]):
            if used + len(ln) + 1 > _LOG_TEXT_BUDGET:
                break
            tail.insert(0, ln)
            used += len(ln) + 1
        skipped_to = len(lines) - len(tail)
        if skipped_to > _HEAD_KEEP:
            fold = "…（第 %d~%d 步此处只省略明细，状态见全步骤清单与上文）" % (_HEAD_KEEP + 1, skipped_to)
            body = "\n".join(keep_head + [fold] + tail)
        else:
            body = "\n".join(keep_head + tail)
    out = head + "\n" + body + "\n" + steps
    says = "\n".join(_TURN["says"]).strip()
    if says:
        if len(says) > _SAYS_CAP:
            says = "…" + says[-_SAYS_CAP:]
        out += "\n【已经展示给用户看过的话】（不要重复这些内容，接着往下说）\n" + says
    return out


def handoff_next(providers, i, user_messages, head):
    """T111 交棒：把「本轮已完成的工作记录」追加进本次消息列（只在内存·不落库·与 cli_chat 补写同款做法），
    并产出一条切换 status。返回 True＝已交棒（调用方 break 去下一个 provider）；False＝链尾没备用（调用方照旧如实报错）。

    head 里带上**真因**（status 不过前端 friendlyError，可原样透出）——换家把活干完的同时，诊断照样看得见；
    绝不像过去那样「一条 405 就把整轮顶死」，也绝不为了换家把第一家的病根吞掉。"""
    from . import agent as _ag  # 调用期解析宿主面（与 agentretry._reconnect_cap 同款缝：打桩 agent._provider_label 照旧穿透）
    if i + 1 >= len(providers):
        return False
    nm = _ag._provider_label(providers[i + 1])
    log = work_log_text()
    if log:
        append_work_note(user_messages, log, handoff=True)
    tail = ("（真实执行记录会交接过去；保留成功回执和未完成步骤的状态）…" if not all_tools_succeeded()
            else "（本轮已做完的活会交接过去、已成功的步骤不重复跑）…") if log else "…"
    scope = current_run_scope()
    if scope is not None:
        scope.note_handoff()
    yield {"type": "status",
           "text": (f"{head}，已临时换用「{nm}」接着做{tail}" if nm else f"{head}，正在切换备用模型接着做{tail}")}
    return True


def log_http_405(exc, provider=None):
    """405 现场留痕（stderr·与 net.py 同款）：method / 发出的 URL / 最终 URL / 是否经过 3xx。

    405 光给一句人话查不出病根（中转地址少写多写一段、网关把 POST 改写成 GET、被 302 跳到别的路径都长这样），
    故把现场写进 stderr（后端收进应用日志）；**用户可见话术一字不变**，绝不把技术噪音摆给用户。"""
    try:
        p = provider or {}
        t = (p.get("type") or "")
        path = "/messages" if t == "anthropic" else "/chat/completions"
        sent = (p.get("baseURL") or "").rstrip("/") + path
        final = getattr(exc, "url", None) or getattr(exc, "filename", None) or sent
        hops = getattr(exc, "_redirect_hops", None) or []
        if hops:
            via = "经过 3xx 跳转（%s）" % " → ".join(str(h) for h in hops)
        elif sent and final and final != sent:
            via = "经过 3xx 跳转（最终地址与发出地址不同）"
        else:
            via = "未经跳转"
        sys.stderr.write(
            "[agent] HTTP 405 现场：method=POST 发出=%s 最终=%s（%s）——多半是中转地址/网关配置问题\n"
            % (sent, final, via))
    except Exception:  # noqa: BLE001 打日志失败绝不影响主流程
        pass


# ============== 英文过渡话闸（2026-09-27 云端自检截图）==============
# 最终回复末尾冒出一句「Structure checks out. I'm adding the last generated file (深挖记录0927.md) to the file list, then sending…」：
#   长任务里模型两次调工具之间的过渡话偶尔写成英文——提示词早就要求用中文（prompt.py），海外模型仍会冒。
#   这里只拦最窄的一种：用户这句是中文、这一段以英文字母开头、七成以上是英文字母、带着「I'm / Let me / Now…」这类过程话记号、
#   不超过 600 字，**并且这次回复后面紧跟着调工具**——那它就是过渡话：不给用户看（模型自己的上下文里照留，下一步照样看得到）。
#   这次回复就此结束（它就是答案）/ 不像过程话 / 中文开头 / 用户说英文 → 一个字不拦，原样照发。
_ZH = {"on": False}
_EN_MARK = re.compile(r"\b(?:I'm|I am|I'll|I will|I've|I need|Let me|Let's|Now|Next|Then|First|Finally|Good|Great|Perfect|Done"
                      r"|OK|Okay|Alright|All set|checks out|looks good)\b", re.I)


def set_user_lang(user_messages):
    """这一轮用户说的是不是中文（最后一条用户消息里有汉字）——英文过渡话闸只在中文对话里拦。"""
    try:
        last = next((m for m in reversed(user_messages or []) if isinstance(m, dict) and m.get("role") == "user"), None)
        c = (last or {}).get("content")
        txt = c if isinstance(c, str) else " ".join(str(b.get("text") or "") for b in (c or []) if isinstance(b, dict))
        _ZH["on"] = bool(re.search(r"[\u4e00-\u9fff]", txt or ""))
    except Exception:  # noqa: BLE001 认不出就当不是中文（一个字不拦）
        _ZH["on"] = False


# 以冒号 / 省略号收尾（引出下一步动作）或动名词开头也是过渡话的样子（2026-09-28 本机自检截图：回答开头冒出
#   「Knowledge base tests, run in parallel:Reading the assembled report back to check it:共发现 23 条问题」——两句都没带口头禅，照发了）
_EN_LEADIN = re.compile(r"(?:[:：]|\.\.\.|…)\s*$|^[A-Z][a-z]{2,}ing\b")


def looks_en_narration(s) -> bool:
    """像不像一句英文过程话（见上）：英文字母开头、七成以上英文字母（夹个中文文件名不碍事）、带过程话记号
    （或以冒号 / 省略号收尾、动名词开头）、不超过 600 字。"""
    s = (s or "").strip()
    if not s or len(s) > 600 or not (s[0].isascii() and s[0].isalpha()):
        return False
    body = [ch for ch in s if not ch.isspace()]
    latin = sum(1 for ch in body if ch.isascii() and ch.isalpha())
    return latin >= 0.6 * len(body) and bool(_EN_MARK.search(s) or _EN_LEADIN.search(s))


class NarrationHold:
    """一次模型回复里正文的出口（见上）：feed(d) → 现在该发给用户的字；start_block()（新的一段正文开头）/
    finish(has_tools)（这次回复收尾）→ 该补发的字。英文字母开头的一段先攒一行（或 200 字）再判：像过程话就压到收尾再定。"""

    def __init__(self, *, has_tools=True):
        # 没有工具的请求不会产生“过渡话 + 调用”。编号、英语译文和型号可以逐块显示。
        self._check = bool(has_tools and _ZH["on"])
        self.buf, self.dropped = "", 0
        self.state = "undecided" if self._check else "pass"

    def start_block(self):
        out = self.flush()
        self.state = "undecided" if self._check else "pass"
        return out

    def flush(self):
        out, self.buf, self.state = self.buf, "", "pass"
        return out

    def feed(self, d):
        if self.state == "pass":
            return d
        self.buf += d
        if len(self.buf) > 600 and len(self.buf.strip()) > 600:
            return self.flush()
        if self.state == "hold":
            return ""
        s = self.buf.lstrip()
        if not s:
            return ""
        if not (s[0].isascii() and s[0].isalpha()):
            return self.flush()
        if len(s) < 200 and "\n" not in s:
            return ""  # 再攒一点再判（最多一行 / 200 字）
        if looks_en_narration(s):
            self.state = "hold"
            return ""
        return self.flush()

    def finish(self, has_tools):
        if self.buf and has_tools and looks_en_narration(self.buf):
            self.dropped += 1
            self.buf, self.state = "", "pass"
            return ""
        return self.flush()
