# -*- coding: utf-8 -*-
"""门禁：篇18 §7.9「最高危能力按权限暴露」——run_command / 浏览器 / 写文件 这些工具，
**默认绝不出现在交给模型的工具清单里**，只有后端明确授予（管理员·网页对话）才暴露。

为什么非钉不可：是否暴露某个工具，全靠 _gate_ok(t) 这**唯一一处**按 t['gated'] 标记查对应开关。
一旦有人重构把 _gate_ok 改成恒真、把某个危险工具的 'gated' 标记漏写、或把默认开关从关改成开，
run_command 就会**悄悄**出现在每一条对话里——包括微信网关、定时任务这些无人值守通道、以及没被授权的普通用户，
而且**不会有任何报警**（模型那头多了个能跑命令的工具，产品外面根本看不出来）。这是最隐蔽的安全回归。

这张门禁离线、确定、零副作用，钉死四件事：
  ① 默认（什么都没授予）＝锁死：run_command/browser/write_file/edit_file/delete_file 都不在 openai/responses 两套工具清单里；
  ② 无 gated 标记的普通工具始终暴露（证明门禁只拦危险工具、不误伤正常能力）；
  ③ 授予即暴露、收回即消失（可逆、按开关精确控制）；各权限位互不串：只开 shell 不会顺带把浏览器/写文件放出来；
  ④ 每个危险工具都**确实带着** gated 标记——标记一旦被漏写，_gate_ok 对它就返回恒真、那条危险工具会无视开关永远暴露。

全程无模型、无网络、无子进程。改动的是模块级开关，setUp 先快照、tearDown 原样还原，绝不污染其它用例。
"""
import unittest

from owlagent_engine import tools


# 受 gated 权限位保护的「会动电脑」的高危工具——默认都不该暴露给模型
DANGEROUS = ["run_command", "browser", "write_file", "edit_file", "edit_document", "delete_file"]


def _spec_names(specs):
    """从工具规格里取出工具名。两套接口结构不同：openai 在 function.name、responses 在顶层 name，这里都认。"""
    out = set()
    for s in specs:
        if not isinstance(s, dict):
            continue
        fn = s.get("function")
        if isinstance(fn, dict) and fn.get("name"):
            out.add(fn["name"])
        elif s.get("name"):
            out.add(s["name"])
    return out


def _exposed_names():
    """当前暴露给模型的工具名（openai ∪ responses——任一套放出来就算暴露，口径从严）。"""
    return _spec_names(tools.tool_specs_openai()) | _spec_names(tools.tool_specs_responses())


class TestToolExposureGate(unittest.TestCase):
    def setUp(self):
        # 快照所有相关开关，结束时原样还原（这些是模块级全局，绝不能把状态漏给别的用例）。
        self._snap = {
            "shell": tools._ALLOW_SHELL,
            "browser": tools._ALLOW_BROWSER,
            "fs_read": tools._ALLOW_FS_READ,
            "fs_write": tools._ALLOW_FS_WRITE,
        }
        # 每例从「干净·全关」开始，等价于一条刚进来、还没授予任何高危权限的对话。
        tools.set_shell(False)
        tools.set_browser(False)
        tools.set_fs_read(False)
        tools.set_fs_write(False)

    def tearDown(self):
        tools.set_shell(self._snap["shell"])
        tools.set_browser(self._snap["browser"])
        tools.set_fs_read(self._snap["fs_read"])
        tools.set_fs_write(self._snap["fs_write"])

    # ① 默认锁死：什么都没授予时，危险工具一个都不暴露（外部通道/无人值守/未授权用户拿到的就是这个状态）
    def test_default_locked_down(self):
        exposed = _exposed_names()
        for name in DANGEROUS:
            self.assertNotIn(
                name, exposed,
                f"默认（未授予任何高危权限）状态下，危险工具 {name!r} 绝不能出现在交给模型的工具清单里",
            )

    # ② 不误伤：无 gated 标记的普通工具应始终暴露（证明门禁只拦带标记的危险工具、不是把所有工具都拦了）
    def test_ungated_tools_always_present(self):
        exposed = _exposed_names()
        ungated = [n for n, t in tools.TOOLS.items() if not t.get("gated")]
        self.assertTrue(ungated, "应存在一批无 gated 标记的普通工具（一个都没有说明 TOOLS 结构变了、需同步本门禁）")
        for name in ungated:
            self.assertIn(name, exposed, f"无 gated 标记的普通工具 {name!r} 应始终暴露——门禁误伤了正常能力")

    # ③ 授予 shell → run_command 出现；收回 → 又消失（精确、可逆，正是「按用户/角色授予才给」）
    def test_shell_grant_then_revoke(self):
        self.assertNotIn("run_command", _exposed_names(), "未授予时 run_command 必须不可见")
        tools.set_shell(True)
        self.assertIn("run_command", _exposed_names(), "授予 terminal 后 run_command 应暴露给模型")
        tools.set_shell(False)
        self.assertNotIn("run_command", _exposed_names(), "收回 terminal 后 run_command 应立刻从清单消失")

    # ④ 权限位互不串：只开 shell，绝不该把 browser / 写文件 一起放出来（每个高危能力各自独立授权）
    def test_grants_do_not_leak_across_capabilities(self):
        tools.set_shell(True)
        exposed = _exposed_names()
        self.assertIn("run_command", exposed)
        self.assertNotIn("browser", exposed, "只授予 terminal 绝不能顺带把浏览器放出来")
        self.assertNotIn("write_file", exposed, "只授予 terminal 绝不能顺带把写文件放出来")
        self.assertNotIn("edit_document", exposed, "只授予 terminal 绝不能顺带把编辑文档放出来")
        self.assertNotIn("delete_file", exposed, "只授予 terminal 绝不能顺带把删文件放出来")

    # ⑤ 写文件权限：开 fs_write → write/edit/delete 三件齐出；run_command / 浏览器仍关
    def test_fs_write_grant_exposes_write_trio_only(self):
        tools.set_fs_write(True)
        exposed = _exposed_names()
        for name in ["write_file", "edit_file", "edit_document", "delete_file"]:
            self.assertIn(name, exposed, f"授予写文件权限后 {name!r} 应暴露")
        self.assertNotIn("run_command", exposed, "授予写文件不该顺带把 run_command 放出来")
        self.assertNotIn("browser", exposed, "授予写文件不该顺带把浏览器放出来")

    # ⑥ 浏览器权限：开 browser → browser 工具出现
    def test_browser_grant(self):
        self.assertNotIn("browser", _exposed_names(), "未授予时浏览器不可见")
        tools.set_browser(True)
        self.assertIn("browser", _exposed_names(), "授予浏览器后 browser 工具应暴露")

    def test_run_tool_enforces_edit_document_gate(self):
        """执行层也必须拦住未授权的 edit_document，不能只在工具清单隐藏。"""
        original = tools.TOOLS["edit_document"]["execute"]
        try:
            tools.TOOLS["edit_document"]["execute"] = lambda args: "编辑已执行"
            denied, _ = tools.run_tool("edit_document", {"path": "x.md", "operations": []})
            self.assertIn("未开启或未授权", denied)
            tools.set_fs_write(True)
            allowed, _ = tools.run_tool("edit_document", {"path": "x.md", "operations": []})
            self.assertEqual(allowed, "编辑已执行")
        finally:
            tools.TOOLS["edit_document"]["execute"] = original

    # ⑦ 每个危险工具都**确实带着** gated 标记——标记被漏写，_gate_ok 就对它返回恒真、它会无视开关永远暴露
    def test_dangerous_tools_declare_gated_tag(self):
        expect = {
            "run_command": "shell",
            "write_file": "fs_write",
            "edit_file": "fs_write",
            "edit_document": "fs_write",
            "delete_file": "fs_write",
            "browser": "browser",
        }
        for name, tag in expect.items():
            t = tools.TOOLS.get(name)
            self.assertIsNotNone(t, f"工具 {name!r} 不在 TOOLS 里了——危险能力被改名/移走需同步本门禁")
            self.assertEqual(
                t.get("gated"), tag,
                f"危险工具 {name!r} 必须带 gated={tag!r}——漏了这标记，_gate_ok 会对它恒真、它就无视开关永远暴露给模型（最高危泄漏）",
            )


if __name__ == "__main__":
    unittest.main()
