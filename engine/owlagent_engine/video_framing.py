"""完整产品镜头的构图、边缘检测与保守修剪。不要对特写或剧情片自动改时序。"""
import base64
import re
import subprocess
import tempfile
from pathlib import Path

from . import media_budget, procutil, toolpaths

# 用户明确要求近景、出入画或变景别时，不得为了保全车而改动镜头。
_FREE = re.compile(
    r"特写|近景|微距|半身|局部|切镜|转场|分镜|驶出画|驶入画|(?:从|由)画面?外|"
    r"入画后|(?:左|右|上|下)(?:方|侧|边)?(?:驶)?[入出]画|驶入.{0,6}驶离|"
    r"(?:拉到|拉远至|拉至|拉出|切至|切到|再给).{0,4}(?:整车|全车|全景)|"
    r"(?:别|不要|不用|无需|不需要|不必|无须|避免|禁止|请勿)(?:拍摄?|展示|显示|让|给)?"
    r"(?:整车|全车|完整展示|全景)(?!.{0,5}(?:裁|切掉|遮挡|出[画框]|离开画面))|"
    r"close[- ]?up|macro|off[- ]?screen|(?:enters?|exits?) (?:the )?(?:frame|from)|"
    r"(?:do not|don't|avoid) (?:show(?:ing)? )?(?:the )?full[- ](?:body|vehicle|product)", re.I)
_FULL = re.compile(
    r"全车|整车|完整.{0,8}(?:入镜|画面|可见|露出)|全程.{0,8}入镜|"
    r"完整(?:展示|呈现|展现)(?:这款|整个)?(?:产品|主体|车体|设备)|(?:产品|主体|车体|设备)完整展示|"
    r"(?:避免|不能|不许|不要|不可|不得|不).{0,7}(?:裁[切剪掉]|超?出[画框])|"
    r"(?:主体|产品|车体).{0,6}(?:完整可见|在画面内)|全身入镜|产品全景|"
    r"full[- ](?:body|vehicle|product)|fully in (?:frame|view)|uncropped|"
    r"\b(?:whole|entire)\s+[\w -]{1,40}\bin (?:the )?(?:frame|shot|view)\b", re.I)
_EXCLUDED = re.compile(
    r"(?:不要|避免|不用|无需|禁止|无|不拍|拒绝|请勿|别|不需要)(?:用|拍|切到|切至)?"
    r"(?:特写|近景|微距|切镜|转场|局部|(?:从|由)画面?外(?:驶入|进入)|驶[入出]画面?)|"
    r"\b(?:no|avoid|without)\s+close[- ]?ups?\b", re.I)


def requested(args):
    mode = args.get("framing")
    if mode not in (None, "", "free", "full"):
        raise ValueError("构图请选 full（全景）或 free（自由构图）。")
    prompt = str(args.get("prompt") or "")
    phrasing = _EXCLUDED.sub("", prompt)
    return mode == "full" or (not mode and bool(_FULL.search(prompt)) and not _FREE.search(phrasing))


def compose(prompt, first_frame=False):
    note = ("保持首帧主体比例和完整轮廓，运动始终限制在画面内部。" if first_frame else
            "全景远机位，开场第一帧主体已完整位于画面中部，主体宽高均不超过画幅一半。"
            "仅在画面中央小范围运动，直到最后一帧四周始终留有至少一成空间，底部和接地点清晰可见。")
    return prompt + "\n" + note if len(prompt) + len(note) < 1000 else prompt


def _leading_clearance(frames, step):
    """假定朝右运动，找左边界从遮挡到稳定显露背景的位置。反向播放并镜像即查右端。"""
    import numpy as np

    width = frames.shape[2]
    strip = frames[:, :, :max(3, round(width * .045))].astype(np.int16)
    base = np.median(strip[-step:], axis=0)
    changed = (np.abs(strip - base).mean(axis=-1) > 18).mean(axis=(1, 2))
    if np.median(changed[:step]) < .12 or changed.max() < .2:
        return 0
    # 运动沿边缘向内传播，排除早已静止的背景、明暗变化或镜头平移。
    last = int(np.flatnonzero(changed > .055)[-1])
    if last + 2*step >= len(frames):
        return None
    interior = frames[:, :, width//10:width//5].astype(np.int16)
    if (np.abs(interior[last:last+step] - interior[last+step:last+2*step]).mean(axis=-1) > 9).mean() < .045:
        return None
    return last + 1 + max(1, step // 2)


def safe_window(frames, fps):
    """只自动处理固定机位、显著单向运动、具有稳定背景的短镜头。返回半开帧区间。"""
    import numpy as np

    n = len(frames)
    step = max(1, round(fps * .25))
    if n < 8 * step:
        return None
    change = np.abs(np.subtract(frames[step:], frames[:-step], dtype=np.int16)).mean(axis=-1)
    moving = change > 11
    if moving.mean(axis=(1, 2)).max() > .38 or np.median(moving.mean(axis=(1, 2))) < .012:
        return None
    # 用运动重心的趋势确认位移方向，防止把静态贴边物体和普通运镜当成进出画。
    motions = []
    for axis in (1, 2):
        weight = moving.mean(axis=axis)
        centers = (weight * np.linspace(0., 1., weight.shape[1])).sum(axis=1) / weight.sum(axis=1).clip(1e-6)
        times = np.arange(len(centers))
        slope = np.polyfit(times, centers, 1)[0]
        noise = float(np.std(centers - times*slope))
        motions.append((abs(slope) * len(times), axis, slope, noise))
    distance, axis, slope, noise = max(motions)
    if distance < .14 or noise > distance * .18:
        return None
    if axis == 2:
        frames = frames.swapaxes(1, 2)
    if slope < 0:
        frames = frames[:, :, ::-1]
    start = _leading_clearance(frames, step)
    tail = _leading_clearance(frames[::-1, :, ::-1], step)
    if start is None or tail is None or start + tail >= n:
        return None
    return start, n - tail


def _ff(ff, args, timeout):
    cmd = [ff, "-v", "error", "-nostdin", "-y", "-protocol_whitelist", "file",
           "-format_whitelist", "mov,matroska,avi,mpeg,mpegts,webm", *map(str, args)]
    result = procutil.run(media_budget.ffmpeg_cmd(cmd), capture_output=True, bind_lifetime=True, timeout=timeout)
    if result.returncode:
        raise ValueError("视频处理失败")
    return result.stdout


def _inspect(ff, src, duration, fps):
    import numpy as np

    rate = min(fps, 24, int(300 / duration))
    stream = _ff(ff, ["-i", src, "-map", "0:v:0", "-an", "-vf",
                      f"fps={rate},scale=192:108:flags=area", "-frames:v", 302,
                      "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], 35)
    frames = np.frombuffer(stream, dtype=np.uint8).reshape((-1, 108, 192, 3))
    if abs(len(frames) - rate * duration) > 1:
        return None
    interval = safe_window(frames, rate)
    if interval is None:
        return None
    start, end = interval
    return start / rate, end / rate if end < len(frames) else duration


def protect(ff, src, output, seconds=None, status=None, *, keep_first=False):
    """成功时写出新 MP4。素材有声音、不确定或可用镜头过短时保持原片。"""
    from . import videoqa

    probe = videoqa._ffprobe_bin(ff)
    # 同时提交的完整镜头需要依次补帧。等待名额不扣除每段视频的实际处理时间。
    with media_budget.slot("video", media_budget.video_jobs(), status, timeout=30*60):
        meta = videoqa.probe_media(probe, str(src), count_frames=False)
        video = meta["video"]
        duration, fps = video["duration_s"] or meta["format"]["duration_s"], video.get("fps")
        if not duration or not fps or not 2 <= duration <= 30 or not 8 <= fps <= 60:
            return False, "请复核主体四周留白，原片时序未改。"
        interval = _inspect(ff, src, duration, fps)
        total = float(seconds or 0)
        if not 0 < total <= 30 or abs(total - duration) > .26:
            total = duration
        if not interval or interval == (0, duration):
            note = "未能可靠判断主体边界，请复核首尾。" if not interval else "未发现明显的进出画片段。"
            # 常见的数帧时差：只在无声片尾基本停稳时补齐。保留有声原片，避免影响音画同步。
            missing = round(total*fps) - round(duration*fps)
            if not 1 <= missing <= 4 or meta["audio"]:
                return False, note
            import numpy as np

            tail = _ff(ff, ["-sseof", "-0.4", "-i", src, "-map", "0:v:0", "-an", "-vf",
                            "scale=192:108:flags=area", "-frames:v", 25, "-pix_fmt", "gray", "-f", "rawvideo", "-"], 15)
            gray = np.frombuffer(tail, dtype=np.uint8).reshape(-1, 108, 192)
            if len(gray) < 3 or (np.abs(np.subtract(gray[-1], gray[-3], dtype=np.int16)) > 10).mean() > .025:
                return False, note
            filters = f"fps={fps},tpad=stop_mode=clone:stop={missing},format=yuv420p"
            note += f"片尾静止画面补足 {missing} 帧，"
        else:
            start, end = interval
            if keep_first and start > 0:
                return False, "开头可能贴边。已保留指定首帧和原片，请复核构图。"
            if meta["audio"] or end - start < max(1.2, total * .36) or video["width"] * video["height"] > 2200000:
                return False, f"存在贴边风险，建议复核 {start:.2f} 至 {end:.2f} 秒的画面。为保留时序，未自动重剪。"
            if status:
                status("正在选取完整入镜的片段并平滑补帧…")
            # 扩大时间基，避免 PTS 取整引起速度不匀，尾部延展只用于补帧参考。
            filters = (f"trim=start={start:.8f}:end={end:.8f},settb=AVTB,"
                       f"setpts=(PTS-STARTPTS)*{total/(end-start):.10f},"
                       f"tpad=stop_mode=clone:stop_duration={9/fps:.6f},"
                       f"minterpolate=fps={fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1,"
                       "setsar=1,format=yuv420p")
            note = f"检测到主体贴边，选取原片 {start:.2f} 至 {end:.2f} 秒的画面并补帧，"
        count = round(total*fps)
        _ff(ff, ["-i", src, "-map", "0:v:0", "-an", "-vf", filters, "-frames:v", count,
                 "-c:v", "libx264", "-preset", "veryfast", "-crf", 16, "-movflags", "+faststart", output], 180)
        final = videoqa.probe_media(probe, str(output))["video"]
        if (final["frame_count"] != count or abs((final["duration_s"] or 0) - total) > 1/fps
                or (final["width"], final["height"]) != (video["width"], video["height"])):
            raise ValueError("重剪后视频校验未通过")
        return True, note + f"复测 {final['duration_s']:g} 秒。"


def finish(vid, seconds, status=None, *, keep_first=False):
    from . import screencut, videoqa

    try:
        with tempfile.TemporaryDirectory(prefix="owl-full-shot-") as folder:
            src, output = Path(folder)/"source.mp4", Path(folder)/"full.mp4"
            src.write_bytes(base64.b64decode(vid["b64"], validate=True))
            ff = screencut._ffmpeg_bin()
            changed, note = protect(ff, src, output, seconds, status, keep_first=keep_first)
            if changed:
                videoqa.decode_media(ff, str(output))
                vid = {**vid, "ext": "mp4", "mime": "video/mp4", "b64": base64.b64encode(output.read_bytes()).decode("ascii")}
            return vid, note
    except media_budget.QueueTimeout:
        return vid, "本机视频处理排队超时，已保留原片。稍后可在本地复核构图，无需重新生成。"
    except (TimeoutError, subprocess.TimeoutExpired):
        return vid, "本机复核构图超时，已保留原片。可稍后在本机检查，无需重新生成。"
    except (videoqa.QaError, OSError, ImportError, ValueError, TypeError, subprocess.SubprocessError, RuntimeError):
        if not toolpaths.WINDOWS and videoqa.ffmpeg_tools_usable():
            return vid, "构图复核未完成，已保留原片。可稍后在本机检查，无需重新生成。"
        return vid, "构图复核未完成，已保留原片。" + toolpaths.install_hint("media", "请检查一键配置包中的「音视频处理」组件。")
