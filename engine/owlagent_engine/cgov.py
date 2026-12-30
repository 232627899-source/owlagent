# -*- coding: utf-8 -*-
"""篇19 操作电脑·聊天软件行为治理（cgov）——纯逻辑层：盯住"对聊天软件动手的频率与重复度"，
把最招封号的两种节奏挡在前面：①短时间动作太密（狂点狂发）②同一条内容反复发（群发签名）。

接着 crisk（把单个动作抹成"像真人"）再进一程：
  · crisk 管"一次动作内"像不像人（鼠标轨迹 / 按键停顿 / 逐字打）；
  · 本层管"多次动作之间"像不像人（隔多久发一次、同一句发了几遍）。
为什么单有 crisk 不够：就算每一下都像真人，"1 分钟发 40 条""同一句话连发 5 个对话"在风控眼里仍是机器——
那是跨动作累计才看得出的机器特征，单看一次动作看不出来。

能诚实做到的三件（绝不假装能做到看不见的事）：
  · 频率：累计最近动作时间，太密就给"这一下之前先停多久"的限速建议（真正把停顿发出去的是 cexec.HumanizingSink·同一逻辑只留一处）。
  · 群发：我们看得见"要打的文字"，把同一条内容在窗口内出现的次数数出来——反复发同一句就是群发签名。
  · 高危批量动作（加好友 / 群发按钮）：本层只有坐标、认不出"这一下是加好友"；但"看屏幕"那条（celement.label_at_point）能读到落点下控件的标签，
    经 crisk.classify_action 归成种类码（addfriend / groupsend）由 kind 传进来——于是同类高危动作在窗口内做多了也能数出来并提醒。
    诚实边界：这一眼**取决于能否读到那个按钮的标签**（封死无障碍 / 读不到 → 退回只靠"总频率"兜底，绝不谎称单独识别）。

诚实边界（绝不夸大）：本层只**降低**被风控识别的概率，**绝不保证不被封号**；风控是持续变的黑盒。
本层 = 纯函数 assess + 一个"可注入时钟的小状态台"Governor（记最近动作）：注入定值时钟 → 输出完全确定、可断言。
零外设、零网络、有界（历史封顶、绝不无限涨）、绝不抛（坏入参一律退化成安全默认：不限速、不警示）。
"""
from __future__ import annotations

import time as _time


# 默认阈值（保守：每个动作本就要用户确认、天然不会太快，故正常人工节奏几乎不会误伤；
# 真正会踩到的是模型短时间内连珠炮式地发 / 反复发同一句这种"机器味"节奏）。
DEFAULTS = {
    "min_interval": 1.2,     # 两次 IM 动作之间至少隔多久（秒）；更快 → 建议补足停顿来"限速"
    "warn_per_min": 40,      # 最近 60 秒动作数（含当前）≥ 此 → 警示"太频繁"
    "repeat_window": 120.0,  # 群发判定回看窗口（秒）
    "repeat_warn": 4,        # 同一条内容在窗口内发了 ≥ 此次（含当前）→ 警示"像群发"
    "highrisk_window": 600.0,  # 高危批量动作（加好友 / 群发）回看窗口（秒）
    "highrisk_warn": 5,        # 同类高危动作在窗口内做了 ≥ 此次（含当前）→ 警示"极易触发封控"
    "max_events": 400,       # 状态台最多留多少条历史（有界、绝不无限涨）
}

# 高危批量动作"种类码 → 中文名"。种类码由 crisk.classify_action（按落点控件标签）认出后经 kind 传进来——
# 我们这层只有坐标、认不出"加好友"，靠"看屏幕"读到的按钮标签才补得上这一眼。两处用**同一套词表**、绝不各写一套。
HIGH_RISK = {"addfriend": "加好友", "groupsend": "群发"}


def normalize_message(text) -> str:
    """把要发的文字归一成"重复判定指纹"：折叠所有空白为单空格 + 去首尾 + 小写 + 截断——
    同一条消息（哪怕多打了空格 / 换行 / 大小写不同）归一后相同，好认出"反复发同一句"。空 / 坏 → ""。"""
    try:
        s = "" if text is None else str(text)
    except Exception:  # noqa: BLE001
        return ""
    s = " ".join(s.split())     # 折叠所有空白、去首尾
    return s.lower()[:200]      # 小写 + 截断（超长消息只看前 200 字符足够认重复）


def _limits(limits):
    d = dict(DEFAULTS)
    if isinstance(limits, dict):
        for k, v in limits.items():
            if k in DEFAULTS:
                d[k] = v
    return d


def _as_float(v):
    try:
        return float(v)
    except Exception:  # noqa: BLE001
        return None


def assess(events, now, kind, msg_norm="", limits=None):
    """纯函数：给定最近动作历史 events=[(ts, kind, msg_norm), ...] 与当前这一下 (now, kind, msg_norm)，
    判它"会不会太招风控"。返回 {level, reason, advise_wait, signals}：
      · advise_wait：为保持"像真人"的间隔，建议这一下**之前**先停多久（秒）——真正的"限速"，交 HumanizingSink 发出去。
      · level：'ok' / 'warn'（太频繁或像群发，reason 给人话提醒）。**绝不硬拦、只限速 + 提醒**（让模型与用户自我节制）。
    坏入参一律当安全默认（advise_wait=0、level='ok'），绝不抛。"""
    L = _limits(limits)
    try:
        n = float(now)
    except Exception:  # noqa: BLE001
        n = 0.0
    try:
        ev = list(events or [])
    except Exception:  # noqa: BLE001
        ev = []

    # ① 限速：与"上一次任意 IM 动作"的间隔，补足到 min_interval。
    last_ts = None
    for item in ev:
        try:
            t = _as_float(item[0])
        except Exception:  # noqa: BLE001
            t = None
        if t is None or t > n:
            continue
        if last_ts is None or t > last_ts:
            last_ts = t
    advise_wait = 0.0
    if last_ts is not None:
        gap = n - last_ts
        if gap < L["min_interval"]:
            advise_wait = round(L["min_interval"] - gap, 4)

    # ② 频率：最近 60 秒的动作数（含当前这一下）。
    rate = 0
    for item in ev:
        t = _as_float(item[0]) if item else None
        if t is not None and 0 <= (n - t) <= 60.0:
            rate += 1
    rate_incl = rate + 1

    # ③ 群发：同一条内容在 repeat_window 内出现几次（含当前）。只有"要打字"才有内容指纹。
    repeat_incl = 0
    if msg_norm:
        repeat = 0
        for item in ev:
            t = _as_float(item[0]) if item else None
            m = item[2] if (item and len(item) > 2) else ""
            if t is not None and 0 <= (n - t) <= L["repeat_window"] and m == msg_norm:
                repeat += 1
        repeat_incl = repeat + 1

    # ④ 高危批量动作：这一下是不是"加好友 / 群发"这类最招封控的动作（由 crisk.classify_action 按落点控件标签认出、
    #    经 kind 传进来）。是 → 数它同类在 highrisk_window 内累计了几次（含当前），到阈值就警示。普通动作 kind 不在表里 → 不计。
    high_incl = 0
    hk = kind if kind in HIGH_RISK else None
    if hk:
        high = 0
        for item in ev:
            t = _as_float(item[0]) if item else None
            k = item[1] if (item and len(item) > 1) else ""
            if t is not None and 0 <= (n - t) <= L["highrisk_window"] and k == hk:
                high += 1
        high_incl = high + 1

    reasons = []
    if hk and high_incl >= L["highrisk_warn"]:
        reasons.append("短时间内已第 %d 次「%s」这类批量动作、极易触发封控" % (high_incl, HIGH_RISK[hk]))
    if msg_norm and repeat_incl >= L["repeat_warn"]:
        reasons.append("同一条内容在 %d 秒内已发 %d 次、很像群发" % (int(L["repeat_window"]), repeat_incl))
    if rate_incl >= L["warn_per_min"]:
        reasons.append("最近 1 分钟已操作 %d 次、太频繁" % rate_incl)
    level = "warn" if reasons else "ok"
    return {
        "level": level,
        "reason": "；".join(reasons),
        "advise_wait": advise_wait,
        "signals": {"rate_per_min": rate_incl, "repeat": repeat_incl,
                    "highrisk": high_incl, "gap_wait": advise_wait},
    }


class Governor:
    """聊天软件动作的小状态台：记最近动作、按 assess 给"限速建议 + 风险警示"。
    可注入时钟 → 测试确定可断言。有界（最多 max_events 条）、绝不抛、reset 可清。只在"对聊天软件动手"时喂它，别处不碰。"""

    def __init__(self, clock=None, limits=None):
        self._events = []                 # [(ts, kind, msg_norm)]
        self._clock = clock or _time.time
        self._limits = _limits(limits)

    def _now(self):
        try:
            return float(self._clock())
        except Exception:  # noqa: BLE001
            return 0.0

    def assess(self, kind, msg_norm="", now=None):
        n = self._now() if now is None else now
        return assess(self._events, n, kind, msg_norm, self._limits)

    def note(self, kind, msg_norm="", now=None):
        """记下"刚真发出去的一下"。返回它的时间戳。坏入参也照记（时间用当前钟）、绝不抛。"""
        n = self._now() if now is None else now
        self._events.append((n, kind or "", msg_norm or ""))
        cap = self._limits["max_events"]
        if len(self._events) > cap:
            self._events = self._events[-cap:]
        return n

    def reset(self):
        self._events = []


# 模块级单例（与 csafety 同构：一处状态、便于全局接线与门禁重置）。
_GOV = Governor()


def reset():
    _GOV.reset()


def note(kind, msg_norm="", now=None):
    return _GOV.note(kind, msg_norm, now)


def assess_now(kind, msg_norm="", now=None):
    return _GOV.assess(kind, msg_norm, now)


def set_clock(clock):
    """测试用：给单例换一个可控时钟（注入定值 / 步进时钟 → 评估完全确定）。传 None 复位回真实时钟。"""
    _GOV._clock = clock or _time.time
