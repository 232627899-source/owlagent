"""镜头时间线的单元测试。末项用真 FFmpeg 校验信号变化的时刻。"""
import re
import tempfile
import unittest
from pathlib import Path

import numpy as np

from owlagent_engine import procutil, screencut, video_layout as layout, video_titles as titles


class Sequence(unittest.TestCase):
    @staticmethod
    def plan(panels, fps=24, cues=None, path=Path("input.mp4"), duration=6):
        cfg = dict(mode="sequence", width=480, height=270, fps=fps,
                   panels=panels, cues=cues or [])
        return layout.sequence(cfg, {"width": 480, "height": 270},
                               lambda _: (path, duration, True))

    def test_source_speed_and_overlaps_on_one_frame_clock(self):
        shots = [dict(start=1, duration=2, speed=.5), dict(duration=4, speed=2,
                 transition="smoothleft", transition_seconds=.25), dict(duration=2, volume=0)]
        _, plan, frames, _ = self.plan(shots)
        self.assertEqual([(s["at"], s["count"]) for s in plan], [(0, 96), (90, 48), (138, 48)])
        self.assertEqual(frames, 186)
        self.assertFalse(plan[-1]["audio"])
        self.assertNotIn("atempo", layout._shot_sound(plan[-1], 2))
        self.assertEqual(self.plan([{}]*12, fps=25)[2], 1800)
        with self.assertRaisesRegex(ValueError, "12"):
            self.plan([{}]*13)

    def test_fractional_beats_do_not_drift_after_many_cuts(self):
        for fps in (24, 25, 30, 50, 60):
            for beat in (0.6, 60/92, 60/137):
                seconds = 12*beat
                cues = [dict(start=seconds-1, end=seconds, text="结束")]
                _, shots, frames, timed = self.plan([dict(duration=beat)]*12, fps, cues)
                self.assertLessEqual(abs(frames - seconds*fps), .500001)
                for i, shot in enumerate(shots):
                    self.assertLessEqual(abs(shot["at"] - i*beat*fps), .500001)
                self.assertLessEqual(timed[-1]["end"], round(frames*1000/fps))
                self.assertEqual(cues[0]["end"], seconds)
        with self.assertRaisesRegex(ValueError, "字幕"):
            self.plan([dict(duration=3.6)], cues=[dict(start=2, end=3.61, text="超时")])

    def test_cumulative_timing_includes_overlap_and_speed(self):
        clips = [dict(duration=1.2, speed=2)]
        clips.extend(dict(duration=.72, transition="fade", transition_seconds=.12) for _ in range(11))
        _, shots, frames, _ = self.plan(clips)
        self.assertEqual(frames, 173)
        self.assertEqual(sum(s["count"]-s["overlap"] for s in shots),frames)
        for i, shot in enumerate(shots[1:], 1):
            self.assertEqual(shot["at"]+shot["overlap"], shots[i-1]["at"]+shots[i-1]["count"])
            self.assertLessEqual(abs(shot["at"]-(i*.6-.12)*24),.500001)
        _, at_half, _, _ = self.plan([dict(duration=3.5/24)] + [dict(duration=1/24)]*10)
        self.assertTrue(all(s["count"]==1 for s in at_half[1:]))

    def test_real_beat_cuts_match_audio_and_final_frame(self):
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("需要音视频处理组件")
        def run(*args):
            p = procutil.run([ff, "-nostdin", "-v", "error", *args],
                             capture_output=True, timeout=45)
            self.assertEqual(p.returncode, 0, str(p.stderr[-500:]))
            return p.stdout
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "交替画面.mp4"
            run("-f", "lavfi", "-i", "color=c=black:d=2:size=240x136:r=30,"
                "drawbox=y=0:x=0:w=iw:h=ih:c=white:t=fill:enable='gte(t,1)'",
                "-f", "lavfi", "-i", "sine=frequency=550:sample_rate=48000:duration=2",
                "-c:a", "aac", "-c:v", "libx264", str(src))
            out = Path(tmp) / "成片.mp4"
            clips = [dict(start=i%2, duration=.6, volume=i%2) for i in range(12)]
            data = self.plan(clips, path=src, duration=2)
            layout.render_sequence(ff, data, out)
            raw = run("-i", str(out), "-an", "-vf", "scale=8:4,format=gray", "-f", "rawvideo", "-")
            gray = np.frombuffer(raw, dtype="uint8").reshape(-1, 32).mean(axis=1)
            self.assertEqual(len(gray), 173)
            pwm = run("-i", str(out), "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "-")
            sound = np.frombuffer(pwm, dtype="<f4")
            for i in range(12):
                a, b = (round(k*.6*24) for k in (i,i+1))
                self.assertTrue(np.all((gray[a:b]>128)==bool(i%2)))
                self.assertEqual(np.max(np.abs(sound[a*2000+640:b*2000-640]))>.02,bool(i%2))

    def test_invalid_input_names_shot_and_available_time(self):
        for panel in (dict(start=2, duration=4.5), dict(speed=True), dict(duration=float("nan")),
                      dict(speed=.24999), dict(speed=4.001), dict(volume=-1),
                      dict(duration=.01), dict(transition_seconds=.25)):
            with self.subTest(panel), self.assertRaisesRegex(ValueError, "第 2 个镜头"):
                self.plan([{}, panel])
        with self.assertRaisesRegex(ValueError, "只可用 4.000 秒"):
            self.plan([{}, dict(start=2, duration=5)])
        with self.assertRaisesRegex(ValueError, "转场"):
            self.plan([{}, dict(duration=.5, transition="fade"),
                       dict(duration=1, transition="wipeleft")])

    def test_duration_and_pitch_filter_when_rubberband_is_absent(self):
        _, rows, _, _ = self.plan([dict(speed=.25), dict(speed=4, volume=.55)])
        for i, row in enumerate(rows):
            sound = layout._shot_sound(row, i)
            self.assertEqual(sound.count("atempo="), 2)
            self.assertIn("first_pts=0", sound)
            self.assertNotIn("rubberband=", sound)
        self.assertIn("volume=0.55", sound)

    def test_title_clears_final_subtitle_boxes_and_respects_explicit_end(self):
        title = dict(kind="title", text="底盘检查", label="侧向随动", start=0, end=1)
        subtitle = dict(text="观察左右轮独立滚动和转向", style=dict(pos="top"), start=0, end=.4)
        cues = layout._cues({"cues": [title, subtitle]}, 1)
        text, count = titles.document(cues, 768, 768)
        self.assertEqual(count, 2)
        self.assertIn("0:00:00.40", text)
        head = next(line for line in text.splitlines() if "Default,Chapter" in line)
        y = int(re.search(r"\\pos\(\d+,(\d+)\)", head)[1])
        self.assertGreater(y, 384)
        with self.assertRaisesRegex(ValueError, "重叠"):
            titles.document(layout._cues({"cues": [dict(title, anchor="top_left"), subtitle]}, 1), 768, 768)
        moved = dict(title, anchor="top_left", start=.4)
        titles.document(layout._cues({"cues": [moved, subtitle]}, 1), 768, 768)

    def test_title_wrapping_and_escape(self):
        title = dict(kind="title", text="六轮搬运车长距离行驶与底盘转向测试",
                     start=0, end=1, label=r"测试{\pos(3,3)}")
        text, _ = titles.document([titles.prepare(title)], 1080, 1920)
        self.assertEqual(text.count("Dialogue: 4,"), 3)
        self.assertNotIn(title["label"], text)
        for bad in (dict(anchor="nw"), dict(end=.25), dict(text=" "), dict(label="x"*49)):
            with self.assertRaises(ValueError):
                titles.prepare({**title, **bad})

    def test_dragged_plate_safely_fits_portrait(self):
        bounds = []
        cue = dict(start=0, end=3000, text="观察支架与承载轮", look=dict(x=.999, y=.999, scale=3))
        _, count = screencut.subtitle_document([cue], 540, 960, bounds=bounds)
        self.assertEqual(len(bounds), count)
        self.assertTrue(count)
        for a, b, x, y, w, h in bounds:
            self.assertGreater(min(x, y, 540 - x - w, 960 - y - h), 0)
        with self.assertRaisesRegex(ValueError, "型号"):
            screencut.subtitle_document([dict(cue, text="Q"*900)], 540, 960)

    def test_separate_footer_is_stable_and_keeps_long_text_inside_frame(self):
        raw = dict(
            kind="footer",
            label="03  车底视角",
            text="两组脚轮共用同一块安装板，每只轮子可独立滚动。",
            start=0.1,
            end=1.0,
        )
        cues = layout._cues({"cues": [raw, dict(raw, start=1.0, end=1.8, label="", text="从侧面看承载轮")]}, 2.0)
        for w, h in ((1920, 1280), (1080, 1920), (1080, 1080), (960, 540)):
            top = layout._picture_height(cues, h)
            ass = titles.footer_document(cues, w, h, h - top)
            self.assertEqual(top % 2, 0)
            self.assertGreater(ass.count("Default,Footer,"), 2)
            for x, y in re.findall(r"\\pos\((\d+),(\d+)\)", ass):
                self.assertTrue(0 < int(x) < w and top < int(y) < h)
        for bad in ([raw, dict(raw, start=0.88, end=2.0)], [dict(raw, anchor="top_left")]):
            with self.assertRaisesRegex(ValueError, "下方说明"):
                layout._cues({"cues": bad}, 2.0)
        self.assertEqual(layout._picture_height([], 1080), 1080)
        with self.assertRaisesRegex(ValueError, "放不下"):
            titles.footer_document([titles.prepare(dict(raw, text="A" * 90))], 1080, 1920, 300)

    def test_real_footer_preserves_the_subject_during_cuts_and_empty_intervals(self):
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("需要音视频处理组件")

        def run(*a):
            p = procutil.run([ff, "-nostdin", "-v", "error", *a], capture_output=True, timeout=45)
            self.assertEqual(p.returncode, 0, str(p.stderr[-450:]))
            return p.stdout

        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "工位.mp4"
            run(
                "-f",
                "lavfi",
                "-i",
                "color=white:size=384x216:r=24:d=2,drawbox=0:204:iw:12:black:t=fill",
                "-c:v",
                "libx264",
                str(src),
            )
            video = {"width": 384, "height": 216}
            cues = [
                dict(kind="footer", text="托盘搬运车", label="前轮", start=0.3, end=1.6),
                dict(text="行驶示意", style={"pos": "top"}, start=0.4, end=1.5),
            ]
            opts = dict(width=384, height=256, fps=24, cues=cues)
            for mode in ("single", "sequence"):
                dest = Path(d) / f"{mode}.mp4"
                if mode == "sequence":
                    plan = layout.sequence(
                        dict(opts, mode=mode, panels=[dict(duration=1), dict(duration=1)]),
                        video,
                        lambda path: (src, 2, False),
                    )
                    layout.render_sequence(ff, plan, dest)
                else:
                    layout.render(
                        ff, src, {"video": video}, 0, 2, dict(opts, mode=mode), dest, lambda ref: (src, 2)
                    )
                b = run("-i", str(dest), "-vf", "format=gray", "-f", "rawvideo", "-")
                frames = np.frombuffer(b, dtype=np.uint8).reshape((-1, 256, 384))
                self.assertEqual(len(frames), 48)
                self.assertGreater(frames[:, 192:202, :].min(), 230)
                self.assertLess(frames[:, 206:214, :].max(), 30)
                self.assertLess(frames[[0, 47], 220:, :].max(), 45)
                self.assertGreater(frames[24, 220:, :].max(), 160)

    def test_slow_motion_without_rubberband_keeps_onset_on_time(self):
        """不少系统自带的 ffmpeg 没有 rubberband，慢放只能用 atempo：真实录音带底噪，起音不能越慢越滞后。"""
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("需要音视频处理组件")
        noise = np.random.default_rng(1).normal(0, 30, 96000)
        t = np.arange(57600) / 48000
        sounds = (.125*np.sin(2*np.pi*660*t), .6*np.sin(2*np.pi*900*t)*np.exp(-18*t), .125*np.sin(2*np.pi*110*t))
        with tempfile.TemporaryDirectory() as tmp:
            for speed in (.25, .4, .6, .8):
                late = []
                for i, sound in enumerate(sounds):
                    src = Path(tmp) / f"{i}.s16"
                    pcm = noise.copy()
                    pcm[38400:] += sound * 32767
                    src.write_bytes(np.clip(pcm, -32768, 32767).astype("<i2").tobytes())
                    for start in (0., .2, .35):
                        chain = layout._shot_sound(dict(audio=True, speed=speed, volume=1.), 0) + "[out]"
                        done = procutil.run([ff, "-nostdin", "-v", "error", "-f", "s16le", "-ar", "48000", "-ac", "1", "-ss", str(start), "-i", str(src),
                                             "-filter_complex", chain, "-map", "[out]", "-ac", "1", "-f", "f32le", "-"], capture_output=True, timeout=45)
                        self.assertEqual(done.returncode, 0, done.stderr[-500:])
                        heard = np.argmax(np.abs(np.frombuffer(done.stdout, dtype="<f4")) > .03) / 48000
                        late.append(heard - (.8 - start) / speed)
                with self.subTest(speed=speed):
                    self.assertLess(abs(np.mean(late)), .02)
                    self.assertLess(np.max(np.abs(late)), .045)

    def test_real_delayed_audio_stays_with_flash_after_trimming_and_stretching(self):
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("需要音视频处理组件")

        def run(*args):
            p = procutil.run([ff, "-nostdin", "-v", "error", *args],
                             capture_output=True, timeout=45)
            self.assertEqual(p.returncode, 0, str(p.stderr[-500:]))
            return p.stdout

        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "带延时的收音.mp4"
            run("-f", "lavfi", "-i", "color=c=black:d=2:size=480x270:r=30,"
                "drawbox=y=0:x=0:w=iw:h=ih:c=white:t=fill:enable='gte(t,0.8)'",
                "-itsoffset", "0.800", "-f", "lavfi", "-i",
                "sine=frequency=660:sample_rate=48000:duration=1.2",
                "-c:a", "aac", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(src))
            for i, speed in enumerate((1., .25, 2.)):
                with self.subTest(speed=speed):
                    start = .35 if speed == .25 else 0.
                    dest = Path(tmp)/f"{i}.mp4"
                    data = self.plan([dict(start=start, duration=1.5, speed=speed)],
                                     fps=30, path=src, duration=2)
                    layout.render_sequence(ff, data, dest)
                    pcm = run("-i", str(dest), "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "-")
                    sound = np.frombuffer(pcm, dtype="<f4")
                    raw = run("-i", str(dest), "-an", "-vf", "scale=8:4,format=gray", "-f", "rawvideo", "-")
                    gray = np.frombuffer(raw, dtype="uint8").reshape(-1, 32).mean(axis=1)
                    self.assertEqual(len(gray), data[2])
                    flash = np.argmax(gray > 120)/30
                    beep = np.argmax(np.abs(sound) > .02)/48000
                    self.assertAlmostEqual(flash, (.8-start)/speed, delta=1/30)
                    self.assertAlmostEqual(beep, flash, delta=.045)
                    middle = sound[int((beep+.05)*48000):int((beep+.25)*48000)]
                    hz = np.argmax(np.abs(np.fft.rfft(middle)))*48000/len(middle)
                    self.assertAlmostEqual(hz, 660., delta=5.)
