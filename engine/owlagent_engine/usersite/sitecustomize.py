# -*- coding: utf-8 -*-
"""跑命令时 python 的启动钩子（2026-09-27 用户拍板：跑命令默认用本系统自带的 Python）。

只在跑命令给的环境里（带 OWLAGENT_PYENV）、且确实是本系统那个 Python 时起作用；引擎自己、这台电脑上别的 Python 一律原样。
  ① 安装包里的精简版 Python 靠 ._pth 起步＝隔离模式：不把脚本所在目录（-c / -m / 交互时是当前目录）放进查找路径、
     也不认 PYTHONPATH——脚本 import 同目录的文件会报找不到。这里照常规 Python 的算法补回来（用户自己写了 -I / -P / -E 的照用户的）；
  ② 用户自己装的库（pip 装的）放在单独的库目录，排在本系统的库前面——像「带系统库的虚拟环境」；
  ③ sys.prefix 指到这个库目录：pip 只往这里装、卸载也只卸这里的，本系统自己运行要用的库一个都动不了（升级也不会被抹掉）。
任何一步出错都悄悄跳过：宁可少补一样，也绝不让用户的 python 因为钩子起不来。
"""
import os
import sys


def _key(p):
    try:
        return os.path.normcase(os.path.realpath(p))
    except Exception:  # noqa: BLE001
        return os.path.normcase(os.path.abspath(p))


def _cli_flags():
    """命令行里写在 -c / -m / 脚本 之前的单字母开关（I / P / E …）。"""
    out = set()
    args = list(getattr(sys, "orig_argv", None) or [])[1:]
    i = 0
    while i < len(args):
        a = args[i]
        if a in ("--", "-") or not a.startswith("-"):
            break
        if a.startswith("--"):
            i += 2 if a == "--check-hash-based-pycs" else 1
            continue
        for j in range(1, len(a)):
            c = a[j]
            if c in "cm":
                return out
            if c in "WX":  # 带参数的开关：参数紧跟在后面或是下一个
                i += 1 if j == len(a) - 1 else 0
                break
            out.add(c)
        i += 1
    return out


def _path0():
    """与 CPython 同一算法：-m → 当前目录；-c / 交互 → ''；脚本（含 - 读标准输入）→ 它所在目录；
    脚本是目录或 zip 时解释器自己会加（返回 None）。"""
    argv = sys.argv or []
    if not argv:
        return None
    a0 = argv[0]
    if a0 == "-m":
        return os.getcwd()
    if a0 in ("-c", ""):
        return ""
    if os.path.isdir(a0):
        return None
    try:
        import zipimport

        zipimport.zipimporter(a0)
        return None
    except Exception:  # noqa: BLE001 不是 zip：当普通脚本
        pass
    return os.path.dirname(os.path.abspath(a0))


def _restore_paths(flags):
    """精简版（._pth 隔离）Python：补回脚本目录 / 当前目录与 PYTHONPATH（常规 Python 本来就有的两样）。"""
    front = []
    env_ok = not ({"I", "E"} & flags)
    if not ({"I", "P"} & flags) and not (env_ok and os.environ.get("PYTHONSAFEPATH")):
        p0 = _path0()
        if p0 is not None:
            front.append(p0)
    if env_ok:
        here = _key(os.path.dirname(os.path.abspath(__file__)))
        for p in (os.environ.get("PYTHONPATH") or "").split(os.pathsep):
            if p.strip() and _key(p) != here:
                front.append(os.path.abspath(p))
    sys.path[0:0] = front


def _overlay(root):
    """用户库目录排在本系统的库前面，sys.prefix 指过去（pip 装 / 卸都只在这里）。"""
    import site

    sp = os.environ.get("OWLAGENT_PYENV_LIB") or os.path.join(root, "Lib", "site-packages")  # 位置由 userpy.library_dir 定（各系统不同）
    n = len(sys.path)
    snap = list(sys.path)
    site.addsitedir(sp)  # 连同里面的 .pth 一起认（有的库靠它补路径）；目录还不存在也先挂上，装完即可用
    if sys.path[:n] == snap:
        added = sys.path[n:]
        del sys.path[n:]
        idx = next((i for i, p in enumerate(sys.path) if os.path.basename(str(p).rstrip("\\/")).lower() == "site-packages"), len(sys.path))
        sys.path[idx:idx] = added
    sys.prefix = sys.exec_prefix = root
    try:
        site.PREFIXES.insert(0, root)
    except Exception:  # noqa: BLE001
        pass
    sc = sys.modules.get("sysconfig")  # 平时这会儿还没载入（载入时按 sys.prefix 现算）；万一已载入，把它记下的前缀一起换
    if sc is not None:
        for name in ("_PREFIX", "_EXEC_PREFIX"):
            if hasattr(sc, name):
                setattr(sc, name, os.path.normpath(root))
        cv = getattr(sc, "_CONFIG_VARS", None)
        if isinstance(cv, dict):
            for name in ("prefix", "exec_prefix", "base", "platbase"):
                if name in cv:
                    cv[name] = os.path.normpath(root)


def _boot():
    root = os.environ.get("OWLAGENT_PYENV") or ""
    base = os.environ.get("OWLAGENT_PYENV_BASE") or ""
    ver = os.environ.get("OWLAGENT_PYENV_VER") or ""
    here = _key(os.path.dirname(os.path.abspath(__file__)))
    sys.path[:] = [p for p in sys.path if not p or _key(p) != here]  # 钩子目录只为载入它，不留在查找路径里
    if not root or not base or ver != "%d.%d" % sys.version_info[:2] or _key(sys.base_prefix) != _key(base):
        return  # 不是跑命令的环境、或不是本系统那个 Python：原样
    if sys.flags.isolated:  # 隔离起步（._pth 带来的）：补回常规行为；用户自己写了 -I / -P / -E 的，里面照用户的
        _restore_paths(_cli_flags())
    _overlay(root)


def _chain():
    """钩子目录经 PYTHONPATH 挡在前面时，把后面本来该载入的那个 sitecustomize 照样载入（别的 Python 自带的定制不能因为我们丢了）。"""
    import importlib.machinery
    import importlib.util

    me = _key(os.path.abspath(__file__))
    eng = _key(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))  # 引擎目录里那个入口只会再转回本文件：跳过它
    spec = importlib.machinery.PathFinder.find_spec("sitecustomize", [p for p in sys.path if p and _key(p) != eng])
    if spec is None or spec.loader is None or not spec.origin or _key(spec.origin) == me:
        return
    spec.loader.exec_module(importlib.util.module_from_spec(spec))


try:
    _boot()
except Exception:  # noqa: BLE001 钩子绝不连累用户的 python 起不来
    pass
if __name__ == "sitecustomize":  # 经 PYTHONPATH 直接载入的（开发环境）；安装包里是引擎目录那个转一手、不用接力
    try:
        _chain()
    except Exception:  # noqa: BLE001
        pass
