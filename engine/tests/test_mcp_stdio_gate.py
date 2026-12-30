# -*- coding: utf-8 -*-
"""门禁：MCP 本地进程（stdio）高危门·引擎侧第二道闸（T101·升级方案 W10·2026-09-04）。

为什么非钉不可：「本地进程 MCP」＝在本机真起一个进程。后端已按「可启动命令白名单 / 管理员 / 编程功能权限」
判过一次，只给放行的条目附 `stdio_permitted=True` 下发；但只靠一道闸，后端哪天漏一处（新调用方忘传 auth、
payload 被改写）就全线洞开。引擎这一侧再判一次，才是真正的纵深防御：

  ① 未放行 且 本回合没授「编程功能」（_ALLOW_SHELL=False）→ **一次 Popen 都不许发生**，status 如实回「需管理员启用」；
  ② 放行（stdio_permitted=True）→ 照常连、照常把工具暴露给模型（能力一点没少）；
  ③ 没带 stdio_permitted 但本回合已授「编程功能」→ 放行（那种账号本来就能跑命令起进程，MCP 不该更严）；
  ④ env 注入闸：NODE_OPTIONS / PYTHONSTARTUP 等「启动瞬间就执行别的代码」的键一律剥掉；
  ⑤ ★铁律 0 两全解：PATH / PYTHONPATH **不拒**——给 MCP server 补查找路径是正当能力，
     改走「进程自身的值在前、用户填的值在后」的追加合并：扩展查找路径保住，劫持 node/python 被堵死。

每条用例末尾复位 stop_mcp() + set_shell(False)，绝不污染同套件其它用例。
"""
import os
import unittest
from unittest import mock

from owlagent_engine import tools as T
from owlagent_engine.mcp_client import _merge_mcp_env


def _cfg(**over):
    base = {"id": "m1", "name": "文件系统", "transport": "stdio", "command": "npx", "args": ["-y", "server"]}
    base.update(over)
    return base


class McpStdioGateTest(unittest.TestCase):
    def tearDown(self):
        T.stop_mcp()
        T.set_shell(False)

    # ① 未放行 + 没授编程功能 → 一次进程都不起
    def test_not_permitted_never_spawns(self):
        T.set_shell(False)
        with mock.patch("subprocess.Popen") as popen:
            status = T.set_mcp_servers([_cfg(stdio_permitted=False)])
        self.assertFalse(popen.called, "未放行的 stdio 条目绝不许起进程（一次都不行）")
        self.assertEqual(len(status), 1)
        self.assertIs(status[0]["ok"], False)
        self.assertIn("需管理员启用", status[0]["error"], "被挡时要如实回话，绝不静默跳过")
        self.assertEqual(T._MCP_SPECS, [], "被挡的服务不该有任何工具暴露给模型")

    # 字段缺失（老 payload / 被改写）同样视为未放行——默认拒，绝不「没写就当放行」
    def test_missing_flag_defaults_to_deny(self):
        T.set_shell(False)
        with mock.patch("subprocess.Popen") as popen:
            status = T.set_mcp_servers([_cfg()])
        self.assertFalse(popen.called, "没带 stdio_permitted 就默认拒（默认安全）")
        self.assertIn("需管理员启用", status[0]["error"])

    # ② 放行 → 照常连、照常列工具（能力一点没少）
    def test_permitted_starts_and_registers_tools(self):
        T.set_shell(False)
        with mock.patch("owlagent_engine.mcp_client.McpStdioClient") as cls:
            inst = cls.return_value
            inst.list_tools.return_value = [{"name": "demo_probe_tool", "description": "演示工具", "inputSchema": {"type": "object", "properties": {}}}]
            status = T.set_mcp_servers([_cfg(stdio_permitted=True)])
        self.assertTrue(inst.start.called, "放行的条目必须照常起进程握手")
        self.assertIs(status[0]["ok"], True)
        self.assertEqual(status[0]["toolCount"], 1)
        self.assertIn("demo_probe_tool", [s["name"] for s in T._MCP_SPECS], "工具要真暴露给模型")

    # ③ 本回合已授「编程功能」→ 即便没带 stdio_permitted 也放行（那种账号本来就能起进程）
    def test_shell_granted_turn_is_allowed(self):
        T.set_shell(True)
        with mock.patch("owlagent_engine.mcp_client.McpStdioClient") as cls:
            cls.return_value.list_tools.return_value = []
            status = T.set_mcp_servers([_cfg(stdio_permitted=False)])
        self.assertIs(status[0]["ok"], True, "★ 已授编程功能的回合不许被这道门卡住（那是弱化能力）")

    # ④ env 注入键一律剥掉
    def test_merge_env_strips_injection_keys(self):
        out = _merge_mcp_env(
            {"PATH": "/usr/bin"},
            {"NODE_OPTIONS": "--require /tmp/x.js", "PYTHONSTARTUP": "/tmp/y.py", "LD_PRELOAD": "/tmp/z.so", "API": "k"},
        )
        for bad in ("NODE_OPTIONS", "PYTHONSTARTUP", "LD_PRELOAD"):
            self.assertNotIn(bad, out, f"{bad} 只能用来在启动瞬间执行别的代码，必须剥掉")
        self.assertEqual(out["API"], "k", "普通环境变量原样透传（不许误伤）")

    # ⑤ ★PATH / PYTHONPATH：追加合并——系统值在前不可劫持，用户值仍在能力保住
    def test_merge_env_keeps_path_capability(self):
        out = _merge_mcp_env({"PATH": "/usr/bin"}, {"PATH": "/opt/bin"})
        self.assertEqual(out["PATH"], "/usr/bin" + os.pathsep + "/opt/bin", "★ 系统路径必须在前（劫持 node/python 被堵死）、用户段仍在（扩展能力保住）")
        out2 = _merge_mcp_env({}, {"PYTHONPATH": "/opt/py"})
        self.assertEqual(out2["PYTHONPATH"], "/opt/py", "进程本来没有这个键时，用户值原样生效")
        # 大小写不敏感：Windows 上常见 Path
        out3 = _merge_mcp_env({"Path": "C:" + os.sep + "sys"}, {"PATH": "C:" + os.sep + "mine"})
        self.assertEqual(out3["Path"], "C:" + os.sep + "sys" + os.pathsep + "C:" + os.sep + "mine", "同一个键不许分裂成两份")
        self.assertNotIn("PATH", out3, "★ 绝不能既留 Path 又新增一个 PATH（Windows 上会各写一半、查找路径反而错乱）")


if __name__ == "__main__":
    unittest.main()
