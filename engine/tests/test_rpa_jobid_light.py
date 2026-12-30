# -*- coding: utf-8 -*-
"""门禁：T105 作业号走环境变量、不再为设号 import tools（2026-09-13 修法换轨）。
背景：cli_parser 原先在 rpa 分支里 `from . import tools` 再 set_job_id——tools 的导入链
（mediatools→PIL→urllib→http/email 一整串，本机实测约 330ms）被拖进每一次 rpa 调用，
连 `rpa list` 这种纯清单都买单：性能基线 rpaFlows200Ms 因此从 513 漂到 860（known-gaps #4）。
修法＝parser 只写 os.environ["OWLAGENT_JOB_ID"]，tools._JOB_ID 首次 import 时从环境变量读初值。
本文件钉死：
① 新进程里 drive `rpa list`（带 job_id 负载）全程不 import tools（这才是省下的那 330ms）；
② 同一新进程随后 import tools，_JOB_ID 必须等于负载里那个号（payload→env→tools 链不断）；
③ 环境变量缺省时 _JOB_ID 为空（本地模式口径不变）；
④ 源码钉：cli_parser.py 里 eager import tools 不许回来，环境变量那行必须在。
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

ENGINE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# 新进程剧本：drive 一次 rpa list（带 job_id）→ 断言 tools 未进 sys.modules → 再 import tools 断言 _JOB_ID
_CHILD = r"""
import io, json, os, sys
sys.stdin = io.StringIO(json.dumps({"job_id": "job-pin-1", "flows_dir": os.environ["OWL_TD"]}))
from owlagent_engine import cli
import contextlib
out = io.StringIO()
with contextlib.redirect_stdout(out):
    ns = cli.build_parser().parse_args(["rpa", "list"])
    ns.func(ns)
print("ENV=" + os.environ.get("OWLAGENT_JOB_ID", ""))
print("TOOLS_LOADED=" + str("owlagent_engine.tools" in sys.modules))
from owlagent_engine import tools
print("JOB=" + tools._JOB_ID)
"""


class TestRpaJobIdLight(unittest.TestCase):
    def _run_child(self, extra_env=None):
        env = dict(os.environ)
        with tempfile.TemporaryDirectory() as td:
            env["OWL_TD"] = td
            env["OWLAGENT_APP_DATA"] = td
            if extra_env:
                env.update(extra_env)
            r = subprocess.run(
                [sys.executable, "-c", _CHILD],
                cwd=ENGINE_DIR, env=env, capture_output=True, text=True, timeout=120,
            )
            self.assertEqual(r.returncode, 0, f"子进程须干净退出：{r.stderr[-400:]}")
            return dict(ln.split("=", 1) for ln in r.stdout.strip().splitlines() if "=" in ln)

    def test_list_never_imports_tools_and_env_carries_job(self):
        got = self._run_child()
        self.assertEqual(got.get("ENV"), "job-pin-1", "parser 必须把负载里的 job_id 写进环境变量")
        self.assertEqual(got.get("TOOLS_LOADED"), "False",
                         "rpa list 全程不许 import tools（330ms 导入链不为纯清单买单）")
        self.assertEqual(got.get("JOB"), "job-pin-1", "tools 首次 import 时必须从环境变量读到初值（链不断）")

    def test_job_id_defaults_empty_without_env(self):
        r = subprocess.run(
            [sys.executable, "-c", "from owlagent_engine import tools; print('JOB=[' + tools._JOB_ID + ']')"],
            cwd=ENGINE_DIR,
            env={k: v for k, v in os.environ.items() if k != "OWLAGENT_JOB_ID"},
            capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(r.returncode, 0, r.stderr[-300:])
        self.assertIn("JOB=[]", r.stdout, "环境变量缺省时 _JOB_ID 必须为空（本地模式口径不变）")

    def test_source_pin_no_eager_tools_import(self):
        with open(os.path.join(ENGINE_DIR, "owlagent_engine", "cli_parser.py"), encoding="utf-8") as source:
            src = source.read()
        self.assertIn('os.environ["OWLAGENT_JOB_ID"]', src, "环境变量那行必须在（修法换轨的落点）")
        self.assertNotIn("from . import tools as _tools_jid", src, "eager import tools 不许回来")
        with open(os.path.join(ENGINE_DIR, "owlagent_engine", "tools.py"), encoding="utf-8") as source:
            ts = source.read()
        self.assertIn('environ.get("OWLAGENT_JOB_ID"', ts, "tools._JOB_ID 必须从环境变量读初值")


if __name__ == "__main__":
    unittest.main()
