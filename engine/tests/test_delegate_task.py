# -*- coding: utf-8 -*-
"""delegate_task 子代理编排：并行执行、失败隔离、子代理载荷（关产文件工具、不递归、unattended）。
离线：mock 掉 _run_delegate_subtask（不真 spawn 子进程），专验编排逻辑；载荷构成单独断言。"""
import json
import unittest
from unittest import mock

from owlagent_engine import tools


class TestDelegateTaskOrchestration(unittest.TestCase):
    def setUp(self):
        self._old_providers = tools._CHAT_PROVIDERS
        tools._CHAT_PROVIDERS = [{"type": "openai", "baseURL": "http://test", "apiKey": "k", "model": "m"}]

    def tearDown(self):
        tools._CHAT_PROVIDERS = self._old_providers

    def _tasks(self, n=3):
        return [{"title": f"子任务{i+1}", "prompt": f"做第{i+1}件事"} for i in range(n)]

    def test_empty_tasks_guides(self):
        out = tools.tool_delegate_task({"tasks": []})
        self.assertIn("子任务", out)

    def test_single_task_runs_on_its_own(self):
        """只派 1 个也照做（2026-09-26 自检 F-16：说明写 1~3 个、给 1 个却被拒）——一件长活单独交出去，回执不说「并行」。"""
        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            return (f"# 结果：{prompt}", None)
        with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
            out = tools.tool_delegate_task({"tasks": self._tasks(1)})
        self.assertIn("1 个子任务已处理完（1 个成功", out)
        self.assertIn("做第1件事", out)
        self.assertNotIn("只有一个子任务", out)

    def test_over_max_rejected(self):
        out = tools.tool_delegate_task({"tasks": self._tasks(4)})
        self.assertIn("最多并行", out)

    def test_parallel_aggregates_markdown(self):
        """多个子任务并行跑完 → 各自 markdown 中间稿被汇总返回。"""
        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            return (f"# 结果：{prompt}", None)
        with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
            out = tools.tool_delegate_task({"tasks": self._tasks(3)})
        self.assertIn("3 个子任务已并行处理完（3 个成功", out)
        for i in range(3):
            self.assertIn(f"子任务：子任务{i+1}", out)
            self.assertIn(f"# 结果：做第{i+1}件事", out)

    def test_failure_isolation(self):
        """某个子任务失败 → 其余照常、失败如实标注、不连累整批。"""
        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            if "第2件" in prompt:
                return (None, "模拟失败")
            return (f"# 结果：{prompt}", None)
        with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
            out = tools.tool_delegate_task({"tasks": self._tasks(3)})
        self.assertIn("2 个成功、1 个未完成", out)
        self.assertIn("模拟失败", out)
        self.assertIn("# 结果：做第1件事", out)
        self.assertIn("# 结果：做第3件事", out)

    def test_all_failed_honest(self):
        with mock.patch.object(tools, "_run_delegate_subtask", return_value=(None, "全挂")):
            out = tools.tool_delegate_task({"tasks": self._tasks(2)})
        self.assertIn("都没跑成", out)

    def test_transient_failure_retried_once(self):
        """疑似临时故障（超时/连接/没产出）自动重试一次：第二次跑成就算成（正对症「API 不稳定任务就失败」）。"""
        calls = {"n": 0}

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            if "第2件" in prompt:
                calls["n"] += 1
                if calls["n"] == 1:
                    return (None, "连接超时")
                return ("# 重试跑成的结果", None)
            return (f"# 结果：{prompt}", None)
        with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
            out = tools.tool_delegate_task({"tasks": self._tasks(3)})
        self.assertEqual(calls["n"], 2, "临时故障必须自动重试一次（且只一次）")
        self.assertIn("3 个成功", out)
        self.assertIn("# 重试跑成的结果", out)

    def test_deterministic_failure_not_retried(self):
        """确定性错误（不含临时故障词）绝不重试——不双倍烧额度。"""
        calls = {"n": 0}

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            calls["n"] += 1
            if "第2件" in prompt:
                return (None, "模型明确拒绝该请求")
            return (f"# 结果：{prompt}", None)
        with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
            out = tools.tool_delegate_task({"tasks": self._tasks(3)})
        self.assertEqual(calls["n"], 3, "确定性错误绝不重试（每个子任务只跑一次）")
        self.assertIn("1 个未完成", out)

    def test_retry_also_fails_marked_honestly(self):
        """重试仍失败 → 卡片如实标「重试后仍未跑成」、不连累其它子任务。"""
        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            if "第2件" in prompt:
                return (None, "连接超时")
            return (f"# 结果：{prompt}", None)

        events = []
        old_ev = tools._TASK_EVENT
        tools.set_task_event(events.append)
        try:
            with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
                out = tools.tool_delegate_task({"tasks": self._tasks(3)})
        finally:
            tools.set_task_event(old_ev)
        self.assertIn("1 个未完成", out)
        final = [e for e in events if e.get("type") == "delegate_progress"][-1]["tasks"]
        self.assertIn("重试后仍未跑成", final[1]["note"])
        self.assertEqual(final[1]["status"], "failed")
        self.assertEqual(final[0]["status"], "done")

    def test_retry_rotates_provider_chain(self):
        """重试轮换回退链（主模型正抖就先试备用，别在同一条链上再撞一次）。"""
        tools._CHAT_PROVIDERS = [
            {"type": "openai", "baseURL": "http://p1", "apiKey": "k", "model": "m1"},
            {"type": "openai", "baseURL": "http://p2", "apiKey": "k", "model": "m2"},
        ]
        seen = []

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            if "第2件" in prompt:
                seen.append([p.get("model") for p in providers])
                if len(seen) == 1:
                    return (None, "连接超时")
                return ("# 重试跑成", None)
            return (f"# 结果：{prompt}", None)
        with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
            tools.tool_delegate_task({"tasks": self._tasks(2)})
        self.assertEqual(len(seen), 2)
        self.assertEqual(seen[0][0], "m1", "第一次按原链顺序")
        self.assertEqual(seen[1][0], "m2", "重试必须轮换：备用模型排前面先试")

    def test_retry_prompt_carries_failure_hint(self):
        """重试把上次失败原因告诉子代理（超时/没产出类→提示拆小任务先保核心产出）。"""
        prompts = []

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            if "第2件" in prompt or "上一次尝试" in prompt:
                prompts.append(prompt)
                if len(prompts) == 1:
                    return (None, "超过 10 分钟未完成（已中止）")
                return ("# 拆小后跑成", None)
            return (f"# 结果：{prompt}", None)
        with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
            tools.tool_delegate_task({"tasks": self._tasks(2)})
        self.assertEqual(len(prompts), 2)
        self.assertIn("上一次尝试因", prompts[1], "重试 prompt 必须带上次失败原因（让子代理换做法）")
        self.assertIn("拆小", prompts[1])

    def test_research_drafts_saved_for_audit(self):
        """调研子代理中间稿落盘备查：成功的各存一份「子代理工作区/<序号-标题>/中间稿.md」，失败的不存；
        中途崩了底稿还在、用户可随时核对子任务原始产出。"""
        import os
        import tempfile
        from pathlib import Path

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            if "第2件" in prompt:
                return (None, "模拟失败")
            return (f"# 结果：{prompt}", None)
        with tempfile.TemporaryDirectory() as td:
            with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}), \
                    mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
                out = tools.tool_delegate_task({"tasks": self._tasks(3)})
            base = Path(td) / "子代理工作区"
            d1 = base / "1-子任务1" / "中间稿.md"
            d3 = base / "3-子任务3" / "中间稿.md"
            self.assertTrue(d1.is_file(), "成功子任务的中间稿必须落盘备查")
            self.assertTrue(d3.is_file())
            self.assertIn("# 结果：做第1件事", d1.read_text(encoding="utf-8"))
            self.assertFalse((base / "2-子任务2" / "中间稿.md").exists(), "失败子任务没有产出、不落空稿")
            self.assertIn("备查", out)

    @mock.patch.object(tools, "_JOB_ID", "single-resume-job")
    def test_fresh_draft_reused_not_rerun(self):
        """断点复用：15 分钟内的同名新鲜中间稿直接沿用——该子任务不再派子代理重跑（不重复烧额度），
        回执如实标注「沿用」；其余子任务照常跑。"""
        import os
        import tempfile
        calls = []

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            calls.append(prompt)
            return (f"# 新跑：{prompt}", None)

        with tempfile.TemporaryDirectory() as td, mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}):
            with mock.patch.object(tools, "_run_delegate_subtask", return_value=("刚才已跑完的中间稿", None)):
                tools.tool_delegate_task({"tasks": self._tasks(1)})
            with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
                out = tools.tool_delegate_task({"tasks": self._tasks(2)})
        self.assertEqual(len(calls), 1, "有新鲜中间稿的子任务必须沿用、绝不重跑")
        self.assertIn("做第2件事", calls[0], "只有没稿的子任务才重跑")
        self.assertIn("刚才已跑完的中间稿", out)
        self.assertIn("沿用了刚才的中间稿", out, "回执必须如实标注复用（不假装全是重跑的）")

    @mock.patch.object(tools, "_JOB_ID", "single-resume-job")
    def test_same_title_changed_prompt_not_reused(self):
        """同名同位置但 prompt 变了 → 绝不是同一个任务，旧稿绝不沿用（防错拿：指纹对不上就重跑）。"""
        import hashlib
        import os
        import tempfile
        from pathlib import Path
        calls = []

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            calls.append(prompt)
            return (f"# 新跑：{prompt}", None)
        old_fp = hashlib.md5("旧的任务内容".encode("utf-8")).hexdigest()[:12]
        with tempfile.TemporaryDirectory() as td:
            d = Path(td) / "子代理工作区" / "1-子任务1"
            d.mkdir(parents=True)
            (d / "中间稿.md").write_text(f"<!-- prompt:{old_fp} -->\n# 子任务1\n\n旧任务的中间稿", encoding="utf-8")
            with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}), \
                    mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
                out = tools.tool_delegate_task({"tasks": self._tasks(2)})
        self.assertEqual(len(calls), 2, "prompt 变了必须全部重跑，绝不错拿旧稿")
        self.assertNotIn("旧任务的中间稿", out)

    @mock.patch.object(tools, "_JOB_ID", "single-resume-job")
    def test_stale_draft_not_reused(self):
        """超过复用窗口（15 分钟）的旧稿绝不沿用——防拿到过时内容，照常重跑。"""
        import os
        import tempfile
        from pathlib import Path
        calls = []

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            calls.append(prompt)
            return (f"# 新跑：{prompt}", None)
        with tempfile.TemporaryDirectory() as td:
            d = Path(td) / "子代理工作区" / "1-子任务1"
            d.mkdir(parents=True)
            f = d / "中间稿.md"
            f.write_text("# 子任务1\n\n陈年旧稿", encoding="utf-8")
            old = f.stat().st_mtime - 3600  # 1 小时前的旧稿
            os.utime(f, (old, old))
            with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}), \
                    mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
                out = tools.tool_delegate_task({"tasks": self._tasks(2)})
        self.assertEqual(len(calls), 2, "过窗旧稿绝不沿用，全部重跑")
        self.assertNotIn("陈年旧稿", out)


class TestDelegatePipes(unittest.TestCase):
    """用仍持有的管道检查关闭时机，避免靠垃圾回收或告警打印判定。"""

    def setUp(self):
        import io
        self.child = mock.Mock(
            stdin=io.BytesIO(), stdout=io.BytesIO(b'{"type":"delta","text":"ok"}\n{"type":"done"}\n'),
            stderr=io.BytesIO(),
        )
        self.child.wait.return_value = 0
        self.child.poll.return_value = None

    def run_child(self, timeout=5):
        with mock.patch("subprocess.Popen", return_value=self.child):
            return tools._run_delegate_subtask([{"type": "openai", "model": "m"}], "测试", timeout)

    def assert_closed(self):
        for stream in (self.child.stdin, self.child.stdout, self.child.stderr):
            self.assertTrue(stream.closed, repr(stream))

    def test_complete_result_survives_pipe_close_error(self):
        import io

        class Noisy(io.BytesIO):
            def close(self):
                super().close()
                raise OSError("模拟关闭失败")

        self.child.stderr = Noisy()
        self.assertEqual(self.run_child(), ("ok", None))
        self.assert_closed()

    def test_error_tail_drained_after_child_exit(self):
        import io
        import threading

        exited = threading.Event()

        class LateError(io.BytesIO):
            def __iter__(self):
                if exited.wait(5):
                    yield b"final diagnostic\n"

        self.child.stderr = LateError()
        self.child.wait.side_effect = lambda timeout: exited.set() or 7
        text, error = self.run_child()
        self.assertIsNone(text)
        self.assertIn("final diagnostic", error)
        self.assert_closed()

    def test_failed_payload_stops_tree_and_closes_unowned_pipes(self):
        from owlagent_engine import delegate

        self.child.stdin.write = mock.Mock(side_effect=BrokenPipeError("发送失败"))
        with mock.patch.object(delegate, "_kill_tree") as stop:
            text, error = self.run_child()
        self.assertIsNone(text)
        self.assertIn("发送失败", error)
        stop.assert_called_once_with(self.child)
        self.assert_closed()

    def test_cancelled_write_cleans_up_and_reraises(self):
        self.child.stdin.write = mock.Mock(side_effect=KeyboardInterrupt)
        with self.assertRaises(KeyboardInterrupt):
            self.run_child()
        self.child.kill.assert_called_once()
        self.assert_closed()

    def test_reader_start_failure_releases_pipes(self):
        with mock.patch("threading.Thread.start", side_effect=RuntimeError("线程启动失败")):
            with self.assertRaisesRegex(RuntimeError, "线程启动失败"):
                self.run_child()
        self.child.kill.assert_called_once()
        self.assert_closed()

    def test_timeout_reader_closes_after_kill(self):
        import io
        import threading

        stopped, closed = threading.Event(), threading.Event()

        class Waiting(io.BytesIO):
            def __iter__(self):
                stopped.wait(5)
                return super().__iter__()

            def close(self):
                super().close()
                closed.set()

        self.child.stdout = Waiting()
        self.child.kill.side_effect = stopped.set
        text, error = self.run_child(0.05)
        self.assertIsNone(text)
        self.assertIn("已中止", error)
        self.assertTrue(stopped.is_set())
        self.assertTrue(closed.wait(2))
        self.assert_closed()


class TestDelegateSubagentPayload(unittest.TestCase):
    """子代理载荷红线：关一切产文件工具、互不递归、unattended 耐心档、受限只读（跟随父会话授权面）。"""

    def setUp(self):
        self._old_fs_read = tools._ALLOW_FS_READ
        tools.set_fs_read(True)  # 父会话已授读 → 子代理才能读（整理文件夹类子任务必需）

    def tearDown(self):
        tools.set_fs_read(self._old_fs_read)

    def test_banned_tools_cover_file_producers_and_recursion(self):
        banned = set(tools._DELEGATE_BANNED_TOOLS)
        # 产文件工具必须全在禁用名单（子代理只产 markdown，对齐 5h）
        for t in ("make_document", "transform_document", "merge_documents", "split_document",
                  "edit_document", "make_image", "make_video", "send_file", "write_file",
                  "edit_file", "delete_file", "run_command", "browser", "operate_computer"):
            self.assertIn(t, banned, f"{t} 必须在子代理禁用名单（子代理只产 markdown）")
        # 互不递归：delegate_task 自己也禁用
        self.assertIn("delegate_task", banned, "delegate_task 必须在禁用名单（防子代理再派子代理）")

    def test_payload_shape(self):
        """子代理 spawn 的载荷：unattended=True、带 disabled_tools、不带高危 allow_*。"""
        import io
        captured = {}

        class _FakeStdin(io.BytesIO):
            def close(self):
                captured["payload"] = json.loads(self.getvalue().decode("utf-8"))
                super().close()

        class P:
            def __init__(self):
                self.stdin = _FakeStdin()
                self.stdout = io.BytesIO(
                    b'{"type":"delta","text":"\xe4\xb8\xad\xe9\x97\xb4\xe7\xa8\xbf\xe5\x86\x85\xe5\xae\xb9"}\n'
                    b'{"type":"done"}\n')
                self.stderr = io.BytesIO(b"")
            def kill(self):
                pass
            def poll(self):
                return 0

        def fake_popen(cmd, **kwargs):
            captured["cmd"] = cmd
            captured["kw"] = kwargs
            return P()

        import subprocess as sp
        with mock.patch.object(sp, "Popen", side_effect=fake_popen):
            text, err = tools._run_delegate_subtask([{"type": "openai", "baseURL": "http://t", "model": "m"}], "做子任务", 60)
        self.assertIsNone(err)
        self.assertEqual(text, "中间稿内容")
        import os as _os
        if _os.name == "nt":
            self.assertTrue(captured["kw"].get("creationflags"), "Windows 下子代理 spawn 必须 CREATE_NO_WINDOW（主引擎无窗口，子代理不隐藏就会闪黑控制台窗）")
        p = captured["payload"]
        self.assertTrue(p.get("unattended"), "子代理必须 unattended=True（没人盯着重发）")
        self.assertTrue(p.get("allow_fs_read"), "子代理必须有只读文件权限（否则整理文件夹类子任务读不了本地文件）")
        from owlagent_engine import delegate as _dg
        self.assertEqual(set(p.get("disabled_tools") or []), set(tools.TOOLS) - set(_dg._DELEGATE_ALLOWED_TOOLS),
                         "子代理载荷必须关掉白名单之外的全部工具（2026-09-28 本机自检 F-01：黑名单改白名单）")
        self.assertLessEqual(set(tools._DELEGATE_BANNED_TOOLS), set(p.get("disabled_tools") or []), "底线名单一件都不许漏")
        for k in ("allow_shell", "allow_fs_write", "allow_browser", "allow_operate"):
            self.assertNotIn(k, p, f"子代理载荷绝不含高危开关 {k}")
        msgs = p.get("messages") or []
        self.assertTrue(msgs and "做子任务" in str(msgs[0].get("content", "")), "子任务原文必须带进载荷")
        self.assertIn("产出要求", str(msgs[0].get("content", "")),
                      "载荷必须带章节正文产出要求（子代理产出的 markdown 直接进成品，不能是聊天口吻的过程话）")

    def test_fs_read_mirrors_parent_permission(self):
        """授权面一致（安全红线）：父会话没授读文件，子代理载荷的 allow_fs_read 必须也是 False——绝不借子代理越权读。"""
        import io
        captured = {}

        class _FakeStdin(io.BytesIO):
            def close(self):
                captured.update(json.loads(self.getvalue().decode("utf-8")))
                super().close()

        class P:
            def __init__(self):
                self.stdin = _FakeStdin()
                self.stdout = io.BytesIO(b'{"type":"delta","text":"ok"}\n' b'{"type":"done"}\n')
                self.stderr = io.BytesIO(b"")
            def kill(self):
                pass
            def poll(self):
                return 0

        import subprocess as sp
        tools.set_fs_read(False)  # 父会话未授读
        with mock.patch.object(sp, "Popen", side_effect=lambda cmd, **kw: P()):
            tools._run_delegate_subtask([{"type": "openai", "model": "m"}], "做子任务", 60)
        self.assertFalse(captured.get("allow_fs_read"), "父会话没授读时，子代理绝不能带读权限（授权面一致）")

    def test_child_status_forwarded_live(self):
        """子代理内部的 status 事件逐条实时上抛给 on_status（工作台子任务卡据此显示它在做什么）。"""
        import io
        stream = (b'{"type":"status","text":"\xe6\xad\xa3\xe5\x9c\xa8\xe8\xaf\xbb\xe6\x96\x87\xe4\xbb\xb6"}\n'
                  b'{"type":"status","text":"\xe6\xad\xa3\xe5\x9c\xa8\xe6\x95\xb4\xe7\x90\x86"}\n'
                  b'{"type":"delta","text":"\xe7\xa8\xbf"}\n'
                  b'{"type":"done"}\n')

        class P:
            def __init__(self):
                self.stdin = io.BytesIO()
                self.stdout = io.BytesIO(stream)
                self.stderr = io.BytesIO(b"")
            def kill(self):
                pass
            def poll(self):
                return 0

        import subprocess as sp
        seen = []
        with mock.patch.object(sp, "Popen", side_effect=lambda cmd, **kw: P()):
            text, err = tools._run_delegate_subtask([{"type": "openai", "model": "m"}], "做子任务", 60, on_status=seen.append)
        self.assertIsNone(err)
        self.assertEqual(text, "稿")
        self.assertEqual(seen, ["正在读文件", "正在整理"], "子代理内部进展必须逐条实时上抛")

    def test_timeout_kills_silent_child(self):
        """子代理沉默卡死 → 到点杀掉并如实报超时，绝不干等。"""
        import io
        import time

        class _SlowOut:
            def __iter__(self):
                time.sleep(30)  # 永不产出（daemon 线程，测试结束随进程回收）
                yield b""

        class P:
            def __init__(self):
                self.stdin = io.BytesIO()
                self.stdout = _SlowOut()
                self.stderr = io.BytesIO("Traceback: 卡在读取大文件\nMemoryError 内存爆了".encode("utf-8"))
                self.killed = False
            def kill(self):
                self.killed = True
            def poll(self):
                return None  # 一直「还在跑」

        holder = {}

        import subprocess as sp
        with mock.patch.object(sp, "Popen", side_effect=lambda cmd, **kw: holder.setdefault("p", P())):
            text, err = tools._run_delegate_subtask([{"type": "openai", "model": "m"}], "做子任务", 1)
        self.assertIsNone(text)
        self.assertIn("已中止", err)
        self.assertIn("MemoryError", err, "超时必须带上 stderr 尾行（卡死前的真实线索）")
        self.assertTrue(holder["p"].killed, "超时必须真杀掉子代理进程，不留空转")

    def test_read_sources_forwarded(self):
        """溯源：子代理读过的文件/网页逐条上抛给 on_source；写/命令类工具不算「读了」、不上抛。"""
        import io
        stream = (b'{"type":"tool","name":"read_file","args":"{\\"path\\": \\"data/a.xlsx\\"}"}\n'
                  b'{"type":"tool","name":"fetch_url","args":{"url":"https://example.com/p"}}\n'
                  b'{"type":"tool","name":"run_command","args":"{\\"cmd\\": \\"ls\\"}"}\n'
                  b'{"type":"delta","text":"\xe7\xa8\xbf"}\n'
                  b'{"type":"done"}\n')

        class P:
            def __init__(self):
                self.stdin = io.BytesIO()
                self.stdout = io.BytesIO(stream)
                self.stderr = io.BytesIO(b"")
            def kill(self):
                pass
            def poll(self):
                return 0

        import subprocess as sp
        seen = []
        with mock.patch.object(sp, "Popen", side_effect=lambda cmd, **kw: P()):
            text, err = tools._run_delegate_subtask([{"type": "openai", "model": "m"}], "做子任务", 60,
                                                    on_source=lambda nm, tg: seen.append((nm, tg)))
        self.assertIsNone(err)
        self.assertEqual(seen, [("read_file", "data/a.xlsx"), ("fetch_url", "https://example.com/p")],
                         "读到的资料必须逐条上抛（写/命令类工具绝不混入）")

    def test_sources_on_completion_note(self):
        """收尾卡片留痕「读了：…」——用户能核对子任务的依据；没读资料的卡片干净。"""
        old_providers = tools._CHAT_PROVIDERS
        tools._CHAT_PROVIDERS = [{"type": "openai", "baseURL": "http://test", "apiKey": "k", "model": "m"}]

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, on_source=None, **_):
            if "甲" in prompt and on_source:
                on_source("read_file", "客户名单.xlsx")
                on_source("fetch_url", "https://example.com")
            return (f"# 结果：{prompt}", None)

        events = []
        old_ev = tools._TASK_EVENT
        tools.set_task_event(events.append)
        try:
            with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
                tools.tool_delegate_task({"tasks": [{"title": "甲", "prompt": "做甲"}, {"title": "乙", "prompt": "做乙"}]})
        finally:
            tools.set_task_event(old_ev)
            tools._CHAT_PROVIDERS = old_providers
        final = [e for e in events if e.get("type") == "delegate_progress"][-1]["tasks"]
        self.assertIn("读了：", final[0]["note"])
        self.assertIn("客户名单.xlsx", final[0]["note"])
        self.assertEqual(final[1]["note"], "", "没读资料的子任务收尾卡片要干净")
        kinds = {e.get("kind") for e in events if e.get("type") == "delegate_progress"}
        self.assertEqual(kinds, {"research"}, "delegate_progress 事件必须带 kind（前端卡片据此分清调研/编程子代理）")


class TestDelegateDeliverAs(unittest.TestCase):
    """deliver_as 汇总交付（用户 5h：子任务只产 markdown，最后由编排层确定性地汇总成用户指定格式）。
    从根上杜绝「子任务跑完了、成品文件却没做出来」——不再依赖主代理事后记得调 make_document。"""

    def setUp(self):
        self._old_providers = tools._CHAT_PROVIDERS
        tools._CHAT_PROVIDERS = [{"type": "openai", "baseURL": "http://test", "apiKey": "k", "model": "m"}]

    def tearDown(self):
        tools._CHAT_PROVIDERS = self._old_providers

    def _tasks(self, n=3):
        return [{"title": f"子任务{i+1}", "prompt": f"做第{i+1}件事"} for i in range(n)]

    def test_deliver_docx_produces_file_event(self):
        """deliver_as=docx → 编排层直接把中间稿汇总成 docx 成品（side.file 下载卡），不依赖主代理收口。"""
        import base64
        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            return (f"# 结果：{prompt}", None)
        with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
            out = tools.tool_delegate_task({"tasks": self._tasks(2), "deliver_as": "docx", "deliver_title": "汇总报告"})
        self.assertIsInstance(out, dict, "deliver_as 成功时必须返回带 side 的 dict（走 make_document 同一条下载管道）")
        self.assertIn("side", out)
        ev = out["side"].get("file") or (out["side"].get("files") or [None])[0]
        self.assertIsNotNone(ev, "side 里必须有 file 事件（下载卡片）")
        data = base64.b64decode(ev["b64"])
        self.assertTrue(data[:2] == b"PK", "产出的必须是真 docx（zip 魔数 PK）")
        self.assertIn("汇总报告", ev.get("name", ""))
        self.assertIn("2 个子任务已并行处理完", out["text"])
        self.assertIn("下载卡片", out["text"])

    def test_deliver_partial_failure_still_delivers(self):
        """部分子任务失败 → 成功的照常汇总成交品，回执如实标注未完成数。"""
        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            if "第2件" in prompt:
                return (None, "模拟失败")
            return (f"# 结果：{prompt}", None)
        with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
            out = tools.tool_delegate_task({"tasks": self._tasks(3), "deliver_as": "word"})
        self.assertIsInstance(out, dict)
        self.assertIn("2 个成功、1 个未完成", out["text"])

    def test_deliver_invalid_format_guides(self):
        out = tools.tool_delegate_task({"tasks": self._tasks(2), "deliver_as": "mp3"})
        self.assertIn("deliver_as", out)
        self.assertIn("docx", out)

    def test_deliver_failure_never_loses_content(self):
        """汇总生成失败 → 绝不丢中间稿：退回完整 markdown + 如实说明。"""
        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            return (f"# 结果：{prompt}", None)
        with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run), \
                mock.patch.object(tools, "tool_make_document", return_value="模拟生成失败"):
            out = tools.tool_delegate_task({"tasks": self._tasks(2), "deliver_as": "docx"})
        self.assertIsInstance(out, str, "生成失败必须退回字符串中间稿（不丢内容），不是 dict")
        self.assertIn("没成功", out)
        self.assertIn("模拟生成失败", out)
        for i in range(2):
            self.assertIn(f"# 结果：做第{i+1}件事", out)

    def test_deliver_sections_clean_no_internal_wording(self):
        """成品章节结构：章节名=子任务名本身（绝不带内部口径「子任务：」）；子代理自带的一级大标题剥掉防标题套标题。"""
        captured = {}

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            return (f"# 子代理自己的大标题\n\n正文：{prompt} 的要点", None)

        def fake_make_document(mk):
            captured.update(mk)
            return {"text": "已生成", "side": {"file": {"name": "x.docx", "b64": "", "mime": "", "ext": "docx"}}}

        with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run), \
                mock.patch.object(tools, "tool_make_document", side_effect=fake_make_document):
            tools.tool_delegate_task({"tasks": [{"title": "行业政策调研", "prompt": "调研A"},
                                                {"title": "竞品分析", "prompt": "调研B"}],
                                      "deliver_as": "docx", "deliver_title": "汇总报告"})
        content = captured.get("content", "")
        self.assertTrue(content.startswith("# 汇总报告"), "成品必须以交付标题开篇")
        self.assertNotIn("子任务：", content, "交付成品绝不带内部口径「子任务：」（用户看得懂、不能露内部说法）")
        self.assertIn("## 行业政策调研", content)
        self.assertIn("## 竞品分析", content)
        self.assertNotIn("子代理自己的大标题", content, "子代理自带的一级标题必须剥掉（章节头统一由编排层给）")
        self.assertIn("正文：调研A 的要点", content)

    def test_deliver_appends_sources_section(self):
        """溯源进成品：子任务读过的资料汇成「资料来源」小节附在成品末尾（报告类交付物有据可查）。"""
        captured = {}

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, on_source=None, **_):
            if "调研A" in prompt and on_source:
                on_source("read_file", "行业政策.pdf")
            return ("正文要点", None)

        def fake_make_document(mk):
            captured.update(mk)
            return {"text": "已生成", "side": {"file": {"name": "x.docx", "b64": "", "mime": "", "ext": "docx"}}}

        with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run), \
                mock.patch.object(tools, "tool_make_document", side_effect=fake_make_document):
            tools.tool_delegate_task({"tasks": [{"title": "政策调研", "prompt": "调研A"},
                                                {"title": "竞品分析", "prompt": "调研B"}],
                                      "deliver_as": "docx"})
        content = captured.get("content", "")
        self.assertIn("## 资料来源", content, "成品必须附资料来源小节（有据可查）")
        self.assertIn("行业政策.pdf（政策调研）", content, "来源要标清是哪个子任务读的")

    def test_no_deliver_as_keeps_markdown_flow(self):
        """不传 deliver_as 且用户没明确要格式 → 维持原行为：返回 markdown 中间稿让主代理收口（零回归）。"""
        old_hint = tools._USER_FORMAT_HINT
        tools.set_user_format_hint(None)  # 防其它用例残留全局格式意图污染本条零回归断言
        try:
            def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
                return (f"# 结果：{prompt}", None)
            with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
                out = tools.tool_delegate_task({"tasks": self._tasks(2)})
            self.assertIsInstance(out, str)
            self.assertIn("请据它们收口", out)
        finally:
            tools.set_user_format_hint(old_hint)

    def test_user_format_hint_auto_delivers(self):
        """用户原话已明确要 Word（_USER_FORMAT_HINT）而模型漏传 deliver_as → 自动按用户要求兜底交付成品，
        不让「子任务跑完、成品没做」取决于模型记没记得传参（一开始就不要犯错）。"""
        old_hint = tools._USER_FORMAT_HINT
        tools.set_user_format_hint("docx")
        try:
            def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
                return (f"# 结果：{prompt}", None)
            with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
                out = tools.tool_delegate_task({"tasks": self._tasks(2)})  # 没传 deliver_as
            self.assertIsInstance(out, dict, "用户明确要了格式就必须自动兜底交付（side.file 成品），不能退回中间稿")
            self.assertIn("side", out)
        finally:
            tools.set_user_format_hint(old_hint)


class TestDelegateCodeMode(unittest.TestCase):
    """编程子代理（mode=code）：隔离子工作区写代码 → 编排层确定性合并回主工作区。
    红线：子代理互不碰主工作区；同名冲突改名保留两份（绝不覆盖、绝不丢产出）；无 shell。"""

    def setUp(self):
        self._old_providers = tools._CHAT_PROVIDERS
        tools._CHAT_PROVIDERS = [{"type": "openai", "baseURL": "http://test", "apiKey": "k", "model": "m"}]
        self._old_fs_write = tools._ALLOW_FS_WRITE
        tools.set_fs_write(True)  # 编程子代理需父会话有写权限（授权面一致）——多数用例在已授权场景下验

    def tearDown(self):
        tools._CHAT_PROVIDERS = self._old_providers
        tools.set_fs_write(self._old_fs_write)

    def test_code_mode_requires_parent_write_permission(self):
        """授权面一致（安全红线）：父会话没被授予写文件权限时，编程子代理一律拒并如实指路——绝不能借子代理绕道越权。"""
        import os
        import tempfile
        tools.set_fs_write(False)
        with tempfile.TemporaryDirectory() as td:
            with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}):
                out = tools.tool_delegate_task({"tasks": [{"title": "甲", "prompt": "做甲"}, {"title": "乙", "prompt": "做乙"}],
                                                "mode": "code"})
        self.assertIn("写文件权限", out)
        self.assertIn("research", out)

    def test_code_banned_list_keeps_write_only(self):
        """编程子代理禁用名单＝调研名单 minus write_file/edit_file；shell/浏览器/产成品工具仍全禁。"""
        code_banned = set(tools._DELEGATE_CODE_BANNED_TOOLS)
        self.assertNotIn("write_file", code_banned)
        self.assertNotIn("edit_file", code_banned)
        for t in ("run_command", "browser", "operate_computer", "delete_file", "make_document",
                  "delegate_task", "send_file"):
            self.assertIn(t, code_banned, f"编程子代理仍必须禁用 {t}（无人值守·无 shell 红线）")

    def test_code_payload_scoped_to_isolated_workspace(self):
        """编程子代理载荷：allow_fs_write=True、OWLAGENT_FS_ROOT 指向隔离子工作区、写工具不在禁用名单。"""
        import io
        import tempfile
        from pathlib import Path
        captured = {}

        class P:
            def __init__(self):
                self.stdin = io.BytesIO()
                self.stdout = io.BytesIO(
                    b'{"type":"delta","text":"\xe5\x81\x9a\xe5\xa5\xbd\xe4\xba\x86"}\n'
                    b'{"type":"done"}\n')
                self.stderr = io.BytesIO(b"")
            def kill(self):
                pass
            def poll(self):
                return 0

        def fake_popen(cmd, **kwargs):
            captured["env"] = kwargs.get("env") or {}
            return P()

        import subprocess as sp
        with tempfile.TemporaryDirectory() as td:
            ws = Path(td) / "子代理工作区" / "1-写页面"
            with mock.patch.object(sp, "Popen", side_effect=fake_popen):
                text, err = tools._run_delegate_subtask([{"type": "openai", "model": "m"}], "写个页面", 60, workspace=ws)
            self.assertIsNone(err)
            self.assertEqual(text, "做好了")
            self.assertEqual(captured["env"].get("OWLAGENT_FS_ROOT"), str(ws),
                             "编程子代理的 FS 根必须指向它自己的隔离子工作区")
            self.assertTrue(ws.is_dir(), "隔离子工作区必须被真建出来")

        # 载荷断言（research 载荷那套基础上，编程模式多放开写权限）
        captured_payload = {}

        class _FakeStdin(io.BytesIO):
            def close(self):
                captured_payload.update(json.loads(self.getvalue().decode("utf-8")))
                super().close()

        class P2(P):
            def __init__(self):
                super().__init__()
                self.stdin = _FakeStdin()

        with tempfile.TemporaryDirectory() as td:
            with mock.patch.object(sp, "Popen", side_effect=lambda cmd, **kw: P2()):
                tools._run_delegate_subtask([{"type": "openai", "model": "m"}], "写个页面", 60, workspace=Path(td) / "ws")
        p = captured_payload
        self.assertTrue(p.get("allow_fs_write"), "编程子代理必须放开写权限")
        from owlagent_engine import delegate as _dg
        self.assertEqual(set(p.get("disabled_tools") or []), set(tools.TOOLS) - set(_dg._DELEGATE_CODE_ALLOWED_TOOLS))
        self.assertLessEqual(set(tools._DELEGATE_CODE_BANNED_TOOLS), set(p.get("disabled_tools") or []))
        self.assertIn("编程子代理", str((p.get("messages") or [{}])[0].get("content", "")))
        for k in ("allow_shell", "allow_browser", "allow_operate"):
            self.assertNotIn(k, p, f"编程子代理载荷绝不含高危开关 {k}")

    def test_merge_conflict_rename_never_overwrite(self):
        """合并：同名不同内容 → 改名「（子任务N）」保留两份，主工作区已有文件绝不被覆盖。"""
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as td:
            root = Path(td) / "main"
            ws1 = Path(td) / "ws1"
            ws2 = Path(td) / "ws2"
            for d in (root, ws1, ws2):
                (d / "src").mkdir(parents=True)
            (root / "src" / "app.py").write_text("主工作区原有代码", encoding="utf-8")
            (ws1 / "src" / "app.py").write_text("子任务1的代码", encoding="utf-8")
            (ws2 / "src" / "app.py").write_text("子任务2的代码", encoding="utf-8")
            merged = tools._merge_delegate_workspaces(root, [(0, ws1), (1, ws2)])
            self.assertEqual((root / "src" / "app.py").read_text(encoding="utf-8"), "主工作区原有代码",
                             "主工作区已有文件绝不被覆盖")
            names = sorted(p.name for p in (root / "src").iterdir())
            self.assertEqual(len(names), 3, "冲突两份都必须保留（改名），一个都不丢")
            self.assertEqual(len(merged), 2)
            self.assertTrue(all(r for _, _, r in merged), "两条都该标冲突改名")
            texts = sorted(p.read_text(encoding="utf-8") for p in (root / "src").iterdir())
            self.assertIn("子任务1的代码", texts)
            self.assertIn("子任务2的代码", texts)

    def test_merge_identical_skips_idempotent(self):
        """合并：内容一模一样 → 幂等跳过（重跑不翻倍）；嵌套目录照原结构合并。"""
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as td:
            root = Path(td) / "main"
            ws1 = Path(td) / "ws1"
            (root / "a" / "b").mkdir(parents=True)
            (ws1 / "a" / "b").mkdir(parents=True)
            (root / "a" / "b" / "same.txt").write_text("一样", encoding="utf-8")
            (ws1 / "a" / "b" / "same.txt").write_text("一样", encoding="utf-8")
            (ws1 / "a" / "b" / "new.txt").write_text("新的", encoding="utf-8")
            merged = tools._merge_delegate_workspaces(root, [(0, ws1)])
            self.assertEqual(len(merged), 1, "相同内容必须幂等跳过")
            self.assertEqual(Path(merged[0][0]), root / "a" / "b" / "new.txt")
            self.assertEqual((root / "a" / "b" / "new.txt").read_text(encoding="utf-8"), "新的")

    def test_code_mode_orchestration_merges_and_reports(self):
        """端到端编排（mock 子进程）：隔离区写码 → 合并回主工作区 + files_changed 事件 + 回执列文件。"""
        import os
        import tempfile
        from pathlib import Path

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            self.assertIsNotNone(workspace, "code 模式必须给每个子代理隔离工作区")
            marker = "A" if "甲" in prompt else "B"
            ws = Path(str(workspace))
            ws.mkdir(parents=True, exist_ok=True)  # 真子代理在 _run_delegate_subtask 里建；mock 自己建
            (ws / "comp.py").write_text(f"# 子任务{marker}的组件", encoding="utf-8")
            return (f"子任务{marker}做完了：写了 comp.py", None)

        events = []
        old_ev = tools._TASK_EVENT
        tools.set_task_event(events.append)
        old_turn = list(tools._FILES_CHANGED_TURN)
        try:
            with tempfile.TemporaryDirectory() as td:
                with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}), \
                        mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run), \
                        mock.patch.object(tools, "_progress_flush") as flush_mock:
                    out = tools.tool_delegate_task({"tasks": [{"title": "组件甲", "prompt": "写甲组件"},
                                                              {"title": "组件乙", "prompt": "写乙组件"}],
                                                    "mode": "code"})
                root = Path(td)
                produced = sorted(p.name for p in root.glob("comp*.py"))
                self.assertEqual(len(produced), 2, "两个子任务的同名产出都必须合并回来（冲突改名·两份都留）")
                self.assertIn("已合并回主工作区", out)
                self.assertIn("改名保留两份", out)
                fc = [e for e in events if e.get("type") == "files_changed"]
                self.assertEqual(len(fc), 2, "每个合并回来的文件都要发 files_changed（工作台文件改动卡可见）")
                self.assertTrue(flush_mock.called, "合并落账必须触发进展档案同步（「项目进展.md」最近改动不漏这批文件）")
        finally:
            tools.set_task_event(old_ev)
            tools._FILES_CHANGED_TURN[:] = old_turn

    def test_code_mode_requires_workspace(self):
        """没有对话工作区的环境 → 如实引导，不硬跑。"""
        import os
        with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": ""}):
            out = tools.tool_delegate_task({"tasks": [{"title": "甲", "prompt": "做甲"}, {"title": "乙", "prompt": "做乙"}],
                                            "mode": "code"})
        self.assertIn("工作区", out)

    def test_project_readme_follows_isolated_workspace(self):
        """项目说明随隔离区走：主工作区有「项目说明.md」→ 编程子代理的隔离区里自动有一份（用户立的规矩对子代理同样生效）。"""
        import io
        import os
        import tempfile
        from pathlib import Path

        class P:
            def __init__(self):
                self.stdin = io.BytesIO()
                self.stdout = io.BytesIO(b'{"type":"delta","text":"ok"}\n' b'{"type":"done"}\n')
                self.stderr = io.BytesIO(b"")
            def kill(self):
                pass
            def poll(self):
                return 0

        import subprocess as sp
        with tempfile.TemporaryDirectory() as td:
            Path(td, "项目说明.md").write_text("项目规矩：代码注释用中文。", encoding="utf-8")
            ws = Path(td) / "子代理工作区" / "1-写组件"
            with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}), \
                    mock.patch.object(sp, "Popen", side_effect=lambda cmd, **kw: P()):
                tools._run_delegate_subtask([{"type": "openai", "model": "m"}], "写组件", 60, workspace=ws)
            copied = ws / "项目说明.md"
            self.assertTrue(copied.is_file(), "隔离区必须带上一份项目说明（子代理也守用户立的规矩）")
            self.assertIn("代码注释用中文", copied.read_text(encoding="utf-8"))

    def test_invalid_mode_guides(self):
        out = tools.tool_delegate_task({"tasks": [{"title": "甲", "prompt": "做甲"}, {"title": "乙", "prompt": "做乙"}],
                                        "mode": "fly"})
        self.assertIn("mode", out)
        self.assertIn("research", out)

    def test_code_retry_wipes_stale_workspace(self):
        """编程子代理重试前清空隔离区：第一次失败留下的半成品绝不混进最终合并（只认重跑后的干净产出）。"""
        import os
        import tempfile
        from pathlib import Path
        calls = {"n": 0}

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            ws = Path(str(workspace))
            ws.mkdir(parents=True, exist_ok=True)
            if "甲" in prompt:
                calls["n"] += 1
                if calls["n"] == 1:
                    (ws / "half-baked.py").write_text("# 失败次留下的半成品", encoding="utf-8")
                    return (None, "连接超时")
                (ws / "good.py").write_text("# 重跑后的干净产出", encoding="utf-8")
                return ("甲做好了", None)
            (ws / "ok.py").write_text("# 乙的产出", encoding="utf-8")
            return ("乙做好了", None)

        with tempfile.TemporaryDirectory() as td:
            with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}), \
                    mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
                tools.tool_delegate_task({"tasks": [{"title": "甲", "prompt": "做甲"}, {"title": "乙", "prompt": "做乙"}],
                                          "mode": "code"})
            root = Path(td)
            self.assertTrue((root / "good.py").is_file(), "重跑后的干净产出必须合并回来")
            self.assertTrue((root / "ok.py").is_file())
            self.assertFalse((root / "half-baked.py").exists(), "失败次的半成品绝不混进最终合并")

    @mock.patch.object(tools, "_JOB_ID", "single-resume-job")
    def test_code_mode_resume_and_meta_never_merged(self):
        """编程子代理断点复用：跑成后隔离区留「完成标记」（指纹+汇报底稿）——同名同 prompt 第二遍直接沿用不重跑；
        完成标记/汇报底稿/项目说明副本这类非产出文件绝不合并进主工作区。"""
        import os
        import tempfile
        from pathlib import Path
        calls = {"n": 0}

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            calls["n"] += 1
            ws = Path(str(workspace))
            ws.mkdir(parents=True, exist_ok=True)
            marker = "A" if "甲" in prompt else "B"
            (ws / f"file_{marker}.py").write_text(f"# {marker} 的代码", encoding="utf-8")
            return (f"报告{marker}", None)

        tasks = [{"title": "甲", "prompt": "做甲"}, {"title": "乙", "prompt": "做乙"}]
        with tempfile.TemporaryDirectory() as td:
            env = {"OWLAGENT_FS_ROOT": td}
            with mock.patch.dict(os.environ, env), \
                    mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
                tools.tool_delegate_task({"tasks": tasks, "mode": "code"})
            self.assertEqual(calls["n"], 2)
            root = Path(td)
            self.assertFalse((root / ".delegate-done").exists(), "完成标记绝不合并进主工作区（编排元数据非产出）")
            self.assertFalse((root / ".delegate-report.md").exists(), "汇报底稿绝不合并进主工作区")
            self.assertTrue((root / "file_A.py").is_file())

            # 把标记时间往回拨（模拟快过期）——复用后必须被刷新（滑动窗口，连着用不会过期）
            done_file = root / "子代理工作区" / "1-甲" / ".delegate-done"
            self.assertTrue(done_file.is_file())
            stale = done_file.stat().st_mtime - 600
            os.utime(done_file, (stale, stale))

            def fake_run2(*a, **kw):
                raise AssertionError("第二遍绝不该再派子代理（完成标记新鲜且 prompt 一致 → 必须复用）")
            with mock.patch.dict(os.environ, env), \
                    mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run2):
                out2 = tools.tool_delegate_task({"tasks": tasks, "mode": "code"})
            self.assertIn("沿用", out2, "第二遍必须如实标注沿用（不假装重跑）")
            self.assertIn("报告A", out2, "复用的汇报底稿必须进回执")
            self.assertGreater(done_file.stat().st_mtime, stale + 300, "复用必须刷新完成标记时间（滑动窗口不过期）")

    @mock.patch.object(tools, "_JOB_ID", "single-resume-job")
    def test_code_mode_resume_fingerprint_mismatch_reruns(self):
        """编程子代理断点复用·指纹对不上：同名子任务但 prompt 变了 → 绝不错拿旧产出，重跑。"""
        import os
        import tempfile
        from pathlib import Path
        calls = {"n": 0}

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            calls["n"] += 1
            ws = Path(str(workspace))
            ws.mkdir(parents=True, exist_ok=True)
            (ws / "out.py").write_text(f"# prompt={prompt}", encoding="utf-8")
            return ("报告", None)

        with tempfile.TemporaryDirectory() as td:
            env = {"OWLAGENT_FS_ROOT": td}
            with mock.patch.dict(os.environ, env), \
                    mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
                tools.tool_delegate_task({"tasks": [{"title": "甲", "prompt": "做甲"}, {"title": "乙", "prompt": "做乙"}], "mode": "code"})
            self.assertEqual(calls["n"], 2)
            # prompt 变了（甲的任务内容不同）→ 甲必须重跑（乙指纹一致仍复用）
            with mock.patch.dict(os.environ, env), \
                    mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
                tools.tool_delegate_task({"tasks": [{"title": "甲", "prompt": "做甲·改了"}, {"title": "乙", "prompt": "做乙"}], "mode": "code"})
            self.assertEqual(calls["n"], 3, "prompt 变了的子任务必须重跑、没变的复用")



class TestDelegateRealSpawnE2E(unittest.TestCase):
    """真 spawn 子代理端到端（本地假模型服务器·不烧额度、不起外部连接）：
    真子进程跑通「spawn → 流式读事件 → 聚合」整条链路——这是 mock 编排测试覆盖不到的真实集成面。"""

    def test_real_spawn_two_subtasks_aggregate(self):
        import http.server
        import threading

        hits = {"n": 0}

        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                hits["n"] += 1
                self.rfile.read(int(self.headers.get("Content-Length") or 0))
                payload = (
                    'data: {"choices":[{"index":0,"delta":{"content":"子代理真跑产出的中间稿"},"finish_reason":null}]}\n\n'
                    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
                    "data: [DONE]\n\n"
                )
                data = payload.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *a):  # 静默（不打测试输出）
                pass

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        old = tools._CHAT_PROVIDERS
        tools._CHAT_PROVIDERS = [{
            "type": "openai",
            "baseURL": "http://127.0.0.1:%d/v1" % srv.server_address[1],
            "apiKey": "x",
            "model": "fake-e2e",
        }]
        try:
            out = tools.tool_delegate_task({"tasks": [{"title": "甲", "prompt": "做甲"}, {"title": "乙", "prompt": "做乙"}]})
        finally:
            tools._CHAT_PROVIDERS = old
            srv.shutdown()
            srv.server_close()
        self.assertIsInstance(out, str)
        self.assertIn("2 个成功", out, "两个真 spawn 的子代理都必须真跑成（本地假模型秒回）")
        self.assertIn("子代理真跑产出的中间稿", out, "子代理真实产出必须聚合进回执")
        self.assertGreaterEqual(hits["n"], 2, "两个子代理必须各自真发过 HTTP 请求到模型口（防假绿：没真 spawn 也算过）")


class TestDelegateCodeModeRealSpawnE2E(unittest.TestCase):
    """编程子代理真链路端到端（本地假模型·不烧额度）：假模型先发 write_file 工具调用再收尾——
    真子进程隔离写盘 → 编排层真合并回主工作区（两个子代理写同名文件 → 真验冲突改名保留两份）。"""

    def test_code_mode_real_spawn_writes_and_merges(self):
        import http.server
        import json as J
        import os
        import tempfile
        import threading
        from pathlib import Path

        hits = {"n": 0}

        def sse(obj):
            return "data: " + J.dumps(obj, ensure_ascii=False) + "\n\n"

        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                hits["n"] += 1
                body = J.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
                msgs = body.get("messages") or []
                has_tool_result = any(m.get("role") == "tool" for m in msgs)
                if has_tool_result:
                    payload = (sse({"choices": [{"index": 0, "delta": {"content": "代码写好了"}, "finish_reason": None}]})
                               + sse({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]})
                               + "data: [DONE]\n\n")
                else:
                    joined = " ".join(str(m.get("content") or "") for m in msgs)
                    marker = "甲" if "做甲" in joined else "乙"
                    args_str = J.dumps({"path": "hello.py", "content": "# 子代理%s真写\nprint('%s')\n" % (marker, marker)},
                                       ensure_ascii=False)
                    payload = (sse({"choices": [{"index": 0, "delta": {"tool_calls": [
                        {"index": 0, "id": "call_1", "type": "function",
                         "function": {"name": "write_file", "arguments": args_str}}]}, "finish_reason": None}]})
                               + sse({"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]})
                               + "data: [DONE]\n\n")
                data = payload.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *a):
                pass

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        old_providers = tools._CHAT_PROVIDERS
        old_fs_write = tools._ALLOW_FS_WRITE
        tools._CHAT_PROVIDERS = [{
            "type": "openai",
            "baseURL": "http://127.0.0.1:%d/v1" % srv.server_address[1],
            "apiKey": "x",
            "model": "fake-e2e",
        }]
        tools.set_fs_write(True)
        try:
            with tempfile.TemporaryDirectory() as td:
                with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": td}):
                    out = tools.tool_delegate_task({"tasks": [{"title": "组件甲", "prompt": "做甲"}, {"title": "组件乙", "prompt": "做乙"}],
                                                    "mode": "code"})
                root = Path(td)
                f1 = root / "hello.py"
                f2 = root / "hello（子任务2）.py"
                self.assertTrue(f1.is_file(), "编程子代理真写的文件必须真合并回主工作区")
                self.assertTrue(f2.is_file(), "同名冲突必须改名保留两份（绝不覆盖、绝不丢产出）")
                texts = {f1.read_text(encoding="utf-8"), f2.read_text(encoding="utf-8")}
                self.assertEqual(texts, {"# 子代理甲真写\nprint('甲')\n", "# 子代理乙真写\nprint('乙')\n"},
                                 "两个子代理的真实产出必须分毫不差都在")
                self.assertIn("已合并回主工作区", out)
                self.assertGreaterEqual(hits["n"], 4, "两个子代理各两轮（工具调用+收尾）必须真发 HTTP（防假绿）")
        finally:
            tools._CHAT_PROVIDERS = old_providers
            tools.set_fs_write(old_fs_write)
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
