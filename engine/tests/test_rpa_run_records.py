# -*- coding: utf-8 -*-
"""运行记录和录制预览：记录写不进、换不掉时，不能动到更早那次的；录得再长，预览里一个动作也不能少。"""
import errno
import json
import unittest
from unittest import mock

from owlagent_engine.rpa import store
from tests.test_rpa_resume_secret import _Case, _type_step

OLD = [{"name": "报价.pptx", "url": "/old"}]
NEW = [{"name": "图片", "url": "/new"}]


class TestRecords(_Case):
    def setUp(self):
        super().setUp()
        self.fid = self.make(steps=[_type_step("甲")])
        self.st.record_run(self.fid, {"status": "succeeded", "started_at": 111, "steps": [], "files": OLD})
        nap = mock.patch("owlagent_engine.cli_parser.time.sleep")
        nap.start()
        self.addCleanup(nap.stop)

    def files(self):
        return [r.get("files") for r in self.st.last_runs(self.fid)]

    def busy(self, times):
        """头几次替换记录文件时报「拒绝访问」：Windows 上文件正被另一个查询读着就是这样。"""
        real, left = store.FlowStore._save_runs, [times]

        def save(f, runs):
            left[0] -= 1
            if left[0] >= 0:
                raise PermissionError(errno.EACCES, "拒绝访问")
            real(f, runs)
        return mock.patch.object(store.FlowStore, "_save_runs", staticmethod(save))

    def test_links_never_land_on_an_older_run(self):
        """这次的记录没写成：后端接着来补下载链接，不能补到上一次的头上。"""
        with self.busy(999):
            got = self.rpa("record-stopped", id=self.fid, run={"status": "stopped", "started_at": 222})
        self.assertEqual((got["type"], "拒绝访问" in got["error"]), ("error", True), "没记成要说出来")
        self.assertEqual(self.rpa("runs-annotate", id=self.fid, started_at=222, files=NEW)["data"], {"annotated": False})
        self.assertEqual(self.files(), [OLD])

    def test_file_busy_for_a_moment(self):
        with self.busy(3):
            self.assertEqual(self.rpa("record-stopped", id=self.fid, run={"status": "stopped", "started_at": 222})["type"], "result")
        with self.busy(3):
            self.assertEqual(self.rpa("runs-annotate", id=self.fid, started_at=222, files=NEW)["data"], {"annotated": True})
        self.assertEqual(self.files(), [OLD, NEW], "等一下就写进去了，只记一条")
        with self.busy(3):
            done = self.rpa("run", id=self.fid)["data"]
        self.assertEqual(self.st.last_runs(self.fid)[-1]["started_at"], done["started_at"], "跑完的那次也一样")

    def test_finished_run_that_was_not_recorded(self):
        with self.busy(999):
            self.assertEqual(self.rpa("run", id=self.fid)["data"]["status"], "succeeded", "流程照常算跑完")
        told = [e["text"] for e in map(json.loads, self.out.splitlines()) if e["type"] == "notice"]
        self.assertEqual(len(told), 1)
        self.assertRegex(told[0], "运行记录没有保存下来.*拒绝访问")


class TestLongRecording(_Case):
    def test_every_action_is_in_the_preview(self):
        """前端把预览里的动作原样交回来生成流程，预览少了几个，流程就少几步。截图只带前 500 个动作的。"""
        sess = self.root / "rpa" / "recording"
        (sess / "shots").mkdir(parents=True)
        (sess / "shots" / "s.png").write_bytes(b"png")
        with open(sess / "events.jsonl", "w", encoding="utf-8") as fh:
            for i in range(600):
                fh.write(json.dumps({"type": "click", "target": {"label": "第%d下" % i}, "shot": "s.png"}, ensure_ascii=False) + "\n")
        data = self.rpa("record-status", preview=True)["data"]
        self.assertEqual((data["events"], len(data["preview"])), (600, 600))
        self.assertEqual([e["target"]["label"] for e in data["preview"][499:501]], ["第499下", "第500下"])
        self.assertEqual([sum(k in e for e in data["preview"]) for k in ("shot_url", "shot")], [500, 600])


if __name__ == "__main__":
    unittest.main()
