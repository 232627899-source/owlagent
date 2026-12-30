# -*- coding: utf-8 -*-
"""
screencut —— 录屏「自动化剪掉停顿废片」的确定性剪辑核心（OwlAgent Studio 自动剪辑执行层）。

为什么要它：一键录制产出的原始录屏里，常有大段「没人说话、画面又不动」的空当（想下一步、等加载、
走神）。这一层把它们**自动、安全地**剪掉，压出一条更紧凑的成片——全部在 OwlAgent 系统内做，
不外包给任何客户端（用户 2026-07-14 明令）。判定与拼接都靠 ffmpeg（本机自带），无任何大模型、不联网。

分工（对齐仓库铁律「纯算法沉引擎、可单测」）：
  · 纯函数区（可脱 ffmpeg 单测）：解析 silencedetect/freezedetect 的 stderr → 区间；求交/并/取反/收边/
    按时长过滤/按删除比例上限封顶 → 得到「保留段」；以及把保留段拼成 ffmpeg filter 串。全是数字与字符串运算。
  · ffmpeg 外壳区（需真 ffmpeg + 真视频，靠合成视频真跑那道门禁验）：探时长/有无音轨、跑两趟检测、
    按保留段 trim+concat 重编码出成片。

安全/诚实边界：
  · 只读调用方给定的 src 路径、只写调用方给定的 out 路径；全程不联网、不碰其它文件、不带任何高危工具。
  · 「静音且静止」才算废片——有旁白时（有音轨）必须**既静音又静止**才剪，绝不在说话时误剪；
    没有旁白（无音轨/整轨静音）时，画面静止即算废片。
  · 删除比例封顶（默认 60%）：真剪不过头；命中上限则如实标 capped，只挑最长的几段废片剪、绝不把片子剪碎。
  · 没找到可剪的废片 → 老实回 cut=False（上层原样返回，不假装剪过）；ffmpeg 缺失/读不出/拼接失败 → 各自诚实原因。
"""
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from . import media_budget, procutil, studio, toolpaths
# ── 区间数学与画布/效果规整族：2026-08-22 等价拆出到 screencut_spans.py（纯函数零状态·逐字节未动）——
# 此处原样再导出，本文件滤镜装配与既有测试（screencut.parse_silencedetect 等直引）零改动。
from .screencut_spans import (  # noqa: F401  原样再导出（保持 screencut.XXX 访问面不变）
    _parse_start_end,
    parse_silencedetect,
    parse_freezedetect,
    merge_spans,
    intersect_spans,
    pad_spans,
    filter_min_duration,
    cap_dead_spans,
    invert_spans,
    plan_autocut,
    build_canvas_vfilter,
    normalize_export_canvas,
    _OUTPUT_EFFECT_ORDER,
    normalize_output_effects,
    _keep_parts,    _even,

)

# ── 滤镜图谱建造族：2026-08-25 等价拆出到 screencutfilters.py（纯函数零状态·逐字节未动）——
# 此处原样再导出，本文件渲染/导出管线与既有测试（screencut.build_concat_filter 等直引）零改动。
from .screencutfilters import (  # noqa: F401  原样再导出（保持 screencut.XXX 访问面不变）
    _box_pos_norm,
    _seg_speed_rate,
    _seg_freeze_hold,
    _seg_has_boomerang,
    seg_effect_filters,
    _seg_has_beautify,
    _beautify_chain,
    _beautify_fit_f,
    _seg_video_parts,
    _seg_audio_parts,
    build_concat_filter,
    _keep_parts_multi,
    _keep_box,
    _seg_box_norm,
    _seg_output_duration,
    _seg_canvas_fit,
    build_multi_concat_filter,
    _overlay_parts,
    _crop_norm,
    _overlay_src_crop,
    _overlay_shape,
    _overlay_rate,
    _overlay_has_effect,
    _overlay_border,
    _glass_band_exprs,
    _glass_facet_lcb,
    _glass_glow_f,
    _glass_rect_f,
    _shape_mask_f,
    _overlay_content_dims,
    _glass_layer_dims,
    _shape_mask_geq,
    _glass_layer_vf,
    _render_shape_mask_png,
    _render_glass_layer_mov,
    _prepare_overlay_pre_assets,
    build_overlay_chain,
    build_composite_filter,
    _atempo_chain,
    _fade_duration_for,
    _fade_vf,
    _fade_af,
    _DENOISE_AF,
    _LOUDNORM_AF,
    _BEAUTIFY_BG,
    _SHARPEN_LUMA_AMOUNT,
    _SHARPEN_VF,
    _SPEED_MIN,
    _SPEED_MAX,
    _FREEZE_HOLD_S,
    _FREEZE_MAX_HOLD,
    _MULTI_FPS,
    _MULTI_SR,
    _BOX_MAX_SCALE,
    _ASS_FONT_SIZE_RATIO,
    _FADE_DEFAULT_S,
)

# 默认参数（与 studio 纯核心口径一致，避免各处各写一套）。
DEFAULT_MIN_IDLE_MS = studio.DEFAULT_MIN_IDLE_MS          # 3000：短于此的停顿不剪（太碎、观感差）
DEFAULT_MAX_CUT_RATIO = studio.DEFAULT_MAX_CUT_RATIO      # 0.6：单条最多剪掉 60%，防剪过头
DEFAULT_NOISE_DB = -30                                    # silencedetect 静音判定门（人声旁白 -30dB 合适）
DEFAULT_FREEZE_DB = -60                                   # freezedetect 静止容差（ffmpeg 默认 ~ -60dB）
DEFAULT_PAD_MS = 250                                      # 每段废片两端各留 0.25s「呼吸」，别把话尾/动作起手剪掉

_DETECT_TIMEOUT_S = 1800   # 单趟检测（解码整片到 null）最长 30 分钟——大片也够，纯防失控挂死
_RENDER_TIMEOUT_S = 3600   # 拼接重编码最长 60 分钟

# 静态图片当作「画中画叠加素材」并入合成时用：图片本身没有时长，探测会读出 ~0 秒而被 probe_failed 拦下。
# 做法是跳过探测、给它一个足够大的哨兵时长，再用 -loop 1 -t <秒> 把静图循环成「定长视频流」，
# 就能原样走现成的叠加链（画框/定时出现/定位全复用），合成滤镜与源↔输入的一一对应都不用改。
_IMAGE_SRC_DUR = 86400.0   # 静态图哨兵时长（24h）——只为过时长校验，实际循环秒数按叠加层引用的最晚结束点单算
_IMAGE_LOOP_PAD = 0.1      # 静图循环成视频流时多给的余量·防 trim 末端卡边界丢末帧


# ════════════════════════════ 纯函数区（可脱 ffmpeg 单测） ════════════════════════════

_FF_MAJOR: dict = {}  # ffmpeg 二进制 → 大版本（探测一次按二进制缓存）

def _ff_major(ff: str) -> int:
    if ff not in _FF_MAJOR:
        major = 0
        try:
            p = procutil.run([ff, "-version"], capture_output=True, timeout=15)
            major = toolpaths.parse_ff_major(p.stdout or b"")
        except Exception:  # noqa: BLE001
            major = 0
        _FF_MAJOR[ff] = major
    return _FF_MAJOR[ff]

def _filter_script_args(ff: str, script: str) -> list:
    """filter 脚本文件的传法按 ffmpeg 大版本分档（2026-09-14·ffmpeg 9.0 实证）：
    9.0 把 `-filter_complex_script` 整个移除（报 'Unrecognized option ... Option not found'），
    改用 9.0 新加的「选项值从文件读」语法 `-/filter_complex <file>`；8.x 及更早只认原参数
    （`-/filter_complex` 在 8.1.1 实测报 Error reading the value）。能力按版本走，两头都不丢。"""
    if _ff_major(ff) >= 9:
        return ["-/filter_complex", script]
    return ["-filter_complex_script", script]
























# 整片输出效果：导出时对「拼好的整段成片」整体套一次的美化（不是逐段挂在片段上的实时 seg 效果）。
# 白名单只认这两种，且固定「先美化衬底、后加进度条」：衬底把画面缩进留边，进度条再压在最底部——
# 反了的话进度条会落进衬底那圈边距、不贴成片最底边。顺序恒定，回执才不撒谎。








# ════════════════════════════ ffmpeg 外壳区（需真 ffmpeg 真视频） ════════════════════════════
def _ffmpeg_bin() -> str:
    """定位 ffmpeg（顺序见 toolpaths；全引擎都经这里取，测试也在这里打桩）。"""
    return toolpaths.ffmpeg()


def no_ffmpeg_text(what: str) -> str:
    """没有可用的 ffmpeg 时给用户的一句话：说清做不了什么、怎么装。"""
    if os.name == "nt":
        return "请打开「一键配置」安装「音视频处理」。本机没有可用的 ffmpeg，" + what
    return f"本机没有可用的 ffmpeg，{what}。" + toolpaths.install_hint("media", "")


def ffmpeg_usable(ff: str) -> bool:
    """ffmpeg 是否真能跑（-version 退 0）。"""
    try:
        p = procutil.run([ff, "-version"], capture_output=True, timeout=15)
        return p.returncode == 0
    except Exception:  # noqa: BLE001
        return False


_DUR_RE = re.compile(r"Duration:\s*(\d+):(\d+):(\d+\.?\d*)")
_TIME_RE = re.compile(r"time=\s*(\d+):(\d+):(\d+\.?\d*)")


def parse_progress_duration(stderr: str) -> float:
    """从 ffmpeg 解码进度 stderr 里取**最后一条** `time=HH:MM:SS.ss` 当真时长（纯函数、可离线门禁）。
    一条都没有（没解码成功）→ 0.0。ffmpeg 进度是覆盖式滚动的，取最后一条即末帧到达的时间戳＝真时长。"""
    last = 0.0
    for m in _TIME_RE.finditer(stderr):
        last = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    return last


def _decode_duration(ff: str, src: str) -> float:
    """Header 的 `Duration:` 读不到（浏览器 MediaRecorder 录的 WebM 恒是 `Duration: N/A`——直播式封装、总时长不写进头）
    时，真解码一遍 video 流到 null，取进度里最后一条 `time=` 当真时长。
    任何能解码的文件都量得出，专治「录屏创作」自己录的 WebM 一律「读不出视频时长」。只读视频流：音频略长略短不影响按画面裁剪。"""
    try:
        p = procutil.run(
            [ff, "-hide_banner", "-i", src, "-map", "0:v:0", "-f", "null", "-"],
            capture_output=True, timeout=_DETECT_TIMEOUT_S,
        )
        err = (p.stderr or b"").decode("utf-8", "ignore")
    except Exception:  # noqa: BLE001
        return 0.0
    return parse_progress_duration(err)


def probe(ff: str, src: str) -> tuple[float, bool]:
    """一趟 `ffmpeg -i src` 同时读时长(秒)与有无音轨（无输出文件故退码非 0，只读 stderr）。
    头里 `Duration: N/A`（MediaRecorder 录的 WebM 必然如此）→ 再真解码量一遍末帧时间戳兜底，绝不误判成「无效视频」。"""
    try:
        p = procutil.run([ff, "-hide_banner", "-i", src], capture_output=True, timeout=60)
        err = (p.stderr or b"").decode("utf-8", "ignore")
    except Exception:  # noqa: BLE001
        return (0.0, False)
    dur = 0.0
    m = _DUR_RE.search(err)
    if m:
        dur = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    has_audio = re.search(r"Stream #\d+:\d+.*:\s*Audio:", err) is not None
    if dur <= 0:
        dur = _decode_duration(ff, src)  # 头无时长（浏览器录屏 WebM）→ 解码量真时长，别掉进「读不出视频时长」误报
    return (dur, has_audio)


def detect_silence_stderr(ff: str, src: str, noise_db: float, min_s: float) -> str:
    """跑一趟静音检测，回 stderr 全文。无音轨时 ffmpeg 无静音输出（自然得空）。"""
    try:
        p = procutil.run(
            [ff, "-hide_banner", "-nostats", "-i", src,
             "-af", f"silencedetect=noise={noise_db}dB:d={min_s}", "-f", "null", "-"],
            capture_output=True, timeout=_DETECT_TIMEOUT_S,
        )
        return (p.stderr or b"").decode("utf-8", "ignore")
    except Exception:  # noqa: BLE001
        return ""


def detect_freeze_stderr(ff: str, src: str, freeze_db: float, min_s: float) -> str:
    """跑一趟画面静止检测，回 stderr 全文。"""
    try:
        p = procutil.run(
            [ff, "-hide_banner", "-nostats", "-i", src,
             "-vf", f"freezedetect=n={freeze_db}dB:d={min_s}", "-map", "0:v", "-f", "null", "-"],
            capture_output=True, timeout=_DETECT_TIMEOUT_S,
        )
        return (p.stderr or b"").decode("utf-8", "ignore")
    except Exception:  # noqa: BLE001
        return ""


def _run_render(cmd: list, out: str, *, on_wait=None, **options) -> bool:
    """所有渲染出口共用的「跑 ffmpeg + 成败判定」外壳（同一逻辑只留一处）：退 0 且产出文件非空才算成（绝不把失败当成功）；
    失败时把 ffmpeg 的最后几行原话抛到引擎 stderr（后端日志可见）——真实原因一眼可见，
    绝不只留一句笼统的「导出失败，请稍后重试」（2026-07-20 真机排障：geq 选项名笔误被吞 stderr 捂了半天才掏出原话）。"""
    from contextlib import nullcontext
    # 单帧保持即时返回。配音、提取声音和只复制视频流的混音不排在整片转码后面。
    def flag(option, value):
        return option in cmd and cmd.index(option)+1 < len(cmd) and cmd[cmd.index(option)+1] == value

    if flag("-frames:v", "1"):
        guard = nullcontext()
    elif "-vn" in cmd or Path(out).suffix.lower() == ".wav" or flag("-c:v", "copy"):
        guard = media_budget.slot("audio-fit", min(2, media_budget.video_jobs()), on_wait)
    else:
        guard = media_budget.slot("video", media_budget.video_jobs(), on_wait)
    with guard:
        p = procutil.run(media_budget.ffmpeg_cmd(cmd), capture_output=True, bind_lifetime=True, timeout=_RENDER_TIMEOUT_S, **options)
    ok = p.returncode == 0 and os.path.exists(out) and os.path.getsize(out) > 0
    if not ok:
        try:
            tail = (p.stderr or b"").decode("utf-8", "replace").strip().splitlines()
            if tail:
                sys.stderr.write("[ffmpeg] " + "\n[ffmpeg] ".join(tail[-8:]) + "\n")
        except Exception:  # noqa: BLE001
            pass
    return ok


def render_keep_segments(ff: str, src: str, keeps: list, out: str, has_audio: bool,
                         canvas: dict | None = None, crop=None) -> bool:
    """按保留段 trim+concat 重编码出成片（H.264/AAC，通吃各端播放）。
    filter 串写进临时脚本用 -filter_complex_script，绕开 Windows 命令行长度上限（段多也不怕）。
    crop=(w,h,x,y) 给定时先去黑边（每段装画布之前裁掉源四周黑边）；canvas 给定时再把成片装进目标画布（竖/横/方切换）；均缺省则原尺寸输出（零回归）。"""
    if not keeps:
        return False
    filt, maps = build_concat_filter(keeps, has_audio, canvas, crop)
    script = out + ".filter.txt"
    try:
        with open(script, "w", encoding="utf-8") as f:
            f.write(filt)
        cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", src, *_filter_script_args(ff, script), *maps,
               "-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p",
               # MediaRecorder 录屏产出的 webm 是**可变帧率**（VFR·画面静止时不产帧、软编跟不上时丢帧）——
               # 不规范帧率直接重编码，会把这种不均匀的帧间隔原样带进 mp4，播放就一顿一顿（「导出也卡」的病根之一）。
               # 这里强制输出恒定 30fps（CFR·与多素材路 filter 里的 fps=_MULTI_FPS 同一目标帧率）：ffmpeg 按均匀
               # 时间轴 dup/drop 帧，成片播放顺滑；源本就 ~30fps 时是幂等的（零副作用·零回归）。变速/来回循环/定格
               # 已在 filter 里用 setpts 改好时间戳，-r 落在最后按新时间轴取帧、分毫不乱。
               "-r", str(_MULTI_FPS)]
        if has_audio:
            cmd += ["-c:a", "aac", "-b:a", "128k"]
        cmd += ["-movflags", "+faststart", out]
        okrun = _run_render(cmd, out)
        return okrun
    except Exception:  # noqa: BLE001
        return False
    finally:
        try:
            os.remove(script)
        except OSError:
            pass


def _run_multi_input_render(ff: str, srcs: list, filt: str, maps: list, out: str,
                            has_audio: bool, input_flags: list | None = None,
                            extra_inputs: list | None = None) -> bool:
    """多输入 filtergraph 的**共用渲染骨架**（多素材顺拼 render_multi_segments 与画中画合成 render_composite 共用这一处·
    同一套「每素材一个 -i 输入 + -filter_complex_script + H.264/(可选)AAC」外壳只留一处，绝不各写一份）。
    filt＝完整 filter_complex 串（已含各输出标签）；maps＝-map 参数清单（视频恒 [vout]·有声再加音频标签）；
    has_audio＝是否输出 AAC 音轨。filter 串写进临时脚本用 -filter_complex_script（段/层多也不怕命令行长度上限），收尾必清。
    input_flags＝按 src 序号对齐的「每素材 -i 前置参数」（可选·缺省全空＝每素材一个裸 -i·零回归）：
      静态图素材传 ['-loop','1','-t','<秒>'] 把单张图循环成一条定长视频流，喂进画中画叠加链当普通视频用（source 序号严格 1:1 不错位）。
    extra_inputs＝追加在素材之后的额外输入（可选·(前置参数, 路径) 列表·如画中画预渲染遮罩/玻璃层·输入序号从 len(srcs) 起排）。
    返回真＝ffmpeg 退 0 且产出文件非空（绝不把失败当成功）。"""
    script = out + ".filter.txt"
    try:
        with open(script, "w", encoding="utf-8") as f:
            f.write(filt)
        cmd = [ff, "-y", "-hide_banner", "-nostats"]
        for i, sp in enumerate(srcs):
            if input_flags and i < len(input_flags) and input_flags[i]:
                cmd += list(input_flags[i])  # 该素材的前置参数（如静态图 -loop 1 -t 秒），紧接其 -i 之前
            cmd += ["-i", sp]
        for flags, ap in (extra_inputs or []):
            cmd += list(flags) + ["-i", ap]  # 预渲染资产输入（遮罩 -loop 1·玻璃层 -stream_loop -1）
        cmd += _filter_script_args(ff, script) + [*maps,
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p"]
        if has_audio:
            cmd += ["-c:a", "aac", "-b:a", "128k"]
        cmd += ["-movflags", "+faststart", out]
        return _run_render(cmd, out)
    except Exception:  # noqa: BLE001
        return False
    finally:
        try:
            os.remove(script)
        except OSError:
            pass


def render_multi_segments(ff: str, srcs: list, keeps: list, out: str,
                          sources_audio: list, canvas: dict) -> bool:
    """按「多素材」保留段拼接重编码出成片（**多素材版**·与单素材 render_keep_segments 并行）。
    srcs＝按 p 顺序排列的素材文件清单（每个素材一个 -i 输入）；keeps 每项 (p,s,e[,effects]) 指明该段取自 srcs[p]；
    canvas 必填（各素材尺寸各异·逐段归一到同一画布）。渲染外壳复用 _run_multi_input_render（同一逻辑只留一处）。
    有任一素材带音轨则输出带 AAC 音轨（无音轨的素材段自动补静音·见 build_multi_concat_filter）；全程无声则纯视频输出。"""
    if not keeps or not srcs:
        return False
    filt, maps = build_multi_concat_filter(keeps, sources_audio, canvas)
    any_audio = any(bool(x) for x in (sources_audio or []))
    return _run_multi_input_render(ff, srcs, filt, maps, out, any_audio)


def render_composite(ff: str, srcs: list, base_keeps: list, overlays: list, out: str,
                     sources_audio: list, canvas: dict, audios: list | None = None,
                     input_flags: list | None = None, poster_input: int | None = None,
                     pre: dict | None = None, extra_inputs: list | None = None) -> bool:
    """按「底轨顺拼 + 叠加层（画中画）叠合」重编码出成片（**画中画版**·与多素材顺拼 render_multi_segments 并行）。
    base_keeps＝底轨保留段（多素材口径 (p,s,e[,effects])）；overlays＝叠加层清单（见 _overlay_parts）；
    audios＝纯音频轨清单（配音/配乐·{source,s,e,t}·见 build_composite_filter，各自延迟到出现时刻后混入成片音轨）；
    input_flags＝按 src 对齐的每素材 -i 前置参数（静态图素材 -loop 1 -t 秒·把图循环成定长视频流·见 _run_multi_input_render）；
    pre/extra_inputs＝外形遮罩/玻璃边框的一次性预渲染资产与额外 -i 输入（可选·见 _prepare_overlay_pre_assets·缺省 None＝全走原 geq 链·零回归）。
    canvas 必填（底轨归一到画布·叠加框按画布比例定位）。整张 filtergraph 由 build_composite_filter 组装，渲染外壳复用 _run_multi_input_render。
    poster_input＝智能海报输入的 -i 下标（可选·仅 contain 装框时起效）：底面每段的黑边留白处垫上这张海报（见 build_multi_concat_filter）·缺省 None＝无海报（零回归）。"""
    if not base_keeps or not srcs:
        return False
    filt, maps, has_audio = build_composite_filter(base_keeps, overlays, sources_audio, canvas, audios,
                                                   poster_input=poster_input, pre=pre)
    return _run_multi_input_render(ff, srcs, filt, maps, out, has_audio, input_flags, extra_inputs=extra_inputs)


def autocut_video(
    src: str,
    out: str,
    *,
    min_idle_ms: int = DEFAULT_MIN_IDLE_MS,
    max_cut_ratio: float = DEFAULT_MAX_CUT_RATIO,
    noise_db: float = DEFAULT_NOISE_DB,
    freeze_db: float = DEFAULT_FREEZE_DB,
    pad_ms: int = DEFAULT_PAD_MS,
    on_status=None,
) -> dict:
    """一键自动剪掉停顿废片的总编排：探测 → 两趟检测 → 纯函数排剪 → 拼接出片。
    返回 {ok, reason?, cut, report, outPath?}；每步失败都给诚实中文原因（绝不假装剪过）。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要剪辑的视频文件"}
    ff = _ffmpeg_bin()
    if not ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": no_ffmpeg_text("无法自动剪辑")}
    status("读取视频信息…")
    duration, has_audio = probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}

    min_idle_s = max(0.2, float(min_idle_ms) / 1000.0)
    status("分析画面静止段…")
    freeze_err = detect_freeze_stderr(ff, src, freeze_db, min_idle_s)
    if has_audio:
        status("分析静音段…")
        silence_err = detect_silence_stderr(ff, src, noise_db, min_idle_s)
    else:
        silence_err = ""

    plan = plan_autocut(
        silence_err, freeze_err, duration,
        has_audio=has_audio, min_dead_s=min_idle_s,
        max_cut_ratio=max_cut_ratio, pad_s=max(0.0, float(pad_ms) / 1000.0),
    )
    if not plan["cut"]:
        return {"ok": True, "cut": False, "report": plan,
                "message": "没有发现明显的停顿废片（画面一直在动或一直有讲解），已保留原片。"}

    status(f"剪掉 {plan['cut_count']} 段停顿，正在拼接成片…")
    if not render_keep_segments(ff, src, plan["keep_segments"], out, has_audio):
        return {"ok": False, "reason": "render_failed", "report": plan,
                "message": "自动剪辑拼接失败，请稍后重试"}
    return {"ok": True, "cut": True, "outPath": out, "report": plan}


def _finite_num(x: float) -> bool:
    """有限实数判定（NaN / ±inf 都算无效）——不引入 math，纯比较。"""
    return x == x and x != float("inf") and x != float("-inf")


def normalize_export_cues(cues) -> list[dict]:
    """把前端来的导出字幕 cue（[{start,end,text}]·秒·**成片压缩后时间**，由 exportSubtitleCues 重映射好）规整成毫秒 cue
    （喂 studio 排版 / cues_to_srt）。丢掉空文字 / 非有限数 / end<=start 的坏 cue；start 夹到 >=0；按起点升序。
    绝不抛——脏输入（None / 非 dict / NaN / 倒挂）照单兜住，最差返回 []（没有可烧的字幕）。"""
    out: list[dict] = []
    for c in cues or []:
        if not isinstance(c, dict):
            continue
        try:
            s = float(c.get("start"))
            e = float(c.get("end"))
        except (TypeError, ValueError):
            continue
        text = (c.get("text") or "").strip()
        if not text or not _finite_num(s) or not _finite_num(e):
            continue
        s = max(0.0, s)
        e = max(0.0, e)
        if e - s <= 0.001:
            continue
        oc = {"start": int(round(s * 1000)), "end": int(round(e * 1000)), "text": text}
        # 逐句字幕外观（前端每句 cue 上的 style：颜色/位置/字号）：非默认才挂 look·交给 cues_to_srt 编成内联标签。
        #   默认（白/底/常规）＝不挂 look 键，该句文本一字不动烧进画面（零回归·与历史成片逐帧一致）。脏值经 normalize 安全退默认，绝不抛。
        st = c.get("style")
        if st is not None and not studio.is_default_look(st):
            oc["look"] = studio.normalize_subtitle_look(st)
        out.append(oc)
    out.sort(key=lambda c: c["start"])
    # 同槽叠字收口（用户 2026-07-23「字幕顺序会变，显示的和预览播放的还是有所不同」）：
    #   预览对同一槽位（底部/顶部/各自由位）同一时刻**只显示最早那句**（同槽后来者在前一句放完前不露头），
    #   导出此前不收口——同槽两句叠着烧，画面和预览对不上。与预览同一条规则：同槽后来者起点被压到前一句结尾之后
    #   （整句被盖住的丢弃·绝不两句同槽叠烧）。不同槽（底/顶/不同自由位）互不影响。
    last_end: dict[str, int] = {}
    deduped: list[dict] = []
    for oc in out:
        look = oc.get("look") or {}
        if "x" in look and "y" in look:
            slot = f"free:{look['x']},{look['y']}"
        else:
            slot = str(look.get("pos", "bottom"))
        s = oc["start"]
        e = oc["end"]
        prev_end = last_end.get(slot, 0)
        if s < prev_end:
            s = prev_end  # 前一句还没放完：这句的起点压到它结尾之后（预览同规则·绝不两句同槽叠烧）
        if e - s <= 1:
            continue  # 整句被前一句盖住（预览里也根本不露头）→ 丢弃
        oc["start"] = s
        last_end[slot] = max(prev_end, e)
        deduped.append(oc)
    return deduped


# 导出时由 libass 在字层下绘制矢量底板。无论字幕有多长，都只用一条字幕滤镜。
def subtitle_measure():
    """实际字体的宽度测量函数，缓存只在本次排版期间保留。"""
    path = _bundled_subtitle_font()
    from functools import lru_cache

    # 缓存只活到本次渲染结束，避免跨任务共享可变 FreeType 对象或长期占用字体文件。
    @lru_cache(maxsize=6)
    def face(size):
        if path:
            from PIL import ImageFont
            return ImageFont.truetype(path, size)

    @lru_cache(maxsize=512)
    def measure(size, value):
        try:
            font = face(size)
            if font:
                return round(font.getlength(value))
        except (OSError, ValueError, ImportError):
            pass
        return round(len(value) * size * .95)

    return measure


def _subtitle_plates(laid, width, height, font_size, margin_v, *, color="white", position="bottom",
                     measure=None, bounds=None):
    """同一行的字与底板共用 ASS 厘秒时间轴。显式坐标优先，底部和顶部使用字形实测中心。"""
    from .plugins.showcase_promo.engine.subfx import plates

    result = []
    measure = measure or subtitle_measure()
    W, H = (int(width), int(height)) if width > 0 and height > 0 else (1920, 1080)
    defaults = studio.normalize_subtitle_look({"color": color, "pos": position})
    for cue in laid or ():
        if not isinstance(cue, dict) or not cue.get("text") or cue.get("end", 0) <= cue.get("start", 0):
            continue
        look = studio.normalize_subtitle_look(cue["look"]) if cue.get("look") else defaults
        fs = max(1., float(font_size) * studio.subtitle_effective_pct(look) / 100.)
        bw = max(4, min(W - 4, round(measure(round(fs), cue["text"]) + 1.4 * fs)))
        bh = min(H, max(4, round(1.8 * fs)))
        cx = W / 2
        if "x" in look:
            cx, cy = look["x"] * W, look["y"] * H
        elif look["pos"] == "top":
            cy = margin_v + .79 * fs
        else:
            cy = H - margin_v - .68 * fs
        x = max(0, min(W - bw, cx - bw / 2))
        y = max(0, min(H - bh, cy - bh / 2))
        start = studio.ms_to_ass_ts(cue["start"])
        end = studio.ms_to_ass_ts(cue["end"])
        if start == end:
            continue
        if bounds is not None:
            bounds.append((cue["start"], cue["end"], x, y, bw, bh))
        for layer, shape in enumerate(plates(x, y, bw, bh, light=look["color"] == "black", studio=True)):
            result.append(f"Dialogue: {layer},{start},{end},Default,Plate,0,0,0,,{shape}")
    return result


def _subtitle_vmargin_px(sw, sh) -> int:
    r"""字幕「档位定位」竖直安全区边距（像素·底 / 顶槽位共用）：
      · **竖版**（画面高 > 宽·手机 9:16）——留足画面高 **24%**：避开手机上下缘的系统 UI（顶部状态栏、底部进度条 / 点赞评论条），
        用户 2026-07-18「默认离最下方至少留七分之一」→ 2026-07-21「竖版字幕的位置再往上挪一点」（1/7≈14.3%→18%→22%·同日「再往上挪2%」→24%）；
      · **横版 / 方形**——沿用约 1/18（历史行为·零回归·不动横版）。
    最小 16px 防小画面贴边；读不出高（<=0）→ 兜底 40。与前端预览 subtitleVMarginPct 竖版同口径（所见即所得：竖版预览与导出成片都留 24%）。
    只影响**档位定位**（底 / 顶槽）的字幕；在预览里被拖成**自由位置**的那些走 \pos 精确坐标、不吃这个边距（用户拖到哪就在哪·尊重手动摆放）。"""
    h = int(sh) if isinstance(sh, (int, float)) and sh > 0 else 0
    w = int(sw) if isinstance(sw, (int, float)) and sw > 0 else 0
    if h <= 0:
        return 40
    if w > 0 and h > w:                 # 竖版：底 / 顶都留 24% 安全区（避开手机上下缘 UI·2026-07-21 三连上调「再往上挪」）
        return max(16, round(h * 0.24))
    return max(16, round(h / 18))       # 横版 / 方形：约 1/18（历史值）


def subtitle_document(cues_ms, vw, vh, color="white", position="bottom", font_size=None, margin_v=None,
                      *, bounds=None, min_dwell_ms=studio.DEFAULT_MIN_DWELL_MS):
    """导出与剪辑共用的字层和底板。按实际成片尺寸计算，避免为字幕额外损失一代画质。"""
    canvas = {"width": int(vw), "height": int(vh)} if vw > 0 and vh > 0 else None
    laid = studio.layout_subtitles(cues_ms, canvas=canvas, min_dwell_ms=min_dwell_ms)
    if not laid:
        return "", 0
    sh = int(vh) if vh > 0 else 0
    font_size = font_size if isinstance(font_size, (int, float)) and font_size > 0 else (max(16, round(sh / 22)) if sh > 0 else 32)
    margin_v = margin_v if isinstance(margin_v, (int, float)) and margin_v >= 0 else _subtitle_vmargin_px(vw, vh)
    # 交 libass 的 Fontsize 乘校准比（思源黑体度量太大·libass 按 0.679 渲染——不校准导出字比预览小约 1/3·用户 2026-07-23 实测抓获）
    measure = subtitle_measure()
    laid = studio.fit_captions(laid, vw, vh, font_size, margin_v, color, position, measure)
    ass = studio.cues_to_ass(laid, width=int(vw), height=int(vh),
                             font=_ASS_FONT, font_size=round(font_size * _ASS_FONT_SIZE_RATIO), margin_v=margin_v,
                             base_color=color, base_position=position)
    plates = _subtitle_plates(laid, vw, vh, font_size, margin_v, color=color, position=position,
                              measure=measure, bounds=bounds)
    if plates:
        ass = ass.replace("\nDialogue: 0,", "\nDialogue: 2,") + "\n".join(plates) + "\n"
    return ass, len(laid)


def _burn_export_subtitles(video: str, cues_ms: list, *, on_status=None,
                           color: str = "white", position: str = "bottom",
                           font_size: int | None = None, margin_v: int | None = None) -> dict:
    """按成片尺寸生成原生 ASS，烧录成功后才替换视频，位置和字号与预览一致。"""
    ff = _ffmpeg_bin()
    if not ffmpeg_usable(ff):
        return {"ok": False, "message": no_ffmpeg_text("无法把字幕烧进成片")}
    # 直接量成片本身（装框/去黑边/转竖屏后画幅可能已变·量最终帧最准）；探不到（0）→ cues_to_ass 兜底 1920×1080（自由定位据此换算·仅防御·绝不因探测失败丢字幕）。
    vw, vh = _probe_dims(ff, video)
    try:
        ass,count = subtitle_document(cues_ms, vw, vh, color, position, font_size, margin_v)
    except ValueError as exc:
        return {"ok": False, "message": str(exc)}
    if not count:
        return {"ok": True, "cues": 0}
    out_dir = os.path.dirname(os.path.abspath(video)) or "."
    # 同会话并发导出时字幕、字体及中间视频都必须隔离。
    with tempfile.TemporaryDirectory(prefix=".owl-sub-", dir=out_dir) as folder:
        ass_path = os.path.join(folder, "captions.ass")
        burned = os.path.join(folder, "encoded" + os.path.splitext(video)[1])
        with open(ass_path, "w", encoding="utf-8") as f:
            f.write(ass)
        _dur, has_audio = probe(ff, video)
        if on_status:
            try:
                on_status("把字幕烧进画面…")
            except Exception:  # noqa: BLE001
                pass
        if not render_burn_ass(ff, video, ass_path, burned, bool(has_audio)):
            return {"ok": False, "message": "把字幕烧进成片失败，请稍后重试"}
        os.replace(burned, video)
        return {"ok": True, "cues": count}


_OUTPUT_EFFECT_LABELS = {"beautify": "美化衬底", "progress": "加进度条"}


def _apply_output_effects(video: str, effects: list, *, on_status=None) -> dict:
    """把「整片输出效果」逐个套在「已拼好的整段成片」video 上（原地覆盖）：每种效果都复用现成的整片渲染函数
    （make_beautify_video / make_progress_video·同一套逻辑只留一处，绝不为导出各写一份），
    渲到与 video 同目录的临时兄弟文件、成功后 os.replace 原子覆盖（同目录不跨盘），再套下一个。
    任一效果失败 → 如实返回 {ok:False, message}，绝不悄悄跳过某个效果假装全套上了。
    effects 须是 normalize_output_effects 归一后的清单（已去重定序）；空清单直接 {ok:True, applied:[]}。返回 {ok, applied?, message?}。"""
    makers = {"beautify": make_beautify_video, "progress": make_progress_video}
    applied: list[str] = []
    out_dir = os.path.dirname(os.path.abspath(video)) or "."
    for t in effects:
        maker = makers.get(t)
        if maker is None:  # normalize_output_effects 已过滤，这里是二道防线（绝不臆造效果）
            continue
        tmp = os.path.join(out_dir, "._owl_wo_%s_%s" % (t, os.path.basename(video)))
        try:
            res = maker(video, tmp, on_status=on_status)
            if not res.get("ok"):
                return {"ok": False,
                        "message": res.get("message") or ("把「%s」套到成片上失败" % _OUTPUT_EFFECT_LABELS.get(t, t))}
            os.replace(tmp, video)
            applied.append(t)
        finally:
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except OSError:
                pass
    return {"ok": True, "applied": applied}


def _finish_export(out: str, report: dict, *, output_effects, cues, cue_style,
                   status, on_status) -> dict:
    """导出成片的**共用收尾**：拼好的成片上先套「整片输出效果」（美化衬底/进度条），再烧一层可编辑字幕。
    单素材 export_segments 与多素材 export_segments_multi 共用这一处（同一逻辑只留一处·绝不各写一套）。
    output_effects/cues 缺省即各自跳过（零回归）；套/烧失败均如实报 output_effect_failed / subtitle_burn_failed，绝不假装成功。"""
    out_effects = normalize_output_effects(output_effects)
    if out_effects:
        names = "、".join(_OUTPUT_EFFECT_LABELS.get(t, t) for t in out_effects)
        status(f"给整片套上{names}…")
        applied = _apply_output_effects(out, out_effects, on_status=on_status)
        if not applied.get("ok"):
            return {"ok": False, "reason": "output_effect_failed",
                    "message": applied.get("message") or "成片已拼好，但套整片输出效果失败，请稍后重试"}
        report["output_effects"] = applied.get("applied", out_effects)
    sub_cues = normalize_export_cues(cues)
    if sub_cues:
        status(f"把 {len(sub_cues)} 句字幕烧进成片…")
        st = cue_style if isinstance(cue_style, dict) else {}
        sub_color = str(st.get("color") or "white")
        sub_position = str(st.get("position") or "bottom")
        burned = _burn_export_subtitles(out, sub_cues, on_status=on_status,
                                        color=sub_color, position=sub_position,
                                        font_size=st.get("fontSize"), margin_v=st.get("marginV"))
        if not burned.get("ok"):
            return {"ok": False, "reason": "subtitle_burn_failed",
                    "message": burned.get("message") or "成片已拼好，但把字幕烧进画面失败，请稍后重试"}
        report["subtitle_cues"] = burned.get("cues", len(sub_cues))
    return {"ok": True, "outPath": out, "report": report}


def export_segments(src: str, out: str, segments: list, *, canvas: dict | None = None,
                    cues: list | None = None, cue_style: dict | None = None,
                    output_effects: list | None = None, deblack: bool = False, on_status=None) -> dict:
    """「按时间线导出成片 v1」执行层：把「素材内区间清单」逐段 trim+concat 拼成成片（复用 render_keep_segments 切+拼纯核）。
    segments＝[[start,end],…]（秒·**源内时间**，按时间线从左到右给来）——即前端 timelineExportSegments 的产物。
    逐段夹紧到 [0, duration]、丢掉夹紧后 <=0.02s 的空段（切不出东西）；一段不剩 → reason=no_segments 如实告知，绝不产假片。
    deblack=True（去黑边）：导出前先跑一趟 cropdetect 自动认出源四周纯黑边，**在装画布之前**把黑边裁掉（先清源、再装画布，可叠加）；
      本身没黑边（cropdetect 认出整帧 / 裁量不到阈值）就不裁、照常导出，report.deblack.applied=False 如实标注——绝不因勾了去黑边就报错或不产片。
    canvas={'width','height','fit'} 给定时把成片装进目标画布（竖/横/方切换）；缺省则原尺寸输出（零回归）。
    cue_style={'color','position'} 给字幕定颜色（白/黄/黑）与位置（底/顶）；缺省白字底部＝历史行为（零回归），认不得的脏值安全退默认。
    output_effects＝「整片输出效果」清单（'beautify' 美化衬底 / 'progress' 加进度条）：在整段成片拼好后、烧字幕前，对整片整体套一遍
      （复用 make_beautify_video / make_progress_video·固定先衬底后进度条）——字幕最后烧、故永远压在最上层不被衬底缩小。缺省/空＝不套（零回归）。
    诚实边界 v1：只单轨顺拼——空档不产黑场、多轨叠加/画面变换均不纳入（由上层如实标注）。
    返回 {ok, reason?, outPath?, report}；每步失败给诚实中文原因，绝不假装导出过。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要导出的视频文件"}
    ff = _ffmpeg_bin()
    if not ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": no_ffmpeg_text("无法导出成片")}
    status("读取视频信息…")
    duration, has_audio = probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}

    keeps: list = []  # 恒 (s, e, effects) 三元组；effects 是该段挂的效果层清单（可空）
    for seg in segments or []:
        try:
            s = float(seg[0])
            e = float(seg[1])
        except (TypeError, ValueError, IndexError):
            continue
        s = max(0.0, min(s, duration))
        e = max(0.0, min(e, duration))
        if e - s <= 0.02:  # 夹紧后仍有实长才留（丢零长/落在素材范围外的空段）
            continue
        effects = seg[2] if isinstance(seg, (list, tuple)) and len(seg) > 2 and isinstance(seg[2], list) else []
        keeps.append((round(s, 3), round(e, 3), effects))
    if not keeps:
        return {"ok": False, "reason": "no_segments",
                "message": "时间线上没有可导出的视频片段（都落在素材范围外或时长为零）"}

    # 去黑边：装画布之前先跑一趟 cropdetect 认出源四周黑边。有黑边→拿到裁剪框、每段装画布前先裁；
    #   没黑边（认出整帧/裁量不到阈值）→ crop=None 照常导出，只在 report 如实标注 applied=False（绝不因勾了去黑边就报错/不产片）。
    crop = None
    deblack_report = None
    if deblack:
        status("检测黑边…")
        det = detect_crop(ff, src)
        sw, sh = _probe_dims(ff, src)
        if _is_meaningful_crop(det, sw, sh):
            crop = det
            deblack_report = {"applied": True, "width": int(det[0]), "height": int(det[1]),
                              "x": int(det[2]), "y": int(det[3]), "src_width": int(sw), "src_height": int(sh)}
        else:
            deblack_report = {"applied": False, "reason": "no_bars"}
    final_s = round(sum(e - s for s, e, _ in keeps), 3)
    status(f"按时间线拼接 {len(keeps)} 段，正在导出成片…")
    if not render_keep_segments(ff, src, keeps, out, has_audio, canvas, crop):
        return {"ok": False, "reason": "render_failed", "message": "按时间线导出拼接失败，请稍后重试"}
    report = {
        "segment_count": len(keeps),
        "segments": [(s, e) for s, e, _ in keeps],  # 报表恒 2 元组，形状稳定（效果层不进报表）
        "final_s": final_s,
        "source_s": round(duration, 3),
        "has_audio": bool(has_audio),
        "single_track": True,
    }
    if deblack_report is not None:
        report["deblack"] = deblack_report
    if canvas:
        report["canvas"] = {"width": int(canvas["width"]), "height": int(canvas["height"]),
                            "fit": canvas.get("fit", "contain")}
    # 整片输出效果 + 烧字幕：单/多素材共用的收尾（同一逻辑只留一处·见 _finish_export）。放拼接之后＝字幕最后烧、永远压在最上层不被衬底缩小。
    # 用户勾了整片效果 / 放了字幕却没套上 / 烧不进——绝不悄悄返回没效果·没字幕的成片假装成功，如实报 output_effect_failed / subtitle_burn_failed。
    return _finish_export(out, report, output_effects=output_effects, cues=cues,
                          cue_style=cue_style, status=status, on_status=on_status)


def export_segments_multi(srcs: list, out: str, segments: list, *, canvas: dict,
                          cues: list | None = None, cue_style: dict | None = None,
                          output_effects: list | None = None, on_status=None) -> dict:
    """「按时间线导出成片·多素材版」执行层：把取自**多个不同素材**的片段逐段 trim、逐段归一到同一画布后按时间线顺序拼成成片
    （复用 render_multi_segments 多素材切+拼纯核 + 与单素材共用的 _finish_export 收尾：整片效果 + 烧字幕，绝不各写一套）。
    srcs＝按 source 序号排列的素材文件清单（srcs[p] 即 source=p 的那个素材，每个素材一个 -i 输入）；
    segments 每项 [source,start,end] 或 [source,start,end,effects]（source＝该段取自第几个素材·start/end 是**该素材内**的秒）。
    canvas 必填：各素材尺寸/帧率各异，逐段先归一到同一画布再拼，缺画布无从拼起（如实报 no_canvas，绝不产歪结果）。
    逐段把 start/end 夹紧到 [0, 该素材时长]、丢掉夹紧后 <=0.02s 的空段与越界的 source；一段不剩 → no_segments 如实告知，绝不产假片。
    诚实边界：多素材版只做**顺序拼接**（画中画/多轨叠放是后续 overlay 合成，不在此列）；去黑边逐素材各异故多素材版暂不做（不糊一刀错的）。
    返回 {ok, reason?, outPath?, report}；每步失败给诚实中文原因，绝不假装导出过。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    srcs = list(srcs or [])
    if not srcs:
        return {"ok": False, "reason": "no_source", "message": "没有要拼接的素材"}
    for sp in srcs:
        if not sp or not os.path.isfile(sp):
            return {"ok": False, "reason": "no_source", "message": "有素材文件找不到，无法拼接导出"}
    if not isinstance(canvas, dict):
        return {"ok": False, "reason": "no_canvas", "message": "多素材拼接必须给定画布（尺寸），无法凭空拼起"}
    # 画布必须是正偶数尺寸（与 build_multi_concat_filter 同口径·这里先友好拦一道，避免拼到一半才在深处炸）
    try:
        cw = _even(int(canvas.get("width", 0)))
        ch = _even(int(canvas.get("height", 0)))
    except (TypeError, ValueError):
        cw = ch = 0
    if cw < 2 or ch < 2:
        return {"ok": False, "reason": "no_canvas", "message": "画布尺寸不合法（宽高必须是正整数），无法拼接导出"}
    ff = _ffmpeg_bin()
    if not ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": no_ffmpeg_text("无法导出成片")}

    # 逐素材探时长/有无声音（各素材各异·多素材拼接前必须逐个摸清：夹紧区间要用各自时长，补静音要看各自有没有声音）
    status("读取素材信息…")
    durations: list[float] = []
    audios: list[bool] = []
    for sp in srcs:
        d, a = probe(ff, sp)
        durations.append(d)
        audios.append(bool(a))
    if any(d <= 0 for d in durations):
        return {"ok": False, "reason": "probe_failed", "message": "有素材读不出时长，可能不是有效的视频文件"}

    keeps: list = []  # 恒 (p, s, e, effects) 四元组；p＝取自第几个素材，effects 是该段挂的效果层清单（可空）
    for seg in segments or []:
        try:
            p = int(seg[0])
            s = float(seg[1])
            e = float(seg[2])
        except (TypeError, ValueError, IndexError):
            continue
        if p < 0 or p >= len(srcs):  # 指到不存在的素材·跳过（绝不越界取错素材）
            continue
        s = max(0.0, min(s, durations[p]))
        e = max(0.0, min(e, durations[p]))
        if e - s <= 0.02:  # 夹紧后仍有实长才留（丢零长/落在素材范围外的空段）
            continue
        effects = seg[3] if isinstance(seg, (list, tuple)) and len(seg) > 3 and isinstance(seg[3], list) else []
        keeps.append((p, round(s, 3), round(e, 3), effects))
    if not keeps:
        return {"ok": False, "reason": "no_segments",
                "message": "时间线上没有可导出的视频片段（都落在素材范围外或时长为零）"}

    canvas = {"width": int(cw), "height": int(ch),
              "fit": canvas.get("fit") if canvas.get("fit") in ("cover", "blur") else "contain"}
    final_s = round(sum(e - s for _, s, e, _ in keeps), 3)  # 报表口径与单素材一致：段原长之和（效果变时长不计入·同一简化只留一处）
    status(f"把 {len(keeps)} 段素材归一到同一画布并拼接，正在导出成片…")
    if not render_multi_segments(ff, srcs, keeps, out, audios, canvas):
        return {"ok": False, "reason": "render_failed", "message": "多素材拼接导出失败，请稍后重试"}
    report = {
        "segment_count": len(keeps),
        "segments": [(p, s, e) for p, s, e, _ in keeps],  # 多素材报表带 source 序号（p,s,e）·与单素材 (s,e) 区分
        "final_s": final_s,
        "source_count": len(srcs),
        "has_audio": any(audios),
        "multi_track": True,
        "canvas": {"width": int(cw), "height": int(ch), "fit": canvas["fit"]},
    }
    return _finish_export(out, report, output_effects=output_effects, cues=cues,
                          cue_style=cue_style, status=status, on_status=on_status)


def export_composite(srcs: list, out: str, base_segments: list, overlays: list, *, canvas: dict,
                     audio_tracks: list | None = None,
                     image_sources: list | None = None,
                     poster_source: int | None = None,
                     cues: list | None = None, cue_style: dict | None = None,
                     output_effects: list | None = None, lead_gap_s: float = 0.0, on_status=None) -> dict:
    """「按时间线导出成片·画中画（多轨叠加）版」执行层：底轨多素材顺拼成底面，叠加层（画中画）按成片时间轴叠到底面上
    （复用 render_composite 画中画合成纯核 + 与单/多素材共用的 _finish_export 收尾：整片效果 + 烧字幕，绝不各写一套）。
    srcs＝按 source 序号排列的素材文件清单；base_segments 每项 [source,start,end] 或 […,effects]（底轨·同多素材版口径）；
    overlays 每项 {source,s,e,t,x,y,w,h} 或同序列（叠加层·见 _overlay_parts：s/e＝素材内秒·t＝出现在成片的秒·x/y/w/h＝画布归一框）。
    image_sources＝srcs 里哪些下标是**静态图**（字幕一键配图等生成的图片素材·无「时长」概念）：这些素材不走 probe，
      给足够大的哨兵时长（叠加层 e＝要显示的秒数不被夹短）、恒无音轨，并以 -loop 1 -t 秒 循环成定长视频流喂进叠加链当普通画中画用。
    poster_source＝srcs 里哪个下标是**智能海报背景**（草稿参数一键按字幕/讲解生成的背景图·非画中画）：仅 contain 装框时把它垫到底面每段的黑边留白处
      （视频/画中画照旧盖在上面·海报只从没被盖住的空白处透出来·与预览所见一致），cover/blur 铺满画布无黑边则自动弃用。它当静态图对待（不 probe·哨兵时长·无音轨·loop 到整片时长）。
    canvas 必填：底轨归一到画布、叠加框按画布比例定位，缺画布无从合成（如实报 no_canvas，绝不产歪结果）。
    逐段/逐层夹紧到各素材时长与画布内、丢掉夹紧后 <=0.02s 的空段/空层与越界 source；底轨一段不剩 → no_segments 如实告知，绝不产假片。
    声音：底轨声音打底 + 带声的叠加层各自延迟到出现时刻后混入（见 build_composite_filter·叠加层里的人声/讲解不会被丢）；底轨无声而叠加层有声时垫等长静音床再混。
    诚实边界 v1：叠加层不接段效果（变速/定格/来回循环）；混音不额外压限（叠加层都很响时理论上可能削顶·极少见）。
    返回 {ok, reason?, outPath?, report}；每步失败给诚实中文原因，绝不假装导出过。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    srcs = list(srcs or [])
    if not srcs:
        return {"ok": False, "reason": "no_source", "message": "没有要合成的素材"}
    for sp in srcs:
        if not sp or not os.path.isfile(sp):
            return {"ok": False, "reason": "no_source", "message": "有素材文件找不到，无法合成导出"}
    if not isinstance(canvas, dict):
        return {"ok": False, "reason": "no_canvas", "message": "画中画合成必须给定画布（尺寸），无法凭空合成"}
    # 画布必须是正偶数尺寸（与 build_multi_concat_filter / build_overlay_chain 同口径·先友好拦一道，避免深处才炸）
    try:
        cw = _even(int(canvas.get("width", 0)))
        ch = _even(int(canvas.get("height", 0)))
    except (TypeError, ValueError):
        cw = ch = 0
    if cw < 2 or ch < 2:
        return {"ok": False, "reason": "no_canvas", "message": "画布尺寸不合法（宽高必须是正整数），无法合成导出"}
    ff = _ffmpeg_bin()
    if not ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": no_ffmpeg_text("无法导出成片")}

    # 逐素材探时长/有无声音（底轨夹紧、叠加层夹紧都要用各自时长；底轨补静音看各自有没有声音）
    #   静态图素材（image_sources）不走 probe——单张图无「时长」概念（probe 会当 0 时长误判成坏文件），
    #   给它一个足够大的哨兵时长（叠加层/底轨自带的 e＝该图要显示的秒数下面夹紧时就不会被截短）、且恒无音轨。
    status("读取素材信息…")
    img_idx = {int(i) for i in (image_sources or [])
               if isinstance(i, (int, float)) and 0 <= int(i) < len(srcs)}
    img_src_count = len(img_idx)  # 画中画静态图数（供报表·不含下面并进来的海报背景）
    # 智能海报：也是一张静态图（背景·非画中画）——先并进 img_idx 让下面探测给它哨兵时长/无音轨（不 probe）；
    #   是否真垫到底面留待 fit 定型后复核（cover/blur 无黑边则弃用·见下）。越界/非整数一律弃用（照旧无海报·零回归）。
    ps = None
    if poster_source is not None:
        try:
            ps = int(poster_source)
        except (TypeError, ValueError):
            ps = None
        if ps is not None and 0 <= ps < len(srcs):
            img_idx.add(ps)
        else:
            ps = None
    durations: list[float] = []
    audios: list[bool] = []
    for i, sp in enumerate(srcs):
        if i in img_idx:
            durations.append(_IMAGE_SRC_DUR)  # 静态图：足够大的哨兵时长
            audios.append(False)              # 静态图无声
            continue
        d, a = probe(ff, sp)
        durations.append(d)
        audios.append(bool(a))
    if any(d <= 0 for d in durations):  # 静态图哨兵时长恒 >0·只有真视频素材读不出时长才拦
        return {"ok": False, "reason": "probe_failed", "message": "有素材读不出时长，可能不是有效的视频文件"}

    base_keeps: list = []  # 底轨每段 (p, s, e, effects) 四元组；这段被拖成画中画框（W6）则五元 (p, s, e, effects, box)
    for seg in base_segments or []:
        try:
            p = int(seg[0])
            s = float(seg[1])
            e = float(seg[2])
        except (TypeError, ValueError, IndexError):
            continue
        if p < 0 or p >= len(srcs):  # 指到不存在的素材·跳过（绝不越界取错素材）
            continue
        s = max(0.0, min(s, durations[p]))
        e = max(0.0, min(e, durations[p]))
        if e - s <= 0.02:
            continue
        effects = seg[3] if isinstance(seg, (list, tuple)) and len(seg) > 3 and isinstance(seg[3], list) else []
        box = _seg_box_norm(seg)  # W6：这段被拖成画中画框→归一框（收口画布内）·没拖过→None（照旧铺满画布·零回归）
        if box is not None:
            base_keeps.append((p, round(s, 3), round(e, 3), effects, box))
        else:
            base_keeps.append((p, round(s, 3), round(e, 3), effects))
    if not base_keeps:
        return {"ok": False, "reason": "no_segments",
                "message": "底轨时间线上没有可导出的视频片段（都落在素材范围外或时长为零）"}

    # 叠加层归一到 {source,s,e,t,x,y,w,h}：source 越界丢、s/e 夹到素材时长、t 夹到 >=0、x/y/w/h 夹到 [0,1]、空层（e-s<=0.02 或框塌成 0）丢
    ov_norm: list[dict] = []
    for item in overlays or []:
        try:
            p, s, e, t0, x, y, w, h, _eff, rot, op = _overlay_parts(item)
        except (TypeError, ValueError, IndexError):
            continue
        if p < 0 or p >= len(srcs):
            continue
        s = max(0.0, min(s, durations[p]))
        e = max(0.0, min(e, durations[p]))
        if e - s <= 0.02:  # 切不出实长的叠加层丢掉（绝不叠个空层）
            continue
        t0 = max(0.0, t0)
        x = min(1.0, max(0.0, x))
        y = min(1.0, max(0.0, y))
        w = min(1.0, max(0.0, w))
        h = min(1.0, max(0.0, h))
        if w <= 0.0 or h <= 0.0:  # 框塌成 0 宽/0 高·看不见·丢掉（绝不叠个隐形层）
            continue
        rot = max(-360.0, min(360.0, rot))  # 旋转角度夹到一整圈内（度）
        op = max(0.0, min(1.0, op))         # 不透明度夹 [0,1]
        ov = {"source": p, "s": round(s, 3), "e": round(e, 3), "t": round(t0, 3),
              "x": round(x, 4), "y": round(y, 4), "w": round(w, 4), "h": round(h, 4)}
        # 旋转/不透明度只在**真设过（非缺省）**时才写进条目——没设的叠加层报表逐字节维持 {source,s,e,t,x,y,w,h}（零回归·形状稳定）
        if abs(rot) > 1e-6:
            ov["rotate"] = round(rot, 2)
        if op < 1.0 - 1e-6:
            ov["opacity"] = round(op, 4)
        # 挂了效果的叠加层（如 'mute' 去声·用户 2026-07-19）必须把效果链带过——否则 build_composite_filter 收不到、静音被这层归一悄悄抹掉
        if _eff:
            ov["effects"] = _eff
        # 画中画外形（圆角矩形/圆形·用户 2026-07-20）同样随行带过——否则遮罩在归一层被丢、预览是圆的导出却是方的
        _shp = _overlay_shape(item)
        if _shp:
            ov["shape"] = _shp
        # 画中画边框（玻璃质感·用户 2026-07-20）同样随行带过
        _brd = _overlay_border(item)
        if _brd:
            ov["border"] = _brd
        # 源图裁剪（在线实时剪切·用户 2026-07-23「被在线裁剪过的图片导出时显示的还是完整图片」）：真裁过（非满幅）才带——
        #   此前归一层漏带 crop，build_overlay_chain 收不到、导出永远是完整图（病根）。
        _crp = _overlay_src_crop(item)
        if _crp is not None:
            ov["crop"] = {"x": round(_crp[0], 4), "y": round(_crp[1], 4), "w": round(_crp[2], 4), "h": round(_crp[3], 4)}
        # 变速倍率（用户 2026-07-23 画中画变速也要真生效）：非 1 才带（缺省原速零回归）
        _rt = _overlay_rate(item)
        if abs(_rt - 1.0) > 1e-6:
            ov["rate"] = round(_rt, 4)
        ov_norm.append(ov)

    # 纯音频轨（配音/配乐·无画面）归一到 {source,s,e,t}：source 越界丢、s/e 夹到素材时长、t 夹到 >=0、切不出实长（e-s<=0.02）的丢
    au_norm: list[dict] = []
    for item in audio_tracks or []:
        try:
            p = int(item["source"]); s = float(item["s"]); t0 = float(item.get("t", 0.0))
        except (TypeError, ValueError, KeyError, IndexError):
            continue
        if p < 0 or p >= len(srcs):  # 指到不存在的素材·跳过
            continue
        t0 = max(0.0, t0)
        # ★2026-09-12 审查发现（深读剪辑内核）：一键成片的解说/配乐产出 e=None（意图「铺满全片」），
        #   原先 float(None) 抛 TypeError 被 except 吞掉、整条声音静默丢弃（步骤小结还说「已合成」——诚实红线）。
        #   语义落地：e=None/缺省＝铺满＝从它在成片出现的时刻铺到全片结束（全片输出总长按底轨各段
        #   _seg_output_duration 真算——变速/来回循环/定格都算在内），再夹到素材自身时长（素材不够长就铺到尽）。
        _raw_e = item.get("e", None)
        try:
            if _raw_e is not None:
                e = float(_raw_e)
            else:
                _base_total = 0.0
                for _k in base_keeps:
                    _base_total += _seg_output_duration(float(_k[1]), float(_k[2]), (_k[3] if len(_k) > 3 else []))
                e = s + max(0.0, _base_total - t0)
        except (TypeError, ValueError, IndexError):
            continue
        s = max(0.0, min(s, durations[p]))
        e = max(0.0, min(e, durations[p]))
        if e - s <= 0.02:  # 切不出实长的配音/配乐丢掉（绝不混一段空声）
            continue
        au = {"source": p, "s": round(s, 3), "e": round(e, 3), "t": round(max(0.0, t0), 3)}
        _rt = _overlay_rate(item)  # 变速倍率随行（非 1 才带）
        if abs(_rt - 1.0) > 1e-6:
            au["rate"] = round(_rt, 4)
        if item.get("fade"):  # 首尾淡入淡出随行（引擎 afade·与叠加层同口径）
            au["fade"] = True
        au_norm.append(au)

    canvas = {"width": int(cw), "height": int(ch),
              "fit": canvas.get("fit") if canvas.get("fit") in ("cover", "blur") else "contain"}
    # 智能海报复核：仅 contain 才有黑边留白露得出海报；cover/blur 铺满无黑边→弃用（海报 -i 仍在 srcs 但下面 filtergraph 不引用·只给它兜底 loop）。
    poster_idx = ps if (ps is not None and canvas["fit"] == "contain") else None
    # 底轨开头空档（用户 2026-07-22「LOGO 前面留了 1 秒空白导出却没留·LOGO 和封面的 LOGO 重复出现」）：
    #   智能封面把全轨后移 1 秒后底轨第一段从 1 秒开始——引擎从第 0 秒直接拼底轨会把开头空白压掉（封面/LOGO/视频全叠在第 0 秒）。
    #   在底轨最前面补一段等长黑场（lavfi color 源·画布尺寸·静音）——开头空白真留在成片里（封面满画布叠在上面），叠加层/配音/字幕时间轴 1:1 对齐。
    lead_gap = 0.0
    try:
        lead_gap = max(0.0, min(600.0, float(lead_gap_s or 0.0)))
    except (TypeError, ValueError):
        lead_gap = 0.0
    blank_extra_input: list = []
    if lead_gap > 0.02 and base_keeps:
        base_keeps = [(len(srcs), 0.0, round(lead_gap, 3))] + base_keeps  # 黑场段排最前（source＝追加的 lavfi color 输入下标）
        blank_extra_input = [(["-f", "lavfi"], f"color=c=black:size={int(cw)}x{int(ch)}:duration={lead_gap:.3f}")]
    base_src = {int(k[0]) for k in base_keeps}  # 按下标取·兼容四元 (p,s,e,effects) 与五元 (p,s,e,effects,box)（W6·底轨拖框段）
    final_s = round(sum(k[2] - k[1] for k in base_keeps), 3)  # 报表口径＝底轨段原长之和（叠加层/配音/是否拖框都不改成片时长）
    # 成片有无声音：底轨用到的素材有声 或 任一叠加层用到的素材有声 或 任一纯音频轨（配音/配乐）有声（都会被混入·与 build_composite_filter 同口径）
    has_audio = (any(audios[p] for p in base_src if p < len(audios)) or any(audios[o["source"]] for o in ov_norm)
                 or any(audios[a["source"]] for a in au_norm))
    # 静态图素材：备好「循环成定长视频流」的 -i 前置参数（按 src 序号对齐·非图素材留空＝裸 -i·零回归）。
    #   每张图循环多久＝它在底轨/叠加层里被引用到的最大结束秒 e（+一点余量·防 trim end 卡边界丢末帧）；
    #   没被任何段/层引用到的图给 1 秒兜底（其 -i 输入仍在但 filtergraph 用不到·仅保 source 序号 1:1 对齐不错位）。
    input_flags: list = [[] for _ in srcs]
    for i in img_idx:
        need = 0.0
        for k in base_keeps:  # 按下标取·兼容四元/五元（W6·底轨拖框段）
            if int(k[0]) == i:
                need = max(need, k[2])
        for o in ov_norm:
            if o["source"] == i:
                need = max(need, o["e"])
        loop_dur = (need if need > 0 else 1.0) + _IMAGE_LOOP_PAD
        input_flags[i] = ["-loop", "1", "-t", f"{loop_dur:.3f}"]
    # 智能海报要铺满整片：loop 到底轨总时长（+余量）·配合底面每段 overlay shortest=1（海报恒够长·各段段长分毫不被拉长）。
    if poster_idx is not None:
        input_flags[poster_idx] = ["-loop", "1", "-t", f"{final_s + _IMAGE_LOOP_PAD:.3f}"]
    status(f"底轨 {len(base_keeps)} 段拼底面、叠 {len(ov_norm)} 个画中画层"
           + (f"、混 {len(au_norm)} 条配音/配乐" if au_norm else "")
           + ("、垫智能海报当背景" if poster_idx is not None else "") + "，正在导出成片…")
    # 外形遮罩/玻璃边框一次性预渲染（用户 2026-07-22 实测：玻璃边框 geq 每帧逐像素算是导出慢的真凶）：
    #   同尺寸同外形的层共享一份资产（摄像头切成 6 段也只渲 1 份）；任一失败→该层回退原 geq 链（绝不因提速搞挂导出）。
    #   注意：有黑场段时追加输入多一个（黑场占 len(srcs)），预渲染资产的下标要相应 +1。
    pre_assets, pre_inputs, pre_tmp = _prepare_overlay_pre_assets(ff, ov_norm, canvas, len(srcs) + len(blank_extra_input))
    extra_inputs = blank_extra_input + pre_inputs  # 黑场输入排最前（下标 len(srcs)＝黑场段的 source）
    try:
        ok_render = render_composite(ff, srcs, base_keeps, ov_norm, out, audios, canvas, au_norm,
                                     input_flags if img_idx else None, poster_input=poster_idx,
                                     pre=pre_assets, extra_inputs=extra_inputs)
    finally:
        if pre_tmp:
            try:
                shutil.rmtree(pre_tmp, ignore_errors=True)
            except Exception:  # noqa: BLE001
                pass
    if not ok_render:
        return {"ok": False, "reason": "render_failed", "message": "画中画合成导出失败，请稍后重试"}
    report = {
        "segment_count": len(base_keeps),
        "overlay_count": len(ov_norm),
        "audio_track_count": len(au_norm),
        "image_source_count": img_src_count,  # 画中画静态图数（不含海报背景·海报单列 poster 字段）
        "segments": [(int(k[0]), k[1], k[2]) for k in base_keeps],  # 底轨报表带 source 序号（p,s,e）·按下标取兼容四元/五元（W6·底轨拖框段）
        "overlays": ov_norm,  # 叠加层报表（归一后的 {source,s,e,t,x,y,w,h}·形状稳定）
        "audio_tracks": au_norm,  # 纯音频轨报表（归一后的 {source,s,e,t}·配音/配乐）
        "final_s": final_s,
        "source_count": len(srcs),
        "has_audio": has_audio,
        "composite": True,
        "poster": poster_idx is not None,  # 是否把智能海报烧进了成片底层（contain 且海报有效才为真）
        "canvas": {"width": int(cw), "height": int(ch), "fit": canvas["fit"]},
    }
    return _finish_export(out, report, output_effects=output_effects, cues=cues,
                          cue_style=cue_style, status=status, on_status=on_status)


# ════════════════════════════ 把字幕烧进视频（libass 硬字幕） ════════════════════════════
# libass 烧字幕用的字体族名。**绝不用需版权授权的非商用系统字体**——对外成品（发出去/公开播放的带
# 字幕视频）里把这类字体的字形烤进画面像素＝侵权红线（用户 2026-07-14 明令防侵权）。改用开源可商用的
# **思源黑体**（Google 名 Noto Sans SC / SIL OFL 1.1），随包内置（本地多模态/engines/fonts）：烧录时
# 拷进字幕同目录、用 fontsdir 让 libass 认这份内置字体——任何机器上都用这份安全字体，不依赖系统装没装。
_ASS_FONT = "Noto Sans SC"
_BUNDLED_FONT_NAME = "NotoSansSC-Regular.otf"


def _bundled_subtitle_font() -> str | None:
    """定位随包内置的字幕字体（开源可商用 思源黑体 / Noto Sans SC，SIL OFL 1.1）：
    env OWLAGENT_SUBTITLE_FONT → <仓库根>/本地多模态/engines/fonts/NotoSansSC-Regular.otf → None。
    找不到内置字体就返回 None——退回系统 fontconfig 按族名解析（仍是 Noto Sans SC，绝不再点名需授权字体）。"""
    env = os.environ.get("OWLAGENT_SUBTITLE_FONT")
    if env and os.path.isfile(env):
        return env
    cand = Path(__file__).resolve().parents[2] / "本地多模态" / "engines" / "fonts" / _BUNDLED_FONT_NAME
    if cand.is_file():
        return str(cand)
    return None


def _count_srt_cues(srt_path: str) -> int:
    """数一份 SRT/VTT 里有几条带时间的字幕（带 `-->` 时间轴的行数）。读不出/空文件→0（据此诚实判「没有可烧录的字幕」，绝不假装烧过）。"""
    try:
        with open(srt_path, "r", encoding="utf-8", errors="ignore") as f:
            text = f.read()
    except OSError:
        return 0
    return sum(1 for ln in text.splitlines() if "-->" in ln)


# 字幕颜色档：名→(PrimaryColour 字色, OutlineColour 描边色)，libass 色值＝&HAABBGGRR（AA=00 不透明）。
#   描边一律自动取**对比色**让字在任意画面上都读得清——白/黄字配黑描边、黑字配白描边（黑配黑会糊成一团＝假功能）。
#   **单一可信来源在 studio.SUBTITLE_COLORS**（force_style 整片默认与逐句内联标签共用同一份色表·绝不各造一份），这里直接别名引用。
_SUBTITLE_COLORS = studio.SUBTITLE_COLORS
# 字幕底衬色档（用户 2026-07-22「导出的字幕样式和预览不一样」：预览字后有半透明底衬·导出从纯描边改同款背衬盒）——同别名引用。
_SUBTITLE_BOX_COLORS = studio.SUBTITLE_BOX_COLORS
# 字幕位置档：名→libass force_style 的 Alignment。**用旧版 SSA 编号**（非小键盘 \an）：2＝底部居中、6＝顶部居中。
#   真 ffmpeg 实测：force_style 里 Alignment=8 会把字幕落到**屏幕正中**（不是顶部）——顶部居中得用 6，别想当然写 8。
_SUBTITLE_ALIGN = {"bottom": 2, "top": 6}


def build_subtitles_filter(srt_name: str, *, font_size: int, margin_v: int,
                           font: str = _ASS_FONT, fonts_dir: str | None = None,
                           color: str = "white", position: str = "bottom") -> str:
    """拼「烧字幕」的 ffmpeg 滤镜串：subtitles=<字幕文件>[:fontsdir=<字体目录>]:force_style='<样式>'（纯函数、可离线门禁）。
    命门：subtitles 滤镜才是真把字幕烧进画面；force_style 定字体/字号/颜色/位置——
      · FontName＝**开源可商用字体**（思源黑体 Noto Sans SC，绝不用需授权字体，防对外成品侵权）；
      · Alignment 由 position 定（**旧版 SSA 编号**）：2＝底部居中（默认）、6＝顶部居中（真 ffmpeg 实测·非小键盘的 8）；MarginV＝安全区边距（不贴边不盖内容）；
      · FontSize 随画面高传进来（写死就要么小得看不清、要么盖满屏）；
      · PrimaryColour/OutlineColour 由 color 定（白/黄/黑三档），描边自动取对比色，BorderStyle=1+Outline=2＝描边压底噪、任意画面都读得清。
    color/position 认不得的脏值一律**安全退回默认**（白字黑描边、底部居中），绝不因传了怪值就崩或出乱观感。
    fonts_dir＝内置字体所在目录（走**相对目录**如 `.`，配合 cwd＝字幕/字体同目录）——让 libass 认这份随包内置的
    合规字体、不依赖系统字体；同样绕开 Windows 盘符冒号在滤镜串里的转义地狱（绝不塞绝对路径进去）。
    字幕文件也走**裸文件名**（调用方把 ffmpeg 的 cwd 设成字幕所在目录）。"""
    primary, outline = _SUBTITLE_COLORS.get(str(color).strip().lower(), _SUBTITLE_COLORS["white"])
    align = _SUBTITLE_ALIGN.get(str(position).strip().lower(), 2)
    style = (
        "FontName=%s,FontSize=%d,"
        "PrimaryColour=%s,OutlineColour=%s,BackColour=&H60000000,"
        "BorderStyle=1,Outline=2,Shadow=0,Alignment=%d,MarginV=%d"
    ) % (font, round(int(font_size) * _ASS_FONT_SIZE_RATIO), primary, outline, align, int(margin_v))  # Fontsize 乘校准比（libass 把思源黑体按 0.679 渲染·不校准字比预览小 1/3）
    head = "subtitles=%s" % srt_name
    if fonts_dir:
        head += ":fontsdir=%s" % fonts_dir
    return "%s:force_style='%s'" % (head, style)


def stage_font(srt_dir):
    fonts_dir = None
    bundled = _bundled_subtitle_font()
    if bundled:
        try:
            shutil.copy2(bundled, os.path.join(srt_dir, os.path.basename(bundled)))
            fonts_dir = "."
        except OSError:
            fonts_dir = None
    return fonts_dir


def render_burn_subtitles(ff: str, src: str, sub_path: str, out: str, has_audio: bool,
                          *, font_size: int = 0, margin_v: int = 0,
                          color: str = "white", position: str = "bottom",
                          use_force_style: bool = True, vf_prefix: list | None = None) -> bool:
    """把 sub_path 的字幕（SRT 或原生 ASS）用 libass 硬烧进画面、重编码成 H.264/AAC MP4：`-vf [底衬…,]subtitles=…[:force_style=…]`。
    字幕文件走裸名 + `cwd＝字幕所在目录`（绕开 Windows 盘符冒号转义）；src/out 用绝对路径（不受 cwd 影响）。
    有声重编码保音轨（-c:a aac），无声 -an——烧字幕只改画面，绝不动声音的有无。画面尺寸不变（subtitles 直接叠在原帧上）。
    use_force_style=True（默认·SRT 路）→ 用 force_style 定整片字体/字号/颜色/位置（color/position 那两档）；
    use_force_style=False（原生 ASS 路）→ **不加 force_style**：字体/字号/颜色/位置/逐句 \\pos 全在 ASS 自己的 [V4+ Styles] 与 Dialogue 里（自由位置/缩放只有这条摆得准）——
      只保留 fontsdir=. 让 libass 认随包内置的合规字体（ASS 里 FontName 写的就是它）。font_size/margin_v/color/position 此模式下不参与（ASS 已自带）。
    vf_prefix＝垫在字幕**之前**的滤镜串（逐句半透明底衬 drawbox·先画衬底再烧文字）。
    缺省白字底部＝历史行为（零回归），认不得的脏值安全退默认。"""
    srt_abs = os.path.abspath(sub_path)
    srt_dir = os.path.dirname(srt_abs) or "."
    # 内置合规字体（思源黑体/Noto Sans SC）若在，拷进字幕同目录、用相对 fontsdir=. 让 libass 认这份字体，
    # 不依赖系统装没装、也避开 Windows 盘符冒号在滤镜串里的转义地狱；拷不动就退回系统 fontconfig（仍按 Noto Sans SC 名解析）。
    fonts_dir = stage_font(srt_dir)
    if use_force_style:
        vf = build_subtitles_filter(os.path.basename(srt_abs), font_size=font_size, margin_v=margin_v,
                                    fonts_dir=fonts_dir, color=color, position=position)
    else:
        # 原生 ASS：只挂字幕文件本身（+字体目录），绝不加 force_style（否则会盖掉 ASS 自带的逐句 \pos/\fscx/位置·自由摆放就废了）
        vf = "subtitles=%s" % os.path.basename(srt_abs)
        if fonts_dir:
            vf += ":fontsdir=%s" % fonts_dir
    if vf_prefix:  # 底衬先画、字幕后烧（文字永在最上层）
        vf = ",".join(vf_prefix) + "," + vf
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", os.path.abspath(src), "-vf", vf]
    if has_audio:
        cmd += ["-c:a", "aac", "-b:a", "128k"]
    else:
        cmd += ["-an"]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", os.path.abspath(out)]
    try:
        return _run_render(cmd, out, cwd=srt_dir)
    except Exception:  # noqa: BLE001
        return False


def render_burn_ass(ff: str, src: str, ass_path: str, out: str, has_audio: bool, *, vf_prefix: list | None = None) -> bool:
    """把一份**原生 ASS**（字体/字号/颜色/位置/逐句 \\pos 全自带）硬烧进画面——复用 render_burn_subtitles 的字体拷贝 + ffmpeg 跑批
    （同一条 libass 硬字幕管道·同一逻辑只留一处），只是关掉 force_style（use_force_style=False）让 ASS 自己说了算（自由位置/缩放才摆得准）。
    vf_prefix＝垫在字幕**之前**的滤镜串（用于导出前的额外画面处理）。"""
    return render_burn_subtitles(ff, src, ass_path, out, has_audio, use_force_style=False,
                                 vf_prefix=vf_prefix)


def burn_subtitles(src: str, out: str, srt_path: str, *, on_status=None,
                   color: str = "white", position: str = "bottom") -> dict:
    """把一份字幕（SRT）硬烧进一段视频、出带硬字幕的成片（发出去到处能播，不依赖播放器挂外挂字幕轨）。
    全在本机 ffmpeg 的 subtitles 滤镜（libass）做，无大模型、不联网。字号/下边距随画面高自适应（大屏字大、留足底部安全区）。
    color/position＝字幕颜色（白/黄/黑）与位置（底/顶）；缺省白字底部＝历史行为（零回归）。
    诚实红线：找不到视频（no_source）/没有可烧录的字幕（no_subtitle）/ffmpeg 缺失（no_ffmpeg）/读不出时长尺寸（probe_failed）/
      编码失败（render_failed）→ 各自诚实原因，绝不产一个没字幕或半截的假成品。
    返回 {ok, outPath?, report?, reason?, message?}；report 含 duration_s / width·height（＝源尺寸，烧字幕不改尺寸）/ had_audio（原样保留）/ cues（烧进了几句字幕）。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要烧字幕的视频文件"}
    ff = _ffmpeg_bin()
    if not ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": no_ffmpeg_text("无法把字幕烧进视频")}
    cues = _count_srt_cues(srt_path) if srt_path else 0
    if cues <= 0:
        return {"ok": False, "reason": "no_subtitle", "message": "没有可烧录的字幕内容（字幕文件为空或没有带时间的字幕）"}
    status("读取视频信息…")
    duration, has_audio = probe(ff, src)
    if duration <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频时长，可能不是有效的视频文件"}
    sw, sh = _probe_dims(ff, src)
    if sw <= 0 or sh <= 0:
        return {"ok": False, "reason": "probe_failed", "message": "读不出视频画面尺寸，可能不是有效的视频文件"}
    font_size = max(16, round(sh / 22))   # 字号随画面高自适应（约 1/22 高、最小 16）——大屏字大、小屏不至于糊成一坨
    margin_v = _subtitle_vmargin_px(sw, sh)  # 竖版 24% / 横版·方形 1/18 竖直安全区（避开手机上下缘 UI·与预览同口径）
    status("把字幕烧进画面…")
    if not render_burn_subtitles(ff, src, srt_path, out, bool(has_audio),
                                 font_size=font_size, margin_v=margin_v,
                                 color=color, position=position):
        return {"ok": False, "reason": "render_failed", "message": "把字幕烧进视频失败，请稍后重试"}
    w, h = _probe_dims(ff, out)
    return {"ok": True, "outPath": out,
            "report": {"duration_s": round(duration, 3), "had_audio": bool(has_audio),
                       "width": w if w > 0 else sw, "height": h if h > 0 else sh, "cues": cues}}


# ════════════════════════════ 录屏一键字幕（自动转字幕 → 烧回这段录像） ════════════════════════════
def _extract_wav_16k_mono(ff: str, src: str, wav: str) -> bool:
    """从视频 / 音视频里抽 16k 单声道 wav（喂 ASR 的标准输入）。抽不出（无音轨 / 坏文件 / ffmpeg 失败）→ False，绝不抛异常。"""
    cmd = [ff, "-y", "-hide_banner", "-nostats", "-i", os.path.abspath(src),
           "-vn", "-ac", "1", "-ar", "16000", os.path.abspath(wav)]
    try:
        return _run_render(cmd, os.path.abspath(wav))
    except Exception:  # noqa: BLE001
        return False


def _extract_wav_16k_mono_mix(ff: str, srcs: list, wav: str) -> bool:
    """把多个视频 / 音视频的声音**混成一路** 16k 单声道 wav（喂 ASR）：用户没在轨道上选中具体某段时，
    把时间线上所有视频（含画中画）的声音一起混进来识别，讲解声一定在里头。
    做法＝先各自抽成 16k 单声道 wav（没音轨 / 坏文件那路 `_extract_wav_16k_mono` 返回 False 自动被跳过·绝不连累其余），
    再用 amix 混合。单源即退化为直接抽单源（与旧行为分毫不差·零回归）；没有任何一路有声音 → False，全程绝不抛异常。"""
    real = [s for s in (srcs or []) if s and os.path.isfile(s)]
    if not real:
        return False
    if len(real) == 1:
        return _extract_wav_16k_mono(ff, real[0], wav)  # 单源：与旧路径完全一致
    work = tempfile.mkdtemp(prefix="owlagent_mix_")
    try:
        parts = []
        for i, s in enumerate(real):
            p = os.path.join(work, "a%d.wav" % i)
            if _extract_wav_16k_mono(ff, s, p):  # 没音轨 / 坏文件那路被跳过（绝不因一路无声整体失败）
                parts.append(p)
        if not parts:
            return False  # 所有源都没有可用声音
        if len(parts) == 1:
            try:  # 只有一路真有声音：直接当结果，无需混合
                shutil.copyfile(parts[0], wav)
                return os.path.exists(wav) and os.path.getsize(wav) > 0
            except Exception:  # noqa: BLE001
                return False
        cmd = [ff, "-y", "-hide_banner", "-nostats"]
        for p in parts:
            cmd += ["-i", os.path.abspath(p)]
        labels = "".join("[%d:a]" % i for i in range(len(parts)))
        # normalize=0：不按输入路数衰减各路音量（人声不被压小·各路等响相加）；duration=longest：以最长一路为准，短的那路结尾补静音
        filt = "%samix=inputs=%d:duration=longest:normalize=0[a]" % (labels, len(parts))
        cmd += ["-filter_complex", filt, "-map", "[a]", "-ac", "1", "-ar", "16000", os.path.abspath(wav)]
        try:
            return _run_render(cmd, os.path.abspath(wav))
        except Exception:  # noqa: BLE001
            return False
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _extract_wav_16k_mono_mix_spec(ff: str, srcs: list, spec: list, wav: str) -> bool:
    """按「保留片段混音规格」切片 + 定时混音成一条 16k 单声道 wav（用户 2026-07-22 两个真机坑同一条根）：
    spec 每项 {source,s,e,t}＝时间线上**保留的**一段（source＝取自 srcs 第几个·s/e＝素材内起止秒·t＝在成片时间轴出现的秒）：
      每条 atrim 切出该段 → 归零 → adelay 到 t → amix 全部混成一路——混出来就是**剪辑后的时间线**：
      ① 被分割/删除的段落不在规格里 → 绝不参与识别（不再出已删段字幕）；② 音频轨/摄像头轨人声一样切片混入（不再漏话）；
      ③ 多轨同时说话照常在同一时间混音（与整源混音同听感·不会把后一条轨的话错排到后面）。
    源没音轨/坏文件的那几条被跳过（绝不连累其余）；一条不剩 → False（调用方如实 extract_failed）。全程不抛异常。"""
    real = [s for s in (srcs or []) if s and os.path.isfile(s)]
    if not real:
        return False
    # 先探各源有没有音轨：没音轨的源上的条目直接跳过（atrim 一条不存在的音轨会让整张滤镜图失败）
    has_audio = {}
    for i, sp in enumerate(real):
        try:
            _dur, a = probe(ff, sp)
            has_audio[i] = bool(a)
        except Exception:  # noqa: BLE001
            has_audio[i] = False
    entries = []
    for m in spec or []:
        try:
            p = int(m["source"]); s = float(m["s"]); e = float(m["e"]); t = float(m["t"])
            rate = float(m.get("rate", 1.0))
        except (TypeError, ValueError, KeyError):
            continue
        if p < 0 or p >= len(real) or not has_audio.get(p):  # 越界/源没音轨→跳过（绝不连累其余）
            continue
        if e - s <= 0.02 or t < 0:
            continue
        entries.append((p, s, e, t, max(0.25, min(4.0, rate)) if rate > 0 and rate == rate else 1.0))
    if not entries:
        return False
    parts = []
    labels = []
    for i, (p, s, e, t, rate) in enumerate(entries):
        # 归零后 adelay 到出现时刻（毫秒）；aformat 先归一 16k 单声道（各路格式不一·amix 才拼得齐）
        tempo_f = f"atempo={rate:.6f}," if abs(rate - 1.0) > 1e-6 else ""
        parts.append(f"[{p}:a]atrim=start={s:.3f}:end={e:.3f},asetpts=PTS-STARTPTS,{tempo_f}"
                     f"aformat=sample_fmts=fltp:sample_rates=16000:channel_layouts=mono,"
                     f"adelay={int(round(t * 1000))}[m{i}]")
        labels.append(f"[m{i}]")
    if len(labels) == 1:
        filt = "".join(parts) + f";{labels[0]}anull[a]"
    else:
        # normalize=0：不按路数衰减（人声不被压小·各路等响相加）；duration=longest：以最长一路为准
        filt = ";".join(parts) + ";" + "".join(labels) + f"amix=inputs={len(labels)}:duration=longest:normalize=0[a]"
    cmd = [ff, "-y", "-hide_banner", "-nostats"]
    for sp in real:
        cmd += ["-i", os.path.abspath(sp)]
    cmd += ["-filter_complex", filt, "-map", "[a]", "-ac", "1", "-ar", "16000", os.path.abspath(wav)]
    try:
        return _run_render(cmd, os.path.abspath(wav))
    except Exception:  # noqa: BLE001
        return False


def autosub_cues(src: str, *, transcribe_fn, correct_fn=None, on_status=None, extra_srcs=None, mix_spec=None) -> dict:
    """录屏一键字幕的**前半程**（自动转字幕 → 排版成带时间轴的可编辑字幕，不烧录）：给一段刚录好的视频，服务端一条龙——
    抽出声音 → 交给注入的 transcribe_fn 转写出**带逐句时间轴**的分段 → （可选）视觉纠错 → 排版成字幕（cues）。
    extra_srcs（可选）＝时间线上其余视频（画中画等）：用户没在轨道上选中具体某段时，把它们与主视频一起**混音**识别，讲解声一定在里头。
    mix_spec（可选·优先）＝「保留片段混音规格」[{source,s,e,t}]（source 索引 [src]+extra_srcs 顺序）：
      按它切片+定时混音——被删段落不参与识别、音频轨/摄像头轨人声不漏、混出来就是剪辑后时间线（字幕天然对齐·用户 2026-07-22 双坑同根）。
    出的是**逐句带时间轴的字幕行**，交给剪辑台在时间线上生成**可编辑的字幕轨**（用户可逐句改字 / 改样式 / 导出时再烧），
    而不是一次性烧死一个文件。单次上传、绝不让用户二次选文件 / 二次上传大视频。
    transcribe_fn(wav_path) -> (整段文字(str), segments[{start,end,text} 毫秒])：真机接火山逐句时间（recognize_with_timing），
      门禁注入 stub；约定 segments 空＝没拿到逐句时间轴。
    correct_fn(cues) -> (cues, changed:int)：2.8 视觉纠错（用画面理解纠同音词 / 术语）由 cli 注入；
      为 None（没画面 / 没配对话模型）即跳过、只走语音识别半边（§9.1 降级）；纠错抛错也绝不连累出片、退回未纠错的字幕。
    诚实红线：
      · 找不到视频 no_source / ffmpeg 缺失 no_ffmpeg / 抽音频失败 extract_failed / 转写异常 transcribe_failed；
      · 只识别出整段文字但没有逐句时间轴（火山没回 utterances、或识别为空）→ no_timing：
        **绝不瞎编时间轴**，如实回「识别到文字但没逐句时间轴、无法生成字幕轨」+ 整段文字（transcript）供用户手改后再用。
    返回 {ok, cues[排版后逐句字幕], transcript, corrected?} 或 {ok:False, reason, message, transcript?}。"""
    def status(t: str) -> None:
        if on_status:
            try:
                on_status(t)
            except Exception:  # noqa: BLE001
                pass

    if not src or not os.path.isfile(src):
        return {"ok": False, "reason": "no_source", "message": "找不到要生成字幕的视频文件"}
    ff = _ffmpeg_bin()
    if not ffmpeg_usable(ff):
        return {"ok": False, "reason": "no_ffmpeg", "message": no_ffmpeg_text("无法处理这段视频")}
    # 主视频 + 额外视频（画中画等）一起混音识别：只保留真实存在的文件；单个即退化为只抽主视频（零回归）。
    all_srcs = [src] + [s for s in (extra_srcs or []) if s and os.path.isfile(s)]
    work = tempfile.mkdtemp(prefix="owlagent_autosub_")
    try:
        wav = os.path.join(work, "a.wav")
        if mix_spec:
            status("把时间线上保留下来的声音按时序混起来…")
            if not _extract_wav_16k_mono_mix_spec(ff, all_srcs, mix_spec, wav):
                return {"ok": False, "reason": "extract_failed",
                        "message": "从时间线保留的片段里抽取音频失败（这些片段可能没有声音）"}
        else:
            status("从时间线上的视频里抽出声音…" if len(all_srcs) > 1 else "从这段录像里抽出声音…")
            if not _extract_wav_16k_mono_mix(ff, all_srcs, wav):
                return {"ok": False, "reason": "extract_failed",
                        "message": "从视频里抽取音频失败（这段录像可能没有声音，或不是有效视频）"}
        status("识别语音、生成逐句字幕…")
        try:
            text, segments = transcribe_fn(wav)
        except Exception as e:  # noqa: BLE001 转写失败如实上浮，绝不假装做过
            return {"ok": False, "reason": "transcribe_failed", "message": str(e)[:300]}
        text = (text or "").strip()
        cues = studio.cues_from_asr_segments(segments or [])
        if not cues:
            # 只识别出整段文字（或啥也没识别到）——没有逐句时间轴就绝不瞎编时间轴
            if text:
                msg = ("只识别出整段文字、没有逐句时间轴，无法生成可逐句编辑的字幕轨（这段录音没有回逐句时间）；"
                       "可把下面这段整段文字复制到字幕轨里，手动切分好时间再用。")
            else:
                msg = "没识别出文字（这段录像里可能没有人声），无法生成字幕。"
            return {"ok": False, "reason": "no_timing", "message": msg, "transcript": text}
        corrected_n = 0
        if correct_fn is not None:
            status("对照画面校正字幕里的同音词 / 术语…")
            try:
                cues, corrected_n = correct_fn(cues)
            except Exception:  # noqa: BLE001 纠错失败绝不连累出字幕，退回未纠错的字幕
                corrected_n = 0
        cues = studio.layout_subtitles(cues)
        out = {"ok": True, "cues": cues, "transcript": text}
        if corrected_n:
            out["corrected"] = corrected_n  # 2.8：本次靠画面校正了几处同音词 / 术语（供如实汇报）
        return out
    finally:
        shutil.rmtree(work, ignore_errors=True)


def autosub_burn(src: str, out: str, *, transcribe_fn, correct_fn=None, on_status=None) -> dict:
    """录屏一键字幕（自动转字幕 → 烧回这段录像）：在 autosub_cues 前半程（抽音频→转写→排版成带时间轴字幕）之上，
    复用 burn_subtitles 把字幕硬烧回**这同一段视频**、出带硬字幕成片。参数 / 诚实红线同 autosub_cues；
    烧录复用 burn_subtitles（同一条 libass 硬字幕管道，字号 / 位置 / 有声保声口径一致）。
    返回 {ok, outPath?, report{..., cues, transcript}?, reason?, message?, transcript?}。"""
    prep = autosub_cues(src, transcribe_fn=transcribe_fn, correct_fn=correct_fn, on_status=on_status)
    if not prep.get("ok"):
        return prep  # 诚实红线（no_source / no_ffmpeg / extract_failed / transcribe_failed / no_timing+transcript）原样上浮
    cues = prep["cues"]
    text = prep.get("transcript") or ""
    corrected_n = int(prep.get("corrected") or 0)
    # 按这段录像的**真实画幅**把「一行放不下」的字幕切成多条、每条只显示一行（横竖版自适应·单词绝不跨段·用户 2026-07-18）；探不到就退整句不切。
    vw, vh = _probe_dims(_ffmpeg_bin(), src)
    if vw > 0 and vh > 0:
        cues = studio.layout_subtitles(cues, canvas={"width": int(vw), "height": int(vh)})
    work = tempfile.mkdtemp(prefix="owlagent_autosub_burn_")
    try:
        srt = studio.cues_to_srt(cues)
        srt_path = os.path.join(work, "autosub.srt")
        with open(srt_path, "w", encoding="utf-8") as f:
            f.write(srt)
        if on_status:
            try:
                on_status("把字幕烧回这段录像…")
            except Exception:  # noqa: BLE001
                pass
        res = burn_subtitles(src, out, srt_path, on_status=on_status)
        if res.get("ok"):
            rep = res.get("report") or {}
            rep["transcript"] = text
            if corrected_n:
                rep["corrected"] = corrected_n  # 2.8：本次靠画面校正了几处同音词 / 术语（供如实汇报）
            res["report"] = rep
            res["transcript"] = text
        return res
    finally:
        shutil.rmtree(work, ignore_errors=True)


# ─────────────── 快操作族（2026-08-27 等价拆至 screenops.py）——底部再导出，保持本模块访问面不变 ───────────────
# 加载序：上方前置（_run_render/probe 等）已定义毕，此处才 import 快操作族（其 from .screencut import 的正是这些名），无环。
from .screenops import (  # noqa: F401
    render_transcode, transcode_to_mp4, render_gif, video_to_gif, render_trim, trim_head_tail, render_speed, change_speed, render_frame, render_frame_eof, _png_size, grab_frame, _SHARE_MAX_W, _SHARE_CRF, _DIMS_RE, _probe_dims, render_compress, compress_for_share, _STORY_COLS, _STORY_ROWS, _STORY_TILE_W, _STORY_GAP, render_storyboard,
    make_storyboard, render_fade, fade_edges, _AUTOCROP_MIN_TRIM, _is_meaningful_crop, detect_crop, render_crop, autocrop_video, render_vertical, make_vertical_video, render_progress, make_progress_video, render_beautify, make_beautify_video, render_freeze, make_freeze_video, _BOOMERANG_MAX_S, render_boomerang, make_boomerang_video, render_sharpen, make_sharpen_video,
)
