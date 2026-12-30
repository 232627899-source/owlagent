# -*- coding: utf-8 -*-
"""系统内部令牌不外流（2026-09-27·自检深挖）：后端回调内部接口用的令牌只给引擎自己和子代理；
模型写的命令（run_command）、第三方 MCP 插件进程原先原样继承——一条命令就能拿着它绕过引擎自己的安全检查驱动内部接口。
钉死：① 这两类进程的环境里没有它；② 用户自己的环境变量一个不少；③ 引擎自己（内部回调）照旧拿得到。"""
import os
import unittest
from unittest import mock

from owlagent_engine import tools  # noqa: F401  先导 tools（真实加载顺序）
from owlagent_engine import mcp_client, procutil

SECRET = "tok-" + "9f3a7c1e5b" * 3


class TestPublicEnv(unittest.TestCase):
    def test_strips_only_the_internal_token(self):
        env = procutil.public_env({"OWLAGENT_INTERNAL_TOKEN": SECRET, "owlagent_internal_token": SECRET, "PATH": "C:\\bin", "MY_API_KEY": "用户自己的"})
        self.assertNotIn(SECRET, env.values())
        self.assertEqual(env.get("PATH"), "C:\\bin")
        self.assertEqual(env.get("MY_API_KEY"), "用户自己的", "用户自己的环境变量一个不动")

    def test_default_base_is_a_copy(self):
        with mock.patch.dict(os.environ, {"OWLAGENT_INTERNAL_TOKEN": SECRET}):
            env = procutil.public_env()
            self.assertNotIn("OWLAGENT_INTERNAL_TOKEN", env)
            self.assertEqual(os.environ.get("OWLAGENT_INTERNAL_TOKEN"), SECRET, "引擎自己照旧拿得到（内部回调要用）")


class TestShellAndPlugins(unittest.TestCase):
    def test_run_command_cannot_see_it(self):
        with mock.patch.dict(os.environ, {"OWLAGENT_INTERNAL_TOKEN": SECRET}):
            cmd = "echo [%OWLAGENT_INTERNAL_TOKEN%]" if os.name == "nt" else "echo [$OWLAGENT_INTERNAL_TOKEN]"
            out = tools._run_shell(cmd, {})
        text = out["text"] if isinstance(out, dict) else str(out)
        self.assertNotIn(SECRET, text, "模型写的命令拿不到系统内部令牌")
        self.assertIn("[", text, "命令照常跑了")

    def test_mcp_plugin_env_has_no_token(self):
        # 走插件真正起进程的那条路（McpStdioClient.start），截下交给子进程的环境——别在测试里照抄一遍拼环境那行
        seen = {}

        def fake_popen(argv, **kw):
            seen["env"] = kw.get("env")
            raise FileNotFoundError("stub")

        with mock.patch.dict(os.environ, {"OWLAGENT_INTERNAL_TOKEN": SECRET}), \
                mock.patch.object(mcp_client.subprocess, "Popen", side_effect=fake_popen):
            with self.assertRaises(mcp_client.McpError):
                mcp_client.McpStdioClient("some-plugin", env={"PLUGIN_OPT": "1"}).start()
        env = seen["env"]
        self.assertNotIn("OWLAGENT_INTERNAL_TOKEN", {k.upper() for k in env}, "第三方插件进程拿不到系统内部令牌")
        self.assertNotIn(SECRET, env.values())
        self.assertEqual(env.get("PLUGIN_OPT"), "1", "插件自己的配置照旧并进去")
        self.assertIn("PATH", {k.upper() for k in env}, "用户的 PATH 这类照旧在")


if __name__ == "__main__":
    unittest.main()
