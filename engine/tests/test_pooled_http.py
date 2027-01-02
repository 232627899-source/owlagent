# -*- coding: utf-8 -*-
"""连接复用池行为测试（首响加速⑩·2026-08-24）：
① 错误外形对齐（_PooledHTTPError 即 urllib.error.HTTPError 子类·.code/.read()/_body_text）；
② 网络异常映射（连接失败→URLError·与旧路径同类·重试分类零改动）；
③ 真复用：本地桩两次调用走同一条 TCP 连接（keep-alive 实证·不是嘴上说复用）。"""
import os
import threading
import time
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from owlagent_engine import agent, agentretry


class _Stub(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"  # 服务端也 keep-alive（否则桩每次响应完就断连·测不出客户端复用）
    conns = []

    def log_message(self, *a):
        pass

    def do_POST(self):
        _Stub.conns.append(self.connection)
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        payload = b'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(payload)))  # 必须给长度：HTTP/1.1 keep-alive 下没长度客户端会读超时
        self.end_headers()
        self.wfile.write(payload)
        self.wfile.flush()


class _RejectedPost(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.server.attempts.append((self.path, self.headers.get("Cookie")))
        code = int(self.path.strip("/"))
        payload = b'{"error":"rejected"}'
        if code == 413:
            payload += b"x" * (1024 * 1024)
        self.send_response(code)
        self.send_header("Set-Cookie", "previous_request=1; Path=/")
        self.send_header("Content-Length", str(len(payload) + (100 if code in (400, 401, 429) else 0)))
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(payload)
        except OSError:
            pass


class TestRetryBoundaries(unittest.TestCase):
    def setUp(self):
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), _RejectedPost)
        self.srv.attempts = []
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        threading.Thread(target=self.srv.serve_forever, kwargs={"poll_interval": .025}, daemon=True).start()
        self.enterContext(patch.dict(os.environ, {"OWLAGENT_NO_HTTPX": "0"}))

    def rejected(self, code, tries):
        url = f"http://127.0.0.1:{self.srv.server_port}/{code}"
        req = urllib.request.Request(url, data=b"{}")
        with self.assertRaises(urllib.error.HTTPError) as err:
            agent._open_with_retry(url, req, timeout=3, tries=tries)
        self.assertEqual(err.exception.code, code)
        return err.exception

    def test_truncated_rejection_keeps_http_status_and_retry_budget(self):
        with patch.object(agent, "build_opener", wraps=agent.build_opener) as backup:
            for code in (400, 401, 429):
                with self.subTest(code=code):
                    self.srv.attempts.clear()
                    err = self.rejected(code, 1)
                    self.assertEqual(len(self.srv.attempts), 1)
                    self.assertIn(b"rejected", err.read())
                    self.assertEqual(err._owl_tries_spent, 1)
                    self.assertEqual(err._redirect_hops, [])
            backup.assert_not_called()

    def test_oversize_error_is_bounded_and_provider_cookie_does_not_cross_turns(self):
        err = self.rejected(413, 1)
        self.rejected(403, 1)
        self.assertEqual(self.srv.attempts, [("/413", None), ("/403", None)])
        self.assertIn(b"rejected", err.read())
        self.assertLessEqual(len(err.read()), 256 * 1024)

    def test_connection_failure_consumes_one_attempt(self):
        url = f"http://127.0.0.1:{self.srv.server_port}/500"
        req = urllib.request.Request(url, data=b"{}")
        for exc in (TimeoutError("timeout"), urllib.error.URLError("connection reset")):
            with self.subTest(exc=exc), patch.object(agentretry, "_open_pooled", side_effect=exc) as pooled, \
                    patch.object(agent, "build_opener", wraps=agent.build_opener) as backup:
                with self.assertRaises(agentretry._Recoverable):
                    agent._open_with_retry(url, req, timeout=3, tries=1)
                pooled.assert_called_once()
                backup.assert_not_called()

    def test_disabled_pool_never_imports_httpx(self):
        with patch.dict(os.environ, {"OWLAGENT_NO_HTTPX": "1"}), patch.object(agentretry, "_get_httpx") as load:
            self.assertFalse(agentretry._httpx_ready())
            load.assert_not_called()


class TestPooledHttp(unittest.TestCase):
    def test_reasoning_idle_is_distinct_from_connection_timeout(self):
        http = agentretry._get_httpx()
        if not http:
            self.skipTest("HTTPX not installed")
        from owlagent_engine import anthropic_chat, chat
        import inspect
        for target in (agentretry._open_pooled, agentretry._open_with_retry, anthropic_chat.send, chat.stream_chat):
            seconds = inspect.signature(target).parameters["timeout"].default
            budget = agentretry._stream_timeout(http, seconds)
            self.assertEqual(budget.read, agentretry.MODEL_STREAM_IDLE_S)
            self.assertEqual(budget.connect, 20.0)
            self.assertEqual(budget.pool, 30.0)
            self.assertEqual(budget.write, 120.0)
        short = agentretry._stream_timeout(http, 3)
        self.assertEqual((short.read, short.connect, short.write, short.pool), (3, 3, 3, 3))


    def test_error_shape_parity(self):
        e = agent._PooledHTTPError("http://x/v1/chat", 429, b'{"error":"rate limit"}')
        self.assertIsInstance(e, urllib.error.HTTPError, "必须是 urllib.error.HTTPError 子类（下游分类零改动）")
        self.assertEqual(e.code, 429)
        self.assertEqual(e.read(), b'{"error":"rate limit"}')
        self.assertIn("rate limit", e._body_text)

    def test_network_error_maps_to_retryable(self):
        try:
            agent._open_pooled("http://127.0.0.1:9/none", b"{}", {}, timeout=2)
            self.fail("closed port must fail")
        except (urllib.error.URLError, TimeoutError):
            pass  # 与旧 urllib 路径同类（URLError/TimeoutError 都在重试分支·分类零改动）
        except Exception as e:  # noqa: BLE001
            self.fail(f"应映射为 URLError/TimeoutError，实际 {type(e).__name__}")

    def test_keep_alive_real_reuse(self):
        _Stub.conns.clear()
        srv = ThreadingHTTPServer(("127.0.0.1", 0), _Stub)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{srv.server_address[1]}/v1/chat/completions"
        try:
            r1 = agent._open_pooled(url, b"{}", {})
            lines1 = list(r1)
            r1.__exit__()
            r2 = agent._open_pooled(url, b"{}", {})
            lines2 = list(r2)
            r2.__exit__()
            self.assertTrue(lines1 and lines2, "两次调用都拿到流式内容")
            unique = len({id(c) for c in _Stub.conns})
            self.assertEqual(unique, 1, f"keep-alive 真复用：两次调用必须走同一条 TCP 连接（实际 {unique} 条）")
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()

class _ChunkedStub(BaseHTTPRequestHandler):
    """真实各家的 SSE 形态：分块传输（chunked），[DONE] 之后还有一个分块结尾要读；hang_after_done>0 模拟「终态之后挂着不收尾」的家。"""
    protocol_version = "HTTP/1.1"
    conns = []
    hang_after_done = 0.0

    def log_message(self, *a):
        pass

    def do_POST(self):
        _ChunkedStub.conns.append(self.connection)
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()

        def chunk(b):
            self.wfile.write(("%x\r\n" % len(b)).encode("ascii") + b + b"\r\n")
            self.wfile.flush()

        chunk(b'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n')
        chunk(b"data: [DONE]\n\n")
        if _ChunkedStub.hang_after_done:
            # 慢尾桩发完尾块后就结束处理，客户端按约定已丢弃这条连接，无需再读下一条请求。
            self.close_connection = True
            time.sleep(_ChunkedStub.hang_after_done)
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()


def _consume_like_production(resp):
    """与各条通道的 SSE 循环同款：读到终态标记就 break（这时分块结尾还没读）。"""
    got = []
    with resp:
        for raw in resp:
            got.append(raw)
            if raw.strip() == b"data: [DONE]":
                break
    return got


class TestDrainForReuse(unittest.TestCase):
    """首响提速③（2026-09-22）：终态处 break 的流也得让连接回池——否则每轮一次 TLS 握手（真机 1.1s/轮）。"""

    def setUp(self):
        _ChunkedStub.conns.clear()
        _ChunkedStub.hang_after_done = 0.0
        agentretry._NO_DRAIN_HOSTS.clear()
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), _ChunkedStub)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.srv.server_address[1]}/v1/chat/completions"

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        agentretry._NO_DRAIN_HOSTS.clear()

    def test_break_at_done_still_reuses_connection(self):
        got1 = _consume_like_production(agent._open_pooled(self.url, b"{}", {}))
        t0 = time.time()
        got2 = _consume_like_production(agent._open_pooled(self.url, b"{}", {}))
        self.assertTrue(got1 and got2)
        self.assertEqual(len({id(c) for c in _ChunkedStub.conns}), 1, "终态处 break 之后连接必须回池：第二次调用走同一条 TCP 连接")
        self.assertLess(time.time() - t0, 2.0)
        self.assertEqual(agentretry._NO_DRAIN_HOSTS, set(), "收尾正常的家不进「不收尾」名单")

    def test_server_that_never_ends_is_bounded_and_remembered(self):
        _ChunkedStub.hang_after_done = 3.0
        t0 = time.time()
        _consume_like_production(agent._open_pooled(self.url, b"{}", {}))
        waited = time.time() - t0
        self.assertLess(waited, agentretry._DRAIN_MAX_S + 1.5, f"不收尾的家最多等 _DRAIN_MAX_S 就放弃（实际 {waited:.2f}s）")
        self.assertIn("127.0.0.1", agentretry._NO_DRAIN_HOSTS, "记住这家，本进程后续不再等")
        t1 = time.time()
        got = _consume_like_production(agent._open_pooled(self.url, b"{}", {}))
        self.assertTrue(got, "记住之后照常能用（新建连接，与改动前同）")
        self.assertLess(time.time() - t1, 1.0, "记住之后收尾不再等")
        self.assertEqual(len({id(c) for c in _ChunkedStub.conns}), 2, "放弃读流尾的连接被丢弃、第二次是新连接（与改动前同）")


class TestProxyWhitelistImport(unittest.TestCase):
    """代理白名单 import 闸（2026-08-25 真 bug 钉死）：_httpx_client_for 引用的 is_proxy_domain 必须从 .net 真导入——
    曾因漏 import，OWLAGENT_PROXY 一设池化路径每次 NameError→静默回退 urllib（连接复用白做·没人察觉）。"""

    def test_proxy_env_set_no_nameerror(self):
        import os
        from unittest import mock
        with mock.patch.dict(os.environ, {'OWLAGENT_PROXY': 'http://127.0.0.1:7890'}):
            c = agent._httpx_client_for('https://api.openai.com/v1/responses')  # 白名单域：走代理·不炸
            self.assertIsNotNone(c)
            c2 = agent._httpx_client_for('https://api.deepseek.com/v1')  # 非白名单域：直连·不炸
            self.assertIsNotNone(c2)

    def test_is_proxy_domain_imported_in_agent(self):
        self.assertTrue(hasattr(agent, 'is_proxy_domain'), 'agent.py 必须 from .net import is_proxy_domain（漏了池化在代理环境必 NameError）')

