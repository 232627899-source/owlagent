# -*- coding: utf-8 -*-
"""「重绘背景·就地换」引擎层门禁（loop #2）——把「在成品 PPT 上只换满幅背景图、其余分毫不动」这条铁律钉死。

被测：owlagent_engine.pptbg.swap_backgrounds_inplace(pptx_bytes, swaps) 及其助手
  · _find_full_bleed_pic  —— 在一页里找满幅背景图片形状（镜像 pptxgen._full_bleed_blob 的判定，只是返回形状本身）。
  · _reembed_cover        —— 把满幅背景图就地换成新图：保留 <p:pic>（位置/尺寸/层级不动），只把 blip 指向新图片部件、按新图长宽比重算 cover 裁切。
  · swap_backgrounds_inplace —— 逐页换背景，返回 (新字节, 换成功页号列表)。

钉住的铁律（用户 2026-07-10「重绘背景也改成直接在成品上换」）：
  · 换图不换框：换完背景后，所有**非背景**形状（文字框等）的 shape_id 逐个不变、文字不变——
      故页内直接编辑按 shape_id 记的每处改动依旧句句有效、预览与成品仍分毫不差。
  · 满幅背景图确实被换掉（新图字节进包、旧图不再是那张满幅图）。
  · 按新图长宽比重算 cover 裁切（等比铺满、绝不变形）：更宽的图裁左右、更高的图裁上下。
  · 越界页 / 没有满幅背景图的页 / 坏图一律跳过（不报错、不动那页），只有真换成功的页进 done。

跑法（engine/ 目录下）：python -m unittest tests.test_pptbg -v
装配真 .pptx 需 python-pptx + PIL，缺库自动跳过（引擎 zero-dep 原则）。
"""
import io
import os
import sys
import json
import base64
import argparse
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import pptbg  # noqa: E402
from owlagent_engine import cli  # noqa: E402
from owlagent_engine import ppt_assets  # noqa: E402
from owlagent_engine.pptxgen import _full_bleed_blob  # noqa: E402

try:
    import pptx  # noqa: F401
    from PIL import Image  # noqa: F401
    _HAS_LIBS = True
except Exception:  # noqa: BLE001
    _HAS_LIBS = False


def _png(w, h, color):
    """现造一张纯色 PNG（PIL）→ bytes；不同尺寸/颜色用来区分背景是否真被换掉、验裁切方向。"""
    from PIL import Image
    buf = io.BytesIO()
    Image.new("RGB", (w, h), color).save(buf, "PNG")
    return buf.getvalue()


def _build_deck(bg_png):
    """装一份最小成品：第 1 页＝满幅背景图(0,0,W,H) + 一个文字框；第 2 页＝只有文字框（无满幅背景，验跳过）。返回 (bytes, W, H)。"""
    from pptx import Presentation
    from pptx.util import Emu
    prs = Presentation()
    W, H = int(prs.slide_width), int(prs.slide_height)
    blank = prs.slide_layouts[6]
    # 第 1 页：满幅背景图 + 文字框
    s1 = prs.slides.add_slide(blank)
    s1.shapes.add_picture(io.BytesIO(bg_png), Emu(0), Emu(0), Emu(W), Emu(H))
    tb1 = s1.shapes.add_textbox(Emu(1000000), Emu(1000000), Emu(3000000), Emu(800000))
    tb1.text_frame.text = "关键要点一"
    # 第 2 页：只有文字框、没有满幅背景图（换背景应跳过它）
    s2 = prs.slides.add_slide(blank)
    tb2 = s2.shapes.add_textbox(Emu(1000000), Emu(1000000), Emu(3000000), Emu(800000))
    tb2.text_frame.text = "第二页正文"
    buf = io.BytesIO()
    prs.save(buf)
    return buf.getvalue(), W, H


def _shape_ids_texts(slide):
    """采集一页里每个形状的 (shape_id, 文本) 指纹——换背景前后比对，证明非背景形状分毫不动。"""
    out = []
    for sh in slide.shapes:
        txt = ""
        try:
            if sh.has_text_frame:
                txt = sh.text_frame.text or ""
        except Exception:  # noqa: BLE001
            txt = ""
        out.append((int(sh.shape_id), txt))
    return out


@unittest.skipUnless(_HAS_LIBS, "需要 python-pptx + PIL 才能装配/换真 .pptx")
class TestSwapBackgroundsInplace(unittest.TestCase):
    def test_swap_changes_bg_but_keeps_shapes_byte_faithful(self):
        old_png = _png(1280, 720, (20, 40, 80))     # 原背景（深蓝）
        new_png = _png(1280, 720, (200, 60, 40))    # 新背景（砖红），同长宽比
        data, W, H = _build_deck(old_png)

        from pptx import Presentation
        before = Presentation(io.BytesIO(data))
        b_ids0 = _shape_ids_texts(before.slides[0])
        b_ids1 = _shape_ids_texts(before.slides[1])
        self.assertEqual(_full_bleed_blob(before.slides[0].shapes, W, H), old_png,
                         "装配后第 1 页满幅背景应就是原 PNG")

        out_bytes, done = pptbg.swap_backgrounds_inplace(data, [{"page": 0, "image": new_png}])
        self.assertEqual(done, [0], "只第 1 页换成功")

        after = Presentation(io.BytesIO(out_bytes))
        # 背景确实换了
        self.assertEqual(_full_bleed_blob(after.slides[0].shapes, W, H), new_png, "第 1 页满幅背景应变成新 PNG")
        self.assertNotEqual(_full_bleed_blob(after.slides[0].shapes, W, H), old_png, "旧背景不该还在")
        # 非背景形状分毫不动（shape_id 与文本逐个不变）
        self.assertEqual(_shape_ids_texts(after.slides[0]), b_ids0, "第 1 页 shape_id/文本必须逐个不变（换图不换框）")
        self.assertEqual(_shape_ids_texts(after.slides[1]), b_ids1, "第 2 页整页不该被动过")

    def test_reembed_recomputes_cover_crop_for_new_aspect(self):
        old_png = _png(1280, 720, (20, 40, 80))
        wide_png = _png(4000, 500, (10, 120, 90))   # 极宽图 → cover 应裁左右、不裁上下
        data, W, H = _build_deck(old_png)
        out_bytes, done = pptbg.swap_backgrounds_inplace(data, [{"page": 0, "image": wide_png}])
        self.assertEqual(done, [0])
        from pptx import Presentation
        from pptx.enum.shapes import MSO_SHAPE_TYPE
        after = Presentation(io.BytesIO(out_bytes))
        pic = None
        for sh in after.slides[0].shapes:
            if sh.shape_type == MSO_SHAPE_TYPE.PICTURE:
                pic = sh
                break
        self.assertIsNotNone(pic, "满幅背景图形状应还在")
        self.assertGreater(float(pic.crop_left), 0.0, "极宽图应裁左右")
        self.assertGreater(float(pic.crop_right), 0.0, "极宽图应裁左右")
        self.assertAlmostEqual(float(pic.crop_top), 0.0, places=6, msg="极宽图不该裁上下")
        self.assertAlmostEqual(float(pic.crop_bottom), 0.0, places=6, msg="极宽图不该裁上下")

    def test_out_of_range_and_no_bg_pages_are_skipped(self):
        old_png = _png(1280, 720, (20, 40, 80))
        new_png = _png(1280, 720, (200, 60, 40))
        data, W, H = _build_deck(old_png)
        # page=1 无满幅背景、page=9 越界 → 都跳过，done 为空，字节不该动第 1 页背景
        out_bytes, done = pptbg.swap_backgrounds_inplace(
            data, [{"page": 1, "image": new_png}, {"page": 9, "image": new_png}]
        )
        self.assertEqual(done, [], "无满幅背景页与越界页都应跳过")
        from pptx import Presentation
        after = Presentation(io.BytesIO(out_bytes))
        self.assertEqual(_full_bleed_blob(after.slides[0].shapes, W, H), old_png, "没点第 1 页，它的背景应原样不动")

    def test_bad_image_is_skipped_and_page_untouched(self):
        old_png = _png(1280, 720, (20, 40, 80))
        data, W, H = _build_deck(old_png)
        out_bytes, done = pptbg.swap_backgrounds_inplace(data, [{"page": 0, "image": b"not-a-real-image"}])
        self.assertEqual(done, [], "坏图应跳过、绝不糊坏那页")
        from pptx import Presentation
        after = Presentation(io.BytesIO(out_bytes))
        self.assertEqual(_full_bleed_blob(after.slides[0].shapes, W, H), old_png, "坏图时背景应保持原样")

    def test_empty_swaps_returns_valid_unchanged_deck(self):
        old_png = _png(1280, 720, (20, 40, 80))
        data, W, H = _build_deck(old_png)
        out_bytes, done = pptbg.swap_backgrounds_inplace(data, [])
        self.assertEqual(done, [])
        from pptx import Presentation
        after = Presentation(io.BytesIO(out_bytes))
        self.assertEqual(_full_bleed_blob(after.slides[0].shapes, W, H), old_png)


def _run_cmd(fn, req: dict) -> list:
    """在进程内跑一个 cli 子命令：把 req 塞进 stdin、捕获 stdout 的 JSONL 事件，返回事件列表。"""
    old_in, old_out = sys.stdin, sys.stdout
    sys.stdin = io.StringIO(json.dumps(req))
    sys.stdout = io.StringIO()
    try:
        fn(argparse.Namespace())
        raw = sys.stdout.getvalue()
    finally:
        sys.stdin, sys.stdout = old_in, old_out
    evs = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            evs.append(json.loads(line))
        except json.JSONDecodeError:
            pass
    return evs


def _build_deck_cli(cover_png, content_png):
    """装一份「封面 + 一张内容页」的最小成品（各带满幅背景图）：
      · 第 0 页＝薄封面（单行标题）→ infer_preview_roles 判 cover；
      · 第 1 页＝内容页（标题 + 一段正文）→ 判 content, section=0；文字框记下 shape_id 供 edits 写回。
    返回 (bytes, W, H, content_tb_shape_id)。"""
    from pptx import Presentation
    from pptx.util import Emu
    prs = Presentation()
    W, H = int(prs.slide_width), int(prs.slide_height)
    blank = prs.slide_layouts[6]
    # 第 0 页：薄封面
    s0 = prs.slides.add_slide(blank)
    s0.shapes.add_picture(io.BytesIO(cover_png), Emu(0), Emu(0), Emu(W), Emu(H))
    _c0 = s0.shapes.add_textbox(Emu(2000000), Emu(2000000), Emu(6000000), Emu(1000000))
    _c0.text_frame.text = "封面大标题"
    # 第 1 页：内容页（标题 + 正文 → 有正文 body=True）
    s1 = prs.slides.add_slide(blank)
    s1.shapes.add_picture(io.BytesIO(content_png), Emu(0), Emu(0), Emu(W), Emu(H))
    tb = s1.shapes.add_textbox(Emu(1000000), Emu(1000000), Emu(8000000), Emu(3000000))
    tf = tb.text_frame
    tf.text = "第一节标题"
    tf.add_paragraph().text = "这是正文要点一"
    buf = io.BytesIO()
    prs.save(buf)
    return buf.getvalue(), W, H, int(tb.shape_id)


@unittest.skipUnless(_HAS_LIBS, "需要 python-pptx + PIL 才能跑就地重绘背景 CLI")
class TestCmdPptRedrawInplace(unittest.TestCase):
    """cmd_ppt_redraw_inplace：把生图桩进 ppt_assets，验「就地换背景 + 同批写回文本编辑」端到端，及失败诚实。"""

    def _stub_imagegen(self, cover_png, content_png):
        """把 ppt_assets 的生图接口打成确定性桩：available=True、cover→cover_png、illustration→content_png。用后自动还原。"""
        orig = {k: getattr(ppt_assets, k) for k in
                ("set_context", "set_progress", "available", "background", "illustration")}
        self.addCleanup(lambda: [setattr(ppt_assets, k, v) for k, v in orig.items()])
        ppt_assets.set_context = lambda *a, **k: None
        ppt_assets.set_progress = lambda *a, **k: None
        ppt_assets.available = lambda: True
        ppt_assets.background = lambda kind, style=None, theme=None: cover_png
        ppt_assets.illustration = lambda theme, style=None, zone=None: content_png

    def test_redraw_content_page_bg_inplace_and_bakes_edits(self):
        old_cover = _png(1280, 720, (20, 40, 80))
        old_content = _png(1280, 720, (60, 20, 20))
        new_content = _png(1280, 720, (30, 160, 90))     # 内容页重绘后的新背景（翠绿）
        data, W, H, tb_id = _build_deck_cli(old_cover, old_content)
        self._stub_imagegen(_png(1, 1, (0, 0, 0)), new_content)  # 只重绘内容页，cover 不点

        evs = _run_cmd(cli.cmd_ppt_redraw_inplace, {
            "base_pptx_b64": base64.b64encode(data).decode("ascii"),
            "regen_indices": [0],                                    # 内容第 0 节 → 第 1 页
            "edits": [{"page": 1, "sid": tb_id, "text": "改后的标题\n改后的正文"}],
            "imageGen": {"model": "x"},
            "name": "重绘测试",
        })
        files = [e for e in evs if e.get("type") == "file"]
        errs = [e for e in evs if e.get("type") == "error"]
        self.assertEqual(errs, [], f"不该有错误：{errs}")
        self.assertEqual(len(files), 1, "应产出一份 pptx 文件")
        out = base64.b64decode(files[0]["b64"])

        from pptx import Presentation
        after = Presentation(io.BytesIO(out))
        # 内容页背景换成新图；封面页背景没点、原样不动
        self.assertEqual(_full_bleed_blob(after.slides[1].shapes, W, H), new_content, "内容页背景应换成新图")
        self.assertEqual(_full_bleed_blob(after.slides[0].shapes, W, H), old_cover, "没点封面页，其背景应原样不动")
        # 文本编辑已一并写回，且文字框 shape_id 不变（换背景 + 改字都在原框上·换图不换框）
        s1_txt = "\n".join(sh.text_frame.text for sh in after.slides[1].shapes if getattr(sh, "has_text_frame", False))
        self.assertIn("改后的标题", s1_txt, "同批文本编辑应写回内容页")
        self.assertIn(tb_id, [int(sh.shape_id) for sh in after.slides[1].shapes], "内容文字框 shape_id 应保持不变")

    def test_redraw_all_text_edits_invalid_emits_no_file(self):
        old_cover = _png(1280, 720, (20, 40, 80))
        old_content = _png(1280, 720, (60, 20, 20))
        data, W, H, tb_id = _build_deck_cli(old_cover, old_content)
        self._stub_imagegen(_png(1, 1, (0, 0, 0)), _png(1280, 720, (30, 160, 90)))
        evs = _run_cmd(cli.cmd_ppt_redraw_inplace, {
            "base_pptx_b64": base64.b64encode(data).decode("ascii"),
            "regen_indices": [0],
            "edits": [
                {"page": 1, "sid": "not-a-number", "text": "非法框号"},
                {"page": 1, "text": "缺 sid"},
                {"sid": tb_id, "text": "缺 page"},
            ],
            "imageGen": {"model": "x"},
        })
        self.assertFalse(any(e.get("type") == "file" for e in evs))
        err = next(e for e in evs if e.get("type") == "error")
        self.assertEqual(err.get("code"), "PPT_EDITS_NOT_APPLIED")
        self.assertEqual(err.get("applied"), [])
        self.assertEqual([x.get("index") for x in err.get("failed") or []], [0, 1, 2])
        self.assertTrue(all(x.get("code") == "invalid_edit" for x in err["failed"]))
        from pptx import Presentation
        before = Presentation(io.BytesIO(data))
        self.assertEqual(_full_bleed_blob(before.slides[1].shapes, W, H), old_content)

    def test_redraw_mixed_text_edits_is_partial_and_final_file_reads_back(self):
        old_cover = _png(1280, 720, (20, 40, 80))
        old_content = _png(1280, 720, (60, 20, 20))
        new_content = _png(1280, 720, (30, 160, 90))
        data, W, H, tb_id = _build_deck_cli(old_cover, old_content)
        self._stub_imagegen(_png(1, 1, (0, 0, 0)), new_content)
        evs = _run_cmd(cli.cmd_ppt_redraw_inplace, {
            "base_pptx_b64": base64.b64encode(data).decode("ascii"),
            "regen_indices": [0],
            "edits": [
                {"page": 1, "sid": "not-a-number", "text": "非法框号"},
                {"page": 1, "sid": tb_id, "text": "重绘成品里确实读到\n正文仍在"},
            ],
            "imageGen": {"model": "x"},
        })
        fev = next(e for e in evs if e.get("type") == "file")
        self.assertEqual((fev.get("ok"), fev.get("partial")), (False, True))
        self.assertEqual([x.get("index") for x in fev.get("applied") or []], [1])
        self.assertEqual([x.get("index") for x in fev.get("failed") or []], [0])
        self.assertEqual(fev["failed"][0].get("sid"), "not-a-number")
        from pptx import Presentation
        after = Presentation(io.BytesIO(base64.b64decode(fev["b64"])))
        shape = next(sh for sh in after.slides[1].shapes if int(sh.shape_id) == tb_id)
        self.assertEqual(shape.text_frame.text, "重绘成品里确实读到\n正文仍在")
        self.assertEqual(_full_bleed_blob(after.slides[1].shapes, W, H), new_content)

    def test_redraw_cover_family_shares_new_cover_bg(self):
        old_cover = _png(1280, 720, (20, 40, 80))
        old_content = _png(1280, 720, (60, 20, 20))
        new_cover = _png(1280, 720, (200, 170, 40))      # 封面重绘后的新背景（金）
        data, W, H, _tb = _build_deck_cli(old_cover, old_content)
        self._stub_imagegen(new_cover, _png(1, 1, (0, 0, 0)))  # 只点封面

        evs = _run_cmd(cli.cmd_ppt_redraw_inplace, {
            "base_pptx_b64": base64.b64encode(data).decode("ascii"),
            "regen_cover": True,
            "imageGen": {"model": "x"},
        })
        files = [e for e in evs if e.get("type") == "file"]
        self.assertEqual(len(files), 1)
        from pptx import Presentation
        after = Presentation(io.BytesIO(base64.b64decode(files[0]["b64"])))
        self.assertEqual(_full_bleed_blob(after.slides[0].shapes, W, H), new_cover, "封面背景应换成新封面图")
        # 内容页没点 → 内容背景原样不动
        self.assertEqual(_full_bleed_blob(after.slides[1].shapes, W, H), old_content, "没点内容页，其背景应原样不动")

    def test_missing_base_is_honest_error(self):
        evs = _run_cmd(cli.cmd_ppt_redraw_inplace, {"regen_cover": True, "imageGen": {"model": "x"}})
        self.assertTrue(any(e.get("type") == "error" for e in evs), "缺原件应诚实报错")
        self.assertFalse(any(e.get("type") == "file" for e in evs), "缺原件绝不产文件")

    def test_no_image_model_is_honest_error(self):
        old_cover = _png(1280, 720, (20, 40, 80))
        old_content = _png(1280, 720, (60, 20, 20))
        data, W, H, _tb = _build_deck_cli(old_cover, old_content)
        # 生图不可用 → 桩 available=False
        orig = {k: getattr(ppt_assets, k) for k in ("set_context", "set_progress", "available")}
        self.addCleanup(lambda: [setattr(ppt_assets, k, v) for k, v in orig.items()])
        ppt_assets.set_context = lambda *a, **k: None
        ppt_assets.set_progress = lambda *a, **k: None
        ppt_assets.available = lambda: False
        evs = _run_cmd(cli.cmd_ppt_redraw_inplace, {
            "base_pptx_b64": base64.b64encode(data).decode("ascii"),
            "regen_cover": True,
            "imageGen": None,
        })
        self.assertTrue(any(e.get("type") == "error" for e in evs), "没配生图模型应诚实报错")
        self.assertFalse(any(e.get("type") == "file" for e in evs), "没配生图模型绝不产文件")

    def test_nothing_selected_is_honest_error_no_file(self):
        old_cover = _png(1280, 720, (20, 40, 80))
        old_content = _png(1280, 720, (60, 20, 20))
        data, W, H, _tb = _build_deck_cli(old_cover, old_content)
        self._stub_imagegen(_png(1, 1, (0, 0, 0)), _png(1, 1, (0, 0, 0)))
        # 既不点封面、也不给 regen_indices → 没有可重绘的背景，诚实报错、不产文件、不动原件
        evs = _run_cmd(cli.cmd_ppt_redraw_inplace, {
            "base_pptx_b64": base64.b64encode(data).decode("ascii"),
            "imageGen": {"model": "x"},
        })
        self.assertTrue(any(e.get("type") == "error" for e in evs), "没选任何页应诚实报错")
        self.assertFalse(any(e.get("type") == "file" for e in evs), "没选任何页绝不产文件")


if __name__ == "__main__":
    unittest.main(verbosity=2)
