# -*- coding: utf-8 -*-
"""脱机验证「推理强度（扩展思考）」这层：不连网，只在结构层断言两件最容易出 400 的事。

Anthropic 硬约束（公开规格）：
  ① 开扩展思考又带工具时，本轮 assistant 的 thinking 块（含 signature）必须**原样**回灌、且排在
     正文/工具调用**之前**——否则下一轮带 tool_result 续问整轮 400。
  ② 思考预算 budget_tokens 须 ≥1024 且 **< max_tokens**；haiku 不开思考。

本脚本 monkeypatch 掉网络层，喂入「带思考块的流式事件脚本」，断言 _one_anthropic_call 重建出的
assistant_blocks 顺序对、签名带回；并断言轻档/haiku 完全不带 thinking、默认路径行为分毫不变。
"""
import json

from owlagent_engine import agent
from owlagent_engine.anthropic_chat import thinking_param, max_tokens, EFFORT_BUDGET, DEFAULT_EFFORT


class _Resp:
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def _run_call(script, effort, model="claude-opus-4-8", allow_tools=True):
    """用脚本化 SSE 事件驱动一次 _one_anthropic_call（不连网），回 (请求体, 产出事件, 返回三元组)。"""
    captured = {}

    def fake_open(url, req, timeout=240):
        captured["body"] = json.loads(req.data.decode("utf-8"))
        return _Resp()

    def fake_iter(resp):
        for ev in script:
            yield ev

    orig_open, orig_iter = agent._open_with_retry, agent._anthropic_iter_sse
    agent._open_with_retry, agent._anthropic_iter_sse = fake_open, fake_iter
    try:
        gen = agent._one_anthropic_call(
            "http://x/messages", "tok", model,
            [{"type": "text", "text": "sys"}],
            [{"role": "user", "content": [{"type": "text", "text": "hi"}]}],
            allow_tools=allow_tools, effort=effort,
        )
        events, ret = [], None
        try:
            while True:
                events.append(next(gen))
        except StopIteration as e:
            ret = e.value
    finally:
        agent._open_with_retry, agent._anthropic_iter_sse = orig_open, orig_iter
    return captured.get("body"), events, ret


# 一段「开思考 + 带工具」的流式脚本：thinking(带签名) → text → tool_use。
_THINK_SCRIPT = [
    ("content_block_start", {"index": 0, "content_block": {"type": "thinking"}}),
    ("content_block_delta", {"index": 0, "delta": {"type": "thinking_delta", "thinking": "先想一下"}}),
    ("content_block_delta", {"index": 0, "delta": {"type": "thinking_delta", "thinking": "再想一下"}}),
    ("content_block_delta", {"index": 0, "delta": {"type": "signature_delta", "signature": "SIGabc"}}),
    ("content_block_start", {"index": 1, "content_block": {"type": "text"}}),
    ("content_block_delta", {"index": 1, "delta": {"type": "text_delta", "text": "答案是"}}),
    ("content_block_delta", {"index": 1, "delta": {"type": "text_delta", "text": "42"}}),
    ("content_block_start", {"index": 2, "content_block": {"type": "tool_use", "id": "tool_1", "name": "web_search"}}),
    ("content_block_delta", {"index": 2, "delta": {"type": "input_json_delta", "partial_json": '{"q":'}}),
    ("content_block_delta", {"index": 2, "delta": {"type": "input_json_delta", "partial_json": '"x"}'}}),
    ("message_stop", {}),
]

# 一段「不开思考」的流式脚本（轻档默认路径）：text → tool_use，无 thinking 块。
_PLAIN_SCRIPT = [
    ("content_block_start", {"index": 0, "content_block": {"type": "text"}}),
    ("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": "好的"}}),
    ("content_block_start", {"index": 1, "content_block": {"type": "tool_use", "id": "t2", "name": "read_folder"}}),
    ("content_block_delta", {"index": 1, "delta": {"type": "input_json_delta", "partial_json": "{}"}}),
    ("message_stop", {}),
]

# 一段「带 redacted_thinking（加密思考块）」的脚本：须原样把 data 带回。
_REDACTED_SCRIPT = [
    ("content_block_start", {"index": 0, "content_block": {"type": "redacted_thinking", "data": "ENCRYPTED=="}}),
    ("content_block_start", {"index": 1, "content_block": {"type": "text"}}),
    ("content_block_delta", {"index": 1, "delta": {"type": "text_delta", "text": "ok"}}),
    ("message_stop", {}),
]


def _check(label, cond, detail=""):
    print(("[OK]  " if cond else "[FAIL]") + " " + label + (("  -> " + detail) if (detail and not cond) else ""))
    return 0 if cond else 1


def main():
    fails = 0

    # ① thinking_param 映射：haiku/轻档不思考；其余档位预算 ≥1024 且 < max_tokens。
    fails += _check("haiku 不开思考", thinking_param("claude-haiku-4-5-20251001", "max") is None)
    fails += _check("轻档不开思考", thinking_param("claude-opus-4-8", "low") is None)
    fails += _check("未知档位回落默认(不思考)", thinking_param("claude-opus-4-8", "随便") is None)
    for lvl in ("medium", "high", "extra", "max"):
        tp = thinking_param("claude-opus-4-8", lvl)
        b = (tp or {}).get("budget_tokens", 0)
        fails += _check(
            "档位 %s 预算合规(≥1024 且 < max_tokens)" % lvl,
            tp is not None and 1024 <= b < max_tokens("claude-opus-4-8"),
            "budget=%r max=%r" % (b, max_tokens("claude-opus-4-8")),
        )
    fails += _check("默认档位是 low", DEFAULT_EFFORT == "low" and EFFORT_BUDGET["low"] == 0)

    # ② 开思考+带工具：请求体须含 thinking；assistant_blocks 顺序＝thinking→text→tool_use，签名原样带回。
    body, events, ret = _run_call(_THINK_SCRIPT, effort="high")
    fails += _check("开思考时请求体带 thinking 键", bool(body and body.get("thinking")))
    fails += _check(
        "thinking.budget_tokens 与档位一致",
        bool(body) and body.get("thinking", {}).get("budget_tokens") == EFFORT_BUDGET["high"],
    )
    text, tool_calls, ablocks = ret
    fails += _check("正文累计正确", text == "答案是42", repr(text))
    fails += _check("工具调用被解析", len(tool_calls) == 1 and tool_calls[0]["name"] == "web_search")
    # 这条当初被隔离，是因为它断的是「思考正文一个字都不许流出去」。产品后来改了：思考过程
    # **有意**实时流给前端，但整段包在 <think>…</think> 里，前端据此折成「深度思考」卡片，
    # 而最终答案正文里不含它。按规矩改断言、不改产品：现在钉的是「思考流出来了，且被 <think>
    # 括起来、最终正文里没有它」——括号丢了才是真事故（思考会混进正文当答案念给用户）。
    stream = [e.get("text") for e in events if e.get("type") == "text"]
    fails += _check("思考过程实时流出（深度思考卡片的数据来源）", "先想一下" in stream, repr(stream))
    fails += _check(
        "思考被 <think></think> 括起来（不许裸流进正文）",
        "<think>" in stream and "</think>" in stream
        and stream.index("<think>") < stream.index("先想一下") < stream.index("</think>"),
        repr(stream),
    )
    fails += _check("最终答案正文不含思考", "先想一下" not in text and "再想一下" not in text, repr(text))
    types = [b.get("type") for b in ablocks]
    fails += _check("回灌块顺序＝thinking→text→tool_use", types == ["thinking", "text", "tool_use"], repr(types))
    if types == ["thinking", "text", "tool_use"]:
        thk = ablocks[0]
        fails += _check("思考块带回签名", thk.get("signature") == "SIGabc", repr(thk))
        fails += _check("思考块正文完整累计", thk.get("thinking") == "先想一下再想一下", repr(thk.get("thinking")))
        fails += _check("tool_use 入参解析成 dict", ablocks[2].get("input") == {"q": "x"}, repr(ablocks[2].get("input")))

    # ③ 轻档默认路径：请求体**不**带 thinking；assistant_blocks 与开思考前等价(text→tool_use、无思考块)。
    body2, _ev2, ret2 = _run_call(_PLAIN_SCRIPT, effort="low")
    fails += _check("轻档请求体不带 thinking 键", bool(body2) and "thinking" not in body2)
    _t2, tc2, ab2 = ret2
    fails += _check("轻档回灌＝[text, tool_use]", [b.get("type") for b in ab2] == ["text", "tool_use"], repr(ab2))
    fails += _check("轻档无任何思考块", all(b.get("type") not in ("thinking", "redacted_thinking") for b in ab2))
    fails += _check("轻档文本块内容正确", ab2 and ab2[0].get("text") == "好的")

    # ④ effort=None（老调用方/未配置）＝轻档：同样不带 thinking、行为不变。
    body3, _ev3, _ret3 = _run_call(_PLAIN_SCRIPT, effort=None)
    fails += _check("effort=None 也不带 thinking(默认轻档)", bool(body3) and "thinking" not in body3)

    # ⑤ redacted_thinking：data 须原样带回、排在 text 前。
    _b4, _e4, ret4 = _run_call(_REDACTED_SCRIPT, effort="high")
    _t4, _tc4, ab4 = ret4
    fails += _check(
        "加密思考块 data 原样带回且在前",
        [b.get("type") for b in ab4] == ["redacted_thinking", "text"]
        and ab4[0].get("data") == "ENCRYPTED==",
        repr(ab4),
    )

    print("\n失败项：%d" % fails)
    return fails


if __name__ == "__main__":
    raise SystemExit(1 if main() else 0)
