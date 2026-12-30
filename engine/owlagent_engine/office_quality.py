"""Office 成品的真实渲染与自动质检。

LibreOffice 负责 Office → PDF；Poppler 负责页数、文字和逐页图片。
自动结果是给模型和用户的核对证据，不等同于人工审美验收。
"""
from __future__ import annotations

import io
import re
import tempfile
import zipfile
from contextlib import closing
from pathlib import Path

import numpy as np
from PIL import Image

from . import office_runtime as office


def _issue(page: int, kind: str, message: str) -> dict[str, object]:
    return {"page": page, "kind": kind, "message": message, "severity": "warning"}


def _rgb(value) -> tuple[int, int, int]:
    if isinstance(value, str):
        value = value.strip().lstrip("#")
        if len(value) == 6 and all(c in "0123456789abcdefABCDEF" for c in value):
            return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4))
    if isinstance(value, (tuple, list)) and len(value) >= 3:
        return tuple(max(0, min(255, int(v))) for v in value[:3])
    return (0, 0, 0)


def luminance(value) -> float:
    channels = np.asarray(_rgb(value), dtype=float) / 255.0
    linear = np.where(channels <= 0.04045, channels / 12.92, ((channels + 0.055) / 1.055) ** 2.4)
    return float(np.dot(linear, [0.2126, 0.7152, 0.0722]))


def contrast_ratio(first, second) -> float:
    a, b = luminance(first), luminance(second)
    return round((max(a, b) + 0.05) / (min(a, b) + 0.05), 3)


def _dominant(image: Image.Image) -> tuple[int, int, int]:
    small = image.convert("RGB").copy()
    small.thumbnail((96, 96), Image.Resampling.LANCZOS)
    if small.width < 1 or small.height < 1:
        return (255, 255, 255)
    quantized = small.quantize(colors=4, method=Image.Quantize.MEDIANCUT)
    colors = quantized.getcolors() or []
    if not colors:
        return tuple(quantized.convert("RGB").getpixel((0, 0)))
    _count, index = max(colors, key=lambda item: item[0])
    palette = quantized.getpalette() or []
    return tuple(palette[index * 3:index * 3 + 3]) if len(palette) >= index * 3 + 3 else (0, 0, 0)


def _dominant_foreground(image: Image.Image) -> tuple[int, int, int] | None:
    rgba = np.asarray(image.convert("RGBA"))
    if rgba.size == 0:
        return None
    pixels = rgba[:, :, :3][rgba[:, :, 3] > 32]
    if not len(pixels):
        return None
    reduced = (pixels // 16).astype(np.uint8)
    _values, counts = np.unique(reduced, axis=0, return_counts=True)
    dominant = _values[int(np.argmax(counts))]
    original = pixels[(reduced == dominant).all(axis=1)]
    return tuple(int(round(float(v))) for v in original.mean(axis=0))


def _pixel_box(image: Image.Image, box, slide_width: int, slide_height: int) -> tuple[int, int, int, int]:
    left, top, width, height = box
    x0 = max(0, min(image.width - 1, int(left / slide_width * image.width)))
    y0 = max(0, min(image.height - 1, int(top / slide_height * image.height)))
    x1 = max(x0 + 1, min(image.width, int((left + width) / slide_width * image.width)))
    y1 = max(y0 + 1, min(image.height, int((top + height) / slide_height * image.height)))
    return x0, y0, x1, y1


def _crop(image: Image.Image, box, slide_width: int, slide_height: int) -> Image.Image:
    return image.crop(_pixel_box(image, box, slide_width, slide_height))


def _surrounding_background(image: Image.Image, box, slide_width: int, slide_height: int):
    x0, y0, x1, y1 = _pixel_box(image, box, slide_width, slide_height)
    pad = max(4, min(24, int(min(image.width, image.height) * 0.02)))
    rx0, ry0 = max(0, x0 - pad), max(0, y0 - pad)
    rx1, ry1 = min(image.width, x1 + pad), min(image.height, y1 + pad)
    area = np.asarray(image.crop((rx0, ry0, rx1, ry1)).convert("RGB"))
    mask = np.ones(area.shape[:2], dtype=bool)
    mask[y0 - ry0:y1 - ry0, x0 - rx0:x1 - rx0] = False
    pixels = area[mask]
    if not len(pixels):
        return None
    return _dominant(Image.fromarray(pixels.reshape((-1, 1, 3)), "RGB"))


def _page_has_ink(path: Path) -> bool:
    with Image.open(path) as image:
        gray = image.convert("L")
        gray.thumbnail((160, 160), Image.Resampling.BILINEAR)
        pixels = np.asarray(gray)
        return bool(np.mean(pixels < 245) > 0.001)


def _page_findings(pages: list[list[str]], images: list[Path], *, offset: int = 0) -> list[dict[str, object]]:
    findings: list[dict[str, object]] = []
    for local_index, lines in enumerate(pages):
        index = offset + local_index
        text = " ".join(lines).strip()
        if not text:
            if not _page_has_ink(images[local_index]):
                findings.append(_issue(index + 1, "blank-page", "空白页（无文字且页面图像接近全白）"))
            continue
        meaningful = [re.sub(r"\s+", "", line) for line in lines if re.sub(r"\s+", "", line)]
        if index > 0 and len(meaningful) <= 2 and len("".join(meaningful)) <= 40:
            findings.append(_issue(index + 1, "orphan-page", "疑似孤行页或过渡页：少量文字单独占页，请确认是否应与前页合并"))
    return findings


def _font_color(run) -> str | None:
    try:
        value = run.font.color.rgb
        return str(value) if value else None
    except Exception:  # noqa: BLE001
        return None


def _ppt_findings(data: bytes | str | Path, images: list[Path]) -> tuple[list[dict[str, object]], dict[str, int]]:
    from pptx import Presentation

    prs = Presentation(io.BytesIO(data) if isinstance(data, bytes) else data)
    findings: list[dict[str, object]] = []
    unmeasured = {"fontSizes": 0, "fontColors": 0}
    for index, slide in enumerate(prs.slides):
        rendered = images[index]
        with Image.open(rendered) as page_image:
            for shape in slide.shapes:
                background = _dominant(_crop(page_image, (shape.left, shape.top, shape.width, shape.height), prs.slide_width, prs.slide_height))
                if getattr(shape, "has_text_frame", False):
                    small_sizes: list[str] = []
                    low_contrast: list[str] = []
                    for paragraph in shape.text_frame.paragraphs:
                        for run in paragraph.runs:
                            if not (run.text or "").strip():
                                continue
                            size = run.font.size.pt if run.font.size is not None else None
                            if size is None:
                                unmeasured["fontSizes"] += 1
                            elif size < 11:
                                small_sizes.append(f"{size:g}pt")
                            color = _font_color(run)
                            if color is None:
                                unmeasured["fontColors"] += 1
                                continue
                            ratio = contrast_ratio(color, background)
                            floor = 3.0 if size is not None and size >= 18 else 4.5
                            if ratio < floor:
                                low_contrast.append(f"{color} / 对比度 {ratio:.2f}")
                    if small_sizes:
                        findings.append(_issue(index + 1, "small-font", f"小字号：{ '、'.join(sorted(set(small_sizes))) }"))
                    if low_contrast:
                        findings.append(_issue(index + 1, "text-contrast", "文字与背景对比不足：" + "、".join(low_contrast[:3])))
                name = str(getattr(shape, "name", "") or "").lower()
                description = ""
                try:
                    description = str(shape._element.nvPicPr.cNvPr.get("descr") or "").lower()
                except Exception:  # noqa: BLE001
                    pass
                if "logo" not in name and "logo" not in description:
                    continue
                background = _surrounding_background(
                    page_image, (shape.left, shape.top, shape.width, shape.height), prs.slide_width, prs.slide_height
                )
                if background is None:
                    findings.append(_issue(index + 1, "logo-background-unmeasured", "无法确定 LOGO 外围底色，请人工复核对比度"))
                    continue
                try:
                    with Image.open(io.BytesIO(shape.image.blob)) as logo_image:
                        foreground = _dominant_foreground(logo_image)
                    if foreground is not None:
                        ratio = contrast_ratio(foreground, background)
                        if ratio < 1.8:
                            findings.append(_issue(index + 1, "logo-contrast", f"LOGO 与底色对比度仅 {ratio:.2f}，可能融进背景"))
                except Exception:  # noqa: BLE001
                    continue
    return findings, unmeasured


def _valid_ooxml(data, suffix: str) -> bool:
    expected = "word/document.xml" if suffix == "docx" else "ppt/presentation.xml"
    try:
        with zipfile.ZipFile(io.BytesIO(data) if isinstance(data, bytes) else data) as archive:
            names = set(archive.namelist())
            return "[Content_Types].xml" in names and expected in names
    except (zipfile.BadZipFile, OSError):
        return False


def inspect_office_bytes(data: bytes | str | Path, suffix: str, *, headings=None, toc_title: str = "目录", out_dir=None) -> dict[str, object]:
    suffix = str(suffix).lower().lstrip(".")
    if suffix not in ("docx", "pptx"):
        return {"ok": False, "status": "error", "error": "渲染质检只支持 .docx / .pptx", "issues": []}
    disk_source = Path(data).resolve() if isinstance(data, (str, Path)) else None
    if disk_source is not None and not disk_source.is_file():
        return {"ok": False, "status": "error", "kind": suffix, "error": f"文件不存在或不是文件：{data}", "issues": []}
    if not data:
        return {"ok": False, "status": "error", "error": "文件为空", "issues": []}
    if not _valid_ooxml(disk_source or data, suffix):
        return {"ok": False, "status": "error", "kind": suffix, "error": "不是有效的 OOXML 文件（缺少必要的文档部件）", "issues": []}
    if out_dir is None:
        holder = tempfile.TemporaryDirectory(prefix="owl-office-quality-")
        work = Path(holder.name)
    else:
        holder = None
        work = Path(out_dir)
        work.mkdir(parents=True, exist_ok=True)
    try:
        source = disk_source or work / ("source." + suffix)
        if disk_source is None:
            source.write_bytes(data)
        pdf = office.convert_to_pdf(source, work, timeout=150)
        count = int(office.pdf_info(pdf)["pages"])
        pages = office.pdf_text_pages(pdf)[:count]
        temporary = suffix == "docx" and out_dir is None
        issues = []
        images = []
        with closing(office.pdf_page_batches(pdf, work / "pages", count, dpi=110, temporary=temporary)) as batches:
            for offset, batch in batches:
                end = offset + len(batch)
                pages.extend([] for _ in range(end - len(pages)))
                issues.extend(_page_findings(pages[offset:end], batch, offset=offset))
                if not temporary:  # PPTX 后续还需逐页检查元素，指定输出目录时要保留 PNG。
                    images.extend(batch)
        unmeasured = {"fontSizes": 0, "fontColors": 0}
        if suffix == "pptx":
            extra, unmeasured = _ppt_findings(source, images)
            issues.extend(extra)
        page_map = {}
        if headings:
            from .docgen import _map_headings_to_pages

            normalized = [[re.sub(r"\s+", "", line) for line in page] for page in pages]
            page_map = _map_headings_to_pages(normalized, headings, toc_title)
        issues.sort(key=lambda item: (int(item["page"]), str(item["kind"])))
        result = {
            "ok": True,
            "status": "warn" if issues or any(unmeasured.values()) else "passed",
            "kind": suffix,
            "pages": count,
            "pageMap": page_map,
            "issues": issues,
            "unmeasured": unmeasured,
            "scope": "真实 PDF 渲染 + 文本/图像启发式检查，不替代人工逐页审阅",
        }
        if out_dir is not None:
            result["pdf"] = str(pdf)
            result["images"] = [str(path) for path in images]
        return result
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "status": "error", "kind": suffix, "error": str(exc)[:500], "issues": []}
    finally:
        if holder is not None:
            holder.cleanup()


def inspect_office_path(path: str | Path, suffix: str = "", **kwargs) -> dict[str, object]:
    source = Path(path)
    return inspect_office_bytes(source, suffix or source.suffix, **kwargs)


def quality_note(report: dict[str, object]) -> str:
    if not report.get("ok"):
        return f"（渲染质检未完成：{report.get('error') or '原因未知'}；文件已生成，请人工打开核对。）"
    parts = [f"实际 {report.get('pages')} 页"]
    issues = list(report.get("issues") or [])
    if issues:
        parts.append("；".join(f"第 {item['page']} 页{item['message']}" for item in issues[:3]))
        if len(issues) > 3:
            parts.append(f"另有 {len(issues) - 3} 处提示")
    unmeasured = report.get("unmeasured") or {}
    unknown = sum(int(value or 0) for value in unmeasured.values())
    if unknown:
        parts.append(f"{unknown} 处字体属性需人工复核")
    if len(parts) == 1:
        parts.append("空白页、孤行页自动检查未发现异常" if report.get("kind") == "docx" else "空白页、孤行页、小字号、文字与 LOGO 对比度自动检查未发现异常")
    return "（" + "；".join(parts) + "。自动检查不替代人工审阅。）"
