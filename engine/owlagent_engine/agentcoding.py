# -*- coding: utf-8 -*-
"""
agentcoding —— 主循环·编程参数族（2026-08-25 从 agent.py 等价拆出·第三族；前二＝agentdraft/agentretry）：
编程链判定（_is_coding_provider·无 codingFamily 一律退回现状零变化）、openai 兼容通道编程温度（_coding_temperature·
推理模型 null 绝不下发）、推理档抬升（_bump_effort_to_floor + _ANTHROPIC_EFFORT_ORDER）、
Anthropic 编程思考档（_coding_anthropic_effort·编程偏思考提到不低于 high）。
纯函数零状态；agent.py 顶部原样再导出（各个循环调用面与 test_coding_params 直读零改动）。
"""
import re


# ============== 编程参数：消费 buildCodingProviders 挂在 provider 上的编程档 ==============
# 后端 buildCodingProviders 给「编程链」里每个 provider 额外挂上：codingFamily / codingTemperature /
# codingPreferThinking / codingReasoning（来历＝models/coding-profile.ts 单一真源，按各家官方编程规矩配好）。
# 这里只负责「下发时真用上」——且**严格增量、纯增益**：普通对话 provider 没有这些键 →
# 下面所有判定一律退回「与现状逐字节一致」，对话链一字不动。只有编程链（带 codingFamily）才生效。
#
# 两条通道各取所需：
#   ① openai 兼容(/chat/completions)：DeepSeek/GLM/Kimi/MiniMax/豆包等靠**温度**控代码确定性 → 下发 codingTemperature；
#      推理模型编程温度为 null（绝不下发温度，否则报错）→ 这里也就不下发。
#   ② Anthropic(Claude API)：靠**扩展思考**，编程开思考 → 把思考档提到不低于 high（轻档默认不思考，编程要思考）。
# 用户若已显式选了更高的档（超高/Max/extra），尊重其更高选择、绝不往下压。

# 思考档「从弱到强」的次序（用于编程链"不低于 floor"提档）。


def _is_coding_provider(provider) -> bool:
    """该 provider 是否来自「编程链」（带 buildCodingProviders 挂的编程档）。
    普通对话 provider 没有 codingFamily → False → 后续编程逻辑全不触发、行为零变化。"""
    return isinstance(provider, dict) and provider.get("codingFamily") is not None


def _coding_temperature(provider):
    """编程链该下发的温度：仅当本 provider 是编程链、且该家编程温度为**具体数值**时返回该值；否则 None（不下发）。
    —— 普通对话 provider：无此键 → None → 与现状逐字节一致（对话从不下发温度）。
    —— 编程·推理模型：codingTemperature 为 null → None → 绝不给它们下温度（下了会被拒/报错）。
    —— 编程·DeepSeek/GLM(0)/Kimi(0.6)/MiniMax(0.1)/豆包(0) 等：返回该家稳妥温度。
    防御：bool 是 int 的子类，单独挡掉，免得 True/False 被当数字下发。"""
    if not _is_coding_provider(provider):
        return None
    t = provider.get("codingTemperature")
    if isinstance(t, bool):
        return None
    if isinstance(t, (int, float)):
        return t
    return None


_ANTHROPIC_EFFORT_ORDER = ["off", "low", "medium", "high", "extra", "max"]


def _bump_effort_to_floor(effort, floor, order):
    """把推理/思考档提到**不低于 floor**（编程"先想清楚再写"）：
    用户已选 ≥floor 的档 → 原样尊重（不下压、也不顶到更高）；更低/未选/未知 → 提到 floor。"""
    try:
        fi = order.index(floor)
    except ValueError:
        return floor
    cur = effort.strip().lower() if isinstance(effort, str) else ""
    ci = order.index(cur) if cur in order else -1
    return effort if ci >= fi else floor


def _coding_anthropic_effort(provider, effort):
    """Anthropic(Claude) 编程思考档：编程偏思考时提到不低于 high（轻档默认不思考，编程要开）；
    非编程/不偏思考 → 原样返回（行为零变化）。"""
    if _is_coding_provider(provider) and provider.get("codingPreferThinking"):
        return _bump_effort_to_floor(effort, "high", _ANTHROPIC_EFFORT_ORDER)
    return effort


