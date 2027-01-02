"""零词元中采用 TokenHub 协议的视频型号。沿用配置里的域名、密钥和精确 ID。
各厂商的创建参数、任务号和结果字段不同。创建只提交一次，轮询和文件下载分别处理。
https://cloud.tencent.com/document/product/1823/135738
"""
import base64
import time
import urllib.error
import urllib.parse
from .media_poll import MediaPollWindow
from .net import close_http_error
from .tokenhub import is_gateway


class VideoRequestError(RuntimeError):
    """只包含可直接交给用户的本地文案。"""


def service(base_url, model):
    if not is_gateway(base_url):
        return ""
    name = (model or "").lower()
    return next((group for prefix, group in (
        ("hy-video-", "hunyuan-video"), ("kling-video-", "kling"), ("pixverse-video-", "pixverse"),
        ("vidu-video-", "vidu"), ("minimax-video-h3", "minimax-video-v2"),
        ("minimax-video-v2.3", "minimax-video"), ("wand-vega-video-", "vega-videos"),
        ("yt-video-humanactor", "yt"),
    ) if name.startswith(prefix)), "")


def constraints(group, model, n_images=0, video_urls=(), n_audios=0, first_frame=False,
                seconds=None, generate_audio=None, resolution=None):
    """试运行与生成共用同一份素材限制和时长。"""
    name = model.lower()
    errors, notes = [], []
    motion = "motion-control" in name
    frames = int(n_images or 0) + int(bool(first_frame))
    if group == "yt":
        errors.append("人像驱动需要专用的音频和图像接口，请改选文生或图生视频型号。")
    if group == "vega-videos" and frames:
        errors.append("这个视频接口需要公开图片地址，无法直接接收本地图片。可改用文字描述或其他图生视频模型。")
    if motion and (frames != 1 or len(video_urls or ()) != 1):
        errors.append("动作控制需要一张形象参考图和一个动作视频地址。")
    if video_urls and not motion:
        errors.append("当前视频接口不能直接接收参考视频，请改用支持视频参考的型号。")
    if frames > 1 or n_audios:
        errors.append("当前视频接口最多接收一张图片，不能附带参考音频。")
    if not frames and name in ("minimax-video-v2.3-fast", "vidu-video-q2-pro", "vidu-video-q2-turbo",
                               "vidu-video-q3", "vidu-video-q4-preview"):
        errors.append("此型号需要一张参考图，请添加图片或改选文生视频型号。")
    audio = motion or group == "pixverse" or name in ("kling-video-v3", "kling-video-v2.6") or name.startswith(
        ("vidu-video-q3", "vidu-video-q4"))
    if generate_audio and not audio:
        errors.append("此型号暂不支持指定生成声音，请取消有声选项或更换型号。")
    target = int(seconds or 5)
    if target < 1:
        target = 5
    quality = str(resolution or "720p").lower()
    low, high, choices = 1, 15, ()
    if group == "minimax-video":
        choices = (6,) if quality == "1080p" else (6, 10)
    elif group == "minimax-video-v2":
        low = 5 if name.endswith("-max") else 4
    elif group == "hunyuan-video":
        choices = (5,)
        quality = "720p"
    elif group == "vega-videos":
        low = 4
    elif group == "kling":
        if name.startswith("kling-video-v2"):
            choices = (5, 10)
        low, high = 3, 30 if name.endswith("-v4") else 10 if name.endswith("-o1") else 15
    elif group == "vidu":
        low = 3 if name in ("vidu-video-q3", "vidu-video-q4-preview") else 1
        high = 10 if name.startswith("vidu-video-q2") else 16
    elif group == "pixverse" and name.endswith("v5.6"):
        choices = (5, 8) if quality == "1080p" else (5, 8, 10)
    duration = min(choices, key=lambda n: abs(n - target)) if choices else min(high, max(low, target))
    if group in ("minimax-video", "vega-videos"):
        quality = "1080P" if quality == "1080p" else "768P"
    elif group == "minimax-video-v2":
        quality = "480P" if name.endswith("-max") and quality == "480p" else "768P"
    elif quality not in ("720p", "1080p"):
        quality = "720p"
    if motion:
        notes.append("时长由动作参考视频决定")
    elif duration != target or quality.lower() != (resolution or "720p").lower():
        notes.append(f"将按型号支持的规格生成 {duration} 秒、{quality} 视频")
    return errors, notes, duration, quality


def build(group, model, prompt, frame, seconds, quality, ratio, audio, video_urls):
    """生成提交路径和参数，不联网。"""
    name = model.lower()
    path = "image-to-video" if frame else "text-to-video"
    size = ratio if ratio and ratio != "adaptive" else "16:9"
    if size not in ("16:9", "9:16", "1:1", "4:3", "3:4", "21:9"):
        raise VideoRequestError("画面比例不在此接口支持的范围内。")
    config = {"resolution": quality, "duration": seconds}
    body = {"model": model}
    if group == "kling":
        motion = "motion-control" in name
        omni = name.endswith(("-o1", "-omni"))
        if motion:
            path = "motion-control"
            config = {"character_orientation": "video", "resolution": quality,
                      "audio": "off" if audio is False else "original"}
        elif omni:
            path = "omni-video"
        if motion or frame or omni:
            parts = [{"type": "prompt", "text": prompt}]
            if frame:
                parts.append({"type": "image" if motion else "first_frame", "url": frame})
            if motion:
                parts.append({"type": "video", "url": video_urls[0]})
            body["contents"] = parts
        else:
            body["prompt"] = prompt
        if not frame:
            if size not in ("16:9", "9:16", "1:1") and not (size == "21:9" and name.endswith("-v4")):
                raise VideoRequestError("此可灵型号不支持该比例，请选用 16:9、9:16 或 1:1。")
            config["aspect_ratio"] = size
        if audio is not None and name in ("kling-video-v3", "kling-video-v2.6"):
            config["audio"] = "native" if audio else "off"
        body["settings"] = config
    elif group == "vidu":
        if name in ("vidu-video-q3", "vidu-video-q2") and frame:
            path = "reference-to-video"
        body.update(prompt=prompt, **config)
        if frame:
            body["images"] = [frame]
        else:
            body["aspect_ratio"] = size
        if audio is not None and name.startswith(("vidu-video-q3", "vidu-video-q4")):
            body["audio"] = bool(audio)
    elif group == "pixverse":
        body.update(prompt=prompt, duration=seconds, quality=quality)
        if frame:
            body["img_id"] = frame
        else:
            body["aspect_ratio"] = size
        if audio is not None:
            body["generate_audio_switch"] = bool(audio)
    elif group in ("vega-videos", "minimax-video-v2"):
        path = "tasks" if group == "vega-videos" else "generation"
        parts = [{"type": "text", "text": prompt}]
        if frame:
            parts.append({"type": "image_url", "role": "first_frame", "image_url": {"url": frame}})
        body.update(content=parts, ratio="adaptive" if frame else size, **config)
    elif group in ("minimax-video", "hunyuan-video"):
        path = "generation"
        body.update(prompt=prompt, **config)
        if frame:
            body["image" if group == "hunyuan-video" else "first_frame_image"] = frame
        elif group == "hunyuan-video":
            body["aspect_ratio"] = size
    else:
        raise VideoRequestError("当前视频型号需要专用接口，请选择其他型号。")
    return path, body


def _status(group, reply, tid, window=None):
    # 只从对应任务的输出字段取文件，不能把输入的图片、封面或其他任务当成视频下载。
    item, files = reply, []
    if group == "kling":
        rows = reply.get("data")
        if isinstance(rows, list):
            item = next((r for r in rows if isinstance(r, dict) and str(r.get("id")) == tid), {})
        else:
            item = rows or {}
        files = [r for r in item.get("outputs") or [] if r.get("type", "video") == "video"]
    elif group == "pixverse":
        item = reply.get("Resp") or {}
        files = [item]
    elif group == "vidu":
        files = reply.get("creations") or []
    elif group == "hunyuan-video":
        files = reply.get("videos") or []
    elif group == "vega-videos":
        files = [{"url": (reply.get("content") or {}).get("video_url")}]
    else:
        item = reply.get("task") or reply
        files = [item.get("content") or {}]
    reported = item.get("task_id") or item.get("id") or item.get("video_id")
    if reported and str(reported) != tid:
        raise VideoRequestError("服务商返回了其他任务的结果，已停止下载，请核对任务记录。")
    state = str(item.get("status") or item.get("state") or "").lower()
    if window is not None:
        window.observe(state, item.get("progress"))
    if state in ("failed", "fail", "error", "cancelled", "canceled", "expired", "6", "7", "8"):
        raise VideoRequestError("视频生成未完成，请在服务商任务记录中检查素材、参数和权限。")
    if state not in ("success", "succeeded", "completed", "1"):
        if state not in ("queued", "running", "processing", "queueing", "preparing", "submitted", "created", "pending", "5"):
            raise VideoRequestError("服务商没有返回此视频任务的有效状态，请核对任务记录，避免重复提交。")
        return None
    url = files[0].get("url") if files and isinstance(files[0], dict) else None
    if not isinstance(url, str) or not url:
        raise VideoRequestError("视频已生成，但服务商没有返回文件地址。请从服务商记录取回。")
    return url


def generate(group, base_url, key, model, prompt, frame, seconds, resolution, ratio, audio,
             ref_count, video_urls, sound_count, timeout, progress):
    from .video import _req, _VIDEO_MAX
    from .lingke import _download_with_retry

    errors, _, duration, quality = constraints(group, model, ref_count, video_urls, sound_count,
                                               bool(frame), seconds, audio, resolution)
    if errors:
        raise VideoRequestError(errors[0])
    if not (prompt or "").strip():
        raise VideoRequestError("请输入视频内容描述。")
    action, body = build(group, model, prompt, frame, duration, quality, ratio, audio, video_urls)
    base = base_url.rstrip("/") + "/wand/" + group + "/"
    try:
        reply = _req(base + action, key, body)
    except urllib.error.HTTPError as exc:
        close_http_error(exc)
        if exc.code in (404, 405, 410):
            raise VideoRequestError("当前服务商没有开放此视频接口，请检查服务商和型号。") from exc
        raise VideoRequestError(f"视频提交返回 HTTP {exc.code}，请核对账号权限与输入。") from exc
    except (OSError, ValueError) as exc:
        raise VideoRequestError("无法确认视频任务是否提交，请先查看服务商记录，避免重复生成。") from exc
    reply = reply if isinstance(reply, dict) else {}
    if group == "kling":
        tid = (reply.get("data") or {}).get("id") if reply.get("code", 0) == 0 else ""
    elif group == "pixverse":
        tid = (reply.get("Resp") or {}).get("video_id") if reply.get("ErrCode", 0) == 0 else ""
    else:
        tid = reply.get("task_id") or reply.get("id")
    if not tid or not isinstance(tid, (str, int)):
        raise VideoRequestError("服务商没有返回视频任务号，请先核对任务记录，避免重复提交。")
    tid = str(tid)
    query = base + "tasks/" + urllib.parse.quote(tid, safe="")
    window = MediaPollWindow(timeout, time.monotonic, progress)
    errors_in_row = 0
    while window.remaining() > 0:
        try:
            result = _req(query, key, method="GET")
            url = _status(group, result, tid, window)
            errors_in_row = 0
        except (OSError, ValueError, TypeError, AttributeError) as exc:
            close_http_error(exc)
            errors_in_row += 1
            if errors_in_row >= 5 or (isinstance(exc, urllib.error.HTTPError) and exc.code in (401, 403, 404)):
                raise VideoRequestError("无法查询已提交的视频任务，请查看服务商任务记录。") from exc
        else:
            if url:
                raw = _download_with_retry(url, _VIDEO_MAX, "视频", task_id=tid)
                return {"b64": base64.b64encode(raw).decode("ascii"), "mime": "video/mp4"}
        time.sleep(min(4, window.remaining()))
    raise VideoRequestError(f"视频任务 {tid} 已提交，等待结果超时。请在服务商处查看，不要重复提交。")
