"""Interactive first-response failover, isolated from real model services."""
import io
import json
import unittest
import urllib.error
from unittest.mock import Mock, patch

from owlagent_engine import agent, agentretry


class InteractiveFailover(unittest.TestCase):
    def exercise(self, *, size=2, unattended=False, body="rate_limit_error", retry_after="", recover=False):
        providers = [{"model": name, "type": "openai-compatible", "baseURL": f"https://{name}.example.test/v1",
                      "apiKey": "fixture"} for name in ("primary", "backup")][:size]
        calls, sleeps = [], []

        class FakeOpener:
            def open(self, req, timeout=None):
                model = json.loads(req.data)["model"]
                calls.append(model)
                if model == "primary" and (not recover or len(calls) == 1):
                    headers = {"Retry-After": retry_after} if retry_after else {}
                    data = json.dumps({"error": {"message": body}}).encode()
                    raise urllib.error.HTTPError(req.full_url, 429, "limited", headers, io.BytesIO(data))
                return io.BytesIO(b'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')

        with (patch.object(agent, "_UNATTENDED", unattended),
              patch.object(agent, "build_opener", return_value=FakeOpener()),
              patch.object(agentretry, "_httpx_ready", return_value=False),
              patch.object(agentretry.time, "sleep", side_effect=sleeps.append)):
            events = list(agent.run_agent(providers, [{"role": "user", "content": "Hello"}]))
        status = " ".join(e.get("text", "") for e in events if e["type"] == "status")
        usage = [e.get("fallback_hop") for e in events if e["type"] == "usage"]
        return calls, sleeps, status, usage

    def test_limited_with_backup_only_retries_once(self):
        calls, sleeps, status, usage = self.exercise()
        self.assertEqual(calls, ["primary", "primary", "backup"])
        self.assertEqual(sleeps, [0.6])
        self.assertEqual(usage, [1])
        self.assertIn("限流", status)
        self.assertNotIn("额度用尽", status)

    def test_retry_after_and_quota_never_resubmit_immediately(self):
        for kw in ({"retry_after": "120"}, {"body": "insufficient_quota"}, {"body": "余额不足，请充值"}):
            with self.subTest(**kw):
                calls, sleeps, status, usage = self.exercise(**kw)
                self.assertEqual(calls, ["primary", "backup"])
                self.assertEqual(sleeps, [])
                self.assertEqual(usage, [1])
                if "body" in kw:
                    self.assertNotIn("限流", status)

    def test_recovery_and_calls_without_failover_keep_original_route(self):
        calls, sleeps, _, usage = self.exercise(recover=True)
        self.assertEqual((calls, sleeps, usage), (["primary", "primary"], [0.6], [0]))
        # 下一次调用不能沿用上一轮的备用标记，值守与单通道继续使用自己的重试策略。
        for kw, waits in (({"size": 1}, 11), ({"unattended": True}, 23)):
            with self.subTest(**kw):
                calls, sleeps, _, _ = self.exercise(**kw)
                self.assertEqual(len(sleeps), waits)
                self.assertEqual(calls.count("backup"), int(kw.get("unattended", False)))
                self.assertEqual(calls.count("primary"), waits + 1)

    def test_pooled_retry_after_honoured_and_no_extra_submissions(self):
        response = Mock(status_code=429, headers={"retry-after": "30"})
        response.iter_bytes.return_value = [b'{"error":"rate limit"}']
        client = Mock()
        client.send.return_value = response
        url = "https://primary.example.test/v1/chat/completions"
        def invoke():
            yield agentretry._open_with_retry(url, Mock(data=b"{}", header_items=lambda: []))
        with (patch.object(agentretry, "_httpx_ready", return_value=True),
              patch.object(agentretry, "_httpx", Mock()),
              patch.object(agentretry, "_httpx_client_for", return_value=client),
              patch.object(agentretry, "_model_url_allowed", return_value=True),
              patch.object(agentretry.time, "sleep") as sleep,
              self.assertRaises(urllib.error.HTTPError) as caught):
            list(agentretry.start_with_backup(invoke()))
        self.assertEqual(caught.exception.headers["Retry-After"], "30")
        client.send.assert_called_once()
        response.close.assert_called_once()
        sleep.assert_not_called()

    def test_first_event_restores_context_and_respects_explicit_attempts(self):
        def emit():
            yield agentretry._FIRST_WITH_BACKUP.get()
            yield agentretry._FIRST_WITH_BACKUP.get()
        events = agentretry.start_with_backup(emit())
        self.assertTrue(next(events))
        self.assertFalse(agentretry._FIRST_WITH_BACKUP.get())
        self.assertFalse(next(events))
        def explicit():
            yield agentretry._open_with_retry("https://a.example.test", Mock(), tries=4)
        err = urllib.error.HTTPError("https://a.example.test", 429, "busy", {}, io.BytesIO(b"busy"))
        with (patch.object(agentretry, "_httpx_ready", return_value=False),
              patch.object(agent, "build_opener") as op,
              patch.object(agentretry.time, "sleep") as sleep,
              self.assertRaises(urllib.error.HTTPError)):
            op.return_value.open.side_effect = err
            list(agentretry.start_with_backup(explicit()))
        self.assertEqual(sleep.call_count, 3)
        self.assertFalse(agentretry._FIRST_WITH_BACKUP.get())
