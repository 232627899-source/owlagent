# -*- coding: utf-8 -*-
"""PPT 格式（2026-10-22 用户）：记忆面板「PPT 格式」页签——浅色/深色两套风格，各自一份 LOGO。

后端把归一过的 pptFormat 随每条消息下发（payload.pptFormat，含两套 LOGO 的 base64）；cli 开工时 set 一次，
make_document 出 PPT 时读：
  · 风格：用户这轮明确说「浅色/深色」→ 听用户的；没说 → 用页签里选的默认风格；
  · LOGO：优先用该风格那一份（没有才回落到品牌风格 LOGO）；
  · 主色：页签里填了就用它，没填＝照旧（从 LOGO 取色 / 品牌色）。

零回归：未开启 / 未下发 → active() 为假，出稿完全走原逻辑（逐字节）。
"""
from __future__ import annotations

import base64
import re

_CFG: dict | None = None


def _b64(v) -> bytes | None:
    if not isinstance(v, str) or not v.strip():
        return None
    try:
        raw = base64.b64decode(v, validate=False)
    except Exception:  # noqa: BLE001 坏串只当没有
        return None
    return raw if len(raw) >= 64 else None


def set_ppt_format(cfg) -> None:
    """注入 PPT 格式（None / 非法 / 未开启 → 视为没配置，出稿全走原逻辑）。"""
    global _CFG
    if not isinstance(cfg, dict) or not cfg.get("enabled"):
        _CFG = None
        return
    theme = "dark" if str(cfg.get("theme") or "").strip().lower() == "dark" else "light"
    primary = str(cfg.get("primary") or "").strip().lstrip("#").upper()
    if not re.fullmatch(r"[0-9A-F]{6}", primary or ""):
        primary = ""
    _CFG = {
        "theme": theme,
        "primary": primary,
        "lightLogo": _b64(cfg.get("lightLogoB64")),
        "darkLogo": _b64(cfg.get("darkLogoB64")),
        "fontZh": str(cfg.get("fontZh") or "").strip()[:60],
        "fontEn": str(cfg.get("fontEn") or "").strip()[:60],
        # 封面与落款（照参考程序的设置区；空＝不写，由它兜底）
        "company": str(cfg.get("company") or "").strip()[:60],
        "presenter": str(cfg.get("presenter") or "").strip()[:40],
        "date": str(cfg.get("date") or "").strip()[:40],
        "footer": str(cfg.get("footer") or "").strip()[:60],
        "closingTitle": str(cfg.get("closingTitle") or "").strip()[:60],
        "closingSubtitle": str(cfg.get("closingSubtitle") or "").strip()[:80],
        "contact": str(cfg.get("contact") or "").strip()[:120],
    }


def active() -> bool:
    """本次出稿是否真启用了页签里的 PPT 格式。"""
    return _CFG is not None


def theme() -> str:
    return (_CFG or {}).get("theme", "light")


def logo_bytes() -> bytes | None:
    """当前风格那一份 LOGO（没有 = None，由调用方回落品牌风格）。"""
    if _CFG is None:
        return None
    return _CFG.get("lightLogo") if _CFG.get("theme") == "light" else _CFG.get("darkLogo")


def font_zh() -> str | None:
    """页签里填的中文字体；没填 = None（跟随品牌风格 / 出厂）。"""
    v = (_CFG or {}).get("fontZh") or ""
    return v or None


def font_en() -> str | None:
    """页签里填的西文字体；没填 = None。"""
    v = (_CFG or {}).get("fontEn") or ""
    return v or None


def primary_hex() -> str | None:
    """页签里填的主色（'#RRGGBB'）；没填 = None。"""
    if _CFG is None or not _CFG.get("primary"):
        return None
    return "#" + _CFG["primary"]


_LIGHT_WORDS = re.compile(r"浅色|淡色|明亮|简约白|清爽|白底|light|white", re.I)
_DARK_WORDS = re.compile(r"深色|暗色|黑金|暗黑|深邃|墨黑|dark|black", re.I)


def style_for(user_style) -> str | None:
    """用户点名深浅 → 保留原话；否则按页签默认风格给「浅色」/「深色高级」。"""
    s = user_style if isinstance(user_style, str) else ""
    if s and (_LIGHT_WORDS.search(s) or _DARK_WORDS.search(s)):
        return s
    if _CFG is None:
        return s or None
    return "浅色" if _CFG.get("theme") == "light" else "深色高级"


# —— 参考程序的两套皮肤中性色（2026-10-22 用户：默认设置以它为准）——
#   只覆盖背景/卡片/描边/文字这类**中性色**；强调色仍跟 LOGO/品牌色走（程序也是这么做的）。
_REF_LIGHT = {
    "bg": "F7F9FC",
    "bg2": "FFFFFF",
    "title": "0E1A2B",
    "body": "4A5A70",
    "dim": "8A97A6",
    "card": "FFFFFF",
    "card_border": "DCE3EC",
}
_REF_DARK = {
    "bg": "0C121F",
    "bg2": "121B2D",
    "title": "FFFFFF",
    "body": "FFFFFF",
    "dim": "A7B3C6",
    "card": "121B2D",
    "card_border": "22304A",
}


def text_defaults() -> dict:
    """封面与落款那几项（公司/主讲/日期/页脚/结尾标题/结尾副标题/联系人）；没启用＝空字典。"""
    if _CFG is None:
        return {}
    return {k: _CFG.get(k, "") for k in ("company", "presenter", "date", "footer", "closingTitle", "closingSubtitle", "contact") if _CFG.get(k)}


def reference_palette() -> dict | None:
    """页签启用时用参考程序那套中性色；没启用 → None（调用方完全不改）。"""
    if _CFG is None:
        return None
    return dict(_REF_DARK if _CFG.get("theme") == "dark" else _REF_LIGHT)


def reset_ppt_format() -> None:
    global _CFG
    _CFG = None