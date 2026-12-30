# -*- coding: utf-8 -*-
"""RPA 对话工具·同名歧义 / 列表分页 / 工作区（2026-09-23·自检方案 RPA-01 / LANG-01）。

钉住五件事：
  ① 同名流程按名字执行 / 分析失败：交出候选、这次什么都不做——绝不悄悄取第一条（四处调用口同一个判据 store.resolve_ref）；
  ② 子流程 / 干跑没人可问：同名里恰好一条已发布就用它，否则如实判这一步失败；
  ③ 列表：按最近用过排在前、默认一页 30 条并报总数，query 按名字筛、offset 翻页——一条不少只是分页；状态说中文、同名标 ID；
  ④ 生成草稿遇同名如实提醒（不拦）；
  ⑤ 对话里的 RPA 工具跟负载 rpa_ws 走——与面板同一个工作区，缺省＝本机/管理员工作区（改前行为）。
"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402  先导 tools（族模块经 tools 再导出，先导族模块会循环导入）
from owlagent_engine import rpatools  # noqa: E402
from owlagent_engine.rpa import runner as rpa_runner  # noqa: E402
from owlagent_engine.rpa import dryrun as rpa_dryrun  # noqa: E402
from owlagent_engine.rpa import store as rpa_store  # noqa: E402


def _ok_steps(tag="OK"):
    return [{"id": "s1", "kind": "assert.text", "risk": "low",
             "params": {"expected": tag, "actual": tag},
             "success_check": {"not_empty": True}, "on_error": "abort"}]


class _Base(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="oa_rpa_names_")
        self._old = os.environ.get("OWLAGENT_APP_DATA")
        os.environ["OWLAGENT_APP_DATA"] = self.d
        rpatools.set_rpa_workspace("")
        self.st = rpa_store.FlowStore(self.d)

    def tearDown(self):
        rpatools.set_rpa_workspace("")
        if self._old is None:
            os.environ.pop("OWLAGENT_APP_DATA", None)
        else:
            os.environ["OWLAGENT_APP_DATA"] = self._old
        shutil.rmtree(self.d, ignore_errors=True)

    def _publish(self, fid):
        for st in ("testing", "review", "published"):
            self.st.transition(fid, st)


class TestDuplicateNames(_Base):
    def setUp(self):
        super().setUp()
        self.a = self.st.create({"name": "每日数据报表", "risk_level": "low", "steps": _ok_steps()})
        self.b = self.st.create({"name": "每日数据报表", "risk_level": "low", "steps": _ok_steps()})

    def test_run_by_ambiguous_name_lists_candidates_and_runs_nothing(self):
        out = tools.run_tool("rpa_run_flow", {"flow": "每日数据报表"})[0]
        self.assertIn("有 2 条流程都叫「每日数据报表」", out)
        self.assertIn(self.a["id"], out)
        self.assertIn(self.b["id"], out)
        self.assertIn("这次没有执行", out)
        self.assertEqual(self.st.last_runs(self.a["id"], n=5), [], "说不清是哪条就一条都不许跑")
        self.assertEqual(self.st.last_runs(self.b["id"], n=5), [])

    def test_run_by_id_still_works(self):
        out = tools.run_tool("rpa_run_flow", {"flow": self.b["id"]})[0]
        self.assertIn("全部成功", out)
        self.assertEqual(len(self.st.last_runs(self.b["id"], n=5)), 1)
        self.assertEqual(self.st.last_runs(self.a["id"], n=5), [])

    def test_analyze_ambiguous_name(self):
        out = tools.run_tool("rpa_analyze_failure", {"flow": "每日数据报表"})[0]
        self.assertIn("说不清要分析哪一条", out)

    def test_list_marks_duplicates_with_ids(self):
        out = tools.run_tool("rpa_list_flows", {})[0]
        self.assertIn("同名 2 条，执行请用 ID", out)
        self.assertIn(self.a["id"], out)

    def test_generate_same_name_warns_but_saves(self):
        out = tools.run_tool("rpa_generate_flow", {"name": "每日数据报表", "steps": _ok_steps()})[0]
        self.assertIn("已保存", out)
        self.assertIn("已有 2 条同名流程", out)
        self.assertEqual(sum(1 for f in self.st.list_all() if f["name"] == "每日数据报表"), 3, "提醒不拦：照样存下")

    def test_resolve_ref_prefers_the_single_published_for_unattended_callers(self):
        with self.assertRaises(rpa_store.FlowRefAmbiguous):
            self.st.resolve_ref("每日数据报表")
        with self.assertRaises(rpa_store.FlowRefAmbiguous):
            self.st.resolve_ref("每日数据报表", prefer_published=True)  # 一条已发布都没有：照样说不清
        self._publish(self.b["id"])
        self.assertEqual(self.st.resolve_ref("每日数据报表", prefer_published=True)["id"], self.b["id"])
        with self.assertRaises(rpa_store.FlowRefAmbiguous):
            self.st.resolve_ref("每日数据报表")  # 对话里有人可问：仍交候选，不替用户做主

    def test_subflow_with_ambiguous_name_fails_that_step_honestly(self):
        parent = {"name": "主流程", "steps": [
            {"id": "c1", "kind": "subprocess.call", "risk": "low", "params": {"flow": "每日数据报表"},
             "success_check": {"not_empty": True}, "on_error": "abort"}]}

        def loader(ref):
            return self.st.resolve_ref(ref, prefer_published=True)

        r = rpa_runner.run_flow(parent, run_tool_fn=lambda n, a: ("ok", {}), flow_loader=loader)
        self.assertEqual(r.status, "failed")
        self.assertTrue(any("对应 2 条流程" in str(s.get("detail")) for s in r.steps), r.steps)

    def test_dryrun_marks_ambiguous_subflow_as_problem(self):
        parent = {"name": "主流程", "steps": [
            {"id": "c1", "kind": "subprocess.call", "risk": "low", "params": {"flow": "每日数据报表"},
             "success_check": {"not_empty": True}, "on_error": "abort"}]}
        rep = rpa_dryrun.dry_run(parent, flow_loader=lambda ref: self.st.resolve_ref(ref, prefer_published=True))
        self.assertGreaterEqual(rep["issues"], 1)
        self.assertTrue(any("对应 2 条流程" in " ".join(s["notes"]) for s in rep["steps"]))


class TestListPaging(_Base):
    def test_paging_reports_total_and_next_offset(self):
        for i in range(35):
            self.st.create({"name": f"流程{i:02d}", "risk_level": "low", "steps": _ok_steps()})
        out = tools.run_tool("rpa_list_flows", {})[0]
        self.assertIn("共 35 条流程", out)
        self.assertIn("这次列第 1–30 条", out)
        self.assertIn("还有 5 条没列：带 offset=30", out)
        self.assertEqual(out.count("\n- "), 30)
        out2 = tools.run_tool("rpa_list_flows", {"offset": 30})[0]
        self.assertIn("这次列第 31–35 条", out2)
        self.assertNotIn("还有", out2)
        seen = set()
        for o in (out, out2):
            seen.update(ln.split("（")[0][2:] for ln in o.split("\n") if ln.startswith("- "))
        self.assertEqual(len(seen), 35, "翻页看全：一条不少")

    def test_query_filters_by_name(self):
        self.st.create({"name": "竞品价格采集", "risk_level": "low", "steps": _ok_steps()})
        self.st.create({"name": "每日报表", "risk_level": "low", "steps": _ok_steps()})
        out = tools.run_tool("rpa_list_flows", {"query": "价格"})[0]
        self.assertIn("竞品价格采集", out)
        self.assertNotIn("每日报表", out)
        self.assertIn("名字含「价格」的 1 条", out)
        none = tools.run_tool("rpa_list_flows", {"query": "不存在的词"})[0]
        self.assertIn("没有名字里含「不存在的词」的流程", none)

    def test_recently_run_first_and_statuses_in_chinese(self):
        a = self.st.create({"name": "先建的", "risk_level": "low", "steps": _ok_steps()})
        self.st.create({"name": "后建的", "risk_level": "low", "steps": _ok_steps()})
        tools.run_tool("rpa_run_flow", {"flow": a["id"]})
        out = tools.run_tool("rpa_list_flows", {})[0]
        self.assertLess(out.index("先建的"), out.index("后建的"), "刚跑过的排前面")
        self.assertIn("草稿", out)
        self.assertIn("最近一次：成功", out)
        self.assertIn("风险低", out)
        for en in ("draft", "succeeded", "（low"):
            self.assertNotIn(en, out)

    def test_archived_only_with_flag(self):
        f = self.st.create({"name": "旧流程", "risk_level": "low", "steps": _ok_steps()})
        self.st.create({"name": "新流程", "risk_level": "low", "steps": _ok_steps()})
        self.st.archive(f["id"])
        out = tools.run_tool("rpa_list_flows", {})[0]
        self.assertNotIn("旧流程", out)
        out2 = tools.run_tool("rpa_list_flows", {"include_archived": True})[0]
        self.assertIn("旧流程", out2)
        self.assertIn("已归档", out2)


class TestWorkspace(_Base):
    def test_chat_tools_follow_payload_workspace(self):
        self.st.create({"name": "管理员的流程", "risk_level": "low", "steps": _ok_steps()})
        rpatools.set_rpa_workspace("alice")
        out = tools.run_tool("rpa_generate_flow", {"name": "爱丽丝的流程", "steps": _ok_steps()})[0]
        self.assertIn("已保存", out)
        self.assertTrue((Path(self.d) / "rpa" / "workspaces" / "alice" / "flows").is_dir())
        lst = tools.run_tool("rpa_list_flows", {})[0]
        self.assertIn("爱丽丝的流程", lst)
        self.assertNotIn("管理员的流程", lst, "别的工作区的流程绝不出现")
        self.assertIn("没找到流程", tools.run_tool("rpa_run_flow", {"flow": "管理员的流程"})[0])
        rpatools.set_rpa_workspace("")  # 缺省＝本机/管理员工作区（改前行为）
        lst2 = tools.run_tool("rpa_list_flows", {})[0]
        self.assertIn("管理员的流程", lst2)
        self.assertNotIn("爱丽丝的流程", lst2)

    def test_cli_chat_resets_workspace_every_turn(self):
        src = (Path(__file__).resolve().parent.parent / "owlagent_engine" / "cli_chat.py").read_text(encoding="utf-8")
        self.assertIn('set_rpa_workspace(req.get("rpa_ws"))', src, "每轮按负载重设（常驻工位不许把上一轮的工作区带进下一轮）")

    def test_round_reset_clears_workspace(self):
        rpatools.set_rpa_workspace("alice")
        tools.reset_round_state()
        self.assertEqual(rpatools._RPA_SCOPE["ws"], "", "逐轮集中重置清掉上一轮的工作区（双保险：cli_chat 随后再按负载设）")


if __name__ == "__main__":
    unittest.main()
