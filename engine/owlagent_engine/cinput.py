"""篇19 操作电脑·把动作翻译成精确的底层步骤（cinput）——"手"的翻译层，纯逻辑、不发出任何按键鼠标。

对应开发文档第六章「执行动作」的前半：把一个已解析、已过安全闸的动作（点这里 / 按 Ctrl+S / 向下滚 / 打字"你好"），
翻译成一串明确、可逐条审阅的底层步骤（移动到某像素 / 按下哪个键码 / 滚多少 / 打哪段字），并把键名映射成系统虚拟键码。

**本模块只"翻译"、绝不"发出去"**——真正调用系统接口去移动鼠标、敲键盘，属"执行层"，依赖具体系统、且必须在
不打扰用户的前提下单独谨慎验证，另立一轮。把"翻译"独立出来的好处：①纯函数、可离线测透，键码 / 顺序错得了当场抓；
②正好成为"确认卡 / 审计留痕"要展示的「这一步到底会做什么」的人话来源；③和安全闸用同一套键名别名（复用 csafety），
不会出现"安全闸按一套名字判、执行层按另一套名字做"的口径不一致。

诚实边界：本层不做安全判断（那是 csafety / cparse.decide 的事，在本层之前完成）；本层也不真按键——它只产出计划。
"""
from __future__ import annotations

from . import csafety, desktop_port


# ───────────────────────────── 键名 → 虚拟键码（与安全闸同一套别名） ─────────────────────────────
# 补充键别名（pgup→pageup、bksp→backspace…）现由安全层统一持有、作**唯一一份**（见 csafety._EXTRA_ALIAS 的说明）：
# 危险快捷键黑名单必须按"执行层真正会按下的键"来归一，两处别名绝不各留一份漂移。这里只**引用同一个对象**——
# _canon_key 与安全闸 _normalize_combo 逐键走完全相同的两级别名归一，口径永远一致。
_EXTRA_ALIAS = csafety._EXTRA_ALIAS

# 规范键名 → Windows 虚拟键码（VK_*）。字母 / 数字单独按 ASCII 处理（VK 即大写 ASCII 码）。
_KEY_VK = {
    "ctrl": 0x11, "shift": 0x10, "alt": 0x12, "win": 0x5B,
    "enter": 0x0D, "esc": 0x1B, "space": 0x20, "tab": 0x09, "backspace": 0x08,
    "del": 0x2E, "insert": 0x2D, "home": 0x24, "end": 0x23,
    "pageup": 0x21, "pagedown": 0x22, "capslock": 0x14,
    "left": 0x25, "up": 0x26, "right": 0x27, "down": 0x28,
}
for _i in range(1, 25):           # F1..F24 = 0x70..0x87
    _KEY_VK["f%d" % _i] = 0x70 + (_i - 1)

# 主键盘符号键（美式布局；OEM 键码）。
_KEY_VK.update({"plus": 0xBB, "=": 0xBB, "minus": 0xBD, "[": 0xDB, "]": 0xDD, "\\": 0xDC, ";": 0xBA, "'": 0xDE,
                ",": 0xBC, ".": 0xBE, "/": 0xBF, "`": 0xC0})

# Command 键。Windows 没有这个键，所以只在 macOS 上认；键码用微软没有分配的 0xE8，免得和真键撞上。
VK_CMD = 0xE8

_MODIFIERS = ("ctrl", "shift", "alt", "win", "cmd")   # 按下顺序：修饰键在前


def _canon_key(name) -> str:
    """把单个键名归一成规范名——先走 csafety 的别名表（保证和安全闸口径一致），再走执行层补充别名。"""
    s = str(name or "").strip().lower()
    if not s:
        return ""
    s = csafety._KEY_ALIAS.get(s, s)
    s = _EXTRA_ALIAS.get(s, s)
    return s


def key_to_vk(name):
    """键名 → 虚拟键码；认不出 → None（绝不瞎给一个码）。字母 a~z、数字 0~9 按 ASCII 大写码。"""
    s = _canon_key(name)
    if not s:
        return None
    if s == "cmd":
        return VK_CMD if desktop_port.platform_key() == "mac" else None
    if s in _KEY_VK:
        return _KEY_VK[s]
    if len(s) == 1:
        ch = s.upper()
        if ("A" <= ch <= "Z") or ("0" <= ch <= "9"):
            return ord(ch)
    return None


# ───────────────────────────── 组合键 → 有序按 / 放步骤 ─────────────────────────────
def plan_hotkey(keys):
    """把组合键拆成"修饰键先按、主键后按；再反序放开"的步骤序列。
    返回 (steps, unknown)：steps 是 [(动作,键名)…]；unknown 是认不出的键名清单（让上层据此拒绝或提示，绝不静默吞掉）。"""
    combo = csafety._normalize_combo(keys)          # frozenset 规范名（修饰键＋主键）
    if not combo:
        return [], []
    mods = [m for m in _MODIFIERS if m in combo]
    others = sorted(combo - set(_MODIFIERS))
    unknown = [k for k in (mods + others) if key_to_vk(k) is None]
    steps = []
    for k in mods:
        steps.append(("key_down", k))
    for k in others:
        steps.append(("key_down", k))
    for k in reversed(others):
        steps.append(("key_up", k))
    for k in reversed(mods):
        steps.append(("key_up", k))
    return steps, unknown


# ───────────────────────────── 鼠标 / 滚动 / 打字 / 拖拽 步骤 ─────────────────────────────
_WHEEL_DELTA = 120                                  # 系统一格滚轮 = 120


def _pt(point):
    return (int(point[0]), int(point[1]))


def plan_move(point):
    return [("move", _pt(point))]


def plan_click(button: str = "left", double: bool = False):
    b = (button or "left").lower()
    if b not in ("left", "right", "middle"):
        b = "left"
    steps = []
    for _ in range(2 if double else 1):
        steps.append(("mouse_down", b))
        steps.append(("mouse_up", b))
    return steps


def plan_scroll(direction: str = "down", amount=3):
    d = (direction or "down").lower()
    horizontal = d in ("left", "right")
    sign = {"up": 1, "down": -1, "left": -1, "right": 1}.get(d, -1)
    try:
        clicks = int(amount)
    except (TypeError, ValueError):
        clicks = 3
    clicks = max(1, abs(clicks))
    delta = sign * _WHEEL_DELTA * clicks
    return [("scroll_h" if horizontal else "scroll_v", delta)]


def plan_type(text):
    # 换行在这里就归一：执行层会把换行按成真的回车键，聊天软件里又是一个字一个字往下传，\r\n 不归一就会按两次
    return [("type_text", ("" if text is None else str(text)).replace("\r\n", "\n").replace("\r", "\n"))]


def plan_drag(frm, to, button: str = "left"):
    b = (button or "left").lower()
    if b not in ("left", "right", "middle"):
        b = "left"
    return [("move", _pt(frm)), ("mouse_down", b), ("move", _pt(to)), ("mouse_up", b)]


# ───────────────────────────── 打开软件 / 进到某人聊天框（用户定的两个"统一动作"宏） ─────────────────────────────
# 把用户口述的键盘流程固化成**确定性步骤序列**，中间留足等待（宁慢勿抢拍）——比让模型临场拼多步、还得自己插等待可靠得多。
# 各档等待都远低于 cexec 单步等待上限（10 秒）；全程只用键盘（最快）、绝不写死任何坐标（自适应任何分辨率 / 任何机器）。
_START_MENU_SETTLE = 0.8   # 按下 Win 后，等开始菜单浮现、可接受键入
_SEARCH_SETTLE = 1.0       # 键入名字后，等搜索结果浮现、最佳项高亮（再回车才不会落空）
_LAUNCH_TIMEOUT = 8.0      # 回车启动后，**有限轮询**等程序窗口浮现的最长秒数（出现即继续、到点没出现就如实报错，
                           # 替掉旧版写死等 1.5 秒——开发文档 4.5：窗口没出现→有限轮询→超时明确报错、不盲目动别的窗口）
_MAXIMIZE_SETTLE = 0.4     # 最大化后稍歇
_CLICK_SETTLE = 0.3        # 点一下搜索框后稍歇（等它取得焦点）
_ENTER_SETTLE = 0.8        # 回车确认进入对话后稍歇


def plan_open_app(name, platform: str = ""):
    """【统一开软件】键盘按 Win 弹开始菜单 → 键入软件名 → 回车打开 → **有限轮询等窗口出现** →
    **把它切到前台并读回核实** → **状态感知地最大化窗口**。
    最大化用 maximize_window（执行层据 IsZoomed 判断：**没最大化才最大化、已最大化就一根手指都不动**）——
    用户 2026-06-23 真机指正：原来无脑按 Win+↑，软件本就已最大化时反被切回还原；改成状态感知后绝不再误还原。
    用户 2026-06-24 优化：回车后不再写死等 1.5 秒（"停顿"且赶在慢启动的窗口浮现前就最大化、作用到旧前台＝白开），
    改成 **wait_window 有限轮询**——窗口一出现就立刻继续（快得多），到 _LAUNCH_TIMEOUT 秒还没出现就如实报错收手。
    用户 2026-06-24 真机再指正"开完没最大化、也没在搜索框输好友名"——根因揪出：wait_window 看的是"窗口在不在
    列表里"，**不是"它是不是前台"**；窗口刚浮现那一刻往往**还没拿到前台/键盘焦点**（仍在启动动画，或浏览器等旧窗口
    还占着前台）。于是紧接的「最大化」作用在了**当前前台＝那个错的旧窗口**上、企业微信自己没被最大化；更要命的是它没
    拿到键盘焦点，随后进聊天那记 Ctrl+F／键入好友名全打进了别处、搜索框一个字没进。修法＝窗口出现后、最大化之前，
    **先用前台守卫 focus_window 把它真正切到前台并读回核实**（切不动就 ALT 解锁重试，连核实都不到就如实报错收手、
    绝不去最大化错的窗口）；切到位后再最大化，这一下必然落在企业微信自己身上，且把它**稳稳留在前台**＝紧接着进聊天的
    Ctrl+F／键入好友名才落得进它的搜索框。全程不写死坐标、自适应任何分辨率。
    诚实边界：① 个别软件窗口标题/进程名都不含用户说的名字时，轮询会等到超时（这时如实报"没等到"、让用户确认软件名
    或重试，绝不假装开好了）；② 切前台连读回核实都不到位（个别窗口强拒切前台）时，这一环如实失败、绝不假装开好了。
    macOS / Linux 没有开始菜单：第一段换成 launch_app（执行层按名字找到已安装的软件直接启动），后面等窗口、切前台、最大化完全一样。"""
    if (platform or desktop_port.platform_key()) in ("mac", "linux"):
        launch = [("launch_app", name)]
    else:
        win, _ = plan_hotkey("win")
        enter, _ = plan_hotkey("enter")
        launch = win + [("wait", _START_MENU_SETTLE)] + plan_type(name) + [("wait", _SEARCH_SETTLE)] + enter
    return (launch + [("wait_window", {"name": name, "timeout": _LAUNCH_TIMEOUT})]
            + [("focus_window", name)]                              # 切到前台并读回核实（核实不到位即收手，绝不最大化错窗口）
            + [("maximize_window", None)] + [("wait", _MAXIMIZE_SETTLE)])


def plan_open_chat(name, point=None, platform: str = ""):
    """【统一进某人聊天框】**用 Ctrl+F 把焦点确定性地打进搜索框** → 清掉残留 → 键入好友名 → 回车确认 → 进入该好友对话。
    **到此为止——刻意不在末尾按 Tab。**
    用户 2026-06-23 真机指正：原来没给坐标就「默认搜索框已聚焦、直接键入」——可开软件/最大化后搜索框其实**没有焦点**，
    键入的字全部落空、好友名根本没进搜索框、自然搜不到人。修法＝键入前先发一记 Ctrl+F：企业微信/微信默认就是用它激活顶部
    搜索框（已查官方快捷键文档），不写死坐标、自适应任何分辨率，正好对上用户"统一在搜索框搜索好友名"的手动习惯。
    给了搜索框坐标(point)则在 Ctrl+F 之前先点它一下作兜底（个别机器把 Ctrl+F 改了键），但 Ctrl+F 仍是最后那记权威的聚焦动作。
    用户 2026-06-24 真机再指正"为什么不要在这里固定按 Tab"——进对话后企业微信**通常已把光标自动落进底部消息输入框**了，
    这时再按 Tab 反而会把光标从输入框里**挤出去**、下一条消息就发不出。而且光标在不在框里这件事**因机/因时而异**（有时已聚焦、
    有时没聚焦），无法在宏里预知；更要命的是文字光标是**闪动**的、截图未必拍得到（用户 2026-06-24 第三次指正：光标闪没的
    那一刻截图根本看不到它），所以连"看截图判断光标在不在框里"都不可靠。结论：**Tab 不能当固定宏步骤**，必须交给上层模型当
    「补救动作」——判断发送成没成不靠看光标、而靠**看消息气泡有没有冒出来**：发完若没冒气泡＝没发出去＝光标没在框里，这时才
    按一记 Tab 把光标送进输入框、再重发；冒了气泡＝发成了＝光标本就在框里，绝不要多此一举去按 Tab。
    诚实边界：① Ctrl+F 是企业微信/微信的默认搜索键，若用户把它改了键，得改用坐标点击那条路；
    ② 个别软件回车可能落到"行业资讯"等别处而非联系人——上层应在回车后核实确进了对话、否则改点联系人行；
    ③ 光标在不在输入框由上层凭"消息有没有发出去（气泡）"判断、不靠拍闪动的光标；要补焦点用 Tab 或给 send_message 输入框坐标先点一下。"""
    steps = []
    # ① 可选兜底：给了搜索框坐标就先点一下（个别机器 Ctrl+F 被改键时的备用入口）；点完即便点歪了，下面 Ctrl+F 还会把焦点拉回搜索框。
    if point and isinstance(point, (list, tuple)) and len(point) >= 2:
        steps += plan_move(point) + plan_click("left") + [("wait", _CLICK_SETTLE)]
    # ② 关键一步：Ctrl+F 把焦点**确定性**地打进搜索框——这正是修"光打字、字没进搜索框"那个真机坑的核心。
    #    Mac 上查找和全选用的是 Command，删除键叫 delete（对应这里的 backspace）。
    mac = (platform or desktop_port.platform_key()) == "mac"
    mod = desktop_port.primary_modifier("mac" if mac else "win")
    focus, _ = plan_hotkey(mod + "+f")
    steps += focus + [("wait", _CLICK_SETTLE)]
    # ③ 清掉搜索框里可能被选中/残留的旧词（Ctrl+F 常把旧搜索词选中），再键入这次的好友名 → 等结果浮现 → 回车进对话。
    ca, _ = plan_hotkey(mod + "+a")
    de, _ = plan_hotkey("backspace" if mac else "del")
    steps += ca + de + plan_type(name) + [("wait", _SEARCH_SETTLE)]
    enter, _ = plan_hotkey("enter")
    steps += enter + [("wait", _ENTER_SETTLE)]
    # ④ **刻意到此为止、不按 Tab**：进对话后光标通常已自动在输入框里，固定按 Tab 反而会把它挤出去；光标在不在框因机因时而异、
    #    且文字光标闪动截图未必拍得到（用户 2026-06-24 真机三连指正）。Tab 改由上层模型当补救动作——发完没冒气泡才按、冒了就别按。
    return steps


CHAT_TAB = "    "          # 聊天输入框里按 Tab 会跳到别的控件，后半句就打不进去；制表改成空格


def _plan_message_body(text):
    """把消息正文键入：**多行用 Shift+Enter 软换行**，绝不让正文里的换行变成裸回车。
    用户 2026-06-23 收尾完善：企业微信/微信/钉钉/飞书默认「回车＝发送」，正文若含换行（模型回长一点、分点说就常有），
    裸打进去会在换行处**当场把半截消息先发出去**、把一条话劈成好几条断句乱发（正是用户最忌讳的"发得乱七八糟"）。
    这里把每个换行替换成 Shift+Enter（这几家 IM 默认的"软换行·不发送"），只留最后那记真回车去发整条。
    单行正文（最常见）行为与直接键入完全一致、零回归。诚实边界：若用户把发送键改成了别的（如回车换行、Ctrl+回车发送），
    则与本就靠"回车＝发送"的发消息一样失效——这属同一条边界，已记进备忘。
    再收一处尾巴：模型常在正文**末尾甩一两个换行**（"…好的\n\n"是极常见的收尾），照直打进去会让发出的 IM 消息带一截
    空行、气泡下面拖着空白，看着就是用户最忌讳的"发得乱七八糟"。故键入前把正文**首尾的纯空白行掐掉**——只掐首尾、
    绝不动正文内部的空行（分点/分段的留白是模型有意为之，要原样保留）。若整条正文全是空白（本就被上层 plan_action 当场
    挡掉、走不到这里）则保持原样、绝不因掐空反而新增"光按回车发空"的路径。单行正文照旧零回归。"""
    s = "" if text is None else str(text)
    s = s.replace("\r\n", "\n").replace("\r", "\n")      # Windows / 旧 Mac 换行都先归一成 \n
    s = s.replace("\t", CHAT_TAB)
    lines = s.split("\n")
    trimmed = list(lines)                                # 掐掉首尾纯空白行（内部空行不动）
    while trimmed and not trimmed[0].strip():
        trimmed.pop(0)
    while trimmed and not trimmed[-1].strip():
        trimmed.pop()
    if trimmed:                                          # 仅当正文里确有实质内容时才采用掐过的版本；
        lines = trimmed                                  #   全空白的退化输入保持原样，不新增裸回车发空的口子。
    # 软换行折成**一条复合原语**（cexec._fire_one 展开成 shift↓ enter↓ enter↑ shift↑ 四记真原语，
    # 发到系统的键序逐字节不变）。为什么要折：原来一个换行 = 4 步，60 行正文 = 299 步，
    # 撞爆执行层 200 步上限 → 字打了一半、**结尾那记回车根本没发**、消息永远卡在输入框里
    # （2026-09-05 实测：fired=200、真发送的回车 0 记）。折完 60 行 = 122 步、120 行 = 242 步，
    # 「一行一步」与行数线性、不再与"每行拆几个原语"耦合。
    steps = []
    for i, line in enumerate(lines):
        if i > 0:
            steps.append(("soft_newline", None))         # 行与行之间一记软换行（1 步）
        if line:
            steps += plan_type(line)
    return steps


def plan_send_message(text, point=None):
    """【统一发消息】把"（可选先点输入框聚焦）→ 键入正文 → 回车发出"捆成一个**原子动作**。
    用户 2026-06-23 真机指正：进了好友对话框、却"没给好友发信息"——模型把"发消息"拆成多步自己走，
    结果在聊天框里**光按了几记回车、一个字都没打**，对方啥也没收到（空回车在企业微信里什么都发不出去）。
    修法＝把打字和回车**焊成一个动作**，调用层只要给正文就一定先打字再回车，从结构上堵死"没打字就按回车发空"。
    正文多行时行间走 Shift+Enter 软换行（见 _plan_message_body），绝不让换行变成裸回车把消息劈成几条乱发。
    企业微信/微信进对话框后输入框是**自动聚焦**的，所以默认"直接键入→回车"就能发出；个别情形输入框没聚焦，
    可给输入框坐标(point)先点一下再打，作兜底。空正文绝不在这里发——由上层 plan_action 当场挡掉、连回车都不发。"""
    steps = []
    # 可选兜底：给了输入框坐标就先点一下聚焦（个别软件进对话框后输入框没自动拿到焦点）。
    if point and isinstance(point, (list, tuple)) and len(point) >= 2:
        steps += plan_move(point) + plan_click("left") + [("wait", _CLICK_SETTLE)]
    # 关键：先把正文键进去（多行软换行），再回车发出——两步焊死，杜绝"空回车发空"、也杜绝"换行把消息劈成几条"。
    steps += _plan_message_body(text)
    enter, _ = plan_hotkey("enter")
    steps += enter + [("wait", _ENTER_SETTLE)]
    return steps


# ───────────────────────────── 总分发：解析后的动作 → 执行计划 ─────────────────────────────
def plan_action(action, params=None):
    """把 cparse 解析出的 {action, params} 翻译成执行计划。返回 {ok, steps, kind, error}。
    认不出动作、或缺关键参数（如点击没坐标、组合键全认不出）→ ok=False＋人话原因，绝不编造一个动作去做。"""
    p = params or {}
    a = (action or "").strip().lower()
    try:
        # —— 安全类 / 终止类：没有"手"的动作，给空步骤即可（由上层处理语义） ——
        if a in ("observe", "screenshot", "screen", "capture", "snapshot",
                 "read_elements", "list_elements", "elements", "get_elements",
                 "list_windows", "windows", "get_windows",
                 "done", "finish", "complete", "ask_user", "request_human", "request_help", "handoff"):
            return {"ok": True, "steps": [], "kind": a, "error": ""}

        if a in ("wait", "sleep"):
            try:
                secs = float(p.get("seconds", p.get("amount", 1)))
            except (TypeError, ValueError):
                secs = 1.0
            return {"ok": True, "steps": [("wait", max(0.0, secs))], "kind": "wait", "error": ""}

        if a in ("hover", "move", "mouse_move", "movemouse"):
            pt = p.get("point")
            if not pt:
                return {"ok": False, "steps": [], "kind": a, "error": "移动鼠标缺少目标坐标。"}
            return {"ok": True, "steps": plan_move(pt), "kind": "move", "error": ""}

        if a in ("click", "left_click"):
            return _plan_pointed(a, _button_of(p) if a == "click" else "left", False, p)
        if a in ("double_click", "dbl_click", "doubleclick"):
            return _plan_pointed(a, "left", True, p)
        if a in ("right_click", "rightclick"):
            return _plan_pointed(a, "right", False, p)
        if a in ("middle_click", "middleclick"):
            return _plan_pointed(a, "middle", False, p)

        if a in ("scroll", "wheel"):
            steps = plan_scroll(p.get("direction", "down"), p.get("amount", 3))
            pt = p.get("point")
            if pt:
                steps = plan_move(pt) + steps        # 有指定位置就先移过去再滚
            return {"ok": True, "steps": steps, "kind": "scroll", "error": ""}

        if a in ("type", "input", "fill", "set_value", "setvalue", "settext"):
            return {"ok": True, "steps": plan_type(p.get("text", "")), "kind": "type", "error": ""}

        if a in ("key", "keys", "hotkey", "press", "keypress", "shortcut"):
            steps, unknown = plan_hotkey(p.get("keys", p.get("key", "")))
            if not steps:
                return {"ok": False, "steps": [], "kind": "key", "error": "没认出要按的键。"}
            if unknown:
                return {"ok": False, "steps": [], "kind": "key",
                        "error": "这些键认不出来：" + "、".join(unknown) + "。"}
            return {"ok": True, "steps": steps, "kind": "key", "error": ""}

        if a in ("drag", "drag_drop", "dragdrop", "drag_to"):
            frm, to = p.get("from"), p.get("to")
            if not frm or not to:
                return {"ok": False, "steps": [], "kind": "drag", "error": "拖拽缺少起点或终点坐标。"}
            return {"ok": True, "steps": plan_drag(frm, to, _button_of(p)), "kind": "drag", "error": ""}

        if a in ("switch_window", "activate_window", "focus_window", "focus"):
            tgt = p.get("target", p.get("window", p.get("title", "")))
            return {"ok": True, "steps": [("focus_window", tgt)], "kind": "switch_window", "error": ""}

        # 只核实"此刻仍在目标窗口"、绝不切窗——发送前的姊妹保险（前台飘走就让执行层在按 Enter 前收手）。
        if a in ("ensure_foreground", "verify_window", "confirm_window", "assert_window", "still_on_window"):
            tgt = p.get("target", p.get("window", p.get("title", "")))
            return {"ok": True, "steps": [("ensure_foreground", tgt)], "kind": "ensure_foreground", "error": ""}

        # 把当前前台窗口最大化——**状态感知**：执行层据 IsZoomed 判断，没最大化才最大化、已最大化就不动（按几次都安全、绝不误还原）。
        # 用户 2026-06-23 真机指正后扶正：凡要最大化都走它、别再发裸 Win+↑（那个在已最大化时会反切回还原）。
        if a in ("maximize_window", "maximize", "maximise_window", "maximise", "max_window", "maximize_current"):
            return {"ok": True, "steps": [("maximize_window", None)], "kind": "maximize_window", "error": ""}

        # 打开软件 / 进到某人聊天框——用户定的两个"统一动作"。名字可在 text 或 target（window）任一字段；缺名不编造、ok=False。
        if a in csafety.OPEN_APP_ACTIONS:
            name = str(p.get("text") or p.get("target") or "").strip()
            if not name:
                return {"ok": False, "steps": [], "kind": "open_app", "error": "没说要打开哪个软件（缺少软件名）。"}
            return {"ok": True, "steps": plan_open_app(name), "kind": "open_app", "error": ""}

        if a in csafety.OPEN_CHAT_ACTIONS:
            name = str(p.get("text") or p.get("target") or "").strip()
            if not name:
                return {"ok": False, "steps": [], "kind": "open_chat", "error": "没说要找哪位好友（缺少好友名）。"}
            return {"ok": True, "steps": plan_open_chat(name, p.get("point")), "kind": "open_chat", "error": ""}

        # 发消息——把"打字＋回车"焊成一个动作（堵死"光按回车没打字发空"）。空正文当场挡掉、ok=False，连一记回车都不发。
        if a in csafety.SEND_MESSAGE_ACTIONS:
            text = str(p.get("text") or p.get("message") or p.get("content") or "")
            if not text.strip():
                return {"ok": False, "steps": [], "kind": "send_message",
                        "error": "没有要发的内容——绝不在聊天框里发空消息（光按回车什么也发不出去）。"}
            return {"ok": True, "steps": plan_send_message(text, p.get("point")), "kind": "send_message", "error": ""}

        return {"ok": False, "steps": [], "kind": a or "", "error": "不认识的动作：%s。" % (a or "（空）")}
    except Exception as e:                            # 兜底：任何意外都不抛、不编造
        return {"ok": False, "steps": [], "kind": a or "", "error": "翻译动作时出错：%s" % e}


def _button_of(p) -> str:
    """参数里指定的鼠标键；没给或写得不认识 → 左键。"""
    b = str(p.get("button") or "").strip().lower()
    return b if b in ("left", "right", "middle") else "left"


def _plan_pointed(kind, button, double, p):
    pt = p.get("point")
    steps = (plan_move(pt) if pt else []) + plan_click(button, double)
    return {"ok": True, "steps": steps, "kind": kind, "error": ""}


# ───────────────────────────── 计划 → 人话（确认卡 / 审计用） ─────────────────────────────
_BTN_CN = {"left": "左键", "right": "右键", "middle": "中键"}


def describe_plan(steps) -> str:
    """把执行计划翻成一句中文，给确认卡和审计留痕用（让用户一眼看懂"这一步到底会做什么"）。"""
    if not steps:
        return "（无操作）"
    parts = []
    for kind, arg in steps:
        if kind == "move":
            parts.append("移动到(%d,%d)" % (arg[0], arg[1]))
        elif kind == "mouse_down":
            parts.append("按下%s" % _BTN_CN.get(arg, arg))
        elif kind == "mouse_up":
            parts.append("松开%s" % _BTN_CN.get(arg, arg))
        elif kind == "key_down":
            parts.append("按下[%s]" % arg)
        elif kind == "key_up":
            parts.append("松开[%s]" % arg)
        elif kind == "type_text":
            shown = arg if len(arg) <= 20 else arg[:20] + "…"
            parts.append("输入“%s”" % shown)
        elif kind in ("scroll_v", "scroll_h"):
            axis = "横向" if kind == "scroll_h" else "纵向"
            parts.append("%s滚动%d格" % (axis, abs(int(arg)) // _WHEEL_DELTA))
        elif kind == "wait":
            parts.append("等待%s秒" % (arg))
        elif kind == "wait_window":
            nm = arg.get("name", "") if isinstance(arg, dict) else ""
            to = arg.get("timeout", "") if isinstance(arg, dict) else ""
            parts.append("等「%s」窗口出现（最多%s秒，出现即继续）" % (nm, to))
        elif kind == "focus_window":
            parts.append("切换到窗口[%s]" % arg)
        elif kind == "ensure_foreground":
            parts.append("确认仍在窗口[%s]" % arg)
        elif kind == "launch_app":
            parts.append("打开软件「%s」" % arg)
        elif kind == "maximize_window":
            parts.append("最大化窗口（已最大化则不动）")
        elif kind == "soft_newline":
            parts.append("软换行（Shift+回车·不发送）")   # 绝不让 "soft_newline(None)" 这种英文步骤名冒到确认卡 / 审计里
        else:
            parts.append("%s(%s)" % (kind, arg))
    return "；".join(parts)
