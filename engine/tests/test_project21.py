"""分镜插入、跨页字幕、素材同步和关键帧缓存失效。"""
import hashlib
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from owlagent_engine import project_audio, project_edit as edit, project_film as film, project_plan as plan
from owlagent_engine.plugins.showcase_animation import frame_store


class CutTests(unittest.TestCase):
    def setUp(self):
        self.scene = dict(shots=[dict(name="镜头"+str(i), start=1+60*i, end=61+60*i) for i in range(4)])

    def test_placements(self):
        text = "实拍：起点、转弯、到达、停靠\n实拍位置：1、3|3，5"
        d, shots = film.plan(text, self.scene)
        self.assertEqual(d["版式"], "交替")
        self.assertEqual(edit._timeline(d["实拍"], shots, d["版式"], d["实拍位置"]),
                         [(0,None), (None,0), (None,1), (1,None), (2,None), (None,2), (None,3), (3,None)])
        self.assertEqual(edit._timeline([], shots, "交替", []), [(None,i) for i in range(4)])

    def test_project_uses_same_numbering(self):
        d = plan.brief("主题：转运试验\n型号：ZZ-1\n待确认：现场通道\n动作：进场、停靠\n实拍：启动\n实拍位置：2")
        self.assertEqual(d["实拍位置"], [2])
        self.assertEqual(d["版式"], "交替")

    def test_invalid_order_count_and_bounds(self):
        cases = ["实拍位置：2", "实拍：甲\n实拍位置：", "实拍：甲\n实拍位置：2\n实拍位置：3",
                 "实拍：甲\n实拍位置：1\n版式：对照", "实拍：甲\n实拍位置：1\n版式：分段"]
        for value in ("6", "2,3", "0", "1、", "一", "1.2", "-2", "9"*5000):
            cases.append("实拍：甲\n实拍位置："+value)
        cases.append("实拍：甲、乙\n实拍位置：2、1")
        for text in cases:
            with self.subTest(text=text[:40]), self.assertRaises(ValueError):
                film.plan(text, self.scene)
        with self.assertRaises(ValueError):
            edit._timeline([1], [1], "交替", [2,3])

    def test_existing_modes(self):
        fields, _ = film.plan("实拍：进入、完成", self.scene)
        self.assertEqual(fields["版式"], "分段")
        self.assertEqual(edit._timeline([1,2], [3], "交替"), [(0,None), (None,0), (1,None)])
        self.assertEqual(edit._timeline([1,2], [3,4], "对照"), [(0,0),(1,1)])
        self.assertEqual(edit._timeline([1,2], [3], "分段"), [(0,None),(1,None),(None,0)])

    def test_joins(self):
        self.assertEqual(edit._join_mode("智能","三维","实拍",84,30), "直切")
        self.assertEqual(edit._join_mode("智能","实拍","三维",30,30), "直切")
        self.assertEqual(edit._join_mode("智能","实拍","三维",72,30), "叠化")
        self.assertEqual(edit._join_mode("智能","片头","实拍",42,30), "擦除")
        self.assertEqual(edit._join_mode("擦除","三维","实拍",30,30), "擦除")

    def test_contiguous_dialogue(self):
        a = dict(start_s=2.,end_s=4.02)
        b = dict(start_s=4.,end_s=5.8)
        cues = [a,b]
        order = edit._timeline(cues, [1,2], "交替", [2,2])
        self.assertEqual(edit._window(cues, order, 1, cues), (2.,2.))
        self.assertEqual(edit._window(cues, order, 2, cues)[0], 4.)
        for i, cue in enumerate(cues, 1):
            self.assertEqual(project_audio.handles(cue,order,i,30), (0,0))
        timing = [dict(count=n) for n in (30,60,54,30)]
        rows = project_audio.dialogue(order,cues,timing,30,cues)
        self.assertEqual([round(a[2],3) for a in rows], [1.,3.])
        self.assertEqual(a["原声区间秒"], [2.,4.])

        self.assertEqual(len(project_audio._continuous(rows)), 1)
        self.assertEqual(len(project_audio._continuous([(0,1,0), (1,1,1.04)])), 2)
        self.assertEqual(len(project_audio._continuous([(0,1,0), (1.2,1,1)])), 2)

    def test_stable_navigation(self):
        self.assertEqual(edit._chapter_range([230]*3, 2, 900), (0,3))
        self.assertIsNone(edit._chapter_range([1200,210], 1, 650))
        for n in range(7,161):
            widths = [140]*n
            pages = [edit._chapter_range(widths, i, 870) for i in range(n)]
            for i,(a,b) in enumerate(pages):
                self.assertTrue(a <= i < b and 2 <= b-a <= 6)
                self.assertEqual(pages[a:b],[(a,b)]*(b-a))

    def test_small_moving_subject_at_caption_center(self):
        from PIL import Image, ImageDraw
        if not edit.screencut._bundled_subtitle_font():
            self.skipTest("需要随包字幕字体")
        still = Image.new("L", (160,90), 100)
        low, high, edge = still.copy(), still.copy(), still.copy()
        ImageDraw.Draw(low).rectangle((73, 79, 87, 86),fill=225)
        ImageDraw.Draw(high).rectangle((73, 9, 87, 16),fill=225)
        ImageDraw.Draw(edge).rectangle((1, 77, 24, 86),fill=225)
        self.assertEqual(edit._caption_location([still,low,still],1920,"转弯后入位"),"上")
        self.assertEqual(edit._caption_location([still,high,still],1920,"转弯后入位"),"下")
        self.assertEqual(edit._caption_location([still,edge,still],1920,"转弯后入位"),"下")
        for w in (180, 608, 1080, 1920):
            parts, size, leading, height, x = edit._caption_geometry(w, edit.screencut._bundled_subtitle_font(), "长字幕"*13)
            self.assertTrue(0 <= x < w/2)
            self.assertTrue(0 < height < 250 and size <= 39 and len(parts) <= 2)

    def test_preflight_matches_cut_lengths(self):
        d = {"版式":"交替", "实拍位置":[2,2]}
        cues = [dict(start_s=1.,end_s=3.02),dict(start_s=3.,end_s=5.)]
        shots = [dict(count=24),dict(count=36)]
        timeline, rate, cover, clock = edit.edit_plan(d, cues, shots, 24, {"使用原声":True})
        self.assertEqual((rate, cover), (30,48))
        self.assertEqual([t[-1] for t in clock], [30,60,60,45])
        self.assertEqual(timeline, [(None,0),(0,None),(1,None),(None,1)])
        self.assertEqual(edit.edit_plan({"字幕样式":"无字幕"}, [], shots, 24)[2:], (0,[]))
        with self.assertRaisesRegex(ValueError,"过短"):
            edit.edit_plan({}, cues, [dict(count=2)], 120)
        with self.assertRaisesRegex(ValueError,"21600"):
            edit.edit_plan({}, cues, [dict(count=17280)], 24)

    def test_texture_metadata_and_cache(self):
        src = Path(frame_store.__file__).parent
        maps = sorted(src.glob("*_rough_1k.jpg"))
        self.assertEqual(len(maps), 3)
        notice = (src/"SURFACE_MAPS.txt").read_text("utf8")
        for p in maps:
            self.assertIn(p.name, notice)
            self.assertIn(hashlib.sha256(p.read_bytes()).hexdigest(), notice)
        with tempfile.TemporaryDirectory() as tmp:
            dst = Path(tmp)
            for p in [*src.glob("*.py"),*maps]:
                shutil.copyfile(p,dst/p.name)
            blend = dst/"input.blend"
            blend.write_bytes(b"source")
            def token():
                return frame_store.Frames(dst,blend,dict(samples=48,frames=[1,2]),"5.2").key
            with patch.object(frame_store,"__file__",str(dst/"frame_store.py")):
                first = token()
                (dst/maps[0].name).write_bytes(b"texture changed")
                second = token()
                self.assertNotEqual(first,second)
                (dst/"precision.py").write_bytes(b"mesh changes")
                self.assertNotEqual(second,token())
