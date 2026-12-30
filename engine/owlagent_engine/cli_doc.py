# -*- coding: utf-8 -*-
"""文档域子命令族（2026-08-23 从 cli.py 等价拆出·方案 4.10 延续）：
docgen（markdown→docx/xlsx 落地）/ docedit（文档就地编辑·替换 LOGO 图等）/ videoparse（分享链接解析）/
extractdir（目录文字抽取）。零 cli 全局、零测试钉面（扫描先行确认）。build_parser 分发表与既有测试零改动——
cli.py 在 def main 前原样再导出。
"""
import argparse  # noqa: F401
import base64
import json
import sys

from .cli_studio import _emit  # 事件输出同一处
# replace_docx_image/parse_share 用点内惰性 import（2026-08-30 冷启动收口：顶层会拖 videodl→urllib.request 一整链）


def cmd_docgen(_args: argparse.Namespace) -> None:
    """文档生成：从 stdin 读 {format, title, markdown, brandStyle?, mediaAccess?}，生成真文件，输出 {type:file, b64} 后 done。

    使用 python-docx / openpyxl 生成文档。支持 format=docx（Word）/xlsx（Excel）。
    brandStyle（模块 E·§7.3）：开启时按品牌色/字体/页眉 LOGO/页脚品牌线/水印出稿；缺省/关闭 ＝逐字节零回归。
    """
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import docimages as _di
    _di.set_media_access(req.get("mediaAccess"))
    fmt = (req.get("format") or "docx").lower()
    if fmt in ("excel", "xls"):
        fmt = "xlsx"
    title = req.get("title") or ""
    md = req.get("markdown") or req.get("content") or ""
    # 品牌风格（模块 E·§7.3「出文档」）：导出也是出稿入口，与对话里 make_document 同口径，
    # 在 doc_output() 区间一处取设计令牌 _brand_tok（颜色/字体/页眉 LOGO/页脚品牌线/水印），各生成器只消费。
    # 后端把 brandStyle 随请求下发（旧版/主题关且水印关 → doc_tokens() 返回 None ＝逐字节零回归）。
    # /export 是直接下载、无模型正文通道，故只套样式、不发「注入即声明」那一行（与对话里 make_document 的声明分流）。
    from . import brandstyle as _bs
    _bs.set_brand_style(req.get("brandStyle"))
    # 文档格式（记忆面板「文档格式」页签）：字号/行距/段距/首行缩进/目录/页边距/禁斜体；未开启＝全走出厂版式、零回归。
    from . import docformat as _df
    _df.set_doc_format(req.get("docFormat"))
    with _bs.doc_output():
        _brand_tok = _bs.doc_tokens()
    from .docgen import markdown_to_docx, markdown_to_xlsx  # 延迟导入（顶层不背·见文件头说明）

    try:
        if fmt == "docx":
            data, ext, mime = markdown_to_docx(title, md, brand=_brand_tok), "docx", \
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        elif fmt == "xlsx":
            data, ext, mime = markdown_to_xlsx(title, md, brand=_brand_tok), "xlsx", \
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        else:
            _emit({"type": "error", "error": f"暂不支持的导出格式：{fmt}"})
            return
        _emit(
            {
                "type": "file",
                "name": req.get("name") or (title.strip() if title.strip() else "文档"),
                "mime": mime,
                "ext": ext,
                "b64": base64.b64encode(data).decode("ascii"),
            }
        )
        _emit({"type": "done"})
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": str(e)})



def cmd_docedit(_args: argparse.Namespace) -> None:
    """文档原地编辑：从 stdin 读 {op, docx_b64, image_b64, target?, name?}，对**已有** docx 做最小侵入编辑，
    输出 {type:file, b64} 后 done。当前 op=replace_image（替换一张图，典型场景：换 LOGO）——其它内容一字不动。
    """
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    op = (req.get("op") or "replace_image").lower()
    try:
        docx_b64 = req.get("docx_b64") or ""
        if not docx_b64:
            _emit({"type": "error", "error": "缺少 docx_b64（原文档）"})
            return
        docx_bytes = base64.b64decode(docx_b64)
        if op == "replace_image":
            image_b64 = req.get("image_b64") or ""
            if not image_b64:
                _emit({"type": "error", "error": "缺少 image_b64（新图片）"})
                return
            from .docedit import replace_docx_image

            res = replace_docx_image(docx_bytes, base64.b64decode(image_b64), req.get("target"))
            if not res.get("ok"):
                _emit({"type": "error", "error": res.get("error") or "替换失败"})
                return
            _emit(
                {
                    "type": "file",
                    "name": req.get("name") or "文档",
                    "mime": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    "ext": "docx",
                    "member": res.get("member"),
                    "b64": base64.b64encode(res["docx"]).decode("ascii"),
                }
            )
            _emit({"type": "done"})
        else:
            _emit({"type": "error", "error": f"暂不支持的编辑操作：{op}"})
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": str(e)})


def cmd_videoparse(_args: argparse.Namespace) -> None:
    """短视频**无水印解析**：从 stdin 读 {link}（分享文案/链接）→ 输出 {type:videoinfo, url, title, ...} 后 done。
    只解析无水印直链、**不下载**（视频上百 MB，下载交后端流式落盘，不塞引擎 stdout）。
    """
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    link = req.get("link") or req.get("text") or ""
    from .videodl import parse_share

    res = parse_share(link)
    if not res.get("ok"):
        _emit({"type": "error", "error": res.get("error") or "解析失败"})
        return
    _emit({"type": "videoinfo", **res})
    _emit({"type": "done"})


def cmd_extractdir(_args: argparse.Namespace) -> None:
    """批量提取本机文件夹（篇18·文件夹→知识库的提取这一环）：从 stdin 读 {dir, batch_chars?, max_file_mb?}，
    **流式遍历 + 逐个抽正文（Word/Excel/PPT/PDF/文本）+ 按上下文长度切批**，把 start/progress/batch/done
    事件逐条 JSONL 吐到 stdout（供后端长任务边收边整理入知识库）。敏感/二进制/音视频/噪声目录自动跳过；
    **图片（jpg/png 等）交识图模型逐字转录入库**（长图自动分段；单次封顶 120 张、超限如实报数，没识图模型如实报因）。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    folder = (req.get("dir") or req.get("path") or "").strip()
    if not folder:
        _emit({"type": "error", "error": "没给文件夹路径"})
        return
    from . import batchextract

    try:
        batchextract.walk_and_extract(
            folder,
            batch_chars=int(req.get("batch_chars") or 120000),
            max_file_mb=int(req.get("max_file_mb") or 300),
            on_event=_emit,
            skip_files=int(req.get("skip_files") or 0),
            include_system=bool(req.get("include_system")),
        )
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": f"批量提取出错：{e}"})
