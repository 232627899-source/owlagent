"""门禁：原地打转守卫（用户 2026-07-21 真机坑「抓取网页抓了两个小时还没好」——
模型把同一段计划原文重写几十遍，压缩上下文后「忘了已经试过」原地打转）。

  · _repeat_hit 纯逻辑：逐字相同且 ≥80 字才算重复（短句/正常叙述不误伤）；
  · 循环级真跑（桩掉 _one_openai_call 让它总吐同一段话）：第一遍记录、第二遍塞「别再打转」提醒、
    第三遍不给工具强制收尾（绝不空转到 1000 轮）；
  · 两条 loop（openai/anthropic）都接了同一守卫（源码闸）。
"""
import re
import unittest

from owlagent_engine import agent, digest


class TestHardDeadline(unittest.TestCase):
    def test_slow_drip_killed_by_deadline(self):
        # 慢滴漏挂死（睡 60 秒模拟·socket 级超时永不触发的那种）必须被墙钟硬超时杀掉
        import time as _t
        t0 = _t.time()
        try:
            digest._call_with_deadline(lambda: _t.sleep(60), deadline_s=1)
            raise AssertionError('必须抛 FatalModelTimeout')
        except digest.FatalModelTimeout as e:
            assert '重启进程' in str(e)
            assert e.process_restart_required
        assert _t.time() - t0 < 10, '硬超时必须及时返回（绝不干等）'

    def test_normal_call_passes_and_err_propagates(self):
        assert digest._call_with_deadline(lambda: 42, deadline_s=5) == 42

        def boom():
            raise ValueError('x')
        try:
            digest._call_with_deadline(boom, deadline_s=5)
            raise AssertionError('原异常必须原样带出')
        except ValueError:
            pass

    def test_complete_wrapped(self):
        import inspect
        src = inspect.getsource(digest._complete)
        assert '_call_with_deadline' in src, 'digest._complete 必须包墙钟硬超时（慢滴漏挂死必杀）'

    def test_vision_complete_wrapped(self):
        import inspect
        src = inspect.getsource(digest._vision_complete)
        assert '_call_with_deadline' in src, 'digest._vision_complete 必须包墙钟硬超时（识图慢滴漏挂死必杀·2026-07-22 自查补齐）'


class TestRepeatGuardPure(unittest.TestCase):
    def test_repeat_hit_basic(self):
        long_a = "我先逐页抓取两个网站，按「公司名称+入围栏目/文章标题+来源链接」去重汇总，最后生成 Excel 发您。" * 2
        assert agent._repeat_hit([long_a], long_a)
        assert not agent._repeat_hit([long_a], "短句")
        assert not agent._repeat_hit([long_a], long_a + "变化")
        assert not agent._repeat_hit([], long_a)
        # 空白差异（换行/空格不同）也算同一遍
        messy = long_a.replace("，", "，\n  ")
        assert agent._repeat_hit([long_a], messy)

    def test_short_text_never_hits(self):
        assert not agent._repeat_hit(["好的"], "好的")
        assert not agent._repeat_hit(["收到，马上开始"], "收到，马上开始")


class TestRepeatGuardLoop(unittest.TestCase):
    def test_openai_loop_nudges_then_force_finishes(self):
        same = "我先逐页抓取两个网站，按「公司名称+入围栏目/文章标题+来源链接」去重汇总，最后生成 Excel 发您。" * 2
        calls = {"n": 0, "allow_tools": []}

        def fake_call(url, api_key, model, messages, allow_tools=True, temperature=None, _state=None):
            calls["n"] += 1
            calls["allow_tools"].append(allow_tools)
            if False:
                yield None
            return same, [{"id": "t1", "name": "noop", "arguments": "{}"}]

        old_call, old_auto, old_rt = agent._one_openai_call, agent._maybe_autodeliver, agent.run_tool
        agent._one_openai_call = fake_call
        agent._maybe_autodeliver = lambda *a, **k: iter(())
        agent.run_tool = lambda n, a: ("", {})
        try:
            events = list(agent._loop_openai({"baseURL": "http://x/v1", "apiKey": "k", "model": "m"}, "sys", [{"role": "user", "content": "任务"}]))
        finally:
            agent._one_openai_call = old_call
            agent._maybe_autodeliver = old_auto
            agent.run_tool = old_rt
        statuses = [e.get("text", "") for e in events if e.get("type") == "status"]
        self.assertTrue(any("别再打转" in s or "原地重复" in s for s in statuses), f"第二遍必须塞「别再打转」提醒：{statuses}")
        self.assertTrue(any("换一种做法" in s for s in statuses), f"提醒后仍重复必须「换一种做法接着做完」（不直接掐死·用户「我要的是把任务做完」）：{statuses}")
        self.assertTrue(any("收尾" in s for s in statuses), f"换法后仍重复才兜底收尾：{statuses}")
        self.assertEqual(calls["n"], 5, "正好 5 次调用（记录→提醒→换法→再犯→不给工具兜底）·绝不空转到 1000 轮")
        self.assertIn(False, calls["allow_tools"], "兜底收尾那轮必须不给工具")
        # 换法那轮工具仍然开着（让它真的能换方法继续完成任务·不是直接掐死）
        self.assertEqual(calls["allow_tools"][2], True, "「换一种做法」那轮工具必须仍然开着（让它接着做完，而不是直接掐死）")

    def test_all_loops_wired(self):
        import inspect
        for fn in (agent._loop_openai, agent._loop_anthropic):
            src = inspect.getsource(fn)
            self.assertIn("_repeat_hit", src, f"{fn.__name__} 必须接原地打转守卫")
            self.assertIn("_REPEAT_NUDGE", src, f"{fn.__name__} 必须塞「别再打转」提醒")


if __name__ == "__main__":
    unittest.main()
