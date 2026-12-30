# -*- coding: utf-8 -*-
"""实时翻译子命令（用户 2026-08-04 明令·独立功能「打开麦克风说话，实时显示翻译后的文字」）：
中英互译缺省规则（中文→English、其它→中文）/指定目标语言/没配模型如实报错/空文本早拦。
快速链路（2026-08-05「翻译速度太慢了」实测一句话 15~49 秒）：推理型模型压低推理档
（DeepSeek 系 reasoning_effort=low、火山方舟 thinking=disabled），不走的 digest 提炼命门。"""
import io
import json
import sys
import unittest

from owlagent_engine import cli

_PROVS = [{"type": "openai", "baseURL": "http://127.0.0.1:1", "apiKey": "k", "model": "m"}]


def run_cli(payload):
    old_in, old_out = sys.stdin, sys.stdout
    buf = io.StringIO()
    sys.stdin = io.StringIO(json.dumps(payload, ensure_ascii=False))
    sys.stdout = buf
    try:
        cli.cmd_translate(None)
    finally:
        sys.stdin, sys.stdout = old_in, old_out
    return [json.loads(l) for l in buf.getvalue().strip().splitlines() if l.strip()]


class TestCliTranslate(unittest.TestCase):
    def setUp(self):
        self._orig = cli._translate_complete
        self.seen = {}

        def fake(provs, system, user, timeout=45, req_target_hint="", on_delta=None):
            self.seen["system"] = system
            self.seen["user"] = user
            return '"Welcome to visit our factory"'

        cli._translate_complete = fake

    def tearDown(self):
        cli._translate_complete = self._orig

    def test_auto_direction_cn_to_en(self):
        evs = run_cli({"providers": _PROVS, "text": "欢迎来我们工厂参观"})
        res = [e for e in evs if e.get("type") == "result"]
        self.assertEqual(res[0]["data"]["text"], "Welcome to visit our factory", "只回译文（引号剥掉）")
        self.assertIn("原文是中文就翻译成 English", self.seen["system"], "缺省必须中英互译")
        self.assertIn("欢迎来我们工厂参观", self.seen["user"])

    def test_explicit_target(self):
        run_cli({"providers": _PROVS, "text": "hello", "target": "中文"})
        self.assertIn("把原文翻译成中文", self.seen["system"], "指定目标语言必须照走")

    def test_no_providers_and_empty_text(self):
        evs = run_cli({"text": "hello"})
        self.assertEqual(evs[0]["type"], "error")
        self.assertIn("还没配好对话模型", evs[0]["error"], "没配模型如实报错、绝不拿原文冒充译文")
        evs2 = run_cli({"providers": _PROVS, "text": "   "})
        self.assertEqual(evs2[0]["type"], "error")
        self.assertIn("没有要翻译的内容", evs2[0]["error"])

    def test_empty_translation_is_error(self):
        cli._translate_complete = lambda provs, system, user, timeout=45, req_target_hint="", on_delta=None: ""
        evs = run_cli({"providers": _PROVS, "text": "hello"})
        self.assertEqual(evs[0]["type"], "error")
        self.assertIn("稍后再试", evs[0]["error"])


class TestTranslateFastPath(unittest.TestCase):
    """快速链路：推理型模型压低推理档（用户 2026-08-05「翻译速度太慢了」实测一句话 15~49 秒）。"""

    def test_effort_params_injected_per_vendor(self):
        import inspect
        src = inspect.getsource(cli._translate_complete)
        self.assertIn('"reasoning_effort"', src, "DeepSeek 系必须压 reasoning_effort=low")
        self.assertIn('"low"', src)
        self.assertIn('"thinking"', src, "火山方舟必须带 thinking=disabled")
        self.assertIn('"disabled"', src)
        self.assertIn("volces.com", src, "方舟开关只认火山地址、别家绝不乱塞")

    def test_fallback_to_next_provider(self):
        # 第一家不可达（127.0.0.1:1）→ 必须回退到第二家出字
        calls = []

        class _FakeResp:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return json.dumps({"choices": [{"message": {"content": "你好"}}]}).encode("utf-8")

        class _FakeOpener:
            def open(self, req, timeout=45):
                calls.append(req.full_url)
                if req.full_url.startswith("http://127.0.0.1:1/"):
                    raise ConnectionRefusedError()
                return _FakeResp()

        from owlagent_engine import net as _net
        old_opener = _net.build_opener
        _net.build_opener = lambda url, **kw: _FakeOpener()
        try:
            out = cli._translate_complete(
                [{"baseURL": "http://127.0.0.1:1", "apiKey": "x", "model": "deepseek-v4-pro"},
                 {"baseURL": "http://reachable", "apiKey": "x", "model": "m"}],
                "sys", "user")
        finally:
            _net.build_opener = old_opener
        self.assertEqual(out, "你好", "第一家失败必须回退到第二家出字")
        self.assertEqual(calls, ["http://127.0.0.1:1/chat/completions", "http://reachable/chat/completions"])


class TestTranslateServe(unittest.TestCase):
    """常驻翻译工（用户 2026-08-05「翻译速度太慢了」实测冷启动 2.5s/句）：stdin 逐行进、逐行出，进程常驻。"""

    def setUp(self):
        self._orig = cli._translate_complete
        self.calls = []

        def fake(provs, system, user, timeout=45, req_target_hint="", on_delta=None):
            self.calls.append(user)
            return "译文" + str(len(self.calls))

        cli._translate_complete = fake

    def tearDown(self):
        cli._translate_complete = self._orig

    def test_serve_processes_lines_in_order(self):
        lines = "\n".join([
            json.dumps({"providers": _PROVS, "text": "你好"}, ensure_ascii=False),
            json.dumps({"providers": _PROVS, "text": "再见"}, ensure_ascii=False),
            "不是JSON",
        ])
        old_in, old_out = sys.stdin, sys.stdout
        buf = io.StringIO()
        sys.stdin = io.StringIO(lines)
        sys.stdout = buf
        try:
            cli.cmd_translate_serve(None)
        finally:
            sys.stdin, sys.stdout = old_in, old_out
        evs = [json.loads(l) for l in buf.getvalue().strip().splitlines() if l.strip()]
        self.assertEqual(len(evs), 3, "两行请求+一行坏行各回一行")
        self.assertEqual(evs[0]["data"]["text"], "译文1", "第一句按序回")
        self.assertEqual(evs[1]["data"]["text"], "译文2", "第二句按序回")
        self.assertEqual(evs[2]["type"], "error", "坏行如实报错、不连累其它行")


if __name__ == "__main__":
    unittest.main()
