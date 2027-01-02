"""为工具与规则匹配生成临时文本。原消息、文件名、模型输入与权限保持不变。"""
from functools import lru_cache
import json
from pathlib import Path
import re


@lru_cache(maxsize=1)
def _table():
    try:
        spec = json.loads(Path(__file__).with_name("routing_zh.json").read_text("utf-8"))
        words = spec["terms"]
        chars = spec["from"]
        table = {**words, **dict(zip(chars, spec["to"], strict=True))}
        pattern = "|".join(map(re.escape, sorted(words, key=len, reverse=True)))
        return re.compile(pattern + "|[" + re.escape(chars) + "]"), table
    except (OSError, ValueError, KeyError, TypeError, re.error):
        return None, {}


def routing_zh(text):
    if not text or text.isascii():
        return text
    pattern, aliases = _table()
    return pattern.sub(lambda m: aliases[m[0]], text) if pattern else text
