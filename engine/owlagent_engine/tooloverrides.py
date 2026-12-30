"""工具·管理员出厂参数覆盖层（#438 Part C·用户 2026-07-05）。

管理员在「插件页 → 编辑某工具」里调过的**安全参数**，由后端每条消息随 payload 注入一次
（tool_overrides）；cli 调 set_overrides() 存进本模块级 _CFG。缺省 / 未注入 / 该工具没调过 →
一律回**出厂默认**（逐字节零回归）。引擎每条消息一个进程、模块级状态无并发，安全。

只承载「层面安全、怎么填都不会把版面 / 生成搞坏」的项：
  · make_document：默认中文字体、Word 标题三级配色（纯字体 / 纯颜色，绝不碰确定性排版 / 字号 / 密度）。
  · make_image：每张出图追加的风格·画质要求（追加文本）、弱生图模型提示词字数上限（夹在安全区间）。
刻意**不**承载会破坏可靠性的项（PPT 字号 / 要点密度 / 版式坐标、23 套命名主题、出图 LOGO / 二维码逻辑
都固定不动）——那些是用户调好的出厂底座，绝不开放乱改。所有取值都做类型 / 范围校验，脏值一律回出厂。
"""
from __future__ import annotations


_CFG = None  # dict | None：后端注入的整份工具覆盖配置；None＝未注入＝全出厂（零回归）


def set_overrides(cfg) -> None:
    """cli 每条消息注入一次。非 dict（含 None）→ 复位为「无覆盖」＝全出厂。"""
    global _CFG
    _CFG = cfg if isinstance(cfg, dict) else None


def _tool(tool_id: str):
    """取某工具的覆盖节点；未注入 / 该工具没调过 / 值不是 dict → None（回出厂）。"""
    if not isinstance(_CFG, dict):
        return None
    t = _CFG.get(tool_id)
    return t if isinstance(t, dict) else None


def _hex6(v):
    """规整成 6 位大写十六进制（不带 #）；认不出回 None（脏值绝不落进出稿）。"""
    if not isinstance(v, str):
        return None
    s = v.strip().lstrip("#").upper()
    if len(s) == 6 and all(c in "0123456789ABCDEF" for c in s):
        return s
    return None


def _clean_text(v, max_len):
    """取一段安全文本：非串 / 空 → None；否则去首尾空白并夹到 max_len 字以内。"""
    if not isinstance(v, str):
        return None
    s = v.strip()
    return s[:max_len] if s else None


# ============ make_document：默认字体 + Word 标题三级配色（纯安全项） ============
def doc_overrides() -> dict:
    """返回 make_document 的**有效**覆盖：{"font","word_h1","word_h2","word_h3"}，只含通过校验的合法值；
    什么都没调 / 全是脏值 → 空 dict（生成器收到空 dict 即走原逻辑·逐字节零回归）。"""
    t = _tool("make_document")
    if not t:
        return {}
    out: dict = {}
    f = _clean_text(t.get("font"), 60)
    if f:
        out["font"] = f
    w = t.get("word")
    if isinstance(w, dict):
        for k_out, k_in in (("word_h1", "h1"), ("word_h2", "h2"), ("word_h3", "h3")):
            h = _hex6(w.get(k_in))
            if h:
                out[k_out] = h
    return out


# ============ make_image：出图风格追加语 ============
def image_style_suffix() -> str:
    """管理员为**每张出图**追加的「风格 / 画质」要求（拼在对话模型写好的提示词之后）；默认空串（零回归）。"""
    t = _tool("make_image")
    if not t:
        return ""
    return _clean_text(t.get("style_suffix"), 2000) or ""
