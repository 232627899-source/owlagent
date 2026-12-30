# -*- coding: utf-8 -*-
"""RPA 失败步骤修复闭环（用户 2026-08-18）：失败步骤的 kind/params/locator/错误回执
交给对话模型 → 产出「修复后的该步骤完整定义」→ 过安全闸 → validate_node 校验。

安全闸（先护栏再放权）：
· 风险级别只能降不能升高（low<medium<high<irreversible）——升高直接拒；
· 高危/幂等字段（idempotency_key / on_error）绝不被 AI 静默改动——动了就拒收该字段、
  沿用原值并如实提示（warning 明说）；
· 步骤 id 不许改（流程内引用靠它对位）；
· 修复结果必须过 dsl.validate_node——不过就拒，绝不硬造一个存不进去的步骤。

诚实边界：模型没把握（明确说修不了/输出解析不出 JSON/输出不是对象）→ ok=False 如实说，绝不硬造。
"""
import json

from .dsl import validate_node, DslError, RISK_LEVELS

# 风险只能降不能升（数字越小越安全）
RISK_ORDER = {"low": 0, "medium": 1, "high": 2, "irreversible": 3}

# 高危/幂等字段：AI 修复绝不允许动（动了→拒收该字段、沿用原值、warning 明说）
PROTECTED_FIELDS = ("idempotency_key", "on_error")

_PROMPT = (
    "这是 RPA 流程里一个执行失败的步骤，请根据它的定义和错误回执，产出一个「修复后的该步骤完整定义」。\n"
    "失败步骤定义（JSON）：\n{step}\n"
    "错误回执：\n{error}\n"
    "要求：\n"
    "1. 沿用既有 DSL 字段（id/kind/locator/params/risk/idempotency_key/success_check/on_error/evidence），"
    "输出**这一个步骤的完整 JSON 对象**（不是流程、不是步骤数组）。\n"
    "2. 保留原 id 不变；风险级别 risk 只能保持或降低，绝不能升高。\n"
    "3. idempotency_key（幂等键）和 on_error（失败策略）保持原样，不要改。\n"
    "4. 只输出一个 JSON 对象，不要任何解释文字。\n"
    "5. 如果你没有把握修好（错误原因看不懂/需要的信息不在手上），就只输出："
    '{{"give_up": true, "reason": "为什么修不了"}}'
)


class RepairRejected(Exception):
    """修复建议被安全闸/DSL 校验拒收——携带中文原因，调用方如实告知。"""
    pass


def build_prompt(step, error_detail):
    """构造修复提示词（把失败步骤定义与错误回执都喂给模型）。"""
    return (_PROMPT
            .replace("{step}", json.dumps(step, ensure_ascii=False))
            .replace("{error}", str(error_detail or "（无错误详情）")[:800]))


def parse_repair(text):
    """解析模型输出（去 ``` 围栏、抓第一个 JSON 对象）。输出不是对象/解析不出 → None。"""
    if not text:
        return None
    t = str(text).strip()
    if t.startswith("```"):
        t = t.split("\n", 1)[-1] if "\n" in t else t.strip("`")
        if t.rstrip().endswith("```"):
            t = t.rstrip()[:-3]
    start = t.find("{")
    end = t.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        obj = json.loads(t[start:end + 1])
    except (ValueError, TypeError):
        return None
    return obj if isinstance(obj, dict) else None


def sanitize_repair(original, repaired):
    """安全闸 + 校验：模型的修复建议 → 可用的步骤定义。
    返回 (merged, warnings)；违反硬闸（风险升高/DSL 校验不过/模型弃修）抛 RepairRejected（中文原因）。"""
    if not isinstance(repaired, dict) or not repaired:
        raise RepairRejected("模型没有给出可解析的修复建议（输出里找不到 JSON 对象）")
    if repaired.get("give_up"):
        raise RepairRejected("模型如实表示没把握修好：" + str(repaired.get("reason") or "原因未说明")[:200])
    merged = dict(repaired)
    warnings = []
    # ① 步骤 id 不许改（采纳时按 id 对位替换）
    if str(merged.get("id") or "") != str(original.get("id") or ""):
        merged["id"] = original.get("id")
        warnings.append("步骤 ID 已被还原（AI 试图改动流程内引用的锚点，不允许）")
    # ② 高危/幂等字段绝不被静默改动：动了就拒收该字段、沿用原值并如实提示
    for f in PROTECTED_FIELDS:
        if merged.get(f, original.get(f)) != original.get(f):
            merged[f] = original.get(f)
            warnings.append(f"字段「{f}」是高危/幂等保护字段，AI 的改动被拒收，已沿用原值")
    # ③ 风险级别只能降不能升高
    old_risk = original.get("risk") or "low"
    new_risk = merged.get("risk") or "low"
    if new_risk not in RISK_LEVELS or RISK_ORDER[new_risk] > RISK_ORDER[old_risk]:
        raise RepairRejected(
            f"修复建议把风险级别从「{old_risk}」改成了「{new_risk}」——风险只允许降低、绝不允许被 AI 升高，本次修复已拒收。")
    # ④ 必须过 DSL 严格校验（不过就拒，绝不硬造一个存不进去的步骤）
    try:
        validate_node(merged)
    except DslError as e:
        raise RepairRejected(f"修复建议没通过 DSL 校验，已拒收：{e}")
    return merged, warnings


def repair_step(step, error_detail, llm_fn):
    """完整修复闭环：模型生成 → 解析 → 安全闸 → validate_node。
    llm_fn(system, prompt) -> str：注入的对话模型调用（与 ai.generate 同一口）。
    返回 {"ok": True, "step": 修复后的完整步骤, "warnings": [...]} 或 {"ok": False, "error": 中文原因}。"""
    if not llm_fn:
        return {"ok": False, "error": "AI 修复需要对话模型链（当前运行没带模型配置——请到「模型设置」配好默认模型再试）"}
    try:
        out = llm_fn("你是 RPA 流程修复助手，只输出 JSON。", build_prompt(step, error_detail))
    except Exception as e:  # noqa: BLE001 模型调用异常如实报
        return {"ok": False, "error": f"AI 修复调用模型失败：{str(e)[:180]}"}
    parsed = parse_repair(out)
    if parsed is None:
        return {"ok": False, "error": "模型的修复建议解析不出 JSON（可能没把握）——请人工在编排器里调整这一步"}
    try:
        merged, warnings = sanitize_repair(step, parsed)
    except RepairRejected as e:
        return {"ok": False, "error": str(e)}
    return {"ok": True, "step": merged, "warnings": warnings}
