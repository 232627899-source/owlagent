# -*- coding: utf-8 -*-
"""videoqa：显式视频技术验收的纯函数、子进程替身与真实 ffmpeg 小样本门禁。"""
import contextlib
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import wave
from unittest import mock

from owlagent_engine import procutil, screencut, videoqa


def _completed(cmd, stdout=b"", stderr=b"", returncode=0):
    return subprocess.CompletedProcess(cmd, returncode, stdout=stdout, stderr=stderr)


def _probe_payload(duration=10.0, with_audio=True):
    streams = [{
        "index": 0,
        "codec_type": "video",
        "codec_name": "h264",
        "width": 96,
        "height": 54,
        "avg_frame_rate": "10/1",
        "r_frame_rate": "10/1",
        "nb_frames": "10",
        "nb_read_frames": "10",
        "duration": str(duration),
        "bit_rate": "400000",
    }]
    if with_audio:
        streams.append({
            "index": 1,
            "codec_type": "audio",
            "codec_name": "aac",
            "duration": str(duration),
            "bit_rate": "128000",
            "sample_rate": "48000",
            "channels": 2,
        })
    return json.dumps({
        "format": {"duration": str(duration), "size": "1000000", "bit_rate": "1000000"},
        "streams": streams,
    }).encode("utf-8")


def _write_wav(path, samples, rate=1000):
    with wave.open(path, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(b"\x00\x00" * samples)


class TestProbeAndDecode(unittest.TestCase):
    def test_ffprobe_streams_and_real_frame_count(self):
        with tempfile.TemporaryDirectory() as work:
            src = os.path.join(work, "synthetic.mp4")
            with open(src, "wb") as handle:
                handle.write(b"fake")
            with mock.patch.object(videoqa.procutil, "run", return_value=_completed([], stdout=_probe_payload(1.2))) as run:
                probe = videoqa.probe_media("ffprobe", src)
            self.assertEqual(probe["video"]["width"], 96)
            self.assertEqual(probe["video"]["height"], 54)
            self.assertEqual(probe["video"]["fps"], 10.0)
            self.assertEqual(probe["video"]["frame_count"], 10)
            self.assertEqual(probe["video"]["codec"], "h264")
            self.assertEqual(probe["audio"]["codec"], "aac")
            self.assertEqual(probe["video"]["duration_s"], 1.2)
            self.assertEqual(probe["audio"]["duration_s"], 1.2)
            self.assertEqual(probe["duration_delta_s"], 0.0)
            self.assertIn("-count_frames", run.call_args.args[0])

    def test_ffprobe_exception_is_json_failure(self):
        with tempfile.TemporaryDirectory() as work:
            src = os.path.join(work, "synthetic.mp4")
            with open(src, "wb") as handle:
                handle.write(b"fake")
            with mock.patch.object(videoqa.procutil, "run", side_effect=OSError("ffprobe missing")):
                report = videoqa.run_qa({"srcPath": src})
            self.assertFalse(report["technical_pass"])
            self.assertIn("ffprobe_exception", {x["code"] for x in report["findings"]})
            self.assertIsNone(report["content_pass"])
            self.assertTrue(report["needs_visual_review"])
            json.dumps(report, allow_nan=False)

    def test_decode_subprocess_exception_is_not_silent(self):
        with tempfile.TemporaryDirectory() as work:
            src = os.path.join(work, "synthetic.mp4")
            with open(src, "wb") as handle:
                handle.write(b"fake")

            def fake_run(cmd, **kwargs):
                if "-count_frames" in cmd:
                    return _completed(cmd, stdout=_probe_payload())
                raise subprocess.TimeoutExpired(cmd, 3600)

            with mock.patch.object(videoqa.procutil, "run", side_effect=fake_run):
                report = videoqa.run_qa({"srcPath": src})
            self.assertFalse(report["technical_pass"])
            self.assertFalse(report["checks"]["decode"]["passed"])
            self.assertIn("decode_exception", {x["code"] for x in report["findings"]})
            self.assertEqual(report["checks"]["signals"]["status"], "skipped")


class TestSrt(unittest.TestCase):
    def test_overlap_is_error(self):
        text = """1
00:00:00,000 --> 00:00:02,000
first

2
00:00:01,500 --> 00:00:03,000
second
"""
        result = videoqa.check_srt(text, duration_s=4.0)
        self.assertIn("srt_overlap", {x["code"] for x in result["findings"]})

    def test_out_of_bounds_is_error(self):
        text = """1
00:00:03,000 --> 00:00:04,001
outside
"""
        result = videoqa.check_srt(text, duration_s=4.0)
        self.assertIn("srt_out_of_bounds", {x["code"] for x in result["findings"]})

    def test_reversed_time_is_error(self):
        text = """1
00:00:02,000 --> 00:00:01,000
backwards
"""
        result = videoqa.check_srt(text, duration_s=4.0)
        self.assertIn("srt_time_reversal", {x["code"] for x in result["findings"]})

    def test_touching_boundaries_and_video_end_are_valid_with_chapters(self):
        text = """1
00:00:00,000 --> 00:00:02,000
first

2
00:00:02,000 --> 00:00:04,000
second
"""
        chapters = [
            {"title": "A", "start": 0, "end": 2},
            {"title": "B", "start": 2, "end": 4},
        ]
        result = videoqa.check_srt(text, duration_s=4.0, chapters=chapters)
        self.assertEqual(result["findings"], [])
        self.assertEqual([c["chapter_title"] for c in result["cues"]], ["A", "B"])
        self.assertEqual(result["chapter_assignment"], "midpoint_half_open")

    def test_subtitle_in_chapter_gap_is_unassigned(self):
        text = """1
00:00:02,500 --> 00:00:03,000
gap
"""
        chapters = [{"start": 0, "end": 2}, {"start": 3, "end": 4}]
        result = videoqa.check_srt(text, duration_s=4.0, chapters=chapters)
        self.assertIn("subtitle_chapter_unassigned", {x["code"] for x in result["findings"]})


class TestSceneAudio(unittest.TestCase):
    def test_wav_missing_samples_and_exact_segment(self):
        with tempfile.TemporaryDirectory() as work:
            _write_wav(os.path.join(work, "a.wav"), 900)
            _write_wav(os.path.join(work, "b.wav"), 2000)
            scene = {
                "sampleRate": 1000,
                "scenes": [
                    {"title": "A", "start": 0, "end": 1, "wavPath": "a.wav"},
                    {"title": "B", "start": 1, "end": 3, "wavPath": "b.wav"},
                ],
            }
            scene_path = os.path.join(work, "scenes.json")
            with open(scene_path, "w", encoding="utf-8") as handle:
                json.dump(scene, handle)
            result = videoqa.check_scene_audio(scene_path)
            self.assertEqual(result["total_expected_samples"], 3000)
            self.assertEqual(result["total_actual_samples"], 2900)
            self.assertEqual(result["total_missing_samples"], 100)
            self.assertEqual(result["segments"][0]["difference_samples"], -100)
            self.assertEqual(result["segments"][1]["difference_samples"], 0)
            self.assertAlmostEqual(result["cumulative_drift_s"], -0.1, places=6)
            codes = {x["code"] for x in result["findings"]}
            self.assertIn("wav_samples_short", codes)
            self.assertIn("wav_cumulative_drift", codes)
            self.assertEqual(len([x for x in result["findings"] if x["code"] == "wav_samples_short"]), 1)

    def test_wav_exact_samples_pass(self):
        with tempfile.TemporaryDirectory() as work:
            _write_wav(os.path.join(work, "exact.wav"), 3000)
            scene_path = os.path.join(work, "scenes.json")
            with open(scene_path, "w", encoding="utf-8") as handle:
                json.dump({
                    "sampleRate": 1000,
                    "scenes": [{"start": 0, "end": 3, "wavPath": "exact.wav"}],
                }, handle)
            result = videoqa.check_scene_audio(scene_path)
            self.assertEqual(result["status"], "passed")
            self.assertEqual(result["findings"], [])
            self.assertEqual(result["total_actual_samples"], 3000)
            self.assertEqual(result["cumulative_drift_s"], 0.0)

    def test_each_segment_short_0307333_accumulates(self):
        rows = [{
            "scene_index": i,
            "expected_samples": 1000000,
            "actual_samples": 692667,
            "sample_rate": 1000000,
        } for i in range(3)]
        result = videoqa._audio_check_from_rows(rows, sample_tolerance=0, drift_tolerance_s=0.04)
        self.assertEqual([r["drift_s"] for r in result["segments"]], [-0.307333] * 3)
        self.assertEqual([r["cumulative_drift_s"] for r in result["segments"]], [-0.307333, -0.614666, -0.921999])
        self.assertEqual(result["total_missing_samples"], 921999)
        self.assertEqual(result["cumulative_drift_s"], -0.921999)
        self.assertIn("wav_cumulative_drift", {x["code"] for x in result["findings"]})

    def test_14400000_samples_stay_exact(self):
        result = videoqa._audio_check_from_rows([{
            "scene_index": 0,
            "expected_samples": 14400000,
            "actual_samples": 14400000,
            "sample_rate": 48000,
        }])
        self.assertEqual(result["total_expected_samples"], 14400000)
        self.assertEqual(result["total_actual_samples"], 14400000)
        self.assertEqual(result["total_missing_samples"], 0)
        self.assertEqual(result["cumulative_drift_s"], 0.0)
        self.assertEqual(result["status"], "passed")


class TestAdvisorySignalsAndFrames(unittest.TestCase):
    def test_long_freeze_is_warning_not_failure(self):
        probe = {
            "video": {"duration_s": 30.0},
            "audio": None,
            "format": {"duration_s": 30.0, "bit_rate_bps": 1000000},
        }
        quality = videoqa.analyze_quality(
            probe,
            freeze_stderr="freeze_start: 0.0\nfreeze_end: 30.0\n",
            min_bitrate_bps=200000,
        )
        self.assertEqual([x["code"] for x in quality["findings"]], ["long_freeze"])
        self.assertEqual(quality["findings"][0]["severity"], "warning")
        report = videoqa._base_report("static-courseware")
        report["findings"] = quality["findings"]
        videoqa._finalize(report)
        self.assertTrue(report["technical_pass"], "静态课件的长静止只能提示，不能一律判技术失败")
        self.assertIsNone(report["content_pass"])
        self.assertTrue(report["needs_visual_review"])

    def test_silence_bitrate_and_frame_difference_are_advisory(self):
        probe = {
            "video": {"duration_s": 12.0},
            "audio": {"duration_s": 12.0},
            "format": {"duration_s": 12.0, "bit_rate_bps": 50000},
        }
        diff = "frame:0 pts:1 pts_time:0.1\nlavfi.signalstats.YAVG=90.0\n"
        quality = videoqa.analyze_quality(
            probe,
            silence_stderr="silence_start: 1.0\nsilence_end: 10.0\n",
            frame_diff_stderr=diff,
            min_bitrate_bps=200000,
            frame_diff_threshold=35.0,
        )
        findings = {x["code"]: x for x in quality["findings"]}
        self.assertEqual(set(findings), {"long_silence", "low_bitrate", "adjacent_frame_anomalies"})
        self.assertTrue(all(x["severity"] == "warning" for x in findings.values()))
        self.assertEqual(quality["adjacent_frame_diff"]["anomaly_count"], 1)

    def test_ten_frame_overview_uses_four_dynamic_rows(self):
        geometry = videoqa.overview_geometry(10)
        self.assertEqual(geometry["rows"], 4)
        self.assertEqual(geometry["columns"], 3)
        self.assertEqual(geometry["height"], 4 * 180 + 2 * 8 + 3 * 8)
        self.assertEqual(geometry["height"], 760)

    def test_frame_plan_has_midpoints_boundaries_and_safe_end(self):
        chapters = [{"index": 0, "title": "A", "start": 0.0, "end": 2.0}]
        cues = [{"index": 1, "start_s": 0.0, "end_s": 2.0}]
        plan = videoqa.plan_frames(chapters, cues, 2.0, fps=10.0)
        labels = {label for item in plan for label in item["labels"]}
        self.assertIn("chapter:1:middle", labels)
        self.assertIn("subtitle:1:middle", labels)
        self.assertIn("chapter:1:end", labels)
        self.assertIn("subtitle:1:end", labels)
        self.assertTrue(all(item["t"] < 2.0 for item in plan))
        self.assertEqual(len(plan), 3, "相同章节/字幕时间点应按毫秒去重")

    def test_default_invocation_writes_no_files(self):
        with tempfile.TemporaryDirectory() as work:
            src = os.path.join(work, "synthetic.mp4")
            with open(src, "wb") as handle:
                handle.write(b"fake")
            before = set(os.listdir(work))

            def fake_run(cmd, **kwargs):
                if "-count_frames" in cmd:
                    return _completed(cmd, stdout=_probe_payload(with_audio=False))
                if "-xerror" in cmd:
                    return _completed(cmd)
                if any("freezedetect" in str(x) for x in cmd):
                    return _completed(cmd, stderr=b"")
                if any("tblend" in str(x) for x in cmd):
                    return _completed(cmd, stderr=b"")
                raise AssertionError("unexpected command: %r" % (cmd,))

            with mock.patch.object(videoqa.procutil, "run", side_effect=fake_run), \
                    mock.patch.object(videoqa.screencut, "render_frame", side_effect=AssertionError("must not extract")):
                report = videoqa.run_qa({"srcPath": src})
            self.assertTrue(report["technical_pass"], report["findings"])
            self.assertEqual(set(os.listdir(work)), before, "未给 framesOut 时一个文件也不能新增")

    def test_report_path_writes_only_explicit_json(self):
        with tempfile.TemporaryDirectory() as work:
            path = os.path.join(work, "qa.json")
            base = videoqa._finalize(videoqa._base_report("synthetic"))
            with mock.patch.object(videoqa, "_run_qa", return_value=base):
                report = videoqa.run_qa({"srcPath": "unused", "reportPath": path})
            self.assertTrue(report["technical_pass"])
            self.assertEqual(os.listdir(work), ["qa.json"])
            with open(path, "r", encoding="utf-8") as handle:
                written = json.load(handle)
            self.assertEqual(written, report)
            self.assertEqual(written["checks"]["report"]["status"], "passed")

    def test_report_path_write_failure_is_not_silent(self):
        with tempfile.TemporaryDirectory() as work:
            base = videoqa._finalize(videoqa._base_report("synthetic"))
            with mock.patch.object(videoqa, "_run_qa", return_value=base):
                report = videoqa.run_qa({"srcPath": "unused", "reportPath": work})
            self.assertFalse(report["technical_pass"])
            self.assertEqual(report["checks"]["report"]["status"], "failed")
            self.assertIn("report_write_failed", {x["code"] for x in report["findings"]})

    def test_main_stdout_is_one_json_object(self):
        expected = videoqa._finalize(videoqa._base_report("synthetic"))
        stdin = io.StringIO('{"srcPath":"synthetic"}')
        stdout = io.StringIO()
        with mock.patch.object(videoqa, "run_qa", return_value=expected), \
                mock.patch.object(sys, "stdin", stdin), contextlib.redirect_stdout(stdout):
            videoqa.main()
        lines = stdout.getvalue().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertEqual(json.loads(lines[0]), expected)


@unittest.skipUnless(videoqa.ffmpeg_tools_usable(), "本机 ffmpeg/ffprobe 不可用，跳过真实合成视频端到端")
class TestRealFfmpeg(unittest.TestCase):
    def _report_fixture(self, work):
        src = os.path.join(work, "synthetic.mp4")
        made = procutil.run([
            screencut._ffmpeg_bin(), "-y", "-hide_banner", "-nostats",
            "-f", "lavfi", "-i", "testsrc2=size=96x54:rate=10:duration=0.4",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", src,
        ], capture_output=True, timeout=90)
        self.assertEqual(made.returncode, 0, procutil.decode_output(made.stderr)[-2000:])
        srt = os.path.join(work, "synthetic.srt")
        with open(srt, "w", encoding="utf-8") as handle:
            handle.write("1\n00:00:00,000 --> 00:00:00,400\nsynthetic\n")
        wav = os.path.join(work, "segment.wav")
        _write_wav(wav, 400)
        scene = os.path.join(work, "scenes.json")
        with open(scene, "w", encoding="utf-8") as handle:
            json.dump({
                "sampleRate": 1000,
                "scenes": [{"title": "A", "start": 0, "end": 0.4, "wavPath": "segment.wav"}],
            }, handle)
        request = {
            "srcPath": src,
            "srtPath": srt,
            "scenePath": scene,
            "wavPaths": ["segment.wav"],
            "minFreezeS": 60,
            "minSilenceS": 60,
            "minBitrateBps": 0,
            "frameDiffThreshold": 255,
        }
        return request, {"srcPath": src, "srtPath": srt, "scenePath": scene, "wavPath": wav}

    def _input_hashes(self, inputs):
        hashes = {}
        for label, path in inputs.items():
            with open(path, "rb") as handle:
                hashes[label] = hashlib.sha256(handle.read()).hexdigest()
        return hashes

    def _assert_no_report_temp(self, work):
        self.assertEqual([name for name in os.listdir(work) if name.startswith(".studio-qa-")], [])

    def test_report_collision_preserves_every_real_input(self):
        with tempfile.TemporaryDirectory() as work:
            request, inputs = self._report_fixture(work)
            os.mkdir(os.path.join(work, "alias"))
            for label, input_path in inputs.items():
                with self.subTest(input=label):
                    report_path = os.path.join(work, "alias", "..", os.path.basename(input_path))
                    before = self._input_hashes(inputs)
                    report = videoqa.run_qa(dict(request, reportPath=report_path))
                    self.assertFalse(report["technical_pass"])
                    self.assertEqual(report["checks"]["report"]["status"], "failed")
                    self.assertIn("report_input_collision", {x["code"] for x in report["findings"]})
                    self.assertEqual(self._input_hashes(inputs), before)
                    self._assert_no_report_temp(work)
                    json.dumps(report, ensure_ascii=False, allow_nan=False)

    def test_real_report_uses_same_directory_atomic_replace(self):
        with tempfile.TemporaryDirectory() as work:
            request, inputs = self._report_fixture(work)
            before = self._input_hashes(inputs)
            report_path = os.path.join(work, "qa.json")
            with open(report_path, "w", encoding="utf-8") as handle:
                handle.write("old report")
            replacements = []
            real_replace = os.replace

            def recording_replace(src, dst):
                replacements.append((src, dst))
                real_replace(src, dst)

            with mock.patch.object(videoqa.os, "replace", side_effect=recording_replace):
                report = videoqa.run_qa(dict(request, reportPath=report_path))
            self.assertTrue(report["technical_pass"], report["findings"])
            self.assertEqual(report["checks"]["report"]["status"], "passed")
            self.assertEqual(len(replacements), 1)
            temp_path, destination = replacements[0]
            self.assertEqual(os.path.dirname(temp_path), work)
            self.assertEqual(destination, report_path)
            self.assertTrue(os.path.basename(temp_path).startswith(".studio-qa-"))
            with open(report_path, "r", encoding="utf-8") as handle:
                self.assertEqual(json.load(handle), report)
            self.assertEqual(self._input_hashes(inputs), before)
            self._assert_no_report_temp(work)

    def test_replace_failure_preserves_inputs_and_previous_report(self):
        with tempfile.TemporaryDirectory() as work:
            request, inputs = self._report_fixture(work)
            before = self._input_hashes(inputs)
            report_path = os.path.join(work, "qa.json")
            previous = b'{"old":true}\n'
            with open(report_path, "wb") as handle:
                handle.write(previous)
            with mock.patch.object(videoqa.os, "replace", side_effect=OSError("injected replace failure")):
                report = videoqa.run_qa(dict(request, reportPath=report_path))
            self.assertFalse(report["technical_pass"])
            self.assertEqual(report["checks"]["report"]["status"], "failed")
            self.assertIn("report_write_failed", {x["code"] for x in report["findings"]})
            with open(report_path, "rb") as handle:
                self.assertEqual(handle.read(), previous)
            self.assertEqual(self._input_hashes(inputs), before)
            self._assert_no_report_temp(work)

    def test_synthetic_video_probe_decode_and_explicit_frames(self):
        ff = screencut._ffmpeg_bin()
        with tempfile.TemporaryDirectory() as work:
            src = os.path.join(work, "synthetic.mp4")
            cmd = [
                ff, "-y", "-hide_banner", "-nostats",
                "-f", "lavfi", "-i", "testsrc2=size=96x54:rate=10:duration=1.2",
                "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.2",
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-movflags", "+faststart", "-shortest", src,
            ]
            made = procutil.run(cmd, capture_output=True, timeout=90)
            self.assertEqual(made.returncode, 0, procutil.decode_output(made.stderr)[-2000:])
            srt_path = os.path.join(work, "synthetic.srt")
            with open(srt_path, "w", encoding="utf-8") as handle:
                handle.write("""1
00:00:00,000 --> 00:00:00,600
synthetic A

2
00:00:00,600 --> 00:00:01,200
synthetic B
""")
            frames_out = os.path.join(work, "frames")
            report = videoqa.run_qa({
                "srcPath": src,
                "srtPath": srt_path,
                "chapters": [
                    {"title": "A", "start": 0, "end": 0.6},
                    {"title": "B", "start": 0.6, "end": 1.2},
                ],
                "framesOut": frames_out,
                "minFreezeS": 60,
                "minSilenceS": 60,
                "minBitrateBps": 0,
                "frameDiffThreshold": 255,
            })
            self.assertTrue(report["technical_pass"], report["findings"])
            probe = report["checks"]["probe"]
            self.assertEqual((probe["video"]["width"], probe["video"]["height"]), (96, 54))
            self.assertEqual(probe["video"]["fps"], 10.0)
            self.assertEqual(probe["video"]["frame_count"], 12)
            self.assertEqual(probe["video"]["codec"], "h264")
            self.assertEqual(probe["audio"]["codec"], "aac")
            self.assertGreater(probe["video"]["duration_s"], 1.0)
            self.assertGreater(probe["audio"]["duration_s"], 1.0)
            self.assertTrue(report["checks"]["decode"]["passed"])
            frames = report["checks"]["frames"]
            self.assertEqual(frames["status"], "passed")
            self.assertEqual(len(frames["frames"]), 6)
            self.assertTrue(all(os.path.isfile(x["file"]) for x in frames["frames"]))
            overview = frames["overview"]
            self.assertEqual(overview["rows"], 2)
            self.assertEqual((overview["actual_width"], overview["actual_height"]), (overview["width"], overview["height"]))
            self.assertTrue(os.path.isfile(overview["file"]))
            self.assertIsNone(report["content_pass"])
            self.assertTrue(report["needs_visual_review"])
            json.dumps(report, ensure_ascii=False, allow_nan=False)


if __name__ == "__main__":
    unittest.main()
