"""用内存中的真实 HTTPError 检查读体、退避、重抛各自的响应归属。"""
import io
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from owlagent_engine import digest, net, threed, visioncheck


class TestHttpFinalClose(unittest.TestCase):
    def _error(self, code, body=b""):
        error = HTTPError("https://api.example.invalid", code, "error", {}, io.BytesIO(body))
        self.addCleanup(error.close)
        return error

    def test_close_before_backoff_and_after_reading_terminal_detail(self):
        retry = self._error(503)
        terminal = self._error(404, b'{"error":{"message":"missing task"}}')
        with patch.object(threed, "_req", side_effect=[retry, terminal]), \
                patch.object(threed.time, "sleep", side_effect=lambda _: self.assertTrue(retry.closed)) as sleep:
            with self.assertRaisesRegex(RuntimeError, "404.*missing task") as caught:
                threed.create_3d_task("https://api.example.invalid", "k", "m", "x")
        sleep.assert_called_once()
        self.assertIs(caught.exception.__cause__, terminal)
        self.assertTrue(terminal.closed)

    def test_one_poll_leaves_error_readable_by_caller(self):
        error = self._error(502, b"temporarily unavailable")
        with patch.object(threed, "_req", side_effect=error):
            with self.assertRaises(HTTPError) as caught:
                threed.poll_3d_task_once("https://api.example.invalid", "k", "id")
        self.assertIs(caught.exception, error)
        self.assertEqual(error.read(), b"temporarily unavailable")

    def test_cached_vision_error_still_closes_response(self):
        error = self._error(400)
        error._body_text = '{"error":{"message":"unknown variant `image_url`, expected `text`"}}'
        with patch.object(visioncheck, "probe_image", return_value="image"), \
                patch.object(digest, "_vision_complete", side_effect=error):
            self.assertEqual(visioncheck._ask({}, 42), "blind")
        self.assertTrue(error.closed)

    def test_read_failure_wins_over_close_failure(self):
        error = self._error(500)
        with patch.object(error, "close", side_effect=OSError("close")) as close:
            with self.assertRaisesRegex(OSError, "read"):
                with net.consuming_http_error(error):
                    raise OSError("read")
        close.assert_called_once()

    def test_browser_consumes_local_errors_after_deciding_who_reads_the_body(self):
        from owlagent_engine import tools
        from owlagent_engine import browser

        with patch.object(browser, "internal_secret", return_value="fixture"), \
                patch.object(tools, "direct_opener") as opener, \
                patch.object(tools, "_ocr_backend", return_value="fixture"), \
                patch.object(tools, "_CHAT_PROVIDERS", [{}]):
            for action, status, hint in [
                ("click", 502, "action=links"), ("type", 502, "action=fields"),
                ("choose", 404, "action=selects"), ("screenshot", 409, "截不到"),
                ("choose", 502, "server detail"), ("screenshot", 502, "server detail"),
            ]:
                with self.subTest(action=action, status=status):
                    error = self._error(status, b'{"error":"server detail"}')
                    opener.return_value.open.side_effect = error
                    result = browser.tool_browser({"action": action, "text": "query", "option": "first"})
                    self.assertIn(hint, result)
                    self.assertTrue(error.closed)

    def test_doubao_closes_before_the_search_fallback(self):
        from owlagent_engine import tools
        from owlagent_engine import doubao

        error = self._error(429, b"reason")

        def fallback(query, why, bubble):
            self.assertTrue(error.closed)
            return why

        with patch.dict(tools._HARNESS_CTX, {"planKey": "fixture", "doubaoSearch": True}), \
                patch.object(doubao, "build_opener") as opener, \
                patch.object(doubao, "_doubao_fallback_to_web", side_effect=fallback):
            opener.return_value.open.side_effect = error
            self.assertIn("429", doubao.tool_doubao_search({"query": "fixture"}))

    def test_mcp_preserves_detail_and_cause_if_close_fails(self):
        from owlagent_engine import mcp_client

        error = self._error(401, b"rejected")
        client = mcp_client.McpHttpClient("https://api.example.invalid")
        with patch.object(mcp_client, "build_opener") as opener, \
                patch.object(error, "close", side_effect=OSError("close")) as close:
            opener.return_value.open.side_effect = error
            with self.assertRaisesRegex(mcp_client.McpError, "401.*rejected") as caught:
                client.start()
            close.assert_called_once()
        self.assertIs(caught.exception.__cause__, error)
        self.assertEqual(caught.exception.code, 401)

    def test_harvest_fallbacks_discard_the_failed_responses(self):
        from owlagent_engine import tools
        from owlagent_engine import leads

        def failed(*args):
            raise error

        error = self._error(500)
        with patch.dict(tools._HARVEST_ACTIVE, {"task": "fixture"}), \
                patch.object(leads, "_auto_append_eligible", return_value=True):
            self.assertEqual(leads.harvest_auto_append("fixture", failed), "")
        self.assertTrue(error.closed)
        error = self._error(404)
        note = leads._finalize_recon(failed, str, "fixture", "a\nb", "", 1, 1, "")
        self.assertIn("本卷", note)
        self.assertTrue(error.closed)

    def test_mcp_delete_releases_success_and_error_and_stays_idempotent(self):
        from owlagent_engine import mcp_client

        for response in (self._error(405), io.BytesIO(b"")):
            with self.subTest(response=type(response).__name__):
                self.addCleanup(response.close)
                client = mcp_client.McpHttpClient("https://api.example.invalid")
                client._session_id = "fixture"
                with patch.object(mcp_client, "build_opener") as opener:
                    opener.return_value.open.side_effect = [response]
                    client.stop()
                    client.stop()
                    opener.return_value.open.assert_called_once()
                self.assertTrue(response.closed)

    def test_harvest_terminal_error_and_best_effort_requests_are_closed(self):
        from owlagent_engine import tools
        from owlagent_engine import docgen, leads

        status, header, cleanup, comments = [self._error(code) for code in (400, 404, 500, 503)]
        chunk = io.BytesIO(b'{"text":"one\\ntwo","totalParts":2,"part":2}')
        with patch.object(leads, "internal_secret", return_value="fixture"), \
                patch.object(tools, "direct_opener") as opener, \
                patch.dict(tools._HARVEST_ACTIVE, {}, clear=True), \
                patch.dict(tools._HARVEST_EMPTY_STREAK, {}, clear=True), \
                patch.object(docgen, "markdown_to_xlsx", return_value=b"data"):
            opener.return_value.open.side_effect = [status, chunk, header, io.BytesIO(b"{}"), cleanup, comments]
            self.assertIn("HTTP 400", leads.tool_harvest({"action": "status", "task": "fixture"}))
            result = leads.tool_harvest({"action": "finalize", "task": "fixture", "format": "excel", "part": 2})
            self.assertEqual(result["side"]["file"]["ext"], "xlsx")
            result = leads.tool_video_comments({"home_url": "https://api.example.invalid", "dest_dir": "fixture"})
            self.assertIn("503", result)
            self.assertEqual(opener.return_value.open.call_count, 6)
        for error in (status, header, cleanup, comments):
            with self.subTest(code=error.code):
                self.assertTrue(error.closed)
