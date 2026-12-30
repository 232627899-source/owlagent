import tempfile
import unittest
from pathlib import Path

from owlagent_engine import project_edit as edit, project_plan as plan, screencut, studiosub


class CameraAndEditorialTests(unittest.TestCase):
    base = "型号：T-30\n主题：仓库试验\n动作：识别叉孔、转弯\n待确认：净距\n"

    def test_camera_request_and_override(self):
        d = plan.brief(self.base + "保持原机位，不要转场，保留原灯光，不加字幕。")
        self.assertEqual(d["镜头"], ["原机位", "原机位"])
        self.assertEqual((d["转场"], d["光影"], d["字幕样式"]), ("直切", "原景", "无字幕"))
        d = plan.brief(self.base + "不要转场\n镜头：特写｜拉远\n转场：擦除\n光影：展厅\n画幅：满幅")
        self.assertEqual(d["镜头"], ["特写", "拉远"])
        self.assertEqual(d["转场"], "擦除")
        self.assertEqual(d["画幅"], "满幅")

    def test_invalid_directives(self):
        for value in ("镜头：推进｜特写｜拉远", "镜头：推进｜", "转场：fade;movie=logo",
                      "光影：未定义", "字幕样式：未知", "画幅：裁切"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                plan.brief(self.base + value)

    def test_safe_cuts(self):
        self.assertEqual(edit._join_mode("智能", "实拍", "实拍", 60, 30), "直切")
        self.assertEqual(edit._join_mode("叠化", "实拍", "实拍", 60, 30), "淡入淡出")
        self.assertEqual(edit._join_mode("智能", "实拍", "三维", 60, 30), "叠化")
        self.assertEqual(edit._join_mode("擦除", "实拍", "三维", 4, 30), "直切")

    def test_adjacent_cues(self):
        original = [dict(start_s=i, end_s=i+1.02) for i in range(5)]
        selection = original[1:3]
        timeline = [(0, None), (1, None), (None, 0)]
        a, length = edit._window(selection, timeline, 0, original)
        b, length2 = edit._window(selection, timeline, 1, original)
        self.assertGreater(a, 1)
        self.assertAlmostEqual(a + length, b)
        self.assertLess(b + length2, 3)
        self.assertEqual(selection[0]["start_s"], 1)
        self.assertAlmostEqual(selection[1]["end_s"], 3.02)

    def test_units(self):
        for token in ("JS-F1400-SSC-03", "1.25 米", "90–1600mm", "1750×1020×1850mm", "1.5m/s"):
            self.assertIn(token, studiosub.split_text_to_lines("先核对" + token + "再进叉", 5))

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def font(self):
        from PIL import ImageFont
        face = screencut._bundled_subtitle_font()
        if not face:
            self.skipTest("需要媒体组件字体")
        return ImageFont.truetype(face, 36)

    def test_line_balance(self):
        font = self.font()
        value = "对准叉孔，测量1.25米净距"
        lines = edit._balance(value, font, 275)
        self.assertEqual("".join(lines), value)
        self.assertTrue(any("1.25米" in line for line in lines))
        self.assertFalse(lines[-1].startswith("，"))
        self.assertEqual(edit._balance("JS-F1400-SSC-03", font, 50), ["JS-F1400-SSC-03"])
        self.assertEqual(edit._balance("堆高式无人叉车现场试验", font, 370), ["堆高式无人叉车", "现场试验"])

    def test_mask_stays_when_titles_are_off(self):
        from PIL import Image
        self.font()
        path = self.root / "card.png"
        mask = self.root / "mask.png"
        edit._plate(path, {"字幕样式": "无字幕"}, "转弯", 1, 2,
                    real={"注记": {"area": [5, 60, 25, 20], "label": "原片演示"}},
                    source={"width": 1920, "height": 1080}, mask=mask)
        with Image.open(path) as card, Image.open(mask) as guard:
            self.assertIsNone(card.getbbox())
            self.assertEqual(guard.getpixel((180, 740))[3], 255)
            self.assertEqual(guard.getpixel((585, 740))[3], 0)

    def test_title_safe_area(self):
        from PIL import Image
        self.font()
        for w, h in ((720,1280), (1280,720), (864,864)):
            path = self.root / "frame.png"
            fields = {"主题": "方案", "字幕样式": "章节", "三维字幕": ["测量车身外缘与转弯处货架之间的距离，检查最窄通道的净宽"]}
            edit._plate(path, fields, "设备转弯", 1, 2, cg_size=(w,h), standalone=True)
            with Image.open(path) as page:
                self.assertIsNone(page.crop((0, 0, w, int(h*.86))).getbbox())
                self.assertIsNotNone(page.getbbox())
