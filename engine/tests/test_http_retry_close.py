"""错误响应何时由调用方接手，何时必须在重发前释放。全程使用内存流。"""
from contextlib import nullcontext
import io
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError

from owlagent_engine import agent, agentretry, image


_URL = "https://offline.invalid/test"
_BODY = b'{"error":{"message":"request rejected"}}'


class TestHttpRetryClose(unittest.TestCase):
    def error(self, code):
        error = HTTPError(_URL, code, "offline", {"Retry-After": "9"}, io.BytesIO(_BODY))
        # 保留对流的引用。即便最后被垃圾回收器收走，也不能掩盖重发时还占着连接的问题。
        self.addCleanup(error.close)
        return error

    def images(self, replies, on_sleep):
        opener = Mock()
        opener.open.side_effect = replies
        with (patch.object(image, "build_opener", return_value=opener),
              patch.object(image, "_throttle"),
              patch.object(image.media_budget, "slot", return_value=nullcontext()),
              patch.object(image, "time", sleep=on_sleep)):
            return image._open_images_request(None, "test", _URL, 1)

    def test_images_close_before_wait_and_honor_retry_after(self):
        errors = [self.error(429), self.error(503)]
        waits = []
        result = self.images([*errors, io.BytesIO(b'{"ok":true}')],
                             lambda delay: waits.append((delay, errors[len(waits)].closed)))
        self.assertEqual(result, {"ok": True})
        self.assertEqual(waits, [(9, True), (9, True)])

    def test_images_last_reply_keeps_detail_and_closes(self):
        errors = [self.error(503) for _ in range(6)]
        waits = []
        with self.assertRaisesRegex(RuntimeError, "503.*request rejected"):
            self.images(errors, waits.append)
        self.assertEqual(waits, [9] * 5)
        self.assertTrue(all(e.closed for e in errors))

    def test_images_read_failure_still_closes(self):
        error = self.error(400)
        with patch.object(error, "read", side_effect=OSError("read failed")):
            with self.assertRaisesRegex(RuntimeError, "400.*offline"):
                self.images([error], self.fail)
        self.assertTrue(error.closed)

    def test_images_close_failure_does_not_hide_retry_or_business_error(self):
        transient, final = self.error(503), self.error(400)
        with (patch.object(transient, "close", side_effect=OSError("busy")) as first_close,
              patch.object(final, "close", side_effect=OSError("busy")) as last_close):
            with self.assertRaisesRegex(RuntimeError, "400.*request rejected"):
                self.images([transient, final], lambda _: None)
            first_close.assert_called_once()
            last_close.assert_called_once()

    def test_agent_drops_only_retried_response_and_preserves_last_body(self):
        first, final = self.error(503), self.error(503)
        opener = Mock()
        opener.open.side_effect = [first, final]
        waits = []
        with (patch.object(agentretry, "_httpx_ready", return_value=False),
              patch.object(agent, "build_opener", return_value=opener),
              patch.object(agentretry, "time", sleep=lambda _: waits.append(first.closed))):
            with self.assertRaises(HTTPError) as caught:
                agentretry._open_with_retry(_URL, None, tries=2)
        self.assertEqual(waits, [True])
        self.assertIs(caught.exception, final)
        self.assertEqual(final.read(), _BODY)

    def test_agent_close_failure_still_retries(self):
        first = self.error(429)
        opener = Mock()
        success = io.BytesIO(b"ok")
        self.addCleanup(success.close)
        opener.open.side_effect = [first, success]
        with (patch.object(agentretry, "_httpx_ready", return_value=False),
              patch.object(agent, "build_opener", return_value=opener),
              patch.object(agentretry, "time"),
              patch.object(first, "close", side_effect=OSError("busy")) as close):
            self.assertIs(agentretry._open_with_retry(_URL, None, tries=2), success)
            close.assert_called_once()
        self.assertEqual(success.read(), b"ok")

    def test_agent_nonretryable_rejection_keeps_original_body(self):
        final = self.error(400)
        opener = Mock()
        opener.open.side_effect = final
        with (patch.object(agentretry, "_httpx_ready", return_value=False),
              patch.object(agent, "build_opener", return_value=opener)):
            with self.assertRaises(HTTPError) as caught:
                agentretry._open_with_retry(_URL, None, tries=2)
        opener.open.assert_called_once()
        self.assertIs(caught.exception, final)
        self.assertEqual(final.read(), _BODY)

    def test_parameter_retry_closes_after_observer_before_resend(self):
        first, final = self.error(400), self.error(401)
        observed = []

        def observe(error):
            observed.append(error.read())
            raise ValueError("observer failed")

        def request(_url, payload, **_kwargs):
            if payload.get("optional"):
                raise first
            observed.append(first.closed)
            raise final

        with patch.object(agent, "_open_with_retry", side_effect=request):
            with self.assertRaises(HTTPError) as caught:
                agentretry.open_with_param_fallback(
                    _URL, dict, {"optional": True}, lambda p: p.pop("optional"), on_http_error=observe)
        self.assertEqual(observed, [_BODY, True])
        self.assertIs(caught.exception, final)
        self.assertEqual(final.read(), _BODY)

    def test_parameter_close_failure_preserves_resend_error_and_budget(self):
        first = self.error(503)
        first._owl_tries_spent = 3
        second_error = TimeoutError("second request failed")
        with (patch.object(agent, "_open_with_retry", side_effect=[first, second_error]) as request,
              patch.object(first, "close", side_effect=OSError("busy")) as close):
            with self.assertRaises(TimeoutError) as caught:
                agentretry.open_with_param_fallback(
                    _URL, dict, {"optional": True}, lambda p: p.pop("optional"))
            close.assert_called_once()
        self.assertIs(caught.exception, second_error)
        self.assertEqual(request.call_count, 2)
        self.assertEqual(request.call_args.kwargs["tries"], 1)

    def test_parameter_rejection_without_resend_leaves_body_readable(self):
        first = self.error(400)
        with patch.object(agent, "_open_with_retry", side_effect=first) as request:
            with self.assertRaises(HTTPError) as caught:
                agentretry.open_with_param_fallback(_URL, dict, {}, lambda _: False)
        request.assert_called_once()
        self.assertIs(caught.exception, first)
        self.assertEqual(first.read(), _BODY)
