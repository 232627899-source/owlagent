"""引擎内部工作记录。协议仍使用普通消息，不靠文本前缀判断来源。"""


class InternalNote(dict):
    """传输时只含 role 与 content，本地可区分用户原话与归档、续轮记录。"""


class WorkNote(InternalNote):
    """自动续轮和提供方切换共用的累积回执。"""


class HandoffNote(WorkNote):
    """提供方切换时会重置工作日志。它的记录不能被下一家提供方的续轮摘要顶掉。"""


def append_work_note(items, text, *, handoff=False):
    # 只在同一提供方内替换累计快照，既不识别字符串前缀，也不删除用户或工具消息。
    if handoff:
        items.append(HandoffNote(role="user", content=text))
        return
    if any(type(m) is WorkNote for m in items):
        items[:] = [m for m in items if type(m) is not WorkNote]
    items.append(WorkNote(role="user", content=text))
