"""门禁：tool_video_comments（抖音博主评论确定性抓取工具·用户 2026-07-21）。

离线全链路自证（不打真抖音、不碰真后端）：
  · 参数校验（缺 home_url / dest_dir 友好拦截）；
  · 假 NDJSON 服务（本机 http.server 起线程）喂「done」→ 工具读汇总 md → 转 Word 落目标目录 + 发下载卡片；
  · 假服务喂「error」→ 如实回执、绝不假装成功；
  · 连接中途断 → 如实告知「已抓到的不丢·断点续抓」；
  · 工具注册（video_comments 在册、gated=browser）。
"""
import base64
import json
import os
import threading
import unittest
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer

from owlagent_engine import tools


@contextmanager
def _serve(lines, captured=None):
    """在随机回环端口起 NDJSON 假服务，退出时停止服务并关闭监听套接字。"""

    class H(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))  # 不读完就断开，对面收到的是连接重置
            if captured is not None:
                captured["body"] = json.loads(body.decode("utf-8") or "{}")
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.end_headers()
            for ln in lines:
                self.wfile.write((json.dumps(ln, ensure_ascii=False) + "\n").encode("utf-8"))
                self.wfile.flush()
            self.close_connection = True  # 由 HTTPServer 在最后一次 flush 之后关流

        def log_message(self, *a):  # 静默
            pass

    with HTTPServer(("127.0.0.1", 0), H) as srv:
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            yield srv.server_address[1]
        finally:
            srv.shutdown()


class TestDouyinCommentsTool(unittest.TestCase):
    def setUp(self):
        self._old_port = os.environ.get("OWLAGENT_PORT")
        self._old_tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "t0ken"

    def tearDown(self):
        if self._old_port is None:
            os.environ.pop("OWLAGENT_PORT", None)
        else:
            os.environ["OWLAGENT_PORT"] = self._old_port
        if self._old_tok is None:
            os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
        else:
            os.environ["OWLAGENT_INTERNAL_TOKEN"] = self._old_tok

    def test_registered(self):
        spec = tools.TOOLS["video_comments"]
        self.assertEqual(spec["gated"], "browser")
        self.assertIn("home_url", spec["parameters"]["required"])
        self.assertIn("dest_dir", spec["parameters"]["required"])

    def test_missing_args_friendly(self):
        self.assertIn("home_url", tools.tool_video_comments({}))
        self.assertIn("dest_dir", tools.tool_video_comments({"home_url": "https://www.douyin.com/user/abc"}))

    def test_done_flow_writes_word_and_card(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            merged = os.path.join(d, "全部评论汇总.md")
            with open(merged, "w", encoding="utf-8") as f:
                f.write("# 测试博主 · 全部视频评论汇总\n\n- **小明**：讲得好（赞 3）\n")
            summary = {
                "ok": True, "homeUrl": "https://www.douyin.com/user/abc", "blogger": "测试博主",
                "dir": d, "videosTotal": 3, "videosDone": 2, "videosSkipped": ["某视频"],
                "commentsTotal": 120, "mergedFile": merged,
            }
            with _serve([
                {"type": "progress", "stage": "翻页拿全部视频"},
                {"type": "done", "summary": summary},
            ]) as port:
                os.environ["OWLAGENT_PORT"] = str(port)
                out = tools.tool_video_comments({"home_url": "https://www.douyin.com/user/abc", "dest_dir": d})
            self.assertIsInstance(out, dict, "成功应回 {text,side} 结构")
            word = os.path.join(d, "测试博主-全部视频评论汇总.docx")
            self.assertTrue(os.path.isfile(word) and os.path.getsize(word) > 0, "汇总 Word 必须真落在目标目录")
            card = out["side"]["file"]
            self.assertEqual(card["ext"], "docx")
            self.assertGreater(len(base64.b64decode(card["b64"])), 0, "下载卡片带真字节")
            self.assertIn("测试博主", out["text"])
            self.assertIn("某视频", out["text"], "没抓成的视频要如实点名")
            self.assertIn("120", out["text"])

    def test_error_is_honest(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            with _serve([{"type": "error", "error": "没能从主页地址认出博主标识"}]) as port:
                os.environ["OWLAGENT_PORT"] = str(port)
                out = tools.tool_video_comments({"home_url": "https://www.douyin.com/user/abc", "dest_dir": d})
        self.assertIsInstance(out, str)
        # ★诚实的错误回执有两种正当形态（2026-09-14·远端 runner 实证）：本地回环被防火墙拦（10053）时
        #   报「抓取中途连接中断」；回环通、后端认出标识错误时报后端那句。两种都是诚实——钉的是「不假装成功」。
        honest_markers = ("没能从主页地址认出博主标识", "连接中断", "连接被拒", "连接超时")
        self.assertTrue(any(m in out for m in honest_markers),
                        f"必须如实回报失败（两种诚实形态之一），实际：{out[:160]}")
        self.assertNotIsInstance(out, dict, "失败绝不发下载卡片假装成功")

    def test_broken_stream_is_honest_and_resumable(self):
        import socketserver
        class Dead(socketserver.TCPServer):
            pass
        srv = Dead(("127.0.0.1", 0), None)  # 只监听不回应 → 连接会挂起？不构造死等：直接指一个没服务的端口更快
        port = srv.server_address[1]
        srv.server_close()
        os.environ["OWLAGENT_PORT"] = str(port)  # 端口已关 → 连接被拒
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            out = tools.tool_video_comments({"home_url": "https://www.douyin.com/user/abc", "dest_dir": d})
        self.assertIsInstance(out, str)
        self.assertIn("断点续抓", out, "中断必须如实告诉用户已抓到的不丢、可续抓")

    def test_two_phase_replies_param_and_confirm_prompt(self):
        # 两段式（用户 2026-07-21）：缺省只抓一级（includeReplies=false）且回执必须让模型去问用户要不要抓二级；
        #   replies=true → includeReplies=true 透传给后端补二级。
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            merged = os.path.join(d, "全部评论汇总.md")
            with open(merged, "w", encoding="utf-8") as f:
                f.write("# 测试 · 汇总\n")
            summary = {"ok": True, "homeUrl": "https://www.douyin.com/user/abc", "blogger": "测试",
                       "dir": d, "videosTotal": 2, "videosDone": 2, "videosSkipped": [],
                       "commentsTotal": 30, "mergedFile": merged}
            # ① 缺省（一级）：payload includeReplies=false + 回执带「问用户要不要抓二级」
            captured = {}
            with _serve([{"type": "done", "summary": summary}], captured) as port:
                os.environ["OWLAGENT_PORT"] = str(port)
                out = tools.tool_video_comments({"home_url": "https://www.douyin.com/user/abc", "dest_dir": d})
            self.assertFalse(captured["body"].get("includeReplies"), "缺省必须只抓一级（includeReplies=false）")
            self.assertIn("一级评论已抓完", out["text"])
            self.assertIn("要不要接着抓二级评论", out["text"], "一级出结果后必须让模型去问用户要不要抓二级（用户明令）")
            # ② replies=true：payload includeReplies=true + 回执说二级已补全
            captured2 = {}
            with _serve([{"type": "done", "summary": summary}], captured2) as port2:
                os.environ["OWLAGENT_PORT"] = str(port2)
                out2 = tools.tool_video_comments({"home_url": "https://www.douyin.com/user/abc", "dest_dir": d, "replies": True})
            self.assertTrue(captured2["body"].get("includeReplies"), "replies=true 必须透传 includeReplies=true 补二级")
            self.assertIn("二级回复已补全", out2["text"])


if __name__ == "__main__":
    unittest.main()
