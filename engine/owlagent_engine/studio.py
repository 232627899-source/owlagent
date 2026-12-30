# -*- coding: utf-8 -*-
"""智能录屏创作系统 · 纯核心（C1–C8 的可测算法层）。

本模块只放**不联模型的纯函数**：EDL 解析与安全校验、按光标空闲段自动剪辑（C3 降级）、
字幕断行/排版/SRT·VTT 与 ASR 段落派生时间轴（C2）、封面/海报提示词与品牌注入（C1/C8）、
海报"中央耐脏"校验（C8）、解说逐句同步规划（C6）、多模态对齐表、旧工程背景归一化、抽帧计划、
能力成熟度诚实矩阵。真正联模型的编排在 cli.py 的 studio-* 子命令里做，只把"怎么算"沉到这里，
既可单测、又保证净室内核与 OwlAgent 集成层各司其职。

品牌视觉一律复用 brandstyle.image_clause（模块 E 落点单一），本模块只在品牌未启用时补一层
OwlAgent 默认 VI 基线，绝不另造一套品牌规范。

诚实边界（写进代码，不在注释里骗人）：
  · 本地 ASR 只有句/段级时间、无词级时间戳 → 段内多句的逐句时间是"按字数比例派生"，标注 source=asr-derived；
  · music/videotranscribe/一键成片 分别为 🟡/⚠️/🔴，见 capability_status()，绝不写成已交付。
"""
from __future__ import annotations

import json
import math
import re

from owlagent_engine import brandstyle


# ════════════════════════════ 品牌 VI 基线（§13）════════════════════════════
BRAND_NAME = "OwlAgent"
BRAND_DEEP_BLUE = "#163A7A"
BRAND_BLUE = "#1E4A92"
BRAND_GOLD = "#F2B91F"
BRAND_SLOGAN = "把品牌交给内行 AI"

ASPECT_PORTRAIT = "9:16"

# 生图尺寸（横屏更宽、竖屏更高）
COVER_SIZE = {"16:9": "1280x720", "9:16": "720x1280"}
POSTER_SIZE = {"16:9": "1920x1080", "9:16": "1080x1920"}

def size_for_aspect(aspect: str, long_edge: int = 1280) -> str:
    """据画面比例 "宽:高" 定生图像素尺寸 "宽x高"：长边固定 long_edge、短边按比例算，两边都取偶数（编码/模型更友好）。
    两个既有预设 16:9 / 9:16 原样返回封面档尺寸（1280x720 / 720x1280·逐字节零回归）；其余（1:1 / 自定义任意比例）按比例现算。纯函数。"""
    if aspect in COVER_SIZE:
        return COVER_SIZE[aspect]
    w, h = parse_aspect(aspect)
    if w >= h:
        pw, ph = long_edge, int(round(long_edge * h / w))
    else:
        pw, ph = int(round(long_edge * w / h)), long_edge
    pw = max(16, pw - (pw % 2))
    ph = max(16, ph - (ph % 2))
    return f"{pw}x{ph}"

from .studiosub import (  # noqa: F401  原样再导出（保持 studio.XXX 访问面不变·2026-08-27 第一族拆出）
    ASPECT_LANDSCAPE, BRAND_FONT, DEFAULT_MIN_DWELL_MS, DEFAULT_MAX_CPL,
    parse_aspect,  # 2026-08-30 从本地平移到 studiosub（_ratio_dims 依赖·真源扶正），此处再导出保访问面
    _strip_lead_punct, split_text_to_lines, _split_sentences, cues_from_asr_segments,
    is_filler_utterance, filler_auto_edl,
    build_pick_highlights_user, parse_pick_highlights, PICK_HIGHLIGHTS_SYS,
    frame_reference_texts, build_subtitle_correction_system, subtitle_lines_payload, SUBTITLE_CORRECTION_SYS,
    parse_subtitle_corrections, apply_subtitle_corrections,
    _look_num, normalize_subtitle_look, subtitle_effective_pct, is_default_look, subtitle_look_tags,
    SUBTITLE_COLORS, SUBTITLE_BOX_COLORS, SUBTITLE_SIZE_PCT, SUBTITLE_INLINE_ALIGN, SUBTITLE_SPLIT_K,
    max_cpl_for_canvas, _ratio_dims, one_line_cues, layout_subtitles, fit_captions,
    ms_to_srt_ts, ms_to_vtt_ts, _cue_lines, cues_to_srt, cues_to_vtt,
    ms_to_ass_ts, _ass_escape_text, _inline_color_pair, cue_ass_override, cues_to_ass,
    _hmsms, parse_srt,
)

from .studioprompt import (  # noqa: F401  原样再导出（保持 studio.XXX 访问面不变·2026-08-27 第二族拆出）
    _aspect_word, _vi_baseline, _brand_clause,
    build_cover_prompt, build_cover_brief_user, build_illustrate_prompt, build_image_to_video_prompt,
    parse_poster_brief, build_poster_brief_user, build_poster_prompt, poster_center_clean_check,
    COVER_BRIEF_SYSTEM, POSTER_BRIEF_SYSTEM, PHOTO_REAL_CLAUSE,
)
from .studiooneclick import (  # noqa: F401  原样再导出（2026-08-27 第三族拆出）
    plan_one_click, plan_text_video_scenes, text_video_project, run_one_click,
    _one_click_init_project, _one_click_add_source, _one_click_apply,
    ONE_CLICK_ORDER, ONE_CLICK_STEP_CAPS, ONE_CLICK_STEP_LABEL,
    TEXT_VIDEO_CHARS_PER_SEC, TEXT_VIDEO_MAX_SCENE_S, TEXT_VIDEO_MIN_SCENE_S,
)
# 排版/剪辑默认参数
DEFAULT_MAX_CUT_RATIO = 0.6
DEFAULT_FRAME_INTERVAL_S = 6
DEFAULT_MAX_FRAMES = 40
DEFAULT_MIN_IDLE_MS = 3000
DEFAULT_MIN_SILENCE_MS = 4000

_EDL_ACTIONS = ("keep", "cut", "speed", "highlight", "chapter")

# §9.3 EDL 的 JSON Schema（强约束模型输出）
EDL_SCHEMA = {
    "type": "object",
    "required": ["segments"],
    "properties": {
        "segments": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["segId", "start", "end", "action"],
                "properties": {
                    "segId": {"type": "string"},
                    "start": {"type": "integer", "minimum": 0},
                    "end": {"type": "integer"},
                    "action": {"enum": list(_EDL_ACTIONS)},
                    "factor": {"type": "number"},
                    "reason": {"type": "string"},
                    "locked": {"type": "boolean"},
                },
            },
        }
    },
}

SUBTITLE_TIMING_NOTE = (
    "本地语音识别只提供句/段级时间，不提供词级时间戳；单段含多句时，逐句时间按字数比例诚实派生"
    "（标注 source=asr-derived），可能与真实停顿有偏差，重要处请对照原视频微调。"
)


def capability_status() -> list[dict]:
    """能力成熟度诚实矩阵（§6.4/§15.3）：✅ 直接可用；🟡 部分；⚠️ 占位；🔴 未实现。
    绝不把未实现能力写成已交付——验收看这张表决定排期与降级。"""
    return [
        {"capability": "chat", "status": "✅", "note": "run_agent 对话推理，EDL 决策靠它"},
        {"capability": "image", "status": "✅", "note": "make_image（封面/海报/静态画中画）"},
        {"capability": "video", "status": "✅", "note": "make_video（动态画中画，火山方舟异步）"},
        {"capability": "asr", "status": "✅", "note": "/api/chat/asr（火山豆包 / 本地 SenseVoice）"},
        {"capability": "tts", "status": "✅", "note": "/api/chat/tts（AI 解说配音）"},
        {"capability": "vision", "status": "✅", "note": "VL 识图/OCR（内联或本地 Qwen2.5-VL）"},
        {"capability": "document", "status": "✅", "note": "make_document（章节/说明文案）"},
        {"capability": "music", "status": "🟡", "note": "make_music（MiniMax 部分能力，C5 做好降级）"},
        {"capability": "videotranscribe", "status": "⚠️", "note": "占位；C2 用抽帧识图+ASR 自建，不依赖它"},
        {"capability": "pv_pipeline", "status": "✅", "note": "一键成片已交付：六步编排（剪辑→字幕→解说→配乐→封面海报→画中画）全接通，缺模型的步骤诚实跳过、零模型也出基础草稿；后台任务化（发起即回 id·关页不丢）；2026-07-20 真机端到端验收通过（六步全真跑出完整成片）。图文成片（文章→分镜→逐镜配图/配音→出片）同线交付"},
    ]


# ════════════════════════════ C3 智能剪辑：EDL ════════════════════════════
def _strip_fences(text: str) -> str:
    s = (text or "").strip()
    s = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", s)
    s = re.sub(r"\s*```$", "", s).strip()
    return s


def _try_json(s: str):
    try:
        return json.loads(s)
    except Exception:
        return None


def _extract_json(s: str):
    for open_c, close_c in (("{", "}"), ("[", "]")):
        i = s.find(open_c)
        j = s.rfind(close_c)
        if 0 <= i < j:
            obj = _try_json(s[i : j + 1])
            if obj is not None:
                return obj
    return None


def parse_edl(raw_text: str) -> dict:
    """把对话模型的输出解析成 {'segments':[...]}。去 ```json 围栏、容忍前后废话、支持裸数组。
    解析不出有效结构 → 返回 {'segments': [], 'error': 原因}，**绝不编造**（铁律：不偷懒不假装）。"""
    s = _strip_fences(raw_text)
    obj = _try_json(s)
    if obj is None:
        obj = _extract_json(s)
    if obj is None:
        return {"segments": [], "error": "未能从模型输出解析出有效的 EDL JSON"}
    if isinstance(obj, list):
        return {"segments": obj}
    if isinstance(obj, dict):
        segs = obj.get("segments")
        if isinstance(segs, list):
            return {"segments": segs}
        return {"segments": [], "error": "EDL JSON 缺少 segments 数组"}
    return {"segments": [], "error": "EDL JSON 顶层类型不正确"}


def validate_edl(
    segments: list,
    total_ms: int,
    max_cut_ratio: float = DEFAULT_MAX_CUT_RATIO,
    locked_ranges: list | None = None,
) -> dict:
    """EDL 安全校验（§9.3/§11）：越界、start>=end、未知动作、变速倍率非正、剪辑区互相重叠、
    剪辑区覆盖保护片段(locked)、总删除比例超上限——任一不满足即 ok=False 并列出人话原因。
    返回 {'ok', 'errors', 'cut_ratio', 'segments'(规整后)}。"""
    errors: list[str] = []
    locked = list(locked_ranges or [])
    total_ms = int(total_ms)
    norm: list[dict] = []
    cut_intervals: list[tuple[int, int]] = []
    cut_total = 0

    for idx, seg in enumerate(segments or []):
        sid = seg.get("segId") or f"seg{idx}"
        try:
            start = int(seg["start"])
            end = int(seg["end"])
        except (KeyError, TypeError, ValueError):
            errors.append(f"{sid}: 缺少或非法的 start/end")
            continue
        action = seg.get("action")
        in_bounds = start >= 0 and end <= total_ms
        if action not in _EDL_ACTIONS:
            errors.append(f"{sid}: 未知动作 {action!r}（只允许 {'/'.join(_EDL_ACTIONS)}）")
        if not in_bounds:
            errors.append(f"{sid}: 时间越界 [{start},{end}] 超出 [0,{total_ms}]")
        if start >= end:
            errors.append(f"{sid}: start>=end（{start}>={end}）")
        if action == "speed":
            factor = seg.get("factor")
            if not isinstance(factor, (int, float)) or factor <= 0:
                errors.append(f"{sid}: 变速倍率 factor 必须为正数")
        if action == "cut" and start < end and in_bounds:
            for (cs, ce) in cut_intervals:
                if start < ce and cs < end:
                    errors.append(f"{sid}: 剪辑区与其它剪辑区重叠")
                    break
            for (ls, le) in locked:
                if start < int(le) and int(ls) < end:
                    errors.append(f"{sid}: 剪辑区覆盖了保护片段(locked) [{ls},{le}]，不可删")
                    break
            cut_intervals.append((start, end))
            cut_total += end - start
        norm.append(
            {
                "segId": sid,
                "start": start,
                "end": end,
                "action": action,
                "factor": seg.get("factor"),
                "reason": seg.get("reason", ""),
                "locked": bool(seg.get("locked", False)),
            }
        )

    cut_ratio = (cut_total / total_ms) if total_ms > 0 else 0.0
    if cut_ratio > max_cut_ratio:
        errors.append(f"删除比例 {cut_ratio:.0%} 超过上限 {max_cut_ratio:.0%}（cut_ratio 超限）")

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "cut_ratio": round(cut_ratio, 6),
        "segments": norm,
    }


def edl_to_base_segments(validated_segments: list, total_ms: int, source: int = 0) -> list:
    """把校验后的 EDL（毫秒·各段带 action）折算成合成底轨片段：只有 action=='cut' 的段被剪掉，
    其余时间原样保留；对 [0,total_ms] 取"被剪区间的补集"得到要保留的区间，再毫秒→秒、
    映射成 export_composite 的底轨片段 [[source, start_s, end_s], …]（按时间先后顺拼）。
    纯几何、无模型：cut 区间先规整（越界夹紧、start<end、按起点排序、合并重叠），
    补出的每个保留段时长>0 才计入。没有任何 cut → 整段直通 [[source,0,total_s]]；
    全被剪空（异常情形）→ 返回 []（上层据此保留原片直通，绝不产出空片）。单一真相源：
    智能剪辑降级链与一键成片的『剪辑决策 → 底轨』都走这里，绝不各写一套。"""
    total_ms = int(total_ms) if total_ms else 0
    if total_ms <= 0:
        return []
    cuts: list[tuple[int, int]] = []
    for seg in validated_segments or []:
        if not isinstance(seg, dict) or seg.get("action") != "cut":
            continue
        try:
            s = int(seg["start"])
            e = int(seg["end"])
        except (KeyError, TypeError, ValueError):
            continue
        s = max(0, min(s, total_ms))
        e = max(0, min(e, total_ms))
        if e > s:
            cuts.append((s, e))
    if not cuts:
        return [[source, 0.0, round(total_ms / 1000.0, 3)]]
    cuts.sort()
    merged: list[list[int]] = [list(cuts[0])]
    for s, e in cuts[1:]:
        if s <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    keeps: list[tuple[int, int]] = []
    cursor = 0
    for s, e in merged:
        if s > cursor:
            keeps.append((cursor, s))
        cursor = max(cursor, e)
    if cursor < total_ms:
        keeps.append((cursor, total_ms))
    out: list = []
    for s, e in keeps:
        if e > s:
            out.append([source, round(s / 1000.0, 3), round(e / 1000.0, 3)])
    return out


def remap_cues_to_output(cues: list, base_segments: list) -> list:
    """把「源时间」字幕（毫秒·相对原始素材）重映射到「成片压缩后时间」（毫秒·相对导出成片）。
    底轨一旦剪掉了废段，成片时间轴就比源短了；字幕若还按源时间烧，会整体错位。此函数按底轨保留段
    做分段线性映射：base_segments＝[[source,start_s,end_s],…]（源·秒·顺拼），逐段累计输出偏移；
    每条字幕与各保留段求交，交集部分平移到该段在成片里的位置——落在被剪掉处的字幕自然丢弃，
    横跨一处剪辑的字幕按保留段拆成两条。纯几何、无模型；脏输入安全跳过，最差返回 []（本步无字幕可烧）。
    注：底轨为单素材(source 0)顺拼时精确；多素材混排的跨源映射不在本函数职责内（那由前端重映射）。"""
    out: list = []
    off = 0  # 成片输出时间轴累计（毫秒）
    for seg in base_segments or []:
        try:
            s0 = int(round(float(seg[1]) * 1000))
            e0 = int(round(float(seg[2]) * 1000))
        except (IndexError, TypeError, ValueError):
            continue
        if e0 <= s0:
            continue
        for c in cues or []:
            if not isinstance(c, dict):
                continue
            try:
                cs = int(c["start"])
                ce = int(c["end"])
            except (KeyError, TypeError, ValueError):
                continue
            a = max(cs, s0)
            b = min(ce, e0)
            if b - a <= 0:
                continue
            text = (c.get("text") or "").strip()
            if not text:
                continue
            out.append({"start": off + (a - s0), "end": off + (b - s0), "text": text})
        off += e0 - s0
    out.sort(key=lambda c: (c["start"], c["end"]))
    return out


def idle_auto_edl(cursor_telemetry: list, total_ms: int, min_idle_ms: int = DEFAULT_MIN_IDLE_MS) -> dict:
    """无 AI 额度时的降级方案（§9.3）：根据光标遥测，把相邻两次操作之间超过 min_idle_ms 的空闲段标为 cut。
    纯几何、无模型。返回 {'segments':[...]}。"""
    ts = sorted(int(e.get("t", 0)) for e in (cursor_telemetry or []) if isinstance(e, dict))
    segments: list[dict] = []
    if not ts:
        return {"segments": segments}
    prev = ts[0]
    k = 0
    for t in ts[1:]:
        if t - prev >= min_idle_ms and 0 <= prev < t <= total_ms:
            segments.append(
                {"segId": f"idle{k}", "start": prev, "end": t, "action": "cut", "reason": "无操作空闲段（光标遥测）"}
            )
            k += 1
        prev = t
    return {"segments": segments}


def silence_auto_edl(alignment: list, total_ms: int, min_silence_ms: int = DEFAULT_MIN_SILENCE_MS) -> dict:
    """降级链最后一档「剪停顿」（§9.2）：既无 AI 额度、又没有光标遥测时，只凭语音时间轴估算——
    把**相邻两句旁白之间**超过 min_silence_ms 的长间隔标为 cut。纯几何、无模型。

    诚实红线（务必守住）：
      - **只剪句子中间的间隔**：绝不动开头到第一句、最后一句到结尾这两段——那里往往是没配旁白的演示画面，
        误剪会把用户真正想留的内容删掉。
      - 语音区间会先按时间排序、合并重叠，再看两两之间的空档。
      - 少于两句旁白（无从判断"句间"）→ 返回空清单，不硬造。
      - reason 里写明"疑似停顿·按语音时间轴估算·请预览确认"，绝不冒充精确的静音检测。
    返回 {'segments':[...]}。"""
    spans: list[tuple[int, int]] = []
    for r in alignment or []:
        if not isinstance(r, dict) or r.get("kind") != "asr":
            continue
        st = int(r.get("t", 0))
        en = int(r.get("end", st))
        if en > st:
            spans.append((st, en))
    if len(spans) < 2:
        return {"segments": []}
    spans.sort(key=lambda p: p[0])
    # 合并重叠/接续的语音区间，避免把"其实还在说话"的缝隙当停顿
    merged: list[list[int]] = [list(spans[0])]
    for st, en in spans[1:]:
        if st <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], en)
        else:
            merged.append([st, en])
    if len(merged) < 2:
        return {"segments": []}
    segments: list[dict] = []
    k = 0
    for i in range(1, len(merged)):
        gap_start = merged[i - 1][1]
        gap_end = merged[i][0]
        if gap_end - gap_start >= min_silence_ms and 0 <= gap_start < gap_end <= total_ms:
            segments.append(
                {
                    "segId": f"sil{k}",
                    "start": gap_start,
                    "end": gap_end,
                    "action": "cut",
                    "reason": "疑似停顿（两句旁白之间的长间隔，按语音时间轴估算，请预览确认）",
                }
            )
            k += 1
    return {"segments": segments}


# ════════════════════════════ C2 智能字幕 ════════════════════════════
# 字幕断行/断句/标点/ASR 派生四件（_strip_lead_punct / split_text_to_lines / _split_sentences /
# cues_from_asr_segments）真源在 studiosub.py（2026-08-27 第一族拆出的家），本文件经顶部 import 原样再导出。
# 2026-08-30 清创：拆出时这里残留了一份 79 行逐字克隆（后定义覆盖 import——两份恰好逐字相同才没漂移，
# 一旦只改其中一处就会「studio 消费方」与「studiosub 消费方」行为分叉），现删除、唯一真源归位。




# —— 以下字幕族全部函数/常量真源在 studiosub.py（顶部 import 再导出）；
#    2026-08-30 清创：删除拆分时残留的 560+ 行逐字克隆（后定义覆盖 import·两份逐字相同才没漂移）——
#    30 个函数 + 13 个常量经 AST 逐一比对与 studiosub 完全一致后才删，外部 studio.XXX 访问面零变化。 ——


# ════════════════════════════ C1/C8 提示词与品牌注入 ════════════════════════════
def narration_sync_plan(
    cues: list,
    natural_ms_per_char: int = 180,
    tolerance_ms: int = 120,
    speed_min: float = 0.5,
    speed_max: float = 2.0,
) -> list[dict]:
    """C6 解说-字幕逐句同步规划（§7.7/§11）：以字幕显示时长为目标，估算 TTS 自然时长→建议语速；
    即便夹到语速上下限仍塞不进（误差>tolerance）就诚实置 needs_time_adjust=True（建议微调该句显示时长），
    绝不谎报已对齐。"""
    plan: list[dict] = []
    for i, c in enumerate(cues or []):
        start = int(c.get("start", 0))
        end = int(c.get("end", start))
        text = (c.get("text") or "").strip()
        chars = len(re.sub(r"\s", "", text)) or 1
        natural = chars * natural_ms_per_char
        target = max(1, end - start)
        raw_speed = natural / target
        speed = min(speed_max, max(speed_min, raw_speed))
        effective = natural / speed
        plan.append(
            {
                "index": i,
                "target_ms": target,
                "natural_ms": natural,
                "suggested_speed": round(speed, 3),
                "effective_ms": int(round(effective)),
                "needs_time_adjust": abs(effective - target) > tolerance_ms,
            }
        )
    return plan


# ════════════════════════════ 多模态对齐表 ════════════════════════════
def build_alignment(asr_sentences: list, frame_descriptions: list, subtitles: list | None = None) -> list[dict]:
    """把 ASR 句、画面帧描述、（可选）字幕统一映射到毫秒时间轴，排序成"多模态对齐表"（§7.1）。"""
    rows: list[dict] = []
    for s in asr_sentences or []:
        st = int(s.get("start", 0))
        rows.append({"t": st, "kind": "asr", "text": s.get("text", ""), "end": int(s.get("end", st))})
    for f in frame_descriptions or []:
        rows.append({"t": int(f.get("t", 0)), "kind": "frame", "desc": f.get("desc", "")})
    for su in subtitles or []:
        rows.append({"t": int(su.get("start", 0)), "kind": "subtitle", "text": su.get("text", "")})
    rows.sort(key=lambda r: r["t"])
    return rows


# ════════════════════════════ 8.6 旧工程背景归一化 ════════════════════════════
def normalize_background(bg) -> dict:
    """载入旧工程时把 background 归一化（§8.4/8.6 兼容）：旧 wallpaperId → 默认纯色，其它字段保留；
    poster/solid/custom 原样通过；缺失 → 默认纯色。保证兼容不报错。"""
    if not isinstance(bg, dict):
        return {"type": "solid", "color": BRAND_DEEP_BLUE}
    if "wallpaperId" in bg and "type" not in bg:
        out = dict(bg)
        out.pop("wallpaperId", None)
        out["type"] = "solid"
        out.setdefault("color", BRAND_DEEP_BLUE)
        out["note"] = "legacy wallpaperId normalized to solid"
        return out
    if bg.get("type") in ("poster", "solid", "custom"):
        return bg
    out = dict(bg)
    out["type"] = "solid"
    out.setdefault("color", BRAND_DEEP_BLUE)
    return out


# ════════════════════════════ 抽帧计划（C1/C3/C8 公共前置）════════════════════════════
def plan_frame_sampling(
    duration_ms: int,
    interval_s: int = DEFAULT_FRAME_INTERVAL_S,
    max_frames: int = DEFAULT_MAX_FRAMES,
) -> list[int]:
    """抽帧时间点计划（§7.1/§10.3）：默认约每 interval_s 秒一帧，设帧数上限 max_frames，均匀铺满时长。"""
    duration_ms = int(duration_ms)
    if duration_ms <= 0:
        return [0]
    n = max(1, duration_ms // (int(interval_s) * 1000))
    n = min(n, int(max_frames))
    if n == 1:
        return [0]
    step = duration_ms / n
    return [int(round(step * i)) for i in range(n)]


# ════════════════════════════ 4.1 一键成片编排 · 纯排程核心 ════════════════════════════
# 需求文档 4.1：按序驱动 剪辑→字幕→解说→配乐→封面海报→画中画；步间传工程；逐步回报；单步降级重试。
# 本层只放**纯排程**：据各模型用途是否就绪定每步 run/fallback/skip、把各步产出并入同一份"工程"
# （即 export_composite 的合成入参）、逐步回报、单步失败重试后诚实跳过绝不阻塞。真正联模型的各步
# 执行器(runner)由 cli.py 的一键成片子命令注入（真机接真模型 / 门禁接桩），故本层无需真机模型即可单测。

# 固定编排顺序（需求 4.1，不可乱序：先剪出底轨，才谈其上的字幕/解说/配乐/海报/画中画）