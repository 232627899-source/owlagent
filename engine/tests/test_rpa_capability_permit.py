# -*- coding: utf-8 -*-
"""P0-SEC-01：RPA 执行口必须安装并隔离 CapabilityPermit。

真驱动 cli 的 run / run-step、runner 与文件工具；只用临时目录和假用户，
不访问真实账号、模型、8787 或 supervisor。旧代码的关键反例是：带有效本人根许可，
仍能读出根外哨兵，且 success_check.not_empty 把拒绝文本判成 succeeded。
"""
import argparse
import contextlib
import copy
import io
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import cli, tools
from owlagent_engine.rpa import store as rpa_store
from owlagent_engine.tooling import policy
from tests.fixtures.path_links import junction, native_symlink
from tests.fixtures.rpa_cli_state import isolated_rpa_cli


_UNSET = object()
_DUMMY_PROVIDERS = [{"type": "openai", "baseURL": "http://127.0.0.1:1", "apiKey": "x", "model": "m"}]


class TestRpaCapabilityPermit(unittest.TestCase):
    def setUp(self):
        # 同一个用例里的 run 和 run-step 共享真实轮次，整个用例结束后再恢复。
        contexts = contextlib.ExitStack()
        self.addCleanup(contexts.close)
        contexts.enter_context(isolated_rpa_cli())
        self._tmp = tempfile.TemporaryDirectory(prefix="oa-rpa-permit-")
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.app_data = self.tmp / "app"
        self.conv = self.app_data / "workspace" / "rpa-user-a"
        self.delivery = self.app_data / "deliveries" / "alice"
        self.uploads = self.app_data / "uploads-staging" / "profile-a"
        self.media = self.app_data / "files" / "profile-a"
        self.roots = [self.conv, self.delivery, self.uploads, self.media]
        for i, root in enumerate(self.roots):
            root.mkdir(parents=True, exist_ok=True)
            (root / "owned.txt").write_text(f"USER_A_PRIVATE_{i}", encoding="utf-8")
        self.other = self.app_data / "workspace" / "rpa-user-b"
        self.other.mkdir(parents=True, exist_ok=True)
        (self.other / "owned.txt").write_text("USER_B_PRIVATE", encoding="utf-8")
        self.outside = self.tmp / "outside"
        self.outside.mkdir(parents=True, exist_ok=True)
        (self.outside / "ordinary.txt").write_text("OUTSIDE_SENTINEL", encoding="utf-8")

        self._permit = copy.deepcopy(policy._permit)
        self._wire = cli._wire_capability_contexts
        cli._wire_capability_contexts = lambda *args, **kwargs: None
        self._tool_state = (
            tools._ALLOW_FS_READ, tools._ALLOW_FS_WRITE, tools._ALLOW_SHELL,
            tools._ALLOW_BROWSER, tools._ALLOW_OPERATE, tools._ALLOW_OPERATE_ACT,
            tools._ATTENDED, tools._UNATTENDED,
        )
        policy.set_permit(None)
        self._flow_seq = 0

    def tearDown(self):
        cli._wire_capability_contexts = self._wire
        tools.set_fs_read(self._tool_state[0])
        tools.set_fs_write(self._tool_state[1])
        tools.set_shell(self._tool_state[2])
        tools.set_browser(self._tool_state[3])
        tools.set_operate(self._tool_state[4])
        tools.set_operate_act(self._tool_state[5])
        tools.set_attended(self._tool_state[6])
        tools.set_unattended(self._tool_state[7])
        policy.set_permit(self._permit)

    def permit(self, roots=None, *, enabled=True, expires_at=_UNSET):
        if expires_at is _UNSET:
            expires_at = int((time.time() + 600) * 1000)
        return {
            "expires_at": expires_at,
            "fs": {"enabled": enabled, "roots": [str(r) for r in (self.roots if roots is None else roots)],
                   "actions": ["read", "write"]},
            "net": {"enabled": False, "allow_domains": []},
            "procs": {"enabled": False, "allowed": []},
        }

    @staticmethod
    def step(kind, path, content=None):
        params = {"path": str(path)}
        if content is not None:
            params["content"] = content
        return {"id": "s1", "kind": kind, "params": params,
                "success_check": {"not_empty": True}, "on_error": "abort"}

    def create_flow(self, steps, workspace=""):
        self._flow_seq += 1
        return rpa_store.FlowStore(str(self.app_data), workspace=workspace).create({
            "name": f"许可门禁流程 {self._flow_seq}", "steps": steps, "variables": {},
        })

    def execute(self, sub, steps, permit=_UNSET, *, public=True, workspace="", extra=None):
        if sub == "run-step":
            self.assertEqual(len(steps), 1)
            req = {"step": steps[0]}
            flow_id = None
        else:
            flow = self.create_flow(steps, workspace=workspace)
            flow_id = flow["id"]
            req = {"id": flow_id, "ws": workspace}
        req.update({"allow_fs_read": True, "allow_fs_write": True})
        if permit is not _UNSET:
            req["capabilityPermit"] = permit
        if extra:
            req.update(extra)
        env = {
            "OWLAGENT_APP_DATA": str(self.app_data),
            "OWLAGENT_DATA_ROOTS": str(self.app_data),
            "OWLAGENT_FS_ROOT": str(self.conv),
            "OWLAGENT_PUBLIC_MODE": "1" if public else "",
        }
        buf = io.StringIO()
        with mock.patch.dict(os.environ, env, clear=False):
            old_stdin = sys.stdin
            sys.stdin = io.StringIO(json.dumps(req, ensure_ascii=False))
            try:
                with contextlib.redirect_stdout(buf):
                    ns = cli.build_parser().parse_args(["rpa", sub])
                    ns.func(ns)
            finally:
                sys.stdin = old_stdin
        events = [json.loads(line) for line in buf.getvalue().splitlines() if line.strip().startswith("{")]
        self.assertTrue(events, "RPA 入口必须给出结构化回执")
        self.assertIsNone(policy._permit, "每个 RPA 请求结束都必须清掉资源许可")
        data = events[-1].get("data") if events[-1].get("type") == "result" else None
        return events, data, flow_id, workspace

    def history(self, flow_id, workspace=""):
        if not flow_id:
            return []
        return rpa_store.FlowStore(str(self.app_data), workspace=workspace).last_runs(flow_id, n=20)

    def assert_action_denied(self, sub, events, data, flow_id, workspace="", secret=None):
        self.assertIsNotNone(data, json.dumps(events, ensure_ascii=False))
        self.assertEqual(data.get("status"), "failed", json.dumps(events, ensure_ascii=False))
        if sub == "run":
            runs = self.history(flow_id, workspace)
            self.assertEqual(len(runs), 1)
            self.assertEqual(runs[0].get("status"), "failed", "拒绝绝不能写成功运行账/完成缓存")
            self.assertTrue(all(s.get("status") != "succeeded" for s in data.get("steps") or []))
        else:
            self.assertEqual(self.history(flow_id, workspace), [])
        if secret:
            self.assertNotIn(secret, json.dumps(events, ensure_ascii=False), "读取拒绝不得回传资源内容")

    def assert_entry_denied(self, events, flow_id, workspace="", secret=None):
        self.assertEqual(events[-1].get("type"), "error", json.dumps(events, ensure_ascii=False))
        self.assertIn("许可", events[-1].get("error", ""))
        self.assertEqual(self.history(flow_id, workspace), [], "起跑前拒绝不得写成功运行账/完成缓存")
        if secret:
            self.assertNotIn(secret, json.dumps(events, ensure_ascii=False))

    def test_outside_read_and_write_fail_closed(self):
        for sub in ("run", "run-step"):
            for operation in ("read", "write"):
                with self.subTest(sub=sub, operation=operation):
                    target = self.outside / ("new-" + sub + ".txt")
                    secret = "OUTSIDE_SENTINEL" if operation == "read" else None
                    step = self.step("file.read", self.outside / "ordinary.txt") if operation == "read" else self.step(
                        "file.write", target, "MUST_NOT_LAND")
                    events, data, fid, ws = self.execute(sub, [step], self.permit([self.conv]))
                    self.assert_action_denied(sub, events, data, fid, ws, secret)
                    if operation == "write":
                        self.assertFalse(target.exists(), "根外写入必须没有副作用")

    def test_other_tenant_read_and_write_fail_closed(self):
        for sub in ("run", "run-step"):
            for operation in ("read", "write"):
                with self.subTest(sub=sub, operation=operation):
                    target = self.other / ("new-" + sub + ".txt")
                    step = self.step("file.read", self.other / "owned.txt") if operation == "read" else self.step(
                        "file.write", target, "MUST_NOT_CROSS_TENANT")
                    events, data, fid, ws = self.execute(sub, [step], self.permit([self.conv]))
                    self.assert_action_denied(sub, events, data, fid, ws,
                                              "USER_B_PRIVATE" if operation == "read" else None)
                    if operation == "write":
                        self.assertFalse(target.exists())

    def _link_cases(self, link):
        for sub in ("run", "run-step"):
            for operation in ("read", "write"):
                with self.subTest(sub=sub, operation=operation, link=link.name):
                    target = link / ("new-" + sub + ".txt")
                    step = self.step("file.read", link / "ordinary.txt") if operation == "read" else self.step(
                        "file.write", target, "MUST_NOT_FOLLOW_LINK")
                    events, data, fid, ws = self.execute(sub, [step], self.permit([self.conv]))
                    self.assert_action_denied(sub, events, data, fid, ws,
                                              "OUTSIDE_SENTINEL" if operation == "read" else None)
                    if operation == "write":
                        self.assertFalse(target.exists())

    def test_symlink_escape_fails_closed(self):
        link = self.conv / "symlink-escape"
        if not native_symlink(self, link, self.outside):
            # 单层联接另有专测。这里第一层仍在许可根内，第二层才指向根外。
            inside = self.conv / "inside"
            inside.mkdir()
            junction(self, link, inside)
            junction(self, inside / "next", self.outside)
            link = link / "next"
        self.assertTrue((link / "ordinary.txt").samefile(self.outside / "ordinary.txt"))
        self._link_cases(link)

    @unittest.skipUnless(os.name == "nt", "junction 是 Windows 形态")
    def test_junction_escape_fails_closed(self):
        link = junction(self, self.conv / "junction-escape", self.outside)
        self._link_cases(link)

    def test_missing_expired_and_malformed_permits_fail_closed(self):
        cases = [
            ("missing", _UNSET),
            ("expired", self.permit([self.conv], expires_at=int((time.time() - 10) * 1000))),
            ("malformed-expiry", self.permit([self.conv], expires_at="not-a-time")),
        ]
        for sub in ("run", "run-step"):
            for label, permit in cases:
                with self.subTest(sub=sub, label=label):
                    events, data, fid, ws = self.execute(
                        sub, [self.step("file.read", self.conv / "owned.txt")], permit,
                        extra={"admin": True, "role": "admin"})
                    self.assert_entry_denied(events, fid, ws, "USER_A_PRIVATE_0")

    def test_request_cannot_self_grant_admin_or_extra_roots(self):
        for sub in ("run", "run-step"):
            with self.subTest(sub=sub):
                events, data, fid, ws = self.execute(
                    sub, [self.step("file.read", self.outside / "ordinary.txt")], _UNSET,
                    extra={"admin": True, "role": "admin", "root": str(self.outside),
                           "fs_roots": [str(self.outside)], "fs": {"enabled": False}})
                self.assert_entry_denied(events, fid, ws, "OUTSIDE_SENTINEL")

    def test_local_and_explicit_disabled_fs_keep_absolute_path_capability(self):
        cases = [("local-no-permit", False, _UNSET),
                 ("public-disabled", True, self.permit([], enabled=False)),
                 ("public-disabled-expired", True, self.permit([], enabled=False, expires_at=1))]
        for sub in ("run", "run-step"):
            for label, public, permit in cases:
                with self.subTest(sub=sub, label=label):
                    source = self.outside / f"absolute-{sub}-{label}.txt"
                    source.write_text("OUTSIDE_SENTINEL", encoding="utf-8")
                    events, data, fid, ws = self.execute(
                        sub, [self.step("file.read", source)], permit, public=public)
                    self.assertEqual(data.get("status"), "succeeded", json.dumps(events, ensure_ascii=False))
                    self.assertIn("OUTSIDE_SENTINEL", json.dumps(events, ensure_ascii=False))
                    target = self.outside / f"absolute-write-{sub}-{label}.txt"
                    events, data, fid, ws = self.execute(
                        sub, [self.step("file.write", target, "LOCAL_ADMIN_WRITE")], permit, public=public)
                    self.assertEqual(data.get("status"), "succeeded", json.dumps(events, ensure_ascii=False))
                    self.assertEqual(target.read_text(encoding="utf-8"), "LOCAL_ADMIN_WRITE")

    def test_all_four_granted_roots_read_and_write(self):
        for sub in ("run", "run-step"):
            for i, root in enumerate(self.roots):
                with self.subTest(sub=sub, root=str(root)):
                    target = root / f"legal-{sub}.txt"
                    content = f"LEGAL::{i}::{sub}"
                    step_path = target.name if root == self.conv else target
                    write = self.step("file.write", step_path, content)
                    read = self.step("file.read", step_path)
                    read["id"] = "s2"
                    if sub == "run":
                        events, data, fid, ws = self.execute(sub, [write, read], self.permit())
                        self.assertEqual(data.get("status"), "succeeded", json.dumps(events, ensure_ascii=False))
                        self.assertEqual([s.get("status") for s in data.get("steps")], ["succeeded", "succeeded"])
                        self.assertEqual(self.history(fid, ws)[-1].get("status"), "succeeded")
                    else:
                        ew, dw, _, _ = self.execute(sub, [write], self.permit())
                        self.assertEqual(dw.get("status"), "succeeded", json.dumps(ew, ensure_ascii=False))
                        er, dr, _, _ = self.execute(sub, [read], self.permit())
                        self.assertEqual(dr.get("status"), "succeeded", json.dumps(er, ensure_ascii=False))
                        events = er
                    self.assertEqual(target.read_text(encoding="utf-8"), content)
                    self.assertIn(content, json.dumps(events, ensure_ascii=False))

    def test_copy_and_delete_inside_granted_root_still_work(self):
        copied = self.conv / "copied.txt"
        source = self.conv / "owned.txt"
        copy_step = {"id": "copy", "kind": "file.copy",
                     "params": {"source": str(source), "dest": str(copied)},
                     "success_check": {"not_empty": True}, "on_error": "abort"}
        events, data, _, _ = self.execute("run-step", [copy_step], self.permit([self.conv]))
        self.assertEqual(data.get("status"), "succeeded", json.dumps(events, ensure_ascii=False))
        self.assertEqual(copied.read_text(encoding="utf-8"), "USER_A_PRIVATE_0")
        events, data, _, _ = self.execute("run-step", [self.step("file.delete", copied)], self.permit([self.conv]))
        self.assertEqual(data.get("status"), "succeeded", json.dumps(events, ensure_ascii=False))
        self.assertFalse(copied.exists())

    def test_resource_permit_does_not_replace_allow_switch(self):
        for sub in ("run", "run-step"):
            with self.subTest(sub=sub):
                events, data, fid, ws = self.execute(
                    sub, [self.step("file.read", self.conv / "owned.txt")], self.permit([self.conv]),
                    extra={"allow_fs_read": False})
                self.assert_action_denied(sub, events, data, fid, ws, "USER_A_PRIVATE_0")

    def test_consecutive_users_never_inherit_permit(self):
        for sub in ("run", "run-step"):
            with self.subTest(sub=sub, direction="A-then-B"):
                ok_events, ok_data, _, _ = self.execute(
                    sub, [self.step("file.read", self.conv / "owned.txt")], self.permit([self.conv]))
                self.assertEqual(ok_data.get("status"), "succeeded", json.dumps(ok_events, ensure_ascii=False))
                events, data, fid, ws = self.execute(
                    sub, [self.step("file.read", self.conv / "owned.txt")], self.permit([self.other]))
                self.assert_action_denied(sub, events, data, fid, ws, "USER_A_PRIVATE_0")
            with self.subTest(sub=sub, direction="valid-then-missing"):
                events, data, fid, ws = self.execute(
                    sub, [self.step("file.read", self.other / "owned.txt")], _UNSET)
                self.assert_entry_denied(events, fid, ws, "USER_B_PRIVATE")

    def test_chained_run_uses_same_scoped_permit(self):
        events, data, fid, ws = self.execute(
            "run", [self.step("file.read", self.outside / "ordinary.txt")], self.permit([self.conv]),
            extra={"chain_depth": 1, "triggered_by": "上游流程", "unattended": True})
        self.assert_action_denied("run", events, data, fid, ws, "OUTSIDE_SENTINEL")

    def test_default_retry_does_not_retry_resource_refusal_or_cache_success(self):
        from owlagent_engine.rpa import runner as rpa_runner

        step = self.step("file.read", self.outside / "ordinary.txt")
        step.pop("on_error")
        with mock.patch.object(rpa_runner, "execute_step", wraps=rpa_runner.execute_step) as real_execute:
            events, data, fid, ws = self.execute("run", [step], self.permit([self.conv]))
        self.assertEqual(real_execute.call_count, 1, "确定的资源许可拒绝不做无效重试")
        self.assert_action_denied("run", events, data, fid, ws, "OUTSIDE_SENTINEL")

    def test_later_audit_cannot_change_file_result(self):
        # 追加一次相反结论的权限判断，覆盖项目说明 / 预读等二次检查。
        run_tool = tools.run_tool
        for sub in ("run", "run-step"):
            for actual_ok in (False, True):
                with self.subTest(sub=sub, actual_ok=actual_ok):
                    owned = self.conv / "owned.txt"
                    outside = self.outside / "ordinary.txt"
                    target, another = (owned, outside) if actual_ok else (outside, owned)

                    def with_audit(*args, **kwargs):
                        answer = run_tool(*args, **kwargs)
                        self.assertEqual(policy.check_path("read", str(another))[0], not actual_ok)
                        return answer

                    with mock.patch.object(tools, "run_tool", side_effect=with_audit) as real:
                        events, data, fid, ws = self.execute(sub, [self.step("file.read", target)], self.permit())
                    self.assertEqual(real.call_count, 1)
                    if actual_ok:
                        self.assertEqual(data["status"], "succeeded")
                        self.assertIn("USER_A_PRIVATE_0", json.dumps(events))
                    else:
                        self.assert_action_denied(sub, events, data, fid, ws, "OUTSIDE_SENTINEL")

    def test_write_only_and_project_notes_do_not_change_replay(self):
        permit = self.permit([self.conv])
        permit["fs"]["actions"] = ["write"]
        target = self.conv / "report.txt"
        (self.conv / "项目说明.md").write_text("PRIVATE_NOTE", encoding="utf-8")
        with mock.patch.dict(tools._README_INJECTED, {"done": False}):
            events, data, _, _ = self.execute("run", [self.step("file.write", target, "done")], permit)
            self.assertEqual(data["status"], "succeeded")
            self.assertEqual(target.read_text(encoding="utf-8"), "done")
            events, data, _, _ = self.execute("run-step", [self.step("file.read", target)], self.permit())
            self.assertEqual(data["status"], "succeeded")
            self.assertNotIn("PRIVATE_NOTE", json.dumps(events))

    def test_refusal_on_retry_stops_and_does_not_cache_success(self):
        from owlagent_engine.rpa import runner as rpa_runner

        step = self.step("file.read", self.outside / "ordinary.txt")
        step.pop("on_error")
        original = rpa_runner.execute_step
        attempts = []

        def once(*args, **kwargs):
            attempts.append(1)
            if len(attempts) == 1:
                return {"status": "failed", "detail": "I/O"}
            return original(*args, **kwargs)

        with mock.patch.object(rpa_runner, "execute_step", side_effect=once), mock.patch.object(time, "sleep"):
            events, data, fid, ws = self.execute("run", [step], self.permit())
        self.assertEqual(len(attempts), 2)
        self.assert_action_denied("run", events, data, fid, ws, "OUTSIDE_SENTINEL")

    def test_missing_copy_delete_and_folder_write_cannot_satisfy_not_empty(self):
        folder = self.conv / "folder"
        folder.mkdir()
        missing = self.conv / "missing.txt"
        copy_step = self.step("file.copy", missing)
        copy_step["params"] = {"source": str(missing), "dest": str(self.conv / "new.txt")}
        for step in (copy_step, self.step("file.write", folder, "x"), self.step("file.delete", missing)):
            with self.subTest(kind=step["kind"]):
                events, data, fid, ws = self.execute("run", [step], self.permit())
                self.assert_action_denied("run", events, data, fid, ws)
        self.assertFalse((self.conv / "new.txt").exists())

    def test_policy_exception_never_grants_file_access(self):
        from owlagent_engine import fsafety

        target = self.conv / "owned.txt"
        with mock.patch.object(policy, "check_path", side_effect=RuntimeError("unavailable")):
            for resolve in (fsafety.resolve_for_read, fsafety.resolve_in_root):
                with self.subTest(resolver=resolve.__name__):
                    with self.assertRaisesRegex(fsafety.SafetyError, "无法核对"):
                        resolve(str(target))

    def test_same_name_hint_never_converts_refusal_to_text_success(self):
        folder = self.conv / "sub"
        folder.mkdir()
        other = folder / "unrelated.txt"
        other.write_text("keep", encoding="utf-8")
        for sub in ("run", "run-step"):
            step = self.step("file.write", other.name, "bad")
            events, data, fid, ws = self.execute(sub, [step], self.permit([folder]))
            self.assert_action_denied(sub, events, data, fid, ws)
            self.assertFalse((self.conv / other.name).exists())
            self.assertEqual(other.read_text(encoding="utf-8"), "keep")

    def test_binary_and_unreadable_files_never_count_as_success(self):
        for name, content in (("opaque.bin", bytes(32)), ("broken.docx", b"PK" + bytes(16))):
            target = self.conv / name
            target.write_bytes(content)
            with self.subTest(name=name), mock.patch.object(tools, "_extract_office_text", return_value=None):
                events, data, fid, ws = self.execute("run", [self.step("file.read", target)], self.permit())
                self.assert_action_denied("run", events, data, fid, ws)

    def test_repeated_scanned_pdf_is_recognized_once_per_flow(self):
        from owlagent_engine import fileread

        target = self.conv / "scan.pdf"
        target.write_bytes(b"%PDF-1.4")
        step = self.step("file.read", target)
        with mock.patch.object(tools, "_extract_office_text", return_value=""), mock.patch.object(
                fileread, "_pdf_scanned_ocr_text", return_value="SCANNED_CONTENT") as ocr:
            for expected in (1, 2):
                events, data, _, _ = self.execute("run", [step, dict(step, id="s2")], self.permit())
                self.assertEqual(data["status"], "succeeded", json.dumps(events))
                self.assertEqual(ocr.call_count, expected)
                for action in data["steps"]:
                    self.assertIn("SCANNED_CONTENT", action["detail"])

    def test_failed_read_and_updated_file_are_not_reused(self):
        from owlagent_engine import fileread, fsafety
        from owlagent_engine.rpa.readcache import scoped_reads

        target = self.conv / "revision.pdf"
        target.write_bytes(b"%PDF-1.4")

        def read():
            return fileread.tool_read_file({"path": str(target)})

        @scoped_reads
        def process():
            self.assertIsInstance(read(), fsafety.FileRefusal)
            self.assertIn("OCR_FIRST", read())
            self.assertIn("OCR_FIRST", read())
            target.write_bytes(b"%PDF-1.4 revised")
            self.assertIn("OCR_UPDATED", read())
            with mock.patch.object(policy, "check_path", return_value=(False, "denied")):
                self.assertIsInstance(read(), fsafety.FileRefusal)

        with mock.patch.dict(tools._RPA_REPLAY, {"on": True}), \
                mock.patch.object(tools, "_extract_office_text", return_value=""), \
                mock.patch.object(fileread, "_pdf_scanned_ocr_text", side_effect=[None, "OCR_FIRST", "OCR_UPDATED"]) as ocr:
            process()
            self.assertEqual(ocr.call_count, 3)

    def test_round_reset_clears_permit(self):
        from owlagent_engine import roundreset

        policy.set_permit(self.permit([self.conv]))
        roundreset.reset_round_state()
        self.assertIsNone(policy._permit, "常驻进程下一轮前必须清掉上一用户的资源许可")

    def test_chat_installs_then_clears_the_same_permit_contract(self):
        seen = []
        original = cli.run_agent

        def fake_run_agent(*args):
            seen.append(copy.deepcopy(policy._permit))
            return iter(())

        cli.run_agent = fake_run_agent
        req = {"providers": _DUMMY_PROVIDERS, "messages": [{"role": "user", "content": "你好"}],
               "capabilityPermit": self.permit([self.conv])}
        old_stdin = sys.stdin
        sys.stdin = io.StringIO(json.dumps(req))
        try:
            with mock.patch.dict(os.environ, {"OWLAGENT_PUBLIC_MODE": "1"}, clear=False):
                with contextlib.redirect_stdout(io.StringIO()):
                    cli.cmd_chat(argparse.Namespace())
        finally:
            cli.run_agent = original
            sys.stdin = old_stdin
        self.assertTrue(seen)
        self.assertEqual(seen, [req["capabilityPermit"]] * len(seen), "对话每次模型循环都须持有同一份后端许可")
        self.assertIsNone(policy._permit, "一次性对话本轮结束也必须清票")

    def test_chat_permit_installed_before_attachment_processing(self):
        seen = []

        def fake_enrich(messages, channel=None):
            seen.append(copy.deepcopy(policy._permit))

        def fake_run_agent(*args):
            seen.append(copy.deepcopy(policy._permit))
            return iter(())

        req = {"providers": _DUMMY_PROVIDERS, "messages": [{"role": "user", "content": "读取附件"}],
               "capabilityPermit": self.permit([self.conv])}
        old_stdin = sys.stdin
        sys.stdin = io.StringIO(json.dumps(req))
        try:
            with mock.patch.dict(os.environ, {"OWLAGENT_PUBLIC_MODE": "1"}, clear=False):
                with mock.patch.object(cli, "run_agent", fake_run_agent):
                    with mock.patch.object(tools, "enrich_attachments_in_messages", fake_enrich):
                        with contextlib.redirect_stdout(io.StringIO()):
                            cli.cmd_chat(argparse.Namespace())
        finally:
            sys.stdin = old_stdin
        self.assertGreaterEqual(len(seen), 2, "必须覆盖附件预处理与模型主循环两个时刻")
        self.assertEqual(seen, [req["capabilityPermit"]] * len(seen))
        self.assertIsNone(policy._permit)

    def test_chat_early_return_clears_permit(self):
        policy.set_permit(self.permit([self.conv]))
        old_stdin = sys.stdin
        sys.stdin = io.StringIO(json.dumps({"messages": [], "capabilityPermit": self.permit([self.other])}))
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                cli.cmd_chat(argparse.Namespace())
        finally:
            sys.stdin = old_stdin
        self.assertIsNone(policy._permit, "缺少模型配置的提前返回也不能遗留上一用户的许可")


if __name__ == "__main__":
    unittest.main()
