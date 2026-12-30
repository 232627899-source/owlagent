# -*- coding: utf-8 -*-
"""本地网页文件 ↔ file:/// 地址（2026-12-23 从 tools.py 拆出）。内置浏览器打开本地网页都走这里。"""
import ntpath
import os
import re
import urllib.parse

from . import fsafety


def _path_to_file_url(path, windows=None):
    """本地路径 → file:/// 地址。文件名里的 % # ? 在地址里有特殊含义，要编码：不编码时「C#示例/index.html」从 # 起被截掉，
    「100%41.html」被还原成别的字，文件明明在却回「不存在」。中文和空格照原样，回执里看得懂。
    Windows 的网络位置（\\\\主机\\共享）→ file://主机/共享/…：开头两个斜杠后面是主机名，去掉就成了本机上一个不存在的路径。"""
    windows = os.name == "nt" if windows is None else windows
    text = str(path)
    if windows:
        text = text.replace("\\", "/")
    head = "file://" if windows and re.match(r"//[^/]", text) else "file:///"
    return head + text.lstrip("/").replace("%", "%25").replace("#", "%23").replace("?", "%3F")


def _drive_spelling(given, real, root):
    """Windows 上映射的网络盘（Z:）解开后会变成 \\\\主机\\共享\\…，内置浏览器却只收盘符写法：这时用回没解开的写法。
    given＝用户给的路径（相对的从工作目录 root 起算），real＝解开并过了读闸的路径。真实路径本来就带盘符、
    或者怎么写都没有盘符的，照用真实路径（不能一律用回原样：这台电脑没有的盘符会被换成系统盘，原样写法打不开）。"""
    if not str(real).startswith(("\\\\", "//")):
        return real
    plain = ntpath.normpath(ntpath.join(str(root), str(given)))
    return plain if re.match(r"[A-Za-z]:\\", plain) else real


def _split_url_tail(rest):
    """「/a/b.html#节」→ [("/a/b.html", "#节")]；没有锚点 / 参数＝空。"""
    m = re.search(r"[?#]", rest)
    return [(urllib.parse.unquote(rest[:m.start()]), rest[m.start():])] if m else []


def _local_file_url(s):
    """把模型给的本地文件地址规整成合法 file:/// URL（用户 2026-07-31 真机：编程验证开飞机大战
    index.html，模型给了个「file///C:/...」被工具前缀成 https://file///C:/... 垃圾地址、打不开）。
    命中 → file:/// URL；不是本地路径（普通域名/网址）→ None（调用方照旧 https:// 补全）。
    认这些形态：file:// 系（含缺斜杠的 file///、file:C:/）、Windows 盘符路径（C:\\ / C:/）、UNC（\\\\host\\share）、
    以及像网页文件名的相对路径（xx/index.html、index.html——在受管根里真存在才转，绝不把域名误判成文件）。"""
    s = (s or "").strip()
    if not s:
        return None
    _m_file = re.match(r"^file:(?:/{0,3})|^file/{2,3}", s, re.I)  # file:系全形态，含漏冒号的 file///（真机坑）
    if _m_file:
        rest = s[_m_file.end():].replace("\\", "/")
        if not rest:
            return None
        if os.name != "nt":
            rest = "/" + rest.lstrip("/")
        # 地址里可能是原样写的路径（C#示例、100%.html），也可能已经编码过（a%20b.html），还可能带 #锚点 / ?参数：以真有这个文件的那种为准
        for path, tail in ((rest, ""), (urllib.parse.unquote(rest), ""), *_split_url_tail(rest)):
            if os.path.isfile(path):
                return _path_to_file_url(path) + tail
        return _path_to_file_url(rest)
    if s.startswith("\\\\") and os.name == "nt":
        # 安全闸与 read_file 同一条：先过 fsafety 读闸（密钥/凭据/系统目录照样拒、绝不借浏览器绕开文件安全线）
        try:
            p = fsafety.resolve_for_read(s)
            return _path_to_file_url(s) if p.is_file() else None
        except Exception:  # noqa: BLE001
            return None
    absolute = bool(re.match(r"^[A-Za-z]:[\\/]", s)) or s.startswith(("/", "~/"))  # 盘符 / macOS、Linux 的绝对路径 / 主目录
    # 相对路径形态的网页文件（含 / 或 \ 或以 .html/.htm 结尾）：真存在才转 file URL
    looks_file = s.lower().endswith((".html", ".htm")) or (
        ("/" in s or "\\" in s) and not re.match(r"^[\w-]+\.[\w.-]+(/|$)", s))
    if absolute or looks_file:
        try:
            p = fsafety.resolve_for_read(s) if absolute else fsafety.resolve_in_root(s)
            if p.is_file():
                if os.name == "nt":
                    p = _drive_spelling(fsafety.expand_home(s).strip(), p, fsafety.managed_root_as_set())
                return _path_to_file_url(p)
        except Exception:  # noqa: BLE001
            return None
    return None
