# -*- coding: utf-8 -*-
"""「账户级死账」不空守的钉子测试（用户 2026-08-16 真机：GLM 429「余额不足或无可用资源包」
被当限流守了 12 轮退避 ≈ 几分钟「思考中」不回复）：
① 死账关键词识别；② _open_with_retry 遇死账立即抛（不进入退避重试）；
③ digest._summarize 主模型死账 → 立刻落备用模型（不空守 30 轮）；
④ 真·限流（无死账词）照旧值守重试（不被本改动误伤）。
"""
import io
import os
import sys
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from owlagent_engine import agent, digest, agentretry  # noqa: E402


def _http429(body: bytes):
    return urllib.error.HTTPError("https://x.test/v1/chat", 429, "Too Many Requests", {}, io.BytesIO(body))


GLM_BILLING_BODY = b'{"error":{"code":"1113","message":"\xe4\xbd\x99\xe9\xa2\x9d\xe4\xb8\x8d\xe8\xb6\xb3\xe6\x88\x96\xe6\x97\xa0\xe5\x8f\xaf\xe7\x94\xa8\xe8\xb5\x84\xe6\xba\x90\xe5\x8c\x85,\xe8\xaf\xb7\xe5\x85\x85\xe5\x80\xbc\xe3\x80\x82"}}'


class TestBillingDeadText(unittest.TestCase):
    def test_glm_billing_body_detected(self):
        self.assertTrue(digest._billing_dead_text(GLM_BILLING_BODY.decode("utf-8")))

    def test_generic_rate_limit_not_billing_dead(self):
        self.assertFalse(digest._billing_dead_text('{"error":{"message":"Rate limit reached, retry later"}}'))
        self.assertFalse(digest._billing_dead_text("HTTP 429 too many requests"))

    def test_english_billing_detected(self):
        self.assertTrue(digest._billing_dead_text("insufficient balance in account"))


class TestOpenWithRetrySkipsBillingDead(unittest.TestCase):
    def rejection(self, body, tries, expected):
        url = 'https://x.test/v1/chat'
        req = urllib.request.Request(url, data=b'{}')
        for use_pool in (False, True):
            with self.subTest(pool=use_pool), \
                    patch.object(agentretry, '_httpx_ready', return_value=use_pool), \
                    patch.object(agentretry, '_open_pooled', side_effect=lambda *a, **kw: self._raise_pool(url, body)) as pooled, \
                    patch.object(agent, 'build_opener') as opener, \
                    patch.object(agentretry.time, 'sleep') as wait:
                # 只在真正发出请求时创建响应，提前停止和连接池分支不会留下未使用的响应。
                opener.return_value.open.side_effect = (_http429(body) for _ in range(tries))
                with self.assertRaises(urllib.error.HTTPError) as exc:
                    agent._open_with_retry(url, req, tries=tries)
                self.assertEqual(exc.exception.code, 429)
                self.assertEqual(exc.exception._owl_tries_spent, expected)
                self.assertEqual(wait.call_count, expected - 1)
                self.assertEqual(pooled.call_count, expected if use_pool else 0)
                self.assertEqual(opener.return_value.open.call_count, 0 if use_pool else expected)
                exc.exception.close()

    @staticmethod
    def _raise_pool(url, body):
        raise agentretry._PooledHTTPError(url, 429, body)

    def test_billing_dead_raises_immediately(self):
        self.rejection(GLM_BILLING_BODY, tries=12, expected=1)

    def test_real_rate_limit_still_retries(self):
        self.rejection(b'{"error":{"message":"Rate limit reached"}}', tries=4, expected=4)


class TestSummarizeFallbackOnBillingDead(unittest.TestCase):
    def test_primary_billing_dead_falls_back_fast(self):
        calls = []

        def fake_complete(p, system, user):
            calls.append(p.get("model"))
            if p.get("model") == "glm-5.3":
                raise _http429(GLM_BILLING_BODY)
            return "备用模型的回答"

        orig = digest._complete
        orig_sleep = digest.time.sleep if hasattr(digest, "time") else None
        digest._complete = fake_complete
        try:
            out = digest._summarize(
                [{"model": "glm-5.3", "baseURL": "https://open.bigmodel.cn/api/paas/v4", "apiKey": "k"},
                 {"model": "deepseek-v4-pro", "baseURL": "https://api.deepseek.com/v1", "apiKey": "k"}],
                "sys", "user")
            self.assertEqual(out, "备用模型的回答")
            self.assertEqual(calls.count("glm-5.3"), 1, "死账只试一次就落备用（不空守 30 轮）")
            self.assertIn("deepseek-v4-pro", calls)
        finally:
            digest._complete = orig


if __name__ == "__main__":
    unittest.main()
