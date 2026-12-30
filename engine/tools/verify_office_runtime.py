#!/usr/bin/env python3
"""真实 Office 运行时验收：逐场景生成、转换、检查并保留证据。"""
from __future__ import annotations

import argparse
import base64
import io
import json
import os
import re
import sys
import tempfile
import zipfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from owlagent_engine import docformat, docgen, office_quality, office_runtime, tools  # noqa: E402


def check_word_toc_and_blank_orphan(root: Path):
    from docx import Document

    out = root / "word-blank-orphan"
    doc = Document()
    doc.add_heading("第一章 入职要求", level=1)
    doc.add_paragraph("先讲为什么，再讲怎么做。")
    doc.add_page_break()
    doc.add_page_break()
    doc.add_heading("第二章 客户沟通", level=1)
    doc.add_paragraph("记录客户需求。")
    doc.add_page_break()
    doc.add_paragraph("尾")
    data = io.BytesIO()
    doc.save(data)
    report = office_quality.inspect_office_bytes(data.getvalue(), "docx", out_dir=out)
    if not report["ok"]:
        raise AssertionError(report.get("error"))
    kinds = {item["kind"] for item in report["issues"]}
    if report["pages"] < 3 or not {"blank-page", "orphan-page"} <= kinds:
        raise AssertionError(f"空白/孤行页没有全部识别：{report}")
    if not Path(report["pdf"]).is_file() or not all(Path(image).is_file() for image in report["images"]):
        raise AssertionError("PDF 或逐页图片没有落盘")
    return f"实际 {report['pages']} 页，识别 {sorted(kinds)}"


def check_ppt_small_text_and_low_contrast_logo(root: Path):
    from PIL import Image
    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.util import Inches, Pt

    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    slide.background.fill.solid()
    slide.background.fill.fore_color.rgb = RGBColor(255, 255, 255)
    box = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(1))
    run = box.text_frame.paragraphs[0].add_run()
    run.text = "浅色小字"
    run.font.size = Pt(6)
    run.font.color.rgb = RGBColor(255, 255, 255)
    logo_io = io.BytesIO()
    Image.new("RGBA", (32, 32), (255, 255, 255, 255)).save(logo_io, format="PNG")
    logo_io.seek(0)
    picture = slide.shapes.add_picture(logo_io, Inches(1), Inches(3), width=Inches(1), height=Inches(1))
    picture.name = "LOGO"
    data = io.BytesIO()
    prs.save(data)
    report = office_quality.inspect_office_bytes(data.getvalue(), "pptx", out_dir=root / "ppt-contrast")
    if not report["ok"]:
        raise AssertionError(report.get("error"))
    kinds = {item["kind"] for item in report["issues"]}
    if not {"small-font", "text-contrast", "logo-contrast"} <= kinds:
        raise AssertionError(f"PPT 缺陷没有全部识别：{kinds}")
    return f"实际 {report['pages']} 页，识别 {sorted(kinds)}"


def check_template_logo_quality(root: Path):
    from unittest import mock
    from PIL import Image
    from pptx import Presentation
    from owlagent_engine import deckgen, ppt_assets, pptxgen

    logo_io = io.BytesIO()
    Image.new("RGBA", (320, 100), (31, 56, 100, 255)).save(logo_io, format="PNG")
    logo = logo_io.getvalue()
    with mock.patch.object(ppt_assets, "logo_bytes", return_value=logo):
        native = pptxgen.markdown_to_pptx("模板检查", "## 内容\n- 要点", style="浅色", with_images=False, cover_logo=True)
    training = deckgen.generate("## 入职培训\n### 第一天\n- 先了解安全要求\n- 再熟悉工作流程", title="培训质检", logo_bytes=logo, timeout=180)
    if not training:
        raise AssertionError("培训课件模板没有生成 PPT")
    details = []
    for name, data in (("native-template", native), ("training-template", training)):
        source = root / f"{name}.pptx"
        source.write_bytes(data)
        prs = Presentation(io.BytesIO(data))
        if not any("logo" in shape.name.lower() for slide in prs.slides for shape in slide.shapes):
            raise AssertionError(f"{name} 的 LOGO 没有可识别标记")
        report = office_quality.inspect_office_path(source, out_dir=root / name)
        if not report["ok"]:
            raise AssertionError(report.get("error"))
        kinds = {item["kind"] for item in report["issues"]}
        if "logo-contrast" in kinds:
            raise AssertionError(f"{name} 的清晰 LOGO 被误报：{report['issues']}")
        details.append(f"{name}={report['pages']} 页")
    return "；".join(details) + "；LOGO 已识别且未误报对比度"


def check_toc_pages_written(root: Path):
    docformat.set_doc_format({
        "enabled": True,
        "toc": {"enabled": True, "levels": 2, "title": "目录", "autoPages": True},
        "cover": {"enabled": False},
        "background": {"enabled": False},
    })
    try:
        data = docgen.markdown_to_docx("手册", "# 第一章\n正文。\n## 第二章\n正文。")
    finally:
        docformat.reset_doc_format()
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        xml = archive.read("word/document.xml").decode("utf-8")
    for heading in ("第一章", "第二章"):
        if not re.search(heading + r"</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>\d+</w:t>", xml):
            raise AssertionError(f"{heading} 没有真实目录页码")
    (root / "toc.docx").write_bytes(data)
    return "目录页码已由 LibreOffice + Poppler 量出并写回"


def check_make_document(root: Path):
    old_root = os.environ.get("OWLAGENT_FS_ROOT")
    old_hint, old_pref = tools._USER_FORMAT_HINT, tools._DELIVERY_PREF
    os.environ["OWLAGENT_FS_ROOT"] = str(root)
    tools._USER_FORMAT_HINT = None
    tools._DELIVERY_PREF = None
    try:
        result = tools.tool_make_document({
            "title": "页数检查", "format": "docx", "target_pages": 1,
            "content": "# 第一章\n正文。\n## 第二章\n再写一段正文。",
        })
        event = result["side"]["file"]
        if not event["quality"]["pages"]:
            raise AssertionError("make_document 没带真实页数")
        if "自动检查不替代人工审阅" not in result["text"] or "页数对账" not in result["text"]:
            raise AssertionError("make_document 没带质检或页数对账回执")
        source = root / "检查.docx"
        source.write_bytes(base64.b64decode(event["b64"]))
        inspected = tools.tool_inspect_document({"path": str(source)})
        if not inspected["side"]["inspection"]["ok"]:
            raise AssertionError(inspected["text"])
        return f"make_document 实际 {event['quality']['pages']} 页；只读 inspect_document 可用"
    finally:
        tools._USER_FORMAT_HINT, tools._DELIVERY_PREF = old_hint, old_pref
        if old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = old_root


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts", default="")
    args = parser.parse_args()
    runtime = office_runtime.runtime_report()
    if not runtime["ready"]:
        raise SystemExit(f"Office 运行时不完整：{runtime}")
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    root = Path(args.artifacts) if args.artifacts else Path(tempfile.gettempdir()) / f"owlagent-office-quality-{stamp}"
    root.mkdir(parents=True, exist_ok=True)
    cases = [
        ("Word 空白页与孤行页", check_word_toc_and_blank_orphan),
        ("PPT 小字与低对比 LOGO", check_ppt_small_text_and_low_contrast_logo),
        ("原生与培训模板 LOGO 检查", check_template_logo_quality),
        ("目录真实页码回写", check_toc_pages_written),
        ("make_document 与只读检查", check_make_document),
    ]
    results = []
    for name, fn in cases:
        try:
            detail = fn(root)
            results.append({"name": name, "ok": True, "detail": detail})
        except Exception as exc:  # noqa: BLE001
            results.append({"name": name, "ok": False, "detail": str(exc)[:600]})
    summary = {
        "status": "passed" if all(item["ok"] for item in results) else "failed",
        "passed": sum(item["ok"] for item in results),
        "failed": sum(not item["ok"] for item in results),
        "artifacts": str(root),
        "checks": results,
    }
    (root / "report.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0 if summary["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
