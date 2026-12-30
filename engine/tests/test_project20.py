"""三维成片、混音、出帧校验和长任务的回归测试。"""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from contextlib import nullcontext

from owlagent_engine import project, project_audio as audio, project_edit as edit, project_film as film, screencut, tools
from owlagent_engine.plugins.showcase_animation.frame_store import Frames


class FilmTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.scene = dict(fps=60, size=[1080, 1920], shots=[
            dict(name="A 侧面全景", start=5, end=205), dict(name="B 侧面特写", start=205, end=310)])

    def test_full_rate_and_limits(self):
        d, segments = film.plan("保留原运镜", self.scene)
        self.assertEqual(d["镜头"], ["原机位", "原机位"])
        job, cuts, rate = project.segments(self.scene, segments, "精细", complete=True)
        self.assertEqual(rate, 60)
        self.assertEqual(job["frames"], list(range(5, 310)))
        self.assertEqual(job["size"], [1080, 1920])
        self.assertEqual((cuts[1]["offset"], cuts[0]["last"]), (200, 204))
        short, _, rate = project.segments(self.scene, segments, "精细")
        self.assertEqual(rate, 30)
        self.assertEqual(len(short["frames"]), 142)
        with self.assertRaises(ValueError):
            project.segments(self.scene, [dict(name="超长", start=0, end=21601)], "标准", complete=True)

    def test_named_shot_and_override(self):
        d, shots = film.plan("  镜头：拉远\n  分镜：205至215｜托起车轮｜夹爪抵住胎面｜右移\n分镜：全景｜运行", self.scene)
        self.assertEqual(d["镜头"], ["右移", "拉远"])
        self.assertEqual(d["三维字幕"], ["夹爪抵住胎面", "运行"])
        self.assertEqual((shots[0]["start"], shots[0]["end"]), (205, 216))
        self.assertEqual(self.scene["shots"][1]["end"], 310)
        self.assertEqual(d["字幕样式"], "浮层")

    def test_separate_fields(self):
        d, shots = film.plan("机位：特写｜全景\n动作：进场｜夹持\n三维字幕：进场，减速｜确认抓取\n镜头：左移、升镜", self.scene)
        self.assertEqual([s["start"] for s in shots], [205, 5])
        self.assertEqual(d["三维字幕"][0], "进场，减速")
        self.assertEqual(d["镜头"], ["左移", "升镜"])

    def test_reject_ambiguous_selection_before_expensive_render(self):
        for text in ("分镜：侧面｜转弯", "分镜：1-6｜偏移", "分镜：204-205｜跨机位", "分镜：206-206｜一帧",
                     "分镜：5-9｜", "分镜 5-6｜停", "分镜：全景｜试验｜拍摄｜快进", "机位：全景\n分镜：特写｜试验",
                     "三维字幕：一句", "镜头：右移｜左移｜升镜", "分镜：全景｜标题｜"+"很"*41,
                     "动作：一句", "声音：原声", "实拍：叉孔\n版式：对照", "实拍：a、、b", "声音：旁白合成"):
            with self.subTest(text=text), self.assertRaises(ValueError):
                film.plan(text, self.scene)

    def test_no_implicit_execution(self):
        with patch.object(tools, "_UNATTENDED", True), patch.object(film, "build") as build:
            event, = project.deliver([], "example.blend", dict.fromkeys(film.REQUIRED), film=True)
            self.assertIn("交互对话", event["text"])
            build.assert_not_called()
        with patch.object(tools, "_UNATTENDED", False), patch.object(tools, "_ALLOW_SHELL", True):
            event, = project.deliver([], "example.blend", {}, film=True)
            self.assertIn("read_file", event["text"])
            self.assertNotIn("生图", event["text"])

    def test_file_choices(self):
        blend = self.root / "试验.blend"
        blend.touch()
        with patch.object(film.fsafety, "resolve_for_read", side_effect=Path):
            self.assertEqual(film.sources(str(self.root), False), {"blend": blend})
            (self.root / "旁边.blend").touch()
            with self.assertRaises(ValueError):
                film.sources(str(self.root), False)
            self.assertEqual(film.sources(str(blend), False)["blend"], blend)
            with self.assertRaises(ValueError):
                film.sources(str(blend), True)
            with self.assertRaises(ValueError):
                film.sources("//remote/share", False)

    def test_resume_integrity(self):
        src = self.root / "src.blend"
        src.write_bytes(b"v1")
        path, stage = self.root / "take_00000.png", self.root / "part.png"
        job = dict(frames=[13], samples=48, gpu=True)
        cache = Frames(self.root, src, job, "5")
        stage.write_bytes(b"first")
        self.assertFalse(cache.valid(path))
        cache.finish(stage, path)
        self.assertTrue(Frames(self.root, src, dict(job, gpu=False), "5").valid(path))
        self.assertFalse(Frames(self.root, src, dict(job, samples=12), "5").valid(path))
        self.assertFalse(Frames(self.root, src, job, "6").valid(path))
        src.write_bytes(b"v2")
        self.assertFalse(Frames(self.root, src, job, "5").valid(path))
        path.write_bytes(b"other")
        self.assertFalse(cache.valid(path))

    def test_progress_watchdog(self):
        from unittest.mock import MagicMock
        exe = self.root / "runtime/blender" / ("blender.exe" if os.name == "nt" else "blender")
        exe.parent.mkdir(parents=True)
        exe.touch()
        if os.name != "nt":
            python = exe.parent / "5.2/python/bin/python3.13"
            python.parent.mkdir(parents=True)
            python.touch()
            for file in (exe, python):
                file.chmod(0o755)
        gpu, cpu = MagicMock(), MagicMock()
        gpu.wait.side_effect = [subprocess.TimeoutExpired("render", 10) for _ in range(271)] + [1]
        gpu.poll.return_value = None
        gpu.returncode = 1
        cpu.wait.return_value = cpu.returncode = 0
        with patch.object(project.animation3d, "bundle_home", return_value=self.root), \
                patch.object(project.procutil, "public_env", return_value={}), \
                patch.object(project.media_budget, "slot", return_value=nullcontext()), \
                patch.object(project.procutil, "popen", side_effect=[nullcontext(gpu), nullcontext(cpu)]):
            progress = list(project._blender(self.root, "a.blend", dict(frames=[3, 4])))
        gpu.kill.assert_called_once()
        self.assertIn("处理器续渲", progress[-1])

    def test_hud_layout(self):
        from PIL import Image
        if not screencut._bundled_subtitle_font():
            self.skipTest("未安装字幕字体")
        card = self.root / "hud.png"
        fields = {"动作": ["启动", "试验"], "主题": "转运过程", "字幕样式": "浮层", "三维字幕": ["启动", "确认夹持位置"]}
        for dims in [(540, 960), (1920, 1080)]:
            edit._plate(card, fields, "启动", 1, 2, standalone=True, cg_size=dims)
            with Image.open(card) as im:
                self.assertEqual(im.size, dims)
                self.assertLess(im.getbbox()[3], im.height*.1)
            edit._plate(card, fields, "试验", 2, 2, standalone=True, cg_size=dims, position="上")
            with Image.open(card) as im:
                self.assertLess(im.getbbox()[3], im.height*.4)
                self.assertGreater(im.getbbox()[3], im.height*.14)

    def test_motion_below_keeps_caption_above(self):
        from PIL import Image, ImageDraw
        dark = Image.new("L", (160, 90), 0)
        moving = dark.copy()
        ImageDraw.Draw(moving).rectangle((34, 78, 125, 87), fill=255)
        self.assertEqual(edit._caption_location([dark, moving, dark]), "上")
        self.assertEqual(edit._caption_location([dark, dark]), "下")

    def test_audio_requires_valid_cue_free_range(self):
        src = {"audio": {"duration_s": 20}}
        cues = [dict(start_s=6.2, end_s=7.95)]
        for text in ["1-2", "1-7", "19-21"]:
            d, _ = film.plan("实拍：原声\n配乐区间："+text, self.scene)
            if text == "1-2":
                self.assertTrue(audio.check(d, src, cues))
            else:
                with self.assertRaises(ValueError):
                    audio.check(d, src, cues)
        self.assertFalse(audio.check({"完整机位": True}, {"audio": None}, []))
        with self.assertRaises(ValueError):
            audio.check({"声音": "原声"}, {}, cues)
        for line in ("2-2", "1-1000", "-1-2", "5-6\n声音：静音", "2-4;filter"):
            with self.subTest(line=line), self.assertRaises(ValueError):
                film.plan("实拍：测试\n配乐区间："+line, self.scene)

    def test_audio_can_precede_picture_and_stop_before_next_line(self):
        cues = [{"剪辑区间秒": [7.16, 8.84], "start_s": 7., "end_s": 9.}]
        reference = cues + [{"start_s": 8.98, "end_s": 10.}]
        timeline = [(None, 0), (0, None), (None, 1)]
        row, = audio.dialogue(timeline, cues, [{"count": n} for n in (60, 30, 50, 30)], 30, reference)
        self.assertAlmostEqual(row[0], 7.)
        self.assertAlmostEqual(row[1], 1.935)
        self.assertAlmostEqual(row[2], 2.84)

    def test_adjacent_real_cuts_retain_original_words(self):
        cues = [dict(start_s=i, end_s=i+1, 剪辑区间秒=[i+.16, i+.84]) for i in (4, 7)]
        timeline = [(0, 0), (1, 1)]
        for i, cue in enumerate(cues):
            self.assertEqual(audio.handles(cue, timeline, i, 30), (5, 5))
        out = audio.dialogue(timeline, cues, [{"count": 30}, {"count": 30}], 30, cues)
        self.assertAlmostEqual(out[0][1], 1.)
        self.assertAlmostEqual(out[1][2], 1 + 5/30 - .16)

    def test_only_grade_dark_shapes_in_high_contrast_shots(self):
        from PIL import Image, ImageDraw
        dark = Image.new("L", (160, 90), 16)
        bright = Image.new("L", (160, 90), 192)
        wheel = bright.copy()
        ImageDraw.Draw(wheel).rectangle((5, 10, 58, 80), fill=18)
        prefs = dict(画质="精细", 光影="自然")
        self.assertTrue(edit._shadow_detail([dark, wheel, wheel], prefs))
        for frames in ([dark, dark, wheel], [bright, wheel, bright]):
            self.assertFalse(edit._shadow_detail(frames, prefs))
        self.assertFalse(edit._shadow_detail([wheel]*3, dict(画质="精细", 光影="原景")))
