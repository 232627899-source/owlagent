# -*- coding: utf-8 -*-
"""篇19 操作电脑·确认指纹与核对（cconfirm）——确认的是哪一步，真按出去的就必须是同一步，绝不允许"偷梁换柱"。

确认卡给用户看的、和真按出去的，必须是同一个动作。否则就有"确认卡上写的是点取消、真执行时却被换成点确认 / 改了落点 /
改了要打的字"这类偷换风险——高危能力上这种缝绝不能留。本层给每个待确认动作算一枚**精确指纹**，执行前用它核对
"现在要按的，是不是用户刚刚确认的那一个"，一致才放行、不一致一律拒。

精确指纹 ≠ cguard 的动作签名：cguard 为防打转，把坐标四舍五入、是"差不多就算同一个"；这里为防偷换，必须**精确**——
坐标差一像素、文字差一个字、组合键不同，指纹就不同。指纹是 sha256 哈希，所以即便参数里带了密钥也只留哈希、绝不泄露原文。

与终端"确认即授权"同一个道理：shell 确认靠命令原文逐字相等，这里把"原文相等"换成"动作指纹相等"，并补两道防线——
确认有有效期（confirm 完隔太久不算数）、一次性（同一枚确认不能重放按第二次）。

纯逻辑、零 I/O、不碰外设、不发出任何动作——只回答"这一步准不准按"。与急停（硬刹车）/ 进展守卫（软刹车）一脉相承。
"""
from __future__ import annotations

import hashlib
import json
import secrets
from datetime import datetime, timedelta


def _canon(value):
    """把参数规整成可稳定比较的形态：dict 按键排序（键统一成 str）、list/tuple 保序、其它原样。用于算精确指纹。"""
    if isinstance(value, dict):
        return {str(k): _canon(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_canon(v) for v in value]
    return value


def fingerprint(action, params=None) -> str:
    """给一个动作算一枚**精确指纹**（sha256 十六进制 64 位）：动作名 + 全部参数，一字不差。
    与 cguard 的签名不同——那个为防打转把坐标四舍五入、是"差不多就算一样"；这里为防偷换、必须**精确**：
    坐标差一像素、文字差一个字、组合键不同，指纹就不同。指纹是哈希，参数里即便有密钥也只留哈希、绝不泄露原文。"""
    a = (action or "").strip().lower()
    p = params if isinstance(params, dict) else {}
    try:
        norm = json.dumps(_canon(p), ensure_ascii=False, sort_keys=True, default=str)
    except (TypeError, ValueError):
        norm = str(p)
    return hashlib.sha256((a + "\x00" + norm).encode("utf-8", "replace")).hexdigest()


def matches(confirmed_fingerprint, action, params=None) -> bool:
    """无状态核对：现在要按的动作，指纹是否等于先前确认那一枚。
    供"后端自己把确认指纹存下来"的接法用（与终端确认存命令原文、逐字相等是同一个道理）。"""
    return isinstance(confirmed_fingerprint, str) and confirmed_fingerprint == fingerprint(action, params)


class ConfirmGate:
    """一次"操作电脑"会话配一个确认闸（纯逻辑、无全局态、好测、互不串扰）。
      issue ：给一个待确认动作发一枚确认（记下它的精确指纹 + 发出时刻）→ 返回一枚一次性令牌（token）；
              确认卡递给用户时把这枚令牌一并带上。
      verify：真按之前拿令牌来核——必须 ①令牌认得（确实发过、没用过）②没超时 ③现在要按的动作指纹与确认时一致；
              三者全中才放行，且**一次性**（核过一次即作废、不能重放按第二次）。

    本层只回答"这一步准不准按"，绝不真按——与急停、进展守卫一脉相承。"""

    def __init__(self, ttl_seconds: int = 120):
        self.ttl_seconds = max(1, int(ttl_seconds))
        self._pending = {}     # token -> (fingerprint, issued_at)

    def issue(self, action, params=None, *, now=None) -> str:
        """登记一个待确认动作、发一枚一次性令牌。"""
        fp = fingerprint(action, params)
        issued = now if isinstance(now, datetime) else datetime.now()
        token = secrets.token_hex(8)
        self._pending[token] = (fp, issued)
        return token

    def verify(self, token, action, params=None, *, now=None) -> dict:
        """真按之前核对。返回 {ok, reason}。ok=True 才放行（并立即作废该令牌、防重放）。
        指纹不一致 → 拒、但**不作废**（用户真正确认的那一步还能照常按、不被攻击者一次试探毁掉）；
        超时 / 不认得 → 拒并清掉。"""
        rec = self._pending.get(token)
        if rec is None:
            return {"ok": False, "reason": "找不到这枚确认（可能已经按过、或根本没发出过），已拒绝。"}
        fp, issued = rec
        cur = now if isinstance(now, datetime) else datetime.now()
        if cur - issued > timedelta(seconds=self.ttl_seconds):
            self._pending.pop(token, None)
            return {"ok": False, "reason": "这次确认已超过 %d 秒、过期作废了，请重新确认。" % self.ttl_seconds}
        if fp != fingerprint(action, params):
            return {"ok": False, "reason": "现在要按的动作，和您刚确认的那一个不一致，已拒绝（防偷换）。"}
        self._pending.pop(token, None)   # 一次性：核过即作废
        return {"ok": True, "reason": ""}

    def cancel(self, token) -> None:
        """主动作废一枚确认（用户点了"取消"、或上层决定放弃这一步时调用）。"""
        self._pending.pop(token, None)

    def pending_count(self) -> int:
        return len(self._pending)
