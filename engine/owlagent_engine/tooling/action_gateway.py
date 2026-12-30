# -*- coding: utf-8 -*-
# ⚠️ 设计参照·未接生产主链（BUG-03 评估定案 2026-08-18）：本模块是设计期先行实现，生产等价物已在别处上线（见 docs/RWR主链并轨-评估与实施方案.md）。引入生产引用前必须先评审登记，绝不让两套实现并行漂移。
"""RWR-T10 · 标准动作网关（ActionGateway）：所有内置及动态（MCP）工具调用汇入**统一策略与授权入口**。

合同（用户 2026-08-15《插件页面优化》文档 T10 卡）：
 · **先登记意图，再经能力判定与授权，最后记录可核验结果**——与 S02 票据闸 / S03 能力边界同一条链，T10 把它正式化为 Gateway 合同；
 · ActionContract＝一次工具调用的完整生命周期：
     declared（收到调用请求）→ policy-checked（授权+能力+风险通过）→ dispatched（开始执行）
     → observed（有结果）| rejected（策略拒）| timed_out | outcome_unknown
 · 每个动作记回执：参数摘要（前 200 字）+ 结果摘要（前 200 字）+ 耗时 + 外部幂等键（若有）；
 · 拒绝发生在**分派之前**（工具实现绝不执行）；回执在**分派之后**（无论成败都记）；
 · 高风险动作必经 S02 票据闸；文件/网络/进程动作必经 S03 能力边界；低风险只读按策略自动授权。

本模块是 run_tool 的**正式化包装**——run_tool 仍是在产入口（前端零回归），Gateway 提供：
 ①可测的 ActionContract 生命周期断言；②统一回执格式（审计/运行日志共用）；
 ③拒绝原因的结构化分类（input_invalid / auth_missing / cap_denied / not_found / risk_blocked）。
"""
import json
import time

# 拒绝原因分类（结构化·非自然语言——供决策层用）
REJECT_INPUT_INVALID = "input_invalid"
REJECT_AUTH_MISSING = "auth_missing"
REJECT_CAP_DENIED = "cap_denied"
REJECT_NOT_FOUND = "not_found"
REJECT_RISK_BLOCKED = "risk_blocked"


def _summarize(text, limit=200):
    """去敏摘要：截前 N 字（参数/结果都只留摘要——绝不把全文塞进回执）。"""
    s = str(text or "")
    return s[:limit] + ("…" if len(s) > limit else "")


def execute_action(name, arguments, *, run_tool_fn=None, mcp_tools=None):
    """标准动作网关入口：跑一次工具调用并返回 ActionContract。

    参数：
      name          工具名
      arguments     参数（dict 或 JSON 字符串）
      run_tool_fn   工具执行函数（默认 tools.run_tool——测试可注入替身）
      mcp_tools     MCP 工具集合（默认读 tools._MCP_TOOLS——测试可注入空集）

    返回 ActionContract dict：
      {action, state, started_at, elapsed_ms, args_digest, result_digest, reject_reason, idempotency_key}
    """
    from .. import tools as _tools
    if run_tool_fn is None:
        run_tool_fn = _tools.run_tool
    if mcp_tools is None:
        mcp_tools = getattr(_tools, "_MCP_TOOLS", {})

    started_at = time.time()
    contract = {
        "action": str(name or ""),
        "state": "declared",
        "started_at": int(started_at * 1000),
        "elapsed_ms": 0,
        "args_digest": "",
        "result_digest": "",
        "reject_reason": "",
        "idempotency_key": "",
    }

    # ── ①参数规整 ──
    if isinstance(arguments, str):
        try:
            arguments = json.loads(arguments or "{}")
        except json.JSONDecodeError:
            arguments = {}
    if not isinstance(arguments, dict):
        arguments = {}
    contract["args_digest"] = _summarize(json.dumps(arguments, ensure_ascii=False, sort_keys=True))

    # ── ②策略检查（授权 + 能力 + 风险——与 S02/S03 同一条链）──
    try:
        from . import policy as _cp
        from ..runtime import tool_authorization as _ta

        # S02 票据闸（高风险须票）
        if name in _ta.HIGH_RISK_TOOLS and _ta.enforce_enabled():
            ok, reason, _dec = _ta.authorize(name, _ta.scope_of(name, arguments))
            if not ok:
                contract["state"] = "rejected"
                contract["reject_reason"] = REJECT_AUTH_MISSING
                contract["result_digest"] = _summarize(reason)
                contract["elapsed_ms"] = int((time.time() - started_at) * 1000)
                return contract

        # S03 能力边界（文件/网络/进程）
        if _cp.permit_active():
            scope = _ta.scope_of(name, arguments)
            if scope is not None:
                section = "fs" if name in ("write_file", "edit_file", "copy_file", "delete_file", "edit_document") else \
                          "net" if name in ("web_search", "web_fetch", "doubao_search", "browser", "harvest") else \
                          "proc" if name == "run_command" else None
                if section:
                    check_fn = {"fs": _cp.check_path, "net": _cp.check_net, "proc": _cp.check_proc}[section]
                    # 2026-08-22 修签名错配（原先 check_path 少传 action、调用即 TypeError 被吞=fs 段形同虚设）：
                    if section == "fs":
                        ok, reason = check_fn("delete" if name == "delete_file" else "write", scope)
                    elif section == "net":
                        ok, reason = check_fn(scope)
                    else:
                        ok, reason = check_fn(arguments.get("command", ""))
                    if not ok:
                        contract["state"] = "rejected"
                        contract["reject_reason"] = REJECT_CAP_DENIED
                        contract["result_digest"] = _summarize(reason)
                        contract["elapsed_ms"] = int((time.time() - started_at) * 1000)
                        return contract
    except ImportError:
        pass  # S02/S03 模块不可用 → 跳过（测试环境）
    except Exception:
        pass  # 策略异常不连累执行（防御兜底——与 run_tool 同款）

    # ── ③存在性检查 ──
    is_builtin = name in getattr(_tools, "TOOLS", {})
    is_mcp = name in mcp_tools
    if not is_builtin and not is_mcp:
        contract["state"] = "rejected"
        contract["reject_reason"] = REJECT_NOT_FOUND
        contract["result_digest"] = f"工具「{name}」不存在"
        contract["elapsed_ms"] = int((time.time() - started_at) * 1000)
        return contract

    # ── ④分派执行 ──
    contract["state"] = "dispatched"
    try:
        out, side = run_tool_fn(name, arguments)
        contract["state"] = "observed"
        # 结果摘要（文本或 side 产物类型标记）
        if isinstance(out, str):
            contract["result_digest"] = _summarize(out)
        elif isinstance(out, dict):
            contract["result_digest"] = _summarize(out.get("text", ""))
        if side and isinstance(side, dict):
            for key in ("file", "video", "image", "plans"):
                if key in side:
                    contract["result_digest"] += f" [+{key}]"
                    break
        # 外部幂等键（有就带上——S02 票据 id 或 MCP call id）
        if isinstance(side, dict) and "ticketId" in side:
            contract["idempotency_key"] = str(side["ticketId"])
    except Exception as e:
        contract["state"] = "observed"
        contract["result_digest"] = _summarize(f"执行异常：{e}")

    contract["elapsed_ms"] = int((time.time() - started_at) * 1000)
    return contract


# ── 旁路观察（第二份方案·迁移模式①：网关先只记录「它会怎么判」，绝不影响在产判定与执行）──
# 2026-08-22 用户明令启动 90 天路线图：统一动作网关正式化前，先在 run_tool 每条调用后影子重算一遍
# S02（票据·peek 只读不消费）+ S03（能力边界·permit 启用段）判定，与真实结局比对——
# 「网关会拒但生产放行」= 未来切换会破的行为差，记影子日志 + stderr 告警（有界 200 条）；
# 「生产拒而网关放行」是正常（在产链还有能力开关/确认闸等更多道），只计数不告警。
# 铁律：任何异常都吞掉——旁路观察绝不反过来影响生产。
_shadow_log = []
_SHADOW_MAX = 200
_shadow_stats = {"observed": 0, "would_reject": 0, "diverge_silent": 0}


def shadow_report():
    """影子观察台账（诊断/测试用）：{observed, would_reject, diverge_silent, log:[...]}。"""
    return {**_shadow_stats, "log": list(_shadow_log)}


def shadow_reset():
    _shadow_log.clear()
    for k in _shadow_stats:
        _shadow_stats[k] = 0


def shadow_observe(name, arguments, real_refused):
    """（兼容留名）一次性影子判定+比对。生产接线用的是 decide/compare 两段式（判定必须在真实消费票据之前）。"""
    would = shadow_decide(name, arguments)
    shadow_compare(name, arguments, would, real_refused)


def shadow_decide(name, arguments):
    """影子判定（在产执行**之前**调·只读不消费票据）：返回网关会拒的原因码（空串＝网关放行）。异常→空串（不连累）。"""
    try:
        if isinstance(arguments, str):
            try:
                arguments = json.loads(arguments or "{}")
            except json.JSONDecodeError:
                arguments = {}
        if not isinstance(arguments, dict):
            arguments = {}
        from ..runtime import tool_authorization as _ta

        if name in _ta.HIGH_RISK_TOOLS and _ta.enforce_enabled():
            ok, _reason, _d = _ta.peek(name, _ta.scope_of(name, arguments))  # 只读·绝不消费票据
            if not ok:
                return REJECT_AUTH_MISSING
        from . import policy as _cp

        if _cp.permit_active():
            scope = _ta.scope_of(name, arguments)
            if scope is not None:
                section = "fs" if name in ("write_file", "edit_file", "copy_file", "delete_file", "edit_document") else \
                          "net" if name in ("web_search", "web_fetch", "doubao_search", "browser", "harvest") else \
                          "proc" if name == "run_command" else None
                if section:
                    check_fn = {"fs": _cp.check_path, "net": _cp.check_net, "proc": _cp.check_proc}[section]
                    if section == "fs":
                        ok, _reason = check_fn("delete" if name == "delete_file" else "write", scope)
                    elif section == "net":
                        ok, _reason = check_fn(scope)
                    else:
                        ok, _reason = check_fn(arguments.get("command", ""))
                    if not ok:
                        return REJECT_CAP_DENIED
        return ""
    except Exception:  # noqa: BLE001 旁路观察绝不连累生产
        return ""


def shadow_compare(name, arguments, would, real_refused):
    """比对影子判定与真实结局（在产执行**之后**调）：「网关更严」留痕告警；「在产更严」只计数。"""
    try:
        _shadow_stats["observed"] += 1
        if not isinstance(arguments, dict):
            arguments = {}
        if would and not real_refused:
            # 网关更严：将来若切换会拒掉这次—— divergence 留痕（排障/切换评估依据）
            _shadow_stats["would_reject"] += 1
            entry = {"action": str(name or ""), "would": would, "args": _summarize(json.dumps(arguments, ensure_ascii=False, sort_keys=True))[:120], "at": int(time.time())}
            _shadow_log.append(entry)
            if len(_shadow_log) > _SHADOW_MAX:
                del _shadow_log[: len(_shadow_log) - _SHADOW_MAX]
            import sys as _sys

            print(f"[action-gateway·旁路] 网关会拒（{would}）但在产放行了「{name}」——切换前需评审：{entry['args']}", file=_sys.stderr, flush=True)
        elif real_refused and not would:
            _shadow_stats["diverge_silent"] += 1  # 在产更严（能力开关/确认闸等）——正常，只计数
    except Exception:  # noqa: BLE001
        pass


# ── 回执格式化（供运行日志/审计共用）──
def format_receipt(contract):
    """把 ActionContract 格式化为一行去敏回执文本。"""
    parts = [f"[{contract['state']}] {contract['action']}"]
    if contract.get("reject_reason"):
        parts.append(f"reject={contract['reject_reason']}")
    parts.append(f"{contract.get('elapsed_ms', 0)}ms")  # 始终带耗时（0ms 也是信息）
    if contract.get("args_digest"):
        parts.append(f"args={contract['args_digest'][:60]}")
    if contract.get("result_digest"):
        parts.append(f"→ {contract['result_digest'][:80]}")
    if contract.get("idempotency_key"):
        parts.append(f"key={contract['idempotency_key'][:16]}")
    return " ".join(parts)
