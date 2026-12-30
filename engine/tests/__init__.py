# -*- coding: utf-8 -*-
"""引擎测试包。包式单跑（python -m unittest tests.test_xxx）会先执行这里——
import 套件兜底模块即装上数据根隔离（BUG-29·install 在其 import 级执行）；
discover 全量跑不执行本文件，由 test_000_suite_guard.py 自身 import 级 install 兜（同一真源）。"""
try:
    from . import test_000_suite_guard as _suite_guard  # noqa: F401  import 即装兜底
except Exception:  # noqa: BLE001 兜底装置自身出岔绝不拦测试运行
    pass
