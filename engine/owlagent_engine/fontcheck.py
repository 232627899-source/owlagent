# -*- coding: utf-8 -*-
"""字体可用性：参考程序《通用培训课件生成程序》的规则——默认思源黑体 Light，
没装就换本机一定有的一款（Windows 微软雅黑 / macOS PingFang SC），并在回执里如实说一句。

只在本机查，不联网。查不到就当没装（宁可保守地换成本机字体，也不让 PowerPoint 自己乱替）。
"""
from __future__ import annotations

import glob
import os
import subprocess
import sys

from . import procutil

DEFAULT_FONT_ZH = "思源黑体 Light"


def _font_dirs() -> list[str]:
    dirs = []
    if sys.platform == "win32":
        windir = os.environ.get("WINDIR") or r"C:\Windows"
        dirs.append(os.path.join(windir, "Fonts"))
        local = os.environ.get("LOCALAPPDATA")
        if local:
            dirs.append(os.path.join(local, "Microsoft", "Windows", "Fonts"))
    elif sys.platform == "darwin":
        dirs += ["/System/Library/Fonts", "/Library/Fonts", os.path.expanduser("~/Library/Fonts")]
    else:
        dirs += ["/usr/share/fonts", "/usr/local/share/fonts", os.path.expanduser("~/.fonts"), os.path.expanduser("~/.local/share/fonts")]
    return dirs


def has_source_han() -> bool:
    """本机有没有思源黑体（Source Han Sans / 思源黑体）。"""
    # 只认「黑体」（Sans / 思源黑体）：思源宋体（Serif）不算——真机上只装了 Serif 时，
    #   曾把「思源黑体 Light」判成已装，结果 PowerPoint 自己乱替字形。
    pats = ("*SourceHanSans*", "*Source Han Sans*", "*思源黑体*")
    # Linux 发行版把字体分门别类放在子目录里（/usr/share/fonts/opentype/…），往下找三层
    deep = ("", "*", os.path.join("*", "*"), os.path.join("*", "*", "*")) if sys.platform == "linux" else ("",)
    for d in _font_dirs():
        for pat in pats:
            for sub in deep:
                try:
                    if glob.glob(os.path.join(d, sub, pat)):
                        return True
                except OSError:
                    continue
    return False


# Linux 上常见的中文字体，按与思源黑体的相近程度排
_LINUX_ZH_FONTS = ("Noto Sans CJK SC", "Noto Sans SC", "WenQuanYi Micro Hei", "WenQuanYi Zen Hei", "Droid Sans Fallback", "AR PL UMing CN")


def _linux_zh_font() -> str | None:
    """这台 Linux 上有的中文字体名；一款都没有（云服务器常见）回 None。问系统的字体清单，不自己猜文件名。"""
    try:
        done = procutil.run(["fc-list", ":lang=zh-cn", "family"], capture_output=True, timeout=15)
    except (OSError, subprocess.SubprocessError, PermissionError):
        return None
    names = [n.strip() for line in procutil.decode_output(done.stdout).splitlines() for n in line.split(",") if n.strip()]
    return next((f for f in _LINUX_ZH_FONTS if f in names), names[0] if names else None)


def fallback_font() -> str | None:
    if sys.platform == "win32":
        return "微软雅黑"
    if sys.platform == "darwin":
        return "PingFang SC"
    return _linux_zh_font()


def resolve_font(name: str | None) -> tuple[str | None, str]:
    """按参考程序的规则定字体：只对「思源黑体」做检测与回退，用户自己写的字体名原样尊重。

    返回 (最终字体, 一句实话)；没换就返回空串。
    """
    want = (name or "").strip()
    if not want or "思源黑体" not in want:
        return (want or None), ""
    if has_source_han():
        return want, ""
    alt = fallback_font()
    if not alt:  # 字体名写在成品里，拿到有这款字体的电脑上就正常；在本机预览、转 PDF 会变成方框，得说清
        return want, ("这台电脑没找到中文字体：成品里写的是%s，在装了中文字体的电脑上打开正常，在这台电脑上预览或转 PDF 中文会显示成方框"
                      "（装上 Noto Sans CJK 这类中文字体后再生成即可）" % want)
    return alt, "这台电脑没装思源黑体，这次用了%s（和参考程序同一套回退规则；想用思源黑体，装好后再生成一次即可）" % alt