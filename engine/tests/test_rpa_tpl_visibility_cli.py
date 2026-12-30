# -*- coding: utf-8 -*-
"""门禁：团队模板可见性·CLI 全链（2026-08-19「一键存为团队模板（管理员可设可见性）」兑现轮）。
真驱动 cli.cmd_rpa 的 templates/save-template/instantiate/set-template-visibility 子命令，钉住：
① 存模板默认全员可见；「仅管理员可见」普通用户传了引擎侧也如实拒（双闸·后端 400 前先到这里）；
② 普通用户列表整条不见 admin 模板；拿 ID 猜 instantiate/get 同一句中文拒（防猜 ID）；
③ 改可见性口非管理员拒；管理员切全员↔仅管理员来回真落盘；
④ 模板进团队库（管理员工作区）、实例化出的流程落在请求者自己的工作区。
全程隔离 OWLAGENT_APP_DATA 在临时目录，绝不碰 ~/.owlagent 真实数据。
"""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest

from owlagent_engine import cli


class TestTplVisibilityCli(unittest.TestCase):
    def test_full_chain(self):
        with tempfile.TemporaryDirectory() as td:
            old_env = os.environ.get("OWLAGENT_APP_DATA")
            os.environ["OWLAGENT_APP_DATA"] = td
            try:
                def drive(sub, payload):
                    sys.stdin = io.StringIO(json.dumps(payload))
                    out = io.StringIO()
                    with contextlib.redirect_stdout(out):
                        ns = cli.build_parser().parse_args(["rpa", sub])
                        ns.func(ns)
                    ev = json.loads(out.getvalue().strip().splitlines()[-1])
                    return (True, ev.get("data")) if ev.get("type") == "result" else (False, ev.get("error", ""))

                ok, flow = drive("create", {
                    "name": "可见性CLI流程", "steps": [
                        {"id": "s1", "kind": "wait.timeout", "params": {"seconds": 0.1},
                         "success_check": {"not_empty": True}}]})
                self.assertTrue(ok, flow)
                fid = flow["id"]

                # ① 默认全员可见
                ok, tpl = drive("save-template", {"id": fid, "admin": True})
                self.assertTrue(ok, tpl)
                self.assertEqual(tpl["visibility"], "all")
                tid = tpl["id"]

                # ② 普通用户传 visibility=admin → 引擎侧如实拒（双闸）
                ok, err = drive("save-template", {"id": fid, "visibility": "admin", "admin": False})
                self.assertFalse(ok)
                self.assertIn("仅管理员可设", err)

                # ③ 管理员存 admin 模板 → 普通用户列表不见·猜 ID 详情/实例化中文拒
                ok, tpl2 = drive("save-template", {"id": fid, "visibility": "admin", "admin": True})
                self.assertTrue(ok, tpl2)
                self.assertEqual(tpl2["visibility"], "admin")
                tid2 = tpl2["id"]
                ok, lst = drive("templates", {"admin": False})
                self.assertTrue(ok)
                ids = [t["id"] for t in lst]
                self.assertIn(tid, ids, "全员模板普通用户照常见")
                self.assertNotIn(tid2, ids, "admin 模板对普通用户整条不出现")
                ok, err = drive("templates", {"id": tid2, "admin": False})
                self.assertFalse(ok)
                self.assertIn("仅管理员可见", err)
                ok, err = drive("instantiate", {"id": tid2, "admin": False})
                self.assertFalse(ok)
                self.assertIn("仅管理员可见", err)

                # ④ 改可见性口：非管理员拒·管理员来回切真落盘
                ok, err = drive("set-template-visibility", {"id": tid2, "visibility": "all", "admin": False})
                self.assertFalse(ok)
                self.assertIn("仅管理员可操作", err)
                ok, s = drive("set-template-visibility", {"id": tid2, "visibility": "all", "admin": True})
                self.assertTrue(ok, s)
                self.assertEqual(s["visibility"], "all")
                ok, lst = drive("templates", {"admin": False})
                self.assertIn(tid2, [t["id"] for t in lst], "切回全员后普通用户立即可见")

                # ⑤ 普通用户实例化全员模板成功·流程落自己工作区（模板库共用·流程归自己）
                ok, nf = drive("instantiate", {"id": tid, "admin": False, "ws": "bob"})
                self.assertTrue(ok, nf)
                ok, flows = drive("list", {"ws": "bob"})
                self.assertIn(nf["id"], [f["id"] for f in flows])
            finally:
                if old_env is None:
                    os.environ.pop("OWLAGENT_APP_DATA", None)
                else:
                    os.environ["OWLAGENT_APP_DATA"] = old_env


if __name__ == "__main__":
    unittest.main()
