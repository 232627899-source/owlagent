# -*- coding: utf-8 -*-
"""门禁：采集仓 append「原地打转」下车道（用户 2026-07-15）。

抖音 / 快手评论走的是**内置浏览器 + 采集仓（harvest）**这条路（不是普通 web_fetch）：browser 抓一屏 → harvest append
增量去重存一批 → 再滚再抓…采集仓后端本就按行去重、不会重复存同一条评论；但当页面**翻到底 / 卡住不再加载新内容**时，
某一批会**一条新的都没有**（added==0）。旧话术在这种情况下仍回「继续抓下一批再 append」——等于一直把 AI 推着往下滚、
一直存 0 条停不下来，正是「老是重复抓取在原地打转」的病根（且病灶在评论这条路上、不在普通 web_fetch 那条）。

这张门禁用一个**假采集仓后端**（可控 added）把 append 的回话钉死，全程离线、确定、零真实网络：
  ① added>0（有真进展）——回话与从前**逐字一致**（仍「本次新增 N 条…继续抓下一批」）、且清零空批连击（零回归）；
  ② 第一次 added==0 ——**不再**说「继续抓下一批」，改给收尾（finalize）/ 换入口指引，气泡如实「这批没有新内容」；
  ③ 连续第二批 added==0 ——升级为「已连续 N 批 0 条、基本抓到底了、请立刻 finalize」，更笃定地催收尾；
  ④ 空批之间夹一次 added>0 ——连击**清零**，之后再来一次 added==0 又从「第一次空批」的温和话术起（进展恢复即重新计）。
"""
import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from owlagent_engine import tools


class _FakeAppendBackend(BaseHTTPRequestHandler):
    """假采集仓「append」后端：本次回多少 added 由 server.next_added 决定（模拟"先有新内容、随后全是旧的"）。
    totalLines / totalChars 随手累加给个数——断言只看话术形态、不依赖具体数值。"""

    def _send(self, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if "/api/browser/harvest/append" not in self.path:
            self.send_response(404)
            self.end_headers()
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)  # 读掉请求体（内容不影响这个假后端）
        added = int(getattr(self.server, "next_added", 0))
        self.server.total = int(getattr(self.server, "total", 0)) + added
        self._send({"added": added, "totalLines": self.server.total, "totalChars": self.server.total * 10})

    def log_message(self, *a):  # 静音
        pass


class TestHarvestAppendOfframp(unittest.TestCase):
    def setUp(self):
        self.srv = HTTPServer(("127.0.0.1", 0), _FakeAppendBackend)
        self.srv.next_added = 0
        self.srv.total = 0
        self.port = self.srv.server_address[1]
        self.th = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.th.start()
        self._env = (os.environ.get("OWLAGENT_PORT"), os.environ.get("OWLAGENT_INTERNAL_TOKEN"))
        os.environ["OWLAGENT_PORT"] = str(self.port)
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-token"
        tools._HARVEST_EMPTY_STREAK.clear()  # 模块级空批连击计数——按测隔离，别串轮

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

    def _append(self, added, task="抖音评论-测试"):
        self.srv.next_added = added
        return tools.tool_harvest({"action": "append", "task": task, "text": "一批评论文字"})

    def test_progress_batch_keeps_old_wording(self):
        """有真进展（added>0）：话术与从前逐字一致（仍「本次新增 N 条…继续抓下一批」）——常见路径零回归。"""
        out = self._append(5)
        self.assertIsInstance(out, dict)
        self.assertIn("本次新增 5 条", out["text"])
        self.assertIn("继续抓下一批", out["text"], "有真进展时绝不改口——照旧鼓励继续")

    def test_first_empty_batch_gives_offramp(self):
        """第一次整批都是旧的（added==0）：不再催「继续抓下一批」，改给收尾（finalize）下车道；气泡如实说没新内容。"""
        self._append(5)            # 先有进展
        out = self._append(0)      # 这批全是收过的
        txt = out["text"]
        self.assertNotIn("继续抓下一批", txt, "整批都是旧的时绝不能再催「继续抓下一批」（否则就是在推着原地打转）")
        self.assertIn("finalize", txt, "要给出收尾（finalize）这条下车道")
        self.assertIn("这批没有新内容", (out.get("side") or {}).get("display", ""), "气泡如实说这批没新内容、别让用户以为卡住")

    def test_two_consecutive_empty_escalates_to_stop(self):
        """连续第二批仍 0 条：升级为「已连续 N 批、基本抓到底了、立刻 finalize」，更笃定地催收尾。"""
        self._append(5)
        self._append(0)            # 第 1 次空批
        out = self._append(0)      # 第 2 次连续空批
        txt = out["text"]
        self.assertIn("连续", txt, "连续空批要点明「连续」")
        self.assertIn("抓到底了", txt, "连续空批要笃定告知已到底")
        self.assertIn("finalize", txt, "催它立刻 finalize 收尾")

    def test_progress_between_empties_resets_streak(self):
        """空批之间夹一次有进展：连击清零；之后再来一次空批应回到「第一次空批」的温和话术，而非「连续」。"""
        self._append(5)
        self._append(0)            # 空批连击 = 1
        self._append(3)            # 又有新内容 → 连击应清零
        self.assertNotIn("抖音评论-测试", tools._HARVEST_EMPTY_STREAK, "有新内容进账即清零空批连击")
        out = self._append(0)      # 再来一次空批
        self.assertNotIn("连续", out["text"], "中途有过进展后连击已清零——重新从第一次空批的温和话术起")
        self.assertIn("finalize", out["text"])


if __name__ == "__main__":
    unittest.main()
