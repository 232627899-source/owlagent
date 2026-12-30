"""篇19 操作电脑·模型输出解析（指令分发层的"读懂助手要做什么"）。

对应开发文档第五章「模型输出的解析」：助手思考后会吐出一段含"想法"和"动作"的文字，本模块把它**稳健地**
解析成结构化操作指令，再交给 csafety 做统一安全检查。四个要点逐一落地：
 ① 分离想法与动作：想法留痕（供审计），动作用于执行。
 ② 解析动作与参数：认出动作类型（点击 / 打字 / 按键 / 滚动 / 拖拽…）与其参数（点哪、输什么）。
 ③ 坐标归一化：助手给的位置可能是比例（0~1）也可能是像素——**数值偏大按像素、偏小按比例**，自动判别换算
    （开发§五）。多显示器副屏的负坐标按像素理解（绝对值大）。
 ④ 兼容多种写法：JSON（可带 ```json 围栏 / 嵌在散文里 / 单引号 Python 字典）为主；另兼容"动作：click(B1)"
    这类标签式写法；坐标兼容方框（四数）与单点（两数）。

设计要点：模型输出是**不可信、易脏**的，解析器**绝不抛异常**——解析不出就如实返回 ok=False + 原因，绝不编造动作。
纯函数、零外设、零网络、全脱机测。decide() 把"解析 → 安全闸（csafety.precheck_action）"串起来，
正是开发文档 Layer1 指令分发层"接收指令→统一安全检查与审批"的闭环。
"""
from __future__ import annotations

import ast
import json
import re

from . import csafety


# ───────────────────────────── 坐标归一化（开发§五·③） ─────────────────────────────
def _to_floats(seq):
    """把一串值尽量转成 float 列表；任何一个转不动就返回 None（解析失败、绝不瞎填）。"""
    out = []
    for v in seq:
        try:
            out.append(float(v))
        except (TypeError, ValueError):
            return None
    return out


def normalize_point(x, y, screen_w: int, screen_h: int, origin_x: int = 0, origin_y: int = 0):
    """把单点坐标归一化成屏幕像素整数。判别规则（开发§五）：一组坐标里**最大绝对值 ≤ 1 → 视为比例**（×屏幕宽高），
    否则视为像素（直接取整）。副屏负坐标（绝对值大）自然落入像素分支，不误判成比例。
    origin_x/origin_y＝虚拟桌面**原点**（多显示器时截图/比例都相对整块虚拟桌面的左上角量的；副屏在主屏左/上时原点为负）：
    **只有比例分支**要加原点偏移才落到真屏坐标（`原点 + 比例×宽高`）；像素分支给的已是真屏绝对坐标、绝不再加原点（免二次偏移）。
    缺省原点 (0,0)＝单屏 / 副屏在右下（虚拟原点本就为 0）＝与历史逐值一致、零回归。"""
    fx, fy = float(x), float(y)
    if max(abs(fx), abs(fy)) <= 1.0:
        return (int(origin_x) + round(fx * screen_w), int(origin_y) + round(fy * screen_h))
    return (round(fx), round(fy))


def normalize_box(coords, screen_w: int, screen_h: int, origin_x: int = 0, origin_y: int = 0):
    """把方框 [x1,y1,x2,y2] 归一化成像素整数框，并规整成左上→右下顺序（兼容模型把角点写反）。
    同样按"整组最大绝对值 ≤ 1 → 比例"判别。少于 4 个数 / 非数 → 返回 None。
    origin_x/origin_y 语义同 normalize_point：**只在比例分支**加虚拟桌面原点偏移（缺省 0＝单屏零回归）。"""
    f = _to_floats(coords if isinstance(coords, (list, tuple)) else [coords])
    if not f or len(f) < 4:
        return None
    x1, y1, x2, y2 = f[:4]
    if max(abs(v) for v in (x1, y1, x2, y2)) <= 1.0:
        ox, oy = int(origin_x), int(origin_y)
        x1, y1 = ox + x1 * screen_w, oy + y1 * screen_h
        x2, y2 = ox + x2 * screen_w, oy + y2 * screen_h
    xa, xb = sorted((x1, x2))
    ya, yb = sorted((y1, y2))
    return [round(xa), round(ya), round(xb), round(yb)]


def box_center(box):
    """方框中心点（像素整数）——点击一个框时落在它中心。"""
    return (round((box[0] + box[2]) / 2), round((box[1] + box[3]) / 2))


def _norm_point_or_keep(pt, sw, sh, ox=0, oy=0):
    """有屏幕尺寸就把点归一化成像素；没有就保留原始两数（标注未归一化，留给调用方决定）。非法→None。
    ox/oy＝虚拟桌面原点，透传给 normalize_point 的比例分支（缺省 0＝单屏零回归）。"""
    seq = pt if isinstance(pt, (list, tuple)) else [pt]
    f = _to_floats(seq)
    if not f or len(f) < 2:
        return None
    if sw and sh:
        return list(normalize_point(f[0], f[1], sw, sh, ox, oy))
    return [f[0], f[1]]


# ───────────────────────────── JSON / 标签式 提取（开发§五·④ 兼容多写法） ─────────────────────────────
def _strip_fences(text: str) -> str:
    """去掉 ```json … ``` / ``` … ``` 代码围栏，保留里面的内容（模型常把 JSON 包在围栏里）。"""
    return re.sub(r"```[a-zA-Z]*\n?|```", "", text or "")


def _extract_brace_objects(text: str):
    """从一段文字里抠出所有**花括号平衡**的 {...} 片段（按出现顺序）。扫描时尊重字符串引号，
    使字符串值里的 { } 不破坏配平（如打字内容含括号）。供其后 json/ast 解析逐个试。"""
    objs = []
    depth = 0
    start = -1
    in_str = False
    esc = False
    quote = ""
    for i, ch in enumerate(text or ""):
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == quote:
                in_str = False
        else:
            if ch in ("\"", "'"):
                in_str = True
                quote = ch
            elif ch == "{":
                if depth == 0:
                    start = i
                depth += 1
            elif ch == "}":
                if depth > 0:
                    depth -= 1
                    if depth == 0 and start >= 0:
                        objs.append(text[start:i + 1])
                        start = -1
    return objs


def _loads_lenient(candidate: str):
    """先按标准 JSON 解析；不行再用 ast.literal_eval（**安全**、不执行代码）兜底解析 Python 字典字面量
    （单引号 / True/False/None 等）。都失败返回 None。"""
    try:
        v = json.loads(candidate)
        return v if isinstance(v, dict) else None
    except Exception:
        pass
    try:
        v = ast.literal_eval(candidate)
        return v if isinstance(v, dict) else None
    except Exception:
        return None


# 动作字段 / 参数字段的多种别名（兼容不同模型写法）。键统一小写比对。
_ACTION_KEYS = ("action", "act", "type", "op", "operation", "动作", "操作")
_THOUGHT_KEYS = ("thought", "think", "thinking", "reason", "reasoning", "想法", "思考", "分析")
_TARGET_KEYS = ("target", "element", "elem", "id", "label", "目标", "编号")
# 含 message：执行层 cinput.plan_action 发消息认「text / message / content」三种字段（且已有门禁钉死），解析层必须**认全执行层会发的每一种字段**，
# 否则模型把正文放进 message（对 send_message 这个"发消息"动作，message 恰是最自然的字段名）就会被解析层整个丢掉——既让消息发不出去（当场报"没有要发的内容"、
# 明明给了正文却像没给），又让这段正文绕过"打字/发消息内容安全闸"（precheck_action 只查归一到 text 的正文）。归一到 text 后，功能与安全一处补齐（改一处先摸全链·多入口口径一致）。
# 放在 text 之后、content 之前＝与执行层取正文的优先级（text > message > content）一致；同时含 text 与 message 时仍以 text 为准，零回归。
_TEXT_KEYS = ("text", "message", "content", "value", "input", "文本", "内容", "输入")
_KEYS_KEYS = ("keys", "key", "hotkey", "combo", "shortcut", "快捷键", "按键")
_POINT_KEYS = ("point", "pos", "position", "xy", "coordinate", "坐标")
_BOX_KEYS = ("box", "bbox", "rect", "range", "区域", "方框")


def _first(d: dict, keys):
    """取字典里第一个命中别名的值（区分大小写不敏感地匹配键）。无命中返回 None。"""
    low = {str(k).lower(): k for k in d.keys()}
    for k in keys:
        if k in low:
            return d[low[k]]
    return None


def _coerce_action_dict(d: dict, sw, sh, ox=0, oy=0):
    """把一个已解析的动作字典规范成 (action, thought, params)。坐标在有屏幕尺寸时归一化成像素。
    ox/oy＝虚拟桌面原点，透传给各坐标归一化的比例分支（缺省 0＝单屏零回归）。"""
    action = str(_first(d, _ACTION_KEYS) or "").strip().lower()
    thought = str(_first(d, _THOUGHT_KEYS) or "").strip()
    params: dict = {}

    tv = _first(d, _TARGET_KEYS)
    if isinstance(tv, str) and tv.strip():
        params["target"] = tv.strip()
    elif isinstance(tv, (list, tuple)):  # 有的模型把 target 写成坐标
        p = _norm_point_or_keep(tv, sw, sh, ox, oy)
        if p:
            params["point"] = p

    tx = _first(d, _TEXT_KEYS)
    if tx is not None:
        params["text"] = tx if isinstance(tx, str) else str(tx)

    kv = _first(d, _KEYS_KEYS)
    if kv is not None:
        params["keys"] = kv if isinstance(kv, str) else "+".join(str(x) for x in kv)

    pt = _first(d, _POINT_KEYS)
    if pt is None and ("x" in {str(k).lower() for k in d} and "y" in {str(k).lower() for k in d}):
        pt = [_first(d, ("x",)), _first(d, ("y",))]
    if pt is not None:
        p = _norm_point_or_keep(pt, sw, sh, ox, oy)
        if p:
            params["point"] = p

    bx = _first(d, _BOX_KEYS)
    if bx is not None and sw and sh:
        nb = normalize_box(bx, sw, sh, ox, oy)
        if nb:
            params["box"] = nb
            params.setdefault("point", list(box_center(nb)))
    elif bx is not None:
        f = _to_floats(bx if isinstance(bx, (list, tuple)) else [bx])
        if f and len(f) >= 4:
            params["box"] = f[:4]

    fr = _first(d, ("from", "start", "source", "起点"))
    to = _first(d, ("to", "end", "dest", "destination", "终点"))
    if fr is not None:
        p = _norm_point_or_keep(fr, sw, sh, ox, oy)
        if p:
            params["from"] = p
    if to is not None:
        p = _norm_point_or_keep(to, sw, sh, ox, oy)
        if p:
            params["to"] = p

    dirv = _first(d, ("direction", "dir", "方向"))
    if dirv:
        params["direction"] = str(dirv).strip().lower()
    amt = _first(d, ("amount", "distance", "clicks", "幅度", "amount_clicks"))
    if amt is not None:
        try:
            params["amount"] = int(amt)
        except (TypeError, ValueError):
            pass
    btn = _first(d, ("button", "btn", "按钮"))
    if btn:
        params["button"] = str(btn).strip().lower()
    dbl = _first(d, ("double", "dblclick", "双击"))
    if dbl is not None:
        params["double"] = bool(dbl)
    sec = _first(d, ("seconds", "duration", "wait", "秒"))
    if sec is not None:
        try:
            params["seconds"] = float(sec)
        except (TypeError, ValueError):
            pass

    return action, thought, params


# 标签式兜底：「动作：click(B1)」/「Action: type("你好")」/「click(0.5,0.3)」。仅认常见少数形态，JSON 才是主路。
_ACTION_LINE = re.compile(r"(?:动作|操作|action|act)\s*[:：]\s*(.+)", re.I)
_CALL = re.compile(r"^\s*([A-Za-z_一-鿿]+)\s*(?:\((.*)\))?\s*$", re.S)


def _split_args(s: str):
    """按逗号切参数、但尊重引号（"a,b" 里的逗号不切）。返回去引号 / 去空白后的参数列表。"""
    args, cur, in_str, esc, quote = [], [], False, False, ""
    for ch in s or "":
        if in_str:
            if esc:
                cur.append(ch); esc = False
            elif ch == "\\":
                esc = True
            elif ch == quote:
                in_str = False
            else:
                cur.append(ch)
        else:
            if ch in ("\"", "'"):
                in_str = True; quote = ch
            elif ch == ",":
                args.append("".join(cur).strip()); cur = []
            else:
                cur.append(ch)
    if cur or args:
        args.append("".join(cur).strip())
    return [a for a in args if a != ""]


_ELEM_ID = re.compile(r"^(?:B|T|L|C|R|S|M|I|Tab)\d+$", re.I)  # 看屏幕给元素的编号形态（类型字母+序号）


def _parse_tagged(text: str, sw, sh, ox=0, oy=0):
    """标签式兜底解析。找到「动作：<expr>」，把 expr 当 name(args) 解析；按 name 把位置参数映射成参数。
    ox/oy＝虚拟桌面原点，透传给坐标归一化的比例分支（缺省 0＝单屏零回归）。"""
    m = _ACTION_LINE.search(text or "")
    expr = m.group(1).strip() if m else (text or "").strip()
    cm = _CALL.match(expr)
    if not cm:
        return "", {}
    name = cm.group(1).strip().lower()
    args = _split_args(cm.group(2) or "")
    params: dict = {}
    nums = []
    for a in args:
        if _ELEM_ID.match(a):
            params.setdefault("target", a.upper() if a[0].lower() != "t" else a)
        else:
            try:
                nums.append(float(a))
            except ValueError:
                params.setdefault("text", a)  # 第一个非编号非数字的当文本（type 用）
    if name in ("key", "keys", "hotkey", "press", "shortcut") and "text" in params and "keys" not in params:
        params["keys"] = params.pop("text")  # key(ctrl+c)：那串其实是组合键
    if name in ("scroll", "wheel"):
        if args and args[0].lower() in ("up", "down", "left", "right"):
            params["direction"] = args[0].lower()
        if nums:
            params["amount"] = int(nums[0])
    elif len(nums) >= 4:
        nb = normalize_box(nums[:4], sw, sh, ox, oy) if (sw and sh) else nums[:4]
        if nb:
            params["box"] = nb
            if sw and sh:
                params.setdefault("point", list(box_center(nb)))
    elif len(nums) >= 2:
        params["point"] = list(normalize_point(nums[0], nums[1], sw, sh, ox, oy)) if (sw and sh) else nums[:2]
    return name, params


def parse_action(model_text: str, screen_w: int | None = None, screen_h: int | None = None,
                 origin_x: int = 0, origin_y: int = 0) -> dict:
    """把模型输出解析成结构化动作。返回：
      {ok, action, thought, params{...}, raw, error}
    ok=False 时 error 给人话原因、action 为空——**绝不编造动作**。坐标在给了 screen_w/h 时归一化为像素。
    origin_x/origin_y＝虚拟桌面原点（多显示器副屏在左/上时为负），只影响比例坐标的落点；缺省 0＝单屏零回归。"""
    raw = model_text if isinstance(model_text, str) else ""
    if not raw.strip():
        return {"ok": False, "action": "", "thought": "", "params": {}, "raw": raw, "error": "模型没有输出可解析的内容。"}

    thought = ""
    # 主路：JSON / Python 字典——**直接在原文上**抠平衡花括号。_extract_brace_objects 尊重字符串引号，
    #   围栏 ```json``` 落在花括号之外、本就不影响抠取，所以主路**不先去围栏**：去围栏的正则（_strip_fences）
    #   会把打字内容里正当的 ``` 三反引号一并抹掉——比如「把这段代码块发给同事」，`text` 里的 ```python…``` 会被
    #   静默削成没有围栏的残文，悄悄改坏要发出去的消息。结构化工具入口（operate_computer）喂进来的是 json.dumps
    #   出的干净 JSON，更不该被去围栏动到（改一处先摸全链：live operate_computer 的 type / send_message 正走这条主路）。
    for cand in _extract_brace_objects(raw):
        d = _loads_lenient(cand)
        if isinstance(d, dict) and _first(d, _ACTION_KEYS):
            action, thought, params = _coerce_action_dict(d, screen_w, screen_h, origin_x, origin_y)
            if action:
                return {"ok": True, "action": action, "thought": thought,
                        "params": params, "raw": raw, "error": ""}

    # 兜底：标签式——只有这条才需要去围栏（```click(B1)``` 这类裸围栏会顶掉行首匹配）；
    #   走到这里说明主路没抠出带 action 的 JSON，不存在「误删消息正文里的 ```」之虞。
    cleaned = _strip_fences(raw)
    # 先单独捞一次想法（标签式下 JSON 没命中也要留痕）
    tm = re.search(r"(?:想法|思考|分析|thought|thinking)\s*[:：]\s*(.+)", cleaned, re.I)
    if tm:
        thought = tm.group(1).split("\n")[0].strip()
    action, params = _parse_tagged(cleaned, screen_w, screen_h, origin_x, origin_y)
    if action:
        return {"ok": True, "action": action, "thought": thought, "params": params, "raw": raw, "error": ""}

    return {"ok": False, "action": "", "thought": thought, "params": {}, "raw": raw,
            "error": "没能从模型输出里解析出明确的操作动作（建议模型以 JSON 给出 action 与参数）。"}


# ───────────────────────────── 解析 → 安全闸 闭环（开发§一 Layer1） ─────────────────────────────
def decide(model_text: str, screen_w: int | None = None, screen_h: int | None = None,
           window_title: str = "", process_name: str = "",
           origin_x: int = 0, origin_y: int = 0) -> dict:
    """指令分发层一步到位：解析模型输出 → 过 csafety 统一安全闸 → 给出可执行裁决。返回：
      {ok, action, thought, params, verdict{ok,needs_confirm,kind,reason}, error}
    其中 verdict 即 csafety.precheck_action 的结果（stopped / blocked_app / sensitive_text /
    blocked_hotkey / needs_confirm / auto）。解析失败时 ok=False、不进安全闸（没有动作可查）。
    origin_x/origin_y＝虚拟桌面原点，透传给 parse_action 的坐标归一化（缺省 0＝单屏零回归）。"""
    parsed = parse_action(model_text, screen_w, screen_h, origin_x, origin_y)
    if not parsed["ok"]:
        return {"ok": False, "action": "", "thought": parsed.get("thought", ""), "params": {},
                "verdict": {"ok": False, "needs_confirm": False, "kind": "parse_error",
                            "reason": parsed["error"]},
                "error": parsed["error"]}
    sp = dict(parsed["params"])
    if window_title:
        sp["window_title"] = window_title
    if process_name:
        sp["process_name"] = process_name
    verdict = csafety.precheck_action(parsed["action"], sp)
    return {"ok": True, "action": parsed["action"], "thought": parsed["thought"],
            "params": parsed["params"], "verdict": verdict, "error": ""}
