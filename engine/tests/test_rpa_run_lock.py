# -*- coding: utf-8 -*-
"""同一条流程同时只跑一份：面板、对话、定时任务各在自己的进程里跑，靠流程库里的文件锁互相知道。

该拦的拦下并说清楚；子流程、链式触发、单步试跑、停止后马上再执行都不误拦；锁用不了时照常执行。
"""
import errno
import os
import subprocess
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import filelock, tools
from owlagent_engine.rpa import runner, store
from tests.test_rpa_resume_secret import _approve, _call, _Case, _type_step

BUSY = "这个流程正在执行中，等它跑完或先停止"
# 另一个进程占住流程：占好了回一行，然后按要求过一会儿放开，或者一直占着等人来结束它
HOLDER = """
import os, sys, time
from owlagent_engine.rpa.store import FlowStore
with FlowStore(sys.argv[1]).running(sys.argv[2]) as free:
    print(f"占住了 {os.getpid()}" if free else "没占到", flush=True)
    time.sleep(float(sys.argv[3]))
"""


class _Lock(_Case):
    def setUp(self):
        super().setUp()
        self.wait(0)
        self.x = self.make(steps=[_type_step("甲")])
        self.y = self.make(steps=[_type_step("乙")])

    def wait(self, seconds):
        p = mock.patch.object(store.FlowStore, "RUN_LOCK_WAIT_S", seconds)
        p.start()
        self.addCleanup(p.stop)

    def chat(self, flow_id):
        """对话和定时任务的入口，返回 (回执, 附带标记)。"""
        with mock.patch.object(runner, "execute_step", side_effect=self._execute):
            return tools.run_tool("rpa_run_flow", {"flow": flow_id})

    def panel(self, flow_id, **req):
        return self.rpa("run", id=flow_id, **req)

    def runs(self, flow_id):
        return len(self.st.last_runs(flow_id, n=20))

    def free(self, flow_id, st=None):
        with (st or self.st).running(flow_id) as free:
            return free

    def elsewhere(self, flow_id, seconds):
        """另起一个进程占住它。"""
        env = {**os.environ, "PYTHONIOENCODING": "utf-8"}
        executable = sys.executable
        if os.name == "nt" and sys.prefix != sys.base_prefix:
            # Windows venv 的 python.exe 是转发进程，杀掉它后真正持锁的解释器可能还在。
            # 和 multiprocessing 一样直接启动解释器，保留当前虚拟环境，并核实 Popen 持有的就是持锁进程。
            executable = sys._base_executable
            env["__PYVENV_LAUNCHER__"] = sys.executable
        child = subprocess.Popen([executable, "-c", HOLDER, str(self.root), flow_id, str(seconds)], cwd=Path(__file__).resolve().parent.parent,
                                 env=env, stdout=subprocess.PIPE, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        self.addCleanup(child.stdout.close)
        self.addCleanup(child.wait)
        self.addCleanup(child.kill)
        self.assertEqual(child.stdout.readline().decode("utf-8").strip(), f"占住了 {child.pid}")
        return child


class TestOneAtATime(_Lock):
    def test_chat(self):
        with self.st.running(self.x):
            said, side = self.chat(self.x)
            self.assertIn(BUSY, said)
            self.assertTrue(side.get("error"), "没执行不能算成功：放进别的流程里会当成做完了，同一轮里也再调不动")
            self.assertEqual((self.typed, self.runs(self.x)), ([], 0))
            self.assertIn("全部成功", self.chat(self.y)[0], "别的流程不受影响")
        self.assertIn("全部成功", self.chat(self.x)[0])
        self.assertEqual((self.typed, self.runs(self.x)), (["乙", "甲"], 1))

    def test_panel(self):
        with self.st.running(self.x):
            self.assertEqual(self.panel(self.x), {"type": "error", "error": BUSY})
            self.assertEqual((self.typed, self.runs(self.x)), ([], 0))
            self.assertEqual(self.panel(self.y)["data"]["status"], "succeeded")
        self.assertEqual(self.panel(self.x)["data"]["status"], "succeeded")

    def test_both_entries_hold_it_only_while_running(self):
        seen = []

        def step(node, run_tool_fn=None):
            seen.append(self.free(self.x))
            if len(seen) > 2:
                raise ValueError("坏了")
            return _Case._execute(self, node)
        self._execute = step
        for run in (self.panel, self.chat, self.panel, self.chat):
            run(self.x)
            self.assertTrue(self.free(self.x), "跑完了、出错了都要放开")
        self.assertEqual(seen, [False] * 4, "正在跑的时候，别处拿不到")

    def test_free_while_waiting_for_someone(self):
        """停下来等审批，不算在跑；续跑被拦下，也要放开。"""
        fid = self.make(steps=[_approve(), _type_step("${密码}")])
        self.pause(fid)
        self.assertTrue(self.free(fid))
        self.write_key("cd" * 32)
        self.refused(fid)
        self.assertTrue(self.free(fid))
        self.write_key(self.key)
        self.resume(fid)


class TestAcrossProcesses(_Lock):
    def test_gone_process_leaves_nothing_behind(self):
        """占着它的进程被强行结束，来不及收尾：系统会放开，不会一直说正在执行中。"""
        child = self.elsewhere(self.x, 60)
        self.assertEqual(self.panel(self.x)["error"], BUSY)
        self.assertIn(BUSY, self.chat(self.x)[0])
        child.kill()
        child.wait()
        self.assertEqual(self.panel(self.x)["data"]["status"], "succeeded")

    def test_run_again_right_after_stopping(self):
        """刚点了停止，上一趟还要一会儿才退干净：等它一下，不误拦。"""
        self.wait(20)
        self.elsewhere(self.x, 0.4)
        self.assertEqual(self.panel(self.x)["data"]["status"], "succeeded")
        self.elsewhere(self.x, 0.4)
        self.assertIn("全部成功", self.chat(self.x)[0])


class TestNotInTheWay(_Lock):
    def test_sub_flow_that_is_running_elsewhere(self):
        """A 里调用 B：B 是 A 的一部分，B 自己正在别处跑也照旧。"""
        a = self.make(steps=[_call(self.y), _type_step("甲"), _call(self.y, "again")])
        with self.st.running(self.y):
            self.assertEqual(self.panel(a)["data"]["status"], "succeeded")
        self.assertEqual(self.typed, ["乙", "甲", "乙"])

    def test_flow_that_runs_another_through_the_chat_tool(self):
        """步骤里用「执行流程」这个能力：跑别的流程照旧，绕回来跑自己会被拦下，这一步如实算失败。"""
        real = runner.execute_step
        self._execute = lambda node, run_tool_fn=None: real(node) if node["kind"] == "plugin.call" else _Case._execute(self, node)
        call = {"id": "p", "kind": "plugin.call", "risk": "low", "success_check": {"not_empty": True}, "on_error": "abort"}
        a = self.make(steps=[{**call, "params": {"tool": "rpa_run_flow", "args": {"flow": self.y}}}])
        self.assertEqual(self.panel(a)["data"]["status"], "succeeded")
        self.assertEqual(self.typed, ["乙"])
        self.st.update(a, {"steps": [{**call, "params": {"tool": "rpa_run_flow", "args": {"flow": a}}}]})
        got = self.panel(a)["data"]
        self.assertEqual(got["status"], "failed", got)
        self.assertIn(BUSY, got["error"])

    def test_chain(self):
        """A 成功后自动触发 B，B 再触发 C：各跑各的，前一个跑完就放开了。"""
        self.assertEqual(self.panel(self.x)["data"]["status"], "succeeded")
        self.assertEqual(self.panel(self.y, chain_depth=1, triggered_by="甲", unattended=True)["data"]["status"], "succeeded")
        self.assertEqual(self.panel(self.x, chain_depth=2, triggered_by="乙", unattended=True)["data"]["status"], "succeeded")

    def test_single_step_trial(self):
        with self.st.running(self.x):
            for _ in range(2):
                self.assertEqual(self.rpa("run-step", step=_type_step("甲"))["data"]["status"], "succeeded")


class TestLockFile(_Lock):
    def test_survives_moving_the_workspace(self):
        """账号改名会把工作区目录整个搬走。锁文件不在里面：Windows 上不挡搬家，搬完认的还是同一把锁。"""
        old, new = store.FlowStore(str(self.root), workspace="li"), store.FlowStore(str(self.root), workspace="wang")
        fid = old.create({"name": "丙", "steps": [_type_step("丙")]})["id"]
        with old.running(fid) as free:
            self.assertTrue(free)
            self.assertEqual([p for p in old.dir.parent.rglob("*") if p.is_file()], [old._file(fid)])
            new.dir.rmdir()
            new.dir.parent.rmdir()
            old.dir.parent.rename(new.dir.parent)
            self.assertFalse(self.free(fid, new))
        self.assertTrue(self.free(fid, new))

    def test_backup_skips_it(self):
        """备份和恢复跳过叫 logs 的目录（后端 zip.ts）。锁文件放在那里，正跑着流程时备份才不会读到锁着的文件。"""
        self.free(self.x)
        files = [p.relative_to(self.root).parts for p in self.root.rglob("*.lock")]
        self.assertEqual(files, [("rpa", "logs", "running", self.x + ".lock")])

    def test_gone_with_the_flow(self):
        self.free(self.x)
        self.assertTrue(self.st.delete(self.x))
        self.assertEqual([p for p in self.root.rglob("*") if self.x in p.name], [])

    def test_runs_anyway_when_locks_do_not_work(self):
        """盘不支持文件锁、目录写不进：查不出有没有在跑，照常执行。"""
        for code in (errno.ENOTSUP, errno.ENOLCK, errno.ENOSPC, errno.EROFS):
            with self.subTest(errno.errorcode[code]), mock.patch.object(filelock, "try_lock", side_effect=OSError(code, "不行")):
                self.assertEqual(self.panel(self.x)["data"]["status"], "succeeded")
                self.assertIn("全部成功", self.chat(self.x)[0])
        self.assertFalse((self.root / "rpa" / "logs" / "running" / (self.x + ".lock")).exists())
        (self.root / "rpa" / "logs" / "running").rmdir()
        (self.root / "rpa" / "logs" / "running").write_text("", encoding="utf-8")  # 该是目录的地方是个文件，建不出来
        self.assertEqual(self.panel(self.x)["data"]["status"], "succeeded")

    def test_windows(self):
        """Windows 上用的是另一个系统接口：被占着时报没有权限，盘不支持时报别的错，两种要分开。"""
        said = {"error": None}

        def locking(fd, mode, size):
            if said["error"]:
                raise said["error"]
        fake = types.SimpleNamespace(LK_NBLCK=2, locking=locking)
        path = str(self.root / "a.lock")
        with mock.patch.dict(sys.modules, {"msvcrt": fake}), mock.patch.object(filelock, "os", types.SimpleNamespace(name="nt")):
            filelock.try_lock(path).close()
            said["error"] = PermissionError(errno.EACCES, "占着")
            self.assertIsNone(filelock.try_lock(path))
            said["error"] = OSError(errno.EINVAL, "不支持")
            with self.assertRaises(OSError):
                filelock.try_lock(path)


if __name__ == "__main__":
    unittest.main()
