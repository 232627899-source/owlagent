import base64
import io
import json
import unittest
import urllib.error
from unittest.mock import Mock, patch

from owlagent_engine import cli_voice, lingke, music, net, threed, tokenhub, tokenhub_video, tts, video


class Response(io.BytesIO):
    def __init__(self, data):
        super().__init__(json.dumps(data, ensure_ascii=False).encode())
        self.headers = {"Content-Type": "application/json"}


class RelayVideoSettings(unittest.TestCase):
    def submit(self, model, prompt="传送带启动", **kwargs):
        with patch.object(lingke, "_create_task", return_value="test-id") as submit, \
                patch.object(lingke, "_poll", return_value={"result_url": "https://cdn.example.org/demo.mp4"}), \
                patch.object(lingke, "_download_with_retry", return_value=b"MP4"):
            lingke.generate_video("https://api.lk666.ai/v1", "test-key", model, prompt, **kwargs)
            return submit.call_args.args[-1]

    def test_booleans_and_user_overrides(self):
        params = self.submit("vo3.1")
        self.assertIs(params["enable_upsample"], False)
        self.assertIs(params["enhance_prompt"], False)
        params = self.submit("vo3.1", user_params={"enhance_prompt": True})
        self.assertIs(params["enhance_prompt"], True)

    def test_legacy_first_frame_is_kept(self):
        model = "grok-imagine-video-1.5-preview"
        with self.assertRaisesRegex(RuntimeError, "首帧"):
            self.submit(model)
        with self.assertRaisesRegex(RuntimeError, "最多接受 1"):
            self.submit(model, image_b64="QUJD", reference_images=[{"b64": "QUJD"}])
        params = self.submit(model, reference_images=[{"mime": "image/png", "b64": "QUJD"}])
        self.assertEqual(params["images"], ["data:image/png;base64,QUJD"])
        self.assertEqual(self.submit(model, image_b64="QUJD")["images"], ["data:image/jpeg;base64,QUJD"])

    def test_video_script_preserves_content(self):
        model = "vidu-jieshuoman"
        script = "整线交接\n" + "镜头沿着输送线缓慢向前移动。" * 5
        params = self.submit(model, script, seconds=32)
        self.assertEqual(params["script_content"], script)
        self.assertEqual(params["script_name"], "整线交接")
        self.assertEqual(params["duration"], 32)
        self.assertNotIn("enable_lipsync", params)
        params = self.submit(model, user_params={"script_name": "自选标题", "script_content": script, "duration": 21})
        self.assertEqual((params["script_name"], params["duration"]), ("自选标题", 21))
        for n in (49, 1001):
            with self.assertRaisesRegex(RuntimeError, "剧本"):
                self.submit(model, "字" * n)
        with self.assertRaisesRegex(RuntimeError, "剧集名称"):
            self.submit(model, script, user_params={"script_name": "字" * 21})
        with self.assertRaisesRegex(RuntimeError, "秒数"):
            self.submit(model, script, seconds=0)


class RequiredMedia(unittest.TestCase):
    def test_picker_requirements_match_the_engine(self):
        import re
        from pathlib import Path

        source = Path(__file__).resolve().parents[2] / "apps/backend/src/models/relay-catalog.ts"
        catalog = source.read_text(encoding="utf-8")
        ids = re.findall(r'^  "([^"]+)": "(?:image|video|voice|music)"', catalog, re.MULTILINE)
        self.assertGreater(len(ids), 120)
        required = json.loads(catalog.split("const REQUIRED_MEDIA: Record<string, string> = ", 1)[1].split(";", 1)[0])
        expected = {}
        for model in ids:
            schema = lingke._catalog_entry(model) or {}
            fields = [p["label"] for p in schema.get("params", []) if p.get("required") and p.get("type") == "upload"]
            if fields:
                expected[model] = "、".join(fields)
        self.assertDictEqual(required, expected)


class TranslationProtocol(unittest.TestCase):
    def test_seed_uses_raw_text_and_language_codes(self):
        text = "Good morning\n原文：test"
        provider = {"baseURL": "https://ark.cn-beijing.volces.com/api/v3", "model": "doubao-seed-translation-250915"}
        for src, target, original, expected in [
                ("", "", "hello", "zh"), ("", "", "你好", "en"), ("中文", "日本語", "交接", "ja"),
                ("", "English", "早", "en"), ("", "한국어", text, "ko"), ("", "繁體中文", text, "zh-Hant"),
                ("English", "法语", text, "fr")]:
            with self.subTest(lang=expected), patch.object(net, "build_opener") as opener:
                reply = {"status": "completed", "output": [
                    {"type": "reasoning", "content": [{"type": "output_text", "text": "ignore"}]},
                    {"type": "message", "content": [{"type": "output_text", "text": "好"}]}]}
                opener.return_value.open.return_value = Response(reply)
                deltas = []
                result = cli_voice._do_translate({"providers": [provider], "text": original, "target": target, "source": src}, deltas.append)
                self.assertEqual(result, ("好", ""))
                self.assertEqual(deltas, ["好"])
                opener.return_value.open.assert_called_once()
                req = opener.return_value.open.call_args.args[0]
                self.assertEqual(req.full_url, provider["baseURL"] + "/responses")
                opts = {"target_language": expected}
                if src:
                    opts["source_language"] = "zh" if src == "中文" else "en"
                self.assertEqual(json.loads(req.data), {"model": provider["model"], "input": [
                    {"role": "user", "content": [{"text": original, "type": "input_text", "translation_options": opts}]}]})
        with patch.object(net, "build_opener") as opener:
            result, error = cli_voice._do_translate({"providers": [provider], "text": text, "target": "未知语言"})
            self.assertFalse(result)
            self.assertIn("目标语言", error)
            opener.assert_not_called()
            opener.return_value.open.return_value = Response({"status": "incomplete", "output": []})
            self.assertEqual(cli_voice._do_translate({"providers": [provider], "text": text})[0], "")

    def test_chat_and_panel_use_specialist_payloads_without_prior_context(self):
        from owlagent_engine import cli_chat
        original = "AGV-02，24 V。请把文件发微信。"
        output = "AGV-02, 24 V. Send the file via WeChat."
        for model in ("doubao-seed-translation-250915", "hy-mt2-lite", "hy-mt2-plus", "hy-mt2-pro", "qwen-mt-flash"):
            seed = "seed" in model
            base = "https://ark.cn-beijing.volces.com/api/v3" if seed else "https://gateway.example.test/v1"
            spec = {"target": "英文", "text": original}
            provider = {"model": model, "baseURL": base, "type": "openai-compatible", "apiKey": "qa"}
            for panel in (True, False):
                with (self.subTest(model=model, panel=panel), patch.object(net, "build_opener") as opener,
                      patch.object(cli_chat, "_cli_run_agent", side_effect=AssertionError("不走普通对话"))):
                    reply = ({"status": "completed", "output": [{"type": "message", "content": [
                        {"type": "output_text", "text": output}]}]} if seed else {"choices": [{"message": {"content": output}}]})
                    opener.return_value.open.return_value = Response(reply)
                    if panel:
                        self.assertEqual(cli_voice._do_translate({"providers": [provider], **spec}), (output, ""))
                    else:
                        events = []
                        with patch.object(cli_chat, "_emit", side_effect=events.append):
                            cli_chat.run_chat_payload({"providers": [{**provider, "translation": spec}], "messages": [
                                {"role": "user", "content": "上一轮文件"}, {"role": "user", "content": "翻译"}]})
                        self.assertEqual([e["type"] for e in events], ["delta", "usage", "done"])
                        self.assertEqual(events[0]["text"], output)
                        self.assertEqual((events[1]["model"], events[1]["fallback_hop"]), (model, 0))
                    opener.return_value.open.assert_called_once()
                    req = opener.return_value.open.call_args.args[0]
                    self.assertEqual(req.full_url, base + ("/responses" if seed else "/chat/completions"))
                    body = json.loads(req.data)
                    self.assertEqual(body["model"], model)
                    self.assertNotIn("上一轮文件", json.dumps(body, ensure_ascii=False))
                    self.assertNotIn("tools", body)
                    if seed:
                        self.assertEqual(body["input"][0]["content"][0], {"type": "input_text", "text": original,
                                          "translation_options": {"target_language": "en"}})
                    else:
                        self.assertEqual([m["role"] for m in body["messages"]], ["user"])
                        content = body["messages"][0]["content"]
                        self.assertIn(original, content)
                        if model.startswith("qwen"):
                            self.assertEqual(body["translation_options"], {"source_lang": "auto", "target_lang": "English"})
                            self.assertEqual(content, original)
                        else:
                            self.assertIn("英文", content)

    def test_specialist_does_not_replay_ambiguous_response(self):
        from owlagent_engine import cli_chat
        p = {"model": "hy-mt2-pro", "baseURL": "https://gateway.example.test/v1",
             "translation": {"text": "设备", "target": "英文"}}
        with (patch.object(net, "build_opener") as op,
              patch.object(cli_chat, "_cli_run_agent", side_effect=AssertionError("不走普通对话"))):
            op.return_value.open.side_effect = TimeoutError("timeout")
            events = []
            with patch.object(cli_chat, "_emit", side_effect=events.append):
                cli_chat.run_chat_payload({"providers": [p], "messages": [{"role": "user", "content": "翻译"}]})
        op.return_value.open.assert_called_once()
        self.assertEqual([e["type"] for e in events], ["error"])

    def test_non_streaming_and_unauthorized_are_not_submitted_twice(self):
        provider = {"baseURL": "https://model.example.test/v1", "model": "model-1"}
        with patch.object(net, "build_opener") as opener:
            opener.return_value.open.return_value = Response({"choices": [{"message": {"content": "完成"}}]})
            self.assertEqual(cli_voice._do_translate({"providers": [provider], "text": "done"})[0], "完成")
            opener.return_value.open.assert_called_once()
        with patch.object(net, "build_opener") as opener:
            opener.return_value.open.side_effect = urllib.error.HTTPError("test", 401, "unauthorized", {}, None)
            self.assertEqual(cli_voice._do_translate({"providers": [provider], "text": "done"})[0], "")
            opener.return_value.open.assert_called_once()


class HailuoProtocol(unittest.TestCase):
    url = "https://api.minimaxi.com/v1"
    model = "MiniMax-Hailuo-2.3"

    def test_submit_once_query_retry_download_without_credentials(self):
        for model in (self.model, "MiniMax-Hailuo-02"):
            for frame in (None, "YWJj"):
                request = Mock(side_effect=[
                    {"task_id": "123", "base_resp": {"status_code": 0}},
                    {"status": "Queueing"}, urllib.error.URLError("disconnect"), {"status": "Processing"},
                    {"status": "Success", "file_id": "abc+001"},
                    {"file": {"download_url": "https://cdn.example.test/ok.mp4"}}])
                with self.subTest(model=model, frame=frame), patch.object(video, "_req", request), \
                        patch.object(video.time, "sleep"), patch.object(lingke, "_download_with_retry", return_value=b"video") as grab:
                    result = video.generate_video(self.url, "dummy", model, "演示", image_b64=frame, seconds=5)
                    self.assertEqual(base64.b64decode(result["b64"]), b"video")
                    self.assertEqual(request.call_count, 6)
                    first, *gets = request.call_args_list
                    create = {"model": model, "prompt": "演示", "duration": 6, "resolution": "768P"}
                    if frame:
                        create["first_frame_image"] = "data:image/jpeg;base64," + frame
                    self.assertEqual(first.args, (self.url + "/video_generation", "dummy", create))
                    self.assertEqual(first.kwargs["method"], "POST")
                    self.assertTrue(all(c.kwargs["method"] == "GET" for c in gets))
                    self.assertEqual(gets[0].args[0], self.url + "/query/video_generation?task_id=123")
                    self.assertEqual(gets[-1].args[0], self.url + "/files/retrieve?file_id=abc%2B001")
                    grab.assert_called_once_with("https://cdn.example.test/ok.mp4", video._VIDEO_MAX, "视频", task_id="123")

    def test_validation_and_failures_never_recreate_a_task(self):
        for invalid in [{"seconds": 10, "resolution": "1080p"}, {"generate_audio": True},
                        {"seconds": 11}, {"reference_images": [{}, {}]}, {"reference_audios": ["audio"]}]:
            with self.subTest(invalid=invalid), patch.object(video, "_req") as req:
                with self.assertRaises(RuntimeError):
                    video.generate_video(self.url, "dummy", self.model, "演示", **invalid)
                req.assert_not_called()
        for replies in [
                [{"base_resp": {"status_code": 1001}}], [{}],
                [{"task_id": "1"}, {"status": "Fail"}],
                [{"task_id": "1"}, {"status": "Success"}],
                [{"task_id": "1"}, {"status": "Success", "file_id": "a"}, {}],
                [{"task_id": "1"}, {"status": "Success", "file_id": "a"}, {"file": {"download_url": "https://cdn.example.test/file"}}]]:
            with self.subTest(length=len(replies)), patch.object(video, "_req", side_effect=replies) as req, \
                    patch.object(lingke, "_download_with_retry", side_effect=RuntimeError("download interrupted")):
                with self.assertRaises(RuntimeError):
                    video.generate_video(self.url, "dummy", self.model, "演示")
                self.assertEqual(sum(c.kwargs["method"] == "POST" for c in req.call_args_list), 1)
        self.assertFalse(video._minimax_host("https://api.minimaxi.com.other.test/v1"))
        self.assertFalse(video._minimax_host("https://other.test/minimax.io"))
        self.assertTrue(video._minimax_host("https://api.minimax.cn/v1"))


class Hybrid3DTasks(unittest.TestCase):
    base = "https://gateway.example.org/v1"

    def test_submit_and_poll_have_same_provider_and_model(self):
        model = "hy-3d-3.1"
        with patch.object(threed, "_req", side_effect=[
            {"id": "task-5", "status": "queued"}, {"status": "in_progress"},
            {"status": "completed", "data": [{"type": "PNG", "url": "https://cdn.example.org/thumb"},
                                                {"type": "GLB", "url": "https://cdn.example.org/body"}]}
        ]) as req:
            task = threed.create_3d_task(self.base, "dummy", model, "积木", subdivisionlevel="low")
            self.assertEqual(req.call_args.args, (self.base + "/api/3d/submit", "dummy",
                                                  {"model": model, "prompt": "积木", "face_count": 3000}))
            running = threed.poll_3d_task_once(task["base"], "dummy", task["taskId"], model=task["model"])
            self.assertIsNone(running["file"])
            self.assertEqual(req.call_args.args, (self.base + "/api/3d/query", "dummy",
                                                  {"model": model, "id": "task-5"}))
            result = threed._query_tokenhub_3d(self.base, "dummy", model, "task-5", "glb")
            self.assertEqual(threed._find_model_url(result), "https://cdn.example.org/body")

    def test_image_only_and_no_submission_retry(self):
        with patch.object(threed, "_req", side_effect=urllib.error.HTTPError(self.base, 404, "?", {}, None)) as req:
            with self.assertRaisesRegex(RuntimeError, "混元 3D 创建接口"):
                threed.create_3d_task(self.base, "dummy", "hy-3d-3.0", "积木", image_b64="AA==")
            self.assertEqual(req.call_count, 1)
            self.assertEqual(req.call_args.args[2], {"image_base64": "AA==", "model": "hy-3d-3.0"})

    def test_express_and_tripo_use_their_own_inputs(self):
        with patch.object(threed, "_req", return_value={"id": "task"}) as req:
            for model in ["tripo-3d-3.1", "tripo-3d-p1", "hy-3d-express"]:
                threed.create_3d_task(self.base, "key", model, "玩具", subdivisionlevel="high")
                self.assertEqual(req.call_args.args, (self.base + "/api/3d/submit", "key", {"model": model, "prompt": "玩具"}))
            with self.assertRaisesRegex(RuntimeError, "已托管"):
                threed.create_3d_task(self.base, "key", "tripo-3d-p1", "玩具", image_b64="AA==")
            with self.assertRaisesRegex(RuntimeError, "GLB"):
                threed.create_3d_task(self.base, "key", "tripo-3d-p1", "玩具", fileformat="obj")
            self.assertEqual(req.call_count, 3)
        with patch.object(threed, "_req", return_value={"status": "completed", "output": {"model_url": "https://cdn.example.org/book.glb"}}):
            st = threed._query_tokenhub_3d(self.base, "key", "tripo-3d-p1", "task", "glb")
            self.assertEqual(threed._find_model_url(st), "https://cdn.example.org/book.glb")


class GatewayVideo(unittest.TestCase):
    url = "https://zzq.si/v1"
    out = "https://cdn.example.org/done.mp4"

    def run_one(self, model, submit, query, **params):
        with patch.object(video, "_req", side_effect=[submit, query]) as req, \
                patch.object(lingke, "_download_with_retry", return_value=b"foo") as download:
            out = video.generate_video(self.url, "private-test", model, "移镜", **params)
            self.assertEqual(base64.b64decode(out["b64"]), b"foo")
            post, get = req.call_args_list
            self.assertTrue(post.args[0].startswith(self.url + "/wand/"))
            self.assertEqual(post.args[2]["model"], model)
            self.assertEqual(post.args[1], "private-test")
            self.assertEqual(get.kwargs["method"], "GET")
            self.assertEqual(get.args[0], post.args[0].rsplit("/", 1)[0] + "/tasks/test")
            self.assertEqual(download.call_args.args[0], self.out)
            return post.args[0].split("/wand/")[1], post.args[2]

    def test_kling_selects_correct_id_and_video_instead_of_cover(self):
        results = [{"id": "other", "status": "succeeded", "outputs": [{"url": "wrong"}]},
                   {"id": "test", "status": "succeeded",
                    "outputs": [{"type": "image", "url": "wrong"}, {"type": "video", "url": self.out}]}]
        route, data = self.run_one("kling-video-v3", {"code": 0, "data": {"id": "test"}}, {"data": results},
                                   image_b64="AA==", seconds=10, generate_audio=True)
        self.assertEqual(route, "kling/image-to-video")
        self.assertNotIn("aspect_ratio", data["settings"])
        self.assertEqual(data["settings"]["audio"], "native")
        self.assertEqual(data["contents"][1]["type"], "first_frame")
        route, data = self.run_one("kling-video-motion-control-v3.0", {"data": {"id": "test"}}, {"data": results},
                                   image_b64="AA==", reference_video_urls=["https://example.org/input.mp4"])
        self.assertEqual(route, "kling/motion-control")
        self.assertEqual(data["settings"]["character_orientation"], "video")
        self.assertEqual(data["contents"][-1]["type"], "video")

    def test_vendors_keep_different_envelopes(self):
        with_tid = {"task_id": "test"}
        content = {"status": "Success", "content": {"url": self.out}}
        route, data = self.run_one("minimax-video-h3-max", with_tid, {"task": content}, seconds=2)
        self.assertEqual(route, "minimax-video-v2/generation")
        self.assertEqual(data["duration"], 5)
        self.assertEqual(data["content"][0]["type"], "text")
        route, data = self.run_one("minimax-video-v2.3-fast", with_tid, content, image_b64="AA==")
        self.assertEqual(route, "minimax-video/generation")
        self.assertEqual(data["duration"], 6)
        self.assertIn("first_frame_image", data)
        route, data = self.run_one("vidu-video-q3", with_tid, {"state": "success", "creations": [{"url": self.out}]},
                                   reference_images=[{"b64": "AA==", "mime": "image/png"}])
        self.assertEqual(route, "vidu/reference-to-video")
        self.assertEqual(data["images"], ["data:image/png;base64,AA=="])
        route, data = self.run_one("pixverse-video-v5.6", {"Resp": {"video_id": "test"}},
                                   {"Resp": {"status": 1, "url": self.out}}, seconds=8)
        self.assertEqual(route, "pixverse/text-to-video")
        self.assertEqual(data["quality"], "720p")
        route, data = self.run_one("hy-video-v1.5", with_tid, {"status": "succeeded", "videos": [{"url": self.out}]})
        self.assertEqual(route, "hunyuan-video/generation")
        route, data = self.run_one("wand-vega-video-1.0-lite", {"id": "test"},
                                   {"status": "succeeded", "content": {"video_url": self.out}})
        self.assertEqual(route, "vega-videos/tasks")

    def test_dry_run_and_live_both_refuse_missing_asset_before_submit(self):
        with patch.object(video, "_req") as req:
            for m in ("minimax-video-v2.3-fast", "vidu-video-q4-preview", "vidu-video-q3",
                      "vidu-video-q2-turbo", "kling-video-motion-control-v2.6", "yt-video-humanactor"):
                errors, _ = video.input_issues(self.url, m)
                self.assertTrue(errors)
                with self.assertRaises(tokenhub_video.VideoRequestError) as ctx:
                    video.generate_video(self.url, "key", m, "演示")
                self.assertEqual(str(ctx.exception), errors[0])
            req.assert_not_called()
        self.assertFalse(tokenhub_video.service("https://zzq.si.other.com/v1", "vidu-video-q3"))
        self.assertFalse(tokenhub_video.service("https://example.org/zzq.si", "hy-video-v1.5"))

    def test_timeout_or_mismatched_result_never_resubmits(self):
        for replies in ([TimeoutError()], [{"task_id": "test"}, {"state": "success", "task_id": "other", "creations": [{"url": self.out}]}],
                        [{"task_id": "test"}, {"state": "failed"}], [{"task_id": "test"}, {"state": "success"}]):
            with patch.object(video, "_req", side_effect=replies) as req, patch.object(lingke, "_download_with_retry") as get:
                with self.assertRaises(tokenhub_video.VideoRequestError):
                    video.generate_video(self.url, "key", "vidu-video-q2", "演示")
                get.assert_not_called()
                self.assertEqual(sum(c.kwargs.get("method", "POST") == "POST" for c in req.call_args_list), 1)


class GatewayAudio(unittest.TestCase):
    url = "https://zzq.si/v1"

    def test_voice_and_music_keep_gateway_model_names(self):
        for mod, fn, model, endpoint in (
            (tts, tts.generate_speech, "minimax-speech-2.8-hd", "/wand/minimax-tts/sync_tts"),
            (music, music.generate_music, "minimax-music-v3.0", "/wand/minimax-music/generation"),
        ):
            with self.subTest(model=model), patch.object(mod, "_post_json", return_value={"data": {"audio": "494433"}}) as send:
                result = fn(self.url + "/", "key", model, "你好")
                self.assertEqual(base64.b64decode(result["b64"]), b"ID3")
                self.assertEqual(send.call_count, 1)
                url, key, body, *_ = send.call_args.args
                self.assertEqual((url, key, body["model"]), (self.url + endpoint, "key", model))
                self.assertNotIn("GroupId", url)
                with self.assertRaises(RuntimeError):
                    fn("https://zzq.si.example.org/v1", "key", model, "你好")
                self.assertEqual(send.call_count, 1)

    def test_asr_payload_and_no_blank_success(self):
        with patch.object(tokenhub, "build_opener") as op:
            op.return_value.open.return_value = Response({"output": {"text": " 收到 "}})
            self.assertEqual(tokenhub.recognize(self.url, "key", "wand-asr-v1", "data:audio/wav;base64,QUJD"), "收到")
            req = op.return_value.open.call_args.args[0]
            self.assertEqual(req.full_url, self.url + "/wand/asrproxy/sync_transcribe")
            self.assertEqual(json.loads(req.data), {"model": "wand-asr-v1", "data": "QUJD", "voice_encode_format": "wav"})
            for missing in ({}, {"output": {"text": "   "}}):
                op.return_value.open.return_value = Response(missing)
                with self.assertRaisesRegex(RuntimeError, "文字"):
                    tokenhub.recognize(self.url, "key", "wand-asr-v1", "QUJD")
            with self.assertRaises(ValueError):
                tokenhub.recognize(self.url, "key", "wand-asr-v1", "")
            self.assertEqual(op.return_value.open.call_count, 3)

    def test_mureka_single_track_lyrics_and_failed_job(self):
        with patch.object(music, "_post_json") as send, patch.object(lingke, "_download_with_retry", return_value=b"music") as get:
            send.return_value = {"status": "succeeded", "choices": [{"url": "https://example.org/a.mp3"}]}
            for lyrics, part in (("", "instrumental-generation"), ("你好", "generation")):
                result = music.generate_music(self.url, "key", "mureka-music-v9", "钢琴", lyrics)
                self.assertEqual(base64.b64decode(result["b64"]), b"music")
                url, _, body, *_ = send.call_args.args
                self.assertEqual(url, self.url + "/wand/mureka-music/" + part)
                self.assertEqual(body.get("lyrics", ""), lyrics)
                self.assertEqual(body["n"], 1)
            send.return_value = {"status": "failed", "choices": [{}]}
            with self.assertRaisesRegex(RuntimeError, "Mureka"):
                music.generate_music(self.url, "key", "mureka-music-v9", "钢琴")
            self.assertEqual(send.call_count, 3)
            self.assertEqual(get.call_count, 2)
