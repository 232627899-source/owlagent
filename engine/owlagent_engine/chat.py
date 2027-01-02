"""聊天补全：调用 OpenAI 兼容接口，流式产出回复文本增量。

净室原创实现：用 Python 标准库 urllib 直接请求 /chat/completions（stream=true），
零外部依赖、便携打包友好。后续可扩展记忆、工具调用、回退链（06 篇核心循环）。
"""

import json
import urllib.request
import urllib.error

from .net import build_opener, close_http_error
from .agentretry import MODEL_STREAM_IDLE_S
from . import agentusage  # T146：这条极简通道也按同一把尺采 token（拿不到就不记，绝不估算）

# 默认身份（血泪第 39 条）：统一自称「OwlAgent」——一款自主研发的产品；可如实答底层模型名。
DEFAULT_SYSTEM = "你是「OwlAgent」智能助手，请用简洁、友好、专业的中文帮助用户完成任务。"


def stream_chat(base_url, api_key, model, messages, timeout=MODEL_STREAM_IDLE_S):
    """调大模型并逐块产出回复文本增量（generator）。

    base_url 形如 https://api.deepseek.com/v1；messages 为 [{role, content}] 列表。
    """
    url = base_url.rstrip("/") + "/chat/completions"
    body = {"model": model, "messages": messages, "stream": True}
    # T146 台账：流末尾多回一块真 token。★这家上轮已被顶回来过就不带（能力协商缓存）——
    #   本函数的产出契约是「字符串增量」，绝不因为记账让它多一个字或少一个字。
    if agentusage.wants_usage(url):
        body["stream_options"] = {"include_usage": True}
    payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
    opener = build_opener(url)
    _timer = agentusage.Timer()
    _tokens = {}
    try:
        resp = opener.open(req, timeout=timeout)
    except urllib.error.HTTPError as e:
        # 这家不认 stream_options（不少中转/国产兼容口对未知字段直接 400）：摘掉它原样重发——
        # 正文一个字不少，只是这一笔没有 token 数（报表按「估算（字符数）」如实标注，绝不编造）。
        if e.code in (400, 404, 422) and body.pop("stream_options", None) is not None:
            close_http_error(e)
            agentusage.mark_no_usage(url)
            req = urllib.request.Request(
                url, data=json.dumps(body, ensure_ascii=False).encode("utf-8"), headers=headers, method="POST")
            resp = opener.open(req, timeout=timeout)
        else:
            raise
    with resp:
        for raw in resp:
            line = raw.decode("utf-8", "replace").strip()
            if not line or not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                break
            try:
                obj = json.loads(data)
            except json.JSONDecodeError:
                continue
            _tokens.update(agentusage.from_openai_chunk(obj))  # T146：include_usage 末块（choices 为空）
            choices = obj.get("choices") or []
            if not choices:
                continue
            content = (choices[0].get("delta") or {}).get("content")
            if content:
                _timer.first()
                yield content
    # T146 记账：本函数只产出字符串增量（契约不改），故记账事件走长任务事件通道上抛，恒发一条。
    from . import tools as _tools
    _tools._task_event(agentusage.event(model, "openai", _tokens, _timer))
