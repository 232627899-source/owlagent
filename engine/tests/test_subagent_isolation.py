# -*- coding: utf-8 -*-
"""子代理两件事（2026-09-26 两份自检）：
① 云端：子代理的推理流是包在 <think> 里一起吐出来的，收回来当正文时原样进了主代理上下文、也落进了「子代理工作区」的中间稿
   （十几段英文独白）——收回来先剥掉；只剩思考没有成品＝如实报「没写出成品」。
② 本机：调研子代理和主对话共用工作区，第一次调工具就把主对话的步骤计划 / 进展档案读进来，产出里问「要继续第 7 步吗」；
   它自己挂的计划还会存回同一个文件、盖掉主对话那份——子代理进程打标记，主对话的计划存档与进展档案一概不读不写。"""
import io
import json
import os
import shutil
import subprocess as sp
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402
from owlagent_engine import coding_workbench, progressops  # noqa: E402


def _proc(lines):
    lines = list(lines) + [{"type": "done"}]

    class P:
        def __init__(self):
            self.stdin = io.BytesIO()
            self.stdout = io.BytesIO(b"".join(json.dumps(x, ensure_ascii=False).encode("utf-8") + b"\n" for x in lines))
            self.stderr = io.BytesIO(b"")

        def kill(self):
            pass

        def poll(self):
            return 0
    return P()


class TestSubagentOutput(unittest.TestCase):
    def _run(self, lines, captured=None):
        def fake(cmd, **kw):
            if captured is not None:
                captured.update(kw)
            return _proc(lines)
        with mock.patch.object(sp, "Popen", side_effect=fake):
            return tools._run_delegate_subtask([{"type": "openai", "baseURL": "http://t", "model": "m"}], "查三条行业动态", 60)

    def test_think_blocks_are_stripped_from_the_result(self):
        text, err = self._run([
            {"type": "delta", "text": "<think>"}, {"type": "delta", "text": "The user wants three trends. 搜索结果不太理想…"},
            {"type": "delta", "text": "</think>"}, {"type": "delta", "text": "## 行业动态\n- 要点一"},
        ])
        self.assertIsNone(err)
        self.assertEqual(text, "## 行业动态\n- 要点一")

    def test_think_only_is_reported_not_passed_off_as_content(self):
        text, err = self._run([{"type": "delta", "text": "<think>还在想……"}])
        self.assertIsNone(text)
        self.assertIn("没写出成品", err)

    def test_child_process_is_marked_as_subagent(self):
        cap = {}
        self._run([{"type": "delta", "text": "ok"}], cap)
        self.assertEqual((cap.get("env") or {}).get("OWLAGENT_SUBAGENT"), "1")


class TestSubagentDoesNotTouchMainPlan(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="oa_sub_iso_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self._tmp})
        self._env.start()
        rec = Path(self._tmp) / "_系统记录"
        rec.mkdir(parents=True, exist_ok=True)
        (rec / "coding_plan.json").write_text(json.dumps({"steps": [{"text": "主对话第 7 步", "status": "pending"}], "kind": "office"},
                                                          ensure_ascii=False), encoding="utf-8")
        (rec / "项目进展.md").write_text("# 项目进展\n主对话的账", encoding="utf-8")
        tools._CODING_PLAN = []
        tools._PLAN_LOADED = False

    def tearDown(self):
        self._env.stop()
        tools._CODING_PLAN = []
        tools._PLAN_LOADED = False
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_main_conversation_still_resumes_its_plan(self):
        coding_workbench._plan_load_once()
        self.assertEqual([s["text"] for s in tools._CODING_PLAN], ["主对话第 7 步"], "主对话照旧能把自己的计划读回来（续做不受影响）")

    def test_subagent_neither_loads_nor_overwrites_the_main_plan(self):
        with mock.patch.dict(os.environ, {"OWLAGENT_SUBAGENT": "1"}):
            self.assertIsNone(coding_workbench._plan_store_path())
            self.assertIsNone(progressops._progress_path())
            coding_workbench._plan_load_once()
            self.assertEqual(tools._CODING_PLAN, [], "子代理不把主对话的计划读进来")
            tools._CODING_PLAN = [{"text": "子代理自己的步骤", "status": "doing"}]
            coding_workbench._plan_save()
        saved = json.loads((Path(self._tmp) / "_系统记录" / "coding_plan.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["steps"][0]["text"], "主对话第 7 步", "主对话那份计划存档一个字没被盖掉")


if __name__ == "__main__":
    unittest.main()
