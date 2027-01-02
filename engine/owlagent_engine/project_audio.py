"""让旁白按原始语句进入时间线，不随避让烧录字幕的画面切点截断。"""
from __future__ import annotations

import re
import uuid

from . import screencut, videoqa

_RATE = 48000


def options(fields):
    if fields.get("声音", "自动") not in ("自动", "原声", "静音"):
        raise ValueError("声音可选自动、原声或静音")
    if "配乐区间" in fields:
        m = re.fullmatch(r"(\d{1,6}(?:\.\d{1,4})?)\s*[-至–]\s*(\d{1,6}(?:\.\d{1,4})?)", fields["配乐区间"])
        if not m or fields.get("声音") == "静音":
            raise ValueError("配乐区间请填写原片中无人声的起止秒数，并启用原声")
        a, b = map(float, m.groups())
        if not 1 <= b-a <= 90:
            raise ValueError("请指定原片中 1 到 90 秒的纯音乐片段")
        fields["配乐区间"] = [a, b]


def check(fields, source, cues):
    mode = fields.get("声音", "自动" if fields.get("完整机位") or fields.get("配乐区间") else "静音")
    bed = fields.get("配乐区间")
    if not source.get("audio"):
        if mode == "原声" or bed:
            raise ValueError("没有找到原片音轨，请检查素材，或选择静音")
        return False
    if bed:
        a, b = bed
        length = source["audio"].get("duration_s") or source["format"].get("duration_s")
        if not length or b > length or any(c["start_s"] < b and c["end_s"] > a for c in cues):
            raise ValueError("配乐区间超出原片音轨或含有字幕对白，请重新选择无人声的片段")
    return mode != "静音"


def handles(cue, timeline, index, fps):
    """把避让烧录字幕损失的句首、句尾时间还给旁白。优先借用前后插镜。"""
    start, end = cue["剪辑区间秒"]
    lead = tail = 0
    if not index or timeline[index-1][0] is not None:
        lead = max(0, round((start - cue["start_s"]) * fps))
    if not cue.get("连续原声") and (index+1 == len(timeline) or timeline[index+1][0] is not None):
        tail = max(0, round((cue["end_s"] - end) * fps))
    cue["原声余量帧"] = [lead, tail]
    return lead, tail


def dialogue(timeline, cues, shots, fps, reference=()):
    """实拍相邻时按实际剪辑点衔接。前后有插镜时，允许声音先入、后出。"""
    head = len(shots)-len(timeline)
    offset = sum(s["count"] for s in shots[:head])
    rows = []
    for i, ((idx, _), shot) in enumerate(zip(timeline, shots[-len(timeline):])):
        position = offset / fps
        offset += shot["count"]
        if idx is None:
            continue
        cue = cues[idx]
        a, b = cue["剪辑区间秒"]
        lead, tail = cue.get("原声余量帧", (0, 0))
        first = max(cue["start_s"], a-lead/fps)
        last = min(cue["end_s"], b+tail/fps)
        if i > 0 and timeline[i-1][0] is None:
            first = max(cue["start_s"], a - shots[head+i-1]["count"] / (2*fps))
        if i+1 < len(timeline) and timeline[i+1][0] is None:
            last = min(cue["end_s"], b + shots[head+i+1]["count"] / (2*fps))
        # 部分 SRT 相邻两句有数十毫秒重叠，优先在下一句开口之前结束。
        if last > b:
            later = [s["start_s"] for s in reference if s["start_s"] > cue["start_s"]]
            if later:
                last = max(b, min(last, min(later)-.045))
        start = max(0., position + lead/fps + first - a)
        cue["原声区间秒"] = [round(first, 4), round(last, 4)]
        rows.append((first, last-first, start))
    return rows


def _continuous(rows):
    """相邻两句来自同一段原声时只做一次淡入淡出。允许 30 帧成片内半帧的取整误差。"""
    merged = []
    for start, length, when in rows:
        if merged:
            a, previous, pos = merged[-1]
            if abs(a+previous-start) <= .0001 and abs(pos+previous-when) <= 1/60 + .0001:
                merged[-1] = (a, start+length-a, pos)
                continue
        merged.append((start, length, when))
    return merged


def _gain(ff, raw, pcm):
    """按整段响度设置固定增益，保留强弱变化。限制弱录音增益和真峰值。"""
    import json
    import math
    from . import procutil

    result = procutil.run([ff,"-nostdin","-hide_banner","-filter_threads","1",*raw,str(pcm),
                           "-af","loudnorm=I=-16:TP=-1.8:LRA=11:print_format=json","-f","null","-"],
                          capture_output=True,timeout=180,bind_lifetime=True)
    text = (result.stderr or b"").decode("utf-8","replace")
    match = re.search(r'\{\s*"input_i"\s*:[^{}]+\}',text)
    if result.returncode or not match:
        raise ValueError("配乐响度检测失败，请检查本地音视频组件。")
    data = json.loads(match.group())
    level,peak = float(data["input_i"]),float(data["input_tp"])
    if not math.isfinite(peak) or peak < -70.:
        raise ValueError("配乐音轨没有可用声音，请检查音频文件。")
    if not math.isfinite(level):
        return min(3., -2.-peak)
    return min(12., -16.-level, -1.8-peak)


def prepare_music(ff, source, folder, seconds, status=None):
    """给视频配乐与三维拍摄共用。先在短任务队列内解码、对齐和校准，再交给成片混音。"""
    from . import media_budget, music_timing
    import tempfile

    if source.stat().st_size>64*1024**2:
        raise ValueError("配乐请使用 64 MB 以内的纯音乐文件。")
    if not .25<=seconds<=600:
        raise ValueError("合入配乐支持 0.25 到 600 秒的成片。")
    wanted = round(seconds*_RATE)
    with media_budget.slot("audio-fit",min(2,media_budget.video_jobs()),status,idle_timeout=180):
        if status:
            status("正在按成片时长衔接配乐，检查响度和峰值…")
        track = folder/"score.wav"
        with tempfile.TemporaryDirectory(dir=folder,prefix="fit-") as temp:
            from pathlib import Path
            folder = Path(temp)
            original = folder/"track.pcm"
            n = music_timing._decode(ff,source,original)
            if n<_RATE:
                raise ValueError("请提供至少 1 秒的纯音乐。")
            pcm,note = music_timing.fit_pcm(ff,folder,original,wanted)
            if pcm is None:
                raise ValueError("配乐原曲太短，请提供不少于成片时长十六分之一的纯音乐。")
            raw = ["-f","s16le","-ar",str(_RATE),"-ac","2","-i"]
            db = _gain(ff,raw,pcm)
            # WAV 作为中间轨避免反复压缩。结尾由混音器统一收束，原曲文件不改动。
            music_timing._run(ff,*raw,pcm,"-af",f"volume={db:.4f}dB","-c:a","pcm_s16le",track)
        return track,wanted/_RATE


def mix(ff, source, target, rows, seconds, bed=None, *, keep_source=False, status=None, video_source=None):
    """复制视频流合入 48 kHz 原声。仅在明确指定时循环配乐，在接缝处交叉淡化。"""
    work = target.with_name(f".mix-{uuid.uuid4().hex}{target.suffix}")
    try:
        return _mix(ff, source, target, rows, seconds, bed, work, keep_source, status, video_source or target)
    finally:
        work.unlink(missing_ok=True)


def _mix(ff, source, target, rows, seconds, bed, work, keep_source, status, video_source):
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-y", "-nostdin", "-i", str(video_source)]
    samples = round(seconds * _RATE)
    graph = []
    fmt = f"aresample={_RATE}:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo"
    rows = _continuous(rows)
    for i, (start, duration, position) in enumerate(rows, 1):
        cmd.extend(["-ss", f"{start:.6f}", "-t", f"{duration:.6f}", "-i", str(source)])
        ramp = min(.036, duration*.1)
        graph.append(f"[{i}:a:0]{fmt},asetpts=N/SR/TB,afade=t=in:d={ramp:.6f},"
                     f"afade=t=out:st={duration-ramp:.6f}:d={ramp:.6f},adelay={round(position*_RATE)}S:all=1[v{i}]")
    if keep_source:
        if rows:
            raise ValueError("现场声与剪辑好的旁白只能保留一组。")
        graph.append(f"[0:a:0]{fmt},asetpts=N/SR/TB,apad=whole_len={samples},atrim=end_sample={samples}[vox]")
    if not keep_source and not rows and not bed:
        raise ValueError("没有可用的旁白或配乐音轨")
    if rows:
        names = "".join(f"[v{i+1}]" for i in range(len(rows)))
        graph.append(f"{names}amix=inputs={len(rows)}:normalize=0:duration=longest,apad=whole_len={samples},atrim=end_sample={samples}[vox]")
    output = "[vox]"
    if bed:
        start, stop = bed
        length = round((stop-start)*_RATE)
        if length < 5:
            raise ValueError("配乐片段过短")
        cmd.extend(["-ss", f"{start:.6f}", "-t", f"{stop-start:.6f}", "-i", str(source)])
        prefix = f"[{len(rows)+1}:a:0]{fmt},asetpts=N/SR/TB,apad=whole_len={length},atrim=end_sample={length}"
        if length < samples:
            fade = min(_RATE//2, length//5)
            graph.extend([
                prefix + ",asplit=4[begin][h][m][t]",
                f"[begin]atrim=end_sample={fade}[first]",
                f"[m]atrim=start_sample={fade}:end_sample={length-fade},asetpts=N/SR/TB[mid]",
                f"[h]atrim=end_sample={fade}[head]",
                f"[t]atrim=start_sample={length-fade},asetpts=N/SR/TB[tail]",
                f"[tail][head]acrossfade=ns={fade}:c1=qsin:c2=qsin[seam]",
                f"[mid][seam]concat=n=2:v=0:a=1,aloop=loop={samples//(length-fade)+1}:size={length-fade}[cycle]",
            ])
            prefix = "[first][cycle]concat=n=2:v=0:a=1"
        fade_out = min(seconds*.2, .55 if length != samples else .14)
        graph.append(prefix + f",atrim=end_sample={samples},afade=t=in:d=0.015,"
                     f"afade=t=out:st={seconds-fade_out:.6f}:d={fade_out:.6f},volume={.54 if rows or keep_source else 1}[music]")
        output = "[music]"
        if rows or keep_source:
            graph.extend([
                "[vox]asplit=2[speech][control]",
                "[music][control]sidechaincompress=threshold=0.027:ratio=5:attack=15:release=290[bed]",
                "[speech][bed]amix=inputs=2:normalize=0:duration=first[sum]",
            ])
            output = "[sum]"
    graph.append(output + f"alimiter=limit=0.86:level=0:latency=1,atrim=end_sample={samples},asetpts=N/SR/TB[mix]")
    cmd.extend(["-filter_complex", ";".join(graph), "-map", "0:v:0", "-map", "[mix]", "-map_metadata", "-1", "-map_chapters", "-1", "-c:v", "copy",
                "-c:a", "aac", "-b:a", "224k", "-movie_timescale", "48000", "-movflags", "+faststart", str(work)])
    if not screencut._run_render(cmd, str(work), on_wait=status):
        raise ValueError("合成原声音轨失败，请检查音视频组件")
    result = videoqa.probe_media(videoqa._ffprobe_bin(ff), str(work), count_frames=False)
    audio = result.get("audio")
    if not audio or abs((audio.get("duration_s") or 0)-seconds) > .002:
        raise ValueError("原声音轨长度与成片不符")
    work.replace(target)
    return audio
