# -*- coding: utf-8 -*-
"""显式调用的视频技术验收；不自动证明视觉内容或审美质量。

主入口 ``run_qa(request)`` 接收与 studio-qa stdin 相同的字典：
``srcPath`` 必填；可选 ``srtPath``、``chapters``、``scenePath``、``wavPaths``、
``reportPath``、``framesOut``。只有显式给出 reportPath / framesOut 才写对应文件；
其余情况只返回 JSON 可序列化的报告。main() 提供 stdin JSON -> stdout 单行 JSON 的薄壳。
"""
import json
import math
import os
import re
import sys
import tempfile
import wave

from . import procutil, screencut, toolpaths


_PROBE_TIMEOUT_S = 300
_DECODE_TIMEOUT_S = 3600
_SIGNAL_TIMEOUT_S = 1800
_FRAME_TIMEOUT_S = 1800
_VISUAL_NOTE = "技术检查与抽帧不等于视觉内容验收；仍需人工复核，未宣称审美或人工看片通过。"


class QaError(Exception):
    def __init__(self, code, message, data=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = data or {}


def _finding(severity, code, message, **data):
    item = {"severity": severity, "code": code, "message": message}
    item.update(data)
    return item


def _base_report(src=""):
    return {
        "schema_version": 1,
        "source": src,
        "technical_pass": False,
        "content_pass": None,
        "needs_visual_review": True,
        "visual_review_note": _VISUAL_NOTE,
        "checks": {},
        "findings": [],
    }


def _finalize(report):
    findings = report.get("findings") or []
    report["technical_pass"] = not any(x.get("severity") == "error" for x in findings)
    report["content_pass"] = None
    report["needs_visual_review"] = True
    report["summary"] = {
        "errors": sum(x.get("severity") == "error" for x in findings),
        "warnings": sum(x.get("severity") == "warning" for x in findings),
        "info": sum(x.get("severity") == "info" for x in findings),
    }
    return report


def _text(data):
    if isinstance(data, bytes):
        return procutil.decode_output(data)
    return str(data or "")


def _tail(data, limit=1600):
    return _text(data).strip()[-limit:]


def _run(cmd, timeout, code):
    try:
        return procutil.run(cmd, capture_output=True, timeout=timeout, bind_lifetime=True)
    except Exception as exc:  # noqa: BLE001 子进程缺失、超时等必须进入验收 JSON
        raise QaError(code, "%s：%s: %s" % (code, type(exc).__name__, str(exc)[:300])) from exc


def _number(value, default=None):
    try:
        out = float(value)
    except (TypeError, ValueError):
        return default
    return out if math.isfinite(out) else default


def _integer(value, default=None):
    try:
        if isinstance(value, bool):
            return default
        return int(value)
    except (TypeError, ValueError, OverflowError):
        return default


def _seconds(value, digits=6):
    value = _number(value)
    return round(value, digits) if value is not None else None


def _ffprobe_bin(ffmpeg):
    return toolpaths.ffprobe(ffmpeg)


def ffmpeg_tools_usable():
    """真实端到端门禁使用；任一工具缺失或不能运行都明确返回 False。"""
    ff = screencut._ffmpeg_bin()
    for tool in (ff, _ffprobe_bin(ff)):
        try:
            proc = procutil.run([tool, "-version"], capture_output=True, timeout=15)
            if proc.returncode != 0:
                return False
        except Exception:  # noqa: BLE001 可用性探测只回答事实，不伪装成功
            return False
    return True


def _rate(stream):
    raw = stream.get("avg_frame_rate")
    value = _parse_rate(raw)
    if not value or value <= 0:
        raw = stream.get("r_frame_rate")
        value = _parse_rate(raw)
    return value, raw


def _parse_rate(raw):
    try:
        text = str(raw or "")
        if "/" in text:
            num, den = text.split("/", 1)
            value = float(num) / float(den)
        else:
            value = float(text)
    except (TypeError, ValueError, ZeroDivisionError):
        return None
    return value if math.isfinite(value) and value > 0 else None


def _stream_report(stream, kind):
    if stream is None:
        return None
    out = {
        "codec": stream.get("codec_name"),
        "duration_s": _seconds(stream.get("duration")),
        "bit_rate_bps": _integer(stream.get("bit_rate")),
    }
    if kind == "video":
        fps, raw_fps = _rate(stream)
        frame_count = _integer(stream.get("nb_read_frames"))
        if frame_count is None:
            frame_count = _integer(stream.get("nb_frames"))
        out.update({
            "width": _integer(stream.get("width"), 0),
            "height": _integer(stream.get("height"), 0),
            "fps": _seconds(fps),
            "fps_raw": raw_fps,
            "frame_count": frame_count,
        })
    else:
        out.update({
            "sample_rate": _integer(stream.get("sample_rate")),
            "channels": _integer(stream.get("channels")),
        })
    return out


def probe_media(ffprobe, src, require_video=True, *, count_frames=True):
    """ffprobe 读取首个视频/音频流；音频工具可关闭 require_video，视频验收仍默认必须有视频。"""
    cmd = [
        ffprobe, "-v", "error", *(["-count_frames"] if count_frames else []),
        "-show_entries",
        "format=format_name,duration,size,bit_rate:stream=index,codec_type,codec_name,width,height,"
        "r_frame_rate,avg_frame_rate,nb_frames,nb_read_frames,duration,bit_rate,sample_rate,channels",
        "-of", "json", src,
    ]
    proc = _run(cmd, _PROBE_TIMEOUT_S, "ffprobe_exception")
    if proc.returncode != 0:
        raise QaError("ffprobe_failed", "ffprobe 读取失败", {"stderr_tail": _tail(proc.stderr)})
    try:
        raw = json.loads(_text(proc.stdout))
    except (TypeError, ValueError) as exc:
        raise QaError("ffprobe_json_error", "ffprobe 没有返回合法 JSON") from exc
    streams = raw.get("streams") if isinstance(raw, dict) else None
    if not isinstance(streams, list):
        raise QaError("ffprobe_schema_error", "ffprobe 结果缺少 streams")
    video = next((s for s in streams if isinstance(s, dict) and s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if isinstance(s, dict) and s.get("codec_type") == "audio"), None)
    if require_video and video is None:
        raise QaError("no_video_stream", "输入没有视频流")
    if video is None and audio is None:
        raise QaError("no_media_stream", "输入没有可识别的音视频流")
    fmt = raw.get("format") if isinstance(raw.get("format"), dict) else {}
    duration = _number(fmt.get("duration"))
    size = _integer(fmt.get("size"))
    bitrate = _integer(fmt.get("bit_rate"))
    if bitrate is None and size is not None and duration and duration > 0:
        bitrate = int(round(size * 8 / duration))
    report = {
        "format": {
            "format_name": fmt.get("format_name"),
            "duration_s": _seconds(duration),
            "size_bytes": size,
            "bit_rate_bps": bitrate,
        },
        "video": _stream_report(video, "video"),
        "audio": _stream_report(audio, "audio"),
    }
    vd = report["video"]["duration_s"] if report["video"] else None
    ad = report["audio"]["duration_s"] if report["audio"] else None
    report["duration_delta_s"] = _seconds(abs(vd - ad)) if vd is not None and ad is not None else None
    if video is not None and (report["video"]["width"] <= 0 or report["video"]["height"] <= 0):
        raise QaError("invalid_video_dimensions", "ffprobe 未读到有效视频分辨率", {"probe": report})
    return report


def _flash_candidates(raw, pixels):
    """小灰度帧只做提示。相邻两次突变且前后几乎一致，才像单帧闪烁而非正常换镜。"""
    found = []
    previous = before = None
    prev_diff = 0
    for n in range(len(raw) // pixels):
        cur = raw[n * pixels:(n + 1) * pixels]
        if previous is not None:
            diff = sum(abs(a - b) for a, b in zip(previous, cur)) / pixels
            if min(diff, prev_diff) > 36 and before is not None:
                drift = sum(abs(a - b) for a, b in zip(before, cur)) / pixels
                if drift < min(15, .25 * min(diff, prev_diff)):
                    found.append(n)  # 当前下标 n 的上一帧，按 1 开始计数
            prev_diff = diff
        before, previous = previous, cur
    return found


def scan_flashes(ffmpeg, src):
    """最多检查前 21600 帧，灰度数据不足 28 MiB。不将正常剪辑或有意闪光直接判为失败。"""
    from . import media_budget
    cmd = [ffmpeg, "-nostdin", "-v", "error", "-xerror", "-i", str(src),
           "-map", "0:v:0", "-an", "-vf", "scale=48:28:flags=area,format=gray", "-fps_mode", "passthrough",
           "-frames:v", "21601", "-pix_fmt", "gray", "-f", "rawvideo", "-"]
    with media_budget.slot("video", media_budget.video_jobs()):
        result = _run(media_budget.ffmpeg_cmd(cmd), _DECODE_TIMEOUT_S, "flash_scan_exception")
    if result.returncode or not result.stdout or len(result.stdout) % 1344:
        raise QaError("flash_scan_failed", "无法读取核对帧")
    frames = len(result.stdout) // 1344
    return {"frames": min(21600, frames), "truncated": frames > 21600, "suspects": _flash_candidates(result.stdout, 1344)}


def decode_media(ffmpeg, src):
    """解码全部视频流和音频流到 null；任一解码错误使技术验收失败。"""
    cmd = [
        ffmpeg, "-hide_banner", "-nostats", "-v", "error", "-xerror", "-i", src,
        "-map", "0:v?", "-map", "0:a?", "-f", "null", "-",
    ]
    from . import media_budget
    # 成品回读也要限流，但不能在长视频编码队尾排第二次。音频和视频均逐流解码。
    with media_budget.slot("decode", min(2, media_budget.video_jobs())):
        proc = _run(media_budget.ffmpeg_cmd(cmd), _DECODE_TIMEOUT_S, "decode_exception")
    if proc.returncode != 0:
        raise QaError("decode_failed", "全量音视频解码失败", {"stderr_tail": _tail(proc.stderr)})
    return {"status": "passed", "passed": True, "scope": "all_video_and_audio_streams"}


def _timestamp_ms(text):
    match = re.fullmatch(r"(-?)(\d+):([0-5]\d):([0-5]\d)[,.](\d{1,3})", text.strip())
    if not match:
        raise ValueError("非法 SRT 时间戳 %r" % text)
    sign, hours, minutes, seconds, fraction = match.groups()
    milliseconds = int(fraction.ljust(3, "0"))
    value = ((int(hours) * 60 + int(minutes)) * 60 + int(seconds)) * 1000 + milliseconds
    return -value if sign else value


def parse_srt(text):
    cues = []
    if not (text or "").strip():
        return cues
    blocks = re.split(r"\r?\n[ \t]*\r?\n", text.strip().replace("\ufeff", "", 1))
    for block_number, block in enumerate(blocks, 1):
        lines = block.splitlines()
        timing_index = next((i for i, line in enumerate(lines) if "-->" in line), None)
        if timing_index is None:
            raise ValueError("第 %d 个字幕块缺少时间轴" % block_number)
        left, right = lines[timing_index].split("-->", 1)
        end_text = right.strip().split()[0] if right.strip() else ""
        try:
            start_ms = _timestamp_ms(left)
            end_ms = _timestamp_ms(end_text)
        except ValueError as exc:
            raise ValueError("第 %d 个字幕块：%s" % (block_number, exc)) from exc
        first = lines[0].strip() if lines else ""
        index = int(first) if timing_index == 1 and first.isdigit() else block_number
        cues.append({
            "index": index,
            "start_s": start_ms / 1000.0,
            "end_s": end_ms / 1000.0,
            "text": "\n".join(lines[timing_index + 1:]).strip(),
        })
    return cues


def _time_field(item, second_keys, millisecond_keys, default=None):
    for key in second_keys:
        if key in item and item[key] is not None:
            return _number(item[key], default)
    for key in millisecond_keys:
        if key in item and item[key] is not None:
            value = _number(item[key])
            return value / 1000.0 if value is not None else default
    return default


def _scene_bounds(item, cursor=0.0):
    start = _time_field(item, ("start", "start_s", "startS"), ("startMs", "start_ms"), cursor)
    end = _time_field(item, ("end", "end_s", "endS"), ("endMs", "end_ms"))
    if end is None:
        duration = _time_field(item, ("duration", "duration_s", "durationS"), ("durationMs", "duration_ms"))
        if duration is not None:
            end = start + duration
    return start, end


def _normalize_chapters(raw_chapters, duration_s=None):
    chapters = []
    findings = []
    cursor = 0.0
    for i, raw in enumerate(raw_chapters or []):
        if not isinstance(raw, dict):
            findings.append(_finding("error", "chapter_invalid", "第 %d 个章节不是对象" % (i + 1), chapter_index=i))
            continue
        start, end = _scene_bounds(raw, cursor)
        if start is None or end is None or end <= start:
            findings.append(_finding("error", "chapter_time_reversal", "第 %d 个章节时间非法或倒挂" % (i + 1), chapter_index=i))
            continue
        cursor = end
        title = str(raw.get("title") or raw.get("name") or raw.get("id") or ("章节 %d" % (i + 1)))
        chapter = {"index": i, "title": title, "start": start, "end": end}
        chapters.append(chapter)
        if start < 0 or (duration_s is not None and end > duration_s + 0.0005):
            findings.append(_finding("error", "chapter_out_of_bounds", "第 %d 个章节超出视频边界" % (i + 1), chapter_index=i))
        if len(chapters) > 1 and start < chapters[-2]["end"] - 1e-9:
            findings.append(_finding("error", "chapter_overlap", "第 %d 个章节与前章重叠" % (i + 1), chapter_index=i))
    return chapters, findings


def _chapter_at(chapters, time_s):
    for pos, chapter in enumerate(chapters):
        if chapter["start"] <= time_s < chapter["end"]:
            return pos, chapter
    if chapters and math.isclose(time_s, chapters[-1]["end"], abs_tol=1e-9):
        return len(chapters) - 1, chapters[-1]
    return None, None


def check_srt(text, duration_s=None, chapters=None):
    """SRT 使用半开区间；相邻字幕 end == 下一句 start 不是重叠。"""
    findings = []
    try:
        cues = parse_srt(text)
    except (TypeError, ValueError) as exc:
        return {
            "status": "failed", "cue_count": 0, "cues": [], "chapters": [],
            "findings": [_finding("error", "srt_parse_error", str(exc)[:500])],
        }
    normalized, chapter_findings = _normalize_chapters(chapters or [], duration_s)
    findings.extend(chapter_findings)
    for cue in cues:
        if cue["end_s"] <= cue["start_s"]:
            findings.append(_finding(
                "error", "srt_time_reversal", "字幕 %s 时间倒挂或时长为零" % cue["index"],
                cue_index=cue["index"], start_s=cue["start_s"], end_s=cue["end_s"],
            ))
        if cue["start_s"] < 0 or cue["end_s"] < 0 or (
            duration_s is not None and (cue["start_s"] > duration_s + 0.0005 or cue["end_s"] > duration_s + 0.0005)
        ):
            findings.append(_finding(
                "error", "srt_out_of_bounds", "字幕 %s 超出视频边界" % cue["index"],
                cue_index=cue["index"], start_s=cue["start_s"], end_s=cue["end_s"],
            ))
    ordered = sorted(cues, key=lambda c: (c["start_s"], c["end_s"], c["index"]))
    previous = None
    previous_start = None
    for cue in ordered:
        if previous_start is not None and cue["start_s"] < previous_start - 1e-9:
            findings.append(_finding(
                "error", "srt_out_of_order", "字幕 %s 的起点早于前一字幕" % cue["index"], cue_index=cue["index"],
            ))
        if previous is not None and cue["start_s"] < previous["end_s"] - 1e-9:
            findings.append(_finding(
                "error", "srt_overlap", "字幕 %s 与字幕 %s 重叠" % (previous["index"], cue["index"]),
                previous_cue_index=previous["index"], cue_index=cue["index"],
                overlap_s=_seconds(previous["end_s"] - cue["start_s"]),
            ))
        if previous is None or cue["end_s"] > previous["end_s"]:
            previous = cue
        previous_start = cue["start_s"]
    for cue in cues:
        midpoint = (cue["start_s"] + cue["end_s"]) / 2.0
        pos, chapter = _chapter_at(normalized, midpoint)
        cue["chapter_index"] = chapter["index"] if chapter else None
        cue["chapter_title"] = chapter["title"] if chapter else None
        cue["chapter_position"] = pos
        if normalized and chapter is None:
            findings.append(_finding(
                "error", "subtitle_chapter_unassigned", "字幕 %s 的中点不属于任何章节" % cue["index"],
                cue_index=cue["index"], midpoint_s=_seconds(midpoint),
            ))
    return {
        "status": "passed" if not findings else "failed",
        "cue_count": len(cues),
        "chapter_assignment": "midpoint_half_open",
        "cues": cues,
        "chapters": normalized,
        "findings": findings,
    }


def _read_json(path, code):
    try:
        with open(path, "r", encoding="utf-8-sig") as handle:
            return json.load(handle)
    except (OSError, TypeError, ValueError) as exc:
        raise QaError(code, "读取 JSON 失败：%s" % str(exc)[:300]) from exc


def _scene_root(path):
    root = _read_json(path, "scene_json_error")
    if isinstance(root, list):
        return {"scenes": root}
    if not isinstance(root, dict):
        raise QaError("scene_schema_error", "场景 JSON 必须是对象或数组")
    scenes = root.get("scenes")
    if scenes is None:
        scenes = root.get("chapters")
    if not isinstance(scenes, list):
        raise QaError("scene_schema_error", "场景 JSON 缺少 scenes/chapters 数组")
    return root


def _wav_path_for(scene, index, external):
    if isinstance(external, dict):
        for key in (str(index), str(scene.get("id") or ""), str(scene.get("title") or scene.get("name") or "")):
            if key and external.get(key):
                return str(external[key])
    elif isinstance(external, (list, tuple)) and index < len(external) and external[index]:
        return str(external[index])
    return str(scene.get("wavPath") or scene.get("wav") or "") or None


def _audio_check_from_rows(rows, sample_tolerance=0, drift_tolerance_s=0.04):
    findings = []
    output_rows = []
    cumulative = 0.0
    for i, row in enumerate(rows):
        item = dict(row)
        findings.extend(item.pop("findings", []))
        expected = item.get("expected_samples")
        actual = item.get("actual_samples")
        rate = item.get("sample_rate")
        if expected is not None and actual is not None and rate:
            difference = actual - expected
            drift = difference / float(rate)
            cumulative += drift
            item["difference_samples"] = difference
            item["missing_samples"] = max(0, -difference)
            item["drift_s"] = _seconds(drift)
            item["cumulative_drift_s"] = _seconds(cumulative)
            if abs(difference) > sample_tolerance:
                code = "wav_samples_short" if difference < 0 else "wav_samples_long"
                findings.append(_finding(
                    "error", code,
                    "第 %d 段 WAV 采样数%s：期望 %s，实际 %s" % (
                        i + 1, "不足" if difference < 0 else "超出", expected, actual,
                    ),
                    scene_index=item.get("scene_index", i), expected_samples=expected,
                    actual_samples=actual, difference_samples=difference, drift_s=_seconds(drift),
                ))
        output_rows.append(item)
    expected_values = [r["expected_samples"] for r in output_rows if r.get("expected_samples") is not None]
    actual_values = [r["actual_samples"] for r in output_rows if r.get("actual_samples") is not None]
    summary = {
        "status": "passed",
        "segment_count": len(output_rows),
        "segments": output_rows,
        "total_expected_samples": sum(expected_values),
        "total_actual_samples": sum(actual_values),
        "total_missing_samples": sum(r.get("missing_samples", 0) for r in output_rows),
        "cumulative_drift_s": _seconds(cumulative),
        "sample_tolerance": int(sample_tolerance),
        "drift_tolerance_s": _seconds(drift_tolerance_s),
    }
    if abs(cumulative) > drift_tolerance_s + 1e-12:
        findings.append(_finding(
            "error", "wav_cumulative_drift", "分段 WAV 累计漂移 %.6f 秒，超过容差 %.6f 秒" % (
                cumulative, drift_tolerance_s,
            ),
            cumulative_drift_s=_seconds(cumulative), drift_tolerance_s=_seconds(drift_tolerance_s),
        ))
    summary["findings"] = findings
    if any(x.get("severity") == "error" for x in findings):
        summary["status"] = "failed"
    return summary


def check_scene_audio(scene_path, wav_paths=None, sample_tolerance=0, drift_tolerance_s=0.04):
    """按场景期望时长/期望采样数检查分段 WAV，累计漂移不作逐段清零。"""
    root = _scene_root(scene_path)
    scenes = root.get("scenes") or root.get("chapters") or []
    external = wav_paths if wav_paths is not None else root.get("wavPaths")
    embedded = any(isinstance(s, dict) and (s.get("wavPath") or s.get("wav")) for s in scenes)
    if external is None and not embedded:
        return _audio_check_from_rows([], sample_tolerance, drift_tolerance_s) | {"status": "skipped"}
    rows = []
    cursor = 0.0
    base_dir = os.path.dirname(os.path.abspath(scene_path))
    for i, scene in enumerate(scenes):
        if not isinstance(scene, dict):
            rows.append({
                "scene_index": i,
                "findings": [_finding("error", "wav_scene_invalid", "第 %d 个场景不是对象" % (i + 1))],
            })
            continue
        start, end = _scene_bounds(scene, cursor)
        if end is not None:
            cursor = end
        path = _wav_path_for(scene, i, external)
        declared_rate = _integer(scene.get("sampleRate") or scene.get("sample_rate") or root.get("sampleRate") or root.get("sample_rate"))
        expected_raw = scene.get("expectedSamples", scene.get("expected_samples"))
        expected = _integer(expected_raw)
        row = {"scene_index": i, "title": str(scene.get("title") or scene.get("name") or scene.get("id") or ("场景 %d" % (i + 1)))}
        row_findings = []
        if expected_raw is not None and expected is None:
            row_findings.append(_finding("error", "wav_expected_invalid", "第 %d 段 expectedSamples 非法" % (i + 1)))
        if not path:
            row_findings.append(_finding("error", "wav_missing", "第 %d 段没有 WAV 路径" % (i + 1), scene_index=i))
            if expected is None and start is not None and end is not None and declared_rate:
                expected = int(round((end - start) * declared_rate))
            row.update({"expected_samples": expected, "actual_samples": None, "sample_rate": declared_rate, "findings": row_findings})
            rows.append(row)
            continue
        if not os.path.isabs(path):
            path = os.path.join(base_dir, path)
        row["path"] = path
        try:
            with wave.open(path, "rb") as wav:
                actual = wav.getnframes()
                actual_rate = wav.getframerate()
                row.update({
                    "actual_samples": actual,
                    "sample_rate": actual_rate,
                    "channels": wav.getnchannels(),
                    "sample_width_bytes": wav.getsampwidth(),
                })
        except (OSError, EOFError, wave.Error) as exc:
            row_findings.append(_finding(
                "error", "wav_read_failed", "第 %d 段 WAV 读取失败：%s" % (i + 1, str(exc)[:200]), scene_index=i,
            ))
            row.update({"expected_samples": expected, "actual_samples": None, "sample_rate": declared_rate})
        else:
            rate = declared_rate or actual_rate
            row["expected_sample_rate"] = rate
            if expected is None and start is not None and end is not None and end >= start:
                expected = int(round((end - start) * rate))
            if expected is None:
                row_findings.append(_finding(
                    "error", "wav_expected_missing", "第 %d 段缺少可计算期望采样的时长" % (i + 1), scene_index=i,
                ))
            row["expected_samples"] = expected
            row["expected_duration_s"] = _seconds(end - start) if start is not None and end is not None else None
            row["actual_duration_s"] = _seconds(actual / float(actual_rate)) if actual_rate else None
            if declared_rate and declared_rate != actual_rate:
                row_findings.append(_finding(
                    "error", "wav_sample_rate_mismatch", "第 %d 段 WAV 采样率与场景声明不符" % (i + 1),
                    scene_index=i, expected_sample_rate=declared_rate, actual_sample_rate=actual_rate,
                ))
        row["findings"] = row_findings
        rows.append(row)
    return _audio_check_from_rows(rows, sample_tolerance, drift_tolerance_s)


_FRAME_VALUE_RE = re.compile(r"lavfi\.signalstats\.YAVG=([-+0-9.eE]+)")
_FRAME_TIME_RE = re.compile(r"pts_time:(-?[0-9.]+)")


def parse_frame_differences(stderr):
    values = []
    current_time = None
    for line in (stderr or "").splitlines():
        time_match = _FRAME_TIME_RE.search(line)
        if time_match:
            current_time = _number(time_match.group(1))
        value_match = _FRAME_VALUE_RE.search(line)
        if value_match:
            value = _number(value_match.group(1))
            if value is not None:
                values.append({"time_s": _seconds(current_time), "difference_255": _seconds(value)})
    return values


def analyze_quality(probe, freeze_stderr="", silence_stderr="", frame_diff_stderr="",
                    min_bitrate_bps=200000, frame_diff_threshold=35.0):
    """内容风险提示全部非阻断；静态课件、章节切换和低码率不等于技术失败。"""
    findings = []
    video = probe.get("video") or {}
    fmt = probe.get("format") or {}
    duration = video.get("duration_s") if video.get("duration_s") is not None else fmt.get("duration_s")
    freeze = screencut.parse_freezedetect(freeze_stderr, duration)
    silence = screencut.parse_silencedetect(silence_stderr, duration) if probe.get("audio") else []
    for start, end in freeze:
        findings.append(_finding(
            "warning", "long_freeze", "检测到长静止画面 %.3f–%.3f 秒；可能是正常静态课件，请人工判断" % (start, end),
            start_s=_seconds(start), end_s=_seconds(end), duration_s=_seconds(end - start),
        ))
    for start, end in silence:
        findings.append(_finding(
            "warning", "long_silence", "检测到长静音 %.3f–%.3f 秒，请结合内容复核" % (start, end),
            start_s=_seconds(start), end_s=_seconds(end), duration_s=_seconds(end - start),
        ))
    bitrate = fmt.get("bit_rate_bps")
    if bitrate is not None and bitrate < min_bitrate_bps:
        findings.append(_finding(
            "warning", "low_bitrate", "容器码率 %d bps 低于提示阈值 %d bps；不据此判定内容失败" % (bitrate, min_bitrate_bps),
            bit_rate_bps=bitrate, threshold_bps=min_bitrate_bps,
        ))
    differences = parse_frame_differences(frame_diff_stderr)
    anomalies = [x for x in differences if x["difference_255"] > frame_diff_threshold]
    if anomalies:
        findings.append(_finding(
            "warning", "adjacent_frame_anomalies", "检测到 %d 处相邻帧差异常；可能是正常切镜，仅提示复核" % len(anomalies),
            count=len(anomalies), threshold_255=_seconds(frame_diff_threshold),
        ))
    return {
        "status": "passed",
        "long_freeze_spans": [[_seconds(s), _seconds(e)] for s, e in freeze],
        "long_silence_spans": [[_seconds(s), _seconds(e)] for s, e in silence],
        "bit_rate_bps": bitrate,
        "min_bitrate_bps": int(min_bitrate_bps),
        "adjacent_frame_diff": {
            "sample_count": len(differences),
            "threshold_255": _seconds(frame_diff_threshold),
            "max_difference_255": _seconds(max((x["difference_255"] for x in differences), default=0.0)),
            "mean_difference_255": _seconds(sum(x["difference_255"] for x in differences) / len(differences)) if differences else 0.0,
            "anomaly_count": len(anomalies),
            "anomalies": anomalies[:50],
        },
        "findings": findings,
        "policy": "advisory_only",
    }


def _signal_stderr(ffmpeg, src, kind, minimum_s):
    if kind == "freeze":
        args = ["-vf", "freezedetect=n=-60dB:d=%.3f" % minimum_s, "-map", "0:v:0", "-an"]
    elif kind == "silence":
        args = ["-vn", "-af", "silencedetect=noise=-30dB:d=%.3f" % minimum_s, "-map", "0:a:0"]
    else:
        args = [
            "-map", "0:v:0", "-an", "-vf",
            "scale=160:-2,format=gray,tblend=all_mode=difference,signalstats,"
            "metadata=print:key=lavfi.signalstats.YAVG",
        ]
    cmd = [ffmpeg, "-hide_banner", "-nostats", "-i", src] + args + ["-f", "null", "-"]
    proc = _run(cmd, _SIGNAL_TIMEOUT_S, kind + "_detection_exception")
    if proc.returncode != 0:
        raise QaError(kind + "_detection_failed", kind + " 检测进程失败", {"stderr_tail": _tail(proc.stderr)})
    return _text(proc.stderr)


def overview_geometry(frame_count, tile_width=320, tile_height=180, columns=3, margin=8, padding=8):
    """ffmpeg tile 的实际画布公式；10 帧/3 列应为 4 行而非固定 3 行。"""
    count = max(1, int(frame_count))
    columns = max(1, int(columns))
    rows = (count + columns - 1) // columns
    return {
        "frame_count": int(frame_count),
        "columns": columns,
        "rows": rows,
        "tile_width": int(tile_width),
        "tile_height": int(tile_height),
        "margin": int(margin),
        "padding": int(padding),
        "width": columns * int(tile_width) + 2 * int(margin) + (columns - 1) * int(padding),
        "height": rows * int(tile_height) + 2 * int(margin) + (rows - 1) * int(padding),
    }


def plan_frames(chapters, cues, duration_s, fps=30.0):
    """章节和字幕各取起点、中点、终点；终点向内夹一帧，同毫秒抽样去重。"""
    fps = fps if fps and fps > 0 else 30.0
    duration = max(0.0, _number(duration_s, 0.0))
    inset = max(0.001, 1.0 / fps)
    last = max(0.0, duration - inset)
    requests = {}

    def add(time_s, label, ending=False):
        value = _number(time_s)
        if value is None:
            return
        value = min(last, max(0.0, value - (inset if ending else 0.0)))
        key = round(value, 3)
        entry = requests.setdefault(key, {"t": key, "labels": []})
        if label not in entry["labels"]:
            entry["labels"].append(label)

    for pos, chapter in enumerate(chapters or []):
        label = "chapter:%s" % (chapter.get("index", pos) + 1)
        add(chapter.get("start"), label + ":start")
        add((chapter["start"] + chapter["end"]) / 2.0, label + ":middle")
        add(chapter.get("end"), label + ":end", ending=True)
    for pos, cue in enumerate(cues or []):
        label = "subtitle:%s" % cue.get("index", pos + 1)
        start = cue.get("start_s", cue.get("start"))
        end = cue.get("end_s", cue.get("end"))
        add(start, label + ":start")
        if start is not None and end is not None:
            add((start + end) / 2.0, label + ":middle")
        add(end, label + ":end", ending=True)
    if not requests and duration > 0:
        add(0.0, "video:start")
        add(duration / 2.0, "video:middle")
        add(duration, "video:end", ending=True)
    return [requests[key] for key in sorted(requests)]


def extract_frames(ffmpeg, src, output_dir, plan):
    """唯一写文件分支；调用方显式给 framesOut 后才进入。"""
    try:
        os.makedirs(output_dir, exist_ok=True)
    except OSError as exc:
        raise QaError("frames_output_error", "无法创建 framesOut：%s" % str(exc)[:300]) from exc
    records = []
    for i, item in enumerate(plan):
        path = os.path.join(output_dir, "frame_%06d.png" % i)
        if not screencut.render_frame(ffmpeg, src, path, item["t"]):
            raise QaError(
                "frame_extract_failed", "抽取 %.3f 秒画面失败" % item["t"],
                {"status": "failed", "directory": output_dir, "frames": records, "failed": item},
            )
        records.append({"file": path, "t": item["t"], "labels": item["labels"]})
    geometry = overview_geometry(len(records))
    overview_path = os.path.join(output_dir, "overview.png")
    vf = (
        "scale=320:180:force_original_aspect_ratio=decrease,"
        "pad=320:180:(ow-iw)/2:(oh-ih)/2,"
        "tile=3x{rows}:margin=8:padding=8:color=0xDDDDDD:nb_frames={count}".format(
            rows=geometry["rows"], count=len(records),
        )
    )
    cmd = [
        ffmpeg, "-y", "-hide_banner", "-nostats", "-framerate", "1", "-start_number", "0",
        "-i", os.path.join(output_dir, "frame_%06d.png"), "-vf", vf,
        "-frames:v", "1", "-update", "1", overview_path,
    ]
    proc = _run(cmd, _FRAME_TIMEOUT_S, "overview_exception")
    if proc.returncode != 0 or not os.path.isfile(overview_path) or os.path.getsize(overview_path) == 0:
        raise QaError(
            "overview_failed", "抽帧总览生成失败",
            {"status": "failed", "directory": output_dir, "frames": records, "stderr_tail": _tail(proc.stderr)},
        )
    actual_width, actual_height = screencut._png_size(overview_path)
    geometry.update({"file": overview_path, "actual_width": actual_width, "actual_height": actual_height})
    return {"status": "passed", "directory": output_dir, "frames": records, "overview": geometry}


def _request_number(request, key, default, minimum=None):
    value = _number(request.get(key), float(default))
    if minimum is not None:
        value = max(float(minimum), value)
    return value


def _run_qa(request):
    if not isinstance(request, dict):
        report = _base_report()
        report["findings"].append(_finding("error", "invalid_request", "请求必须是 JSON 对象"))
        return _finalize(report)
    src = str(request.get("srcPath") or "").strip()
    report = _base_report(src)
    if not src or not os.path.isfile(src):
        report["findings"].append(_finding("error", "no_source", "找不到要验收的视频 srcPath"))
        return _finalize(report)
    ffmpeg = screencut._ffmpeg_bin()
    ffprobe = _ffprobe_bin(ffmpeg)
    try:
        probe = probe_media(ffprobe, src)
    except QaError as exc:
        report["checks"]["probe"] = {"status": "failed"} | exc.data
        report["findings"].append(_finding("error", exc.code, exc.message))
        return _finalize(report)
    report["checks"]["probe"] = {"status": "passed"} | probe
    decoded = False
    try:
        report["checks"]["decode"] = decode_media(ffmpeg, src)
        decoded = True
    except QaError as exc:
        report["checks"]["decode"] = {"status": "failed", "passed": False} | exc.data
        report["findings"].append(_finding("error", exc.code, exc.message))

    scene_path = str(request.get("scenePath") or "").strip()
    scene_scenes = []
    if scene_path:
        try:
            root = _scene_root(scene_path)
            scene_scenes = root.get("scenes") or root.get("chapters") or []
            report["checks"]["scenes"] = {"status": "passed", "path": scene_path, "count": len(scene_scenes)}
        except QaError as exc:
            report["checks"]["scenes"] = {"status": "failed"}
            report["findings"].append(_finding("error", exc.code, exc.message))
    raw_chapters = request.get("chapters") if isinstance(request.get("chapters"), list) else scene_scenes
    duration = probe["video"]["duration_s"]
    if duration is None:
        duration = probe["format"]["duration_s"]
    chapters, chapter_findings = _normalize_chapters(raw_chapters, duration)
    if raw_chapters or chapter_findings:
        report["checks"]["chapters"] = {
            "status": "failed" if chapter_findings else "passed",
            "count": len(chapters), "items": chapters, "findings": chapter_findings,
        }
        report["findings"].extend(chapter_findings)

    cues = []
    srt_path = str(request.get("srtPath") or "").strip()
    if srt_path:
        try:
            with open(srt_path, "r", encoding="utf-8-sig") as handle:
                srt_text = handle.read()
            srt = check_srt(srt_text, duration, chapters)
        except (OSError, UnicodeError) as exc:
            srt = {
                "status": "failed", "cue_count": 0, "cues": [],
                "findings": [_finding("error", "srt_read_failed", "字幕读取失败：%s" % str(exc)[:300])],
            }
        srt.pop("chapters", None)
        cues = srt.get("cues") or []
        report["checks"]["srt"] = srt
        report["findings"].extend(srt["findings"])

    if scene_path and report["checks"].get("scenes", {}).get("status") == "passed":
        try:
            audio = check_scene_audio(
                scene_path, request.get("wavPaths"),
                int(_request_number(request, "sampleTolerance", 0, 0)),
                _request_number(request, "driftToleranceS", 0.04, 0),
            )
        except QaError as exc:
            audio = {"status": "failed", "findings": [_finding("error", exc.code, exc.message)]}
        report["checks"]["wav"] = audio
        report["findings"].extend(audio.get("findings") or [])

    if decoded:
        freeze_min = _request_number(request, "minFreezeS", 8.0, 0.2)
        silence_min = _request_number(request, "minSilenceS", 8.0, 0.2)
        signal_errors = []
        stderr_by_kind = {"freeze": "", "silence": "", "diff": ""}
        kinds = ["freeze"] + (["silence"] if probe.get("audio") else []) + ["diff"]
        for kind in kinds:
            minimum = freeze_min if kind == "freeze" else silence_min
            try:
                stderr_by_kind[kind] = _signal_stderr(ffmpeg, src, kind, minimum)
            except QaError as exc:
                signal_errors.append(_finding("error", exc.code, exc.message, **exc.data))
        quality = analyze_quality(
            probe, stderr_by_kind["freeze"], stderr_by_kind["silence"], stderr_by_kind["diff"],
            int(_request_number(request, "minBitrateBps", 200000, 0)),
            _request_number(request, "frameDiffThreshold", 35.0, 0),
        )
        quality["status"] = "partial" if signal_errors else "passed"
        quality["detections_requested"] = kinds
        quality["findings"] = signal_errors + quality["findings"]
        report["checks"]["signals"] = quality
        report["findings"].extend(quality["findings"])
    else:
        report["checks"]["signals"] = {"status": "skipped", "reason": "decode_failed"}

    frames_out = str(request.get("framesOut") or "").strip()
    if frames_out:
        if decoded:
            plan = plan_frames(chapters, cues, duration, (probe["video"].get("fps") or 30.0))
            if not plan:
                report["checks"]["frames"] = {"status": "skipped", "reason": "no_frame_points"}
                report["findings"].append(_finding("warning", "frames_not_planned", "没有章节、字幕或有效时长可规划抽帧"))
            else:
                try:
                    report["checks"]["frames"] = extract_frames(ffmpeg, src, frames_out, plan)
                except QaError as exc:
                    report["checks"]["frames"] = exc.data | {"status": "failed"}
                    report["findings"].append(_finding("error", exc.code, exc.message))
        else:
            report["checks"]["frames"] = {"status": "skipped", "reason": "decode_failed"}
    return _finalize(report)


def _report_input_paths(request):
    paths = []
    for key in ("srcPath", "srtPath", "scenePath"):
        value = str(request.get(key) or "").strip()
        if value:
            paths.append(value)
    scene_path = str(request.get("scenePath") or "").strip()
    base_dir = os.path.dirname(os.path.abspath(scene_path)) if scene_path else os.getcwd()

    def add_wav(raw):
        value = str(raw or "").strip()
        if value:
            paths.append(value if os.path.isabs(value) else os.path.join(base_dir, value))

    def add_wav_collection(value):
        if isinstance(value, dict):
            values = value.values()
        elif isinstance(value, (list, tuple)):
            values = value
        else:
            return
        for item in values:
            add_wav(item)

    add_wav_collection(request.get("wavPaths"))
    if scene_path:
        try:
            root = _scene_root(scene_path)
        except QaError:
            root = None
        if root is not None:
            add_wav_collection(root.get("wavPaths"))
            scenes = root.get("scenes") or root.get("chapters") or []
            for scene in scenes:
                if isinstance(scene, dict):
                    add_wav(scene.get("wavPath"))
                    add_wav(scene.get("wav"))
    return paths


def _report_path_key(path):
    return os.path.normcase(os.path.realpath(os.path.abspath(path)))


def _write_requested_report(request, report):
    if not isinstance(request, dict):
        return report
    path = str(request.get("reportPath") or "").strip()
    if not path:
        return report
    tmp_path = None
    fd = None
    try:
        report_key = _report_path_key(path)
        collision = next((p for p in _report_input_paths(request) if _report_path_key(p) == report_key), None)
        if collision is not None:
            report["checks"]["report"] = {"status": "failed", "path": path}
            report["findings"].append(_finding(
                "error", "report_input_collision", "reportPath 不得覆盖任何输入文件", path=path, input_path=collision,
            ))
            return _finalize(report)
        report["checks"]["report"] = {"status": "passed", "path": path}
        payload = json.dumps(report, ensure_ascii=False, allow_nan=False, indent=2) + "\n"
        directory = os.path.dirname(os.path.abspath(path))
        fd, tmp_path = tempfile.mkstemp(prefix=".studio-qa-", suffix=".tmp", dir=directory)
        handle = os.fdopen(fd, "w", encoding="utf-8", newline="\n")
        fd = None
        with handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
        tmp_path = None
    except (OSError, TypeError, ValueError) as exc:
        report["checks"]["report"] = {"status": "failed", "path": path}
        report["findings"].append(_finding(
            "error", "report_write_failed", "reportPath 写入失败：%s" % str(exc)[:300], path=path,
        ))
        return _finalize(report)
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
    return report


def run_qa(request):
    """运行显式视频验收；只按 reportPath/framesOut 写文件，其余结果仅返回。"""
    try:
        report = _run_qa(request)
    except Exception as exc:  # noqa: BLE001 外层仍保证 stdin/stdout JSON 契约
        src = str(request.get("srcPath") or "") if isinstance(request, dict) else ""
        report = _base_report(src)
        report["findings"].append(_finding(
            "error", "internal_error", "验收未完成：%s: %s" % (type(exc).__name__, str(exc)[:300]),
        ))
        report = _finalize(report)
    return _write_requested_report(request, report)


def main():
    try:
        request = json.loads(sys.stdin.read())
    except (TypeError, ValueError) as exc:
        report = _base_report()
        report["findings"].append(_finding("error", "invalid_json", "stdin 不是合法 JSON：%s" % str(exc)[:200]))
        report = _finalize(report)
    else:
        report = run_qa(request)
    print(json.dumps(report, ensure_ascii=False, allow_nan=False), flush=True)


if __name__ == "__main__":
    main()
