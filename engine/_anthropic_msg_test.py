# -*- coding: utf-8 -*-
"""复现：anthropic_chat.build_messages 是否会产出 Anthropic 会判 400 的「空/纯空白文本块」或「空助手内容」。

Anthropic Messages 接口硬约束：每个 text 块、每条消息的 content 都必须含**非空白**文字，
否则整轮请求 400（text content blocks must contain non-whitespace text / non-empty content）。
本脚本不连网，只在结构层断言 build_messages 的产物里**没有**这类空块/空内容。
"""
from owlagent_engine.anthropic_chat import build_messages


def _bad_blocks(messages):
    """挑出会被 Anthropic 拒的：①content 为空串/纯空白；②某个 text 块文字为空/纯空白。"""
    bad = []
    for mi, m in enumerate(messages):
        c = m.get("content")
        if isinstance(c, str):
            if not c.strip():
                bad.append((mi, m.get("role"), "空串/纯空白 content", repr(c)))
            continue
        for bi, blk in enumerate(c or []):
            if blk.get("type") == "text" and not (blk.get("text") or "").strip():
                bad.append((mi, m.get("role"), f"第{bi}块空/纯空白 text", repr(blk.get("text"))))
    return bad


CASES = [
    ("正常一句话", [{"role": "user", "content": "你好"}]),
    ("纯空白用户消息", [{"role": "user", "content": "   "}]),
    ("空用户消息", [{"role": "user", "content": ""}]),
    ("只传了无正文的附件", [{"role": "user", "content": "", "files": [{"name": "扫描件.pdf"}]}]),
    ("图片无配文", [{"role": "user", "content": "", "images": ["data:image/png;base64,AAAA"]}]),
    ("历史里有空助手轮", [
        {"role": "user", "content": "继续"},
        {"role": "assistant", "content": ""},
        {"role": "user", "content": "好的"},
    ]),
    ("纯空白助手轮", [
        {"role": "user", "content": "继续"},
        {"role": "assistant", "content": "\n  \n"},
        {"role": "user", "content": "好的"},
    ]),
]


def main():
    total_bad = 0
    for label, msgs in CASES:
        out = build_messages(msgs)
        bad = _bad_blocks(out)
        flag = "[会被Anthropic拒]" if bad else "[OK]"
        print(f"{flag}  {label}")
        for b in bad:
            print(f"        {b}")
        total_bad += len(bad)
    print(f"\n会触发 400 的空块/空内容总数：{total_bad}")
    return total_bad


if __name__ == "__main__":
    raise SystemExit(1 if main() else 0)
