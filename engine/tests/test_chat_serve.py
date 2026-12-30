# -*- coding: utf-8 -*-
"""常驻对话工作进程 chat-serve 行为测试（首响加速·阶段3·2026-08-24）：
① 状态重置（票据/参考图清零·跨轮不泄漏）；② 线协议（worker_ready→逐轮事件+job_done·进程跨轮常驻）；
③ _env 逐轮下发与回收（上轮键、本轮无→回收）。

T114（2026-09-05）补齐**模块级**跨轮重置：一个常驻进程要服务很多轮，凡是没人清的模块级可变全局
都会从上一轮串到下一轮——中途补充偏移、编程计划、连败熔断账、探查节奏账、LOGO、本轮上传图角色池……
判据只有一条：**与一次性 cli chat 进程的轮初值逐字节等价**（清多了砸掉常驻进程存在的意义，清少了就是串味）。
"""
import json
import os
import subprocess
import sys
import unittest
from unittest import mock

from owlagent_engine import agent as _agent
from owlagent_engine import brandstyle as _bs
from owlagent_engine import cli_chat
from owlagent_engine import imageroles as _ir
from owlagent_engine import ppt_assets as _pa
from owlagent_engine import progressops as _po
from owlagent_engine.runtime import tool_authorization as _ta
from owlagent_engine import tools as _tools


class TestChatServeReset(unittest.TestCase):
    def test_reset_clears_tickets_and_video_source(self):
        _ta.set_auth("run-1", [{"id": "t1", "digest": "d1", "tool": "run_command"}], enforce=True)
        _tools.set_video_source({"b64": "AAAA", "mime": "image/png"})
        cli_chat._reset_chat_round_state()
        self.assertEqual(_ta._state["tickets"], {}, "票据必须清零（防上轮票据漏进无票轮）")
        self.assertFalse(_ta._state["enforce"], "强制票据开关必须回落")
        self.assertIsNone(_tools._VIDEO_SOURCE, "参考图必须清零")
        self.assertEqual(_tools._VIDEO_SOURCES, [], "参考图池必须清零")

    def test_steer_offset_reset_between_rounds(self):
        """同进程两轮不同作业：偏移不归零的话，第二轮的中途补充一条也读不到（本卡验收第 1 条）。"""
        import tempfile

        d = tempfile.mkdtemp(prefix="oa_steer_")
        old = os.environ.get("OWLAGENT_APP_DATA")
        os.environ["OWLAGENT_APP_DATA"] = d
        try:
            os.makedirs(os.path.join(d, "steers"), exist_ok=True)
            for job, texts in (("jobA", ["a1", "a2"]), ("jobB", ["b1", "b2"])):
                with open(os.path.join(d, "steers", job + ".jsonl"), "w", encoding="utf-8") as f:
                    for t in texts:
                        f.write(json.dumps({"text": t}, ensure_ascii=False) + "\n")
            _tools.set_job_id("jobA")
            self.assertEqual(_tools.drain_steers(), ["a1", "a2"])
            cli_chat._reset_chat_round_state()
            _tools.set_job_id("jobB")
            self.assertEqual(_tools.drain_steers(), ["b1", "b2"], "偏移不重置时这里会回 []（上一轮读到第 2 行，第二轮从第 3 行起读）")
        finally:
            if old is None:
                os.environ.pop("OWLAGENT_APP_DATA", None)
            else:
                os.environ["OWLAGENT_APP_DATA"] = old
            _tools.set_job_id("")

    def test_coding_plan_not_carried_over(self):
        _tools._CODING_PLAN.append({"text": "x", "status": "doing"})
        _tools._PLAN_LOADED = True
        _tools._PLAN_KIND = "office"
        _tools._PLAN_SET_AT = 123.0
        _tools._LAST_RAN_CMD = {"cmd": "npm test", "code": 0, "at": 1.0}
        _tools._LAST_OUTPUT_CHECK["at"] = 9.0
        _tools._LAST_BROWSER_VERIFY["url"] = "http://x"
        cli_chat._reset_chat_round_state()
        self.assertEqual(_tools._CODING_PLAN, [])
        self.assertFalse(_tools._PLAN_LOADED, "不重置则第二轮不再读盘、上一轮的计划一直挂着")
        self.assertEqual(_tools._PLAN_KIND, "coding")
        self.assertEqual(_tools._PLAN_SET_AT, 0.0)
        self.assertIsNone(_tools._LAST_RAN_CMD, "验证证据不清＝第二轮能拿第一轮跑过的命令冒充证据把「跑验证」标 done")
        self.assertEqual(_tools._LAST_OUTPUT_CHECK["at"], 0.0)
        self.assertEqual(_tools._LAST_BROWSER_VERIFY["url"], "")

    def test_fail_streak_not_carried_over_and_alias_intact(self):
        _po._FAIL_STREAK["browser"] = {"n": 8, "blocked": 0}
        cli_chat._reset_chat_round_state()
        self.assertEqual(_po._FAIL_STREAK, {}, "第一轮 8 连败熔断绝不该拦住第二轮的首次调用")
        self.assertIs(_tools._FAIL_STREAK, _po._FAIL_STREAK, "别名不许断——重新赋值会让两个命名空间脱钩，闸从此形同虚设")

    def test_progress_and_readme_reinjected_next_round(self):
        _po._PROGRESS_INJECTED["done"] = True
        _po._README_INJECTED["done"] = True
        _po._PROGRESS_STEERS.append("别再查了")
        cli_chat._reset_chat_round_state()
        self.assertFalse(_po._PROGRESS_INJECTED["done"], "第二轮必须重新注入进展档案摘要")
        self.assertFalse(_po._README_INJECTED["done"], "第二轮必须重新注入「项目说明.md」——用户立的规矩不许第二轮就失效")
        self.assertEqual(_po._PROGRESS_STEERS, [], "上一轮的叮嘱绝不许串进这一轮去收紧本轮的闸")
        self.assertIs(_tools._PROGRESS_STEERS, _po._PROGRESS_STEERS, "别名不许断")

    def test_explore_and_read_guards_reset(self):
        _tools._EXPLORE_STREAK["n"] = 15
        _tools._EXPLORE_DRY["n"] = 3
        _tools._EXPLORE_BLOCKED["n"] = 3
        _tools._EXPLORE_YIELD["v"] = False
        _tools._READ_SERVED["k"] = 1
        _tools._SEARCH_SERVED["k"] = 1
        _tools._BROWSE_COUNT["n"] = 99
        _tools._FOLDER_READ_CURSOR["d"] = 42
        _tools._LAST_CWD = "D:/上一轮的项目"
        _tools._PENDING_SOURCES.append({"url": "http://old"})
        cli_chat._reset_chat_round_state()
        self.assertEqual((_tools._EXPLORE_STREAK["n"], _tools._EXPLORE_DRY["n"], _tools._EXPLORE_BLOCKED["n"]), (0, 0, 0))
        self.assertIs(_tools._EXPLORE_YIELD["v"], True, "★复位值是 True（默认有收获），清成 False 会当场触发零收获闸")
        self.assertEqual(_tools._READ_SERVED, {})
        self.assertEqual(_tools._SEARCH_SERVED, {}, "搜索去重账不清＝第二轮「明明没搜过却说搜过了」")
        self.assertEqual(_tools._BROWSE_COUNT["n"], 0)
        self.assertEqual(_tools._FOLDER_READ_CURSOR, {}, "读文件夹高水位不清＝新任务从中间开始读、前半段被跳过（丢产出）")
        self.assertEqual(_tools._LAST_CWD, "", "上一轮的项目目录不清＝这一轮不带 cwd 的命令跑进别人的目录")
        self.assertEqual(_tools._PENDING_SOURCES, [], "上一轮未排空的来源不清＝这一轮的回答挂上一轮的依据（谎报来源）")

    def test_uploaded_image_roles_not_carried_over(self):
        """T123 本轮上传图角色池：轮 1 传了「背景图+logo」，轮 2 一张没传——不清就会拿上一轮的 LOGO 去贴图。"""
        _ir._UPLOADED_IMAGE_ROLES = [{"b64": "AAAA", "mime": "image/png", "role": "logo", "name": "l.png", "confident": True}]
        cli_chat._reset_chat_round_state()
        self.assertEqual(_ir.uploaded_image_roles(), [])
        self.assertIsNone(_ir.role_image_bytes("logo"))

    def test_logo_cleared_next_round(self):
        _pa.set_logo(bytes([0x89]) + b"PNG" + b"0" * 200)
        _pa.activate_brand(True)
        _bs.mark_logo_pushed(True)
        self.assertTrue(_pa.has_logo())
        cli_chat._reset_chat_round_state()
        self.assertFalse(_pa.has_logo(), "轮 1 带 logo、轮 2 不带 → 轮 2 必须没有 LOGO（否则上一轮的 LOGO 贴到这一轮的图上）")
        self.assertFalse(_pa._BRAND_ACTIVE, "品牌色启用位全链无人置回 False——必须由本函数清")

    def test_batch_and_kp_session_reset(self):
        _bs.set_batch_made(7)
        _bs.set_last_image_error("上一轮的出图失败原因")
        cli_chat._reset_chat_round_state()
        self.assertEqual(_bs.batch_made(), 0)
        self.assertEqual(_bs.last_image_error(), "")

    def test_last_cwd_is_conversation_scoped_not_process_scoped(self):
        """铁律 0 两全解：进程级 _LAST_CWD 必须清（常驻进程按用户复用，不清就把 A 对话的目录带进 B 对话的命令），
        但「项目目录一次定、后续命令免传」这条便利一点不许丢——改按**本对话工作区**记（跨轮仍记得，且绝不串对话）。"""
        _tools._LAST_CWD = "D:/上一轮的项目"
        _tools._LAST_CWD_BY_ROOT["D:/conv-a"] = "D:/conv-a/proj"
        cli_chat._reset_chat_round_state()
        self.assertEqual(_tools._LAST_CWD, "", "进程级那份必须清（跨对话串目录的祸根）")
        self.assertEqual(_tools._LAST_CWD_BY_ROOT.get("D:/conv-a"), "D:/conv-a/proj", "按对话记的那本账刻意不清（清了就是把便利砍掉＝弱化）")

    def test_whitelist_not_cleared(self):
        """白名单契约：识图拒收的协商结论跨轮复用才对——清了每轮都要重新试错一遍（那是弱化能力）。"""
        _agent._IMG_REJECT_MEMO["https://x#m"] = True
        cli_chat._reset_chat_round_state()
        self.assertTrue(_agent._IMG_REJECT_MEMO.get("https://x#m"), "识图拒收协商缓存刻意不清（白名单）")

    def test_reset_survives_partial_failure(self):
        """逐组容错：某一组炸了绝不连累其余组、更绝不把这一轮打断。"""
        _tools._EXPLORE_STREAK["n"] = 15
        with mock.patch.object(_pa, "set_logo", side_effect=RuntimeError("模拟 LOGO 组炸了")):
            cli_chat._reset_chat_round_state()  # 不抛
        self.assertEqual(_tools._EXPLORE_STREAK["n"], 0, "别的组照样清干净")


class TestChatServeProtocol(unittest.TestCase):
    def test_worker_ready_and_per_round_job_done(self):
        env = dict(os.environ, PYTHONUTF8="1", PYTHONIOENCODING="utf-8")
        with subprocess.Popen(
            [sys.executable, "-m", "owlagent_engine.cli", "chat-serve"],
            cwd="engine" if os.path.isdir("engine") else ".",
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=env,  # 二进制读 stdout 再按 utf-8 解码（Windows 控制台 GBK 解码不了引擎的中文事件）
        ) as p:
            try:
                p.stdin.write(json.dumps({"messages": [{"role": "user", "content": "hi"}]}).encode("utf-8") + b"\n")
                p.stdin.write(json.dumps({"messages": [{"role": "user", "content": "hi2"}]}).encode("utf-8") + b"\n")
                p.stdin.write(b"not-json\n")
                p.stdin.flush()
                p.stdin.close()
                out = p.stdout.read().decode("utf-8")
                types = [json.loads(l)["type"] for l in out.splitlines() if l.strip()]
                self.assertEqual(types[0], "worker_ready", "首行必须是就绪信号")
                self.assertEqual(types.count("job_done"), 3, "三轮各发一次 job_done（两轮正常+一轮坏 JSON）")
                self.assertGreaterEqual(types.count("error"), 2, "无 providers 的两轮各报一次错（不连累进程）")
            finally:
                if p.poll() is None:
                    p.kill()


class TestPanicReleaseWiring(unittest.TestCase):
    """T162：急停热键回调 / 回合收尾 / 进程退出三处**共用同一份清场** cli_chat._release_pressed_keys。
    它必须：真放开此刻按着的键；本轮没加载执行层时是纯 no-op（绝不为兜底冷导入 cexec·首响加速的账）；
    执行层怎么炸都不许把异常甩给调用它的那条收尾路（收尾时再炸一次，比留着 Ctrl 粘在按下态更糟）。"""

    def test_release_frees_live_pressed_keys(self):
        from owlagent_engine import cexec
        s = cexec.CollectorSink()
        cexec._LIVE_SINKS.append(s)
        try:
            s.key_down(0x11)                       # 模拟「Ctrl 已按下、主键还没敲」的当口被一脚踩死
            cli_chat._release_pressed_keys()
            self.assertEqual(s.calls[-1], ("key_up", 0x11), "急停 / 收尾必须真把 Ctrl 放开")
            cli_chat._release_pressed_keys()
            self.assertEqual(s.calls[-1], ("key_up", 0x11), "幂等：放完再调一次不多发任何原语")
        finally:
            try:
                cexec._LIVE_SINKS.remove(s)
            except ValueError:
                pass

    def test_release_is_noop_without_exec_layer(self):
        # 本轮压根没操作过电脑（执行层没加载）→ 什么都不做、更不冷导入它。
        with mock.patch.dict(sys.modules, {"owlagent_engine.cexec": None}):
            cli_chat._release_pressed_keys()       # 不抛就是通过

    def test_release_swallows_exec_layer_blowup(self):
        class _Boom:
            def release_all_live(self):
                raise RuntimeError("执行层炸了")
        with mock.patch.dict(sys.modules, {"owlagent_engine.cexec": _Boom()}):
            cli_chat._release_pressed_keys()       # 收尾路上绝不再抛

    def test_arm_release_atexit_is_idempotent_and_chains_sigterm(self):
        import atexit
        import signal
        saved = dict(cli_chat._RELEASE_ATEXIT)
        prev_term = signal.getsignal(signal.SIGTERM)
        try:
            cli_chat._RELEASE_ATEXIT["done"] = False
            cli_chat._arm_release_atexit()
            self.assertTrue(cli_chat._RELEASE_ATEXIT["done"], "装一次就记账")
            cli_chat._arm_release_atexit()         # 再调直接返回，绝不重复注册钩子
            self.assertIsNot(signal.getsignal(signal.SIGTERM), prev_term, "主线程里必须接上 SIGTERM 兜底")
        finally:
            atexit.unregister(cli_chat._release_pressed_keys)   # 测试进程不留钩子
            try:
                signal.signal(signal.SIGTERM, prev_term)        # 原样还回去，绝不改坏跑测试的这个进程
            except (TypeError, ValueError, OSError):
                pass
            cli_chat._RELEASE_ATEXIT.clear()
            cli_chat._RELEASE_ATEXIT.update(saved)


if __name__ == "__main__":
    unittest.main()
