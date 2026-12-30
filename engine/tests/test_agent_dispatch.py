# -*- coding: utf-8 -*-
"""门禁：网页对话 `_run_one` 的「选哪种通道就走哪个接口」派发铁律（chat 侧，digest 侧 TestCompleteDispatch 的孪生）。

Anthropic（API Key）走 Anthropic Messages 循环；普通兼容/Ollama 走 /chat/completions 循环。
把这张派发表钉成断言：日后谁重构 `_run_one`，若不慎把通道错接到别的循环（轻则失败重则错家计费），当场红灯。

全程离线：用桩生成器替掉两个 `_loop_*`，只认「路由到了哪个循环」，绝不真发任何网络请求。
"""
import unittest
from pathlib import Path

from owlagent_engine import agent


def _stub(label):
    """造一个「假对话循环」：只 yield 一个带标签的事件，证明 _run_one 把活交给了它。"""
    def _gen(provider, system_text, user_messages, **kw):
        # **kw 收下 system_parts 之类的新增可选参数：这条用例只验「路由到了哪条循环」，
        # 不该因为被测函数多带一个可选参数就红（C16 加 system_parts 时就是这么红的）。
        yield {"_routed_to": label}
    return _gen


class TestRunOneDispatch(unittest.TestCase):
    def setUp(self):
        self._orig = (agent._loop_anthropic, agent._loop_openai)
        agent._loop_anthropic = _stub("anthropic-messages")
        agent._loop_openai = _stub("openai-chat")

    def tearDown(self):
        agent._loop_anthropic, agent._loop_openai = self._orig

    def _route(self, ptype):
        provider = {"type": ptype, "baseURL": "https://x.example/v1", "apiKey": "K", "model": "m"}
        evs = list(agent._run_one(provider, "sys", [{"role": "user", "content": "hi"}]))
        return evs[0]["_routed_to"]

    def test_anthropic_routes_to_claude_messages_loop(self):
        """Anthropic（API Key）→ Anthropic Messages 循环（x-api-key 鉴权），绝不能被错接。"""
        self.assertEqual(self._route("anthropic"), "anthropic-messages")

    def test_openai_compatible_routes_to_openai_loop(self):
        """普通 OpenAI 兼容（DeepSeek/Qwen 等）→ /chat/completions 循环。"""
        self.assertEqual(self._route("openai-compatible"), "openai-chat")

    def test_ollama_routes_to_openai_loop(self):
        """本地 Ollama → /chat/completions 兼容循环。"""
        self.assertEqual(self._route("ollama"), "openai-chat")



class TestToolChipEmitSymmetry(unittest.TestCase):
    """门禁：「看得见 AI 在操作电脑」——每个被真正执行的工具调用，在**每条**协议循环里都必须
    成对发出 `tool`(开)+`tool_result`(闭) 事件，前端才会给用户摆出工具气泡。

    上一程的孪生门禁(regression.test.ts)只钉死「每个工具都**有**中文标签」；但「标签存在」≠「气泡会冒」——
    若日后有人重构某条 provider 循环、漏发了 tool/tool_result，那条通道下用户就**完全看不见** AI 在调工具
    （标签再全也没用）。这里从源码层钉死两条循环(openai-chat / anthropic-messages)的
    发射对称性：每个「会显示气泡的执行」(`out, side = run_tool`)都恰好被一对 tool/tool_result 包住。

    刻意用「关系式」而非写死数字：日后新增第 3 条 provider 循环只要照样成对发射就不会误红；
    但任一处漏发、或把 tool 与 tool_result 拆得不配对，计数立刻不等 → 当场红灯。
    `>= 2` 是地板：防正则/字面量被结构性改动打断成「零匹配」假绿（与标签门禁 ≥28 同一道防线）。

    注：`out, _ = run_tool`（make_document 空正文的静默重试，用户 2026-06-15 明确不刷错误气泡）
    本就**不**发气泡、属有意为之，不计入「会显示气泡的执行」，故不在对称性约束内。
    """

    def test_every_executed_tool_emits_a_visible_chip_pair_in_all_provider_loops(self):
        src = Path(agent.__file__).read_text(encoding="utf-8")
        n_tool = src.count('yield {"type": "tool", "name"')          # 气泡开：工具开始执行
        n_result = src.count('yield {"type": "tool_result", "name"')  # 气泡闭：工具执行完
        # 两条循环统一经 ToolOutcome 入口执行；每条调用都必须仍有一对可见气泡。
        n_visible = src.count("outcome = _execute_tool_outcome(")
        n_silent = src.count("out, _ = run_tool(")                    # 静默重试：有意不发气泡

        self.assertGreaterEqual(
            n_tool, 2,
            "两条 provider 循环(openai-chat/anthropic)各应有一处 tool 发射；"
            f"只数到 {n_tool} 处——多半是发射写法被改动、正则/字面量没匹配到（谨防假绿）",
        )
        self.assertEqual(
            n_tool, n_result,
            f"tool 发射({n_tool}处) 必须与 tool_result 发射({n_result}处) 一一配对——"
            "气泡只开不闭（或反之）会让某通道的工具调用显示不全/卡在『…运行中』",
        )
        self.assertEqual(
            n_visible, n_tool,
            f"每个会显示气泡的工具执行(out, side = run_tool：{n_visible}处) 都必须被一对 tool/tool_result"
            f"({n_tool}处) 包住——某条 provider 循环漏发，那条通道下用户就完全看不见 AI 在调工具",
        )
        self.assertGreaterEqual(
            n_silent, 1,
            "至少应保留 make_document 空正文的静默重试分支(out, _ = run_tool，有意不发错误气泡)；"
            "若数到 0，可能是该分支被误删或写法改动——需确认静默重试仍在",
        )


class TestFileDeliveryOtherProtocols(unittest.TestCase):
    def test_send_file_guard_preserves_protocol_returns_and_real_delivery(self):
        import json
        import os
        import tempfile
        from unittest import mock
        from owlagent_engine import tools

        for protocol, call_name in (("anthropic", "_one_anthropic_call"),):
            with self.subTest(protocol=protocol), tempfile.TemporaryDirectory(prefix="owl-delivery-protocol-") as root:
                previous_root = os.environ.get("OWLAGENT_FS_ROOT")
                previous_format = tools._VIDEO_FORMAT
                os.environ["OWLAGENT_FS_ROOT"] = root
                tools.set_video_format(None)
                Path(root, "delivery.mp4").write_bytes(b"video")
                script = [
                    ("两项都已经发下载卡了。", []),
                    ("", [{"id": "d1", "call_id": "d1", "name": "send_file", "arguments": '{"path":"delivery.mp4"}'}]),
                    ("文件已发送，可以下载。", []),
                ]
                def fake_model(*args, **kwargs):
                    text, calls = script.pop(0) if script else ("收尾", [])
                    def gen():
                        if text:
                            yield {"type": "text", "text": text}
                        if protocol == "anthropic":
                            blocks = ([{"type": "text", "text": text}] if text else []) + [
                                {"type": "tool_use", "id": c["id"], "name": c["name"], "input": json.loads(c["arguments"])} for c in calls
                            ]
                            return text, calls, blocks
                        return text, calls
                    return gen()
                try:
                    with mock.patch.object(agent, call_name, new=fake_model):
                        events = list(agent.run_agent([{
                            "type": protocol, "baseURL": "http://stub.invalid/v1", "apiKey": "stub", "model": "stub",
                        }], [{"role": "user", "content": "请实际调用工具 send_file，path 填 delivery.mp4"}]))
                finally:
                    if previous_root is None:
                        os.environ.pop("OWLAGENT_FS_ROOT", None)
                    else:
                        os.environ["OWLAGENT_FS_ROOT"] = previous_root
                    tools.set_video_format(previous_format)
                self.assertEqual([e.get("name") for e in events if e["type"] == "tool"], ["send_file"])
                self.assertTrue(any(e["type"] == "file" and e.get("name") == "delivery" for e in events))
                texts = "".join(e.get("text", "") for e in events if e["type"] == "text")
                self.assertNotIn("两项都已经发下载卡了", texts)
                self.assertIn("文件已发送，可以下载", texts)


if __name__ == "__main__":
    unittest.main()
