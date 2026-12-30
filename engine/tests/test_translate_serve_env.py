# -*- coding: utf-8 -*-
"""门禁：常驻翻译长工的**代理逐行跟随**（T114·2026-09-05）。

真机形态：翻译长工是常驻的（省掉每句一次约 2.5 秒的冷启动），可它 spawn 时的 env 起来就冻住了——
用户在设置页把代理改了，不重启后端，这个长工永远还用旧代理，翻译一直连不上却查不出原因。
修法与 chat-serve 同一套（**别另发明写法**）：每行 payload 都可带 `_env`，逐行应用；
上一行下发、这一行没有的键当场回收（防环境泄漏）。

另钉一条真机血泪的回归钉：这个循环必须用 `sys.stdin.readline()`，**绝不能**写成 `for line in sys.stdin`——
迭代器会预读缓冲，请求行憋在缓冲里不处理，下一句进来才把上一句冲出来（表现为「不说下一句，上一句一直显示翻译中」）。
"""
import io
import json
import os
import unittest
from unittest import mock

from owlagent_engine import cli_voice


class TestTranslateServeEnv(unittest.TestCase):
    def setUp(self):
        self._old = os.environ.get("OWLAGENT_PROXY")
        os.environ.pop("OWLAGENT_PROXY", None)

    def tearDown(self):
        if self._old is None:
            os.environ.pop("OWLAGENT_PROXY", None)
        else:
            os.environ["OWLAGENT_PROXY"] = self._old

    def _run_lines(self, lines):
        """在同进程里把 translate-serve 的 stdin 循环真跑一遍；每行处理后记下当时的 OWLAGENT_PROXY。"""
        seen = []

        def fake_translate(req, on_delta=None):
            seen.append(os.environ.get("OWLAGENT_PROXY"))
            return "", "没有可用的翻译模型"  # 无 providers 本就报错；本用例只关心 env 的应用与回收

        payload = "".join(json.dumps(x, ensure_ascii=False) + "\n" for x in lines)
        with mock.patch.object(cli_voice, "sys") as fake_sys, \
             mock.patch.object(cli_voice, "_do_translate", side_effect=fake_translate), \
             mock.patch.object(cli_voice, "_emit", lambda ev: None):
            fake_sys.stdin = io.StringIO(payload)
            cli_voice.cmd_translate_serve(None)
        return seen

    def test_env_applied_then_recycled(self):
        seen = self._run_lines([
            {"_env": {"OWLAGENT_PROXY": "http://127.0.0.1:7890"}, "providers": [], "text": "hi"},
            {"providers": [], "text": "hi"},  # 这一行没带该键 → 必须回收，绝不留着旧代理
        ])
        self.assertEqual(seen, ["http://127.0.0.1:7890", None], "第一行即时生效、第二行缺键即回收（与 chat-serve 同一套写法）")

    def test_bad_json_line_does_not_kill_worker(self):
        """坏行只报错、绝不把常驻长工带死（后面的行照跑）。"""
        with mock.patch.object(cli_voice, "sys") as fake_sys, \
             mock.patch.object(cli_voice, "_do_translate", return_value=("好", None)), \
             mock.patch.object(cli_voice, "_emit") as emit:
            fake_sys.stdin = io.StringIO('not-json\n{"providers": [], "text": "hi"}\n')
            cli_voice.cmd_translate_serve(None)
        kinds = [c.args[0].get("type") for c in emit.call_args_list]
        self.assertIn("error", kinds, "坏行如实报错")
        self.assertIn("result", kinds, "后面的正常行照跑（进程没被带死）")

    def test_readline_loop_not_iterator(self):
        """回归钉（2026-08-05 真机血泪）：必须 readline，绝不能 for line in sys.stdin（迭代器预读缓冲会卡住一句）。"""
        fp = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                          "owlagent_engine", "cli_voice.py")
        with io.open(fp, encoding="utf-8") as f:
            src = f.read()
        body = src[src.index("def cmd_translate_serve"):]
        body = body[: body.index("\ndef ", 10)]
        self.assertIn("sys.stdin.readline()", body)
        self.assertNotIn("for line in sys.stdin:", body)  # 带冒号＝真代码（docstring 里那句提醒不算）
        self.assertIn("applied_env - set(env_patch)", body, "上一行下发、这一行没有的键必须回收（防环境泄漏）")


if __name__ == "__main__":
    unittest.main()
