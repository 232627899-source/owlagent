# -*- coding: utf-8 -*-
"""英文过渡话闸（2026-09-27 云端自检截图：最终回复末尾冒出一句
「Structure checks out. I'm adding the last generated file (深挖记录0927.md) to the file list, then sending…」）：
  ① 判据：用户这句是中文、这段以英文字母开头、七成以上英文字母（夹中文文件名不碍事）、带过程话记号、不超过 600 字；
  ② 只拦「这次回复后面紧跟着调工具」的那段——就此收尾的（它就是答案）原样照发；中文开头 / 不像过程话 / 用户说英文一个字不拦；
  ③ 模型自己的上下文里照留（Claude 通道回灌的助手块里还在）；两条通道同一个闸。"""
import json
import unittest

from owlagent_engine import agent, agentturn

_NARR = "Structure checks out. I'm adding the last generated file (深挖记录0927.md) to the file list, then sending the file list."


class _FakeResp:
    def __init__(self, lines):
        self._lines = lines

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def __iter__(self):
        for blk in self._lines:
            for ln in blk.split(b"\n"):
                yield ln + b"\n"

    def read(self):
        return b"".join(self._lines)


def _sse(obj, event=None):
    head = ("event: " + event + "\n") if event else ""
    return (head + "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode("utf-8")


def _run(gen):
    evs = []
    while True:
        try:
            evs.append(next(gen))
        except StopIteration as e:
            return evs, e.value


def _shown(evs):
    return "".join(e["text"] for e in evs if e.get("type") == "text")


class TestJudge(unittest.TestCase):
    def tearDown(self):
        agentturn._ZH["on"] = False

    def test_set_user_lang(self):
        agentturn.set_user_lang([{"role": "user", "content": "hello"}, {"role": "assistant", "content": "hi"}, {"role": "user", "content": "帮我看看"}])
        self.assertTrue(agentturn._ZH["on"])
        agentturn.set_user_lang([{"role": "user", "content": [{"type": "text", "text": "Please check the file"}]}])
        self.assertFalse(agentturn._ZH["on"], "用户说英文：一个字不拦")

    def test_looks_en_narration(self):
        f = agentturn.looks_en_narration
        self.assertTrue(f(_NARR), "夹一个中文文件名照样认得出")
        self.assertTrue(f("Now let me read the log file."))
        self.assertTrue(f("Structure checks out, moving on to the report."), "只有「checks out」这类收尾话也认得出")
        self.assertTrue(f("Perfect, the table is ready."))
        self.assertFalse(f("Python 脚本已写好，下面跑一下。"), "英文字母开头但主要是中文：不是")
        self.assertFalse(f("OK，我先读一下日志。"))
        self.assertFalse(f("The table has three columns and ten rows."), "没有过程话记号：不当过渡话")
        self.assertFalse(f("Now " + "x" * 700), "太长的不当过渡话")
        self.assertFalse(f("先读日志。I'm reading."), "中文开头：不是")

    def test_hold_flows(self):
        agentturn._ZH["on"] = True
        h = agentturn.NarrationHold()
        self.assertEqual("".join(h.feed(c) for c in (_NARR[:20], _NARR[20:60], _NARR[60:])), "", "英文开头先攒着")
        self.assertEqual(h.finish(True), "", "后面紧跟调工具：过渡话不发")
        self.assertEqual(h.dropped, 1)
        h = agentturn.NarrationHold()
        h.feed(_NARR)
        self.assertEqual(h.finish(False), _NARR, "这次回复就此收尾（它就是答案）：原样补发")
        h = agentturn.NarrationHold()
        self.assertEqual(h.feed("好的，"), "好的，", "中文开头：一个字不压、照常流式")
        self.assertEqual(h.feed("Now"), "Now", "判过放行之后照常")
        h = agentturn.NarrationHold()
        eng = "The quarterly report covers revenue, cost and margin across all regions. " * 4
        self.assertEqual(h.feed(eng[:150]), "", "英文开头先攒一点")
        self.assertEqual(h.feed(eng[150:]), eng, "攒够一行 / 200 字、不像过程话：一次放出、之后照常")
        h = agentturn.NarrationHold()
        h.feed("Let me check.")
        self.assertEqual(h.start_block(), "Let me check.", "下一段正文开始：前一段不是紧跟调工具的，先补发")
        agentturn._ZH["on"] = False
        h = agentturn.NarrationHold()
        self.assertEqual(h.feed(_NARR), _NARR, "用户说英文：一个字不拦")


class TestThreeChannels(unittest.TestCase):
    def setUp(self):
        self._orig = agent._open_with_retry
        agentturn._ZH["on"] = True

    def tearDown(self):
        agent._open_with_retry = self._orig
        agentturn._ZH["on"] = False

    def _anthropic(self, with_tool):
        lines = [
            _sse({"type": "message_start", "message": {"usage": {"input_tokens": 5, "output_tokens": 1}}}, "message_start"),
            _sse({"type": "content_block_start", "index": 0, "content_block": {"type": "text"}}, "content_block_start"),
            _sse({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": _NARR[:30]}}, "content_block_delta"),
            _sse({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": _NARR[30:]}}, "content_block_delta"),
            _sse({"type": "content_block_stop", "index": 0}, "content_block_stop"),
        ]
        if with_tool:
            lines += [
                _sse({"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": "t1", "name": "send_file"}}, "content_block_start"),
                _sse({"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": "{\"path\":\"a.md\"}"}}, "content_block_delta"),
                _sse({"type": "content_block_stop", "index": 1}, "content_block_stop"),
            ]
        lines += [_sse({"type": "message_delta", "delta": {"stop_reason": "tool_use" if with_tool else "end_turn"}, "usage": {"output_tokens": 9}}, "message_delta"),
                  _sse({"type": "message_stop"}, "message_stop")]
        agent._open_with_retry = lambda url, req, **kw: _FakeResp(lines)
        return _run(agent._one_anthropic_call("https://api.anthropic.invalid/v1/messages", "tok", "claude-x",
                                              [{"type": "text", "text": "sys"}], [{"role": "user", "content": "帮我发文件"}], allow_tools=True))

    def test_anthropic_interim_dropped_but_kept_for_model(self):
        evs, (text, calls, blocks) = self._anthropic(True)
        self.assertNotIn("Structure checks out", _shown(evs), "后面紧跟调工具的英文过渡话：不给用户看")
        self.assertEqual(text, "", "返回的正文也不带它")
        self.assertEqual(calls[0]["name"], "send_file")
        self.assertEqual(blocks[0], {"type": "text", "text": _NARR}, "模型自己的上下文里照留")

    def test_anthropic_final_answer_kept(self):
        evs, (text, _c, _b) = self._anthropic(False)
        self.assertEqual(_shown(evs), _NARR, "这次回复就此收尾：它就是答案，原样照发")
        self.assertEqual(text, _NARR)

    def test_openai_interim_dropped(self):
        lines = [
            _sse({"choices": [{"delta": {"content": _NARR}}]}),
            _sse({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "c1", "function": {"name": "send_file", "arguments": "{}"}}]}}]}),
            b"data: [DONE]\n\n",
        ]
        agent._open_with_retry = lambda url, req, **kw: _FakeResp(lines)
        evs, ret = _run(agent._one_openai_call("https://api.example.invalid/v1/chat/completions", "k", "m",
                                               [{"role": "user", "content": "帮我发文件"}], allow_tools=True))
        self.assertNotIn("Structure checks out", _shown(evs), "后面紧跟调工具的英文过渡话：不给用户看")
        self.assertNotIn("Structure checks out", ret[0], "返回的正文也不带它")
        self.assertEqual(ret[1][0]["name"], "send_file", "工具调用照常")



if __name__ == "__main__":
    unittest.main()
