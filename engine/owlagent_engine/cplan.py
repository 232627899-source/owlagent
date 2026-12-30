"""篇19 操作电脑·执行前总装（cplan）——把前面几层「解析→安全闸→按落点定位复查→步骤翻译」
合成**一份可逐条确认、可审计留痕的执行计划**。仍然只产计划、绝不发出任何按键鼠标。

对应开发文档「指令分发层」的收口：单独的几块（csafety 安全核心 / cparse 读懂动作 / ctarget 按落点定位 /
cinput 翻译成底层步骤）此前各自测透，但还差**把它们串成一份给"确认卡 + 审计留痕 + 执行层"共用的总装结果**。
本模块就做这件事，而且补上两处只有"合在一起"才补得上的护栏：

 ① 按落点复查敏感应用（把 ctarget 接进闭环）：cparse.decide 只能按调用方给的"前台窗口名 / 进程名"判敏感应用；
    但点击真正落在哪个窗口，要有窗口列表 + 坐标才知道。本层在动作带坐标且给了窗口列表时，用 ctarget 算出
    **鼠标实际会点到的最前窗口**，再就地复查一次敏感应用——**只会加拦、绝不解拦**（fail-safe：定位发现点到银行窗口就拦下，
    即便前台名没暴露；定位没发现问题也绝不推翻安全闸已下的拦截）。
 ② 合成"这一步到底会做什么"的人话 + 审计留痕：把 cinput 翻好的底层步骤 describe 成中文给确认卡；
    把"想法 / 动作 / 落点窗口 / 裁决 / （打字时）脱敏后的内容"装成一条审计记录。打字内容里的高置信度机密
    （各类密钥 / 过 Luhn 的卡号）在写进留痕前**就地抹成 \\*\\*\\***——复用 csafety 已验透的同一套形状，绝不两处各写各漏。

诚实边界（绝不夸大）：①本层**不发出**任何动作，只产计划；真正动鼠标键盘的执行层依赖具体系统、另轮谨慎单验。
②按落点复查需要调用方把**窗口列表**传进来（来自 cscreen.list_windows）；没传就只能退回按前台窗口名判，本层不假装能凭空知道落点。
③审计记录不带时间戳——本层是纯函数、可重复跑、好测；时间戳由真正落盘的执行层在写入时盖，职责分明。
"""
from __future__ import annotations

import re

from . import cinput, cparse, csafety, ctarget


# ───────────────────────────── 审计留痕脱敏（复用安全闸同一套机密形状） ─────────────────────────────
_TYPE_ACTIONS = csafety.TYPE_ACTIONS  # 单一真源（engineerin-08·2026-09-12）：别名表只留 csafety 一处


def _redact_for_audit(text) -> str:
    """把要写进审计留痕的打字内容里**高置信度机密**抹成 ***：各类密钥 / 令牌（csafety._SECRET_SHAPES）、
    以及过 Luhn + 主流卡前缀的银行卡号（csafety 的卡号三关）。复用安全闸同一套形状，绝不在两处各写各漏。
    诚实边界：只抹"有明确形状"的机密；裸密码 / 裸验证码形状上与普通文字无异，不在此抹（也无从可靠区分）。"""
    s = text if isinstance(text, str) else ("" if text is None else str(text))
    for rx, _label in csafety._SECRET_SHAPES:
        s = rx.sub("***", s)

    def _card_sub(m):
        digits = re.sub(r"[ -]", "", m.group(0))
        if 13 <= len(digits) <= 19 and csafety._CARD_PREFIX.match(digits) and csafety._luhn_ok(digits):
            return "***"
        return m.group(0)

    return csafety._CARD_CANDIDATE.sub(_card_sub, s)


def _redacted_steps(action, steps, hide_text=False):
    """给确认卡 / 审计用的步骤副本：把打字步骤里的机密抹掉（steps 原件保真不动，执行层仍拿真文字）。
    hide_text＝这一步打的整段就是密码（形状和普通文字无异，按形状抹不掉），一个字都不写出来。"""
    if (action or "").strip().lower() not in _TYPE_ACTIONS:
        return steps
    return [("type_text", "***" if hide_text else _redact_for_audit(s[1])) if s and s[0] == "type_text" else s for s in steps]


# ───────────────────────────── 总装：解析后的一段模型输出 → 一份完整执行计划 ─────────────────────────────
def plan(model_text, screen_w=None, screen_h=None, windows=None,
         window_title: str = "", process_name: str = "", screen_texts=None, target_field=None,
         attended: bool = True, origin_x: int = 0, origin_y: int = 0, hide_text: bool = False) -> dict:
    """执行前总装。把一段模型输出走完整条决策链，合成一份可确认、可审计、可交执行层的计划（仍不发出）。

    入参：model_text 模型那段含想法+动作的输出；screen_w/h 屏幕像素（用于坐标归一化）；
          origin_x/origin_y 虚拟桌面原点（多显示器副屏在主屏左/上时为负，来自 cscreen.virtual_screen_bounds 的前两位）——
                       只影响比例坐标换算成真屏落点，进而让「按落点复查敏感应用」也复查到对的窗口；缺省 (0,0)＝单屏零回归；
          windows 当前窗口列表（来自 cscreen.list_windows，用于按落点复查敏感应用）；
          window_title/process_name 前台窗口名 / 进程名（无坐标时的敏感应用判据）；
          screen_texts 看屏幕识别出的文字（可选，用于注入话术留痕，**只记录不拦截**）；
          target_field 打字落点字段语义（可选 dict：{password:bool, secret_label:bool}，由调用方按落点探到、只两个布尔，
                       用于"要把字打进密码框 / 验证码框就拦下"，篇18 §7.4）；None＝没探到（无坐标 / 系统不暴露 / 非打字）就跳过。
          attended 当前会话是否**有人在场**（缺省 True＝交互会话）：False＝无人值守（如定时任务）→ 凡需用户当场确认的
                       改动动作一律**直接拒绝**（篇18 §7.2「无人在场更严」）；只读动作不受影响。
          hide_text 要打的整段就是用户的密码（流程回放里的凭据步骤）：回执、确认卡、审计里都只写 ***。

    返回 dict：
      ok            —— 解析成功 且 过硬红线（安全闸+落点复查）且 能翻成可执行步骤；False＝不可执行。
      executable    —— ok 且确有可发出的步骤（看屏幕 / 等待这类只读动作 steps 为空但 ok=True、executable=False）。
      needs_confirm —— 过红线后是否仍需用户确认（改动类＝True）。
      action/thought/params —— 解析出的动作、想法、参数。
      verdict       —— 最终裁决（含落点复查后的结果；kind 可能为 stopped/blocked_app/blocked_app_at/sensitive_text/sensitive_field/unattended_blocked/blocked_hotkey/needs_confirm/auto/parse_error）。
      target        —— 落点实际命中的窗口（无坐标 / 无命中 → None）。
      steps         —— cinput 翻好的底层步骤（给执行层）。
      human         —— "这一步会做什么"的人话（给确认卡）。
      audit         —— 审计留痕（已脱敏；不含时间戳，由落盘层盖）。
      error         —— ok=False 时的人话原因。
    全程 try/except 兜底，绝不抛、绝不编造动作。"""
    try:
        d = cparse.decide(model_text, screen_w, screen_h, window_title, process_name, origin_x, origin_y)
        thought = d.get("thought", "")
        if not d.get("ok"):
            verdict = d.get("verdict", {"ok": False, "needs_confirm": False,
                                        "kind": "parse_error", "reason": d.get("error", "")})
            return _result(ok=False, executable=False, needs_confirm=False,
                           action="", thought=thought, params={}, verdict=verdict,
                           target=None, steps=[], human="（无操作）",
                           audit=_audit("", thought, None, "（无操作）", verdict, False, None, screen_texts),
                           error=d.get("error", verdict.get("reason", "")))

        action = d.get("action", "")
        params = dict(d.get("params", {}))
        verdict = dict(d.get("verdict", {}))

        # ① 按落点复查敏感应用——只加拦、绝不解拦（fail-safe）。
        target = None
        loc_blocked = False
        pt = params.get("point")
        if windows and isinstance(pt, (list, tuple)) and len(pt) >= 2:
            res = ctarget.resolve_blocked_app_at(pt[0], pt[1], windows)
            target = res.get("window")
            if res.get("blocked"):
                loc_blocked = True
                if verdict.get("ok"):       # 安全闸原本放行，落点却点到敏感窗口 → 就地拦下
                    verdict = {"ok": False, "needs_confirm": False,
                               "kind": "blocked_app_at", "reason": res.get("reason", "")}

        # ①c 拖拽的 from/to 也各过一遍同一道落点复查（2026-09-12·rpa-browse-12 审查发现）：
        #   drag 的坐标在 from/to 不在 point——只查 point 会把「从普通窗口拖到银行/密码管理器窗口」漏过去。
        #   只加拦、绝不解拦；命中即与 point 命中同判（box 中心早经 cparse 并进 point、已被上面那道盖住）。
        if windows:
            for _k in ("from", "to"):
                _p = params.get(_k)
                if isinstance(_p, (list, tuple)) and len(_p) >= 2:
                    _res = ctarget.resolve_blocked_app_at(_p[0], _p[1], windows)
                    if _res.get("blocked"):
                        loc_blocked = True
                        if not target:
                            target = _res.get("window")
                        if verdict.get("ok"):
                            verdict = {"ok": False, "needs_confirm": False,
                                       "kind": "blocked_app_at", "reason": _res.get("reason", "")}

        # ①b 打字落点字段语义复查——要把字打进「密码框 / 验证码框」就拦下，即便内容形状无异常（篇18 §7.4）。
        #     只加拦、绝不解拦（fail-safe）：target_field 由调用方按落点探到的字段语义（两个布尔）传入；探不到（无坐标 /
        #     系统不暴露 / 非打字动作）就 None、本步跳过，退回内容过滤(check_text_to_type) + 逐次确认兜底。
        #     发消息同样会把正文打出去，一并管住。
        if (action or "").strip().lower() in (_TYPE_ACTIONS | csafety.SEND_MESSAGE_ACTIONS) and isinstance(target_field, dict) and verdict.get("ok"):
            fa, freason = csafety.check_target_field_for_typing(
                bool(target_field.get("password")), bool(target_field.get("secret_label")))
            if not fa:
                loc_blocked = True
                verdict = {"ok": False, "needs_confirm": False, "kind": "sensitive_field", "reason": freason}

        # ② 翻译成底层步骤 + 人话。steps 给执行层（保真、含真要敲的字）；human 给确认卡 / 审计——
        #    打字内容里的机密在这里就抹掉：确认卡与留痕都绝不回显机密原文，真原文只活在 steps，且被拦时绝不发出。
        tr = cinput.plan_action(action, params)
        steps = tr.get("steps", []) or []
        translate_ok = bool(tr.get("ok"))
        human = cinput.describe_plan(_redacted_steps(action, steps, hide_text))

        # 收口裁断：过红线 且 翻得出步骤 才算可执行。
        passed = bool(verdict.get("ok"))
        ok = passed and translate_ok
        if not passed:
            error = verdict.get("reason", "")
        elif not translate_ok:
            error = tr.get("error", "这个动作没能翻译成可执行的步骤。")
        else:
            error = ""
        needs_confirm = bool(verdict.get("needs_confirm")) and ok
        # ③ §7.2「无人在场更严」：一个过了红线、本需用户当场确认的改动动作，在无人会话（attended 非 True）里直接拒——
        #    "需确认"在无人会话永远满足不了，悬着比拒更危险（fail-safe 偏拒不偏放）。只读动作 / 已被拦下的不动；
        #    规则只此一处（csafety.resolve_attendance）。这不是按落点拦，故不动 blocked_by_location——审计只凭 verdict.kind 记。
        if ok and needs_confirm:
            att_ok, att_reason = csafety.resolve_attendance(True, attended)
            if not att_ok:
                verdict = {"ok": False, "needs_confirm": False, "kind": "unattended_blocked", "reason": att_reason}
                ok, needs_confirm, error = False, False, att_reason
        executable = ok and bool(steps)

        audit = _audit(action, thought, dict(params, text="***") if hide_text else params, human, verdict, loc_blocked, target, screen_texts)
        return _result(ok=ok, executable=executable, needs_confirm=needs_confirm,
                       action=action, thought=thought, params=params, verdict=verdict,
                       target=target, steps=steps, human=human, audit=audit, error=error)
    except Exception as e:                       # 兜底：任何意外都不抛、不编造
        verdict = {"ok": False, "needs_confirm": False, "kind": "error", "reason": "总装计划时出错：%s" % e}
        return _result(ok=False, executable=False, needs_confirm=False, action="", thought="",
                       params={}, verdict=verdict, target=None, steps=[], human="（无操作）",
                       audit=_audit("", "", None, "（无操作）", verdict, False, None, None),
                       error=verdict["reason"])


def _audit(action, thought, params, human, verdict, loc_blocked, target, screen_texts) -> dict:
    """装一条审计留痕（已脱敏、无时间戳）。打字内容抹机密；给了屏幕文字则附注入话术命中（只记不拦）。"""
    rec = {
        "action": action or "",
        "thought": thought or "",
        "target_window": (target or {}).get("title", "") if target else "",
        "human": human or "",
        "verdict": (verdict or {}).get("kind", ""),
        "verdict_reason": (verdict or {}).get("reason", ""),
        "blocked_by_location": bool(loc_blocked),
    }
    if (action or "").strip().lower() in _TYPE_ACTIONS:
        rec["typed"] = _redact_for_audit((params or {}).get("text", ""))
    if screen_texts is not None:
        hits = csafety.scan_for_injection(screen_texts)
        if hits:
            rec["injection"] = hits
    return rec


def _result(**kw) -> dict:
    """统一返回壳（固定字段顺序、缺省补齐），让调用方与测试都拿到稳定形状。"""
    return {
        "ok": kw.get("ok", False),
        "executable": kw.get("executable", False),
        "needs_confirm": kw.get("needs_confirm", False),
        "action": kw.get("action", ""),
        "thought": kw.get("thought", ""),
        "params": kw.get("params", {}) or {},
        "verdict": kw.get("verdict", {}) or {},
        "target": kw.get("target", None),
        "steps": kw.get("steps", []) or [],
        "human": kw.get("human", "（无操作）"),
        "audit": kw.get("audit", {}) or {},
        "error": kw.get("error", ""),
    }
