# -*- coding: utf-8 -*-
"""门禁：本轮用户发来的图，每一轮都跟在请求最末尾（_turn_images_last·2026-09-23·用户云端真机）。

真机：云端用中转站 tt-6-astra，一次发 5 张图 + 提示词文档让它做电商主图——AI 先建计划，随后两轮都说
「只收到提示词文本，没看到图1—图5，请补传」。本机逐形态实测同一家中转站：一条消息带图单独问，次次看得到；
同样的图后面跟一轮工具往返，大多数请求提示词计数里没算图，模型原话「我看不到这条消息中的 5 张图片……请重新上传」；
把图挪到末尾（工具结果之后）4/4 看得到。本门禁钉死：
  ① 一问一答（本轮消息仍是最后一条）→ 原样返回同一个列表，请求一个字节不变；
  ② 本轮消息后面跟了助手 / 工具消息 → 图挪到末尾（另起一条用户消息，写明「不是新的请求」），原位置只留文字和一句「图在末尾」；
     图只挪不复制（不多花钱）、顺序不变、不改动历史列表与原消息；
  ③ 末尾本来就是用户消息（系统提醒 / 看屏幕截图）→ 并进它，不连着出两条用户消息；
  ④ 真跑 _loop_openai：第一次调用图在原位、调过工具后的下一次调用图在末尾且只出现一次。
"""
import copy
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from owlagent_engine import tools  # noqa: F401  先加载工具族（引擎模块的既有加载顺序）
from owlagent_engine import agent
from owlagent_engine.agentshape import _turn_images_last
from tests.test_000_suite_guard import fresh_plan_state  # noqa: E402

_A = "data:image/png;base64,AAAA"
_B = "data:image/png;base64,BBBB"


def _img(u):
    return {"type": "image_url", "image_url": {"url": u}}


def _images_in(m):
    c = m.get("content")
    return [b["image_url"]["url"] for b in c if isinstance(b, dict) and b.get("type") == "image_url"] if isinstance(c, list) else []


def _texts_in(m):
    c = m.get("content")
    if isinstance(c, str):
        return c
    return "\n".join(b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text") if isinstance(c, list) else ""


class TestTurnImagesLast(unittest.TestCase):
    def _turn(self):
        return {"role": "user", "content": [{"type": "text", "text": "帮我做 2 张主图"}, _img(_A), _img(_B)]}

    def test_single_round_untouched(self):
        turn = self._turn()
        msgs = [{"role": "system", "content": "S"}, turn]
        self.assertIs(_turn_images_last(msgs, turn), msgs)
        self.assertIs(_turn_images_last(msgs, None), msgs)
        plain = {"role": "user", "content": "你好"}
        msgs2 = [{"role": "system", "content": "S"}, plain, {"role": "assistant", "content": "好"}]
        self.assertIs(_turn_images_last(msgs2, plain), msgs2)  # 本轮没带图：一个字节不动

    def test_after_tool_round_images_move_to_end(self):
        turn = self._turn()
        msgs = [{"role": "system", "content": "S"}, turn,
                {"role": "assistant", "content": None, "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "coding_plan", "arguments": "{}"}}]},
                {"role": "tool", "tool_call_id": "c1", "content": "计划已建立"}]
        before = copy.deepcopy(msgs)
        out = _turn_images_last(msgs, turn)
        self.assertEqual(msgs, before, "历史列表与原消息一个字都不改")
        self.assertEqual(len(out), 5)
        self.assertEqual(_images_in(out[1]), [], "原位置不再带图")
        self.assertIn("帮我做 2 张主图", _texts_in(out[1]))
        self.assertIn("放在对话最末尾", _texts_in(out[1]))
        self.assertEqual(out[4]["role"], "user")
        self.assertEqual(_images_in(out[4]), [_A, _B], "图挪到末尾、顺序不变")
        self.assertIn("不是新的请求", _texts_in(out[4]))
        self.assertEqual(sum(len(_images_in(m)) for m in out), 2, "只挪不复制")
        self.assertEqual(out[2:4], msgs[2:4], "工具调用与工具结果的配对原样保留")

    def test_merges_into_trailing_user_nudge(self):
        turn = self._turn()
        nudge = {"role": "user", "content": "【系统提醒】计划还没做完，请继续"}
        msgs = [{"role": "system", "content": "S"}, turn, {"role": "assistant", "content": "先建计划"}, nudge]
        out = _turn_images_last(msgs, turn)
        self.assertEqual(len(out), 4, "末尾已是用户消息：并进去，不连着出两条用户消息")
        self.assertIn("计划还没做完", _texts_in(out[3]))
        self.assertEqual(_images_in(out[3]), [_A, _B])
        self.assertEqual(nudge["content"], "【系统提醒】计划还没做完，请继续")

    def test_merges_after_screenshot_message(self):
        turn = self._turn()
        shot = {"role": "user", "content": [{"type": "text", "text": "（这是你刚抓的截图）"}, _img("data:image/png;base64,SHOT")]}
        msgs = [{"role": "system", "content": "S"}, turn, {"role": "assistant", "content": None, "tool_calls": []},
                {"role": "tool", "tool_call_id": "c1", "content": "ok"}, shot]
        out = _turn_images_last(msgs, turn)
        self.assertEqual(len(out), 5)
        self.assertEqual(_images_in(out[4]), ["data:image/png;base64,SHOT", _A, _B], "截图照旧在前，本轮的图跟在后面")


class _ScriptedModel:
    """脚本大模型：替掉唯一对外拨号的 _one_openai_call，记下每次「发出去的」messages（深拷贝）。"""

    def __init__(self, script):
        self._script = list(script)
        self.seen = []

    def __call__(self, url, api_key, model, messages, allow_tools=True, temperature=None, _state=None, **_kw):
        self.seen.append(copy.deepcopy(messages))
        text, tool_calls = self._script.pop(0) if self._script else ("（收尾）", [])

        def _gen():
            if text:
                yield {"type": "text", "text": text}
            return text, tool_calls

        return _gen()


class TestLoopSendsImagesLast(unittest.TestCase):
    PROVIDER = {"type": "openai", "baseURL": "http://stub.invalid/v1", "apiKey": "k", "model": "tt-6-astra"}

    def setUp(self):
        fresh_plan_state(self)  # 整条主循环：挂着没做完的计划会接着干（多调一次模型），本组从空计划起
        self.tmp = Path(tempfile.mkdtemp(prefix="owlagent_turnimgs_"))
        self._env = {k: os.environ.get(k) for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = str(self.tmp)
        os.environ["OWLAGENT_APP_DATA"] = str(self.tmp / "appdata")
        self._orig = agent._one_openai_call

    def tearDown(self):
        agent._one_openai_call = self._orig
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run(self, script):
        model = _ScriptedModel(script)
        agent._one_openai_call = model
        try:
            list(agent.run_agent([self.PROVIDER], [{"role": "user", "content": "帮我做 2 张主图", "images": [_A, _B]}]))
        finally:
            agent._one_openai_call = self._orig
        return model

    def test_after_tool_call_next_request_has_images_last(self):
        m = self._run([
            ("我先看一下目录。", [{"id": "c1", "name": "list_dir", "arguments": json.dumps({"path": str(self.tmp)})}]),
            ("好了。", []),
        ])
        self.assertGreaterEqual(len(m.seen), 2)
        first, second = m.seen[0], m.seen[1]
        self.assertEqual(_images_in(first[-1]), [_A, _B], "第一次调用：图还在本轮那条消息里（最后一条·原样）")
        self.assertEqual(second[-1]["role"], "user")
        self.assertEqual(_images_in(second[-1]), [_A, _B], "调过工具后：图跟在请求最末尾")
        self.assertEqual(sum(len(_images_in(x)) for x in second), 2, "只出现一次")
        self.assertTrue(any(x.get("role") == "tool" for x in second))

    def test_single_round_request_unchanged(self):
        m = self._run([("两张图都看到了。", [])])
        self.assertEqual(len(m.seen), 1)
        self.assertEqual(_images_in(m.seen[0][-1]), [_A, _B])
        self.assertNotIn("放在对话最末尾", _texts_in(m.seen[0][-1]))


if __name__ == "__main__":
    unittest.main()
