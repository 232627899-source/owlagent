# -*- coding: utf-8 -*-
"""流程列表附「上次执行」时不再逐个流程查盘（2026-09-19）。

此前 `rpa list` 对每个流程各调一次 last_runs，而 last_runs 每次都先「建一次运行账目录」再「查一次文件在不在」——
200 个流程＝400 次多余的磁盘操作（本机空闲时约 45 毫秒，机器一忙更慢）。现在：
① run_history_names() 一次扫出哪些流程有运行账；目录还没有＝空集；只读、不建目录；半截的临时文件不算账；
② last_runs(..., have=集合) 不在集合里的直接回 []；读运行账的路子一律不建目录（读就是读）；
③ `rpa list` 的结果与原来逐条查一字不差：有账的带 last_run（状态 / 时间 / 待核对 / 成本摘要），没账的不带。
④ 续跑被拦下过、流程还停在原处的，last_run 仍是暂停的那条，另带 last_refused＝为什么被拦下（2026-12-24）。
   怎么点都接不上的（没留断点、流程里有循环、接着跑到一半引擎没了）照旧显示最后一条，不然卡片上只剩点不动的「继续执行」。
"""
import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import rpatools  # noqa: E402
from owlagent_engine.rpa import runner, store, templates  # noqa: E402
from tests.test_rpa_resume_secret import _approve, _Case, _type_step  # noqa: E402


def _flow(name):
    return {
        "name": name,
        "risk_level": "low",
        "steps": [
            {"id": "s1", "kind": "wait.timeout", "risk": "low", "params": {"seconds": 1},
             "success_check": {"not_empty": True}},
        ],
    }


class TestRunHistoryScan(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="oa_rpa_scan_")
        self.st = store.FlowStore(self.d)
        self.runs_dir = self.st.dir.parent / "runs"

    def tearDown(self):
        shutil.rmtree(self.d, ignore_errors=True)

    def test_bad_flow_does_not_hide_valid_flows_or_rewrite_the_bad_file(self):
        good = self.st.create(_flow("保留"))
        archived = self.st.create(_flow("归档"))
        self.st.archive(archived["id"])
        target = self.st._file("rpa_broken")
        step = _flow("损坏")["steps"][0]
        malformed = [json.dumps({"name": "n", "steps": [{**step, **change}]}).encode()
                     for change in ({"risk": ["high"]}, {"on_error": {"action": "abort"}}, {"params": {"seconds": 10**400}})]
        for data in (*malformed, b"\xff\xfe\x80", b"null", b"[]", b"42", b'"text"', b"{", b'{"name":"n","steps":1}',
                     b'{"name":2,"steps":[]}', b'{"name":"n","steps":[{"kind":["bad"]}]}',
                     b'{"name":"n","steps":[{"id":[],"kind":"checkpoint","success_check":{"not_empty":true}}]}'):
            with self.subTest(data=data):
                target.write_bytes(data)
                self.assertEqual([f["id"] for f in self.st.list_all(status="draft")], [good["id"]])
                self.assertEqual([f["id"] for f in self.st.list_all(archived=True)], [archived["id"]])
                with self.assertRaisesRegex(store.FlowStoreError, "数据损坏"):
                    self.st.get("rpa_broken")
                self.assertEqual(target.read_bytes(), data)
        target.write_bytes(b"\x80")
        (self.st.dir / "folder.json").mkdir()
        self.assertEqual(set(self.listed()), {"保留"})

    def test_windows_bom_and_legacy_wait_are_read_without_rewriting(self):
        flow = self.st.create(_flow("旧流程"))
        target = self.st._file(flow["id"])
        flow["steps"][0]["params"]["seconds"] = 999999
        raw = json.dumps(flow, ensure_ascii=False).encode("utf-8-sig")
        target.write_bytes(raw)
        from owlagent_engine.rpa.dsl import WAIT_TIMEOUT_MAX
        for row in (self.st.get(flow["id"]), self.st.list_all()[0]):
            self.assertEqual(row["steps"][0]["params"]["seconds"], WAIT_TIMEOUT_MAX)
        self.assertEqual(target.read_bytes(), raw)

    def test_flow_removed_between_scan_and_read(self):
        good = self.st.create(_flow("保留"))
        gone = self.st.create(_flow("被另一进程删除"))
        target = self.st._file(gone["id"])
        original = Path.read_text

        def read(path, *args, **kwargs):
            if path == target:
                raise FileNotFoundError(path)
            return original(path, *args, **kwargs)

        with mock.patch.object(Path, "read_text", read):
            self.assertEqual([f["id"] for f in self.st.list_all()], [good["id"]])
            self.assertIsNone(self.st.get(gone["id"]))

    def test_directory_permission_and_disk_failures_are_not_an_empty_catalog(self):
        self.st.create(_flow("保留"))
        with mock.patch.object(os, "scandir", side_effect=PermissionError("目录不可读")), self.assertRaises(PermissionError):
            self.st.list_all()
        with mock.patch.object(Path, "read_text", side_effect=OSError("读盘失败")), self.assertRaisesRegex(OSError, "读盘失败"):
            self.st.list_all()

    def test_empty_scan_and_reads_never_create_runs_dir(self):
        f = self.st.create(_flow("甲"))
        if self.runs_dir.exists():
            raise AssertionError("前置：新建流程不该带出运行账目录（否则下面「读不建目录」考不到）")
        self.assertEqual(self.st.run_history_names(), set(), "还没有运行账目录＝空集")
        self.assertEqual(self.st.last_runs(f["id"]), [])
        self.assertEqual(self.st.last_runs(f["id"], n=1, have=set()), [])
        self.assertIsNone(self.st.latest_run(f["id"]))
        self.assertIsNone(self.st.last_failed_run(f["id"]))
        self.assertFalse(self.runs_dir.exists(), "读运行账的路子不许顺手建目录")

    def test_scan_only_counts_real_run_files(self):
        a = self.st.create(_flow("甲"))
        b = self.st.create(_flow("乙"))
        self.st.record_run(a["id"], {"status": "succeeded", "started_at": 1, "finished_at": 2})
        (self.runs_dir / (b["id"] + ".json.tmp")).write_text("[]", encoding="utf-8")  # 写到一半的临时文件
        names = self.st.run_history_names()
        self.assertEqual(names, {a["id"]}, "只认真落成的运行账，半截临时文件不算")
        self.assertEqual(len(self.st.last_runs(a["id"], n=1, have=names)), 1)
        self.assertEqual(self.st.last_runs(b["id"], n=1, have=names), [], "不在集合里的直接回空")
        self.assertEqual(self.st.last_runs(a["id"], n=5), self.st.last_runs(a["id"], n=5, have=names), "带不带集合，读到的账一样")

    def test_fast_catalog_commands_are_workspace_local(self):
        env = dict(os.environ, OWLAGENT_APP_DATA=self.d, PYTHONIOENCODING="utf-8")
        def call(cmd, req):
            result = subprocess.run([sys.executable, "-m", "owlagent_engine.cli", "rpa", cmd],
                                    cwd=Path(__file__).resolve().parent.parent, env=env, timeout=20,
                                    input=json.dumps(req).encode(), capture_output=True, check=True)
            return json.loads(result.stdout.decode("utf-8"))

        names = {"assembly": "工业机器人展台", "finance": "分月统计表"}
        for ws, name in names.items():
            flow = call("create", {**_flow(name), "ws": ws})["data"]
            self.assertEqual(flow["name"], name)
        self.assertEqual(call("create", {"name": ""})["type"], "error")
        for ws, name in names.items():
            self.assertEqual([row["name"] for row in call("list", {"ws": ws})["data"]], [name])
            self.assertEqual(call("list", {"ws": ws, "archived": True})["data"], [])
        self.assertEqual(call("list", {})["data"], [])

    def test_empty_history_never_checks_each_flow_or_reads_a_different_workspace(self):
        own = self.st.create(_flow("我的流程"))
        other = store.FlowStore(self.d, workspace="other")
        other.record_run(own["id"], {"status": "succeeded", "started_at": 1})
        with mock.patch.object(store.FlowStore, "last_shown") as inspect_run:
            self.assertEqual(self.listed(), {"我的流程": own})
            inspect_run.assert_not_called()
        self.st.record_run(own["id"], {"status": "failed", "started_at": 2})
        self.assertEqual(self.listed()["我的流程"]["last_run"], {"status": "failed", "at": 2})

    def test_plain_catalog_does_not_import_delete_and_resume_helpers(self):
        self.st.create(_flow("测试"))
        script = """
import sys, json
from owlagent_engine import cli
cli.main(['rpa', 'list'])
from owlagent_engine.rpa import store
print(json.dumps([name for name in ('shutil', 'hide', 'resume_seal', 'filelock') if name in vars(store)]))
"""
        result = subprocess.run([sys.executable, "-c", script], input=b"{}", capture_output=True, check=True, timeout=30,
                                cwd=Path(__file__).resolve().parent.parent, env=dict(os.environ, OWLAGENT_APP_DATA=self.d))
        row, loaded = result.stdout.decode("utf-8").splitlines()
        self.assertEqual(json.loads(row)["data"][0]["name"], "测试")
        self.assertEqual(json.loads(loaded), [])

    def test_cli_list_badges_unchanged(self):
        a = self.st.create(_flow("有账的"))
        b = self.st.create(_flow("没账的"))
        c = self.st.create(_flow("两次账"))
        self.st.record_run(a["id"], {"status": "succeeded", "started_at": 10, "finished_at": 20,
                                     "duration_ms": 1234, "step_count": 1, "unverified": 2})
        self.st.record_run(c["id"], {"status": "failed", "started_at": 30})
        self.st.record_run(c["id"], {"status": "succeeded", "started_at": 40, "finished_at": 50})
        by_name = self.listed()
        self.assertEqual(set(by_name), {"有账的", "没账的", "两次账"})
        self.assertEqual(by_name["有账的"]["last_run"],
                         {"status": "succeeded", "at": 20, "unverified": 2, "duration_ms": 1234, "step_count": 1})
        self.assertNotIn("last_run", by_name["没账的"], "没运行过的不带「上次执行」")
        self.assertEqual(by_name["两次账"]["last_run"], {"status": "succeeded", "at": 50}, "取的是最近那一次")
        self.assertFalse([f for f in by_name.values() if "last_refused" in f])

    def test_refused_to_go_on_still_waiting(self):
        """点「继续执行」被拦下一次，流程还停在原处等着：仍显示暂停，不变成失败，并说明为什么被拦下。"""
        no_mark = {"status": "waiting", "started_at": 10, "finished_at": 20}
        waiting = {**no_mark, "paused_node_index": 1}
        loops = [{"id": "l", "kind": kind, "risk": "low", "params": {"list": ["甲"], "check": "not_empty"}, "success_check": {"not_empty": True}}
                 for kind in ("loop.forEach", "loop.while")]
        refused = {"status": "failed", "started_at": 30, "finished_at": 31, "not_started": True, "error": "请先人工核对"}
        for name, runs, shown, why, *more in (
            ("被拦过一次", [waiting, refused], {"status": "waiting", "at": 20}, "请先人工核对"),
            ("还没点过继续", [no_mark], {"status": "waiting", "at": 20}, None),
            ("没留断点", [no_mark, refused], {"status": "failed", "at": 31}, None),
            ("又跑到一半断了", [{**waiting, "ran_again": True}, refused], {"status": "failed", "at": 31}, None),
            ("有逐项循环", [waiting, refused], {"status": "failed", "at": 31}, None, loops[0]),
            ("有条件循环", [waiting, refused], {"status": "failed", "at": 31}, None, loops[1]),
            ("被拦过两次", [waiting, {**refused, "error": "旧的原因"}, refused], {"status": "waiting", "at": 20}, "请先人工核对"),
            ("从没跑起来", [refused], {"status": "failed", "at": 31}, None),
            ("跑完以后又没跑起来", [waiting, {"status": "succeeded", "finished_at": 25}, refused], {"status": "failed", "at": 31}, None),
            ("拦下之后又跑完了", [waiting, refused, {"status": "succeeded", "finished_at": 40}], {"status": "succeeded", "at": 40}, None),
        ):
            with self.subTest(name):
                flow = _flow(name)
                fid = self.st.create({**flow, "steps": more + flow["steps"]})["id"]
                for run in runs:
                    self.st.record_run(fid, run)
                got = self.listed()[name]
                self.assertEqual(got["last_run"], shown)
                self.assertEqual(got.get("last_refused"), why)

    def listed(self):
        """走后端真正用的入口（rpa list），返回 {流程名: 这一行}。"""
        from owlagent_engine import cli
        old_env = {k: os.environ.get(k) for k in ("OWLAGENT_APP_DATA", "OWLAGENT_JOB_ID")}
        old_stdin = sys.stdin
        out = io.StringIO()
        try:
            os.environ["OWLAGENT_APP_DATA"] = self.d
            sys.stdin = io.StringIO("{}")
            with contextlib.redirect_stdout(out):
                ns = cli.build_parser().parse_args(["rpa", "list"])
                ns.func(ns)
        finally:
            sys.stdin = old_stdin
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        res = json.loads(out.getvalue().strip().splitlines()[-1])
        self.assertEqual(res.get("type"), "result")
        return {f["name"]: f for f in res["data"]}


class _Killed(BaseException):
    """进程被系统结束：什么都来不及做。"""


class TestCannotGoOn(_Case):
    """真跑一遍：暂停、点继续、被拦下，再看流程列表。"""

    def _execute(self, node, run_tool_fn=None):
        if node["params"].get("text") == "出事":
            raise self.trouble
        return super()._execute(node, run_tool_fn)

    def row(self):
        return self.rpa("list")["data"][0]

    def test_step_that_waits_for_a_person_after_failing(self):
        """自带模板「每日数据报表」：登录审批，再校验首页，没对上就「失败暂停等人工处理」，这种暂停没留断点。
        点继续被拦下以后，卡片要能重新执行。"""
        ask, check = (s for s in templates.get_template("tpl_daily_report")["steps"] if s["id"] in ("s2", "s6"))
        self.assertEqual(check["on_error"], "wait_human")
        fid = self.make(steps=[ask, check])
        self.pause(fid, page_title="登录页")
        self.resume(fid, "waiting")
        self.assertEqual(self.row()["last_run"]["status"], "waiting")
        self.assertIn("请重新执行", self.refused(fid))
        self.assertEqual(self.row()["last_run"]["status"], "failed")
        self.assertNotIn("last_refused", self.row())
        self.pause(fid, page_title="首页")
        self.assertEqual(self.row()["last_run"]["status"], "waiting", "重新执行以后照旧停在审批")
        self.resume(fid)

    def test_engine_gone_halfway(self):
        """跑到一半引擎没了，自己来不及记账，后端补一条「没跑起来」：不能还说停在审批处，也不能从那里把做过的步骤再做一遍。"""
        timeout = RuntimeError("模型一直没有回应")
        timeout.process_restart_required = True
        for how, self.trouble in (("模型超时，引擎重启", timeout), ("进程被系统结束", _Killed())):
            for again in ("接着跑", "从头重跑", "对话里重跑"):
                with self.subTest(how, again=again):
                    self.typed.clear()
                    steps = [_type_step("${账号}", "a"), _type_step("${事}", "b")]
                    fid = self.make(steps=[_approve(), *steps] if again == "接着跑" else [*steps, _approve()],
                                    variables={"账号": {"type": "text"}, "密码": {"type": "credential"}, "事": {"type": "text"}})
                    self.pause(fid, 账号="li", 密码="Abc12345", 事="没事")
                    self.typed.clear()
                    values = {"账号": "li", "事": "出事"}
                    with self.assertRaises((SystemExit, RuntimeError, _Killed)):
                        if again == "对话里重跑":
                            with mock.patch.object(runner, "execute_step", side_effect=self._execute):
                                rpatools.tool_rpa_run_flow({"flow": fid, "variables": values})
                        else:
                            self.rpa("run", id=fid, input=values, resume=again == "接着跑")
                    self.rpa("record-stopped", id=fid, run={"status": "failed", "not_started": True, "error": "退出码 75"})
                    self.assertEqual((self.row()["last_run"]["status"], self.row().get("last_refused")), ("failed", None))
                    self.assertIn("跑到一半断了", self.refused(fid))
                    self.assertEqual(self.typed, ["li"], "做过的步骤没有再做")
                    self.assertNotIn("resume_sealed", self.on_disk(), "接不上了，密码的密文也不留")
                    self.st.delete(fid)

    def test_history_that_cannot_be_written(self):
        """运行历史写不进，流程照常跑完。"""
        fid = self.make()
        self.pause(fid)
        with mock.patch.object(store.FlowStore, "_save_runs", side_effect=OSError("盘满了")):
            self.resume(fid)
        self.assertEqual(self.typed, ["li", "Hunter-2-很长"])


if __name__ == "__main__":
    unittest.main()
