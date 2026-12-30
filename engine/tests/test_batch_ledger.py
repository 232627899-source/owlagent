# -*- coding: utf-8 -*-
"""门禁：批量出图·批次台账（T122）——杀进程后按台账续做**只补缺**、台账不重复计。

为什么必须有台账：无进展看门狗判卡死后，后端**原样重发开工时的 payload** 重开引擎，那份对话历史里
没有本轮刚出的图 → brandstyle.batch_done_in_history 读回 0 → 模型从第 1 张重做（把用户已经等到的
成果扔了、还重复烧钱）。台账是这条路唯一的真源。

这张门禁钉死四件事：① 只增不截、坏行不作废；② 同 index 重写不重复计（重画不加总）；
③ 历史读回 0 时基线必须来自台账、且把已做主题列给模型（续做内容不重复）；④ 非批量压根不读台账（零回归）。
"""
import os
import shutil
import tempfile
import unittest


class TestBatchLedger(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="oa-t122-")
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp
        from owlagent_engine import tools

        self._t = tools
        self._old_job = tools._JOB_ID
        tools.set_job_id("job-t122")

    def tearDown(self):
        self._t.set_job_id(self._old_job)
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_append_and_count(self):
        from owlagent_engine import batchledger as bl
        for i in range(1, 6):
            bl.append("job-t122", i, prompt="第%d张海报" % i, note="第%d张" % i)
        self.assertEqual(bl.done_count("job-t122"), 5)
        self.assertEqual(len(bl.read("job-t122")), 5)

    def test_replace_does_not_double_count(self):
        # 重画第 3 张 → 同 index 再写一行，总数仍是 5（按 index 去重·替换不加总）
        from owlagent_engine import batchledger as bl
        for i in range(1, 6):
            bl.append("job-t122", i, prompt="第%d张" % i)
        bl.append("job-t122", 3, prompt="第3张·重画")
        self.assertEqual(bl.done_count("job-t122"), 5)
        self.assertEqual(len(bl.read("job-t122")), 6, "台账只增不删——重画那一行照样留痕")

    def test_failed_rows_not_counted(self):
        from owlagent_engine import batchledger as bl
        bl.append("job-t122", 1, prompt="a")
        bl.append("job-t122", 2, prompt="b", status="fail", reason="这次没画成：限流")
        self.assertEqual(bl.done_count("job-t122"), 1)

    def test_bad_lines_skipped_not_fatal(self):
        from owlagent_engine import batchledger as bl
        bl.append("job-t122", 1, prompt="a")
        with open(bl.path_for("job-t122"), "a", encoding="utf-8") as fh:
            fh.write("这不是 json\n")
        bl.append("job-t122", 2, prompt="b")
        self.assertEqual(bl.done_count("job-t122"), 2)  # 坏行跳过、整本台账绝不作废

    def test_no_row_cap(self):
        # 只增不截：大批次几千张也一条不少（截了就会重复出图）
        from owlagent_engine import batchledger as bl
        for i in range(1, 301):
            bl.append("job-t122", i, prompt="第%d张" % i)
        self.assertEqual(bl.done_count("job-t122"), 300)
        self.assertEqual(len(bl.done_titles("job-t122")), 40, "拼给模型看的清单限 40 条＝纯展示裁剪")

    def test_empty_job_id_is_noop(self):
        from owlagent_engine import batchledger as bl
        self.assertEqual(bl.path_for(""), "")
        bl.append("", 1, prompt="x")  # 不抛
        self.assertEqual(bl.done_count(""), 0)

    def test_job_id_never_escapes_dir(self):
        from owlagent_engine import batchledger as bl
        p = bl.path_for("../../etc/passwd")
        self.assertNotIn("..", p)
        self.assertTrue(os.path.basename(p).startswith("batch-"))

    def test_resume_uses_ledger_when_history_is_stale(self):
        """★核心场景：看门狗重开引擎——历史里一张图都没有（后端原样重发开工 payload），台账里有 6 张。
        基线必须取 6、断点提示说「从第 7 张接着做」，并把已做主题列给模型（续做内容才不重复）。"""
        from owlagent_engine import agent, batchledger as bl
        for i in range(1, 7):
            bl.append("job-t122", i, prompt="第%d张海报" % i, note="第%d张·主题%d" % (i, i))
        msgs = [{"role": "user", "content": "设计10张海报"}]  # 历史零 assistant 图＝重开时的真实形态
        done, on, nudge = agent._batch_resume_state(msgs, 10)
        self.assertEqual(done, 6, "历史读回 0 时必须用台账基线，否则从第 1 张重做＝把用户等到的成果扔了")
        self.assertTrue(on)
        self.assertIn("第 7 张", nudge)
        self.assertIn("绝不重做", nudge)
        self.assertIn("主题3", nudge, "已做主题要列给模型，续做内容才不重复")

    def test_history_wins_when_larger(self):
        from owlagent_engine import agent, batchledger as bl
        bl.append("job-t122", 1, prompt="a")
        msgs = [{"role": "user", "content": "设计10张海报"}]
        msgs += [{"role": "assistant", "content": "第%d张" % i, "images": ["u%d" % i]} for i in range(1, 5)]
        done, on, _ = agent._batch_resume_state(msgs, 10)
        self.assertEqual(done, 4, "两个来源取大者（绝不因台账少而少补）")

    def test_non_batch_zero_regression(self):
        from owlagent_engine import agent, batchledger as bl
        bl.append("job-t122", 1, prompt="a")
        self.assertEqual(agent._batch_resume_state([], 0), (0, False, ""))  # target=0 压根不读台账


if __name__ == "__main__":
    unittest.main()
