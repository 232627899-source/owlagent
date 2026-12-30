# -*- coding: utf-8 -*-
"""篇19 操作电脑·防风控拟人化（crisk）——纯逻辑层：让"动手"尽量像真人，降低被聊天软件行为风控识别的概率。

为什么要这层（务必看清、绝不夸大）：
  · 我们的"手"走的是**系统级真实鼠标键盘事件**（cexec.Win32Sink 用 SendInput / SetCursorPos），
    **不往目标进程注入、不 hook、不走非官方协议**——这本就是最不容易被封的路径（市面多数 IM 机器人栽在注入 / 协议）。
  · 但"真实事件"若**瞬移、秒按、整段秒输、节奏机械**，仍会露出机器特征。本层把这些抹平成"像人"：
    鼠标走轨迹、按下到抬起有停顿、打字逐字带不等间隔、偶发停顿。
  · 诚实边界：拟人化只**降低**被风控识别的概率，**绝不等于"保证不被封号"**——风控是持续变化的黑盒。
    真正的安全还得靠"控制频率、别群发、别批量加好友、用小号先试"（频率限速 / 高危批量识别是后续一程，本程先做节奏拟人化）。

本层**全是纯逻辑**：IM 识别只看窗口标题 / 进程名字符串；所有"随机"都走**注入的 rng**（默认 random.Random()），
门禁里传定种子的 Random → 输出完全确定、可断言。零外设、零 I/O、绝不抛（坏入参一律退化成安全默认）。
真正把节奏"发出去"的是 cexec.HumanizingSink（它调本层算节奏、再经内层 sink 真发或记录）——同一逻辑只留一处。
"""
from __future__ import annotations

import random as _random
import re


# ───────────────────────────── ① 聊天软件识别 ─────────────────────────────
# 顺序要紧：企业微信(wxwork)的名字里含"微信"二字，必须**先于**个人微信(wechat)判，否则"企业微信"会被误归成 wechat。
_IM_PATTERNS = [
    ("wxwork",   re.compile(r"企业微信|wxwork|wecom|wework|企业号", re.I)),
    ("wechat",   re.compile(r"微信|wechat|weixin", re.I)),
    ("dingtalk", re.compile(r"钉钉|dingtalk|dingding", re.I)),
    ("feishu",   re.compile(r"飞书|feishu|\blark\b", re.I)),
]
_IM_NAMES = {"wxwork": "企业微信", "wechat": "微信", "dingtalk": "钉钉", "feishu": "飞书"}


def classify_im(window_title: str = "", process_name: str = "") -> str:
    """目标窗口是不是常用聊天软件？返回 'wxwork' / 'wechat' / 'dingtalk' / 'feishu' 或 ''（都不是）。
    同时看标题与进程名（任一命中即算）。坏入参当空串、绝不抛。"""
    try:
        blob = "%s %s" % (window_title or "", process_name or "")
    except Exception:  # noqa: BLE001
        return ""
    for key, pat in _IM_PATTERNS:
        if pat.search(blob):
            return key
    return ""


def im_label(key: str) -> str:
    """把识别码翻成中文名（给人话用）。不认识的返回空串。"""
    return _IM_NAMES.get(key or "", "")


# ───────────────────────────── ③ 高危批量动作识别（按落点控件标签·配合跨动作治理） ─────────────────────────────
# 我们这只"手"本身只有屏幕坐标、认不出"这一下是在加好友"；但"看屏幕"那条（celement.label_at_point）能读到落点下
# 控件的**标签文字**。把标签按"是不是高危批量动作的按钮"归成一个动作种类，喂给 cgov 跨动作治理台——于是"狂加好友"
# "群发助手"这类单看坐标认不出、却最招封控的批量动作，也能被数出来并提醒（闭合 #292 留下的"加好友认不出"诚实缺口）。
# 取保守：只认**强信号**短语（"添加到通讯录""群发"…），绝不把寻常的"添加表情""发送一条消息"误判成高危。
# 返回的种类码与 cgov.HIGH_RISK 的键**同一套词表**（addfriend / groupsend）——两处对齐、绝不各写一套。
_ACTION_PATTERNS = [
    ("addfriend", ("添加到通讯录", "添加好友", "加好友", "加为好友", "添加为朋友", "申请添加", "添加朋友",
                   "add contact", "add friend")),
    ("groupsend", ("群发", "群发助手", "群发消息", "分别发送")),
]


def classify_action(label: str = "") -> str:
    """把"落点下控件的标签文字"归成高危批量动作种类：'addfriend'(加好友) / 'groupsend'(群发) / ''(非高危或认不出)。
    保守匹配**强信号**短语（含即算），绝不误伤寻常动作（"添加表情""发送"本身不算高危）。空 / 坏入参 → ''、绝不抛。"""
    try:
        s = "" if label is None else str(label)
    except Exception:  # noqa: BLE001
        return ""
    s = s.strip()
    if not s:
        return ""
    low = s.lower()
    for kind, phrases in _ACTION_PATTERNS:
        for p in phrases:
            if p in s or p.lower() in low:
                return kind
    return ""


# ───────────────────────────── ② 拟人化节奏档位（秒） ─────────────────────────────
# IM 用"谨慎"档（更像真人、更慢、偶发停顿思考）；其它应用用"轻"档（仍不瞬移、但更快、不啰嗦）。
_PROFILES = {
    "im": {
        "char_delay": (0.04, 0.17),        # 每打一个字之后的停顿
        "char_pause_chance": 0.06,         # 偶发"停一下想想"的概率
        "char_pause_extra": (0.25, 0.7),   # 偶发停顿额外加多久
        "click_hold": (0.05, 0.14),        # 鼠标按下到抬起停留
        "move_steps": (6, 14),             # 一次移动拆成几段轨迹
        "move_step_delay": (0.006, 0.02),  # 每段轨迹之间的停顿
        "jitter": 2.0,                     # 轨迹中途的轻微抖动幅度（像素）
    },
    "light": {
        "char_delay": (0.012, 0.05),
        "char_pause_chance": 0.0,
        "char_pause_extra": (0.0, 0.0),
        "click_hold": (0.02, 0.06),
        "move_steps": (3, 7),
        "move_step_delay": (0.003, 0.01),
        "jitter": 1.0,
    },
}
DEFAULT_PROFILE = "im"


def new_rng(seed=None):
    """造一个独立的随机源（注入用）。门禁传定种子 → 输出确定、可断言。"""
    return _random.Random(seed)


def _profile(name):
    return _PROFILES.get(name or "", _PROFILES[DEFAULT_PROFILE])


def _uniform(rng, lo, hi):
    if hi <= lo:
        return lo
    return lo + (hi - lo) * rng.random()


def typing_plan(text, rng, profile=DEFAULT_PROFILE):
    """一段要打的字 → [(单字, 该字之后停顿秒数), ...]——逐字不等间隔、偶发更长停顿（像真人敲键）。
    纯逻辑：同一 text + 同种子 rng → 完全相同输出。空串 / 坏入参 → []。本层只排节奏、绝不解读内容语义。"""
    p = _profile(profile)
    try:
        s = "" if text is None else str(text)
    except Exception:  # noqa: BLE001
        return []
    out = []
    for ch in s:
        d = _uniform(rng, *p["char_delay"])
        if p["char_pause_chance"] > 0 and rng.random() < p["char_pause_chance"]:
            d += _uniform(rng, *p["char_pause_extra"])
        out.append((ch, round(d, 4)))
    return out


def mouse_path(x0, y0, x1, y1, rng, profile=DEFAULT_PROFILE):
    """从 (x0,y0) 到 (x1,y1) 的拟人轨迹 → [(x, y, 该点之后停顿秒数), ...]。
    缓动（smoothstep 起步慢-中间快-收尾慢）+ 中途轻微抖动；**末点必精确落在 (x1,y1)**（绝不因抖动错过目标）。
    纯逻辑、定种子即定轨迹。坏入参退化成"直接一步到位"、绝不抛。"""
    p = _profile(profile)
    try:
        x0, y0, x1, y1 = int(x0), int(y0), int(x1), int(y1)
    except Exception:  # noqa: BLE001 坏坐标 → 直接一步到位
        try:
            return [(int(x1), int(y1), 0.0)]
        except Exception:  # noqa: BLE001
            return [(0, 0, 0.0)]
    n = max(2, int(_uniform(rng, *p["move_steps"])))
    jit = p["jitter"]
    pts = []
    for i in range(1, n + 1):
        t = i / n
        ease = t * t * (3 - 2 * t)            # smoothstep 缓动
        x = x0 + (x1 - x0) * ease
        y = y0 + (y1 - y0) * ease
        if i < n:                              # 中途点加轻微抖动；末点(i==n)必精确落到目标
            x += (rng.random() - 0.5) * 2 * jit
            y += (rng.random() - 0.5) * 2 * jit
            xi, yi = int(round(x)), int(round(y))
        else:
            xi, yi = x1, y1
        pts.append((xi, yi, round(_uniform(rng, *p["move_step_delay"]), 4)))
    return pts


def click_hold(rng, profile=DEFAULT_PROFILE):
    """鼠标按下到抬起停留多久（秒）——像真人按一下，而非"秒按秒放"。"""
    return round(_uniform(rng, *_profile(profile)["click_hold"]), 4)
