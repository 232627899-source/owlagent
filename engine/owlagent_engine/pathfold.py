# -*- coding: utf-8 -*-
"""路径名「是不是同一个」的比较规则（安全判断专用，唯一真源）。

macOS 的磁盘默认不分大小写，而且按 Unicode 规则折叠：把 users.json 里的 s 换成长得像的 ſ（U+017F），
系统打开的还是同一个文件，而 lower() 认不出来——密钥红线就这样被绕过去了。é 写成一个字还是「e + 重音」同理。
这里比系统折得更宽：宁可多拦一个怪名字，绝不漏掉一个真文件。
只用来比较，绝不拿折过的名字去打开文件。
"""
import os
import unicodedata


def fold(text) -> str:
    return unicodedata.normalize("NFC", unicodedata.normalize("NFC", str(text)).casefold())


def same_place(a, b) -> bool:
    """两个路径是不是同一个地方：都存在就问系统，问不到再按名字比。"""
    try:
        return os.path.samefile(a, b)
    except OSError:
        return fold(os.path.realpath(a)) == fold(os.path.realpath(b))


def inside(child, parent) -> bool:
    """child 是不是 parent 自己或在它里面。child 可以还不存在：从最近的已有上级开始逐层问。"""
    child, parent = os.path.realpath(child), os.path.realpath(parent)
    top = fold(parent).rstrip("/\\")
    low = fold(child)
    if low == top or low.startswith((top + "/", top + "\\")):
        return True
    while True:
        if os.path.exists(child) and same_place(child, parent):
            return True
        up = os.path.dirname(child)
        if up == child:
            return False
        child = up
