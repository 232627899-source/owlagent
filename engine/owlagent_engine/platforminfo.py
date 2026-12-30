# -*- coding: utf-8 -*-
"""这台电脑是什么系统：给提示词、工具说明、报错文案用的唯一真源。

原先文案都按 Windows 写（dir、findstr、D 盘、双击 .cmd），macOS / Linux 上模型照着抄就错。
Windows 的文案一个字不改；macOS / Linux 从这里取对应说法。信息在进程里固定不变，放进提示词的稳定段不影响缓存。
"""
import functools
import os
import platform
import shutil
import sys


def system():
    """windows / macos / linux。"""
    if os.name == "nt":
        return "windows"
    return "macos" if sys.platform == "darwin" else "linux"


def os_name():
    return {"windows": "Windows", "macos": "macOS", "linux": "Linux"}[system()]


def pick(windows, macos, linux=None):
    """按当前系统取一份文案；Linux 与 macOS 同一句时可以只给两份。"""
    kind = system()
    if kind == "windows":
        return windows
    return macos if kind == "macos" or linux is None else linux


@functools.lru_cache(maxsize=1)
def _release():
    if system() == "macos":
        return "macOS " + (platform.mac_ver()[0] or "").strip()
    try:
        with open("/etc/os-release", encoding="utf-8") as fh:
            info = dict(ln.rstrip("\n").split("=", 1) for ln in fh if "=" in ln and not ln.startswith("#"))
        return "Linux（%s）" % info.get("PRETTY_NAME", "").strip("\"'") if info.get("PRETTY_NAME") else "Linux"
    except (OSError, UnicodeDecodeError):
        return "Linux"


def path_example():
    """这台电脑上路径长什么样。"""
    return pick("C:\\Users\\用户名\\Desktop\\某文件夹", "/Users/用户名/Desktop/某文件夹", "/home/用户名/桌面/某文件夹")


def has_desktop():
    """Linux 有没有图形界面（云服务器、容器里通常没有）；Windows / macOS 一律有。"""
    return system() != "linux" or bool(os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"))


def shell_path():
    """跑命令用的外壳（macOS / Linux）：优先 bash。系统默认的 sh 在 Debian / Ubuntu 上是 dash，source、[[ ]]、数组都不认。"""
    for p in ("/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"):
        if os.access(p, os.X_OK):
            return p
    return "/bin/sh"


def shell_name():
    return os.path.basename(shell_path())


@functools.lru_cache(maxsize=1)
def package_install():
    """这台电脑装软件的命令（给「没有这个命令」时指路）；认不出回空串。"""
    if system() == "macos":
        return "brew install" if shutil.which("brew") else ""
    for tool, cmd in (("apt-get", "sudo apt install"), ("dnf", "sudo dnf install"), ("yum", "sudo yum install"),
                      ("zypper", "sudo zypper install"), ("pacman", "sudo pacman -S"), ("apk", "sudo apk add")):
        if shutil.which(tool):
            return cmd
    return ""


def prompt_line():
    """提示词稳定段里的一句：这台电脑是什么系统、命令怎么写、路径长什么样。Windows 回空串（原有文案就是按它写的）。"""
    if system() == "windows":
        return ""
    line = "【这台电脑】%s（%s）。命令由 %s 执行，用%s的写法；路径写 %s，~ 是主目录，没有盘符。" % (
        _release(), platform.machine() or "未知架构", shell_name(), " macOS 自带命令（BSD 版，如 sed -i ''）" if system() == "macos" else " Linux ",
        path_example())
    return line if has_desktop() else line + "现在连不上图形界面，打不开窗口软件。"


def command_note():
    """run_command 说明里只在 macOS / Linux 出现的一段；Windows 回空串（说明逐字照旧）。"""
    tty = "命令读不到键盘输入，会停下来问口令的（sudo、ssh 首次连接）跑不了，请用户自己在终端里做。"
    return pick(
        "",
        f"**这台电脑是 macOS**：命令由 {shell_name()} 执行（系统自带的 bash 是 3.2，不支持关联数组）；sed、find、date 是 BSD 版，写法和 Linux 有出入；"
        "搜全机文件可用 mdfind。" + tty,
        f"**这台电脑是 Linux**：命令由 {shell_name()} 执行。" + tty)


def privacy_hint(by_system=True):
    """不让读某个位置时怎么放开。by_system＝是系统的隐私授权拦的（只有 macOS 有），不是文件自己的权限位。"""
    plain = "这个位置当前用户没有权限读：换用有权限的账号，或请管理员用 chmod / chown 放开。"
    return pick("", "macOS 要先授权才让程序读这个位置：打开「系统设置 → 隐私与安全性 → 文件与文件夹」（整盘用「完全磁盘访问权限」），"
                    "勾上 OwlAgent 或你用来启动它的终端，再重开 OwlAgent。" if by_system else plain, plain)
