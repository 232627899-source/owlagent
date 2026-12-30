# -*- coding: utf-8 -*-
"""操作电脑·macOS 开软件：把用户说的名字对到「应用程序」里的某一个，再交给系统打开。

名字要能对上中文名：同一个软件在磁盘上叫 WeChat.app，用户说的是「微信」。中文名写在软件包里的本地化文件里，
这里逐个读出来一起比。只在名字对得上时才打开，绝不拿「差不多」的去开。
"""
from __future__ import annotations

import glob
import os
import plistlib
import re
import subprocess

from .desktop_port import Unavailable

_ROOTS = ("/Applications", "~/Applications", "/System/Applications")
_FINDER = "/System/Library/CoreServices/Finder.app"   # 访达不在「应用程序」里，单独列上
_LANGS = ("zh-Hans", "zh_CN", "zh-Hant", "zh_TW", "zh_HK", "Base", "en", "English")
_NAME_KEYS = ("CFBundleDisplayName", "CFBundleName")
_STRINGS_LINE = re.compile(r'"?(CFBundleDisplayName|CFBundleName)"?\s*=\s*"((?:[^"\\]|\\.)*)"\s*;')


def _load_plist(path) -> dict:
    try:
        with open(path, "rb") as f:
            v = plistlib.load(f)
        return v if isinstance(v, dict) else {}
    except (OSError, ValueError, plistlib.InvalidFileException):
        return {}


def _load_strings(path) -> dict:
    """InfoPlist.strings 可能是编译过的 plist，也可能是一行行 `键 = "值";` 的文本。"""
    v = _load_plist(path)
    if v:
        return v
    try:
        with open(path, "rb") as f:
            raw = f.read(200_000)
    except OSError:
        return {}
    text = raw.decode("utf-16" if raw[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8", "replace")
    return dict(_STRINGS_LINE.findall(text))


def app_names(app_path: str) -> list:
    """一个 .app 的全部叫法：文件名、包里写的名字、各语言的显示名（去重，保持顺序）。"""
    res = os.path.join(app_path, "Contents", "Resources")
    names = [os.path.basename(app_path)[:-4]]
    info = _load_plist(os.path.join(app_path, "Contents", "Info.plist"))
    names += [info.get(k) for k in _NAME_KEYS]
    table = _load_plist(os.path.join(res, "InfoPlist.loctable"))
    for lang in _LANGS:
        for src in (table.get(lang), _load_strings(os.path.join(res, lang + ".lproj", "InfoPlist.strings"))):
            if isinstance(src, dict):
                names += [src.get(k) for k in _NAME_KEYS]
    return list(dict.fromkeys(n.strip() for n in names if isinstance(n, str) and n.strip()))


def installed(roots=_ROOTS) -> list:
    """已安装的软件路径。往下多看一层：「实用工具」和按厂商分文件夹放的都在第二层。"""
    out = []
    for root in roots:
        base = glob.escape(os.path.expanduser(root))
        out += sorted(glob.glob(base + "/*.app")) + sorted(glob.glob(base + "/*/*.app"))
    return out + [_FINDER] if os.path.isdir(_FINDER) else out


def _norm(s: str) -> str:
    return re.sub(r"\s+", "", str(s or "")).lower()


def find(name: str, roots=_ROOTS):
    """按名字找软件，返回 {path, names}；找不到 → None。

    先要求完全一致（不分大小写和空格）；没有时才退到「一方包含另一方」，而且只有一个候选才算数——
    说「浏览器」能对上好几个，这时宁可说没找到，也不替用户猜。"""
    want = _norm(name).removesuffix(".app")
    if not want:
        return None
    loose = []
    for path in installed(roots):
        names = app_names(path)
        normed = [_norm(n) for n in names]
        if want in normed:
            return {"path": path, "names": names}
        if len(want) >= 2 and any(want in n or (len(n) >= 3 and n in want) for n in normed):
            loose.append({"path": path, "names": names})
    return loose[0] if len(loose) == 1 else None


def launch(app) -> None:
    """打开软件（已经开着就切到它）。路径来自上面的查找结果，是绝对路径，不会被当成命令参数。"""
    try:
        r = subprocess.run(["/usr/bin/open", app["path"]], capture_output=True, text=True, timeout=20, check=False)
    except (OSError, subprocess.SubprocessError) as e:
        raise Unavailable("打开「%s」时系统没有响应（%s）。" % (app["names"][0], type(e).__name__)) from e
    if r.returncode != 0:
        raise Unavailable("系统没能打开「%s」：%s" % (app["names"][0], (r.stderr or "").strip()[:200] or "没有给出原因"))
