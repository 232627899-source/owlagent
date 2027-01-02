"""子任务断点必须跟随本次任务和实际模型。子工作区的残稿不能混入最终工程。"""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from owlagent_engine import tools


class DraftIsolation(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.enterContext(patch.dict(os.environ, {"OWLAGENT_FS_ROOT": folder.name}))
        self.provider = {"type": "openai", "model": "same", "baseURL": "http://fixture-a", "apiKey": "fixture-key"}
        for name, value in (("_CHAT_PROVIDERS", [self.provider]), ("_ALLOW_FS_READ", True),
                            ("_ALLOW_FS_WRITE", True), ("_JOB_ID", "run-a"), ("_USER_FORMAT_HINT", None)):
            self.enterContext(patch.object(tools, name, value))

    def delegate(self, mode="research", prompt="核对 B07 交接记录", title="复核"):
        return tools.tool_delegate_task({"mode": mode, "tasks": [{"title": title, "prompt": prompt}]})

    def test_same_job_reuses_only_matching_model_and_permission_and_complete_text(self):
        with patch.object(tools, "_run_delegate_subtask", side_effect=lambda *a, **k: ("本轮成稿", None)) as run:
            self.delegate()
            self.assertIn("沿用", self.delegate())
            self.assertEqual(run.call_count, 1)
            self.provider["model"] = "other"
            self.delegate()
            self.assertEqual(run.call_count, 2)
            self.provider["baseURL"] = "http://fixture-b"
            self.delegate()
            self.assertEqual(run.call_count, 3)
            tools._ALLOW_FS_READ = False
            self.delegate()
            self.assertEqual(run.call_count, 4)
            tools._JOB_ID = "run-b"
            self.delegate()
            self.assertEqual(run.call_count, 5)
            for file in self.root.rglob("中间稿.md"):
                text = file.read_text("utf-8")
                self.assertNotIn("fixture-key", text)
                file.write_text(text[: -2], "utf-8")
            self.delegate()
            self.assertEqual(run.call_count, 6)

    def test_failed_code_never_merges_and_previous_outputs_are_not_reclassified(self):
        def generate(_providers, prompt, timeout, on_status, workspace, **kwargs):
            folder = Path(workspace)
            folder.mkdir(exist_ok=True, parents=True)
            (folder / (prompt + ".txt")).write_text("记录 " + prompt, "utf-8")
            if prompt == "残稿":
                return None, "输入无效"
            return "交付 " + prompt, None

        with patch.object(tools, "_run_delegate_subtask", side_effect=generate):
            self.delegate("code", "残稿")
            self.assertFalse((self.root / "残稿.txt").exists())
            self.delegate("code", "新稿")
            self.assertTrue((self.root / "新稿.txt").is_file())
            self.assertFalse((self.root / "残稿.txt").exists())

    def test_code_and_research_with_same_title_do_not_mix_artifacts(self):
        def generate(_providers, prompt, timeout, on_status, workspace, **kwargs):
            if workspace:
                folder = Path(workspace)
                folder.mkdir(exist_ok=True, parents=True)
                (folder / "report.py").write_text("print('ok')", "utf-8")
            return "本轮成稿", None

        with patch.object(tools, "_run_delegate_subtask", side_effect=generate):
            self.delegate()
            self.delegate("code")
            self.assertTrue((self.root / "report.py").is_file())
            self.assertFalse((self.root / "中间稿.md").exists())

    def test_repeated_merge_does_not_duplicate_renamed_outputs(self):
        folder = self.root / "workspace"
        folder.mkdir()
        (self.root / "a.txt").write_text("原始稿", "utf-8")
        (folder / "a.txt").write_text("另一个版本", "utf-8")
        self.assertEqual(len(tools._merge_delegate_workspaces(self.root, [(0, folder)])), 1)
        self.assertEqual(tools._merge_delegate_workspaces(self.root, [(0, folder)]), [])
        self.assertEqual(len(list(self.root.glob("*.txt"))), 2)
        self.assertEqual((self.root / "a.txt").read_text("utf-8"), "原始稿")

    def test_no_code_file_never_signals_success_or_reuses_the_claim(self):
        events = []

        def generate(_providers, prompt, timeout, on_status, workspace, **kwargs):
            folder = Path(workspace)
            (folder / "项目说明.md").write_text("输入文件", "utf-8")
            return "代码写好了", None

        with patch.object(tools, "_run_delegate_subtask", side_effect=generate) as run, \
                patch.object(tools, "_task_event", side_effect=events.append):
            for _ in range(2):
                out = self.delegate("code", "请交付验证脚本")
                self.assertIn("没有可合并的代码文件", out)
                self.assertNotIn("代码写好了", out)
            self.assertEqual(run.call_count, 2)
        statuses = [e["tasks"][0]["status"] for e in events if e["type"] == "delegate_progress"]
        self.assertEqual(statuses[-1], "failed")
        self.assertNotIn("done", statuses)
        self.assertEqual(list(self.root.rglob(".delegate-done")), [])

    def test_matching_file_receipt_is_reusable_without_duplicate_writes(self):
        def generate(_providers, prompt, timeout, on_status, workspace, **kwargs):
            (Path(workspace) / "ready.py").write_text("print(42)", "utf-8")
            return "已写入", None

        with patch.object(tools, "_run_delegate_subtask", side_effect=generate) as run:
            self.assertIn("已合并回主工作区", self.delegate("code"))
            again = self.delegate("code")
            self.assertIn("内容一致", again)
            self.assertIn("1 个成功", again)
            self.assertEqual(run.call_count, 1)
            self.assertEqual(len(list(self.root.glob("*.py"))), 1)

    def test_short_write_cannot_leave_a_partial_result_or_poison_a_retry(self):
        def generate(_providers, prompt, timeout, on_status, workspace, **kwargs):
            (Path(workspace) / "ready.py").write_text("print(42)", "utf-8")
            return "已写入", None

        def interrupt(source, target, **kwargs):
            target.write(source.read(3))
            raise OSError("disk full")

        with patch.object(tools, "_run_delegate_subtask", side_effect=generate) as run:
            with patch("shutil.copyfileobj", side_effect=interrupt):
                self.assertIn("合并代码文件失败", self.delegate("code"))
            self.assertFalse((self.root / "ready.py").exists())
            self.assertEqual(list(self.root.rglob(".delegate-done")), [])
            self.assertIn("1 个成功", self.delegate("code"))
            self.assertEqual(run.call_count, 2)
            self.assertEqual((self.root / "ready.py").read_text("utf-8"), "print(42)")

    def test_unscoped_invocations_are_separate_but_an_explicit_run_can_resume(self):
        from owlagent_engine.execution_state import run_scope
        with patch.object(tools, "_JOB_ID", ""), patch.object(
                tools, "_run_delegate_subtask", return_value=("已完成本次核对", None)) as run:
            self.delegate()
            self.delegate()
            self.assertEqual(run.call_count, 2)
            with run_scope(workspace=self.root, run_id="separate-run"):
                self.delegate()
                self.assertIn("沿用", self.delegate())
            self.assertEqual(run.call_count, 3)
            with run_scope(workspace=self.root, run_id="other-run"):
                self.delegate()
            self.assertEqual(run.call_count, 4)
