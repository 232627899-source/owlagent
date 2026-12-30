# -*- coding: utf-8 -*-
"""门禁：长工具任务「中途连接断了」也能就地重连、接着往下做，绝不整条报错中断（用户真机：
抖音 AI 博主调研这类重工具长任务「中途有两次中断」＝Bug C）。

病根：`_Recoverable`（读流被掐 / 连接开不了）只从**模型流式调用**里抛出。此刻本轮**已完成的每一轮
工具往返都还在 loop 的 messages 里**，丢的只是「当前这一次没跑完的调用」。旧逻辑却把它一路抛到
run_agent，非长稿任务（`_autoresume_draft` 返回 None）→ 直接 `{"type":"error"}` 收尾，用户只能从头再来。

修法（`_call_with_reconnect`）：只把**当前这一次调用**就地重连重跑（messages 一字不动、已查资料/已操作浏览器全保住），
三道闸缺一不重连——① 尚未吐过最终正文（否则重跑会重复正文）② 不是「这个模型被官方限流/满负荷」（重跑没用、该换模型）
③ 没超重连上限。抛回上层后 run_agent 行为与改动前逐字节一致（长稿→断点续写；否则如实收尾）。

全程离线：不碰真网络，用桩替 `_one_openai_call` / `run_tool`，其余 loop / run_agent 编排全是真生产码。
"""
import os
import shutil
import tempfile
import unittest

from owlagent_engine import agent


def _drive(gen):
    """把生成器跑干、收集 yield 出的事件，并取回它的 return 值（StopIteration.value）。"""
    events = []
    try:
        while True:
            events.append(next(gen))
    except StopIteration as si:
        return events, si.value


def _script_call(steps):
    """造一个 make_call(state) 回调，第 k 次被调用就按 steps[k] 演一段剧本（越界用最后一条）：
      ('drop', msg)         尚未吐正文就抛 _Recoverable（模拟读流中途断、answered 不置真 → 可就地重连）
      ('drop_answered', msg)先吐一段正文(置 answered=True)再抛（已在吐正文再断 → 不可重连）
      ('capacity', msg)     抛「模型满负荷」类 _Recoverable（该换模型、不可重连）
      ('ok', retval, evs)   正常：把 evs 逐条 yield，再 return retval
    返回 (make_call, calls)；calls['n'] 是被调次数。"""
    calls = {"n": 0}

    def make_call(state):
        k = calls["n"]
        calls["n"] += 1
        step = steps[k] if k < len(steps) else steps[-1]

        def gen():
            kind = step[0]
            if kind == "drop":
                raise agent._Recoverable(step[1])
            if kind == "capacity":
                raise agent._Recoverable(step[1])
            if kind == "drop_answered":
                state["answered"] = True
                yield {"type": "text", "text": "部分正文…"}
                raise agent._Recoverable(step[1])
            # ok
            for e in step[2]:
                yield e
            return step[1]

        return gen()

    return make_call, calls


class TestCallWithReconnect(unittest.TestCase):
    """`_call_with_reconnect` 的三道闸与就地重连。"""

    def test_happy_path_passthrough_no_nudge(self):
        # 没断线：原样透传事件、返回值，绝不多冒「重连」提示。
        make_call, calls = _script_call([("ok", ("答案", []), [{"type": "text", "text": "答案"}])])
        events, retval = _drive(agent._call_with_reconnect(make_call))
        self.assertEqual(retval, ("答案", []))
        self.assertEqual(calls["n"], 1)
        self.assertNotIn(agent._RECONNECT_NUDGE, [e.get("text") for e in events])

    def test_drop_before_answer_reconnects_then_succeeds(self):
        # 还没吐正文就断 → 就地重连、重跑成功；用户看到一条「重连」提示，最终拿到正常返回。
        make_call, calls = _script_call([
            ("drop", "读取模型响应时连接中断：Connection reset by peer"),
            ("ok", "整理完毕", [{"type": "text", "text": "整理完毕"}]),
        ])
        events, retval = _drive(agent._call_with_reconnect(make_call))
        self.assertEqual(retval, "整理完毕")
        self.assertEqual(calls["n"], 2, "断一次、重连一次成功，共两次调用")
        nudges = [e for e in events if e.get("type") == "status" and e.get("text") == agent._RECONNECT_NUDGE]
        self.assertEqual(len(nudges), 1, "断一次应恰好提示一次「重连」")

    def test_drop_after_answer_reraises_no_duplicate(self):
        # 已经在吐正文再断 → **绝不**重连（重跑会把已吐出的答案重复一遍），原样抛回上层。
        make_call, calls = _script_call([
            ("drop_answered", "读取模型响应时连接中断：中途断在正文里"),
            ("ok", ("不该到这", []), [{"type": "text", "text": "不该到这"}]),
        ])
        with self.assertRaises(agent._Recoverable):
            _drive(agent._call_with_reconnect(make_call))
        self.assertEqual(calls["n"], 1, "已吐正文再断绝不重跑，只应调用一次")

    def test_capacity_reraises_to_switch_model(self):
        # 「这个模型被官方限流/满负荷」→ 重跑同一个没用，抛回上层去换模型（用户血泪坑：别死守一个满负荷模型）。
        make_call, calls = _script_call([
            ("capacity", "Selected model is at capacity. Please try a different model."),
            ("ok", ("不该到这", []), [{"type": "text", "text": "x"}]),
        ])
        with self.assertRaises(agent._Recoverable):
            _drive(agent._call_with_reconnect(make_call))
        self.assertEqual(calls["n"], 1, "满负荷绝不就地重跑，交回退链换模型")

    def test_reconnect_cap_bounds_retries(self):
        # 一直断（非满负荷、没吐正文）→ 重连有上限，试满上限后如实抛回，绝不无限空转。
        # 有人值守档上限 4 次（_reconnect_cap()；无人值守档 8 次另测）。
        make_call, calls = _script_call([("drop", "读取模型响应时连接中断：网络一直不稳")])
        with self.assertRaises(agent._Recoverable):
            _drive(agent._call_with_reconnect(make_call))
        self.assertEqual(calls["n"], agent._reconnect_cap() + 1,
                         f"应重连 {agent._reconnect_cap()} 次后再抛（共调用 {agent._reconnect_cap() + 1} 次）")

    def test_unattended_cap_is_longer(self):
        # 无人值守档（定时任务/外部通道，set_unattended(True)）：重连上限 8 次＞有人 4 次——
        #   没人在旁边重发，一次抖动就判死＝任务失败（用户 2026-08-12「API 不稳定任务就失败」）。
        old = agent._UNATTENDED
        try:
            agent.set_unattended(True)
            self.assertEqual(agent._reconnect_cap(), 8)
            make_call, calls = _script_call([("drop", "读取模型响应时连接中断：网络一直不稳")])
            with self.assertRaises(agent._Recoverable):
                _drive(agent._call_with_reconnect(make_call))
            self.assertEqual(calls["n"], 9, "无人值守应重连 8 次后再抛（共调用 9 次）")
        finally:
            agent.set_unattended(old)

    def test_two_separate_drops_each_recover(self):
        # 用户那条「中途两次中断」：两次断发生在不同的模型调用上，各自就地重连、都救回来。
        make_call, calls = _script_call([
            ("drop", "断1"),
            ("ok", ("A", [{"type": "text", "text": "A"}]), [{"type": "text", "text": "A"}]),
        ])
        _events1, r1 = _drive(agent._call_with_reconnect(make_call))
        make_call2, calls2 = _script_call([
            ("drop", "断2"),
            ("ok", ("B", [{"type": "text", "text": "B"}]), [{"type": "text", "text": "B"}]),
        ])
        _events2, r2 = _drive(agent._call_with_reconnect(make_call2))
        self.assertEqual(r1[0], "A")
        self.assertEqual(r2[0], "B")


class TestLongToolTaskSurvivesMidStreamDrop(unittest.TestCase):
    """端到端（走真 run_agent → _loop_openai）：重工具长任务中途断线 → 已完成的工具往返不丢、任务照常收尾。"""

    def setUp(self):
        self._snap = {k: os.environ.get(k) for k in ("OWLAGENT_APP_DATA", "OWLAGENT_FS_ROOT")}
        self.tmp = tempfile.mkdtemp(prefix="owlagent_reconnect_")
        os.environ["OWLAGENT_APP_DATA"] = os.path.join(self.tmp, "appdata")
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        self._orig_call = agent._one_openai_call
        self._orig_tool = agent.run_tool
        self.tool_calls = []
        self.seen = []  # 每次模型调用时收到的 messages 快照（角色 + 是否带 tool_calls + tool 结果正文）
        self.state = {"n": 0}

        TOOL_OUT = "[web_search]命中：找到 3 个抖音 AI 博主线索。"
        self.TOOL_OUT = TOOL_OUT

        def fake_run_tool(name, args):
            self.tool_calls.append(name)
            return (TOOL_OUT, {})

        def fake_one_openai_call(url, api_key, model, messages, allow_tools=True, temperature=None, _state=None):
            self.state["n"] += 1
            n = self.state["n"]
            self.seen.append([
                {"role": m.get("role"),
                 "has_tool_calls": bool(m.get("tool_calls")),
                 "content": m.get("content")}
                for m in messages
            ])
            if n == 1:
                # 第一轮：调一次 web_search（无正文）
                return ("", [{"id": "c1", "name": "web_search", "arguments": '{"query":"抖音 AI 博主"}'}])
                yield  # 保持生成器语义，本轮由上面的 return 提前结束
            if n == 2:
                # 第二轮首次：只吐了思考就读流中断（还没吐正文）→ 应就地重连
                yield {"type": "text", "text": "<think>"}
                yield {"type": "text", "text": "综合搜索结果整理名单…"}
                yield {"type": "text", "text": "</think>"}
                raise agent._Recoverable("读取模型响应时连接中断：Connection reset by peer")
            # 第二轮重连重跑：正常给出最终答案（无工具）
            if _state is not None:
                _state["answered"] = True
            yield {"type": "text", "text": "已为你整理好抖音 AI 博主名单。"}
            return ("已为你整理好抖音 AI 博主名单。", [])

        agent._one_openai_call = fake_one_openai_call
        agent.run_tool = fake_run_tool

    def tearDown(self):
        agent._one_openai_call = self._orig_call
        agent.run_tool = self._orig_tool
        for k, v in self._snap.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_mid_tool_drop_preserves_work_and_finishes(self):
        provider = {"type": "openai", "baseURL": "http://stub.invalid", "apiKey": "k", "model": "deepseek-v4-pro"}
        events = list(agent.run_agent([provider], [{"role": "user", "content": "帮我调研一下抖音上的AI博主，整理个名单"}]))
        types = [e.get("type") for e in events]

        # ① 绝不整条报错中断（这正是 Bug C 的病症）；正常以 done 收尾。
        self.assertNotIn("error", types, f"中途断线不该把整条任务顶成错，实际事件={types}")
        self.assertEqual(events[-1].get("type"), "done", "应正常收尾")

        # ② web_search 恰好执行一次：既没因断线丢掉、也没在重连后重复执行。
        self.assertEqual(self.tool_calls, ["web_search"], f"工具应恰好执行一次，实际={self.tool_calls}")

        # ③ 用户看到一条「重连」提示（不是干等/以为卡死）。
        statuses = [e.get("text") for e in events if e.get("type") == "status"]
        self.assertIn(agent._RECONNECT_NUDGE, statuses, f"应提示一次自动重连，实际状态={statuses}")

        # ④ 最终答案真的产出。
        self.assertTrue(any(e.get("type") == "text" and "已为你整理好抖音 AI 博主名单" in (e.get("text") or "")
                            for e in events), "应产出最终答案正文")

        # ⑤ 关键·断点保住：重连重跑（第 3 次模型调用）拿到的 messages 里，**第一轮的工具往返还在**
        #    （assistant 带 tool_calls + 那条 web_search 结果），证明已完成的工具工作没被断线清掉。
        self.assertGreaterEqual(len(self.seen), 3, "应发生：轮1→轮2断→重连重跑，共 3 次模型调用")
        retry_msgs = self.seen[2]
        self.assertTrue(any(m["has_tool_calls"] for m in retry_msgs),
                        "重连后 messages 应保留第一轮 assistant 的 tool_calls")
        self.assertTrue(any(m["role"] == "tool" and self.TOOL_OUT in (m["content"] or "") for m in retry_msgs),
                        "重连后 messages 应保留第一轮 web_search 的工具结果（断点没丢）")




class TestParallelReadonlyPrerun(unittest.TestCase):
    """只读工具并发预执行（2026-08-14·办公提速）：模型一轮发多个只读查询（读三份资料/查两个网页）时并发跑，
    等待时间从「逐个累加」塌缩到「≈最慢一个」。
    铁律：①只读白名单全中且 ≥2 个才并发；②结果按原索引存（事件/消息回灌顺序零感知）；
    ③单工具异常不连累整轮；④含任何写/改/浏览器工具 → 不并发（串行原路）。"""

    def test_readonly_calls_run_concurrently(self):
        import time
        calls = [
            {"name": "web_search", "arguments": '{"q":"a"}'},
            {"name": "web_search", "arguments": '{"q":"b"}'},
            {"name": "web_search", "arguments": '{"q":"c"}'},
        ]
        orig = agent.run_tool
        def slow(name, args):
            time.sleep(0.2)
            return (f"{name}结果", {})
        agent.run_tool = slow
        try:
            t0 = time.time()
            results = agent._parallel_prerun_readonly(calls)
            elapsed = time.time() - t0
        finally:
            agent.run_tool = orig
        self.assertIsNotNone(results)
        self.assertEqual(len(results), 3, "三个只读调用都应有结果")
        self.assertLess(elapsed, 0.2 * 3 * 0.8, f"并发没提速：{elapsed:.2f}s ≈ 串行 0.6s")

    def test_results_keyed_by_original_index(self):
        calls = [
            {"name": "read_file", "arguments": '{"path":"甲"}'},
            {"name": "read_file", "arguments": '{"path":"乙"}'},
        ]
        orig = agent.run_tool
        agent.run_tool = lambda name, args: (f"OUT-{args}", {})
        try:
            results = agent._parallel_prerun_readonly(calls)
        finally:
            agent.run_tool = orig
        self.assertEqual(results[0][0], 'OUT-{"path":"甲"}', "索引 0 必须对应第一个调用（顺序零感知）")
        self.assertEqual(results[1][0], 'OUT-{"path":"乙"}', "索引 1 必须对应第二个调用")

    def test_mixed_with_write_tool_not_parallel(self):
        calls = [
            {"name": "web_search", "arguments": "{}"},
            {"name": "write_file", "arguments": "{}"},  # 写工具混入 → 整轮不并发
        ]
        self.assertIsNone(agent._parallel_prerun_readonly(calls), "含写工具必须返回 None（走原串行）")

    def test_single_call_not_parallel(self):
        self.assertIsNone(agent._parallel_prerun_readonly([{"name": "web_search", "arguments": "{}"}]),
                          "单个调用不并发（无收益）")

    def test_browser_not_in_readonly_whitelist(self):
        calls = [
            {"name": "web_search", "arguments": "{}"},
            {"name": "browser", "arguments": "{}"},  # 浏览器共享状态，绝不并发
        ]
        self.assertIsNone(agent._parallel_prerun_readonly(calls), "browser 共享浏览器状态，绝不并发")

    def test_one_failure_does_not_break_others(self):
        calls = [
            {"name": "web_search", "arguments": '{"q":"ok"}'},
            {"name": "web_search", "arguments": '{"q":"boom"}'},
        ]
        orig = agent.run_tool
        def flaky(name, args):
            if "boom" in args:
                raise RuntimeError("炸了")
            return ("正常结果", {})
        agent.run_tool = flaky
        try:
            results = agent._parallel_prerun_readonly(calls)
        finally:
            agent.run_tool = orig
        self.assertEqual(results[0][0], "正常结果", "正常工具不受影响")
        self.assertIn("炸了", results[1][0], "失败工具如实带回错误、不连累整轮")


class TestMidstreamBodyDropResumes(unittest.TestCase):
    """流中途断「从断点接着写」（用户 2026-08-15「任务又失败了」：正文写到一半读流被掐、半截全丢）。
    现在：已吐半截回灌成 assistant + 续写指令，模型从停下的地方接着写完——有界 ≤3 次，不重复已写内容。"""

    def setUp(self):
        self._snap = {k: os.environ.get(k) for k in ("OWLAGENT_APP_DATA", "OWLAGENT_FS_ROOT")}
        self.tmp = tempfile.mkdtemp(prefix="owlagent_midstream_")
        os.environ["OWLAGENT_APP_DATA"] = os.path.join(self.tmp, "appdata")
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        self._orig_call = agent._one_openai_call
        self.seen = []
        self.state = {"n": 0}

    def tearDown(self):
        agent._one_openai_call = self._orig_call
        for k, v in self._snap.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _install(self, script):
        """script(n, _state) -> 生成器行为：按调用序号决定吐什么/何时断。"""

        def fake_one_openai_call(url, api_key, model, messages, allow_tools=True, temperature=None, _state=None):
            self.state["n"] += 1
            n = self.state["n"]
            self.seen.append([
                {"role": m.get("role"), "content": m.get("content")}
                for m in messages
            ])
            return (yield from script(n, _state))

        agent._one_openai_call = fake_one_openai_call

    def test_body_drop_resumes_from_breakpoint(self):
        """正文写到一半被掐 → 半截回灌 + 续写指令 → 模型接着写完（不报错、不重复开头）。"""

        def script(n, _state):
            if n == 1:
                if _state is not None:
                    _state["answered"] = True
                    _state["partial"] = "第一部分：销售问题的诊断已写到这里"
                yield {"type": "text", "text": "第一部分：销售问题的诊断已写到这里"}
                raise agent._Recoverable("读取模型响应时连接中断：The read operation timed out")
            # 续写调用：从断点接着写完
            if _state is not None:
                _state["answered"] = True
            yield {"type": "text", "text": "，第二部分：改进建议与行动指南接着写完。"}
            return ("，第二部分：改进建议与行动指南接着写完。", [])

        self._install(script)
        provider = {"type": "openai", "baseURL": "http://stub.invalid", "apiKey": "k", "model": "m"}
        events = list(agent.run_agent([provider], [{"role": "user", "content": "站在销售角度分析并给行动指南"}]))
        types = [e.get("type") for e in events]
        self.assertNotIn("error", types, f"正文半截断线不该报错，应续写完成，实际={types}")
        self.assertEqual(events[-1].get("type"), "done")
        joined = "".join(e.get("text") or "" for e in events if e.get("type") == "text")
        self.assertIn("诊断已写到这里", joined, "前半截必须保留（不丢已写内容）")
        self.assertIn("接着写完", joined, "后半截必须续上")
        statuses = [e.get("text") for e in events if e.get("type") == "status"]
        self.assertTrue(any("从断点接着写" in s for s in statuses), f"应提示自动续写，实际={statuses}")
        # 续写那次调用拿到的 messages：含半截 assistant + 续写指令（证明从断点接着来，不是从头重发）
        msgs2 = self.seen[1]
        self.assertTrue(any(m["role"] == "assistant" and "诊断已写到这里" in (m["content"] or "") for m in msgs2),
                        "续写调用应带上半截正文（断点上下文）")
        self.assertTrue(any(m["role"] == "user" and "接着写完" in (m["content"] or "") for m in msgs2),
                        "续写调用应带续写指令")

    def test_resume_cap_bounds_then_honest_error(self):
        """持续断线 → 续满上限（3 次）后如实报错（不无限空烧）；报错带瞬时标记。"""

        def script(n, _state):
            if _state is not None:
                _state["answered"] = True
                _state["partial"] = "写到一半又断了（第 %d 次）" % n
            yield {"type": "text", "text": "写到一半又断了（第 %d 次）" % n}
            raise agent._Recoverable("读取模型响应时连接中断：The read operation timed out")

        self._install(script)
        provider = {"type": "openai", "baseURL": "http://stub.invalid", "apiKey": "k", "model": "m"}
        events = list(agent.run_agent([provider], [{"role": "user", "content": "写一份长报告"}]))
        errs = [e for e in events if e.get("type") == "error"]
        self.assertEqual(len(errs), 1, "续满上限后应如实报一次错（不无限续）")
        self.assertEqual(self.state["n"], 1 + agent._MIDSTREAM_RESUME_CAP, f"应恰好续写 {agent._MIDSTREAM_RESUME_CAP} 次后停")
        self.assertTrue(errs[0].get("transient"), "网络中断类报错应带瞬时标记（可整轮重跑）")

    def test_no_body_no_resume(self):
        """没吐过正文就断（纯工具阶段）→ 不走续写（老行为：上抛换下一个服务商/报错）。"""

        def script(n, _state):
            raise agent._Recoverable("读取模型响应时连接中断：Connection reset")

        self._install(script)
        provider = {"type": "openai", "baseURL": "http://stub.invalid", "apiKey": "k", "model": "m"}
        events = list(agent.run_agent([provider], [{"role": "user", "content": "查点资料"}]))
        errs = [e for e in events if e.get("type") == "error"]
        self.assertEqual(len(errs), 1, "没正文可续 → 照旧报错")
        # _call_with_reconnect 未吐正文会先就地重连（有人 4 次）再上抛——调用次数应大于 1 而非走续写
        self.assertGreater(self.state["n"], 1)


class TestMidstreamResumeAllChannels(unittest.TestCase):
    """流中途断「从断点接着写」两条通道都要接好（openai 兼容已在上一类钉死；这里钉 Claude
    （anthropic）的接线——谁改了那条通道的续写分支，这里当场红）。"""

    def setUp(self):
        self._snap = {k: os.environ.get(k) for k in ("OWLAGENT_APP_DATA", "OWLAGENT_FS_ROOT")}
        self.tmp = tempfile.mkdtemp(prefix="owlagent_midstream_ch_")
        os.environ["OWLAGENT_APP_DATA"] = os.path.join(self.tmp, "appdata")
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        self._saved = agent._one_anthropic_call

    def tearDown(self):
        agent._one_anthropic_call = self._saved
        for k, v in self._snap.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_anthropic_channel_resumes(self):
        """Claude（anthropic）通道：同款接线。"""
        calls = {"n": 0}

        def fake_one_anthropic_call(url, access_token, model, system_blocks, messages,
                                    allow_tools=True, effort=None, _state=None):
            calls["n"] += 1
            if calls["n"] == 1:
                if _state is not None:
                    _state["answered"] = True
                    _state["partial"] = "claude 通道正文写了一半"
                yield {"type": "text", "text": "claude 通道正文写了一半"}
                raise agent._Recoverable("读取模型响应时连接中断：The read operation timed out")
            flat = " ".join(str(m.get("content")) for m in messages)
            assert "claude 通道正文写了一半" in flat, "续写调用必须带半截正文"
            assert "接着写完" in flat, "续写调用必须带续写指令"
            if _state is not None:
                _state["answered"] = True
            yield {"type": "text", "text": "，续写完成。"}
            return ("，续写完成。", [], [])

        agent._one_anthropic_call = fake_one_anthropic_call
        provider = {"type": "anthropic", "baseURL": "http://stub.invalid", "apiKey": "k", "model": "claude-x"}
        events = list(agent.run_agent([provider], [{"role": "user", "content": "写一份方案"}]))
        types = [e.get("type") for e in events]
        self.assertNotIn("error", types, f"anthropic 通道半截断应续写完成，实际={types}")
        joined = "".join(e.get("text") or "" for e in events if e.get("type") == "text")
        self.assertIn("写了一半", joined)
        self.assertIn("续写完成", joined)
        self.assertEqual(calls["n"], 2)


if __name__ == "__main__":
    unittest.main()
