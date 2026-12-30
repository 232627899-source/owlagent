# -*- coding: utf-8 -*-
"""
expertthink —— 专家模式·答前思考族（2026-08-25 从 tools.py 等价拆出）：
tool_consult_models（多模型会诊工具入口·入参校验与早退）、触发侦测（_EXPERT_MOA_RE/_EXPERT_DEEP_RE/_detect_expert_triggers）、
问题构造（_expert_msg_text/_expert_latest_user/_expert_build_question）、激活裁决（resolve_expert_active）、
答前思考生成器（run_expert_thinking：会诊/循环深度思考的使用痕迹事件 + 结论回填）、汇总小件（_expert_moa_summary/_expert_deep_summary）。
运行期读写经 `_t.`（from . import tools as _t——与本族外兄弟族同一条）：providers/expert 配置/任务状态/会诊与深度思考引擎件
全部调用期读 tools，tests 的 mock.patch.object(tools, '_moa_consult'/'_deep_think') 照旧穿透；tools.py 原样再导出公开名零改动。
"""
import re

from .agentdraft import msg_text as _msg_text
from .execution_state import process_restart_required
from . import tools as _t


def tool_consult_models(args):
    """多模型会诊（MoA·多轮交叉研讨）：把同一问题并行问给用户配置的多个不同模型，各自独立作答→再互看（匿名）同行观点
    打磨若干轮（rounds，缺省 1）→由汇总模型综合成「共识/分歧/综合建议」并以用户目标为先。
    需要至少 2 个不同模型（在「模型 → 对话」配主模型 + 备用模型即凑齐）；不足 2 个则如实告知、不假装会诊。
    只调模型、无副作用；全部失败如实说，研讨/聚合失败退回上一版原答，绝不编造。
    实际会诊逻辑在 _t._moa_consult（与专家模式共用·DRY）；本函数只做入参校验与早退，汇总固定用主模型。"""
    question = (args.get("question") or args.get("q") or args.get("prompt") or "").strip()
    if not question:
        return "请把要会诊的问题写清楚（question）——我会把它同时问给你配置的几个不同大模型，再综合它们的回答。"
    providers = _t._moa_distinct_providers(_t._CHAT_PROVIDERS)
    if not providers:
        return "现在没有可用的对话模型，没法做多模型会诊。请先在「模型 → 对话」里配置好对话模型。"
    if len(providers) < 2:
        only = (providers[0].get("model") or "该模型")
        return (
            f"多模型会诊需要至少 2 个**不同**的模型，可现在只配了 1 个（{only}）。"
            "请在「模型 → 对话」里再配一个备用模型（不同厂商/型号更好），就能让它们对同一问题交叉作答、再综合了。"
            "这次我先不搞会诊、直接基于现有模型回答你。"
        )
    rounds = _t._moa_clamp_rounds(args.get("rounds"))
    if _t.is_dry_run(args):  # 试运行（2026-09-27）：与真会诊同一处取模型、定轮数，一个模型都不调
        names = [p.get("model") or ("模型%d" % (i + 1)) for i, p in enumerate(providers)]
        # 试运行只转述最近一次列表巡检。列出模型和实际调用可能需要不同的权限。
        #   结论向后端现取（2026-09-27 本机自检 F-03：长任务里带进来的是起跑那一刻的快照，4 家全是「还没巡检过」）
        from .mediatools import _fresh_key_check, _key_check_line, _latest_key_checks

        none_line = "密钥：这次开机后还没巡检过" if _latest_key_checks() is not None else "密钥：这会儿拿不到巡检结论（试运行不联网，要真调才知道）"
        checks = ["- %s：%s" % (n, _key_check_line(p) or none_line) for n, p in zip(names, providers)]
        bad = [n for n, p in zip(names, providers) if (_fresh_key_check(p) or {}).get("keyInvalid")]
        remaining = len(names) - len(bad)
        tail = ""
        if bad:
            tail = "\n「%s」的巡检请求被拒。如果这些模型的实际调用也被拒，最多有%d个模型能参与。" % ("」「".join(bad), remaining)
            if remaining < 2:
                tail += "少于2个模型能回答时会退回普通回答。请先核对模型的访问权限。"
        return ("【试运行·多模型会诊】只核对了，没调用任何模型。\n"
                "会问的模型：%s（%d 个，各自独立作答）；交叉研讨 %d 轮；汇总用「%s」。\n%s%s\n"
                "真做时大约调用 %d 次模型（各答一次、每轮研讨各一次、最后汇总一次），会花掉这些模型的调用额度；去掉 dry_run 再调一次就是真会诊。"
                % ("、".join(names), len(names), rounds, names[0], "\n".join(checks), tail, len(names) * (1 + rounds) + 1))
    return _t._moa_consult(providers, question, rounds)["text"]


# ============== 专家模式：临时口令触发 + 答前思考管线（用户 2026-07-04） ==============
def _expert_msg_text(m):
    """从一条消息里取纯文本（委托 agentdraft.msg_text——同一逻辑只留一处·评审复用项归一）。"""
    return _msg_text(m)


def _expert_latest_user(msgs):
    """取最后一条 role==user 的文本（无 role 视作 user，与本仓约定一致）；没有 → 空串。"""
    for m in reversed(msgs or []):
        if isinstance(m, dict) and (m.get("role") or "user") == "user":
            return _expert_msg_text(m).strip()
    return ""


# 临时启用口令（离线正则）：双开关都关时，用户一句话里出现这些词 → 本轮临时启用（下轮不提即失效）。
_EXPERT_MOA_RE = re.compile(
    r"(多个大模型|多个模型|几个大模型|几个模型|多模型|多家模型|多路模型|会诊|群策群力|集思广益|兼听则明|综合多个模型)"
)
_EXPERT_DEEP_RE = re.compile(
    r"(循环深度思考|深度思考|深入思考|深入分析|反复思考|仔细思考|认真思考|深思熟虑|三思而后|反复推敲|多想几遍)"
)


def _detect_expert_triggers(text):
    """离线正则探测「本轮临时启用」口令：返回 (要不要多模型会诊, 要不要循环深度思考)。
    仅在两个持久开关都关时才用（见 resolve_expert_active）——持久开着就不必再猜口令；也让下一轮不提就自动失效。"""
    t = text or ""
    return bool(_EXPERT_MOA_RE.search(t)), bool(_EXPERT_DEEP_RE.search(t))


def _expert_build_question(msgs):
    """把会话浓缩成喂给会诊/深度思考的「问题」：以最后一条用户消息为主，前面若干轮对话作为背景（各自截断·有界）。
    没有用户消息 → 空串（上层据此不启用专家模式、改普通回答）。"""
    latest = _expert_latest_user(msgs)
    if not latest:
        return ""
    ctx, skipped_latest = [], False
    for m in reversed(msgs or []):
        if not isinstance(m, dict):
            continue
        role = m.get("role") or "user"
        if role not in ("user", "assistant"):
            continue
        if role == "user" and not skipped_latest:
            skipped_latest = True  # 跳过最后这条 user（它就是 latest，不重复计入背景）
            continue
        txt = _expert_msg_text(m).strip()
        if txt:
            ctx.append((role, _t._moa_clip(txt, 600)))
        if len(ctx) >= 4:  # 背景最多取最近 4 条，够定位问题即可，不喂爆上下文
            break
    if not ctx:
        return latest
    ctx.reverse()
    bg = "\n".join(f"{'用户' if r == 'user' else '助手'}：{t}" for r, t in ctx)
    return f"【对话背景（较早在前）】\n{bg}\n\n【当前需要处理的问题】\n{latest}"


def resolve_expert_active(msgs):
    """判定本轮「专家模式」如何生效（每轮都调·零副作用；两者都不启用 → 返回 None → 普通回答、零开销零回归）。
    综合两路来源：
      持久开关＝后端注入的 _t._EXPERT_CFG（moaOn/deepOn，已按 用户/角色 隔离）；
      临时口令＝仅当两个持久开关都关时，看用户这句话里的「用多个大模型 / 深度思考…」（只本轮生效，下轮不提即失效）。
    返回 {moa,deep,providers,synthProvider,temp_moa,temp_deep}：
      providers＝会诊要用的模型（优先后端解析好的 moaProviders，空则退回对话模型回退链·去重）；
      synthProvider＝专家模式指定的「汇总模型」provider（默认自动 → None，会诊时用主模型汇总）。"""
    if _t.is_fast_lane() == "plain":  # 后台纯文字加工（2026-09-18）：系统内部调用，绝不因资料里的字眼拉起多模型会诊 / 深度思考
        return None
    cfg = _t._EXPERT_CFG if isinstance(_t._EXPERT_CFG, dict) else {}
    moa_on, deep_on = bool(cfg.get("moaOn")), bool(cfg.get("deepOn"))
    temp_moa = temp_deep = False
    if not moa_on and not deep_on:
        latest = _expert_latest_user(msgs)
        if latest:
            temp_moa, temp_deep = _detect_expert_triggers(latest)
    moa, deep = moa_on or temp_moa, deep_on or temp_deep
    if not moa and not deep:
        return None
    # 用户在专家面板里**显式勾选**的模型（moaProviders）＝勾几个就用几个、绝不截断（limit=None）；
    # 只有在没显式选、退回对话模型回退链（主+备）时才按 MOA_MAX_MODELS 收口（那是自动兜底、防越取越慢越费额度）。
    explicit = cfg.get("moaProviders")
    picked = (_t._moa_distinct_providers(explicit, limit=None) if explicit
              else _t._moa_distinct_providers(_t._CHAT_PROVIDERS))
    synth = cfg.get("synthProvider")
    synth = synth if (isinstance(synth, dict) and (synth.get("model") or "").strip()) else None
    return {"moa": moa, "deep": deep, "providers": picked, "synthProvider": synth,
            "temp_moa": temp_moa, "temp_deep": temp_deep}


def _expert_moa_summary(result, deep):
    """给「多模型会诊」使用痕迹卡片的一句话摘要（让用户一眼看清用了哪几个模型、谁汇总、是否叠加了深度思考）。"""
    if result.get("empty"):
        return "几个模型都没答上来，已改用普通方式回答"
    labels = result.get("labels_ok") or []
    if result.get("single"):
        who = labels[0] if labels else "某模型"
        return f"只有「{who}」答上来，未能真正会诊"
    s = f"{len(labels)} 个模型会诊完成：{'、'.join(labels)}"
    if deep:
        s += "（各模型均先循环深度思考）"
    synth_label = result.get("synth_label")
    if synth_label:
        s += f"；由「{synth_label}」汇总"
    return s


def _expert_deep_summary(model_name, iters):
    """给「循环深度思考」使用痕迹卡片的一句话摘要。"""
    return f"「{model_name}」循环深度思考 {max(1, iters)} 轮后作答"


def run_expert_thinking(active, user_messages):
    """专家模式·答前思考管线（生成器）：正式作答前先跑「多模型会诊 / 循环深度思考」，
    **yield 出使用痕迹事件**（复用 tool / tool_result 事件类型，前端按名渲染 🩺/🧠 卡片，让用户看得见用没用），
    并以 `return` 交回一段「答前思考结论」给上层注入进 system、供正式作答忠实采纳。
    纯调模型、无副作用；拿不到结论就 return None（上层据此改用普通方式回答，绝不假装用了）。active＝resolve_expert_active 的结果。"""
    moa = bool(active.get("moa"))
    deep = bool(active.get("deep"))
    providers = active.get("providers") or []
    question = _expert_build_question(user_messages)
    if not question:
        return None

    # A) 多模型会诊（可叠加循环深度思考）
    if moa:
        # 显式选中的模型勾几个用几个，绝不在这儿二次截断（providers 已是 resolve_expert_active 尊重全选后的结果）。
        picked = _t._moa_distinct_providers(providers, limit=None)
        if len(picked) >= 2:
            names = "、".join((p.get("model") or "模型") for p in picked)
            yield {"type": "tool", "name": "consult_models",
                   "args": {"question": question, "models": names, "deep": deep,
                            "temporary": bool(active.get("temp_moa"))}}
            # 会诊 + 循环深度思考同时开：深度思考真实发生在会诊的参考阶段（每个模型各自 _t.DEEP_ITERS_IN_MOA 轮），
            # 故在这里**同时**亮出「循环深度思考」痕迹卡片，让两个标识都显示出来（用户 2026-07-04：两个都开了却只显示会诊那个）。
            # 与会诊卡片一样先亮 tool（运行中）、事后再补 tool_result（成/败都补，绝不让它永远转圈）。
            if deep:
                yield {"type": "tool", "name": "deep_think",
                       "args": {"question": question, "in_moa": True, "models": names,
                                "iters": _t.DEEP_ITERS_IN_MOA, "temporary": bool(active.get("temp_deep"))}}
            try:
                result = _t._moa_consult(picked, question, _t.MOA_DEFAULT_ROUNDS,
                                      deep_iters=_t.DEEP_ITERS_IN_MOA if deep else 1,
                                      synth_provider=active.get("synthProvider"))
            except Exception as exc:  # noqa: BLE001 普通会诊失败可降级；致命超时必须退进程
                if process_restart_required(exc):
                    raise
                yield {"type": "tool_result", "name": "consult_models", "summary": "多模型会诊未能完成"}
                if deep:
                    yield {"type": "tool_result", "name": "deep_think", "summary": "循环深度思考未能完成"}
                return None
            yield {"type": "tool_result", "name": "consult_models",
                   "summary": _expert_moa_summary(result, deep)}
            if deep:
                dlabels = result.get("labels_ok") or []
                yield {"type": "tool_result", "name": "deep_think",
                       "summary": (f"{len(dlabels)} 个模型在会诊中各自循环深度思考 {_t.DEEP_ITERS_IN_MOA} 轮后作答"
                                   if dlabels else "几个模型都没答上来，未能完成循环深度思考")}
            concl = (result.get("synth") or result.get("panel") or "").strip()
            return concl or None
        # 选中的模型不足 2 个：如实说明（不假装会诊）；若还要求了深度思考，就往下退给单模型深度思考
        yield {"type": "tool", "name": "consult_models",
               "args": {"question": question, "temporary": bool(active.get("temp_moa"))}}
        yield {"type": "tool_result", "name": "consult_models",
               "summary": "只选了 1 个模型，无法多模型会诊" + ("，改用单模型循环深度思考" if deep else "，本轮按普通方式回答")}
        if not deep:
            return None

    # B) 单模型循环深度思考（MoA 关、或选中模型不足 2 个时）
    if deep:
        picked = _t._moa_distinct_providers(providers, limit=None)  # 只取首个，但不在此二次截断用户的显式选择
        prov = picked[0] if picked else (_t._CHAT_PROVIDERS[0] if _t._CHAT_PROVIDERS else None)
        if not prov:
            return None
        model_name = prov.get("model") or "模型"
        yield {"type": "tool", "name": "deep_think",
               "args": {"question": question, "model": model_name, "max_iters": _t.DEEP_MAX_ITERS,
                        "temporary": bool(active.get("temp_deep"))}}
        # 循环深度思考是单模型逐轮自我打磨（本质串行：第 k 版要看着第 k-1 版改，无法并发），每轮都是一次真实模型调用、可能耗时不短。
        # 若整段只亮一张转圈卡片、状态行一直不动，用户会以为"卡住了"。故先亮一条总览，再借 _t._deep_think 预留的 on_step 钩子
        # 逐轮播报"已完成第 k 版、正在继续推敲"，让进度像会诊那样看得见（用户 2026-07-04：长思考别让人对着转圈干等）。
        _t._task_status(f"循环深度思考：{model_name} 正在深入作答，随后会一轮轮回头自我审视、力求更稳妥（最多 {_t.DEEP_MAX_ITERS} 轮），请稍候…")
        try:
            answer, iters = _t._deep_think(
                prov, question, _t.DEEP_MAX_ITERS,
                on_step=lambda r, cap: _t._task_status(
                    f"循环深度思考：{model_name} 已完成第 {r} 版，正在回头审视、打磨更优解（最多 {cap} 轮）…"),
            )
        except Exception as exc:  # noqa: BLE001 普通深思失败可降级；致命超时必须退进程
            if process_restart_required(exc):
                raise
            answer, iters = "", 0
        if not answer:
            yield {"type": "tool_result", "name": "deep_think", "summary": "循环深度思考未能完成"}
            return None
        yield {"type": "tool_result", "name": "deep_think",
               "summary": _expert_deep_summary(model_name, iters)}
        return answer

    return None

