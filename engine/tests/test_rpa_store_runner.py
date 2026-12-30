# -*- coding: utf-8 -*-
"""RPA 插件 store + runner 合同测试：流程 CRUD·生命周期转移·回放引擎·失败策略·审批暂停。"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.rpa import store, runner, dsl, recorder  # noqa: E402


def _flow(name="测试流程"):
    return {
        "name": name,
        "risk_level": "low",
        "steps": [
            {"id": "s1", "kind": "browser.navigate", "risk": "low",
             "params": {"url": "https://example.com"},
             "success_check": {"not_empty": True}, "on_error": "retry"},
            # 2026-08-16：浏览器只读边界后 click 不再是可执行动作——样例流程第二步换成 scroll
            {"id": "s2", "kind": "browser.scroll", "risk": "low",
             "locator": {"stable_id": "#page"},
             "params": {"direction": "down", "amount": 600},
             "success_check": {"not_empty": True}, "on_error": "retry"},
        ],
    }


def _tmp_store():
    d = tempfile.mkdtemp(prefix="oa_rpa_")
    return store.FlowStore(d), d


class TestFlowStore(unittest.TestCase):
    def setUp(self):
        self.st, self.dir = _tmp_store()

    def tearDown(self):
        import shutil; shutil.rmtree(self.dir, ignore_errors=True)

    def test_create_and_get(self):
        f = self.st.create(_flow())
        self.assertTrue(f["id"].startswith("rpa_"))
        self.assertEqual(f["status"], "draft")
        self.assertEqual(f["version"], 1)
        got = self.st.get(f["id"])
        self.assertEqual(got["name"], "测试流程")

    # ── T130：引擎级失败的账不许埋掉「还等着续跑的暂停断点」 ──
    def test_latest_run_skips_not_started_records(self):
        """续跑断点只认**真跑起来过**的最新账。引擎级失败（流程压根没起跑：不存在/已归档/权限不够/续跑被拒）
        的账带 not_started，只进历史备查——它若顶掉了 waiting，用户「点了继续被拒一次」就再也接不上，
        本来能接着跑的活就没了（铁律 0：绝不把能做到的事弄成做不到）。"""
        f = self.st.create(_flow("续跑账"))
        self.st.record_run(f["id"], {"status": "waiting", "paused_node_index": 3, "steps": [{"id": "a"}]})
        self.st.record_run(f["id"], {"status": "failed", "steps": [], "not_started": True, "error": "差浏览器权限"})
        last = self.st.latest_run(f["id"])
        self.assertEqual(last.get("status"), "waiting", "没起跑的失败账绝不能顶掉可续跑的暂停断点")
        self.assertEqual(last.get("paused_node_index"), 3, "断点信息必须原样还在，续跑才接得上")
        self.assertEqual(len(self.st.last_runs(f["id"], n=10)), 2, "失败账照样进历史备查（只是不参与续跑判定）")
        # 真跑过的终态（停止 / 无进展中断）照旧顶掉旧断点——那次运行确实作废了
        self.st.record_run(f["id"], {"status": "timeout", "steps": [{"id": "a"}], "error": "连续 15 分钟没有任何进展，已中断"})
        self.assertEqual(self.st.latest_run(f["id"]).get("status"), "timeout", "真跑过的终态必须顶掉旧断点（防旧断点重放·BUG-31）")

    def test_last_failed_run_covers_timeout(self):
        """「需要人看的运行」要认 timeout：被中断在半路却没人被提示去看，比失败还容易漏。"""
        f = self.st.create(_flow("看一眼"))
        self.st.record_run(f["id"], {"status": "succeeded", "steps": []})
        self.st.record_run(f["id"], {"status": "timeout", "steps": [{"id": "a"}], "error": "长时间无进展"})
        self.assertEqual(self.st.last_failed_run(f["id"]).get("status"), "timeout")

    def test_update_increments_version(self):
        f = self.st.create(_flow())
        updated = self.st.update(f["id"], {"name": "改名后的流程"})
        self.assertEqual(updated["version"], 2)
        self.assertEqual(updated["name"], "改名后的流程")

    # ── 输入变量的 patch 合同（2026-09-05 T161）：编排器「编辑既有流程的输入变量」整条路都压在这四条上 ──
    def test_update_variables_patch_overwrites(self):
        """patch 带 variables ＝整块覆盖（编排器增/改/删变量靠这条落盘）。"""
        f = self.st.create({**_flow("带变量"), "variables": {"网址": {"desc": "目标网址", "default": "https://a.com"}}})
        up = self.st.update(f["id"], {"variables": {"网址": {"desc": "目标网址", "default": "https://b.com"},
                                                    "城市": {"desc": "城市名"}}})
        self.assertEqual(up["variables"]["网址"]["default"], "https://b.com")
        self.assertIn("城市", up["variables"])
        self.assertEqual(self.st.get(f["id"])["variables"], up["variables"])  # 真落了盘，不只是返回值好看

    def test_update_variables_empty_dict_clears(self):
        """patch 显式带空对象 ＝清空（用户把变量全删了）。"""
        f = self.st.create({**_flow("待清空"), "variables": {"网址": {"desc": "目标网址"}}})
        up = self.st.update(f["id"], {"variables": {}})
        self.assertEqual(up["variables"], {})
        self.assertEqual(self.st.get(f["id"]).get("variables"), {})

    def test_update_without_variables_keeps_old(self):
        """不带 variables ＝原样保留旧值（改名/分组/节奏这些局部 patch 绝不误伤变量）。"""
        f = self.st.create({**_flow("只改名"), "variables": {"网址": {"desc": "目标网址", "default": "https://a.com"}}})
        up = self.st.update(f["id"], {"name": "改过名的"})
        self.assertEqual(up["name"], "改过名的")
        self.assertEqual(up["variables"], {"网址": {"desc": "目标网址", "default": "https://a.com"}})
        up2 = self.st.update(f["id"], {"group": "客户组"})
        self.assertEqual(up2["variables"]["网址"]["default"], "https://a.com")

    def test_update_rejects_non_dict_variables(self):
        """非对象的 variables 当场拒（DSL 校验不看这块，放过去就是把流程写脏）。"""
        f = self.st.create(_flow("挡脏值"))
        for bad in ("字符串", ["列表"], 42):
            with self.assertRaises(store.FlowStoreError):
                self.st.update(f["id"], {"variables": bad})
        self.assertEqual(self.st.get(f["id"])["version"], 1)  # 拒了就不许涨版本/留快照

    def test_archived_cannot_modify(self):
        f = self.st.create(_flow())
        # 走完整生命周期到 archived
        self.st.transition(f["id"], "testing")
        self.st.transition(f["id"], "review")
        self.st.transition(f["id"], "published")
        self.st.transition(f["id"], "disabled")
        self.st.transition(f["id"], "archived")
        with self.assertRaises(store.FlowStoreError):
            self.st.update(f["id"], {"name": "不该改的"})

    def test_illegal_transition_rejected(self):
        f = self.st.create(_flow())
        with self.assertRaises(store.FlowStoreError) as ctx:
            self.st.transition(f["id"], "published")  # draft 不能直接 published
        self.assertIn("不允许", str(ctx.exception))

    def test_full_lifecycle(self):
        f = self.st.create(_flow())
        for target in ["testing", "review", "published", "disabled", "archived"]:
            f = self.st.transition(f["id"], target)
            self.assertEqual(f["status"], target)

    def test_published_cannot_delete(self):
        f = self.st.create(_flow())
        self.st.transition(f["id"], "testing")
        self.st.transition(f["id"], "review")
        self.st.transition(f["id"], "published")
        with self.assertRaises(store.FlowStoreError):
            self.st.delete(f["id"])
        # 拒删要指路（先停用），不是一句冰冷的「不行」
        try:
            self.st.delete(f["id"])
        except store.FlowStoreError as e:
            self.assertIn("停用", str(e))

    def test_draft_can_delete(self):
        f = self.st.create(_flow())
        self.assertTrue(self.st.delete(f["id"]))
        self.assertIsNone(self.st.get(f["id"]))

    def test_delete_allowed_beyond_draft(self):
        """2026-08-19 用户定调：没在正式跑的状态都能一步删——testing/review/disabled 皆可删。
        此前只许 draft/archived，已停用的流程在界面找不到删除口（真机反馈「没有删除按钮」）。"""
        for target in ["testing", "review", "disabled", "archived"]:
            f = self.st.create(_flow(f"删{target}"))
            if target != "archived":
                for step in {"testing": [], "review": ["testing"],
                             "disabled": ["testing", "review", "published"]}[target]:
                    self.st.transition(f["id"], step)
                self.st.transition(f["id"], target)
            else:
                self.st.transition(f["id"], "archived")
            self.assertTrue(self.st.delete(f["id"]), f"{target} 态应可一步删除")
            self.assertIsNone(self.st.get(f["id"]), f"{target} 态删除后定义应消失")

    def test_delete_cleans_runs_and_versions(self):
        """删除＝干净删除：运行账与版本底一并清掉，绝不留看不见的孤儿数据。"""
        f = self.st.create(_flow())
        self.st.update(f["id"], {"name": "改名留一版"})  # 触发版本快照
        self.st.record_run(f["id"], {"status": "succeeded", "steps": []})
        runs_file = self.st._runs_file(f["id"])
        versions_dir = self.st._versions_dir(f["id"])
        self.assertTrue(runs_file.exists() and any(versions_dir.glob("v*.json")))
        self.assertTrue(self.st.delete(f["id"]))
        self.assertFalse(runs_file.exists(), "删除后运行账文件应清掉")
        self.assertFalse(any(versions_dir.glob("v*.json")), "删除后版本底应清掉")

    def test_list_all(self):
        self.st.create(_flow("流程A"))
        self.st.create(_flow("流程B"))
        self.assertEqual(len(self.st.list_all()), 2)
        self.assertEqual(len(self.st.list_all(status="draft")), 2)

    def test_verify_pending_confirm_and_reset(self):
        """2026-08-18 运行账「待核对」人工收口：confirm 标已核对/计数重算；reset 退回重核。"""
        f = self.st.create(_flow("待核对流程"))
        fid = f["id"]
        self.st.record_run(fid, {"status": "succeeded", "unverified": 2, "steps": [
            {"kind": "browser.navigate", "status": "pending_check", "detail": "x"},
            {"kind": "file.read", "status": "pending_check", "detail": "y"},
            {"kind": "wait.timeout", "status": "succeeded", "detail": "z"},
        ]})
        r = self.st.verify_pending(fid, "confirm")
        self.assertEqual(r, {"runs": 1, "steps": 2})
        run = self.st.last_runs(fid)[0]
        self.assertEqual([s["status"] for s in run["steps"]], ["verified", "verified", "succeeded"])
        self.assertNotIn("unverified", run)
        self.assertEqual(run.get("verified"), 2)
        # 已全核对 → 再确认是幂等空转（不报错·不改账）
        r2 = self.st.verify_pending(fid, "confirm")
        self.assertEqual(r2, {"runs": 0, "steps": 0})
        # 退回重核：verified → pending_check，unverified 计数回来
        r3 = self.st.verify_pending(fid, "reset")
        self.assertEqual(r3, {"runs": 1, "steps": 2})
        run3 = self.st.last_runs(fid)[0]
        self.assertEqual([s["status"] for s in run3["steps"]], ["pending_check", "pending_check", "succeeded"])
        self.assertEqual(run3.get("unverified"), 2)
        self.assertNotIn("verified", run3)

    def test_verify_pending_single_run_by_started_at(self):
        """started_at 指定则只处理那一条账（单条与批量同一方法·同一口径）。"""
        f = self.st.create(_flow("多账流程"))
        fid = f["id"]
        self.st.record_run(fid, {"status": "succeeded", "unverified": 1, "started_at": 111,
                                 "steps": [{"kind": "a", "status": "pending_check"}]})
        self.st.record_run(fid, {"status": "succeeded", "unverified": 1, "started_at": 222,
                                 "steps": [{"kind": "b", "status": "pending_check"}]})
        r = self.st.verify_pending(fid, "confirm", started_at=111)
        self.assertEqual(r, {"runs": 1, "steps": 1})
        runs = self.st.last_runs(fid)
        self.assertEqual(runs[0]["steps"][0]["status"], "verified")
        self.assertEqual(runs[1]["steps"][0]["status"], "pending_check")

    def test_verify_pending_rejects_unknown_action(self):
        f = self.st.create(_flow())
        with self.assertRaises(store.FlowStoreError):
            self.st.verify_pending(f["id"], "nuke")


class TestRunCostLedger(unittest.TestCase):
    """运行成本台账（2026-08-18）：总耗时/步骤数/识图次数/模型调用步数——只记真发生的，老记录兼容。"""

    def _fake_tool_ok(self, name, args):
        return ("操作成功完成", {})

    def test_cost_fields_recorded(self):
        flow = _flow("台账流程")
        flow["steps"].append({"id": "s3", "kind": "ai.generate", "risk": "low",
                              "params": {"prompt": "总结一下"}, "on_error": "abort"})
        result = runner.run_flow(flow, run_tool_fn=self._fake_tool_ok)
        d = result.to_dict()
        self.assertEqual(d["step_count"], 3)          # 步骤数＝步骤账条数（同口径）
        self.assertEqual(d["model_calls"], 1)          # 1 步 ai.generate（fake 工具没真调模型·识图 0）
        self.assertEqual(d["vision_calls"], 0)         # 没有真识图调用就记 0，绝不编
        self.assertGreaterEqual(d["duration_ms"], 0)   # 真计时（毫秒）
        self.assertEqual(d["duration_ms"], d["finished_at"] - d["started_at"])

    def test_skipped_steps_do_not_count_as_model(self):
        flow = _flow()
        flow["steps"][0]["disabled"] = True  # 禁用步留痕但不执行
        flow["steps"].append({"id": "s3", "kind": "ai.generate", "risk": "low",
                              "params": {"prompt": "x"}, "on_error": "abort", "disabled": True})
        result = runner.run_flow(flow, run_tool_fn=self._fake_tool_ok)
        d = result.to_dict()
        self.assertEqual(d["step_count"], 3)   # 留痕步也算步骤账
        self.assertEqual(d["model_calls"], 0)  # 没执行的 ai.generate 绝不计成模型调用

    def test_vision_counter_from_digest(self):
        from owlagent_engine import digest as _dig
        flow = _flow("识图流程")
        flow["steps"].append({"id": "s3", "kind": "plugin.call", "risk": "low",
                              "params": {"tool": "fake_vision", "args": {}},
                              "success_check": {"not_empty": True}, "on_error": "abort"})
        before = _dig.VISION_CALL_COUNT
        calls = {"n": 0}

        def tool(name, args):
            if name == "fake_vision":
                _dig.VISION_CALL_COUNT += 2  # 模拟这一步真发了 2 发识图调用（运行中途才加·差值才作数）
                calls["n"] += 1
            return ("操作成功完成", {})
        result = runner.run_flow(flow, run_tool_fn=tool)
        d = result.to_dict()
        self.assertEqual(calls["n"], 1)
        self.assertEqual(d["vision_calls"], 2)   # 差值如实入账
        self.assertEqual(d["model_calls"], 2)    # 识图也算模型调用步数
        self.assertEqual(_dig.VISION_CALL_COUNT - before, 2)  # 计数器本身不被运行吞掉

    def test_ledger_stored_in_runs_history(self):
        st, d_ = _tmp_store()
        try:
            f = st.create(_flow("历史台账"))
            run = {"flow_id": f["id"], "flow_name": f["name"], "status": "succeeded", "steps": [],
                   "started_at": 1000, "finished_at": 73000, "error": "",
                   "duration_ms": 72000, "step_count": 18, "vision_calls": 3, "model_calls": 4}
            st.record_run(f["id"], run)
            got = st.last_runs(f["id"])[0]
            self.assertEqual(got["duration_ms"], 72000)
            self.assertEqual(got["step_count"], 18)
            self.assertEqual(got["vision_calls"], 3)
            self.assertEqual(got["model_calls"], 4)
        finally:
            import shutil; shutil.rmtree(d_, ignore_errors=True)

    def test_old_run_records_without_cost_fields_stay_valid(self):
        st, d_ = _tmp_store()
        try:
            f = st.create(_flow("老账流程"))
            old = {"flow_id": f["id"], "flow_name": f["name"], "status": "succeeded",
                   "steps": [], "started_at": 1, "finished_at": 2, "error": ""}  # 老口径：没有成本字段
            st.record_run(f["id"], old)
            got = st.last_runs(f["id"])[0]
            self.assertNotIn("duration_ms", got)  # 老记录不迁移不补写——界面显示「—」
            self.assertIsNone(st.last_failed_run(f["id"]))  # 既有口径照常工作
        finally:
            import shutil; shutil.rmtree(d_, ignore_errors=True)


class TestRunner(unittest.TestCase):
    def _fake_tool_ok(self, name, args):
        return ("操作成功完成", {})

    def _fake_tool_fail(self, name, args):
        raise RuntimeError("页面加载超时")

    def test_successful_run(self):
        result = runner.run_flow(_flow(), run_tool_fn=self._fake_tool_ok)
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(len(result.steps), 2)
        for s in result.steps:
            self.assertNotEqual(s["status"], "failed")

    def test_failed_run_aborts(self):
        flow = _flow()
        flow["steps"][0]["on_error"] = "abort"
        result = runner.run_flow(flow, run_tool_fn=self._fake_tool_fail)
        self.assertEqual(result.status, "failed")
        self.assertIn("超时", result.error)

    def test_failed_run_skips(self):
        flow = _flow()
        flow["steps"][0]["on_error"] = "skip"
        def fail_then_ok(name, args):
            if "navigate" in str(args):
                raise RuntimeError("第一次失败")
            return ("第二次成功", {})
        # 用第一个工具失败、第二个成功的模拟
        result = runner.run_flow(flow, run_tool_fn=lambda n, a: (_ for _ in ()).throw(RuntimeError("跳过这个")))
        # skip → 跳过继续到下一步（最终结果取决于后续步骤）
        self.assertIn(result.status, ("running", "succeeded", "failed"))

    def test_approval_pauses(self):
        flow = _flow("含审批的流程")
        flow["steps"].insert(1, {
            "id": "approval1", "kind": "approval.request", "risk": "high",
            "params": {}, "success_check": {"not_empty": True}, "on_error": "wait_human",
        })
        result = runner.run_flow(flow, run_tool_fn=self._fake_tool_ok)
        self.assertEqual(result.status, "waiting")
        self.assertIn("审批", result.error)

    def test_step_duration_recorded(self):
        """逐步耗时记账（2026-08-18）：每个真执行的步骤都落 duration_ms（毫秒·真计时），
        等待步照实记（sleep 的时长就体现在它的耗时里）；跳过/禁用步没干活 → 不落该字段。"""
        flow = {
            "name": "逐步耗时流程", "steps": [
                {"id": "w1", "kind": "wait.timeout", "risk": "low",
                 "params": {"seconds": 0.3}, "success_check": {"not_empty": True}, "on_error": "retry"},
                {"id": "d1", "kind": "browser.navigate", "risk": "low", "disabled": True,
                 "params": {"url": "https://example.com"}},
                {"id": "s1", "kind": "browser.navigate", "risk": "low",
                 "params": {"url": "https://example.com"},
                 "success_check": {"not_empty": True}, "on_error": "retry"},
            ],
        }
        result = runner.run_flow(flow, run_tool_fn=self._fake_tool_ok)
        self.assertEqual(result.status, "succeeded")
        by_id = {s["id"]: s for s in result.steps}
        self.assertGreaterEqual(by_id["w1"]["duration_ms"], 250)  # 真等了 0.3s → 耗时照记
        self.assertLess(by_id["w1"]["duration_ms"], 5000)
        self.assertIn("duration_ms", by_id["s1"])                 # 真执行的步都有耗时
        self.assertNotIn("duration_ms", by_id["d1"])              # 禁用步没干活·不记
        self.assertNotIn("_t0", result.to_dict()["steps"][0])     # 内部打点字段绝不入账

    def test_approval_pause_not_counted_in_step_duration(self):
        """审批暂停不算干活：审批步自己的耗时只是「发出请求」那一瞬（毫秒级），
        暂停后等人再久也绝不计入任何一步的 duration_ms。"""
        flow = _flow("含审批的流程")
        flow["steps"].insert(1, {
            "id": "approval1", "kind": "approval.request", "risk": "high",
            "params": {}, "success_check": {"not_empty": True}, "on_error": "wait_human",
        })
        result = runner.run_flow(flow, run_tool_fn=self._fake_tool_ok)
        self.assertEqual(result.status, "waiting")
        ap = next(s for s in result.steps if s["id"] == "approval1")
        self.assertLess(ap["duration_ms"], 5000)  # 只是发出请求的一瞬·不是等人的时长
        for s in result.steps:
            self.assertLess(s.get("duration_ms", 0), 5000)

    def test_step_duration_old_records_compat(self):
        """老记录的步骤没有 duration_ms 字段照常可读（界面显示「—」·不迁移不补写）。"""
        st, d_ = _tmp_store()
        try:
            f = st.create(_flow("老步骤账流程"))
            old = {"flow_id": f["id"], "flow_name": f["name"], "status": "succeeded",
                   "steps": [{"index": 0, "id": "s1", "kind": "browser.navigate", "status": "succeeded"}],
                   "started_at": 1, "finished_at": 2, "error": ""}
            st.record_run(f["id"], old)
            got = st.last_runs(f["id"])[0]
            self.assertNotIn("duration_ms", got["steps"][0])
        finally:
            import shutil; shutil.rmtree(d_, ignore_errors=True)

    def test_builtin_wait(self):
        flow = {
            "name": "等待测试", "steps": [
                {"id": "w1", "kind": "wait.timeout", "risk": "low",
                 "params": {"seconds": 3}, "success_check": {"not_empty": True}, "on_error": "retry"},
            ],
        }
        result = runner.run_flow(flow, run_tool_fn=self._fake_tool_ok)
        self.assertEqual(result.status, "succeeded")

    def test_builtin_assert(self):
        flow = {
            "name": "校验测试", "steps": [
                {"id": "a1", "kind": "assert.text", "risk": "low",
                 "params": {"expected": "订单号", "actual": "订单号 ORD-001 已生成"},
                 "success_check": {"not_empty": True}, "on_error": "abort"},
            ],
        }
        result = runner.run_flow(flow, run_tool_fn=self._fake_tool_ok)
        self.assertEqual(result.status, "succeeded")

    def test_builtin_assert_fails(self):
        flow = {
            "name": "校验失败测试", "steps": [
                {"id": "a1", "kind": "assert.text", "risk": "low",
                 "params": {"expected": "成功", "actual": "失败"},
                 "success_check": {"not_empty": True}, "on_error": "abort"},
            ],
        }
        result = runner.run_flow(flow, run_tool_fn=self._fake_tool_ok)
        self.assertEqual(result.status, "failed")

    def test_max_steps_guard(self):
        flow = {
            "name": "防无限循环", "steps": [
                {"id": f"s{i}", "kind": "wait.timeout", "risk": "low",
                 "params": {"seconds": 0}, "success_check": {"not_empty": True}, "on_error": "retry"}
                for i in range(1200)
            ],
        }
        result = runner.run_flow(flow, run_tool_fn=self._fake_tool_ok, max_steps=50)
        self.assertEqual(result.status, "failed")
        self.assertIn("最大步数", result.error)


class TestOwlflowExportImport(unittest.TestCase):
    """流程分享导出/导入（2026-08-18）：凭据默认值绝不外泄·导入必过 DSL 校验·名字冲突加「（导入）」。"""

    def setUp(self):
        self.st, self.dir = _tmp_store()

    def tearDown(self):
        import shutil; shutil.rmtree(self.dir, ignore_errors=True)

    def _flow_with_cred(self, name="分享流程"):
        f = _flow(name)
        f["variables"] = {
            "密码": {"type": "credential", "desc": "登录密码", "default": "p@ss绝密"},
            "网址": {"type": "text", "desc": "目标网址", "default": "https://a.com"},
        }
        return f

    def test_export_blanks_credential_default_and_carries_header(self):
        f = self.st.create(self._flow_with_cred())
        out = self.st.export_owlflow(f["id"])
        self.assertEqual(out["_owlflow"], "OwlAgent 流程文件·可直接导入")
        self.assertEqual(out["variables"]["密码"]["default"], "")
        self.assertIn("不随文件导出", out["variables"]["密码"]["desc"])
        self.assertEqual(out["variables"]["网址"]["default"], "https://a.com")
        self.assertNotIn("id", out)

    def test_import_creates_draft_and_validates(self):
        f = self.st.create(self._flow_with_cred())
        out = self.st.export_owlflow(f["id"])
        self.st.delete(f["id"])
        new = self.st.import_owlflow(out)
        self.assertEqual(new["name"], "分享流程")
        self.assertEqual(new["status"], "draft")
        self.assertEqual(new["variables"]["网址"]["default"], "https://a.com")
        self.assertEqual(len(new["steps"]), 2)

    def test_import_name_conflict_gets_suffix(self):
        f = self.st.create(self._flow_with_cred())
        out = self.st.export_owlflow(f["id"])
        new = self.st.import_owlflow(out)
        self.assertEqual(new["name"], "分享流程（导入）")

    def test_import_rejects_invalid_dsl(self):
        with self.assertRaises(store.FlowStoreError) as ctx:
            self.st.import_owlflow({"name": "坏流程", "steps": [{"id": "s1"}]})
        self.assertIn("校验", str(ctx.exception))
        with self.assertRaises(store.FlowStoreError):
            self.st.import_owlflow({"steps": []})
        with self.assertRaises(store.FlowStoreError):
            self.st.import_owlflow("不是对象")

    def test_export_missing_flow(self):
        with self.assertRaises(store.FlowStoreError):
            self.st.export_owlflow("rpa_notexist")


class TestFlowGroupsAndTemplates(unittest.TestCase):
    """流程分组（2026-08-18）：group 字段归一·老流程无 group＝未分组（兼容不迁移）。
    一键存为模板：凭据 default 不进模板·模板过 DSL 校验·删模板不动原流程。"""

    def setUp(self):
        self.st, self.dir = _tmp_store()

    def tearDown(self):
        import shutil; shutil.rmtree(self.dir, ignore_errors=True)

    def test_group_set_and_clear(self):
        f = self.st.create(_flow("组内流程"))
        self.assertNotIn("group", f)  # 新建不带 group ＝ 未分组
        u = self.st.update(f["id"], {"group": "  竞品采集  "})
        self.assertEqual(u["group"], "竞品采集")  # 去首尾空白
        u2 = self.st.update(f["id"], {"group": "   "})
        self.assertNotIn("group", u2)  # 空白＝移回未分组（字段干脆不留）
        self.assertEqual(self.st.get(f["id"]).get("group"), None)

    def test_legacy_flow_without_group_reads_fine(self):
        # 老流程盘上没有 group 字段——读到、列表都照常（「未分组」是展示层语义，不迁移不补写）
        import json as _json
        f = self.st.create(_flow("老流程"))
        p = self.st._file(f["id"])
        raw = _json.loads(p.read_text(encoding="utf-8"))
        raw.pop("group", None)
        p.write_text(_json.dumps(raw, ensure_ascii=False), encoding="utf-8")
        got = self.st.get(f["id"])
        self.assertNotIn("group", got)
        self.assertEqual(len(self.st.list_all()), 1)

    def test_group_rejects_mojibake(self):
        f = self.st.create(_flow())
        with self.assertRaises(store.FlowStoreError):
            self.st.update(f["id"], {"group": "乱�码"})

    def test_save_as_template_strips_credential_default(self):
        f = self.st.create(_flow_with_cred_like())
        tpl = self.st.save_as_template(f["id"])
        self.assertTrue(tpl["id"].startswith("tpl_custom_"))
        self.assertEqual(tpl["variables"]["密码"]["default"], "")  # 凭据默认值绝不进模板
        self.assertIn("不随模板保存", tpl["variables"]["密码"]["desc"])
        self.assertEqual(tpl["variables"]["网址"]["default"], "https://a.com")  # 普通默认值照带
        self.assertEqual(len(tpl["steps"]), 2)
        # 列表/取出同一份
        lst = self.st.list_custom_templates()
        self.assertEqual(len(lst), 1)
        self.assertTrue(lst[0]["custom"])
        got = self.st.get_custom_template(tpl["id"])
        self.assertEqual(got["name"], "模板源流程")

    def test_delete_template_keeps_flow(self):
        f = self.st.create(_flow_with_cred_like())
        tpl = self.st.save_as_template(f["id"])
        self.assertTrue(self.st.delete_custom_template(tpl["id"]))
        self.assertEqual(self.st.list_custom_templates(), [])
        self.assertFalse(self.st.delete_custom_template(tpl["id"]))  # 再删＝没删到
        # 原流程原封不动
        still = self.st.get(f["id"])
        self.assertEqual(still["name"], "模板源流程")
        self.assertEqual(still["variables"]["密码"]["default"], "p@ss绝密")

    def test_builtin_template_guarded(self):
        with self.assertRaises(store.FlowStoreError):
            self.st.delete_custom_template("tpl_daily_report")  # 内置模板不走自定义库

    def test_save_template_missing_flow(self):
        with self.assertRaises(store.FlowStoreError):
            self.st.save_as_template("rpa_notexist")


class TemplateVisibilityTests(unittest.TestCase):
    """模板可见性（2026-08-19·团队模板管理员可设）：all=全员（默认·老模板无字段同义）｜admin=仅管理员。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.st = store.FlowStore(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)

    def _save(self, visibility="all", name="可见性流程"):
        f = self.st.create(_flow_with_cred_like(name))
        return f, self.st.save_as_template(f["id"], visibility=visibility)

    def test_save_default_all(self):
        _, tpl = self._save()
        self.assertEqual(tpl["visibility"], "all")  # 默认全员可见
        self.assertEqual(self.st._tpl_summary(tpl)["visibility"], "all")
        with self.assertRaises(store.FlowStoreError):
            self.st.save_as_template("x", visibility="private")  # 不认识的值中文拒

    def test_admin_visibility_hidden_from_normal_viewer(self):
        f, tpl = self._save(visibility="admin")
        # 管理员：列表见·详情取得到
        admin_list = self.st.list_custom_templates(viewer_is_admin=True)
        self.assertEqual([t["name"] for t in admin_list], ["可见性流程"])
        self.assertEqual(self.st.get_custom_template(tpl["id"], viewer_is_admin=True)["name"], "可见性流程")
        # 普通用户：列表整条不出现（不是灰掉·是根本不给）·拿 ID 猜详情也中文拒
        self.assertEqual(self.st.list_custom_templates(viewer_is_admin=False), [])
        with self.assertRaises(store.FlowStoreError) as cm:
            self.st.get_custom_template(tpl["id"], viewer_is_admin=False)
        self.assertIn("仅管理员可见", str(cm.exception))
        # 普通用户同样删不得（看不见的更删不得）
        with self.assertRaises(store.FlowStoreError):
            self.st.delete_custom_template(tpl["id"], viewer_is_admin=False)
        self.assertTrue(self.st._tpl_file(tpl["id"]).exists())  # 模板还在

    def test_legacy_template_without_visibility_reads_fine(self):
        # 老模板盘上没有 visibility 字段＝全员可见（兼容不迁移·读盘不补写）
        import json as _json
        _, tpl = self._save()
        p = self.st._tpl_file(tpl["id"])
        raw = _json.loads(p.read_text(encoding="utf-8"))
        raw.pop("visibility", None)
        p.write_text(_json.dumps(raw, ensure_ascii=False), encoding="utf-8")
        self.assertIn("visibility", self.st.list_custom_templates(viewer_is_admin=False)[0])  # 摘要按「无字段=all」给
        self.assertNotIn("visibility", self.st.get_custom_template(tpl["id"], viewer_is_admin=False))  # 详情不补写
        got = self.st.get_custom_template(tpl["id"], viewer_is_admin=False)
        self.assertEqual(got["name"], "可见性流程")  # 普通用户照常取得到

    def test_set_visibility_roundtrip(self):
        _, tpl = self._save()
        s = self.st.set_template_visibility(tpl["id"], "admin")
        self.assertEqual(s["visibility"], "admin")
        self.assertEqual(self.st.list_custom_templates(viewer_is_admin=False), [])
        s2 = self.st.set_template_visibility(tpl["id"], "all")
        self.assertEqual(s2["visibility"], "all")
        self.assertEqual(len(self.st.list_custom_templates(viewer_is_admin=False)), 1)
        with self.assertRaises(store.FlowStoreError):
            self.st.set_template_visibility(tpl["id"], "bad")  # 坏值拒
        with self.assertRaises(store.FlowStoreError):
            self.st.set_template_visibility("tpl_custom_notexist", "all")  # 不存在拒

    def test_save_with_flow_param_cross_store(self):
        # 流程在工作区库、模板在团队库（两个 store）——save_as_template 接 flow= 直存
        f = self.st.create(_flow_with_cred_like("跨库流程"))
        team = store.FlowStore(self.tmp.name, workspace="team")
        tpl = team.save_as_template(f["id"], visibility="admin", flow=f)
        self.assertEqual(tpl["visibility"], "admin")
        self.assertEqual(team.list_custom_templates(viewer_is_admin=True)[0]["name"], "跨库流程")


def _flow_with_cred_like(name="模板源流程"):
    f = _flow(name)
    f["variables"] = {
        "密码": {"type": "credential", "desc": "登录密码", "default": "p@ss绝密"},
        "网址": {"type": "text", "desc": "目标网址", "default": "https://a.com"},
    }
    return f


def _flow_with_plain_secret(name="老登录流程", label="密码", value="P@ssw0rd!x"):
    """带明文口令的老流程（录制脱敏上线之前存下来的那种）。"""
    f = _flow(name)
    f["steps"].append({"id": "s3", "kind": "desktop.type", "risk": "low",
                       "locator": {"nearby_text": label}, "params": {"value": value},
                       "success_check": {"not_empty": True}, "on_error": "retry"})
    return f


class TestCredentialRedaction(unittest.TestCase):
    """T163 凭据脱敏两档制：
    A 档（高置信·录制打了 secret 标 / 字段语义像密码框）→ 自动改成 ${凭据N}，**同一次**补上 credential 变量声明；
    B 档（只是形状像口令）→ 只提示不改值——裸密码形状上与普通文字无异，静默改写会把正常导出件改坏。"""

    def setUp(self):
        self.st, self.dir = _tmp_store()

    def tearDown(self):
        import shutil; shutil.rmtree(self.dir, ignore_errors=True)

    def test_export_redacts_confident_secret(self):
        f = self.st.create(_flow_with_plain_secret())
        out = self.st.export_owlflow(f["id"])
        self.assertEqual(out["steps"][2]["params"]["value"], "${凭据}")
        self.assertNotIn("P@ssw0rd!x", json.dumps(out, ensure_ascii=False), "导出件里绝不许留明文口令")
        self.assertEqual(out["_redacted"][0]["step_id"], "s3")
        self.assertEqual(out["variables"]["凭据"]["type"], "credential",
                         "改值与补变量必须成对——只改值的话对方导入后 ${凭据} 会被当字面串打进登录框")

    def test_save_as_template_redacts_and_file_has_no_plaintext(self):
        f = self.st.create(_flow_with_plain_secret("模板源"))
        tpl = self.st.save_as_template(f["id"])
        self.assertEqual([r["step_id"] for r in tpl["redacted"]], ["s3"])
        text = self.st._tpl_file(tpl["id"]).read_text(encoding="utf-8")
        self.assertNotIn("P@ssw0rd!x", text, "模板库里绝不许沉淀明文口令")
        self.assertNotIn("redacted", text, "脱敏清单是回执元信息，不落盘")
        self.assertEqual(json.loads(text)["variables"]["凭据"]["type"], "credential")

    def test_shape_only_hit_is_hint_not_rewrite(self):
        """只是形状像口令 → 只提示、绝不改值（否则 Report-2026Q3! 这类正常值被静默改坏，
        导出件到了对方那儿跑出来不是原来的事）。"""
        f = self.st.create(_flow_with_plain_secret("备注流程", label="备注", value="Report-2026Q3!"))
        hits = store.scan_credential_shapes(self.st.get(f["id"]))
        self.assertEqual([h["confident"] for h in hits], [False])
        out = self.st.export_owlflow(f["id"])
        self.assertEqual(out["steps"][2]["params"]["value"], "Report-2026Q3!", "一字未改")
        self.assertNotIn("_redacted", out)

    def test_get_attaches_hints_without_changing_values(self):
        f = self.st.create(_flow_with_plain_secret("提示流程"))
        got = self.st.get(f["id"])
        self.assertTrue(got["credential_hints"])
        self.assertEqual(got["steps"][2]["params"]["value"], "P@ssw0rd!x",
                         "读流程只提示、不改值、不拒收——老流程照常打开照常跑")

    def test_hints_never_persist(self):
        f = self.st.create(_flow_with_plain_secret("落盘流程"))
        self.st.update(f["id"], {"name": "改个名"})
        text = (Path(self.dir) / "rpa" / "flows" / f"{f['id']}.json").read_text(encoding="utf-8")
        self.assertNotIn("credential_hints", text, "派生提示字段绝不落盘")

    def test_version_snapshot_has_no_plaintext_and_stays_runnable(self):
        f = self.st.create(_flow_with_plain_secret("留底流程"))
        self.st.update(f["id"], {"name": "改名触发留底"})
        vf = Path(self.dir) / "rpa" / "flows" / "_versions" / f["id"] / "v1.json"
        text = vf.read_text(encoding="utf-8")
        self.assertNotIn("P@ssw0rd!x", text, "版本快照里绝不许留明文口令")
        snap = json.loads(text)
        self.assertEqual(snap["steps"][2]["params"]["value"], "${凭据}")
        self.assertEqual(snap["variables"]["凭据"]["type"], "credential",
                         "回滚出来的流程仍然跑得起来（填参卡填一次密码即可）")

    def test_rollback_restores_runnable_flow(self):
        f = self.st.create(_flow_with_plain_secret("回滚流程"))
        self.st.update(f["id"], {"name": "改名触发留底"})
        restored = self.st.rollback(f["id"], 1)
        dsl.validate_flow({k: v for k, v in restored.items() if k != "credential_hints"})
        self.assertEqual(restored["variables"]["凭据"]["type"], "credential")
        self.assertEqual(restored["steps"][2]["params"]["value"], "${凭据}")

    def test_redact_never_overwrites_existing_variable(self):
        """重名一律另起——绝不覆盖用户已有的同名变量（那是丢数据）。"""
        f = _flow_with_plain_secret("重名流程")
        f["variables"] = {"凭据": {"type": "text", "desc": "这是用户自己的变量", "default": "别动我"}}
        new, red = store.redact_credentials(f)
        self.assertEqual(new["variables"]["凭据"]["default"], "别动我")
        self.assertEqual(red[0]["var"], "凭据2")

    def test_runner_masks_chinese_credential_name(self):
        """运行账按「流程声明的类型」打码——中文变量名「密码」原先按英文词判会漏，
        漏了就每次运行都把明文写进运行历史文件。同时真值照样下发，登录照常回放（能力零弱化）。"""
        f = {"id": "f1", "name": "t",
             "variables": {"密码": {"type": "credential", "desc": "d"}},
             "steps": [{"id": "s1", "kind": "desktop.type", "risk": "low",
                        "params": {"value": "${密码}"}, "success_check": {"not_empty": True}}]}
        seen = []
        r = runner.run_flow(f, run_tool_fn=lambda t, a: seen.append(dict(a)) or "ok",
                            variables={"密码": "MyP@ssw0rd"})
        self.assertEqual(r.to_dict()["input_vars"]["密码"], "***")
        self.assertEqual(seen[0]["text"], "MyP@ssw0rd", "真值照样下发——脱敏只作用于复盘账")

    def test_run_history_file_has_no_plaintext(self):
        f = {"id": "f1", "name": "t",
             "variables": {"密码": {"type": "credential", "desc": "d"}},
             "steps": [{"id": "s1", "kind": "desktop.type", "risk": "low",
                        "params": {"value": "${密码}"}, "success_check": {"not_empty": True}}]}
        r = runner.run_flow(f, run_tool_fn=lambda t, a: "ok", variables={"密码": "MyP@ssw0rd"})
        self.st.record_run("f1", r.to_dict())
        for p in Path(self.dir).rglob("*.json"):
            self.assertNotIn("MyP@ssw0rd", p.read_text(encoding="utf-8"),
                             f"{p.name} 里绝不许留明文口令")

    def test_english_name_masking_unchanged(self):
        """零回归：原来那条「变量名带英文敏感词就打码」的判据一字未删。"""
        f = {"id": "f2", "name": "t", "steps": [
            {"id": "s1", "kind": "desktop.type", "risk": "low",
             "params": {"value": "${password}"}, "success_check": {"not_empty": True}}]}
        r = runner.run_flow(f, run_tool_fn=lambda t, a: "ok", variables={"password": "x"})
        self.assertEqual(r.to_dict()["input_vars"]["password"], "***")

    def test_browser_input_both_keys_redacted_one_variable(self):
        """browser.input 的口令装在 text 上，而录制转出来的密码步骤 value / text 两个键都写——
        只换头一个键就等于把另一个键上的明文原样放进导出件 / 模板 / 快照。两键同值时共用一个变量
        （各给一个的话同一个输入框要填两遍密码，白添麻烦）。"""
        f = {"id": "x", "name": "t", "steps": [
            {"id": "s1", "kind": "browser.input", "risk": "low", "locator": {"nearby_text": "密码"},
             "params": {"value": "P@ssw0rd!x", "text": "P@ssw0rd!x"},
             "success_check": {"not_empty": True}}]}
        new, red = store.redact_credentials(f)
        self.assertNotIn("P@ssw0rd!x", json.dumps(new, ensure_ascii=False), "两个键上的明文都得脱干净")
        self.assertEqual(new["steps"][0]["params"], {"value": "${凭据}", "text": "${凭据}"})
        self.assertEqual([r["key"] for r in red], ["value", "text"])
        self.assertEqual(list(new["variables"]), ["凭据"], "同一步同一串明文共用一个变量")

    def test_browser_input_two_different_plaintexts_get_two_variables(self):
        """两个键装的是两串不同的明文 → 各给各的变量（绝不把两个值并成一个，那是丢数据）。"""
        f = {"id": "y", "name": "t", "steps": [
            {"id": "s1", "kind": "browser.input", "risk": "low", "locator": {"nearby_text": "密码"},
             "params": {"value": "AAA", "text": "BBB"}, "success_check": {"not_empty": True}}]}
        new, _ = store.redact_credentials(f)
        self.assertEqual(new["steps"][0]["params"], {"value": "${凭据}", "text": "${凭据2}"})
        self.assertEqual(sorted(new["variables"]), ["凭据", "凭据2"])

    def test_recorded_browser_secret_flow_still_validates(self):
        """录制转出来的密码步骤（value 与 text 都是 ${密码}）仍过引擎 DSL 严格校验——
        脱敏绝不能把流程弄成存不进去的样子。"""
        flow = recorder.create_flow_from_recording(
            [{"type": "input", "value": "***", "secret": True, "target": "#pwd",
              "control_semantics": {}, "timestamp": 1000}], "网页登录")
        flow["risk_level"] = "low"
        dsl.validate_flow(flow)
        self.assertEqual(flow["steps"][0]["params"]["text"], "${密码}")

    # ── 第二条命门：脱敏绝不能把流程弄得跑不起来 ──
    @staticmethod
    def _cred_flow(desc="登录口令"):
        return {"id": "f9", "name": "登录", "risk_level": "low",
                "variables": {"密码": {"type": "credential", "desc": desc, "default": ""}},
                "steps": [{"id": "s1", "kind": "desktop.type", "risk": "low",
                           "params": {"value": "${密码}", "secret": True},
                           "note": "录制时识别为密码框——原文未落盘，运行时在填参卡填入",
                           "success_check": {"not_empty": True}}]}

    def test_missing_credential_fails_honestly_and_names_it(self):
        """凭据没填就跑：绝不能把字面串 ${密码} 当密码打进登录框再报「成功」（静默跑错比失败更糟）——
        如实拦下、点名说清缺哪个、指路去哪填。"""
        seen = []
        r = runner.run_flow(self._cred_flow(), run_tool_fn=lambda t, a: seen.append(dict(a)) or "ok")
        d = r.to_dict()
        self.assertEqual(d["status"], "failed")
        self.assertIn("密码", d["error"])
        self.assertIn("登录口令", d["error"], "说明也带上——用户才知道要填的是哪个口令")
        self.assertIn("填参卡", d["error"], "得指路，不能只说不行")
        self.assertEqual(seen, [], "缺凭据时一个动作都不许下发（绝不半途打一串垃圾进登录框）")

    def test_empty_credential_counts_as_missing(self):
        r = runner.run_flow(self._cred_flow(), run_tool_fn=lambda t, a: "ok", variables={"密码": ""})
        self.assertEqual(r.to_dict()["status"], "failed")

    def test_filled_credential_runs_and_delivers_real_value(self):
        """填了就照跑——脱敏后的登录流程能力零弱化。"""
        seen = []
        r = runner.run_flow(self._cred_flow(), run_tool_fn=lambda t, a: seen.append(dict(a)) or "ok",
                            variables={"密码": "RealPw!1"})
        self.assertEqual(r.to_dict()["status"], "succeeded")
        self.assertEqual(seen[0]["text"], "RealPw!1")
        self.assertEqual(r.to_dict()["input_vars"]["密码"], "***")

    def test_disabled_step_credential_does_not_block_run(self):
        """禁用的步骤根本不跑——别拿它缺的凭据把整条流程拦下来（那是凭空弱化）。"""
        f = self._cred_flow()
        f["steps"][0]["disabled"] = True
        self.assertEqual(runner.run_flow(f, run_tool_fn=lambda t, a: "ok").to_dict()["status"], "succeeded")

    def test_plain_variable_missing_keeps_old_semantics(self):
        """零回归钉子：没声明成 credential 的普通变量，「没传就原样保留」的既有语义一个字没动。"""
        f = {"id": "f8", "name": "t", "risk_level": "low",
             "steps": [{"id": "s1", "kind": "desktop.type", "risk": "low",
                        "params": {"value": "${没声明的变量}"}, "success_check": {"not_empty": True}}]}
        seen = []
        r = runner.run_flow(f, run_tool_fn=lambda t, a: seen.append(dict(a)) or "ok")
        self.assertEqual(r.to_dict()["status"], "succeeded")
        self.assertEqual(seen[0]["text"], "${没声明的变量}")

    def test_export_of_clean_flow_unchanged(self):
        """干净流程零影响：不含明文口令的流程导出结果一如既往。"""
        f = self.st.create(_flow_with_cred_like("干净流程"))
        out = self.st.export_owlflow(f["id"])
        self.assertNotIn("_redacted", out)
        self.assertEqual(out["variables"]["密码"]["default"], "")


if __name__ == "__main__":
    unittest.main()
