from __future__ import annotations

import base64
import os
import subprocess
import tempfile

from . import screencut

_QUALITY = {
    "draft": ("veryfast", "23"),
    "standard": ("medium", "18"),
    "high": ("slow", "16"),
}


class VideoFormatError(RuntimeError):
    pass


def video_format_enabled(profile) -> bool:
    return isinstance(profile, dict) and profile.get("enabled") is True


def _dimensions(profile):
    try:
        width = int(profile.get("width") or 1920)
        height = int(profile.get("height") or 1080)
    except (TypeError, ValueError):
        return 1920, 1080
    return max(16, width - (width % 2)), max(16, height - (height % 2))


def _logo_overlay(profile, width: int, height: int) -> str:
    margin = max(0, int(profile.get("logoMargin") or 0))
    position = str(profile.get("logoPosition") or "bottom_right")
    if position == "top_left":
        return f"{margin}:{margin}"
    if position == "top_right":
        return f"{width}-w-{margin}:{margin}"
    if position == "bottom_left":
        return f"{margin}:{height}-h-{margin}"
    if position == "center":
        return f"({width}-w)/2:({height}-h)/2"
    return f"{width}-w-{margin}:{height}-h-{margin}"


def _edge_mask(image, threshold):
    import numpy as np

    pixels = np.asarray(image.convert("L"), dtype=np.float32)
    horizontal = np.zeros_like(pixels)
    vertical = np.zeros_like(pixels)
    horizontal[:, 1:] = np.abs(np.diff(pixels, axis=1))
    vertical[1:, :] = np.abs(np.diff(pixels, axis=0))
    return np.maximum(horizontal, vertical) >= threshold


def _expanded(mask):
    import numpy as np

    out = mask.copy()
    for axis in (0, 1):
        out |= np.roll(mask, 1, axis=axis)
        out |= np.roll(mask, -1, axis=axis)
    return out


def _logo_match_in_frame(frame, template, position, width_percent, margin=24):
    from PIL import Image

    width, height = frame.size
    margin = round(margin)
    template_width = max(12, round(width * width_percent / 100))
    best = 0.0
    for factor in (0.55, 0.8, 1.0, 1.4, 2.0):
        tw = max(12, round(template_width * factor))
        th = max(8, round(tw * template.height / template.width))
        if tw >= width or th >= height:
            continue
        candidate_template = template.resize((tw, th), Image.Resampling.LANCZOS)
        template_edges = _edge_mask(candidate_template, 4)
        template_count = int(template_edges.sum())
        if template_count < 12:
            import numpy as np

            template_edges = np.zeros((th, tw), dtype=bool)
            template_edges[[0, -1], :] = True
            template_edges[:, [0, -1]] = True
            template_count = int(template_edges.sum())
        expanded_template = _expanded(template_edges)
        solid_color = None
        if template_count <= 2 * (tw + th) - 4:
            import numpy as np

            rgba = np.asarray(candidate_template, dtype=np.float32)
            alpha = rgba[:, :, 3:4] / 255.0
            if alpha.sum() > 0:
                solid_color = (rgba[:, :, :3] * alpha).sum(axis=(0, 1)) / alpha.sum()
        if position == "top_left":
            x0, x1, y0, y1 = 0, round(width * 0.45) - tw, 0, height - th if th > height * 0.24 else round(height * 0.24) - th
        elif position == "top_right":
            x0, x1, y0, y1 = round(width * 0.55), width - tw, 0, height - th if th > height * 0.24 else round(height * 0.24) - th
        elif position == "bottom_left":
            x0, x1, y0, y1 = 0, round(width * 0.45) - tw, 0 if th > height * 0.34 else round(height * 0.66), height - th
        elif position == "bottom_right":
            x0, x1, y0, y1 = round(width * 0.55), width - tw, 0 if th > height * 0.34 else round(height * 0.66), height - th
        else:
            x0, x1, y0, y1 = round(width * 0.15), round(width * 0.85) - tw, round(height * 0.15), round(height * 0.85) - th
        for y in range(max(0, y0), max(0, y1) + 1, max(2, th // 8)):
            for x in range(max(0, x0), max(0, x1) + 1, max(2, tw // 16)):
                crop = frame.crop((x, y, x + tw, y + th))
                if solid_color is not None:
                    import numpy as np

                    similarity = 1.0 - float(np.abs(np.asarray(crop, dtype=np.float32) - solid_color).mean()) / 255.0
                    if similarity >= 0.92:
                        best = max(best, similarity)
                    continue
                crop_edges = _edge_mask(crop, 24)
                recall = float((template_edges & _expanded(crop_edges)).sum()) / template_count
                if recall < 0.65:
                    continue
                precision = float((expanded_template & crop_edges).sum()) / max(1, int(crop_edges.sum()))
                best = max(best, recall * 0.7 + precision * 0.3)
    return best


def _logo_already_present(ffmpeg, src, logo_path, profile) -> bool:
    from PIL import Image
    from . import procutil

    with tempfile.TemporaryDirectory(prefix="owl-logo-detect-") as tmp:
        proc = subprocess.run([
            ffmpeg, "-hide_banner", "-loglevel", "error", "-i", os.path.abspath(src),
            "-vf", "select='not(mod(n,150))',scale=960:-2", os.path.join(tmp, "frame-%03d.png"),
        ], **procutil.hidden_kwargs({"capture_output": True, "timeout": 180}))
        if proc.returncode != 0:
            raise VideoFormatError("LOGO 重复检测抽帧失败")
        samples = sorted(os.path.join(tmp, name) for name in os.listdir(tmp) if name.endswith(".png"))
        if not samples:
            raise VideoFormatError("LOGO 重复检测没有有效抽帧")
        with Image.open(logo_path) as source:
            template = source.convert("RGBA")
            alpha = template.getchannel("A")
            if alpha.getextrema()[0] < 250:
                bbox = alpha.getbbox()
                if bbox:
                    template = template.crop(bbox)
        for sample in samples:
            with Image.open(sample) as frame:
                score = _logo_match_in_frame(
                    frame.convert("RGB"), template,
                    str(profile.get("logoPosition") or "bottom_right"),
                    float(profile.get("logoWidthPercent") or 12),
                )
                if score >= 0.64:
                    return True
        return False


def _can_remux(ff, src, width, height, fps) -> bool:
    import json

    from . import procutil, videoqa

    try:
        proc = subprocess.run([
            videoqa._ffprobe_bin(ff), "-v", "error", "-show_streams", "-of", "json", os.path.abspath(src),
        ], **procutil.hidden_kwargs({"capture_output": True, "timeout": 60}))
        streams = json.loads(proc.stdout).get("streams") if proc.returncode == 0 else None
        videos = [s for s in streams or [] if s.get("codec_type") == "video"]
        audios = [s for s in streams or [] if s.get("codec_type") == "audio"]
        if len(videos) != 1 or any(s.get("codec_name") != "aac" for s in audios):
            return False
        video = videos[0]
        numerator, denominator = (str(video.get("avg_frame_rate") or "0/1") + "/1").split("/")[:2]
        denom_val = float(denominator)
        if denom_val == 0:
            return False
        source_fps = float(numerator) / denom_val
        rotation = [float(s.get("rotation") or 0) for s in video.get("side_data_list") or []]
        return (
            video.get("codec_name") == "h264"
            and video.get("pix_fmt") == "yuv420p"
            and (int(video.get("width")), int(video.get("height"))) == (width, height)
            and video.get("sample_aspect_ratio") in {None, "0:1", "1:1"}
            and abs(source_fps - fps) < 0.0001
            and all(value == 0 for value in rotation)
        )
    except (ValueError, TypeError, AttributeError, ZeroDivisionError, OSError, subprocess.TimeoutExpired):
        return False


def apply_video_format(src: str, out: str, profile, logo_b64: str | None = None, apply_dimensions: bool = False) -> dict:
    if not video_format_enabled(profile):
        raise VideoFormatError("视频格式未启用")
    if not src or not os.path.isfile(src):
        raise VideoFormatError("找不到要按视频格式输出的源视频")
    if os.path.abspath(src) == os.path.abspath(out):
        raise VideoFormatError("视频格式输出不能覆盖源文件")
    ff = screencut._ffmpeg_bin()
    if not screencut.ffmpeg_usable(ff):
        raise VideoFormatError("本机没有可用的 ffmpeg，无法按视频格式输出")
    width, height = _dimensions(profile)
    if not apply_dimensions:
        try:
            width, height = screencut._probe_dims(ff, src)
        except Exception:
            pass
    fps = max(1, min(60, int(profile.get("fps") or 30)))
    quality = profile.get("quality") if profile.get("quality") in _QUALITY else "standard"
    preset, crf = _QUALITY[quality]
    video_label = "v0"
    if apply_dimensions:
        command_filters = (
            "[0:v]split=2[vfit][vback];"
            f"[vback]scale={width}:{height}:force_original_aspect_ratio=increase,"
            f"crop={width}:{height},gblur=sigma=30[vbg];"
            f"[vfit]scale={width}:{height}:force_original_aspect_ratio=decrease[vfg];"
            "[vbg][vfg]overlay=(W-w)/2:(H-h)/2,"
            f"fps={fps},setsar=1,format=yuv420p[v0]"
        )
    else:
        command_filters = f"[0:v]fps={fps},setsar=1,format=yuv420p[v0]"
    with tempfile.TemporaryDirectory(prefix="owl-video-format-") as tmp:
        logo_path = None
        logo_enabled = bool(profile.get("logoEnabled")) and bool(logo_b64)
        logo_status = "overlaid" if logo_enabled else "disabled"
        if logo_enabled:
            logo_ext = str(profile.get("logoExt") or "png").lower()
            if logo_ext not in {"png", "jpg", "webp"}:
                logo_ext = "png"
            logo_path = os.path.join(tmp, "logo." + logo_ext)
            try:
                with open(logo_path, "wb") as f:
                    f.write(base64.b64decode(logo_b64))
            except Exception as exc:
                raise VideoFormatError("默认 LOGO 图片无法解码") from exc
            if _logo_already_present(ff, src, logo_path, profile):
                logo_path = None
                logo_status = "already_present"
        remux = not logo_path and _can_remux(ff, src, width, height, fps)
        if remux:
            args = [ff, "-y", "-hide_banner", "-nostats", "-i", os.path.abspath(src),
                    "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-movflags", "+faststart", os.path.abspath(out)]
        else:
            if logo_path:
                logo_width = max(1, round(width * float(profile.get("logoWidthPercent") or 12) / 100))
                opacity = min(1.0, max(0.05, float(profile.get("logoOpacity") or 1)))
                overlay = _logo_overlay(profile, width, height)
                command_filters = (
                    f"{command_filters};"
                    f"[1:v]scale={logo_width}:-1,colorchannelmixer=aa={opacity:.3f}[logo];"
                    f"[v0][logo]overlay={overlay}[vout]"
                )
                video_label = "vout"
            args = [ff, "-y", "-hide_banner", "-nostats", "-i", os.path.abspath(src)]
            if logo_path:
                args += ["-i", logo_path]
            args += ["-filter_complex", command_filters]
            args += ["-map", f"[{video_label}]", "-map", "0:a:0?", "-c:v", "libx264", "-preset", preset,
                     "-crf", crf, "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
                     os.path.abspath(out)]
        try:
            from . import procutil
            from . import media_budget
            with media_budget.slot("video", media_budget.video_jobs()):
                completed = procutil.run(media_budget.ffmpeg_cmd(args), bind_lifetime=True,
                                         capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise VideoFormatError(f"视频格式处理失败: {exc}") from exc
    if completed.returncode:
        try:
            if os.path.exists(out):
                os.remove(out)
        except OSError:
            pass
        raise VideoFormatError("视频格式处理失败: " + (completed.stderr or completed.stdout or "未知错误")[-2000:])
    if not os.path.isfile(out) or os.path.getsize(out) <= 0:
        raise VideoFormatError("视频格式处理完成，但没有得到有效输出文件")
    return {"outPath": out, "width": width, "height": height, "fps": fps, "quality": quality, "logoStatus": logo_status, "remux": remux}


def format_video_b64(video: dict, profile, logo_b64: str | None = None, apply_dimensions: bool = False) -> dict:
    if not isinstance(video, dict) or not video.get("b64"):
        raise VideoFormatError("没有可按视频格式处理的视频内容")
    container = str(profile.get("container") or "mp4").lower()
    if container not in {"mp4", "mov"}:
        container = "mp4"
    with tempfile.TemporaryDirectory(prefix="owl-video-b64-") as tmp:
        src = os.path.join(tmp, "source.mp4")
        out = os.path.join(tmp, "formatted." + container)
        try:
            with open(src, "wb") as f:
                f.write(base64.b64decode(video["b64"]))
        except Exception as exc:
            raise VideoFormatError("模型返回的视频无法解码") from exc
        apply_video_format(src, out, profile, logo_b64, apply_dimensions)
        with open(out, "rb") as f:
            encoded = base64.b64encode(f.read()).decode("ascii")
    return {**video, "b64": encoded, "mime": "video/quicktime" if container == "mov" else "video/mp4"}
