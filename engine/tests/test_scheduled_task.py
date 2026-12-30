# -*- coding: utf-8 -*-
"""门禁：06 篇 §四「任务/待办」的**定时任务**那一半——create_scheduled_task 的登记与判断护栏。

这一半此前只有 tools.py 里的工具描述、没有独立门禁；本文件把两条**关键判断规则钉死**，防悄悄回退：
  ① 一次性需求绝不硬套 cron（把「今晚8点提醒一次」写成 `0 20 * * *` 会变成每天骚扰）——工具描述必须明确警告；
  ② **区分「截止/事件时间」与「执行时间」**（用户 2026-07-02 亲遇的坑）：用户说「明天早上9点开会，帮我做份PPT」，
     9点是**会议时刻/截止线**、不是让 AI 9点才动手——为它准备材料就该**现在做好、赶在之前**，绝不排成定时任务到点才开始；
     时间前缀含糊时优先现在做、最多问一句。工具描述必须带这条区分，否则「明天9点帮我做PPT」会被误排到9点才生成、误了会。
全程离线：只读静态工具规格，绝不连网、绝不落盘。
"""
import unittest

from owlagent_engine import tools


class TestScheduledTaskRegistered(unittest.TestCase):
    def test_registered_and_gated(self):
        self.assertIn("create_scheduled_task", tools.TOOLS, "create_scheduled_task 必须注册进 TOOLS")
        spec = tools.TOOLS["create_scheduled_task"]
        self.assertTrue(callable(spec.get("execute")), "必须挂上可执行的 execute")
        # 仅在后端开启排程（网页对话 allow_scheduling）时才暴露给模型——外部通道默认不排程。
        self.assertEqual(spec.get("gated"), "sched", "必须 gated:'sched'（只有网页对话开了排程才放给模型）")
        self.assertEqual(spec["parameters"]["required"], ["name", "prompt"], "name/prompt 必填")


class TestScheduledTaskGuidance(unittest.TestCase):
    """工具描述里的两条判断护栏必须在（LLM 据描述决策，规则丢了就回坑）。"""

    def _desc(self) -> str:
        return tools.TOOLS["create_scheduled_task"]["description"]

    def test_warns_oneshot_not_cron(self):
        desc = self._desc()
        self.assertIn("一次性", desc)
        self.assertIn("after_minutes", desc, "一次性需求要引导用 after_minutes，别硬套 cron")
        self.assertIn("cron", desc)

    def test_distinguishes_deadline_from_execution_time(self):
        # 用户亲遇的坑：把「开会/截止时间」误当成「执行时间」→ 到点才做、误了事。
        desc = self._desc()
        self.assertIn("截止", desc, "必须点明『截止/事件时间』这一概念")
        self.assertIn("执行时间", desc, "必须与『执行时间』相区分")
        self.assertIn("现在就做", desc, "为某时刻的会议/截止准备材料 → 应现在就做、赶在之前")
        self.assertIn("开会", desc, "要用『开会』这类事件时刻举例，覆盖用户的真实场景")

    def test_prompt_guidance_imperative_no_trigger_time(self):
        # 用户 2026-07-02 真机坑「1 分钟后帮我设计一张海报」：prompt 若带「X 分钟后 / 提醒我排」这类触发时间措辞，
        # 到点模型又会把它当"要不要排程"去反问几点。工具描述必须引导：prompt 只写要做的事本身、别掺触发时间。
        desc = self._desc()
        self.assertIn("祈使句", desc, "要引导把 prompt 写成祈使句（要做的事本身）")
        self.assertIn("触发时间", desc, "要明确 prompt 别带触发时间措辞（何时触发由 schedule/after_minutes 决定）")
        pd = tools.TOOLS["create_scheduled_task"]["parameters"]["properties"]["prompt"]["description"]
        self.assertIn("祈使句", pd, "prompt 参数说明也要点明写祈使句")
        self.assertIn("触发时间", pd, "prompt 参数说明也要点明别带触发时间措辞")


class TestScheduledTaskOutputDestination(unittest.TestCase):
    """产出去向 output 的三路引导（用户 2026-07-02 真机坑：到点结果只落面板、没回到对话）。
    结果该出现在用户预期的地方：①当前对话窗口（默认·直接回到发起对话）②新建对话窗口 ③外部渠道。
    LLM 据描述决策，规则丢了就回坑（吃药提醒又只塞面板让用户去翻）。"""

    def _desc(self) -> str:
        return tools.TOOLS["create_scheduled_task"]["description"]

    def _output_param_desc(self) -> str:
        return tools.TOOLS["create_scheduled_task"]["parameters"]["properties"]["output"]["description"]

    def test_desc_lists_three_destinations(self):
        desc = self._desc()
        self.assertIn("当前对话窗口", desc, "默认去向＝当前对话窗口（结果回到用户现在这条对话）必须点明")
        self.assertIn("新建对话窗口", desc, "另开一条对话放结果这一去向必须点明")
        # 四个外部渠道名要齐（只认这四个，别放飞自由词当渠道）。
        for ch in ("个人微信", "企业微信", "钉钉", "飞书"):
            self.assertIn(ch, desc, f"外部渠道 {ch} 必须在产出去向引导里")

    def test_desc_teaches_pick_by_user_wording(self):
        desc = self._desc()
        # 用户定调「具体看用户怎么要求的」：要引导按用户措辞选去向，且默认最不打扰＝回当前对话。
        self.assertIn("提醒我", desc, "要覆盖『提醒我』这类→默认回当前对话的说法")
        self.assertIn("默认", desc, "要讲清默认去向，缺省时别乱投递")

    def test_output_param_desc_lists_destinations(self):
        pd = self._output_param_desc()
        self.assertIn("当前对话窗口", pd)
        self.assertIn("新建对话窗口", pd)
        self.assertIn("个人微信", pd)

    def test_execute_passes_output_through(self):
        # 功能：output 必须原样进 side.schedule（后端据它定去向）；没给 output 时不硬塞（后端兜默认）。
        res = tools.tool_create_scheduled_task(
            {"name": "每日简报", "prompt": "汇总昨天要点", "after_minutes": 30, "output": "个人微信"}
        )
        self.assertIsInstance(res, dict)
        self.assertEqual(res["side"]["schedule"].get("output"), "个人微信", "output 必须原样透传给后端")
        res2 = tools.tool_create_scheduled_task({"name": "提醒吃药", "prompt": "提醒我吃药", "after_minutes": 5})
        self.assertNotIn("output", res2["side"]["schedule"], "没给 output 时不硬塞、留给后端兜默认（当前对话窗口）")


class TestScheduledTaskDedupe(unittest.TestCase):
    """★T142 登记查重：同一件事绝不登记两遍，且**回执当场说真话**（不再一律谎称"已登记"）。

    病根：回执文本由引擎产出、查重发生在后端**之后**——引擎不知道有没有重复，只会说"已登记"。
    正解＝后端把「已有任务简表」随 payload 下发（set_scheduled_tasks），引擎当场比对。
    """

    def tearDown(self):
        tools.set_scheduled_tasks(None)  # 全局态用完即清，绝不带进别的用例

    def test_duplicate_says_existing_and_emits_no_side(self):
        tools.set_scheduled_tasks([{"name": "每日早报", "schedule": "0 8 * * *", "output": "个人微信"}])
        res = tools.tool_create_scheduled_task(
            {"name": "每日早报", "prompt": "汇总昨天要点", "schedule": "0 8 * * *"}
        )
        self.assertIsInstance(res, str, "查重命中要直接回一句话，绝不产出 side.schedule 再登记一遍")
        self.assertIn("已有同样任务", res)
        self.assertIn("个人微信", res, "要把已有那条的去向念出来，用户才知道改哪条")
        self.assertNotIn("已登记定时任务", res, "绝不谎称已登记")

    def test_different_schedule_still_creates(self):
        tools.set_scheduled_tasks([{"name": "每日早报", "schedule": "0 8 * * *", "output": "个人微信"}])
        res = tools.tool_create_scheduled_task(
            {"name": "每日早报", "prompt": "汇总昨天要点", "schedule": "0 9 * * *"}
        )
        self.assertIsInstance(res, dict, "计划不同＝两件事，照常登记（能力绝不被查重误伤）")
        self.assertEqual(res["side"]["schedule"]["schedule"], "0 9 * * *")

    def test_similar_but_longer_prompt_still_creates(self):
        # 「写周报」与「写周报并抄送张总」是**两件事**：互含绝不当重复，否则用户再也建不出第二条（弱化能力）。
        tools.set_scheduled_tasks([{"name": "周报", "schedule": "0 8 * * 1", "prompt": "每天8点写周报"}])
        res = tools.tool_create_scheduled_task(
            {"name": "周报加抄送", "prompt": "每天8点写周报并抄送张总", "schedule": "0 8 * * 1"}
        )
        self.assertIsInstance(res, dict, "指令互含只是相近、不是同一件事，必须照常建得出来")

    def test_no_context_is_zero_regression(self):
        for bad in (None, "不是列表", 123, [{"name": "x"}, "杂质"]):
            tools.set_scheduled_tasks(bad)
            res = tools.tool_create_scheduled_task(
                {"name": "每周汇总", "prompt": "汇总上周进展", "schedule": "0 9 * * 1"}
            )
            self.assertIsInstance(res, dict, "没下发简表（或下发脏数据）→ 回执逐字回到从前")
            self.assertIn("已登记定时任务", res["text"])

    def test_normalize_matches_backend_ruler(self):
        # 与后端 jobs/store.ts normalizeJobText 同一把尺：去空白/转小写/剥引号标点。
        self.assertEqual(tools._norm_job_text("「每日 早报」"), tools._norm_job_text("每日早报"))
        self.assertNotEqual(
            tools._norm_job_text("每天8点写周报"), tools._norm_job_text("每天8点写周报并抄送张总")
        )
        tools.set_scheduled_tasks([{"name": "「每日 早报」", "schedule": "0 8 * * *"}])
        res = tools.tool_create_scheduled_task({"name": "每日早报", "prompt": "汇总要点", "schedule": "0 8 * * *"})
        self.assertIsInstance(res, str, "归一后同名＝同一件事")

    def test_oneshot_window(self):
        # 两条都是一次性：触发时刻要几乎同一刻才算同一件事（今晚 8 点 vs 明晚 8 点是两回事）。
        import time as _t

        now_ms = int(_t.time() * 1000)
        tools.set_scheduled_tasks([{"name": "提醒吃药", "schedule": "", "runAt": now_ms + 30 * 60_000}])
        same = tools.tool_create_scheduled_task({"name": "提醒吃药", "prompt": "提醒我吃药", "after_minutes": 30})
        self.assertIsInstance(same, str, "同名同一次性且触发时刻相差 ≤60 秒 → 判重")
        far = tools.tool_create_scheduled_task({"name": "提醒吃药", "prompt": "提醒我吃药", "after_minutes": 300})
        self.assertIsInstance(far, dict, "触发时刻差好几小时 → 两回事，照常登记")

    def test_desc_teaches_check_receipt_before_second_registration(self):
        desc = tools.TOOLS["create_scheduled_task"]["description"]
        self.assertIn("登记前先看回执里的已有任务", desc)
        self.assertIn("别再登记第二条", desc)

    def test_cli_chat_wires_scheduled_tasks(self):
        # 接线闸：防「只改工具、忘了在 cli_chat 接上后端下发」——那样回执永远说不出真话。
        import pathlib

        src = (pathlib.Path(tools.__file__).parent / "cli_chat.py").read_text(encoding="utf-8")
        self.assertIn('set_scheduled_tasks(req.get("scheduled_tasks"))', src)


if __name__ == "__main__":
    unittest.main()
