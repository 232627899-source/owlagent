"""按解码采样点对齐短配乐。仅在明确指定时长时加载音频处理依赖。"""
import base64
import math
import re
import subprocess
import tempfile
from pathlib import Path

from . import media_budget, procutil, toolpaths

_RATE = 48000
_FRAME = 4  # 双声道 s16
_MAX = 600
_DIGITS = r"\d零〇一二两三四五六七八九"
_NUMBER = rf"(?:[{_DIGITS}十百]{{1,6}}(?:[.．点][{_DIGITS}]+)?|半)"
_START = rf"(?<![{_DIGITS}十百千万点.．])"
_DURATION = re.compile(
    rf"{_START}(?:({_NUMBER})\s*(?:分钟?|minutes?|mins?|m)\s*)?"
    rf"({_NUMBER})\s*[- ]?\s*(?:秒(?:钟|半)?|(?:seconds?|secs?|s)(?![a-z]))"
    rf"|{_START}({_NUMBER})\s*(?:分(?:钟)?\s*半|分钟|(?:minutes?|mins?)(?![a-z]))", re.I
)
_TOTAL = re.compile(r"(?:总时长|全长|片长|时长|长度|共计|总共|duration|total)\s*(?:为|约为|是|[:：=])?\s*$", re.I)
_RESIZE = re.compile(
    r"(?:缩短|缩减|压缩|延长|扩展|加长|拉长|拉伸|调(?:整)?|改|剪(?:辑)?|裁(?:剪)?)\s*[成至为到]"
    r"\s*$|\b(?:trim|cut|shorten|extend|stretch|resize|adjust)\b[^,;!?\n]{0,56}\bto\s*$", re.I)
_DECIMAL = str.maketrans("零〇一二两三四五六七八九点．", "001223456789..")


def _amount(value):
    if not value:
        return 0.
    if value == "半":
        return .5
    whole, _, fraction = value.translate(_DECIMAL).partition(".")
    if whole.isdecimal():
        number = int(whole)
    else:
        # 只接受明确的十进位表达，避免把“一百八十”截成“八十”。
        parts = re.fullmatch(r"(?:([1-9])百)?(?:(?:([1-9]?)十|0)([0-9])?)?", whole)
        if not parts:
            return math.nan
        hundreds, tens, units = parts.groups()
        tens = 1 if tens == "" else int(tens or 0)
        number = int(hundreds or 0) * 100 + tens * 10 + int(units or 0)
    return number + (float("0." + fraction) if fraction else 0)


def _is_cue(prompt, item):
    # 淡入、时间点、区间和上限不能当成全曲长度。
    prefix, rest = prompt[:item.start()].rstrip(), prompt[item.end():].lstrip()
    return bool(re.search(
        rf"[{_DIGITS}十百]\s*(?:秒钟?|分钟?|s|secs?|seconds?|minutes?)?\s*(?:到|至|to|[-–~～:：])$|"
        r"(?:不超过|不短于|不少于|不长于|至少|最多|至多|超过|前|后|第|最后|末尾|开头|结尾|间隔|每隔|每|过了|淡入|淡出|渐入|渐出)(?:要|用|的)?$|"
        r"\b(?:at|first|last|at least|at most|up to|under|over)$", prefix, re.I)
        or re.match(r"后|处|渐入|渐出|淡入|淡出|内|以上|以下|左右|以内|到|至|[~～–]|-\s*\d|mark|fade|intro\s+then|to\b",
                    rest, re.I))


def _in_prompt(prompt):
    matches = [m for m in _DURATION.finditer(prompt) if not _is_cue(prompt, m)]
    # “将 7.24 秒延长到 8 秒”中的原时长只作参考，多版本要求仍交由模型明确选择。
    for marker in (_RESIZE, _TOTAL):
        selected = [m for m in matches if marker.search(prompt[:m.start()])]
        if selected:
            matches = selected
            break
    else:
        if len(matches) > 1:
            matches = [m for m in matches if not re.match(r"\s*(?:intro|outro)\b", prompt[m.end():], re.I)]
    if len(matches) != 1:
        return None
    item = matches[0]
    value = _amount(item[1] or item[3])*60 + _amount(item[2])
    if item[0].endswith("半"):
        value += 30 if item[3] else .5
    if 1 <= value <= _MAX:
        return item, value
    return None


def target(args):
    """不从歌词、时间码、分段要求或范围猜测总时长。"""
    value = args.get("seconds", args.get("duration_seconds"))
    if value is None:
        duration = _in_prompt(str(args.get("prompt") or ""))
        return round(duration[1],3) if duration else None
    try:
        number = float(value)
        if not isinstance(value, bool) and 1 <= number <= _MAX:
            return round(number, 3)
    except (ValueError, TypeError, OverflowError):
        pass
    raise ValueError(f"音乐时长请填 1 到 {_MAX} 秒，可填小数。还未提交生成。")


def timed_prompt(prompt, seconds):
    if not seconds or not prompt:
        return prompt
    hint = _in_prompt(prompt)
    if hint:
        segment, old = hint
        if abs(old-seconds) < .0005:
            return prompt
        unit = "秒" if re.search("[分秒]", segment[0]) else " seconds"
        fixed = prompt[:segment.start()] + f"{seconds:g}{unit}" + prompt[segment.end():]
    else:
        fixed = prompt + f" 全长{seconds:g}秒，在结尾自然收束。"
    return fixed if len(fixed) <= 1000 else prompt


def _run(ff, *args):
    result = procutil.run(
        [ff, "-v", "error", "-nostdin", "-y", "-filter_threads", "1", *map(str, args)],
        timeout=120, capture_output=True, bind_lifetime=True,
    )
    if result.returncode:
        raise ValueError("音频编解码未完成")


def _decode(ff, src, dst):
    # 只允许本地音频容器，拒绝列表、外部引用和无限时长。
    _run(ff, "-protocol_whitelist", "file", "-format_whitelist", "mp3,wav,flac,ogg,mov,aac,matroska",
         "-i", src, "-map", "0:a:0", "-t", _MAX * 2 + 1, "-ac", 2, "-ar", _RATE, "-f", "s16le", dst)
    count = dst.stat().st_size // _FRAME
    if not _RATE // 4 <= count <= 2 * _MAX * _RATE:
        raise ValueError("音轨长度异常")
    return count


def _splice(src, dst, wanted):
    """把开头和收尾都留下。在两段的弱拍、音量及波形接近处交叠，避免生硬截断或静音补齐。"""
    import numpy as np

    samples = np.memmap(src, mode="r", dtype="<i2").reshape((-1, 2))
    n = len(samples)
    delta = wanted - n
    left, right = max(0, delta), min(n, wanted)
    overlap = min(_RATE // 5, (right - left) // 5)
    if overlap < 128:
        raise ValueError("可供交叠的素材太少")
    best, where = math.inf, 0
    reference = max(1.,float(np.mean(np.abs(samples[::max(1,n//18000)].astype("f")))))
    guard = min(_RATE//3,(right-left-3*overlap)//5)
    for i in np.linspace(left+overlap+guard,right-2*overlap-guard,128,dtype=int):
        a = samples[i:i + overlap:8].astype("f")
        b = samples[i - delta:i - delta + overlap:8].astype("f")
        energy = float((a*a + b*b).mean())
        cost = (float(((a-b)**2).mean()) + 0.12 * energy) / math.sqrt(1 + energy)
        # 不把曲首/尾自然静音复制到中间。优先弱拍、声道能量相近且没有突然起音的窗口。
        aa,bb = float(np.mean(np.abs(a))),float(np.mean(np.abs(b)))
        cost += abs(aa-bb) + 4*max(0.,.28*reference-min(aa,bb))
        if cost < best:
            best, where = cost, int(i)
    phase = np.linspace(0, math.pi / 2, overlap).reshape((-1, 1))
    a = samples[where:where + overlap].astype("f")
    b = samples[where - delta:where - delta + overlap].astype("f")
    corr = float((a*b).mean()) / math.sqrt(1 + float((a*a).mean()) * float((b*b).mean()))
    mixed = (a*np.cos(phase) + b*np.sin(phase)) / np.sqrt(1 + max(corr, 0) * np.sin(2*phase))
    with dst.open("wb") as out:
        samples[:where].tofile(out)
        np.clip(mixed, -32768, 32767).astype("<i2").tofile(out)
        samples[where - delta + overlap:].tofile(out)
    del samples
    if dst.stat().st_size != wanted * _FRAME:
        raise ValueError("拼接后采样点数不一致")


def _pulse(pcm):
    """用 10 ms 能量包络估拍，最多分析开头 90 秒。弱节拍、静音或过短的片段不猜拍速。"""
    import numpy as np

    src = np.memmap(pcm, mode="r", dtype="<i2").reshape(-1,2)
    hop = _RATE//100
    n = min(9000,len(src)//hop)
    if n<550:
        return None
    rms = []
    for i in range(0,n,240):
        a = src[i*hop:min(n,i+240)*hop].astype("f").reshape(-1,hop,2)
        # 左右声道分别算能量，避免立体声反相抵消。另一路短差分捕捉鼓点和打击乐。
        rms.append(np.stack([np.sqrt((a*a).mean((1,2))),np.sqrt((np.diff(a,axis=1)**2).mean((1,2)))],1))
    amp = np.concatenate(rms)
    if float(np.ptp(amp[:,0]))<30 or float(np.std(amp[:,0]))<.035*float(np.mean(amp[:,0])):
        return None
    norm = np.log1p(amp/np.maximum(8.,np.quantile(amp,.7,axis=0)) * 5)
    attack = np.maximum(0,np.diff(norm,axis=0)).sum(1)
    attack = np.convolve(attack,[.2,.6,.2],mode="same")
    attack = np.minimum(attack,np.quantile(attack,.985)*1.5)
    attack -= attack.mean()
    energy = float(attack@attack)
    if energy<1.e-5:
        return None
    corr = np.asarray([float(attack[:-i]@attack[i:])/energy for i in range(1,175)])
    lags = np.arange(32,86)
    score = corr[lags-1]+.36*corr[2*lags-1]
    j = int(np.argmax(score))
    lag = int(lags[j])
    if corr[lag-1]<.28 or score[j]<.38 or corr[2*lag-1]<.17:
        return None
    # 用多个周期的峰值细调。0.01 秒的误差累积几十拍就会错位。
    intervals = []
    for factor in range(1,min(12,n//(lag*3))+1):
        loc = lag*factor
        idx = np.arange(loc-factor-1,loc+factor+2)
        values = np.array([attack[:-i]@attack[i:] for i in idx])/energy
        peak = int(np.argmax(values))
        if values[peak]>.19:
            intervals.append(float(idx[peak])/factor)
    return round(float(np.median(intervals))*hop) if len(intervals)>=3 else None


def _tempo(ff, pcm, wanted, dst):
    """精确到采样点的保调变速。滤镜退出失败时仍可用内置滤镜重试。"""
    n = pcm.stat().st_size//_FRAME
    factor = n/(wanted+min(1200,wanted//200))
    for effect in ("rubberband=tempo=", "atempo="):
        try:
            _run(ff,"-f","s16le","-ar",_RATE,"-ac",2,"-i",pcm,"-af",effect+str(factor),
                 "-f","s16le",dst)
            if dst.stat().st_size//_FRAME>=wanted:
                with dst.open("r+b") as f:
                    f.truncate(wanted*_FRAME)
                return dst
        except ValueError:
            continue
    raise ValueError("变速后音轨长度不足")


def fit_pcm(ff, folder, source, wanted, pure=True):
    """保留原曲起止段。不改变人声编排，不在文件末尾填充静音。"""
    n = source.stat().st_size//_FRAME
    if n==wanted:
        return source,"保留原曲"
    if .86<=n/wanted<=1.15:
        return _tempo(ff,source,wanted,folder/"tempo.pcm"),"在保持音高的情况下调整了速度"
    if not pure or wanted>16*n:
        return None,"原曲太短" if pure else "为避免截断或重复歌词"
    action = "用交叉淡化延长了配乐" if wanted>n else "缩短中段，保留开头和结尾"
    beat = _pulse(source)
    exact = wanted
    if beat and wanted>=5*_RATE:
        # 先按整拍移动切口，再做不超过 2% 的轻微保调变速。缺少稳定节拍则只按波形匹配。
        snapped = n + round((wanted-n)/beat)*beat
        if snapped>0 and abs(snapped-wanted)<=wanted*.02:
            exact = snapped
    current = source
    step = 0
    while n!=exact:
        step += 1
        new = min(exact,n+3*n//4)
        if beat and new<exact:
            new = n+max(1,(new-n)//beat)*beat
        dest = folder / f"cut-{step}.pcm"
        _splice(current,dest,new)
        if current!=source:
            current.unlink()
        current,n = dest,new
    if exact!=wanted:
        try:
            current = _tempo(ff,current,wanted,folder/"tempo.pcm")
            action += "，已按节拍衔接"
        except ValueError:
            dest = folder/"exact.pcm"
            _splice(current,dest,wanted)
            current = dest
    return current,action


def _align(ff, folder, result, target_seconds, pure):
    source, pcm = folder / "source", folder / "audio.pcm"
    source.write_bytes(base64.b64decode(result["b64"], validate=True))
    n = _decode(ff, source, pcm)
    wanted = round(target_seconds * _RATE)
    if n == wanted:
        return result, f"音频实测 {target_seconds:g} 秒。"
    before = f"{n / _RATE:.3f}".rstrip("0").rstrip(".")
    raw = ["-f", "s16le", "-ar", _RATE, "-ac", 2, "-i"]
    pcm,action = fit_pcm(ff,folder,pcm,wanted,pure)
    if pcm is None:
        return result, f"实测 {before} 秒，目标 {target_seconds:g} 秒。{action}，保留原曲，未强行改时长。"

    out = folder / "finished.mp3"
    fade = min(int(.09 * _RATE), wanted // 30)
    filters = (f"atrim=end_sample={wanted},afade=t=in:ss=0:ns=96,"
               f"afade=t=out:ss={wanted - fade}:ns={fade}:curve=qsin")
    _run(ff, *raw, pcm, "-af", filters, "-c:a", "libmp3lame", "-b:a", "256k", "-write_xing", 1, out)
    if _decode(ff, out, folder / "verify.pcm") != wanted:
        raise ValueError("编码后音频时长与目标不一致")
    return {**result, "b64": base64.b64encode(out.read_bytes()).decode("ascii"),
            "ext": "mp3", "mime": "audio/mpeg"}, f"原曲 {before} 秒，已{action}，复测 {target_seconds:g} 秒。"


def finish(result, seconds, pure, status=None):
    if seconds is None or not result or not result.get("b64"):
        return result, ""
    try:
        from .screencut import _ffmpeg_bin

        with media_budget.slot("audio-fit", min(media_budget.video_jobs(), 2), status, idle_timeout=60):
            with tempfile.TemporaryDirectory(prefix="owl-music-") as tmp:
                return _align(_ffmpeg_bin(), Path(tmp), result, seconds, pure)
    except FileNotFoundError:
        reason = toolpaths.install_hint("media", "请从一键配置包安装「音视频处理」").rstrip("。")
    except (TimeoutError, subprocess.TimeoutExpired):
        reason = "本机处理超时"
    except (OSError, ValueError, ImportError, subprocess.SubprocessError, RuntimeError):
        reason = "本机编解码或时长校验未通过"
    return result, f"已保留原曲，未确认达到 {seconds:g} 秒。{reason}，无需重新生成。"
