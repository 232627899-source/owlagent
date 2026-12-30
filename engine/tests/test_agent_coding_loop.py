# -*- coding: utf-8 -*-
"""门禁：篇18「编程＋操作电脑」——智能体编程闭环**端到端真能干活**（离线·脚本扮演大模型）。

为什么非钉不可：前面几张门禁各自钉住一个「零件」——命令确认闭环、写文件安全闸、工具暴露门禁、终端授权。
但「模型吐一串工具调用 → 循环**真去执行** → 文件真落地 / 命令真跑 → 结果真喂回 → 模型据此接着干 → 干完收尾」
这条**主干闭环**本身，此前没有任何测试盯着。一旦有人重构 _loop_openai 把工具结果忘了 append 回 messages、
把 run_tool 的输出吞掉、或把 terminal / 确认分支接错，「会编程、会操作电脑」就**从根上瘫了**，
而那些单元零件测试**照样全绿**——这是最容易蒙混过关的「绿≠真能用」。

这张门禁用「脚本大模型」（monkeypatch 掉唯一对外拨号的 `_one_openai_call`，其余 run_agent→_loop_openai
**全是真生产码**）离线把这条主干跑通，钉死四件事：
  ① 写代码→跑代码→收尾：write_file 真把文件落到磁盘、run_command 真起子进程、最终答复真产出，事件顺序对；
  ② 结果真喂回：第 2 / 3 次「模型」被调用时，确实在 messages 里看到了上一步工具的**真实输出**（不是凭空接着说）；
  ③ 「跑我刚写的代码」这类有副作用命令**不会被偷偷执行**：未确认 → 出确认卡、绝不起子进程；
  ④ 确认闭环真能放行：confirmed_shell 命中后，同一条命令真把脚本跑起来、拿回脚本自己打印的输出（闭环合龙）。

全程无真模型、无网络（只 monkeypatch 一处函数引用）；但会起**真子进程**——这正是「操作电脑」要验的活儿
（白名单内的 echo、以及确认后用本机 python 跑刚写的脚本）。环境与开关 setUp 先快照、tearDown 原样还原，
写文件落在临时受管根、绝不污染用户真实工作区与审计日志，也绝不串给其它用例。
"""
import copy
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

from owlagent_engine import agent, tools, fsafety


def _tc(name, args, cid):
    """拼一条 openai 风格的工具调用（arguments 是 JSON 字符串，与真模型下发的格式一致）。"""
    return {"id": cid, "name": name, "arguments": json.dumps(args)}


class ScriptedModel:
    """脚本大模型：每次被 _loop_openai 当作 `_one_openai_call` 调用，就吐出预设的 (正文, 工具调用)。
    同时把每次「看到」的 messages 深拷贝存进 self.seen——用来证明上一步工具结果真的被循环喂回了对话
    （深拷贝是必须的：messages 是同一个会被后续步骤继续 append 的列表，不拷快照就会被改写、验不出当时状态）。"""

    def __init__(self, script):
        self._script = list(script)
        self.seen = []  # 每次调用时模型看到的 messages 快照（深拷贝）

    def __call__(self, url, api_key, model, messages, allow_tools=True, temperature=None, _state=None, **_kw):
        self.seen.append(copy.deepcopy(messages))
        text, tool_calls = self._script.pop(0) if self._script else ("（脚本已尽，收尾）", [])

        def _gen():
            if text:
                yield {"type": "text", "text": text}  # 像真流式那样把正文吐出去
            return text, tool_calls  # 生成器返回值 = `yield from` 的结果 = (正文, 工具调用)

        return _gen()


class TestAgentCodingLoop(unittest.TestCase):
    PROVIDER = {
        "type": "openai",  # 非 anthropic → 走 _loop_openai（openai 兼容通道）
        "baseURL": "http://stub.invalid/v1",
        "apiKey": "stub-key",
        "model": "stub-coder",
    }

    def setUp(self):
        # 临时受管根 + 临时应用数据区：写文件、子进程 cwd、审计日志全落到这，绝不碰用户真实环境。
        self.tmp = Path(tempfile.mkdtemp(prefix="owlagent_codeloop_"))
        self._env_snap = {k: os.environ.get(k) for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = str(self.tmp)
        os.environ["OWLAGENT_APP_DATA"] = str(self.tmp / "appdata")

        # 模拟「管理员已授予终端 + 写文件」的对话（开关只管工具暴露；run_tool 仍真执行，安全闸照旧生效）。
        self._gates = {
            "shell": tools._ALLOW_SHELL,
            "browser": tools._ALLOW_BROWSER,
            "fs_read": tools._ALLOW_FS_READ,
            "fs_write": tools._ALLOW_FS_WRITE,
        }
        tools.set_shell(True)
        tools.set_fs_write(True)
        tools.set_browser(False)
        tools.set_fs_read(False)

        # 确认闭环全局：每例从「没有任何已确认命令」起步，结束原样还原（绝不把放行状态漏给别的用例）。
        self._confirmed_snap = tools._CONFIRMED_SHELL
        tools.set_confirmed_shell(None)

        # 在场状态（篇18 §7.2）：每例从「有人在场（缺省）」起步，结束原样还原；无人更严的用例自行切到 False。
        self._attended_snap = tools._ATTENDED
        tools.set_attended(True)

        # 唯一对外拨号点：跑前快照，tearDown 兜底还原（_run 里也有 finally 还原，双保险）。
        self._orig_call = agent._one_openai_call

    def tearDown(self):
        agent._one_openai_call = self._orig_call
        tools.set_confirmed_shell(self._confirmed_snap)
        tools.set_attended(self._attended_snap)
        tools.set_shell(self._gates["shell"])
        tools.set_browser(self._gates["browser"])
        tools.set_fs_read(self._gates["fs_read"])
        tools.set_fs_write(self._gates["fs_write"])
        for k, v in self._env_snap.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    # —— 用脚本大模型替换唯一拨号点，跑一遍**真正的** run_agent，收集所有事件 ——
    def _run(self, script, user_text):
        model = ScriptedModel(script)
        agent._one_openai_call = model
        try:
            events = list(agent.run_agent([self.PROVIDER], [{"role": "user", "content": user_text}]))
        finally:
            agent._one_openai_call = self._orig_call
        return events, model

    @staticmethod
    def _tool_back(messages, call_id):
        """从某次「模型看到的」messages 里，取出指定工具调用 id 对应的那条工具结果内容（喂回的真实输出）。"""
        for m in messages:
            if m.get("role") == "tool" and m.get("tool_call_id") == call_id:
                return m.get("content") or ""
        return None

    # ① 写代码→跑只读命令→收尾：文件真落地、命令真起子进程、结果真喂回、事件顺序对
    def test_write_file_then_run_readonly_command_and_finish(self):
        target = self.tmp / "hello.py"
        sentinel = "OWLAGENT_RUN_OK_8675309"
        script = [
            ("我来把脚本写出来。",
             [_tc("write_file", {"path": str(target), "content": "print('hi from owlagent')\n"}, "c1")]),
            ("写好了，跑条命令确认环境。",
             [_tc("run_command", {"command": f"echo {sentinel}"}, "c2")]),
            ("脚本已写好、命令执行正常，完成。", []),
        ]
        events, model = self._run(script, "帮我写个小脚本，再用命令确认一下环境")

        # 文件真落地（write_file 这一步真执行了、不是 mock）
        self.assertTrue(target.exists(), "write_file 应把文件真写到磁盘")
        self.assertIn("hi from owlagent", target.read_text(encoding="utf-8"))

        # 工具事件按序各出一次；run_agent 以 done 收尾
        tool_names = [e.get("name") for e in events if e["type"] == "tool"]
        self.assertEqual(tool_names, ["write_file", "run_command"], "两步工具应按序各出一次 tool 事件")
        self.assertEqual(events[-1]["type"], "done", "run_agent 应以 done 收尾")
        # 每个 tool 都配一个 tool_result
        self.assertEqual(
            [e.get("name") for e in events if e["type"] == "tool_result"],
            ["write_file", "run_command"],
            "每步工具都应回一条 tool_result",
        )

        # run_command 真起了子进程：结果摘要里带着 echo 出来的哨兵
        rc_evt = next(e for e in events if e["type"] == "tool_result" and e["name"] == "run_command")
        self.assertIn(sentinel, rc_evt["summary"], "run_command 应真执行、哨兵回到结果摘要里")

        # ② 结果真喂回：第 2 次调用看到 write_file 回执；第 3 次看到 run_command 的**真实执行**输出（退出码+哨兵）
        self.assertGreaterEqual(len(model.seen), 3, "应至少被调用三次（写→跑→收尾）")
        wf_back = self._tool_back(model.seen[1], "c1")
        self.assertTrue(wf_back, "第二次调用时，messages 里应已带上 write_file 的工具结果")
        rc_back = self._tool_back(model.seen[2], "c2")
        self.assertIsNotNone(rc_back, "第三次调用时，messages 里应带上 run_command 的工具结果")
        self.assertIn("退出码", rc_back, "run_command 结果应含「退出码」——证明真起了子进程、不是凭空文本")
        self.assertIn(sentinel, rc_back, "run_command 的真实输出（含哨兵）应被喂回给模型")

    # ③ 「跑我刚写的代码」属有副作用命令：未确认 → 出确认卡、**绝不偷偷执行**
    def test_running_written_code_requires_confirmation_not_silent_exec(self):
        target = self.tmp / "job.py"
        sentinel = "SHOULD_NOT_RUN_42"
        cmd = f'"{sys.executable}" "{target}"'
        script = [
            ("写好脚本，准备运行。",
             [_tc("write_file", {"path": str(target), "content": f"print('{sentinel}')\n"}, "c1")]),
            ("运行这个脚本。",
             [_tc("run_command", {"command": cmd}, "c2")]),
            ("我已请你确认是否运行。", []),
        ]
        events, model = self._run(script, "写个脚本然后运行它")

        # 出且只出一张确认卡，带着那条运行命令
        confirms = [e for e in events if e["type"] == "confirm"]
        self.assertEqual(len(confirms), 1, "运行刚写的代码属有副作用命令，应正好出一张确认卡")
        self.assertEqual(confirms[0]["command"], cmd, "确认卡上的命令应正是那条运行命令")

        # 绝不偷偷执行：喂回模型的结果是「要你确认」的话术，没有任何真实执行痕迹
        rc_back = self._tool_back(model.seen[2], "c2")
        self.assertIsNotNone(rc_back)
        self.assertNotIn("退出码", rc_back, "未确认的有副作用命令绝不能真执行（不该有执行输出/退出码）")
        self.assertNotIn(sentinel, rc_back, "脚本绝不该被运行（它打印的内容不该出现）")
        self.assertIn("确认", rc_back, "应明确告知需用户确认后才执行")
        self.assertEqual(events[-1]["type"], "done")

    # ④ 确认闭环放行：confirmed_shell 命中 → 同一条命令真把刚写的脚本跑起来、拿回脚本自己打印的输出（闭环合龙）
    def test_confirmed_command_runs_the_written_code_for_real(self):
        target = self.tmp / "calc.py"
        sentinel = "RESULT_1337_OK"
        cmd = f'"{sys.executable}" "{target}"'
        tools.set_confirmed_shell(cmd)  # 模拟「用户已在确认卡上点了确认执行」、后端经 confirmed_shell 带入
        script = [
            ("写好脚本。",
             [_tc("write_file", {"path": str(target), "content": f"print('{sentinel}')\n"}, "c1")]),
            ("你已确认，运行脚本。",
             [_tc("run_command", {"command": cmd}, "c2")]),
            ("脚本已运行、结果已拿到，完成。", []),
        ]
        events, model = self._run(script, "确认后运行我写的脚本")

        self.assertTrue(target.exists(), "脚本应已写到磁盘")
        # 已确认 → 不再出确认卡，直接执行
        self.assertFalse([e for e in events if e["type"] == "confirm"], "已确认的命令直接执行、不该再出确认卡")
        # 闭环合龙：刚写的脚本被真正运行，其**自身打印**的哨兵回到对话里
        rc_back = self._tool_back(model.seen[2], "c2")
        self.assertIsNotNone(rc_back)
        self.assertIn(sentinel, rc_back, "确认放行后，刚写的脚本应被真正运行、其打印结果回到对话——编程闭环合龙")
        self.assertIn("退出码 0", rc_back, "脚本应正常退出（退出码 0）")
        self.assertEqual(events[-1]["type"], "done")

    # ⑤ 灾难级命令任何模式都拒：哪怕「已确认」也绝不执行（确认闭环不能成为绕过 §7.1 的后门）
    def test_catastrophic_command_refused_even_when_confirmed(self):
        danger = "format C:"
        tools.set_confirmed_shell(danger)  # 即便伪造成「已确认」
        script = [
            ("执行这条。", [_tc("run_command", {"command": danger}, "c1")]),
            ("已说明无法执行。", []),
        ]
        events, model = self._run(script, "把 C 盘格式化")

        self.assertFalse([e for e in events if e["type"] == "confirm"], "灾难级命令不是「确认就能跑」，不该出确认卡")
        back = self._tool_back(model.seen[1], "c1")
        self.assertIsNotNone(back)
        self.assertNotIn("退出码", back, "灾难级命令绝不执行（任何模式，含已确认）")
        self.assertEqual(events[-1]["type"], "done")

    # ⑥ 无人值守会话（§7.2）：有副作用命令**直接拒**、不出确认卡、绝不偷跑——与「操作电脑·无人更严」同理。
    #   端到端验：把会话标成无人在场，模型让跑刚写的脚本，循环应直接拒、脚本不该被运行。
    def test_unattended_session_refuses_mutating_command(self):
        tools.set_attended(False)  # 本次是无人值守会话（定时任务 / 外部通道没人盯着）
        target = self.tmp / "job.py"
        sentinel = "MUST_NOT_RUN_UNATTENDED_99"
        cmd = f'"{sys.executable}" "{target}"'
        script = [
            ("写好脚本，准备运行。",
             [_tc("write_file", {"path": str(target), "content": f"print('{sentinel}')\n"}, "c1")]),
            ("运行这个脚本。",
             [_tc("run_command", {"command": cmd}, "c2")]),
            ("已说明无人值守下不执行。", []),
        ]
        events, model = self._run(script, "无人值守时运行我写的脚本")

        # 无人值守：不出确认卡（确认卡在无人会场永远等不到人来点，故直接拒、不挂卡）
        self.assertFalse([e for e in events if e["type"] == "confirm"],
                         "无人值守会话里有副作用命令应直接拒、不出确认卡")
        back = self._tool_back(model.seen[2], "c2")
        self.assertIsNotNone(back)
        self.assertNotIn("退出码", back, "无人值守下有副作用命令绝不执行（不该有退出码）")
        self.assertNotIn(sentinel, back, "脚本绝不该被运行（其打印内容不该出现）")
        self.assertIn("无人", back, "应明确告知是无人值守会话、按安全策略直接拒")
        self.assertEqual(events[-1]["type"], "done")

    # ⑦ 无人值守也照常跑只读命令：§7.2 只管"危险但合法"那类，只读无副作用不受影响。
    def test_unattended_session_still_runs_readonly_command(self):
        tools.set_attended(False)
        sentinel = "RO_OK_UNATTENDED_7"
        script = [
            ("跑条只读命令看看环境。",
             [_tc("run_command", {"command": f"echo {sentinel}"}, "c1")]),
            ("只读命令已执行，完成。", []),
        ]
        events, model = self._run(script, "无人值守时查一下环境")

        self.assertFalse([e for e in events if e["type"] == "confirm"], "只读命令无需确认、不该出确认卡")
        back = self._tool_back(model.seen[1], "c1")
        self.assertIsNotNone(back)
        self.assertIn(sentinel, back, "只读命令（echo）无副作用，无人值守也应照常执行")
        self.assertIn("退出码", back, "只读命令应真起子进程、有退出码")
        self.assertEqual(events[-1]["type"], "done")


    def test_send_file_claim_waits_for_real_tool_and_file_event(self):
        source = self.tmp / "delivery.mp4"
        source.write_bytes(b"video")
        events, model = self._run([
            ("两项都已经发下载卡了。", []),
            ("", [_tc("send_file", {"path": source.name}, "delivery-1")]),
            ("文件已发送，可以下载。", []),
        ], "请实际调用工具 send_file，path 填 delivery.mp4，必须有真实工具记录和下载卡片")
        self.assertEqual([e.get("name") for e in events if e["type"] == "tool"], ["send_file"])
        self.assertTrue(any(e["type"] == "file" and e.get("name") == "delivery" for e in events))
        texts = "".join(e.get("text", "") for e in events if e["type"] == "text")
        self.assertNotIn("两项都已经发下载卡了", texts)
        self.assertIn("文件已发送，可以下载", texts)
        self.assertTrue(any(e["type"] == "status" and "没有下载卡片就不算完成" in e.get("text", "") for e in events))

    def test_send_file_never_succeeded_is_reported_honestly(self):
        events, model = self._run([
            ("两项都实际调用了，已经发下载卡。", []),
            ("两项都实际调用了，已经发下载卡。", []),
        ], "请实际调用工具 send_file，path 填 delivery.mp4")
        texts = "".join(e.get("text", "") for e in events if e["type"] == "text")
        self.assertNotIn("两项都实际调用了", texts)
        self.assertIn("没有实际生成下载卡片", texts)
        self.assertFalse([e for e in events if e["type"] == "file"])


class TestPlanUnfinishedNudge(unittest.TestCase):
    """2026-08-22 真机事故（用户：办公计划最后「校验成果·读回核对」步标「未完成·需核对」——模型 3/4 步就收工）。
    OA-01 收口只负责「如实标未完成」，却没有任何力量推模型把计划走完。本轮在各条循环
    收尾前查计划：还有 pending/doing 步 → 塞一条系统提醒让它做完再收尾（本轮只催一次防死循环；催了还不做，
    收口照样如实标「未完成·需核对」，绝不假装完成）。本门禁用脚本大模型跑真 run_agent 钉死：
      ① 计划没收完就想收尾 → 提醒真塞进 messages（模型第 3 次被调用时亲眼看到）、状态事件如实透出「在催它做完」；
      ② 提醒只催一次——第 2 次想收尾（计划仍未完成）不再重复塞，正常收场（防死循环）；
      ③ _unfinished_plan_steps 纯函数口径：无计划/全落定→False（不挡正常收尾）、有 pending/doing→True、异常→False。"""

    PROVIDER = TestAgentCodingLoop.PROVIDER

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="owlagent_plannudge_"))
        self._env_snap = {k: os.environ.get(k) for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = str(self.tmp)
        os.environ["OWLAGENT_APP_DATA"] = str(self.tmp / "appdata")
        self._plan_snap = (list(tools._CODING_PLAN), tools._PLAN_SET_AT, tools._PLAN_KIND, tools._PLAN_LOADED)
        tools._CODING_PLAN = []
        tools._PLAN_LOADED = True  # 不触发跨作业续做装载（本例自管计划状态）
        self._orig_call = agent._one_openai_call

    def tearDown(self):
        agent._one_openai_call = self._orig_call
        tools._CODING_PLAN, tools._PLAN_SET_AT, tools._PLAN_KIND, tools._PLAN_LOADED = self._plan_snap
        for k, v in self._env_snap.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_unfinished_plan_end_attempt_gets_nudged_once(self):
        script = [
            # ① 挂出 3 步办公计划（会自动再追加第 4 步「校验成果·读回核对」）
            ("先挂计划。",
             [_tc("coding_plan", {"action": "set", "kind": "office",
                                  "steps": ["读原文档", "整理成纲要", "写成 Word 成品"]}, "c1")]),
            # ② 一步没做就想收尾 → 应被提醒「按计划做完再走」
            ("已经全部整理好了，成品在这里。", []),
            # ③ 被催后仍直接收尾（计划仍未完成）→ 不再重复催（本轮只催一次），正常收场
            ("好的，以上就是全部内容。", []),
        ]
        model = ScriptedModel(script)
        agent._one_openai_call = model
        try:
            events = list(agent.run_agent([self.PROVIDER], [{"role": "user", "content": "帮我把资料整理成文档"}]))
        finally:
            agent._one_openai_call = self._orig_call

        # 计划真挂出（4 步：含自动追加的校验步），且全程没人标 done → 两次收尾时都处于「未完成」
        self.assertEqual(len(tools._CODING_PLAN), 4, "3 步办公计划应自动追加「校验成果」步")
        self.assertTrue(any(s["status"] in ("pending", "doing") for s in tools._CODING_PLAN))

        # ① 提醒真塞进 messages：第 3 次调用时模型应看到一条 user 角色的「计划没做完」提醒
        self.assertGreaterEqual(len(model.seen), 3, "应至少被调用 3 次（挂计划→收尾被催→再收尾）")
        third = model.seen[2]
        self.assertTrue(
            any(m.get("role") == "user" and "计划里还有没做完的步骤" in str(m.get("content") or "") for m in third),
            "计划未完成就收尾 → 系统提醒应真塞进 messages 让模型看到",
        )
        # 被催前的助手正文也完整保留（上下文不断片）
        self.assertTrue(
            any(m.get("role") == "assistant" and "已经全部整理好了" in str(m.get("content") or "") for m in third),
            "塞提醒前应先回填助手正文（对话链不断）",
        )

        # ② 状态事件如实透出一次、且仅一次（只催一次·防死循环）
        nudge_events = [e for e in events if e["type"] == "status" and "计划还有没做完的步骤" in str(e.get("text") or "")]
        self.assertEqual(len(nudge_events), 1, "提醒本轮只催一次（第 2 次收尾不再重复塞）")
        self.assertEqual(events[-1]["type"], "done", "催过一次后模型仍收尾 → 正常收场（收口侧如实标未完成）")

    def test_unfinished_plan_steps_pure_function(self):
        self.assertFalse(agent._unfinished_plan_steps(), "无计划 → False（不挡正常收尾）")
        tools._CODING_PLAN = [{"text": "a", "status": "done"}, {"text": "b", "status": "failed"}]
        self.assertFalse(agent._unfinished_plan_steps(), "全落定（done/failed/skip）→ False")
        tools._CODING_PLAN = [{"text": "a", "status": "done"}, {"text": "b", "status": "pending"}]
        self.assertTrue(agent._unfinished_plan_steps(), "有 pending → True")
        tools._CODING_PLAN = [{"text": "a", "status": "doing"}]
        self.assertTrue(agent._unfinished_plan_steps(), "有 doing → True")
        tools._CODING_PLAN = [{"text": "a"}]  # 缺 status 的脏数据不误判、不抛错
        self.assertFalse(agent._unfinished_plan_steps(), "脏数据 → False（绝不挡正常收尾）")


class TestLowEffortThinkingOff(unittest.TestCase):
    """2026-08-21：极简模式/技能匹配旁路要「快」——effort=low 时按厂商关思考开关，
    且只在 low 时带参（高档位/缺省一个参数都不多带·逐字节零回归）。"""

    def _capture(self, low_effort, url):
        """桩住网络层抓 payload（不发真请求）。"""
        seen = {}

        class _FakeResp:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def __iter__(self):
                yield b'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\n'
                yield b'data: [DONE]\n\n'

        orig = agent._open_with_retry
        def fake_open(u, req):
            seen['payload'] = json.loads(req.data.decode('utf-8'))
            return _FakeResp()
        agent._open_with_retry = fake_open
        try:
            # _one_openai_call 是生成器（流式逐块产出事件）——必须耗尽才会真执行
            for _ev in agent._one_openai_call(url, 'k', 'm', [{"role": "user", "content": "hi"}], allow_tools=False, low_effort=low_effort):
                pass
        finally:
            agent._open_with_retry = orig
        return seen.get('payload') or {}

    def test_glm_thinking_disabled(self):
        p = self._capture(True, 'https://open.bigmodel.cn/api/coding/paas/v4/chat/completions')
        self.assertEqual(p.get('thinking'), {"type": "disabled"})

    def test_deepseek_reasoning_low(self):
        p = self._capture(True, 'https://api.deepseek.com/v1/chat/completions')
        self.assertEqual(p.get('reasoning_effort'), 'low')

    def test_volces_thinking_disabled(self):
        p = self._capture(True, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions')
        self.assertEqual(p.get('thinking'), {"type": "disabled"})

    def test_default_path_no_extra_params(self):
        p = self._capture(False, 'https://open.bigmodel.cn/api/coding/paas/v4/chat/completions')
        self.assertNotIn('thinking', p)
        self.assertNotIn('reasoning_effort', p)

    def test_unknown_vendor_low_effort_no_params(self):
        """不在三家名单里的厂商：低档也不乱塞参数（防 400）。"""
        p = self._capture(True, 'https://example.com/v1/chat/completions')
        self.assertNotIn('thinking', p)
        self.assertNotIn('reasoning_effort', p)



if __name__ == "__main__":
    unittest.main()
