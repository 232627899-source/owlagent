"""给对话裁剪工具的可组合画布。只向滤镜传入校验后的数值及颜色。"""
from __future__ import annotations

import math
import re

from . import screencut

_ASPECTS = {
    "16:9": (1920, 1080), "9:16": (1080, 1920), "1:1": (1080, 1080),
    "4:5": (1080, 1350), "4:3": (1440, 1080), "3:4": (1080, 1440),
    "21:9": (2520, 1080),
}
_FULL = (0, 0, 1, 1)
_PRESETS = {
    "single": [_FULL],
    "side_by_side": [(0, 0, .5, 1), (.5, 0, .5, 1)],
    "stack": [(0, 0, 1, .5), (0, .5, 1, .5)],
    "pip": [_FULL, (.64, .05, .32, .32)],
    "grid": [(x, y, .5, .5) for y in (0, .5) for x in (0, .5)],
}
_FITS = ("contain", "cover", "blur")


def _number(x, name, maximum=1):
    if isinstance(x, bool) or not isinstance(x, (float, int)) or not math.isfinite(x) or not 0 <= x <= maximum:
        raise ValueError(f"{name} 超出范围，要求 0 到 {maximum}。")
    return float(x)


def _rect(rect, width, height):
    if not isinstance(rect, (list, tuple)) or len(rect) != 4:
        raise ValueError("画面位置 rect 应为 [左,顶,宽,高] 四个比例。")
    x, y, w, h = [_number(v, "画面位置") for v in rect]
    if x + w > 1.000001 or y + h > 1.000001:
        raise ValueError("画面超出画布。")
    # 将相邻格的共同边界落在同一偶数像素，避免接缝。
    left, top = round(x * width / 2) * 2, round(y * height / 2) * 2
    rw = round((x + w) * width / 2) * 2 - left
    rh = round((y + h) * height / 2) * 2 - top
    if min(rw, rh) < 16:
        raise ValueError("每个画面至少需要 16 × 16 像素。")
    return left, top, rw, rh


def _canvas(layout,video):
    if not isinstance(layout, dict) or not video:
        raise ValueError("版式需要视频源和 layout 对象。")
    aspect = str(layout.get("aspect") or "").replace("：", ":")
    if aspect and aspect not in _ASPECTS:
        raise ValueError("该比例请直接指定 width 和 height。")
    default = _ASPECTS.get(aspect, (video["width"], video["height"]))
    w, h = layout.get("width", default[0]), layout.get("height", default[1])
    if any(type(v) is not int or v % 2 or not 64 <= v <= 4096 for v in (w, h)) or w * h > 4096 * 2160:
        raise ValueError("画幅宽高用 64 到 4096 的偶数，最大 4096 × 2160 或等面积。")
    if aspect and abs(w * default[1] / (h * default[0]) - 1) > .005:
        raise ValueError("画幅宽高与指定比例矛盾，请核对。")
    fps = layout.get("fps", 30)
    if type(fps) is not int or not 1 <= fps <= 60:
        raise ValueError("帧率应为 1 到 60 的整数。")
    bg = str(layout.get("background", "101823")).removeprefix("#")
    if not re.fullmatch("[0-9a-fA-F]{6}", bg):
        raise ValueError("底色请用六位十六进制色号。")
    return w,h,fps,bg


def _cues(layout,length, *, requested=0.):
    cues = layout.get("cues", [])
    if not isinstance(cues, list) or any(not isinstance(c, dict) or not isinstance(c.get("text"), str) or
                                        not isinstance(c.get("style", {}), dict) for c in cues):
        raise ValueError("字幕需包含开始秒、结束秒和文字。")
    limit = max(length, requested)
    if any(c.get("kind","caption") not in ("caption","title","footer") or
           not _number(c.get("start"), "字幕起点", length) < min(length, _number(c.get("end"), "字幕终点", limit))
           for c in cues):
        raise ValueError("请检查字幕类型、起止时间和成片长度。")
    if requested > length:
        # 末镜量化时最多缩短半帧。允许字幕写到用户指定的结尾，导出仍以实际帧数收尾。
        cues = [dict(c, end=min(length, c["end"])) for c in cues]
    captions = [c for c in cues if c.get("kind","caption")=="caption"]
    timed = screencut.normalize_export_cues(captions)
    if len(timed) != len(captions):
        raise ValueError("字幕空白、冲突或超出成片区间。")
    if len(captions)!=len(cues):
        from . import video_titles
        timed.extend(video_titles.prepare(c) for c in cues if c.get("kind") in ("title","footer"))
        timed.sort(key=lambda c:c["start"])
        ends = 0
        for cue in timed:
            if cue.get("kind")=="footer":
                if cue["start"]<ends:
                    raise ValueError("下方说明不能同时显示两段文字，请错开起止时间。")
                ends=cue["end"]
    return timed


def _picture_height(cues,height):
    # 全片一次确定下方说明区，不会随字幕进出缩放、跳动。1920×1280 可无损容纳 1920×1080 画面。
    if not any(c.get("kind")=="footer" for c in cues):
        return height
    return height - 2*round(height*5/64)


def plan(layout,video,start,length):
    w,h,fps,bg = _canvas(layout,video)
    mode = layout.get("mode", "single")
    boxes = _PRESETS.get(str(mode))
    panels = layout.get("panels", [{}])
    if not isinstance(panels, list) or not 1 <= len(panels) <= 12:
        raise ValueError("画面列表需要 1 到 12 个镜头。")
    if mode != "custom" and (not boxes or len(panels) != len(boxes)):
        raise ValueError("请按所选版式提供对应数量的画面，或选 custom 自定义位置。")
    layers = []
    covered = 0
    cues = _cues(layout,length)
    picture = _picture_height(cues,h)
    for i, panel in enumerate(panels):
        if not isinstance(panel, dict):
            raise ValueError("每个画面应为一个对象。")
        if any(key in panel for key in ("speed","volume","transition","transition_seconds")):
            raise ValueError(f"第 {i+1} 个画面的变速、原声或转场设置仅用于顺序剪辑。")
        rect = _rect(panel.get("rect", boxes[i] if boxes else None), w, picture)
        fit = panel.get("fit", layout.get("fit", "contain"))
        if fit not in _FITS:
            raise ValueError("画面适配方式须选 contain / cover / blur。")
        t = _number(panel.get("at", 0), "成片开始秒", length)
        duration = _number(panel.get("duration", length - t), "镜头时长", length)
        if duration * fps < 1 or t + duration > length + .00001:
            raise ValueError("镜头不足一帧或超出成片时长。")
        path = panel.get("source_path")
        if "source_path" in panel and (not isinstance(path, str) or not path.strip()):
            raise ValueError("请给出有效的视频源路径。")
        offset = _number(panel.get("start", 0 if path else start + t), "素材起点", 1e8)
        focus = panel.get("focus", [.5, .5])
        if not isinstance(focus, list) or len(focus) != 2:
            raise ValueError("焦点 focus 应为 [横向,纵向] 两个比例。")
        layers.append((rect, fit, path, offset, t, duration, [_number(v, "焦点") for v in focus]))
    for _, _, _, _, at, duration, _ in sorted(layers, key=lambda layer: layer[4]):
        if at > covered + .00001:
            raise ValueError("剪辑时间线存在空白段，请补齐镜头。")
        covered = max(covered, at + duration)
    if covered < length - .00001:
        raise ValueError("最后一个镜头提前结束，请补齐片尾。")
    return w,h,fps,bg,layers,cues


def _layout_filter(i, width, height, fit, focus, bg):
    graph = (screencut.build_canvas_vfilter(width,height,fit)
             .replace("[cbz",f"[p{i}cbz").replace("color=black","color=0x"+bg))
    if fit=="cover":
        graph += f":x=(iw-ow)*{focus[0]:.6f}:y=(ih-oh)*{focus[1]:.6f}"
    return graph


def _export(ff,cmd,filters,last,sound,canvas,cues,frames,target,status):
    from pathlib import Path
    import tempfile

    width,height,fps,_ = canvas
    with tempfile.TemporaryDirectory(prefix=".owl-layout-",dir=target.parent) as tmp:
        folder = Path(tmp)
        caption = ""
        if cues:
            from . import video_titles
            picture = _picture_height(cues,height)
            floating = [c for c in cues if c.get("kind")!="footer"]
            font = ":fontsdir=." if screencut.stage_font(tmp) else ""
            if floating:
                text,n = video_titles.document(floating,width,picture)
                if not n:
                    raise ValueError("字幕没有可显示的时段，请检查起止时间。")
                (folder/"captions.ass").write_text(text,encoding="utf-8")
                caption = ",subtitles=captions.ass"+font
            if picture<height:
                fixed = [c for c in cues if c.get("kind")=="footer"]
                text=video_titles.footer_document(fixed,width,height,height-picture)
                (folder/"footer.ass").write_text(text,encoding="utf-8")
                caption += f",pad={width}:{height}:0:0:color=0x101823,subtitles=footer.ass"+font
        filters.append(f"{last}trim=end_frame={frames},settb=1/{fps},setpts=N{caption},format=yuv420p[video]")
        script = folder/"edit.txt"
        script.write_text(";".join(filters),encoding="utf-8")
        cmd.extend([*screencut._filter_script_args(ff,str(script)),"-map","[video]"])
        if sound:
            cmd.extend(["-map",sound,"-c:a","aac","-ar","48000","-b:a","224k"])
        cmd.extend(["-map_metadata","-1","-map_chapters","-1","-t",f"{frames/fps:.9f}",
                    "-c:v","libx264","-preset","veryfast","-crf","17","-pix_fmt","yuv420p",
                    "-r",str(fps),"-movie_timescale","48000","-movflags","+faststart",str(target.resolve())])
        if not screencut._run_render(cmd,str(target.resolve()),cwd=tmp,on_wait=status):
            raise ValueError("画面合成失败，已保留原片。")
    return width,height,fps


def _input(cmd,path,offset,duration):
    cmd.extend(["-ss",f"{offset:.9f}","-t",f"{duration:.9f}","-i",str(path.resolve())])


def render(ff,source,probe,start,length,layout,target,resolve,*,status=None):
    width,height,fps,bg,layers,cues = plan(layout,probe.get("video"),start,length)
    frames = round(length*fps)
    if not frames:
        raise ValueError("成片不足一帧。")
    cmd = [ff,"-nostdin","-n","-hide_banner","-loglevel","error"]
    picture = _picture_height(cues,height)
    filters = [f"color=c=0x{bg}:s={width}x{picture}:r={fps}:d={(frames+1)/fps:.9f}[base0]"]
    inputs = {}

    def add_input(path,offset,duration):
        key = (path,offset,duration)
        if key not in inputs:
            inputs[key] = len(inputs)
            _input(cmd,path,offset,duration)
        return inputs[key]

    sound = None
    if probe.get("audio"):
        add_input(source,start,length)
        samples = round(frames*48000/fps)
        filters.append(f"[0:a:0]aresample=48000:async=1:first_pts=0,asetpts=N/SR/TB,apad=whole_len={samples},atrim=end_sample={samples}[a]")
        sound = "[a]"
    for i, ((x,y,w,h),fit,ref,offset,at,duration,focus) in enumerate(layers):
        path,available = resolve(ref)
        if not available or offset+duration>available+.001:
            raise ValueError(f"第 {i+1} 个镜头超出视频源时长。")
        index = add_input(path,offset,duration)
        vf = _layout_filter(i,w,h,fit,focus,bg)
        # 同一分界点共用整数帧号。避免时间基不同的相邻镜头在切口露出一帧底色。
        first,last = round(at*fps),round((at+duration)*fps)
        if first>=last:
            raise ValueError(f"第 {i+1} 个镜头在当前帧率下不足一帧。")
        filters.append(f"[{index}:v:0]fps={fps}:start_time=0,{vf},setsar=1,"
                       f"tpad=stop_mode=clone:stop=2,trim=end_frame={last-first},settb=1/{fps},setpts=N+{first}[layer{i}]")
        filters.append(f"[base{i}][layer{i}]overlay={x}:{y}:eof_action=pass:repeatlast=0:"
                       f"enable='between(n,{first},{last-1})'[base{i+1}]")
    return _export(ff,cmd,filters,f"[base{len(layers)}]",sound,(width,height,fps,bg),cues,frames,target,status)


_TRANSITIONS = ("cut","fade","fadeblack","smoothleft","smoothright","wipeleft","wiperight","dissolve")


def _shot_timing(panel, index, available, fps):
    """素材时长用源时间，转场与字幕用成片时间。两端只量化一次。"""
    label = f"第 {index} 个镜头"
    offset = _number(panel.get("start",0),label+"起点",available)
    room = max(0.,available-offset)
    duration = panel.get("duration",room)
    if (type(duration) not in (float,int) or not 0<duration<=room+.001):
        raise ValueError(f"{label}从 {offset:.3f} 秒起只可用 {room:.3f} 秒，请调整起点或素材时长。")
    speed = panel.get("speed",1.)
    if type(speed) not in (float,int) or not .25<=speed<=4:
        raise ValueError(f"{label}的播放速度应为 0.25 到 4 倍。")
    volume = _number(panel.get("volume",1.),label+"原声比例")
    count = duration * fps / speed
    if duration*fps<.99999 or count<.5:
        raise ValueError(f"{label}不足一帧，请增加素材时长或降低倍速。")
    return offset, float(duration), float(speed), volume, count


def _rubberband_available(ff):
    # 仅在原声需要变速时探测一次。用户指定的精简版 FFmpeg 可能只有 atempo。
    import subprocess
    from . import procutil

    try:
        result = procutil.run([ff, "-nostdin", "-hide_banner", "-filters"],
                              capture_output=True, timeout=6)
        return result.returncode == 0 and b" rubberband " in result.stdout
    except (OSError, subprocess.SubprocessError):
        return False


def _shot_sound(shot, index, *, rubberband=False):
    if not shot["audio"]:
        return "anullsrc=r=48000:cl=stereo"
    # -ss 以共同时间原点截取，先补齐延后开录的麦克风再变速。
    filters = [f"[{index}:a:0]aresample=48000:async=1:first_pts=0", "aformat=channel_layouts=stereo"]
    speed = shot["speed"]
    if speed != 1.:
        # 48 kHz 重叠窗。前后留出滤波余量，最后按时间线的采样点裁掉多余部分。
        filters.extend(("adelay=2048S:all=1", "apad=pad_len=8192"))
        if speed < .9 and rubberband:
            # 慢放时联合处理左右声道，尽量保留打击声和机械声的起音。
            filters.append(f"rubberband=tempo={speed:.10f}:window=standard:transients=crisp:channels=together")
            lead = 2048
        elif speed < .5:
            # 要串两级，第一级的起音误差会被第二级成倍放大：第一级临时按一半采样率处理，重叠窗减半，误差也减半。
            step = f"atempo={speed**.5:.10f}"
            filters.extend(("asetrate=24000", step, "asetrate=48000", step))
            lead = round(1356 / speed) - 325
        else:
            # atempo 单级限制在 0.5–2 倍，补偿实测约 13 ms 的窗口起音偏移。
            parts = 1 if .5 <= speed <= 2 else 2
            filters.extend([f"atempo={speed**(1/parts):.10f}"] * parts)
            # 越慢，起音在窗口里被拖得越晚。慢放两档的扣除量都按「带底噪的纯音、噪声、敲击声」实测的平均起音位置拟合。
            lead = round(1006 / speed) + 430 if speed < 1 else round(2048 / speed) - 640
        if lead > 0:
            filters.append(f"atrim=start_sample={lead}")
    if shot["volume"]!=1.:
        filters.append(f"volume={shot['volume']:.8f}")
    return ",".join(filters)


def sequence(layout,video,resolve):
    """按时间顺序而非图层叠放。每个切口只扣一次重叠时间，音画共用整数帧时钟。"""
    canvas = _canvas(layout,video)
    fps = canvas[2]
    panels = layout.get("panels")
    if not isinstance(panels,list) or not 1<=len(panels)<=12:
        raise ValueError("顺序剪辑请提供 1 到 12 个镜头。")
    shots = []
    total = 0
    cursor = 0.0
    # 累计精确的出入点再按最近一帧落位。100 BPM 在 24 fps 下每拍 14.4 帧，
    # 单独取整会让每 12 个切点提前约五帧。恰好半帧时始终向后，避免一帧镜头消失。
    def boundary(value):
        return math.floor(value + .500000001)

    for i,panel in enumerate(panels):
        if not isinstance(panel,dict) or "at" in panel or "rect" in panel:
            raise ValueError("顺序剪辑会自动排列镜头。需要分屏或叠加时请用 custom。")
        ref = panel.get("source_path")
        if "source_path" in panel and (not isinstance(ref,str) or not ref.strip()):
            raise ValueError("请检查镜头的素材路径。")
        path,available,has_audio = resolve(ref)
        if not available:
            raise ValueError(f"第 {i+1} 个镜头没有可读取的视频轨。")
        offset,duration,speed,volume,span = _shot_timing(panel,i+1,available,fps)
        fit = panel.get("fit",layout.get("fit","contain"))
        focus = panel.get("focus",[.5,.5])
        if fit not in _FITS or not isinstance(focus,list) or len(focus)!=2:
            raise ValueError(f"请检查第 {i+1} 个镜头的适配方式或裁剪焦点。")
        focus = [_number(v,"焦点") for v in focus]
        kind = panel.get("transition","cut")
        if kind not in _TRANSITIONS or (not i and kind!="cut"):
            raise ValueError("第一镜无需入场转场，其他镜头请选择支持的转场。")
        if kind=="cut" and "transition_seconds" in panel:
            raise ValueError(f"第 {i+1} 个镜头为硬切，无需填写转场时长。")
        if kind!="cut":
            cursor -= _number(panel.get("transition_seconds",.25),f"第 {i+1} 个镜头转场时长",2)*fps
        start = boundary(cursor)
        overlap = total - start
        cursor += span
        total = boundary(cursor)
        count = total - start
        if kind!="cut" and (overlap<1 or overlap>=count or overlap>=shots[-1]["count"]-shots[-1]["overlap"]):
            raise ValueError(f"第 {i+1} 个镜头的转场太长或不足一帧，请缩短转场或调整镜头长度。")
        if count < 1:
            raise ValueError(f"第 {i+1} 个镜头不足一帧，请增加素材时长或降低倍速。")
        shots.append(dict(path=path,offset=offset,duration=duration,at=start,count=count,fit=fit,focus=focus,
                          audio=bool(has_audio and volume),speed=speed,volume=volume,transition=kind,overlap=overlap))
    cues = _cues(layout,total/fps,requested=round(cursor/fps, 9))
    return canvas,shots,total,cues


def render_sequence(ff,plan,target,*,mute=False,status=None):
    canvas,shots,total,cues = plan
    width,height,fps,bg = canvas
    audio = not mute and any(s["audio"] for s in shots)
    picture = _picture_height(cues,height)
    stretch = audio and any(s["audio"] and s["speed"] < .9 for s in shots) and _rubberband_available(ff)
    cmd = [ff,"-nostdin","-n","-hide_banner","-loglevel","error"]
    filters = []
    video,sound = None,None

    def samples(k):
        return round(k*48000/fps)

    for i,s in enumerate(shots):
        _input(cmd,s["path"],s["offset"],s["duration"])
        vf = _layout_filter(i,width,picture,s["fit"],s["focus"],bg)
        start,count,overlap = s["at"],s["count"],s["overlap"]
        # xfade 对两侧帧率、色度格式、像素比例和时间基均有要求。
        pts = f"settb=AVTB,setpts=PTS/{s['speed']:.10f}," if s["speed"]!=1. else ""
        filters.append(f"[{i}:v:0]{pts}fps={fps}:start_time=0,{vf},setsar=1,"
                       f"tpad=stop_mode=clone:stop=2,trim=end_frame={count},settb=1/{fps},setpts=N,format=yuv444p[v{i}]")
        if audio:
            n = samples(start+count)-samples(start)
            src = _shot_sound(s,i,rubberband=stretch)
            filt = f"{src},asetpts=N/SR/TB,apad=whole_len={n},atrim=end_sample={n}"
            ramp = min(192,n//8)
            if i and not overlap and ramp:
                filt += f",afade=t=in:ss=0:ns={ramp}"
            if i+1<len(shots) and not shots[i+1]["overlap"] and ramp:
                filt += f",afade=t=out:ss={n-ramp}:ns={ramp}"
            filters.append(f"{filt}[a{i}]")
        if not i:
            video,sound = "[v0]","[a0]" if audio else None
            continue
        if overlap:
            stitch = f"xfade=transition={s['transition']}:duration={overlap/fps:.9f}:offset={start/fps:.9f}"
            cross = f"acrossfade=ns={samples(start+overlap)-samples(start)}:c1=qsin:c2=qsin"
        else:
            stitch,cross = "concat=n=2:v=1:a=0","concat=n=2:v=0:a=1"
        filters.append(f"{video}[v{i}]{stitch},settb=1/{fps},setpts=N[out{i}]")
        video = f"[out{i}]"
        if audio:
            filters.append(f"{sound}[a{i}]{cross},asetpts=N/SR/TB[m{i}]")
            sound = f"[m{i}]"
    if status:
        status(f"正在拼接 {len(shots)} 个镜头，共 {total} 帧…")
    return _export(ff,cmd,filters,video,sound,canvas,cues,total,target,status)
