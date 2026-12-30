# -*- coding: utf-8 -*-
"""screenops —— 录屏快操作族（2026-08-27 从 screencut.py 等价拆出）：
15 对「render_X 预检 + make_X 真跑」的整片快操作——转码 MP4、转 GIF、裁片头尾、变速、定格帧导出、
压缩分享、分镜图、淡化入出、智能裁边、竖屏化、加进度条、美化衬底、冻帧、回弹、锐化，
外加帧抓取（grab_frame·定格与分镜共用）。每个操作都先查 ffmpeg 可用/参数合法，不行就诚实报因、
绝不产空文件绝不假装成功。渲染内核（_run_render/_RENDER_TIMEOUT_S）静态引入；
probe/ffmpeg_usable/_ffmpeg_bin/_probe_dims 是测试 monkeypatch 面 → _sc. 运行期访问（补丁原样穿透）。
screencut.py 底部原样再导出族内全部名（cli_studio/tools 与测试的 screencut.XXX 直引零改动）。
★加载序：本模块只能经 screencut 触达（screencut 底部 import 本模块时前置已定义毕）；单独先 import 会半初始化失败。
"""
from __future__ import annotations

import os
import re

from . import screencut as _sc  # 探测缝运行期访问（测试 monkeypatch screencut.probe/ffmpeg_usable/_ffmpeg_bin/_probe_dims 要穿透）
from .screencut import (  # 渲染内核/超时/操作常量（均无测试 patch·静态快照安全）
    _RENDER_TIMEOUT_S, _run_render, _BEAUTIFY_BG, _FREEZE_HOLD_S, _SHARPEN_VF, _SPEED_MAX, _SPEED_MIN, _atempo_chain, _even, _fade_af, _fade_duration_for, _fade_vf, procutil,
)




# H.264（yuv420p）要求宽高都是偶数。录某个窗口常常得到奇数宽或高，不处理的话编码器直接拒绝，
# 用户只看到「转换失败，请稍后重试」、重试永远失败。裁掉多出来的那一行 / 一列像素：不缩放，画面不会变糊；本来就是偶数时什么都不变。
_EVEN = "crop=trunc(iw/2)*2:trunc(ih/2)*2"


def render_transcode(ff: str, src: str, out: str, has_audio: bool) -> bool:
    """整段原样重编码成 H.264/AAC 的 MP4（不剪辑；只在宽高是奇数时裁掉一个像素）——通吃各端播放。
    `-movflags +faststart` 把索引挪到文件头，网页/微信里点开即播、不必等整段下完。"""
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", src, "-vf", _EVEN,
           "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p"]
    cmd += ["-c:a", "aac", "-b:a", "128k"] if has_audio else ["-an"]
    cmd += ["-movflags", "+faststart", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def transcode_to_mp4(src: str, out: str, *, on_status=None) -> dict:
    """把一段录像原样转成 MP4（H.264/AAC），不剪辑、不改内容——只为解决浏览器录出的 WebM 到处放不了
    （PPT 插不进、发微信打不开、老播放器不认）。全在本机 ffmpeg 做，无大模型、不联网。
    返回 {ok, outPath?, report?, reason?, message?}；每步失败给诚实中文原因，绝不产半截假文件、绝不假装转过。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要转换的视频文件"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法转换格式"}
    status("读取视频信息…")
    duration, has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    status("转换为 MP4（H.264）…")
    if not render_transcode(ff, src, out, has_audio):
        return {"ok": False, "reason": "render_failed", "message": "转换 MP4 失败，请稍后重试"}
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3), "has_audio": has_audio}}


def render_gif(ff: str, src: str, out: str, *, fps: int = 12, max_width: int = 640) -> bool:
    """把一段录像转成动图 GIF：先降帧（默认 12fps）+ 缩到最宽 640（等比、宽超才缩、不放大）压体积，
    再用 palettegen/paletteuse 两遍法生成自适应 256 色调色板——避免 GIF 默认 web 调色板的脏色带。
    `-loop 0` 无限循环（贴进聊天/文档/工单即自动循环播放，不用播放器）；GIF 无声，故不碰音轨。"""
    vf = (f"fps={fps},scale='min({max_width},iw)':-2:flags=lanczos,"
          "split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer")
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", src, "-vf", vf, "-loop", "0", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def video_to_gif(src: str, out: str, *, on_status=None) -> dict:
    """把一段短录像转成到处能自动循环播放的 GIF（贴进聊天/文档/工单即播、不用播放器、不占播放器焦点）。
    降帧 + 缩宽 + 自适应调色板压体积，全在本机 ffmpeg 做，无大模型、不联网。GIF 无声（丢掉音轨是格式所限，如实说明）。
    返回 {ok, outPath?, report?, reason?, message?}；每步失败给诚实中文原因，绝不产半截假文件、绝不假装转过。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要转换的视频文件"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法转成 GIF"}
    status("读取视频信息…")
    duration, _has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    fps = 12
    status("转换为 GIF（降帧压体积）…")
    if not render_gif(ff, src, out, fps=fps):
        return {"ok": False, "reason": "render_failed", "message": "转换 GIF 失败，请稍后重试"}
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3), "fps": fps}}


def render_trim(ff: str, src: str, out: str, start_s: float, end_s: float, has_audio: bool) -> bool:
    """精确裁出 [start_s, end_s] 这一段成 MP4：`-ss`/`-to` 放在 `-i` 之后＝从头解码到点再切，
    帧级准确（放在 `-i` 前是关键帧快切、会偏），短录屏这点解码开销可忽略。重编码成 H.264/AAC
    + `+faststart` 通吃各端点开即播；不改画面内容，只是掐掉两头。"""
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", src,
           "-ss", f"{start_s:.3f}", "-to", f"{end_s:.3f}", "-vf", _EVEN,
           "-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p"]
    cmd += ["-c:a", "aac", "-b:a", "128k"] if has_audio else ["-an"]
    cmd += ["-movflags", "+faststart", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def trim_head_tail(src: str, out: str, *, head_s: float = 0.0, tail_s: float = 0.0, on_status=None) -> dict:
    """裁掉录屏的片头片尾（掐掉开头手忙脚乱的几秒、去掉结尾伸手去停的几秒）——录屏最常用的一刀。
    和「自动剪掉停顿」不是一回事：那个是自动找中间的静止/静音段来剪，这个是按你说的秒数掐两头。
    全在本机 ffmpeg 做，无大模型、不联网。掐头去尾都填 0、或加起来比整段还长 → 各自诚实告知，绝不产空片。
    返回 {ok, outPath?, report?, reason?, message?}；report 含 duration_s(原长)/head_s/tail_s/result_s(裁后)。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    try:
        head = max(0.0, float(head_s))
    except (TypeError, ValueError):
        head = 0.0
    try:
        tail = max(0.0, float(tail_s))
    except (TypeError, ValueError):
        tail = 0.0

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要裁剪的视频文件"}
    if head <= 0 and tail <= 0:
        return {"ok": False, "reason": "nothing_to_trim",
                "message": "掐头和去尾都填了 0，没有要裁掉的片段"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法裁剪"}
    status("读取视频信息…")
    duration, has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    start = head
    end = duration - tail
    if end - start < 0.1:
        return {"ok": False, "reason": "over_trim",
                "message": f"掐头去尾加起来比整段还长（这段一共 {duration:.1f} 秒），裁完就没有画面了"}
    status("裁掉片头片尾…")
    if not render_trim(ff, src, out, start, end, has_audio):
        return {"ok": False, "reason": "render_failed", "message": "裁剪失败，请稍后重试"}
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3), "head_s": round(head, 3),
                       "tail_s": round(tail, 3), "result_s": round(end - start, 3)}}



def render_speed(ff: str, src: str, out: str, speed: float, has_audio: bool) -> bool:
    """按 speed 倍率变速成 MP4：视频 `setpts=PTS/speed`（2×→时间轴压一半＝快进、0.5×→拉长一倍＝慢放），
    音频 `atempo` 串联同步变速且保持音调不变。重编码成 H.264/AAC + `+faststart` 通吃各端开即播；
    无声则 `-an`（只变画面速度）。不改画面内容，只改播放快慢。"""
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", src,
           "-filter:v", f"setpts=PTS/{speed:.6f},{_EVEN}",
           "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p"]
    if has_audio:
        cmd += ["-filter:a", _atempo_chain(speed), "-c:a", "aac", "-b:a", "128k"]
    else:
        cmd += ["-an"]
    cmd += ["-movflags", "+faststart", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def change_speed(src: str, out: str, *, speed: float, on_status=None) -> dict:
    """给录屏变速——把长教程按 2×/4× 快进着看、把手速细节按 0.5× 慢放着看（录屏第二常用的一刀）。
    和「裁掉片头片尾」互补：那个改时长的头尾、这个改整段的播放快慢。全在本机 ffmpeg 做，无大模型、不联网。
    音频用 atempo 同步变速且保持音调（说话不变尖/变粗、仍听得清）；倍率 ≤0 / =1（原速没变）/ 超出 0.25×～8×
    → 各自诚实告知，绝不产一个原样没变的假成片。
    返回 {ok, outPath?, report?, reason?, message?}；report 含 duration_s(原长)/speed(倍率)/result_s(变速后)。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    try:
        spd = float(speed)
    except (TypeError, ValueError):
        spd = 0.0

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要变速的视频文件"}
    if spd <= 0:
        return {"ok": False, "reason": "bad_speed",
                "message": "变速倍率要大于 0（比如 2 表示两倍速快进、0.5 表示放慢一半）"}
    if abs(spd - 1.0) < 1e-6:
        return {"ok": False, "reason": "bad_speed", "message": "1 倍就是原速，没有要变的"}
    if spd < _SPEED_MIN or spd > _SPEED_MAX:
        return {"ok": False, "reason": "bad_speed",
                "message": f"变速倍率支持 {_SPEED_MIN:g}×～{_SPEED_MAX:g}×（{spd:g}× 超出了范围）"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法变速"}
    status("读取视频信息…")
    duration, has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    status(f"按 {spd:g} 倍速变速…")
    if not render_speed(ff, src, out, spd, has_audio):
        return {"ok": False, "reason": "render_failed", "message": "变速失败，请稍后重试"}
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3), "speed": spd,
                       "result_s": round(duration / spd, 3)}}


def render_frame(ff: str, src: str, out: str, at_s: float) -> bool:
    """在 at_s 秒处截一帧存成 PNG。`-ss` 放在 `-i` 前——先跳到最近关键帧再解到目标帧，
    长视频里截深处的帧也快（现代 ffmpeg 输入端 seek 仍是帧级精确，不是「就近糊一张」）。
    `-frames:v 1 -update 1` 只出单张图，PNG 无损、原生分辨率不缩放（当封面/文档配图不糊）。"""
    cmd = [ff, "-y", "-hide_banner", "-nostats",
           "-ss", f"{at_s:.3f}", "-i", src,
           "-frames:v", "1", "-update", "1", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def render_frame_eof(ff: str, src: str, out: str, off_s: float) -> bool:
    """从结尾往回 off_s 秒截一帧（`-sseof -off`）。专治「停在片尾截封面」：
    帧率低时按秒数 `-ss` 到 duration 附近会越过最后一帧、什么都截不到——从结尾数一定落在真帧上。"""
    cmd = [ff, "-y", "-hide_banner", "-nostats",
           "-sseof", f"-{off_s:.3f}", "-i", src,
           "-frames:v", "1", "-update", "1", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def _png_size(path: str) -> tuple[int, int]:
    """直接读 PNG 头 IHDR 里的宽/高（大端 4 字节）当截图尺寸——量的是真出的那张图、不靠解析 stderr。
    不是 PNG 或读不到 → (0, 0)（不谎报尺寸）。"""
    try:
        with open(path, "rb") as f:
            head = f.read(24)
    except OSError:
        return (0, 0)
    if len(head) < 24 or head[:8] != b"\x89PNG\r\n\x1a\n":
        return (0, 0)
    w = int.from_bytes(head[16:20], "big")
    h = int.from_bytes(head[20:24], "big")
    return (w, h)


def grab_frame(src: str, out: str, *, at_s: float, on_status=None) -> dict:
    """从录屏里截一张封面图（把某一刻的画面定格存成静帧 PNG，用作视频封面/缩略图/文档配图）。
    全在本机 ffmpeg 做，无大模型、不联网；原生分辨率无损 PNG（不缩放、不改画质）。
    找不到源 / 没 ffmpeg / 读不出时长 / 时间点非法（负数、远超片长）/ 截取失败 → 各自诚实告知，
    绝不产一张空图假装截过。停在片尾（currentTime==时长）也照样截到最后一帧、不冤枉报错。
    返回 {ok, outPath?, report?, reason?, message?}；report 含 duration_s(片长)/at_s(截取时刻)/width/height(截图尺寸)。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    try:
        at = float(at_s)
    except (TypeError, ValueError):
        at = -1.0

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要截图的视频文件"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法截取封面图"}
    status("读取视频信息…")
    duration, _has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    if at < 0:
        return {"ok": False, "reason": "bad_time", "message": "截取时刻不能是负数"}
    if at > duration + 0.5:
        return {"ok": False, "reason": "bad_time",
                "message": f"这段视频只有 {duration:.1f} 秒，截不到第 {at:g} 秒"}
    seek = min(at, duration)
    status(f"截取第 {seek:g} 秒的画面…")
    # 停在片尾（播放器 currentTime 常等于时长、或帧率低时最后半秒没有整秒帧）→ 从结尾数一帧，绝不越界截成空图
    if at > duration - 0.5:
        ok = render_frame_eof(ff, src, out, 0.1)
    else:
        ok = render_frame(ff, src, out, at)
    if not ok:
        return {"ok": False, "reason": "render_failed", "message": "截取封面图失败，请稍后重试"}
    w, h = _png_size(out)
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3), "at_s": round(seek, 3),
                       "width": w, "height": h}}


_SHARE_MAX_W = 1280  # 压缩变小时的最大宽（超才缩、绝不放大）——1280 宽足够看清屏幕内容又显著减体积
_SHARE_CRF = "30"    # 比「转成 MP4」的 23 更狠一档：肉眼几乎无损，文件小很多，专供发微信/邮件
_DIMS_RE = re.compile(r"Video:.*?(\d{2,5})x(\d{2,5})")


def _probe_dims(ff: str, src: str) -> tuple[int, int]:
    """一趟 `ffmpeg -i src` 从 Video 流行里读画面宽高（无输出文件故退码非 0，只读 stderr）。读不到→(0,0)。"""
    try:
        p = procutil.run([ff, "-hide_banner", "-i", src], capture_output=True, timeout=60)
        err = (p.stderr or b"").decode("utf-8", "ignore")
    except Exception:  # noqa: BLE001
        return (0, 0)
    m = _DIMS_RE.search(err)
    if not m:
        return (0, 0)
    return (int(m.group(1)), int(m.group(2)))


def render_compress(ff: str, src: str, out: str, has_audio: bool) -> bool:
    """把录像缩到 ≤1280 宽（等比、宽超才缩、绝不放大）+ 提高一档压缩率（crf 30）重编码成小得多的 MP4。
    `scale=min(1280\\,iw):-2` 里的逗号必须转义（否则被当成 filtergraph 的滤镜分隔符）；宽取偶数、`-2` 让高自动等比且为偶数。
    `-movflags +faststart` 索引挪到头、点开即播；音频降到 96k（人声足够清、又省体积）。"""
    vf = f"scale=trunc(min({_SHARE_MAX_W}\\,iw)/2)*2:-2"
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", src,
           "-vf", vf,
           "-c:v", "libx264", "-preset", "veryfast", "-crf", _SHARE_CRF, "-pix_fmt", "yuv420p"]
    cmd += ["-c:a", "aac", "-b:a", "96k"] if has_audio else ["-an"]
    cmd += ["-movflags", "+faststart", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def compress_for_share(src: str, out: str, *, on_status=None) -> dict:
    """把动辄几十兆的屏幕录像压小、方便发微信 / 邮件 / 上传（缩到 ≤1280 宽 + 提高压缩率重编码成更小的 MP4）。
    和「转成 MP4」两回事：那条只求到处能播、不缩体积；这条专为「文件太大发不出去」而生。零配置、一键。
    全在本机 ffmpeg 做，无大模型、不联网。找不到源 / 没 ffmpeg / 读不出时长 / 压缩失败 → 各自诚实告知，
    绝不产半截假文件、绝不假装压过。返回 {ok, outPath?, report?, reason?, message?}；
    report 含 duration_s(片长)/has_audio/width/height(压缩后尺寸)——体积对比由上层拿原文件大小算，绝不谎报「变小了」。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要压缩的视频文件"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法压缩视频"}
    status("读取视频信息…")
    duration, has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    status("压缩视频（H.264）…")
    if not render_compress(ff, src, out, has_audio):
        return {"ok": False, "reason": "render_failed", "message": "压缩视频失败，请稍后重试"}
    w, h = _sc._probe_dims(ff, out)
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3), "has_audio": has_audio,
                       "width": w, "height": h}}


_STORY_COLS = 3          # 概览图列数
_STORY_ROWS = 3          # 概览图行数（3×3=9 帧，一屏看全整段视频的脉络）
_STORY_TILE_W = 480      # 每格缩略图最大宽（不足则不放大、避免小图糊大）
_STORY_GAP = 6           # 缩略图之间的浅灰缝隙像素——贴进文档一眼分得清是九张图、不糊成一团


def render_storyboard(ff: str, src: str, out: str, duration: float,
                      *, cols: int = _STORY_COLS, rows: int = _STORY_ROWS, tile_w: int = _STORY_TILE_W) -> bool:
    """把整段视频等距抽 cols×rows 帧拼成一张 PNG 缩略图墙。
    `fps = 帧数/时长` 让这些帧均匀铺满全片（不然早了看不到结尾、晚了全挤在开头）；每格等比缩到 ≤tile_w 宽（不足不放大）；
    `tile` 拼成网格、格间留浅灰缝隙好认。滤镜链里逗号分隔各滤镜，唯 `min()` 内部那个逗号必须转义（否则被当成滤镜分隔符）。
    `-frames:v 1 -update 1` 只出这一张拼好的图。超短片抽不满 9 帧时 tile 在 EOF 用底色补格、仍出一张合法 PNG。"""
    shots = max(1, cols * rows)
    fps = shots / duration if duration > 0 else 1.0
    vf = (f"fps={fps:.6f},"
          f"scale=min({tile_w}\\,iw):-2,"
          f"tile={cols}x{rows}:margin={_STORY_GAP}:padding={_STORY_GAP}:color=0xDDDDDD")
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", src,
           "-vf", vf, "-frames:v", "1", "-update", "1", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def make_storyboard(src: str, out: str, *, on_status=None) -> dict:
    """把整段录像生成一张「视频概览图」——等距抽 9 帧（3×3）拼成缩略图墙 PNG，贴进文档 / 工单让人一眼看懂全片。
    和「截取封面图」两回事：那条是某一刻的单张主图、这条是全片一览的缩略图墙。零配置、一键。
    全在本机 ffmpeg 做，无大模型、不联网。找不到源 / 没 ffmpeg / 读不出时长 / 拼图失败 → 各自诚实告知，绝不产半张空图。
    返回 {ok, outPath?, report?, reason?, message?}；report 含 duration_s(片长)/cols/rows/shots(抽帧数)/width/height(拼图尺寸)。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要生成概览图的视频文件"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法生成概览图"}
    status("读取视频信息…")
    duration, _has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    status("抽帧拼成概览图…")
    if not render_storyboard(ff, src, out, duration):
        return {"ok": False, "reason": "render_failed", "message": "生成概览图失败，请稍后重试"}
    w, h = _png_size(out)
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3),
                       "cols": _STORY_COLS, "rows": _STORY_ROWS, "shots": _STORY_COLS * _STORY_ROWS,
                       "width": w, "height": h}}





def render_fade(ff: str, src: str, out: str, duration: float, fade_s: float, has_audio: bool) -> bool:
    """整段重编码成 H.264 的 MP4，并在**片头从黑场淡入、片尾淡出到黑场**（有声音则声音同步淡入淡出）。
    走重编码（而非 `-c copy`）是因为浏览器录出的多是 VP8/VP9 的 WebM，且要真叠 fade 滤镜；统一转 H.264/yuv420p +
    `-movflags +faststart` 才通吃各端、点开即播。淡出起点＝duration − fade_s（已在上层保证 ≥ 2×fade_s、两段不交叠）。"""
    out_start = max(0.0, duration - fade_s)
    vf = _fade_vf(fade_s, out_start) + "," + _EVEN
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", src, "-vf", vf]
    if has_audio:
        af = _fade_af(fade_s, out_start)
        cmd += ["-af", af, "-c:a", "aac", "-b:a", "128k"]
    else:
        cmd += ["-an"]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def fade_edges(src: str, out: str, *, on_status=None) -> dict:
    """给一段录像的片头片尾加淡入淡出：片头从黑场淡入、片尾淡出到黑场（有声音则声音一起淡入淡出），
    分享录屏时别硬切、加一点淡化看起来更像成片、更专业。零配置、一键；全在本机 ffmpeg 做，无大模型、不联网。
    诚实红线：片子太短放不下两段 0.6 秒淡化 → 自动把淡化时长缩短（压到整段三分之一）并如实报 fade_s，
    绝不硬叠导致整段发黑、绝不谎报用了 0.6 秒。ffmpeg 缺失/读不出/重编码失败 → 各自诚实原因。
    返回 {ok, outPath?, report?, reason?, message?}；report 含 duration_s(片长)/fade_s(实际淡化时长)/had_audio/width/height。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要加淡入淡出的视频文件"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法加淡入淡出"}
    status("读取视频信息…")
    duration, has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    fade_s = _fade_duration_for(duration)
    status("给片头片尾加淡入淡出（黑场过渡）…")
    if not render_fade(ff, src, out, duration, fade_s, has_audio):
        return {"ok": False, "reason": "render_failed", "message": "加淡入淡出失败，请稍后重试"}
    w, h = _sc._probe_dims(ff, out)
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3), "fade_s": round(fade_s, 3),
                       "had_audio": has_audio, "width": w, "height": h}}






# 去黑边：cropdetect 认出四周均匀黑边后要裁掉多少的最小阈值（像素）。低于它就当没黑边——
#   round=2 的取整噪声、或编码边缘的一两像素，不该被当成「黑边」去重编码一份和原片几乎一样的文件。
_AUTOCROP_MIN_TRIM = 4


def _is_meaningful_crop(det, sw: int, sh: int) -> bool:
    """cropdetect 认出的框 det=(w,h,x,y) 相对源尺寸 sw×sh，是否「真有黑边可裁」的唯一判定（去黑边一键 & 导出去黑边共用同一条红线）。
    整帧原样（w>=sw 且 h>=sh）、或四边裁量都不到阈值（取整噪声/边缘一两像素）→ 都算没黑边，返回 False：
    绝不为了「做点什么」重编码一份和原片几乎一样的文件、也绝不把偏暗几帧误当黑边裁进画面。"""
    if not det or sw <= 0 or sh <= 0:
        return False
    cw, ch, _cx, _cy = det
    if cw >= sw and ch >= sh:
        return False
    if (sw - cw) < _AUTOCROP_MIN_TRIM and (sh - ch) < _AUTOCROP_MIN_TRIM:
        return False
    return True


def detect_crop(ff: str, src: str):
    """跑一趟 ffmpeg cropdetect（只分析、不产文件）自动认出四周均匀黑边后「有画面的那块」矩形。
    只采样前 30 秒（黑边是源画幅决定的、整段一致，采样足矣、长片也不空等）；reset=0 让它取整段内容的并集，
    绝不把某几帧偏暗误当黑边裁进画面。返回 (w, h, x, y)；一个 crop= 都没解析到 → None（上层据此如实说没检测到、绝不乱裁）。"""
    cmd = [ff, "-hide_banner", "-nostats", "-t", "30", "-i", src,
           "-vf", "cropdetect=limit=24:round=2:reset=0", "-f", "null", "-"]
    try:
        p = procutil.run(cmd, capture_output=True, timeout=_RENDER_TIMEOUT_S)
    except Exception:  # noqa: BLE001
        return None
    txt = (p.stderr or b"").decode("utf-8", "replace")
    matches = re.findall(r"crop=(\d+):(\d+):(\d+):(\d+)", txt)
    if not matches:
        return None
    w, h, x, y = matches[-1]  # 取最后一次（累积到最稳）的建议裁剪框
    return int(w), int(h), int(x), int(y)


def render_crop(ff: str, src: str, out: str, crop_expr: str, has_audio: bool) -> bool:
    """按 crop=W:H:X:Y 把黑边裁掉、整段重编码成 H.264 的 MP4。声音原样保留（有音轨转 AAC、无音轨则不加）。
    走重编码是因为裁剪必须真改每帧画面、且浏览器录出的多是 VP8/VP9 的 WebM；统一转 H.264/yuv420p +
    `-movflags +faststart` 才通吃各端、点开即播。"""
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", src, "-vf", "crop=" + crop_expr]
    if has_audio:
        cmd += ["-c:a", "aac", "-b:a", "128k"]
    else:
        cmd += ["-an"]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def autocrop_video(src: str, out: str, *, on_status=None) -> dict:
    """给一段录像自动去黑边：用 ffmpeg cropdetect 认出四周均匀的黑边（录竖屏手机源摊在横屏画布上 / 某个窗口带黑底 /
    录制区域含黑填充时最常见），把黑边裁掉、只留有画面的那块重新导出——零配置、一键，不用手动框选。声音原样保留。
    全在本机 ffmpeg 做，无大模型、不联网。
    诚实红线：① 压根没有黑边（cropdetect 认出的就是整帧、或裁的量小于阈值）→ 没什么可裁的，如实报 no_bars 错误
    （绝不重编码一份和原片几乎一模一样的文件假装裁过、白占空间白等一场）；② 只裁四周均匀黑边、绝不裁进画面内容。
    ffmpeg 缺失/读不出/检测不到/重编码失败 → 各自诚实原因。
    返回 {ok, outPath?, report?, reason?, message?}；report 含 duration_s / width·height（裁后新尺寸）/ src_width·src_height（原尺寸）。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要去黑边的视频文件"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法去黑边"}
    status("读取视频信息…")
    duration, has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    sw, sh = _sc._probe_dims(ff, src)
    if sw <= 0 or sh <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频画面尺寸，可能不是有效的视频文件"}
    status("检测黑边…")
    det = detect_crop(ff, src)
    # 没检测到 / 裁量不到阈值（取整噪声·边缘一两像素）都算没黑边——与「导出去黑边」共用同一条红线，绝不重编码一份几乎一样的文件。
    if not _is_meaningful_crop(det, sw, sh):
        return {"ok": False, "reason": "no_bars", "message": "没有检测到黑边，无需裁剪"}
    cw, ch, cx, cy = det
    status("裁掉黑边、重新导出…")
    crop_expr = "%d:%d:%d:%d" % (cw, ch, cx, cy)
    if not render_crop(ff, src, out, crop_expr, has_audio):
        return {"ok": False, "reason": "render_failed", "message": "去黑边失败，请稍后重试"}
    w, h = _sc._probe_dims(ff, out)
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3), "had_audio": bool(has_audio),
                       "width": w, "height": h, "src_width": sw, "src_height": sh}}




def render_vertical(ff: str, src: str, out: str, tw: int, th: int, has_audio: bool) -> bool:
    """把横屏源重排成 tw×th 的 9:16 竖屏并重编码成 H.264 的 MP4：
      · 背景层：同一画面放大到铺满整块竖屏画布（force_original_aspect_ratio=increase 再 crop 到精确尺寸）、高斯模糊，专填上下留白，绝不露黑边；
      · 前景层：同一画面按竖屏宽度等比缩放（scale=tw:-2，绝不拉伸变形）、上下居中盖在模糊背景上。
    这样横屏画面完整可见、两侧/上下由自身的模糊放大图铺满——就是抖音/视频号里横屏转竖屏最常见的观感。声音原样保留。"""
    vf = (
        "[0:v]scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d,gblur=sigma=20[bg];"
        "[0:v]scale=%d:-2[fg];"
        "[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[v]"
    ) % (tw, th, tw, th, tw)
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", src,
           "-filter_complex", vf, "-map", "[v]"]
    if has_audio:
        cmd += ["-map", "0:a?", "-c:a", "aac", "-b:a", "128k"]
    else:
        cmd += ["-an"]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def make_vertical_video(src: str, out: str, *, on_status=None) -> dict:
    """把一段横屏录像一键转成 9:16 手机竖屏（发抖音/视频号/小红书竖屏短视频专用）：画面居中按宽铺满、上下留白处
    拿同一画面放大模糊铺底——不留黑边、不变形、不裁掉任何内容，零配置、一键。声音原样保留。全在本机 ffmpeg 做，无大模型、不联网。
    目标画布：以源画面宽度作竖屏高度（不放大前景）、宽 = 高 × 9/16，宽高都取偶数。
    诚实红线：① 源画面本就是竖屏（高 > 宽）→ 无需再转，如实报 already_vertical 错误（绝不重编码一份几乎一样的文件假装转过、白占空间白等一场）；
    ② 只按 9:16 重排、前景等比缩放绝不拉伸变形。ffmpeg 缺失/读不出/重编码失败 → 各自诚实原因。
    返回 {ok, outPath?, report?, reason?, message?}；report 含 duration_s / width·height（竖屏新尺寸）/ src_width·src_height（原尺寸）。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要转竖屏的视频文件"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法转竖屏"}
    status("读取视频信息…")
    duration, has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    sw, sh = _sc._probe_dims(ff, src)
    if sw <= 0 or sh <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频画面尺寸，可能不是有效的视频文件"}
    # 诚实红线①：源本就是竖屏（高 > 宽）——本就是竖屏，无需再转，绝不重编码一份一模一样的文件假装转过。
    if sh > sw:
        return {"ok": False, "reason": "already_vertical", "message": "画面已经是竖屏，无需转换"}
    th = _even(sw)                        # 以源画面宽度作竖屏画布高度（前景只会缩小、绝不放大失真）
    tw = _even(round(th * 9 / 16))        # 9:16 → 宽 = 高 × 9/16，取偶数
    if tw < 2 or th < 2:
        return {"ok": False, "reason": "probe_failed", "message": "画面尺寸异常，无法转竖屏"}
    status("生成模糊背景、居中铺画面…")
    if not render_vertical(ff, src, out, tw, th, has_audio):
        return {"ok": False, "reason": "render_failed", "message": "转竖屏失败，请稍后重试"}
    w, h = _sc._probe_dims(ff, out)
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3), "had_audio": bool(has_audio),
                       "width": w, "height": h, "src_width": sw, "src_height": sh}}


def render_progress(ff: str, src: str, out: str, sw: int, sh: int, duration: float,
                    bar: int, has_audio: bool) -> bool:
    """在画面最底部叠一条随播放进度从左往右填满的进度条，重编码成 H.264 的 MP4：
      · 底轨：整条半透明深色铺满底部一条，给进度一个背景槽；
      · 进度：按时间滑入品牌蓝色块。主画面结束时同步停止叠加，避免辅助色块延长视频。
    画面尺寸、内容一律不动，只在最底部压一条细进度条。声音原样保留。
    命门：进度那条必须随播放时间从左往右长满，否则就是一条不动的死杠、等于没有进度条。
    做法（血泪）：drawbox 的 t 是「边框粗细」不是时间戳，用它做增长条只会得到一条不动的死杠——
      故底轨用静态 drawbox（半透明深色铺满，无需时间），进度条改用 overlay：把一整条品牌蓝色块
      从屏外左侧按播放进度滑入。overlay 的 x 表达式**真的支持时间戳 t**：x=sw*t/dur-sw，
      t=0 时整条在屏外(x=-sw)、t=dur 时右缘正好到 sw，可见右缘=sw*t/dur，于是从左往右长满。
      eval=frame 让 x 逐帧重算（缺了它只在初始化算一次＝又变死杠）。"""
    y = sh - bar
    dur = duration if duration and duration > 0.1 else 0.1
    fc = (
        "[0:v]drawbox=x=0:y=%d:w=%d:h=%d:color=black@0.38:t=fill[bg];"
        "[bg][1:v]overlay=x=%d*t/%.3f-%d:y=%d:eval=frame:shortest=1,%s,setsar=1[v]"
    ) % (y, sw, bar, sw, dur, sw, y, _EVEN)
    cmd = [ff, "-y", "-hide_banner", "-nostats",
           "-i", src,
           # 一整条品牌蓝色块作第二路输入；给足时长（dur+1）由主输入决定成片长度，绝不因取整误差截掉结尾。
           "-f", "lavfi", "-i", "color=c=0x4F7CFF:s=%dx%d:d=%.3f" % (sw, bar, dur + 1.0),
           "-filter_complex", fc, "-map", "[v]"]
    if has_audio:
        cmd += ["-map", "0:a?", "-c:a", "aac", "-b:a", "128k"]
    else:
        cmd += ["-an"]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def make_progress_video(src: str, out: str, *, on_status=None) -> dict:
    """给一段录像一键加底部进度条（录教程/演示时观众一眼知道还剩多少、不至于半路弃看）：
    最底部压一条细进度条，随播放从左往右填满——品牌蓝进度 + 半透明底轨。画面尺寸、内容、声音一律不动，
    零配置、一键。全在本机 ffmpeg 做，无大模型、不联网。
    进度条厚度按画面高自适应（约 1/90、最薄 6px、最厚不超过画面高的 1/5），细而不挡内容。
    诚实红线：ffmpeg 缺失/读不出时长或尺寸/重编码失败 → 各自诚实原因，绝不产一个没有进度条的假成品。
    返回 {ok, outPath?, report?, reason?, message?}；report 含 duration_s / width·height（尺寸原样）/ bar（进度条厚度像素）。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要加进度条的视频文件"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法加进度条"}
    status("读取视频信息…")
    duration, has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    sw, sh = _sc._probe_dims(ff, src)
    if sw <= 0 or sh <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频画面尺寸，可能不是有效的视频文件"}
    bar = _even(max(6, round(sh / 90)))          # 进度条厚度：约画面高 1/90、最薄 6px
    bar = min(bar, _even(max(2, sh // 5)))        # 极小画面兜底：绝不超过画面高的 1/5，免得进度条盖住内容
    status("在底部压进度条…")
    if not render_progress(ff, src, out, sw, sh, duration, bar, has_audio):
        return {"ok": False, "reason": "render_failed", "message": "加进度条失败，请稍后重试"}
    w, h = _sc._probe_dims(ff, out)
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3), "had_audio": bool(has_audio),
                       "width": w, "height": h, "bar": bar}}




def render_beautify(ff: str, src: str, out: str, sw: int, sh: int, m: int,
                    bg: str, has_audio: bool) -> bool:
    """把画面按原比例缩进「尺寸 - 2*边距」的内框（decrease 保比例＝绝不拉伸变形），
    再居中铺回原尺寸、四周用柔和衬底色补齐——成片尺寸不变、内容不裁切，只是四周多一圈边距衬底。声音原样保留。
    命门：缩放必须 force_original_aspect_ratio=decrease（保原比例），pad 必须把内框居中且铺满原尺寸（别露黑边）。"""
    iw = _even(max(2, sw - 2 * m))
    ih = _even(max(2, sh - 2 * m))
    vf = (
        "scale=%d:%d:force_original_aspect_ratio=decrease:force_divisible_by=2,"
        "pad=%d:%d:(ow-iw)/2:(oh-ih)/2:color=%s,"
        "setsar=1"
    ) % (iw, ih, sw, sh, bg)
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", src, "-vf", vf]
    if has_audio:
        cmd += ["-c:a", "aac", "-b:a", "128k"]
    else:
        cmd += ["-an"]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def make_beautify_video(src: str, out: str, *, on_status=None) -> dict:
    """给一段生录像一键美化衬底（裱进柔和深色衬底、四周留边距，像张演示卡，发朋友圈/贴进 PPT 更精致）：
    内容按原比例缩进居中、四周补一圈柔和深色衬底。成片尺寸不变、内容不裁切、不变形。零配置、一键。
    全在本机 ffmpeg 做，无大模型、不联网。
    边距按画面短边自适应（约 6%、最少 16px；极小画面兜底不超过短边 1/4，免得把内容挤没）。
    诚实红线：ffmpeg 缺失/读不出时长或尺寸/重编码失败 → 各自诚实原因，绝不产一个没美化过的假成品。
    返回 {ok, outPath?, report?, reason?, message?}；report 含 duration_s / width·height（成片尺寸＝源尺寸）/ margin（边距像素）。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要美化的视频文件"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法美化"}
    status("读取视频信息…")
    duration, has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    sw, sh = _sc._probe_dims(ff, src)
    if sw <= 0 or sh <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频画面尺寸，可能不是有效的视频文件"}
    short = min(sw, sh)
    m = _even(max(16, round(short * 0.06)))        # 边距：约画面短边 6%、最少 16px
    m = min(m, _even(max(2, short // 4)))          # 极小画面兜底：绝不超过短边 1/4，免得把内容挤没
    status("套上衬底、留出边距…")
    if not render_beautify(ff, src, out, sw, sh, m, _BEAUTIFY_BG, has_audio):
        return {"ok": False, "reason": "render_failed", "message": "美化失败，请稍后重试"}
    w, h = _sc._probe_dims(ff, out)
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3), "had_audio": bool(has_audio),
                       "width": w, "height": h, "margin": m}}


def render_freeze(ff: str, src: str, out: str, hold: float, has_audio: bool) -> bool:
    """在时间轴上把最后一帧克隆着多停 hold 秒（tpad stop_mode=clone），延长片尾。
    有声音就给音轨补等长静音（apad pad_dur=hold），让音画一样长、别让声音提前结束或错位。
    画面尺寸、前面每一帧一律不动，只是尾巴上多了一段「最后一帧的定格」。
    命门：补的必须是**克隆的末帧**（不是黑场/灰场/静止空图），且音画补到等长。"""
    vf = "tpad=stop_mode=clone:stop_duration=%.3f,%s" % (hold, _EVEN)
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", src, "-vf", vf]
    if has_audio:
        cmd += ["-af", "apad=pad_dur=%.3f" % hold, "-c:a", "aac", "-b:a", "128k"]
    else:
        cmd += ["-an"]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def make_freeze_video(src: str, out: str, *, hold_s: float = _FREEZE_HOLD_S, on_status=None) -> dict:
    """给一段录像一键「定格结尾」：在片尾把最后一帧克隆着多停几秒，让观众把最终结果看清、来得及截图
    （录教程/演示的收尾标配）。只在片尾加时长，画面尺寸、内容、前面每一帧一律不动；有声音就补等长静音免得音画错位。
    零配置、一键。全在本机 ffmpeg 做，无大模型、不联网。
    诚实红线：ffmpeg 缺失/读不出时长或尺寸/重编码失败 → 各自诚实原因，绝不产一个没定格过的假成品。
    返回 {ok, outPath?, report?, reason?, message?}；report 含 duration_s（源时长，片尾另加 hold_s）/ width·height（成片尺寸＝源尺寸）/ hold_s（定格秒数）。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要定格结尾的视频文件"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法定格结尾"}
    status("读取视频信息…")
    duration, has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    sw, sh = _sc._probe_dims(ff, src)
    if sw <= 0 or sh <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频画面尺寸，可能不是有效的视频文件"}
    hold = max(0.1, float(hold_s))
    status("把最后一帧多停几秒…")
    if not render_freeze(ff, src, out, hold, has_audio):
        return {"ok": False, "reason": "render_failed", "message": "定格结尾失败，请稍后重试"}
    w, h = _sc._probe_dims(ff, out)
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3), "had_audio": bool(has_audio),
                       "width": w, "height": h, "hold_s": round(hold, 3)}}


_BOOMERANG_MAX_S = 30.0  # 来回循环只对短录像开放：倒放要把整段解码帧缓存进内存，越长越吃内存，30 秒是个稳妥上限


def render_boomerang(ff: str, src: str, out: str) -> bool:
    """把画面正放一路、倒放一路，前后拼成来回循环短片：split 分两路 → 一路 reverse 倒放 → concat 正放段+倒放段。
    成片一律无声（-an）：倒放的声音是鬼畜音、没意义。画面尺寸不变，只是时长≈2×源（正放一遍再倒放一遍）。
    命门：必须真 reverse（不然只是原样重播两遍、不是来回）、必须 concat 两段（不然拼不成来回）、必须去声。"""
    fc = "[0:v]split[a][b];[b]reverse[r];[a][r]concat=n=2:v=1:a=0," + _EVEN + "[v]"
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", src,
           "-filter_complex", fc, "-map", "[v]", "-an",
           "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
           "-movflags", "+faststart", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def make_boomerang_video(src: str, out: str, *, max_s: float = _BOOMERANG_MAX_S, on_status=None) -> dict:
    """给一段录像一键「来回循环」：正放一遍、再倒放一遍，拼成一段来回循环短片（像 boomerang）。
    网页/朋友圈自动循环播放时不会有从末尾硬跳回开头的接缝——短 UI 演示、动效展示的分享利器。成片一律无声、尺寸不变、时长≈2×源。
    倒放要把整段画面缓存进内存，故只对短录像开放（超过 max_s 秒如实拒、绝不降级、绝不产半截）。零配置、一键。全在本机 ffmpeg 做，无大模型、不联网。
    诚实红线：ffmpeg 缺失/读不出时长或尺寸/太长/重编码失败 → 各自诚实原因，绝不产一个没循环过的假成品。
    返回 {ok, outPath?, report?, reason?, message?}；report 含 source_duration_s（源时长）/ out_duration_s（成片时长≈2×）/ width·height（＝源尺寸）/ had_audio（恒 False）。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要做来回循环的视频文件"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法做来回循环"}
    status("读取视频信息…")
    duration, _has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    sw, sh = _sc._probe_dims(ff, src)
    if sw <= 0 or sh <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频画面尺寸，可能不是有效的视频文件"}
    cap = max(1.0, float(max_s))
    if duration > cap:
        return {"ok": False, "reason": "too_long",
                "message": "视频太长（%d 秒），来回循环要把整段缓存进内存做倒放，请先剪到 %d 秒内再来回循环" % (round(duration), round(cap))}
    status("正放接倒放、拼成来回循环…")
    if not render_boomerang(ff, src, out):
        return {"ok": False, "reason": "render_failed", "message": "来回循环失败，请稍后重试"}
    w, h = _sc._probe_dims(ff, out)
    out_dur, _ = _sc.probe(ff, out)
    return {"ok": True, "outPath": out,
            "report": {"source_duration_s": round(duration, 3),
                       "out_duration_s": round(out_dur, 3) if out_dur > 0 else round(duration * 2, 3),
                       "had_audio": False, "width": w, "height": h}}




def render_sharpen(ff: str, src: str, out: str, has_audio: bool) -> bool:
    """给画面做适度锐化（unsharp）：5×5 亮度锐化、色度不动（chroma_amount=0，避免彩色噪点被放大成花边）。
    逐帧滤镜、不缓存整段，任意时长都能做。尺寸不变。有声就重编码保留音轨（-c:a aac），无声就 -an——锐化只改画面，绝不动声音的有无。
    命门：必须真带 unsharp（不然没锐化）、有声别丢音轨（不然哑了）、别改尺寸。"""
    vf = _SHARPEN_VF + "," + _EVEN
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", src, "-vf", vf]
    if has_audio:
        cmd += ["-c:a", "aac", "-b:a", "128k"]
    else:
        cmd += ["-an"]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", out]
    try:
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False


def make_sharpen_video(src: str, out: str, *, on_status=None) -> dict:
    """给一段偏软/被压过的录像一键「锐化增清」：适度锐化让文字、边缘更清晰（教程、演示的可读性利器）。
    逐帧滤镜、不缓存整段，故对任意时长开放（不像来回循环那样有「太长」这道闸）。画面尺寸不变、声音原样保留。零配置、一键。全在本机 ffmpeg 做，无大模型、不联网。
    诚实红线：ffmpeg 缺失/读不出尺寸/重编码失败 → 各自诚实原因，绝不产一个没锐化过的假成品。适度锐化恢复不了本就没拍到的细节，已清晰的边缘可能有轻微光晕——如实说，不夸大。
    返回 {ok, outPath?, report?, reason?, message?}；report 含 duration_s（时长＝源时长，锐化不改时长）/ width·height（＝源尺寸，锐化不改尺寸）/ had_audio（＝源有无声，原样保留）。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要锐化增清的视频文件"}
    ff = _sc._ffmpeg_bin()
    if not _sc.ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": "本机没有可用的 ffmpeg，无法锐化增清"}
    status("读取视频信息…")
    duration, has_audio = _sc.probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    sw, sh = _sc._probe_dims(ff, src)
    if sw <= 0 or sh <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频画面尺寸，可能不是有效的视频文件"}
    status("锐化增清、让文字边缘更清楚…")
    if not render_sharpen(ff, src, out, bool(has_audio)):
        return {"ok": False, "reason": "render_failed", "message": "锐化增清失败，请稍后重试"}
    w, h = _sc._probe_dims(ff, out)
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3),
                       "had_audio": bool(has_audio),
                       "width": w if w > 0 else sw, "height": h if h > 0 else sh}}



