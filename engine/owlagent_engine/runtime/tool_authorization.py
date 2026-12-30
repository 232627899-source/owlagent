# -*- coding: utf-8 -*-
"""RWR-S02 · 工具授权票据（一次性·绑定主体/Run/工具/资源范围/有效期）。

铁律（文档卡）：
 · 高风险工具调用必须先拿到**绑定当前 Run、当前工具、资源范围不扩大、未过期、未消费**的一次性票据，
   六类越权/重放（缺票据/过期/Call 即工具不匹配/范围扩大/重复消费/Run 已取消）一律**在调用前拒绝**——
   工具实现绝不执行；
 · 票据**值**绝不进日志（后端只存摘要；本模块审计只记 ticket_id 摘要与决定，不记票据值）；
 · 低风险只读调用也产生**策略决定**（auto-authorized），按配置自动授权——但决定本身留痕；
 · 合法票据只能成功消费一次（重放即拒）。

传输合同：后端在 payload.toolAuth = {"run_id": "<jobId>", "tickets": [{id, digest, tool, scope, expires_at}]}
随引擎 spawn 下发；引擎侧只保存**摘要**比对（票据明文不过引擎、更不落日志）。取消 Run 时后端使未消费
票据失效（引擎进程本就被杀；后端侧 invalidate_run 兜底防「确认后取消又冒用」）。
"""
import hashlib
import time

# 高风险工具（须票据；与引擎 cconfirm 确认闸的"改动类"口径同族——这里按「外部副作用」判定）
HIGH_RISK_TOOLS = {
    "run_command",       # 跑命令（外部副作用）
    "write_file",        # 写/改本机文件
    "edit_file",
    "copy_file",
    "delete_file",       # 删本机文件
    "edit_document",     # 改二进制文档
    "operate_computer",  # 操作电脑（真按键盘鼠标）
    "browser",           # 操作浏览器（下单/提交类动作）
    "harvest",           # 浏览器采集（外部可见行为）
    "send_file",         # 对外发文件（外部通道投递时）
}

_state = {"run_id": None, "tickets": {}, "auto_low_risk": True, "audit": [], "enforce": False}


def enforce_enabled():
    """本轮是否对高风险工具**强制**要票（payload.toolAuth.enforce）。未开时高风险照旧走 cconfirm
    确认闸（既有产品语义零回归）；票据在场则仍被 authorize 消费（调用链可串联）。"""
    return bool(_state.get("enforce"))


def scope_of(name, arguments):
    """按工具取「本次请求的资源范围」——run_command=命令原文；文件类=目标路径；操作电脑=动作指纹。"""
    try:
        a = arguments if isinstance(arguments, dict) else {}
    except Exception:  # noqa: BLE001
        return None
    if name == "run_command":
        return str(a.get("command") or "") or None
    if name in ("write_file", "edit_file", "copy_file", "delete_file", "edit_document"):
        p = a.get("path") or a.get("dst") or a.get("dest") or a.get("source_path") or a.get("target")
        return str(p) if p else None
    if name == "operate_computer":
        return str(a.get("action") or "") or None
    return None


def digest_of(value):
    """票据摘要（sha256 前 32 位十六进制）——引擎侧只存/只比摘要，票据明文绝不留存。"""
    return hashlib.sha256(str(value or "").encode("utf-8")).hexdigest()[:32]


def _norm_ts(v):
    """过期时间统一成秒（黑盒报告 BUG-02：后端 Date.now() 毫秒签发、引擎 time.time() 秒比较——
    不归一则过期票永远「没过期」照样放行。>1e11 必是毫秒）。"""
    x = float(v or 0)
    return x / 1000.0 if x > 1e11 else x


def set_auth(run_id, tickets=None, auto_low_risk=True, enforce=False):
    """cli 注入：本 Run 的 id + 预授票据（每张 {id, digest, tool, scope, expires_at}）+ 是否强制要票。新一轮覆盖旧态。"""
    _state["run_id"] = run_id
    _state["tickets"] = {}
    for t in (tickets or []):
        if isinstance(t, dict) and t.get("digest"):
            _state["tickets"][str(t.get("id") or t["digest"])] = {
                "digest": str(t["digest"]),
                "tool": str(t.get("tool") or ""),
                "scope": t.get("scope"),
                "expires_at": _norm_ts(t.get("expires_at")),
                "consumed": False,
                "run_id": str(t.get("run_id") or run_id or ""),
            }
    _state["auto_low_risk"] = bool(auto_low_risk)
    _state["audit"] = []
    _state["enforce"] = bool(enforce)


def invalidate_run(run_id):
    """后端取消 Run 时使该 Run 未消费票据全部失效（防「取消后又拿旧票冒用」）。"""
    n = 0
    for t in _state["tickets"].values():
        if t["run_id"] == run_id and not t["consumed"]:
            t["revoked"] = True
            n += 1
    return n


def _scope_ok(ticket_scope, requested_scope):
    """范围不扩大：票面范围必须**包含**本次请求的范围（None=不限；字符串=前缀包含；list=成员包含）。"""
    if ticket_scope is None:
        return True
    if requested_scope is None:
        return False  # 票面有限制而本次请求无范围 → 视为扩大，拒
    ts = str(ticket_scope)
    rs = str(requested_scope)
    if isinstance(ticket_scope, list):
        return rs in [str(x) for x in ticket_scope]
    # 精确相等、或「目录级范围」的严格子路径（票面以 / 或 \ 结尾才允许前缀子项）。
    # ★ 黑盒报告 BUG-02：原先末尾还有一个裸 startswith——确认过「dir」就能把「dir && del …」放进来，已删。
    return rs == ts or rs.startswith(ts.rstrip("/") + "/") or rs.startswith(ts.rstrip("\\") + "\\")


def _evaluate(tool, requested_scope=None, mutate=True):
    """评估主体：authorize（mutate=True·消费+记正式审计）与 peek（mutate=False·旁路只读）共用同一逻辑（DRY·绝不两套判定漂移）。"""
    tool = str(tool or "")
    # ①低风险只读：策略自动授权（决定留痕——「自动放行」也是决定）
    if tool not in HIGH_RISK_TOOLS:
        if _state["auto_low_risk"]:
            if mutate:
                _state["audit"].append({"tool": tool, "decision": "auto-authorized", "basis": "low-risk-policy"})
            return True, "", {"decision": "auto-authorized"}
        if mutate:
            _state["audit"].append({"tool": tool, "decision": "denied", "basis": "no-ticket"})
        return False, "该工具未被授权（本 Run 未启用自动授权）", {"decision": "denied"}
    # ②高风险：必须票据
    now = time.time()
    for tid, t in list(_state["tickets"].items()):
        if t["consumed"] or t.get("revoked"):
            continue
        if t["tool"] and t["tool"] != tool:
            continue  # 工具不匹配（Call 绑定）→ 这张不算数，继续找
        if t["expires_at"] and now > t["expires_at"]:
            if mutate:
                _state["audit"].append({"tool": tool, "decision": "denied", "basis": "expired", "ticket": tid[:8]})
            continue
        if t["run_id"] and _state["run_id"] and t["run_id"] != _state["run_id"]:
            if mutate:
                _state["audit"].append({"tool": tool, "decision": "denied", "basis": "run-mismatch", "ticket": tid[:8]})
            continue
        if not _scope_ok(t["scope"], requested_scope):
            if mutate:
                _state["audit"].append({"tool": tool, "decision": "denied", "basis": "scope-widened", "ticket": tid[:8]})
            continue
        # 一次性消费：先标记再用（同轮重放即拒）；旁路只读（mutate=False）绝不消费、绝不写正式审计
        if mutate:
            t["consumed"] = True
            _state["audit"].append({"tool": tool, "decision": "authorized", "basis": "ticket", "ticket": tid[:8], "scope": requested_scope})
        return True, "", {"decision": "authorized", "ticket": tid[:8]}
    if mutate:
        _state["audit"].append({"tool": tool, "decision": "denied", "basis": "no-ticket"})
    return False, "这个高风险操作没有有效授权（缺票据/已过期/已用过/范围不符/任务已取消）——请先让用户确认后再试。", {"decision": "denied"}


def authorize(tool, requested_scope=None):
    """工具分派前唯一入口：返回 (ok, reason, decision)。
    ok=False 时调用方**绝不执行工具实现**；每条决定进 audit（不含票据值）。"""
    return _evaluate(tool, requested_scope, mutate=True)


def peek(tool, requested_scope=None):
    """旁路只读判定（迁移模式①「旁路观察」用）：与 authorize 同一评估逻辑，但**绝不消费票据、绝不写正式审计**——
    用在「只看看网关会怎么判」的影子通路，绝不影响在产判定。"""
    return _evaluate(tool, requested_scope, mutate=False)


def verify_and_consume(ticket_value, tool, requested_scope=None):
    """按票据明文验签并消费（传输合同入口：后端只下发摘要场景不用这条；留作双端合同测试）。"""
    d = digest_of(ticket_value)
    for tid, t in list(_state["tickets"].items()):
        if t["digest"] == d:
            ok, reason, dec = authorize(tool, requested_scope)
            return ok, reason, dec
    _state["audit"].append({"tool": str(tool), "decision": "denied", "basis": "unknown-ticket"})
    return False, "票据无效", {"decision": "denied"}


def audit_trail():
    """本 Run 的授权决定清单（给门禁/回执用；绝不含票据值）。"""
    return list(_state["audit"])
