# -*- coding: utf-8 -*-
"""门禁：易变段后置（首响提速·2026-09-21）——有历史时「每轮都变的那段」不再排在 system 最前面。

病根（真机用量账本）：两条通道都把「稳定段 + 易变段」拼成一整段 system 放最前，易变段里的时钟行每分钟都变，
各家的前缀缓存到它就断——后面十几万 token 的对话历史每轮都得重新预填（未命中输入 10~15 万、首字等 10~80 秒）。

现在钉死的口径：
  ① **有历史时**：system 只剩稳定段；易变段整段（内容一个字不改）带框并进**末条用户消息**正文前面；历史消息逐字节不动；
     于是「system + 历史」这段前缀跨轮逐字节相同（时钟走了、记忆变了都只影响末条用户消息）。
  ② **没有历史**（首轮 / 后台纯文字加工）或调用方没拆段：布局与改动前**逐字节一致**（旧调用形态零回归）。
  ③ 两条通道同款：openai 兼容（字符串 / 带图的 content 数组）、Anthropic（text 块；
     system 只一块稳定段、断点落在它末尾）。
  ④ 压缩裁旧轮时，这条带情境的用户消息与「当前任务」一样钉住，绝不把技能 / 记忆 / 时钟裁没。
  ⑤ 端到端：两条循环真跑（只桩「唯一对外拨号」那层），发出去的 payload 就是上面的形状。

全程离线。
"""
import copy
import json
import os
import shutil
import tempfile
import unittest

from owlagent_engine import agent, agentturn, prompt
from owlagent_engine import agentcompress as ac
from owlagent_engine import anthropic_chat as AC
from owlagent_engine import tools as _t

STABLE = "【稳定段】身份 + 应答协议 + 工具指南（跨轮不变）"
VOL_A = "【你的专属技能】周报技能\n\n【已知的长期记忆】用户姓王\n\n当前北京时间：2026-09-21 20:00 周一；当前模型：m1"
VOL_B = "【你的专属技能】报价技能\n\n【已知的长期记忆】用户姓王\n\n当前北京时间：2026-09-21 20:01 周一；当前模型：m1"
JOINED_A = prompt.join_system_parts((STABLE, VOL_A))
IMG = "data:image/png;base64,iVBORw0KGgo="

HIST = [
    {"role": "user", "content": "第一问"},
    {"role": "assistant", "content": "第一答"},
    {"role": "user", "content": "第二问"},
]
HIST_IMG = [
    {"role": "user", "content": "第一问"},
    {"role": "assistant", "content": "第一答"},
    {"role": "user", "content": "看看这张图", "images": [IMG]},
]
FIRST = [{"role": "user", "content": "首轮的问题"}]


def _j(x):
    return json.dumps(x, ensure_ascii=False, sort_keys=True)


class TestLayoutRule(unittest.TestCase):
    def test_first_turn_keeps_old_layout(self):
        """首轮（前面没有助手消息）：整段 system 照旧、不后置——前面没有可复用的历史，挪了没收益。"""
        self.assertFalse(prompt.has_history(FIRST))
        self.assertEqual(prompt.volatile_layout(JOINED_A, (STABLE, VOL_A), FIRST), (JOINED_A, None))

    def test_history_moves_volatile(self):
        self.assertTrue(prompt.has_history(HIST))
        self.assertEqual(prompt.volatile_layout(JOINED_A, (STABLE, VOL_A), HIST), (STABLE, VOL_A))

    def test_no_parts_or_blank_volatile_keeps_old_layout(self):
        self.assertEqual(prompt.volatile_layout(JOINED_A, None, HIST), (JOINED_A, None))
        self.assertEqual(prompt.volatile_layout(STABLE, (STABLE, "  \n"), HIST), (STABLE, None))
        self.assertEqual(prompt.volatile_layout(JOINED_A, ("", VOL_A), HIST), (JOINED_A, None))

    def test_history_after_last_user_does_not_count(self):
        """末条用户消息**之前**要有助手消息才算有历史（末尾多一条助手预填不算）。"""
        self.assertFalse(prompt.has_history([{"role": "user", "content": "问"}, {"role": "assistant", "content": "答"}]))
        self.assertFalse(prompt.has_history([]))
        self.assertFalse(prompt.has_history(None))


class TestOpenAIShape(unittest.TestCase):
    def test_volatile_none_is_byte_identical_to_old_form(self):
        old = agent._openai_messages(JOINED_A, HIST)
        self.assertEqual(old[0], {"role": "system", "content": JOINED_A})
        self.assertEqual(_j(old), _j(agent._openai_messages(JOINED_A, HIST, volatile=None)))
        self.assertEqual(_j(old), _j(agent._openai_messages(JOINED_A, HIST, volatile="")))

    def test_system_is_stable_only_and_history_untouched(self):
        before = _j(HIST)
        out = agent._openai_messages(STABLE, HIST, volatile=VOL_A)
        self.assertEqual(out[0], {"role": "system", "content": STABLE}, "system 只剩稳定段")
        self.assertNotIn("当前北京时间", out[0]["content"])
        plain = agent._openai_messages(STABLE, HIST)
        self.assertEqual(_j(out[1:3]), _j(plain[1:3]), "历史消息逐字节不动")
        last = out[-1]["content"]
        self.assertIsInstance(last, str)
        self.assertTrue(last.startswith(prompt.VOLATILE_HEAD), last[:40])
        self.assertIn(VOL_A, last, "易变段正文一个字不改地并进去")
        self.assertIn(prompt.VOLATILE_TAIL, last)
        self.assertTrue(last.endswith("\n\n第二问"), "用户的话在最后、原样")
        self.assertEqual(last.count("第二问"), 1)
        self.assertEqual(_j(HIST), before, "入参一个字节不改")

    def test_images_keep_vision_array_with_volatile_in_text_part(self):
        out = agent._openai_messages(STABLE, HIST_IMG, volatile=VOL_A)
        last = out[-1]["content"]
        self.assertIsInstance(last, list)
        self.assertEqual(last[0]["type"], "text")
        self.assertTrue(last[0]["text"].startswith(prompt.VOLATILE_HEAD))
        self.assertTrue(last[0]["text"].endswith("看看这张图"))
        self.assertEqual(last[1], {"type": "image_url", "image_url": {"url": IMG}}, "图片块原样保留")

    def test_prefix_identical_across_turns(self):
        """跨轮前缀：第 N+1 轮发出的「system + 第 N 轮之前的历史」与第 N 轮逐字节相同——时钟 / 技能变了也只动末条。"""
        turn_n = agent._openai_messages(STABLE, HIST, volatile=VOL_A)
        hist_n1 = HIST + [{"role": "assistant", "content": "第二答"}, {"role": "user", "content": "第三问"}]
        turn_n1 = agent._openai_messages(STABLE, hist_n1, volatile=VOL_B)
        common = len(HIST)  # system + 历史里除「第 N 轮那条用户消息」之外的部分
        self.assertEqual(_j(turn_n[:common]), _j(turn_n1[:common]))
        # 对照：老形态下时钟一变，第 0 条（整段 system）就不同了——前缀从头断
        old_n = agent._openai_messages(prompt.join_system_parts((STABLE, VOL_A)), HIST)
        old_n1 = agent._openai_messages(prompt.join_system_parts((STABLE, VOL_B)), hist_n1)
        self.assertNotEqual(old_n[0], old_n1[0])

    def test_attach_without_any_user_message_appends_one(self):
        out = prompt.attach_volatile([{"role": "system", "content": "s"}, {"role": "assistant", "content": "a"}], VOL_A, "openai")
        self.assertEqual(out[-1]["role"], "user")
        self.assertIn(VOL_A, out[-1]["content"])

    def test_empty_user_text_gets_frame_only(self):
        out = prompt.attach_volatile([{"role": "user", "content": ""}], VOL_A, "openai")
        self.assertEqual(out[0]["content"], prompt.frame_volatile(VOL_A))


class TestAnthropicShape(unittest.TestCase):
    def setUp(self):
        AC.reset_no_cache()

    def test_build_system_stable_known_marks_stable_block(self):
        blocks = AC.build_system(STABLE, stable_known=True)
        self.assertEqual(len(blocks), 1, "只有稳定段，没有第二块易变段")
        self.assertEqual(blocks.stable, 1)
        out = AC.apply_cache_breakpoints({"system": blocks, "messages": [{"role": "user", "content": [{"type": "text", "text": "问"}]}]})
        self.assertIn("cache_control", out["system"][0], "断点落在稳定段末尾")

    def test_build_system_old_forms_unchanged(self):
        self.assertEqual(AC.build_system("人设").stable, 0, "只给整段、没说稳定 → 默认拒绝，不打断点")
        two = AC.build_system("人设", volatile="时钟")
        self.assertEqual((len(two), two.stable), (2, 1))
        empty = AC.build_system("", stable_known=True)
        self.assertEqual((len(empty), empty.stable), (0, 0), "没有人设时没有 system 块、也不算稳定")

    def test_text_block_carries_volatile_and_is_real_user(self):
        msgs = AC.build_messages(HIST_IMG)
        before = _j(msgs)
        out = prompt.attach_volatile(msgs, VOL_A, "anthropic")
        self.assertEqual(_j(msgs), before)
        self.assertEqual(_j(out[:-1]), _j(msgs[:-1]))
        last = out[-1]
        self.assertEqual(last["role"], "user")
        self.assertEqual(last["content"][0]["type"], "text")
        self.assertTrue(last["content"][0]["text"].startswith(prompt.VOLATILE_HEAD))
        self.assertTrue(last["content"][0]["text"].endswith("看看这张图"))
        self.assertEqual(last["content"][1]["type"], "image")
        self.assertTrue(ac._is_real_user_anthropic(last), "带情境的那条仍是真实用户消息（压缩把它当当前任务钉住）")

    def test_tool_result_message_is_skipped(self):
        """末尾若是工具回灌（user + tool_result），情境往前找真正的用户消息，绝不混进工具结果里。"""
        msgs = [
            {"role": "user", "content": [{"type": "text", "text": "问"}]},
            {"role": "assistant", "content": [{"type": "tool_use", "id": "c1", "name": "x", "input": {}}]},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "c1", "content": "r"}]},
        ]
        out = prompt.attach_volatile(msgs, VOL_A, "anthropic")
        self.assertTrue(out[0]["content"][0]["text"].startswith(prompt.VOLATILE_HEAD))
        self.assertEqual(_j(out[2]), _j(msgs[2]))


BIG = "结果原文" * 1500


class _CompressIso(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_volcompress_")
        self._env = {k: os.environ.get(k) for k in ("OWLAGENT_APP_DATA", "OWLAGENT_FS_ROOT", "OWL_CTX_SOFT_LIMIT", "OWL_CTX_KEEP_BUDGET")}
        os.environ["OWLAGENT_APP_DATA"] = os.path.join(self.tmp, "appdata")
        os.environ["OWLAGENT_FS_ROOT"] = os.path.join(self.tmp, "conv-x")
        os.environ.pop("OWL_CTX_SOFT_LIMIT", None)
        os.environ.pop("OWL_CTX_KEEP_BUDGET", None)
        self._job = _t._JOB_ID
        _t.set_job_id("jobV")
        ac.configure_limits({})
        ac._ARCHIVED_ROUNDS = 0
        ac._SPILL_COUNT = 0
        ac._LAST_SPILL = ""

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        _t.set_job_id(self._job)
        ac.configure_limits({})
        shutil.rmtree(self.tmp, ignore_errors=True)


class TestCompressKeepsCarrier(_CompressIso):
    """压缩裁旧轮：带情境的那条用户消息不在最近几轮、也不是最后一条真实用户消息（中途补充在它之后）时，照样钉住。"""

    def test_openai(self):
        ms = agent._openai_messages(STABLE, HIST, volatile=VOL_A)  # [system, u1, a1, u2(带情境)]
        for i in range(20):
            ms.append({"role": "assistant", "content": "", "tool_calls": [{"id": "c%d" % i, "type": "function", "function": {"name": "web_search", "arguments": "{}"}}]})
            ms.append({"role": "tool", "tool_call_id": "c%d" % i, "content": BIG})
            if i == 3:
                ms.append({"role": "user", "content": "【用户中途补充】只要江苏的"})
        out = ac._compress_openai(ms)
        self.assertLess(len(out), len(ms), "确实压了")
        carriers = [m for m in out if ac._is_volatile_carrier(m)]
        self.assertEqual(len(carriers), 1, "带情境的用户消息恰好留一条")
        self.assertIn(VOL_A, carriers[0]["content"])
        self.assertTrue(any(m.get("role") == "user" and "只要江苏的" in str(m.get("content")) for m in out), "当前任务照旧钉住")
        self.assertEqual(out[0]["content"], STABLE)
        self.assertEqual(out[1]["content"], "第一问", "head 一字不动")
        # 再压一次（下一步又超）：head 扫描把它吸收进 head，长期存活、且不重复
        ms2 = list(out) + [{"role": "assistant", "content": "", "tool_calls": [{"id": "z", "type": "function", "function": {"name": "web_search", "arguments": "{}"}}]},
                           {"role": "tool", "tool_call_id": "z", "content": BIG * 20}]
        out2 = ac._compress_openai(ms2)
        self.assertEqual(len([m for m in out2 if ac._is_volatile_carrier(m)]), 1)

    def test_anthropic(self):
        ms = prompt.attach_volatile(AC.build_messages(HIST), VOL_A, "anthropic")
        for i in range(20):
            ms.append({"role": "assistant", "content": [{"type": "tool_use", "id": "c%d" % i, "name": "web_search", "input": {}}]})
            ms.append({"role": "user", "content": [{"type": "tool_result", "tool_use_id": "c%d" % i, "content": BIG}]})
            if i == 3:
                ms.append({"role": "user", "content": "【用户中途补充】只要江苏的"})
        out = ac._compress_anthropic(ms)
        self.assertLess(len(out), len(ms))
        carriers = [m for m in out if ac._is_volatile_carrier(m)]
        self.assertEqual(len(carriers), 1)
        self.assertIn(VOL_A, carriers[0]["content"][0]["text"])
        self.assertTrue(any(ac._is_real_user_anthropic(m) and "只要江苏的" in str(m.get("content")) for m in out))



class _Scripted:
    def __init__(self):
        self.seen = []

    def __call__(self, url, api_key, model, messages, allow_tools=True, temperature=None, _state=None, **_kw):
        self.seen.append(copy.deepcopy(messages))

        def _gen():
            if _state is not None:
                _state["answered"] = True
            yield {"type": "text", "text": "好的。"}
            return "好的。", []
        return _gen()


class _ScriptedAnthropic(_Scripted):
    def __call__(self, url, access_token, model, system_blocks, messages, allow_tools=True, effort=None, _state=None, **_kw):
        self.seen.append((copy.deepcopy(list(system_blocks)), getattr(system_blocks, "stable", None), copy.deepcopy(messages)))

        def _gen():
            if _state is not None:
                _state["answered"] = True
            yield {"type": "text", "text": "好的。"}
            return "好的。", [], []
        return _gen()


_P_OPENAI = {"type": "openai-compatible", "baseURL": "http://stub.invalid/v1", "apiKey": "k", "model": "stub-model"}
_P_ANTH = {"type": "anthropic", "baseURL": "http://stub.invalid/v1", "apiKey": "k", "model": "claude-opus-4-7"}


class TestLoopsEndToEnd(unittest.TestCase):
    """两条循环真跑（只桩「唯一对外拨号」那层）：发出去的 payload 就是「system 只剩稳定段 + 末条用户消息带情境」。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_volloop_")
        self._env = {k: os.environ.get(k) for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        os.environ["OWLAGENT_APP_DATA"] = os.path.join(self.tmp, "appdata")
        self._snap = (agent._one_openai_call, agent._one_anthropic_call)
        agentturn.reset()

    def tearDown(self):
        agent._one_openai_call, agent._one_anthropic_call = self._snap
        agentturn.reset()
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_openai_loop(self):
        st = _Scripted()
        agent._one_openai_call = st
        list(agent._run_one(_P_OPENAI, JOINED_A, copy.deepcopy(HIST), system_parts=(STABLE, VOL_A)))
        msgs = st.seen[0]
        self.assertEqual(msgs[0], {"role": "system", "content": STABLE})
        self.assertEqual(msgs[1]["content"], "第一问")
        self.assertEqual(msgs[2]["content"], "第一答")
        self.assertTrue(msgs[3]["content"].startswith(prompt.VOLATILE_HEAD))
        self.assertIn(VOL_A, msgs[3]["content"])
        self.assertTrue(msgs[3]["content"].endswith("第二问"))

    def test_openai_loop_first_turn_unchanged(self):
        st = _Scripted()
        agent._one_openai_call = st
        list(agent._run_one(_P_OPENAI, JOINED_A, copy.deepcopy(FIRST), system_parts=(STABLE, VOL_A)))
        self.assertEqual(st.seen[0], [{"role": "system", "content": JOINED_A}, {"role": "user", "content": "首轮的问题"}])

    def test_openai_loop_without_parts_unchanged(self):
        st = _Scripted()
        agent._one_openai_call = st
        list(agent._run_one(_P_OPENAI, JOINED_A, copy.deepcopy(HIST)))
        self.assertEqual(st.seen[0][0], {"role": "system", "content": JOINED_A})
        self.assertEqual(st.seen[0][3], {"role": "user", "content": "第二问"})

    def test_anthropic_loop(self):
        st = _ScriptedAnthropic()
        agent._one_anthropic_call = st
        list(agent._run_one(_P_ANTH, JOINED_A, copy.deepcopy(HIST), system_parts=(STABLE, VOL_A)))
        blocks, stable, msgs = st.seen[0]
        self.assertEqual([b["text"] for b in blocks], [STABLE], "system 只一块稳定段、没有易变段")
        self.assertEqual(stable, 1, "稳定段末尾照样打断点")
        self.assertEqual(msgs[0]["content"][0]["text"], "第一问")
        self.assertTrue(msgs[-1]["content"][0]["text"].startswith(prompt.VOLATILE_HEAD))
        self.assertTrue(msgs[-1]["content"][0]["text"].endswith("第二问"))

    def test_anthropic_loop_first_turn_keeps_two_blocks(self):
        st = _ScriptedAnthropic()
        agent._one_anthropic_call = st
        list(agent._run_one(_P_ANTH, JOINED_A, copy.deepcopy(FIRST), system_parts=(STABLE, VOL_A)))
        blocks, stable, msgs = st.seen[0]
        self.assertEqual([b["text"] for b in blocks], [STABLE, VOL_A], "首轮：老形态两块（稳定段 + 易变段）")
        self.assertEqual(stable, 1)
        self.assertEqual(msgs[-1]["content"][0]["text"], "首轮的问题")


if __name__ == "__main__":
    unittest.main()
