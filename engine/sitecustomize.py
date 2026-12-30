# -*- coding: utf-8 -*-
"""安装包里的精简版 Python 起步时的入口（2026-09-27 跑命令默认用本系统自带的 Python）。

精简版 Python 靠 ._pth 列查找目录，引擎目录就在里面，所以它起步时会载入这个文件；
只有跑命令给的环境（带 OWLAGENT_PYENV）才转去 owlagent_engine/usersite/sitecustomize.py 干活——
引擎自己和其它一切进程照旧、这里一行不多做。出任何错都悄悄跳过，绝不让 python 起不来。
"""
import os as _os

if _os.environ.get("OWLAGENT_PYENV"):
    try:
        _p = _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "owlagent_engine", "usersite", "sitecustomize.py")
        with open(_p, "rb") as _f:
            exec(compile(_f.read(), _p, "exec"), {"__name__": "owlagent_usersite", "__file__": _p})
    except Exception:  # noqa: BLE001
        pass
