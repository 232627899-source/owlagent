"""仅在同一次 run_agent 中缓存请求的稳定文本前缀。动态工具回执和图片始终现编。"""
import json

from .execution_state import current_run_scope


_json = json.JSONEncoder(ensure_ascii=False, separators=(",", ":"))


def _encode(value):
    return _json.encode(value).encode("utf-8")


def _text_blocks(content):
    """只接受纯文本块。断点标记、工具结果、图片和未知字段都留在动态尾部。"""
    if not isinstance(content, list) or not content:
        return None
    texts = []
    for block in content:
        if (not isinstance(block, dict) or len(block) != 2 or next(iter(block)) != "type"
                or block.get("type") != "text" or not isinstance(block.get("text"), str)):
            return None
        texts.append(block["text"])
    return tuple(texts)


def _text_prefix(messages, blocks):
    size = 0
    key = []
    for msg in messages:
        if not isinstance(msg, dict) or len(msg) != 2 or not isinstance(msg.get("role"), str):
            break
        text = msg.get("content")
        if next(iter(msg)) != "role":
            break
        if isinstance(text, str):
            size += len(text)
        elif blocks and (text := _text_blocks(text)):
            size += sum(map(len, text))
        else:
            break
        if size > 512000:
            return ()
        key.append((msg["role"], text))
    return tuple(key) if size >= 4096 else ()


def _matches(messages, key, blocks):
    """只比较缓存覆盖的部分。原地补充、改写、切换协议后以当前内容为准。"""
    if len(messages) < len(key):
        return False
    for i, (role, text) in enumerate(key):
        msg = messages[i]
        if not isinstance(msg, dict) or len(msg) != 2 or msg.get("role") != role:
            return False
        current = msg.get("content")
        if next(iter(msg)) != "role":
            return False
        if isinstance(text, tuple):
            if not blocks:
                return False
            current = _text_blocks(current)
        if current != text:
            return False
    return True


def _join_request(payload, prefix, tail):
    # 这类请求原来整份编码。保留 messages 的原位置，前后字段（含工具与系统断点）每次现编。
    before, after = {}, {}
    part = before
    for key, value in payload.items():
        if key == "messages":
            part = after
        else:
            part[key] = value
    return b"".join((_encode(before)[:-1], b"," if before else b"", b'"messages":[', prefix,
                     b"," if tail else b"", tail, b"]", b"," if after else b"", _encode(after)[1:]))


def request_bytes(payload):
    """只缓存普通字符串和 Messages 的纯文本块，按值检查。补充、压缩、切换模型或重试后重建实际载荷。"""
    scope = current_run_scope()
    messages = payload.get("messages")
    if scope is None or not scope.active or not isinstance(messages, list) or not messages:
        return _encode(payload)
    # 消息少也可能携带很长的系统提示或整篇文档，是否复用由实际文本量决定。
    blocks = "system" in payload
    cached = scope.request_prefix
    if cached is not None:
        key, prefix = cached
        if not _matches(messages, key, blocks):
            cached = None
    if cached is None:
        scope.request_prefix = None
        key = _text_prefix(messages, blocks)
        if not key:
            return _encode(payload)
        prefix = _encode(messages[:len(key)])[1:-1]
        scope.request_prefix = key, prefix
    tail = _encode(messages[len(key):])[1:-1] if len(messages) > len(key) else b""
    return _join_request(payload, prefix, tail)
