"""使用真实 HTTPError 和内存响应验证最终消费、切换线路和向上交回的时机。所有网络入口都用桩。"""

import io
import json
import sys
import unittest
import urllib.error
from unittest.mock import Mock, patch

from owlagent_engine import (
    brandstyle, chat, cli_image, digest, docimages, jingxiansuo, lingke, net, tokenhub, tokenhub_video,
    tools, tts, video, videodl, videotranscribe, webtools,
)
from owlagent_engine import checkuptool

_URL = "https://offline.example.invalid/v1"
_BODY = b'{"error":"offline-body","message":"offline-body"}'


class TestHttpTerminalPaths(unittest.TestCase):
    def error(self, code, reason="offline", body=_BODY):
        err = urllib.error.HTTPError(_URL, code, reason, {}, io.BytesIO(body))
        self.addCleanup(err.close)
        return err

    def closed(self, *errors):
        self.assertEqual([e.code for e in errors if not e.closed], [], "最终消费后仍有响应未关闭")

    def test_chat_fallback_releases_only_discarded_response(self):
        for code in (400, 404, 422):
            with self.subTest(code=code):
                first, last = self.error(code), self.error(429)
                states = []
                def respond(req, **kwargs):
                    if "stream_options" in json.loads(req.data):
                        raise first
                    states.append(first.closed)
                    raise last
                with patch.object(chat.agentusage, "wants_usage", return_value=True), \
                     patch.object(chat.agentusage, "mark_no_usage") as memo, \
                     patch.object(chat, "build_opener", return_value=Mock(open=respond)), \
                     self.assertRaises(urllib.error.HTTPError) as caught:
                    list(chat.stream_chat(_URL, "", "demo", []))
                memo.assert_called_once()
                self.assertIs(caught.exception, last)
                self.assertEqual(last.read(), _BODY)
                self.assertEqual(states, [True], "重发前必须关闭第一份响应")
        for code, wants in ((400, False), (404, False), (502, True)):
            with self.subTest(code=code, wants=wants):
                err = self.error(code)
                opener = Mock()
                opener.open.side_effect = err
                with patch.object(chat.agentusage, "wants_usage", return_value=wants), \
                     patch.object(chat, "build_opener", return_value=opener), \
                     self.assertRaises(urllib.error.HTTPError) as caught:
                    list(chat.stream_chat(_URL, "", "demo", []))
                self.assertIs(caught.exception, err)
                self.assertEqual(err.read(), _BODY)
                opener.open.assert_called_once()

    def test_checkup_reads_body_then_closes(self):
        err = self.error(403)
        opener = Mock()
        opener.open.side_effect = err
        with patch.object(checkuptool, "internal_secret", return_value="test-only"), \
             patch.dict(checkuptool._GRANT, v="test-only"), \
             patch.object(checkuptool._t, "direct_opener", return_value=opener):
            reply = checkuptool.tool_system_checkup({})
        self.assertIn("403", reply)
        self.assertIn("offline-body", reply)
        self.closed(err)

    def test_image_commands_preserve_error_body(self):
        for command, target, codes in (
            (cli_image.cmd_image, "_cli_generate_image", (400, 503)),
            (cli_image.cmd_image_edit, "_cli_edit_image", (404,)),
        ):
            with self.subTest(command=target):
                errors = [self.error(code) for code in codes]
                req = {"baseURL": _URL, "model": "gpt-image-1", "prompt": "风景", "image": {"b64": "AA=="}}
                with patch.object(sys, "stdin", io.StringIO(json.dumps(req))), \
                     patch.object(brandstyle, "set_brand_style"), \
                     patch.object(brandstyle, "enabled", return_value=False), \
                     patch.object(brandstyle, "logo_safe_area_clause", return_value=""), \
                     patch.object(cli_image, target, side_effect=errors) as serve, \
                     patch.object(cli_image, "_emit") as emit:
                    command(None)
                self.assertEqual(serve.call_count, len(errors))
                self.assertIn(str(codes[-1]), str(emit.call_args_list))
                self.assertIn("offline-body", str(emit.call_args_list))
                self.closed(*errors)

    def test_lead_provider_immediate_error_and_retry(self):
        for codes in ((404,), (520, 529, 503)):
            with self.subTest(codes=codes):
                errors = [self.error(code) for code in codes]
                waits = []
                with patch.object(jingxiansuo._DIRECT, "open", side_effect=errors), \
                     patch.object(jingxiansuo.time, "sleep", side_effect=lambda _: waits.append(errors[len(waits)].closed)):
                    result = jingxiansuo._fetch(_URL, "/test", "GET", None, "id", "test")
                self.assertEqual(result, (codes[-1], None))
                self.assertEqual(waits, [True] * (len(codes) - 1))
                self.closed(*errors)

    def test_local_status_and_transcription(self):
        for responses in ((404,), (None, 404)):
            with self.subTest(responses=responses):
                err = self.error(404)
                opener = Mock()
                opener.open.side_effect = [err if code else OSError("offline") for code in responses]
                with patch.object(videotranscribe, "direct_opener", return_value=opener):
                    self.assertTrue(videotranscribe.asr_up())
                self.assertEqual(opener.open.call_count, len(responses))
                self.closed(err)
        with self.subTest(call="转写"):
            errors = [self.error(c) for c in (408, 501, 503)]
            opener = Mock()
            opener.open.side_effect = errors
            with patch.object(videotranscribe, "direct_opener", return_value=opener), \
                 patch.object(videotranscribe.time, "sleep"):
                self.assertIsNone(videotranscribe._asr_transcribe("fixture.wav"))
            self.assertEqual(opener.open.call_count, 3)
            self.closed(*errors)

    def test_link_transcription_download(self):
        err = self.error(502)
        opener = Mock()
        opener.open.side_effect = err
        with patch.object(videodl, "parse_share", return_value={"url": _URL}), \
             patch.object(videotranscribe, "ensure_asr", return_value=True), \
             patch.object(videotranscribe, "is_safe_url", return_value=True), \
             patch.object(videotranscribe, "safe_web_opener", return_value=opener):
            result = videotranscribe.transcribe_link(_URL)
        self.assertEqual(result["reason"], "download_fail")
        self.assertIn("502", result["error"])
        self.closed(err)

    def test_web_image_download(self):
        err = self.error(404)
        opener = Mock()
        opener.open.side_effect = err
        with patch.object(net, "is_safe_url", return_value=True), \
             patch.object(net, "safe_web_opener", return_value=opener):
            data, reason = docimages._from_web(_URL)
        self.assertIsNone(data)
        self.assertIn("404", reason)
        self.closed(err)

    def test_video_share_parser(self):
        for parse in (videodl.parse_douyin, videodl.parse_kuaishou, videodl.parse_bilibili):
            with self.subTest(parser=parse.__name__):
                err = self.error(403)
                with patch.object(videodl, "_get", side_effect=err):
                    result = parse(_URL + "/BV1234567890")
                self.assertFalse(result["ok"])
                self.assertIn("403", result["error"])
                self.closed(err)

    def test_web_search_fallback(self):
        err = self.error(503)
        fallback = Mock(return_value=[{"title": "第二条线路", "url": _URL, "snippet": "offline"}])
        with patch.dict(webtools._SEARCH_BLOCKED_UNTIL, clear=True), \
             patch.dict(webtools._NO_HIT_STREAK, n=0), \
             patch.object(tools, "_push_web_source"), \
             patch.object(tools, "_web_search_engines", return_value=[("a", Mock(side_effect=err)), ("b", fallback)]):
            result = webtools.tool_web_search({"query": "offline"})
        self.assertIn("第二条线路", result)
        self.closed(err)

    def test_tokenhub_speech(self):
        err = self.error(501)
        opener = Mock()
        opener.open.side_effect = err
        with patch.object(tokenhub, "supports", return_value=True), \
             patch.object(tokenhub, "build_opener", return_value=opener), \
             self.assertRaisesRegex(RuntimeError, "语音识别服务") as caught:
            tokenhub.recognize(_URL, "test", "demo", "AA==")
        self.assertIs(caught.exception.__cause__, err)
        self.closed(err)

    def test_media_backoff_and_terminal_messages(self):
        for provider in (lingke, tts):
            with self.subTest(provider=provider.__name__):
                codes = (429, 501, 503, 529, 400)
                errors = [self.error(c) for c in codes]
                opener = Mock()
                opener.open.side_effect = errors
                states = []
                with patch.object(provider, "build_opener", return_value=opener), \
                     patch.object(provider.time, "sleep", side_effect=lambda _: states.append(errors[len(states)].closed)), \
                     self.assertRaisesRegex(RuntimeError, "400.*offline-body") as caught:
                    if provider is tts:
                        tts._post_bytes(_URL, "", b"{}", "application/json", 2)
                    else:
                        lingke._post(_URL, "", {}, 2)
                self.assertIs(caught.exception.__cause__, errors[-1])
                self.assertEqual(opener.open.call_count, len(errors))
                self.assertEqual(states, [True] * 4)
                self.closed(*errors)

    def test_voices_and_fetch_by_task(self):
        with self.subTest(call="voices"):
            err = self.error(404)
            with patch.object(lingke, "_get", side_effect=err):
                self.assertEqual(lingke._fetch_voices(_URL, "test", "demo"), [])
            self.closed(err)
        with self.subTest(call="task"):
            err = self.error(404)
            with patch.object(lingke, "_get", side_effect=err), \
                 self.assertRaisesRegex(RuntimeError, "404.*offline-body") as caught:
                lingke.fetch_result_by_task(_URL, "", "task-1")
            self.assertIs(caught.exception.__cause__, err)
            self.closed(err)

    def test_media_download_retry_and_reraise(self):
        with self.subTest(call="retry"):
            errors = [self.error(c) for c in (502, 503, 504, 520)]
            waits = []
            with patch.object(lingke, "_download", side_effect=errors), \
                 patch.object(lingke.time, "sleep", side_effect=lambda _: waits.append(errors[len(waits)].closed)), \
                 self.assertRaises(lingke.MediaDownloadError) as caught:
                lingke._download_with_retry(_URL, 100)
            self.assertIn("520", str(caught.exception))
            self.assertEqual(waits, [True] * 3)
            self.closed(*errors)
        with self.subTest(call="reraise"):
            err = self.error(403, "出于安全拒绝")
            with patch.object(lingke, "_download", side_effect=err) as download, \
                 self.assertRaises(urllib.error.HTTPError) as caught:
                lingke._download_with_retry(_URL, 100)
            self.assertIs(caught.exception, err)
            self.assertEqual(err.read(), _BODY)
            download.assert_called_once()

    def test_video_submit_and_poll(self):
        for phase in ("submit", "poll"):
            with self.subTest(phase=phase):
                errors = [self.error(c) for c in (429, 502, 504, 520)]
                steps = ([{"id": "task1"}] if phase == "poll" else []) + errors
                with patch.object(video, "_req", side_effect=steps) as req, \
                     patch.object(video, "_VIDEO_POLL_MAX_ERRS", 4), \
                     patch.object(video.time, "sleep"), \
                     self.assertRaisesRegex(RuntimeError, "offline-body") as caught:
                    video.generate_video(_URL, "key", "demo", "prompt", poll_timeout=10)
                self.assertEqual(req.call_count, len(steps))
                self.assertIs(caught.exception.__cause__, errors[-1])
                self.closed(*errors)

    def test_hailuo_ownership_changes_at_poll_boundary(self):
        for phase in ("submit", "denied", "transient"):
            with self.subTest(phase=phase):
                codes = {"submit": [501], "denied": [403], "transient": [429, 503, 529]}[phase]
                errors = [self.error(c) for c in codes]
                steps = ([{"task_id": "task1"}] if phase != "submit" else []) + errors
                with patch.object(video, "_req", side_effect=steps) as req, \
                     patch.object(video, "_VIDEO_POLL_MAX_ERRS", 3), \
                     patch.object(video.time, "sleep"), \
                     self.assertRaises(RuntimeError) as caught:
                    video._hailuo_video(_URL, "", "demo", "prompt", None, None, {}, 5, None)
                self.assertIs(caught.exception.__cause__, errors[-1])
                self.assertEqual(req.call_count, len(steps))
                self.closed(*errors)

    def test_tokenhub_video_submit_and_poll(self):
        for phase in ("submit", "submit_404", "forbidden", "retry"):
            with self.subTest(phase=phase):
                codes = {"submit": [400], "submit_404": [404], "forbidden": [403], "retry": [408, 502, 503, 504, 520]}[phase]
                errors = [self.error(c) for c in codes]
                steps = ([] if phase.startswith("submit") else [{"task_id": "task1"}]) + errors
                with patch.object(video, "_req", side_effect=steps) as req, \
                     patch.object(tokenhub_video, "constraints", return_value=([], [], 5, "720p")), \
                     patch.object(tokenhub_video, "build", return_value=("action", {})), \
                     patch.object(tokenhub_video.time, "sleep"), \
                     self.assertRaises(tokenhub_video.VideoRequestError) as caught:
                    tokenhub_video.generate("demo", _URL, "", "demo", "text", None, 5, "720p",
                                            None, False, 0, [], 0, 10, None)
                self.assertIs(caught.exception.__cause__, errors[-1])
                self.assertEqual(req.call_count, len(steps))
                self.closed(*errors)

    def test_digest_alternate_and_vision_rejection(self):
        providers = [{"model": name, "baseURL": _URL} for name in ("a", "b")]
        with self.subTest(call="summary"):
            first, second = self.error(400), self.error(503)
            with patch.object(digest, "_complete", side_effect=[first, second]) as fn:
                self.assertIsNone(digest._summarize(providers, "", ""))
            self.assertEqual(fn.call_count, 2)
            self.closed(first, second)
        with self.subTest(call="vision"):
            errors = [self.error(400), self.error(400)]
            seen = []
            def observe(err, provider):
                seen.append((provider["model"], err.closed, getattr(err, "_body_text", None) or err.read().decode()))
            with patch.object(digest, "_vision_order", return_value=providers), \
                 patch.object(digest, "_vision_complete", side_effect=errors), \
                 patch.object(digest, "_note_vision_reject_once", side_effect=observe):
                self.assertIsNone(digest._vision_describe(providers, "", "", ["dummy"]))
            self.assertEqual(seen, [(name, False, _BODY.decode()) for name in ("a", "b")])
            self.closed(*errors)
        with self.subTest(call="rate"):
            errors = [self.error(429), self.error(529)]
            states = []
            with patch.object(digest, "_vision_order", return_value=providers), \
                 patch.object(digest, "_vision_complete", side_effect=errors) as fn, \
                 patch.object(digest, "_RL_MAX_TRIES", 2), \
                 patch.object(digest.time, "sleep", side_effect=lambda _: states.append(errors[0].closed)):
                self.assertIsNone(digest._vision_describe(providers, "", "", ["dummy"]))
            self.assertEqual(fn.call_count, 2)
            self.assertEqual(states, [True])
            self.closed(*errors)
