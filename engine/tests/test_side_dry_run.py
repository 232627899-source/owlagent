# -*- coding: utf-8 -*-
"""有副作用、不花钱的三件也能试运行（2026-09-27·自检提示词第二版）：定时任务 / 方案卡 / 多模型会诊。
钉死：① dry_run=true 什么都不真发生——不登记（不出 side.schedule）、不发卡（不出 side.plans）、一个模型都不调；
② 核对与真做同一处（查重、步骤校验、取模型与轮数），回执写明真做时会怎样；③ 工具在核对前就回话（缺参数 / 配置不够）时也写明是试运行；
④ 不带 dry_run 的调用一个字不变。"""
import unittest
from unittest import mock

from owlagent_engine import tools  # noqa: F401  先导 tools（真实加载顺序）
from owlagent_engine import moa


class _Base(unittest.TestCase):
    def setUp(self):
        self._sched = tools._ALLOW_SCHED
        self._tasks = list(tools._SCHEDULED_TASKS)
        self._prov = tools._CHAT_PROVIDERS
        tools.set_scheduling(True)
        tools.set_scheduled_tasks([])

    def tearDown(self):
        tools.set_scheduling(self._sched)
        tools.set_scheduled_tasks(self._tasks)
        tools._CHAT_PROVIDERS = self._prov


class TestScheduleDryRun(_Base):
    ARGS = {"name": "晨报", "prompt": "每天整理行业新闻发我", "schedule": "0 9 * * *", "output": "当前对话窗口"}

    def test_nothing_registered_and_says_how(self):
        out, side = tools.run_tool("create_scheduled_task", dict(self.ARGS, dry_run=True))
        self.assertEqual(side, {}, "试运行不产出登记事件")
        self.assertTrue(out.startswith("【试运行·定时任务】只核对了，没登记，也不会到点执行。"), out)
        self.assertIn("任务「晨报」：计划 0 9 * * *；结果发到：当前对话窗口", out)
        self.assertIn("去掉 dry_run 再调一次就是真登记", out)

    def test_duplicate_is_reported_by_the_same_check(self):
        tools.set_scheduled_tasks([{"name": "晨报", "prompt": "别的", "schedule": "0 9 * * *"}])
        out, side = tools.run_tool("create_scheduled_task", dict(self.ARGS, dry_run=True))
        self.assertEqual(side, {})
        self.assertIn("真做时会被拦下：已有同样任务「晨报」", out)
        real = tools.tool_create_scheduled_task(dict(self.ARGS))
        self.assertIsInstance(real, str, "真做时照旧当场拦下、不登记第二次")
        self.assertTrue(real.startswith("已有同样任务「晨报」"), real)

    def test_missing_fields_still_marked_as_dry_run(self):
        out, side = tools.run_tool("create_scheduled_task", {"name": "晨报", "dry_run": True})
        self.assertEqual(side, {})
        self.assertTrue(out.startswith("【试运行】什么都没真发生；真做时会这样回：没能创建定时任务"), out)

    def test_real_call_unchanged(self):
        out, side = tools.run_tool("create_scheduled_task", dict(self.ARGS))
        self.assertIn("已登记定时任务「晨报」", out)
        self.assertEqual(side.get("schedule", {}).get("name"), "晨报", "不带 dry_run：照旧登记")


class TestPlansDryRun(_Base):
    ARGS = {"question": "海报走哪个方向", "plans": [{"title": "极简", "detail": "留白多"}, {"title": "热闹", "detail": "元素多"}], "recommended": 1}

    def test_no_card_no_countdown(self):
        out, side = tools.run_tool("propose_plans", dict(self.ARGS, dry_run=True))
        self.assertEqual(side, {}, "试运行不发卡（没有 plans 事件就不会倒计时自动开工）")
        self.assertTrue(out.startswith("【试运行·方案卡】只核对了，卡片没发出去，也不会倒计时自动按推荐开工。"), out)
        self.assertIn("2. 热闹（推荐）——元素多", out)

    def test_invalid_is_marked_as_dry_run(self):
        out, side = tools.run_tool("propose_plans", {"question": "只有一个", "plans": [{"title": "唯一"}], "dry_run": True})
        self.assertEqual(side, {})
        self.assertTrue(out.startswith("【试运行】什么都没真发生；真做时会这样回：方案卡没生成出来"), out)

    def test_real_call_unchanged(self):
        out, side = tools.run_tool("propose_plans", dict(self.ARGS))
        self.assertIn("方案选择卡已发给用户", out)
        self.assertEqual(len(side["plans"]["items"]), 2)


class TestConsultDryRun(_Base):
    def test_no_model_called_and_estimate(self):
        tools._CHAT_PROVIDERS = [{"model": "甲模型", "baseURL": "https://a.invalid/v1"}, {"model": "乙模型", "baseURL": "https://b.invalid/v1"}]
        with mock.patch.object(moa, "_moa_consult", side_effect=AssertionError("试运行绝不调模型")), \
                mock.patch.object(tools, "_moa_consult", side_effect=AssertionError("试运行绝不调模型")):
            out, side = tools.run_tool("consult_models", {"question": "新品怎么定价", "rounds": 2, "dry_run": True})
        self.assertEqual(side, {})
        self.assertTrue(out.startswith("【试运行·多模型会诊】只核对了，没调用任何模型。"), out)
        self.assertIn("会问的模型：甲模型、乙模型（2 个，各自独立作答）；交叉研讨 2 轮；汇总用「甲模型」", out)
        self.assertIn("大约调用 7 次模型", out, "2 个模型 ×（1 + 2 轮）+ 汇总 1 次")

    def test_not_enough_models_marked_as_dry_run(self):
        tools._CHAT_PROVIDERS = [{"model": "甲模型", "baseURL": "https://a.invalid/v1"}]
        out, side = tools.run_tool("consult_models", {"question": "新品怎么定价", "dry_run": True})
        self.assertTrue(out.startswith("【试运行】什么都没真发生；真做时会这样回：多模型会诊需要至少 2 个"), out)

    def test_schema_teaches_dry_run(self):
        for n in tools.SIDE_DRY_RUN_TOOLS:
            p = tools.TOOLS[n]["parameters"]["properties"]["dry_run"]
            self.assertIn("什么都不真发生", p["description"], n)
            self.assertNotIn("dry_run", tools.TOOLS[n]["parameters"].get("required") or [], n)


if __name__ == "__main__":
    unittest.main()
