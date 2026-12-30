# -*- coding: utf-8 -*-
"""门禁（T126·2026-09-05）：回合到顶「自动再起一轮」——带已完成清单接着做，绝不半途交差。

病根（用户真机）：一个回合的步数（MAX_ITERS）用完时，两条协议循环一律「最后一轮不给工具」逼模型收尾——
抓 177 个视频、整站扒页、117 家名单这类长任务本来还差一大截，却因为步数用完被迫写一份「阶段性说明」交差。

现在：到顶不收摊，**带着「本回合已完成清单」自动接上新一回合**（清单＝T111 agentturn 的工作记录 +
当前采集仓进度），模型据此从「还没做的部分」往下做、绝不从头重扫。

★ 铁律 0 在这里钉两根钉子：
  ① `OWLAGENT_AUTO_ROUNDS=0` → 总步数、allow_tools 序列**逐字节回到 T126 之前**（想退随时能退）；
  ② 续满之后**仍然走「最后一轮不给工具」那条老兜底**——绝不冷停、绝不把「本来必给完整结果」换成空气泡。

全程离线：只打桩「唯一对外拨号」的那一层（_one_*_call）与 run_tool，
两条循环、agentround 判定、agentturn 工作记录全是真生产码。
"""
import copy
import os
import shutil
import tempfile
import unittest

from owlagent_engine import agent, agentround, agentturn
from owlagent_engine import tools as _t


class _Scripted:
    """脚本大模型（openai 形状）：每次被当作 _one_openai_call 调用就吐一段预设结果。

    额外把每次的 allow_tools 记进 self.allowed——「续满后最后一格仍不给工具」这根铁律 0 钉子就盯它。"""

    def __init__(self, script):
        self._script = list(script)
        self.seen = []     # 每次调用时模型看到的消息列深拷贝
        self.allowed = []  # 每次调用拿到的 allow_tools（顺序即步序）
        self.calls = 0

    def _next(self):
        return self._script.pop(0) if self._script else ("（脚本已尽，收尾）", [])

    def __call__(self, url, api_key, model, messages, allow_tools=True, temperature=None, _state=None, **_kw):
        self.seen.append(copy.deepcopy(messages))
        self.allowed.append(allow_tools)
        self.calls += 1
        text, tool_calls = self._next()

        def _gen():
            if text:
                if _state is not None:
                    _state["answered"] = True
                yield {"type": "text", "text": text}
            return text, tool_calls

        return _gen()


class _ScriptedAnthropic(_Scripted):
    def __call__(self, url, access_token, model, system_blocks, messages,
                 allow_tools=True, effort=None, _state=None, **_kw):
        self.seen.append(copy.deepcopy(messages))
        self.allowed.append(allow_tools)
        self.calls += 1
        text, tool_calls = self._next()

        def _gen():
            if text:
                if _state is not None:
                    _state["answered"] = True
                yield {"type": "text", "text": text}
            return text, tool_calls, []

        return _gen()


_P_OPENAI = {"type": "openai", "baseURL": "http://stub.invalid/v1", "apiKey": "k", "model": "stub-model"}
_P_ANTH = {"type": "anthropic", "baseURL": "http://stub.invalid/v1", "apiKey": "k", "model": "claude-opus-4-7"}

_ACTIVE_KEYS = ("task", "auto_since_manual", "lines", "chars", "note")


def _oa_call(i):
    """openai 形状的一次工具调用（每步参数都不同，好验「已完成步一次都没重跑」）。"""
    return {"id": "c%d" % i, "name": "browser", "arguments": '{"action":"collect","page":%d}' % i}


class _Iso(unittest.TestCase):
    """临时受管根 + 临时应用数据区：兜底交付、工作区读写全落到这，绝不碰用户真实环境。

    另把 MAX_ITERS 桩成 3（真值上千，跑满纯属烧 CI 时间；判据是 `_i % MAX_ITERS`，与具体数值无关）、
    agentturn 工作记录清零（测试直接进循环、不经 run_agent 那次 reset）、采集仓活动任务清零并原样复原。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="owlagent_autoround_")
        self._env = {k: os.environ.get(k) for k in
                     ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA", "OWLAGENT_AUTO_ROUNDS")}
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        os.environ["OWLAGENT_APP_DATA"] = os.path.join(self.tmp, "appdata")
        os.environ.pop("OWLAGENT_AUTO_ROUNDS", None)
        self._snap = {
            "openai": agent._one_openai_call,
            "anthropic": agent._one_anthropic_call,
            "run_tool": agent.run_tool,
            "max_iters": agent.MAX_ITERS,
        }
        agent.MAX_ITERS = 3
        self._active = {k: _t._HARVEST_ACTIVE.get(k) for k in _ACTIVE_KEYS}
        _t._HARVEST_ACTIVE.update({"task": "", "auto_since_manual": 0, "lines": 0, "chars": 0, "note": ""})
        agentturn.reset()
        self.ran = []

    def tearDown(self):
        agent._one_openai_call = self._snap["openai"]
        agent._one_anthropic_call = self._snap["anthropic"]
        agent.run_tool = self._snap["run_tool"]
        agent.MAX_ITERS = self._snap["max_iters"]
        _t._HARVEST_ACTIVE.update(self._active)  # 就地改键复原（这个 dict 被三族共享，绝不重新赋值）
        agentturn.reset()
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _stub_tools(self):
        """run_tool 打桩成计数器：记下 (名, 参数)，供「已完成步重复调用 0 次」核对。"""
        def fake_run_tool(name, args):
            self.ran.append((name, args))
            return "（%s 已执行·第 %d 步）" % (name, len(self.ran)), {}

        agent.run_tool = fake_run_tool
        return self.ran

    @staticmethod
    def _status(events):
        return [e.get("text", "") for e in events if e.get("type") == "status"]

    @staticmethod
    def _user_texts(seen_msgs):
        """一次调用里模型看到的全部 user 正文（openai / anthropic 形状）。"""
        return [m.get("content") for m in seen_msgs
                if m.get("role") == "user" and isinstance(m.get("content"), str)]


class TestAutoRoundInjection(_Iso):
    """到顶自动续轮：清单进得去、活接得上、已完成的一步不重跑。"""

    def test_auto_round_injects_done_list(self):
        os.environ["OWLAGENT_AUTO_ROUNDS"] = "1"
        self._stub_tools()
        m = _Scripted([("", [_oa_call(i)]) for i in range(1, 4)] + [("收尾了", [])])
        agent._one_openai_call = m
        events = list(agent._loop_openai(_P_OPENAI, "sys", [{"role": "user", "content": "把 177 个视频的评论全抓下来"}]))
        # 第 4 次调用（MAX_ITERS=3 → _i=3 正是新一回合的第一步）之前必须已经注入清单
        self.assertGreaterEqual(m.calls, 4, "总步数应为 3×(1+1)=6 格，脚本跑到第 4 次调用才收尾")
        recap = self._user_texts(m.seen[3])[-1]
        self.assertIn("回合到顶", recap)
        self.assertIn("已经成功做完", recap)
        self.assertIn("绝不从第 1 条从头重扫", recap)
        self.assertIn("browser", recap, "清单里要列出本回合真跑过的工具名")
        self.assertEqual(sum(1 for s in self._status(events) if s == agentround.ROUND_STATUS), 1,
                         "续 1 轮就恰好播报 1 条「已自动接上新一回合」")

    def test_done_steps_never_rerun(self):
        """已完成的工具步，续轮后重复调用 0 次（卡面验收第 3 条）。"""
        os.environ["OWLAGENT_AUTO_ROUNDS"] = "1"
        ran = self._stub_tools()
        m = _Scripted([("", [_oa_call(i)]) for i in range(1, 4)] + [("接着把剩下的做完了", [])])
        agent._one_openai_call = m
        list(agent._loop_openai(_P_OPENAI, "sys", [{"role": "user", "content": "抓全"}]))
        self.assertEqual(len(ran), 3, "脚本只给了 3 个工具调用，续轮不该凭空多跑")
        self.assertEqual(len(set(ran)), len(ran), "已完成步一次都不许重跑（(名,参数) 不得重复）")

    def test_recap_appends_only_and_keeps_every_earlier_message(self):
        """铁律 0：续轮**只 append 一条 user 消息**，绝不重建消息列——前面攒下的上下文一条不丢。"""
        os.environ["OWLAGENT_AUTO_ROUNDS"] = "1"
        self._stub_tools()
        m = _Scripted([("", [_oa_call(i)]) for i in range(1, 4)] + [("收尾", [])])
        agent._one_openai_call = m
        list(agent._loop_openai(_P_OPENAI, "sys", [{"role": "user", "content": "抓全"}]))
        before, after = m.seen[2], m.seen[3]
        self.assertEqual(len(after), len(before) + 3,
                         "第 3 步的 assistant+tool 两条 + 续轮 recap 一条＝只多 3 条，绝不是重建")
        self.assertEqual(after[:len(before)], before, "先前的每一条消息必须逐字节原样还在（绝不丢上下文）")
        self.assertEqual(after[-1]["role"], "user", "recap 必须是**最后一条真实用户消息**（压缩链保证它不被裁）")

    def test_status_text_tells_user_work_continues(self):
        """播报要让用户看懂「没停、在接着做」，绝不出现「已达上限/已停止」这类冷停口吻。"""
        self.assertIn("自动接上新一回合", agentround.ROUND_STATUS)
        self.assertNotIn("已停止", agentround.ROUND_STATUS)
        self.assertNotIn("上限", agentround.ROUND_STATUS)


class TestIronLaw0Fallbacks(_Iso):
    """铁律 0 两根钉子：设 0 逐字节回到旧行为；续满后老兜底仍在。"""

    def test_auto_rounds_zero_is_byte_identical(self):
        os.environ["OWLAGENT_AUTO_ROUNDS"] = "0"
        self.assertEqual(agentround.iters_total(3), 3, "设 0 ＝ 总步数就是 MAX_ITERS，与 T126 之前一模一样")
        self.assertEqual(agentround.iters_total(1000), 1000)
        self._stub_tools()
        m = _Scripted([("", [_oa_call(1)]), ("", [_oa_call(2)]), ("只好用已查到的信息收尾", [])])
        agent._one_openai_call = m
        events = list(agent._loop_openai(_P_OPENAI, "sys", [{"role": "user", "content": "抓全"}]))
        self.assertEqual(m.allowed, [True, True, False], "allow_tools 序列与今天一字不差（最后一格不给工具）")
        self.assertNotIn(agentround.ROUND_STATUS, self._status(events), "设 0 就一轮都不许续")
        for seen in m.seen:
            self.assertFalse(any("回合到顶" in t for t in self._user_texts(seen)), "设 0 时绝不注入 recap")

    def test_last_slot_still_disables_tools(self):
        """续满之后**仍然**走「最后一轮不给工具」那条老兜底——绝不冷停在处理上限、绝不返回空气泡。"""
        os.environ["OWLAGENT_AUTO_ROUNDS"] = "1"
        self._stub_tools()
        m = _Scripted([("", [_oa_call(i)]) for i in range(1, 6)] + [("用已查到的信息给出完整结果", [])])
        agent._one_openai_call = m
        events = list(agent._loop_openai(_P_OPENAI, "sys", [{"role": "user", "content": "抓全"}]))
        self.assertEqual(m.allowed, [True, True, True, True, True, False],
                         "6 格里前 5 格给工具、最后一格不给（老兜底原封不动地排在续轮之后）")
        self.assertTrue(any(e.get("type") == "text" and e.get("text") for e in events),
                        "兜底那一格必须真吐出正文，绝不让用户看到空气泡")

    def test_rounds_cap_parsing(self):
        """续轮数**只夹下界、不夹上界**：超长任务要更多轮时能往上放，绝不被一个内置上限夹死。"""
        os.environ.pop("OWLAGENT_AUTO_ROUNDS", None)
        self.assertEqual(agentround.rounds_cap(), agentround.AUTO_ROUNDS_DEFAULT)
        self.assertEqual(agentround.AUTO_ROUNDS_DEFAULT, 3, "默认续 3 轮＝比 T126 之前更能把活干完")
        for raw, want in (("0", 0), ("1", 1), ("9999", 9999), ("  7 ", 7)):
            os.environ["OWLAGENT_AUTO_ROUNDS"] = raw
            self.assertEqual(agentround.rounds_cap(), want, "OWLAGENT_AUTO_ROUNDS=%r" % raw)
        for raw in ("abc", "", "   ", "-5"):  # 填了垃圾/负数＝当没填（负数夹回 0 前先退默认，绝不把长任务砍短）
            os.environ["OWLAGENT_AUTO_ROUNDS"] = raw
            self.assertIn(agentround.rounds_cap(), (0, agentround.AUTO_ROUNDS_DEFAULT))
        os.environ["OWLAGENT_AUTO_ROUNDS"] = "abc"
        self.assertEqual(agentround.rounds_cap(), agentround.AUTO_ROUNDS_DEFAULT, "写歪了退默认，绝不当 0 处理")

    def test_default_gives_more_room_than_before(self):
        """不配环境变量时，总步数必须**大于**从前的 MAX_ITERS（能力只增不减）。"""
        os.environ.pop("OWLAGENT_AUTO_ROUNDS", None)
        self.assertGreater(agentround.iters_total(agent.MAX_ITERS), agent.MAX_ITERS)


class TestChannelShapes(_Iso):
    """两条协议循环共用同一处实现，消息形状各按各家（形状错了通道当场 400）。"""

    def test_anthropic_channel_injects_plain_user(self):
        os.environ["OWLAGENT_AUTO_ROUNDS"] = "1"
        self._stub_tools()
        m = _ScriptedAnthropic([("", [_oa_call(i)]) for i in range(1, 4)] + [("收尾", [])])
        agent._one_anthropic_call = m
        events = list(agent._loop_anthropic(_P_ANTH, "sys", [{"role": "user", "content": "抓全"}]))
        last = m.seen[3][-1]
        self.assertEqual(last["role"], "user")
        self.assertIsInstance(last["content"], str, "Anthropic 通道的 recap 是纯字符串 user 消息")
        self.assertIn("回合到顶", last["content"])
        self.assertEqual(sum(1 for s in self._status(events) if s == agentround.ROUND_STATUS), 1)

    def test_all_loops_share_one_iters_source(self):
        """两条循环的总步数都从 agentround.iters_total 取（一处真源·改一处两面同步）。"""
        from owlagent_engine import agent as _a
        import inspect

        src = inspect.getsource(_a)
        self.assertEqual(src.count("_ar.iters_total(MAX_ITERS)"), 2, "两条循环各取一次，一处都不能漏")
        self.assertEqual(src.count("_i < _iters - 1"), 2, "allow_tools 判据两条通道必须同步改到 _iters")
        self.assertNotIn("_i < MAX_ITERS - 1", src, "旧判据一处都不许残留（残留＝那条通道续了轮却提前断工具）")


class TestRecapContent(_Iso):
    """recap 正文：复用 T111 那一份真源 + 摆上采集仓断点。"""

    def test_recap_carries_harvest_progress(self):
        _t._HARVEST_ACTIVE.update({"task": "抖音评论-X", "auto_since_manual": 0,
                                   "lines": 1234, "chars": 56789, "note": "已抓到第 48/177"})
        agentturn.note_tool_turn("browser", '{"action":"collect"}', "抓到 200 行")
        txt = agentround.recap_text(1)
        self.assertIn("抖音评论-X", txt)
        self.assertIn("1234", txt)
        self.assertIn("56789", txt)
        self.assertIn("已抓到第 48/177", txt)
        self.assertIn("harvest status", txt, "要明确指路「先看断点再接着 append」")

    def test_recap_without_harvest_task_has_no_store_line(self):
        agentturn.note_tool_turn("web_search", '{"query":"无锡"}', "查到 10 条")
        txt = agentround.recap_text(2)
        self.assertIn("回合到顶", txt)
        self.assertNotIn("当前采集仓", txt, "没有活动采集任务就别摆一行空账")

    def test_recap_never_empty_even_with_no_tool_steps(self):
        """极端：一整回合一个工具都没成功调过 → 仍给一句明确的续做指令，绝不注入空消息。"""
        agentturn.reset()
        txt = agentround.recap_text(1)
        self.assertTrue(txt.strip(), "recap 一个字都没有＝往消息列塞空 user 消息，通道会报错")
        self.assertIn("回合到顶", txt)

    def test_work_log_text_default_head_unchanged(self):
        """T111 零回归：不传 head 时抬头一字不改（换家交棒那条路一个字没动）。"""
        agentturn.note_tool_turn("read_file", '{"path":"a.txt"}', "读到内容")
        default = agentturn.work_log_text()
        self.assertIn("【本轮已完成的工作记录】", default)
        self.assertIn("上一个模型没接上", default)
        self.assertNotIn("回合到顶", default)
        mine = agentturn.work_log_text(head=agentround._RECAP_HEAD % 1)
        self.assertIn("回合到顶", mine)
        self.assertNotIn("上一个模型没接上", mine, "续轮不是换人，别把「换家」的话摆给同一个模型")
        # 抬头以下的正文（步骤明细 + 全步骤名清单）两个场景一字不差＝一处真源
        self.assertEqual(default.split("）", 1)[1], mine.split("）", 1)[1])


if __name__ == "__main__":
    unittest.main()
