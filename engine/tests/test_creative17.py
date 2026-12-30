import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path
from owlagent_engine import docgen, mediatools, office_runtime, ppt_assets, pptxgen, video_layout, media_budget
from owlagent_engine.plugins.showcase_animation import launcher


class CreativeRegression(unittest.TestCase):
    def test_negative_logo_and_dimensions(self):
        for q, expected in [("横版海报，不要 logo", "16:9"), ("竖版海报，无品牌LOGO", "9:16"),
                            ("vertical poster without a logo", "9:16"), ("logo 16 × 9", "16:9"),
                            ("square 9：16", "9:16"), ("头像", "1:1")]:
            self.assertEqual(mediatools._default_image_ratio(q), expected)

    def test_page_identity(self):
        seq = ["a", "picture", "b", "b2", "c"]
        titles = ["甲", "甲", "乙", "乙", "丙"]
        def align(s):
            return pptxgen._page_backgrounds(seq, titles, [{"title": title} for title in s])
        self.assertEqual(align("甲甲乙乙丙"), seq)
        self.assertEqual(align("甲甲丁乙乙丙"), ["a", "picture", None, "b", "b2", "c"])
        self.assertEqual(align("丙乙乙"), ["c", "b", "b2"])
        self.assertEqual(align("甲甲乙乙丁"), seq)

    def test_cache(self):
        def key(**ctx):
            with patch.object(ppt_assets, "_CTX", ctx):
                return ppt_assets._cache_key("studio", "model")
        self.assertNotEqual(key(cacheScope="a"), key(cacheScope="b"))
        self.assertNotEqual(key(baseURL="alpha"), key(baseURL="beta"))
        self.assertNotEqual(key(userParams={"k":1}), key(userParams={"k":2}))
        self.assertEqual(key(apiKey="a"), key(apiKey="b"))

    def test_short_chinese_points_fit_three_cards_at_one_size(self):
        import io
        import xml.etree.ElementTree as ET
        import zipfile

        title = "设备标签交接"
        points = ["标签内容是否准确无误。", "标签是否符合设备规格要求。", "标签是否已贴在正确位置。"]
        steps = "\n".join(f"{i}. {text}" for i, text in enumerate(points, 1))
        md = f"# {title}\n\n## 交接要点\n\n{steps}\n\n## 复核记录\n\n- 由现场人员确认。"
        document = pptxgen.markdown_to_pptx(title, md, with_images=False, use_logo=False)
        with zipfile.ZipFile(io.BytesIO(document)) as package:
            slide = ET.fromstring(package.read("ppt/slides/slide3.xml"))
        sizes = {}
        for shape in slide.findall(".//{*}sp"):
            text = "".join(node.text or "" for node in shape.findall(".//{*}t"))
            if text not in points:
                continue
            body = shape.find(".//{*}bodyPr")
            self.assertEqual((body.get("lIns"), body.get("rIns")), ("0", "0"))
            width = int(shape.find(".//{*}xfrm/{*}ext").get("cx")) / 12700
            size = int(shape.find(".//{*}rPr").get("sz")) / 100
            self.assertGreaterEqual(size, 16)
            self.assertLessEqual(len(text) * size, width)
            sizes[text] = size
        self.assertEqual(list(sizes), points)
        self.assertEqual(len(set(sizes.values())), 1)

    def test_table(self):
        widths = docgen._table_widths([["名称","尺寸","备注"], ["设备","1250 mm × 200 mm × 350 mm","现场复核"]],3)
        self.assertEqual(sum(widths),5000)
        self.assertGreater(widths[1], widths[2])

    def test_pages_from_current_render_only(self):
        def write(cmd, **kw):
            for idx in (1,2):
                Path(cmd[-1] + "-0%d.png" % idx).write_bytes(b"new")
        with tempfile.TemporaryDirectory() as tmp, patch.object(office_runtime, "_pdfium_if_missing", return_value=None), \
                patch.object(office_runtime, "poppler_tool", return_value="pdf"), patch.object(office_runtime, "run_process", side_effect=write):
            folder = Path(tmp)
            another = folder / "page-3.png"
            another.write_bytes(b"old")
            pages = office_runtime.pdf_page_images(folder / "a.pdf", folder)
            self.assertEqual([p.read_bytes() for p in pages], [b"new", b"new"])
            self.assertEqual(another.read_bytes(), b"old")

    def test_preview_cache(self):
        src = {"fh": ["x", "y"], "first":1}
        def key(scale, spp):
            sig = SimpleNamespace(data=lambda *args: src)
            launcher.preview_signatures(sig, ["preview", "--scale",str(scale),"--spp", str(spp)])
            return sig.data(None,None)["fh"]
        self.assertNotEqual(key(40,6),key(50,6))
        self.assertNotEqual(key(50,6),key(50,8))
        self.assertEqual(key(50,8),key(50,8))
        self.assertEqual(src["fh"], ["x","y"])

    def test_arbitrary_canvas_and_cuts(self):
        settings = {"mode":"custom","width":900,"height":1200,"panels":[
            {"rect":[0,0,1,1],"duration":2},{"rect":[0,0,.6,1],"at":2},
            {"rect":[.6,0,.4,1],"at":2,"fit":"cover","focus":[.3,.6]}]}
        video = {"width":1920,"height":1080}
        w,h,_,_,layers,_ = video_layout.plan(settings,video,1,5)
        self.assertEqual((w,h),(900,1200))
        self.assertEqual(layers[-1][0],(540,0,360,1200))
        for bad in ({"panels":[]},{"background":"000000;evil"},{"panels":[{"at":1}]},
                    {"panels":[{"rect":[.9,0,.8,1]}]}, {"aspect":"16:9","width":1080,"height":1920},
                    {"mode":"pip"}, {"fit":"crop=9"}, {"cues":[{"start":1,"end":6,"text":"bad"}]}):
            with self.assertRaises(ValueError, msg=str(bad)):
                video_layout.plan(bad,video,0,5)

    def test_local_slots_released(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, {"OWLAGENT_DATA_ROOTS": d}):
            with self.assertRaises(ValueError):
                with media_budget.slot("video", 1):
                    raise ValueError("encoder failed")
            self.assertFalse(media_budget._local["video", 0].locked())
            with media_budget.slot("video",1):
                self.assertTrue(media_budget._local["video",0].locked())

    def test_flash_or_normal_cut(self):
        from owlagent_engine import videoqa
        seq = lambda *args: b"".join(bytes([v] * 8) for v in args)
        self.assertEqual(videoqa._flash_candidates(seq(18,18,244,20,21),8), [3])
        self.assertEqual(videoqa._flash_candidates(seq(18,18,244,245,246),8), [])
