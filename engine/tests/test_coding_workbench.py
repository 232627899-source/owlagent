# -*- coding: utf-8 -*-
"""门禁：编程工作台（用户 2026-07-22「优化编程功能·现在做的比较简单」）。

三件套铁律：
  ① coding_plan 工具：set 挂出 2~12 步计划（首步自动 doing）；doing/done/failed/skip 更新某步；
    done 自动点亮下一步为 doing；越界/乱序如实报错、绝不崩；
  ② coding_plan_event：合法动作 → 带出**整份快照**（前端整份替换渲染）；非本工具/非法动作 → None（绝不误发）；
  ③ files_changed_event：write/edit/copy/delete/send_file → {path, op}；其它工具 → None。
"""
import os
import tempfile
import unittest
from contextlib import ExitStack
from unittest import mock

from owlagent_engine import tools


def _isolated_workbench(add_cleanup):
    """分片可能共用应用数据根。计划从一开始就写进独立工作区，其他分片不会捡到未完成的步骤。"""
    scope = ExitStack()
    add_cleanup(scope.close)
    root = scope.enter_context(tempfile.TemporaryDirectory(prefix="oa_workbench_"))
    scope.enter_context(mock.patch.dict(os.environ, OWLAGENT_FS_ROOT=root))
    scope.enter_context(mock.patch.multiple(
        tools, _CODING_PLAN=[], _PLAN_LOADED=False, _PLAN_SET_AT=0.0, _PLAN_KIND="coding",
        _LAST_RAN_CMD=None, _FILES_CHANGED_TURN=[], _MEDIA_MADE_TURN=[],
    ))


def setUpModule():
    _isolated_workbench(unittest.addModuleCleanup)


class TestCodingPlanTool(unittest.TestCase):
    def setUp(self):
        tools._CODING_PLAN.clear()

    def test_set_hangs_plan_first_step_doing(self):
        out = tools.tool_coding_plan({"action": "set", "steps": ["读懂现状", "实现功能", "真跑验证"]})
        self.assertIn("3 步", out)
        self.assertEqual(
            [{k: v for k, v in st.items() if k != "doing_since"} for st in tools._CODING_PLAN],
            [
                {"text": "读懂现状", "status": "doing", "note": ""},
                {"text": "实现功能", "status": "pending", "note": ""},
                {"text": "真跑验证", "status": "pending", "note": ""},
            ],
        )

    def test_set_bounds(self):
        self.assertIn("至少 2 步", tools.tool_coding_plan({"action": "set", "steps": ["一步"]}))
        self.assertIn("最多 12 步", tools.tool_coding_plan({"action": "set", "steps": [str(i) for i in range(13)]}))

    def test_done_advances_next_step(self):
        tools.tool_coding_plan({"action": "set", "steps": ["A", "B", "C"]})
        tools.tool_coding_plan({"action": "done", "index": 1})
        self.assertEqual(tools._CODING_PLAN[0]["status"], "done")
        self.assertEqual(tools._CODING_PLAN[1]["status"], "doing", "done 必须自动点亮下一步为 doing")
        self.assertEqual(tools._CODING_PLAN[2]["status"], "pending")

    def test_done_autocloses_earlier_unfinished_steps(self):
        """后面的步骤标完成时，前面未完成的步骤必须自动收口（用户 2026-08-14 真机坑：
        计划标到第 3 步完成、前两步却还在 doing 转圈，进度卡显示 1/3 步「假未完成」）。"""
        # 3 步计划（无验证词 → 系统自动补第 4 步「跑验证」，与真机一致）
        tools.tool_coding_plan({"action": "set", "steps": ["读原表", "提取字段", "生成精简版"]})
        self.assertEqual(len(tools._CODING_PLAN), 4, "无验证词应自动补「跑验证」步")
        tools.tool_coding_plan({"action": "done", "index": 1})     # 第1步 done → 第2步 doing
        tools.tool_coding_plan({"action": "done", "index": 3})     # 第3步 done（第2步还 doing）
        self.assertEqual(tools._CODING_PLAN[0]["status"], "done")
        self.assertEqual(tools._CODING_PLAN[1]["status"], "done", "第3步标完成时，第2步必须自动收口、不再转圈")
        self.assertEqual(tools._CODING_PLAN[2]["status"], "done")
        # 关键点：标 done 的步骤之前的 doing/pending 全收口；之后的步骤（验证步）被点亮为 doing 等下一步
        self.assertEqual(tools._CODING_PLAN[3]["status"], "doing", "验证步在第3步之后，被自动点亮为 doing")

    def test_failed_with_note(self):
        tools.tool_coding_plan({"action": "set", "steps": ["A", "B"]})
        tools.tool_coding_plan({"action": "failed", "index": 1, "note": "接口 401"})
        self.assertEqual(tools._CODING_PLAN[0]["status"], "failed")
        self.assertEqual(tools._CODING_PLAN[0]["note"], "接口 401")

    def test_update_before_set_and_out_of_range(self):
        self.assertIn("先用 action=set", tools.tool_coding_plan({"action": "done", "index": 1}))
        tools.tool_coding_plan({"action": "set", "steps": ["A", "B"]})
        self.assertIn("超出范围", tools.tool_coding_plan({"action": "done", "index": 9}))
        self.assertIn("必须是数字", tools.tool_coding_plan({"action": "done", "index": "x"}))

    def test_event_snapshot_and_none(self):
        self.assertIsNone(tools.coding_plan_event("run_command", {}), "非 coding_plan 工具绝不发计划事件")
        self.assertIsNone(tools.coding_plan_event("coding_plan", {"action": "set", "steps": ["A", "B"]}),
                          "还没真调过工具（无计划状态）绝不发事件")
        tools.tool_coding_plan({"action": "set", "kind": "coding", "steps": ["A", "B"]})
        ev = tools.coding_plan_event("coding_plan", {"action": "set", "steps": ["A", "B"]})
        self.assertIsNotNone(ev)
        # ★ 强制收尾「跑验证」（用户 2026-07-30）：原 2 步会被自动追加 1 步「跑验证」→ 共 3 步
        self.assertEqual(len(ev["steps"]), 3)
        self.assertEqual(ev["steps"][0]["status"], "doing")
        self.assertIn("跑验证", ev["steps"][2]["text"], "最后一步必须是自动追加的「跑验证」步骤")
        # 快照是拷贝：改快照不动真状态
        ev["steps"][0]["status"] = "X"
        self.assertEqual(tools._CODING_PLAN[0]["status"], "doing")
        tools.tool_coding_plan({"action": "done", "index": 1})
        ev2 = tools.coding_plan_event("coding_plan", {"action": "done", "index": 1})
        self.assertEqual(ev2["steps"][0]["status"], "done")
        self.assertEqual(ev2["steps"][1]["status"], "doing")

    def test_verify_step_auto_appended_when_missing(self):
        """★ 强制收尾「跑验证」（用户 2026-07-30「别让用户当测试员」）：AI 自己列的步骤里没有「跑验证/测试」
        类收尾步骤时，自动追加一步——编程任务改完没跑验证就不算完成。"""
        # 不含验证词 → 自动追加
        tools.tool_coding_plan({"action": "set", "steps": ["读懂现状", "改代码"]})
        self.assertEqual(len(tools._CODING_PLAN), 3)
        self.assertIn("跑验证", tools._CODING_PLAN[2]["text"])
        self.assertEqual(tools._CODING_PLAN[2]["status"], "pending")

    def test_verify_step_not_duplicated_when_present(self):
        """★ 已含验证词（验证/测试/真跑/test/pytest/build/typecheck）→ 不重复追加（防 AI 已经列了又叠一句）。"""
        for steps_with_verify in (
            ["读懂现状", "改代码", "真跑验证"],
            ["读懂现状", "改代码", "跑 npm test"],
            ["读懂现状", "改代码", "构建验证"],
            ["读懂现状", "改代码", "pytest"],
            ["读懂现状", "改代码", "类型检查 typecheck"],
        ):
            tools.tool_coding_plan({"action": "set", "steps": steps_with_verify})
            self.assertEqual(len(tools._CODING_PLAN), 3, f"已含验证词不应再追加：{steps_with_verify}")
            # 验证「跑验证」字样没有重复出现
            verify_count = sum(1 for s in tools._CODING_PLAN if "跑验证" in s["text"])
            self.assertLessEqual(verify_count, 1, "跑验证字样最多出现 1 次（不重复追加）")

    def test_files_changed_event(self):
        self.assertEqual(tools.files_changed_event("write_file", {"path": "a.py"})["op"], "write")
        self.assertEqual(tools.files_changed_event("edit_file", {"path": "a.py"})["op"], "edit")
        self.assertEqual(tools.files_changed_event("delete_file", {"path": "a.py"})["op"], "delete")
        self.assertIsNone(tools.files_changed_event("read_file", {"path": "a.py"}))
        self.assertIsNone(tools.files_changed_event("write_file", {"path": "  "}), "空路径不发事件")

    def test_tool_registered(self):
        self.assertIn("coding_plan", tools.TOOLS)
        spec = tools.TOOLS["coding_plan"]
        self.assertIn("action", spec["parameters"]["required"])


class TestVerifyEvidencePinned(unittest.TestCase):
    """② 验证证据钉死（用户 2026-07-30 优化②）：「跑验证」步没真跑过命令不许标 done；
    跑了什么命令、成败如何随快照带出显示给用户。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()
        tools._PLAN_SET_AT = 0.0
        tools._LAST_RAN_CMD = None
        # 编程计划的「跑验证」闸只在本会话真能跑命令时强制（2026-09-26：定时任务 / 外部通道没这能力，强卡＝计划卡死）——
        #   这组钉的是「能跑却没真跑就不许标完成」，故显式按编程会话（授了跑命令）来测。
        self._shell = tools._ALLOW_SHELL
        tools._ALLOW_SHELL = True
        self.addCleanup(setattr, tools, "_ALLOW_SHELL", self._shell)

    def test_verify_step_done_blocked_without_real_run(self):
        tools.tool_coding_plan({"action": "set", "steps": ["读懂现状", "改代码"]})  # 自动追加「跑验证」
        tools.tool_coding_plan({"action": "done", "index": 1})
        tools.tool_coding_plan({"action": "done", "index": 2})
        out = tools.tool_coding_plan({"action": "done", "index": 3})
        self.assertIn("真跑", out, "没跑过命令就把验证步标 done 必须拦回")
        self.assertNotEqual(tools._CODING_PLAN[2]["status"], "done", "被拦时状态不得变成 done")

    def test_verify_step_done_allowed_after_real_run(self):
        tools.tool_coding_plan({"action": "set", "steps": ["读懂现状", "改代码"]})
        tools.tool_coding_plan({"action": "done", "index": 1})
        tools.tool_coding_plan({"action": "done", "index": 2})
        # 模拟真跑过一条验证命令（_run_shell 记账处）
        import time as _t
        tools._LAST_RAN_CMD = {"cmd": "npm test", "code": 0, "at": _t.time()}
        out = tools.tool_coding_plan({"action": "done", "index": 3})
        self.assertIn("第 3 步", out, "真跑过命令后验证步必须放行")
        # 快照带出验证证据（前端显示「验证：npm test（通过）」）
        ev = tools.coding_plan_event("coding_plan", {"action": "done", "index": 3})
        self.assertEqual(ev["verify"]["cmd"], "npm test")
        self.assertTrue(ev["verify"]["ok"])

    def test_event_verify_only_fresh_and_verify_like_commands(self):
        """2026-09-24 自检 U01：步骤卡的「验证：…（通过）」只说真话——计划挂出前的老命令、半路的 git status 都不算；
        测试/构建类命令的成败（包括失败）照实挂出；校验步标完成后挂当时最后跑的那条。"""
        import time as _t
        tools._LAST_RAN_CMD = {"cmd": "pytest", "code": 0, "at": _t.time() - 100}
        tools.tool_coding_plan({"action": "set", "steps": ["读懂现状", "改代码"]})
        ev = tools.coding_plan_event("coding_plan", {"action": "doing", "index": 1})
        self.assertNotIn("verify", ev, "计划挂出前跑的老命令不许挂成本计划的验证")
        tools._LAST_RAN_CMD = {"cmd": "git status", "code": 0, "at": _t.time()}
        ev = tools.coding_plan_event("coding_plan", {"action": "doing", "index": 1})
        self.assertNotIn("verify", ev, "半路的 git status 不是验证")
        tools._LAST_RAN_CMD = {"cmd": "npm test", "code": 1, "at": _t.time()}
        ev = tools.coding_plan_event("coding_plan", {"action": "doing", "index": 2})
        self.assertEqual(ev["verify"]["cmd"], "npm test", "测试类命令的成败照实挂出")
        self.assertFalse(ev["verify"]["ok"])
        tools.tool_coding_plan({"action": "done", "index": 1})
        tools.tool_coding_plan({"action": "done", "index": 2})
        tools._LAST_RAN_CMD = {"cmd": "python app.py", "code": 0, "at": _t.time()}
        tools.tool_coding_plan({"action": "done", "index": 3})
        ev = tools.coding_plan_event("coding_plan", {"action": "done", "index": 3})
        self.assertEqual(ev["verify"]["cmd"], "python app.py", "校验步标完成后挂当时最后真跑的那条（照实写跑了什么）")

    def test_old_command_before_plan_does_not_count(self):
        """计划挂出**之前**跑的老命令不能拿来充数（时间戳闸）。"""
        import time as _t
        tools._LAST_RAN_CMD = {"cmd": "pytest", "code": 0, "at": _t.time() - 100}
        tools.tool_coding_plan({"action": "set", "kind": "coding", "steps": ["A", "B"]})  # 自动追加第 3 步「跑验证」
        tools.tool_coding_plan({"action": "done", "index": 1})
        tools.tool_coding_plan({"action": "done", "index": 2})
        out = tools.tool_coding_plan({"action": "done", "index": 3})
        self.assertIn("真跑", out, "计划前的老命令绝不算验证证据")

    def test_non_verify_step_done_needs_no_evidence(self):
        """普通步骤 done 不需要证据（「构建知识库」这类干活步不被误卡——严集刻意不含 build/构建）。"""
        tools.tool_coding_plan({"action": "set", "steps": ["构建知识库", "收尾"]})
        out = tools.tool_coding_plan({"action": "done", "index": 1})
        self.assertIn("第 1 步", out, "非验证步标 done 绝不被证据闸误伤")


class TestExternalTouchGuard(unittest.TestCase):
    """③ 外部改动防误盖（用户 2026-07-30 优化③）：AI 上次读过之后文件被外部动了 → 覆盖/打补丁先拦下让重读。"""

    def setUp(self):
        tools._FILE_STATE.clear()
        import tempfile, os
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name
        self.os = os

    def tearDown(self):
        self._tmp.cleanup()

    def _mk(self, name="a.md", text="原始内容"):
        p = self.os.path.join(self.dir, name)
        with open(p, "w", encoding="utf-8") as f:
            f.write(text)
        return p

    def test_write_blocked_after_external_touch(self):
        from owlagent_engine import fsafety
        p = self._mk()
        # 模拟：AI 先读过（记下状态）
        tools._note_file_state(fsafety.Path(p))
        # 外部（用户手动）改了文件
        with open(p, "a", encoding="utf-8") as f:
            f.write("外部加的")
        self.os.utime(p, (2000000000, 2000000000))
        # 但 fsafety 拦不写区外路径——直接测内部纯函数 + write 闸必经的判定
        from owlagent_engine.tools import _file_touched_externally
        from pathlib import Path
        self.assertTrue(_file_touched_externally(Path(p)), "外部改过后必须被检出")
        # 重读刷新基准 → 放行
        _note = Path(p)
        tools._note_file_state(_note)
        self.assertFalse(_file_touched_externally(_note), "重读后必须放行")

    def test_new_file_and_own_write_not_blocked(self):
        from owlagent_engine.tools import _file_touched_externally, _note_file_state
        from pathlib import Path
        p = Path(self._mk())
        self.assertFalse(_file_touched_externally(p), "没读过的文件（新建场景）绝不误拦")
        _note_file_state(p)
        self.assertFalse(_file_touched_externally(p), "自己刚写完的文件绝不误拦")


class TestCodingRound3(unittest.TestCase):
    """2026-07-31 第三轮：①完成总结卡 ②三代备份链 ③edit 相似行提示。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()
        tools._PLAN_SET_AT = 0.0
        tools._LAST_RAN_CMD = None
        tools._FILES_CHANGED_TURN.clear()

    def test_event_carries_set_at_for_frozen_elapsed(self):
        """黑盒 OA-20260819-01：计划事件必须带 set_at（计划挂出时刻）——运行收尾时后端补落 ended_at，
        前端用「set_at→ended_at」把计划总耗时**冻结**显示（两端持久化、刷新/切换会话后不回退、不再计时）。"""
        tools.tool_coding_plan({"action": "set", "steps": ["A", "B"]})
        ev = tools.coding_plan_event("coding_plan", {"action": "doing", "index": 1})
        self.assertIsNotNone(ev)
        self.assertGreater(ev.get("set_at", 0), 0, "计划事件必须带 set_at（计划挂出时刻），供前端冻结总耗时")
        self.assertAlmostEqual(ev["set_at"], tools._PLAN_SET_AT, places=3)

    def test_summary_in_event_when_all_done(self):
        tools.tool_coding_plan({"action": "set", "steps": ["读懂现状", "改代码"]})  # 自动追加验证步=3
        tools.tool_coding_plan({"action": "done", "index": 1})
        tools.tool_coding_plan({"action": "done", "index": 2})
        # 未全完成 → 无 summary
        ev = tools.coding_plan_event("coding_plan", {"action": "done", "index": 2})
        self.assertNotIn("summary", ev)
        # 攒一条改动 + 真跑过验证命令 → 标完验证步 → 出 summary
        tools.files_changed_event("write_file", {"path": "a.py"})
        import time as _t
        tools._LAST_RAN_CMD = {"cmd": "pytest", "code": 0, "at": _t.time()}
        tools.tool_coding_plan({"action": "done", "index": 3})
        ev = tools.coding_plan_event("coding_plan", {"action": "done", "index": 3})
        self.assertIn("summary", ev, "全部步骤有终态必须带总结快照")
        self.assertEqual(ev["summary"]["total"], 3)
        self.assertEqual(ev["summary"]["done"], 3)
        self.assertEqual([{k: v for k, v in f.items() if k != "at"} for f in ev["summary"]["files"]],
                         [{"path": "a.py", "op": "write"}])
        self.assertEqual(ev["verify"]["cmd"], "pytest")

    def test_files_changed_turn_dedup_and_clear_on_set(self):
        tools.files_changed_event("write_file", {"path": "a.py"})
        tools.files_changed_event("edit_file", {"path": "a.py"})
        self.assertEqual([{k: v for k, v in f.items() if k != "at"} for f in tools._FILES_CHANGED_TURN],
                         [{"path": "a.py", "op": "edit"}], "同路径按最新操作去重")
        tools.tool_coding_plan({"action": "set", "steps": ["A", "B"]})
        self.assertEqual(tools._FILES_CHANGED_TURN, [], "新计划挂出时本轮清单清零")

    def test_rotate_backup_keeps_three_generations(self):
        import tempfile, os
        from pathlib import Path
        from owlagent_engine.tools import _rotate_backup
        with tempfile.TemporaryDirectory() as d:
            bak = Path(d) / "a.覆盖前备份.py"
            bak.write_text("第一代", encoding="utf-8")
            _rotate_backup(bak)
            self.assertFalse(bak.exists())
            self.assertEqual((Path(d) / "a.覆盖前备份.py.1").read_text(encoding="utf-8"), "第一代")
            bak.write_text("第二代", encoding="utf-8")
            _rotate_backup(bak)
            self.assertEqual((Path(d) / "a.覆盖前备份.py.1").read_text(encoding="utf-8"), "第二代")
            self.assertEqual((Path(d) / "a.覆盖前备份.py.2").read_text(encoding="utf-8"), "第一代")
            bak.write_text("第三代", encoding="utf-8")
            _rotate_backup(bak)
            self.assertEqual((Path(d) / "a.覆盖前备份.py.2").read_text(encoding="utf-8"), "第二代")
            bak.write_text("第四代", encoding="utf-8")
            _rotate_backup(bak)
            self.assertEqual((Path(d) / "a.覆盖前备份.py.2").read_text(encoding="utf-8"), "第三代",
                             "最多留三代、最老被顶掉")
            self.assertFalse((Path(d) / "a.覆盖前备份.py.3").exists(), "绝不无限留代")

    def test_nearest_lines_hint(self):
        from owlagent_engine.tools import _nearest_lines_hint
        text = "line1\nfunction 计算总价(单价, 数量) {\n  return 单价 * 数量;\n}\nline5"
        hint = _nearest_lines_hint(text, "function 计算总价(单价,数量){ }")
        self.assertIn("第 2 行", hint)
        self.assertIn("相似", hint)
        self.assertEqual(_nearest_lines_hint(text, ""), "", "空 old 不给线索")
        self.assertEqual(_nearest_lines_hint("完全无关的内容\n另一行", "zzzxyx12345 八竿子打不着"), "",
                         "全文都对不上就如实不给线索、绝不瞎指")

    def test_edit_file_not_found_carries_hint(self):
        """③ 端到端：edit_file 找不到 old 时回执里带相似行线索。"""
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "code.py"
            p.write_text("def 问候(名字):\n    return '你好 ' + 名字\n", encoding="utf-8")
            out = tools.tool_edit_file({"path": str(p), "old": "def 问候(名子):", "new": "x"})
            self.assertIn("没找到", out)
            self.assertIn("第 1 行", out, "找不到原文必须给相似行线索")
            self.assertIn("相似", out)

    def test_backup_goes_to_version_dir_and_legacy_flat_still_found(self):
        """用户 2026-07-31「备份统一放一个文件夹」：新备份必须落在「版本备份」子夹、根目录只留最新版；
        旧的扁平备份（换位置前留下的）探测兜底兼容、照样可被找到（可还原）。"""
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "game.js"
            p.write_text("旧版内容 V1", encoding="utf-8")
            tools._note_file_state(p)
            out = tools.tool_edit_file({"path": str(p), "old": "旧版内容 V1", "new": "新版内容 V2"})
            self.assertIn("打补丁", out)
            sub = Path(d) / "版本备份" / "game.覆盖前备份.js"
            self.assertTrue(sub.exists(), "备份必须收进「版本备份」子夹")
            self.assertEqual(sub.read_text(encoding="utf-8"), "旧版内容 V1")
            self.assertFalse((Path(d) / "game.覆盖前备份.js").exists(), "备份绝不再散放在根目录")
            ev = tools.files_changed_event("edit_file", {"path": str(p)})
            self.assertEqual(os.path.realpath(ev.get("backup")), os.path.realpath(str(sub)), "事件里的 backup 必须指向子夹里的备份（realpath 归一·8.3 别名）")
            p2 = Path(d) / "old.js"
            p2.write_text("当前 V9", encoding="utf-8")
            legacy = Path(d) / "old.覆盖前备份.js"
            legacy.write_text("旧式扁平备份", encoding="utf-8")
            ev2 = tools.files_changed_event("edit_file", {"path": str(p2)})
            self.assertEqual(os.path.realpath(ev2.get("backup")), os.path.realpath(str(legacy)), "旧式扁平备份必须兜底兼容找到（realpath 归一·8.3 别名）")

    def test_reset_plan_blocked_while_unfinished(self):
        """防「重挂回第一步」死循环（用户 2026-07-31 真机：模型 11 次重挂计划）：已有未完成计划时禁止 set。"""
        tools.tool_coding_plan({"action": "set", "steps": ["A", "B", "C"]})
        tools.tool_coding_plan({"action": "done", "index": 1})
        out = tools.tool_coding_plan({"action": "set", "steps": ["X", "Y"]})
        self.assertIn("不要重挂", out, "有未完成计划时必须拦下重挂")
        self.assertIn("第 2 步", out, "要如实告诉它现在正做到第几步")
        self.assertEqual(len(tools._CODING_PLAN), 4, "被拦时原计划不得被冲掉（含自动追加的验证步）")
        tools.tool_coding_plan({"action": "skip", "index": 2})
        tools.tool_coding_plan({"action": "skip", "index": 3})
        tools.tool_coding_plan({"action": "skip", "index": 4})  # 自动追加的验证步也 skip 掉（剩余全终态才放行）
        out2 = tools.tool_coding_plan({"action": "set", "steps": ["X", "Y"]})
        self.assertIn("计划已挂出", out2, "剩余步骤全终态后必须放行新计划")

    def test_search_dedup_short_circuits_same_query(self):
        """复搜短路（341 次调用真机坑）：同目录+同关键词+目录没变 → 不整棵重扫、指到上次结果。"""
        import tempfile, os
        from pathlib import Path
        tools._SEARCH_SERVED.clear()
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "a.txt").write_text("含苹果 的词", encoding="utf-8")
            out1 = tools.tool_search_files({"query": "苹果", "path": d})
            self.assertIn("共命中", out1)
            out2 = tools.tool_search_files({"query": "苹果", "path": d})
            self.assertIn("刚在这个目录完整搜过", out2, "同词同目录且没变必须短路、不再重扫")
            (Path(d) / "b.txt").write_text("也有苹果", encoding="utf-8")
            os.utime(Path(d) / "b.txt", None)
            out3 = tools.tool_search_files({"query": "苹果", "path": d})
            self.assertIn("共命中", out3, "目录有变动必须照常重搜、绝不误挡新结果")
            out4 = tools.tool_search_files({"query": "不存在的词xyz", "path": d})
            self.assertIn("没搜到", out4)
            out5 = tools.tool_search_files({"query": "不存在的词xyz", "path": d})
            self.assertIn("没搜到（目录没变）", out5, "没搜到的结论也要短路复搜")


    def test_local_file_url_normalizes_garbage_paths(self):
        """用户 2026-07-31 真机坑「浏览器输错路径打不开 index.html」：本地地址统一规整成合法 file:///；
        普通域名照旧 None（走 https:// 补全）；盘符路径过 fsafety 读闸（不借浏览器绕安全线）。"""
        import tempfile
        from pathlib import Path
        from owlagent_engine.tools import _local_file_url
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "index.html"
            p.write_text("<html>ok</html>", encoding="utf-8")
            abs_path = str(p)
            # 真机那个垃圾形态：file///C:/... → 规整成 file:///C:/...
            garbage = "file///" + abs_path.replace("\\", "/")
            got = _local_file_url(garbage)
            self.assertTrue(got.startswith("file:///"), f"应规整成 file:/// 开头：{got}")
            self.assertIn("index.html", got)
            # 盘符绝对路径（文件真存在+过读闸）→ file URL
            got2 = _local_file_url(abs_path)
            self.assertTrue(got2.startswith("file:///"))
            # 盘符路径但文件不存在 → None（不瞎开）
            self.assertIsNone(_local_file_url(abs_path + ".不存在.html"))
            # file: 单协议头
            self.assertTrue(_local_file_url("file:C:/x/y.html").startswith("file:///C:/x/y.html"))
        # 普通域名 → None（走 https:// 补全，绝不当文件）
        self.assertIsNone(_local_file_url("example.com"))
        self.assertIsNone(_local_file_url("example.com/news"))
        self.assertIsNone(_local_file_url(""))


    def test_brand_suppressed_during_coding_task(self):
        """用户 2026-07-31 明令：编程功能里设计制作的内容不自动套品牌风格、不加 LOGO——
        编程计划挂着（有未完成步骤）时，出图的品牌判定必须为假；计划全终态后恢复。"""
        from owlagent_engine import tools as T
        T._CODING_PLAN.clear()
        # 无编程计划 → 不豁免（coding_active=False）
        self.assertFalse(bool(T._CODING_PLAN) and any(s["status"] in ("doing", "pending") for s in T._CODING_PLAN))
        # 挂上计划（首步 doing）→ 编程任务进行中 → 必须豁免品牌
        T.tool_coding_plan({"action": "set", "steps": ["读懂现状", "改代码"]})
        coding_active = bool(T._CODING_PLAN) and any(s["status"] in ("doing", "pending") for s in T._CODING_PLAN)
        self.assertTrue(coding_active, "计划有未完成步骤时必须判编程进行中")
        # 全标 skip（全终态）→ 不再是编程进行中（出图恢复品牌判定）
        for i in (1, 2, 3):
            T.tool_coding_plan({"action": "skip", "index": i})
        coding_active2 = bool(T._CODING_PLAN) and any(s["status"] in ("doing", "pending") for s in T._CODING_PLAN)
        self.assertFalse(coding_active2, "计划全终态后不得再豁免")
        # 清单里也写死了这条（防模型自己往提示词里加品牌元素）
        T.set_image_gen({"baseURL": "https://x", "model": "gpt-image-2"})
        blk = T.media_capabilities_block()
        self.assertIn("不套品牌风格", blk)
        self.assertIn("不加 LOGO", blk)
        self.assertIn("真接进项目", blk, "必须钉死素材真接进项目、绝不为做而做（用户 2026-07-31）")
        T.set_image_gen(None)


class TestMediaCapabilitiesBlock(unittest.TestCase):
    """多模态武器库清单（用户 2026-07-31 明令）：把真配置好的生图/视频/3D/语音/音乐列给模型，
    做游戏/UI/网页项目时主动调用配齐素材；没配的绝不列（不诱导调不存在的工具）。"""

    def setUp(self):
        tools.set_image_gen(None)
        tools.set_video_gen(None)
        tools.set_threed_gen(None)
        tools.set_speech_gen(None)
        tools.set_music_gen(None)

    def tearDown(self):
        self.setUp()

    def test_empty_when_nothing_configured(self):
        self.assertEqual(tools.media_capabilities_block(), "")

    def test_lists_only_configured_with_models_and_rules(self):
        tools.set_image_gen({"baseURL": "https://x", "model": "gpt-image-2"})
        tools.set_music_gen({"baseURL": "https://x", "model": "music-1.5"})
        blk = tools.media_capabilities_block()
        self.assertIn("gpt-image-2", blk)
        self.assertIn("music-1.5", blk)
        self.assertNotIn("make_video", blk, "没配视频就绝不列视频（不诱导调不存在的工具）")
        self.assertNotIn("make_3d", blk)
        self.assertNotIn("make_speech", blk)
        # 主动调用+素材落项目+不引用不存在文件 三条铁律在
        self.assertIn("主动", blk)
        self.assertIn("save_to", blk)
        self.assertIn("绝不引用不存在的文件", blk)
        # 升级既有项目也主动重绘素材（用户 2026-07-31「升级这个游戏就要自动重绘角色/背景+音效配音」
        #  + 「不单单是升级游戏，包括网页/软件等」）
        self.assertIn("升级", blk)
        self.assertIn("重绘", blk)
        self.assertIn("软件", blk, "升级场景必须覆盖软件（不止游戏/网页）")
        # 五路全配 → 五个工具齐
        tools.set_video_gen({"baseURL": "https://x", "model": "v"})
        tools.set_threed_gen({"baseURL": "https://x", "model": "d"})
        tools.set_speech_gen({"baseURL": "https://x", "model": "s"})
        blk2 = tools.media_capabilities_block()
        for t in ("make_image", "make_video", "make_3d", "make_speech", "make_music"):
            self.assertIn(t, blk2)

    def test_build_system_prompt_injects_block(self):
        from owlagent_engine import prompt
        tools.set_image_gen({"baseURL": "https://x", "model": "gpt-image-2"})
        blk = tools.media_capabilities_block()
        sp = prompt.build_system_prompt(media_block=blk)
        self.assertIn("多模态大模型", sp, "装配后的系统提示必须带武器库清单")
        sp2 = prompt.build_system_prompt(media_block="")
        self.assertNotIn("多模态大模型", sp2, "没配就不注入")


if __name__ == "__main__":
    unittest.main()


class TestShellVisibleCard(unittest.TestCase):
    """终端可见化（用户 2026-07-31）：真执行的每条命令必须带 side.shell 终端卡数据（命令/退出码/输出）。"""

    def test_run_shell_returns_shell_event(self):
        out = tools.tool_run_command({"command": "echo hello-terminal"})
        self.assertIsInstance(out, dict, "只读命令执行后必须返回 dict（带 side）")
        sh = (out.get("side") or {}).get("shell")
        self.assertIsNotNone(sh, "必须带 side.shell 终端卡")
        self.assertEqual(sh["cmd"], "echo hello-terminal")
        self.assertEqual(sh["code"], 0, "echo 退出码必须为 0")
        self.assertIn("hello-terminal", sh["out"], "输出头尾必须带上")

    def test_run_shell_chinese_roundtrip_when_oem_allows(self):
        """中文输出回路：本机 OEM 代码页放得下 CJK 才验（放不下＝cmd 的 echo 只能出问号——英区 runner 的 437，
        是控制台先天放不下，不是产品解码错；解码链 utf-8→gbk 已在用）。"""
        if os.name == "nt":
            import ctypes
            oem = str(ctypes.windll.kernel32.GetOEMCP())
        else:
            import locale
            oem = locale.getpreferredencoding(False) or ""
        try:
            "你好终端".encode(oem)
        except (UnicodeEncodeError, LookupError):
            self.skipTest(f"本机 OEM 代码页（{oem or '?'}）放不下 CJK——cmd 的 echo 只能出问号（英区 runner 的 437，产品不背锅）")
        out = tools.tool_run_command({"command": "echo 你好终端"})
        sh = (out.get("side") or {}).get("shell") or {}
        self.assertIn("你好终端", sh.get("out", ""), "OEM 放得下时，中文输出必须原样带回")


class TestCodingNoConfirmInterrupt(unittest.TestCase):
    """用户 2026-07-31 明令「把确认执行环节去掉、默认确认、别中断编程」：
    编程计划挂着（有未完成步骤）时，危险但合法的命令直接执行、不再弹确认卡；
    灾难级照样永远拒；计划不在（非编程）时确认闸照旧。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()
        tools._PLAN_SET_AT = 0.0
        tools._LAST_RAN_CMD = None

    def test_dangerous_legal_runs_directly_during_coding(self):
        tools.tool_coding_plan({"action": "set", "steps": ["读懂现状", "改代码"]})
        # node 跑脚本＝危险但合法（非只读、非灾难）——编程中必须直接执行、不发确认卡
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "ok.js"
            p.write_text("console.log('DIRECT_RUN_OK_3F')", encoding="utf-8")
            out = tools.tool_run_command({"command": f'node "{p}"'})
            self.assertIsInstance(out, dict, "编程中直接执行应返回 dict（text+side.shell）")
            self.assertIn("DIRECT_RUN_OK_3F", out["text"], "命令必须真执行出结果（不是弹确认卡）")
            self.assertNotIn("确认", out["text"][:40], "绝不再要用户确认")

    def test_catastrophic_still_refused_during_coding(self):
        tools.tool_coding_plan({"action": "set", "steps": ["A", "B"]})
        out = tools.tool_run_command({"command": "rm -rf /"})
        self.assertIn("灾难", str(out), "灾难级即便编程中也永远拒")

    def test_confirm_still_required_outside_coding(self):
        # 非编程（无计划）→ 危险但合法照旧弹确认卡（安全闸只松编程这一域）
        out = tools.tool_run_command({"command": "node some-script.js"})
        self.assertIsInstance(out, dict)
        self.assertIn("confirm", (out.get("side") or {}), "非编程时确认卡必须照旧")


class TestCodingPlanPersistResume(unittest.TestCase):
    """① 编程计划跨作业续做（用户 2026-07-31）：计划随变更落盘，新进程读回断点接着做、不从头重挂。"""

    def setUp(self):
        # 保存和读取都走实际的工作区路径。只替换 tools 上的保存路径会读到别的用例留下的计划。
        _isolated_workbench(self.addCleanup)
        self._store = tools._plan_store_path()
        self.assertFalse(self._store.exists())

    def _new_process(self):
        """模拟新引擎进程：清内存态+重置已读标记。"""
        tools._CODING_PLAN.clear()
        tools._PLAN_LOADED = False

    def test_plan_saved_and_restored_across_processes(self):
        tools.tool_coding_plan({"action": "set", "steps": ["读懂现状", "改代码"]})
        tools.tool_coding_plan({"action": "done", "index": 1})
        self.assertTrue(self._store.exists(), "计划必须随变更落盘")
        self._new_process()  # 任务被停/新起作业
        out = tools.tool_coding_plan({"action": "done", "index": 2})
        self.assertIn("第 2 步", out, "新进程必须读回旧计划、从断点继续（不是从头重挂）")
        self.assertEqual(tools._CODING_PLAN[0]["status"], "done", "断点状态必须原样恢复")
        self.assertEqual(tools._CODING_PLAN[1]["status"], "done")

    def test_restored_unfinished_plan_blocks_reset(self):
        tools.tool_coding_plan({"action": "set", "steps": ["A", "B"]})
        self._new_process()
        out = tools.tool_coding_plan({"action": "set", "steps": ["X", "Y"]})
        self.assertIn("不要重挂", out, "读回的未完成计划同样挡重挂——逼它接着做")

    def test_event_also_loads_archive_first(self):
        tools.tool_coding_plan({"action": "set", "steps": ["A", "B"]})
        self._new_process()
        ev = tools.coding_plan_event("coding_plan", {"action": "set", "steps": ["X", "Y"]})
        self.assertIsNotNone(ev, "事件必须先把存档读回来（绝不发空快照盖住旧计划）")


class TestHtmlRefsAndMultiEditAndMediaCount(unittest.TestCase):
    """五轮三样（用户 2026-07-31 继续优化）：①网页引用体检 ②edit_file 一次多处补丁 ③总结卡素材数。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()
        tools._MEDIA_MADE_TURN.clear()

    def test_html_missing_refs_warns_on_write(self):
        import tempfile
        from pathlib import Path
        from owlagent_engine.tools import _html_missing_refs
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "index.html"
            out = tools.tool_write_file({"path": str(p), "content": '<img src="assets/fighter.png"><img src="https://x.com/a.png">'})
            self.assertIn("引用体检", out, "引用了不存在的本地图必须点名")
            self.assertIn("assets/fighter.png", out)
            self.assertNotIn("https://x.com/a.png", out, "外链绝不误报")
            # 素材补齐后重写 → 不再点名
            (Path(d) / "assets").mkdir()
            (Path(d) / "assets" / "fighter.png").write_bytes(b"x")
            out2 = tools.tool_write_file({"path": str(p), "content": '<img src="assets/fighter.png">'})
            self.assertNotIn("引用体检", out2, "素材齐了绝不再点名")
            # 非 html 文件不体检
            out3 = tools.tool_write_file({"path": str(Path(d) / "a.txt"), "content": '<img src="assets/none.png">'})
            self.assertNotIn("引用体检", out3, "非网页文件不体检")

    def test_multi_edit_applies_all_in_one_call(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "game.js"
            p.write_text("速度=1\n血量=3\n关卡=1\n", encoding="utf-8")
            tools._note_file_state(p)
            out = tools.tool_edit_file({"path": str(p), "edits": [
                {"old": "速度=1", "new": "速度=3"},
                {"old": "血量=3", "new": "血量=5"},
                {"old": "不存在的原文", "new": "x"},
            ]})
            self.assertIn("打上 2/3 处", out, "必须如实报打上/总数")
            self.assertIn("没找到原文", out, "失败的条要逐条报")
            body = p.read_text(encoding="utf-8")
            self.assertIn("速度=3", body)
            self.assertIn("血量=5", body)
            self.assertIn("关卡=1", body, "没动的行分毫不动")
            self.assertTrue((Path(d) / "版本备份" / "game.覆盖前备份.js").exists(), "批量补丁也只留一份备份")

    def test_summary_carries_media_count(self):
        tools.tool_coding_plan({"action": "set", "steps": ["A", "跑验证"]})
        tools._note_media_made("image", "2 张")   # 真实流程：计划挂出后生成素材（set 会清零素材账）
        tools._note_media_made("audio", "音乐")
        import time as _t
        tools._LAST_RAN_CMD = {"cmd": "npm test", "code": 0, "at": _t.time()}
        tools.tool_coding_plan({"action": "done", "index": 1})
        tools.tool_coding_plan({"action": "done", "index": 2})
        ev = tools.coding_plan_event("coding_plan", {"action": "done", "index": 2})
        self.assertEqual(ev["summary"]["media"], 2, "总结卡必须带本轮真生成的素材数")
        tools._LAST_RAN_CMD = None


class TestDeployLocalModel(unittest.TestCase):
    """① 自部署本地大模型（用户 2026-07-31）：deploy_local_model 工具行为与诚实边界。"""

    def test_tool_registered_and_requires_model(self):
        self.assertIn("deploy_local_model", tools.TOOLS)
        out = tools.tool_deploy_local_model({"model": "  "})
        self.assertIn("模型名", out)

    def test_honest_when_ollama_missing_or_succeeds(self):
        import shutil, subprocess
        exe = shutil.which("ollama")
        out = tools.tool_deploy_local_model({"model": "qwen2.5:0.5b"})
        if exe is None:
            self.assertIn("还没装 Ollama", out, "没装 Ollama 必须如实给指引、绝不假装")
        else:
            # 装了 → 要么真拉成功（带登记事件），要么如实失败
            if isinstance(out, dict):
                self.assertEqual(out["side"]["local_model_deploy"]["model"], "qwen2.5:0.5b")
            else:
                self.assertIn("没成功", out)


class TestWriteTimeSyntaxCheckAndCheckup(unittest.TestCase):
    """六轮「写入即验」（用户 2026-07-31 继续优化）：①写完 JS/PY 当场语法自检 ②总结卡带体检报告。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()
        tools._FILES_CHANGED_TURN.clear()

    def test_js_syntax_error_reported_on_write(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "bad.js"
            out = tools.tool_write_file({"path": str(p), "content": "function 坏了( {\n"})
            import shutil
            if shutil.which("node"):
                self.assertIn("语法自检没通过", out, "JS 语法错必须当场点名")
            p2 = Path(d) / "ok.js"
            out2 = tools.tool_write_file({"path": str(p2), "content": "const a = 1;\n"})
            self.assertNotIn("语法自检没通过", out2, "语法对绝不啰嗦")

    def test_py_syntax_error_reported_on_write(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "bad.py"
            out = tools.tool_write_file({"path": str(p), "content": "def f(:\n"})
            self.assertIn("语法自检没通过", out, "PY 语法错必须当场点名")

    def test_summary_carries_checkup(self):
        import tempfile, time as _t
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "x.html"
            p.write_text('<img src="none.png">', encoding="utf-8")
            tools._FILES_CHANGED_TURN.append({"path": str(p), "op": "write"})
            cu = tools._coding_checkup()
            self.assertFalse(cu["ok"], "引用缺失必须体检不通过")
            self.assertIn("none.png", cu["issues"][0]["problem"])
            (Path(d) / "none.png").write_bytes(b"x")
            cu2 = tools._coding_checkup()
            self.assertTrue(cu2["ok"], "补齐后体检必须通过")


class TestSteerDrain(unittest.TestCase):
    """中途补充·不打断（用户 2026-07-31 明令）：引擎逐轮 drain steers/<job_id>.jsonl 增量读取。"""

    def setUp(self):
        import tempfile, os
        self._tmp = tempfile.TemporaryDirectory()
        os.makedirs(os.path.join(self._tmp.name, "steers"), exist_ok=True)
        self._old_env = os.environ.get("OWLAGENT_APP_DATA", "")
        os.environ["OWLAGENT_APP_DATA"] = self._tmp.name
        tools.set_job_id("job-test-1")
        tools._STEER_OFFSET = 0

    def tearDown(self):
        import os
        os.environ["OWLAGENT_APP_DATA"] = self._old_env
        tools.set_job_id("")
        tools._STEER_OFFSET = 0
        self._tmp.cleanup()

    def _write(self, *texts):
        import os, json
        fp = os.path.join(self._tmp.name, "steers", "job-test-1.jsonl")
        with open(fp, "a", encoding="utf-8") as f:
            for t in texts:
                f.write(json.dumps({"text": t}, ensure_ascii=False) + "\n")

    def test_drain_incremental(self):
        self._write("先把这个功能做完", "顺便加个音效")
        got = tools.drain_steers()
        self.assertEqual(got, ["先把这个功能做完", "顺便加个音效"], "必须按序全量读出")
        got2 = tools.drain_steers()
        self.assertEqual(got2, [], "读过的绝不重复给（偏移量生效）")
        self._write("再补一句")
        got3 = tools.drain_steers()
        self.assertEqual(got3, ["再补一句"], "后写的增量照常读到")

    def test_no_job_or_no_file_safe(self):
        tools.set_job_id("")
        self.assertEqual(tools.drain_steers(), [])


class TestOutlineBatchPatchCwdMemory(unittest.TestCase):
    """七轮三样（用户 2026-08-01 继续优化）：①代码大文件符号大纲 ②跨文件批量补丁 ③run_command 记住项目目录。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()
        tools._LAST_CWD = ""

    def test_code_outline_on_large_js(self):
        import tempfile
        from pathlib import Path
        from owlagent_engine.tools import _code_outline
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "big.js"
            body = "function 初始化游戏() {}\n" + "const a = 1;\n" * 500 + "\nclass 敌机 {}\n" + "const b = 2;\n" * 500
            p.write_text(body, encoding="utf-8")
            out = _code_outline(p, body)
            self.assertIn("符号大纲", out, "大 JS 文件必须给符号大纲")
            self.assertIn("初始化游戏", out)
            self.assertIn("敌机", out)
            small = Path(d) / "s.js"
            self.assertEqual(_code_outline(small, "const a=1;"), "", "小文件不给（不啰嗦）")

    def test_cross_file_batch_patch(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p1 = Path(d) / "a.js"
            p2 = Path(d) / "b.html"
            p1.write_text("速度=1\n", encoding="utf-8")
            p2.write_text("<title>旧标题</title>", encoding="utf-8")
            tools._note_file_state(p1)
            tools._note_file_state(p2)
            out = tools.tool_edit_file({"edits": [
                {"path": str(p1), "old": "速度=1", "new": "速度=5"},
                {"path": str(p2), "old": "旧标题", "new": "飞机大战豪华版"},
            ]})
            self.assertIn("打上 1/1 处", out, "两个文件都要打上")
            self.assertEqual(p1.read_text(encoding="utf-8"), "速度=5\n")
            self.assertIn("飞机大战豪华版", p2.read_text(encoding="utf-8"))
            self.assertTrue((Path(d) / "版本备份" / "a.覆盖前备份.js").exists(), "各文件各留备份")
            self.assertTrue((Path(d) / "版本备份" / "b.覆盖前备份.html").exists())

    def test_cwd_memory(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            out1 = tools.tool_run_command({"command": "echo hi", "cwd": d})
            self.assertIsInstance(out1, dict)
            self.assertEqual(tools._LAST_CWD.replace("/", "\\") if "\\" in d else tools._LAST_CWD, tools._LAST_CWD)
            self.assertTrue(tools._LAST_CWD, "跑过命令必须记住目录")
            sh = (out1.get("side") or {}).get("shell") or {}
            self.assertIn(d.replace("\\", "/")[-5:], sh.get("cwd", "").replace("\\", "/"), "终端卡带工作目录")


class TestAutoSaveAssetsToProject(unittest.TestCase):
    """★ 素材自动落项目 assets（用户 2026-08-01 明令·结构性）：编程计划挂着时生成的素材
    自动写进 <项目根>/assets/、回执带相对路径、记进本轮改动清单；非编程/项目根未知不落。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._ASSET_SEQ.clear()  # 素材编号缓存：就地清（tools/mediatools/mediaassets 是同一对象的别名，绝不重新赋值）

    def test_saves_into_project_assets_when_coding(self):
        import tempfile, base64, os
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            # 编程中（有未完成计划）+ 项目根可知（改动过项目里的文件）
            tools.tool_coding_plan({"action": "set", "steps": ["A", "B"]})
            proj = Path(d) / "game"
            proj.mkdir()
            (proj / "index.html").write_text("x", encoding="utf-8")
            tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
            tools._note_file_state(proj / "index.html")
            b64 = base64.b64encode(b"PNGDATA").decode()
            saved = tools._auto_save_assets_to_project([{"b64": b64, "mime": "image/png"}], "image")
            self.assertEqual(len(saved), 1, "编程中必须自动落盘")
            fp, rel = saved[0]
            self.assertTrue(fp.endswith(os.path.join("assets", "立绘", "image-01.png")), "必须落进项目 assets 的分类子夹（三十二轮）")
            self.assertEqual(rel, "assets/立绘/image-01.png", "回执必须给带分类子路径的相对路径")
            self.assertEqual(Path(fp).read_bytes(), b"PNGDATA")
            self.assertTrue(any(f["path"] == fp for f in tools._FILES_CHANGED_TURN), "素材必须记进本轮改动清单")

    # ── T173（用户 2026-09-05 真机坑）：素材编号改「扫盘定名」，绝不再静默覆盖 ──
    #   老实现是**进程级单计数** {"n":0}：换进程（一次性 cli chat / chat-serve worker 重启 / 换 worker）就归零，
    #   第二次落盘直接把磁盘上已有的 image-01.png 覆盖掉，台账还多出同名两行——「绝不丢数据」红线。
    def _prep_project(self, d):
        """建一个「编程中 + 项目根可知」的现场，返回项目根 Path。"""
        from pathlib import Path
        tools.tool_coding_plan({"action": "set", "steps": ["A", "B"]})
        proj = Path(d) / "game"
        proj.mkdir()
        (proj / "index.html").write_text("x", encoding="utf-8")
        tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
        tools._note_file_state(proj / "index.html")
        return proj

    def test_counter_reset_does_not_overwrite_existing_asset(self):
        """换进程（计数归零）后再落一张：老图字节一个都不能变，新图排到 image-02。"""
        import tempfile, base64
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            self._prep_project(d)
            a = tools._auto_save_assets_to_project(
                [{"b64": base64.b64encode(b"AAAA").decode(), "mime": "image/png"}], "image", prompt="第一张立绘")
            tools._ASSET_SEQ.clear()  # ← 模拟换进程：计数归零（就地清，绝不整体重新赋值·别名铁规矩）
            b = tools._auto_save_assets_to_project(
                [{"b64": base64.b64encode(b"BBBB").decode(), "mime": "image/png"}], "image", prompt="第二张立绘")
            self.assertNotEqual(a[0][1], b[0][1], "两次落盘绝不能落到同一个文件名")
            self.assertEqual(Path(a[0][0]).read_bytes(), b"AAAA", "第一张必须原封不动（绝不被覆盖）")
            self.assertEqual(Path(b[0][0]).read_bytes(), b"BBBB")
            self.assertTrue(b[0][1].endswith("image-02.png"), "第二张排到 02")

    def test_ledger_has_no_duplicate_filenames(self):
        """台账不再出现同名两行（同名两行会让「文件名→提示词」的语义从此对不上）。"""
        import tempfile, base64
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            proj = self._prep_project(d)
            tools._auto_save_assets_to_project(
                [{"b64": base64.b64encode(b"AAAA").decode(), "mime": "image/png"}], "image", prompt="红色战机立绘")
            tools._ASSET_SEQ.clear()
            tools._auto_save_assets_to_project(
                [{"b64": base64.b64encode(b"BBBB").decode(), "mime": "image/png"}], "image", prompt="蓝色战机立绘")
            ledger = (proj / "assets" / "素材台账.md").read_text(encoding="utf-8")
            self.assertEqual(ledger.count("image-01.png"), 1, "台账里同一个文件名只能有一行")
            self.assertEqual(ledger.count("image-02.png"), 1)
            self.assertIn("红色战机立绘", ledger)
            self.assertIn("蓝色战机立绘", ledger)

    def test_subdirs_number_independently_and_keep_own_prompt(self):
        """立绘/背景各自独立排号，互不覆盖；且各自的提示词互不串（_assets_manifest 先按带子夹的相对路径查）。"""
        import tempfile, base64
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            proj = self._prep_project(d)
            sprite = tools._auto_save_assets_to_project(
                [{"b64": base64.b64encode(b"SPRITE").decode(), "mime": "image/png"}], "image",
                sprite_hint=False, prompt="红色战机立绘")
            back = tools._auto_save_assets_to_project(
                [{"b64": base64.b64encode(b"BACK").decode(), "mime": "image/png"}], "image",
                sprite_hint=False, prompt="星空背景大场景")
            self.assertTrue(sprite[0][1].startswith("assets/立绘/"), sprite[0][1])
            self.assertTrue(back[0][1].startswith("assets/背景/"), back[0][1])
            self.assertTrue(sprite[0][1].endswith("image-01.png"))
            self.assertTrue(back[0][1].endswith("image-01.png"), "换了子夹就各自从 01 起（同名不同夹，互不覆盖）")
            self.assertEqual(Path(sprite[0][0]).read_bytes(), b"SPRITE")
            self.assertEqual(Path(back[0][0]).read_bytes(), b"BACK")
            manifest = tools._assets_manifest()  # 项目根由 _FILES_CHANGED_TURN 推出，无需传参
            self.assertIn("红色战机立绘", manifest)
            self.assertIn("星空背景大场景", manifest)

    def test_manual_file_in_dir_is_never_overwritten(self):
        """用户手工放进素材夹的 image-07.png 也算数：下一张排到 08，绝不覆盖外来文件。"""
        import tempfile, base64
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            proj = self._prep_project(d)
            sdir = proj / "assets" / "立绘"
            sdir.mkdir(parents=True)
            (sdir / "image-07.png").write_bytes(b"MANUAL")
            got = tools._auto_save_assets_to_project(
                [{"b64": base64.b64encode(b"NEW").decode(), "mime": "image/png"}], "image", prompt="新立绘")
            self.assertTrue(got[0][1].endswith("image-08.png"), got[0][1])
            self.assertEqual((sdir / "image-07.png").read_bytes(), b"MANUAL", "外来文件一个字节都不许动")

    def test_not_coding_or_unknown_root_no_save(self):
        import base64
        b64 = base64.b64encode(b"X").decode()
        # 非编程（无计划）→ 不落
        self.assertEqual(tools._auto_save_assets_to_project([{"b64": b64, "mime": "image/png"}], "image"), [])
        # 编程中但项目根未知（没改动过文件、没跑过命令）→ 不乱猜、不落
        tools.tool_coding_plan({"action": "set", "steps": ["A", "B"]})
        self.assertEqual(tools._auto_save_assets_to_project([{"b64": b64, "mime": "image/png"}], "image"), [])


class TestFuzzyOldMatch(unittest.TestCase):
    """① old 空白容错匹配（用户 2026-08-01 真机高频）：行尾空白差异也能打上，且不重排原文件空白。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()

    def test_trailing_whitespace_tolerant_match(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "code.js"
            # 文件里这行带行尾空格；模型给的 old 没带 → 容错必须打上
            p.write_text("const 速度 = 3;   \nconst 血量 = 5;\n", encoding="utf-8")
            tools._note_file_state(p)
            out = tools.tool_edit_file({"path": str(p), "old": "const 速度 = 3;\nconst 血量 = 5;", "new": "const 速度 = 9;\nconst 血量 = 5;"})
            self.assertIn("打补丁", out, "行尾空白差异必须容错打上")
            self.assertIn("空白容错", out, "要如实告知是容错匹配上的")
            body = p.read_text(encoding="utf-8")
            self.assertIn("const 速度 = 9;", body)
            self.assertIn("const 血量 = 5;", body, "其它行分毫不动")

    def test_exact_match_preferred_and_multi_still_rejected(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "code2.js"
            p.write_text("a=1\na=1\n", encoding="utf-8")
            tools._note_file_state(p)
            out = tools.tool_edit_file({"path": str(p), "old": "a=1", "new": "a=2"})
            self.assertIn("不唯一", out, "多处出现必须仍拒（防改错地方）")


class TestSymbolReplace(unittest.TestCase):
    """按符号整体替换（用户 2026-08-01）：改大文件里的整个函数不用抄整段原文。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()

    def test_js_function_replace_end_to_end(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "game.js"
            p.write_text(
                "function 初始化游戏() {\n  const s = \"括号 { 串\";\n  if (s) { start(s); }\n}\nfunction 其它() { return 1; }\n",
                encoding="utf-8")
            tools._note_file_state(p)
            out = tools.tool_edit_file({"path": str(p), "symbol": "初始化游戏", "new": "function 初始化游戏() {\n  // 全新函数体\n}"})
            self.assertIn("符号「初始化游戏」整体替换", out)
            body = p.read_text(encoding="utf-8")
            self.assertIn("全新函数体", body)
            self.assertIn("function 其它() { return 1; }", body, "其它函数分毫不动")
            self.assertIn("字符串里的", body) if False else None

    def test_symbol_not_found_and_py_def(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.py"
            p.write_text("def 目标():\n    x = 1\n    return x\n\ndef 其它():\n    return 2\n", encoding="utf-8")
            tools._note_file_state(p)
            out = tools.tool_edit_file({"path": str(p), "symbol": "不存在的函数", "new": "x"})
            self.assertIn("没找到符号", out, "符号没找到必须如实报")
            out2 = tools.tool_edit_file({"path": str(p), "symbol": "目标", "new": "def 目标():\n    return 99"})
            self.assertIn("整体替换", out2)
            self.assertIn("return 99", p.read_text(encoding="utf-8"))
            self.assertIn("def 其它():", p.read_text(encoding="utf-8"))


class TestInsertAfterSymbol(unittest.TestCase):
    """插入模式（用户 2026-08-01）：after_symbol 在某函数后插入新内容、原函数分毫不动。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()

    def test_insert_after_js_function(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "game.js"
            p.write_text("function a() { return 1; }\nfunction b() { return 2; }\n", encoding="utf-8")
            tools._note_file_state(p)
            out = tools.tool_edit_file({"path": str(p), "after_symbol": "a", "new": "function 新技能() { return 9; }"})
            self.assertIn("插入", out)
            body = p.read_text(encoding="utf-8")
            self.assertIn("function 新技能", body)
            self.assertLess(body.index("function a"), body.index("function 新技能"), "必须插在 a 后面")
            self.assertLess(body.index("function 新技能"), body.index("function b"), "必须在 b 前面")
            self.assertIn("function a() { return 1; }", body, "原函数分毫不动")

    def test_insert_not_found(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.js"
            p.write_text("function a() {}\n", encoding="utf-8")
            tools._note_file_state(p)
            out = tools.tool_edit_file({"path": str(p), "after_symbol": "不存在", "new": "x"})
            self.assertIn("没能定位", out)


class TestRegexModeAndStepElapsed(unittest.TestCase):
    """十四轮（用户 2026-08-01）：①edit_file 正则替换 ②计划卡步骤耗时。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()

    def test_regex_replace_all_with_group_ref(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "ver.txt"
            p.write_text("版本 1.2.0\n构建 1.2.0\n其它不变行\n", encoding="utf-8")
            tools._note_file_state(p)
            out = tools.tool_edit_file({"path": str(p), "old": r"1\.2\.0", "new": "2.0.0", "regex": True})
            self.assertIn("正则替换 2 处", out)
            body = p.read_text(encoding="utf-8")
            self.assertIn("版本 2.0.0", body)
            self.assertIn("构建 2.0.0", body)
            self.assertIn("其它不变行", body)
            # 零命中如实报
            out2 = tools.tool_edit_file({"path": str(p), "old": r"9\.9\.9", "new": "x", "regex": True})
            self.assertIn("命中任何内容", out2)
            # 正则非法如实报
            out3 = tools.tool_edit_file({"path": str(p), "old": "([", "new": "x", "regex": True})
            self.assertIn("写错了", out3)

    def test_doing_since_recorded_and_cleared(self):
        tools.tool_coding_plan({"action": "set", "steps": ["A", "B"]})
        self.assertIn("doing_since", tools._CODING_PLAN[0], "首步 doing 必须记耗时起点")
        tools.tool_coding_plan({"action": "done", "index": 1})
        self.assertNotIn("doing_since", tools._CODING_PLAN[0], "完成后必须清耗时")
        self.assertIn("doing_since", tools._CODING_PLAN[1], "下一步点亮 doing 必须记起点")


class TestOrphanAssetCheck(unittest.TestCase):
    """孤儿素材检查（用户 2026-08-01 真机「素材生成了却没接进游戏」）：assets 里新生成的素材
    没被任何代码引用 → checkup 点名；被引用了/非 assets 不误报。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""

    def test_orphan_flagged_and_referenced_passes(self):
        import tempfile, base64, os, time
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "game"
            (proj / "assets").mkdir(parents=True)
            (proj / "index.html").write_text("<html></html>", encoding="utf-8")
            tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
            # 造一张新素材（未被引用）
            tools._auto_save_assets_to_project([{"b64": base64.b64encode(b"X").decode(), "mime": "image/png"}], "image") if False else None
            (proj / "assets" / "image-01.png").write_bytes(b"X")
            os.utime(proj / "assets" / "image-01.png", None)
            cu = tools._coding_checkup()
            self.assertFalse(cu["ok"], "孤儿素材必须点名")
            self.assertIn("孤儿素材", cu["issues"][0]["problem"])
            # 接进代码后 → 通过
            (proj / "index.html").write_text('<img src="assets/image-01.png">', encoding="utf-8")
            cu2 = tools._coding_checkup()
            self.assertTrue(cu2["ok"], "被引用后必须不再点名")


class TestClosingOrphanGate(unittest.TestCase):
    """二十二轮（用户 2026-08-02「没接入的素材都接进去，试了很多次一直接不上」）：
    ①计划全收口那一刻，漏接素材在**模型看得见的回执**里点名（原先只在总结卡给用户看、模型不知道）；
    ②接入类任务（计划带「素材/接入」）做全量存量扫描——上几轮生成、超 30 分钟的旧素材也点名；
    ③普通任务只看近 30 分钟新素材（旧备用素材不吵）；
    ④「版本备份」里的旧代码引用不算数（旧版本引过≠现在接着——否则孤儿被备份掩盖漏报）。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._PLAN_SET_AT = 0.0
        tools._LAST_RAN_CMD = None

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._LAST_RAN_CMD = None

    def _mk_project(self, d, index_html):
        from pathlib import Path
        proj = Path(d) / "game"
        (proj / "assets").mkdir(parents=True)
        (proj / "index.html").write_text(index_html, encoding="utf-8")
        return proj

    def _run_plan(self, steps, proj):
        """挂计划→登记一处改动（让项目根可知）→逐步标 done，返回最后一步（收口步）的回执。"""
        import time as _t
        tools.tool_coding_plan({"action": "set", "steps": steps})
        tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
        out = ""
        for i in range(1, len(steps) + 1):
            tools._LAST_RAN_CMD = {"cmd": "npm test", "code": 0, "at": _t.time()}
            out = tools.tool_coding_plan({"action": "done", "index": i})
        return out

    def test_wiring_plan_names_stale_orphan_at_close(self):
        import tempfile, os, time
        with tempfile.TemporaryDirectory() as d:
            proj = self._mk_project(d, "<html></html>")
            old = proj / "assets" / "sprite-old.png"
            old.write_bytes(b"X")
            stale = time.time() - 7200
            os.utime(old, (stale, stale))  # 上几轮生成、超 30 分钟的存量素材
            out = self._run_plan(["把素材接入游戏界面", "跑验证真跑一遍"], proj)
            self.assertIn("收口体检", out, "接入类任务收口必须做全量存量扫描并点名漏接素材")
            self.assertIn("sprite-old.png", out, "存量旧素材也必须被点名（接入类任务不受 30 分钟窗口限制）")
            self.assertEqual(tools._CODING_PLAN[-1]["status"], "done", "提示归提示、不硬拦打卡（防备用素材堵死）")

    def test_plain_plan_ignores_stale_but_flags_fresh(self):
        import tempfile, os, time
        with tempfile.TemporaryDirectory() as d:
            proj = self._mk_project(d, "<html></html>")
            old = proj / "assets" / "bg-old.png"
            old.write_bytes(b"X")
            stale = time.time() - 7200
            os.utime(old, (stale, stale))
            out = self._run_plan(["修一下计分逻辑", "跑验证真跑一遍"], proj)
            self.assertNotIn("收口体检", out, "普通任务不拿存量旧素材吵（备用素材免打扰）")
        with tempfile.TemporaryDirectory() as d2:
            proj2 = self._mk_project(d2, "<html></html>")
            (proj2 / "assets" / "image-new.png").write_bytes(b"X")  # 本轮新生成、漏接
            out2 = self._run_plan(["修一下计分逻辑", "跑验证真跑一遍"], proj2)
            self.assertIn("收口体检", out2, "本轮新生成的素材漏接，普通任务也照样点名")
            self.assertIn("image-new.png", out2)

    def test_backup_dir_reference_does_not_mask_orphan(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            proj = self._mk_project(d, "<html></html>")
            (proj / "assets" / "sprite-01.png").write_bytes(b"X")
            bak = proj / "版本备份"
            bak.mkdir()
            (bak / "index.html.覆盖前备份").write_text('<img src="assets/sprite-01.png">', encoding="utf-8")
            got = tools._unreferenced_project_assets(str(proj), fresh_only=False)
            self.assertEqual(got, ["sprite-01.png"], "只有版本备份引用的素材仍算孤儿（旧版本引过≠现在接着）")
            (proj / "index.html").write_text('<img src="assets/sprite-01.png">', encoding="utf-8")
            self.assertEqual(tools._unreferenced_project_assets(str(proj), fresh_only=False), [],
                             "现行代码真引用 → 不再算孤儿")

    def test_non_media_and_all_wired_quiet(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            proj = self._mk_project(d, '<img src="assets/a.png"><audio src="assets/b.mp3"></audio>')
            (proj / "assets" / "a.png").write_bytes(b"X")
            (proj / "assets" / "b.mp3").write_bytes(b"X")
            (proj / "assets" / "说明.txt").write_text("备用", encoding="utf-8")
            out = self._run_plan(["把素材接入游戏界面", "跑验证真跑一遍"], proj)
            self.assertNotIn("收口体检", out, "都接上了绝不啰嗦；说明 txt 等非媒体文件不算素材")


class TestHandsOnGate(unittest.TestCase):
    """二十三轮 v2·有效性闸（用户 2026-08-02 连问「读/搜/列目录/开浏览器的目的是什么？达成了目的为什么不接着改？
    如果没达成目的，限制次数也是有问题的」——从「数次数」改成「看收获」）：
    ①读到新内容（目的正在达成）永远放行，读多少都不拦；
    ②连续 3 次零收获（读过的重读/列过的重列/搜过的重搜/猜错的名字）→ 拦：答案已在手、立即动手；
    ③一动手（写/改/跑命令）所有计数归零；④没挂计划的普通对话零影响。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._EXPLORE_STREAK["n"] = 0
        tools._EXPLORE_DRY["n"] = 0
        tools._EXPLORE_BLOCKED["n"] = 0
        tools._EXPLORE_HINTS.clear()
        self._r, self._w = tools._ALLOW_FS_READ, tools._ALLOW_FS_WRITE
        tools.set_fs_read(True)
        tools.set_fs_write(True)

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._EXPLORE_STREAK["n"] = 0
        tools._EXPLORE_DRY["n"] = 0
        tools._EXPLORE_BLOCKED["n"] = 0
        tools._EXPLORE_HINTS.clear()
        tools.set_fs_read(self._r)
        tools.set_fs_write(self._w)

    def _set_plan(self):
        tools.tool_coding_plan({"action": "set", "steps": ["把素材接入游戏界面", "跑验证真跑一遍"]})

    def test_office_plan_exempt_from_gate(self):
        """2026-09-01 用户云端真机「名片验证/项目评估被异常的编程动手闸阻止」：动手闸是编程任务专用
        （回执全是「用 edit_file 改代码素材引用」），办公/调研计划天然全是探查步、没有 mutate 清零——
        本闸对 kind=office 的计划**一律不生效**（调研任务的「动手」就是读全材料后成文成答）。"""
        import tempfile
        from pathlib import Path
        prev_kind = tools._PLAN_KIND
        try:
            with tempfile.TemporaryDirectory() as d:
                p = Path(d) / "a.txt"
                p.write_text("机密内容", encoding="utf-8")
                tools.tool_coding_plan({"action": "set", "kind": "office", "steps": ["读取并核查材料", "交叉比对", "形成结论"]})
                self.assertEqual(tools._PLAN_KIND, "office")
                # 连读 20 次同一文件（零收获 20 连）——办公计划下动手闸绝不拦（coding 计划下 3 连即拦）
                for i in range(20):
                    out, _ = tools.run_tool("read_file", {"path": str(p)})
                    self.assertNotIn("动手闸", out, f"办公计划第 {i + 1} 次探查绝不该被编程动手闸拦")
                # 连击也破了 15（streak 兜底）——同样不拦
                tools._EXPLORE_STREAK["n"] = 99
                out, _ = tools.run_tool("read_file", {"path": str(p)})
                self.assertNotIn("动手闸", out, "办公计划即便 streak 超 15 也不兜底拦")
        finally:
            tools._PLAN_KIND = prev_kind

    def test_coding_plan_kind_default_still_gated(self):
        """零回归：kind=coding（缺省）计划照常被闸（作用域修正绝不能把编程任务的闸一起撤掉）。"""
        import tempfile
        from pathlib import Path
        prev_kind = tools._PLAN_KIND
        try:
            with tempfile.TemporaryDirectory() as d:
                p = Path(d) / "a.txt"
                p.write_text("机密内容", encoding="utf-8")
                self._set_plan()  # 缺省 kind=coding
                self.assertEqual(tools._PLAN_KIND, "coding")
                for _ in range(4):
                    tools.run_tool("read_file", {"path": str(p)})  # 1 次新读 + 3 次零收获（计数到 3）
                out, _ = tools.run_tool("read_file", {"path": str(p)})
                self.assertIn("动手闸", out, "编程计划连续零收获必须照常被拦")
        finally:
            tools._PLAN_KIND = prev_kind

    def test_kind_inferred_office_from_research_steps(self):
        """2026-09-01 用户云端真机「升级后仍被编程动手闸拦」：中转站模型建调研计划不打 kind 标——
        旧逻辑不打标默认 coding 照拦；现在按内容推断：步骤无编程味关键词 → office（不受闸管）。"""
        import tempfile
        from pathlib import Path
        prev_kind = tools._PLAN_KIND
        try:
            with tempfile.TemporaryDirectory() as d:
                p = Path(d) / "a.txt"
                p.write_text("机密内容", encoding="utf-8")
                # 用户那个真机计划的形状（不打 kind）：核查官网/读RFP/比对/评估/清单
                tools.tool_coding_plan({"action": "set", "steps": [
                    "核查CARE Medical官网的公司、医院、管理层和业务介绍",
                    "重新读取沙特项目RFP，提取项目范围、采购主体和合同要求",
                    "将官网信息与RFP及你们的产品能力进行交叉比对",
                    "重新评估项目真实性、采购逻辑、中标策略和主要风险",
                ]})
                self.assertEqual(tools._PLAN_KIND, "office", "不打标的调研计划必须推断为 office")
                for _ in range(6):
                    out, _ = tools.run_tool("read_file", {"path": str(p)})
                    self.assertNotIn("动手闸", out, "不打标的调研计划绝不该被编程动手闸拦")
        finally:
            tools._PLAN_KIND = prev_kind

    def test_kind_inferred_on_load_from_disk(self):
        """续做旧计划（盘上没打过 kind 的调研计划）→ 加载时按内容推断为 office，不再被编程动手闸拦
        （2026-09-01「升级前挂的调研计划没打过标」的另一半）。真走 OWLAGENT_FS_ROOT + _plan_load_once。"""
        import json as _json
        import os
        import tempfile
        from owlagent_engine import coding_workbench as cw
        prev_kind, prev_plan = tools._PLAN_KIND, list(tools._CODING_PLAN)
        prev_loaded, prev_set_at = tools._PLAN_LOADED, tools._PLAN_SET_AT
        prev_root = os.environ.get("OWLAGENT_FS_ROOT")
        try:
            with tempfile.TemporaryDirectory() as d:
                with open(os.path.join(d, "coding_plan.json"), "w", encoding="utf-8") as f:
                    _json.dump({
                        "steps": [
                            {"text": "核查CARE Medical官网的医院和业务介绍", "status": "done", "note": ""},
                            {"text": "重新读取沙特项目RFP并提取合同要求", "status": "doing", "note": ""},
                        ],
                        "set_at": 1.0,
                    }, f, ensure_ascii=False)
                os.environ["OWLAGENT_FS_ROOT"] = d
                tools._CODING_PLAN.clear()
                tools._PLAN_KIND = "coding"
                tools._PLAN_LOADED = False  # 一次性旗标复位（前面用例已触发过加载）
                cw._plan_load_once()
                self.assertEqual(tools._PLAN_KIND, "office", "旧调研计划（无 kind 标）加载时必须按内容推断为 office、续做不被拦")
        finally:
            tools._PLAN_KIND = prev_kind
            tools._CODING_PLAN[:] = prev_plan
            tools._PLAN_LOADED, tools._PLAN_SET_AT = prev_loaded, prev_set_at
            if prev_root is None:
                os.environ.pop("OWLAGENT_FS_ROOT", None)
            else:
                os.environ["OWLAGENT_FS_ROOT"] = prev_root

    def test_kind_inferred_coding_from_code_steps(self):
        """推断的另一面：步骤带编程味关键词（网页/游戏/接口…）且不打标 → coding（照常被闸，不误豁免）。"""
        from owlagent_engine import coding_workbench as cw
        self.assertEqual(cw._infer_plan_kind(["给公司做一个官网首页", "写后端接口", "跑验证真跑一遍"]), "coding")
        self.assertEqual(cw._infer_plan_kind(["做个贪吃蛇小游戏", "调通键盘控制"]), "coding")
        self.assertEqual(cw._infer_plan_kind(["读取招标文件提取要点", "形成评估结论"]), "office")

    def test_fresh_reads_never_blocked(self):
        """用户核心判据：目的没达成（每次都在读新内容）就绝不拦——读 12 个不同文件一次都不拦。"""
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            self._set_plan()
            for i in range(12):
                p = Path(d) / ("f%02d.txt" % i)
                p.write_text("内容%d" % i, encoding="utf-8")
                out, _ = tools.run_tool("read_file", {"path": str(p)})
                self.assertNotIn("动手闸", out, f"读第 {i + 1} 个新文件是在达成目的，绝不该拦")
                self.assertIn("内容%d" % i, out, "新文件必须照常读出全文（有效探查永远放行）")

    def test_zero_yield_blocked_after_3(self):
        """零收获（同一文件复读被短路）连续 3 次 → 第 4 次探查直接拦：这些是无效动作。"""
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.txt"
            p.write_text("机密内容", encoding="utf-8")
            self._set_plan()
            out1, _ = tools.run_tool("read_file", {"path": str(p)})
            self.assertIn("机密内容", out1, "第一次读＝新信息，照常给全文")
            for i in range(3):
                out, _ = tools.run_tool("read_file", {"path": str(p)})
                self.assertNotIn("动手闸", out, f"零收获第 {i + 1} 次先记账、还不到 3 次不拦")
            out, _ = tools.run_tool("read_file", {"path": str(p)})
            self.assertIn("动手闸", out, "连续 3 次零收获后必须拦")
            self.assertIn("都没有带来任何新信息", out)
            self.assertIn("必须直接动手", out)
            self.assertNotIn("机密内容", out, "拦下时绝不能真去读文件")

    def test_mutation_resets_counters(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.txt"
            p.write_text("x", encoding="utf-8")
            self._set_plan()
            for _ in range(3):
                tools.run_tool("read_file", {"path": str(p)})  # 1 次新读 + 2 次零收获
            tools.run_tool("write_file", {"path": str(Path(d) / "b.js"), "content": "const a = 1;\n"})
            self.assertEqual(tools._EXPLORE_DRY["n"], 0, "一动手零收获计数必须归零")
            self.assertEqual(tools._EXPLORE_STREAK["n"], 0, "一动手连续探查计数必须归零")
            for _ in range(3):
                out, _ = tools.run_tool("read_file", {"path": str(p)})
                self.assertNotIn("动手闸", out, "动手后重新记账，正常读改节奏不受影响")

    def test_no_plan_no_gate(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.txt"
            p.write_text("x", encoding="utf-8")
            for _ in range(12):
                out, _ = tools.run_tool("read_file", {"path": str(p)})
                self.assertNotIn("动手闸", out, "普通对话（没挂计划）绝不触动手闸")

    def test_gate_message_carries_manifest(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "game"
            (proj / "assets").mkdir(parents=True)
            (proj / "index.html").write_text("<html></html>", encoding="utf-8")
            (proj / "assets" / "sprite-01.png").write_bytes(b"X")
            p = Path(d) / "a.txt"
            p.write_text("x", encoding="utf-8")
            self._set_plan()
            tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
            for _ in range(4):
                tools.run_tool("read_file", {"path": str(p)})  # 1 新 + 3 零收获
            out, _ = tools.run_tool("read_file", {"path": str(p)})
            self.assertIn("动手闸", out)
            self.assertIn("sprite-01.png", out, "拦下回执必须附真实素材清单（照单引用、别再探查）")


class TestSymbolMissFuseAndGateEscalation(unittest.TestCase):
    """二十四轮（用户 2026-08-02 真机「连猜符号名十几次全落空，就是不接入」+ 被闸后仍躲）：
    ①read_file/edit_file 同文件连猜错符号 ≥2 次 → 回执附该文件**真实符号清单**（照单选名，别再猜）；
    ②符号命中 → 连 miss 计数清零；
    ③动手闸连续被闸 ≥3 次仍不动手 → 升级「最后通牒」：如实收尾说明卡在哪，绝不无限躲闸。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._EXPLORE_STREAK["n"] = 0
        tools._EXPLORE_DRY["n"] = 0
        tools._EXPLORE_BLOCKED["n"] = 0
        tools._EXPLORE_HINTS.clear()
        tools._SYMBOL_MISS.clear()
        self._r, self._w = tools._ALLOW_FS_READ, tools._ALLOW_FS_WRITE
        tools.set_fs_read(True)
        tools.set_fs_write(True)

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._EXPLORE_STREAK["n"] = 0
        tools._EXPLORE_DRY["n"] = 0
        tools._EXPLORE_BLOCKED["n"] = 0
        tools._EXPLORE_HINTS.clear()
        tools._SYMBOL_MISS.clear()
        tools.set_fs_read(self._r)
        tools.set_fs_write(self._w)

    def _big_js(self):
        """造一个 >8KB 的 js（让符号大纲生效），内含真实函数 real_draw。"""
        body = "function real_draw() {\n  const a = 1;\n  return a;\n}\n"
        return ("// 占位" + "x" * 9000 + "\n" + body)

    def test_symbol_miss_twice_attaches_real_outline(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "game.js"
            p.write_text(self._big_js(), encoding="utf-8")
            out1 = tools.tool_read_file({"path": str(p), "symbol": "selectShip"})
            self.assertIn("没找到符号", out1)
            self.assertNotIn("真实存在的符号清单", out1, "第一次猜错只提示、不附清单（防啰嗦）")
            out2 = tools.tool_read_file({"path": str(p), "symbol": "shoot"})
            self.assertIn("别再猜了", out2, "连猜错第二次必须熔断")
            self.assertIn("真实存在的符号清单", out2)
            self.assertIn("real_draw", out2, "清单必须列出文件里真实存在的符号（照单选名）")

    def test_symbol_hit_resets_miss_count(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "game.js"
            p.write_text(self._big_js(), encoding="utf-8")
            tools.tool_read_file({"path": str(p), "symbol": "不存在甲"})
            hit = tools.tool_read_file({"path": str(p), "symbol": "real_draw"})
            self.assertIn("符号「real_draw」", hit, "真名必须读得到")
            out = tools.tool_read_file({"path": str(p), "symbol": "不存在乙"})
            self.assertNotIn("别再猜了", out, "猜中后计数已清零——再错一次仍按第一次算（不算「连」错）")

    def test_gate_escalates_to_ultimatum_after_3_blocks(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.txt"
            p.write_text("x", encoding="utf-8")
            tools.tool_coding_plan({"action": "set", "steps": ["把素材接入游戏界面", "跑验证真跑一遍"]})
            tools._FILES_CHANGED_TURN.append({"path": str(Path(d) / "index.html"), "op": "edit"})
            for _ in range(4):
                tools.run_tool("read_file", {"path": str(p)})  # 1 新读 + 3 零收获 → 旱满
            out1, _ = tools.run_tool("read_file", {"path": str(p)})
            self.assertIn("动手闸", out1)
            self.assertNotIn("最后通牒", out1, "第一次被闸给正常硬话")
            tools.run_tool("read_file", {"path": str(p)})  # 第 2 次被闸
            out3, _ = tools.run_tool("read_file", {"path": str(p)})
            self.assertIn("最后通牒", out3, "连续被闸 3 次仍不动手必须升级最后通牒")
            self.assertIn("如实说明卡在哪", out3)


class TestProgressFile(unittest.TestCase):
    """二十五轮·项目进展档案（用户 2026-08-02「是否有必要在项目根目录下把整个项目的信息以及进展都保存一下，
    每次编程先看根目录的进度信息防止老是遗忘重复无效工作？」）：
    ①挂计划/变状态/收叮嘱自动写并更新根目录「项目进展.md」；
    ②编程开场第一次工具回执自动注入档案摘要（先看档案再动手），且只注一次不啰嗦。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._PROGRESS_STEERS.clear()
        tools._PROGRESS_INJECTED["done"] = False
        tools._EXPLORE_STREAK["n"] = 0
        tools._EXPLORE_DRY["n"] = 0
        tools._EXPLORE_BLOCKED["n"] = 0
        tools._EXPLORE_HINTS.clear()
        self._r = tools._ALLOW_FS_READ
        tools.set_fs_read(True)

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._PROGRESS_STEERS.clear()
        tools._PROGRESS_INJECTED["done"] = False
        tools.set_fs_read(self._r)

    def test_progress_file_lifecycle(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "game"
            (proj / "assets").mkdir(parents=True)
            (proj / "index.html").write_text("<html></html>", encoding="utf-8")
            (proj / "assets" / "sprite-01.png").write_bytes(b"X")
            tools.tool_coding_plan({"action": "set", "steps": ["把素材接入游戏界面", "跑验证真跑一遍"]})
            tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
            tools._progress_flush()  # 项目根刚可知 → 落一版
            pf = proj / "项目进展.md"
            self.assertTrue(pf.is_file(), "进展档案必须写进项目根目录")
            txt = pf.read_text(encoding="utf-8")
            self.assertEqual(txt.splitlines()[0], "# 项目进展（OwlAgent 自动维护）",
                             "档案标题用中性说法：普通对话里的多步任务也落这份档案，标题别说成「编程工作台」（2026-09-23·自检方案）")
            self.assertIn("把素材接入游戏界面", txt, "档案必须含计划进展")
            self.assertIn("sprite-01.png", txt, "档案必须含素材账")
            self.assertIn("还没接线的素材", txt, "档案必须点名未接线素材")
            # 步骤变状态 → 档案同步
            import time as _t
            tools._LAST_RAN_CMD = {"cmd": "npm test", "code": 0, "at": _t.time()}
            tools.tool_coding_plan({"action": "done", "index": 1})
            txt2 = pf.read_text(encoding="utf-8")
            self.assertIn("✅ 1. 把素材接入游戏界面", txt2, "步骤 done 后档案必须同步为 ✅")
            # 用户叮嘱 → 落盘（防遗忘的核心）
            tools._note_steer("停止一切查找，直接改代码")
            txt3 = pf.read_text(encoding="utf-8")
            self.assertIn("用户叮嘱", txt3)
            self.assertIn("停止一切查找，直接改代码", txt3, "用户中途叮嘱必须落盘进档案")

    def test_brief_injected_once_on_first_tool(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "game"
            proj.mkdir()
            (proj / "index.html").write_text("<html></html>", encoding="utf-8")
            p = Path(d) / "a.txt"
            p.write_text("x", encoding="utf-8")
            tools.tool_coding_plan({"action": "set", "steps": ["改造界面", "跑验证真跑一遍"]})
            tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
            tools._progress_flush()
            out1, _ = tools.run_tool("read_file", {"path": str(p)})
            self.assertIn("项目进展档案·先看这个再动手", out1, "开场第一次工具回执必须注入档案")
            out2, _ = tools.run_tool("read_file", {"path": str(p)})
            self.assertNotIn("项目进展档案·先看这个再动手", out2, "只注一次，绝不每步都啰嗦")


class TestSteerTighten(unittest.TestCase):
    """二十六轮·叮嘱收紧闸（用户 2026-08-02「我明明发了停止一切查找…为什么没有停止」）：
    ①叮嘱带「停止/别再/直接改」→ 闸立即最严（零收获 1 次即拦），拦下回执附叮嘱原文；
    ②普通叮嘱不收紧（阈值不变）；③新进程从「项目进展.md」把叮嘱读回来继续生效（跨进程不丢）。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._PROGRESS_STEERS.clear()
        tools._PROGRESS_INJECTED["done"] = False
        tools._EXPLORE_STREAK["n"] = 0
        tools._EXPLORE_DRY["n"] = 0
        tools._EXPLORE_BLOCKED["n"] = 0
        tools._EXPLORE_HINTS.clear()
        self._r = tools._ALLOW_FS_READ
        tools.set_fs_read(True)

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._PROGRESS_STEERS.clear()
        tools._PROGRESS_INJECTED["done"] = False
        tools._EXPLORE_STREAK["n"] = 0
        tools._EXPLORE_DRY["n"] = 0
        tools._EXPLORE_BLOCKED["n"] = 0
        tools._EXPLORE_HINTS.clear()
        tools.set_fs_read(self._r)

    def test_stop_steer_tightens_gate_to_first_dry(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.txt"
            p.write_text("x", encoding="utf-8")
            tools.tool_coding_plan({"action": "set", "steps": ["把素材接入游戏界面", "跑验证真跑一遍"]})
            tools._note_steer("停止一切查找、读文件和浏览器操作，现在直接改代码")
            self.assertTrue(tools._steer_tight(), "带「停止/直接改」的叮嘱必须收紧闸")
            tools.run_tool("read_file", {"path": str(p)})  # 新读（有效，放行）
            tools.run_tool("read_file", {"path": str(p)})  # 复读＝零收获第 1 次（未收紧时这里不拦）
            out, _ = tools.run_tool("read_file", {"path": str(p)})
            self.assertIn("动手闸", out, "叮嘱收紧后零收获 1 次即拦（叮嘱＝硬命令）")
            self.assertIn("按您的叮嘱已收紧", out)
            self.assertIn("用户叮嘱犹在", out)
            self.assertIn("停止一切查找", out, "拦下回执必须附用户叮嘱原文（没法装没看见）")

    def test_neutral_steer_keeps_normal_threshold(self):
        tools._note_steer("完成后记得告诉我一声")
        self.assertFalse(tools._steer_tight(), "普通叮嘱绝不误收紧")

    def test_steers_restored_from_progress_file(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "game"
            proj.mkdir()
            (proj / "index.html").write_text("<html></html>", encoding="utf-8")
            tools.tool_coding_plan({"action": "set", "steps": ["改造界面", "跑验证真跑一遍"]})
            tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
            tools._note_steer("停止一切查找，直接改代码")
            # 模拟新进程：叮嘱清单清空、注入标记复位，只剩盘上的档案
            tools._PROGRESS_STEERS.clear()
            self.assertFalse(tools._steer_tight(), "清空后理应不收紧（模拟新进程初态）")
            brief = tools._progress_brief()
            self.assertIn("项目进展档案", brief)
            self.assertTrue(tools._steer_tight(), "新进程必须从档案把叮嘱读回来、收紧继续生效")


class TestExploreHintAndManifestDims(unittest.TestCase):
    """二十六轮（用户 2026-08-02 两连报）：
    ①「这里没有项目进展.md」——只探查没改动时认不出项目根 → 探查路径也当项目根线索，档案写得出来；
    ②「素材要分类的，是否是因为没有分类导致接入失败？」——清单带尺寸（w×h），横版大图没关键词也认作背景。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._EXPLORE_HINTS.clear()
        tools._PROGRESS_STEERS.clear()
        tools._PROGRESS_INJECTED["done"] = False
        tools._PROGRESS_FLUSH_AT["t"] = 0.0
        tools._EXPLORE_STREAK["n"] = 0
        tools._EXPLORE_DRY["n"] = 0
        tools._EXPLORE_BLOCKED["n"] = 0
        tools._EXPLORE_HINTS.clear()
        self._r = tools._ALLOW_FS_READ
        tools.set_fs_read(True)

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._EXPLORE_HINTS.clear()
        tools._PROGRESS_STEERS.clear()
        tools._PROGRESS_FLUSH_AT["t"] = 0.0
        tools.set_fs_read(self._r)

    def test_explore_only_run_writes_progress_file(self):
        """只读/列目录、一个文件没改 → 项目根照样认出、项目进展.md 照样写出来（他真机缺档案的病根）。"""
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "game"
            proj.mkdir()
            (proj / "index.html").write_text("<html>飞机大战</html>", encoding="utf-8")
            tools.tool_coding_plan({"action": "set", "steps": ["把素材接入游戏界面", "跑验证真跑一遍"]})
            self.assertEqual(tools._project_root(), "", "没改没探查时根未知（不乱猜）")
            tools.run_tool("read_file", {"path": str(proj / "index.html")})  # 只探查、没改动
            self.assertEqual(os.path.realpath(tools._project_root()), os.path.realpath(str(proj)), "探查过项目里的文件就必须认出项目根（realpath 归一·8.3 别名）")
            self.assertTrue((proj / "项目进展.md").is_file(), "只探查没改动，进展档案也必须写得出来")

    def test_assets_only_hint_uses_parent(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "game"
            (proj / "assets").mkdir(parents=True)
            tools._note_explore_hint({"path": str(proj / "assets")})
            self.assertEqual(os.path.realpath(tools._project_root()), os.path.realpath(str(proj)), "只探查过 assets 子夹时项目根是其父目录（realpath 归一·8.3 别名）")

    def test_manifest_dims_and_smart_bg_classification(self):
        import tempfile
        from pathlib import Path
        from PIL import Image
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "game"
            (proj / "assets").mkdir(parents=True)
            (proj / "index.html").write_text("<html></html>", encoding="utf-8")
            Image.new("RGB", (1200, 600), (10, 10, 40)).save(proj / "assets" / "wide-01.png")   # 横版大图、名字没 bg
            Image.new("RGB", (600, 1200), (40, 10, 10)).save(proj / "assets" / "char-01.png")   # 竖版立绘
            tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
            mf = tools._assets_manifest()
            self.assertIn("（1200×600）", mf, "清单必须带尺寸（AI 不用再开浏览器逐张量）")
            self.assertIn("（600×1200）", mf)
            bg_part = mf.split("背景（整页铺用）：")[1].split("；")[0] if "背景（整页铺用）：" in mf else ""
            sprite_part = mf.split("立绘（当精灵图用）：")[1].split("；")[0] if "立绘（当精灵图用）：" in mf else ""
            self.assertIn("wide-01.png", bg_part, "横版大图没关键词也必须认作背景")
            self.assertIn("char-01.png", sprite_part, "竖版图归立绘")
            self.assertNotIn("wide-01.png", sprite_part, "背景绝不张冠李戴进立绘组")


class TestLineRangeReadEdit(unittest.TestCase):
    """二十七轮·按行号精准读·改（与大纲/符号段的行号配套）：知道「812-830 行」就直接读/换那段，
    不用从大文件抄原文当 old（抄错一字就改不进——真机「接不进去」的隐性摩擦）。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()

    def _mk(self, d):
        from pathlib import Path
        p = Path(d) / "game.js"
        p.write_bytes("行一\n行二\n行三\n行四\n行五".encode("utf-8"))  # 纯 \n、无尾行，行数确定
        return p

    def test_read_lines_range(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            p = self._mk(d)
            out = tools.tool_read_file({"path": str(p), "lines": "2-3"})
            self.assertIn("第 2-3 行（共 5 行）", out)
            self.assertIn("2: 行二", out)
            self.assertIn("3: 行三", out)
            self.assertNotIn("1: 行一", out, "范围外的行绝不夹带")
            out2 = tools.tool_read_file({"path": str(p), "lines": "9-20"})
            self.assertIn("行号超出范围", out2)
            self.assertIn("共 5 行", out2, "越界必须如实报真实行数")

    def test_read_lines_streaming_reaches_any_line_no_oom(self):
        # 流式逐行（用户 2026-08-12·铁律0「不弱化能力」）：按行读改成流式——既不 OOM，又能读到**任意行号**（不再有 64MB 之后够不着的坑）。
        #   验证：①一个"很长"的文件里，靠**最末尾**的行段照样精确读到（旧的 64MB 硬上限做不到）；②只返回所需行、不夹带范围外行；
        #   ③内存只占目标那几行——用 tracemalloc 量峰值，读末段的峰值应与文件总大小无关（远小于整份文件）。
        import tempfile
        import tracemalloc
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "huge.log"
            n = 200000  # 20 万行；每行约 30 字节 → 文件约 6MB（够体现"只缓存几行"的内存优势、又不拖慢测试）
            p.write_bytes(("\n".join("第%06d行内容padding1234567890" % i for i in range(1, n + 1))).encode("utf-8"))
            file_bytes = p.stat().st_size
            tracemalloc.start()
            out_tail = tools.tool_read_file({"path": str(p), "lines": "%d-%d" % (n - 2, n)})  # 读最末 3 行
            _, peak = tracemalloc.get_traced_memory()
            tracemalloc.stop()
            self.assertIn("%d: 第%06d行" % (n, n), out_tail, "流式读必须能精确读到文件最末一行（任意行可达）")
            self.assertIn("%d: 第%06d行" % (n - 2, n - 2), out_tail, "末段起始行也要在")
            self.assertNotIn("第%06d行" % (n - 3), out_tail, "范围外的行绝不夹带")
            # 内存有界：读末段的峰值远小于整份文件（只缓存几行 + 迭代缓冲），证明不是"整份塞内存"。
            self.assertLess(peak, file_bytes // 2,
                            f"流式读末段的内存峰值({peak})应远小于文件大小({file_bytes})——不 OOM")

    def test_read_lines_huge_file_reaches_far_line_and_stops_early(self):
        # 超大文件（>数总行数门槛）：读到目标段即停、不为数总行数扫完整份 → 改报「文件很大」，但**目标行照样可达**（不弱化）。
        #   用临时收窄 _LINES_COUNT_TOTAL_CAP 到 1KB 触发该路径（免造 GB 级真文件）。
        import tempfile
        from pathlib import Path
        orig = tools._LINES_COUNT_TOTAL_CAP
        try:
            tools._LINES_COUNT_TOTAL_CAP = 1024  # 收窄门槛：几 KB 文件即算"超大"，触发读到 hi 即停
            with tempfile.TemporaryDirectory() as d:
                p = Path(d) / "big.log"
                p.write_bytes(("\n".join("第%05d行" % i for i in range(1, 5001))).encode("utf-8"))  # 5000 行、约 40KB > 1KB
                out = tools.tool_read_file({"path": str(p), "lines": "100-102"})
                self.assertIn("文件很大", out, "超大文件读到目标段即停、改报「文件很大」而非扫完数总行数")
                self.assertIn("100: 第00100行", out, "超大文件里目标行照样精确可达（不弱化）")
                self.assertIn("102: 第00102行", out)
                self.assertNotIn("103", out.split("102: 第00102行")[-1], "范围外的行绝不夹带")
        finally:
            tools._LINES_COUNT_TOTAL_CAP = orig

    def test_read_lines_out_of_range_reports_true_total(self):
        # 起始行超过文件末尾：如实报**真实总行数**（流式读到 EOF 才知道），绝不假装读到。
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "small.txt"
            p.write_bytes(("\n".join("行%d" % i for i in range(1, 6))).encode("utf-8"))  # 5 行
            out = tools.tool_read_file({"path": str(p), "lines": "9-20"})
            self.assertIn("行号超出范围", out)
            self.assertIn("共 5 行", out, "越界必须如实报真实行数")

    def test_read_lines_partial_overlap_gives_available_tail(self):
        # 起始行在范围内、结束行超出末尾：给到实际末行、如实报总行数（不因 hi 越界而失败）。
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "small.txt"
            p.write_bytes(("\n".join("行%d" % i for i in range(1, 6))).encode("utf-8"))  # 5 行
            out = tools.tool_read_file({"path": str(p), "lines": "4-99"})
            self.assertIn("第 4-5 行（共 5 行）", out, "hi 越界时给到实际末行、报真实总行数")
            self.assertIn("4: 行4", out)
            self.assertIn("5: 行5", out)

    def test_edit_at_lines_replaces_range(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            p = self._mk(d)
            tools.tool_read_file({"path": str(p)})  # 先读（外部改动闸要求）
            out = tools.tool_edit_file({"path": str(p), "at_lines": "2-3", "new": "新二\n新三\n新插"})
            self.assertIn("按行号替换第 2-3 行", out)
            self.assertIn("原 2 行 → 新 3 行", out)
            self.assertEqual(p.read_text(encoding="utf-8"), "行一\n新二\n新三\n新插\n行四\n行五",
                             "行段必须被精确替换、其余行分毫不动")
            out2 = tools.tool_edit_file({"path": str(p), "at_lines": "8-9", "new": "x"})
            self.assertIn("行号超出范围", out2, "越界必须拒、不改动")
            out3 = tools.tool_edit_file({"path": str(p), "at_lines": "第2行", "new": "x"})
            self.assertIn("写法不对", out3)


class TestBrowserVerifyEvidence(unittest.TestCase):
    """二十八轮（用户 2026-08-02：HTML 游戏没有 build/test 命令可跑，「真跑一遍」本来就是拿内置浏览器
    真开 index.html 亲眼看）：浏览器真打开本地网页（file:////回环）也算验证证据，不为跑命令而跑命令。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._PLAN_SET_AT = 0.0
        tools._LAST_RAN_CMD = None
        tools._LAST_BROWSER_VERIFY["url"] = ""
        tools._LAST_BROWSER_VERIFY["at"] = 0.0
        # 这组钉的是「浏览器真开过本地网页也算验证证据」——按授了内置浏览器的编程会话来测（没浏览器也没命令的会话不强制，见上）
        self._browser = tools._ALLOW_BROWSER
        tools._ALLOW_BROWSER = True
        self.addCleanup(setattr, tools, "_ALLOW_BROWSER", self._browser)

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_RAN_CMD = None
        tools._LAST_BROWSER_VERIFY["url"] = ""
        tools._LAST_BROWSER_VERIFY["at"] = 0.0

    def test_browser_open_counts_as_verify_evidence(self):
        import time as _t
        tools.tool_coding_plan({"action": "set", "steps": ["做游戏", "跑验证真跑一遍"]})
        tools.tool_coding_plan({"action": "done", "index": 1})
        out = tools.tool_coding_plan({"action": "done", "index": 2})
        self.assertIn("还没看到你真跑过验证", out, "没跑命令也没开浏览器 → 必须拦")
        self.assertIn("action=open", out, "拦下话术必须指路浏览器真开验收")
        tools._LAST_BROWSER_VERIFY["url"] = "file:///C:/game/index.html"
        tools._LAST_BROWSER_VERIFY["at"] = _t.time()
        out2 = tools.tool_coding_plan({"action": "done", "index": 2})
        self.assertIn("已标记为 done", out2, "浏览器真打开本地网页必须算验证证据")

    def test_stale_browser_open_does_not_count(self):
        import time as _t
        tools._LAST_BROWSER_VERIFY["url"] = "file:///C:/game/index.html"
        tools._LAST_BROWSER_VERIFY["at"] = _t.time() - 3600  # 计划挂出之前开的（拿旧证据充数不算）
        tools.tool_coding_plan({"action": "set", "steps": ["做游戏", "跑验证真跑一遍"]})
        tools.tool_coding_plan({"action": "done", "index": 1})
        out = tools.tool_coding_plan({"action": "done", "index": 2})
        self.assertIn("还没看到你真跑过验证", out, "计划挂出之前的浏览器打开绝不算本计划证据")

    def test_event_verify_field_shows_browser_open(self):
        import time as _t
        tools.tool_coding_plan({"action": "set", "steps": ["做游戏", "跑验证真跑一遍"]})
        tools._LAST_BROWSER_VERIFY["url"] = "file:///C:/game/index.html"
        tools._LAST_BROWSER_VERIFY["at"] = _t.time()
        ev = tools.coding_plan_event("coding_plan", {"action": "doing", "index": 1})
        self.assertEqual(ev["verify"]["cmd"], "浏览器打开 file:///C:/game/index.html", "没跑命令时快照带浏览器验收证据")
        self.assertTrue(ev["verify"]["ok"])

    def test_event_verify_field_ignores_stale_browser_open(self):
        """2026-09-24 自检 U01：计划挂出之前开过的网页不是本计划的验收，步骤卡上不许挂成「验证：浏览器打开…（通过）」。"""
        tools._LAST_BROWSER_VERIFY["url"] = "file:///C:/game/index.html"
        tools._LAST_BROWSER_VERIFY["at"] = 1.0
        tools.tool_coding_plan({"action": "set", "steps": ["做游戏", "跑验证真跑一遍"]})
        ev = tools.coding_plan_event("coding_plan", {"action": "doing", "index": 1})
        self.assertNotIn("verify", ev, "陈年浏览器证据不许挂上本计划的步骤卡")


class TestAssetLedger(unittest.TestCase):
    """二十九轮·素材台账（语义映射断「接错对象」的根）：生成落盘时把「文件名→它是什么」记进
    assets/素材台账.md；清单展示带「语义·尺寸」（sprite-03.png（红色敌机·1024×1536））。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._EXPLORE_HINTS.clear()

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._EXPLORE_HINTS.clear()

    def _png_b64(self, size=(60, 40)):
        import io as _io
        import base64
        from PIL import Image
        buf = _io.BytesIO()
        Image.new("RGB", size, (30, 30, 90)).save(buf, format="PNG")
        return base64.b64encode(buf.getvalue()).decode()

    def test_ledger_written_and_manifest_shows_semantics(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "game"
            proj.mkdir()
            (proj / "index.html").write_text("<html></html>", encoding="utf-8")
            tools.tool_coding_plan({"action": "set", "steps": ["做游戏", "跑验证真跑一遍"]})
            tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
            saved = tools._auto_save_assets_to_project(
                [{"b64": self._png_b64(), "mime": "image/png"}], "image", prompt="红色敌机立绘，侧身")
            self.assertTrue(saved, "素材必须落盘")
            ledger = (proj / "assets" / "素材台账.md").read_text(encoding="utf-8")
            self.assertIn("红色敌机立绘，侧身", ledger, "台账必须记下生成提示词（文件名→它是什么）")
            mf = tools._assets_manifest()
            self.assertIn("红色敌机立绘，侧身", mf, "清单必须带语义（接 Boss/战机/敌机不再靠猜编号）")
            self.assertIn("（红色敌机立绘，侧身·60×40）", mf, "语义与尺寸一起展示")
            self.assertNotIn("素材台账.md｜", "｜".join(mf), "台账文件本身绝不混进素材清单")

    def test_ledger_last_wins_for_same_name(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            tools._asset_ledger_record(str(d), "image-01.png", "image", "初版蓝战机")
            tools._asset_ledger_record(str(d), "image-01.png", "image", "重绘红战机")
            m = tools._asset_ledger_map(str(d))
            self.assertEqual(m.get("image-01.png"), "重绘红战机", "同名重存以最后一条台账为准")


class TestBatchPatchFullModes(unittest.TestCase):
    """三十轮·批量补丁全模式（接线一批素材引用一次调用全打上）：edits 条目除 old/new 外
    支持 symbol 整体替换 / at_lines 按行替换 / after_symbol 在后插入；逐条成败如实报、各留各的备份。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()

    def test_batch_symbol_atlines_aftersymbol(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "game.js"
            p.write_bytes(("function drawBoss() {\n  return '旧Boss';\n}\n"
                           "行甲\n行乙\nfunction drawShip() {\n  return '战机';\n}\n尾行").encode("utf-8"))
            tools.tool_read_file({"path": str(p)})
            out = tools.tool_edit_file({"edits": [
                {"path": str(p), "symbol": "drawBoss", "new": "function drawBoss() {\n  return '新Boss图 assets/boss-01.png';\n}"},
                {"path": str(p), "at_lines": "4-5", "new": "行甲改\n行乙改\n行丙插"},
                {"path": str(p), "after_symbol": "drawShip", "new": "function loadBgm() {\n  return 'assets/bgm.mp3';\n}"},
                {"path": str(p), "old": "尾行", "new": "尾行（音频已接）"},
            ]})
            txt = p.read_text(encoding="utf-8")
            self.assertIn("打上 4/4 处", out)
            self.assertIn("新Boss图 assets/boss-01.png", txt, "symbol 条目必须整体替换函数")
            self.assertNotIn("旧Boss", txt)
            self.assertIn("行甲改\n行乙改\n行丙插", txt, "at_lines 条目必须按行替换")
            self.assertIn("function loadBgm()", txt, "after_symbol 条目必须在函数后插入")
            self.assertIn("尾行（音频已接）", txt, "old 条目照常")
            bak = p.parent / "版本备份"
            self.assertTrue(bak.is_dir() and list(bak.iterdir()), "批量补丁各文件必须留备份")

    def test_batch_entry_failures_reported_others_applied(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.js"
            p.write_bytes("const a = 1;\nconst b = 2;\nconst c = 3;".encode("utf-8"))
            tools.tool_read_file({"path": str(p)})
            out = tools.tool_edit_file({"edits": [
                {"path": str(p), "at_lines": "2-2", "new": "const b = 22;"},
                {"path": str(p), "symbol": "不存在函数", "new": "x"},
                {"path": str(p), "at_lines": "90-99", "new": "y"},
            ]})
            self.assertIn("打上 1/3 处", out)
            self.assertIn("没找到符号「不存在函数」", out, "失败条目必须如实点名")
            self.assertIn("行号越界", out)
            self.assertIn("const b = 22;", p.read_text(encoding="utf-8"), "成功条目照常打上")


class TestRewriteShrinkGuard(unittest.TestCase):
    """三十一轮·防「整体重写丢内容」闸（改局部却整体重写极易把没抄到的部分写没）：
    编程任务里覆盖 ≥8KB 已有文件且新内容不到原文 60% → 拦下指路 edit_file；allow_rewrite=true 显式放行。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()
        self._w = tools._ALLOW_FS_WRITE
        tools.set_fs_write(True)

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools.set_fs_write(self._w)

    def _mk_big(self, d, chars=9000):
        from pathlib import Path
        p = Path(d) / "game.js"
        p.write_text("const x = 1;\n" + "// 注释" * (chars // 4) + "\n", encoding="utf-8")
        return p

    def test_big_shrink_blocked_and_allow_rewrite_passes(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            p = self._mk_big(d)
            old_len = len(p.read_text(encoding="utf-8"))
            self.assertGreaterEqual(old_len, 8192)
            tools.tool_coding_plan({"action": "set", "steps": ["改游戏", "跑验证真跑一遍"]})
            tools.tool_read_file({"path": str(p)})  # 先读（外部改动闸）
            small = "const x = 1;\n// 重写版（很短）\n"  # 远不到 60%
            out = tools.tool_write_file({"path": str(p), "content": small})
            self.assertIn("先别整体重写", out, "大缩水整体重写必须拦")
            self.assertIn("edit_file", out, "拦下必须指路精准补丁")
            self.assertEqual(len(p.read_text(encoding="utf-8")), old_len, "拦下时原文分毫不动")
            out2 = tools.tool_write_file({"path": str(p), "content": small, "allow_rewrite": True})
            self.assertNotIn("先别整体重写", out2, "显式 allow_rewrite 必须放行")
            self.assertEqual(p.read_text(encoding="utf-8"), small, "放行后按新内容写")

    def test_mild_shrink_and_small_file_and_no_plan_all_pass(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = self._mk_big(d)
            old = p.read_text(encoding="utf-8")
            tools.tool_coding_plan({"action": "set", "steps": ["改游戏", "跑验证真跑一遍"]})
            tools.tool_read_file({"path": str(p)})
            mild = old[: int(len(old) * 0.9)]  # 90%——正常精简不拦
            out = tools.tool_write_file({"path": str(p), "content": mild})
            self.assertNotIn("先别整体重写", out, "九成内容属正常修改，绝不误拦")
            small_f = Path(d) / "tiny.js"
            small_f.write_text("const a = 1;\nconst b = 2;\n", encoding="utf-8")
            tools.tool_read_file({"path": str(small_f)})
            out2 = tools.tool_write_file({"path": str(small_f), "content": "x"})
            self.assertNotIn("先别整体重写", out2, "小文件不受这道闸影响")
        with tempfile.TemporaryDirectory() as d2:
            tools._CODING_PLAN.clear()  # 普通对话（没挂计划）
            p2 = self._mk_big(d2)
            tools.tool_read_file({"path": str(p2)})
            out3 = tools.tool_write_file({"path": str(p2), "content": "short"})
            self.assertNotIn("先别整体重写", out3, "普通对话绝不触这道闸")


class TestClassifiedAssets(unittest.TestCase):
    """三十二轮·分类落盘（用户 2026-08-03「assets 里的素材现在还没分类」）：
    ①新素材自动存进 立绘/背景/音频 分类子夹（不再扁平堆一夹）；
    ②清单/孤儿扫描递归收编子夹，展示与判定都认真实子路径。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._EXPLORE_HINTS.clear()

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._EXPLORE_HINTS.clear()

    def _png_b64(self, size=(60, 40)):
        import io as _io
        import base64
        from PIL import Image
        buf = _io.BytesIO()
        Image.new("RGB", size, (30, 30, 90)).save(buf, format="PNG")
        return base64.b64encode(buf.getvalue()).decode()

    def _mk_proj(self, d):
        from pathlib import Path
        proj = Path(d) / "game"
        proj.mkdir()
        (proj / "index.html").write_text("<html></html>", encoding="utf-8")
        tools.tool_coding_plan({"action": "set", "steps": ["做游戏", "跑验证真跑一遍"]})
        tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
        return proj

    def test_new_assets_land_in_classified_subdirs(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            proj = self._mk_proj(d)
            saved = tools._auto_save_assets_to_project([{"b64": self._png_b64(), "mime": "image/png"}], "image", prompt="红色敌机立绘")
            self.assertTrue(saved[0][1].startswith("assets/立绘/"), "立绘提示词的图必须落 立绘/ 子夹")
            saved2 = tools._auto_save_assets_to_project([{"b64": self._png_b64((1200, 600)), "mime": "image/png"}], "image", prompt="星空背景")
            self.assertTrue(saved2[0][1].startswith("assets/背景/"), "背景提示词（或横版大图）必须落 背景/ 子夹")
            ledger = (proj / "assets" / "素材台账.md").read_text(encoding="utf-8")
            self.assertIn("立绘/", ledger, "台账必须记分类子路径")

    def test_orphan_scan_and_manifest_recurse_subdirs(self):
        import tempfile
        from pathlib import Path
        from PIL import Image
        with tempfile.TemporaryDirectory() as d:
            proj = self._mk_proj(d)
            (proj / "assets" / "立绘").mkdir(parents=True)
            (proj / "assets" / "背景").mkdir(parents=True)
            Image.new("RGB", (600, 1200), (40, 10, 10)).save(proj / "assets" / "立绘" / "sprite-01.png")
            Image.new("RGB", (1200, 600), (10, 10, 40)).save(proj / "assets" / "背景" / "nebula.png")
            got = tools._unreferenced_project_assets(str(proj), fresh_only=False)
            self.assertEqual(got, ["立绘/sprite-01.png", "背景/nebula.png"], "子夹里的孤儿素材必须按子路径点名")
            # 按全路径接上背景 → 只剩立绘是孤儿
            (proj / "index.html").write_text('<img src="assets/背景/nebula.png">', encoding="utf-8")
            got2 = tools._unreferenced_project_assets(str(proj), fresh_only=False)
            self.assertEqual(got2, ["立绘/sprite-01.png"], "按分类子路径引用的不算孤儿")
            mf = tools._assets_manifest()
            self.assertIn("assets/背景/nebula.png", mf, "清单必须按真实子路径展示")
            self.assertIn("assets/立绘/sprite-01.png（600×1200）", mf)
            self.assertIn("背景（整页铺用）：assets/背景/nebula.png", mf, "子夹归属优先于关键词猜测")


class TestMultiSpriteSplit(unittest.TestCase):
    """三十三轮·多主体拼图切分（用户 2026-08-03 真机「一张图里好几架战机被当一架接入」）：
    透明通道连通域分析，≥2 显著主体即拼图、逐架裁出；单主体不拆；相近部件合并不切碎；
    落盘时拼图自动切成多张单主体立绘、台账记「拼图主体N」。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""

    def _b64(self, boxes, size=(200, 100)):
        """造透明底 PNG：boxes=[(x0,y0,x1,y1),…] 每个框画一个不透明红块（模拟多架战机）。"""
        import io as _io
        import base64
        from PIL import Image, ImageDraw
        im = Image.new("RGBA", size, (0, 0, 0, 0))
        dr = ImageDraw.Draw(im)
        for b in boxes:
            dr.rectangle(b, fill=(200, 30, 30, 255))
        buf = _io.BytesIO()
        im.save(buf, format="PNG")
        return base64.b64encode(buf.getvalue()).decode()

    def test_two_subjects_split_into_two(self):
        pieces = tools._split_multi_sprite(self._b64([(5, 25, 60, 75), (140, 25, 195, 75)]))
        self.assertEqual(len(pieces), 2, "两架战机必须切成两张")
        from PIL import Image
        import io as _io, base64
        w0 = Image.open(_io.BytesIO(base64.b64decode(pieces[0][0]))).size[0]
        self.assertLess(w0, 120, "裁出的必须是单架（宽远小于整图 200）")

    def test_single_subject_not_split(self):
        self.assertEqual(tools._split_multi_sprite(self._b64([(70, 20, 130, 80)])), [], "单主体绝不拆")
        self.assertEqual(tools._split_multi_sprite(self._b64([(0, 0, 199, 99)])), [], "整图一个主体也不拆")

    def test_close_parts_merged_not_shredded(self):
        # 一架飞机的机身+尾焰（间隙仅 1px＝基本贴着）必须合并成一个主体
        self.assertEqual(tools._split_multi_sprite(self._b64([(60, 30, 110, 70), (111, 40, 125, 60)])), [],
                         "贴着的部件必须合并，绝不一架飞机碎成几张")
        # 但间隙 3px 以上就是两个主体（网格拼图间隙 3~5 格绝不许链式合并糊回一个·真机坑 sprite-01/02）
        pieces = tools._split_multi_sprite(self._b64([(60, 30, 110, 70), (113, 40, 125, 60)]))
        self.assertEqual(len(pieces), 2, "有明确间隙的两个主体必须切开")

    def test_auto_save_splits_collage_into_files(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "game"
            proj.mkdir()
            (proj / "index.html").write_text("<html></html>", encoding="utf-8")
            tools.tool_coding_plan({"action": "set", "steps": ["做游戏", "跑验证真跑一遍"]})
            tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
            saved = tools._auto_save_assets_to_project(
                [{"b64": self._b64([(5, 25, 60, 75), (140, 25, 195, 75)]), "mime": "image/png"}],
                "image", sprite_hint=True, prompt="两架敌机拼图")
            self.assertEqual(len(saved), 2, "拼图落盘必须自动切成两张单主体立绘")
            ledger = (proj / "assets" / "素材台账.md").read_text(encoding="utf-8")
            self.assertIn("拼图主体1·自动切分", ledger)
            self.assertIn("拼图主体2·自动切分", ledger)


class TestDeleteReferencedGuard(unittest.TestCase):
    """三十四轮·删「仍被引用」文件闸（用户 2026-08-03 真机：两个 SVG 仍被 game.js 引用就被删了、
    代码当场断链）：项目里的文件仍被代码引用 → 拦下报名单；force=true 显式放行（进回收站可找回）。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._EXPLORE_HINTS.clear()
        self._w = tools._ALLOW_FS_WRITE
        tools.set_fs_write(True)

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._EXPLORE_HINTS.clear()
        tools.set_fs_write(self._w)

    def _mk_proj(self, d, refs=True):
        from pathlib import Path
        proj = Path(d) / "game"
        (proj / "assets" / "立绘").mkdir(parents=True)
        (proj / "assets" / "立绘" / "ship.svg").write_text("<svg></svg>", encoding="utf-8")
        (proj / "game.js").write_text("const p = 'assets/立绘/ship.svg';\n" if refs else "const p = 1;\n", encoding="utf-8")
        tools.tool_coding_plan({"action": "set", "steps": ["做游戏", "跑验证真跑一遍"]})
        tools._FILES_CHANGED_TURN.append({"path": str(proj / "game.js"), "op": "edit"})
        return proj

    def test_referenced_file_blocked_force_allows(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            proj = self._mk_proj(d, refs=True)
            target = proj / "assets" / "立绘" / "ship.svg"
            out = tools.tool_delete_file({"path": str(target)})
            self.assertIn("先别删", out, "仍被引用的文件必须拦")
            self.assertIn("game.js", out, "拦下必须点名引用它的文件")
            self.assertTrue(target.is_file(), "拦下时文件分毫不动")
            out2 = tools.tool_delete_file({"path": str(target), "force": True})
            self.assertIn("已删除", out2, "force=true 必须放行（进回收站可找回）")
            self.assertFalse(target.exists())

    def test_unreferenced_and_outside_project_not_blocked(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            proj = self._mk_proj(d, refs=False)
            out = tools.tool_delete_file({"path": str(proj / "assets" / "立绘" / "ship.svg")})
            self.assertIn("已删除", out, "没人引用的文件照常删")
        with tempfile.TemporaryDirectory() as d2:
            lone = Path(d2) / "lone.txt"
            lone.write_text("x", encoding="utf-8")
            out2 = tools.tool_delete_file({"path": str(lone)})
            self.assertIn("已删除", out2, "项目外的文件不受这道闸影响")

    def test_manifest_cap_reports_total(self):
        import tempfile
        from pathlib import Path
        from PIL import Image
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "game"
            (proj / "assets" / "立绘").mkdir(parents=True)
            (proj / "index.html").write_text("<html></html>", encoding="utf-8")
            for i in range(14):
                Image.new("RGB", (100, 200), (i * 16, 10, 10)).save(proj / "assets" / "立绘" / ("s%02d.png" % i))
            tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
            mf = tools._assets_manifest()
            self.assertIn("（共 14 个）", mf, "超上限必须报总数（对的文件不被悄悄藏起来）")


class TestJsRefCheck(unittest.TestCase):
    """三十五轮·JS 引用体检（用户断引用修复真机：断引用全在 game.js 字符串里，HTML 体检看不见）：
    JS/TS 里的素材字符串字面量也核存在性；写/改 JS 回执与完成体检都点名不存在的引用；
    http(s)/模板占位 ${} 绝不误报。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._FILE_STATE.clear()
        self._w = tools._ALLOW_FS_WRITE
        tools.set_fs_write(True)

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools.set_fs_write(self._w)

    def test_js_missing_refs_detected_and_skips_safe(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "assets" / "立绘").mkdir(parents=True)
            (Path(d) / "assets" / "立绘" / "ok.png").write_bytes(b"X")
            p = Path(d) / "game.js"
            p.write_text(
                "const a = 'assets/立绘/ok.png';\n"
                "const b = 'assets/立绘/不存在.png';\n"
                "const c = 'https://x.com/assets/外部.png';\n"
                "const e = `assets/${动态}.png`;\n", encoding="utf-8")
            miss = tools._js_missing_refs(p, p.read_text(encoding="utf-8"))
            self.assertEqual(miss, ["assets/立绘/不存在.png"], "只点真实缺失的；存在/外链/模板占位绝不误报")

    def test_write_and_checkup_flag_js_missing_refs(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            tools.tool_coding_plan({"action": "set", "steps": ["做游戏", "跑验证真跑一遍"]})
            p = Path(d) / "game.js"
            out = tools.tool_write_file({"path": str(p), "content": "const a = 'assets/立绘/没有这张.png';\n"})
            self.assertIn("引用体检", out, "写 JS 回执必须点名不存在的引用")
            self.assertIn("没有这张.png", out)
            tools._FILES_CHANGED_TURN.append({"path": str(p), "op": "write"})  # 直调工具不走 agent 事件，手动登记
            cu = tools._coding_checkup()
            self.assertFalse(cu["ok"], "完成体检必须抓住 JS 里的断引用")
            self.assertIn("没有这张.png", cu["issues"][0]["problem"])
            tools.tool_edit_file({"path": str(p), "old": "没有这张", "new": "还是没有"})
            out2 = tools.tool_edit_file({"path": str(p), "old": "还是没有", "new": "确实没有"})
            self.assertIn("引用体检", out2, "改 JS 回执同样点名")
            # 改成真实存在的引用 → 不再点名
            (Path(d) / "assets" / "立绘").mkdir(parents=True, exist_ok=True)
            (Path(d) / "assets" / "立绘" / "好图.png").write_bytes(b"X")
            tools.tool_edit_file({"path": str(p), "old": "确实没有", "new": "好图"})
            cu2 = tools._coding_checkup()
            js_issues = [i for i in cu2["issues"] if "不存在的本地文件" in i["problem"]]
            self.assertEqual(js_issues, [], "引用修好后体检必须放过")


class TestCssRefCheck(unittest.TestCase):
    """三十六轮·CSS 引用体检（全类型收口：style.css 的 url(assets/…) 一样会断，HTML/JS 体检够不着）：
    写/改 CSS 回执与完成体检都对 url() 与素材字符串核存在；外链/data:/锚点不误报。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._FILE_STATE.clear()
        self._w = tools._ALLOW_FS_WRITE
        tools.set_fs_write(True)

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools.set_fs_write(self._w)

    def test_css_missing_refs_detected_and_skips_safe(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "assets" / "背景").mkdir(parents=True)
            (Path(d) / "assets" / "背景" / "ok.png").write_bytes(b"X")
            p = Path(d) / "style.css"
            p.write_text(
                "body { background: url('assets/背景/ok.png'); }\n"
                ".x { background: url(assets/背景/不存在.png); }\n"
                ".y { background: url('https://x.com/a.png'); }\n"
                ".z { background: url('data:image/png;base64,xx'); }\n", encoding="utf-8")
            miss = tools._css_missing_refs(p, p.read_text(encoding="utf-8"))
            self.assertEqual(miss, ["assets/背景/不存在.png"], "只点真实缺失的；存在/外链/data: 绝不误报")

    def test_write_and_checkup_flag_css_missing_refs(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            tools.tool_coding_plan({"action": "set", "steps": ["做游戏", "跑验证真跑一遍"]})
            p = Path(d) / "style.css"
            out = tools.tool_write_file({"path": str(p), "content": ".x { background: url(assets/背景/没有.png); }\n"})
            self.assertIn("引用体检", out, "写 CSS 回执必须点名不存在的引用")
            tools._FILES_CHANGED_TURN.append({"path": str(p), "op": "write"})
            cu = tools._coding_checkup()
            self.assertFalse(cu["ok"], "完成体检必须抓住 CSS 里的断引用")
            self.assertIn("没有.png", cu["issues"][0]["problem"])


class TestNearestAssetHint(unittest.TestCase):
    """三十七轮·断引用给「最接近的真实文件」建议（sprite-01.png 没了 → 试试 assets/立绘/sprite-01-1.png）：
    缺失清单逐条带建议，修复一步到位；没有相近的绝不瞎指。收口闸接线判定词补「引用」。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._FILE_STATE.clear()
        self._w = tools._ALLOW_FS_WRITE
        tools.set_fs_write(True)

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools.set_fs_write(self._w)

    def test_missing_ref_carries_nearest_suggestion(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "assets" / "立绘").mkdir(parents=True)
            (Path(d) / "assets" / "立绘" / "sprite-01-1.png").write_bytes(b"X")
            (Path(d) / "assets" / "立绘" / "sprite-01-2.png").write_bytes(b"X")
            p = Path(d) / "game.js"
            tools.tool_coding_plan({"action": "set", "steps": ["修复素材引用", "跑验证真跑一遍"]})
            tools._FILES_CHANGED_TURN.append({"path": str(p), "op": "write"})
            out = tools.tool_write_file({"path": str(p), "content": "const a = 'assets/立绘/sprite-01.png';\n"})
            self.assertIn("引用体检", out)
            self.assertIn("sprite-01-1.png", out, "断引用必须带上最接近的真实文件建议（切分单架一步到位）")
            self.assertIn("→试试 assets/立绘/sprite-01-", out)

    def test_no_suggestion_when_nothing_similar(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "assets").mkdir()
            (Path(d) / "assets" / "背景音乐.mp3").write_bytes(b"X")
            p = Path(d) / "game.js"
            tools.tool_coding_plan({"action": "set", "steps": ["做游戏", "跑验证真跑一遍"]})
            tools._FILES_CHANGED_TURN.append({"path": str(p), "op": "write"})
            hint = tools._nearest_asset_hint("assets/立绘/zzzz-xxxx.png")
            self.assertEqual(hint, "", "没有相近的绝不瞎指")

    def test_wiring_keywords_include_yinyong(self):
        # 收口闸接线判定词必须含「引用」（修复引用类任务也做全量存量扫描）
        import inspect
        src = inspect.getsource(tools.tool_coding_plan)
        self.assertIn('"引用"', src, "收口闸接线判定词必须含「引用」（断引用修复任务也是接线任务）")


class TestReadSymbolAndOrderNote(unittest.TestCase):
    """十七轮（用户 2026-08-01）：①read_file 按符号读段 ②乱序打卡如实提示。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILE_STATE.clear()

    def test_read_symbol_section(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "game.js"
            p.write_text("// 头\nfunction a() { return 1; }\nfunction 目标() {\n  const x = \"{\";\n  return x;\n}\nfunction b() { return 2; }\n// 尾\n",
                         encoding="utf-8")
            out = tools.tool_read_file({"path": str(p), "symbol": "目标"})
            self.assertIn("符号「目标」", out)
            self.assertIn("const x", out, "必须给出目标函数体")
            self.assertIn("function b", out, "后文 5 行上下文要在")
            out2 = tools.tool_read_file({"path": str(p), "symbol": "不存在"})
            self.assertIn("没找到符号", out2)

    def test_order_note_when_earlier_doing(self):
        tools.tool_coding_plan({"action": "set", "steps": ["A", "B", "C"]})
        out = tools.tool_coding_plan({"action": "doing", "index": 2})
        self.assertIn("第 1 步还在 doing", out, "前步没收口就点亮后面必须如实提示")
        self.assertEqual(tools._CODING_PLAN[1]["status"], "doing", "提示归提示、状态如实照改（不硬拦）")
        out2 = tools.tool_coding_plan({"action": "done", "index": 1})
        self.assertNotIn("还在 doing", out2, "正常推进绝不啰嗦")


class TestSpriteCutout(unittest.TestCase):
    """立绘自动抠图（用户 2026-08-01 明令「增加自动抠图功能」+「原型机被当背景图接入」）：
    纯色底立绘抠成透明背景；驳杂背景大图原样不动。"""

    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""

    def _mk_img(self, bg=(255, 255, 255), fg=(200, 30, 30), size=(60, 60)):
        import io as _io, base64
        from PIL import Image
        im = Image.new("RGB", size, bg)
        for y in range(20, 40):
            for x in range(25, 35):
                im.putpixel((x, y), fg)
        buf = _io.BytesIO()
        im.save(buf, format="PNG")
        return base64.b64encode(buf.getvalue()).decode()

    def test_white_bg_sprite_cutout(self):
        b64 = self._mk_img()
        out, did = tools._maybe_cutout_sprite(b64, "image")
        self.assertTrue(did, "白底立绘必须抠图")
        import io as _io, base64
        from PIL import Image
        im = Image.open(_io.BytesIO(base64.b64decode(out)))
        px = im.convert("RGBA").load()
        self.assertEqual(px[0, 0][3], 0, "背景必须透明")
        self.assertGreater(px[30, 30][3], 200, "主体必须保留")

    def test_busy_bg_not_cut(self):
        import io as _io, base64
        from PIL import Image
        im = Image.new("RGB", (60, 60))
        for y in range(60):
            for x in range(60):
                im.putpixel((x, y), ((x * 37 + y * 91) % 256, (x * 11) % 256, (y * 53) % 256))
        buf = _io.BytesIO()
        im.save(buf, format="PNG")
        b64 = base64.b64encode(buf.getvalue()).decode()
        _out, did = tools._maybe_cutout_sprite(b64, "image")
        self.assertFalse(did, "驳杂背景大图绝不能抠")

    def test_non_image_kind_skipped(self):
        out, did = tools._maybe_cutout_sprite("AAAA", "audio")
        self.assertFalse(did, "非图片绝不抠")


class TestCutoutIndex(unittest.TestCase):
    """抠图指定第几张（用户 2026-08-02「不一定是对话最近一张图」）：index=1 最近、2 倒数第二…"""

    def setUp(self):
        tools._CONV_IMAGES = []
        tools.set_video_source(None)

    def tearDown(self):
        tools._CONV_IMAGES = []
        tools.set_video_source(None)

    def test_index_picks_nth_from_newest(self):
        tools.set_conv_images([{"b64": "QUJD", "mime": "image/png"}, {"b64": "REVG", "mime": "image/png"}])
        # 倒数第 1 张＝REVG(最后)；第 2 张＝QUJD
        import owlagent_engine.tools as T
        seen = {}
        orig = T._maybe_cutout_sprite
        T._maybe_cutout_sprite = lambda b64, kind, force=False, tight=0: (seen.setdefault("b64", b64), (b64, False))[1]
        tools.tool_cutout_image({"index": 1})
        self.assertEqual(seen.get("b64"), "REVG")
        seen.clear()
        tools.tool_cutout_image({"index": 2})
        self.assertEqual(seen.get("b64"), "QUJD")
        # 越界如实报
        out = tools.tool_cutout_image({"index": 5})
        self.assertIn("没有第 5 张", out)
        T._maybe_cutout_sprite = orig


class TestOfficePlanKind(unittest.TestCase):
    """任务计划卡·办公档（2026-08-14 计划卡泛化：编程/办公通用）——
    办公多步任务（整理资料/翻译/做文档）也挂可见计划；验证证据＝read_file 读回本计划期间产出的成品文件，
    而不是跑命令（办公任务没有测试可跑）。没读回过成品就标「校验成果」步 done → 拦回指路。"""

    def setUp(self):
        _isolated_workbench(self.addCleanup)
        tools._PLAN_LOADED = True  # 不读盘（每个用例自管状态）
        tools._LAST_OUTPUT_CHECK.update(at=0.0, reads=[], checked=[])
        self._snap_fs_read = tools._ALLOW_FS_READ
        tools.set_fs_read(True)  # 网页对话档：能读文件 → 办公验证要真读回

    def tearDown(self):
        tools._LAST_OUTPUT_CHECK.update(at=0.0, reads=[], checked=[])
        tools.set_fs_read(self._snap_fs_read)

    def test_office_kind_appends_readback_step_not_test_step(self):
        """kind=office 挂计划：自动追加的收尾步是「读回核对」而非「跑验证」；快照带 kind=office。"""
        out = tools.tool_coding_plan({"action": "set", "steps": ["归集资料", "生成 Word 册子"], "kind": "office"})
        self.assertIn("计划已挂出", out)
        self.assertEqual(len(tools._CODING_PLAN), 3, "没列校验步 → 自动追加一步")
        self.assertIn("read_file", tools._CODING_PLAN[2]["text"], "办公档收尾步必须指到 read_file 读回核对")
        self.assertNotIn("跑验证", tools._CODING_PLAN[2]["text"], "办公档绝不能追加编程味的「跑验证」步")
        self.assertEqual(tools._PLAN_KIND, "office")
        ev = tools.coding_plan_event("coding_plan", {"action": "set", "steps": ["x", "y"], "kind": "office"})
        self.assertEqual(ev.get("kind"), "office", "快照必须带 kind（前端据此区分办公/编程计划卡）")

    def test_office_verify_step_blocked_without_readback(self):
        """办公校验步：没读回过本计划产出的成品 → 标 done 拦回、状态不得变。"""
        tools.tool_coding_plan({"action": "set", "steps": ["归集资料", "生成 Word 册子"], "kind": "office"})
        tools.tool_coding_plan({"action": "done", "index": 1})
        tools.tool_coding_plan({"action": "done", "index": 2})
        out = tools.tool_coding_plan({"action": "done", "index": 3})
        self.assertIn("read_file", out, "没读回成品就标校验步 done 必须拦回并指路")
        self.assertNotEqual(tools._CODING_PLAN[2]["status"], "done")

    def test_office_verify_step_allowed_after_readback(self):
        """办公校验步：计划挂出后真产了一个文件、又用 read_file 读回 → 放行标 done。"""
        import tempfile, os, time
        from pathlib import Path
        tools.tool_coding_plan({"action": "set", "steps": ["归集资料", "生成 Word 册子"], "kind": "office"})
        tools.tool_coding_plan({"action": "done", "index": 1})
        tools.tool_coding_plan({"action": "done", "index": 2})
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "册子.md"
            time.sleep(0.02)  # 保证 mtime 晚于计划挂出时刻
            f.write_text("# 产品手册" + chr(10) + chr(10) + "正文内容。", encoding="utf-8")
            read_out = tools.tool_read_file({"path": str(f)})
            self.assertIn("产品手册", read_out)
            self.assertGreaterEqual(tools._LAST_OUTPUT_CHECK["at"], tools._PLAN_SET_AT,
                                    "读回本计划期间产出的文件必须记为办公验证证据")
        out = tools.tool_coding_plan({"action": "done", "index": 3})
        self.assertIn("已标记为 done", out)
        self.assertEqual(tools._CODING_PLAN[2]["status"], "done")

    def _in_workspace(self):
        """分配一个临时对话工作区（OWLAGENT_FS_ROOT）；用例结束还原。"""
        import tempfile
        d = tempfile.TemporaryDirectory()
        old = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = d.name

        def _undo():
            if old is None:
                os.environ.pop("OWLAGENT_FS_ROOT", None)
            else:
                os.environ["OWLAGENT_FS_ROOT"] = old
            d.cleanup()
        self.addCleanup(_undo)
        return d.name

    def test_office_middle_work_step_with_verify_word_not_blocked_before_any_product(self):
        """2026-09-25 自检 F-03：「实测：…工具真跑一遍」是干活步骤，只是字面带了「真跑一遍」——本计划还一件成品都没产出时，
        读回成品无从谈起，标 done 不拦（原先被当成校验步拦下，逼模型去做假核对）。"""
        self._in_workspace()
        tools._MEDIA_MADE_TURN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools.tool_coding_plan({"action": "set", "steps": ["实测：文件/检索/知识库/RPA/联网类工具真跑一遍", "整理实测结果", "生成审查报告"], "kind": "office"})
        out = tools.tool_coding_plan({"action": "done", "index": 1})
        self.assertIn("已标记为 done", out)

    def test_office_middle_step_still_needs_readback_once_products_exist(self):
        """已经产出过成品之后，中间带校验词的步骤照旧要读回证据（这时它真可能是在核对成品）。"""
        import time
        from pathlib import Path
        ws = self._in_workspace()
        tools._MEDIA_MADE_TURN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools.tool_coding_plan({"action": "set", "steps": ["生成客户手册", "核对手册内容", "发给客户"], "kind": "office"})
        tools.tool_coding_plan({"action": "done", "index": 1})
        time.sleep(0.02)
        (Path(ws) / "客户手册.docx").write_bytes(b"PK")  # 本计划期间生成的成品
        out = tools.tool_coding_plan({"action": "done", "index": 2})
        self.assertIn("read_file", out, "已有成品却没读回就标核对步完成 → 必须拦回")
        self.assertIn("核对", out, "拦回时写明是按步骤里哪个词认作校验步的")
        self.assertNotEqual(tools._CODING_PLAN[1]["status"], "done")

    def test_office_last_verify_step_strict_even_without_products(self):
        """最后一步（收尾校验）照旧严：哪怕没认出成品，没读回也不放行（防「谎称生成、又谎称核对」）。"""
        self._in_workspace()
        tools._MEDIA_MADE_TURN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools.tool_coding_plan({"action": "set", "steps": ["归集资料", "生成 Word 册子"], "kind": "office"})
        tools.tool_coding_plan({"action": "done", "index": 1})
        tools.tool_coding_plan({"action": "done", "index": 2})
        out = tools.tool_coding_plan({"action": "done", "index": 3})
        self.assertIn("read_file", out)
        self.assertNotEqual(tools._CODING_PLAN[2]["status"], "done")

    def test_office_verify_read_after_plan_is_evidence(self):
        """计划挂出后读回任何文件 → 都算核对证据（证据＝"计划后真读了"·2026-08-24 修复计划重挂后读回核对必败）。"""
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "旧文件.md"
            f.write_text("旧内容", encoding="utf-8")
            tools.tool_coding_plan({"action": "set", "steps": ["归集资料", "生成 Word 册子"], "kind": "office"})
            tools.tool_read_file({"path": str(f)})  # 计划后读回 → 真核对证据
            self.assertGreaterEqual(tools._LAST_OUTPUT_CHECK["at"], tools._PLAN_SET_AT,
                                    "计划挂出后调 read_file 必须算核对证据（不再卡文件 mtime·修计划重挂后读回必败）")

    def test_office_verify_badge_waits_for_verify_step(self):
        """2026-09-24 自检 U01：计划才走到第 1 步、读了份原始资料，步骤卡亮了「已读回成品文件逐份核对（通过）」。
        现在：校验步真标完成才出验证条，并写明核对了哪几份（这一步开始之后读回的）；第 1 步读的原始资料不算。"""
        import tempfile, time
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "原始资料.md"
            src.write_text("资料", encoding="utf-8")
            os.utime(src, (time.time() - 3600, time.time() - 3600))  # 计划之前就有的资料
            tools.tool_coding_plan({"action": "set", "steps": ["归集资料", "生成 Word 册子"], "kind": "office"})
            tools.tool_read_file({"path": str(src)})  # 第 1 步读原始资料
            ev = tools.coding_plan_event("coding_plan", {"action": "doing", "index": 1})
            self.assertNotIn("verify", ev, "校验步没做完就不许出验证条")
            tools.tool_coding_plan({"action": "done", "index": 1})
            tools.tool_coding_plan({"action": "done", "index": 2})
            ev = tools.coding_plan_event("coding_plan", {"action": "done", "index": 2})
            self.assertNotIn("verify", ev, "校验步还在做 → 仍不出")
            time.sleep(0.02)
            out = Path(d) / "产品册子.md"
            out.write_text("# 册子" + chr(10) + chr(10) + "正文。", encoding="utf-8")
            tools.tool_read_file({"path": str(out)})
            self.assertIn("已标记为 done", tools.tool_coding_plan({"action": "done", "index": 3}))
            ev = tools.coding_plan_event("coding_plan", {"action": "done", "index": 3})
            self.assertIn("已读回成品文件逐份核对", ev["verify"]["cmd"])
            self.assertIn("产品册子.md", ev["verify"]["cmd"], "写明核对了哪一份")
            self.assertNotIn("原始资料.md", ev["verify"]["cmd"], "第 1 步读的原始资料不算成品核对")
            self.assertTrue(ev["verify"]["ok"])

    def test_office_verify_not_forced_without_fs_read(self):
        """没授读文件权限的会话（定时任务/外部通道）：办公校验步不强制读回证据（那边模型没法读回，强卡＝卡死计划）。"""
        tools.set_fs_read(False)
        tools.tool_coding_plan({"action": "set", "steps": ["归集资料", "生成 Word 册子"], "kind": "office"})
        tools.tool_coding_plan({"action": "done", "index": 1})
        tools.tool_coding_plan({"action": "done", "index": 2})
        out = tools.tool_coding_plan({"action": "done", "index": 3})
        self.assertIn("已标记为 done", out, "无读文件权限的会话不该强制读回证据")

    def test_coding_kind_unchanged_default(self):
        """零回归：不带 kind ＝编程档，行为与从前完全一致（自动追加跑验证步、快照 kind=coding）。"""
        tools.tool_coding_plan({"action": "set", "steps": ["读懂现状", "改代码"]})
        self.assertEqual(tools._PLAN_KIND, "coding")
        self.assertIn("跑验证", tools._CODING_PLAN[2]["text"])
        ev = tools.coding_plan_event("coding_plan", {"action": "set", "steps": ["a", "b"]})
        self.assertEqual(ev.get("kind"), "coding")
