"""篇19 操作电脑·认控件（识别窗口里的可操作元素）——"眼睛"的第二半，零新依赖（纯 ctypes 调系统自带 user32）。

对应需求文档第三章「看屏幕」序号二（识别界面上的可操作元素：按钮 / 输入框 / 复选框 / 列表…）。cscreen 是"眼睛第一半"
（截屏 + 列窗口），本模块是"第二半"：选定一个窗口后，枚举它里面的控件，给每个控件标出**类型 / 文字 / 屏幕位置 / 可点中心**，
供模型指认"点第几个 / 在哪个框里打字"，并喂给 ctarget 做落点复查、给执行层算坐标。仍**只看不动**，绝不碰鼠标键盘。

两条认法（互补、都零新依赖·纯 ctypes 调系统自带 user32 / oleacc）：
  ① Win32 子窗口枚举——认"原生控件"（传统桌面程序、系统对话框里的按钮 / 输入框 / 复选框 / 列表…）。
  ② 系统无障碍接口（MSAA / IAccessible，oleacc.dll）——认**自绘界面**（浏览器网页内部、Electron 聊天 / 编辑软件、
     WPF / UWP 等）里的可操作元素：这类界面没有真子窗口、Win32 只看到一个大容器，但它们大多向系统暴露了无障碍树，
     里面带着按钮 / 链接 / 输入框 / 勾选项的**角色、名字与屏幕位置**。先走 ①，认不到可操作原生控件再自动走 ②。
诚实边界（绝不夸大）：无障碍这条只列**可操作元素**（按钮 / 链接 / 输入框 / 勾选 / 列表项…），纯文字段落不在此列
（要看整页文字仍用 observe_screen 截图）；个别封死无障碍的程序（少数游戏 / 自定义渲染）两条都认不到，就如实说、可截图看。
隐私铁律：输入框内容可能含密码 / 敏感，一律**不回显内容**；无障碍这条更**绝不读取**输入框的值，只按无障碍状态位标"是不是密码框"。

分两层、便于测：
  · 纯逻辑（类名→语义类型 / 几何中心 / 过滤排序编号 / 文字清单 / 隐私脱敏）——纯函数，门禁用合成数据测透，跨平台可跑。
  · 平台 I/O（真枚举子控件）——只在视窗系统生效，失败一律优雅降级返回如实结果（绝不抛、绝不假装）；真机单独 smoke 验。
（2026-08-27 等价拆分：平台 I/O 枚举族已整体迁至 celementenum.py，本文件保留纯逻辑分类/整形族；底部原样再导出，本模块访问面不变。）
"""
from __future__ import annotations

import sys

from . import cscreen  # 复用 DPI 感知 / 取文件名，保持"看与动同一把尺子"，不另起炉灶


# ───────────────────────────── 纯逻辑：类名 → 语义类型 ─────────────────────────────
# 可交互＝可点击 / 可输入，模型操作的主要对象；不可交互（纯标签 / 分组框 / 进度条）仍列出来供"靠标签定位旁边的输入框"，但标注。
_INTERACTIVE = frozenset({
    "button", "checkbox", "radio", "edit", "combobox", "listbox",
    "listview", "treeview", "tab", "link", "slider", "spinner", "toolbar", "scrollbar",
    "listitem", "treeitem", "menuitem",   # 无障碍树里常见的可操作子项（网页 / 菜单 / 列表）
})

# 标准 Win32 控件类名（已小写）→（类型 key, 中文名）。button 走 style 细分（见 _button_by_style）。
_EXACT = {
    "button": ("button", "按钮"),
    "edit": ("edit", "输入框"),
    "richedit": ("edit", "输入框"), "richedit20a": ("edit", "输入框"),
    "richedit20w": ("edit", "输入框"), "richedit50w": ("edit", "输入框"),
    "combobox": ("combobox", "下拉框"), "comboboxex32": ("combobox", "下拉框"),
    "listbox": ("listbox", "列表框"),
    "syslistview32": ("listview", "列表"),
    "systreeview32": ("treeview", "树"),
    "systabcontrol32": ("tab", "标签页"),
    "static": ("label", "文本"),
    "syslink": ("link", "链接"),
    "scrollbar": ("scrollbar", "滚动条"),
    "toolbarwindow32": ("toolbar", "工具栏"),
    "msctls_progress32": ("progress", "进度条"),
    "msctls_trackbar32": ("slider", "滑块"),
    "msctls_updown32": ("spinner", "微调"),
    "#32770": ("dialog", "对话框"),
}


def _coerce_style(style) -> int:
    """把样式安全转成整数：拿不到 / 非数字（坏数据）一律当 0，绝不抛——分类是只读判断，决不能因脏数据崩。"""
    if not style:
        return 0
    try:
        return int(style)
    except (TypeError, ValueError):
        return 0


def _button_by_style(style):
    """Button 类名按窗口样式低 4 位（BS_TYPEMASK）细分：复选框 / 单选框 / 分组框 / 普通按钮。
    样式拿不到（0）/ 非数字时按"按钮"——宁可粗也不错认成不可点的标签，且绝不抛。"""
    bs = _coerce_style(style) & 0x0F
    if bs in (2, 3, 5, 6):   # CHECKBOX / AUTOCHECKBOX / 3STATE / AUTO3STATE
        return ("checkbox", "复选框")
    if bs in (4, 9):          # RADIOBUTTON / AUTORADIOBUTTON
        return ("radio", "单选框")
    if bs == 7:               # GROUPBOX（只是个框、不可点）
        return ("groupbox", "分组框")
    return ("button", "按钮")


def classify_control(class_name, style=0):
    """把一个控件的 Win32 类名归成语义类型，返回 (类型 key, 中文名)。
    先精确匹配标准类名；再对 WinForms / 宿主类名（如 'WindowsForms10.BUTTON.app.0.xxx'）做子串兜底；都不中→('other','未知')。
    大小写不敏感、绝不抛。"""
    cn = (class_name or "").strip().lower()
    if not cn:
        return ("other", "未知")
    if cn in _EXACT:
        t = _EXACT[cn]
        return _button_by_style(style) if t[0] == "button" else t
    # 子串兜底（WinForms / 第三方宿主常把标准类名嵌在长名里），先具体后泛化
    if ".button." in cn or "pushbutton" in cn or cn.endswith("button"):
        return _button_by_style(style)
    if ".edit." in cn or "richedit" in cn or cn.endswith("edit"):
        return ("edit", "输入框")
    if "combobox" in cn:
        return ("combobox", "下拉框")
    if "listview" in cn:
        return ("listview", "列表")
    if "listbox" in cn:
        return ("listbox", "列表框")
    if "treeview" in cn:
        return ("treeview", "树")
    if "static" in cn:
        return ("label", "文本")
    return ("other", "未知")


def is_interactive(type_key) -> bool:
    """该语义类型是否可点击 / 可输入（模型可直接操作的对象）。"""
    return type_key in _INTERACTIVE


# ───────────────────────────── 纯逻辑：无障碍(MSAA)角色 → 语义类型 ─────────────────────────────
# MSAA ROLE_SYSTEM_*（oleacc.h 常量，十进制）→（类型 key, 中文名）。复用与 Win32 同一套语义词表，"看与动同一把尺子"。
# TEXT(42) 既可能是可编辑输入框、也可能是静态文字，要看状态位区分，单独判（见 classify_accessible）。
_ACC_ROLE = {
    43: ("button", "按钮"), 56: ("button", "按钮"), 57: ("button", "按钮"),   # PUSHBUTTON / BUTTONDROPDOWN / BUTTONMENU
    58: ("button", "按钮"), 62: ("button", "按钮"), 64: ("button", "按钮"),   # BUTTONDROPDOWNGRID / SPLITBUTTON / OUTLINEBUTTON
    44: ("checkbox", "复选框"),       # CHECKBUTTON
    45: ("radio", "单选框"),          # RADIOBUTTON
    46: ("combobox", "下拉框"), 47: ("combobox", "下拉框"),                    # COMBOBOX / DROPLIST
    30: ("link", "链接"),             # LINK
    41: ("label", "文本"),            # STATICTEXT
    33: ("listbox", "列表框"), 34: ("listitem", "列表项"),                     # LIST / LISTITEM
    35: ("treeview", "树"), 36: ("treeitem", "树项"),                          # OUTLINE / OUTLINEITEM
    37: ("tab", "标签页"),            # PAGETAB
    49: ("slider", "滑块"), 51: ("slider", "滑块"),                            # DIAL / SLIDER
    52: ("spinner", "微调"),          # SPINBUTTON
    12: ("menuitem", "菜单项"),       # MENUITEM
    3: ("scrollbar", "滚动条"),       # SCROLLBAR
    22: ("toolbar", "工具栏"),        # TOOLBAR
    48: ("progress", "进度条"),       # PROGRESSBAR
    18: ("dialog", "对话框"),         # DIALOG
}
_ROLE_TEXT = 42            # ROLE_SYSTEM_TEXT：可编辑输入框 or 静态文字，看状态位
# MSAA STATE_SYSTEM_* 状态位（十六进制）
_STATE_UNAVAILABLE = 0x00000001
_STATE_INVISIBLE = 0x00008000
_STATE_OFFSCREEN = 0x00010000
_STATE_FOCUSABLE = 0x00100000
_STATE_READONLY = 0x00000040
_STATE_PROTECTED = 0x20000000   # 密码 / 受保护输入框


def classify_accessible(role, state=0):
    """把无障碍(MSAA)角色 + 状态位归成语义类型，返回 (类型 key, 中文名)。
    TEXT(42) 看状态：可聚焦且非只读→输入框，否则→纯文本标签。未知角色→('other','未知')。坏数据当 0、绝不抛。"""
    r = _coerce_style(role)
    if r == _ROLE_TEXT:
        st = _coerce_style(state)
        if (st & _STATE_FOCUSABLE) and not (st & _STATE_READONLY):
            return ("edit", "输入框")
        return ("label", "文本")
    return _ACC_ROLE.get(r, ("other", "未知"))


def is_password_state(role, state=0) -> bool:
    """纯逻辑：这个 MSAA 角色 + 状态位是不是「密码框」——是输入框(edit) 且带 PROTECTED 受保护状态位
    （系统已认定它该打码隐藏、不该被代填；Win32 ES_PASSWORD 密码框在 MSAA 层也报 PROTECTED，故这一条同样兜得住）。
    给"打字前按落点复查·该不该把字代填进去"用（篇18 §7.4 拦截疑似密码）。坏数据当 0、绝不抛；只回真假。"""
    if classify_accessible(role, state)[0] != "edit":
        return False
    return bool(_coerce_style(state) & _STATE_PROTECTED)


# ───────────────────────────── 纯逻辑：UI Automation 控件类型 → 语义类型 ─────────────────────────────
# UIA ControlTypeId（UIAutomationClient.h，50000 起）→（类型 key, 中文名）。复用同一套语义词表，"看与动同一把尺子"。
# UIA 是 Windows 现代无障碍接口，能认到 **浏览器网页内部 / Electron / UWP / WPF** 里的控件（MSAA 认不到网页内容）。
# 输入框(Edit 50004)是否密码框由 UIA 的 IsPassword 属性给（不是状态位），由枚举层读出后随项带上。
_UIA_CTRL = {
    50000: ("button", "按钮"), 50031: ("button", "按钮"),                       # Button / SplitButton
    50002: ("checkbox", "复选框"),       # CheckBox
    50013: ("radio", "单选框"),          # RadioButton
    50003: ("combobox", "下拉框"),       # ComboBox
    50004: ("edit", "输入框"),           # Edit
    50005: ("link", "链接"),             # Hyperlink
    50020: ("label", "文本"),            # Text（纯文字、不可操作）
    50008: ("listbox", "列表框"), 50007: ("listitem", "列表项"),                # List / ListItem
    50029: ("listitem", "列表项"),       # DataItem（可选中的数据行，当列表项）
    50023: ("treeview", "树"), 50024: ("treeitem", "树项"),                     # Tree / TreeItem
    50018: ("tab", "标签页"), 50019: ("tab", "标签页"),                          # Tab / TabItem
    50015: ("slider", "滑块"),           # Slider
    50016: ("spinner", "微调"),          # Spinner
    50011: ("menuitem", "菜单项"),       # MenuItem
    50014: ("scrollbar", "滚动条"),      # ScrollBar
    50021: ("toolbar", "工具栏"), 50040: ("toolbar", "工具栏"),                  # ToolBar / AppBar
    50012: ("progress", "进度条"),       # ProgressBar
}


def classify_uia(control_type):
    """把 UIA 控件类型号归成语义类型，返回 (类型 key, 中文名)。未知 / 纯结构类型→('other','未知')。坏数据当 0、绝不抛。"""
    return _UIA_CTRL.get(_coerce_style(control_type), ("other", "未知"))


# ───────────────────────────── 纯逻辑：过滤 / 脱敏 / 排序 / 打包 ─────────────────────────────
_ES_PASSWORD = 0x0020  # Edit 的密码框样式位


def _finalize(ops, max_items: int) -> dict:
    """把已分类好的元素项（各带 _rect 与 type/type_name/name/interactive…）做稳定排序（从上到下、再从左到右）
    + 上限截断（保留最靠上的） + 编号 + 算 bounds[x,y,w,h] / center[x,y]。两条认法（Win32 / 无障碍）共用这一处，
    排序编号几何只此一份、绝不各写一套。返回 {elements, truncated}。"""
    ops.sort(key=lambda e: (e["_rect"][1], e["_rect"][0]))
    truncated = 0
    if len(ops) > max_items:
        truncated = len(ops) - max_items
        ops = ops[:max_items]
    out = []
    for i, e in enumerate(ops, 1):
        l, t, r, b = e.pop("_rect")
        e["index"] = i
        e["bounds"] = [l, t, r - l, b - t]
        e["center"] = [(l + r) // 2, (t + b) // 2]
        out.append(e)
    return {"elements": out, "truncated": truncated}


def shape_elements(raw_list, max_items: int = 500) -> dict:
    """把枚举到的原始控件过滤（看不见 / 零尺寸的丢）+ 分类 + 隐私脱敏 + 稳定排序（从上到下、再从左到右，
    与 cscreen 窗口排序同一直觉）+ 编号，整成给模型看的干净清单。
    返回 {elements, truncated}。每个 element：index / type / type_name / name / bounds[x,y,w,h] / center[x,y] /
    interactive / class；输入框另含 has_content（有无文字，**绝不回显内容**）/ password（是否密码框）。
    控件极多时按上限截断（保留最靠上的）、truncated 记下丢了几个、绝不假装全列。坏数据一律跳过、绝不抛。"""
    ops = []
    for w in (raw_list or []):
        try:
            if not w.get("visible", True):
                continue
            rect = w.get("rect") or (0, 0, 0, 0)
            l, t, r, b = (int(rect[0]), int(rect[1]), int(rect[2]), int(rect[3]))
            if (r - l) <= 0 or (b - t) <= 0:
                continue
            cls = w.get("class") or ""
            style = w.get("style", 0) or 0
            type_key, type_name = classify_control(cls, style)
            text = (w.get("text") or "").strip()
            item = {"type": type_key, "type_name": type_name, "class": cls,
                    "interactive": type_key in _INTERACTIVE, "_rect": (l, t, r, b)}
            if type_key == "edit":
                # 隐私：输入框内容一律不外泄，只留"有无内容 / 是不是密码框"。
                item["name"] = ""
                item["has_content"] = bool(text)
                if _coerce_style(style) & _ES_PASSWORD:
                    item["password"] = True
            else:
                item["name"] = text
            ops.append(item)
        except Exception:  # noqa: BLE001 坏数据跳过、绝不连累整批
            continue
    return _finalize(ops, max_items)


def shape_accessible(raw_list, max_items: int = 500) -> dict:
    """把无障碍枚举到的原始元素过滤 + 分类 + 隐私脱敏 + 排序编号，整成与 shape_elements 同形的 {elements, truncated}。
    **一处吃两种原始格式**（"同一逻辑只留一处"）：
      · UIA 项——带 control_type（+ password 属性），走 classify_uia；
      · MSAA 项——带 role/state，走 classify_accessible（TEXT 看状态、密码看 PROTECTED 位）。
    与 Win32 那条共两点不同：① 自绘界面（网页 / Electron / UWP）里纯文字段落、容器极多，**只保留可操作元素**
    （按钮 / 链接 / 输入框 / 勾选 / 列表项…），纯标签 / 容器丢掉，免得清单又长又吵；② 输入框**绝不读取值**
    （连"有无内容"都不探），只标是不是密码框。坏数据一律跳过、绝不抛。"""
    ops = []
    for w in (raw_list or []):
        try:
            if not w.get("visible", True):
                continue
            rect = w.get("rect") or (0, 0, 0, 0)
            l, t, r, b = (int(rect[0]), int(rect[1]), int(rect[2]), int(rect[3]))
            if (r - l) <= 0 or (b - t) <= 0:
                continue
            if "control_type" in w:             # UIA 原始项
                type_key, type_name = classify_uia(w.get("control_type", 0))
                is_password = bool(w.get("password"))
            else:                               # MSAA 原始项
                state = w.get("state", 0)
                type_key, type_name = classify_accessible(w.get("role", 0), state)
                is_password = bool(_coerce_style(state) & _STATE_PROTECTED)
            if type_key not in _INTERACTIVE:    # 无障碍这条只列可操作项，纯标签 / 容器不列
                continue
            item = {"type": type_key, "type_name": type_name, "class": "",
                    "interactive": True, "_rect": (l, t, r, b)}
            if type_key == "edit":
                item["name"] = ""               # 隐私：输入框名也置空、绝不外泄；更不读取它的值
                if is_password:
                    item["password"] = True
            else:
                item["name"] = (w.get("name") or "").strip()
            ops.append(item)
        except Exception:  # noqa: BLE001 坏数据跳过、绝不连累整批
            continue
    return _finalize(ops, max_items)


# UIA Edit 控件类型号——读屏时把 UIA 输入框再挡一道（纵深防御）。
# 为何只挡 UIA 不挡 MSAA：UIA 枚举层把输入框名已置空（name=""），这里再按类型号挡死，万一日后 Name 改成回值也不漏；
# 而 MSAA 枚举只读 accName(标签)、从不读 accValue(内容)，且角色 42(ROLE_SYSTEM_TEXT) 静态文字与输入框共用——
# 按角色挡会把正经的静态文字标签一并误删、却换不来任何隐私（内容本就不在 name 里），故 MSAA 不按角色挡。
_UIA_CT_EDIT_TEXT = 50004        # UIA ControlType: Edit


# ── 聊天软件自绘界面(Electron/Chromium·飞书/企业微信等)的无障碍树里会冒出来的**结构容器名**：是控件的 C++ 类名、不是人说的话 ──
# 真机实读飞书时亲见这些被误当成"对方说的一句话"：对方：ContentsView / NonClientFrameView / ClientView / MainWidget…
# 一旦混进对话记录，模型就会顺着一句根本没人说过的"ContentsView"瞎接话(答非所问)。只滤这种**单段·无空白·纯 ASCII·
# 首字母大写·PascalCase·结构性后缀(…View/Widget/Frame…)**的类名；含空格/标点的句子、以及中日韩消息(非 ASCII)一律不误判。
_UI_CONTROL_NOISE_SUFFIX = (
    "View", "Widget", "Frame", "Window", "Pane", "Panel", "Container", "Host",
    "Root", "Layer", "Layout", "Overlay", "Region", "Client", "Wnd", "Impl",
    "Scrollbar", "Scrollable", "Toolbar", "Statusbar",
)
_UI_CONTROL_NOISE_EXACT = frozenset({
    "ContentsView", "NonClientFrameView", "ClientView", "MainWidget", "RootView",
    "BrowserView", "BrowserRootView", "DesktopWindowTreeHostWin",
    "Chrome_WidgetWin_0", "Chrome_WidgetWin_1", "Chrome_RenderWidgetHostHWND",
    "scrollable content",   # Chromium 给滚动容器生成的无障碍名（含空格、全小写）——不是人说的话，单列在此精确滤掉
})


def _looks_like_ui_control_name(text) -> bool:
    """这串文字像不像无障碍树里的"控件类名/结构容器名"(不是人说的话)？**保守判定**：宁可放过个别噪声，也绝不误删真对话。
    只认①在已知结构名单里，或②单段(无空白)·纯 ASCII·首字母大写·PascalCase(至少一个内部大写)·且以结构性后缀(…View/Widget/Frame)收尾。
    要害：中日韩等消息一律非 ASCII → 永不命中；带空格/标点的自然语言句子 → 不命中（真聊天内容绝不被误判成控件名）。"""
    if not isinstance(text, str):
        return False
    t = text.strip()
    if not t:
        return False
    if t in _UI_CONTROL_NOISE_EXACT:
        return True
    if any(c.isspace() for c in t):           # 真消息几乎必含空格/标点；带空白的当真话放过
        return False
    if not t.isascii():                       # 中日韩等非 ASCII 一律当真消息、绝不误删（最关键的护栏）
        return False
    if not (t[0].isupper() and t.isalnum()):  # 须首字母大写且纯字母数字（真消息多含标点/小写开头）
        return False
    if not any(c.isupper() for c in t[1:]):   # 须 PascalCase：至少一个内部大写（排掉 "Hello"/"Ok" 这类）
        return False
    return t.endswith(_UI_CONTROL_NOISE_SUFFIX)




def extract_readable_text(raw_list, max_chars: int = 20000, band: int = 10) -> dict:
    """把无障碍枚举到的原始元素里**可读的文字**（标签 / 链接 / 按钮名 / 列表项 / 标题…）按阅读顺序
    （从上到下、同一行再从左到右）汇成一段纯文字，供模型「读屏」——尤其让**看不了图的纯文字模型也能读懂屏上写了什么**
    （不必识图、离线、即时、零 OCR 误差）。与 shape_accessible 同吃两种原始格式（UIA 带 control_type / MSAA 带 role），
    读屏与认控件**同一把尺子、同一处枚举**，绝不各写一套。
    隐私铁律：**绝不取输入框的值**——UIA 枚举层已把输入框名置空、这里再按类型挡一道（纵深防御）；
    MSAA 枚举只读 accName(标签) 从不读 accValue(内容)，故其文字本就不含输入内容。
    有界：总字数 max_chars 封顶（超大页面不跑飞）；band 为「同一行」的纵向容差（像素）、把同一处重叠节点的重复文字去掉。
    坏数据一律跳过、绝不抛。返回 {text, lines, truncated}。"""
    spans = []
    seen = set()
    if not isinstance(raw_list, (list, tuple)):   # 整个入参就不是列表（int / str / None…）→ 当空，绝不让 for 自身抛
        raw_list = []
    for w in raw_list:
        try:
            if not w.get("visible", True):
                continue
            # 纵深防御：UIA 输入框一律不读（即便枚举层漏置空也按类型号挡死）。MSAA 不按角色挡（见上方注释）。
            if "control_type" in w and _coerce_style(w.get("control_type", 0)) == _UIA_CT_EDIT_TEXT:
                continue
            text = (w.get("name") or "").strip()
            if not text:
                continue
            # 自绘界面(Electron/Chromium)的无障碍树会冒出控件 C++ 类名(ContentsView / Chrome_WidgetWin_1 / RootView…)——
            # 不是屏上人能读的字、是结构噪声，喂给"读屏"只会污染模型对界面的理解。按同一把保守尺子滤掉
            # (与 read_chat 同源、"同类毛病一起修")；真标签 / 按钮名(提交 / Submit / 关闭)与中日韩文字一律不命中、照常保留——读屏要的正是这些。
            if _looks_like_ui_control_name(text):
                continue
            rect = w.get("rect") or (0, 0, 0, 0)
            l, t, r, b = (int(rect[0]), int(rect[1]), int(rect[2]), int(rect[3]))
            if (r - l) <= 0 or (b - t) <= 0:
                continue
            row = t // band if band > 0 else t
            key = (text, row, l // band if band > 0 else l)   # 同一处重叠节点的重复文字去掉，异处重复保留
            if key in seen:
                continue
            seen.add(key)
            spans.append((row, l, text))
        except Exception:  # noqa: BLE001 坏数据跳过、绝不连累整批
            continue
    spans.sort(key=lambda s: (s[0], s[1]))           # 从上到下、同一行再从左到右
    lines = [s[2] for s in spans]
    joined = "\n".join(lines)
    truncated = False
    if len(joined) > max_chars:
        joined = joined[:max_chars]
        truncated = True
    return {"text": joined, "lines": len(lines), "truncated": truncated}


def elements_to_text(elements) -> str:
    """把控件清单渲染成纯文字（供模型判断点哪个 / 在哪个框打字·省流量模式）。输入框只显"空 / 有内容 / 密码框"、绝不泄内容。"""
    if not elements:
        return "（没认出可指认的控件）"
    lines = []
    for e in elements:
        c = e.get("center") or [0, 0]
        if e.get("type") == "edit":
            if e.get("password"):
                nm = "（密码框）"
            elif "has_content" in e:           # Win32 那条探到了"有无内容"
                nm = "（输入框·有内容）" if e.get("has_content") else "（输入框·空）"
            else:                               # 无障碍那条不读值、只知是个输入框
                nm = "（输入框）"
        else:
            nm = e.get("name") or ""
        flag = "" if e.get("interactive") else "（不可点·供定位）"
        lines.append(f"{e.get('index', 0)}. [{e.get('type_name', '')}] {nm}{flag}  中心({c[0]},{c[1]})")
    return "\n".join(lines)


# ─────────────── 平台 I/O 枚举族（2026-08-27 等价拆至 celementenum.py）——底部再导出，保持本模块访问面不变 ───────────────
# 加载序：上面纯逻辑已全部定义完毕，此处才 import 枚举族（枚举族 from .celement import 的正是这些名），无环。
from .celementenum import (  # noqa: F401
    _ensure_child_winapi, _enum_child_controls, _enum_accessible_elements, _enum_uia_elements,
    list_elements, read_screen_text, _probe_point_accessible, label_at_point, password_field_at, focused_field, win32_focus, win32_plain_edit, _windows_focus,
    _is_oversized_panel, shape_chat_transcript, read_chat,
)
