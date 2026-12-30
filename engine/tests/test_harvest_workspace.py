# -*- coding: utf-8 -*-
"""门禁：采集仓「临时工作台」收尾即清 + status 亮出临时夹（用户 2026-07-15）。

抖音 / 快手评论走内置浏览器 + 采集仓（harvest）：每抓一批新内容后端就在该任务的**临时文件夹**里存一份「批次-序号.md」、
另有「进度.md」实时记录（看得见）；一旦用 finalize 把采集仓汇总成 Word **收尾**，这个临时夹就**自动删除、释放磁盘**。

这张门禁用一个**假采集仓后端**（可控 totalParts / 记录 /cleanup 调用）把引擎侧的收尾接线钉死，全程离线、确定、零真实网络：
  ① 单卷 finalize（totalParts==1）——出完这一卷就是收尾：**调一次 /cleanup**，话术如实告知「临时文件夹已自动清空」；
  ② 多卷 finalize：出到**中间卷**（还有下一卷）**绝不** cleanup（不能把还没汇总完的临时件提前删了）；出到**最后一卷**才 cleanup；
  ③ status —— 把「临时工作台在哪」如实带给用户（含「批次-序号.md」「进度.md」「收尾后自动清空」的说明），别让用户以为文件散丢了。
"""
import json
import os
import re
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse, parse_qs

from owlagent_engine import tools


class _FakeHarvestBackend(BaseHTTPRequestHandler):
    """假采集仓后端：append 回 added（server.next_added）；chunk 回 server.total_parts 卷、按请求的 part 夹取；
    status 回一个假的临时夹路径（server.folder）；cleanup 把被清的任务名记进 server.cleanup_calls。"""

    def _send(self, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _note_job_header(self):
        """T105：记下这次请求带来的 X-OwlAgent-Job（后端据它判采集仓归谁·公开模式按账号隔离）。
        用 None 与 "" 区分「头压根没来」和「头在场但为空」——本地模式必须是后者（在场为空、后端不看）。"""
        self.server.job_headers.append(self.headers.get("X-OwlAgent-Job"))

    def do_GET(self):
        self._note_job_header()
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path.endswith("/harvest/status"):
            self._send({
                "totalLines": 123, "totalChars": 4567, "checkpoint": "",
                "updatedAt": 0, "folder": self.server.folder,
            })
            return
        if u.path.endswith("/harvest/chunk"):
            total = int(getattr(self.server, "total_parts", 1))
            try:
                part = int((q.get("part") or ["1"])[0])
            except Exception:
                part = 1
            part = max(1, min(part, total))
            self._send({"text": "这是第 %d 卷的评论内容。" % part, "totalParts": total, "part": part, "totalChars": 4567})
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        self._note_job_header()
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        if self.path.endswith("/harvest/append"):
            added = int(getattr(self.server, "next_added", 0))
            self.server.total = int(getattr(self.server, "total", 0)) + added
            self._send({"added": added, "totalLines": self.server.total, "totalChars": self.server.total * 10})
            return
        if self.path.endswith("/harvest/cleanup"):
            try:
                task = (json.loads(raw.decode("utf-8", "replace") or "{}").get("task") or "").strip()
            except Exception:
                task = ""
            self.server.cleanup_calls.append(task)
            self._send({"removed": True})
            return
        self.send_response(404)
        self.end_headers()

    def log_message(self, *a):  # 静音
        pass


class TestHarvestWorkspace(unittest.TestCase):
    def setUp(self):
        self.srv = HTTPServer(("127.0.0.1", 0), _FakeHarvestBackend)
        self.srv.next_added = 0
        self.srv.total = 0
        self.srv.total_parts = 1
        self.srv.folder = r"C:\Users\demo\.owlagent\app\browser-harvest\抖音评论-测试_deadbeef"
        self.srv.cleanup_calls = []
        self.srv.job_headers = []  # T105：逐次请求收到的 X-OwlAgent-Job
        self.port = self.srv.server_address[1]
        self.th = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.th.start()
        self._env = (os.environ.get("OWLAGENT_PORT"), os.environ.get("OWLAGENT_INTERNAL_TOKEN"))
        os.environ["OWLAGENT_PORT"] = str(self.port)
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-token"
        tools._HARVEST_EMPTY_STREAK.clear()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        tools._HARVEST_EMPTY_STREAK.clear()
        p, t = self._env
        if p is None:
            os.environ.pop("OWLAGENT_PORT", None)
        else:
            os.environ["OWLAGENT_PORT"] = p
        if t is None:
            os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
        else:
            os.environ["OWLAGENT_INTERNAL_TOKEN"] = t

    def _finalize(self, part=1, task="抖音评论-测试"):
        return tools.tool_harvest({"action": "finalize", "task": task, "part": part})

    def test_single_volume_finalize_triggers_cleanup(self):
        """单卷收尾（totalParts==1）：出完就是收尾——调一次 /cleanup、话术如实说临时夹已清空。"""
        self.srv.total_parts = 1
        out = self._finalize(part=1)
        self.assertIsInstance(out, dict)
        self.assertEqual(self.srv.cleanup_calls, ["抖音评论-测试"], "单卷收尾必须调一次 /cleanup 清临时夹")
        self.assertIn("释放磁盘", out["text"], "话术要如实告诉用户临时夹已自动清空、释放磁盘")

    def test_middle_volume_does_not_cleanup(self):
        """多卷·中间卷（还有下一卷）：绝不 cleanup——不能把还没汇总完的临时件提前删了。"""
        self.srv.total_parts = 3
        out = self._finalize(part=1)  # 第 1 卷，共 3 卷
        self.assertEqual(self.srv.cleanup_calls, [], "还没出到最后一卷，绝不能清临时夹")
        self.assertIn("还有", out["text"], "中间卷应提示还有下一卷要出")

    def test_last_volume_triggers_cleanup(self):
        """多卷·最后一卷：出到最后一卷才 cleanup 收尾。"""
        self.srv.total_parts = 3
        self._finalize(part=1)
        self._finalize(part=2)
        self.assertEqual(self.srv.cleanup_calls, [], "前两卷都不该清")
        out = self._finalize(part=3)  # 最后一卷
        self.assertEqual(self.srv.cleanup_calls, ["抖音评论-测试"], "最后一卷收尾必须调一次 /cleanup")
        self.assertIn("释放磁盘", out["text"])

    def test_status_surfaces_temp_folder(self):
        """status 把「临时工作台在哪」如实带给用户（含批次.md / 进度.md / 收尾自动清空的说明）。"""
        out = tools.tool_harvest({"action": "status", "task": "抖音评论-测试"})
        self.assertIsInstance(out, str)
        self.assertIn("临时工作台", out, "要如实亮出临时工作台路径")
        self.assertIn("browser-harvest", out, "路径应指向采集仓临时夹")
        self.assertIn("批次-序号.md", out, "要说明每批存成「批次-序号.md」")
        self.assertIn("自动清空", out, "要说明收尾后自动清空、释放磁盘")

    def test_harvest_call_carries_job_header(self):
        """T105：采集仓请求必须带 X-OwlAgent-Job——云端后端全靠它判「这仓归谁」，不带就整条链 401。"""
        tools.set_job_id("job-t105")
        try:
            tools.tool_harvest({"action": "append", "task": "抖音评论-测试", "text": "一条评论"})
            self.assertEqual(self.srv.job_headers[-1], "job-t105",
                             "采集仓请求必须带 X-OwlAgent-Job（后端据它判归谁）")
        finally:
            tools.set_job_id("")

    def test_harvest_call_header_empty_when_no_job(self):
        """没有作业号时头**在场但为空**（不是缺失）：本地模式照旧跑得通——后端压根不看这个头。"""
        tools.set_job_id("")
        tools.tool_harvest({"action": "status", "task": "抖音评论-测试"})
        self.assertEqual(self.srv.job_headers[-1], "",
                         "没作业号时也要把头带上、值为空——证本地模式零回归")


if __name__ == "__main__":
    unittest.main()
