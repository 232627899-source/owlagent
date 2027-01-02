import json
import urllib.request

from .execution_state import StreamReply
from .toolheartbeat import hidden_stream_progress
from .requestcache import request_bytes


def _one_openai_call(url, api_key, model, messages, allow_tools=True, temperature=None, _state=None, low_effort=False,
                     max_output_tokens=None, extra_params=None, tool_specs=None):
    """OpenAI 兼容通道的一次流式调用；由 agent 在模块加载完成后调用。"""
    from .agent import (
        init_execution_state, tool_specs_openai, agentusage, open_with_param_fallback, is_param_capability_error,
        agentturn, _net_guard, mark_terminal, _tr, _extract_reasoning_delta, has_normal_terminal,
        _stream_recoverable, _friendly_http_msg, _openai_finish_reason, _mark_no_reasoning, _reasoning_notify_once,
    )

    _state = init_execution_state(_state)
    payload = {"model": model, "messages": messages, "stream": True}
    if max_output_tokens:
        payload["max_tokens"] = max_output_tokens
    if temperature is not None:
        payload["temperature"] = temperature
    if extra_params:
        payload.update(extra_params)
    elif low_effort:
        _u = url.lower()
        if "bigmodel" in _u or "zhipu" in _u or "volces.com" in _u or "volcengine" in _u:
            payload["thinking"] = {"type": "disabled"}
        elif "deepseek" in _u:
            payload["reasoning_effort"] = "low"
    if allow_tools and (specs := tool_specs_openai() if tool_specs is None else tool_specs):
        payload["tools"] = specs
        payload["tool_choice"] = "auto"
    if agentusage.wants_usage(url):
        payload["stream_options"] = {"include_usage": True}
    headers = {"Content-Type": "application/json", "Accept": "text/event-stream"}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key

    def _build_req(p):
        return urllib.request.Request(
            url, data=request_bytes(p), headers=headers, method="POST"
        )

    _extra_keys = tuple(extra_params.keys()) if isinstance(extra_params, dict) else ()
    _degraded = {"hit": False, "candidate": False}

    def _drop_optional(p):
        dropped = False
        for _k in _extra_keys:
            if _k in p:
                p.pop(_k, None)
                dropped = True
        if dropped:
            _degraded["hit"] = True
        if p.pop("stream_options", None) is not None:
            agentusage.mark_no_usage(url)
            dropped = True
        return dropped

    def _note_fallback_error(e):
        if _degraded["hit"] and is_param_capability_error(e, _extra_keys):
            _degraded["candidate"] = True

    _timer = agentusage.Timer()
    resp = open_with_param_fallback(
        url, _build_req, payload, _drop_optional, on_http_error=_note_fallback_error)
    _tokens = {}
    acc = {}
    reasoning_open = False
    _hold = agentturn.NarrationHold(has_tools=bool(payload.get("tools")))

    def _vis(d):
        nonlocal reasoning_open
        evs = [{"type": "text", "text": "</think>"}] if reasoning_open else []
        reasoning_open = False
        reply.append(d)
        agentturn.mark_answer_started()
        return evs + [{"type": "text", "text": d}]

    hidden = hidden_stream_progress()
    with resp, StreamReply(_state) as reply:
        for raw in _net_guard(resp):
            line = raw.decode("utf-8", "replace").strip()
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                mark_terminal(_state, "done")
                break
            try:
                obj = json.loads(data)
            except json.JSONDecodeError:
                continue
            if not isinstance(obj, dict):
                continue
            if isinstance(obj.get("error"), (dict, str)):
                raise _stream_recoverable(_state, _friendly_http_msg(0, data))
            # 大部分增量只有正文。用量可单独在空 choices 尾块抵达。
            if obj.get("usage"):
                _tokens.update(agentusage.from_openai_chunk(obj))
            choices = obj.get("choices")
            if not choices:
                continue
            ch = choices[0]
            if ch.get("finish_reason") and (_finish_reason := _openai_finish_reason(ch)):
                mark_terminal(_state, "finish_reason", _finish_reason)
                if _tr.openai_finish_truncated(ch):
                    _tr.mark_truncated(_state)
            delta = ch.get("delta") or {}
            rc = _extract_reasoning_delta(delta)
            if rc:
                _timer.first()
                if not reasoning_open:
                    reasoning_open = True
                    yield {"type": "text", "text": "<think>"}
                yield {"type": "text", "text": rc}
            c = delta.get("content")
            if c:
                _timer.first()
                visible = _hold.feed(c)
                if visible:
                    yield from _vis(visible)
                else:
                    hidden(c)
            tcs = delta.get("tool_calls") or []
            if tcs:
                _timer.first()
            if tcs and reasoning_open:
                reasoning_open = False
                yield {"type": "text", "text": "</think>"}
            for tcd in tcs:
                idx = tcd.get("index", 0)
                slot = acc.get(idx)
                if slot is None:
                    slot = acc[idx] = {"id": "", "name": "", "arguments": []}
                if tcd.get("id"):
                    slot["id"] = tcd["id"]
                fn = tcd.get("function") or {}
                if fn.get("name"):
                    slot["name"] = fn["name"]
                if fn.get("arguments"):
                    slot["arguments"].append(fn["arguments"])
                    hidden(fn["arguments"])
        _fl = _hold.finish(bool(acc))
        if _fl:
            yield from _vis(_fl)
    if reasoning_open:
        yield {"type": "text", "text": "</think>"}
    if not has_normal_terminal(_state):
        raise _stream_recoverable(_state, "OpenAI 响应在正常终态前结束（可能连接中断）")
    if _degraded["candidate"]:
        _mark_no_reasoning(url, model)
        if _reasoning_notify_once(url, model):
            yield {"type": "status", "text": "这家模型不认推理强度，已按默认档完成本次请求；后续同模型不再重复尝试。"}
    yield agentusage.event(model, "openai", _tokens, _timer, prefix=agentusage.prefix_of(payload, "openai"))
    tool_calls = [
        {"id": v["id"] or f"call_{i}", "name": v["name"], "arguments": "".join(v["arguments"])}
        for i, v in sorted(acc.items())
        if v["name"]
    ]
    return reply.text, tool_calls
