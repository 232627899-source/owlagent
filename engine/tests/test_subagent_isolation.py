# -*- coding: utf-8 -*-
"""子代理两件事（2026-09-26 两份自检）：
① 云端：子代理的推理流是包在 <think> 里一起吐出来的，收回来当正文时原样进了主代理上下文、也落进了「子代理工作区」的中间稿
   （十几段英文独白）——收回来先剥掉；只剩思考没有成品＝如实报「没写出成品」。
② 本机：调研子代理和主对话共用工作区，第一次调工具就把主对话的步骤计划 / 进展档案读进来，产出里问「要继续第 7 步吗」；
   它自己挂的计划还会存回同一个文件、盖掉主对话那份——子代理进程打标记，主对话的计划存档与进展档案一概不读不写。"""
import io
import json
import os
import shutil
import subprocess as sp
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402
from owlagent_engine import coding_workbench, progressops  # noqa: E402


def _proc(lines):
    lines = list(lines) + [{"type": "done"}]

    class P:
        def __init__(self):
            self.stdin = io.BytesIO()
            self.stdout = io.BytesIO(b"".join(json.dumps(x, ensure_ascii=False).encode("utf-8") + b"\n" for x in lines))
            self.stderr = io.BytesIO(b"")

        def kill(self):
            pass

        def poll(self):
            return 0
    return P()


class TestDelegatePermit(unittest.TestCase):
    def setUp(self):
        from owlagent_engine import capability_permit as cp, net
        self.cp = cp
        self.policy = cp.policy
        self.addCleanup(cp.clear_capability_permit)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "A"
        self.root.mkdir()
        for p in (mock.patch.object(tools, "_ALLOW_FS_READ", True),
                  mock.patch.object(tools, "_ALLOW_FS_WRITE", True),
                  mock.patch.object(tools, "_DISABLED_TOOLS", {"web_fetch"}),
                  mock.patch.dict(net._MODEL_OUTBOUND, {"allow_private": False}),
                  mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": str(self.root), "OWLAGENT_SUBAGENT": ""})):
            p.start()
            self.addCleanup(p.stop)

    def _child(self, *, workspace=None, actions=("read", "write"), expiry=9_999_999_999, extra=None):
        captured = {}
        permit = {"expires_at": expiry, "fs": {"enabled": True, "roots": [str(self.root)], "actions": list(actions)}}
        permit.update(extra or {})
        self.cp.apply_capability_permit({"capabilityPermit": permit, "fileLease": "parent-only", "job_id": "job-A"})

        class Input(io.BytesIO):
            def close(inner):
                if not inner.closed and inner.getvalue():
                    captured.update(json.loads(inner.getvalue().decode("utf-8")))
                super().close()

        proc = _proc([{"type": "delta", "text": "ok"}])
        proc.stdin = Input()
        with mock.patch.object(sp, "Popen", return_value=proc) as spawn:
            text, error = tools._run_delegate_subtask([], "核对", 10, workspace=workspace)
        if error:
            spawn.assert_not_called()
            return error
        self.assertEqual(text, "ok")
        self.assertNotIn("fileLease", captured)
        self.assertNotIn("job_id", captured)
        self.assertNotIn("parent-only", json.dumps(captured))
        self.assertIn("web_fetch", captured["disabled_tools"])
        self.assertFalse(captured["outboundPolicy"]["allowPrivate"])
        env = spawn.call_args.kwargs["env"]
        child_env = mock.patch.dict(os.environ, {k: env[k] for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_SUBAGENT")})
        child_env.start()
        self.addCleanup(child_env.stop)
        self.cp.apply_capability_permit(captured)
        return None

    def test_research_is_read_only_and_cannot_read_other_workspace(self):
        self.assertIsNone(self._child(extra={"procs": {"enabled": True, "allowed": []},
                                            "net": {"enabled": True, "allow_domains": []}}))
        self.assertTrue(self.policy.check_path("read", self.root / "a.txt")[0])
        self.assertFalse(self.policy.check_path("read", self.root.parent / "B" / "b.txt")[0])
        self.assertFalse(self.policy.check_path("write", self.root / "a.txt")[0])
        self.assertFalse(self.policy.check_proc(["python"])[0])
        self.assertFalse(self.policy.check_net("invalid")[0])

    def test_read_denied_does_not_default_to_read(self):
        self.assertIsNone(self._child(actions=("write",)))
        self.assertFalse(self.policy.check_path("read", self.root / "a.txt")[0])

    def test_code_write_is_confined_to_own_workspace(self):
        ws = self.root / "part1"
        self.assertIsNone(self._child(workspace=ws))
        self.assertTrue(self.policy.check_path("write", ws / "file.py")[0])
        self.assertFalse(self.policy.check_path("write", self.root / "part2" / "file.py")[0])
        self.assertFalse(self.policy.check_path("read", self.root.parent / "B" / "file.py")[0])

    def test_read_only_parent_rejects_code_before_spawn(self):
        self.assertIn("写入许可", self._child(workspace=self.root / "part", actions=("read",)))
        self.assertFalse((self.root / "part").exists())

    def test_only_parent_can_renew_and_child_expires_with_snapshot(self):
        import time
        end = int(time.time()) + 120
        with mock.patch.object(self.cp, "_refresh_file_lease", return_value=end * 1000) as renew:
            self.assertIsNone(self._child(expiry=1))
            self.assertTrue(self.policy.check_path("read", self.root / "a.txt")[0])
            with mock.patch.object(time, "time", return_value=end + 1):
                self.assertFalse(self.policy.check_path("read", self.root / "a.txt")[0])
            renew.assert_called_once_with("job-A", "parent-only")

    def test_denied_renewal_stays_denied(self):
        with mock.patch.object(self.cp, "_refresh_file_lease", return_value=None) as renew:
            self.assertIsNone(self._child(expiry=1))
            self.assertFalse(self.policy.check_path("read", self.root / "a.txt")[0])
            renew.assert_called_once_with("job-A", "parent-only")


    def test_unresponsive_parent_and_malformed_reply_fail_closed(self):
        import time
        rd, wr = os.pipe()
        try:
            start = time.monotonic()
            self.assertIsNone(self.cp._read_deadline(rd, .1))
            self.assertLess(time.monotonic() - start, 2)
            os.write(wr, b"bad\n")
            self.assertIsNone(self.cp._read_deadline(rd, .1))
        finally:
            os.close(rd)
            os.close(wr)

    def test_deadline_can_arrive_in_parts_and_detect_closed_parent(self):
        import threading
        rd, wr = os.pipe()
        self.addCleanup(os.close, rd)
        os.write(wr, b"123")
        timer = threading.Timer(.06, os.write, args=(wr, b"456\n"))
        timer.start()
        try:
            self.assertEqual(self.cp._read_deadline(rd, 2), 123456)
        finally:
            timer.join()
            os.close(wr)
        self.assertIsNone(self.cp._read_deadline(rd, .1))

    def test_real_child_asks_parent_after_expiry_without_receiving_key(self):
        """真实双向管道。只替换模型和时钟，覆盖授权到期、续签成功和工作区撤权。"""
        import time

        child_code = """
import json, os
from pathlib import Path
from owlagent_engine import cli, cli_chat
from owlagent_engine.tooling import policy
cli._force_utf8()
def inspect(req, *_):
    assert not req.get('fileLease') and not req.get('job_id')
    assert 'parent-only' not in json.dumps(req)
    assert req['capabilityPermit']['fs']['enabled']
def check(*_):
    root = Path(os.environ['OWLAGENT_FS_ROOT'])
    policy._expires_s = lambda: 1
    ok = policy.check_path('read', root / 'a.txt')[0]
    assert not policy.check_path('write', root / 'b')[0]
    assert not policy.check_path('read', root.parent / 'other' / 'c')[0]
    yield dict(type='text', text='access-granted' if ok else 'access-denied')
    yield dict(type='done')
cli._wire_capability_contexts = inspect
cli_chat._cli_run_agent = check
cli_chat.cmd_chat(None)
"""
        for allowed in (True, False):
            with self.subTest(allowed=allowed):
                started = False
                popen = sp.Popen

                def child(cmd, **kwargs):
                    nonlocal started
                    started = True
                    return popen([cmd[0], "-B", "-c", child_code], **kwargs)

                permit = {"expires_at": time.time() + 50, "fs": {"enabled": True,
                          "roots": [str(self.root)], "actions": ["read", "write"]}}
                self.cp.apply_capability_permit({"capabilityPermit": permit, "fileLease": "parent-only", "job_id": "A"})
                until = int((time.time() + 120) * 1000) if allowed else None
                with mock.patch.object(sp, "Popen", side_effect=child), \
                        mock.patch.object(self.policy, "permit_active", side_effect=lambda: not started), \
                        mock.patch.object(self.cp, "_refresh_file_lease", return_value=until) as renew:
                    providers = [dict(type="openai-compatible", model="offline", baseURL="http://127.0.0.1:1/v1")]
                    text, error = tools._run_delegate_subtask(providers, "核对资料", 25)
                self.assertIsNone(error)
                self.assertEqual(text, "access-granted" if allowed else "access-denied")
                self.assertTrue(renew.called)
                for args in renew.call_args_list:
                    self.assertEqual(args, mock.call("A", "parent-only"))

    def test_project_instructions_honor_scoped_reads_and_never_replace_a_file(self):
        source = self.root / "项目说明.md"
        source.write_text("图片使用品牌蓝", encoding="utf-8")
        scope = {"expires_at": 9_999_999_999, "fs": {"enabled": True,
                 "actions": ["read", "write"], "roots": [str(self.root)]}}
        self.policy.set_permit(scope)
        with mock.patch.object(tools, "_ALLOW_FS_READ", False):
            self.assertEqual(tools._project_readme_brief(), "")
            self.assertIsNone(self._child(workspace=self.root / "copy"))
            self.assertFalse((self.root / "copy" / source.name).exists())
        self.policy.set_permit(scope)
        with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": str(self.root), "OWLAGENT_SUBAGENT": ""}):
            self.assertIn("品牌蓝", tools._project_readme_brief())
            dest = self.root / "kept" / source.name
            dest.parent.mkdir()
            dest.write_text("保留这一份", encoding="utf-8")
            self.assertIsNone(self._child(workspace=dest.parent))
            self.assertEqual(dest.read_text(encoding="utf-8"), "保留这一份")

    def test_project_context_rejects_expired_or_different_workspace(self):
        note = self.root / "项目说明.md"
        note.write_text("私人说明", encoding="utf-8")
        for expiry, folder in [(1, self.root), (9_999_999_999, self.root.parent / "B")]:
            with self.subTest(expiry=expiry):
                self.policy.set_permit({"expires_at": expiry, "fs": {"enabled": True, "roots": [str(folder)]}})
                self.assertEqual(tools._project_readme_brief(), "")

    def test_long_project_context_stops_at_complete_characters(self):
        note = self.root / "项目说明.md"
        note.write_text("甲" * 20_000, encoding="utf-8")
        with mock.patch.dict(os.environ, {"OWLAGENT_PUBLIC_MODE": "0"}), mock.patch.object(tools, "_ALLOW_FS_READ", False):
            self.assertEqual(tools._project_readme_brief().splitlines()[1], "甲" * 4_000)
            with mock.patch.dict(os.environ, {"OWLAGENT_PUBLIC_MODE": "1"}):
                self.assertEqual(tools._project_readme_brief(), "")

    def test_local_project_context_does_not_follow_redirected_note(self):
        note = self.root / "项目说明.md"
        note.write_text("别处的说明", encoding="utf-8")
        # 在禁止创建链接的 Windows 环境也覆盖拒绝分支。
        with mock.patch.object(os.path, "islink", side_effect=lambda p: Path(p) == note):
            self.assertEqual(tools._project_readme_brief(), "")

    def test_code_merge_rechecks_authority_and_preserves_draft(self):
        from owlagent_engine.delegate import _merge_delegate_workspaces
        draft = self.root / "part1"
        (draft / "src").mkdir(parents=True)
        item = draft / "src" / "app.py"
        item.write_bytes(b"print(1)")
        permit = {"expires_at": 1, "fs": {"enabled": True, "roots": [str(self.root)], "actions": ["read", "write"]}}
        self.policy.set_permit(permit, renew_fs=lambda: None)
        verified = set()
        with self.assertRaises(PermissionError):
            _merge_delegate_workspaces(self.root, [(0, draft)], verified=verified)
        self.assertFalse(verified)
        self.assertFalse((self.root / "src").exists())
        self.assertEqual(item.read_bytes(), b"print(1)")

    def test_finished_owner_cannot_use_next_jobs_file_clock(self):
        renew = mock.Mock()
        permit = {"expires_at": 1, "fs": {"enabled": True, "roots": [str(self.root)]}}
        self.policy.set_permit(permit, renew_fs=renew)
        clock = self.policy.delegated_file_clock(permit)
        self.policy.set_permit(dict(permit), renew_fs=renew)
        self.assertEqual(clock(), 0)
        renew.assert_not_called()

    def test_explicit_stop_even_without_error_text_never_retries(self):
        state = {}
        with mock.patch.object(sp, "Popen", return_value=_proc([
                {"type": "delta", "text": "部分"},
                {"type": "error", "reason": "model_idle", "interrupted": True}])):
            text, error = tools._run_delegate_subtask([], "核对", 5, _state=state)
        self.assertIsNone(text)
        self.assertTrue(error)
        self.assertTrue(state["no_retry"])
        self.assertEqual(state["partial"], "部分")


class TestSubagentOutput(unittest.TestCase):
    def _run(self, lines, captured=None):
        def fake(cmd, **kw):
            if captured is not None:
                captured.update(kw)
            return _proc(lines)
        with mock.patch.object(sp, "Popen", side_effect=fake):
            return tools._run_delegate_subtask([{"type": "openai", "baseURL": "http://t", "model": "m"}], "查三条行业动态", 60)

    def test_think_blocks_are_stripped_from_the_result(self):
        text, err = self._run([
            {"type": "delta", "text": "<think>"}, {"type": "delta", "text": "The user wants three trends. 搜索结果不太理想…"},
            {"type": "delta", "text": "</think>"}, {"type": "delta", "text": "## 行业动态\n- 要点一"},
        ])
        self.assertIsNone(err)
        self.assertEqual(text, "## 行业动态\n- 要点一")

    def test_think_only_is_reported_not_passed_off_as_content(self):
        text, err = self._run([{"type": "delta", "text": "<think>还在想……"}])
        self.assertIsNone(text)
        self.assertIn("没写出成品", err)

    def test_child_process_is_marked_as_subagent(self):
        cap = {}
        self._run([{"type": "delta", "text": "ok"}], cap)
        self.assertEqual((cap.get("env") or {}).get("OWLAGENT_SUBAGENT"), "1")


class TestSubagentDoesNotTouchMainPlan(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="oa_sub_iso_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self._tmp})
        self._env.start()
        rec = Path(self._tmp) / "_系统记录"
        rec.mkdir(parents=True, exist_ok=True)
        (rec / "coding_plan.json").write_text(json.dumps({"steps": [{"text": "主对话第 7 步", "status": "pending"}], "kind": "office"},
                                                          ensure_ascii=False), encoding="utf-8")
        (rec / "项目进展.md").write_text("# 项目进展\n主对话的账", encoding="utf-8")
        tools._CODING_PLAN = []
        tools._PLAN_LOADED = False

    def tearDown(self):
        self._env.stop()
        tools._CODING_PLAN = []
        tools._PLAN_LOADED = False
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_main_conversation_still_resumes_its_plan(self):
        coding_workbench._plan_load_once()
        self.assertEqual([s["text"] for s in tools._CODING_PLAN], ["主对话第 7 步"], "主对话照旧能把自己的计划读回来（续做不受影响）")

    def test_subagent_neither_loads_nor_overwrites_the_main_plan(self):
        with mock.patch.dict(os.environ, {"OWLAGENT_SUBAGENT": "1"}):
            self.assertIsNone(coding_workbench._plan_store_path())
            self.assertIsNone(progressops._progress_path())
            coding_workbench._plan_load_once()
            self.assertEqual(tools._CODING_PLAN, [], "子代理不把主对话的计划读进来")
            tools._CODING_PLAN = [{"text": "子代理自己的步骤", "status": "doing"}]
            coding_workbench._plan_save()
        saved = json.loads((Path(self._tmp) / "_系统记录" / "coding_plan.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["steps"][0]["text"], "主对话第 7 步", "主对话那份计划存档一个字没被盖掉")


if __name__ == "__main__":
    unittest.main()
