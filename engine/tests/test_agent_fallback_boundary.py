# -*- coding: utf-8 -*-
"""门禁（T111·2026-09-05）：回退链**全覆盖** + 工具回合边界换家 + 405/529/408 归类与人话。

要根治的病根（用户真机反复撞见的两类「一错就整轮白干」）：
  ① run_agent 的 `emitted` 只表示「产出过任何事件」——tool / tool_result / status 都算。
     于是「第 3 个工具回合刚做完、正文一个字还没吐就 401」被当成「已吐正文不能换人」，
     3 轮已经查到的资料、已经写好的文件**整轮报废**，用户还得从头再问一遍。
  ② 「其余 HTTP 错误」（405 / 404 / 试满的 5xx）与「未知异常」一律当**终止错**：
     回退链里还排着好几个能用的模型，一条 405 就把整轮顶死。

修复后铁律（本门禁钉死）：
  · 只要「正文一个字都没吐」或「正停在工具回合边界」，链里还有备用就**换下一家接着做**；
  · 换家时把「本轮已完成的工作记录」交棒过去——已成功的工具**一个都不重跑**、已说过的话不重复说；
  · 正文流**中途**断（已经在吐字）行为一字不变：绝不换人重发（会重复正文）；
  · 链尾（没备用）时的话术一字不变，诊断照旧可见；
  · 交棒包再长也**绝不丢步骤**（明细可折叠，步骤名清单永远全列）。

全程离线：monkeypatch 掉 run_agent 唯一的「跑一个 provider」出口 `_run_one`，
其余 run_agent 回退编排、agentturn 边界判定全是真生产码。
"""
import io
import os
import unittest
import urllib.error
from collections import Counter

from owlagent_engine import agent, agentturn


def _http(code, body, url="https://api.example.invalid/v1/chat/completions"):
    """造一个真 urllib.error.HTTPError（run_agent 会对它 .read()/.code，与真线上一致）。"""
    return urllib.error.HTTPError(url, code, "Err", {}, io.BytesIO(body.encode("utf-8")))


# 本轮**真正执行过**的工具名流水（换家不重跑的核数依据）
EXEC: list = []
# 每个 provider 收到的消息列快照（验证交棒包有没有真的追加进去）
SEEN: list = []

_TOOLS = [
    ("web_search", '{"query":"无锡水产饲料经销商"}', "命中 18 条，已抓到 12 家联系方式"),
    ("write_file", '{"path":"C:/tmp/线索.md","mode":"append"}', "已写入 4321 字"),
    ("make_document", '{"title":"无锡线索汇总"}', "已生成 Word 文档"),
]

_ANSWER = "已生成《无锡水产饲料经销商线索》并保存到桌面。"


def _play_tools(n=3):
    """演 n 轮工具往返：与两条真循环同款次序（tool → tool_result → 记工作记录），末了置回合边界。"""
    for name, args, out in _TOOLS[:n]:
        EXEC.append(name)
        yield {"type": "tool", "name": name, "args": args}
        yield {"type": "tool_result", "name": name, "summary": out}
        agentturn.note_tool_turn(name, args, out)
    agentturn.mark_boundary()


def _has_worklog(user_messages):
    for m in user_messages:
        c = m.get("content") if isinstance(m, dict) else None
        if isinstance(c, str) and "【本轮已完成的工作记录】" in c:
            return c
    return ""


def _fake_run_one(provider, system_text, user_messages, system_parts=None):
    """按 provider['_test'] 演一段真实形状的回合。函数体里有 yield → 它是生成器，
    raise 分支在第一次 next() 时抛出，正好落进 run_agent 对应的 except。"""
    SEEN.append(list(user_messages))
    b = provider.get("_test")
    if b == "http405":
        raise _http(405, '{"error":{"message":"Method Not Allowed"}}')
    if b == "http500":
        raise _http(500, '{"error":{"message":"Internal server error"}}')
    if b == "boom":
        raise RuntimeError("KeyError: 'choices'")
    if b == "tools_then_401":
        yield from _play_tools()
        raise _http(401, '{"error":{"type":"authentication_error","message":"Invalid credentials"}}')
    if b == "tools_then_region403":
        yield from _play_tools()
        raise _http(403, '{"error":{"code":"unsupported_country_region_territory",'
                         '"message":"Country, region, or territory not supported"}}')
    if b == "text_then_tools_then_429":
        # 先吐一段正文（用户已经看见了）→ 再做两轮工具 → 工具刚回灌完就撞额度
        yield {"type": "text", "text": "先给你查一下无锡的水产饲料经销商…"}
        agentturn.mark_answer_started()
        agentturn.note_assistant_text("先给你查一下无锡的水产饲料经销商…")
        yield from _play_tools(2)
        raise _http(429, '{"error":{"message":"Rate limit reached"}}')
    if b in ("tools_then_billing", "tools_then_text_then_billing"):
        yield from _play_tools()
        if b == "tools_then_text_then_billing":
            yield {"type": "text", "text": _ANSWER}
            agentturn.mark_answer_started()
        raise _http(429, r'{"error":{"message":"\u4f59\u989d\u4e0d\u8db3"}}')
    if b == "tools_then_text_then_401":
        # 正文流**中途**断：工具做完、正文已经开始吐了才 401——绝不许换人（会重复正文）
        yield from _play_tools()
        yield {"type": "text", "text": _ANSWER}
        agentturn.mark_answer_started()
        raise _http(401, '{"error":{"type":"authentication_error","message":"Invalid credentials"}}')
    if b == "resume":
        # 备用模型：看到交棒包就**不重跑**已成功的工具，直接接着收尾；没看到就老老实实全部重跑一遍
        # （那正是本卡要根治的浪费——用它来核「工具到底重没重跑」）。
        if not _has_worklog(user_messages):
            yield from _play_tools()
        yield {"type": "text", "text": _ANSWER}
        return
    yield {"type": "text", "text": _ANSWER}


def _P(ptype, model, test, **extra):
    p = {"type": ptype, "baseURL": "http://stub.invalid", "apiKey": "k", "model": model, "_test": test}
    p.update(extra)
    return p


class TestAgentFallbackBoundary(unittest.TestCase):
    def setUp(self):
        self._snap = {k: os.environ.get(k) for k in ("OWLAGENT_APP_DATA", "OWLAGENT_FS_ROOT")}
        import tempfile
        self.tmp = tempfile.mkdtemp(prefix="owlagent_fbbnd_")
        os.environ["OWLAGENT_APP_DATA"] = os.path.join(self.tmp, "appdata")
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        self._orig = agent._run_one
        agent._run_one = _fake_run_one
        del EXEC[:]
        del SEEN[:]
        agentturn.reset()

    def tearDown(self):
        agent._run_one = self._orig
        for k, v in self._snap.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run(self, providers):
        return list(agent.run_agent(providers, [{"role": "user", "content": "帮我查无锡的水产饲料经销商并整理成文档"}]))

    @staticmethod
    def _statuses(events):
        return [e.get("text", "") for e in events if e.get("type") == "status"]

    # ① 首事件前 405（接口地址/方法不对）：链里还有备用 → 说清真因换下一家，由备用把活干完。
    def test_405_before_first_event_switches_and_backup_finishes(self):
        events = self._run([_P("openai", "gpt-5.5", "http405"), _P("openai", "deepseek-v4-pro", "resume")])
        types = [e.get("type") for e in events]
        self.assertNotIn("error", types, "链里有可用模型，一条 405 绝不该把整轮顶死")
        self.assertEqual(events[-1].get("type"), "done")
        ss = self._statuses(events)
        self.assertTrue(any("接口地址或方法不对" in s and "已临时换用" in s for s in ss),
                        f"切换 status 必须带上真因（诊断不许被换家吞掉），实际={ss}")

    # ② 首事件前 5xx 试满（_open_with_retry 试满才抛到这儿）：同样换家。
    def test_500_exhausted_before_first_event_switches(self):
        events = self._run([_P("openai", "gpt-5.5", "http500"), _P("openai", "deepseek-v4-pro", "resume")])
        self.assertNotIn("error", [e.get("type") for e in events])
        self.assertEqual(events[-1].get("type"), "done")
        self.assertTrue(any("已临时换用" in s for s in self._statuses(events)))

    # ③ 首事件前未知异常：也换家（过去一条裸异常就把整轮顶死）。
    def test_unknown_exception_before_first_event_switches(self):
        events = self._run([_P("openai", "gpt-5.5", "boom"), _P("openai", "deepseek-v4-pro", "resume")])
        self.assertNotIn("error", [e.get("type") for e in events])
        self.assertEqual(events[-1].get("type"), "done")
        self.assertTrue(any("出了个意外" in s and "已临时换用" in s for s in self._statuses(events)))

    # ④ 命门：A 在第 3 个工具回合后 401 → B 接管完成，工具**一个都不重跑**、正文不重复。
    def test_tool_boundary_401_hands_off_without_rerunning_tools(self):
        events = self._run([_P("anthropic", "claude-opus-4-8", "tools_then_401"),
                            _P("openai", "deepseek-v4-pro", "resume")])
        types = [e.get("type") for e in events]
        self.assertNotIn("error", types, "工具回合边界上换家，绝不该把 3 轮已完成的活整轮报废")
        self.assertEqual(events[-1].get("type"), "done")
        self.assertEqual(Counter(EXEC).most_common(1)[0][1], 1, f"已成功的工具一个都不许重跑，实际={EXEC}")
        self.assertEqual(len(EXEC), 3)
        log = _has_worklog(SEEN[-1])
        self.assertTrue(log, "备用模型必须收到「本轮已完成的工作记录」")
        for name, _a, _o in _TOOLS:
            self.assertIn(name, log, f"交棒包里必须列出已完成的 {name}")
        self.assertEqual(sum(1 for e in events if e.get("type") == "text" and _ANSWER in (e.get("text") or "")), 1,
                         "正文只许出现一次（换家绝不重复已给用户看过的话）")

    # ⑤ 已吐过正文、但工具刚回灌完就 429：照样交棒（工作记录 + 已说过的话都带给下一家）。
    def test_emitted_then_429_carries_work_log(self):
        events = self._run([_P("openai", "glm-5", "text_then_tools_then_429"),
                            _P("openai", "deepseek-v4-pro", "resume")])
        self.assertNotIn("error", [e.get("type") for e in events])
        log = _has_worklog(SEEN[-1])
        self.assertTrue(log, "备用模型必须收到工作记录")
        self.assertIn("【已经展示给用户看过的话】", log, "已给用户看过的正文要一并交棒，免得下一家重复说")
        self.assertIn("先给你查一下无锡的水产饲料经销商", log)
        self.assertEqual(Counter(EXEC).most_common(1)[0][1], 1, f"已成功的工具一个都不许重跑，实际={EXEC}")
        self.assertTrue(any("限流" in s and "已临时换用" in s for s in self._statuses(events)))
        self.assertFalse(any("额度用尽" in s for s in self._statuses(events)))

    # ⑥ 地区受限也走同一条边界换家（过去 emitted 就直接报错、后面的国产模型一个都不试）。
    def test_region_block_at_tool_boundary_switches(self):
        events = self._run([_P("openai", "gpt-5.5", "tools_then_region403"),
                            _P("openai", "deepseek-v4-pro", "resume")])
        self.assertNotIn("error", [e.get("type") for e in events])
        self.assertEqual(Counter(EXEC).most_common(1)[0][1], 1)
        self.assertTrue(any("地域访问受限" in s for s in self._statuses(events)))

    # ⑦ 正文流**中途** 401：行为一字不变——绝不换人（会重复正文），如实报、且备用一次都不调。
    def test_billing_after_tools_carries_log_and_does_not_restart_partial_text(self):
        events = self._run([_P("openai", "glm-5", "tools_then_billing"), _P("openai", "alternate", "resume")])
        self.assertTrue(_has_worklog(SEEN[-1]))
        self.assertEqual(len(EXEC), 3)
        self.assertEqual(events[-1]["type"], "done")
        previous = len(SEEN)
        events = self._run([_P("openai", "glm-5", "tools_then_text_then_billing"), _P("openai", "alternate", "resume")])
        self.assertEqual(events[-1]["type"], "error")
        self.assertFalse(events[-1]["transient"])
        self.assertIn("余额", events[-1]["error"])
        self.assertEqual(len(SEEN), previous + 1)

    def test_midstream_401_behaviour_unchanged(self):
        events = self._run([_P("anthropic", "claude-opus-4-8", "tools_then_text_then_401"),
                            _P("openai", "deepseek-v4-pro", "resume")])
        self.assertEqual(events[-1].get("type"), "error", "已在吐正文时断，只能如实收尾")
        self.assertIn("Claude·claude-opus-4-8", events[-1].get("error", ""))
        self.assertEqual(len(SEEN), 1, "备用模型一次都不该被调用（换了就会重复正文）")

    # ⑧ 链尾（就它一个）405：话术一字不变，如实报、诊断可见。
    def test_no_backup_text_unchanged_405(self):
        events = self._run([_P("openai", "gpt-5.5", "http405")])
        self.assertEqual(events[-1].get("type"), "error")
        self.assertIn("HTTP 405", events[-1].get("error", ""))
        self.assertIn("接口地址或方法不对", events[-1].get("error", ""))
        self.assertFalse(any("已临时换用" in s for s in self._statuses(events)))

    # ⑨ 链尾（就它一个）工具回合后 401：沿用既有纪律——点名通道、纯中文、不带 401/密钥字样。
    def test_no_backup_text_unchanged_401(self):
        events = self._run([_P("anthropic", "claude-opus-4-8", "tools_then_401")])
        self.assertEqual(events[-1].get("type"), "error")
        err = events[-1].get("error", "")
        self.assertIn("Claude·claude-opus-4-8", err)
        self.assertIn("失效", err)
        self.assertNotIn("HTTP 401", err)
        self.assertNotIn("密钥", err)

    # ⑩ 405 归类与人话：三条新码都在，且 402 那句刻意避开前端 friendlyError 的触发词。
    def test_http_brief_new_codes(self):
        self.assertIn("接口地址或方法不对", agent._HTTP_BRIEF[405])
        self.assertIn("余额", agent._HTTP_BRIEF[402])
        for trig in ("额度", "限流", "欠费"):
            self.assertNotIn(trig, agent._HTTP_BRIEF[402],
                             "402 话术含前端 friendlyError 触发词会被劫持成「过一会儿再试」，正好把「不会自己好」说反")
        self.assertIn("请求冲突", agent._HTTP_BRIEF[409])
        self.assertEqual(agent._friendly_http_msg, agentturn._friendly_http_msg, "第六族必须在 agent 命名空间原样再导出")


class TestWorkLogNeverDropsAStep(unittest.TestCase):
    """铁律 0 专项：交棒包再长也**绝不丢步骤**——明细可折叠，步骤名清单永远全列。"""

    def setUp(self):
        agentturn.reset()

    def tearDown(self):
        agentturn.reset()

    def test_work_log_never_drops_a_step(self):
        n = 200
        for i in range(n):
            agentturn.note_tool_turn("tool_%03d" % i, {"i": i}, "x" * 1000)
        agentturn.mark_boundary()
        txt = agentturn.work_log_text()
        self.assertLess(len(txt), 12000, "超预算时必须折叠明细，不能把十几万字甩给下一家")
        self.assertIn("此处只省略明细", txt, "省略要说清是「只省明细」，不是丢了步骤")
        for i in range(n):
            self.assertIn("%d.tool_%03d" % (i + 1, i), txt, "全步骤名清单里一步都不许少")

    def test_no_log_no_switch(self):
        """没有已完成的活就不算「可交棒的边界」（避免白换一家却什么都没带过去）。"""
        agentturn.mark_boundary()
        self.assertTrue(agentturn.at_boundary())
        self.assertFalse(agentturn.can_switch())
        agentturn.note_tool_turn("web_search", "{}", "ok")
        self.assertTrue(agentturn.can_switch())
        agentturn.mark_answer_started()
        self.assertFalse(agentturn.can_switch(), "正文一开始吐，边界就必须解除（换家会重复正文）")


if __name__ == "__main__":
    unittest.main()
