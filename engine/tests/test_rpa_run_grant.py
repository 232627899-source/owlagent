# -*- coding: utf-8 -*-
"""门禁：RPA 执行口默认授权面（用户 2026-08-19 真机「RPA 流程自动化要默认全权授权的，否则运行就会失败」）。

钉两件事（离线、确定、零网络——真驱动 cli.cmd_rpa，把 tools.run_tool 换成快照假桩）：
① 后端负载带 allow_operate / allow_operate_act=true（管理员按步骤所需自动补齐）→ 引擎 rpa run/run-step
   必须把这两位接线到 tools 开关——桌面步骤（desktop.type 等）不再被「未开启或未授权」拦死；
② 不带这两位（普通用户/独立跑 CLI）→ 缺省 False 照旧（权限闸纵深防御不松）。
全程快照/还原 tools 模块级开关与 OWLAGENT_APP_DATA，绝不污染其它用例。
"""
import argparse
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest

from owlagent_engine import cli, tools
from owlagent_engine.rpa import store as rpa_store
from tests.fixtures.rpa_cli_state import isolated_rpa_cli


def _mk_flow(root, kind="desktop.type"):
    st = rpa_store.FlowStore(root)
    return st.create({
        "name": "授权门禁流程",
        "steps": [{"id": "s1", "kind": kind, "params": {"value": "hi"}, "success_check": {"not_empty": True}}],
        "variables": {},
    })


def _drive_rpa(extra_payload):
    """真跑 cli.cmd_rpa（run 子命令）：run_tool 换快照假桩，返回执行那一刻的授权开关快照。"""
    snap = {}

    def fake_run_tool(name, args):
        snap["operate"] = tools._ALLOW_OPERATE
        snap["operate_act"] = tools._ALLOW_OPERATE_ACT
        snap["browser"] = tools._ALLOW_BROWSER
        return "ok", {}

    with tempfile.TemporaryDirectory() as td:
        flow = _mk_flow(td)
        req = {"id": flow["id"]}
        req.update(extra_payload)
        orig_rt = tools.run_tool
        tools.run_tool = fake_run_tool
        old_stdin, old_env = sys.stdin, os.environ.get("OWLAGENT_APP_DATA")
        os.environ["OWLAGENT_APP_DATA"] = td
        sys.stdin = io.StringIO(json.dumps(req))
        try:
            with isolated_rpa_cli(), contextlib.redirect_stdout(io.StringIO()):
                ns = cli.build_parser().parse_args(["rpa", "run"])
                cli_var = None  # cmd_rpa 是 build_parser 内的闭包，经 set_defaults(func=…) 挂在解析结果上
                cli_var = ns.func
                cli_var(ns)
        finally:
            tools.run_tool = orig_rt
            sys.stdin = old_stdin
            if old_env is None:
                os.environ.pop("OWLAGENT_APP_DATA", None)
            else:
                os.environ["OWLAGENT_APP_DATA"] = old_env
    return snap


class TestRpaRunGrant(unittest.TestCase):
    def setUp(self):
        self._snap = (tools._ALLOW_OPERATE, tools._ALLOW_OPERATE_ACT, tools._ALLOW_BROWSER)
        tools.set_operate(False)
        tools.set_operate_act(False)
        tools.set_browser(False)

    def tearDown(self):
        tools.set_operate(self._snap[0])
        tools.set_operate_act(self._snap[1])
        tools.set_browser(self._snap[2])

    def test_admin_grant_wires_operate(self):
        """① 负载带 allow_operate(_act)=true（后端对管理员自动补齐）→ 引擎必须接线，桌面步骤可执行。"""
        snap = _drive_rpa({"allow_operate": True, "allow_operate_act": True})
        self.assertTrue(snap.get("operate"), "run 负载 allow_operate=true 必须打开操作电脑·只读半")
        self.assertTrue(snap.get("operate_act"), "run 负载 allow_operate_act=true 必须打开操作电脑·动手半（RPA 默认全权）")

    def test_default_stays_off(self):
        """② 不带这两位（普通用户/独立 CLI）→ 缺省 False，权限闸照旧（纵深防御不松）。"""
        snap = _drive_rpa({})
        self.assertIn("operate", snap, "run_tool 必须真被调用（快照为空=流程没真跑，门禁白钉）")
        self.assertFalse(snap.get("operate"), "缺省绝不打开操作电脑（安全基线）")
        self.assertFalse(snap.get("operate_act"), "缺省绝不打开动手半（安全基线）")


if __name__ == "__main__":
    unittest.main()
