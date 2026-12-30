from . import fsafety
from .officeinspect_spec import INSPECT_DOCUMENT_SPEC as _INSPECT_DOCUMENT_SPEC
from .office_quality import inspect_office_bytes, quality_note

__all__ = [
    "INSPECT_DOCUMENT_SPEC",
    "inspect_office_bytes",
    "quality_note",
    "tool_inspect_document",
]


def tool_inspect_document(args):
    """只读检查 Word/PPT：实际页数、目录页码、空白/孤行页、字号与对比度。"""
    raw = str(args.get("path") or args.get("source_path") or "").strip()
    if not raw:
        return "请提供要检查的 .docx / .pptx 文件路径（path）。"
    try:
        source = fsafety.resolve_in_root(raw)
    except Exception as exc:  # noqa: BLE001
        return f"文件路径不允许读取：{exc}"
    if not source.is_file():
        return f"文件不存在或不是文件：{raw}"
    suffix = source.suffix.lower().lstrip(".")
    if suffix not in ("docx", "pptx"):
        return "渲染质检只支持 .docx / .pptx；Excel 请用 openpyxl 读回，PDF 请用既有读取工具。"
    from .office_quality import inspect_office_path

    report = inspect_office_path(source, suffix)
    lines = [f"【Office 渲染质检】{source.name}", quality_note(report)]
    if report.get("pageMap"):
        lines.append("目录页码：" + "；".join(f"{title}＝第 {page} 页" for title, page in report["pageMap"].items()))
    if report.get("scope"):
        lines.append(str(report["scope"]))
    return {"text": "\n".join(lines), "side": {"inspection": report}}


INSPECT_DOCUMENT_SPEC = {**_INSPECT_DOCUMENT_SPEC, "execute": tool_inspect_document}
