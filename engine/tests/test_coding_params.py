# -*- coding: utf-8 -*-
"""门禁：引擎「消费编程参数」铁律——编程链下发时真用各家编程档（温度/思考/推理强度），而对话链逐字节不变。

背景（用户 2026-06-20）：编程和对话的大模型配置方式不同。后端 buildCodingProviders 按
models/coding-profile.ts 给「编程链」每个 provider 挂上 codingFamily/codingTemperature/
codingPreferThinking/codingReasoning。引擎这一层负责「下发时真用上」，且必须**纯增量**：
普通对话 provider 没有这些键 → 一切照旧、与现状逐字节一致。

这张门禁两个方向都钉死：
  ① 编程链生效：DeepSeek/Kimi/MiniMax 等下发对值温度；Claude 把思考档提到不低于 high。
  ② 对话链零变化：没有编程档的 provider，温度照旧不下发、推理/思考档照旧原样（谁日后把编程逻辑
     漏到对话路径上，当场红灯）。

全程离线：纯函数直接验；涉及网络的只 mock 掉 `_open_with_retry` / `_one_*_call`，绝不真连模型。
"""
import json
import unittest

from owlagent_engine import agent


# ============== ① 纯函数：编程档判定与提档 ==============
class TestCodingParamHelpers(unittest.TestCase):
    def _coding(self, family="deepseek", temperature=0, prefer=False):
        """造一个「编程链」provider（带编程档）。"""
        return {
            "type": "openai-compatible", "baseURL": "https://api.deepseek.com/v1",
            "apiKey": "K", "model": "deepseek-chat",
            "codingFamily": family, "codingTemperature": temperature,
            "codingPreferThinking": prefer, "codingReasoning": temperature is None,
        }

    def _chat(self):
        """造一个普通「对话链」provider（无编程档）。"""
        return {"type": "openai-compatible", "baseURL": "https://api.deepseek.com/v1",
                "apiKey": "K", "model": "deepseek-chat"}

    def test_is_coding_provider(self):
        self.assertTrue(agent._is_coding_provider(self._coding()))
        self.assertFalse(agent._is_coding_provider(self._chat()))  # 对话链：无 codingFamily
        self.assertFalse(agent._is_coding_provider(None))
        self.assertFalse(agent._is_coding_provider("not-a-dict"))

    def test_coding_temperature_chat_provider_is_none(self):
        """对话链：永远不下发温度（与现状逐字节一致）。"""
        self.assertIsNone(agent._coding_temperature(self._chat()))

    def test_coding_temperature_values(self):
        """编程链各家对值：DeepSeek/豆包 0、MiniMax 0.1、Kimi 0.6——0 是合法值不能被当空丢。"""
        self.assertEqual(agent._coding_temperature(self._coding("deepseek", 0)), 0)
        self.assertEqual(agent._coding_temperature(self._coding("doubao", 0)), 0)
        self.assertEqual(agent._coding_temperature(self._coding("minimax", 0.1)), 0.1)
        self.assertEqual(agent._coding_temperature(self._coding("kimi", 0.6)), 0.6)

    def test_coding_temperature_reasoning_and_member_is_none(self):
        """推理模型编程温度＝null → 绝不下发（下了会被拒/报错）。"""
        self.assertIsNone(agent._coding_temperature(self._coding("deepseek", None)))
        self.assertIsNone(agent._coding_temperature(self._coding("anthropic", None)))

    def test_coding_temperature_bool_guard(self):
        """防御：bool 是 int 子类，True/False 绝不能被当温度数值下发。"""
        self.assertIsNone(agent._coding_temperature(self._coding("deepseek", True)))
        self.assertIsNone(agent._coding_temperature(self._coding("deepseek", False)))

    def test_bump_effort_to_floor_anthropic_ladder(self):
        """Anthropic 档（off<low<medium<high<extra<max）：低于 high 提到 high，extra/max 原样尊重。"""
        order = agent._ANTHROPIC_EFFORT_ORDER
        self.assertEqual(agent._bump_effort_to_floor("low", "high", order), "high")
        self.assertEqual(agent._bump_effort_to_floor(None, "high", order), "high")
        self.assertEqual(agent._bump_effort_to_floor("extra", "high", order), "extra")  # 不下压
        self.assertEqual(agent._bump_effort_to_floor("max", "high", order), "max")      # 不下压

    def test_coding_anthropic_effort_gating(self):
        """Claude 编程：偏思考 → 把思考档提到不低于 high（轻档默认不思考，编程要开）；对话链原样。"""
        member = {"type": "anthropic", "codingFamily": "anthropic", "codingPreferThinking": True}
        self.assertEqual(agent._coding_anthropic_effort(member, None), "high")   # None(轻档不思考) → high(开思考)
        self.assertEqual(agent._coding_anthropic_effort(member, "max"), "max")   # 尊重更高
        chat = {"type": "anthropic"}  # 对话链
        self.assertIsNone(agent._coding_anthropic_effort(chat, None))            # 原样不动（仍不思考）
        self.assertEqual(agent._coding_anthropic_effort(chat, "low"), "low")     # 原样不动


# ============== ② /chat/completions 真实下发体：温度只在编程链出现 ==============
class _FakeResp:
    """假流式响应：实现 with + 可迭代，喂一行 [DONE] 让 _one_openai_call 立刻收尾、绝不真连网。"""

    def __init__(self, lines):
        self._lines = lines

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def __iter__(self):
        return iter(self._lines)


class TestCodingPayloadInjection(unittest.TestCase):
    """钉死 _one_openai_call 的请求体：有编程温度才带 temperature，没有就一个字节都不多带。"""

    def setUp(self):
        self.captured = {}
        self._orig = agent._open_with_retry

        def fake_open(url, req, timeout=120, tries=12):
            self.captured["body"] = json.loads(req.data.decode("utf-8"))
            return _FakeResp([b"data: [DONE]\n"])

        agent._open_with_retry = fake_open

    def tearDown(self):
        agent._open_with_retry = self._orig

    def _run(self, **kw):
        gen = agent._one_openai_call("https://api.deepseek.com/v1/chat/completions",
                                     "K", "deepseek-chat", [{"role": "user", "content": "hi"}], **kw)
        list(gen)  # 驱动生成器跑完（事件无所谓，只要拿到下发体）
        return self.captured["body"]

    def test_coding_temperature_zero_is_sent(self):
        """编程温度 0（DeepSeek/豆包）必须真带进下发体——0 是合法值，不能被当空丢。"""
        body = self._run(temperature=0)
        self.assertIn("temperature", body)
        self.assertEqual(body["temperature"], 0)

    def test_coding_temperature_value_is_sent(self):
        """编程温度 0.6（Kimi）原值下发。"""
        body = self._run(temperature=0.6)
        self.assertEqual(body["temperature"], 0.6)

    def test_chat_no_temperature_byte_for_byte(self):
        """对话链（不传 temperature）：下发体里绝不出现 temperature 键——与现状逐字节一致。"""
        body = self._run()
        self.assertNotIn("temperature", body)


# ============== ③ 循环接线：_loop_* 真把编程档喂给了底层调用 ==============
class TestCodingLoopWiring(unittest.TestCase):
    """钉死接线：编程链跑 _loop_anthropic 时，提档后的 effort 真传到了底层调用；
    对话链则原样。防日后重构把那行提档悄悄删掉而纯函数门禁照样绿。"""

    def setUp(self):
        self.captured = {}
        self._orig_anth = agent._one_anthropic_call

        def stub_anth(*args, **kwargs):
            self.captured["effort"] = kwargs.get("effort")
            if False:  # 让本函数成为生成器（含 yield 语法），但永不真 yield
                yield
            return ("", [], [])

        agent._one_anthropic_call = stub_anth

    def tearDown(self):
        agent._one_anthropic_call = self._orig_anth

    def _drive(self, loop_gen):
        # 跑一轮：底层桩返回无工具 → 收尾兜底（非文档请求即静默）→ 收摊。
        # 底层桩返回 ("", [])＝一个字都没吐——T112 起这就是「空回复」，循环会抛 _Recoverable 交回退链换模型。
        # 本组用例只关心「提档后的 effort 有没有真传下去」，把这条预期内的收尾吞掉即可。
        try:
            list(loop_gen)
        except agent._Recoverable:
            pass

    def test_anthropic_loop_bumps_coding_effort_to_high(self):
        """Claude 编程链：对话默认轻档不思考（effort 无），编程跑时提到 high（开扩展思考）。"""
        provider = {"type": "anthropic", "baseURL": "https://api.anthropic.com/v1",
                    "apiKey": "K", "model": "claude-opus-4-7",
                    "codingFamily": "anthropic", "codingPreferThinking": True}
        self._drive(agent._loop_anthropic(provider, "sys", [{"role": "user", "content": "hi"}]))
        self.assertEqual(self.captured["effort"], "high")

    def test_anthropic_loop_chat_effort_untouched(self):
        """对话链：无 effort（轻档不思考）原样传 None，绝不被编程逻辑动到。"""
        provider = {"type": "anthropic", "baseURL": "https://api.anthropic.com/v1",
                    "apiKey": "K", "model": "claude-opus-4-7"}
        self._drive(agent._loop_anthropic(provider, "sys", [{"role": "user", "content": "hi"}]))
        self.assertIsNone(self.captured["effort"])


if __name__ == "__main__":
    unittest.main()
