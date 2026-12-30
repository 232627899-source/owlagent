# -*- coding: utf-8 -*-
# ⚠️ 设计参照·未接生产主链（BUG-03 评估定案 2026-08-18）：本模块是设计期先行实现，生产等价物已在别处上线（见 docs/RWR主链并轨-评估与实施方案.md）。引入生产引用前必须先评审登记，绝不让两套实现并行漂移。
"""RWR-R13 · 输入投影、压缩与预算（InputProjector）：管理上下文窗口的历史压缩与 token 预算。

合同（用户 2026-08-15《插件页面优化》文档 R13 卡）：
 · **Token 估算**：estimate_tokens(text) 按中文≈1字/token、英文≈0.75词/token 保守估——宁可高估不低估；
 · **输入投影**：project(messages, budget) 把完整对话历史投影进模型输入——
   最近 K 轮保留全文（full turns），更早的压缩为一段摘要（summary），超出预算再往前压；
 · **预算分配**：system_prompt + history + current_message + tool_definitions 各有份额；
   超预算时从**最老的**开始压缩（绝不丢最新轮——用户刚说的和 AI 刚回的永远全保留）；
 · **压缩不阉割**（用户铁律 5d）：压缩是「把旧历史概括成精炼摘要给模型看」，
   **不是删掉旧历史**——完整历史仍在会话存储里，只是投影进上下文窗口时做了摘要。
"""
import json


# ── Token 估算（保守：宁可高估不低估）──

def estimate_tokens(text):
    """估算一段文本的 token 数（保守）。
    中文≈1字/token；英文≈0.75词/token（偏保守）；数字/标点≈0.5/token。"""
    if not text:
        return 0
    s = str(text)
    cjk = sum(1 for c in s if '一' <= c <= '鿿' or '　' <= c <= '〿')
    rest = len(s) - cjk
    # CJK 全算 1:1；其余按 ~3.5 字符/token（保守估——实际 tokenizer 通常 4:1）
    return int(cjk + rest * 0.35 + 0.5)


def estimate_messages_tokens(messages):
    """估算一组消息的总 token（含 role 开销）。"""
    total = 0
    for m in messages or []:
        content = m.get("content") or ""
        if isinstance(content, list):  # 多模态块
            content = " ".join(str(b.get("text") or "") for b in content if isinstance(b, dict))
        total += estimate_tokens(content) + 4  # role + 结构开销
    return total


# ── 预算 ──

class TokenBudget:
    """一轮对话的 token 预算分配。"""

    def __init__(self, total=128_000, system_share=0.15, tools_share=0.10, current_share=0.05):
        """total＝模型上下文窗口（默认 128k）；份额相加 < 1，余下给历史。"""
        self.total = total
        self.system = int(total * system_share)
        self.tools = int(total * tools_share)
        self.current = int(total * current_share)
        self.history = total - self.system - self.tools - self.current

    def __repr__(self):
        return (f"TokenBudget(total={self.total}, system≤{self.system}, "
                f"tools≤{self.tools}, current≤{self.current}, history≤{self.history})")


# ── 输入投影 ──

def _summarize_messages(messages, max_tokens=200):
    """把一组消息压缩成一段精炼摘要（≤max_tokens）。"""
    lines = []
    used = 0
    for m in messages:
        role = m.get("role") or "?"
        content = str(m.get("content") or "")[:200]  # 每条只取前 200 字
        line = f"[{role}] {content}"
        cost = estimate_tokens(line)
        if used + cost > max_tokens:
            line = line[:100] + "…"
            cost = estimate_tokens(line)
            if used + cost > max_tokens:
                break
        lines.append(line)
        used += cost
    if not lines:
        return "（更早的对话已略）"
    return "【更早对话摘要】\n" + "\n".join(lines)


def project(messages, budget=None, keep_recent=6):
    """把完整对话历史投影进模型输入（带压缩）。

    参数：
      messages    完整历史（role/content dict 列表，最新在末尾）
      budget      TokenBudget（缺省 128k）
      keep_recent 保留最近 N 条消息的**全文**（默认 6——最近 3 轮对话）

    返回 {projected: [...], original_count, projected_count, compressed_count,
          estimated_tokens, compression_ratio, dropped_older_summary}
    """
    if budget is None:
        budget = TokenBudget()
    if not messages:
        return {
            "projected": [],
            "original_count": 0,
            "projected_count": 0,
            "compressed_count": 0,
            "estimated_tokens": 0,
            "compression_ratio": 1.0,
            "dropped_older_summary": "",
        }

    # 最近 K 条全文保留
    recent = messages[-keep_recent:]
    older = messages[:-keep_recent] if len(messages) > keep_recent else []

    recent_tokens = estimate_messages_tokens(recent)
    older_tokens = estimate_messages_tokens(older)

    # 预算内：全部保留（不压缩）
    if recent_tokens + older_tokens <= budget.history:
        return {
            "projected": list(messages),
            "original_count": len(messages),
            "projected_count": len(messages),
            "compressed_count": 0,
            "estimated_tokens": recent_tokens + older_tokens,
            "compression_ratio": 1.0,
            "dropped_older_summary": "",
        }

    # 超预算：把 older 压缩成摘要（最近 K 条永远全文）
    summary_budget = budget.history - recent_tokens
    if summary_budget < 100:
        summary_budget = 100  # 至少给 100 token 给摘要（绝不给零）
    summary = _summarize_messages(older, max_tokens=summary_budget)
    summary_msg = {"role": "system", "content": summary}
    summary_tokens = estimate_tokens(summary)

    projected = ([summary_msg] + recent) if older else list(recent)
    return {
        "projected": projected,
        "original_count": len(messages),
        "projected_count": len(projected),
        "compressed_count": len(older),
        "estimated_tokens": recent_tokens + summary_tokens,
        "compression_ratio": round((recent_tokens + summary_tokens) / max(1, recent_tokens + older_tokens), 2),
        "dropped_older_summary": summary if older else "",
    }


def fits_budget(projected_messages, budget=None, system_tokens=0, tool_tokens=0):
    """检查投影后的消息＋system＋tools 是否在总预算内。"""
    if budget is None:
        budget = TokenBudget()
    msg_tokens = estimate_messages_tokens(projected_messages)
    total = msg_tokens + system_tokens + tool_tokens
    return total <= budget.total, total
