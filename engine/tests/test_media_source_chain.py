# -*- coding: utf-8 -*-
"""音视频源文件镜像、FFprobe/FFmpeg 工具与真实 6 秒到 5 秒链路门禁。"""
import base64
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import convmirror, mediatools, music, procutil, screencut, tools, video, videoqa


class TestTrimPublish(unittest.TestCase):
    def test_existing_target_survives_publish_race(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder, "src.tmp")
            dst = Path(folder, "existing.mp4")
            tmp.write_bytes(b"new")
            dst.write_bytes(b"old")
            with self.assertRaises(FileExistsError):
                mediatools._publish_trim(tmp, dst)
            self.assertEqual(dst.read_bytes(), b"old")
            self.assertEqual(tmp.read_bytes(), b"new")

    def test_disk_without_hard_links_still_publishes_and_never_overwrites(self):
        """exFAT 的 U 盘、部分网络盘不支持硬链接：剪好的片子不能因此白做。"""
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.object(mediatools.os, "link", side_effect=OSError(45, "Operation not supported")) as link:
            tmp, dst = Path(folder, "src.tmp"), Path(folder, "out.mp4")
            tmp.write_bytes(b"new")
            mediatools._publish_trim(tmp, dst)
            self.assertEqual(dst.read_bytes(), b"new")
            if os.name == "nt":
                # Windows 用同目录改名发布，成功后临时名已消失。为接下来的竞态重新准备源文件。
                link.assert_not_called()
                self.assertFalse(tmp.exists())
                tmp.write_bytes(b"new")
            dst.write_bytes(b"old")
            with self.assertRaises(FileExistsError):
                mediatools._publish_trim(tmp, dst)
            self.assertEqual(dst.read_bytes(), b"old")
            self.assertEqual(tmp.read_bytes(), b"new")
            dst.unlink()
            if os.name == "nt":
                # 真实占用源文件，改名失败时不应留下成品或破坏源文件。
                with tmp.open("rb"):
                    with self.assertRaises(PermissionError):
                        mediatools._publish_trim(tmp, dst)
                self.assertFalse(dst.exists())
                self.assertEqual(tmp.read_bytes(), b"new")
                publish = mock.patch.object(mediatools.os, "rename", side_effect=OSError(28, "No space left on device"))
            else:
                link.assert_called()
                publish = mock.patch.object(mediatools.shutil, "copyfileobj", side_effect=OSError(28, "No space left on device"))
            with publish:
                with self.assertRaises(OSError) as error:
                    mediatools._publish_trim(tmp, dst)
            self.assertEqual(error.exception.errno, 28)
            self.assertFalse(dst.exists(), "盘满时不能留下半个文件")
            self.assertEqual(tmp.read_bytes(), b"new")
            if os.name == "nt":
                link.assert_not_called()


def _b64(data):
    return base64.b64encode(data).decode("ascii")


def _fake_probe(duration=6.0):
    return {
        "format": {
            "format_name": "mov,mp4,m4a,3gp,3g2,mj2", "duration_s": duration,
            "size_bytes": 1000, "bit_rate_bps": 10000,
        },
        "video": {
            "codec": "h264", "duration_s": duration, "width": 160, "height": 90,
            "fps": 10.0, "fps_raw": "10/1", "frame_count": int(duration * 10),
        },
        "audio": {"codec": "aac", "duration_s": duration, "sample_rate": 48000, "channels": 1},
    }


def _make_video(path, seconds=6.0):
    cmd = [
        screencut._ffmpeg_bin(), "-y", "-hide_banner", "-nostats",
        "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10:duration=%s" % seconds,
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=%s" % seconds,
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-movflags", "+faststart", "-t", str(seconds), path,
    ]
    proc = procutil.run(cmd, capture_output=True, timeout=120)
    if proc.returncode != 0:
        raise AssertionError(procutil.decode_output(proc.stderr)[-2000:])


def _make_mp3(path, seconds=2.0):
    cmd = [
        screencut._ffmpeg_bin(), "-y", "-hide_banner", "-nostats",
        "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=44100:duration=%s" % seconds,
        "-c:a", "libmp3lame", "-q:a", "9", path,
    ]
    proc = procutil.run(cmd, capture_output=True, timeout=120)
    if proc.returncode != 0:
        raise AssertionError(procutil.decode_output(proc.stderr)[-2000:])


class _Workspace(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="owl-media-chain-"))
        self.root = self.tmp / "workspace"
        self.root.mkdir()
        self.outside = self.tmp / "outside"
        self.outside.mkdir()
        self.old_env = {key: os.environ.get(key) for key in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = str(self.root)
        os.environ["OWLAGENT_APP_DATA"] = str(self.tmp / "appdata")
        self.old_read = tools._ALLOW_FS_READ
        tools._ALLOW_FS_READ = True
        tools._FILE_STATE.clear()

    def tearDown(self):
        tools._ALLOW_FS_READ = self.old_read
        tools._FILE_STATE.clear()
        for key, value in self.old_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        shutil.rmtree(self.tmp, ignore_errors=True)


class TestMediaMirror(_Workspace):
    def test_video_event_mirror_paths_listing_and_file_state(self):
        raw = b"video-source-bytes"
        event = {"name": "搬运机器人", "mime": "video/mp4", "b64": _b64(raw)}
        side = {"video": event}
        note = convmirror._mirror_output_docs_to_workspace(side)
        path = self.root / "搬运机器人.mp4"
        self.assertEqual(path.read_bytes(), raw)
        self.assertEqual(event["saved_path"], str(path))
        self.assertEqual(event["src_path"], str(path))
        self.assertEqual(event["ext"], "mp4")
        self.assertIn(str(path), note)
        self.assertIn("搬运机器人.mp4", [x["name"] for x in convmirror.list_conversation_files()])
        self.assertEqual(tools._find_stashed_upload_on_disk("搬运机器人"), str(path))
        stat = path.stat()
        self.assertEqual(tools._FILE_STATE[str(path)], (stat.st_mtime_ns, stat.st_size))
        self.assertEqual(base64.b64decode(event["b64"]), raw, "原下载字节不能被镜像改写")

    def test_video_in_generic_file_event_is_also_mirrored(self):
        event = {"name": "通用视频卡", "mime": "video/mp4", "ext": "mp4", "b64": _b64(b"video-file")}
        convmirror._mirror_output_docs_to_workspace({"file": event})
        path = self.root / "通用视频卡.mp4"
        self.assertEqual(path.read_bytes(), b"video-file")
        self.assertEqual((event["saved_path"], event["src_path"]), (str(path), str(path)))
        self.assertIn("通用视频卡.mp4", [x["name"] for x in convmirror.list_conversation_files()])

    def test_audio_mirror_receipt_and_image_exclusion(self):
        audio = {"name": "品牌主题曲", "mime": "audio/mpeg", "ext": "mp3", "b64": _b64(b"ID3-audio")}
        image = {"name": "海报", "mime": "image/png", "ext": "png", "b64": _b64(b"png")}
        side = {"files": [audio, image]}
        receipt = convmirror.deliver_save_to(side)
        path = self.root / "品牌主题曲.mp3"
        self.assertTrue(path.is_file())
        self.assertIn(str(path), receipt)
        self.assertFalse((self.root / "海报.png").exists())
        names = [x["name"] for x in convmirror.list_conversation_files()]
        self.assertIn("品牌主题曲.mp3", names)
        self.assertNotIn("海报.png", names)

    def test_existing_workspace_subfolder_is_used_without_root_copy(self):
        sub = self.root / "素材"
        sub.mkdir()
        path = sub / "成片.mp4"
        raw = b"same-video"
        path.write_bytes(raw)
        event = {"name": "成片", "ext": "mp4", "b64": _b64(raw), "src_path": str(path)}
        convmirror._mirror_output_docs_to_workspace({"video": event})
        self.assertFalse((self.root / "成片.mp4").exists())
        self.assertEqual(event["saved_path"], str(path))
        self.assertEqual(convmirror.saved_in_workspace("成片"), path)
        self.assertIn("素材/成片.mp4", [x["name"] for x in convmirror.list_conversation_files()])

    def test_same_name_media_overwrites_and_refreshes_state(self):
        path = self.root / "主题曲.mp3"
        for raw in (b"first", b"second-version"):
            convmirror._mirror_output_docs_to_workspace({
                "file": {"name": "主题曲", "ext": "mp3", "b64": _b64(raw)},
            })
        self.assertEqual(path.read_bytes(), b"second-version")
        self.assertEqual(len(list(self.root.glob("主题曲*.mp3"))), 1)
        stat = path.stat()
        self.assertEqual(tools._FILE_STATE[str(path)], (stat.st_mtime_ns, stat.st_size))

    def test_no_workspace_does_not_create_fallback_or_break_download(self):
        os.environ.pop("OWLAGENT_FS_ROOT", None)
        event = {"name": "片子", "mime": "video/mp4", "b64": _b64(b"download")}
        note = convmirror._mirror_output_docs_to_workspace({"video": event})
        self.assertIn("下载仍可用", note)
        self.assertEqual(base64.b64decode(event["b64"]), b"download")
        self.assertNotIn("saved_path", event)
        self.assertFalse((self.tmp / "appdata" / "workspace").exists())

    def test_traversal_name_and_outside_source_cannot_escape(self):
        outside = self.outside / "outside.mp4"
        outside.write_bytes(b"outside-must-not-change")
        event = {
            "name": "../../逃亡", "ext": "mp4", "b64": _b64(b"delivered"),
            "src_path": str(outside),
        }
        convmirror._mirror_output_docs_to_workspace({"video": event})
        self.assertEqual((self.root / "逃亡.mp4").read_bytes(), b"delivered")
        self.assertEqual(outside.read_bytes(), b"outside-must-not-change")
        self.assertFalse((self.tmp / "逃亡.mp4").exists())

    def test_mirror_failure_is_honest_and_does_not_leak_configuration(self):
        secret = "sk-test-not-for-receipt"
        event = {"name": "片子", "ext": "mp4", "b64": _b64(b"download"), "apiKey": secret}
        side = {"video": event}
        with mock.patch.object(convmirror, "_write_media_bytes", side_effect=OSError("disk detail")):
            receipt = convmirror.deliver_save_to(side)
        self.assertIn("仅源文件镜像失败", receipt)
        self.assertIn("下载仍可用", receipt)
        self.assertNotIn(secret, receipt)
        self.assertNotIn("disk detail", receipt)
        self.assertEqual(base64.b64decode(event["b64"]), b"download")

    def test_tampered_saved_index_cannot_read_outside_workspace(self):
        outside = self.outside / "outside.mp4"
        outside.write_bytes(b"outside")
        record = self.root / "_系统记录" / "存放位置.json"
        record.parent.mkdir()
        record.write_text(json.dumps({"坏.mp4": "../outside/outside.mp4"}), encoding="utf-8")
        self.assertEqual(convmirror.saved_entries(), [])
        self.assertIsNone(convmirror.saved_in_workspace("坏.mp4"))


class TestMediaToolValidation(_Workspace):
    def test_read_permission_traversal_unknown_empty_and_extension(self):
        source = self.root / "source.mp4"
        source.write_bytes(b"not-empty")
        tools._ALLOW_FS_READ = False
        self.assertIn("权限", mediatools.tool_probe_media({"source_path": "source.mp4"}))
        tools._ALLOW_FS_READ = True
        cases = [
            ({"source_path": "../outside/source.mp4"}, "目录穿越"),
            ({"source_path": "missing.mp4"}, "没找到"),
            ({"source_path": "source.txt"}, "扩展名"),
        ]
        (self.root / "source.txt").write_bytes(b"x")
        (self.root / "empty.mp4").write_bytes(b"")
        cases.append(({"source_path": "empty.mp4"}, "空文件"))
        with mock.patch.object(videoqa, "probe_media") as probe:
            for args, expected in cases:
                with self.subTest(expected=expected):
                    self.assertIn(expected, mediatools.tool_probe_media(args))
            probe.assert_not_called()

    def test_trim_rejects_negative_zero_out_of_bounds_and_ambiguous_times(self):
        source = self.root / "source.mp4"
        source.write_bytes(b"fake-but-probe-is-mocked")
        bad_args = [
            {"seconds": -1}, {"seconds": 0}, {"seconds": 6.1}, {"seconds": "nan"},
            {"start": -0.1, "seconds": 1}, {"start": 6, "seconds": 1},
            {"start": 2, "end": 1}, {"start": 0, "end": 6.01},
            {"seconds": 2, "end": 3}, {}, {"start": "bad", "seconds": 1},
            {"seconds": "sk-not-for-receipt"},
        ]
        with mock.patch.object(mediatools, "_media_probe_path", return_value=_fake_probe()), \
                mock.patch.object(procutil, "run") as run:
            for extra in bad_args:
                with self.subTest(extra=extra):
                    result = mediatools.tool_trim_video({"source_path": "source.mp4", **extra})
                    self.assertIsInstance(result, str)
                    self.assertTrue(result)
                    self.assertNotIn("sk-not-for-receipt", result)
            run.assert_not_called()
        self.assertEqual([x.name for x in self.root.iterdir()], ["source.mp4"])

    def test_ffmpeg_failure_and_duration_mismatch_leave_no_delivery(self):
        source = self.root / "source.mp4"
        source.write_bytes(b"fake-but-probe-is-mocked")
        failed = subprocess.CompletedProcess([], 1, stdout=b"", stderr=b"secret stderr")
        with mock.patch.object(mediatools, "_media_probe_path", return_value=_fake_probe()), \
                mock.patch.object(procutil, "run", return_value=failed):
            result = mediatools.tool_trim_video({"source_path": "source.mp4", "seconds": 1})
        self.assertIn("退出码 1", result)
        self.assertNotIn("secret stderr", result)
        self.assertEqual([x.name for x in self.root.iterdir()], ["source.mp4"])

        def fake_run(cmd, **kwargs):
            Path(cmd[-1]).write_bytes(b"temporary")
            return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")

        with mock.patch.object(mediatools, "_media_probe_path", side_effect=[_fake_probe(), _fake_probe(6)]), \
                mock.patch.object(procutil, "run", side_effect=fake_run):
            result = mediatools.tool_trim_video({"source_path": "source.mp4", "seconds": 1})
        self.assertIn("时长", result)
        self.assertIn("未交付", result)
        self.assertEqual([x.name for x in self.root.iterdir()], ["source.mp4"])


@unittest.skipUnless(videoqa.ffmpeg_tools_usable(), "本机 ffmpeg/ffprobe 不可用")
class TestRealMediaSourceChain(_Workspace):
    def test_generated_six_second_video_probe_and_trim_to_five(self):
        original = self.outside / "robot-6s.mp4"
        _make_video(original, 6)
        source_bytes = original.read_bytes()
        source_hash = hashlib.sha256(source_bytes).hexdigest()
        old_cfg = tools._VIDEO_GEN
        secret = "sk-video-config-must-not-leak"
        tools._VIDEO_GEN = {"baseURL": "https://example.invalid/v1", "model": "offline-test", "apiKey": secret}
        try:
            with mock.patch.object(video, "generate_video", return_value={
                "name": "搬运机器人_6秒", "mime": "video/mp4", "b64": _b64(source_bytes),
            }):
                generated_text, side = tools.run_tool("make_video", {"prompt": "搬运机器人", "seconds": 6})
        finally:
            tools._VIDEO_GEN = old_cfg
        event = side["video"]
        source = Path(event["src_path"])
        self.assertTrue(source.is_file())
        self.assertEqual(event["saved_path"], str(source))
        self.assertEqual(hashlib.sha256(source.read_bytes()).hexdigest(), source_hash)
        self.assertIn(str(source), generated_text)
        self.assertNotIn(secret, generated_text)

        probed = mediatools.tool_probe_media({"source_path": "搬运机器人_6秒", "apiKey": secret})
        self.assertIsInstance(probed, dict, probed)
        report = probed["side"]["media_probe"]
        self.assertEqual(report["src_path"], str(source))
        self.assertAlmostEqual(report["duration_s"], 6.0, delta=0.15)
        self.assertEqual(report["video"]["codec"], "h264")
        self.assertEqual((report["video"]["width"], report["video"]["height"]), (160, 90))
        self.assertEqual(report["video"]["fps"], 10.0)
        self.assertEqual(report["audio"]["codec"], "aac")
        self.assertEqual(report["audio"]["sample_rate"], 48000)
        self.assertNotIn(secret, probed["text"])

        trimmed = mediatools.tool_trim_video({"source_path": report["src_path"], "seconds": 5.0})
        self.assertIsInstance(trimmed, dict, trimmed)
        self.assertEqual(set(trimmed["side"]), {"video"}, "一次裁剪只能有一个最终交付事件")
        output_event = trimmed["side"]["video"]
        output = Path(output_event["saved_path"])
        self.assertTrue(output.is_file())
        self.assertNotEqual(output, source)
        self.assertEqual(output_event["src_path"], str(output))
        self.assertEqual(base64.b64decode(output_event["b64"]), output.read_bytes())
        self.assertIn(str(output), trimmed["text"])
        self.assertNotIn(secret, trimmed["text"])
        output_probe = mediatools.tool_probe_media({"source_path": str(output)})["side"]["media_probe"]
        self.assertAlmostEqual(output_probe["duration_s"], 5.0, delta=0.25)
        self.assertIsNotNone(output_probe["audio"])
        self.assertEqual(hashlib.sha256(source.read_bytes()).hexdigest(), source_hash, "6 秒原片必须保留")
        convmirror._mirror_output_docs_to_workspace(trimmed["side"])
        self.assertEqual(len(list(self.root.glob("*.mp4"))), 2, "只能有 6 秒原片与一个 5 秒交付文件，无重复镜像")
        self.assertFalse([x for x in self.root.iterdir() if x.name.startswith(".") and x.is_file()])
        self.assertIn(output.name, [x["name"] for x in convmirror.list_conversation_files()])

        review = self.tmp / "review"
        review.mkdir()
        frame = review / "trimmed-4_5s.png"
        cmd = [
            screencut._ffmpeg_bin(), "-y", "-hide_banner", "-nostats", "-ss", "4.5",
            "-i", str(output), "-frames:v", "1", "-update", "1", str(frame),
        ]
        made = procutil.run(cmd, capture_output=True, timeout=60)
        self.assertEqual(made.returncode, 0, procutil.decode_output(made.stderr)[-1000:])
        from PIL import Image
        with Image.open(frame) as image:
            self.assertEqual(image.size, (160, 90))
            image.verify()

    def test_trim_applies_enabled_format_and_uses_path_for_large_event(self):
        source = self.root / "format.mp4"
        _make_video(str(source), 1)
        tools.set_video_format({
            "enabled": True, "width": 96, "height": 96, "fps": 24,
            "container": "mov", "quality": "draft", "logoEnabled": False,
        })
        try:
            with mock.patch.object(tools, "_CMD_CARD_MAX_BYTES", 1000):
                result = mediatools.tool_trim_video({"source_path": str(source), "seconds": 0.5})
        finally:
            tools.set_video_format(None)
        self.assertIsInstance(result, dict, result)
        event = result["side"]["video"]
        self.assertEqual(event["ext"], "mov")
        self.assertEqual(event["mime"], "video/quicktime")
        self.assertIn("source_path", event)
        self.assertNotIn("b64", event)
        probe = mediatools.tool_probe_media({"source_path": event["source_path"]})["side"]["media_probe"]
        self.assertEqual((probe["video"]["width"], probe["video"]["height"]), (96, 96))
        self.assertEqual(probe["video"]["fps"], 24.0)
        self.assertAlmostEqual(probe["duration_s"], 0.5, delta=0.25)
        self.assertIsNotNone(probe["audio"])

    def test_real_mp3_mirror_and_audio_probe_by_display_name(self):
        original = self.outside / "theme.mp3"
        _make_mp3(original)
        old_cfg = tools._MUSIC_GEN
        secret = "sk-music-config-must-not-leak"
        tools._MUSIC_GEN = {"baseURL": "https://example.invalid/v1", "model": "offline-test", "apiKey": secret}
        try:
            with mock.patch.object(music, "generate_music", return_value={
                "mime": "audio/mpeg", "ext": "mp3", "b64": _b64(original.read_bytes()),
            }):
                receipt, side = tools.run_tool("make_music", {
                    "prompt": "品牌主题曲", "title": "品牌主题曲", "instrumental": True,
                })
        finally:
            tools._MUSIC_GEN = old_cfg
        event = side["file"]
        mirrored = Path(event["src_path"])
        self.assertTrue(mirrored.is_file())
        self.assertEqual(event["saved_path"], str(mirrored))
        self.assertIn(str(mirrored), receipt)
        self.assertNotIn(secret, receipt)
        probed = mediatools.tool_probe_media({"source_path": "品牌主题曲"})
        self.assertIsInstance(probed, dict, probed)
        report = probed["side"]["media_probe"]
        self.assertIsNone(report["video"])
        self.assertEqual(report["audio"]["codec"], "mp3")
        self.assertEqual(report["audio"]["sample_rate"], 44100)
        self.assertAlmostEqual(report["duration_s"], 2.0, delta=0.25)
        source_hash = hashlib.sha256(mirrored.read_bytes()).hexdigest()
        trimmed = mediatools.tool_trim_video({"source_path": str(mirrored), "seconds": 1.0})
        self.assertIsInstance(trimmed, dict, trimmed)
        self.assertEqual(set(trimmed["side"]), {"file"})
        audio_output = Path(trimmed["side"]["file"]["src_path"])
        output_probe = mediatools.tool_probe_media({"source_path": str(audio_output)})["side"]["media_probe"]
        self.assertAlmostEqual(output_probe["duration_s"], 1.0, delta=0.25)
        self.assertIsNone(output_probe["video"])
        self.assertEqual(output_probe["audio"]["codec"], "mp3")
        self.assertEqual(hashlib.sha256(mirrored.read_bytes()).hexdigest(), source_hash)

    def test_real_fake_and_forged_extensions_are_rejected(self):
        fake = self.root / "fake.mp4"
        fake.write_bytes(b"this is not a video")
        result = mediatools.tool_probe_media({"source_path": "fake.mp4"})
        self.assertIsInstance(result, str)
        self.assertIn("无法识别", result)
        audio = self.outside / "audio.mp3"
        _make_mp3(audio, 0.5)
        forged = self.root / "forged.mp4"
        forged.write_bytes(audio.read_bytes())
        result = mediatools.tool_probe_media({"source_path": "forged.mp4"})
        self.assertIsInstance(result, str)
        self.assertTrue("没有视频流" in result or "不符" in result)
        before = set(x.name for x in self.root.iterdir())
        self.assertIsInstance(mediatools.tool_trim_video({"source_path": "fake.mp4", "seconds": 0.2}), str)
        self.assertEqual(set(x.name for x in self.root.iterdir()), before)

    def test_real_fractional_start_end_and_never_overwrite(self):
        source = self.root / "fractional.mp4"
        _make_video(str(source), 2)
        original_hash = hashlib.sha256(source.read_bytes()).hexdigest()
        first = mediatools.tool_trim_video({"source_path": "fractional.mp4", "start": 0.25, "end": 1.0})
        self.assertIsInstance(first, dict, first)
        first_path = Path(first["side"]["video"]["src_path"])
        first_hash = hashlib.sha256(first_path.read_bytes()).hexdigest()
        first_probe = mediatools.tool_probe_media({"source_path": str(first_path)})["side"]["media_probe"]
        self.assertAlmostEqual(first_probe["duration_s"], 0.75, delta=0.25)
        second = mediatools.tool_trim_video({"source_path": "fractional.mp4", "start": 0.25, "end": 1.0})
        self.assertIsInstance(second, dict, second)
        second_path = Path(second["side"]["video"]["src_path"])
        self.assertNotEqual(first_path, second_path)
        self.assertEqual(hashlib.sha256(first_path.read_bytes()).hexdigest(), first_hash)
        self.assertEqual(hashlib.sha256(source.read_bytes()).hexdigest(), original_hash)
        self.assertEqual(len(list(self.root.glob("*.mp4"))), 3)


if __name__ == "__main__":
    unittest.main()
