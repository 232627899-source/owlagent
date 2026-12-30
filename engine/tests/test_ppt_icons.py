# -*- coding: utf-8 -*-
"""在线编辑「给要点配图标」选择器的**图标目录**门禁（用户 2026-07-10「继续优化制作PPT功能和PPT·在线编辑功能」）。

制作 PPT 里每条要点能配几十种语义图标（目标/增长/客户/盾牌…），成品里带图标；在线编辑此前只能识别、不能挑选。
这一环给在线编辑一份**图标目录**：名字＋中文标签＋分组＋内联 SVG，让面板铺开图标网格供逐条挑选/更换/清空。
关键：SVG 与成品 PNG **同一套几何、只换渲染后端**（零走样、绝不另画一套 art），且**纯字符串不依赖 PIL**——
选择器在任何环境都能显示。这套用例把「目录覆盖全部图标 / SVG 有效可辨识 / 不依赖 PIL / 分组与标签齐全」钉死。"""
import unittest

from owlagent_engine import ppt_icons as I


class TestIconSvgCatalog(unittest.TestCase):
    def test_every_icon_renders_valid_svg(self):
        for name in I.all_names():
            svg = I.icon_svg(name)
            self.assertTrue(svg.startswith("<svg"), f"{name} 应画成 <svg…>：{svg[:40]}")
            self.assertTrue(svg.rstrip().endswith("</svg>"), f"{name} 的 SVG 应闭合")
            self.assertIn("viewBox", svg, f"{name} 应带 viewBox 以便自适应缩放")
            # 至少含一种真实绘制图元（线/圆/多边形/矩形/弧），不能是空壳
            self.assertTrue(
                any(t in svg for t in ("<polyline", "<polygon", "<circle", "<rect", "<path")),
                f"{name} 的 SVG 里应有真实图元、不能空壳：{svg}",
            )

    def test_icon_svg_needs_no_pil(self):
        # 图标 SVG 是纯几何字符串、绝不碰 PIL——临时假装没装 PIL，仍要能画出来（在线编辑选择器不看 PIL）。
        saved = I._OK
        try:
            I._OK = False
            for name in ("target", "growth", "globe", "dot"):
                svg = I.icon_svg(name)
                self.assertTrue(svg.startswith("<svg"), f"没 PIL 也要能画 {name}")
        finally:
            I._OK = saved

    def test_arc_icon_emits_path_arc(self):
        # 用弧线的图标（如 globe/signal/thermometer/lock）应 emit <path … A …>（SVG 圆弧命令）。
        for name in ("globe", "signal", "thermometer", "lock"):
            svg = I.icon_svg(name)
            self.assertIn("<path", svg, f"{name} 用了弧线，应有 <path>")
            self.assertIn(" A ", svg, f"{name} 的 path 应含圆弧命令 A：{svg}")

    def test_primitive_kinds_present(self):
        self.assertIn("<circle", I.icon_svg("target"))   # 圆环＋实心点
        self.assertIn("<polygon", I.icon_svg("bolt"))    # 实心闪电
        self.assertIn("<rect", I.icon_svg("chart"))      # 柱状条

    def test_color_param_themeable(self):
        # 默认 currentColor（前端用 CSS 文字色主题化，选中态描成强调色）；显式传色则落进 SVG。
        self.assertIn("currentColor", I.icon_svg("target"))
        self.assertIn("#B89A5E", I.icon_svg("target", color="#B89A5E"))

    def test_unknown_name_falls_back_not_crash(self):
        # 认不出的名字不崩、回退一个可辨识图元（与渲染层「回退 diamond」一致）。
        svg = I.icon_svg("no_such_icon_xyz")
        self.assertTrue(svg.startswith("<svg"))
        self.assertTrue(any(t in svg for t in ("<polyline", "<polygon", "<circle", "<rect", "<path")))

    def test_catalog_covers_all_icons(self):
        cat = I.ppt_icon_catalog()
        self.assertEqual(
            {e["name"] for e in cat}, set(I.all_names()),
            "目录必须覆盖且只含全部已注册图标",
        )

    def test_catalog_entries_well_formed(self):
        for e in I.ppt_icon_catalog():
            self.assertTrue(e["label"] and isinstance(e["label"], str), f"{e['name']} 要有中文标签")
            self.assertNotEqual(e["label"], e["name"], f"{e['name']} 的标签应是中文名、不能是英文 key")
            self.assertIn(e["group"], ("语义图标", "中性标记"), f"{e['name']} 分组不对：{e['group']}")
            self.assertTrue(e["svg"].startswith("<svg"), f"{e['name']} 应带内联 SVG")

    def test_neutral_markers_grouped_neutral(self):
        g = {e["name"]: e["group"] for e in I.ppt_icon_catalog()}
        for name in I._NEUTRAL_MARKERS:
            self.assertEqual(g[name], "中性标记", f"{name} 应归到中性标记组")
        # 抽查几个语义图标归到语义组
        for name in ("target", "growth", "shield", "user"):
            self.assertEqual(g[name], "语义图标", f"{name} 应归到语义图标组")

    def test_catalog_is_independent_copy(self):
        a = I.ppt_icon_catalog()
        a[0]["label"] = "改坏了"
        a.append({"name": "x"})
        b = I.ppt_icon_catalog()
        self.assertNotEqual(b[0]["label"], "改坏了", "目录应是独立副本、改不动内部")
        self.assertEqual({e["name"] for e in b}, set(I.all_names()), "第二次取仍是完整目录")


class TestIconUniformSize(unittest.TestCase):
    """图标**统一视觉大小**（用户 2026-07-13 截图实测：竖排要点卡的图标圈里各图标一大一小——signal 铺满、
    leaf 缩成小点）。修法＝画之前先量包围盒、再等比缩放 + 平移，让每枚图标的包围盒最长边都落到同一目标、居中。
    这里钉死：①几何层——每枚归一后最长边都 == _ICON_TARGET、中心都在 (0.5,0.5)；②只统一最长边、不拉伸长宽比；
    ③栅格层——真渲成 PNG 后各图标不透明像素足迹最长边彼此接近（不再一枚铺满一枚缩成小点）。防回退成旧观感。"""

    def test_every_glyph_normalized_to_uniform_bbox(self):
        # 几何层精确契约：跑真代码路径 _draw_normalized(fn, 量盒)，每枚图标归一后包围盒最长边 == TARGET、居中 (0.5,0.5)。
        T = I._ICON_TARGET
        for name, fn in I._ICONS.items():
            probe = I._BBoxPen()
            I._draw_normalized(fn, probe)   # 归一化后把变换过的坐标喂进量盒
            box = probe.box()
            self.assertIsNotNone(box, f"{name} 归一后应有几何")
            bw, bh = box[2] - box[0], box[3] - box[1]
            self.assertAlmostEqual(max(bw, bh), T, places=6,
                                   msg=f"{name} 归一后包围盒最长边应 == {T}（各图标统一大小）")
            self.assertAlmostEqual((box[0] + box[2]) / 2, 0.5, places=6, msg=f"{name} 应水平居中")
            self.assertAlmostEqual((box[1] + box[3]) / 2, 0.5, places=6, msg=f"{name} 应垂直居中")

    def test_normalize_keeps_aspect_ratio_not_stretch(self):
        # 归一化只统一"最长边"、不拉伸长宽比：细高的温度计、扁宽的握手仍保持各自形状（另一边严格 < 最长边）。
        for name in ("thermometer", "handshake", "ruler", "bolt"):
            probe = I._BBoxPen()
            I._draw_normalized(I._ICONS[name], probe)
            box = probe.box()
            bw, bh = box[2] - box[0], box[3] - box[1]
            self.assertLess(min(bw, bh), max(bw, bh) - 1e-6,
                            f"{name} 本就长宽不等，归一化不该把它拉成正方（只等比缩放）")

    def test_degenerate_or_error_falls_back_not_lose_icon(self):
        # 稳健：量不到几何（空图）或归一化中途异常，都退回原样画、绝不丢图标。
        drawn = []

        class _Rec(I._BBoxPen):
            # 记录**任一种**真实图元（target 用的是圆环＋实心点，不是折线），别只盯 line。
            def line(self, pts, close=False):
                drawn.append(("line", len(pts)))
                super().line(pts, close=close)

            def circle(self, cx, cy, r, width=None):
                drawn.append(("circle", r))
                super().circle(cx, cy, r, width=width)

            def disc(self, cx, cy, r):
                drawn.append(("disc", r))
                super().disc(cx, cy, r)

            def arc(self, cx, cy, r, a0, a1):
                drawn.append(("arc", r))
                super().arc(cx, cy, r, a0, a1)

            def fill_poly(self, pts):
                drawn.append(("fill_poly", len(pts)))
                super().fill_poly(pts)

            def bar(self, x0, y0, x1, y1):
                drawn.append(("bar", 0))
                super().bar(x0, y0, x1, y1)

        # 空图标函数（什么都不画）→ box() 为 None → _draw_normalized 直接原样调用 fn（不崩、不画）。
        I._draw_normalized(lambda k: None, _Rec())
        self.assertEqual(drawn, [], "空图标不该画出东西、也不该崩")
        # 正常图标仍照画（回归护栏）。
        I._draw_normalized(I._ICONS["target"], _Rec())
        self.assertTrue(drawn, "正常图标归一化后应真画出图元")

    @unittest.skipUnless(I.available(), "需要 PIL 才能栅格化 PNG")
    def test_rasterized_icons_have_uniform_footprint(self):
        # 栅格层端到端：真画成 PNG 后，各图标不透明像素包围盒最长边应彼此接近（旧 bug 时铺满 0.84 与只占 0.44
        # 会差出近一倍 ≈ 88px）。给足容差吸收描边圆头 / 抗锯齿的少量差异，但仍远小于旧版参差。
        import io

        from PIL import Image

        size = 220
        maxdims = []
        for name in I.all_names():
            png = I.icon_png(name, color="B89A5E", size=size)
            im = Image.open(io.BytesIO(png)).convert("RGBA")
            bbox = im.getchannel("A").getbbox()
            self.assertIsNotNone(bbox, f"{name} 应真渲出不透明像素")
            maxdims.append(max(bbox[2] - bbox[0], bbox[3] - bbox[1]))
        spread = max(maxdims) - min(maxdims)
        self.assertLessEqual(
            spread, int(size * 0.18),
            f"各图标栅格足迹最长边差异应很小（统一大小）：实测 {min(maxdims)}~{max(maxdims)}px、差 {spread}px",
        )


if __name__ == "__main__":
    unittest.main()
