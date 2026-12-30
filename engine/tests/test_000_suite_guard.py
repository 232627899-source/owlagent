# -*- coding: utf-8 -*-
"""引擎测试套件·数据根兜底隔离（黑盒报告 BUG-29 收口·2026-08-20）+ 自钉门禁。

教训：套件里任何一条用例忘了自己设 OWLAGENT_APP_DATA / OWLAGENT_FS_ROOT，
受管根（fsafety.managed_root）就回落到**用户真实的 ~/.owlagent/app/workspace**——
全量跑一次，搜索结果 md、_pending_uploads 假附件、回收站条目、coding_plan.json、
项目进展.md、审计日志全被写进真实数据根（2026-08-20 实测复现，真实文件被覆写）。

装置（双入口·幂等·单一真源就在本文件）：
① `python -m unittest discover -s tests` —— discover 不执行 tests/__init__.py（实测实证），
   但会先导入按字母序最前的本模块 → 下方 import 级 install() 立即装上兜底；
② `python -m unittest tests.test_xxx`（包式单跑）—— 先执行 tests/__init__.py → 它 import 本模块 → 同装。
已显式设了 OWLAGENT_APP_DATA（调用方自己隔离）→ 尊重、不覆盖。单个用例自己的 setUp 覆盖照旧优先
（它们 save/restore 到的「旧值」就是这份兜底临时根，恢复后仍在临时区·安全）。
谁把 import 级的 install 拆了，下面三条断言在全量跑时立刻红。
"""
import atexit
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

_SUITE_TMP = None


def install():
    """没设 OWLAGENT_APP_DATA 就锚到本次运行的临时目录（幂等）。返回兜底目录（没装则 None）。"""
    global _SUITE_TMP
    if _SUITE_TMP:
        return _SUITE_TMP
    if (os.environ.get("OWLAGENT_APP_DATA") or "").strip():
        return None  # 调用方已自己指定数据根——尊重，绝不多手
    _SUITE_TMP = tempfile.mkdtemp(prefix="oa_suite_guard_")
    os.environ["OWLAGENT_APP_DATA"] = os.path.join(_SUITE_TMP, "appdata")
    atexit.register(lambda: shutil.rmtree(_SUITE_TMP, ignore_errors=True))
    return _SUITE_TMP


_INSTALLED = install()  # ★ import 即装兜底（discover 全量跑靠这一行）
# 看图自检（visioncheck·2026-09-23）会真往模型线路发一张小图——单测里的线路全是假的，套件默认关掉，
#   绝不让全量跑一遍就往外发请求 / 白等超时；专门测自检的用例（test_vision_check）自己打开。
os.environ.setdefault("OWLAGENT_VISION_CHECK", "0")


# ── 用例之间的计划状态隔离（2026-09-27 全量串跑查实）─────────────────────────────
#   编程计划是进程级状态、还会落盘到受管根：一组测试挂出的「跑验证进行中」计划留着没清，
#   后面的主循环测试就多调一次模型（计划没做完＝接着干）、流程回放跑命令不弹确认（挂着计划＝免确认直通）。
def fresh_plan_state(tc):
    """本用例从「没挂计划、也不去读存档」起跑；用例结束原样还原（就地改：计划列表别处可能拿着同一个对象）。"""
    from owlagent_engine import tools

    saved = (list(tools._CODING_PLAN), tools._PLAN_LOADED)
    tools._CODING_PLAN.clear()
    tools._PLAN_LOADED = True

    def _restore():
        tools._CODING_PLAN[:] = saved[0]
        tools._PLAN_LOADED = saved[1]

    tc.addCleanup(_restore)


def clear_plan_state():
    """模块收尾：清掉内存里的计划，并删掉当前受管根里的计划存档——只删系统临时区里的，真实数据一个字节不碰。"""
    from owlagent_engine import tools

    tools._CODING_PLAN.clear()
    tools._PLAN_LOADED = False
    try:
        p = tools._plan_store_path()
        if p and p.is_file() and os.path.realpath(str(p)).startswith(os.path.realpath(tempfile.gettempdir())):
            p.unlink()
    except Exception:  # noqa: BLE001 清不掉不连累收尾
        pass


class TestSuiteGuard(unittest.TestCase):
    def test_app_data_root_is_isolated(self):
        """全量跑时 OWLAGENT_APP_DATA 绝不能指向真实 ~/.owlagent——指向即 BUG-29 回退。"""
        ad = (os.environ.get("OWLAGENT_APP_DATA") or "").strip()
        self.assertTrue(ad, "OWLAGENT_APP_DATA 必须被兜底装置锚定（调用方显式指定也算）")
        real = os.path.join(os.path.expanduser("~"), ".owlagent")
        self.assertFalse(
            os.path.normcase(os.path.normpath(ad)).startswith(os.path.normcase(os.path.normpath(real))),
            f"OWLAGENT_APP_DATA 绝不能落在真实数据根里：{ad}",
        )

    def test_guard_tmp_under_system_temp(self):
        """兜底装上的临时根必须在系统临时区（跑完 atexit 自清）。"""
        if _INSTALLED is None:
            self.skipTest("调用方已显式指定 OWLAGENT_APP_DATA（自带隔离）——兜底未启用")
        self.assertTrue(_INSTALLED.startswith(tempfile.gettempdir()))
        self.assertEqual(os.environ["OWLAGENT_APP_DATA"], os.path.join(_INSTALLED, "appdata"))

    def test_managed_root_resolves_into_guard_tmp(self):
        """受管根（一切文件落点的总闸）在兜底下必须落进临时区，绝不沾真实 ~/.owlagent。"""
        if _INSTALLED is None:
            self.skipTest("调用方已显式指定数据根——兜底未启用")
        from owlagent_engine import fsafety
        # 仅当 FS_ROOT 未显式指定时验证回落链（显式指定是调用方自己的隔离，不归这里管）
        if (os.environ.get("OWLAGENT_FS_ROOT") or "").strip():
            self.skipTest("OWLAGENT_FS_ROOT 已显式指定")
        root = fsafety.managed_root()
        # realpath 归一再比（runneradmin→RUNNER~1 的 8.3 短名别名在 runner 上真实存在——字符串不等≠路径不等）
        self.assertTrue(str(root).startswith(os.path.realpath(_INSTALLED)), f"受管根必须落进兜底临时区，实际：{root}")

    def test_fresh_plan_state_clears_then_restores(self):
        from owlagent_engine import tools

        before = list(tools._CODING_PLAN)
        tools._CODING_PLAN.append({"text": "别人留下的", "status": "doing"})

        class _Probe(unittest.TestCase):
            def runTest(self):
                fresh_plan_state(self)
                assert tools._CODING_PLAN == [] and tools._PLAN_LOADED is True

        res = unittest.TestResult()
        _Probe().run(res)
        self.assertTrue(res.wasSuccessful(), res.failures + res.errors)
        self.assertEqual(tools._CODING_PLAN[-1]["text"], "别人留下的", "用例结束原样还原")
        tools._CODING_PLAN[:] = before


if __name__ == "__main__":
    unittest.main()
