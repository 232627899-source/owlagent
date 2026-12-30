# -*- coding: utf-8 -*-
"""文档格式（2026-10-17 用户：把《示例机器人文档程序》的版式搬进系统，记忆面板「文档格式」页签可开关、可改）。

这里是**唯一持有者**：后端随每条消息下发一份规整过的 docFormat（payload.docFormat），cli 在开工时 set 一次，
docgen 在出稿时读取。之所以单独一个小模块：docgen 有 70KB、是延迟导入的，为了让 cli 启动时不背它，
状态与读取方式必须放在一个「轻」模块里（与 brandstyle 的分工不同——那边带 LOGO/水印装配，这边只放版式数值）。

零回归铁律：没下发 / enabled=false → 本模块返回 None，docgen 的每个取值点都回落到原常量，产出与改动前逐字节一致。
"""
from __future__ import annotations

_CFG: dict | None = None


def _num(v, lo, hi, default):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return default
    if f != f:  # NaN
        return default
    return min(max(f, lo), hi)


def set_doc_format(cfg) -> None:
    """注入文档格式（None / 非法 / 未开启 → 视为没配置，docgen 全走出厂版式）。"""
    global _CFG
    if not isinstance(cfg, dict) or not cfg.get("enabled"):
        _CFG = None
        return
    toc = cfg.get("toc") if isinstance(cfg.get("toc"), dict) else {}
    page = cfg.get("page") if isinstance(cfg.get("page"), dict) else {}
    header = cfg.get("header") if isinstance(cfg.get("header"), dict) else {}
    footer = cfg.get("footer") if isinstance(cfg.get("footer"), dict) else {}
    background = cfg.get("background") if isinstance(cfg.get("background"), dict) else {}
    cover = cfg.get("cover") if isinstance(cfg.get("cover"), dict) else {}
    writing = cfg.get("writing") if isinstance(cfg.get("writing"), dict) else {}
    headings = cfg.get("headings") if isinstance(cfg.get("headings"), dict) else {}

    def _hex(v, fb=""):
        s = str(v or "").strip().lstrip("#").upper()
        return s if len(s) == 6 and all(c in "0123456789ABCDEF" for c in s) else fb
    _align = str(header.get("align") or "left").lower()
    if _align not in ("left", "center", "right"):
        _align = "left"
    _bg_color = str(background.get("color") or "").strip().lstrip("#").upper()
    if len(_bg_color) != 6 or any(c not in "0123456789ABCDEF" for c in _bg_color):
        _bg_color = ""
    # 背景图字节：后端放在顶层 backgroundB64（与品牌 logoB64 同款）；也接受写在 background.imageB64（容错）
    _bg_b64 = cfg.get("backgroundB64") if isinstance(cfg.get("backgroundB64"), str) else ""
    _cover_b64 = cfg.get("coverB64") if isinstance(cfg.get("coverB64"), str) else ""
    _logo_b64 = cfg.get("logoB64") if isinstance(cfg.get("logoB64"), str) else ""
    if not _bg_b64 and isinstance(background.get("imageB64"), str):
        _bg_b64 = background.get("imageB64")
    lv = int(_num(toc.get("levels"), 1, 3, 2))
    _CFG = {
        "fontZh": str(cfg.get("fontZh") or "").strip()[:60],
        "fontEn": str(cfg.get("fontEn") or "").strip()[:60],
        "sizeBody": _num(cfg.get("sizeBody"), 7, 16, 10.5),
        "sizeH1": _num(cfg.get("sizeH1"), 12, 36, 16),
        "sizeH2": _num(cfg.get("sizeH2"), 10, 30, 14),
        "sizeH3": _num(cfg.get("sizeH3"), 9, 24, 12),
        "lineSpacing": _num(cfg.get("lineSpacing"), 1, 3, 1.3),
        "spaceAfter": _num(cfg.get("spaceAfter"), 0, 24, 6),
        "firstLineIndent": _num(cfg.get("firstLineIndent"), 0, 4, 0),
        "noItalic": cfg.get("noItalic") is not False,
        "toc": {
            "enabled": toc.get("enabled") is not False,
            "levels": lv,
            "title": (str(toc.get("title") or "").strip()[:20] or "目录"),
            "autoPages": toc.get("autoPages") is True,  # 显式开启：随包 LibreOffice/Poppler 量真页码回填（用户可关闭）
        },
        "page": {
            "top": _num(page.get("top"), 0.5, 6, 2.54),
            "bottom": _num(page.get("bottom"), 0.5, 6, 2.54),
            "left": _num(page.get("left"), 0.5, 6, 2.54),
            "right": _num(page.get("right"), 0.5, 6, 2.54),
        },
        "header": {
            "text": str(header.get("text") or "").strip()[:60],
            "align": _align,
            "logoB64": _logo_b64,
        },
        "footer": {
            "text": str(footer.get("text") or "").strip()[:60],
            "pageNumber": footer.get("pageNumber") is not False,  # 缺省开＝与现状一致
        },
        "background": {
            "enabled": background.get("enabled") is True,
            "color": _bg_color,
            "imageB64": _bg_b64 if background.get("enabled") is True else "",
        },
        "cover": {
            "enabled": cover.get("enabled") is True,
            "subtitle": str(cover.get("subtitle") or "").strip()[:80],
            "date": cover.get("date") is not False,
            "company": str(cover.get("company") or "").strip()[:60],
            "imageB64": _cover_b64 if cover.get("enabled") is True else "",
        },
        "writing": {"style": str(writing.get("style") or "").strip()[:80]},
        "headings": {
            "h1": _hex(headings.get("h1"), "1A1A1A"),
            "h2": _hex(headings.get("h2"), "1A1A1A"),
            "h3": _hex(headings.get("h3"), "1A1A1A"),
        },
    }


def reset_doc_format() -> None:
    global _CFG
    _CFG = None


def active() -> bool:
    """本次出稿是否真启用文档格式（关＝docgen 一律用出厂常量，零回归）。"""
    return _CFG is not None


def value(key: str, default):
    """读一项（未启用 → default）。只为 docgen 的取值点服务，不对外扩大面。"""
    if _CFG is None:
        return default
    return _CFG.get(key, default)


def section(name: str) -> dict:
    """读子表 toc / page（未启用 → 空 dict，调用方回落到原常量）。"""
    if _CFG is None:
        return {}
    v = _CFG.get(name)
    return v if isinstance(v, dict) else {}
