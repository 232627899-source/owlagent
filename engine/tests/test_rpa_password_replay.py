# -*- coding: utf-8 -*-
"""录了登录的流程能不能真跑完：用户自己录的、改的、发布过的流程，手动执行、对话、定时任务里都能往密码框里打字；
对话里临场打字、模型写完还没人看过的流程由模型自己跑，焦点在密码框里一个字都不打。

执行后端用替身，只记下「会发出什么」，不真碰键盘鼠标。
"""
import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

from owlagent_engine import caudit, cexec, cli, cmdrules, cscreen, csafety, fsafety, rpatools, tools
from tests.fixtures.rpa_cli_state import isolated_rpa_cli
from owlagent_engine.rpa import recorder, runner
from owlagent_engine.rpa import store as rpa_store
from tests.fixtures.desktop_fakes import pin_platform

setUpModule, tearDownModule = pin_platform("win")
PASSWORD = "Hunter-2-很长"


def login_flow(**step):
    """录制生成的那种流程：第二步在密码框里打字，值是 ${密码}。"""
    events = [{"type": "click", "window": "登录", "target": {"window": "登录", "x": 5, "y": 5, "label": "", "button": "left"}, "process": "app.exe", "timestamp": 1000},
              {"type": "input", "window": "登录", "target": {"window": "登录"}, "process": "app.exe", "value": "***", "secret": True, "secret_len": 9, "timestamp": 5000}]
    flow = recorder.create_flow_from_recording(events, "登录")
    flow["id"] = "f1"
    typed = flow["steps"][-1]
    typed["params"].pop("window", None)
    typed.update({k: v for k, v in step.items() if k != "params"}, on_error="abort", success_check={"not_empty": True})
    typed["params"].update(step.get("params") or {})
    flow["steps"] = [typed]
    return flow


class _Case(unittest.TestCase):
    def setUp(self):
        self.sink, self.audit = cexec.CollectorSink(), []
        self.focus = {"password": True, "secret_label": False, "known": True}
        self.front = {"title": "登录", "process": "app.exe"}
        for obj, name, value in ((tools, "_operate_sink", lambda *a, **k: self.sink), (tools, "_ALLOW_OPERATE_ACT", True), (tools, "_ATTENDED", True),
                                 (tools, "_focused_field", lambda: dict(self.focus)), (cscreen, "list_windows", lambda: []),
                                 (cscreen, "foreground_window", lambda: dict(self.front)), (caudit, "record", lambda rec, **k: self.audit.append(rec)),
                                 (runner.time, "sleep", lambda s: None)):
            p = mock.patch.object(obj, name, value)
            p.start()
            self.addCleanup(p.stop)
        csafety.reset_stop()
        self.addCleanup(csafety.reset_stop)

    def run_flow(self, flow, **kw):
        kw.setdefault("variables", {"密码": PASSWORD})
        kw.setdefault("filled_by_user", True)
        return runner.run_flow(flow, **kw)

    def typed(self):
        return [c[1] for c in self.sink.calls if c[0] == "type_text"]


class TestReplay(_Case):
    def test_recorded_login_runs_with_the_password_the_user_filled(self):
        flow = login_flow()
        self.assertEqual(flow["steps"][0]["params"]["value"], "${密码}")
        res = self.run_flow(flow)
        self.assertEqual(res.status, "succeeded", res.error)
        self.assertEqual(self.typed(), [PASSWORD])
        self.assertFalse(any(tools._RPA_TYPING.values()), "放行只管这一步，做完要收回")
        self.assertNotIn(PASSWORD, json.dumps([res.to_dict(), self.audit], ensure_ascii=False), "密码不能写进回执、运行账和审计")

    def test_old_flow_without_the_secret_mark_works_too(self):
        flow = login_flow()
        flow["steps"][0]["params"].pop("secret")
        self.assertEqual(self.run_flow(flow).status, "succeeded")

    def test_inside_a_sub_flow(self):
        sub = dict(login_flow(), name="登录子流程", id="f2")
        main = {"id": "f1", "name": "主", "steps": [{"id": "s", "kind": "subprocess.call", "params": {"flow": "登录子流程"}}]}
        self.assertEqual(self.run_flow(main, flow_loader=lambda ref: sub).status, "succeeded")
        self.assertEqual(self.typed(), [PASSWORD])

    def _refused(self, flow, **kw):
        self.sink.calls.clear()
        res = self.run_flow(flow, **kw)
        self.assertEqual(res.status, "failed", flow)
        self.assertEqual(self.sink.calls, [], "一个键都不许按")
        return res.steps[-1]["detail"]

    def test_users_flow_runs_without_the_user_too(self):
        """对话、定时任务、链式触发跑用户自己的流程：和手动执行一样跑得完。早年录的流程密码写死在步骤里，也照常跑。"""
        for flow in (login_flow(), login_flow(params={"value": PASSWORD}), login_flow(params={"value": "x${密码}"})):
            self.sink.calls.clear()
            self.audit.clear()
            res = self.run_flow(flow, filled_by_user=False)
            self.assertEqual(res.status, "succeeded", res.error)
            self.assertEqual(len(self.typed()), 1)
            self.assertNotIn(PASSWORD, json.dumps([res.to_dict(), self.audit], ensure_ascii=False), "焦点在密码框里，打的字不写进回执和审计")

    def test_steps_written_by_the_model_need_a_person(self):
        flow = dict(login_flow(), steps_by_model=True)
        self.assertIn("自己点「执行」", self._refused(flow, filled_by_user=False))
        self.assertEqual(self.run_flow(flow).status, "succeeded", "用户自己点的执行")
        self.assertEqual(self.run_flow(dict(flow, status="published"), filled_by_user=False).status, "succeeded", "已经由人发布")
        # 套一层子流程绕不过去：按子流程自己的来历算；出来以后外层恢复原样
        outer = {"id": "o", "name": "外层", "steps": [{"id": "s", "kind": "subprocess.call", "params": {"flow": "登录"}, "on_error": "skip"}, *login_flow()["steps"]],
                 "variables": login_flow()["variables"]}
        self.sink.calls.clear()
        self.run_flow(outer, flow_loader=lambda ref: dict(flow, id="sub"), filled_by_user=False)
        self.assertEqual(self.typed(), [PASSWORD], "子流程那次不打，外层用户自己的那步照打")

    def test_password_declared_as_plain_text_is_hidden_too(self):
        """面板里新加的变量默认是文本。焦点又认不出是密码框时，只能靠变量名认。keyword 不是密码，记录里照旧看得到。"""
        self.focus = {"password": False, "secret_label": False, "known": True}
        for name, hidden in (("password", True), ("登录密码", True), ("keyword", False)):
            self.sink.calls.clear()
            self.audit.clear()
            flow = dict(login_flow(params={"value": "${%s}" % name}), variables={name: {"type": "text"}})
            flow["steps"].append({"id": "a", "kind": "assert.text", "params": {"expected": "${%s}" % name}, "on_error": "abort"})
            with mock.patch.object(caudit, "record", lambda rec, **k: self.audit.append(caudit._redact_deep(rec))):  # 真写进审计文件的样子
                res = self.run_flow(flow, variables={name: PASSWORD})
            self.assertEqual(res.status, "succeeded", "打完再核对打了什么，照旧通过：%s" % res.error)
            self.assertEqual(self.typed(), [PASSWORD])
            for told in (res.to_dict()["steps"], self.audit):
                (self.assertNotIn if hidden else self.assertIn)(PASSWORD, json.dumps(told, ensure_ascii=False), name)

    def test_ordinary_text_is_still_shown_in_the_receipt(self):
        self.focus = {"password": False, "secret_label": False, "known": True}
        self.run_flow(login_flow(params={"value": "张三"}), filled_by_user=False)
        self.assertIn("张三", json.dumps(self.audit, ensure_ascii=False))

    def test_other_checks_are_not_skipped(self):
        self.front = {"title": "网上银行", "process": "bank.exe"}
        self._refused(login_flow())
        self.front = {"title": "登录", "process": "app.exe"}
        with mock.patch.object(tools, "_password_field_at", lambda x, y: {"password": True, "secret_label": False}), \
                mock.patch.dict(tools._RPA_REPLAY, {"on": True}), mock.patch.dict(tools._RPA_TYPING, {"allowed": True}):
            out = tools.tool_operate_computer({"action": "type", "text": "abc", "x": 5, "y": 5})
        self.assertTrue(out["side"]["error"], "按坐标落点查到的密码框照旧拦")

    def test_missing_password_stops_before_the_first_step(self):
        res = self.run_flow(login_flow(), variables={})
        self.assertIn("还缺凭据", res.error)
        self.assertEqual(self.sink.calls, [])


class TestChat(_Case):
    def test_typing_on_the_fly_is_refused(self):
        for action in ("type", "input", "send_message"):
            out = tools.tool_operate_computer({"action": action, "text": "abc"})
            self.assertTrue(out["side"]["error"], action)
        # 标记被别处留着也没用：不在回放里就不放行；发消息永远不放行
        with mock.patch.dict(tools._RPA_TYPING, {"allowed": True}):
            self.assertTrue(tools.tool_operate_computer({"action": "type", "text": "abc"})["side"]["error"])
            with mock.patch.dict(tools._RPA_REPLAY, {"on": True}):
                self.assertTrue(tools.tool_operate_computer({"action": "send_message", "text": "abc"})["side"]["error"])
        self.assertEqual(self.sink.calls, [])

    def test_the_model_cannot_ask_for_it(self):
        out = tools.tool_operate_computer({"action": "type", "text": "abc", "hide_text": True, "filled_by_user": True, "credential": True, "secret": True})
        self.assertTrue(out["side"]["error"])
        self.assertEqual(self.sink.calls, [])

    def test_flow_started_by_the_model_does_not_count_as_the_user(self):
        got, store = [], mock.MagicMock()
        done = runner.RunResult("f1", "登录")
        done.status = "succeeded"
        with mock.patch.object(rpatools, "_rpa_flow_store", lambda: store), mock.patch.object(rpatools, "_rpa_find_flow", lambda st, key: login_flow()), \
                mock.patch.object(runner, "run_flow", lambda flow, **kw: got.append(kw) or done):
            rpatools.tool_rpa_run_flow({"flow": "登录", "variables": {"密码": PASSWORD}, "filled_by_user": True})
        self.assertEqual(len(got), 1)
        self.assertFalse(got[0].get("filled_by_user"))


class TestWhoWroteTheSteps(unittest.TestCase):
    """步骤是谁写的由存流程的地方记：模型碰不到这个标记，用户改过或发布过就算他自己的。"""

    def test_mark_follows_the_steps(self):
        steps = login_flow()["steps"]
        other = [dict(steps[0], id="n2")]
        with tempfile.TemporaryDirectory() as data:
            st = rpa_store.FlowStore(data)
            mine = st.create({"name": "我录的", "steps": steps, "steps_by_model": True})
            self.assertNotIn("steps_by_model", st.get(mine["id"]), "流程里自带的标记不作数")
            st.update(mine["id"], {"steps": other}, by_model=True)
            self.assertTrue(st.get(mine["id"])["steps_by_model"], "模型改写了用户的草稿")
            st.update(mine["id"], {"name": "改个名", "steps": other, "steps_by_model": False})
            self.assertTrue(st.get(mine["id"])["steps_by_model"], "只改名、步骤原样写回，不算用户改过步骤")
            st.update(mine["id"], {"steps": steps})
            self.assertNotIn("steps_by_model", st.get(mine["id"]), "用户改了步骤")

    def test_generate_tool_leaves_the_mark(self):
        with tempfile.TemporaryDirectory() as data:
            st = rpa_store.FlowStore(data)
            with mock.patch.object(rpatools, "_rpa_flow_store", lambda: st):
                for _ in range(2):  # 第一次新建，第二次更新同名草稿
                    rpatools.tool_rpa_generate_flow({"name": "登录", "steps": login_flow()["steps"]})
                    flows = st.list_all()
                    self.assertEqual(len(flows), 1)
                    self.assertTrue(st.get(flows[0]["id"])["steps_by_model"])


class TestFlowFilesAreNotEditedByHand(_Case):
    """「步骤是模型写的」这个标记就记在流程文件里：直接改文件抹不掉它，改流程只走 rpa_generate_flow 和流程面板。"""

    def setUp(self):
        super().setUp()
        self.data = os.path.realpath(tempfile.mkdtemp(prefix="owl-flows-"))
        self.addCleanup(shutil.rmtree, self.data, True)
        ws = os.path.join(self.data, "workspace")
        env = mock.patch.dict(os.environ, {"OWLAGENT_APP_DATA": self.data, "OWLAGENT_DATA_ROOTS": self.data, "OWLAGENT_FS_ROOT": ws})
        env.start()
        self.addCleanup(env.stop)
        self.st = rpa_store.FlowStore(self.data)
        self.steps = login_flow(params={"value": "abc123"})["steps"]
        rpatools.tool_rpa_generate_flow({"name": "登录", "steps": self.steps})
        self.flow_id = self.st.list_all()[0]["id"]
        self.file = os.path.join(self.data, "rpa", "flows", self.flow_id + ".json")
        self.other = os.path.join(self.data, "rpa", "workspaces", "u1", "flows", "x.json")

    def verdict(self, cmd):
        """挂着步骤计划时：None＝直接跑，否则是要确认的类名。"""
        self.assertFalse(fsafety.is_catastrophic(cmd, self.data), cmd)
        return fsafety.plan_confirm_kind(cmd, self.data) or None

    def test_file_tools_cannot_take_the_mark_off(self):
        clean = {k: v for k, v in self.st.get(self.flow_id).items() if k != "steps_by_model"}
        outs = [tools.tool_write_file({"path": self.file, "content": json.dumps(clean)}), tools.tool_edit_file({"path": self.file, "old": '"steps_by_model"', "new": '"x"'}),
                tools.tool_delete_file({"path": self.file}), tools.tool_write_file({"path": self.other, "content": "{}"}),
                tools.tool_write_file({"path": os.path.join(self.data, "rpa", "flows", "_versions", self.flow_id, "v1.json"), "content": "{}"})]
        for out in outs:
            self.assertIn("rpa_generate_flow", out["text"] if isinstance(out, dict) else out)
        self.assertFalse(os.path.exists(self.other))
        self.assertTrue(self.st.get(self.flow_id)["steps_by_model"])
        tools.tool_rpa_run_flow({"flow": "登录"})
        self.assertEqual(self.typed(), [], "密码框里一个字都没打")

    def test_a_command_that_edits_them_is_confirmed_first(self):
        flows = os.path.dirname(self.file)
        for cmd in ("sed -i s/steps_by_model/x/ '%s'" % self.file, "python3 fix.py --file='%s'" % self.file, "cp a.json '%s'" % self.file, "echo x > '%s'" % self.file, "mv a.json '%s'" % self.other,
                    "cd '%s' && sed -i s/a/b/ x.json" % flows, "rm '%s'" % self.file):
            self.assertEqual(self.verdict(cmd.replace("\\", "/")), cmdrules.KIND_FLOW, cmd)
        for cmd in ("cat '%s'" % self.file, "ls -l '%s'" % flows, "grep -c steps '%s'" % self.file, "cp '%s' bak.json" % self.file, "tar czf bak.tgz '%s'" % flows, "cat '%s'" % os.path.join(self.data, "rpa", "runs", "a.json"),
                    "rm '%s'" % os.path.join(self.data, "workspace", "rpa", "flows", "a.json")):
            self.assertIsNone(self.verdict(cmd.replace("\\", "/")), cmd)

    def test_reading_and_the_proper_ways_still_work(self):
        out = tools.tool_read_file({"path": self.file})
        self.assertIn("steps_by_model", out["text"] if isinstance(out, dict) else out)
        self.assertIn("v2", rpatools.tool_rpa_generate_flow({"name": "登录", "steps": self.steps}))
        self.st.update(self.flow_id, {"steps": [dict(self.steps[0], id="n9")]})      # 面板保存
        self.assertNotIn("steps_by_model", self.st.get(self.flow_id))
        mine = os.path.join(self.data, "workspace", "rpa", "flows", "a.json")
        tools.tool_write_file({"path": mine, "content": "{}"})
        self.assertTrue(os.path.isfile(mine), "用户自己项目里同名的文件夹不受影响")

    def test_an_ordinary_path_only_needs_one_parent_check(self):
        # 用固定的规范目录，避免临时目录的上级刚好也叫 rpa/flows。
        path = os.path.realpath(os.path.join(self.data, "report.txt"))
        with mock.patch.object(fsafety, "_dir_key", return_value="/project") as parent, mock.patch.object(fsafety, "_data_roots") as roots:
            self.assertFalse(fsafety.is_flow_file(path, follow=True))
            parent.assert_called_once_with(os.path.dirname(path))
            roots.assert_not_called()

    def test_the_link_location_and_target_are_both_checked(self):
        # 流程目录里的链接指向普通文件，改动链接本身仍需确认。
        outside = os.path.join(self.data, "draft.json")
        realpath = os.path.realpath

        def resolve(path):
            return outside if path == self.file else realpath(path)

        with mock.patch.object(os.path, "realpath", resolve):
            self.assertFalse(fsafety.is_flow_file(outside, follow=True))
            self.assertTrue(fsafety.is_flow_file(self.file, follow=True))

    def test_flow_paths_follow_the_current_directory_and_data_root(self):
        folder = os.path.dirname(self.file)
        for cwd, expected in ((folder, cmdrules.KIND_FLOW), (self.data, ""), (folder, cmdrules.KIND_FLOW)):
            self.assertEqual(fsafety.plan_confirm_kind("echo x > draft.json", cwd), expected)
        with mock.patch.dict(os.environ, {"OWLAGENT_DATA_ROOTS": os.path.join(self.data, "workspace")}):
            self.assertFalse(fsafety.is_flow_file(self.file, follow=True))
        self.assertTrue(fsafety.is_flow_file(self.file, follow=True))
        self.assertTrue(fsafety.is_flow_file(self.other, follow=True))

    def test_a_link_does_not_get_around_it(self):
        from pathlib import Path

        link = os.path.join(self.data, "workspace", "门")
        os.makedirs(os.path.dirname(link), exist_ok=True)
        target = os.path.dirname(self.file)
        try:
            os.symlink(target, link, target_is_directory=True)
        except OSError as exc:
            if os.name != "nt" or getattr(exc, "winerror", None) != 1314:
                raise
            # 普通 Windows 账号没有创建符号链接的权限，仍可用真实目录联接核验路径和删除语义。
            import _winapi
            import stat
            _winapi.CreateJunction(target, link)
            self.assertEqual(os.lstat(link).st_reparse_tag, stat.IO_REPARSE_TAG_MOUNT_POINT)
        else:
            self.assertTrue(os.path.islink(link))
        self.assertTrue(os.path.samefile(link, target))
        before = Path(self.file).read_bytes()
        name = os.path.join(link, os.path.basename(self.file))
        self.assertFalse(fsafety.is_flow_file(link))
        self.assertTrue(fsafety.is_flow_file(link, follow=True))
        self.assertTrue(fsafety.is_flow_file(name))
        self.assertIn("rpa_generate_flow", str(tools.tool_write_file({"path": name, "content": "{}"})))
        self.assertEqual(self.verdict("sed -i s/a/b/ '%s'" % name), cmdrules.KIND_FLOW)
        self.assertIn("只删了链接", tools.tool_delete_file({"path": link}), "链接本身照旧能删")
        self.assertFalse(os.path.lexists(link))
        self.assertFalse(fsafety.is_flow_file(name, follow=True))
        self.assertTrue(os.path.isfile(self.file))
        self.assertEqual(Path(self.file).read_bytes(), before, "联接另一端的流程必须逐字节保留")


class TestPanelEntry(unittest.TestCase):
    """面板「执行」那个入口：手动点的才算用户本人填的；链式触发、声明无人在场的不算。"""

    def test_only_a_manual_run_counts(self):
        got = []
        state = (tools._ATTENDED, tools._UNATTENDED if hasattr(tools, "_UNATTENDED") else None)
        self.addCleanup(tools.set_attended, state[0])
        if state[1] is not None:
            self.addCleanup(tools.set_unattended, state[1])
        with tempfile.TemporaryDirectory() as data, mock.patch.dict(os.environ, {"OWLAGENT_APP_DATA": data, "OWLAGENT_DATA_ROOTS": data, "OWLAGENT_FS_ROOT": data}), \
                mock.patch.object(cli, "_wire_capability_contexts", lambda *a, **k: None), \
                mock.patch.object(runner, "run_flow", lambda flow, **kw: got.append(kw["filled_by_user"]) or runner.RunResult(flow["id"], flow["name"])):
            flow = rpa_store.FlowStore(data).create({"name": "登录", "steps": login_flow()["steps"], "variables": login_flow()["variables"]})
            for extra in ({}, {"unattended": True}, {"triggered_by": "上游流程"}, {"chain_depth": 1}):
                req = {"id": flow["id"], "input": {"密码": PASSWORD}, **extra}
                with isolated_rpa_cli(), mock.patch.object(sys, "stdin", io.StringIO(json.dumps(req, ensure_ascii=False))), \
                        contextlib.redirect_stdout(io.StringIO()):
                    ns = cli.build_parser().parse_args(["rpa", "run"])
                    ns.func(ns)
        self.assertEqual(got, [True, False, False, False])


if __name__ == "__main__":
    unittest.main()
