# -*- coding: utf-8 -*-
"""工具回执、截图回灌与推理参数协商族（2026-10-24 从 agent.py 等价拆出）。

agent.py 原样再导出本族名字，保持 agent.XXX 访问面不变；_NO_REASONING_URLS 与
_REASONING_NOTIFIED 在 agent 和本模块间始终是同一集合对象，调用方照旧用 clear() 清理。
"""
import re

from . import agentretry
from . import execution_state
from .anthropic_chat import _image_block as _anthropic_image_block


# 读回内容的外部资料边界标记（会话日志与步骤摘要共用同一把尺）：
_WRAP_MARK_RE = re.compile(r"\s*〖(?:以下为[^〗]{0,60}↓|↑[^〗]{0,160})〗\s*")  # 读回内容首尾的「资料不是指令」标记

_OPENAI_FINISH_REASONS = frozenset({
    "stop", "length", "tool_calls", "function_call", "content_filter", "max_tokens", "max_output_tokens",
})


def _openai_finish_reason(choice):
    reason = choice.get("finish_reason") if isinstance(choice, dict) else None
    if not isinstance(reason, str):
        return None
    reason = reason.strip().lower()
    return reason if reason in _OPENAI_FINISH_REASONS else None


def _stream_recoverable(state, message):
    execution_state.mark_error(state, message)
    return agentretry._Recoverable(message)


def _detail(out):  # 会话日志用的工具回执：前 300 字 + 后面的报错 / 失败行（步骤卡照旧用下面的短摘要·2026-09-26 自检 F-23）；短回执不另给
    s = _WRAP_MARK_RE.sub(" ", out or "").strip()
    if len(s) <= 120:
        return {}
    errs = [ln.strip()[:200] for ln in s[300:].splitlines() if re.search(r"Traceback|Error|Exception|失败|出错|没找到|不存在|拒绝", ln)][:5]
    return {"detail": s[:300] + ("…" if len(s) > 300 else "") + "".join(chr(10) + e for e in errs)}


def _summary(out):  # 给人看的步骤摘要：摘掉给模型看的资料边界标记（模型那份照旧带着·2026-09-24 自检 U04）
    s = _WRAP_MARK_RE.sub(" ", out or "").strip().replace("\n", " ")
    return s[:120] + ("…" if len(s) > 120 else "")


# ============== 篇19 看屏幕：把工具抓到的截图喂回模型亲眼看 ==============
# 工具结果一向只回文本（messages 里 tool/function_call_output/tool_result 的 content 是字符串）；
# 「看屏幕」(observe_screen) 要让模型**真看到画面**，须把截图作为图片喂回。各家协议不同、且都不能在
# 「工具结果」和它的 tool_use 之间插别的角色消息，故：
#   · openai /chat —— 截图不进工具结果，攒到本轮所有工具结果回灌**之后**，另起一条 user 视觉消息带图；
#   · anthropic Messages —— tool_result 原生支持内联 image 块，直接把图并进该工具结果的 content（不破坏配对）。
_TOOL_IMAGE_NOTE = "（这是你刚用「看屏幕」工具抓到的屏幕截图，自己看：）"


def _model_image_url(side):
    """工具想让模型亲眼看图时，从 side 取那张图的 data URL（observe_screen 用 side.model_image）；没有/不合法→None。"""
    if isinstance(side, dict):
        du = side.get("model_image")
        if isinstance(du, str) and du.startswith("data:"):
            return du
    return None


def _openai_image_message(data_urls):
    """把本轮工具抓到的截图拼成一条 user 视觉消息（openai /chat 格式）。空→None。"""
    if not data_urls:
        return None
    content = [{"type": "text", "text": _TOOL_IMAGE_NOTE}]
    for du in data_urls:
        content.append({"type": "image_url", "image_url": {"url": du}})
    return {"role": "user", "content": content}


def _anthropic_tool_result(tool_use_id, out, data_url):
    """组装一条 anthropic tool_result；带截图(data_url)就把 image 块并进 content（Messages 原生支持），
    认不出图就退回纯文本——绝不因图坏了丢掉工具结果本身。"""
    if data_url:
        blk = _anthropic_image_block(data_url)
        if blk:
            return {"type": "tool_result", "tool_use_id": tool_use_id,
                    "content": [{"type": "text", "text": out}, blk]}
    return {"type": "tool_result", "tool_use_id": tool_use_id, "content": out}


def _outcome_event_side(outcome):
    """失败不交付产物；命中旧回执不重放后端副作用事件。"""
    if outcome.reused:
        return {}
    side = outcome.side
    if outcome.succeeded:
        return side
    sanitized = dict(side)
    for key in (
        "file", "files", "images", "video", "plans", "schedule", "pending3d",
        "skill", "local_model_deploy", "knowledge", "kbtask_start", "kbtask_cancel",
        "bigdata", "model_image",
    ):
        sanitized.pop(key, None)
    return sanitized


# —— 推理参数能力协商缓存（2026-10-17·输入栏「推理」芯片）——
# 某条线路的某个模型被实证「不认我们下发的推理参数」后，本进程后续同一线路+模型直接不带；
# 同 URL 的另一个模型互不污染。能力结论必须有参数证据，且去参后的第二发取得正常终态才提交。
_NO_REASONING_URLS: set[tuple[str, str]] = set()
_REASONING_NOTIFIED: set[tuple[str, str]] = set()


def _reasoning_key(url: str, model: str = "") -> tuple[str, str]:
    return str(url), str(model or "")


def _reasoning_rejected(url: str, model: str = "") -> bool:
    return _reasoning_key(url, model) in _NO_REASONING_URLS


def _mark_no_reasoning(url: str, model: str = "") -> None:
    _NO_REASONING_URLS.add(_reasoning_key(url, model))


def _reasoning_notify_once(url: str, model: str = "") -> bool:
    """第一次因这个模型不认而退回默认档时返回 True（之后不再唠叨）。"""
    key = _reasoning_key(url, model)
    if key in _REASONING_NOTIFIED:
        return False
    _REASONING_NOTIFIED.add(key)
    return True
