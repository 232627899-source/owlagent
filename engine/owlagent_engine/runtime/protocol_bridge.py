# -*- coding: utf-8 -*-
# ⚠️ 设计参照·未接生产主链（BUG-03 评估定案 2026-08-18）：本模块是设计期先行实现，生产等价物已在别处上线（见 docs/RWR主链并轨-评估与实施方案.md）。引入生产引用前必须先评审登记，绝不让两套实现并行漂移。
"""RWR-R09 · 协议桥（ProtocolBridge）：把两条协议循环（OpenAI 兼容 / Anthropic Messages）
的**原始事件**归一出**同构的规范事件流**——不同协议经同一桥出同一事件结构，下游只消费规范流。

合同：
 · 两条协议各自的原始事件（SSE delta / tool_call / content_block_delta / ...）经 `translate()` 归一：
   text 增量 → ("delta", text)；工具调用 → ("tool", name, args)；工具结果 → ("tool_result", name, summary)；
   结束 → ("end", reason)；错误 → ("error", message, transient)；思维链 → ("thinking", text)
 · 工具分派走统一入口 `dispatch_tool`（＝tools.run_tool 的票据闸收口——两条协议共用同一分派路径）；
 · 旧事件名不变（{"type":"delta","text":...} 等照常产出——前端零回归）；
 · 本模块**不改动两条循环的本体**（300+ 行在产代码）——只提供归一层与合同测试钉住同构性，
   后续增量迁移时把各循环的 yield 逐条过桥即可。
"""
from .journal_record import JOURNAL_VERSION  # noqa: F401  版本合同与 R07 对齐


# ── 规范事件（桥的输出）──
def delta_event(text):
    return {"type": "delta", "text": text}

def tool_event(name, args=None):
    return {"type": "tool", "name": name, "args": args or ""}

def tool_result_event(name, summary=None):
    return {"type": "tool_result", "name": name, "summary": summary or ""}

def end_event(reason="stop"):
    return {"type": "end", "reason": reason}

def error_event(message, transient=False):
    return {"type": "error", "error": message, "transient": transient}

def thinking_event(text):
    return {"type": "thinking", "text": text}

def status_event(text):
    return {"type": "status", "text": text}


# ── 协议识别 ──
def protocol_of(provider):
    """从 provider dict 识别协议类型（与 agent.py run_agent 的分路口径一致）。"""
    t = (provider or {}).get("type") or ""
    if "anthropic" in t or "claude" in t:
        return "anthropic"
    return "openai"  # 默认（openai-compatible 是兜底）


# ── 各条协议的原始事件 → 规范事件 ──

def _translate_openai(raw):
    """OpenAI 兼容 SSE：data: {"choices":[{"delta":{"content":...}}]} → delta。"""
    if not isinstance(raw, dict):
        return None
    ch = (raw.get("choices") or [{}])[0]
    d = ch.get("delta") or {}
    if d.get("content"):
        return delta_event(d["content"])
    tool_calls = d.get("tool_calls")
    if tool_calls:
        tc = tool_calls[0]
        fn = tc.get("function") or {}
        if fn.get("name"):
            return tool_event(fn["name"], fn.get("arguments"))
    if ch.get("finish_reason"):
        return end_event(ch["finish_reason"])
    return None


def _translate_anthropic(raw):
    """Anthropic Messages SSE：content_block_delta → delta / thinking；content_block_start(type=tool_use) → tool。"""
    if not isinstance(raw, dict):
        return None
    t = raw.get("type") or ""
    if t == "content_block_delta":
        delta = raw.get("delta") or {}
        if delta.get("type") == "text_delta":
            return delta_event(delta.get("text") or "")
        if delta.get("type") == "thinking_delta":
            return thinking_event(delta.get("thinking") or "")
    if t == "content_block_start":
        cb = raw.get("content_block") or {}
        if cb.get("type") == "tool_use":
            return tool_event(cb.get("name") or "", "")
    if t == "message_stop":
        return end_event("stop")
    return None


_TRANSLATORS = {
    "openai": _translate_openai,
    "anthropic": _translate_anthropic,
}


def translate(protocol, raw_event):
    """把一条协议原始事件归一为规范事件；无法归一返回 None（调用方跳过）。"""
    fn = _TRANSLATORS.get(protocol)
    if not fn:
        return None
    try:
        return fn(raw_event)
    except Exception:  # noqa: BLE001 解析异常不连累循环——返回 None 跳过这条
        return None


def dispatch_tool(name, args):
    """统一工具分派入口——所有协议的工具调用都走这一条（票据闸+能力边界在 run_tool 里已收口）。"""
    from .. import tools as _tools
    return _tools.run_tool(name, args)


def event_stream_isomorphic(protocol_a_events, protocol_b_events):
    """合同测试辅助：两组事件流是否同构（kind 序列一致、text 连接后一致）。"""
    def _kinds(events):
        return [e.get("type") for e in events if isinstance(e, dict)]

    def _text(events):
        return "".join(e.get("text") or "" for e in events if isinstance(e, dict) and e.get("type") == "delta")

    return _kinds(protocol_a_events) == _kinds(protocol_b_events) and _text(protocol_a_events) == _text(protocol_b_events)
