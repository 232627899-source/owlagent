# -*- coding: utf-8 -*-
"""门禁：篇18 §7.9/§7.10「读/写文件能力必须后端显式授予」——cli.cmd_chat 据 payload 决定是否把
read_file / write_file / delete_file 暴露给模型时，**绝不再随 allow_scheduling 顺带放出来**。

为什么非钉不可（这是最隐蔽的越权回归）：fs_read/fs_write 曾有一段「过渡期」回落写法——payload 没传
allow_fs_* 时回落到 allow_scheduling。当初假设「外部通道不开 scheduling 故安全」，但个人微信 / 官方网关
为了开放「AI 自建定时任务」恰恰把 allow_scheduling 置成了 true，于是回落把「读 / 写文件」顺带漏给了
**无人值守、且没有确认卡兜底**的外部通道——一条微信消息（或被注入的转发内容）就能让模型读任意本机文件
回传（泄密），甚至写 / 删文件。这与 shell「必须显式授予才开」的铁律不一致。本门禁把口子焊死。

做法（离线、确定、零网络）：**真驱动** cli.cmd_chat，喂典型外部通道 payload（开了 scheduling、没传
allow_fs_*），把 run_agent 换成假桩、在它被调用的一刻快照工具开关——证明：scheduling 开着也绝不顺带把
读 / 写文件放出来；只有显式 allow_fs_read / allow_fs_write 才分别打开对应能力（互不牵连）。providers 只是
占位，run_agent 被假桩拦下、根本不连模型。再加一条源码兜底，断言那两行取值不再以 allow_scheduling 作回落。
全程快照 / 还原 tools 模块级开关，绝不污染其它用例。
"""
import argparse
import contextlib
import inspect
import io
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

from owlagent_engine import cli, fsafety, tools


# 占位 provider：run_agent 被假桩拦下，这个地址永远不会被真的连接。
_DUMMY_PROVIDERS = [{"type": "openai", "baseURL": "http://127.0.0.1:1", "apiKey": "x", "model": "m"}]


def _drive_chat(extra):
    """以典型 payload 真跑 cli.cmd_chat（run_agent 换假桩、调用时快照工具开关），返回快照 dict。"""
    snap = {}

    def fake_run_agent(providers, messages, system, memory, skills):
        # 此刻 cmd_chat 已把 payload 里的 allow_* 全部应用到 tools 模块开关——快照之，随即返回空事件流（绝不连模型）。
        snap["fs_read"] = tools._ALLOW_FS_READ
        snap["fs_write"] = tools._ALLOW_FS_WRITE
        snap["shell"] = tools._ALLOW_SHELL
        return iter(())

    req = {"providers": _DUMMY_PROVIDERS, "messages": [{"role": "user", "content": "你好"}]}
    req.update(extra)
    orig = cli.run_agent
    cli.run_agent = fake_run_agent
    old_stdin = sys.stdin
    sys.stdin = io.StringIO(json.dumps(req))
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            cli.cmd_chat(argparse.Namespace())
    finally:
        cli.run_agent = orig
        sys.stdin = old_stdin
    return snap


class TestCliFsGating(unittest.TestCase):
    def setUp(self):
        # 快照安全相关开关，结束原样还原（模块级全局，绝不漏给别的用例）。
        self._snap = (
            tools._ALLOW_FS_READ,
            tools._ALLOW_FS_WRITE,
            tools._ALLOW_SHELL,
            tools._ALLOW_BROWSER,
        )
        tools.set_fs_read(False)
        tools.set_fs_write(False)
        tools.set_shell(False)
        tools.set_browser(False)

    def tearDown(self):
        tools.set_fs_read(self._snap[0])
        tools.set_fs_write(self._snap[1])
        tools.set_shell(self._snap[2])
        tools.set_browser(self._snap[3])
        # cmd_chat 顺带动过 scheduling / skill_creation 这些非安全全局——复位到安全基线，绝不污染其它用例。
        tools.set_scheduling(False)
        tools.set_skill_creation(False)

    # ① 外部通道典型 payload：开 scheduling/skill、但没传 allow_fs_* → 读/写文件一律不开（核心回归）
    def test_scheduling_does_not_leak_fs(self):
        snap = _drive_chat({"allow_scheduling": True, "allow_skill_creation": True})
        self.assertFalse(snap["fs_write"], "allow_scheduling 开着也绝不顺带暴露写文件（外部通道无人值守·越权泄漏）")
        self.assertFalse(snap["fs_read"], "allow_scheduling 开着也绝不顺带暴露读文件（防注入读任意文件回传）")
        self.assertFalse(snap["shell"], "run_command 本就该显式授予才开（顺带回归一下，绝不被 scheduling 带出来）")

    # ② 显式授予写文件 → 开；且不牵连读（各自独立）—— 网页对话按 terminal 权限走这条
    def test_explicit_fs_write_grant(self):
        snap = _drive_chat({"allow_fs_write": True})
        self.assertTrue(snap["fs_write"], "显式 allow_fs_write=true 必须打开写文件能力")
        self.assertFalse(snap["fs_read"], "只授写、不该顺带把读也打开（两个权限位各自独立）")

    # ③ 显式授予读文件 → 开；写仍关 —— 网页对话按 files 权限走这条
    def test_explicit_fs_read_grant(self):
        snap = _drive_chat({"allow_fs_read": True})
        self.assertTrue(snap["fs_read"], "显式 allow_fs_read=true 必须打开读文件能力")
        self.assertFalse(snap["fs_write"], "只授读、绝不顺带把写打开（写是更高的权限位）")

    # ④ 源码兜底：cmd_chat 里 set_fs_read/set_fs_write 的取值行不得再以 allow_scheduling 作回落、缺省必须 False
    def test_source_has_no_scheduling_fallback(self):
        from owlagent_engine import cli_chat as _cc  # 2026-08-24 cmd_chat 主体重构为 run_chat_payload（cmd_chat 变薄壳）
        src = inspect.getsource(_cc.run_chat_payload)
        for needle in ("set_fs_read(", "set_fs_write("):
            line = next((ln for ln in src.splitlines() if needle in ln and "req.get" in ln), None)
            self.assertIsNotNone(line, f"找不到 {needle} 的取值行（cli 结构变了需同步本门禁）")
            self.assertNotIn(
                "allow_scheduling", line,
                f"{needle} 绝不能再回落 allow_scheduling（否则开了定时任务的外部通道又会顺带拿到文件能力）",
            )
            self.assertIn("False", line, f"{needle} 缺省必须是 False（必须后端显式授予才开）")


# ====== T102：读路径也过能力层（未启用＝直通零回归；启用＝授予根之外一律拒） ======
class TestReadPathCapabilityLayer(unittest.TestCase):
    """RWR-S03 的能力卡此前只收「写」这一头：resolve_in_root 过 policy.check_path("write")，
    resolve_for_read 却直通——于是公开模式给普通同事下发的 fs 授予根对**读**形同虚设。
    这条钉死读这一头也收口，并同时钉死两件更要紧的事（铁律 0）：
      ① **未下发 permit ＝ 逐字节零回归**（本地桌面模式与管理员一字不变，本机文件照旧全权读）；
      ② 开了能力卡也**绝不把写关掉**——resolve_in_root 在授予根内照样通（本卡只收落点、不降能力）。"""

    def setUp(self):
        from owlagent_engine.tooling import policy as cp
        self.cp = cp
        self.saved_permit = cp._permit
        self.tmp = Path(tempfile.mkdtemp(prefix="owlagent-t102-read-"))
        self.ws = self.tmp / "workspace" / "conv-1"
        self.ws.mkdir(parents=True, exist_ok=True)
        (self.ws / "a.txt").write_text("hi", encoding="utf-8")
        self.outsider = self.tmp / "别人的"
        self.outsider.mkdir(parents=True, exist_ok=True)
        (self.outsider / "x.txt").write_text("hi", encoding="utf-8")
        self.saved_env = {k: os.environ.get(k) for k in ("OWLAGENT_APP_DATA", "OWLAGENT_DATA_ROOTS")}
        os.environ["OWLAGENT_APP_DATA"] = str(self.tmp)
        os.environ.pop("OWLAGENT_DATA_ROOTS", None)

    def tearDown(self):
        import shutil
        self.cp.set_permit(self.saved_permit if isinstance(self.saved_permit, dict) else None)
        for k, v in self.saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _grant_ws(self):
        self.cp.set_permit({
            "expires_at": time.time() * 1000 + 600_000,
            "fs": {"enabled": True, "roots": [str(self.ws)], "actions": ["read", "write"]},
            "net": {"enabled": False, "allow_domains": []},
            "procs": {"enabled": False, "allowed": []},
        })

    def test_no_permit_is_passthrough(self):
        # 零回归哨兵：没下发 permit（本地模式 / 管理员）＝读哪儿都照旧
        self.cp.set_permit(None)
        out = fsafety.resolve_for_read(str(self.outsider / "x.txt"))
        self.assertTrue(str(out).endswith("x.txt"), "未启用能力层时读路径必须直通（本地能力分毫不减）")

    def test_permit_scopes_read_to_granted_roots(self):
        self._grant_ws()
        out = fsafety.resolve_for_read(str(self.ws / "a.txt"))
        self.assertTrue(str(out).endswith("a.txt"), "授予根内的文件必须照常读得到")
        with self.assertRaises(fsafety.SafetyError):
            fsafety.resolve_for_read(str(self.outsider / "x.txt"))

    def test_permit_still_refuses_data_root_libraries(self):
        self._grant_ws()
        with self.assertRaises(fsafety.SafetyError):
            fsafety.resolve_for_read(str(self.tmp / "users.json"))

    def test_permit_does_not_break_write(self):
        # 铁律 0 哨兵：开了读能力卡，写**没有**被顺带关掉——授予根内照样写得进去
        self._grant_ws()
        out = fsafety.resolve_in_root(str(self.ws / "b.txt"))
        self.assertTrue(str(out).endswith("b.txt"), "能力卡只收落点，绝不把写能力关掉")


if __name__ == "__main__":
    unittest.main()
