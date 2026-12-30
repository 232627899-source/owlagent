# -*- coding: utf-8 -*-
"""
screencutfilters —— ffmpeg 滤镜图谱建造族（2026-08-25 从 screencut.py 等价拆出·第二族；第一族＝区间数学 screencut_spans）。

纯字符串/数字运算：把「保留段 + 片段效果 + 画布 + 叠加层」拼成 ffmpeg filter_complex 图谱（concat/overlay/玻璃拟态/合成），
以及共享小件（变速 atempo 链 / 淡入淡出 vf·af / 降噪·响度·美化衬底·锐化滤镜串 / 速度与拼接常量）。
零 I/O、零状态（仅 _prepare_overlay_pre_assets 用 tempfile+procutil 预渲形状遮罩/玻璃层素材——仍不联网、只写临时目录）。
screencut.py 顶部原样再导出全部名字（screencut.build_concat_filter 等访问面与测试 patch 点一字不变）。
"""
import math
import os
import tempfile

from . import procutil
from .screencut_spans import _even, _keep_parts, build_canvas_vfilter


_SPEED_MIN = 0.25
_SPEED_MAX = 8.0
_FREEZE_HOLD_S = 2.0     # 片尾定格默认多停 2 秒：够看清结果、来得及截图，又不至于拖沓
_FREEZE_MAX_HOLD = 60.0  # 定格最长 60 秒：再长就是拖时长了，逐帧克隆末帧越久越占成片体积
_MULTI_FPS = 30          # 多素材拼接：逐段统一到这个帧率（各素材帧率不一·concat 之前必须归一，否则拼接会炸/花屏）
_MULTI_SR = 44100        # 多素材拼接：逐段音频统一到这个采样率 + 立体声 + fltp（各素材音频布局不一·concat 之前必须归一）
_BOX_MAX_SCALE = 8.0     # 画面框（画中画 / 底轨）四角拖拽能放大的上限＝画布长边的 8 倍（放大看局部细节·超出画布的部分裁掉）·与前端 MAX_BOX_SCALE 同口径

# ★S-02（2026-09-12 审查发现·铁律 0 两全解）：来回循环的倒放（reverse/areverse）要把**整段解码帧**缓存进内存——
#   前端按钮有 ≤30s 闸，但「先挂到短段、再把这段拖长」就绕过（引擎侧零纵深防御）。
#   一砍了之＝长段不准来回循环＝弱化能力（不做）；两全解＝**分块反转**：整段倒放在数学上恒等于
#   「逐块倒放、再按块反序拼接」（帧序 f1..fn 反转为 fn..f1 ⇔ 块 c_j 各自 reverse 后按 c_{k-1}..c_0 反序 concat），
#   内存只吃一块（3s≈几百 MB 封顶）、长段照样能来回循环——能力一分不减。
#   ≤_BOOM_WHOLE_MAX_S 的段照旧整段 reverse（与一键路 30s 上限同口径·存量行为逐字节零回归）。
_BOOM_WHOLE_MAX_S = 30.0
_BOOM_CHUNK_S = 3.0

def _box_pos_norm(pos: float, size: float) -> float:
    """把画面框某一轴的左上角坐标收口成合法值——**主流剪辑式放大平移**（用户 2026-07-18·与前端 clampBoxPos 同口径）：
    size<1（框比画布小·没放大）→ 收口在 [0, 1−size]＝整框留在画布内（**与旧口径逐字节一致·零回归**）；
    size≥1（框比画布大·放大了）→ 收口在 [1−size, 0]（两端都 ≤0）＝放大后的画面平移选看哪块局部、且画布恒被盖满绝不露黑边（框始终罩住整块 [0,1]）。
    size=1 两式都给 0（连续过渡）。纯函数。"""
    lo = min(0.0, 1.0 - size)
    hi = max(0.0, 1.0 - size)
    return min(hi, max(lo, pos))


def _seg_speed_rate(effects) -> float:
    """从某段的效果链里取「变速」倍率：挂了 speed 且 params.rate 合法(>0)就用它、夹到 [_SPEED_MIN, _SPEED_MAX]；
    没挂 / 非法 / 恰为 1.0 → 返回 1.0（不变速·该段输出与老行为逐字节一致·零回归）。纯函数、可离线门禁。
    与前端 clipSpeedRate 同一套取值+夹取规则——两端算出的「段输出时长」分毫不差，字幕对轴才不会跑偏。"""
    for eff in effects or []:
        if isinstance(eff, dict) and eff.get("type") == "speed":
            params = eff.get("params")
            raw = params.get("rate") if isinstance(params, dict) else None
            try:
                r = float(raw)
            except (TypeError, ValueError):
                return 1.0
            if not (r > 0):
                return 1.0
            return max(_SPEED_MIN, min(_SPEED_MAX, r))
    return 1.0


def _seg_freeze_hold(effects) -> float:
    """从某段的效果链里取「定格结尾」多停的秒数：挂了 freeze → 用 params.hold（合法>0 则夹到 (0, _FREEZE_MAX_HOLD]，
    否则回落默认 _FREEZE_HOLD_S）；没挂 freeze → 返回 0.0（不定格·该段输出与老行为逐字节一致·零回归）。纯函数、可离线门禁。
    与前端 clipFreezeHold 同一套取值+夹取规则——两端算出的「段输出时长」分毫不差，字幕对轴才不会跑偏。"""
    for eff in effects or []:
        if isinstance(eff, dict) and eff.get("type") == "freeze":
            params = eff.get("params")
            raw = params.get("hold") if isinstance(params, dict) else None
            try:
                h = float(raw)
            except (TypeError, ValueError):
                return _FREEZE_HOLD_S
            if not (h > 0):
                return _FREEZE_HOLD_S
            return min(_FREEZE_MAX_HOLD, h)
    return 0.0


def _seg_has_boomerang(effects) -> bool:
    """某段是否挂了「来回循环」效果：挂了 boomerang → True（该段正放接倒放·输出时长≈2×源/rate）；没挂 → False（零回归）。纯函数、可离线门禁。
    与前端 clipHasBoomerang 同口径——两端算出的「段输出时长」分毫不差，字幕对轴才不会跑偏。"""
    for eff in effects or []:
        if isinstance(eff, dict) and eff.get("type") == "boomerang":
            return True
    return False


def seg_effect_filters(effects, seg_dur: float | None = None) -> tuple[list[str], list[str]]:
    """把某一段挂着的「效果层」清单翻译成该段**额外**的视频/音频 filter 片段（纯函数、可离线门禁）。
    seg_dur＝该段输出时长（e−s）：给需要知道段长的效果（如 fade 要把淡出放在段尾）用；不传（None）时这类效果自动跳过（不做半截效果）。
    返回 (vextra, aextra)：分别追加进该段 trim 之后的视频链尾、音频链尾。
    画面类效果往视频链尾追加逐帧滤镜（不改该段尺寸/时长，故能安全逐段烧、不牵连拼接与字幕对轴）：
      sharpen「锐化增清」  → 追加模块级同一条 _SHARPEN_VF（与整段一键 render_sharpen 共用一份 unsharp 串·绝不各造一套）。
    fade「首尾淡入淡出」是画面 + 声音一起淡：该段开头从黑场淡入、结尾淡出到黑场（有声则声音同步淡入淡出）——
      往视频链尾加 _fade_vf、往音频链尾加 _fade_af（只在 has_audio 时真生效）；淡化时长走 _fade_duration_for(seg_dur)
      同一套「绝不让淡入+淡出吃满整段」的安全逻辑（与整段一键 render_fade 共用·绝不各写一套）。
      逐段挂 fade＝主流剪辑式「每段各自在自己边界淡」：单段时间线上就等同「整段片头淡入/片尾淡出」（与老一次性行为一致），多段则成段间过黑转场（更灵活）。
    声音类效果都往音频链尾追加滤镜（has_audio=False 时音频链本就不存在、自然全是空操作，别的段照旧有声）：
      mute「去掉声音」    → volume=0（真静音·不是丢整条音轨，只哑这一段）；
      denoise「清理杂音」  → 追加模块级同一条降噪链 _DENOISE_AF（highpass 去低频轰隆 + afftdn 压稳态底噪·同一份常量绝不各造一套）；
      loudnorm「统一音量」 → 追加模块级同一条 _LOUDNORM_AF（EBU R128 响度归一）。
    多个效果按挂载顺序依次追加（如先清杂音再统一音量＝denoise,loudnorm）。认不得的效果一律忽略、绝不臆造 filter。"""
    vextra: list[str] = []
    aextra: list[str] = []
    for eff in effects or []:
        t = eff.get("type") if isinstance(eff, dict) else None
        if t == "mute":
            aextra.append("volume=0")
        elif t == "denoise":
            aextra.append(_DENOISE_AF)
        elif t == "loudnorm":
            aextra.append(_LOUDNORM_AF)
        elif t == "sharpen":
            vextra.append(_SHARPEN_VF)
        elif t == "fade" and seg_dur and seg_dur > 0:
            d = _fade_duration_for(seg_dur)
            out_start = max(0.0, seg_dur - d)
            vextra.append(_fade_vf(d, out_start))
            aextra.append(_fade_af(d, out_start))
    return vextra, aextra


def _seg_has_beautify(effects) -> bool:
    """某段是否挂了「美化衬底」逐段效果（用户 2026-07-22「选中某个素材点美化衬底，只有这个素材生效」）：挂了 → 该段在归一画布后
    再缩进内容、四周垫柔和深色衬底（与整片 make_beautify_video 同一口径·只是作用域收成这一段）。没挂 → False（零回归）。纯函数。"""
    for eff in effects or []:
        if isinstance(eff, dict) and eff.get("type") == "beautify":
            return True
    return False


def _beautify_chain(w: int, h: int) -> str:
    """「美化衬底」裸滤镜串（无标签·内容按原比例缩进「尺寸 − 2×边距」的内框、居中垫回原尺寸、四周补柔和深色衬底）：
    整片 render_beautify / 底轨逐段 _beautify_fit_f / 画中画小窗三路共用这一条（同一逻辑只留一处）。边距同式：约短边 6%、最少 16px、不超短边 1/4。"""
    short = min(w, h)
    m = _even(max(16, round(short * 0.06)))
    m = min(m, _even(max(2, short // 4)))
    iw = _even(max(2, w - 2 * m))
    ih = _even(max(2, h - 2 * m))
    return (f"scale={iw}:{ih}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
            f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color={_BEAUTIFY_BG},setsar=1")


def _beautify_fit_f(vin: str, vout: str, W: int, H: int) -> str:
    """把已归一到画布 (W,H) 的一段视频裱上「美化衬底」（底轨逐段用·vin→vout 标签）。链体与整片同一口径（见 _beautify_chain）。"""
    return f"{vin}{_beautify_chain(W, H)}{vout}"


# 画中画小窗级美化衬底·**表达式版**（显式裁剪层的内容流尺寸要运行时才知·给不了字面量）：
#   内容缩到 0.88（与 6% 边距口径相当）再垫回原尺寸——pad 目标由缩放后的尺寸反推原尺寸（±2px 取整误差·这层走原 geq 链不吃预渲染尺寸）。
_BEAUTIFY_EXPR_F = ("scale=w='max(2,trunc(iw*0.88/2)*2)':h='max(2,trunc(ih*0.88/2)*2)':force_original_aspect_ratio=decrease,"
                    "pad=w='trunc(iw/0.88/2)*2':h='trunc(ih/0.88/2)*2':x=(ow-iw)/2:y=(oh-ih)/2:color=0x1E1B2E,setsar=1")

# 底轨逐段美化衬底·**透明衬边版**（contain 装框专用·用户 2026-07-23「两侧的灰色背景把背景海报盖住了，应该透过去看到海报」）：
#   内容缩到 0.88、衬边垫**透明**（不垫深色）——衬边处由装框层的背景来填：有智能海报露海报、没海报露补边色（衬底深蓝紫），
#   与预览「海报垫在衬底色之上、视频缩进后衬边透海报」逐帧一致。cover/blur 铺满画布无衬边可言（仍用深色版·那里的衬边在画面内）。
_BEAUTIFY_EXPR_F_ALPHA = ("format=yuva420p,scale=w='max(2,trunc(iw*0.88/2)*2)':h='max(2,trunc(ih*0.88/2)*2)':force_original_aspect_ratio=decrease,"
                          "pad=w='trunc(iw/0.88/2)*2':h='trunc(ih/0.88/2)*2':x=(ow-iw)/2:y=(oh-ih)/2:color=black@0.0,setsar=1")

# 字幕字号 libass↔CSS 校准比（用户 2026-07-23「导出的字比预览小一些」·终于抓到的系统根因）：
#   思源黑体的字体度量大（hhea 上行+下行≈1.45em），libass 按它把名义 Fontsize 缩到 ≈0.679 渲染——
#   实测 Fontsize=116 → 字面只有 78.8px/字（116×0.679）；CSS/预览则按名义字号 1:1 渲染。
#   故交 libass 的 Fontsize 必须乘 1.472（1/0.679）才能和预览一样大（实测校准·字体文件随包内置故比值恒定）。
_ASS_FONT_SIZE_RATIO = 1.472


def _boom_reverse_parts(i: int, src_label: str, out_label: str, dur: float, audio: bool) -> list[str]:
    """★S-02 分块反转（两全解）：把 src_label 那一路倒放到 out_label。
    dur≤_BOOM_WHOLE_MAX_S → 单路 reverse/areverse 整段倒放（与存量行为逐字节一致·零回归）；
    dur 更长 → 逐 _BOOM_CHUNK_S 秒切块、逐块倒放、按块反序 concat（数学上与整段倒放恒等，内存只吃一块）。
    audio=True 走 areverse/atrim/asplit（音频链），False 走 reverse/trim/split（视频链）。"""
    if dur <= _BOOM_WHOLE_MAX_S:
        return [f"{src_label}{'areverse' if audio else 'reverse'}{out_label}"]
    k = max(2, math.ceil(dur / _BOOM_CHUNK_S))
    sp = "asplit" if audio else "split"
    tr = "atrim" if audio else "trim"
    rv = "areverse" if audio else "reverse"
    pts = "asetpts=PTS-STARTPTS" if audio else "setpts=PTS-STARTPTS"
    cc = "concat=n=%d:v=0:a=1" % k if audio else "concat=n=%d:v=1:a=0" % k
    parts = [f"{src_label}{sp}={k}" + "".join(f"[bm{'a' if audio else ''}c{i}x{j}]" for j in range(k))]
    for j in range(k):
        cs = j * _BOOM_CHUNK_S
        ce = min((j + 1) * _BOOM_CHUNK_S, dur)
        parts.append(f"[bm{'a' if audio else ''}c{i}x{j}]{tr}=start={cs:.3f}:end={ce:.3f},{pts},{rv}[bm{'a' if audio else ''}r{i}x{j}]")
    rev_inputs = "".join(f"[bm{'a' if audio else ''}r{i}x{j}]" for j in range(k - 1, -1, -1))
    parts.append(f"{rev_inputs}{cc}{out_label}")
    return parts


def _seg_video_parts(i: int, vin: str, s: float, e: float, effects: list, crop_f: str, out: str) -> list[str]:
    """构造某一段的**视频**处理链（trim 归零 → 去黑边 → 变速 → 画面效果 → 来回循环 → 定格），输出到标签 out。
    vin＝该段取自哪一路输入的视频（单素材恒 '[0:v]'·多素材为 '[{p}:v]'）；crop_f＝去黑边串（''＝不裁）。
    单素材 build_concat_filter 与多素材 build_multi_concat_filter 共用这一份逐段纯核（同一逻辑只留一处·绝不各写一套）——
    单素材传 vin='[0:v]'、out='[v{i}]'、crop_f 照旧，输出与老行为逐字节一致（零回归·byte-exact 门禁钉死）。"""
    rate = _seg_speed_rate(effects)          # 变速倍率（没挂 speed / =1 → 1.0·该段零回归）
    hold = _seg_freeze_hold(effects)         # 定格结尾多停秒数（没挂 freeze → 0.0·该段零回归）
    boom = _seg_has_boomerang(effects)       # 是否来回循环（正放接倒放·该段输出翻倍·没挂 → False·零回归）
    seg_out_dur = (e - s) / rate             # 该段输出时长（变速后·不含来回循环/定格尾）：传给 seg_effect_filters 让 fade 落在变速后的段尾
    vextra, _ = seg_effect_filters(effects, seg_dur=seg_out_dur)
    out_parts: list[str] = []
    vchain = f"{vin}trim=start={s:.3f}:end={e:.3f},setpts=PTS-STARTPTS{crop_f}"
    if rate != 1.0:
        vchain += f",setpts=PTS/{rate:.6f}"  # 变速：设置显示时间戳(2×→压一半＝快进·0.5×→拉长＝慢放)
    if vextra:
        vchain += "," + ",".join(vextra)
    if boom:
        # 来回循环：把上面这段内容 split 两路→一路 reverse 倒放→concat 正放接倒放（输出≈2×内容长）；定格 tpad 再接在来回循环之后
        # ★S-02：倒放那一路走 _boom_reverse_parts——≤30s 整段 reverse（零回归），更长则分块反转（内存只吃一块·长段照样能来回）
        out_parts.append(f"{vchain}[bmc{i}]")
        out_parts.append(f"[bmc{i}]split[bmf{i}][bmb{i}]")
        out_parts.extend(_boom_reverse_parts(i, f"[bmb{i}]", f"[bmr{i}]", seg_out_dur, audio=False))
        vtail = f"[bmf{i}][bmr{i}]concat=n=2:v=1:a=0"
        if hold > 0:
            vtail += f",tpad=stop_mode=clone:stop_duration={hold:.3f}"  # 定格结尾：来回循环之后·片尾克隆末帧多停 hold 秒（延长本段）
        out_parts.append(f"{vtail}{out}")
    else:
        if hold > 0:
            vchain += f",tpad=stop_mode=clone:stop_duration={hold:.3f}"  # 定格结尾：画面效果之后·片尾克隆末帧多停 hold 秒（延长本段）
        out_parts.append(f"{vchain}{out}")
    return out_parts


def _seg_audio_parts(i: int, ain: str, s: float, e: float, effects: list, out: str) -> list[str]:
    """构造某一段的**音频**处理链（atrim 归零 → 变速 → 声音效果 → 来回循环静音 → 定格补静音），输出到标签 out。
    ain＝该段取自哪一路输入的音频（单素材恒 '[0:a]'·多素材为 '[{p}:a]'）。
    单素材 build_concat_filter 与多素材 build_multi_concat_filter 共用这一份逐段纯核（同一逻辑只留一处·绝不各写一套）——
    单素材传 ain='[0:a]'、out='[a{i}]'，输出与老行为逐字节一致（零回归·byte-exact 门禁钉死）。"""
    rate = _seg_speed_rate(effects)
    hold = _seg_freeze_hold(effects)
    boom = _seg_has_boomerang(effects)
    seg_out_dur = (e - s) / rate
    _, aextra = seg_effect_filters(effects, seg_dur=seg_out_dur)
    out_parts: list[str] = []
    achain = f"{ain}atrim=start={s:.3f}:end={e:.3f},asetpts=PTS-STARTPTS"
    if rate != 1.0:
        achain += "," + _atempo_chain(rate)  # 音频同步变速且保持音调（说话不变尖/变粗·仍听得清）
    if aextra:
        achain += "," + ",".join(aextra)
    if boom:
        # 来回循环这段一律静音（倒放声是鬼畜音·与一键 -an 一致）：音频同样 split→reverse→concat 得到与画面等长的 2×，再 volume=0 抹静音（长度严丝合缝对齐画面·不错位）
        # ★S-02：倒放那一路走 _boom_reverse_parts（分块反转与画面同轴同块长·音画始终严丝合缝）
        out_parts.append(f"{achain}[bmac{i}]")
        out_parts.append(f"[bmac{i}]asplit[bmaf{i}][bmab{i}]")
        out_parts.extend(_boom_reverse_parts(i, f"[bmab{i}]", f"[bmar{i}]", seg_out_dur, audio=True))
        atail = f"[bmaf{i}][bmar{i}]concat=n=2:v=0:a=1,volume=0"
        if hold > 0:
            atail += f",apad=pad_dur={hold:.3f}"  # 定格尾补等长静音·音画一样长（别让声音提前收）
        out_parts.append(f"{atail}{out}")
    else:
        if hold > 0:
            achain += f",apad=pad_dur={hold:.3f}"  # 定格尾补等长静音·音画一样长（别让声音提前收）
        out_parts.append(f"{achain}{out}")
    return out_parts


def build_concat_filter(
    keeps: list, has_audio: bool, canvas: dict | None = None, crop=None
) -> tuple[str, list[str]]:
    """把保留段拼成 ffmpeg filter_complex 串 + -map 参数。
    每段各自 trim+setpts 归零，再 concat 成一路（有音轨则连音一起 concat）。纯字符串构造，可单测。
    keeps 每项是 (s,e) 或 (s,e,effects)——后者把该段挂的效果层（如 mute）翻成额外 filter 追加进本段链尾；
    2 元组（autocut 那路）不带 effects，输出与老行为逐字节一致（零回归）。
    变速（该段挂了 speed 效果）：setpts 归零后紧接一记 setpts=PTS/rate 压/拉时间轴（2×→快进·0.5×→慢放），
      有声则音频同步 atempo 变速且保持音调；该段**输出时长**＝源长/rate，据此传给 seg_effect_filters（让 fade 落在变速后的段尾）。
      变速改的是该段自身播放快慢、不牵连别段，字幕由前端按同一套「段输出时长」重映射对齐（clipSpeedRate/clipOutputDuration）；没挂/=1 时零回归。
    定格结尾（该段挂了 freeze 效果）：画面链最尾追加 tpad=stop_mode=clone 把最后一帧克隆着多停 hold 秒（有声则 apad 补等长静音·音画一样长），
      于是该段**输出时长**＝源长/rate＋hold；这段定格尾不承载字幕（前端 clipOutputDuration 已把它算进段输出长·后续段的字幕据此顺延对齐）；没挂时零回归。
    来回循环（该段挂了 boomerang 效果）：把「本段内容」(trim→去黑边→变速→画面效果之后) split 成两路、一路 reverse 倒放、再 concat 正放接倒放，
      于是该段**输出时长**＝2×源长/rate（正放一遍再倒放一遍·若还挂了定格则末尾再＋hold）；这段一律**静音**（倒放声是鬼畜音·与一键 render_boomerang 的 -an 一致·
      音频同样 split→reverse→concat 得到与画面等长的 2× 再 volume=0 抹静音·长度严丝合缝对齐画面）；字幕只落在正放的前半段（前端 clipOutputDuration 已把翻倍算进段输出长·
      片内映射 (s−vStart)/rate 天然只覆盖 [0, 源长/rate) 即前半段·后续段据此顺延对齐）；没挂时零回归。合成顺序恒为 变速→来回循环→定格。
      ★S-02：倒放那一路在段输出长 > 30s 时自动切成 3s 一块逐块倒放再反序拼接（与整段倒放数学恒等·内存只吃一块·长段也能来回循环·≤30s 行为逐字节零回归）。
    crop=(w,h,x,y) 时（去黑边）：每段 setpts 归零后紧接一记 crop=W:H:X:Y——**在装画布之前先把源四周黑边裁干净**，
      于是「先去黑边、再按画布装框」天然可叠加（顺序：trim→crop→变速→concat→画布滤镜）；crop 缺省（None）时不加这一段、零回归。
    canvas={'width','height','fit'} 时：concat 的视频先出到中转标签 [vcat]，再套画布滤镜出 [vout]（竖/横/方切换）；
    canvas 缺省（None）时逐字保持老行为——concat 直接出 [vout]，零回归。"""
    n = len(keeps)
    parts: list[str] = []
    inputs = ""
    crop_f = ""
    if crop:
        cw, ch, cx, cy = crop
        crop_f = f",crop={int(cw)}:{int(ch)}:{int(cx)}:{int(cy)}"  # 去黑边：裁掉源四周黑边（装画布之前先清源·和画布/画面效果可叠加）
    for i, k in enumerate(keeps):
        s, e, effects = _keep_parts(k)
        # 逐段视频/音频处理链走共用纯核（与多素材 build_multi_concat_filter 同一份·单素材恒取 [0:v]/[0:a]、输出 [v{i}]/[a{i}]）
        parts.extend(_seg_video_parts(i, "[0:v]", s, e, effects, crop_f, f"[v{i}]"))
        inputs += f"[v{i}]"
        if has_audio:
            parts.extend(_seg_audio_parts(i, "[0:a]", s, e, effects, f"[a{i}]"))
            inputs += f"[a{i}]"
    vlabel = "[vcat]" if canvas else "[vout]"  # 有画布：concat 先落中转标签，末尾再套画布滤镜出 [vout]
    if has_audio:
        parts.append(f"{inputs}concat=n={n}:v=1:a=1{vlabel}[aout]")
        maps = ["-map", "[vout]", "-map", "[aout]"]
    else:
        parts.append(f"{inputs}concat=n={n}:v=1:a=0{vlabel}")
        maps = ["-map", "[vout]"]
    if canvas:
        vf = build_canvas_vfilter(canvas.get("width", 0), canvas.get("height", 0), canvas.get("fit", "contain"))
        parts.append(f"[vcat]{vf}[vout]")
    return ";".join(parts), maps


def _keep_parts_multi(k) -> tuple[int, float, float, list]:
    """归一化一个「多素材」保留段：接受 (p,s,e) 或 (p,s,e,effects) 或 (p,s,e,effects,box)，恒返回 (p, s, e, effects_list)。
    p＝该段取自第几个素材（对应 render_multi_segments 的第 p 个 -i 输入 srcs[p]）。
    effects 缺省为空列表（无效果·与单素材 2 元组同义），逐字对齐 _keep_parts 的宽容度（脏 effects 一律当空）。
    第 5 位 box（W6·底轨这段被拖成画中画框）本函数**不管**·由 _keep_box 单取（拼接/时长/声音口径与是否拖框无关·互不干扰）。"""
    p = int(k[0])
    s = float(k[1])
    e = float(k[2])
    effects = k[3] if len(k) > 3 and isinstance(k[3], list) else []
    return p, s, e, effects


def _keep_box(k) -> dict | None:
    """从一个「多素材」保留段里取底轨画面框（W6·5 元 (p,s,e,effects,box) 的第 5 位）：底轨这段被拖成画中画小窗（四周留黑）时才有。
    box 是 {x,y,w,h}（归一 0..1）即返回它·否则（3/4 元·没拖过）返回 None。与 _keep_parts_multi 配对（那个只取 p/s/e/effects·忽略第 5 位）。纯函数、可离线门禁。"""
    if isinstance(k, (list, tuple)) and len(k) > 4 and isinstance(k[4], dict):
        return k[4]
    return None


def _seg_box_norm(seg) -> dict | None:
    """从底轨导出段（上线原始形状）里取「被拖成画中画框 / 放大框」的归一框（W6·第 5 位 box）并收口：
    box 是 {x,y,w,h}→ 夹 w/h∈(0, _BOX_MAX_SCALE]（可放大到画布 8 倍＝放大看局部细节·用户 2026-07-18）、x/y 走 _box_pos_norm（没放大＝留在画布内·放大了＝平移选看局部且盖满画布·与前端 setClipBox 同口径）后返回；
    没这一位 / 塌成 0 面积 / 脏值 → None（这段没拖过·照旧铺满画布·零回归）。防御纵深：前端/后端已各清一遍·这里再兜一次·绝不把脏框透进 filtergraph。
    **零回归**：框在画布内（w/h≤1、x/y 贴边不越界）时结果与旧口径逐一相等。纯函数、可离线门禁。"""
    if not (isinstance(seg, (list, tuple)) and len(seg) > 4 and isinstance(seg[4], dict)):
        return None
    b = seg[4]
    try:
        w = min(_BOX_MAX_SCALE, max(0.0, float(b.get("w", 0.0))))
        h = min(_BOX_MAX_SCALE, max(0.0, float(b.get("h", 0.0))))
        x = float(b.get("x", 0.0))
        y = float(b.get("y", 0.0))
    except (TypeError, ValueError):
        return None
    if w <= 0.0 or h <= 0.0:  # 框塌成 0 宽/0 高·看不见→当没拖框（铺满画布）
        return None
    x = _box_pos_norm(x, w)  # 没放大＝留在画布内（零回归）；放大了＝平移选看哪块局部、盖满画布不露黑边
    y = _box_pos_norm(y, h)
    return {"x": round(x, 4), "y": round(y, 4), "w": round(w, 4), "h": round(h, 4)}


def _seg_output_duration(s: float, e: float, effects) -> float:
    """算某一段的**输出时长**（秒）：源内长 (e−s) 先按变速 rate 压/拉、再按来回循环翻倍、最后加定格尾多停。
    与前端 clipOutputDuration、与 build_concat_filter 逐段实际产出的段长同一条公式——三处分毫不差。
    多素材拼接给「无音轨的素材段」合成等长静音时，就靠它算准该补多少秒（音画严丝合缝·不错位）。纯函数、可离线门禁。"""
    rate = _seg_speed_rate(effects)
    boom = _seg_has_boomerang(effects)
    hold = _seg_freeze_hold(effects)
    base = (e - s) / rate
    if boom:
        base *= 2.0
    return base + hold


def _seg_canvas_fit(i: int, vin: str, width: int, height: int, fit: str, out: str,
                    poster_label: str | None = None, box: dict | None = None,
                    pad_color: str = "black") -> str:
    """把某一段画面装进目标画布（多素材拼接时逐段归一到同一画布），私有标签一律带段号 i 隔离、绝不与别段撞名。
    装框口径与 build_canvas_vfilter 同一套（contain 补边 / cover 裁满 / blur 模糊铺底）——差别仅在此处是「逐段」用、
    故私有标签带 i（build_canvas_vfilter 是整片一次·私有标签固定即可）。
    末尾统一补 setsar=1,fps={_MULTI_FPS},format=yuv420p 把帧属性彻底对齐（各素材帧率/像素纵横比/像素格式各异·concat 前不归一就会炸）。
    vin＝该段处理好的视频标签（如 [vseg{i}]）；out＝归一后输出标签（如 [vn{i}]）。纯字符串构造，可离线门禁。
    pad_color＝补边颜色（缺省 black＝黑边·零回归；该段挂了美化衬底时传衬底色——补边与衬底同色系·整段一张演示卡，与预览一致）。
    poster_label＝海报背景段标签（如 [pbg{i}]·仅 contain 装框时才给·由 build_multi_concat_filter 从海报输入 split 出、每段各一份）：
      给定时 contain 分支不再补边条，而是把缩到内容尺寸的画面 overlay 到海报段中心——原本的边条处露出海报（智能海报「烧进成片」）。
      overlay shortest=1＝输出跟**短的那个**（视频段·海报 loop 到整片时长故恒更长）走·段长分毫不被海报拉长（零时长副作用·配合 build_composite_filter 里海报输入 -loop 1 -t 整片时长）。
      缺省 None＝照旧补边（零回归·没配海报的导出一字不差）。cover/blur 天生铺满画布、无黑边，海报无处可露、不接（前端也只在 contain 有留白时才让海报生效）。"""
    w = _even(max(2, int(width)))
    h = _even(max(2, int(height)))
    tail = f",setsar=1,fps={_MULTI_FPS},format=yuv420p{out}"
    if box:
        # 底轨这段被拖成画中画小窗（W6·四周留黑或垫海报）或**被放大到超出画布**（放大看局部细节·用户 2026-07-18）：
        #   画面拉伸填满归一框（scale=bw:bh·不保比例·与叠加层预览 objectFit:fill 逐像素同口径；框比例＝素材比例时正好不变形＝默认不拉伸·用户 2026-07-17）。
        #   ① 框在画布内（bw≤W、bh≤H）→ 缩到框大小后落在 (bx,by)：给了海报段就 overlay 到海报上（框外露海报）、没给就 pad 补黑边（与旧版**逐字节一致**·零回归）。
        #   ② 框比画布大（放大）→ scale 到框大小后 crop 出画布这扇「窗口」：给海报就把窗口 overlay 到海报上（没盖到处露海报）、没给就 pad 回原位补黑边——超出画布的部分被裁掉＝放大只看框内那块局部（与预览舞台 overflow:hidden 裁法一致·所见即所得）。
        #   poster_label 给定＝把框外留白让给智能海报（用户 2026-07-18「拖动主视频、之前生成的智能海报要留在背后当背景」）；None＝照旧补黑边（cover/blur 或没配海报时·零回归）。
        bw = _even(max(2, round(float(box.get("w", 1.0)) * w)))  # 框像素宽（至少 2·偶数·可超画布＝放大）
        bh = _even(max(2, round(float(box.get("h", 1.0)) * h)))  # 框像素高（可超画布）
        if bw <= w and bh <= h:
            # 框不超画布（老情形）：画面缩到 bw×bh 落在 (bx,by)·bx/by 收口在 [0,W−bw]/[0,H−bh]（没海报时与旧版逐字节一致·零回归）
            bx = max(0, min(int(round(float(box.get("x", 0.0)) * w)), w - bw))
            by = max(0, min(int(round(float(box.get("y", 0.0)) * h)), h - bh))
            if poster_label:
                # 海报垫底：缩到框大小的画面 overlay 到海报段的 (bx,by)·框外露海报（shortest=1 跟视频段走·不被海报拉长·私有标签 cfz{i} 带段号防撞名·与下方 contain 海报分支同一套）
                return (f"{vin}scale={bw}:{bh},setsar=1[cfz{i}];"
                        f"{poster_label}[cfz{i}]overlay={bx}:{by}:shortest=1{tail}")
            return f"{vin}scale={bw}:{bh},pad={w}:{h}:{bx}:{by}:color={pad_color}{tail}"
        # 框比画布大（放大看局部）：scale 到框大小→crop 出「画布与框相交」的那扇窗口→贴回它在画布里的位置（超出画布的部分被裁掉）
        bx = int(round(float(box.get("x", 0.0)) * w))  # 框左上角（允许负 / 越界＝把放大的画面往某侧推、露出对侧局部）
        by = int(round(float(box.get("y", 0.0)) * h))
        vx0 = max(0, bx)                               # 画布窗口与框相交区的左上角（画布坐标）
        vy0 = max(0, by)
        vw = _even(max(2, min(w, bx + bw) - vx0))      # 可见宽（偶数·至少 2·＝相交区宽）
        vh = _even(max(2, min(h, by + bh) - vy0))      # 可见高
        cx = max(0, min(vx0 - bx, bw - vw))            # 从放大后的画面里裁的偏移（框内坐标·crop 不越框）
        cy = max(0, min(vy0 - by, bh - vh))
        px = max(0, min(vx0, w - vw))                  # 裁出的窗口贴回画布的位置（pad 不越画布）
        py = max(0, min(vy0, h - vh))
        if poster_label:
            # 海报垫底：裁出的窗口 overlay 到海报段的 (px,py)·窗口没盖到处露海报（放大到盖满画布时海报自然被完全遮住·与预览一致）
            return (f"{vin}scale={bw}:{bh},crop={vw}:{vh}:{cx}:{cy},setsar=1[cfz{i}];"
                    f"{poster_label}[cfz{i}]overlay={px}:{py}:shortest=1{tail}")
        return f"{vin}scale={bw}:{bh},crop={vw}:{vh}:{cx}:{cy},pad={w}:{h}:{px}:{py}:color={pad_color}{tail}"
    if fit == "cover":
        return (f"{vin}scale={w}:{h}:force_original_aspect_ratio=increase:"
                f"force_divisible_by=2,crop={w}:{h}{tail}")
    if fit == "blur":
        # 逐段模糊铺底：私有标签都带段号 i（cbz{i}a/cbz{i}b/cbzbg{i}/cbzfg{i}）·多段并存绝不撞名（build_canvas_vfilter 整片一次故用固定名）
        return (f"{vin}split[cbz{i}a][cbz{i}b];"
                f"[cbz{i}a]scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},gblur=sigma=20[cbzbg{i}];"
                f"[cbz{i}b]scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2[cbzfg{i}];"
                f"[cbzbg{i}][cbzfg{i}]overlay=(W-w)/2:(H-h)/2{tail}")
    if poster_label:
        # contain + 海报垫底：画面缩到内容尺寸→overlay 到海报段中心（原黑边处露海报·私有标签 cfz{i} 带段号防撞名）。
        #   shortest=1＝输出跟短的（视频段）走·海报够长故绝不把段拉长；overlay 后 tail 统一帧属性（与别段一致·concat 才不炸）。
        return (f"{vin}scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
                f"setsar=1[cfz{i}];{poster_label}[cfz{i}]overlay=(W-w)/2:(H-h)/2:shortest=1{tail}")
    return (f"{vin}scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
            f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color={pad_color}{tail}")


def build_multi_concat_filter(
    keeps: list, sources_audio: list, canvas: dict,
    vout_label: str = "[vout]", aout_label: str = "[aout]",
    poster_input: int | None = None,
) -> tuple[str, list[str]]:
    """把「取自多个不同素材」的保留段拼成 ffmpeg filter_complex 串 + -map 参数（**多素材版**·与单素材 build_concat_filter 并行、互不影响）。
    keeps 每项是 (p,s,e) 或 (p,s,e,effects)——p＝取自第 p 个 -i 输入（对应 render_multi_segments 的 srcs[p]）；effects 与单素材同义（变速/定格/来回循环/画面·声音效果）。
    sources_audio＝各素材有无音轨的布尔清单（sources_audio[p]）；canvas={'width','height','fit'} **必填**（多素材尺寸各异·必须逐段归一到同一画布，否则 concat 直接炸）。
    与单素材共用同一份「逐段处理」纯核（_seg_video_parts/_seg_audio_parts·同一逻辑只留一处·绝不各写一套），多素材额外做两件单素材天生不需要的事：
      ① 每段视频在 concat 之前先 _seg_canvas_fit 归一到画布（尺寸/SAR/帧率/像素格式统一）——单素材天生同源尺寸一致、故只在 concat 之后整片装一次框；
      ② 音频：有音轨的素材照 _seg_audio_parts 出声，**无音轨的素材合成等长静音**（anullsrc·长度＝该段输出时长 _seg_output_duration），再逐段 aformat 归一到 44100/立体声/fltp——
         各素材音频布局各异·不归一 concat 会炸；单素材同源故不需要。输出 a=1 当且仅当**至少一个**素材有音轨，全程无声则纯视频输出（a=0·不硬造空音轨）。
    去黑边（crop）多素材 v1 不支持：黑边是逐素材的事（各素材黑边框不同）·一个全局 crop 套不上·宁可不做也绝不糊一刀错的（如需由上层逐素材预处理）。
    canvas 缺失/非法（非字典/无正整数宽高）→ 抛 ValueError：多素材没有画布就没有正确的归一目标·宁可当场失败也绝不产一张歪 filtergraph 假装能拼。"""
    if not isinstance(canvas, dict):
        raise ValueError("多素材拼接必须给定画布（canvas）·否则各素材尺寸不一无从归一")
    try:
        W = _even(int(canvas.get("width", 0)))   # 先按原值取偶（不 max 兜底）·下一行再验 <2，缺省/为 0 才拦得住
        H = _even(int(canvas.get("height", 0)))
    except (TypeError, ValueError):
        raise ValueError("多素材拼接的画布宽高必须是正整数")
    if W < 2 or H < 2:
        raise ValueError("多素材拼接的画布宽高必须是正整数（缺省或为 0 都不行·没有归一目标）")
    raw_fit = canvas.get("fit", "contain")
    fit = raw_fit if raw_fit in ("cover", "blur") else "contain"
    srcs_audio = list(sources_audio or [])
    any_audio = any(bool(x) for x in srcs_audio)
    n = len(keeps)
    parts: list[str] = []
    inputs = ""
    # 智能海报垫底（仅 contain·唯有黑边留白才露得出海报）：把海报输入按 cover 铺满画布→split 成 n 份，逐段各叠一份当底（原黑边处露海报）。
    #   cover/blur 天生铺满画布无黑边、海报无处可露故不接；poster_input 为 None/越界一律不接（照旧 _seg_canvas_fit 补黑边·零回归）。
    #   底轨某段被拖成画中画框（W6）时海报**照旧衬在其后**（用户 2026-07-18「拖动主视频、之前生成的智能海报要留在背后当背景」）：
    #   那段画面 overlay 到自己那份海报上、框外露海报（_seg_canvas_fit 的 box+poster_label 分支），故每份 [pbg{i}] 都被消费掉、split 份数与真用海报的段数恒相等——绝不会对不上炸 filtergraph。
    use_poster = (isinstance(poster_input, int) and poster_input >= 0 and fit == "contain" and n > 0)
    if use_poster:
        parts.append(
            f"[{poster_input}:v]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},"
            f"setsar=1,fps={_MULTI_FPS},format=yuv420p,split={n}"
            + "".join(f"[pbg{i}]" for i in range(n))
        )
    for i, k in enumerate(keeps):
        p, s, e, effects = _keep_parts_multi(k)
        box = _keep_box(k)  # 这段被拖成画中画框（W6）→ 拉进框·四周留黑；没拖过→None·照旧按 fit 铺满/补边（零回归）
        # 视频：逐段处理链（与单素材同一份纯核·多素材不做去黑边故 crop_f=''）→ 再逐段归一到画布（尺寸/SAR/帧率/像素格式统一·有框拉进框、否则有海报则边条处垫海报）
        parts.extend(_seg_video_parts(i, f"[{p}:v]", s, e, effects, "", f"[vseg{i}]"))
        # 逐段美化衬底（用户 2026-07-22「选中某个素材点美化衬底，只有这个素材生效」＋「不要把海报/背景也裱进去」＋2026-07-23「两侧的灰色背景把海报盖住了，应该透过去看到海报」）：
        #   ★必须在**归一画布之前**裱——先缩视频本体，衬边由装框层的背景来填（contain：有海报露海报·没海报露衬底补边色——与预览逐帧一致；
        #   此前在归一后裱会把海报和边条一起缩进衬底里、透明衬边版之前用深色衬边又把海报盖住·两个版本的病根）。cover/blur 无衬边背景·仍垫深色衬边。
        if _seg_has_beautify(effects):
            # 有海报且 contain＝衬边透明（透出海报·与预览一致）；其余＝深色衬边（没海报时预览就是深色衬底·一致）
            beaut_chain = _BEAUTIFY_EXPR_F_ALPHA if (fit == "contain" and use_poster) else _BEAUTIFY_EXPR_F
            parts.append(f"[vseg{i}]{beaut_chain}[vseg{i}b]")
            parts.append(_seg_canvas_fit(i, f"[vseg{i}b]", W, H, fit, f"[vn{i}]",
                                         f"[pbg{i}]" if use_poster else None, box, pad_color=_BEAUTIFY_BG))
        else:
            parts.append(_seg_canvas_fit(i, f"[vseg{i}]", W, H, fit, f"[vn{i}]",
                                         f"[pbg{i}]" if use_poster else None, box))
        inputs += f"[vn{i}]"
        if any_audio:
            has_a = 0 <= p < len(srcs_audio) and bool(srcs_audio[p])
            if has_a:
                parts.extend(_seg_audio_parts(i, f"[{p}:a]", s, e, effects, f"[araw{i}]"))
            else:
                # 这段的素材没有音轨：合成等长静音（长度＝该段输出时长·与视频段严丝合缝），让每段都有音轨 concat 才不炸
                dur = _seg_output_duration(s, e, effects)
                parts.append(f"anullsrc=r={_MULTI_SR}:cl=stereo,atrim=duration={dur:.3f},asetpts=PTS-STARTPTS[araw{i}]")
            # 逐段 aformat 归一（各素材采样率/格式/声道各异·不归一 concat 会炸）
            parts.append(f"[araw{i}]aformat=sample_fmts=fltp:sample_rates={_MULTI_SR}:channel_layouts=stereo[an{i}]")
            inputs += f"[an{i}]"
    # 输出标签默认 [vout]/[aout]（顺序拼接直接出成片·零回归）；画中画叠合版传 [bv]/[ba] 把底面留给 overlay 链再叠（同一份拼接逻辑只留一处）。
    if any_audio:
        parts.append(f"{inputs}concat=n={n}:v=1:a=1{vout_label}{aout_label}")
        maps = ["-map", vout_label, "-map", aout_label]
    else:
        parts.append(f"{inputs}concat=n={n}:v=1:a=0{vout_label}")
        maps = ["-map", vout_label]
    return ";".join(parts), maps


def _overlay_parts(item) -> tuple[int, float, float, float, float, float, float, float, list, float, float]:
    """归一化一个「叠加层（画中画）」条目，恒返回十一元组 (source, s, e, t, x, y, w, h, effects, rotate, opacity)。
    接受 dict（推荐·前端 JSON 直传）或序列 (source,s,e,t,x,y,w,h[,effects[,rotate[,opacity]]])：
      source＝该叠加片段取自第几个素材（对应第 source 个 -i 输入·与多素材 keeps 的 p 同义）；
      s/e＝素材内起止秒；t＝在**成片时间轴**上何时出现（秒·output time，非素材内时间）；
      x/y/w/h＝叠加框在画布上的位置与大小（0..1 归一·左上原点·w/h 是占画布宽/高的比例）；
      rotate＝画中画整体旋转角度（度·正数顺时针·绕框中心；缺省 0＝不转）；opacity＝画中画整体不透明度（0..1·缺省 1＝全不透明·零回归）。
    effects 缺省空列表（叠加层只认 'mute'＝该层原声不混进成片·用户 2026-07-19；其余段效果叠加层暂不接·如实不臆造）。取不出的位置/大小一律当 0、旋转当 0、不透明度当 1（由上层 export_composite 负责夹紧到合法范围·本函数只做形状归一）。
    **opacity 缺省必须是 1.0 不是 0.0**：缺省当 0 会让没设过不透明度的老工程叠加层全变全透明（隐形）＝毁灭性回归——只有显式给了有限数才用它，缺省/None/脏值一律回 1.0。"""
    if isinstance(item, dict):
        def _num(key: str) -> float:
            try:
                return float(item.get(key, 0.0) or 0.0)
            except (TypeError, ValueError):
                return 0.0
        def _opacity() -> float:  # 缺省 1.0（全不透明）·显式 0 仍取 0（全透明）·None/脏值回 1.0
            v = item.get("opacity", 1.0)
            try:
                return float(v) if v is not None else 1.0
            except (TypeError, ValueError):
                return 1.0
        p = int(_num("source"))
        eff = item.get("effects")
        effects = eff if isinstance(eff, list) else []
        return (p, _num("s"), _num("e"), _num("t"),
                _num("x"), _num("y"), _num("w"), _num("h"), effects, _num("rotate"), _opacity())
    seq = list(item)
    effects = seq[8] if len(seq) > 8 and isinstance(seq[8], list) else []
    def _seqf(i: int, dflt: float) -> float:  # 序列兼容路（旧调用/门禁）：取不到/非有限数→缺省（rotate 0·opacity 1）
        if len(seq) <= i:
            return dflt
        try:
            v = float(seq[i])
        except (TypeError, ValueError):
            return dflt
        return v if v == v else dflt  # NaN 自身不相等→退缺省
    return (int(seq[0]), float(seq[1]), float(seq[2]), float(seq[3]),
            float(seq[4]), float(seq[5]), float(seq[6]), float(seq[7]), effects, _seqf(9, 0.0), _seqf(10, 1.0))


_OVERLAY_CROP_MIN = 0.02   # 源图裁剪框最小占原图 2%（与前端 MIN_CROP_SIZE 同口径·再小就裁没了）


def _crop_norm(crop) -> tuple[float, float, float, float] | None:
    """把「源图裁剪框」dict {x,y,w,h} 归一成合法 (cx, cy, cw, ch)——从原素材上裁出哪块矩形喂给叠加框
    （用户 2026-07-18「图片在线实时剪切」·相对**素材本身** 0..1·左上原点·与本文件既有的「去黑边 crop」是两回事：那是自动认黑边、这是用户手动圈选局部）。
    非 dict / 缺任一有限数 → None；满幅 {0,0,1,1}（整幅都要·没真裁）→ None＝不裁（该叠加层输出与旧版逐字节一致·**零回归**）。
    cw/ch 夹 [_OVERLAY_CROP_MIN, 1]（不能裁得比整幅还大·至少留 2%）；cx/cy 夹 [0, 1−cw]／[0, 1−ch]（裁剪框必须整块落在素材内·绝不越出源图边界）。纯函数、可离线门禁。"""
    if not isinstance(crop, dict):
        return None
    def _f(key: str):
        try:
            v = float(crop.get(key))
        except (TypeError, ValueError):
            return None
        return v if v == v else None    # NaN 自身不相等→当缺失
    x, y, w, h = _f("x"), _f("y"), _f("w"), _f("h")
    if x is None or y is None or w is None or h is None:
        return None
    cw = min(1.0, max(_OVERLAY_CROP_MIN, w))
    ch = min(1.0, max(_OVERLAY_CROP_MIN, h))
    cx = min(max(0.0, 1.0 - cw), max(0.0, x))
    cy = min(max(0.0, 1.0 - ch), max(0.0, y))
    if cw >= 1.0 - 1e-6 and ch >= 1.0 - 1e-6 and cx <= 1e-6 and cy <= 1e-6:
        return None                     # 满幅＝没真裁·当作不裁（零回归）
    return (cx, cy, cw, ch)


def _overlay_src_crop(item) -> tuple[float, float, float, float] | None:
    """取某叠加层条目的「源图裁剪框」并归一（见 _crop_norm）。dict 路取 item['crop']（{x,y,w,h}）；
    序列路取 item[11]（同为 dict·罕用·仅为与 _overlay_parts 的序列兼容对称）。缺省/取不到 → None＝不裁。
    **刻意与 _overlay_parts 解耦**（不改它的返回元数）：build_overlay_chain / build_composite_filter 两处解包点与既有门禁逐字节零波及。纯函数。"""
    crop = None
    if isinstance(item, dict):
        crop = item.get("crop")
    else:
        try:
            seq = list(item)
            crop = seq[11] if len(seq) > 11 else None
        except TypeError:
            crop = None
    return _crop_norm(crop)


def _overlay_shape(item) -> str | None:
    """画中画外形（用户 2026-07-20「右侧增加圆角、圆形的按钮」）：'rounded'＝圆角矩形 / 'circle'＝圆形（圆形头像式解说）/ None＝矩形（缺省·零回归）。"""
    if isinstance(item, dict):
        s = item.get("shape")
        return s if s in ("rounded", "circle") else None
    return None


def _overlay_rate(item) -> float:
    """画中画变速倍率（用户 2026-07-23「画中画变速也要真生效」）：dict 路取 item['rate']（前端计划已按倍率把素材区间展宽），
    夹到 [0.25, 4]（与前端 SPEED_PRESETS 同域）；缺省/脏值/序列路（旧调用）一律 1＝原速（零回归）。纯函数。"""
    if not isinstance(item, dict):
        return 1.0
    try:
        r = float(item.get("rate", 1.0))
    except (TypeError, ValueError):
        return 1.0
    if not (r == r) or r <= 0:  # NaN/非正→原速
        return 1.0
    return min(4.0, max(0.25, r))


def _overlay_has_effect(effects: list, name: str) -> bool:
    """叠加层效果链里是否挂了某个效果（字符串项或与前端 ClipEffect 同形的 dict 项都认·与 mute/beautify 判定同一口径）。"""
    return any((x == name) or (isinstance(x, dict) and x.get("type") == name) for x in (effects or []))


def _overlay_border(item) -> str | None:
    """画中画边框（用户 2026-07-20「流动玻璃质感的边框」）：'glass'＝磨砂玻璃质感 / None＝无边框（缺省·零回归）。"""
    if isinstance(item, dict):
        b = item.get("border")
        return b if b == "glass" else None
    return None


# 玻璃亮环「呼吸」脉冲（用户 2026-07-20「玻璃边框导出的视频就没有预览的呼吸效果了·和预览差距较大」）：
#   geq 表达式里的 T＝当前帧在成片时间轴的秒数——亮环亮度随时间按 3.2s 周期正弦呼吸（与预览 se-glass-flow 动画同一周期），
#   导出成片与预览同节奏地一亮一暗；峰值仍近纯白（255）保证浅色内容上一眼可见、谷值 215 环仍在不消失。
_GLASS_PULSE_SIN = "sin(6.2831853*T/3.2)"
_GLASS_CORE_LUM = f"222+13*{_GLASS_PULSE_SIN}"  # YUV 视频亮度范围 16–235，避免高光被截白而失去呼吸。
_GLASS_DARK_SUB = f"32+6*{_GLASS_PULSE_SIN}"    # 内侧深色勾线压暗呼吸（−26↔−38）——明暗相衬·高光棱线立刻「立」起来
_GLASS_SOFT_ADD = f"28+10*{_GLASS_PULSE_SIN}"   # 磨砂带提亮呼吸（+18↔+38·克制不糊）


def _glass_band_exprs(min_dim: str) -> tuple[str, str, str]:
    """玻璃边「刻面三层」的带宽表达式（由外到内·同一逻辑只留一处·圆/圆角/矩形三路共用同一套宽度口径）：
    高光棱线 w1（≈短边 0.6%·对齐预览 2px）→ 深色勾线 w2（≈0.4%·亮暗相衬的刻面深度）→ 磨砂带 w3（≈1.0%·玻璃厚度）。"""
    return (f"max(2,{min_dim}*0.006)", f"max(1.5,{min_dim}*0.004)", f"max(3,{min_dim}*0.010)")


def _glass_facet_lcb(core: str, dark: str, frost: str) -> str:
    """刻面三层的 geq lum/cb/cr 三段（同一逻辑只留一处）：
    高光棱线＝近纯白（cb/cr=128）；深色勾线＝只压亮度保留内容色（暗色内容上自然隐没·绝不出脏线）；
    磨砂带＝微提亮+色度 28% 拉向中性（牛奶玻璃质感·绝非整片泛白的糊）。"""
    return (f"lum='if({core},{_GLASS_CORE_LUM},if({dark},max(lum(X,Y)-({_GLASS_DARK_SUB}),16),"
            f"min(lum(X,Y)+if({frost},{_GLASS_SOFT_ADD},0),255)))':"
            f"cb='if({core},128,if({frost},cb(X,Y)*0.72+35.8,cb(X,Y)))':"
            f"cr='if({core},128,if({frost},cr(X,Y)*0.72+35.8,cr(X,Y)))':")


def _glass_glow_f(shape: str | None) -> str:
    """玻璃边框的**形外柔光晕**（用户 2026-07-20「加上玻璃边框，导出的视频还是没有和视频预览中的效果」——
    预览最抢眼的是外形之外那圈大而柔和的呼吸光晕，导出此前只有贴形亮环、形外光晕完全没有，差距就出在这）。
    做法：先给叠加帧四周垫 ≈7% 透明边容纳光晕（overlay 的居中公式 (框−w)/2 会自动把内容摆回框中心·位置分毫不变），
    再一道 geq 只在当前透明（alpha==0）的像素上、按「到外形边缘的距离」烧柔和光晕——贴形最亮、向外按 1.5 次幂淡出，
    浓度随帧时间 T 按 3.2s 周期呼吸（与预览 se-glass-flow 同节奏）；微偏蓝白（与预览 rgba(150~190,190~220,255) 光晕同色）。
    距离口径：圆＝到圆心距离−半径（半径由垫边后的 W 反推 ≈min/2.28·±2px 误差在柔光里不可见）；圆角＝到圆角轮廓的精确距离（SDF·角区沿圆弧衰减）；矩形＝到矩形边的距离。
    只在 alpha==0 处写光晕——内容与贴形亮环已在更前一道 geq 烧成，绝不被光晕盖掉。
    ★geq 的 cb/cr 色度面只有一半分辨率（420）：条件里直接 alpha(X,Y) 会按**色度面坐标**去采样全分辨率 alpha——
    读到的位置错位（真机坑：内容区被光晕色染出大块灰斑·只剩一角保住原色），必须 alpha(X/SW,Y/SH) 归一到亮度面坐标
    （SW=SH＝当前面÷亮度面之比：亮度/alpha 面=1·420 色度面=0.5（打包 ffmpeg 实测·官方文档写 2 与本机不符）——
    故用 X/SW 归一到亮度面坐标·所有平面共用同一条条件表达式）。"""
    g_side = "2*ceil(min(iw,ih)*0.035)"  # 每侧垫边 ≈7%（偶数·保 420 采样）
    # 选项值带引号保护 min() 的逗号（与 crop/geq 同款写法——不引住，逗号会被滤镜解析器当滤镜分隔符直接拒整张图）
    pad = (f",pad=w='iw+({g_side})*2':h='ih+({g_side})*2':x='({g_side})':y='({g_side})':color=black@0")
    gw = "min(W,H)*0.042"  # 光晕宽度（≈垫边的 65%·收紧不糊——用户「不要看起来模糊不清」）
    inset = "min(W,H)*0.0614"  # 内容矩形在垫边帧里的内缩（≈垫边宽·由垫边后的 W 反推）——只用于定位内容边缘·与光晕宽度两回事
    if shape == "circle":
        dist = "sqrt((X-W/2)*(X-W/2)+(Y-H/2)*(Y-H/2))-min(W,H)/2.28"
    elif shape == "rounded":
        # 圆角：到圆角轮廓的精确距离（圆角矩形 SDF）——角区按到圆弧的距离衰减；绝不按到方角的切比雪夫距离
        # （那会把圆弧与方角之间整块区域当成「贴形」烧满白光＝大白角块·与预览 box-shadow 贴着圆弧走不符）
        r_c = f"0.15*(min(W,H)-2*({inset}))"  # 圆角半径（形遮罩在垫边前算·垫边后像素数不变）
        qx = f"abs(X-W/2)-(W/2-({inset})-({r_c}))"
        qy = f"abs(Y-H/2)-(H/2-({inset})-({r_c}))"
        dist = f"sqrt(pow(max({qx},0),2)+pow(max({qy},0),2))+min(max({qx},{qy}),0)-({r_c})"
    else:
        dist = f"max(max({inset}-X,X-(W-1-({inset}))),max({inset}-Y,Y-(H-1-({inset}))))"
    fall = f"pow(max(0,1-({dist})/({gw})),1.8)"  # 淡出幂次 1.8——贴形浓、收得快（1.5 太拖·显糊）
    pulse = f"0.7+0.2*{_GLASS_PULSE_SIN}"  # 光晕浓度呼吸（0.5↔0.9·幅度收敛≈预览 1.6 倍温和摆幅——原 0.2↔0.9 太猛烈）
    ef = "min(max(min(min(X,Y),min(W-1-X,H-1-Y))/6,0),1)"  # 帧缘 6px 淡出（角区光晕延伸接近垫边帧缘·淡出到 0 绝不留下直角硬切边）
    ga = f"min(({fall})*({pulse})*({ef})*255,255)"
    ac = "gt(alpha(X/SW,Y/SH),0)"  # 「当前像素是否内容」——坐标按 SW/SH 归一（色度面绝不用裸 alpha(X,Y)）
    return (pad + ",geq="
            f"lum='if({ac},lum(X,Y),245)':"
            f"cb='if({ac},cb(X,Y),136)':"
            f"cr='if({ac},cr(X,Y),120)':"
            f"a='if({ac},alpha(X,Y),{ga})'")


def _glass_rect_f() -> str:
    """玻璃边框（矩形框·非圆形/圆角）：贴边亮核环（近纯白）+ 内侧磨砂带（提亮）双层，环厚随框短边比例化。
    ★用户 2026-07-20「导出的视频没有预览的呼吸效果」——drawbox 颜色是静态的做不了呼吸，整体改走 geq（与圆/圆角同一条路）：
    亮度随帧时间 T 按 3.2s 周期正弦呼吸（与预览 se-glass-flow 同节奏）；边缘距离＝到四边的最近距离。
    ★用户 2026-07-20「导出的玻璃边框要比视频预览的边框宽好多」——预览亮环只有 2px（box-shadow 0 0 0 2px）：
    <短边 0.6%（至少 2px·小框下与预览同为 2px）为亮核环、<1.8 倍环宽为磨砂带；alpha 原样保留（旋转透明角不受影响）。
    位置条件统一用 X/SW/Y/SH/W/SW/H/SH 归一到亮度面坐标——geq 的 cb/cr 色度面只有一半分辨率，裸 X/W 在色度面会错位
    （真机坑：白色亮环的色度归中烧进内容区·内容顶左染出灰斑）。
    ★用户 2026-07-20「增加一些质感和高级感·不要看起来模糊不清」——改「刻面三层」：高光棱线（近纯白细环）
    ＋内侧深色勾线（明暗相衬·棱线立体）＋磨砂牛奶带（克制提亮+色度微拉中性·绝非整片泛白的糊）；光晕收紧淡出更快。"""
    w1, w2, w3 = _glass_band_exprs("min(W/SW,H/SH)")
    edge = "min(min(X/SW,W/SW-1-X/SW),min(Y/SH,H/SH-1-Y/SH))"  # 到四边的最近距离（ffmpeg 表达式 min 只收两个参数·嵌套）
    core = f"lt({edge},{w1})"
    dark = f"lt({edge},({w1})+({w2}))"
    frost = f"lt({edge},({w1})+({w2})+({w3}))"
    return (",format=yuva420p,geq=" + _glass_facet_lcb(core, dark, frost) +
            "a='alpha(X,Y)'")


def _shape_mask_f(shape: str | None, border: bool = False) -> str:
    """画中画外形遮罩滤镜串（圆形 / 圆角矩形）：补 alpha 通道后用 geq 把外形之外的 alpha 清 0、外形之内原样保留。
    border=True（玻璃边框）时外形边缘烧一圈玻璃亮环（随时间呼吸·见 _GLASS_PULSE_SIN）。
    ★用户 2026-07-20「玻璃边框导出后就没了」：原「+70 亮度·7px 环」在浅色内容上提亮后饱和进本已亮的像素里、肉眼不可见——
    ★用户 2026-07-20「增加一些质感和高级感·不要看起来模糊不清」：现改「刻面三层」（见 _glass_facet_lcb）——
    高光棱线（贴外缘·近纯白 225↔255 呼吸 + cb/cr=128·浅色内容上也一眼可见）＋内侧深色勾线（压暗 −26↔−38·保留内容色·
    明暗相衬棱线立刻立体）＋磨砂牛奶带（克制提亮 +18↔+38·色度 28% 拉向中性＝玻璃厚度感·绝非整片泛白的糊）。
    ★用户 2026-07-20「导出的玻璃边框要比视频预览的边框宽好多」：预览亮环只有 2px——环宽对齐为短边 0.6%（至少 2px·小框下与预览同为 2px）。
    尺寸用 geq 自带的 W/H 变量（旋转放大外接框、裁切 decrease 装框等任何前序之后仍对得上·所见即所得）。
    圆形＝中心圆、半径 min(W,H)/2；圆角矩形＝四角半径 min(W,H)×0.15 的圆弧。None/未知形状→空串（不加滤镜·零回归）。"""
    if shape == "circle":
        dist2 = "(X-W/2)*(X-W/2)+(Y-H/2)*(Y-H/2)"
        if border:
            # 位置条件按 SW/SH 归一到亮度面坐标（色度面只有一半分辨率·裸 X/W 会错位——真机坑：内容区染灰斑）
            d2n = "(X/SW-W/SW/2)*(X/SW-W/SW/2)+(Y/SH-H/SH/2)*(Y/SH-H/SH/2)"
            rad = "min(W/SW,H/SH)"
            w1, w2, w3 = _glass_band_exprs(rad)
            core = f"gte({d2n},({rad}/2-({w1}))*({rad}/2-({w1})))"
            dark = f"gte({d2n},({rad}/2-({w1})-({w2}))*({rad}/2-({w1})-({w2})))"
            frost = f"gte({d2n},({rad}/2-({w1})-({w2})-({w3}))*({rad}/2-({w1})-({w2})-({w3})))"
            return (",format=yuva420p,geq=" + _glass_facet_lcb(core, dark, frost) +
                    f"a='if(lte({d2n},{rad}*{rad}/4),255,0)'")
        return (",format=yuva420p,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':"
                "a='if(lte((X-W/2)*(X-W/2)+(Y-H/2)*(Y-H/2),min(W,H)*min(W,H)/4),alpha(X,Y),0)'")
    if shape == "rounded":
        r = "min(W,H)*0.15"
        r2 = f"({r})*({r})"
        inner = (
            f"(gte(X,{r})*lte(X,W-({r})))+(gte(Y,{r})*lte(Y,H-({r})))"
            f"+lte((X-{r})*(X-{r})+(Y-{r})*(Y-{r}),{r2})"
            f"+lte((X-(W-({r})))*(X-(W-({r})))+(Y-{r})*(Y-{r}),{r2})"
            f"+lte((X-{r})*(X-{r})+(Y-(H-({r})))*(Y-(H-({r}))),{r2})"
            f"+lte((X-(W-({r})))*(X-(W-({r})))+(Y-(H-({r})))*(Y-(H-({r}))),{r2})"
        )
        if border:
            # 圆角玻璃边（与圆形/矩形同口径·对齐预览 2px 亮环）：亮核环＝形内且不在「内缩 bd 的圆角矩形」里→沿轮廓均匀 bd 宽。
            # ★旧式「r+bd 边带」中列/中行带没带另一轴边界，会把顶/底整条 r+bd（≈15% 短边）高区域全刷亮——
            #   用户 2026-07-20「导出的玻璃边框要比视频预览的边框宽好多」的帮凶之一，内缩判定四轴边界必须带全。
            # 位置条件按 SW/SH 归一到亮度面坐标（色度面只有一半分辨率·裸 X/W 会错位——真机坑：内容区染灰斑）
            Xn, Yn, Wn, Hn = "X/SW", "Y/SH", "W/SW", "H/SH"
            rn = "min(W/SW,H/SH)*0.15"
            r2n = f"({rn})*({rn})"
            innern = (
                f"(gte({Xn},{rn})*lte({Xn},{Wn}-({rn})))+(gte({Yn},{rn})*lte({Yn},{Hn}-({rn})))"
                f"+lte(({Xn}-{rn})*({Xn}-{rn})+({Yn}-{rn})*({Yn}-{rn}),{r2n})"
                f"+lte(({Xn}-({Wn}-({rn})))*({Xn}-({Wn}-({rn})))+({Yn}-{rn})*({Yn}-{rn}),{r2n})"
                f"+lte(({Xn}-{rn})*({Xn}-{rn})+({Yn}-({Hn}-({rn})))*({Yn}-({Hn}-({rn}))),{r2n})"
                f"+lte(({Xn}-({Wn}-({rn})))*({Xn}-({Wn}-({rn})))+({Yn}-({Hn}-({rn})))*({Yn}-({Hn}-({rn}))),{r2n})"
            )
            bd, dl, fw = _glass_band_exprs("min(W/SW,H/SH)")

            def _eroded(d: str) -> str:
                # 内缩 d 的圆角矩形内部判定（角半径随之缩为 r-d·钳 ≥1 防小框负半径）：中列带+中行带+四角弧（>0 即在内）
                rr = f"max(1,({rn})-({d}))"
                x1, x2 = f"({d})+({rr})", f"{Wn}-({d})-({rr})"
                y1, y2 = f"({d})+({rr})", f"{Hn}-({d})-({rr})"
                return (f"(gte({Xn},{x1})*lte({Xn},{x2})*gte({Yn},{d})*lte({Yn},{Hn}-({d})))"
                        f"+(gte({Yn},{y1})*lte({Yn},{y2})*gte({Xn},{d})*lte({Xn},{Wn}-({d})))"
                        f"+lte(({Xn}-{x1})*({Xn}-{x1})+({Yn}-{y1})*({Yn}-{y1}),({rr})*({rr}))"
                        f"+lte(({Xn}-{x2})*({Xn}-{x2})+({Yn}-{y1})*({Yn}-{y1}),({rr})*({rr}))"
                        f"+lte(({Xn}-{x1})*({Xn}-{x1})+({Yn}-{y2})*({Yn}-{y2}),({rr})*({rr}))"
                        f"+lte(({Xn}-{x2})*({Xn}-{x2})+({Yn}-{y2})*({Yn}-{y2}),({rr})*({rr}))")

            # 形外像素被环色写到也无碍：alpha 已清 0（不可见）·随后光晕只在 alpha==0 处重写（见 _glass_glow_f）
            core = f"lt(({_eroded(bd)}),1)"
            dark = f"lt(({_eroded(f'({bd})+({dl})')}),1)"
            frost = f"lt(({_eroded(f'({bd})+({dl})+({fw})')}),1)"
            return (",format=yuva420p,geq=" + _glass_facet_lcb(core, dark, frost) +
                    f"a='if(gt({innern},0),255,0)'")
        return (",format=yuva420p,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':"
                f"a='if(gt({inner},0),alpha(X,Y),0)'")
    return ""


# —— 画中画外形遮罩/玻璃边框「一次性预渲染」提速（用户 2026-07-22「导出会卡会慢」真机实测定位）——
#   实测（30s 画中画导出）：普通 7.6s → +圆形 12.5s → +圆形玻璃边框 51.9s——geq 逐帧逐像素解释执行就是导出慢的真凶（GPU 编码实测并不比 CPU 快，换 GPU 无用）。
#   而遮罩/边框只跟「框尺寸+外形」有关、与画面内容无关 → 整条导出只需渲染一次：
#     · 外形遮罩＝静态二值图（不随时间变）→ 预渲染一张 PNG（与原 geq 同一公式·逐字节同效），主链 alphamerge 贴 alpha（C 实现·极快）；
#     · 玻璃边框＝3.2s 呼吸循环（sin 周期）→ 预渲染一条 3.2s 透明循环片（qtrle 无损 RGBA），主链 overlay 叠上（C 实现·极快）。
#       刻面三层里「深色勾线/磨砂带」原是对内容像素做加减，改半透明盖层近似（带只有 2~4px·运动中不可辨·像素级 diff 验证）；高光棱线与光晕是绝对值·逐字节同效。
#   只覆盖「尺寸无需探测即可精确预知」的叠加层：没旋转、没显式裁剪（fill 框＝(bw,bh)·圆形自动方形裁＝(min,min)）；
#   旋转/显式裁剪照旧走原 geq 链（正确性优先）。预渲染任一失败→对应层回退原 geq 链（绝不因提速把导出搞挂）。


def _overlay_content_dims(item, bw: int, bh: int) -> tuple[int, int] | None:
    """叠加层内容流在「装框后」的精确尺寸（预渲染遮罩/玻璃层必须与之逐像素一致）：
    没旋转、没显式裁剪才预知得准——没裁 fill 装框＝(bw,bh)；圆形自动方形裁＝方形 (min(bw,bh),min(bw,bh))（decrease 等比装框·bw/bh 已取偶）。
    其余（旋转 / 显式裁剪·尺寸取决于素材运行时比例）→ None（该层回退原 geq 链）。"""
    _, _, _, _, _, _, _, _, _, rot, _op = _overlay_parts(item)
    if abs(rot) > 1e-6:
        return None
    if _overlay_src_crop(item) is not None:
        return None
    if _overlay_shape(item) == "circle":
        s = _even(min(bw, bh))
        return (s, s)
    return (bw, bh)


def _glass_layer_dims(cw: int, ch: int) -> tuple[int, int]:
    """玻璃层画布尺寸＝内容尺寸 + 四周垫边（与原 _glass_glow_f 的 pad 同公式·光晕就烧在垫边区）。"""
    gs = 2 * math.ceil(min(cw, ch) * 0.035)
    return cw + 2 * gs, ch + 2 * gs


def _shape_mask_geq(shape: str | None) -> str:
    """预渲染外形遮罩 PNG 的 geq（与原 _shape_mask_f 非边框分支**同一公式**·白＝形内不透明、黑＝形外·逐字节同效）。
    单帧渲染、只算亮度面（主链 alphamerge 取亮度当 alpha）。未知形状→空串。"""
    if shape == "circle":
        return ("geq=lum='if(lte((X-W/2)*(X-W/2)+(Y-H/2)*(Y-H/2),min(W,H)*min(W,H)/4),255,0)'")
    if shape == "rounded":
        r = "min(W,H)*0.15"
        r2 = f"({r})*({r})"
        inner = (
            f"(gte(X,{r})*lte(X,W-({r})))+(gte(Y,{r})*lte(Y,H-({r})))"
            f"+lte((X-{r})*(X-{r})+(Y-{r})*(Y-{r}),{r2})"
            f"+lte((X-(W-({r})))*(X-(W-({r})))+(Y-{r})*(Y-{r}),{r2})"
            f"+lte((X-{r})*(X-{r})+(Y-(H-({r})))*(Y-(H-({r}))),{r2})"
            f"+lte((X-(W-({r})))*(X-(W-({r})))+(Y-(H-({r})))*(Y-(H-({r}))),{r2})"
        )
        return f"geq=lum='if(gt({inner},0),255,0)'"
    return ""


def _glass_layer_vf(shape: str | None, cw: int, ch: int) -> str:
    """预渲染玻璃边框循环片的整条 -vf（在「内容尺寸 (cw,ch)+垫边」的透明画布上直接烧出玻璃层）：
    高光棱线＝原 _GLASS_CORE_LUM 绝对值呼吸白（逐字节同效）；深色勾线/磨砂带＝半透明黑/白盖层（近似原「对内容加减」·见段首注释）；
    形外光晕＝与原 _glass_glow_f 同一淡出/呼吸/帧缘衰减公式（且距离按**精确内容尺寸**算·比原反推口径更准）。
    条件坐标全部 X/SW、Y/SH 归一（色度面只有一半分辨率·与原实现同一条铁律）。T＝帧秒·3.2s 整周期无缝循环。"""
    gs = 2 * math.ceil(min(cw, ch) * 0.035)
    pw, ph = cw + 2 * gs, ch + 2 * gs
    cx, cy = pw / 2.0, ph / 2.0
    Xn, Yn = "X/SW", "Y/SH"
    w1, w2, w3 = _glass_band_exprs(str(min(cw, ch)))
    if shape == "circle":
        R = min(cw, ch) / 2.0
        d = f"(sqrt(pow({Xn}-{cx:.4f},2)+pow({Yn}-{cy:.4f},2))-{R:.4f})"
    elif shape == "rounded":
        r = 0.15 * min(cw, ch)
        qx = f"(abs({Xn}-{cx:.4f})-{cw / 2.0 - r:.4f})"
        qy = f"(abs({Yn}-{cy:.4f})-{ch / 2.0 - r:.4f})"
        d = f"(sqrt(pow(max({qx},0),2)+pow(max({qy},0),2))+min(max({qx},{qy}),0)-{r:.4f})"
    else:
        # 矩形带符号距离：形内＝负的到最近边距离；形外＝正的出界量
        din = f"min(min({Xn}-{gs},{gs + cw - 1}-{Xn}),min({Yn}-{gs},{gs + ch - 1}-{Yn}))"
        dout = f"max(max({gs}-{Xn},{Xn}-({gs + cw - 1})),max({gs}-{Yn},{Yn}-({gs + ch - 1})))"
        d = f"if(gt({dout},0),{dout},-({din}))"
    core = f"between({d},-({w1}),0)"
    dark = f"between({d},-(({w1})+({w2})),-({w1}))"
    frost = f"between({d},-(({w1})+({w2})+({w3})),-(({w1})+({w2})))"
    glowc = f"gt({d},0)"
    gw = f"{min(pw, ph) * 0.042:.4f}"
    fall = f"pow(max(0,1-({d})/({gw})),1.8)"
    pulse = f"0.7+0.2*{_GLASS_PULSE_SIN}"
    ef = f"min(max(min(min({Xn},{Yn}),min({pw - 1}-{Xn},{ph - 1}-{Yn}))/6,0),1)"
    ga = f"min(({fall})*({pulse})*({ef})*255,255)"
    a_dark = f"(0.25+0.05*{_GLASS_PULSE_SIN})*255"   # ≈原「亮度 −(32+6sin)」（对中等亮度内容等效·呼吸同步）
    a_frost = f"(0.20+0.06*{_GLASS_PULSE_SIN})*255"  # ≈原「亮度 +(28+10sin)·色度 28% 拉中性」（半透明奶白盖层）
    return (f"format=yuva420p,geq="
            f"lum='if({core},{_GLASS_CORE_LUM},if({dark},0,if({frost},255,if({glowc},245,0))))':"
            f"cb='if({glowc},136,128)':"
            f"cr='if({glowc},120,128)':"
            f"a='if({core},255,if({dark},{a_dark},if({frost},{a_frost},if({glowc},{ga},0))))'")


def _render_shape_mask_png(ff: str, shape: str, w: int, h: int, out: str) -> bool:
    """一次性渲染外形遮罩 PNG（白＝形内、黑＝形外·单帧）。失败→False（调用方回退原 geq 链·绝不因提速搞挂导出）。
    ★必须先 format=gray 再走 geq：yuv420p 受限色域会把 geq 写出的 255/0 压成 178/79（实测·遮罩变半透明→内容发暗），gray 全幅面数值才逐字节精确。"""
    geq = _shape_mask_geq(shape)
    if not geq:
        return False
    cmd = [ff, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi",
           "-i", f"color=c=black:size={w}x{h}:duration=0.1:rate=1",
           "-vf", f"format=gray,{geq}", "-frames:v", "1", out]
    try:
        procutil.run(cmd, capture_output=True, timeout=120)
    except Exception:  # noqa: BLE001
        return False
    return os.path.isfile(out) and os.path.getsize(out) > 0


def _render_glass_layer_mov(ff: str, shape: str | None, cw: int, ch: int, out: str) -> bool:
    """一次性渲染玻璃边框 3.2s 呼吸循环片（qtrle 无损 RGBA·96 帧整周期无缝循环）。失败→False（调用方回退原 geq 链）。"""
    pw, ph = _glass_layer_dims(cw, ch)
    vf = _glass_layer_vf(shape, cw, ch)
    cmd = [ff, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi",
           "-i", f"color=c=black@0.0:size={pw}x{ph}:duration=3.2:rate=30",
           "-vf", vf + ",format=rgba",
           "-c:v", "qtrle", out]
    try:
        procutil.run(cmd, capture_output=True, timeout=600)
    except Exception:  # noqa: BLE001
        return False
    return os.path.isfile(out) and os.path.getsize(out) > 0


def _prepare_overlay_pre_assets(ff: str, ov_norm: list, canvas: dict, n_srcs: int):
    """为画中画外形遮罩/玻璃边框做一次性预渲染（整条导出只渲一遍·替代每帧 geq 逐像素计算）。
    返回 (pre, extra_inputs, tmpdir)：pre＝{by_overlay:{j:{mask_in,glass_in}}, inputs:{输入序号:{kind,path}}}；
    extra_inputs＝追加在素材之后的额外 -i 输入（遮罩 -loop 1 静态图·玻璃层 -stream_loop -1 循环片）；
    没有可预渲染的层→pre=None（全部走原 geq 链·零回归）；任一资产渲染失败只丢那一项（该层回退旧链）。tmpdir 由调用方用完即清。"""
    try:
        W = _even(int(canvas["width"]))
        H = _even(int(canvas["height"]))
    except (TypeError, ValueError, KeyError):
        return None, [], None
    # ① 收集每个叠加层需要的资产规格（同尺寸同外形同边框的层共享一份·摄像头切成 6 段也只渲 1 份）
    specs: dict = {}
    per_j: dict = {}
    for j, item in enumerate(ov_norm):
        shp = _overlay_shape(item)
        brd = _overlay_border(item)
        if not shp and not brd:
            continue
        try:
            _p, _s, _e, _t0, x, y, w, h, _eff, _rot, _op = _overlay_parts(item)
        except (TypeError, ValueError, IndexError):
            continue
        bw = _even(max(2, min(int(_BOX_MAX_SCALE * W), round(w * W))))
        bh = _even(max(2, min(int(_BOX_MAX_SCALE * H), round(h * H))))
        dims = _overlay_content_dims(item, bw, bh)
        if dims is None:
            continue  # 旋转/显式裁剪：尺寸预知不准→回退原 geq 链（正确性优先）
        key = (dims[0], dims[1], shp or "", "glass" if brd else "")
        specs.setdefault(key, {"cw": dims[0], "ch": dims[1], "shape": shp, "border": brd})
        per_j[j] = key
    if not specs:
        return None, [], None
    tmpdir = tempfile.mkdtemp(prefix="owl-ovpre-")
    inputs: dict = {}
    extra_inputs: list = []
    rendered: dict = {}
    for key, spec in specs.items():
        entry: dict = {}
        if spec["shape"]:
            mp = os.path.join(tmpdir, f"mask-{len(extra_inputs)}.png")
            if _render_shape_mask_png(ff, spec["shape"], spec["cw"], spec["ch"], mp):
                entry["mask_in"] = n_srcs + len(extra_inputs)
                inputs[entry["mask_in"]] = {"kind": "mask", "path": mp}
                extra_inputs.append((["-loop", "1"], mp))
        if spec["border"]:
            gp = os.path.join(tmpdir, f"glass-{len(extra_inputs)}.mov")
            if _render_glass_layer_mov(ff, spec["shape"], spec["cw"], spec["ch"], gp):
                entry["glass_in"] = n_srcs + len(extra_inputs)
                inputs[entry["glass_in"]] = {"kind": "glass", "path": gp}
                extra_inputs.append((["-stream_loop", "-1"], gp))
        if entry:
            rendered[key] = entry
    if not rendered:
        return None, [], tmpdir  # 全渲染失败→整体回退原 geq 链（tmpdir 仍要清）
    by_overlay = {j: rendered[key] for j, key in per_j.items() if key in rendered}
    return {"by_overlay": by_overlay, "inputs": inputs}, extra_inputs, tmpdir



def build_overlay_chain(base_v_label: str, overlays: list, width: int, height: int, pre: dict | None = None) -> str:
    """把若干「叠加层（画中画）」逐个叠到底面视频上，构造出 ffmpeg filter_complex 的**视频叠合串**（纯字符串·可离线门禁）。
    base_v_label＝已归一到画布的底面视频标签（如 '[bv]'·由多素材/单素材拼接产出）；overlays＝叠加层条目清单（见 _overlay_parts）；
    width/height＝画布像素尺寸（叠加框的 x/y/w/h 归一比例乘它得到像素位置/大小）。产出恒以 [vout] 结尾（供上层 -map [vout]）。
    pre＝预渲染资产（可选·见 _prepare_overlay_pre_assets）：覆盖到的叠加层走「alphamerge 贴遮罩 + overlay 叠玻璃层」快链（替代每帧 geq）；
      缺省 None／某层不在 pre 里 → 照旧走原 geq 链（零回归·旋转/显式裁剪层永远走这条）。
    每个叠加层：从第 source 个输入切出 [s,e]→归零→**整体平移到成片时间轴 t 处**（setpts=PTS-STARTPTS+t/TB）→装进叠加框（没裁 fill 拉伸铺满 / 裁过 decrease 等比·见下）
      →**（可选）按 opacity 整幅淡（colorchannelmixer=aa）、按 rotate 度绕中心旋转（rotate=…:c=none·角落透明·输出框 rotw/roth 自动放大容纳整幅）**→setsar=1，
      再 overlay 到当前底面上（没裁 fill 铺满整只框 / 裁过在框内居中留白露底面），只在 [t, t+(e−s)] 窗口内显示（enable=between(t,…)）、叠加流放完后底面继续走（eof_action=pass·绝不把底面截短）。
    装框口径（与叠加层预览逐像素同口径·所见即所得·用户 2026-07-18「画面要等比例拉伸填满框、别一直保持原尺寸比例」）：
      · **没裁的画中画（绝大多数）→ scale=框宽:框高 直接拉伸填满整只框**（object-fit:fill）——框比例＝素材比例时正好不变形（＝默认不拉伸·pipDefaultBox 缺省框就按素材比例定形·用户 2026-07-17），只有用户把框拖成别的比例才按其意愿拉伸铺满、绝不再留黑边；
      · **裁过的画中画 → 先裁出选区、再 force_original_aspect_ratio=decrease 把选区等比装进框**（与裁剪层预览 cropWrap 居中 letterbox 逐像素一致·维持在线裁剪所见即所得）。
      框大小至少 2px（H.264 偶数约束·_even 兜底）；bw/bh 已取偶，fill 路径 scale=偶:偶 输出即偶、无需 force_divisible_by。
    源图裁剪（可选·用户 2026-07-18「图片在线实时剪切」·见 _overlay_src_crop）：叠加层条目带 crop {x,y,w,h}（相对**素材本身** 0..1）时，在装框之前先 crop=iw*cw:ih*ch:iw*cx:ih*cy 从原素材裁出这块矩形、再等比装进叠加框（与预览的裁剪框所见即所得）；没裁 / 满幅 → 不加此滤镜·串与旧版逐字节一致（零回归）。
    旋转/不透明度（画中画整体变换·与预览 CSS transform:rotate + opacity 同口径·所见即所得）：opacity<1 或 rotate≠0 时先补 format=yuva420p 拿到 alpha 通道再淡/转（旋转绕框中心·居中偏移用 overlay 的实际 w/h 自动兜住放大后的外接框）；
      **opacity=1 且 rotate=0（绝大多数叠加层）时一个多余滤镜都不加·scale 串与旧版逐字节一致（零回归）**。opacity 夹到 [0,1]（本函数内再兜一道·纵深防御）。
    诚实边界 v1：叠加层不接段效果（变速/定格/来回循环）、声音在 export_composite 层单独处理（本函数只管画面叠合）；旋转/不透明度只作用于叠加层（画中画），底轨主视频不在此列（与预览一致·底轨不转不淡）；叠加框允许探出画布边缘（ffmpeg 自动裁掉出界部分）。
    overlays 为空 → 底面原样改名到 [vout]（{base}null[vout]·让上层 -map [vout] 一律成立·零特判）。"""
    W = _even(max(2, int(width)))
    H = _even(max(2, int(height)))
    ovs = list(overlays or [])
    if not ovs:
        return f"{base_v_label}null[vout]"
    # —— 预渲染资产（可选）：先铺资产输入流（遮罩 gray / 玻璃层 yuva420p·多层共享一份时 split 成多路）——
    pre_by = (pre or {}).get("by_overlay") or {}
    pre_ins = (pre or {}).get("inputs") or {}
    use_count: dict = {}
    for _j, _info in pre_by.items():
        for _k in ("mask_in", "glass_in"):
            _ii = _info.get(_k)
            if _ii is not None:
                use_count[_ii] = use_count.get(_ii, 0) + 1
    parts: list[str] = []
    ref_of: dict = {}
    for _ii in sorted(pre_ins):
        _meta = pre_ins[_ii]
        _cnt = max(1, use_count.get(_ii, 1))
        _fmt = "format=gray,setsar=1" if _meta["kind"] == "mask" else "format=yuva420p,setsar=1"
        _lbls = [f"[pa{_ii}_{k}]" for k in range(_cnt)]
        if _cnt == 1:
            parts.append(f"[{_ii}:v]{_fmt}{_lbls[0]}")
        else:
            parts.append(f"[{_ii}:v]{_fmt},split={_cnt}" + "".join(_lbls))
        ref_of[_ii] = _lbls
    used: dict = {}
    cur = base_v_label
    n = len(ovs)
    for j, item in enumerate(ovs):
        p, s, e, t0, x, y, w, h, _effects, rot, op = _overlay_parts(item)
        # 叠加框可放大到超出画布看局部细节（用户 2026-07-18·w/h 可 >1）·超出画布的部分 ffmpeg overlay 自动裁掉；
        #   放大上限收在 _BOX_MAX_SCALE（画布 8 倍·纵深防御：脏值 / 越界请求不至于让 scale 巨到吃爆内存）——正常框（w/h≤8）此夹恒无副作用、scale 串与旧版逐字节一致（零回归）。
        bw = _even(max(2, min(int(_BOX_MAX_SCALE * W), round(w * W))))  # 叠加框像素宽（至少 2·偶数·可超画布＝放大）
        bh = _even(max(2, min(int(_BOX_MAX_SCALE * H), round(h * H))))  # 叠加框像素高（可超画布）
        bx = int(round(x * W))                    # 叠加框左上角 X（允许出界·ffmpeg 自动裁掉出界部分）
        by = int(round(y * H))                    # 叠加框左上角 Y
        # 变速（用户 2026-07-23「画中画变速也要真生效」）：素材区间按倍率缩放（前端计划已把 s/e 按倍率展宽·rate>1 快进少占时间、<1 慢放多占）。
        #   锐化/淡入淡出（同日「画中画效果也要所见即所得」）：与底轨逐段同一套 _SHARPEN_VF/_fade_duration_for 口径。没挂＝空串（零回归）。
        rate = _overlay_rate(item)
        outdur = max(0.0, (e - s) / rate)             # 变速后这段在成片里的实际时长（enable 窗口/淡出定位都按它）
        dur = outdur
        t1 = t0 + outdur
        setpts_f = (f"setpts=(PTS-STARTPTS)/{rate:.6f}+{t0:.3f}/TB" if abs(rate - 1.0) > 1e-6
                    else f"setpts=PTS-STARTPTS+{t0:.3f}/TB")
        sharpen_f = "," + _SHARPEN_VF if _overlay_has_effect(_effects, "sharpen") else ""
        fade_f = ""
        if _overlay_has_effect(_effects, "fade"):
            fd = _fade_duration_for(outdur)
            fade_f = f",fade=t=in:st=0:d={fd:.3f},fade=t=out:st={max(0.0, outdur - fd):.3f}:d={fd:.3f}"
        # 画中画整体变换（可选·与预览 CSS transform:rotate + opacity 同口径）：opacity<1 或 rotate≠0 时先补 alpha 通道再淡/转；都是缺省值＝一个滤镜都不加（零回归）
        op_c = min(1.0, max(0.0, op))             # 不透明度夹 [0,1]（纵深防御·上层已夹一道）
        has_op = op_c < 1.0 - 1e-6
        has_rot = abs(rot) > 1e-6
        xf = ""
        if has_op or has_rot:
            xf += ",format=yuva420p"              # 先拿到 alpha 通道（淡出、旋转角落透明都要）
        if has_op:
            xf += f",colorchannelmixer=aa={op_c:.4f}"       # 整幅乘 alpha＝整体不透明度
        if has_rot:
            rad = math.radians(rot)               # 度→弧度（正数顺时针·绕框中心）
            xf += f",rotate={rad:.6f}:ow=rotw({rad:.6f}):oh=roth({rad:.6f}):c=none"  # 输出框自动放大容纳整幅·角落填透明
        # 源图裁剪（可选·用户 2026-07-18「图片在线实时剪切」·与预览的裁剪框所见即所得）：先从原素材裁出用户圈选的矩形、再等比装进叠加框
        #   crop=iw*cw:ih*ch:iw*cx:ih*cy 用 ffmpeg 的 iw/ih（输入宽高变量）算像素·无需预先知道素材原始尺寸；cx/cy 已夹在 [0,1−cw]/[0,1−ch] 内故裁剪区永在源图边界内（绝不 out-of-bounds）。
        #   没裁 / 满幅（crop_src is None）→ crop_f='' → 整串与旧版逐字节一致（零回归）。
        # ★圆形兜底（用户 2026-07-20「圆形被拉伸变形·横向变窄竖向变长」）：外形＝圆形但**没显式裁剪**时，按素材运行时真实宽高 min(iw,ih) 自动居中方形裁、
        #   再走 decrease 等比装框——方形内容配方形框·圆形绝不拉伸（与前端 circleAutoCrop 同一口径·所见即所得）；老工程（点圆形还没自动裁的版本存的）也一并救回。
        #   表达式带引号保护 min() 的逗号（与 geq 同款写法）；非圆形/已显式裁 → 不加此滤镜（零回归）。
        shp = _overlay_shape(item)
        brd = _overlay_border(item)
        crop_src = _overlay_src_crop(item)
        crop_f = ""
        auto_sq = False
        if crop_src is not None:
            cx0, cy0, cw0, ch0 = crop_src
            crop_f = f"crop=iw*{cw0:.6f}:ih*{ch0:.6f}:iw*{cx0:.6f}:ih*{cy0:.6f},"
        elif shp == "circle":
            auto_sq = True
            crop_f = "crop=w='min(iw,ih)':h='min(iw,ih)':x='(iw-min(iw,ih))/2':y='(ih-min(iw,ih))/2',"
        # 装进叠加框（与预览逐像素同口径·所见即所得·用户 2026-07-18「画面要等比例拉伸填满框、别一直保持原尺寸比例」）：
        #   · 没裁（crop_src is None 且非圆形兜底）→ scale=框宽:框高 直接拉伸填满整只框（object-fit:fill·框比例＝素材比例时正好不变形＝默认不拉伸，用户把框拖成别的比例才按其意愿铺满、不再留黑边）；
        #     bw/bh 已 _even 取偶，scale=偶:偶 输出即偶、无需 force_divisible_by。
        #   · 裁过（显式 crop 或圆形自动方形裁）→ 已在上面 crop 出选区，这里 force_original_aspect_ratio=decrease 把选区等比装进框（与裁剪层预览 cropWrap 居中 letterbox 逐像素一致·维持在线裁剪所见即所得）。
        scale_f = (f"scale={bw}:{bh}:force_original_aspect_ratio=decrease:force_divisible_by=2"
                   if (crop_src is not None or auto_sq) else f"scale={bw}:{bh}")
        # 画中画级美化衬底（可选·用户 2026-07-22「选中画中画点美化衬底要生效」）：把这个小窗自己裱进柔和深色衬底
        #   （内容缩进、框内垫衬底·与底轨逐段/整片同一口径 _BEAUTIFY_BG）——尺寸预知得准的层用字面量链（与预渲染遮罩尺寸严丝合缝），
        #   显式裁剪层用 0.88 比例表达式（±2px 取整误差·这层本来就走原 geq 链不吃预渲染尺寸）。没挂＝空串（零回归）。
        has_beautify = _overlay_has_effect(_effects, "beautify")
        beaut_f = ""
        if has_beautify:
            dims = _overlay_content_dims(item, bw, bh)
            beaut_f = "," + (_beautify_chain(dims[0], dims[1]) if dims else _BEAUTIFY_EXPR_F)
        # —— 预渲染快链（可选·没旋转/没显式裁剪的层）：外形遮罩→alphamerge 贴预渲染静态遮罩（与原 geq 同一公式·逐字节同效）；
        #   玻璃边框→预渲染 3.2s 呼吸层叠在内容上（棱线/光晕同效·刻面两带半透明近似）——替代每帧三道 geq 逐像素解释执行（导出慢的真凶）。
        #   不透明度在贴遮罩**之后**乘 aa＝原「先 aa、geq 保形内 alpha」同效（covered 层无旋转·xf 只剩不透明度项）。
        info = pre_by.get(j) or {}
        mask_in = info.get("mask_in")
        glass_in = info.get("glass_in")
        if pre and (mask_in is not None or glass_in is not None):
            if mask_in is not None:
                mlbl = ref_of[mask_in][used.get(mask_in, 0)]
                used[mask_in] = used.get(mask_in, 0) + 1
                parts.append(
                    f"[{p}:v]trim=start={s:.3f}:end={e:.3f},{setpts_f},"
                    f"{crop_f}{scale_f}{sharpen_f}{fade_f}{beaut_f}[ovc{j}]"
                )
                parts.append(f"[ovc{j}]{mlbl}alphamerge{xf},setsar=1[ov{j}]")
            else:
                parts.append(
                    f"[{p}:v]trim=start={s:.3f}:end={e:.3f},{setpts_f},"
                    f"{crop_f}{scale_f}{sharpen_f}{fade_f}{beaut_f}{xf},setsar=1[ov{j}]"
                )
            nxt = "[vout]" if (j == n - 1 and glass_in is None) else f"[vo{j}]"
            parts.append(
                f"{cur}[ov{j}]overlay=x='{bx}+({bw}-w)/2':y='{by}+({bh}-h)/2':"
                f"enable='between(t,{t0:.3f},{t1:.3f})':eof_action=pass{nxt}"
            )
            cur = nxt
            if glass_in is not None:
                glbl = ref_of[glass_in][used.get(glass_in, 0)]
                used[glass_in] = used.get(glass_in, 0) + 1
                nxt2 = "[vout]" if j == n - 1 else f"[vog{j}]"
                parts.append(
                    f"{cur}{glbl}overlay=x='{bx}+({bw}-w)/2':y='{by}+({bh}-h)/2':"
                    f"enable='between(t,{t0:.3f},{t1:.3f})':eof_action=pass{nxt2}"
                )
                cur = nxt2
            continue
        # 画中画外形（可选·用户 2026-07-20「圆角、圆形」）：旋转/透明度之后、叠到底面之前，用 geq 把外形之外的 alpha 清 0——
        #   圆形头像/圆角小窗所见即所得（预览 CSS border-radius 同口径）；缺省矩形＝一个多余滤镜都不加（零回归）。
        # 画中画边框（可选·用户 2026-07-20「流动玻璃质感」）：矩形框→geq 贴边双层玻璃环（随框短边比例化）；圆/圆角→并入外形 geq 的双层玻璃亮环；
        #   两路亮度都随帧时间 T 按 3.2s 周期呼吸（与预览 se-glass-flow 同节奏·用户「导出的视频没有预览的呼吸效果」已对齐）；
        #   且都在之后再垫透明边烧一圈**形外柔光晕**（同节奏呼吸·与预览 box-shadow 光晕同效·用户「导出还是没有预览的效果」）。
        border_f = _glass_rect_f() if (brd and not shp) else ""
        shp_f = _shape_mask_f(shp, border=bool(brd))
        glow_f = _glass_glow_f(shp) if brd else ""
        # 叠加片段：从第 p 个素材切出 [s,e]→归零→平移到成片时间轴 t0 处→**（可选）源图裁剪**→**装进叠加框（没裁 fill 铺满 / 裁过 decrease 等比）**→(可选)小窗级美化衬底→(可选)淡/转→(可选)玻璃描边→(可选)外形遮罩(含玻璃亮环)→(可选)玻璃形外光晕→统一 SAR
        parts.append(
            f"[{p}:v]trim=start={s:.3f}:end={e:.3f},{setpts_f},"
            f"{crop_f}{scale_f}{sharpen_f}{fade_f}{beaut_f}{xf}{border_f}{shp_f}{glow_f},setsar=1[ov{j}]"
        )
        nxt = "[vout]" if j == n - 1 else f"[vo{j}]"
        # 叠到当前底面上（overlay 的 w/h＝叠加流实际宽高，(框−w)/2 即框内水平/垂直居中偏移）：
        #   · 没裁·没转：素材已 fill 到框大小（w=框宽、h=框高）→(框−w)/2=0→正好落在框左上角铺满整只框（与预览 object-fit:fill 一致）；
        #   · 裁过：选区 decrease 装框后 ≤框→在框内居中·留白处露底面（与裁剪层预览一致）；旋转时 w/h＝旋转后外接框（>框）→(框−w)/2<0→把整幅旋转帧摆回框中心（角落探出·与预览 CSS rotate 绕中心一致）；
        #     玻璃光晕垫边同理（w/h＝垫边后的帧·>框）→内容自动摆回框中心、光晕溢出到框外底面上（与预览 box-shadow 光晕溢出元素外一致）。
        #   仅 [t0,t1] 窗口内显示（enable）·叠加流放完后底面继续（eof_action=pass·不截短底面）。
        parts.append(
            f"{cur}[ov{j}]overlay=x='{bx}+({bw}-w)/2':y='{by}+({bh}-h)/2':"
            f"enable='between(t,{t0:.3f},{t1:.3f})':eof_action=pass{nxt}"
        )
        cur = nxt
    return ";".join(parts)


def build_composite_filter(
    base_keeps: list, overlays: list, sources_audio: list, canvas: dict, audios: list | None = None,
    poster_input: int | None = None, pre: dict | None = None
) -> tuple[str, list[str], bool]:
    """把「底轨顺序拼接」+「叠加层（画中画）叠合」组装成一整张 ffmpeg filtergraph（纯字符串·可离线门禁）。
    视频：底轨 base_keeps（多素材口径 (p,s,e[,effects])）先归一到画布拼成底面 [bv]（复用 build_multi_concat_filter·同一份拼接逻辑只留一处·
      只把输出标签改成 [bv] 把底面留给 overlay 链），叠加层 overlays 再逐个叠到 [bv] 上（build_overlay_chain·按成片时间轴定时显示）产出 [vout]。
    声音：底轨声音打底 + **每个带声的叠加层各自延迟到它在成片出现的时刻（adelay）后混入（amix）**——叠加层自己的原声也听得见
      （画中画里配了人声/讲解的素材，其声音不会被悄悄丢掉）。底轨本身没声、但叠加层有声时，先垫一条与底轨等长的静音床（anullsrc）再把叠加层声音混上去
      （成片音轨铺满全片·绝不半截没声）。混音 normalize=0＝底轨声音保持原响度不被稀释、叠加层叠加其上（诚实边界：叠加层都很响时理论上可能削顶·极少见·v1 不额外压限）。
    audios＝**纯音频轨**（配音/配乐等·无画面·只贡献声音）：每项 {source,s,e,t}——source 索引进 srcs、s/e＝音频素材内秒、t＝在成片时间轴出现的秒；
      与叠加层原声同一套 adelay(延迟到 t)+amix 混入（配音落到它对应字幕出现的时刻·声画对齐）。字幕生成的配音就是走这条铺到成片音轨上、导出真听得见。
    音频掩码 base_mask 只放行底轨真正引用到的素材（没被底轨用到的素材，其声音不作底轨声）；叠加层的声音只取「叠加层自己引用的、且真有音轨的」素材。
    音频有无 has_audio：底轨有声 或 任一叠加层有声 或 任一纯音频轨有声 → 成片带音轨；全程无声则纯视频（a=0·不硬造空音轨）。
    返回 (filt, maps, has_audio)：maps 视频恒 [vout]，有声再加 [aout]；canvas 缺失/非法沿用 build_multi_concat_filter 的 ValueError（校验只在拼底面那一处·绝不产歪图）。"""
    srcs_audio = list(sources_audio or [])
    base_src = {int(k[0]) for k in base_keeps}  # 底轨真正引用到的素材序号集合（底轨音频掩码只放行这些·绝不去拉没被底轨用到的素材声音当底轨声）
    base_mask = [bool(srcs_audio[i]) if (i in base_src and i < len(srcs_audio)) else False
                 for i in range(len(srcs_audio))]
    base_has_audio = any(base_mask)
    # 带声的叠加层（source 真有音轨、且切得出实长）：记下 (层号 j, source p, s, e, 成片出现时刻 t0)·后面各自延迟混入。
    # 挂了 'mute'（去掉声音）的叠加层**不混它的原声**（用户 2026-07-19「生成视频自动去声，防止和原视频声音重叠」）——画面照叠、声音不取。
    ov_audio: list[tuple[int, int, float, float, float, float, bool]] = []
    for j, item in enumerate(overlays or []):
        p, s, e, t0, _x, _y, _w, _h, _eff, _rot, _op = _overlay_parts(item)
        if _overlay_has_effect(_eff, "mute"):
            continue  # 静音叠加层：只出画面、不混原声
        if 0 <= p < len(srcs_audio) and bool(srcs_audio[p]) and (e - s) > 0:
            ov_audio.append((j, p, s, e, max(0.0, t0), _overlay_rate(item), _overlay_has_effect(_eff, "fade")))
    # 纯音频轨（配音/配乐·无画面）：记下 (source p, s, e, 成片出现时刻 t0)·后面与叠加层原声同一套 adelay+amix 混入
    extra_audio: list[tuple[int, float, float, float, float, bool]] = []
    for item in (audios or []):
        try:
            p = int(item["source"]); s = float(item["s"]); e = float(item["e"]); t0 = float(item.get("t", 0.0))
        except (TypeError, ValueError, KeyError, IndexError):
            continue
        if 0 <= p < len(srcs_audio) and bool(srcs_audio[p]) and (e - s) > 0:
            extra_audio.append((p, s, e, max(0.0, t0), _overlay_rate(item), bool(item.get("fade"))))
    need_audio = base_has_audio or bool(ov_audio) or bool(extra_audio)

    # ── 视频 ──：拼底面（这一步会验画布·非法即 ValueError·校验点只在这一处）。底轨有声才让它出 [ba]，否则只出 [bv]（静音床另垫·不劳它造）
    v_mask = base_mask if base_has_audio else [False] * len(srcs_audio)
    base_filt, _ = build_multi_concat_filter(base_keeps, v_mask, canvas,
                                             vout_label="[bv]", aout_label="[ba]",
                                             poster_input=poster_input)
    W = _even(int(canvas["width"]))   # 至此画布已被上一行验过合法
    H = _even(int(canvas["height"]))
    ov_filt = build_overlay_chain("[bv]", overlays, W, H, pre=pre)
    parts = [base_filt, ov_filt]

    # ── 声音 ──
    if not need_audio:
        return ";".join(parts), ["-map", "[vout]"], False
    audio_inputs: list[str] = []
    if base_has_audio:
        audio_inputs.append("[ba]")  # 底轨真声音（已铺满全片·由 build_multi_concat_filter 逐段补静音对齐）
    else:
        # 底轨无声但叠加层有声：垫一条与底轨等长的静音床（成片音轨才铺满全片·叠加层声音混其上）
        total = sum(_seg_output_duration(s, e, eff) for _p, s, e, eff in (_keep_parts_multi(k) for k in base_keeps))
        parts.append(f"anullsrc=r={_MULTI_SR}:cl=stereo,atrim=duration={total:.3f},asetpts=PTS-STARTPTS,"
                     f"aformat=sample_fmts=fltp:sample_rates={_MULTI_SR}:channel_layouts=stereo[abed]")
        audio_inputs.append("[abed]")
    for j, p, s, e, t0, rate, fade in ov_audio:
        ms = int(round(t0 * 1000))  # 叠加层声音延迟到它在成片出现的时刻（与画面 setpts …+t0/TB 对齐·声画同步）
        tempo_f = f"atempo={rate:.6f}," if abs(rate - 1.0) > 1e-6 else ""  # 变速的原声同步变速（与画面 setpts 缩放同一口径·声画对齐）
        fade_f = ""
        if fade:  # 淡入淡出的画中画：它的原声也随画面一起淡（与画面 fade 同窗口·用户 2026-07-23 一致性补齐）
            od = max(0.0, (e - s) / rate)
            fd = _fade_duration_for(od)
            fade_f = f",afade=t=in:st=0:d={fd:.3f},afade=t=out:st={max(0.0, od - fd):.3f}:d={fd:.3f}"
        parts.append(
            f"[{p}:a]atrim=start={s:.3f}:end={e:.3f},asetpts=PTS-STARTPTS,{tempo_f}adelay={ms}|{ms}{fade_f},"
            f"aformat=sample_fmts=fltp:sample_rates={_MULTI_SR}:channel_layouts=stereo[oa{j}]")
        audio_inputs.append(f"[oa{j}]")
    for k, (p, s, e, t0, rate, fade) in enumerate(extra_audio):
        ms = int(round(t0 * 1000))  # 纯音频轨（配音/配乐）延迟到它在成片出现的时刻（配音对齐它那句字幕的出现时刻）
        tempo_f = f"atempo={rate:.6f}," if abs(rate - 1.0) > 1e-6 else ""  # 变速的配音/配乐同步变速
        fade_f = ""
        if fade:  # 首尾淡入淡出（与底轨 _fade_duration_for 同一时长式·声音随画面一起淡·所见即所得）
            od = max(0.0, (e - s) / rate)
            fd = _fade_duration_for(od)
            fade_f = f",afade=t=in:st=0:d={fd:.3f},afade=t=out:st={max(0.0, od - fd):.3f}:d={fd:.3f}"
        parts.append(
            f"[{p}:a]atrim=start={s:.3f}:end={e:.3f},asetpts=PTS-STARTPTS,{tempo_f}adelay={ms}|{ms}{fade_f},"
            f"aformat=sample_fmts=fltp:sample_rates={_MULTI_SR}:channel_layouts=stereo[xa{k}]")
        audio_inputs.append(f"[xa{k}]")
    if len(audio_inputs) == 1:
        parts.append(f"{audio_inputs[0]}anull[aout]")  # 只有底轨声音（没有带声叠加层）·原样改名到 [aout]
    else:
        # 底轨声音 + 各叠加层声音混音：normalize=0 保底轨原响度·duration=longest 铺满全片·dropout_transition=0 叠加层结束不忽然拔高别的
        # acompressor 防多路同时出声叠加后超 0dB 削顶破音（阈值 0.85·比 4·快进快出·用户 2026-07-23）
        parts.append(f"{''.join(audio_inputs)}amix=inputs={len(audio_inputs)}:"
                     f"duration=longest:dropout_transition=0:normalize=0,"
                     f"acompressor=threshold=0.85:ratio=4:attack=5:release=50[aout]")
    return ";".join(parts), ["-map", "[vout]", "-map", "[aout]"], True



def _atempo_chain(speed: float) -> str:
    """把任意倍率拆成若干个都落在 [0.5, 2.0] 的 atempo 串联。
    单个 atempo 只稳吃 0.5～2.0，超出就串一串（4×→'atempo=2.0,atempo=2.0'、0.25×→'atempo=0.5,atempo=0.5'）；
    atempo 变的是节奏、不动音调——说话不会变尖/变粗，快进/慢放后仍听得清。"""
    factors = []
    s = speed
    while s > 2.0 + 1e-9:
        factors.append(2.0)
        s /= 2.0
    while s < 0.5 - 1e-9:
        factors.append(0.5)
        s *= 2.0
    factors.append(s)
    return ",".join(f"atempo={f:.6f}" for f in factors)


_FADE_DEFAULT_S = 0.6  # 默认淡入/淡出各 0.6 秒——足够看出黑场过渡、又不至于吃掉太多正片


def _fade_duration_for(total: float) -> float:
    """按整段时长挑一个安全的淡化时长：默认 0.6 秒，但绝不让「淡入 + 淡出」吃满整段（否则中间没正片、看着像全程发黑）。
    上限压到整段的三分之一——这样淡出起点（total − d）一定 ≥ 2d > d，两段淡化不会交叠。极短片也给一点点（≥0.1 秒）。"""
    if total <= 0:
        return 0.0
    return max(0.1, min(_FADE_DEFAULT_S, total / 3.0))


def _fade_vf(fade_s: float, out_start: float) -> str:
    """片头从黑场淡入、片尾淡出到黑场的视频 fade 串：整段一键 render_fade 与「时间线片段效果层」逐段 burn 共用这一份，绝不各写一套。"""
    return f"fade=t=in:st=0:d={fade_s:.3f},fade=t=out:st={out_start:.3f}:d={fade_s:.3f}"


def _fade_af(fade_s: float, out_start: float) -> str:
    """与视频 fade 对应的音频 afade 串（有声才用得上·同一份构造）。"""
    return f"afade=t=in:st=0:d={fade_s:.3f},afade=t=out:st={out_start:.3f}:d={fade_s:.3f}"


# 轻度降噪滤镜链：highpass=f=90 砍掉 90Hz 以下的低频轰隆（空调 / 电流 / 桌面震动），
# afftdn=nf=-25 用 FFT 频域降噪压稳态底噪（内置滤镜、不需模型文件、纯本机离线）。
# 参数保守——只做「轻度降噪」清稳态背景噪音，绝不猛压到伤人声、绝不吹「消除一切杂音」。
_DENOISE_AF = "highpass=f=90,afftdn=nf=-25"

_LOUDNORM_AF = "loudnorm=I=-16:TP=-1.5:LRA=11"

_BEAUTIFY_BG = "0x1E1B2E"  # 柔和深色衬底（暖蓝紫暗调，on-brand）：把生录像裱成一张精致演示卡

_SHARPEN_LUMA_AMOUNT = 1.0  # 适度锐化：unsharp 亮度锐化强度。取 1.0 是「让文字/边缘更清楚又不至于出明显光晕」的稳妥中间档，过大会让已清晰的边缘发白起毛刺
_SHARPEN_VF = "unsharp=luma_msize_x=5:luma_msize_y=5:luma_amount=%.2f:chroma_amount=0.0" % _SHARPEN_LUMA_AMOUNT
# ↑ 同一条锐化滤镜串：整段一键 render_sharpen 与「时间线片段效果层」逐段 burn（seg_effect_filters）共用这一份，绝不各写一套。
#   逐帧、无状态、不改尺寸/时长，任意分辨率都能直接叠——正因如此才敢作为主流剪辑式可叠加片段效果逐段烧进成片。

