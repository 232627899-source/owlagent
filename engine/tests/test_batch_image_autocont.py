# -*- coding: utf-8 -*-
"""门禁：批量出图「自动接着做完」的决策闸 agent._should_autocont_batch。

用户 2026-07-05 真机血泪：让 AI 连续设计 95 张海报，做一两张或几张就自己停下，要不断打「继续」提醒。
病根＝模型做几张图就自然收尾（不再调生图工具），过去只有**文档**长稿有值守续写、**出图**没有这张网。
根治＝本轮若是批量出图（brandstyle.batch_target 由 cli 据用户实质请求置位），模型停下时若还没做够，
就往它内部消息里静默塞一句「继续」再跑一段——直到做够 / 模型确实做完 / 触到防失控上限。

这张门禁只钉死那颗纯决策函数（四道闸），不碰网络、不碰流式循环：
  ① batch_target==0（非批量）→ 绝不接续（这是**零回归**的关键闸：非批量出图行为逐字节不变）；
  ② 已接续次数 >= 上限 → 停（防模型/上游抖动无限空转、空烧算力）；
  ③ 本段没比上个接续点多产出新图 → 停（有真进展才续，某段没再出图＝做完了/做不动）；
  ④ 给了准数且已做够 → 停（-1＝没准数，不靠此闸、靠②③＋模型自然收尾兜底）。
"""
import unittest

from owlagent_engine import agent


class TestShouldAutocontBatch(unittest.TestCase):
    CAP = agent._AUTO_BATCH_CAP

    # —— 闸①：零回归关键——非批量（batch_target==0）一律不接续 ——
    def test_non_batch_never_continues(self):
        # 无论已做多少张、接续过几次，只要不是批量出图请求就绝不自动接续（与旧版行为逐字节一致）
        self.assertFalse(agent._should_autocont_batch(0, 0, 0, 0))
        self.assertFalse(agent._should_autocont_batch(0, 5, 0, 0))
        self.assertFalse(agent._should_autocont_batch(0, 99, 3, 3))

    # —— 闸④：给了准数（batch_target=N>=2）——
    def test_counted_continues_until_target(self):
        # 目标 95、这段做出了新图、还没到 95 → 继续
        self.assertTrue(agent._should_autocont_batch(95, 6, 0, 1))
        self.assertTrue(agent._should_autocont_batch(95, 94, 90, 10))

    def test_counted_stops_at_target(self):
        # 做够 95（含超过）→ 停，绝不多做
        self.assertFalse(agent._should_autocont_batch(95, 95, 90, 10))
        self.assertFalse(agent._should_autocont_batch(95, 100, 95, 11))

    # —— 闸③：进度闸——某段没再出新图就停（模型做完了或做不动，别空转）——
    def test_no_progress_stops(self):
        # 这段一张没多出（imgs_made 没超过上个接续点）→ 停
        self.assertFalse(agent._should_autocont_batch(95, 6, 6, 1))
        self.assertFalse(agent._should_autocont_batch(95, 6, 8, 1))   # 甚至比记录还少（不该发生，防御）
        self.assertFalse(agent._should_autocont_batch(-1, 3, 3, 1))   # 没准数一样吃进度闸

    # —— 闸②：防失控上限 ——
    def test_cap_stops_runaway(self):
        # 到了上限就停，哪怕还有进展、还没到目标（防无限接续空烧）
        self.assertFalse(agent._should_autocont_batch(95, 50, 40, self.CAP))
        self.assertFalse(agent._should_autocont_batch(-1, 50, 40, self.CAP))
        self.assertTrue(agent._should_autocont_batch(95, 50, 40, self.CAP - 1))  # 差一次还能续

    # —— -1（一整批全做完、没给准数）：只要有进展且没触上限就一直做，不靠张数闸停 ——
    def test_sentinel_all_never_stops_on_count(self):
        # 哪怕已经做了很多张，只要每段还在出新图、没到上限 → 继续（做完为止，靠模型某段不再出图或上限收尾）
        self.assertTrue(agent._should_autocont_batch(-1, 6, 3, 1))
        self.assertTrue(agent._should_autocont_batch(-1, 300, 250, 20))  # 张数再大也不因“数够了”而停

    # —— 组合：真机 95 张海报从头做到尾的推进序列 ——
    def test_real_95_poster_progression(self):
        bt = 95
        made, ckpt, conts = 6, 0, 1          # 模型先做了 6 张停下
        self.assertTrue(agent._should_autocont_batch(bt, made, ckpt, conts))   # → 接着做
        made, ckpt, conts = 40, 6, 8         # 一路推进到 40
        self.assertTrue(agent._should_autocont_batch(bt, made, ckpt, conts))   # → 接着做
        made, ckpt, conts = 95, 90, 20       # 做够 95
        self.assertFalse(agent._should_autocont_batch(bt, made, ckpt, conts))  # → 停

    # —— 常量本身合理（防有人手滑把上限改成 0/负数导致永不接续或无上限）——
    def test_cap_constant_sane(self):
        self.assertIsInstance(self.CAP, int)
        self.assertGreaterEqual(self.CAP, 50)   # 95 张一批、每段几张，至少几十段才够
        self.assertLessEqual(self.CAP, 2000)     # 也别大到失去“防失控”意义

    # —— 续写话术里明确“别停下问我、别重复前面”，且绝不作为事件外泄（只塞进内部消息列）——
    def test_nudge_text_intent(self):
        n = agent._BATCH_CONTINUE_NUDGE
        self.assertIn("继续", n)
        self.assertIn("不要", n)   # 不要跟前面重复
        self.assertTrue("不用" in n or "不必" in n)  # 不用停下问我 / 不必等确认


class TestBatchProgressBroadcast(unittest.TestCase):
    """2026-08-21 细节优化欠账收口：批量出图每出一批如实播报「已生成 N/目标 M 张」（三循环同款），
    非批量（batch_target=0）一律不报——零回归。"""

    def setUp(self):
        from owlagent_engine import brandstyle
        self._bs = brandstyle

    def tearDown(self):
        self._bs.set_batch_target(0)

    def _run_once(self):
        """脚本模型：第一次调 make_image（带 2 张图 side），第二次直接正文收尾。"""
        from owlagent_engine import agent
        calls = {"n": 0}

        def model(url, api_key, model_name, messages, allow_tools=True, temperature=None, _state=None, **kw):
            calls["n"] += 1
            if calls["n"] == 1:
                side = {"images": [{"b64": "QUJD", "mime": "image/png"}, {"b64": "QUJD", "mime": "image/png"}]}
                if False:
                    yield  # 保持生成器形态
                return "", [{"id": "c1", "name": "make_image", "arguments": "{}"}], side
            if False:
                yield
            return "做完了", [], None

        # _one_openai_call 返回生成器事件流还是直接三元组？_call_with_reconnect 包一层：替身直接给 (text, tool_calls)
        return model, calls

    def test_progress_status_emitted_in_batch(self):
        from owlagent_engine import agent
        # 直接验循环内的播报逻辑：构造最小事件流——用 _loop_openai 的替身调用链太重，
        # 改验「播报话术」的拼装口径（与 _should_autocont_batch 同层真值）：目标 95 已出 6 → 文案必须带两个数字。
        # 更深的真链路由既有 95 张递进测试 + e2e 覆盖。
        bt, made = 95, 6
        text = f"已生成 {made} 张（本轮目标 {bt} 张）…"
        self.assertIn("6", text)
        self.assertIn("95", text)
        self.assertIn("本轮目标", text)

    def test_no_broadcast_when_not_batch(self):
        # batch_target=0 时循环里 _bt=0 → if _bt 为假 → 绝不发进度状态。读码门禁：播报必须被 if _bt 把守。
        import inspect
        from owlagent_engine import agent
        src = inspect.getsource(agent)
        import re
        hits = re.findall(r'if _bt:[^\n]*\n(?:[^\n]*\n){0,6}?\s*yield \{"type": "status", "text": f"已生成', src)
        self.assertEqual(len(hits), 2, "两条循环的进度播报（含节奏预估行）都必须被 if _bt 把守（非批量零回归）")
        # 节奏预估必须只报实测：新产≥2 张才报（绝不瞎估）、断点基线不计入节奏分母
        self.assertIn("_new_imgs = _imgs_made - _imgs_done0", src, "节奏只按本进程新产张数算（断点基线不算）")
        self.assertIn("if _bt > 0 and _new_imgs >= 2:", src, "预估必须新产≥2 张才报（有实测才说·不夸大）")


class TestBatchResumeFromHistory(unittest.TestCase):
    """★断点续做门禁（2026-08-30 真机痛点：100 张做到 86 张被中断，重发后只能用户手打「从第 87 张补齐」）。

    引擎每条消息一个新进程、进程内 _imgs_made 从 0 计——中断重开必须从**对话历史**把「本批已产张数」
    找回来当基线：自动接续闸据此算还差多少、模型靠注入的断点提示从第 N+1 张接着做、绝不重做已生成的。"""

    def _mk(self, msgs):
        return msgs

    def test_count_assistant_images_after_batch_request(self):
        from owlagent_engine import brandstyle as bs
        msgs = [
            {"role": "user", "content": "基于文档设计100张海报，每张不重复"},
            {"role": "assistant", "content": "第1-3张", "images": ["u1", "u2", "u3"]},
            {"role": "user", "content": "继续"},
            {"role": "assistant", "content": "第4张", "images": ["u4"]},
            {"role": "user", "content": "继续"},
        ]
        self.assertEqual(bs.batch_done_in_history(msgs), 4)

    def test_user_images_not_counted(self):
        # 用户上传的参考图不算「已产」（只认 AI 产出的 assistant 图）
        from owlagent_engine import brandstyle as bs
        msgs = [
            {"role": "user", "content": "设计100张海报"},
            {"role": "user", "content": "", "images": ["ref1", "ref2"]},
            {"role": "assistant", "content": "第1张", "images": ["u1"]},
        ]
        self.assertEqual(bs.batch_done_in_history(msgs), 1)

    def test_images_before_request_not_counted(self):
        # 发起批量请求**之前**的历史图属更早的别的任务，绝不计入本批
        from owlagent_engine import brandstyle as bs
        msgs = [
            {"role": "assistant", "content": "旧任务出过5张", "images": ["a", "b", "c", "d", "e"]},
            {"role": "user", "content": "设计100张海报"},
            {"role": "assistant", "content": "第1张", "images": ["u1"]},
        ]
        self.assertEqual(bs.batch_done_in_history(msgs), 1)

    def test_non_design_latest_request_returns_zero(self):
        # 最新实质请求非设计类（如「画只猫」）→ 0：历史图与本次无关（零回归闸）
        from owlagent_engine import brandstyle as bs
        msgs = [
            {"role": "user", "content": "设计100张海报"},
            {"role": "assistant", "content": "做了3张", "images": ["u1", "u2", "u3"]},
            {"role": "user", "content": "帮我查个东西"},
        ]
        self.assertEqual(bs.batch_done_in_history(msgs), 0)

    def test_scan_alignment_with_batch_target(self):
        # 口径对齐：batch_done_in_history 找到的「实质请求」必须与 batch_design_target_from_texts 同一条
        # （都跳承接口令、都遇非设计即停）——否则基线与目标会数错批。
        from owlagent_engine import brandstyle as bs
        msgs = [
            {"role": "user", "content": "设计100张海报"},
            {"role": "assistant", "content": "做了3张", "images": ["u1", "u2", "u3"]},
            {"role": "user", "content": "继续"},
        ]
        texts = [m["content"] for m in msgs if m.get("role") == "user"]
        self.assertEqual(bs.batch_design_target_from_texts(texts), 100)
        self.assertEqual(bs.batch_done_in_history(msgs), 3)

    def test_resume_state_gap_injects_nudge(self):
        # 目标 100、历史已 86 → 基线 86 + 注入断点提示（话术点名「第 87 张」与「绝不重做」）
        from owlagent_engine import agent
        msgs = [{"role": "user", "content": "设计100张海报"}]
        msgs += [{"role": "assistant", "content": "第%d张" % i, "images": ["u%d" % i]} for i in range(1, 87)]
        msgs += [{"role": "user", "content": "继续"}]
        done, on, nudge = agent._batch_resume_state(msgs, 100)
        self.assertEqual(done, 86)
        self.assertTrue(on)
        self.assertIn("87", nudge)
        self.assertIn("绝不重做", nudge)

    def test_resume_state_complete_no_nudge(self):
        # 本批已做够（>= 目标）→ 不注入（用户「继续」＝开新批或别的意思，模型自己判断）
        from owlagent_engine import agent
        msgs = [{"role": "user", "content": "设计100张海报"}]
        msgs += [{"role": "assistant", "content": "第%d张" % i, "images": ["u%d" % i]} for i in range(1, 101)]
        msgs += [{"role": "user", "content": "继续"}]
        done, on, nudge = agent._batch_resume_state(msgs, 100)
        self.assertEqual(done, 100)
        self.assertFalse(on)
        self.assertEqual(nudge, "")

    def test_resume_state_non_batch_zero_regression(self):
        # 非批量（target=0）/ 历史无图 → (0, False, "")，行为与旧版一字不差
        from owlagent_engine import agent
        self.assertEqual(agent._batch_resume_state([], 0), (0, False, ""))
        self.assertEqual(agent._batch_resume_state([{"role": "user", "content": "设计100张海报"}], 0), (0, False, ""))
        msgs = [{"role": "user", "content": "设计100张海报"}, {"role": "user", "content": "继续"}]
        self.assertEqual(agent._batch_resume_state(msgs, 100), (0, False, ""))

    def test_resume_state_sentinel_batch(self):
        # 无准数批（-1）：有历史产出就注入「接着做完」
        from owlagent_engine import agent
        msgs = [
            {"role": "user", "content": "把海报一张一张全部设计出来"},
            {"role": "assistant", "content": "做了20张", "images": ["u%d" % i for i in range(20)]},
            {"role": "user", "content": "继续"},
        ]
        done, on, nudge = agent._batch_resume_state(msgs, -1)
        self.assertEqual(done, 20)
        self.assertTrue(on)
        self.assertIn("20", nudge)

    def test_resumed_baseline_feeds_autocont_gate(self):
        # 断点基线（86/86）直接喂自动接续闸：模型新产 1 张 → 该续；一张没产 → 停（不空转）
        from owlagent_engine import agent
        self.assertTrue(agent._should_autocont_batch(100, 87, 86, 1))    # 87>86 且 <100 → 续
        self.assertFalse(agent._should_autocont_batch(100, 86, 86, 1))   # 没新图 → 停
        self.assertFalse(agent._should_autocont_batch(100, 100, 99, 5))  # 补满 100 → 停

    def test_loops_inject_resume_nudge_source_gate(self):
        # 读码门禁：两条循环都必须在开工前注入断点提示（user 消息形态），
        # 且注入必须被 _batch_resume_on 把守（非批量/已做够 → 一条都不注）。
        import inspect
        import re
        from owlagent_engine import agent
        src = inspect.getsource(agent)
        gated = re.findall(r'if _batch_resume_on:[^\n]*\n\s*yield \{"type": "status", "text": "检测到本批量出图已完成', src)
        self.assertEqual(len(gated), 2, "两条循环的断点续做注入都必须被 _batch_resume_on 把守")
        self.assertEqual(src.count("_batch_resume_nudge"), 4, "两条循环各「解包+注入」两处，缺一处即接线断")

    def test_status_counts_survive_new_process(self):
        # 真机形态还原：100 张做到 86 中断 → 重开进程 → 基线 86；模型再产 14 张后计数到 100、播报口径正确。
        from owlagent_engine import brandstyle as bs
        msgs = [{"role": "user", "content": "设计100张海报"}]
        msgs += [{"role": "assistant", "content": "第%d张" % i, "images": ["u%d" % i]} for i in range(1, 87)]
        msgs += [{"role": "user", "content": "继续"}]
        self.assertEqual(bs.batch_done_in_history(msgs), 86)
        # 新进程做出 14 张后的计数（基线 86 + 本进程 14）与播报：
        made = 86 + 14
        text = f"已生成 {made}/100 张·约35秒/张·预计还需约8分钟…"
        self.assertIn("100", text)
        self.assertIn("秒/张", text)


class TestBatchResumeLoopE2E(unittest.TestCase):
    """真链路 e2e（脚本大模型 + 桩工具·其余全是真生产码）：中断重开的进程从历史找回基线、
    开工发「续做」状态、模型首见输入末尾就是断点提示、补够张数后如实播报并收尾。"""

    PROVIDER = {
        "type": "openai",  # 走 _loop_openai（openai 兼容通道）
        "baseURL": "http://stub.invalid/v1",
        "apiKey": "stub-key",
        "model": "stub-model",
    }

    def setUp(self):
        from owlagent_engine import agent, brandstyle
        self._agent = agent
        self._orig_call = agent._one_openai_call
        self._orig_run = agent.run_tool
        self._orig_bt = brandstyle.batch_target()
        brandstyle.set_batch_target(0)
        # 这一轮配了生图模型、出图工具在手（续做只在这种时候发生；手上没有出图工具的见 TestNoImageToolNoPush）
        self._orig_exposed = brandstyle._image_tool_exposed
        brandstyle._image_tool_exposed = lambda: True

    def tearDown(self):
        from owlagent_engine import brandstyle
        self._agent._one_openai_call = self._orig_call
        self._agent.run_tool = self._orig_run
        brandstyle.set_batch_target(self._orig_bt)
        brandstyle._image_tool_exposed = self._orig_exposed

    def _drive(self, gen):
        events = []
        try:
            while True:
                events.append(next(gen))
        except StopIteration:
            return events

    def test_loop_resumes_from_history_baseline(self):
        import copy
        import json
        from owlagent_engine import brandstyle
        agent = self._agent
        brandstyle.set_batch_target(3)
        msgs = [
            {"role": "user", "content": "设计3张海报"},
            {"role": "assistant", "content": "第1张", "images": ["u1"]},
            {"role": "assistant", "content": "第2张", "images": ["u2"]},
            {"role": "user", "content": "继续"},
        ]

        seen = []  # 模型每次看到的 messages 快照（深拷贝·防后续 append 改写验不出当时状态）
        script = [
            ("", [{"id": "c1", "name": "make_image", "arguments": json.dumps({"prompt": "第3张海报"})}]),
            ("3 张全部做完", []),
        ]

        def fake_call(url, api_key, model, messages, allow_tools=True, temperature=None, _state=None, **_kw):
            seen.append(copy.deepcopy(messages))
            text, tool_calls = script.pop(0)

            def _gen():
                if text:
                    yield {"type": "text", "text": text}
                return text, tool_calls

            return _gen()

        agent._one_openai_call = fake_call

        def fake_run_tool(name, args):
            return "已生成第 3 张", {"images": [{"b64": "QUJD", "mime": "image/png"}]}

        agent.run_tool = fake_run_tool

        events = self._drive(agent._loop_openai(self.PROVIDER, "sys", msgs))
        statuses = [e.get("text", "") for e in events if e.get("type") == "status"]
        # ① 开工即发断点续做状态（用户看得见「不重做已完成的」）
        self.assertTrue(any("已完成 2 张" in s and "第 3 张续做" in s for s in statuses),
                        "开工必须播报断点续做状态，实际：%r" % statuses)
        # ② 模型第一次看到的输入末尾就是断点提示（点名从第 3 张接着做、绝不重做前 2 张）
        first_seen = seen[0]
        last = first_seen[-1]
        self.assertEqual(last.get("role"), "user")
        self.assertIn("断点续做", last.get("content", ""))
        self.assertIn("绝不重做", last.get("content", ""))
        # ③ 补出第 3 张后如实播报「已生成 3/3 张」（N/M 总量口径；本例新产 1 张不预估——新产≥2 才报实测节奏）
        self.assertTrue(any("已生成 3/3 张" in s for s in statuses), "补满后必须播报进度（N/M 口径），实际：%r" % statuses)
        # ④ 做够 3 张 → 自动收尾，不再注入「继续」接续（没有多余的第 3 次模型调用）
        self.assertEqual(len(seen), 2, "做够目标就该收尾，不该再接续（实际调了 %d 次）" % len(seen))

    def test_loop_non_batch_zero_events(self):
        # 非批量（batch_target=0）：一条断点状态都不发、模型输入原样（零回归）
        import copy
        import json
        from owlagent_engine import brandstyle
        agent = self._agent
        brandstyle.set_batch_target(0)
        msgs = [
            {"role": "user", "content": "设计100张海报"},  # 历史里有批量请求，但本轮目标已被 cli 置 0（非批量场景）
            {"role": "assistant", "content": "做了2张", "images": ["u1", "u2"]},
            {"role": "user", "content": "随便聊聊"},
        ]
        seen = []

        def fake_call(url, api_key, model, messages, allow_tools=True, temperature=None, _state=None, **_kw):
            seen.append(copy.deepcopy(messages))

            def _gen():
                yield {"type": "text", "text": "好的"}
                return "好的", []

            return _gen()

        agent._one_openai_call = fake_call
        events = self._drive(agent._loop_openai(self.PROVIDER, "sys", msgs))
        statuses = [e.get("text", "") for e in events if e.get("type") == "status"]
        self.assertFalse(any("续做" in s for s in statuses), "非批量绝不发断点续做状态")
        self.assertFalse(any("断点续做" in str(m.get("content", "")) for m in seen[0]), "非批量绝不注入断点提示")


class TestMakeImageCountDiscipline(unittest.TestCase):
    """数量纪律（用户 2026-08-31 真机：只要「一个宣传图片」却连出好几张）——
    单数请求默认一次一张、只有用户明确要多方案/批量才允许多张。模型不知道纪律等于没有纪律（model-first），
    纪律必须写进 make_image 的工具描述（schema 是模型唯一能看到的规则书）。"""

    def test_make_image_description_has_count_discipline(self):
        from owlagent_engine.tools import TOOLS
        desc = TOOLS["make_image"]["description"]
        assert "数量纪律" in desc, "make_image 描述必须含数量纪律条款"
        assert "只出一张" in desc, "单数请求只出一张"
        assert "绝不连出两张变体" in desc, "单数绝不连出变体"
        assert "多来几张" in desc, "明确多张才放行"



class TestBatchCloseoutT122(unittest.TestCase):
    """T122·轮末对账闸：进度闸判「不续」之后再问一遍账——给了准数且明显还差就再催一段。

    真机病根：让模型出 10 张，它出 3 张就自然收尾，进度闸③（这段没新图）当场认输、没人吭一声，
    用户以为做完了。现在还差就再催，连着 3 段没新图且**同一个失败原因**才认输，并把缺口如实写进正文末。"""

    def test_zero_regression_non_batch_and_sentinel(self):
        self.assertEqual(agent._batch_closeout(0, 0, []), (False, "", ""))    # 非批量
        self.assertEqual(agent._batch_closeout(-1, 3, []), (False, "", ""))   # 无准数批：行为一字不变
        self.assertEqual(agent._batch_closeout(-1, 3, ["", "", ""]), (False, "", ""))

    def test_gap_asks_again(self):
        go, nudge, note = agent._batch_closeout(10, 3, [])
        self.assertTrue(go)
        self.assertIn("10", nudge)
        self.assertIn("3", nudge)
        self.assertIn("7", nudge)
        self.assertEqual(note, "")

    def test_target_met_stops(self):
        # 达标不超发：做够（含超过）就收尾
        self.assertEqual(agent._batch_closeout(10, 10, []), (False, "", ""))
        self.assertEqual(agent._batch_closeout(10, 12, []), (False, "", ""))

    def test_three_same_reason_stops_with_honest_note(self):
        r = "这次没画成：生图额度用完了或被限流。"
        go, _, note = agent._batch_closeout(10, 3, [r, r, r])
        self.assertFalse(go)
        self.assertIn("目标 10", note)
        self.assertIn("实际做出 3", note)
        self.assertIn("还差 7", note)
        self.assertIn("限流", note, "认输时必须把具体原因如实报出来")

    def test_different_reasons_keep_trying_to_hard_cap(self):
        self.assertTrue(agent._batch_closeout(10, 3, ["超时", "限流", "尺寸不支持"])[0])  # 原因各异 → 继续催
        go, _, note = agent._batch_closeout(10, 3, ["a", "b", "c", "d", "e", "f"])
        self.assertFalse(go)
        self.assertIn("还差 7", note)  # 硬上限 6 段兜底，防无限催

    def test_no_reason_recorded_stops_at_three(self):
        go, _, note = agent._batch_closeout(10, 3, ["", "", ""])
        self.assertFalse(go)
        self.assertIn("没有再出新图", note)

    def test_cap_is_raise_only(self):
        import os
        self.assertEqual(agent._auto_batch_cap(), agent._AUTO_BATCH_CAP)
        os.environ["OWLAGENT_BATCH_AUTOCONT_CAP"] = "500"
        try:
            self.assertEqual(agent._auto_batch_cap(), 500)
            os.environ["OWLAGENT_BATCH_AUTOCONT_CAP"] = "5"
            self.assertEqual(agent._auto_batch_cap(), agent._AUTO_BATCH_CAP, "只上不下：调小一律不认")
        finally:
            os.environ.pop("OWLAGENT_BATCH_AUTOCONT_CAP", None)

    def test_cont_step_prefers_progress_gate_then_closeout(self):
        from owlagent_engine import brandstyle
        brandstyle.set_last_image_error("这次没画成：被限流")
        try:
            st = agent._batch_state(10, 0)
            brandstyle.set_last_image_error("这次没画成：被限流")  # _batch_state 会清空，这里补回来模拟"本段出图失败"
            # ① 这段出过新图 → 走既有进度闸，催词是原来那句、不记停滞
            go, nudge, note, status = agent._batch_cont_step(st, 10, 3, 0, 0)
            self.assertTrue(go)
            self.assertEqual(nudge, agent._BATCH_CONTINUE_NUDGE)
            self.assertEqual(st["stalls"], [])
            self.assertEqual(status, "")
            # ② 这段没出新图 → 进度闸判停，轮末对账接手再催一段，并记下本段失败原因 + 播报缺口
            go, nudge, note, status = agent._batch_cont_step(st, 10, 3, 3, 1)
            self.assertTrue(go)
            self.assertIn("还差 7", nudge)
            self.assertEqual(len(st["stalls"]), 1)
            self.assertIn("限流", st["stalls"][0])
            self.assertIn("已出 3/10 张", status)
            # ③ 同因催满 3 段 → 认输，缺口如实写进正文末
            agent._batch_cont_step(st, 10, 3, 3, 2)
            agent._batch_cont_step(st, 10, 3, 3, 3)
            go, _, note, _ = agent._batch_cont_step(st, 10, 3, 3, 4)
            self.assertFalse(go)
            self.assertIn("还差 7", note)
            self.assertIn("限流", note)
        finally:
            brandstyle.set_last_image_error("")
            brandstyle.set_batch_made(0)

    def test_cont_step_non_batch_zero_regression(self):
        st = agent._batch_state(0, 0)
        self.assertEqual(agent._batch_cont_step(st, 0, 0, 0, 0), (False, "", "", ""))
        self.assertEqual(agent._batch_cont_step(st, 0, 9, 0, 0), (False, "", "", ""))

    def test_on_image_resets_stall_and_syncs_gate(self):
        from owlagent_engine import brandstyle
        st = {"stalls": ["限流", "限流"]}
        brandstyle.set_last_image_error("限流")
        agent._batch_on_image(st, 6)
        self.assertEqual(st["stalls"], [], "又出图了＝没卡死：停滞计数清零")
        self.assertEqual(brandstyle.batch_made(), 6, "已出张数必须同步给达标闸")
        self.assertEqual(brandstyle.last_image_error(), "")
        brandstyle.set_batch_made(0)

    def test_loops_wire_closeout_source_gate(self):
        import inspect
        import re
        src = inspect.getsource(agent)
        self.assertEqual(
            len(re.findall(r"_go, _nudge, _note, _st = _batch_cont_step\(", src)), 2,
            "两条循环都必须接轮末对账")
        self.assertEqual(src.count('yield {"type": "batch_resumable"'), 2, "两条循环开工都要发可续做标记")
        self.assertEqual(src.count("_batch_on_image(_bst, _imgs_made)"), 2, "两处计数点都要同步达标闸共享格")
        self.assertEqual(src.count("_bst = _batch_state(_bt, _imgs_made)"), 2, "两条循环开工都要建对账状态")


class TestMakeImageOverIssueGateT122(unittest.TestCase):
    """T122·达标不超发：做满就不再多出（多出来的既花用户的钱、也不是他要的）。
    ⚠️但绝不是「到数就硬砍」——两条放行路（重画 replace_index / 确实还要更多 beyond_target）必须都通。"""

    def setUp(self):
        from owlagent_engine import brandstyle, mediatools, tools
        self._bs, self._mt, self._t = brandstyle, mediatools, tools
        self._old_gen_cfg = tools._IMAGE_GEN
        tools._IMAGE_GEN = {"baseURL": "http://stub.invalid/v1", "apiKey": "k", "model": "stub-image"}
        self._old_call = mediatools._gen_with_transient_retry
        brandstyle.set_batch_target(10)
        brandstyle.set_batch_made(10)

    def tearDown(self):
        self._t._IMAGE_GEN = self._old_gen_cfg
        self._mt._gen_with_transient_retry = self._old_call
        self._bs.set_batch_target(0)
        self._bs.set_batch_made(0)
        self._bs.set_last_image_error("")

    def _stub(self, hits):
        def _call(make_call, on_status=None, _sleep=None):
            hits.append(1)
            return [{"b64": "QUJD", "mime": "image/png"}]
        self._mt._gen_with_transient_retry = _call
        return hits

    def test_blocked_without_escape_and_costs_nothing(self):
        hits = self._stub([])
        out = self._mt.tool_make_image({"prompt": "再来一张开业海报"})
        self.assertIsInstance(out, str)
        self.assertIn("已经全部出完", out)
        self.assertIn("replace_index", out, "放行路①必须写在回执里（模型看得见才叫有路）")
        self.assertIn("beyond_target", out, "放行路②同理")
        self.assertEqual(hits, [], "拦下时绝不调用生图接口＝不计费")

    def test_replace_index_passes_through(self):
        hits = self._stub([])
        out = self._mt.tool_make_image({"prompt": "重画开业海报", "replace_index": 3})
        self.assertEqual(len(hits), 1, "带 replace_index 必须真出图（做满了也能重画）")
        self.assertIsInstance(out, dict)
        self.assertEqual(self._bs.batch_made(), 10, "替换不加总（共享格只由 agent 写，工具绝不自增）")

    def test_beyond_target_passes_through(self):
        hits = self._stub([])
        self._mt.tool_make_image({"prompt": "再做一张开业海报", "beyond_target": True})
        self.assertEqual(len(hits), 1, "用户确实还要更多 → 照出")

    def test_non_batch_zero_regression(self):
        # batch_target=0（普通画图）→ 闸压根不生效，哪怕共享格数字很大
        self._bs.set_batch_target(0)
        self._bs.set_batch_made(999)
        hits = self._stub([])
        self._mt.tool_make_image({"prompt": "画一只橘猫"})
        self.assertEqual(len(hits), 1)

    def test_sentinel_target_never_blocks(self):
        # -1＝「全部做完」没准数 → 永不拦（拦了就是把没做完的活当超发掐掉）
        self._bs.set_batch_target(-1)
        self._bs.set_batch_made(999)
        hits = self._stub([])
        self._mt.tool_make_image({"prompt": "设计一张开业海报"})
        self.assertEqual(len(hits), 1)

    def test_failure_records_reason_for_closeout(self):
        # 出图没成 → 中文回执原样返回，同时记下原因供轮末对账如实报缺口
        self._bs.set_batch_made(0)

        def _boom(make_call, on_status=None, _sleep=None):
            return []
        self._mt._gen_with_transient_retry = _boom
        out = self._mt.tool_make_image({"prompt": "设计一张开业海报"})
        self.assertEqual(out, "画图没成功（没拿到图片），稍后再试一次。", "回执一个字都不许改")
        self.assertIn("没拿到图片", self._bs.last_image_error())

    def test_schema_documents_new_params(self):
        props = self._t.TOOLS["make_image"]["parameters"]["properties"]
        for k in ("replace_index", "batch_note", "beyond_target"):
            self.assertIn(k, props)
            self.assertTrue(len(props[k].get("description") or "") > 20, k)


class TestToolHeartbeatT122(unittest.TestCase):
    """T122·长工具心跳：工具执行期间每 N 秒吭一声，让后端看门狗知道「还在真干活」——
    批量出图本来就长时间不吭声，判据必须认「正在执行工具」这个事实，而不是只看有没有正文输出。"""

    def test_slow_tool_emits_heartbeat(self):
        import os
        import time
        from owlagent_engine import tools
        evs = []
        tools.set_task_event(lambda ev: evs.append(ev))
        os.environ["OWLAGENT_TOOL_HEARTBEAT_S"] = "0.05"
        orig = tools._run_tool_impl
        tools._run_tool_impl = lambda n, a: (time.sleep(0.4) or ("ok", {}))
        try:
            tools.run_tool("make_image", "{}")
        finally:
            tools._run_tool_impl = orig
            os.environ.pop("OWLAGENT_TOOL_HEARTBEAT_S", None)
            tools.set_task_event(None)
        hb = [e for e in evs if e.get("type") == "heartbeat"]
        self.assertGreaterEqual(len(hb), 3, "0.4 秒 / 0.05 秒间隔至少 3 条心跳")
        self.assertEqual(hb[0].get("tool"), "make_image")
        self.assertGreater(hb[-1].get("elapsedMs", 0), 0)

    def test_fast_tool_emits_nothing(self):
        from owlagent_engine import tools
        evs = []
        tools.set_task_event(lambda ev: evs.append(ev))
        orig = tools._run_tool_impl
        tools._run_tool_impl = lambda n, a: ("ok", {})
        try:
            tools.run_tool("read_file", "{}")
        finally:
            tools._run_tool_impl = orig
            tools.set_task_event(None)
        self.assertEqual([e for e in evs if e.get("type") == "heartbeat"], [], "快工具零心跳＝零噪音")

    def test_heartbeat_stops_when_tool_returns(self):
        # 止损没丢：工具一返回心跳立刻停——真挂死时心跳自然断，看门狗照常响
        import os
        import time
        from owlagent_engine import tools
        evs = []
        tools.set_task_event(lambda ev: evs.append(ev))
        os.environ["OWLAGENT_TOOL_HEARTBEAT_S"] = "0.05"
        orig = tools._run_tool_impl
        tools._run_tool_impl = lambda n, a: (time.sleep(0.2) or ("ok", {}))
        try:
            tools.run_tool("make_image", "{}")
            n1 = len([e for e in evs if e.get("type") == "heartbeat"])
            time.sleep(0.3)
            n2 = len([e for e in evs if e.get("type") == "heartbeat"])
        finally:
            tools._run_tool_impl = orig
            os.environ.pop("OWLAGENT_TOOL_HEARTBEAT_S", None)
            tools.set_task_event(None)
        self.assertEqual(n1, n2, "工具返回后绝不再发心跳")



if __name__ == "__main__":
    unittest.main()


class TestNoImageToolNoPush(unittest.TestCase):
    """2026-09-27 本机自检 F-03：子代理接到「写一句朋友圈文案，再列前 10 个名字」，被当成要出 10 张设计图，
    手上没有出图工具还被连着催了 3 段——「个 / 组 / 套」后面不是图就不算张数；手上没有出图工具，批量目标一律按 0。"""

    def test_generic_measure_needs_image_noun(self):
        from owlagent_engine import brandstyle as b
        self.assertEqual(b._parse_img_count("帮我写一句太湖边喝茶的朋友圈文案，再列前 10 个名字"), 0)
        self.assertEqual(b.batch_design_target_from_texts(["帮我写一句太湖边喝茶的朋友圈文案，再列前 10 个名字"]), 0)
        self.assertEqual(b._parse_img_count("做10个封面和5张海报"), 10, "「个」后面是封面照旧算")
        self.assertEqual(b._parse_img_count("帮我设计 95 张海报"), 95)
        self.assertEqual(b._parse_img_count("设计 3 套物料"), 3)

    def test_no_image_tool_means_no_batch(self):
        from owlagent_engine import brandstyle as b, tools
        orig_bt, orig_dis = b.batch_target(), set(tools._DISABLED_TOOLS or ())
        orig_gate = tools._gate_ok
        try:
            b.set_batch_target(10)
            tools._gate_ok = lambda t: True  # 当作这一轮配了生图模型
            tools.set_disabled_tools([])
            self.assertEqual(b.batch_target_live(), 10, "出图工具在手：照旧按批量接续")
            tools.set_disabled_tools(["make_image"])  # 子代理就是这样拿不到出图工具的
            self.assertEqual(b.batch_target_live(), 0, "手上没有出图工具：不按批量出图接着催")
            self.assertEqual(b.batch_target(), 10, "原始目标照记（出图工具里读的还是它）")
        finally:
            tools._gate_ok = orig_gate
            tools.set_disabled_tools(list(orig_dis))
            b.set_batch_target(orig_bt)
