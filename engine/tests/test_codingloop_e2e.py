# -*- coding: utf-8 -*-
"""门禁·AI 编程闭环（端到端）：用「模拟大模型」驱动**真实工具**，跑完整一圈
「写代码 → 运行 → 看见报错 → 改代码 → 再运行 → 通过」，把「绿」往「真能用」逼近一截。

—— 为什么单立这条门禁 ——
此前编程相关的门禁都是「零件级」：派发表对不对（选哪种通道走哪个循环）、编程温度下发对不对、
工具气泡标签全不全……每个零件各自绿，但谁也没证明过「把零件串起来、模型真能自己改对一个 bug」。
这条补的就是这一环：不发任何网络请求（只把模型那**一次调用**用桩替掉），但**工具全是真执行的**——
write_file 真把文件写到磁盘、run_command 真把脚本跑起来、edit_file 真打补丁；
第一次运行**真的失败**（自检 assert 不过、退出码非 0、stderr 真留报错），失败原文**真的被喂回模型**，
模型据此 edit_file 把代码改对，第二次运行**真的通过**（打印 CALC_OK、退出码 0）。

—— 模拟模型怎么演这一圈 ——
桩替掉 `agent._one_openai_call`（模型那一次调用的唯一接缝），按剧本逐手返回工具调用；
每出一手前都先**翻看 messages 里最近一条 role=tool**（对话循环把上一步工具输出喂回模型的地方），
据此判断「上一步跑出来是对是错」，再决定下一手——这正是真实模型「看报错→再改」的依据。
桩绝不自己执行工具：write_file/run_command/edit_file 全由对话循环里的 `run_tool` 真跑，
所以这一圈跑通＝那条循环 + 那几个工具 + 受管根读写 + 确认闸真能合作把 bug 改对。

—— 钉死什么 ——
① 工具调用顺序恰好是 写→跑→改→再跑（循环真把每个工具执行了，才会发这些 tool 事件）；
② saw_error：第一次运行真失败、且报错（AssertionError / ADD_WRONG）真被喂回给模型看到；
③ saw_success：改完第二次运行真通过（CALC_OK 真被喂回）——闭环才算真正「合上」；
④ 磁盘上的 calc.py 真被 edit_file 改成 `return a + b`（不再是 `return a - b`）——不是嘴上说改了；
⑤ 两次运行都真过了「确认闸」真执行（结果带退出码、不含「要你确认后才执行」）——
   绝不是被确认闸挡下、拿一句「待确认」假装跑过（那样 saw_error/saw_success 也会落空、当场红灯）。

全程离线：桩不发网络；工具在临时受管根里真读写、真跑脚本，跑完即清、零污染（与 test_fsafety 同套环境守则）。
"""
import json
import os
import shutil
import sys
import tempfile
import unittest

from owlagent_engine import agent
from owlagent_engine import tools


# 故意写错的 calc.py：add 用了减号 → 自检 assert add(2,2)==4 必不过（退出码非 0、stderr 留 'ADD_WRONG'）；
# 改对成加号后：assert 过、打印 'CALC_OK'（退出码 0）。`return a - b` 在全文唯一一处，edit_file 能精确定位替换。
_BUGGY_CALC = (
    "def add(a, b):\n"
    "    return a - b\n"
    "\n"
    "\n"
    "assert add(2, 2) == 4, 'ADD_WRONG'\n"
    "print('CALC_OK')\n"
)


def _scripted_coder(state):
    """造一个「会看报错再改」的模拟模型，替掉 agent._one_openai_call（模型那次调用的唯一接缝）。

    它每被调用一次＝模型出一手。签名与真函数逐字一致（位置参数照收）；是生成器，按真实接口
    先 yield 文字事件、再 `return (完整正文, 工具调用列表)`（与 _one_openai_call 的返回契约一致）。
    关键：每出一手前都翻看 messages 里**最近一条 role=tool**（循环把上一步工具输出喂回的地方），
    据此判断上一步「跑成功还是报错」——这正是真实模型「看报错→改」的闭环依据。它自己不碰工具。
    """
    def fake(url, api_key, model, messages, allow_tools=True, temperature=None, _state=None, **_kw):
        step = state["step"]
        state["step"] += 1
        tool_msgs = [m.get("content") or "" for m in messages if m.get("role") == "tool"]
        last_tool = tool_msgs[-1] if tool_msgs else ""

        if step == 0:  # 第一手：写一版（带减号 bug 的）calc.py
            tcs = [{"id": "c0", "name": "write_file",
                    "arguments": json.dumps({"path": "calc.py", "content": _BUGGY_CALC})}]
            yield {"type": "text", "text": "先写一版 calc.py。"}
            return "先写一版 calc.py。", tcs

        if step == 1:  # 第二手：跑起来看自检过不过
            tcs = [{"id": "c1", "name": "run_command",
                    "arguments": json.dumps({"command": state["cmd"]})}]
            yield {"type": "text", "text": "跑一下看自检过不过。"}
            return "跑一下看自检过不过。", tcs

        if step == 2:  # 第三手：上一条工具结果＝第一次运行的输出——必须「失败 + 报错」，看到了就改
            state["first_run_out"] = last_tool
            if ("ADD_WRONG" in last_tool) or ("AssertionError" in last_tool):
                state["saw_error"] = True
            tcs = [{"id": "c2", "name": "edit_file",
                    "arguments": json.dumps({"path": "calc.py",
                                             "old": "return a - b",
                                             "new": "return a + b"})}]
            yield {"type": "text", "text": "自检没过、报了错，把减号改成加号。"}
            return "自检没过、报了错，把减号改成加号。", tcs

        if step == 3:  # 第四手：改完再跑一遍
            tcs = [{"id": "c3", "name": "run_command",
                    "arguments": json.dumps({"command": state["cmd"]})}]
            yield {"type": "text", "text": "改完再跑一遍。"}
            return "改完再跑一遍。", tcs

        # 第五手起：上一条工具结果＝第二次运行的输出——必须「通过」，看到了就收尾、不再调任何工具
        state["final_run_out"] = last_tool
        if "CALC_OK" in last_tool:
            state["saw_success"] = True
        yield {"type": "text", "text": "自检通过，calc.py 的 add 已修好。"}
        return "自检通过，calc.py 的 add 已修好。", []

    return fake


class TestCodingLoopEndToEnd(unittest.TestCase):
    def setUp(self):
        self._root = tempfile.mkdtemp(prefix="owlagent-codeloop-")
        self._old_fs = os.environ.get("OWLAGENT_FS_ROOT")
        self._old_app = os.environ.get("OWLAGENT_APP_DATA")
        os.environ["OWLAGENT_FS_ROOT"] = self._root   # 受管根锚到临时目录：calc.py 真落这、真跑这，零污染
        os.environ["OWLAGENT_APP_DATA"] = self._root  # 终端审计日志也写临时区，跑完即清
        self._orig_call = agent._one_openai_call
        self._orig_confirmed = tools._CONFIRMED_SHELL
        # 编程闭环＝已被授权「写文件＋跑命令」的编程助手场景：授权门执行层收口后，run_tool 会拒未授权的
        #   write_file/edit_file/run_command，故须先把这两项授权，才能忠实模拟「真授权的编程助手」端到端跑通。
        self._orig_fsw = tools._ALLOW_FS_WRITE
        self._orig_shell = tools._ALLOW_SHELL
        tools.set_fs_write(True)
        tools.set_shell(True)

    def tearDown(self):
        agent._one_openai_call = self._orig_call          # 还原模型接缝，绝不影响别的用例
        tools._CONFIRMED_SHELL = self._orig_confirmed      # 还原确认闸
        tools.set_fs_write(self._orig_fsw)                 # 还原写文件授权
        tools.set_shell(self._orig_shell)                  # 还原跑命令授权
        for k, v in (("OWLAGENT_FS_ROOT", self._old_fs), ("OWLAGENT_APP_DATA", self._old_app)):
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self._root, ignore_errors=True)

    def test_model_writes_runs_sees_error_fixes_and_passes(self):
        calc_abs = os.path.join(self._root, "calc.py")
        # 跑脚本不是「只读安全」命令 → 须先把这条命令登记为「用户已确认」，否则会被确认闸拦下不执行。
        # 两次运行用的是**同一条命令字符串**，登记一次即可（确认不是一次性的、不会用一次就失效）。
        cmd = '"%s" "%s"' % (sys.executable, calc_abs)
        tools.set_confirmed_shell(cmd)

        state = {"step": 0, "cmd": cmd, "saw_error": False, "saw_success": False,
                 "first_run_out": "", "final_run_out": ""}
        agent._one_openai_call = _scripted_coder(state)

        provider = {"type": "openai-compatible", "baseURL": "https://x.example/v1",
                    "apiKey": "K", "model": "stub-coder"}
        user_messages = [{"role": "user",
                          "content": "帮我在 calc.py 写个 add 并自测，跑不过就改到跑通。"}]

        events = list(agent._run_one(provider, "你是编程助手。", user_messages))

        # ① 工具顺序：写 → 跑 → 改 → 再跑（循环真执行了每一步，才会发这些 tool 事件）
        tool_seq = [e["name"] for e in events if e.get("type") == "tool"]
        self.assertEqual(
            tool_seq, ["write_file", "run_command", "edit_file", "run_command"],
            "编程闭环必须真走完『写→跑→改→再跑』四步；顺序不符＝循环漏执行/多执行了某步",
        )

        # ② 第一次运行：真失败、且报错真被喂回给模型看到（这是「看报错」那一环）
        self.assertNotIn(
            "要你确认后才执行", state["first_run_out"],
            "第一次运行必须真过确认闸真跑了，绝不能被确认闸挡下拿『待确认』假装跑过",
        )
        self.assertIn("退出码", state["first_run_out"], "运行结果须带退出码＝命令真经 _run_shell 执行过")
        self.assertIn("AssertionError", state["first_run_out"],
                      "第一次运行（减号 bug）必须真失败、抛 AssertionError")
        self.assertTrue(state["saw_error"],
                        "第一次运行的报错（ADD_WRONG）必须真被喂回模型——模型靠它才知道要改")

        # ③ 改完第二次运行：真通过（这是闭环「改对了」那一环）
        self.assertIn("CALC_OK", state["final_run_out"], "改成加号后第二次运行必须真通过、打印 CALC_OK")
        self.assertTrue(state["saw_success"],
                        "第二次运行的成功（CALC_OK）必须真被喂回模型，闭环才算真正合上")

        # ④ 磁盘上的 calc.py 真被 edit_file 改对了（不是只在对话里说改了）
        with open(calc_abs, encoding="utf-8") as f:
            final_src = f.read()
        self.assertIn("return a + b", final_src, "edit_file 必须真把磁盘上的 calc.py 改成加号")
        self.assertNotIn("return a - b", final_src, "磁盘上的旧 bug（减号）必须真被替换掉")


if __name__ == "__main__":
    unittest.main()
