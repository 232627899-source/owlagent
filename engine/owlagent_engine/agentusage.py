"""模型调用维度台账·采集族（T146·2026-09-05）。

两条协议（OpenAI 兼容 / Anthropic Messages）在一次模型调用结束时，
各自把上游返回的 **真 token** 抽出来、连同本机实测的首字延迟与总耗时，成形为一条
`{"type":"usage", …}` 事件交给上层记账。

命门只有一条：**采集不到就不许编。**
  · 上游没给的 token 字段——**整个键都不出现**（不是 0）。0 会被下游当成「真的用了 0 个 token」，
    报表一相加就跟服务商账单对不上，那是拿估算冒充真值。
  · 因此事件恒带 `usage_present`：True＝这一笔有真 token，False＝这一笔只有字符数口径，
    报表据此标「估算（字符数）」，让人一眼看得出账本哪几行是准的、哪几行是估的。
  · 反过来，**事件本身恒发一条**（哪怕一个 token 都没拿到）。ttft_ms / total_ms / fallback_hop
    是本机实测、100% 拿得到的真数，绝不能因为「没 token」把它们也一起扔掉。
  · **各条协议出口只留一种口径**：input_tokens／cached_tokens／cache_write_tokens 互不重叠，
    总输入量＝三者之和（见下面 `_split_cached_from_input` 那段——两家协议的原始记法本来是打架的）。
    这条口径**写进事件本身**（`cache_scope`），不靠下游记得：2026-09-07 归一之前落盘的老账是另一种记法，
    没有这个标的行下游一律不出命中率比值。

本族是纯函数 + 一个进程级 memo，无 I/O、无副作用，agent.py / digest.py 共用一把尺。
"""

from __future__ import annotations

import hashlib
import json
import threading
import time

# ── 「这条线路不认 stream_options」的能力协商缓存（与 agent 的识图拒收缓存同款思路）─────────────
# 不少中转口与国产兼容口对未知请求字段直接 400。为了拿 token 就把「本来能用的通道」打成不可用，
# 是拿能力换记账——绝不允许。做法：先带着问一次，被顶回来就**去掉该字段原样重发**（正文一个字不少），
# 同时把这家记进下面这个集合，本进程后续同家直接不带、不再白撞一次往返。
_NO_USAGE_HOSTS: set[str] = set()


def _host_of(url) -> str:
    """取 baseURL 的「家」标识（协议+主机，忽略路径与端口后的查询）——同一家的多个端点共用一条记录。"""
    s = str(url or "")
    i = s.find("://")
    rest = s[i + 3:] if i >= 0 else s
    return (s[: i + 3] if i >= 0 else "") + rest.split("/", 1)[0]


def mark_no_usage(url) -> None:
    """记下「这家不认 stream_options」——本进程后续同家不再带该字段（能力零损失，只是没 token 数）。"""
    h = _host_of(url)
    if h:
        _NO_USAGE_HOSTS.add(h)


def wants_usage(url) -> bool:
    """这家还值不值得带 include_usage？（被顶回来过就不再带）"""
    return _host_of(url) not in _NO_USAGE_HOSTS


def reset_no_usage() -> None:
    """清空协商缓存（仅测试用）。"""
    _NO_USAGE_HOSTS.clear()


# ── token 抽取：每条都是「上游给了才放进 dict」，一个 0 都不补 ──────────────────────────────

def _num(d, *keys):
    """从嵌套 dict 里取一个**非空数字**；取不到返回 None（绝不返回 0 冒充）。"""
    cur = d
    for k in keys:
        if not isinstance(cur, dict):
            return None
        cur = cur.get(k)
    if isinstance(cur, bool) or not isinstance(cur, (int, float)):
        return None
    return int(cur)


def _pick(dst: dict, name: str, val) -> None:
    if val is not None:
        dst[name] = val


# ── 出口口径归一：本族吐出的 input_tokens 与 cached_tokens **互不重叠** ──────────────────────
# 为什么必须在这里归一（C16 复核·实测）：两家协议对同一件事的记法本来就不同——
#   · OpenAI 兼容：`prompt_tokens` 是**总输入**，`cached_tokens` 是其中**命中缓存的那一部分**（子集）；
#   · Anthropic Messages：`input_tokens` 是**没走缓存的那部分**，`cache_read_input_tokens` 与它**并列**。
# 两种记法进同一个 `input_tokens/cached_tokens` 字段、被下游同一段代码相除，算出来的命中率就没有意义：
#   实测同为 80% 真命中，openai 一路渲染成 44.4%、anthropic 渲染成 80%。
# 所以在**协议出口这一处**（唯一知道自己是哪条协议的地方）折成同一种记法：
#   `input_tokens` 恒＝「这次没走缓存的输入量」、`cached_tokens` 恒＝「命中量」、`cache_write_tokens` 恒＝「为建缓存多付的输入量」。
#   总输入量＝三者之和，下游按同一把尺相加相除即可。
# 边界：上游偶发 cached > prompt（记账口径打架）时夹到 0，绝不吐负数去污染合计。
def _split_cached_from_input(out: dict) -> dict:
    """把「命中量是总输入的子集」这种记法，折成「命中量与输入量并列」（就地改 out 并返回它）。"""
    ci = out.get("cached_tokens")
    ii = out.get("input_tokens")
    if isinstance(ci, int) and isinstance(ii, int):
        out["input_tokens"] = ii - ci if ii > ci else 0
    return out


def from_openai_body(obj) -> dict:
    """OpenAI 兼容：非流式响应体 / 流式 include_usage 末块的 `usage` 段。

    `prompt_tokens` 是总输入、`cached_tokens` 是其中命中的那一部分——出口按 `_split_cached_from_input`
    折成「不重叠」记法，与 Anthropic 那条出口同尺（见上面那段）。
    """
    if not isinstance(obj, dict):
        return {}
    u = obj.get("usage")
    if not isinstance(u, dict):
        return {}
    out: dict = {}
    _pick(out, "input_tokens", _num(u, "prompt_tokens"))
    _pick(out, "output_tokens", _num(u, "completion_tokens"))
    _pick(out, "cached_tokens", _num(u, "prompt_tokens_details", "cached_tokens"))
    _pick(out, "reasoning_tokens", _num(u, "completion_tokens_details", "reasoning_tokens"))
    return _split_cached_from_input(out)


def from_openai_chunk(obj) -> dict:
    """OpenAI 兼容流：末块（choices 为空数组）带 usage；中间块没有 → 返回空 dict。"""
    return from_openai_body(obj)


def from_anthropic_start(obj) -> dict:
    """Anthropic：`message_start` 的 `message.usage`——输入量与**缓存命中/写入**都在这一条里。

    这条协议原生就是「不重叠」记法（input / cache_read / cache_creation 三项并列），
    正是上面 `_split_cached_from_input` 要把另一条协议折过来的那个口径，故这里不用折。
    """
    if not isinstance(obj, dict):
        return {}
    msg = obj.get("message")
    u = msg.get("usage") if isinstance(msg, dict) else None
    if not isinstance(u, dict):
        return {}
    out: dict = {}
    _pick(out, "input_tokens", _num(u, "input_tokens"))
    _pick(out, "output_tokens", _num(u, "output_tokens"))
    _pick(out, "cached_tokens", _num(u, "cache_read_input_tokens"))
    _pick(out, "cache_write_tokens", _num(u, "cache_creation_input_tokens"))
    return out


def from_anthropic_delta(obj) -> dict:
    """Anthropic：最终 output_tokens 放在 `message_delta` 的顶层 `usage` 里。"""
    if not isinstance(obj, dict):
        return {}
    u = obj.get("usage")
    if not isinstance(u, dict):
        return {}
    out: dict = {}
    _pick(out, "output_tokens", _num(u, "output_tokens"))
    _pick(out, "input_tokens", _num(u, "input_tokens"))
    _pick(out, "cached_tokens", _num(u, "cache_read_input_tokens"))
    return out


def merge(a, b) -> dict:
    """合并两次采集（Anthropic 需 message_start + message_delta 两段）：后到的为准，缺的不补 0。"""
    out = dict(a or {})
    out.update({k: v for k, v in (b or {}).items() if v is not None})
    return out


_TOKEN_KEYS = ("input_tokens", "output_tokens", "cached_tokens", "reasoning_tokens", "cache_write_tokens")


class Timer:
    """一次模型调用的本机计时：首字（首个正文/思考增量）与整段耗时——恒有，与有没有 token 无关。"""

    def __init__(self):
        self.t0 = time.monotonic()
        self._first = None

    def first(self) -> None:
        """首个增量落地时打点（重复调用只认第一次）。"""
        if self._first is None:
            self._first = time.monotonic()

    def ttft_ms(self):
        return None if self._first is None else int((self._first - self.t0) * 1000)

    def total_ms(self) -> int:
        return int((time.monotonic() - self.t0) * 1000)


CACHE_SCOPE_EXCLUSIVE = "exclusive"

# 工具耗时账（2026-09-25·自检 F-22「哪个工具最慢」）：每次工具执行记一笔（名字 / 毫秒 / 成没成），
#   随下一条 usage 事件带给后端、带出即清——后端按轮累加、会话日志里逐次看得见。轮间由 roundreset 清。
#   工具会并行跑（一批最多 4 个·子代理各自调模型），记与取同一把锁：取走和清空之间记下的那笔绝不丢。
_TOOL_TIMES = []
_TOOL_TIMES_CAP = 200  # 两次模型调用之间不可能跑这么多工具；只防万一撑大
_TOOL_TIMES_LOCK = threading.Lock()


def note_tool(name, ms, ok) -> None:
    """记一次工具执行（run_tool 调，只此一处）。"""
    rec = {"name": str(name or "")[:60], "ms": max(0, int(ms)), "ok": bool(ok)}
    with _TOOL_TIMES_LOCK:
        if len(_TOOL_TIMES) < _TOOL_TIMES_CAP:
            _TOOL_TIMES.append(rec)


def drain_tools() -> list:
    """取走并清空已记下的工具耗时（随 usage 事件带出 / 轮间清）。"""
    with _TOOL_TIMES_LOCK:
        out = list(_TOOL_TIMES)
        _TOOL_TIMES.clear()
    return out


def leftover_event():
    """一轮收尾时还没随记账带走的工具耗时（最后几件工具之后没再调模型）：单独成一条 usage 事件，
    标 tools_only——不算一次模型调用，后端只进工具列。一件都没剩就 None。"""
    left = drain_tools()
    return {"type": "usage", "tools_only": True, "tools": left} if left else None


def _text_of(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(str(b.get("text") or "") for b in content if isinstance(b, dict))
    return ""


def prefix_of(payload, kind) -> dict:
    """这一次请求里「每次都带的固定说明」有多长（字符数）：系统说明 + 工具定义（OBS-01·2026-09-23）。
    kind：openai（messages 里的 system）/ anthropic（system 块）。量不出就回 {}（记账照发，只是少这两列）。
    prefix_hash（2026-09-27 第三份本机自检 F-05）：工具定义 + 系统说明的指纹（12 位）——同一轮前后两次调用指纹一样、缓存却没命中，
      就是上游缓存没接上（不是我们的前缀变了）；指纹变了，就是前缀里有东西在变、该去挪位置。只记指纹，不记内容。"""
    try:
        p = payload if isinstance(payload, dict) else {}
        if kind == "anthropic":
            sys_txt = _text_of(p.get("system"))
        else:
            sys_txt = "".join(_text_of(m.get("content")) for m in (p.get("messages") or []) if isinstance(m, dict) and m.get("role") == "system")
        tools = p.get("tools")
        tj = json.dumps(tools, ensure_ascii=False) if tools else ""
        return {"sys_chars": len(sys_txt), "tool_chars": len(tj),
                "prefix_hash": hashlib.sha1((tj + "\n" + sys_txt).encode("utf-8")).hexdigest()[:12]}
    except Exception:  # noqa: BLE001 量尺失败绝不连累记账与对话
        return {}


def event(model, provider_label, tokens, timer=None, hop=None, prefix=None) -> dict:
    """成形一条记账事件。恒发；token 键只有真拿到才出现。

    model / provider：记**真正跑的那家**（回退换家后不是首选那家了）——要和服务商账单对得上。
    usage_present：这一笔有没有拿到真 token；False 时下游按「字符数口径」记并在报表标「估算」。
    cache_scope：这条事件的 token **记法**（C16 复核补）。恒为 "exclusive"＝`input_tokens` 与
      `cached_tokens` 互不重叠（各条协议出口都过 `_split_cached_from_input`，见上面那段）。
      为什么要把口径写进事件里、而不是让下游"知道"：归一是 2026-09-07 才做的，**在那之前落盘的账**
      按 OpenAI 原记法存着（cached 是 input 的子集），两种记法混在一行里相除，命中率就没有意义。
      下游据此判「这一行的口径认不认得出」——认不出的行不出比值，而不是照样算一个看着像真的百分比。
    """
    ev = {
        "type": "usage",
        "model": str(model or ""),
        "provider": str(provider_label or ""),
        "usage_present": False,
        "cache_scope": CACHE_SCOPE_EXCLUSIVE,
    }
    for k in _TOKEN_KEYS:
        v = (tokens or {}).get(k)
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            ev[k] = int(v)
            if k in ("input_tokens", "output_tokens"):
                ev["usage_present"] = True
    if timer is not None:
        t = timer.ttft_ms()
        if t is not None:
            ev["ttft_ms"] = t
        ev["total_ms"] = timer.total_ms()
    if hop is not None:
        ev["fallback_hop"] = int(hop)
    for k in ("sys_chars", "tool_chars"):  # OBS-01：固定说明的长度（量到才出现）
        v = (prefix or {}).get(k)
        if isinstance(v, int) and not isinstance(v, bool):
            ev[k] = v
    _ph = (prefix or {}).get("prefix_hash")
    if isinstance(_ph, str) and _ph:
        ev["prefix_hash"] = _ph  # F-05：固定前缀的指纹（缓存没命中时分得清是谁的原因）
    _tt = drain_tools()  # F-22：上一次记账之后跑过的工具各花多久（没有就不出现这个键）
    if _tt:
        ev["tools"] = _tt
    return ev
