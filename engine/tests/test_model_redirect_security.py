# -*- coding: utf-8 -*-
import os
import threading
import unittest
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

from owlagent_engine import agentretry, net


class TestModelRedirectSecurity(unittest.TestCase):
    def setUp(self):
        self.records = []
        self.target = None
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self):
                self.handle_request()

            def do_POST(self):
                self.handle_request()

            def handle_request(self):
                size = int(self.headers.get("Content-Length", "0") or 0)
                body = self.rfile.read(size) if size else b""
                path = self.path.split("?", 1)[0]
                if path == "/redirect":
                    status = int(self.path.split("status=", 1)[1].split("&", 1)[0]) if "status=" in self.path else 302
                    self.send_response(status)
                    self.send_header("Location", outer.target + "/capture")
                    self.send_header("Content-Length", "0")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    return
                outer.records.append((path, self.command, {k.lower(): v for k, v in self.headers.items()}, body))
                payload = b'data: {"choices":[]}\n\n'
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *_args):
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.target = "http://localhost:%d" % self.server.server_port
        self.source = "http://127.0.0.1:%d" % self.server.server_port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.secret = {
            "Authorization": "Bearer dummy",
            "x-api-key": "dummy",
            "Cookie": "dummy",
            "X-Account-ID": "dummy",
            "Mcp-Session-Id": "dummy",
            "X-Custom-Secret": "dummy",
            "Content-Type": "application/json",
        }

    def tearDown(self):
        net.clear_model_outbound_policy()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)

    def test_policy_denial_never_retries_or_discloses_endpoint(self):
        from owlagent_engine import agentretry, agentshape
        url = "https://example.invalid/v1?private=local-only"
        request = urllib.request.Request(url, data=b"{}")
        for pooled in (False, True):
            with self.subTest(pooled=pooled), \
                    mock.patch.object(agentretry, "_httpx_ready", return_value=pooled), \
                    mock.patch.object(agentretry, "_model_url_allowed", return_value=False), \
                    mock.patch.object(net, "_model_url_allowed", return_value=False), \
                    mock.patch.object(agentretry.time, "sleep") as sleep:
                def invoke():
                    yield agentretry._open_with_retry(url, request, tries=3)
                with self.assertRaises(net.ModelPolicyError) as exc:
                    list(agentshape._net_guard(invoke()))
                sleep.assert_not_called()
                self.assertNotIn("local-only", str(exc.exception))

    def test_cross_origin_301_302_303_never_forward_secrets(self):
        import urllib.request

        for status in (301, 302, 303):
            for pooled in (False, True):
                with self.subTest(status=status, pooled=pooled):
                    self.records.clear()
                    url = self.source + "/redirect?status=" + str(status)
                    if pooled:
                        with agentretry._open_pooled(url, b"{}", self.secret) as resp:
                            self.assertEqual(resp.status, 200)
                            list(resp)
                    else:
                        req = urllib.request.Request(url, data=b"{}", headers=self.secret, method="POST")
                        with net.build_opener(url).open(req) as resp:
                            self.assertEqual(resp.status, 200)
                            resp.read()
                    self.assertEqual(len(self.records), 1)
                    _path, method, headers, _body = self.records[0]
                    self.assertEqual(method, "GET")
                    for key in ("authorization", "x-api-key", "cookie", "x-account-id", "mcp-session-id", "x-custom-secret"):
                        self.assertNotIn(key, headers)
                    self.assertEqual(headers.get("content-type"), "application/json")

    def test_same_origin_302_keeps_credentials(self):
        import urllib.request

        self.target = self.source
        req = urllib.request.Request(self.source + "/redirect?status=302", data=b"{}", headers=self.secret, method="POST")
        with net.build_opener(self.source).open(req) as resp:
            self.assertEqual(resp.status, 200)
            resp.read()
        self.assertEqual(len(self.records), 1)
        _path, method, headers, _body = self.records[0]
        self.assertEqual(method, "GET")
        self.assertEqual(headers.get("authorization"), "Bearer dummy")

    def test_https_downgrade_and_private_policy_fail_before_request(self):
        with self.assertRaises(Exception):
            net.model_redirect_headers("https://example.com/a", "http://example.com/b", {})
        net.set_model_outbound_policy({"allowPrivate": False})
        with self.assertRaises(Exception):
            net.build_opener(self.source + "/capture")
        self.assertEqual(self.records, [])

    def test_http_proxy_pins_verified_ip_and_rejects_rebinding(self):
        import urllib.request

        net.set_model_outbound_policy({"allowPrivate": False})
        captured = []
        response = type("StubResponse", (), {"code": 200, "msg": "OK", "info": lambda self: {}})()
        req = urllib.request.Request(
            "http://api.openai.com:8080/v1/chat/completions",
            data=b"{}", headers={"Authorization": "Bearer dummy"}, method="POST",
        )
        with mock.patch.dict(os.environ, {"OWLAGENT_PROXY": "http://127.0.0.1:9"}), \
                mock.patch.object(net, "_is_safe_url_base", return_value=True), \
                mock.patch("owlagent_engine.tooling.policy.check_net", return_value=(True, "")), \
                mock.patch.object(net, "_host_ips", side_effect=[["8.8.8.8"], ["127.0.0.1"]]), \
                mock.patch.object(net.urllib.request.HTTPHandler, "http_open", side_effect=lambda request: captured.append(request) or response):
            opener = net.build_opener(req.full_url)
            self.assertIsNotNone(opener.open(req))
            with self.assertRaises(urllib.error.URLError):
                opener.open(req)
        self.assertEqual(len(captured), 1, "第二次 DNS 答案变为内网后不得再发请求")
        self.assertEqual(captured[0].full_url, "http://8.8.8.8:8080/v1/chat/completions")
        self.assertEqual(captured[0].get_header("Host"), "api.openai.com:8080")
        self.assertEqual(captured[0].get_header("Authorization"), "Bearer dummy")
        self.assertEqual(captured[0].data, b"{}")

    def test_public_peer_guard_and_approved_private_http_coexist(self):
        net.set_model_outbound_policy({"allowPrivate": False})
        # 只固定解析结果，仍由真实的地址策略选择公网连接处理器。
        with mock.patch.object(net, "_host_ips", return_value=["8.8.8.8"]) as lookup:
            opener = net.build_opener("https://api.openai.com/v1/chat/completions")
        lookup.assert_called_with("api.openai.com")
        self.assertTrue(any(isinstance(handler, net._PeerCheckedHTTPSHandler) for handler in opener.handlers),
                        "受限公网直连必须核对真实对端，不能只看 URL 文字")
        net.set_model_outbound_policy({"allowPrivate": True})
        import urllib.request
        req = urllib.request.Request(self.source + "/capture", data=b"{}", headers={"Authorization": "Bearer dummy"})
        with net.build_opener(self.source + "/capture").open(req) as resp:
            self.assertEqual(resp.status, 200)
            resp.read()
        self.assertEqual(len(self.records), 1, "明确获批的内网 HTTP 模型必须照常可用")


if __name__ == "__main__":
    unittest.main()
