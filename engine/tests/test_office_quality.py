# -*- coding: utf-8 -*-
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import office_quality as quality  # noqa: E402

class TestOfficeQualityRules(unittest.TestCase):
    def test_contrast_and_foreground(self):
        from PIL import Image

        self.assertEqual(quality.contrast_ratio("000000", "FFFFFF"), 21.0)
        transparent = Image.new("RGBA", (2, 1))
        transparent.putdata([(255, 255, 255, 0), (20, 30, 40, 255)])
        self.assertEqual(quality._dominant_foreground(transparent), (20, 30, 40))

    def test_blank_image_only_and_orphan_pages(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            white = Path(tmp) / "white.png"
            ink = Path(tmp) / "ink.png"
            Image.new("RGB", (40, 40), "white").save(white)
            Image.new("RGB", (40, 40), "navy").save(ink)
            issues = quality._page_findings([[], [], ["尾"]], [white, ink, white])
            kinds = [item["kind"] for item in issues]
            self.assertEqual(kinds, ["blank-page", "orphan-page"])

    def test_private_docx_pages_match_exported_pixels_and_issue_numbers(self):
        from hashlib import sha256
        from unittest import mock
        from docx import Document
        from PIL import Image
        from reportlab.pdfgen import canvas

        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "sample.docx"
            Document().save(source)
            pdf = source.with_suffix(".pdf")
            writer = canvas.Canvas(str(pdf), pagesize=(180, 230))
            for page in range(1, 12):
                if page <= 9:
                    writer.drawString(12, 140, f"Page {page}")
                elif page == 10:
                    writer.setPageSize((230, 180))
                    writer.setFillColorRGB(.2, .6, .8)
                    writer.rect(20, 50, 120, 80, fill=1)
                writer.showPage()
            writer.save()
            # 第 9 页正好是下一批的第一页，不能豁免孤行。最后一页缺少文本记录，仍须检查图片。
            lines = [["标题"]] + [["正文" * 25] for _ in range(7)] + [["尾"], []]
            hashes, batches = [], []
            findings = quality._page_findings

            def inspect(pages, images, *, offset=0):
                if batches:
                    self.assertFalse(batches[-1][0].exists(), "检查下一批前应已清理上一批")
                batches.append(images)
                for path in images:
                    with Image.open(path) as image:
                        hashes.append((image.size, sha256(image.convert("RGB").tobytes()).digest()))
                return findings(pages, images, offset=offset)

            with mock.patch.object(quality.office, "convert_to_pdf", return_value=pdf), \
                    mock.patch.object(quality.office, "pdf_text_pages", side_effect=lambda _: lines.copy()), \
                    mock.patch.object(quality, "_page_findings", side_effect=inspect):
                exported = quality.inspect_office_path(source, out_dir=Path(tmp) / "export")
                self.assertTrue(exported["ok"], exported)
                self.assertEqual([(i["page"], i["kind"]) for i in exported["issues"]],
                                 [(9, "orphan-page"), (11, "blank-page")])
                self.assertEqual(exported.pop("pdf"), str(pdf))
                self.assertTrue(all(Path(p).is_file() and p.endswith(".png") for p in exported.pop("images")))
                expected = hashes.copy()
                self.assertEqual(len(expected), 11)
                hashes.clear()
                batches.clear()
                private = quality.inspect_office_path(source)
                self.assertEqual(private, exported)
                self.assertEqual(hashes, expected)
                self.assertFalse(batches[-1][0].exists())
                if all(quality.office.poppler_tool(tool, required=False) for tool in ("pdfinfo", "pdftoppm")):
                    self.assertEqual([len(batch) for batch in batches], [8, 3])
                    self.assertTrue(all(p.suffix == ".ppm" for batch in batches for p in batch))
                else:
                    self.assertEqual([len(batch) for batch in batches], [11])

    def test_private_pptx_keeps_all_pngs_for_shape_checks(self):
        from unittest import mock

        images = [Path(f"page-{index}.png") for index in range(1, 10)]
        with mock.patch.object(quality, "_valid_ooxml", return_value=True), \
                mock.patch.object(quality.office, "convert_to_pdf", return_value=Path("sample.pdf")), \
                mock.patch.object(quality.office, "pdf_info", return_value={"pages": 9}), \
                mock.patch.object(quality.office, "pdf_text_pages", return_value=[["正文" * 25]] * 9), \
                mock.patch.object(quality.office, "_ppm_batch_size", side_effect=AssertionError("PPTX 不分批")), \
                mock.patch.object(quality.office, "pdf_page_images", return_value=images), \
                mock.patch.object(quality, "_ppt_findings", return_value=([], {})) as checks:
            report = quality.inspect_office_bytes(b"pptx", "pptx")
            self.assertTrue(report["ok"], report)
            self.assertEqual(checks.call_args.args[1], images)

    def test_failure_is_not_a_pass(self):
        report = quality.inspect_office_bytes(b"not an office file", "docx")
        self.assertFalse(report["ok"])
        self.assertIn("未完成", quality.quality_note(report))

    def test_large_existing_file_uses_path_without_reading_all_bytes(self):
        from docx import Document
        from PIL import Image
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "large.docx"
            doc = Document()
            doc.add_paragraph("正文")
            doc.save(source)
            import zipfile
            with zipfile.ZipFile(source, "a", compression=zipfile.ZIP_STORED) as archive:
                with archive.open("padding.bin", "w") as stream:
                    for _ in range(65):
                        stream.write(b"\0" * (1024 * 1024))
            white = Path(tmp) / "white.png"
            Image.new("RGB", (40, 40), "white").save(white)

            def converted(_source, out_dir, **_kwargs):
                pdf = Path(out_dir) / "large.pdf"
                pdf.write_bytes(b"%PDF-1.4")
                return pdf

            with mock.patch.object(Path, "read_bytes", side_effect=AssertionError("不应整份读入")), mock.patch.object(
                quality.office, "convert_to_pdf", side_effect=converted
            ) as convert, mock.patch.object(quality.office, "pdf_info", return_value={"pages": 1}), mock.patch.object(
                quality.office, "pdf_text_pages", return_value=[["正文"]]
            ), mock.patch.object(quality.office, "pdf_page_images", return_value=[white]):
                report = quality.inspect_office_path(source, out_dir=Path(tmp) / "result")
            self.assertTrue(report["ok"], report)
            self.assertEqual(convert.call_args.args[0], source)
            self.assertGreater(source.stat().st_size, 64 * 1024 * 1024)

    def test_inspect_tool_keeps_alias_and_does_not_read_whole_file(self):
        from unittest import mock
        from owlagent_engine import officeinspect

        report = {"ok": True, "kind": "docx", "pages": 1, "issues": [], "unmeasured": {}}
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "large.docx"
            with source.open("wb") as stream:
                stream.truncate(65 * 1024 * 1024 + 1)
            with mock.patch.object(officeinspect.fsafety, "resolve_in_root", return_value=source), mock.patch.object(
                Path, "read_bytes", side_effect=AssertionError("不应整份读入")
            ), mock.patch("owlagent_engine.office_quality.inspect_office_path", return_value=report) as inspect_path:
                result = officeinspect.tool_inspect_document({"source_path": str(source)})
            inspect_path.assert_called_once_with(source, "docx")
            self.assertEqual(result["side"]["inspection"]["pages"], 1)

    def test_logo_contrast_uses_page_surroundings_not_logo_itself(self):
        import io
        from PIL import Image
        from pptx import Presentation
        from pptx.util import Inches

        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        for index, color in enumerate(((31, 56, 100), (255, 255, 255))):
            image = io.BytesIO()
            Image.new("RGBA", (32, 32), color + (255,)).save(image, format="PNG")
            image.seek(0)
            picture = slide.shapes.add_picture(image, Inches(1), Inches(1 + index * 3), width=Inches(1), height=Inches(1))
            picture.name = "LOGO"
        data = io.BytesIO()
        prs.save(data)
        with tempfile.TemporaryDirectory() as tmp:
            rendered = Path(tmp) / "page.png"
            Image.new("RGB", (1467, 825), "white").save(rendered)
            issues, _unmeasured = quality._ppt_findings(data.getvalue(), [rendered])
        hits = [item for item in issues if item["kind"] == "logo-contrast"]
        self.assertEqual(len(hits), 1, f"深色 LOGO 不应误报，白色 LOGO 必须报警：{issues}")
        self.assertIn("1.00", hits[0]["message"])

    def test_native_ppt_cover_logo_is_discoverable(self):
        import io
        from unittest import mock
        from PIL import Image
        from pptx import Presentation
        from owlagent_engine import ppt_assets, pptxgen

        image = io.BytesIO()
        Image.new("RGBA", (32, 32), (255, 255, 255, 255)).save(image, format="PNG")
        with mock.patch.object(ppt_assets, "logo_bytes", return_value=image.getvalue()):
            data = pptxgen.markdown_to_pptx("检查", "## 内容\n- 要点", with_images=False, cover_logo=True)
        prs = Presentation(io.BytesIO(data))
        self.assertEqual(sum(shape.name == "LOGO" for shape in prs.slides[0].shapes), 1)


if __name__ == "__main__":
    unittest.main()
