# -*- coding: utf-8 -*-
"""操作电脑·Linux 开软件：按名字在应用菜单（.desktop 文件）里找到对应的软件并启动。

名字比对规则和 macOS 那边一样：先要完全一致，没有时才退到「一方包含另一方」且只有一个候选。
启动命令只取自系统装好的 .desktop 文件、按参数数组执行，用户说的名字不会进到命令里。
"""
from __future__ import annotations

import glob
import os
import shlex
import shutil
import subprocess

from . import procutil
from .desktop_mac_apps import _norm
from .desktop_port import Unavailable

_LANG_KEYS = ("Name[zh_CN]", "Name[zh_Hans]", "Name[zh]", "Name[zh_TW]", "Name", "GenericName[zh_CN]", "GenericName")


def data_dirs(env=None) -> list:
    e = os.environ if env is None else env
    home = e.get("XDG_DATA_HOME") or os.path.join(os.path.expanduser("~"), ".local", "share")
    dirs = [home] + (e.get("XDG_DATA_DIRS") or "/usr/local/share:/usr/share").split(":")
    dirs += ["/var/lib/snapd/desktop", "/var/lib/flatpak/exports/share", os.path.join(home, "flatpak", "exports", "share")]
    return list(dict.fromkeys(d for d in dirs if d))


def parse_entry(path: str):
    """读一个 .desktop 文件的主段；隐藏的、不是程序的 → None。"""
    entry, section = {}, ""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if line.startswith("["):
                    section = line
                elif section == "[Desktop Entry]" and "=" in line and not line.startswith("#"):
                    k, _, v = line.partition("=")
                    entry.setdefault(k.strip(), v.strip())
    except OSError:
        return None
    if entry.get("Type", "Application") != "Application" or not entry.get("Exec") \
            or "true" in (entry.get("Hidden", "").lower(), entry.get("NoDisplay", "").lower()):
        return None
    return entry


def exec_argv(line: str) -> list:
    """Exec 行 → 参数数组：去掉 %f %U 这类「把文件填在这里」的占位，%% 还原成 %。"""
    try:
        parts = shlex.split(line)
    except ValueError:
        return []
    return [p.replace("%%", "%") for p in parts if not (len(p) == 2 and p[0] == "%" and p[1] != "%")]


def find(name: str, dirs=None):
    """按名字找软件，返回 {path, id, argv, names}；找不到 → None。"""
    want, loose = _norm(name), []
    if not want:
        return None
    seen = set()
    for d in dirs if dirs is not None else data_dirs():
        base = os.path.join(d, "applications")
        for path in sorted(glob.glob(os.path.join(glob.escape(base), "**", "*.desktop"), recursive=True)):
            did = os.path.relpath(path, base).replace(os.sep, "-")
            if did in seen:
                continue                       # 用户目录里的同名文件优先，后面的不再看
            seen.add(did)
            entry = parse_entry(path)
            argv = exec_argv(entry["Exec"]) if entry else []
            if not argv:
                continue
            names = [entry[k] for k in _LANG_KEYS if entry.get(k)]
            names += [entry.get("StartupWMClass") or "", did[:-8], os.path.basename(argv[0])]
            app = {"path": path, "id": did[:-8], "argv": argv, "names": list(dict.fromkeys(n for n in names if n))}
            normed = [_norm(n) for n in app["names"]]
            if want in normed:
                return app
            if len(want) >= 2 and any(want in n or (len(n) >= 3 and n in want) for n in normed):
                loose.append(app)
    return loose[0] if len(loose) == 1 else None


def launch(app) -> None:
    """启动软件：优先走桌面自带的启动命令（会处理好激活和单实例），没有就直接按 Exec 启动。"""
    cmd = ["gtk-launch", app["id"]] if shutil.which("gtk-launch") else app["argv"]
    try:
        subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         start_new_session=True, cwd=os.path.expanduser("~"),
                         env=procutil.public_env())   # 别的软件不该拿到我们的内部令牌
    except OSError as e:
        raise Unavailable("系统没能打开「%s」：%s" % (app["names"][0], e.strerror or e)) from e
