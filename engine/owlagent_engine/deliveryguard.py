from __future__ import annotations

import re

from .agentdraft import _last_user_text

_REQUEST = re.compile(r"(?:调用|使用|用|通过)[^。！？\n]{0,16}\bsend_file\b", re.I)
_NEGATIVE = re.compile(r"(?:不要|别|禁止)(?:调用|使用|用)?[^。！？\n]{0,8}\bsend_file\b", re.I)
NUDGE = "你刚才声称已经发出文件下载卡片，但本轮没有真实的 send_file 文件事件。请现在实际调用 send_file，path 使用用户给出的工作区相对路径；若工具失败，如实说明失败原因，不得再声称已经交付。"
STATUS = "文件尚未实际交付，正在补做发送；没有下载卡片就不算完成。"
MISSING = "这次文件交付没有完成：没有实际生成下载卡片，不能算已发送。请检查 send_file 的工具返回结果后重试。"


def send_file_required(user_messages) -> bool:
    text = _last_user_text(user_messages)
    return bool(_REQUEST.search(text) and not _NEGATIVE.search(text))


def guard_delivery_text(events, required: bool, delivered):
    while True:
        try:
            event = next(events)
        except StopIteration as stop:
            return stop.value
        if required and event.get("type") == "text" and not delivered():
            continue
        yield event
