# -*- coding: utf-8 -*-
"""RPA 真机「全是错误」修复的钉子测试（用户 2026-08-16 反馈）：
①整单假成功根治——步骤 failed（on_error=retry/skip）绝不让整单报 succeeded；
②retry 要真重试——首败后再试 2 次，哪次成功用哪次，全败才认账；
③wait.timeout 要真等待（不再只标记）；
④流程名门禁——U+FFFD 乱码/空名/不可见名当场拒；
⑤拒识回执带「去哪开权限」指路；
⑥read_file 没找到文件带结构化 error 信号（防 not_empty 误判成功）。
"""
import os
import sys
import time
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from owlagent_engine.rpa import runner, store, actions  # noqa: E402


def _nav_step(step_id="s1", on_error="retry", url="https://example.com"):
    return {
        "id": step_id, "kind": "browser.navigate", "risk": "low",
        "params": {"url": url},
        "locator": {"strategy": "url", "value": url},
        "success_check": {"type": "not_empty", "not_empty": True},
        "on_error": on_error,
    }


class TestHonestRunStatus(unittest.TestCase):
    """①整单诚实收口：有步骤失败绝不报成功。"""

    def test_failed_step_retry_exhausted_run_fails(self):
        calls = []

        def stub(name, args):
            calls.append(name)
            return "工具执行出错：暂时无法连接", {"error": True}

        flow = {"id": "f1", "name": "测试", "steps": [_nav_step(on_error="retry")]}
        r = runner.run_flow(flow, run_tool_fn=stub)
        self.assertEqual(r.status, "failed", "步骤失败（重试耗尽）整单必须 failed，绝不假成功")
        self.assertIn("失败", r.error)
        self.assertEqual(len(calls), 3, "retry 要真重试：首败后再试 2 次（共 3 次调用）")

    def test_refused_is_not_a_transient_error(self):
        calls = []

        def stub(name, args):
            calls.append(name)
            return "「browser」这项能力当前未开启或未授权、不可用。", {"refused": True}

        flow = {"id": "f1", "name": "测试", "steps": [_nav_step(on_error="retry")]}
        result = runner.run_flow(flow, run_tool_fn=stub)
        self.assertEqual(result.status, "failed")
        self.assertEqual(len(calls), 1)

    def test_failed_step_skip_still_fails_run(self):
        def stub(name, args):
            return "工具执行出错：xxx", {"error": True}

        flow = {"id": "f2", "name": "测试", "steps": [_nav_step(on_error="skip")]}
        r = runner.run_flow(flow, run_tool_fn=stub)
        self.assertEqual(r.status, "failed", "skip 跑完剩余步骤，整单也必须如实 failed")
        self.assertIn("失败", r.error)

    def test_abort_fails_immediately(self):
        flow = {"id": "f3", "name": "测试", "steps": [_nav_step(on_error="abort")]}
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: ("失败文本", {"refused": True}))
        self.assertEqual(r.status, "failed")

    def test_all_success_still_succeeds(self):
        flow = {"id": "f4", "name": "测试", "steps": [_nav_step()]}
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: ("页面加载完成，标题：Example", {}))
        self.assertEqual(r.status, "succeeded")

    def test_pending_check_counted_not_silent(self):
        """「动作执行了但成功条件没核实上」（pending_check）绝不冒充全核实（2026-08-17 真机：
        AI 写的 contains 校验对不上回执 → 步骤待核对、整单却报完成）。整单仍报完成（动作真做了），
        但 unverified 必须如实计步——面板据此显示「完成·N 待核对」。"""
        flow = {"id": "f4b", "name": "测试", "steps": [
            {"id": "s1", "kind": "browser.navigate", "risk": "low",
             "params": {"url": "https://example.com"},
             "locator": {"strategy": "url", "value": "https://example.com"},
             "success_check": {"contains": "回执里绝不会出现的词"}, "on_error": "abort"},
            {"id": "s2", "kind": "wait.timeout", "risk": "low", "params": {"seconds": 0.01},
             "success_check": {"not_empty": True}, "on_error": "abort"},
        ]}
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: ("页面加载完成", {}))
        self.assertEqual(r.status, "succeeded", "动作真做了、没失败步 → 整单仍报完成")
        self.assertEqual(r.unverified, 1, "没核实上的那步必须如实计进 unverified")
        self.assertEqual(r.to_dict().get("unverified"), 1, "运行账字典也要带上（面板徽章读它）")
        # 全部核实的运行不带 unverified（零噪音）
        r2 = runner.run_flow({"id": "f4c", "name": "t", "steps": [_nav_step()]},
                             run_tool_fn=lambda n, a: ("页面加载完成", {}))
        self.assertEqual(r2.unverified, 0)
        self.assertNotIn("unverified", r2.to_dict())


class TestRealRetry(unittest.TestCase):
    """②retry 真重试：首败后第 2/3 次成功用哪次。"""

    def test_retry_succeeds_on_third_attempt(self):
        state = {"n": 0}

        def stub(name, args):
            state["n"] += 1
            if state["n"] < 3:
                return "暂时失败", {"error": True}
            return "第3次成功了，页面标题：OK", {}

        flow = {"id": "f5", "name": "测试", "steps": [_nav_step(on_error="retry")]}
        r = runner.run_flow(flow, run_tool_fn=stub)
        self.assertEqual(r.status, "succeeded")
        self.assertEqual(state["n"], 3)
        self.assertIn("重试第 3 次成功", r.steps[0].get("detail", ""), "回执要注明是重试第几次成功的")


class TestRealWait(unittest.TestCase):
    """③wait.timeout 真等待。"""

    def test_wait_actually_sleeps(self):
        flow = {"id": "f6", "name": "测试", "steps": [
            {"id": "w1", "kind": "wait.timeout", "risk": "low", "params": {"seconds": 0.3},
             "success_check": {"not_empty": True}, "on_error": "abort"},
        ]}
        t0 = time.monotonic()
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: ("", {}))
        dt = time.monotonic() - t0
        self.assertEqual(r.status, "succeeded")
        self.assertGreaterEqual(dt, 0.28, "真等待：至少真睡了 0.3s（允许极小误差）")
        self.assertIn("已等待", r.steps[0].get("detail", ""))

    def test_wait_capped_at_30s(self):
        # 不真睡：拦截 time.sleep 抓时长，确定性验证「填 9999 也只睡 30s」。
        captured = []
        orig = runner.time.sleep
        runner.time.sleep = lambda s: captured.append(s)
        try:
            node = {"kind": "wait.timeout", "params": {"seconds": 9999}}
            r = runner._exec_builtin(node, None)
            self.assertEqual(sum(captured), 30.0, "等待上限 30s 防呆——填 9999 也只睡 30（分小段睡，好随时响应急停）")
            self.assertLessEqual(max(captured), 0.25, "每段都要短：等待途中按急停，最多四分之一秒就停下")
            self.assertIn("30", r["detail"])
        finally:
            runner.time.sleep = orig


class TestRealWaitCondition(unittest.TestCase):
    """wait.condition 真判定（2026-08-17 收口：原先「由调用方检查」=没等没判就报成·模板里就有这步）。"""

    def _flow(self, cond, value=""):
        return {"id": "wc1", "name": "t", "steps": [
            {"id": "s1", "kind": "wait.timeout", "risk": "low", "params": {"seconds": 0.01},
             "success_check": {"not_empty": True}, "on_error": "abort"},
            {"id": "s2", "kind": "wait.condition", "risk": "low",
             "params": {"condition": cond, "value": value, "timeout": 1},
             "success_check": {"not_empty": True}, "on_error": "abort"},
        ]}

    def test_not_empty_met_by_last_output(self):
        r = runner.run_flow(self._flow("not_empty"), run_tool_fn=lambda n, a: ("ok", {}))
        self.assertEqual(r.status, "succeeded")
        self.assertIn("条件已满足", r.steps[1].get("detail", ""))

    def test_contains_miss_fails_honestly(self):
        r = runner.run_flow(self._flow("contains", "回执里没有的词"), run_tool_fn=lambda n, a: ("ok", {}))
        self.assertEqual(r.status, "failed", "条件不满足必须如实失败（不再没判就报成）")
        self.assertIn("等待超时", r.steps[1].get("detail", ""))

    def test_compensate_marker_honest(self):
        r = runner._exec_builtin({"kind": "compensate", "id": "c1", "params": {}}, None)
        self.assertIn("仅标记", r["detail"], "补偿节点没配置动作就只说标记、绝不报「已执行」")
        self.assertNotIn("已执行", r["detail"])


class TestResumeAfterApproval(unittest.TestCase):
    """审批暂停→继续执行（用户 2026-08-16 第五轮：暂停不该是死胡同）。"""

    def _flow_with_approval(self):
        return {"id": "fr1", "name": "带审批流程", "steps": [
            {"id": "s1", "kind": "wait.timeout", "risk": "low", "params": {"seconds": 0.05},
             "success_check": {"not_empty": True}, "on_error": "abort"},
            {"id": "s2", "kind": "approval.request", "risk": "low", "params": {},
             "success_check": {"not_empty": True}, "on_error": "abort"},
            {"id": "s3", "kind": "assert.text", "risk": "low",
             "params": {"expected": "好", "actual": "审批通过，很好"},
             "success_check": {"not_empty": True}, "on_error": "abort"},
        ]}

    def test_pause_records_resume_point(self):
        r = runner.run_flow(self._flow_with_approval(), run_tool_fn=lambda n, a: ("ok", {}))
        self.assertEqual(r.status, "waiting")
        self.assertEqual(r.paused_node_index, 2, "断点=审批后的下一个节点（第3步）")
        self.assertIsNotNone(r.resume_vars)

    def test_resume_continues_from_paused_node(self):
        r1 = runner.run_flow(self._flow_with_approval(), run_tool_fn=lambda n, a: ("ok", {}))
        self.assertEqual(r1.status, "waiting")
        r2 = runner.run_flow(self._flow_with_approval(), run_tool_fn=lambda n, a: ("ok", {}),
                             resume={"from_node": r1.paused_node_index, "variables": r1.resume_vars})
        self.assertEqual(r2.status, "succeeded", "续跑把剩余步骤跑完")
        self.assertTrue(r2.resumed)
        kinds = [s.get("kind") for s in r2.steps]
        self.assertNotIn("approval.request", kinds, "续跑不再重复审批步")
        self.assertIn("assert.text", kinds, "续跑真执行了审批后的步骤")

    def test_resume_out_of_bounds_honest(self):
        r = runner.run_flow(self._flow_with_approval(), run_tool_fn=lambda n, a: ("ok", {}),
                            resume={"from_node": 99, "variables": {}})
        self.assertEqual(r.status, "failed")
        self.assertIn("越界", r.error)

    def test_old_waiting_breakpoint_not_replayable(self):
        """BUG-31（黑盒报告）：续跑成功后，历史里那条旧 waiting 断点绝不能再被 resume 重放——
        续跑只认最新一条账（latest_run），最新已是 succeeded 即拒。"""
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            st = store.FlowStore(d)
            f = st.create({"name": "续跑验收", "steps": [_nav_step()]})
            # 账1：waiting（审批暂停）；账2：succeeded（续跑完成）
            st.record_run(f["id"], {"status": "waiting", "paused_node_index": 2, "steps": []})
            st.record_run(f["id"], {"status": "succeeded", "steps": []})
            self.assertEqual(st.last_failed_run(f["id"]).get("status"), "waiting", "旧账仍查得到（面板复盘用）")
            self.assertEqual(st.latest_run(f["id"]).get("status"), "succeeded", "最新账已成功——续跑闸据此拒重放")


class TestDisabledStep(unittest.TestCase):
    """步骤禁用（第十二轮）：跳过的只许是禁用那张，绝不能用上一步的局部变量改花前一步的账（e2e 真揪出）。"""

    def test_disabled_skips_only_itself(self):
        flow = {"id": "fd1", "name": "t", "steps": [
            {"id": "s1", "kind": "wait.timeout", "risk": "low", "params": {"seconds": 0.01},
             "success_check": {"not_empty": True}},
            {"id": "s2", "kind": "assert.text", "risk": "low",
             "params": {"expected": "好", "actual": "很好"},
             "success_check": {"not_empty": True}, "disabled": True},
            {"id": "s3", "kind": "assert.text", "risk": "low",
             "params": {"expected": "好", "actual": "末步也好"},
             "success_check": {"not_empty": True}},
        ]}
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: ("ok", {}))
        by_id = {s.get("id"): s.get("status") for s in r.steps}
        self.assertEqual(by_id, {"s1": "succeeded", "s2": "skipped", "s3": "succeeded"},
                         "禁用步 skipped·其前后步照常成功（上一步的账绝不能被改花）")
        self.assertEqual(r.status, "succeeded")

    def test_versions_and_rollback(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            st = store.FlowStore(d)
            f = st.create({"name": "版本验收", "steps": [_nav_step()]})
            st.update(f["id"], {"name": "版本验收v2"})
            vs = st.list_versions(f["id"])
            self.assertGreaterEqual(len(vs), 2)
            self.assertTrue(vs[0].get("current"))
            back = st.rollback(f["id"], 1)
            self.assertEqual(back["name"], "版本验收")
            self.assertEqual(back["version"], 3, "回滚也算新版本")
            vs2 = st.list_versions(f["id"])
            self.assertGreaterEqual(len(vs2), 3, "回滚前自动留底")


class TestSubprocessCall(unittest.TestCase):
    """subprocess.call 真调用（第二十四轮）：子流程复用·防循环·防深套。"""

    def test_subflow_runs_inline(self):
        sub = {"id": "sub1", "name": "子流程", "steps": [
            {"id": "a", "kind": "assert.text", "risk": "low",
             "params": {"expected": "好", "actual": "子流程很好"}, "success_check": {"not_empty": True}},
        ]}
        main = {"id": "main1", "name": "主流程", "steps": [
            {"id": "m1", "kind": "subprocess.call", "risk": "low", "params": {"flow": "子流程"},
             "success_check": {"not_empty": True}},
        ]}
        r = runner.run_flow(main, run_tool_fn=lambda n, a: ("ok", {}), flow_loader=lambda ref: sub if ref in ("子流程", "sub1") else None)
        self.assertEqual(r.status, "succeeded")
        kinds = [s.get("kind") for s in r.steps]
        self.assertIn("subprocess.call", kinds)
        self.assertIn("assert.text", kinds, "子流程的步骤真内联执行了")

    def test_cycle_refused(self):
        main = {"id": "loop1", "name": "自引流程", "steps": [
            {"id": "m1", "kind": "subprocess.call", "risk": "low", "params": {"flow": "loop1"},
             "success_check": {"not_empty": True}},
        ]}
        r = runner.run_flow(main, run_tool_fn=lambda n, a: ("ok", {}), flow_loader=lambda ref: main)
        self.assertEqual(r.status, "failed")
        self.assertIn("循环引用", r.steps[0].get("detail", ""))

    def test_missing_subflow_honest(self):
        main = {"id": "m9", "name": "t", "steps": [
            {"id": "m1", "kind": "subprocess.call", "risk": "low", "params": {"flow": "不存在"},
             "success_check": {"not_empty": True}},
        ]}
        r = runner.run_flow(main, run_tool_fn=lambda n, a: ("ok", {}), flow_loader=lambda ref: None)
        self.assertEqual(r.status, "failed")
        self.assertIn("找不到子流程", r.steps[0].get("detail", ""))


class TestConditionGuard(unittest.TestCase):
    """condition.if 条件守卫（第二十五轮）：满足才跑下一步、不满足跳过它（只守紧跟一步）。"""

    def _flow(self, check, value, actual):
        return {"id": "cg1", "name": "t", "steps": [
            {"id": "g", "kind": "condition.if", "risk": "low",
             "params": {"actual": actual, "check": check, "value": value},
             "success_check": {"not_empty": True}},
            {"id": "s", "kind": "assert.text", "risk": "low",
             "params": {"expected": "好", "actual": "被执行了很好"},
             "success_check": {"not_empty": True}},
        ]}

    def test_condition_met_runs_next(self):
        r = runner.run_flow(self._flow("contains", "果", "结果很好"), run_tool_fn=lambda n, a: ("ok", {}))
        by_id = {s.get("id"): s.get("status") for s in r.steps}
        self.assertEqual(by_id.get("s"), "succeeded", "条件满足→下一步真执行")

    def test_condition_not_met_skips_next(self):
        r = runner.run_flow(self._flow("contains", "不存在词", "结果很好"), run_tool_fn=lambda n, a: ("ok", {}))
        by_id = {s.get("id"): s.get("status") for s in r.steps}
        self.assertEqual(by_id.get("s"), "skipped", "条件不满足→下一步跳过")
        self.assertEqual(r.status, "succeeded", "守卫跳过不算失败")

    def test_last_output_default(self):
        flow = {"id": "cg2", "name": "t", "steps": [
            {"id": "w", "kind": "wait.timeout", "risk": "low", "params": {"seconds": 0.01},
             "success_check": {"not_empty": True}},
            {"id": "g", "kind": "condition.if", "risk": "low",
             "params": {"check": "contains", "value": "已等待"},  # actual 缺省 → ${last_output}
             "success_check": {"not_empty": True}},
            {"id": "s", "kind": "assert.text", "risk": "low",
             "params": {"expected": "好", "actual": "好"}, "success_check": {"not_empty": True}},
        ]}
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: ("ok", {}))
        by_id = {s.get("id"): s.get("status") for s in r.steps}
        self.assertEqual(by_id.get("s"), "succeeded", "actual 缺省用 ${last_output}（上一步回执里有「已等待」→ 守卫放行）")


class TestFlowNameGate(unittest.TestCase):
    """④流程名门禁：乱码/空名/不可见名当场拒（真机「◆◆◆◆◆◆◆◆」教训）。"""

    def setUp(self):
        import tempfile
        self.tmp = tempfile.mkdtemp()
        self.st = store.FlowStore(self.tmp)

    def test_fffd_name_rejected(self):
        bad = "����"
        with self.assertRaises(store.FlowStoreError) as cm:
            self.st.create({"name": bad, "steps": [_nav_step()]})
        self.assertIn("乱码", str(cm.exception))

    def test_empty_name_rejected(self):
        with self.assertRaises(store.FlowStoreError):
            self.st.create({"name": "   ", "steps": [_nav_step()]})

    def test_invisible_name_rejected(self):
        with self.assertRaises(store.FlowStoreError):
            self.st.create({"name": "​​​", "steps": [_nav_step()]})

    def test_normal_chinese_name_ok(self):
        flow = self.st.create({"name": "每天查库存", "steps": [_nav_step()]})
        self.assertEqual(flow["name"], "每天查库存")

    def test_update_to_bad_name_rejected(self):
        flow = self.st.create({"name": "正常流程", "steps": [_nav_step()]})
        with self.assertRaises(store.FlowStoreError):
            self.st.update(flow["id"], {"name": "��"})


class TestRefusalGuidance(unittest.TestCase):
    """⑤拒识回执带「去哪开」指路。"""

    def test_browser_refusal_tells_where_to_enable(self):
        node = _nav_step()
        r = actions.execute_step(node, run_tool_fn=lambda n, a: ("「browser」这项能力当前未开启或未授权、不可用。", {"refused": True}))
        self.assertEqual(r["status"], "failed")
        self.assertIn("用户管理", r["detail"], "拒识要指路：去哪开权限")
        self.assertIn("该动作未执行", r["detail"])

    def test_desktop_refusal_honest_boundary(self):
        node = {"id": "d1", "kind": "desktop.click", "risk": "low",
                "locator": {"nearby_text": "确定按钮"}, "params": {"action": "click"},
                "success_check": {"not_empty": True}, "on_error": "abort"}
        r = actions.execute_step(node, run_tool_fn=lambda n, a: ("「operate_computer」这项能力当前未开启或未授权、不可用。", {"refused": True}))
        self.assertEqual(r["status"], "failed")
        # 2026-08-19 起桌面步骤管理员已默认全权；普通账号被拒要点名「去哪开」（用户管理授予 operate_computer 权限）
        self.assertIn("用户管理", r["detail"], "桌面动作被拒要指路：普通账号去「用户管理」授 operate_computer 权限")
        self.assertIn("该动作未执行", r["detail"])


class TestReadFileMissSignal(unittest.TestCase):
    """⑥read_file 没找到文件带结构化 error 信号——RPA 判失败，对话模型只看文本零影响。"""

    def test_missing_file_carries_error_side(self):
        from owlagent_engine import tools as _t
        _t.set_fs_read(True)
        try:
            out, side = _t.run_tool("read_file", {"path": ("Z:" if os.name == "nt" else "") + "/绝不可能存在的目录/没有这个文件.txt"})
            self.assertIn("没找到这个文件", out)
            self.assertTrue(isinstance(side, dict) and side.get("error"), "side 必须带 error 信号")
            # RPA 动作层据此判失败（绝不被 not_empty 误判成功）
            node = {"id": "r1", "kind": "file.read", "risk": "low",
                    "params": {"path": "Z:/没有这个文件.txt"},
                    "success_check": {"not_empty": True}, "on_error": "abort"}
            r = actions.execute_step(node, run_tool_fn=lambda n, a: (out, side))
            self.assertEqual(r["status"], "failed")
            if os.name != "nt":  # 路径写法在这台电脑上用不了、不是普通文件：同样是没读到，流程不能当成功
                for unusable in ("Z:/没有这个文件.txt", "/dev/zero"):
                    out, side = _t.run_tool("read_file", {"path": unusable})
                    self.assertTrue(isinstance(side, dict) and side.get("error"), unusable)
        finally:
            _t.set_fs_read(False)


class TestOperateFailureIsRpaFailure(unittest.TestCase):
    """⑦operate_computer 的失败（被拒 / 急停 / 没做成）→ RPA 步骤 failed 且整单 failed（T162）。
    这几条回执文本都非空，不认 side.error 就会被 success_check.not_empty 判成成功——
    「8 步全绿、实际零动作」的假成功正是这么来的（2026-08-16 真机教训）。"""

    def _node(self, sid="d1", on_error="abort"):
        return {"id": sid, "kind": "desktop.click", "risk": "medium",
                "params": {"text": "登录"}, "locator": {"strategy": "text", "value": "登录"},
                "success_check": {"not_empty": True}, "on_error": on_error}

    def test_refused_step_failed(self):
        out, side = "这一步没法执行：这一步需要有人在场确认，当前是无人值守会话。", {"error": True}
        r = actions.execute_step(self._node(), run_tool_fn=lambda n, a: (out, side))
        self.assertEqual(r["status"], "failed")

    def test_emergency_stop_step_failed(self):
        out, side = "执行到一半被紧急停止打断了，已收手（用户点了停止）。", {"error": True}
        r = actions.execute_step(self._node(), run_tool_fn=lambda n, a: (out, side))
        self.assertEqual(r["status"], "failed")

    def test_not_done_step_failed_and_run_failed(self):
        out, side = "这一步没做成：认不出要按的键：喵。", {"error": True}
        flow = {"id": "op1", "name": "点登录", "steps": [self._node(on_error="abort")]}
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: (out, side))
        self.assertEqual(r.status, "failed", "步骤失败整单必须 failed，绝不假成功")
        self.assertIn("没做成", r.error, "整单错因要原样带上那句诚实原因，别只报一句「失败了」")

    def test_real_operate_receipt_carries_error_signal(self):
        # 真接线钉子（比喂假 side 更硬）：从 tools.run_tool 取**真回执**，证明 operate.py 那侧确实在发信号。
        from owlagent_engine import tools as _t
        _save = _t._ALLOW_OPERATE_ACT
        _t.set_operate_act(True)
        try:
            out, side = _t.run_tool("operate_computer", {"action": ""})     # 空 action＝参数没填全、什么也没做
            self.assertIn("没说要做什么操作", out)
            self.assertTrue(isinstance(side, dict) and side.get("error"), "真回执必须带 error 信号")
            r = actions.execute_step(self._node(), run_tool_fn=lambda n, a: (out, side))
            self.assertEqual(r["status"], "failed", "非空错误文本绝不能被 not_empty 判成成功")
        finally:
            _t.set_operate_act(_save)


if __name__ == "__main__":
    unittest.main()


class TestWorkspaceIsolation(unittest.TestCase):
    """BUG-17（黑盒报告）：FlowStore 工作区隔离——其余工作区进独立目录、admin/缺省沿用原目录（零迁移）。"""

    def test_workspace_dirs_isolated(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            admin = store.FlowStore(d)                       # 缺省=原目录
            alice = store.FlowStore(d, workspace="alice")
            bob = store.FlowStore(d, workspace="bob")
            f = alice.create({"name": "甲的流程", "steps": [_nav_step()]})
            self.assertEqual(bob.get(f["id"]), None, "跨工作区猜 ID 同形拒（查无此流程）")
            self.assertEqual(len(bob.list_all()), 0)
            self.assertEqual(len(alice.list_all()), 1)
            self.assertIn("workspaces", str(alice.dir))
            self.assertNotIn("workspaces", str(admin.dir), "admin/缺省沿用原目录（存量零迁移）")
            # 同一流程 ID 在两工作区各有一份互不可见
            f2 = bob.create({"name": "乙的流程", "steps": [_nav_step()]})
            self.assertIsNone(alice.get(f2["id"]))
            # 攻击样本（2026-08-20 复证补强）：B 拿 A 的 flow id 改/转/删/读账——全部同形「不存在」，A 毫发无损
            self.assertRaises(store.FlowStoreError, bob.update, f["id"], {"name": "被抢改"})
            self.assertRaises(store.FlowStoreError, bob.transition, f["id"], "testing")
            self.assertFalse(bob.delete(f["id"]), "跨工作区删同形拒（没删到·不报错）")
            intact = alice.get(f["id"])
            self.assertEqual(intact["name"], "甲的流程", "A 的流程没被越权改动")
            alice.record_run(f["id"], {"status": "succeeded", "steps": []})
            self.assertEqual(bob.last_runs(f["id"]), [], "运行账也按工作区隔离（猜 ID 读不到账）")
            self.assertEqual(len(alice.last_runs(f["id"])), 1, "本工作区的账照常")
