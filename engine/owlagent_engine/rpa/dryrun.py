# -*- coding: utf-8 -*-
"""RPA 干跑（dry run·2026-08-18）：跑一遍流程但绝不真执行任何动作。

与「校验」的区别（UI 话术同一口径）：校验=静态查结构（kind/必填/幂等键是否齐）；
干跑=按执行顺序推演——逐步骤复用 runner 的 ${变量} 替换、循环展开、条件守卫、子流程内联，
把「真跑会走到哪、参数替成什么、哪步会出问题」提前摊开。

铁律：
· 复用 dsl.validate_node 与 runner.substitute/coerce_list 的口径，绝不另写一套；
· 绝不联网、绝不执行任何工具、绝不产生任何外部副作用（连引擎上下文都不装配）；
· 推演不了的就如实说「视真跑结果而定」，绝不编造结论。
"""
import re

from .dsl import (validate_node, DslError, NEEDS_LOCATOR, LOCATOR_LEVELS,
                  LOOP_WHILE_DEFAULT_ITER, LOOP_WHILE_MAX_ITER,
                  LOOP_WHILE_DEFAULT_TIMEOUT_S, LOOP_WHILE_MAX_TIMEOUT_S)
from .runner import substitute, coerce_list, _builtin_vars, BUILTIN_KINDS

_REF_RE = re.compile(r"\$\{(\w+)\}")


def _iter_refs(value):
    """递归列出 value 里所有 ${name} 引用名（str/list/dict 全走）。"""
    if isinstance(value, str):
        return set(m.group(1) for m in _REF_RE.finditer(value))
    if isinstance(value, list):
        out = set()
        for v in value:
            out |= _iter_refs(v)
        return out
    if isinstance(value, dict):
        out = set()
        for v in value.values():
            out |= _iter_refs(v)
        return out
    return set()


def _brief(node, limit=3):
    """参数摘要（干跑报告里「替换后参数长这样」一行）——只挑前几个键，值截 24 字。"""
    params = node.get("params") if isinstance(node.get("params"), dict) else {}
    bits = []
    for k, v in list(params.items())[:limit]:
        bits.append(f"{k}={str(v)[:24]}")
    return "　".join(bits)


def dry_run(flow, variables=None, flow_loader=None, max_steps=1000):
    """按依赖顺序推演一个流程（不执行任何动作）。
    返回 {"flow_name", "steps": [...], "total": N, "issues": M}。
    每步记录：{"index","id","kind","risk","status":"passed"|"problem","notes":[中文]}。"""
    steps_out = []

    ctx = _builtin_vars()
    # 流程声明的变量默认值（与 runner 同一口径：凭据型不落默认·实参优先）
    try:
        _flowvars = flow.get("variables") if isinstance(flow.get("variables"), dict) else {}
        for _dn, _dv in _flowvars.items():
            if (isinstance(_dv, dict) and _dv.get("default") is not None
                    and str(_dv.get("type") or "") != "credential"):
                ctx[str(_dn)] = _dv.get("default")
    except Exception:  # noqa: BLE001
        pass
    if isinstance(variables, dict):
        ctx.update(variables)

    state = {"executed": 0, "skip_next": False, "call_stack": [flow.get("id") or flow.get("name", "")]}

    def _check_one(raw, ctx, path_prefix=""):
        """推演一个节点：结构校验 + 变量替换 + 定位器 + 高危点名。返回记录。"""
        state["executed"] += 1
        notes = []
        problems = []
        nid = str(raw.get("id") or f"s{state['executed']}")
        kind = str(raw.get("kind") or "")

        # ① 结构校验（与保存/导入同一份 dsl.validate_node）
        try:
            validate_node(raw)
        except DslError as e:
            problems.append(str(e))

        # ② 变量替换（runner 同一份 substitute）→ 剩下的 ${} 就是没值的引用
        resolved = substitute(raw, ctx)
        for ref in sorted(_iter_refs(resolved)):
            problems.append(f"变量 ${{{ref}}} 没有值（流程没声明默认值、这次也没传）——真跑会原样带着占位去执行")

        # ③ 定位器解析（需要定位器的 kind：替换后仍须有一级定位·且不能再带没值的 ${}）
        if kind in NEEDS_LOCATOR:
            loc = resolved.get("locator")
            if isinstance(loc, dict) and not any(loc.get(k) for k in LOCATOR_LEVELS):
                problems.append("定位器替换后成了空值（${…} 没解析成真定位）")
            elif isinstance(loc, dict):
                for lk, lv in loc.items():
                    for ref in sorted(_iter_refs(lv)):
                        problems.append(f"定位器 {lk} 里的 ${{{ref}}} 没有值——真跑会拿着占位去定位（点不准）")

        # ④ 高危步骤点名（真跑会卡审批——提前看见）
        risk = str(resolved.get("risk") or "low")
        if risk in ("high", "irreversible"):
            notes.append("高危步骤——真跑到这一步会等人工审批/幂等闸")

        if kind in ("approval.request", "input.request"):
            notes.append("真跑到这一步会暂停，等人确认/输入后继续")
        if kind == "subprocess.call":
            notes.append("子流程：真跑会把目标流程的步骤内联进来执行")

        # ⑤ 动作类节点（非内置原语）：把「真跑会调谁」摊开（只查注册表·绝不调用）
        if kind not in BUILTIN_KINDS and kind == "plugin.call":
            tool = str((resolved.get("params") or {}).get("tool") or "")
            if not tool:
                problems.append("plugin.call 没指明要调哪个能力（params.tool 为空）")
            else:
                try:
                    from .. import tools as _t
                    if tool not in _t.TOOLS:
                        problems.append(f"能力「{tool}」不在引擎工具注册表里（真跑必失败）")
                    else:
                        notes.append(f"真跑会调用能力：{tool}")
                except Exception:  # noqa: BLE001 注册表拿不到就不猜
                    pass
        elif kind not in BUILTIN_KINDS and kind:
            notes.append(f"真跑会执行动作：{kind}（{_brief(resolved) or '无参数'}）")

        rec = {
            "index": state["executed"] - 1,
            "id": nid, "kind": kind or "（缺 kind）", "risk": risk,
            "status": "problem" if problems else "passed",
            "notes": problems + notes,
            "params_brief": _brief(resolved),
        }
        if path_prefix:
            rec["path"] = path_prefix
        return rec

    def _walk(nodes, ctx, base_path=""):
        for i, raw in enumerate(nodes):
            if state["executed"] >= max_steps:
                steps_out.append({"index": state["executed"], "id": "?", "kind": "(截断)",
                                  "risk": "low", "status": "problem",
                                  "notes": [f"推演超过最大步数 {max_steps}（防无限循环）"], "params_brief": ""})
                return
            kind = str(raw.get("kind") or "")
            here = f"{base_path}{i + 1}" if not base_path else f"{base_path}.{i + 1}"

            if state["skip_next"]:
                # 条件守卫未满足 → 下一步跳过（留痕·与真跑同语义）
                state["skip_next"] = False
                steps_out.append({"index": state["executed"], "id": str(raw.get("id") or ""), "kind": kind,
                                  "risk": str(raw.get("risk") or "low"), "status": "passed",
                                  "notes": ["条件守卫推演为不满足——这一步真跑会被跳过（不执行）"], "params_brief": ""})
                state["executed"] += 1
                continue
            if raw.get("disabled"):
                steps_out.append({"index": state["executed"], "id": str(raw.get("id") or ""), "kind": kind,
                                  "risk": str(raw.get("risk") or "low"), "status": "passed",
                                  "notes": ["已禁用——真跑会跳过这一步（留痕不执行）"], "params_brief": ""})
                state["executed"] += 1
                continue

            # 条件守卫：给了 actual 就按字面推演；依赖上一步回执就如实「视真跑结果而定」
            if kind == "condition.if":
                rec = _check_one(raw, ctx)
                p = substitute(raw.get("params") or {}, ctx)
                actual = p.get("actual")
                if actual not in (None, ""):
                    a = str(actual); check = str(p.get("check") or "contains"); v = str(p.get("value") or "")
                    if check == "contains":
                        okc = v in a
                    elif check == "not_contains":
                        okc = v not in a
                    elif check == "equals":
                        okc = a.strip() == v.strip()
                    elif check == "not_empty":
                        okc = bool(a.strip())
                    else:
                        okc = None
                    if okc is None:
                        rec["notes"].append(f"未知判定方式「{check}」——真跑会按不成立处理（下一步跳过）")
                        state["skip_next"] = True
                    else:
                        state["skip_next"] = not okc
                        rec["notes"].append(f"按传入的实际值推演：条件{'满足，下一步会执行' if okc else '不满足，下一步会跳过'}")
                else:
                    rec["notes"].append("条件依赖上一步真跑回执——干跑判不了，先按「会执行」推演")
                steps_out.append(rec)
                continue

            # 循环展开（与真跑同一份 coerce_list；空列表→子步骤全跳过）
            if kind == "loop.forEach":
                rec = _check_one(raw, ctx)
                params = substitute(raw.get("params") or {}, ctx)
                items = coerce_list(params.get("list", []))
                var = str(params.get("var") or "item")
                body = nodes[i + 1:]
                if not items:
                    rec["notes"].append("循环列表为空（或没解析出值）——其后的子步骤真跑会全部跳过")
                elif not body:
                    rec["notes"].append(f"循环 {len(items)} 项，但后面没有子步骤可展开")
                else:
                    rec["notes"].append(f"循环 {len(items)} 项 × 后面 {len(body)} 个子步骤 = 真跑会逐项展开 {len(items) * len(body)} 步")
                steps_out.append(rec)
                if items and body:
                    for item in items:
                        sub_ctx = dict(ctx)
                        sub_ctx[var] = item
                        _walk(body, sub_ctx, f"{here}环")
                return  # 循环吞掉其后所有同级步骤（与真跑同语义）

            # 条件循环（2026-08-20·loop.while 真实现后同步）：真跑是「条件成立期间反复执行其后步骤」——
            # 条件依赖真跑回执干跑判不了轮数，如实摊开上限与循环体，绝不编造轮数。
            if kind == "loop.while":
                rec = _check_one(raw, ctx)
                params = substitute(raw.get("params") or {}, ctx)
                body = nodes[i + 1:]
                try:
                    max_iter = max(1, min(int(float(params.get("max_iterations", LOOP_WHILE_DEFAULT_ITER))),
                                          LOOP_WHILE_MAX_ITER))
                except (TypeError, ValueError):
                    max_iter = LOOP_WHILE_DEFAULT_ITER
                try:
                    wtimeout = max(1.0, min(float(params.get("timeout_seconds", LOOP_WHILE_DEFAULT_TIMEOUT_S)),
                                            LOOP_WHILE_MAX_TIMEOUT_S))
                except (TypeError, ValueError):
                    wtimeout = LOOP_WHILE_DEFAULT_TIMEOUT_S
                if not body:
                    rec["notes"].append("循环（按条件）后面没有子步骤——真跑不会进入循环")
                else:
                    rec["notes"].append(
                        f"真跑时条件成立期间反复执行其后 {len(body)} 个子步骤，"
                        f"每轮按最新回执重判；最多 {max_iter} 轮 / {wtimeout:g} 秒强制停（防失控死循环），"
                        f"具体轮数视真跑结果而定")
                    _walk(body, dict(ctx), f"{here}循.")
                steps_out.append(rec)
                return  # 循环吞掉其后所有同级步骤（与真跑同语义）

            # 子流程内联推演（真跑同口径：按 id/名称找、防循环引用、限 3 层）
            if kind == "subprocess.call":
                rec = _check_one(raw, ctx)
                ref = str((substitute(raw.get("params") or {}, ctx) or {}).get("flow")
                          or (substitute(raw.get("params") or {}, ctx) or {}).get("name") or "").strip()
                if not ref:
                    rec["status"] = "problem"
                    rec["notes"].insert(0, "子流程没指明要调哪个流程（params.flow 填流程名）")
                elif flow_loader is None:
                    rec["notes"].append("当前环境没有流程加载器——子流程内容干跑时摊不开（真跑会内联执行）")
                else:
                    try:
                        sub = flow_loader(ref)
                        _sub_err = ""
                    except Exception as e:  # noqa: BLE001 同名歧义：干跑如实标成问题（真跑到这步同样会失败）
                        sub, _sub_err = None, str(e)[:200]
                    if _sub_err:
                        rec["status"] = "problem"
                        rec["notes"].insert(0, _sub_err + "——真跑到这步必失败")
                    elif not sub:
                        rec["status"] = "problem"
                        rec["notes"].insert(0, f"找不到子流程「{ref}」——真跑到这步必失败")
                    else:
                        skey = sub.get("id") or sub.get("name", "")
                        if skey in state["call_stack"]:
                            rec["status"] = "problem"
                            rec["notes"].insert(0, f"子流程循环引用：{' → '.join(state['call_stack'] + [skey])}")
                        elif len(state["call_stack"]) >= 4:
                            rec["status"] = "problem"
                            rec["notes"].insert(0, "子流程嵌套超过 3 层（真跑会拒绝）")
                        else:
                            rec["notes"].append(f"内联推演子流程「{sub.get('name')}」（{len(sub.get('steps') or [])} 步）")
                            steps_out.append(rec)
                            state["call_stack"].append(skey)
                            _walk(sub.get("steps") or [], dict(ctx), f"{here}子.")
                            state["call_stack"].pop()
                            continue
                steps_out.append(rec)
                continue

            steps_out.append(_check_one(raw, ctx))

    try:
        _walk(flow.get("steps") or [], ctx)
    except Exception as e:  # noqa: BLE001 推演器自身异常如实报，绝不吞
        steps_out.append({"index": len(steps_out), "id": "?", "kind": "(推演中断)", "risk": "low",
                          "status": "problem", "notes": [f"干跑推演中断：{str(e)[:150]}"], "params_brief": ""})

    issues = sum(1 for s in steps_out if s.get("status") == "problem")
    return {
        "flow_name": flow.get("name", ""),
        "steps": steps_out,
        "total": len(steps_out),
        "issues": issues,
    }
