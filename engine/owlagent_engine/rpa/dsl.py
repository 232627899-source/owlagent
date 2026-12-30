# -*- coding: utf-8 -*-
"""RPA 流程 DSL：节点定义·校验·序列化。

每个节点声明公共契约（id/kind/locator/params/risk/idempotency_key/success_check/on_error/evidence）。
校验走严格白名单——kind 不在枚举里、high/irreversible 缺幂等键、缺成功判定等直接拒绝。
"""
import json
import re

# ── 节点类型枚举（严格白名单·谁加新 kind 必须同步映射层）──
NODE_KINDS = frozenset([
    # 浏览器
    "browser.click", "browser.input", "browser.select", "browser.navigate", "browser.scroll",
    # 桌面
    "desktop.click", "desktop.type", "desktop.hotkey",
    # 文件
    "file.read", "file.write", "file.copy", "file.delete",
    # 命令
    "shell.exec",
    # ★ 通用能力节点（用户 2026-08-16「把 OwlAgent 所有能力变成可拖拽子模块」）：
    #   plugin.call＝调任意引擎工具（做文档/出图/出视频/搜索/找线索……全能力网关 run_tool·一个节点通吃全部插件）；
    #   ai.generate＝用对话模型链生成一段文字（AI 也是子模块·输出进 ${last_output} 供后续步骤引用）。
    "plugin.call", "ai.generate",
    # 等待与校验（RPA 内置原语·不映射现有工具）
    "wait.condition", "wait.timeout", "assert.state", "assert.text", "assert.count",
    # 控制流
    "loop.forEach", "loop.while", "condition.if", "subprocess.call",
    # 人工
    "approval.request", "input.request",
    # 容错
    "checkpoint", "compensate",
])

# 等待上限（黑盒报告 P2-01）：模块元数据/校验器/运行时三处共用这一个数（同一逻辑只留一处）。
# 超了不再「校验通过但运行时才静默截断」——写进来就当场说清楚。
WAIT_TIMEOUT_MIN = 0.0
WAIT_TIMEOUT_MAX = 30.0

# loop.while 安全上限（黑盒报告 BUG-15 复证·2026-08-20）：校验器与运行时共用这一份（同一逻辑只留一处）。
# 条件循环绝不裸奔——默认 10 轮 / 60 秒，写死顶 100 轮 / 300 秒；超界脏值校验当场拒，运行时全局
# max_steps 闸再兜一道底。
LOOP_WHILE_DEFAULT_ITER = 10
LOOP_WHILE_MAX_ITER = 100
LOOP_WHILE_DEFAULT_TIMEOUT_S = 60.0
LOOP_WHILE_MAX_TIMEOUT_S = 300.0

# 需要定位器的节点（click/select 等须指明操作对象在哪）
# 2026-08-17 动作链上线后：browser.click/input/select 移出本表——它们的「定位」就是 params 里的可见文字
# （text/option），浏览器工具按文字点/填/选；强制要 locator 会让编排器（只收文字）和 AI 生成的步骤全被误拒。
# 2026-08-18 真机（用户「录制保存失败」）：desktop.type 也移出——**打字本来就打在「当前焦点」上**
# （录键盘输入抓不到焦点元素，转出的 type 步骤天然无定位器；执行器 operate_computer 不带 target 就是
# 往当前焦点打）。强制要 locator 会让**任何简单录制都存不下来**（草稿校验一票否决）。带上定位器的
# type 仍受支持（先点后打）；desktop.click 依旧必须有定位器。
NEEDS_LOCATOR = frozenset([
    "browser.scroll",
    "desktop.click",
])

# 风险级别（high/irreversible 必须有幂等键+审批）
RISK_LEVELS = frozenset(["low", "medium", "high", "irreversible"])

# 失败策略
ON_ERROR = frozenset(["retry", "skip", "abort", "wait_human"])

# 定位器级别（1 最高·7 最后降级）
LOCATOR_LEVELS = ["stable_id", "role_name", "structure", "nearby_text", "image", "relative", "absolute"]


class DslError(Exception):
    """DSL 校验不过——列明哪一步哪个字段什么问题。"""
    pass


def validate_node(node):
    """校验一个 DSL 节点。通过返回 True；不过抛 DslError（含步骤编号与原因）。"""
    if not isinstance(node, dict):
        raise DslError("节点必须是对象")
    if isinstance(node.get("id"), (dict, list)):
        raise DslError("步骤 ID 不能是对象或列表")
    nid = node.get("id") or "?"
    kind = node.get("kind") or ""
    if not isinstance(kind, str) or kind not in NODE_KINDS:
        raise DslError(f"步骤 {nid}: 未知 kind「{kind}」（不在 {len(NODE_KINDS)} 种合法类型里）")
    risk = node.get("risk") or "low"
    if not isinstance(risk, str) or risk not in RISK_LEVELS:
        raise DslError(f"步骤 {nid}: 未知风险级别「{risk}」")
    # ★ 类型闸（2026-08-17 真机：AI 生成步骤把 success_check 写成字符串，过了「非空」闸，
    #   执行时 .get 撞出 'str' object has no attribute 'get'、步骤假失败）——容器字段必须真是对象：
    if "params" in node and not isinstance(node.get("params"), dict):
        raise DslError(f"步骤 {nid}: params 必须是对象（如 {{\"url\": \"…\"}}），不能是字符串/数组")
    if "locator" in node and node.get("locator") is not None and not isinstance(node.get("locator"), dict):
        raise DslError(f"步骤 {nid}: locator 必须是对象（如 {{\"nearby_text\": \"保存\"}}），不能是字符串")
    sc = node.get("success_check")
    if sc is not None and not isinstance(sc, dict):
        raise DslError(f"步骤 {nid}: success_check 必须是对象，不能是字符串——可用 {{\"not_empty\": true}}（有回执就算）"
                       f"/ {{\"contains\": \"要出现的文字\"}} / {{\"equals\": \"…\"}} / {{\"regex\": \"…\"}}")
    # 校验步必须说清核对什么（2026-09-26 自检：期望写在别的键里，空期望在执行时「什么都能通过」、整单假成功）
    if kind in ("assert.text", "assert.state", "assert.count"):
        _ap = node.get("params") if isinstance(node.get("params"), dict) else {}
        if str(_ap.get("expected", "")).strip() == "":
            raise DslError(f"步骤 {nid}: {kind} 必须给 params.expected（要核对的内容）；actual 不写＝核对上一步的回执")
    # 动作链参数闸（文字即定位）：没给文字等于没说要操作什么
    if kind == "browser.click":
        p = node.get("params") or {}
        if not str(p.get("text") or "").strip() and not (isinstance(node.get("locator"), dict) and node["locator"]):
            raise DslError(f"步骤 {nid}: browser.click 必须给 params.text（要点元素上的可见文字，如「下一页」）")
    if kind == "browser.input":
        p = node.get("params") or {}
        if not str(p.get("text") or "").strip():
            raise DslError(f"步骤 {nid}: browser.input 必须给 params.text（要填进框里的内容）")
    if kind == "browser.select":
        p = node.get("params") or {}
        if not str(p.get("option") or "").strip():
            raise DslError(f"步骤 {nid}: browser.select 必须给 params.option（要选的选项文字）")
    # wait.timeout 范围校验（P2-01）：非数字/负数/NaN/Inf/超上限一律中文报错，不再运行时静默截断
    if kind == "wait.timeout":
        v = (node.get("params") or {}).get("seconds", 1)
        try:
            fv = float(v)
        except (TypeError, ValueError, OverflowError):
            raise DslError(f"步骤 {nid}: 等待秒数必须是数字（收到 {str(v)[:20]!r}）")
        import math as _math
        if not _math.isfinite(fv):
            raise DslError(f"步骤 {nid}: 等待秒数必须是有穷数字")
        if fv < WAIT_TIMEOUT_MIN or fv > WAIT_TIMEOUT_MAX:
            raise DslError(f"步骤 {nid}: 等待秒数超出范围（{WAIT_TIMEOUT_MIN:g}~{WAIT_TIMEOUT_MAX:g} 秒，收到 {fv:g}）——要更久请用「等待条件」或拆多步")
    # loop.while 护栏参数校验（BUG-15）：给了就必须是有穷正数、不超写死上限——脏值当场拒，
    # 不等到运行时静默截断（与 wait.timeout 同一口径）。
    if kind == "loop.while":
        p = node.get("params") or {}
        import math as _math
        for field, hi, label in (("max_iterations", LOOP_WHILE_MAX_ITER, "循环上限轮数"),
                                 ("timeout_seconds", LOOP_WHILE_MAX_TIMEOUT_S, "循环超时秒数")):
            if field not in p:
                continue
            try:
                fv = float(p.get(field))
            except (TypeError, ValueError, OverflowError):
                raise DslError(f"步骤 {nid}: {label}必须是数字（收到 {str(p.get(field))[:20]!r}）")
            if not _math.isfinite(fv) or fv < 1 or fv > hi:
                raise DslError(f"步骤 {nid}: {label}超出范围（1~{hi:g}，收到 {fv:g}）——防失控死循环的护栏不许拆")
    # 需定位器的节点必须有 locator
    if kind in NEEDS_LOCATOR:
        loc = node.get("locator")
        if not isinstance(loc, dict) or not loc:
            raise DslError(f"步骤 {nid}: kind「{kind}」必须提供 locator（定位器）")
        # 定位器至少有一个级别
        has_any = any(loc.get(k) for k in LOCATOR_LEVELS)
        if not has_any:
            raise DslError(f"步骤 {nid}: locator 至少要有一级定位（如 stable_id 或 role_name）")
    # 高风险必须有幂等键
    if risk in ("high", "irreversible") and not node.get("idempotency_key"):
        raise DslError(f"步骤 {nid}: 风险「{risk}」必须提供 idempotency_key（业务幂等键——防重复提交）")
    # ★ 通用能力节点专属校验
    if kind == "plugin.call":
        params = node.get("params") or {}
        tool = str(params.get("tool") or "").strip()
        if not tool:
            raise DslError(f"步骤 {nid}: plugin.call 必须提供 params.tool（要调用的能力名，在模块库里选）")
        if not isinstance(params.get("args"), dict):
            raise DslError(f"步骤 {nid}: plugin.call 的 params.args 必须是对象（没有参数就留空对象 {{}}）")
    if kind == "ai.generate":
        params = node.get("params") or {}
        if not str(params.get("prompt") or "").strip():
            raise DslError(f"步骤 {nid}: ai.generate 必须提供 params.prompt（要 AI 做什么的指令·支持 ${{}} 引用上一步）")
    # 必须有成功判定
    if not node.get("success_check"):
        raise DslError(f"步骤 {nid}: 必须提供 success_check（可观测成功条件——点击完成不算成功，要看到业务结果）")
    # 失败策略
    on_err = node.get("on_error") or "retry"
    if not isinstance(on_err, str) or on_err not in ON_ERROR:
        raise DslError(f"步骤 {nid}: 未知失败策略「{on_err}」")
    return True


def normalize_plugin_call_steps(steps):
    """「调用能力」那一步认得出 AI 的常见写法（2026-09-26·会话日志里真被拦过）：参数写在 args 外面（{tool, action}）、
    能力名写成 plugin、args 给成 JSON 字符串、干脆没写 args——都收成 {tool, args:{…}}（args 里已有的键优先）。
    执行那边本来就把「没写 args」当空参数、也不看 tool/args 以外的键，这里只是让草稿校验与执行同一口径；
    args 写成数组 / 数字这类说不通的形态原样留着，由校验如实拦。纯函数、不改入参。"""
    out = []
    for s in steps if isinstance(steps, list) else []:
        if not (isinstance(s, dict) and s.get("kind") == "plugin.call" and isinstance(s.get("params"), dict)):
            out.append(s)
            continue
        p = dict(s["params"])
        if not str(p.get("tool") or "").strip() and isinstance(p.get("plugin"), str) and p["plugin"].strip():
            p["tool"] = p.pop("plugin").strip()
        a = p.get("args")
        if isinstance(a, str):
            try:
                parsed = json.loads(a) if a.strip() else {}
            except ValueError:
                parsed = None
            if isinstance(parsed, dict):
                a = parsed
        if a is None or isinstance(a, dict):
            stray = {k: v for k, v in p.items() if k not in ("tool", "args")}
            p = {"tool": p.get("tool"), "args": {**stray, **(a or {})}}
        else:
            p["args"] = a
        out.append({**s, "params": p})
    return out


_ASSERT_EXPECTED_ALIASES = ("text", "contains", "value", "expect", "expected_text")


def normalize_steps(steps):
    """AI 生成草稿时的常见写法一处认齐（纯函数、不改入参）：「调用能力」那步的参数收进 args（见 normalize_plugin_call_steps）；
    校验步把期望写成 text / contains / value 这类键（2026-09-26 自检：写成 text，期望落空、执行时判了成功）→ 挪进 expected。
    只在 expected 没给时才挪；说不通的写法原样留着，由校验如实拦。"""
    out = []
    for s in normalize_plugin_call_steps(steps):
        if isinstance(s, dict) and str(s.get("kind") or "").startswith("assert.") and isinstance(s.get("params"), dict):
            p = dict(s["params"])
            if str(p.get("expected", "")).strip() == "":
                for k in _ASSERT_EXPECTED_ALIASES:
                    v = p.get(k)
                    if isinstance(v, (str, int, float)) and str(v).strip():
                        p.pop(k)
                        p["expected"] = v
                        break
            s = {**s, "params": p}
        out.append(s)
    return out


def validate_flow(flow):
    """校验一个完整流程。通过返回 True；不过抛 DslError。"""
    if not isinstance(flow, dict):
        raise DslError("流程必须是对象")
    name = flow.get("name") or ""
    if not isinstance(name, str) or not name.strip():
        raise DslError("流程必须提供 name（名称）")
    steps = flow.get("steps")
    if not isinstance(steps, list) or not steps:
        raise DslError("流程必须提供 steps（步骤列表，至少一步）")
    seen_ids = set()
    for i, node in enumerate(steps):
        try:
            validate_node(node)
        except DslError as e:
            raise DslError(f"[第 {i+1} 步] {e}") from e
        nid = node.get("id")
        if nid in seen_ids:
            raise DslError(f"步骤 ID「{nid}」重复（每步必须全局唯一）")
        seen_ids.add(nid)
    # 至少有一个 irreversible 步骤的流程须整体标记风险
    has_irreversible = any((s.get("risk") == "irreversible") for s in steps)
    if has_irreversible and flow.get("risk_level") != "irreversible":
        raise DslError("流程含 irreversible 步骤但整体未标记 risk_level=irreversible")
    return True


def flow_to_json(flow):
    """序列化（校验后调用——绝不序列化未校验的流程）。"""
    validate_flow(flow)
    return json.dumps(flow, ensure_ascii=False, indent=1)


def flow_from_json(text):
    """反序列化＋校验（从盘读出后必须走这条·杜绝脏数据入库）。"""
    flow = json.loads(text)
    validate_flow(flow)
    return flow


def summarize_flow(flow):
    """流程摘要（列表页展示用·去敏·只给名称/步数/风险/状态）。"""
    steps = flow.get("steps") or []
    risks = [s.get("risk", "low") for s in steps]
    return {
        "name": flow.get("name", ""),
        "step_count": len(steps),
        "risk_level": flow.get("risk_level", "low"),
        "has_high": "high" in risks or "irreversible" in risks,
        "kinds": sorted(set(s.get("kind", "") for s in steps)),
    }
