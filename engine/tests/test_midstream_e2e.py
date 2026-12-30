# -*- coding: utf-8 -*-
"""流中途断「从断点接着写」真 socket 端到端（不烧额度·本地假模型服务器）。

单测（test_agent_reconnect）桩掉了 _one_openai_call；本类走**真生产链路**：
真 cli chat 子进程 → 真 _one_openai_call → 真 SSE 读流。假服务器第一轮
虚报 Content-Length 后中途掐断连接（＝真 http.client.IncompleteRead，正是
用户真机「读到一半 read timed out / 连接被掐」的同类故障），验证：
①被 _net_guard 收窄成 _Recoverable；②半截正文留底；③loop 回灌续写；
④最终对话完整（前半截+后半截都在）、无 error、正常 done。
"""
import http.server
import json
import subprocess
import sys
import threading
import unittest
from pathlib import Path

from owlagent_engine import tools  # noqa: F401  确保包可导入


def _sse(obj):
    return "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"


class _Handler(http.server.BaseHTTPRequestHandler):
    calls = {"n": 0}

    def do_POST(self):
        _Handler.calls["n"] += 1
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        msgs = body.get("messages") or []
        is_resume = any(m.get("role") == "assistant" and "前半截正文" in str(m.get("content") or "") for m in msgs)
        if is_resume:
            payload = (_sse({"choices": [{"index": 0, "delta": {"content": "，后半截续写完成。"}, "finish_reason": None}]})
                       + _sse({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]})
                       + "data: [DONE]\n\n")
            data = payload.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        else:
            # 第一轮：虚报一个很大的 Content-Length、只写两块正文就用 TCP RST 掐断
            # → 客户端按长度还等着读 → 连接被重置 = 真 ConnectionResetError（真机 read timed out 同类故障）。
            #   注意：普通 close（FIN）在 SSE 里与「正常结束」不可区分（无长度校验时 транспорт层看不出截断），
            #   真实世界的半路故障（读超时/连接重置）都会抛异常——那才是续写机制要救的对象。
            part = (_sse({"choices": [{"index": 0, "delta": {"content": "前半截正文"}, "finish_reason": None}]})
                    + _sse({"choices": [{"index": 0, "delta": {"content": "写到这里"}, "finish_reason": None}]})).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(part) + 65536))  # 虚报：还有 64KB 没给
            self.end_headers()
            self.wfile.write(part)
            self.wfile.flush()
            # 等客户端把已发的半截读进用户态（RST 会连未读数据一起抹掉——不等就是赛跑：
            # RST 先到→客户端一个字都没收到→answered=False→走的是「就地重连」而非「断点续写」，测试就摇摆）
            import time as _t
            _t.sleep(0.5)
            import socket as _sk
            import struct as _st
            try:
                # SO_LINGER(1,0) + close → 发 RST 而非 FIN：客户端已读到半截、再读时收到连接重置，必抛 OSError
                self.connection.setsockopt(_sk.SOL_SOCKET, _sk.SO_LINGER, _st.pack("ii", 1, 0))
                self.connection.close()
            except OSError:
                pass

    def log_message(self, *a):
        pass


class TestMidstreamResumeRealSocketE2E(unittest.TestCase):
    def test_midstream_drop_resumes_over_real_socket(self):
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        port = srv.server_address[1]
        eng = Path(__file__).resolve().parent.parent  # engine/ 目录
        payload = json.dumps({
            "providers": [{"type": "openai", "baseURL": "http://127.0.0.1:%d/v1" % port, "apiKey": "x", "model": "fake"}],
            "messages": [{"role": "user", "content": "写一份长报告"}],
        }).encode("utf-8")
        try:
            proc = subprocess.run(
                [sys.executable, "-m", "owlagent_engine.cli", "chat"],
                input=payload, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                cwd=str(eng), timeout=120,
            )
        finally:
            srv.shutdown()
            srv.server_close()
        self.assertEqual(proc.returncode, 0, "进程应正常收尾（stderr=%s）" % proc.stderr.decode("utf-8", "replace")[:300])
        events = []
        for line in proc.stdout.decode("utf-8", "replace").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                continue
        etypes = [e.get("type") for e in events]
        self.assertNotIn("error", etypes, f"真连接中途掐断应被续写救回而非报错，实际事件={etypes}")
        self.assertEqual(etypes[-1], "done", "应正常 done 收尾")
        joined = "".join(str(e.get("text") or "") for e in events if e.get("type") in ("delta", "text"))
        self.assertIn("前半截正文写到这里", joined, "前半截必须保留（不丢已写内容）")
        self.assertIn("后半截续写完成", joined, "后半截必须续上")
        self.assertTrue(any(e.get("type") == "status" and "从断点接着写" in str(e.get("text")) for e in events),
                        "应有一次「从断点接着写」状态提示")
        self.assertGreaterEqual(_Handler.calls["n"], 2, "至少两次模型调用（首断 + 续写）")


if __name__ == "__main__":
    unittest.main()
