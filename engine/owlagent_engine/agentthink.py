# -*- coding: utf-8 -*-
"""
agentthink —— 主循环·思考剥离族（2026-08-25 从 agent.py 等价拆出·第四族；前三＝agentdraft/agentretry/agentcoding）：
<think>/<thinking> 成对块与落单开闭标签清理（_THINK_BLOCK_RE/_THINK_OPEN_TAIL_RE/_THINK_CLOSE_RE——口径与前端
utils/markdown.ts、后端 core/text-clean.ts 的 stripThink 完全一致·只回灌干净历史不白吃 token）、
_strip_think/_strip_think_history（历史回灌前剥思考）、_extract_reasoning_delta（SSE delta 里挑推理字段·两键兼容）。
纯函数零状态；agent.py 顶部原样再导出（循环与 test_openai_reasoning 等直读零改动）。
"""
import re


# ============== openai 兼容通道(/chat/completions) ==============
# 历史里的助手消息可能含 <think>…</think>（推理模型的思考过程，由本引擎包裹后流给前端、再随会话回传）。
# 思考过程只供「当时」展示，绝不该在下一轮原样回灌模型（白白吃 token、且违背 R1「别把推理喂回」的规范）。
# 清理规则与前端 stripThink 的展示语义一致：成对块整段去掉；落单「开标签」其后全是未完思考（生成被中途停止）
# → 连标签带内容一并去掉；残留落单「闭标签」只去标签。普通正文不含这些标签 → 原样返回、行为零变化。
# 口径必须与前端 utils/markdown.ts、后端 core/text-clean.ts 的 stripThink 完全一致（改一处先摸全链）：
# 都用 think(?:ing)? 同时认 <think> 与 <thinking>——个别模型/中转把推理内联成 <thinking>…</thinking> 文本，
# 若这里只认 <think>，那段思考会被原样回灌模型（白吃 token、违背「别把推理喂回」），而前端/后端却都剥了→口径打架。
_THINK_BLOCK_RE = re.compile(r"<think(?:ing)?\b[^>]*>.*?</think(?:ing)?\s*>", re.I | re.S)
_THINK_OPEN_TAIL_RE = re.compile(r"<think(?:ing)?\b[^>]*>.*$", re.I | re.S)
_THINK_CLOSE_RE = re.compile(r"</think(?:ing)?\s*>", re.I)


def _strip_think(text):
    if not text:
        return text
    low = text.lower()
    if "<think" not in low and "</think" not in low:
        return text
    s = _THINK_BLOCK_RE.sub("", text)        # 成对思考块整段去掉
    s = _THINK_OPEN_TAIL_RE.sub("", s)       # 落单开标签：其后全是未完思考，连标签带内容去掉
    s = _THINK_CLOSE_RE.sub("", s)           # 残留落单闭标签：只去标签
    return s.strip()


def _strip_think_history(user_messages):
    """交给 Anthropic 历史构造器之前，先把历史助手消息里的 <think>…</think> 思考块剥掉。
    现在两条通道都会把思考过程实时包进 <think> 流给前端展示，前端再把整段（含思考标签）随会话回传——
    思考过程只供「当时」展示，绝不该在下一轮原样回灌模型（白吃 token、且违背「别把推理喂回」的规范，
    与 openai 通道 _openai_messages 里对助手消息调 _strip_think 的处理一致）。

    返回**浅拷贝**：只改写「带思考标签的 assistant 项」的 content，其余项（用户消息、不含标签的助手消息）
    原样透传（含 images / files / dataUrl 等所有键），原列表不动；不含标签时行为逐字节零变化。"""
    if not user_messages:
        return user_messages
    out = []
    for m in user_messages:
        if isinstance(m, dict) and m.get("role") == "assistant" and isinstance(m.get("content"), str):
            low = m["content"].lower()
            if "<think" in low or "</think" in low:
                nm = dict(m)
                nm["content"] = _strip_think(m["content"])
                out.append(nm)
                continue
        out.append(m)
    return out


# openai 兼容 /chat/completions 通道里，各家推理模型把「想的过程」放在 delta 的**不同字段**：
#   · reasoning_content（str）——DeepSeek-R1、GLM、Qwen、Kimi、MiniMax、vLLM/SGLang 自托管等绝大多数；
#   · reasoning（str）——OpenRouter 等聚合网关、部分网关把推理归一到这个名；
#   · reasoning / reasoning_content 偶尔被包成对象（如 {"text": "..."} / {"content": "..."}）。
# 用户 2026-06-27：要「所有模型都实时显示深度思考、以后新配置别的模型也别又不显示」。故这里**按字段族统一抽取**，
# 谁有取谁——新接任何走 /chat/completions 的推理模型，默认就能显示思考，不必再逐个模型加代码（防回潮）。
_REASONING_DELTA_KEYS = ("reasoning_content", "reasoning")


def _extract_reasoning_delta(delta):
    """从一条 openai 兼容 delta 里抽出「推理增量」文本，兼容各家不同字段名/包法；没有则返回 None。
    普通模型的 delta 里没有这些字段 → None → 行为与现状逐字节一致（绝不平白多出 <think>）。"""
    if not isinstance(delta, dict):
        return None
    for key in _REASONING_DELTA_KEYS:
        v = delta.get(key)
        if isinstance(v, str):
            if v:
                return v
        elif isinstance(v, dict):  # 个别接口把推理包成对象，尽量取出其中的文本字段
            for sub in ("content", "text", "reasoning"):
                sv = v.get(sub)
                if isinstance(sv, str) and sv:
                    return sv
    return None


