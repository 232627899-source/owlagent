from __future__ import annotations

import argparse
import json
import sys

from .cli_studio import _emit
from .videoformat import VideoFormatError, apply_video_format


def cmd_video_format(_args: argparse.Namespace) -> None:
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    try:
        result = apply_video_format(
            str(req.get("srcPath") or ""),
            str(req.get("outPath") or ""),
            req.get("format"),
            req.get("logoB64"),
            bool(req.get("applyDimensions")),
        )
        _emit({"type": "result", "data": result})
    except (VideoFormatError, ValueError, TypeError) as exc:
        _emit({"type": "error", "error": str(exc)})
    except Exception as exc:
        _emit({"type": "error", "error": "视频格式处理失败：" + str(exc)[:400]})
