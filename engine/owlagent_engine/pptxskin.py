# -*- coding: utf-8 -*-
"""PPT 底纹与透明族（2026-10-18·pptxgen 拆分第 2 步的第一小片）。

从 `pptxgen.markdown_to_pptx` 里搬出来的**零闭包**函数（只用参数与模块级 `_hex`/`qn`）：
  · solid_bg / grad_bg：整页背景（纯色 / 线性渐变）；
  · _fill_alpha：给实色填充加 OOXML a:alpha 透明度；
  · _band_alpha：在不透明度带内按 t 取值。

为什么先搬这四个：它们不读 `markdown_to_pptx` 的任何局部变量（prs/W/H/主题色都不碰），
搬走不改行为——`test_pptxgen_golden.py` 的结构指纹逐字节证明「版式一个字节没变」。

其余依赖 `LIGHT` / `_cur_dark` / `_MASK_BAND` / `_FILL_BAND` 的几个（_mask_alpha / _panel_alpha / _shape_fill）
要等 `PptxCtx` 落地再搬（见 docs/pptxgen-拆分设计-2026-10-18.md）。"""

from pptx.oxml.ns import qn

from .pptstyle import _hex


def solid_bg(slide, color):
    slide.background.fill.solid()
    slide.background.fill.fore_color.rgb = _hex(color)


def grad_bg(slide, c0, c1, angle=60.0):
    """线性渐变背景（P1 允许纯色/渐变，§2.4）：c0→c1，给封面/结尾添高级感，确定性、不喧宾夺主。"""
    f = slide.background.fill
    f.gradient()
    stops = f.gradient_stops
    stops[0].color.rgb = _hex(c0)
    stops[0].position = 0.0
    stops[1].color.rgb = _hex(c1)
    stops[1].position = 1.0
    try:
        f.gradient_angle = angle
    except Exception:  # noqa: BLE001 个别版本不支持设角度时退化为默认方向，不影响成片
        pass


def _fill_alpha(shape, alpha_pct):
    """给实色填充加透明度（OOXML a:alpha，0~100000 千分比）：做半透明遮罩用。"""
    spPr = shape._element.spPr
    sf = spPr.find(qn("a:solidFill"))
    srgb = sf.find(qn("a:srgbClr")) if sf is not None else None
    if srgb is not None:
        srgb.append(srgb.makeelement(qn("a:alpha"), {"val": str(int(alpha_pct * 1000))}))


def _band_alpha(band, t):
    """在不透明度带内取值：t∈[0,1]，0→band[1]（最实/最不透），1→band[0]（最透）。"""
    lo, hi = band
    t = 0.0 if t < 0 else (1.0 if t > 1 else t)
    return int(round(hi - (hi - lo) * t))
