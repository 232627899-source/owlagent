# -*- coding: utf-8 -*-
"""RPA 动作映射层：把 DSL 节点映射为 OwlAgent 现有工具调用。
每个 RPA 动作不直接执行——通过映射表转换为 run_tool(tool_name, args)，
走 RWR T10 动作网关（先策略检查再分派执行·去敏回执）。

与各类大模型的协作设计（用户 2026-08-16 铁律：插件为模型的能力而设计）：
· 对话模型：用户说「帮我做一个每天自动查库存的流程」→ 对话模型调 rpa_generate_flow 工具
  → 系统生成 DSL 草稿（含步骤、定位器建议、风险标注）→ 用户在设计器确认后发布。
· 视觉模型：录制器截图 → 视觉模型调 rpa_recommend_locator 工具
  → 系统推荐最佳定位器（看截图识别控件语义→推荐 stable_id 或 role_name）。
· 推理模型：流程执行失败 → 推理模型调 rpa_analyze_failure 工具
  → 系统分析失败原因并给修复建议（哪个步骤的定位器过期、建议怎么改）。
"""
import json
import re

from . import hide

# ★X-11（2026-09-12 审查发现）：路径参数里还带没解析的 ${…} 占位 → 真跑会把文件写成名叫「${output_path}」的
#   垃圾件（工作区已实证一个）。文本参数带占位原样放行是既定语义（后续 assert 如实失败、不编造）；
#   但路径不是文本——落盘前如实拦下这步，绝不造垃圾文件。
_PATHISH_KEYS = ("path", "src", "dst", "file", "folder", "dir")
_UNRESOLVED_REF_RE = re.compile(r"\$\{\w+\}")

# ── 映射表：RPA 动作 → 现有工具 ──
# ★ 2026-08-16 真机修复：browser.navigate 原先只传 url 没传 action——浏览器工具默认 action=read，
#   等于**从没打开过网页**、一直读空白页（回执是空读指路）。必须 extra_args 显式 action=open。
# ★ 2026-08-17 浏览器动作链上线（用户立项待办）：click/input/select 不再是「只读拒绝」——映射到
#   浏览器工具的 click/type/choose。**安全不变**（三道全保留）：①授权闸（账号须有 browser 权限，没权限
#   照旧诚实拒+指路）；②后果闸（引擎 _browser_consequence_guard：发布/支付/提交类文字照样拦）；
#   ③模块库默认标高风险、建议流程里在它们前面挂「人工审批」步骤。
TOOL_MAP = {
    # 浏览器（读取族：open / read / scroll / collect + 动作链：click / type / choose）
    # 2026-09-27（本机自检 F-08）：「打开网页并读正文」真兑现——打开后顺带读出页面文字，下一步的 ${last_output} 就是页面正文。
    "browser.navigate": {"tool": "browser", "param_map": {"params.url": "url"}, "extra_args": {"action": "open", "read": True}},
    "browser.scroll":   {"tool": "browser", "param_map": {"params.amount": "dy"}},
    # 点击：文字优先取 params.text，其次定位器 value/nearby_text（录制器落的就是 locator）
    "browser.click":    {"tool": "browser", "param_map": {"locator.value": "text", "locator.nearby_text": "text", "params.text": "text"}, "extra_args": {"action": "click"}},
    # 填输入框：text=要打的内容，into=框标签（可选），enter=打完回车（可选）
    "browser.input":    {"tool": "browser", "param_map": {"params.text": "text", "params.into": "into", "params.enter": "enter", "locator.nearby_text": "into"}, "extra_args": {"action": "type"}},
    # 下拉选择：option=选项文字，into=下拉框标签（可选）
    "browser.select":   {"tool": "browser", "param_map": {"params.option": "option", "params.into": "into", "locator.nearby_text": "into"}, "extra_args": {"action": "choose"}},
    # 桌面（2026-08-19 用户真机「录好点执行·什么都没动」根修：动词必须经 extra_args 塞进
    #   operate_computer 的 action 参数。原先 param_map 里写 "params.action":"click" 只是把录制器
    #   落的 params.action 改名成一个叫 click 的参数——工具要的 action 为空，每步都回帮助文案
    #   「没说要做什么操作」，而且回执非空还被 success_check:not_empty 误判成「成功」，8 步全绿、实际零动作。）
    "desktop.click":    {"tool": "operate_computer", "param_map": {"locator.nearby_text": "target", "params.text": "text"}, "extra_args": {"action": "click"}},
    "desktop.type":     {"tool": "operate_computer", "param_map": {"locator.nearby_text": "target", "params.value": "text"}, "extra_args": {"action": "type"}},
    "desktop.hotkey":   {"tool": "operate_computer", "param_map": {"params.keys": "keys"}, "extra_args": {"action": "key"}},
    # 文件
    "file.read":        {"tool": "read_file",     "param_map": {"params.path": "path"}},
    "file.write":       {"tool": "write_file",    "param_map": {"params.path": "path", "params.content": "content"}},
    "file.copy":        {"tool": "copy_file",     "param_map": {"params.source": "source", "params.dest": "dest"}},
    "file.delete":      {"tool": "delete_file",   "param_map": {"params.path": "path"}},
    # 命令
    "shell.exec":       {"tool": "run_command",   "param_map": {"params.command": "command"}},
}


def _extract_outputs(side):
    """从 run_tool 的 side 里抽产物（文件/图片/视频）——RPA 步骤的「真出活」凭据。
    b64 只在引擎内存流转（随结果给后端落盘），绝不写运行账。"""
    outs = []
    if not isinstance(side, dict):
        return outs
    f = side.get("file")
    if isinstance(f, dict) and f.get("b64"):
        outs.append({"type": "file", "name": str(f.get("name") or "文档"), "mime": f.get("mime"),
                     "ext": f.get("ext") or "bin", "b64": f.get("b64")})
    for f2 in side.get("files") or []:
        if isinstance(f2, dict) and f2.get("b64"):
            outs.append({"type": "file", "name": str(f2.get("name") or "文档"), "mime": f2.get("mime"),
                         "ext": f2.get("ext") or "bin", "b64": f2.get("b64")})
    for im in side.get("images") or []:
        if isinstance(im, dict) and im.get("b64"):
            outs.append({"type": "image", "mime": im.get("mime") or "image/png", "b64": im.get("b64")})
    v = side.get("video")
    if isinstance(v, dict) and v.get("b64"):
        outs.append({"type": "video", "mime": v.get("mime") or "video/mp4", "b64": v.get("b64")})
    return outs


def _ai_generate(prompt, system=""):
    """ai.generate：用注入的对话模型链补全一段文字（cli 的 set_chat_providers 注入·与对话同一口）。
    没注入模型链=如实报错（后端 run 路由已保证与对话同上下文，正常不会走到这）。"""
    from .. import tools as _tools
    providers = getattr(_tools, "_CHAT_PROVIDERS", None)
    if not providers:
        return {"status": "failed",
                "detail": "AI 生成内容需要对话模型链（后端会把当前用户的模型配置随运行下发）；"
                          "当前运行没带模型配置——请到「模型设置」配好默认模型再跑本流程。（该动作未执行）"}
    try:
        from .. import digest as _digest
        text = _digest._summarize(providers, str(system or ""), str(prompt or "")) or ""
    except Exception as e:  # noqa: BLE001 普通模型失败可降级；致命超时不得转成普通步骤失败
        if getattr(e, "process_restart_required", False):
            raise
        return hide.told("failed", lambda show, why=str(e): f"AI 生成失败：{show(why)[:180]}（可按失败策略重试）")
    if not text.strip():
        return {"status": "failed", "detail": "AI 生成返回了空内容（可按失败策略重试）"}
    return {"status": "succeeded", "detail": text}

# RPA 内置原语（不映射现有工具·由 runner.py 自实现）
BUILTIN_KINDS = frozenset([
    "wait.condition", "wait.timeout",
    "assert.state", "assert.text", "assert.count",
    "loop.forEach", "loop.while", "condition.if", "subprocess.call",
    "approval.request", "input.request",
    "checkpoint", "compensate",
])


def resolve_node(node):
    """把一个 DSL 节点解析为 (tool_name, tool_args) 或 (None, None)（内置原语）。
    tool_args 已按映射表从 locator/params 转换为现有工具的参数名。"""
    kind = node.get("kind") or ""
    if kind in BUILTIN_KINDS:
        return None, None  # 内置原语，由 runner 自实现
    if kind == "ai.generate":
        return None, None  # 对话模型链补全——execute_step 里专属分支处理（不走 run_tool）
    if kind == "plugin.call":
        # ★ 通用能力节点：任意引擎工具一个节点通吃（用户 2026-08-16「所有能力变成可拖拽子模块」）。
        # 执行走 run_tool 全能力网关——授权闸/工具开关/票据/媒体配置门与对话完全同一套。
        params = node.get("params") or {}
        return str(params.get("tool") or "").strip(), dict(params.get("args") or {})
    mapping = TOOL_MAP.get(kind)
    if not mapping:
        raise ValueError(f"RPA 动作「{kind}」没有映射到任何现有工具（需要补 TOOL_MAP 或标记为内置）")
    tool_name = mapping["tool"]
    tool_args = {}
    # 存量畸形流程容错（类型闸上线前可能存进字符串 locator/params）——按空对象走，绝不抛天书
    locator = node.get("locator") if isinstance(node.get("locator"), dict) else {}
    params = node.get("params") if isinstance(node.get("params"), dict) else {}
    flat = {"locator": locator, "params": params}
    for src_path, dst_key in mapping.get("param_map", {}).items():
        # src_path 支持点号取嵌套（locator.stable_id / params.value / params.wait）
        parts = src_path.split(".")
        val = flat
        for p in parts:
            if isinstance(val, dict):
                val = val.get(p)
            else:
                val = None
                break
        if val is not None:
            tool_args[dst_key] = val
    # 固定参数（如 browser.navigate 必须显式 action=open——浏览器工具默认 read，不传就等于从没打开过网页）
    tool_args.update(mapping.get("extra_args") or {})
    # browser.scroll：direction(up/down) 折算进 dy 的正负（浏览器工具只认 dy）
    if kind == "browser.scroll":
        if str((params.get("direction") or "down")).strip().lower() in ("up", "上", "向上"):
            try:
                tool_args["dy"] = -abs(int(tool_args.get("dy", 800)))
            except (TypeError, ValueError):
                tool_args["dy"] = -800
    # desktop.click：录制器落的绝对坐标 locator.absolute "x,y"（支持全角逗号）拆成 x/y——
    # operate_computer 的结构化坐标口（2026-08-19 真机：没拆就一直当文字丢给 target，点不出去）。
    # 以前存下来的流程可能只把控件名留在 locator、坐标在 locator_candidates 里，一并认。
    if kind == "desktop.click":
        tool_args["action"] = _CLICK_ACTIONS.get(str(params.get("action") or "").strip().lower(), "click")
        spots = [locator.get("absolute")] + [c.get("value") for c in node.get("locator_candidates") or []
                                             if isinstance(c, dict) and c.get("type") == "absolute"]
        for spot in spots:
            m = _POINT_RE.match(str(spot or "").strip())
            if m:
                tool_args["x"], tool_args["y"] = int(m.group(1)), int(m.group(2))
                break
    return tool_name, tool_args


_POINT_RE = re.compile(r"^(-?\d+)\s*[,，]\s*(-?\d+)$")
# 流程里写的点击方式 → operate_computer 的动作名
_CLICK_ACTIONS = {"dblclick": "double_click", "double_click": "double_click", "doubleclick": "double_click",
                  "right_click": "right_click", "rightclick": "right_click", "middle_click": "middle_click"}


def _find_control(window, name, near=None):
    """在当时那个窗口里按名字找控件，返回它现在的中心点 (x, y)；找不到、有权限问题、或拿不准是哪一个 → None。

    窗口挪过位置、换了分辨率时，控件的名字没变、坐标变了，所以先按名字找。
    只认名字完全一致的；同名的不止一个时取离录制坐标最近的，没有坐标可比就算没找到。"""
    from .. import tools as _tools
    if not name or not getattr(_tools, "_ALLOW_OPERATE_ACT", False):
        return None                      # 没授权操作电脑：连看都不看，交给后面的权限闸去拒
    try:
        from .. import celement, cscreen
        wins = cscreen.list_windows()
        w = next((x for x in wins if window and window == x.get("title")), None) \
            or next((x for x in sorted(wins, key=lambda x: x.get("z", 0)) if not window or window in x.get("title", "")), None)
        if not w:
            return None
        spots = [e["center"] for e in celement.list_elements(w.get("hwnd")).get("elements") or []
                 if e.get("interactive") and (e.get("name") or "").strip() == name.strip()]
    except Exception:  # noqa: BLE001 找控件只是为了点得更准，出任何岔子都退回坐标
        return None
    if len(spots) > 1 and near:
        spots = [min(spots, key=lambda p: (p[0] - near[0]) ** 2 + (p[1] - near[1]) ** 2)]
    return tuple(spots[0]) if len(spots) == 1 else None


# 拒识回执的「去哪开」指路（用户 2026-08-16 真机反馈①：光报「未开启或未授权」不说去哪开，用户没法自救）。
# 与对话负载的授权口径一一对应（chat/routes.ts：browser/terminal/files/operate_computer 权限键）。
_PERM_GUIDE = {
    "browser": "→ 解决办法：到「用户管理」给这个账号授予 browser（操作浏览器）权限，管理员再到「插件」页确认 browser 能力开着，然后重跑本流程。",
    "read_file": "→ 解决办法：到「用户管理」给这个账号授予 files（本机文件）权限后重跑。",
    "write_file": "→ 解决办法：到「用户管理」给这个账号授予 terminal（编程功能）权限后重跑。",
    "copy_file": "→ 解决办法：到「用户管理」给这个账号授予 terminal（编程功能）权限后重跑。",
    "delete_file": "→ 解决办法：到「用户管理」给这个账号授予 terminal（编程功能）权限后重跑。",
    "run_command": "→ 解决办法：到「用户管理」给这个账号授予 terminal（跑命令）权限后重跑。",
    "operate_computer": "→ 解决办法：管理员运行/试跑已默认按 RPA 全权授权；普通账号请到「用户管理」授予 operate_computer（操作电脑）权限后重跑本流程。",
}


def execute_step(node, run_tool_fn=None):
    """执行一个 DSL 步骤：解析映射 → 调用现有工具 → 对照 success_check 判定。
    返回 {"status": "succeeded"|"failed"|"pending_check"|"waiting", "detail": str}。"""
    from .. import tools as _tools
    if run_tool_fn is None:
        run_tool_fn = _tools.run_tool

    try:
        tool_name, tool_args = resolve_node(node)
    except ValueError as e:
        # 映射层如实拒（如浏览器点击/输入——内置浏览器只读）：转 failed（该动作未执行），绝不抛穿、绝不假成功
        return {"status": "failed", "detail": f"{e}"}
    # ★ ai.generate：对话模型链补全（不算「工具」·产出文本进 ${last_output}）——放在 builtin 判定前自处理
    if node.get("kind") == "ai.generate":
        params = node.get("params") or {}
        return _ai_generate(params.get("prompt", ""), params.get("system", ""))
    if tool_name is None:
        # 内置原语——由 runner.py 处理（这里不执行，返回待处理标记）
        return {"status": "builtin", "detail": f"内置原语 {node.get('kind')}（由回放引擎处理）"}

    # ★X-11 占位落盘拦阻：路径类参数还带没解析的 ${…} → 如实判失败、这一步不执行（绝不写出「${output_path}」垃圾件）。
    _bad = next(
        (k for k, v in tool_args.items() if isinstance(v, str) and k.lower() in _PATHISH_KEYS and _UNRESOLVED_REF_RE.search(v)),
        None,
    )
    if _bad:
        return {"status": "failed", "detail": (
            f"路径参数「{_bad}」里的变量占位没有值（{tool_args[_bad]}）——这一步没执行、没落任何文件。"
            "请给这个变量传值再跑（流程编辑里补默认值，或运行时传 variables；干跑预检会提前点名）。"
        )}

    try:
        # 录制回放的窗口归位（2026-08-19 保真度补全）：录时前台是「新建标签页 - Edge」、跑时前台可能是别的——
        # 先试着把当时那个窗口切到前台再动手。切不到不判死（标题会随页面内容变），按当前前台继续并如实注记，
        # 切窗本身的失败也绝不冒充成功。
        notes = []  # 附在回执后面的话：每句给一个 show（见 hide.told）

        def win_note(show):
            return "".join(note(show) for note in notes)

        if str(node.get("kind") or "").startswith("desktop."):
            _w = str((node.get("params") or {}).get("window") or "").strip()
            if _w:
                try:
                    sw_out, sw_side = run_tool_fn("operate_computer", {"action": "switch_window", "window": _w})
                    sw_txt = sw_out if isinstance(sw_out, str) else str((sw_out or {}).get("text", ""))
                    sw_sig = sw_side if isinstance(sw_side, dict) else {}
                    if sw_sig.get("error") or sw_sig.get("refused") or any(k in str(sw_txt) for k in ("没找到", "找不到", "失败", "不存在")):
                        notes.append(lambda show: f"（当时录的窗口「{show(_w)}」没能切到前台，按当前前台窗口继续）")
                    else:
                        notes.append(lambda show: f"（已切到当时录的窗口「{show(_w)}」）")
                except Exception:  # noqa: BLE001 切窗这一步的任何意外都不连累主动作
                    notes.append(lambda show: f"（切窗「{show(_w)}」未确认，按当前前台窗口继续）")
        if node.get("kind") == "desktop.click":
            _name = str(tool_args.get("target") or "").strip()
            _near = (tool_args["x"], tool_args["y"]) if "x" in tool_args else None
            _spot = _find_control(str((node.get("params") or {}).get("window") or "").strip(), _name, _near)
            if _spot:
                tool_args["x"], tool_args["y"] = _spot
                if _spot != _near:
                    notes.append(lambda show: f"（按名字找到「{show(_name)[:30]}」，点在它现在的位置）")
            elif _near is None and getattr(_tools, "_ALLOW_OPERATE_ACT", False):
                # 两样都没有时绝不能「就地点一下」：那会点在鼠标当时停着的地方，还回一个成功。
                # （没授权操作电脑的不在这里拦，照旧交给权限闸去拒，用户才看得到「去哪授权」。）
                return hide.told("failed", lambda show: (
                    (f"没找到名为「{show(_name)[:30]}」的控件，录制时也没有留下坐标" if _name else "这一步没说要点哪里（没有控件名，也没有坐标）")
                    + "，所以没有点击。请重录这一步，或在编排器里给它填上坐标。" + win_note(show))[:240])
        from ..tooling import policy as _cp

        audit_mark = len(_cp.audit_trail())
        out, side = run_tool_fn(tool_name, tool_args)
        fs_checks = [e for e in _cp.audit_trail()[audit_mark:] if e.get("action") in ("fs.read", "fs.write")]
        denied = fs_checks[-1] if fs_checks and fs_checks[-1].get("decision") == "denied" else None
        if denied:
            # 旁路影子判定在前、fsafety 的真实判定在后；只按最后一次实际 read/write 结果收口。
            # 拒绝时丢掉文本/产物，防止拒绝回执再被 not_empty 当成成功或内容外传。
            return {"status": "failed", "refused": True,
                    "detail": "本次任务文件许可拒绝了该操作（%s），未执行。" % str(denied.get("reason") or "denied")}
        detail = out if isinstance(out, str) else str(out.get("text", ""))
        # 权限/执行状态的**结构化信号**（tools.run_tool 拒绝与异常兜底都带标记）：
        # refused=被权限闸拒（未授权/已关闭/票据不符）·error=工具自身抛异常。
        # 这两种**绝不算成功**——拒绝文本也是非空文本，不认信号就会把「未授权被拒」伪装成执行成功。
        sig = side if isinstance(side, dict) else {}
        outputs = _extract_outputs(side)  # 产物（文件/图片/视频）——步骤真出活的凭据
        result = None
        # 缺参数的引导回执（「请提供…」「缺少…」开头）也是失败——非空文本绝不被 not_empty 误判成功
        # （真机坑：file.delete 没填路径 → 工具回「请提供要删除的路径」→ 曾被判成功）。
        _head = str(detail or "").strip()
        if sig.get("confirm"):
            result = {**hide.told("waiting", lambda show: show(detail)[:240] or "等待人工确认，动作尚未执行"),
                      "confirmation": sig["confirm"]}
        elif _head.startswith(("请提供", "请先说", "请先告诉", "缺少", "请补充", "请指明", "没说要做什么操作")):
            result = hide.told("failed", lambda show: show(detail)[:180] + "（参数没填全，该动作未执行）")
        elif _head.startswith(("没点成", "没打进", "没选中")):
            # 动作链的诚实失败回执（2026-08-17 真机：click 文字对不上→工具回「没点成…先用 action=links 看」，
            # 非空文本被 not_empty 误判成功=假成功）。动作没做成就算失败，回执里的自救指路原样带上。
            result = hide.told("failed", lambda show: show(detail)[:240])
        elif sig.get("refused"):
            guide = _PERM_GUIDE.get(tool_name, "")
            result = hide.told("failed", lambda show: show(detail)[:180] + "（该动作未执行）" + (guide if guide else ""))
        elif sig.get("error"):
            result = hide.told("failed", lambda show: show(detail)[:180] + "（该动作未执行）")
        elif _tools._tool_failed_receipt(_head, sig):
            # 与工具连败判定共用硬失败口径：浏览器 HTTP 失败的纯文本也不能被 not_empty 当成成功。
            result = hide.told("failed", lambda show: show(detail)[:240])
        else:
            # 对照 success_check 判定
            check = node.get("success_check") or {}
            if not isinstance(check, dict):
                # 存量畸形流程（类型闸上线前存进去的字符串 success_check）——如实说清怎么修，绝不抛天书
                result = {"status": "failed",
                          "detail": "这一步的成功条件（success_check）写成了文字而不是对象——请在编排器里打开本流程重新保存（会自动带上正确格式）。"}
            elif _match_success(check, detail):
                result = hide.told("succeeded", lambda show: show(detail)[:200])
            else:
                result = hide.told("pending_check", lambda show: show(detail)[:200])
        if outputs and result.get("status") == "succeeded":
            result["outputs"] = outputs
            names = "、".join(o.get("name") or o.get("type") for o in outputs[:3])
            hide.amend(result, lambda text, show: (text[:150] + f"　〔产出：{show(names)}〕").strip())
        if notes:
            hide.amend(result, lambda text, show: text[:180] + win_note(show))
        if result.get("status") in ("succeeded", "pending_check"):
            # 整段回执另放（2026-09-27）：步骤记录照旧只留前 200 字，交给下一步的 ${last_output} / ${page_text} 用整段——
            #   原先下一步也只拿到前 200 字（资料边界那句开头就占掉三十来字），整页正文、整份文件内容根本传不过去。
            result["output"] = str(detail or "")
        return result
    except Exception as e:
        if getattr(e, "process_restart_required", False):
            raise
        return hide.told("failed", lambda show, why=str(e): show(why)[:200])


def _match_success(check, actual_text):
    """对照 success_check 判定是否成功。check 支持 contains/equals/regex/not_empty。"""
    if not check:
        return False
    text = str(actual_text or "")
    if check.get("contains"):
        return str(check["contains"]) in text
    if check.get("equals"):
        return text.strip() == str(check["equals"]).strip()
    if check.get("regex"):
        try:
            import re
            return bool(re.search(str(check["regex"]), text))
        except Exception:
            return False
    if check.get("not_empty"):
        return bool(text.strip())
    return False
