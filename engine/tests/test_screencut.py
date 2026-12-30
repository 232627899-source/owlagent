# -*- coding: utf-8 -*-
"""门禁：录屏「自动剪掉停顿废片」的确定性剪辑核心（screencut.py）+ CLI 接缝（studio-autocut）。

对齐用户 2026-07-14 明令「录屏采集、自动剪辑全部在 OwlAgent 系统里做，不外包客户端」。
screencut 把「静音且静止」的空当自动、安全地剪掉——判定/拼接靠本机 ffmpeg，无大模型、不联网。

本文件只钉**纯函数区**（可脱 ffmpeg 单测）与 **CLI 薄层**的行为规格，ffmpeg 外壳（真跑解码/重编码）
留给合成视频那道真机门禁去验：

  · 解析 silencedetect / freezedetect 的 stderr → 区间（兼容 lavfi 前缀；结尾未闭合用 duration 收口）。
  · merge / intersect / pad / filter_min / cap / invert 一组区间运算，逐条钉死。
  · plan_autocut 铁律：**有旁白（有音轨）→ 废片＝静音∩静止（说话时绝不误剪）**；无旁白→画面静止即废片；
    按最短时长过滤、按删除比例上限封顶（capped 如实标、只剪最长几段绝不剪碎）、取补集得保留段。
  · build_concat_filter：保留段 → ffmpeg filter_complex 串 + -map（有无音轨两种）。
  · studio-autocut CLI：缺 srcPath/outPath 友好 error；autocut_video 各种返回如实转成 error / result（没废片→cut:false）。
纯函数/模块级无状态。
"""
import argparse
import contextlib
import inspect
import io
import json
import math
import os
import sys
import unittest

from owlagent_engine import cli
from owlagent_engine import screencut
from owlagent_engine import studio
from owlagent_engine import toolpaths


# —— 真实 ffmpeg 日志片段（贴近实机输出，用于验解析）——
_SILENCE_STDERR = """\
[silencedetect @ 0x559a] silence_start: 5.0
[silencedetect @ 0x559a] silence_end: 12.0 | silence_duration: 7.0
[silencedetect @ 0x559a] silence_start: 20.0
[silencedetect @ 0x559a] silence_end: 27.0 | silence_duration: 7.0
"""

_FREEZE_STDERR = """\
[freezedetect @ 0x7f00] lavfi.freezedetect.freeze_start: 6.0
[freezedetect @ 0x7f00] lavfi.freezedetect.freeze_duration: 7.0
[freezedetect @ 0x7f00] lavfi.freezedetect.freeze_end: 13.0
[freezedetect @ 0x7f00] lavfi.freezedetect.freeze_start: 19.0
[freezedetect @ 0x7f00] lavfi.freezedetect.freeze_duration: 7.0
[freezedetect @ 0x7f00] lavfi.freezedetect.freeze_end: 26.0
"""


def _run(cmd_func, req):
    """假 stdin 喂请求、捕获 stdout，调子命令处理函数，返回逐行解析出的事件列表。"""
    buf = io.StringIO()
    old_stdin = sys.stdin
    sys.stdin = io.StringIO(req if isinstance(req, str) else json.dumps(req))
    try:
        with contextlib.redirect_stdout(buf):
            cmd_func(argparse.Namespace())
    finally:
        sys.stdin = old_stdin
    return [json.loads(ln) for ln in buf.getvalue().splitlines() if ln.strip()]


class TestParse(unittest.TestCase):
    def test_parse_silence(self):
        spans = screencut.parse_silencedetect(_SILENCE_STDERR)
        self.assertEqual(spans, [(5.0, 12.0), (20.0, 27.0)])

    def test_parse_freeze_with_lavfi_prefix(self):
        # 兼容带 lavfi.freezedetect. 前缀；freeze_duration 行不该被误当区间端点
        spans = screencut.parse_freezedetect(_FREEZE_STDERR)
        self.assertEqual(spans, [(6.0, 13.0), (19.0, 26.0)])

    def test_parse_freeze_without_prefix(self):
        txt = "freeze_start: 1.5\nfreeze_end: 4.0\n"
        self.assertEqual(screencut.parse_freezedetect(txt), [(1.5, 4.0)])

    def test_trailing_open_span_closed_by_duration(self):
        # 片子结尾仍静音（只有 silence_start 没有 silence_end）→ 给了 duration 才收口
        txt = "silence_start: 8.0\n"
        self.assertEqual(screencut.parse_silencedetect(txt, 10.0), [(8.0, 10.0)])

    def test_trailing_open_span_dropped_without_duration(self):
        # 没给 duration 就绝不编造结尾时间
        txt = "silence_start: 8.0\n"
        self.assertEqual(screencut.parse_silencedetect(txt, None), [])

    def test_empty_stderr(self):
        self.assertEqual(screencut.parse_silencedetect("", 10.0), [])
        self.assertEqual(screencut.parse_freezedetect("", 10.0), [])


class TestSpanMath(unittest.TestCase):
    def test_merge_overlapping_and_adjacent(self):
        self.assertEqual(
            screencut.merge_spans([(3.0, 5.0), (0.0, 2.0), (2.0, 4.0)]),
            [(0.0, 5.0)],  # 乱序 + 相接 + 重叠 → 合成一段
        )

    def test_merge_drops_zero_length(self):
        self.assertEqual(screencut.merge_spans([(1.0, 1.0), (2.0, 3.0)]), [(2.0, 3.0)])

    def test_intersect(self):
        a = [(0.0, 5.0), (8.0, 12.0)]
        b = [(3.0, 9.0), (11.0, 20.0)]
        self.assertEqual(screencut.intersect_spans(a, b), [(3.0, 5.0), (8.0, 9.0), (11.0, 12.0)])

    def test_intersect_disjoint_is_empty(self):
        self.assertEqual(screencut.intersect_spans([(0.0, 2.0)], [(5.0, 9.0)]), [])

    def test_pad_shrinks_inward(self):
        self.assertEqual(screencut.pad_spans([(2.0, 8.0)], 0.25), [(2.25, 7.75)])

    def test_pad_drops_too_short(self):
        # 两端各收 0.25 > 半长 → 整段消失，绝不产生负长度
        self.assertEqual(screencut.pad_spans([(2.0, 2.4)], 0.25), [])

    def test_pad_zero_is_noop(self):
        self.assertEqual(screencut.pad_spans([(2.0, 8.0)], 0.0), [(2.0, 8.0)])

    def test_filter_min_duration(self):
        self.assertEqual(
            screencut.filter_min_duration([(0.0, 2.0), (0.0, 5.0), (10.0, 13.0)], 3.0),
            [(0.0, 5.0), (10.0, 13.0)],
        )

    def test_invert(self):
        self.assertEqual(
            screencut.invert_spans([(5.0, 10.0)], 20.0),
            [(0.0, 5.0), (10.0, 20.0)],
        )

    def test_invert_head_and_tail(self):
        self.assertEqual(screencut.invert_spans([(0.0, 5.0)], 20.0), [(5.0, 20.0)])
        self.assertEqual(screencut.invert_spans([], 20.0), [(0.0, 20.0)])
        self.assertEqual(screencut.invert_spans([(0.0, 20.0)], 20.0), [])


class TestCap(unittest.TestCase):
    def test_under_budget_not_capped(self):
        chosen, capped = screencut.cap_dead_spans([(0.0, 2.0), (5.0, 6.0)], 10.0, 0.6)
        self.assertFalse(capped)
        self.assertEqual(chosen, [(0.0, 2.0), (5.0, 6.0)])

    def test_over_budget_greedy_longest_within_budget(self):
        # 总废片 7s > 预算 6s：优先剪最长的两段（各 3s）＝6s，最短那段 1s 舍弃；如实标 capped
        chosen, capped = screencut.cap_dead_spans([(0.0, 3.0), (4.0, 7.0), (8.0, 9.0)], 10.0, 0.6)
        self.assertTrue(capped)
        self.assertEqual(chosen, [(0.0, 3.0), (4.0, 7.0)])  # 按起点排序返回
        self.assertLessEqual(sum(e - s for s, e in chosen), 6.0 + 1e-9, "剪掉总量绝不超预算")


class TestPlanAutocut(unittest.TestCase):
    def test_with_audio_dead_is_silence_intersect_freeze(self):
        plan = screencut.plan_autocut(
            _SILENCE_STDERR, _FREEZE_STDERR, 30.0,
            has_audio=True, min_dead_s=3.0, max_cut_ratio=0.6, pad_s=0.25,
        )
        self.assertTrue(plan["cut"])
        self.assertTrue(plan["has_audio"])
        self.assertEqual(plan["cut_count"], 2)
        # 静音[5-12]∩静止[6-13]=[6-12]，[20-27]∩[19-26]=[20-26]；各向内收 0.25
        self.assertEqual(plan["dead_spans"], [(6.25, 11.75), (20.25, 25.75)])
        self.assertEqual(plan["keep_segments"], [(0.0, 6.25), (11.75, 20.25), (25.75, 30.0)])
        self.assertEqual(plan["removed_s"], 11.0)
        self.assertEqual(plan["final_s"], 19.0)
        self.assertFalse(plan["capped"])

    def test_never_cut_while_talking(self):
        # 画面在 [2-6] 与 [10-16] 都静止，但只有 [2-6] 静音；[10-16] 在讲解（有声）→ 绝不剪
        silence = "silence_start: 2.0\nsilence_end: 6.0 | silence_duration: 4.0\n"
        freeze = ("freeze_start: 2.0\nfreeze_end: 6.0\n"
                  "freeze_start: 10.0\nfreeze_end: 16.0\n")
        plan = screencut.plan_autocut(
            silence, freeze, 20.0,
            has_audio=True, min_dead_s=3.0, max_cut_ratio=0.6, pad_s=0.25,
        )
        self.assertEqual(plan["dead_spans"], [(2.25, 5.75)], "只剪『静音且静止』的那段")
        self.assertEqual(plan["cut_count"], 1)
        # [10-16] 讲解段整段落在保留里，绝没被剪
        self.assertTrue(any(s <= 10.0 and e >= 16.0 for s, e in plan["keep_segments"]),
                        "讲解中的静止段必须整段保留")

    def test_no_audio_freeze_alone_is_dead(self):
        # 同样的静止 [2-6]、[10-16]，但整片无旁白/无音轨 → 画面静止即废片，两段都剪
        freeze = ("freeze_start: 2.0\nfreeze_end: 6.0\n"
                  "freeze_start: 10.0\nfreeze_end: 16.0\n")
        plan = screencut.plan_autocut(
            "", freeze, 20.0,
            has_audio=False, min_dead_s=3.0, max_cut_ratio=0.6, pad_s=0.25,
        )
        self.assertFalse(plan["has_audio"])
        self.assertEqual(plan["cut_count"], 2)
        self.assertEqual(plan["dead_spans"], [(2.25, 5.75), (10.25, 15.75)])

    def test_short_pauses_below_min_are_kept(self):
        # 只有一段 1s 的短停顿 → 短于最短 3s，收边后更短 → 不剪，如实 cut=False
        freeze = "freeze_start: 3.0\nfreeze_end: 4.0\n"
        plan = screencut.plan_autocut(
            "", freeze, 10.0,
            has_audio=False, min_dead_s=3.0, max_cut_ratio=0.6, pad_s=0.25,
        )
        self.assertFalse(plan["cut"])
        self.assertEqual(plan["keep_segments"], [(0.0, 10.0)])
        self.assertEqual(plan["removed_s"], 0.0)

    def test_nothing_detected_is_no_cut(self):
        plan = screencut.plan_autocut(
            "", "", 10.0,
            has_audio=True, min_dead_s=3.0, max_cut_ratio=0.6, pad_s=0.25,
        )
        self.assertFalse(plan["cut"])
        self.assertEqual(plan["keep_segments"], [(0.0, 10.0)])

    def test_cap_ratio_flags_capped(self):
        # 三段各 3/3/1s 共 7s 静止 > 60%×10s=6s 预算 → 只剪最长两段、capped 如实标
        freeze = ("freeze_start: 0.0\nfreeze_end: 3.0\n"
                  "freeze_start: 4.0\nfreeze_end: 7.0\n"
                  "freeze_start: 8.0\nfreeze_end: 9.0\n")
        plan = screencut.plan_autocut(
            "", freeze, 10.0,
            has_audio=False, min_dead_s=0.5, max_cut_ratio=0.6, pad_s=0.0,
        )
        self.assertTrue(plan["capped"])
        self.assertEqual(plan["cut_count"], 2)
        self.assertEqual(plan["removed_s"], 6.0)
        self.assertLessEqual(plan["cut_ratio"], 0.6 + 1e-9)


class TestConcatFilter(unittest.TestCase):
    def test_video_and_audio(self):
        filt, maps = screencut.build_concat_filter([(0.0, 5.0), (10.0, 15.0)], True)
        self.assertIn("[0:v]trim=start=0.000:end=5.000,setpts=PTS-STARTPTS[v0]", filt)
        self.assertIn("[0:a]atrim=start=0.000:end=5.000,asetpts=PTS-STARTPTS[a0]", filt)
        self.assertIn("[0:v]trim=start=10.000:end=15.000,setpts=PTS-STARTPTS[v1]", filt)
        self.assertIn("[v0][a0][v1][a1]concat=n=2:v=1:a=1[vout][aout]", filt)
        self.assertEqual(maps, ["-map", "[vout]", "-map", "[aout]"])

    def test_video_only(self):
        filt, maps = screencut.build_concat_filter([(0.0, 5.0), (10.0, 15.0)], False)
        self.assertNotIn("atrim", filt)
        self.assertIn("[v0][v1]concat=n=2:v=1:a=0[vout]", filt)
        self.assertEqual(maps, ["-map", "[vout]"])

    def test_no_canvas_is_byte_for_byte_unchanged(self):
        # canvas 缺省（None）→ 老行为逐字不变：concat 直接出 [vout]，绝不冒出中转标签
        filt, maps = screencut.build_concat_filter([(0.0, 5.0), (10.0, 15.0)], True)
        self.assertIn("[v0][a0][v1][a1]concat=n=2:v=1:a=1[vout][aout]", filt)
        self.assertNotIn("[vcat]", filt)
        self.assertEqual(maps, ["-map", "[vout]", "-map", "[aout]"])

    def test_canvas_appends_scale_pad_chain(self):
        filt, maps = screencut.build_concat_filter(
            [(0.0, 5.0), (10.0, 15.0)], True,
            canvas={"width": 720, "height": 1280, "fit": "contain"},
        )
        # concat 出到中转标签 [vcat]（音轨仍直接出 [aout]），再把画面套画布滤镜出 [vout]
        self.assertIn("[v0][a0][v1][a1]concat=n=2:v=1:a=1[vcat][aout]", filt)
        self.assertIn(
            "[vcat]scale=720:1280:force_original_aspect_ratio=decrease:force_divisible_by=2,"
            "pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=black[vout]",
            filt,
        )
        self.assertEqual(maps, ["-map", "[vout]", "-map", "[aout]"])

    def test_canvas_video_only_cover(self):
        filt, maps = screencut.build_concat_filter(
            [(0.0, 5.0)], False,
            canvas={"width": 1080, "height": 1080, "fit": "cover"},
        )
        self.assertIn("[v0]concat=n=1:v=1:a=0[vcat]", filt)
        self.assertIn(
            "[vcat]scale=1080:1080:force_original_aspect_ratio=increase:"
            "force_divisible_by=2,crop=1080:1080[vout]",
            filt,
        )
        self.assertEqual(maps, ["-map", "[vout]"])

    def test_no_crop_is_byte_for_byte_unchanged(self):
        # crop 缺省（None）→ 老行为逐字不变：段链里绝不冒出 crop=（零回归）
        base, _ = screencut.build_concat_filter([(0.0, 5.0), (10.0, 15.0)], True)
        with_none, _ = screencut.build_concat_filter([(0.0, 5.0), (10.0, 15.0)], True, crop=None)
        self.assertEqual(base, with_none)
        self.assertNotIn("crop=", base)

    def test_crop_injected_per_segment_after_setpts(self):
        # 去黑边 crop=(w,h,x,y)：每段 setpts 归零后紧跟一记 crop=W:H:X:Y（装画布之前先把源四周黑边裁干净）
        filt, _ = screencut.build_concat_filter([(0.0, 5.0), (10.0, 15.0)], True, crop=(1280, 704, 0, 8))
        self.assertIn("[0:v]trim=start=0.000:end=5.000,setpts=PTS-STARTPTS,crop=1280:704:0:8[v0]", filt)
        self.assertIn("[0:v]trim=start=10.000:end=15.000,setpts=PTS-STARTPTS,crop=1280:704:0:8[v1]", filt)

    def test_crop_precedes_canvas_and_stacks(self):
        # 去黑边 + 画布同开：crop 逐段先裁（在 concat 之前）、画布滤镜在 [vcat] 之后——「先去黑边、再装画布」可叠加
        filt, maps = screencut.build_concat_filter(
            [(0.0, 5.0)], False, canvas={"width": 720, "height": 1280, "fit": "contain"}, crop=(1280, 704, 0, 8),
        )
        # crop 在段链里（concat 之前）
        self.assertIn("[0:v]trim=start=0.000:end=5.000,setpts=PTS-STARTPTS,crop=1280:704:0:8[v0]", filt)
        # 画布滤镜仍在 [vcat] 之后出 [vout]（顺序：段内裁黑边 → concat → 装画布）
        self.assertIn("[v0]concat=n=1:v=1:a=0[vcat]", filt)
        self.assertIn("[vcat]scale=720:1280", filt)
        self.assertTrue(filt.index("crop=1280:704:0:8") < filt.index("[vcat]"),
                        "去黑边必须在装画布之前（crop 在段内、画布在 [vcat] 之后）")
        self.assertEqual(maps, ["-map", "[vout]"])

    def test_crop_injected_before_segment_effects(self):
        # 去黑边 crop 在逐段效果（如 mute/淡入淡出）之前：先把源黑边裁掉、效果再作用于干净画面
        filt, _ = screencut.build_concat_filter([(0.0, 5.0, ["mute"])], True, crop=(1280, 704, 0, 8))
        seg = filt.split("[v0]")[0]
        self.assertIn("setpts=PTS-STARTPTS,crop=1280:704:0:8", seg,
                      "crop 紧跟 setpts、排在逐段视觉效果之前")

    def test_no_speed_is_byte_for_byte_unchanged(self):
        # 没挂 speed（含 autocut 的 2 元组、或挂了别的效果但无 speed）→ 段链里绝不冒出第二记 setpts=PTS/ 或 atempo（零回归）
        base, _ = screencut.build_concat_filter([(0.0, 5.0), (10.0, 15.0)], True)
        self.assertNotIn("PTS/", base)
        self.assertNotIn("atempo", base)
        withfx, _ = screencut.build_concat_filter([(0.0, 5.0, [{"type": "mute"}])], True)
        self.assertNotIn("PTS/", withfx)
        self.assertNotIn("atempo", withfx)

    def test_speed_injected_after_setpts_zero_video_and_audio(self):
        # 变速 2×：视频 setpts 归零后紧接 setpts=PTS/2、音频接 atempo（同步变速且保持音调）
        filt, _ = screencut.build_concat_filter([(0.0, 6.0, [{"type": "speed", "params": {"rate": 2}}])], True)
        self.assertIn("[0:v]trim=start=0.000:end=6.000,setpts=PTS-STARTPTS,setpts=PTS/2.000000[v0]", filt)
        self.assertIn("atempo=2.000000", filt)

    def test_speed_slow_video_only_no_atempo(self):
        # 0.5× 慢放·无声：视频 setpts=PTS/0.5、绝不冒出 atempo（无音轨自然没音频链）
        filt, _ = screencut.build_concat_filter([(0.0, 4.0, [{"type": "speed", "params": {"rate": 0.5}}])], False)
        self.assertIn("setpts=PTS/0.500000", filt)
        self.assertNotIn("atempo", filt)

    def test_speed_precedes_fade_and_fade_uses_post_speed_duration(self):
        # 变速 + 首尾淡入淡出同挂一段：setpts=PTS/rate 排在 fade 之前；fade 淡出落点按「变速后」段长(源8s÷2=4s)算，不是原始 8s
        filt, _ = screencut.build_concat_filter(
            [(0.0, 8.0, [{"type": "speed", "params": {"rate": 2}}, {"type": "fade"}])], False)
        seg = filt.split("[v0]")[0]
        self.assertTrue(seg.index("setpts=PTS/2.000000") < seg.index("fade="),
                        "变速的 setpts 必须排在 fade 之前")
        d = screencut._fade_duration_for(4.0)
        self.assertIn(f"fade=t=out:st={4.0 - d:.3f}", seg,
                      "淡出落在变速后段尾(4s)——证明 seg_effect_filters 收到的是变速后时长")
        self.assertNotIn(f"fade=t=out:st={8.0 - d:.3f}", seg)  # 绝不用原始 8s（那是没对齐变速的旧错法）

    def test_speed_stacks_with_crop_and_canvas(self):
        # 变速 + 去黑边 + 画布三者同开：段内顺序 trim→setpts归零→crop→变速；画布滤镜仍在 [vcat] 之后
        filt, _ = screencut.build_concat_filter(
            [(0.0, 6.0, [{"type": "speed", "params": {"rate": 2}}])], False,
            canvas={"width": 720, "height": 1280, "fit": "contain"}, crop=(1280, 704, 0, 8))
        seg = filt.split("[v0]")[0]
        self.assertTrue(seg.index("crop=1280:704:0:8") < seg.index("setpts=PTS/2.000000"),
                        "去黑边 crop 紧跟归零 setpts、排在变速之前")
        self.assertIn("[vcat]scale=720:1280", filt)  # 画布仍在 concat 之后

    def test_no_freeze_is_byte_for_byte_unchanged(self):
        # 没挂 freeze（含 autocut 的 2 元组、或挂了别的效果但无 freeze）→ 段链里绝不冒出 tpad/apad（零回归）
        base, _ = screencut.build_concat_filter([(0.0, 5.0), (10.0, 15.0)], True)
        self.assertNotIn("tpad", base)
        self.assertNotIn("apad", base)
        withfx, _ = screencut.build_concat_filter([(0.0, 5.0, [{"type": "mute"}])], True)
        self.assertNotIn("tpad", withfx)
        self.assertNotIn("apad", withfx)

    def test_freeze_injected_at_tail_video_and_audio(self):
        # 定格结尾：视频链尾追加 tpad=stop_mode=clone（克隆末帧多停）·音频链尾补等长静音 apad（默认停 2 秒）
        filt, _ = screencut.build_concat_filter([(0.0, 6.0, [{"type": "freeze"}])], True)
        self.assertIn("tpad=stop_mode=clone:stop_duration=2.000", filt)
        self.assertIn("apad=pad_dur=2.000", filt)

    def test_freeze_custom_hold_no_audio_no_apad(self):
        # 自定义定格秒数·无声：视频 tpad 用自定义 hold、绝不冒出 apad（无音轨自然没音频链）
        filt, _ = screencut.build_concat_filter([(0.0, 4.0, [{"type": "freeze", "params": {"hold": 3.5}}])], False)
        self.assertIn("tpad=stop_mode=clone:stop_duration=3.500", filt)
        self.assertNotIn("apad", filt)

    def test_freeze_is_last_in_video_chain_after_effects(self):
        # 定格 tpad 必须排在画面效果(如锐化)之后——克隆的是「效果作用后」的末帧、且延长落在段链最尾
        filt, _ = screencut.build_concat_filter(
            [(0.0, 6.0, [{"type": "sharpen"}, {"type": "freeze"}])], False)
        seg = filt.split("[v0]")[0]
        self.assertTrue(seg.index("unsharp") < seg.index("tpad="),
                        "定格 tpad 必须排在画面效果之后（在段链最尾延长本段）")

    def test_freeze_stacks_with_speed(self):
        # 变速 + 定格同挂一段：变速 setpts 在前、定格 tpad 在最尾（先压/拉时间轴、再在尾巴上克隆末帧多停）
        filt, _ = screencut.build_concat_filter(
            [(0.0, 6.0, [{"type": "speed", "params": {"rate": 2}}, {"type": "freeze", "params": {"hold": 1.5}}])], True)
        seg = filt.split("[v0]")[0]
        self.assertTrue(seg.index("setpts=PTS/2.000000") < seg.index("tpad="),
                        "变速 setpts 排在定格 tpad 之前")
        self.assertIn("tpad=stop_mode=clone:stop_duration=1.500", seg)
        self.assertIn("apad=pad_dur=1.500", filt)

    def test_no_boomerang_is_byte_for_byte_unchanged(self):
        # 没挂 boomerang（含 autocut 的 2 元组、或挂了别的效果但无 boomerang）→ 段链里绝不冒出 split/reverse（零回归）
        base, _ = screencut.build_concat_filter([(0.0, 5.0), (10.0, 15.0)], True)
        self.assertNotIn("split", base)
        self.assertNotIn("reverse", base)
        withfx, _ = screencut.build_concat_filter([(0.0, 5.0, [{"type": "mute"}])], True)
        self.assertNotIn("split", withfx)
        self.assertNotIn("reverse", withfx)

    def test_boomerang_split_reverse_concat_video_and_audio(self):
        # 来回循环：本段内容 split→一路 reverse→concat 正放接倒放；音频 asplit→areverse→concat 得等长 2× 再 volume=0 抹静音（倒放声是鬼畜音·统一静音）
        filt, _ = screencut.build_concat_filter([(0.0, 6.0, [{"type": "boomerang"}])], True)
        self.assertIn("[bmc0]split[bmf0][bmb0]", filt)
        self.assertIn("[bmb0]reverse[bmr0]", filt)
        self.assertIn("[bmf0][bmr0]concat=n=2:v=1:a=0[v0]", filt)
        self.assertIn("[bmac0]asplit[bmaf0][bmab0]", filt)
        self.assertIn("[bmab0]areverse[bmar0]", filt)
        self.assertIn("[bmaf0][bmar0]concat=n=2:v=0:a=1,volume=0[a0]", filt)

    def test_boomerang_video_only_no_audio_graph(self):
        # 无声源：只有画面的 split/reverse/concat、绝不冒出音频那套 asplit/areverse/volume=0（无音轨自然没音频链）
        filt, _ = screencut.build_concat_filter([(0.0, 6.0, [{"type": "boomerang"}])], False)
        self.assertIn("[bmc0]split[bmf0][bmb0]", filt)
        self.assertIn("[bmf0][bmr0]concat=n=2:v=1:a=0[v0]", filt)
        self.assertNotIn("asplit", filt)
        self.assertNotIn("areverse", filt)
        self.assertNotIn("volume=0", filt)

    def test_boomerang_content_is_pre_boomerang_chain(self):
        # 「本段内容」= trim 归零 → 变速 → 画面效果，落到中转标签 [bmc0]（正放接倒放的正是这段处理后的内容·顺序 变速→来回循环）
        filt, _ = screencut.build_concat_filter(
            [(0.0, 6.0, [{"type": "speed", "params": {"rate": 2}}, {"type": "boomerang"}])], True)
        self.assertIn("[0:v]trim=start=0.000:end=6.000,setpts=PTS-STARTPTS,setpts=PTS/2.000000[bmc0]", filt)
        # 音频内容先 atempo 变速再进来回循环（保证倒放段与画面等长·静音后长度仍严丝合缝）
        self.assertIn("atempo=2.000000[bmac0]", filt)

    def test_boomerang_then_freeze_tail_after_concat(self):
        # 来回循环 + 定格同挂一段：定格 tpad 必须接在来回循环 concat 之后（克隆的是「正放接倒放」之后的末帧·合成顺序 来回循环→定格）
        filt, _ = screencut.build_concat_filter(
            [(0.0, 6.0, [{"type": "boomerang"}, {"type": "freeze", "params": {"hold": 1.5}}])], True)
        self.assertIn("[bmf0][bmr0]concat=n=2:v=1:a=0,tpad=stop_mode=clone:stop_duration=1.500[v0]", filt)
        self.assertIn("[bmaf0][bmar0]concat=n=2:v=0:a=1,volume=0,apad=pad_dur=1.500[a0]", filt)

    def test_boomerang_segment_count_unchanged(self):
        # 来回循环只在「段内」翻倍·绝不改总段数：两段各挂来回循环，末尾 concat 仍 n=2（每段照旧只出一个 [v{i}]/[a{i}]，标签独立不撞）
        filt, _ = screencut.build_concat_filter(
            [(0.0, 5.0, [{"type": "boomerang"}]), (10.0, 15.0, [{"type": "boomerang"}])], True)
        self.assertIn("[v0][a0][v1][a1]concat=n=2:v=1:a=1[vout][aout]", filt)
        self.assertIn("[bmc1]split[bmf1][bmb1]", filt)


class TestBoomerangChunkedReverse(unittest.TestCase):
    """★S-02（2026-09-12 审查发现）：整段 reverse 把全段解码帧缓存进内存——「先挂短段再拖长」就绕过前端 30s 闸，
    引擎侧零纵深。两全解＝分块反转（逐块倒放+按块反序拼接，与整段倒放数学恒等、内存只吃一块）。
    钉死：≤30s 逐字节零回归 / >30s 走分块 / 变速后的输出时长才是切块口径 / 音画同块同轴。"""

    def test_short_segment_stays_single_reverse_byte_exact(self):
        # 6s 段：照旧单路 reverse（零回归·与既有测试同形互证）
        filt, _ = screencut.build_concat_filter([(0.0, 6.0, [{"type": "boomerang"}])], True)
        self.assertIn("[bmb0]reverse[bmr0]", filt)
        self.assertNotIn("split=", filt.replace("[bmc0]split[bmf0][bmb0]", ""), "短段绝不冒出分块 split=k")
        self.assertNotIn("bmc0x", filt)

    def test_boundary_30s_whole_30_1_chunked(self):
        # 恰 30s → 整段（零回归边界）；30.1s → 分块
        whole, _ = screencut.build_concat_filter([(0.0, 30.0, [{"type": "boomerang"}])], True)
        self.assertIn("[bmb0]reverse[bmr0]", whole)
        over, _ = screencut.build_concat_filter([(0.0, 30.1, [{"type": "boomerang"}])], True)
        self.assertNotIn("[bmb0]reverse[bmr0]", over, "超过 30s 绝不再整段 reverse（内存无界那套）")
        self.assertIn("[bmb0]split=11", over, "30.1s / 3s → 11 块")

    def test_long_segment_chunked_structure_and_order(self):
        # 75s 段 → 25 块；逐块 trim→归零→reverse；concat 按块**反序**（倒序拼接＝整段倒放）
        filt, _ = screencut.build_concat_filter([(0.0, 75.0, [{"type": "boomerang"}])], True)
        self.assertIn("[bmb0]split=25", filt)
        self.assertIn("[bmc0x0]trim=start=0.000:end=3.000,setpts=PTS-STARTPTS,reverse[bmr0x0]", filt)
        self.assertIn("[bmc0x24]trim=start=72.000:end=75.000,setpts=PTS-STARTPTS,reverse[bmr0x24]", filt)
        # 反序拼接的 concat：第 24 块在最前、第 0 块在最后
        rev_concat = "[bmr0x24]" + "".join(f"[bmr0x{j}]" for j in range(23, -1, -1)) + "concat=n=25:v=1:a=0[bmr0]"
        self.assertIn(rev_concat, filt, "块必须反序拼（c24..c0），否则不是整段倒放")
        # 正放接倒放照旧
        self.assertIn("[bmf0][bmr0]concat=n=2:v=1:a=0[v0]", filt)

    def test_audio_chunked_symmetrically_same_axis(self):
        # 音频同轴同块（asplit=25/atrim/areverse/反序 concat a=1）——音画长度严丝合缝
        filt, _ = screencut.build_concat_filter([(0.0, 75.0, [{"type": "boomerang"}])], True)
        self.assertIn("[bmab0]asplit=25", filt)
        self.assertIn("[bmac0x0]atrim=start=0.000:end=3.000,asetpts=PTS-STARTPTS,areverse[bmar0x0]", filt)
        rev_concat_a = "[bmar0x24]" + "".join(f"[bmar0x{j}]" for j in range(23, -1, -1)) + "concat=n=25:v=0:a=1[bmar0]"
        self.assertIn(rev_concat_a, filt, "音频块同样反序拼")
        self.assertIn("[bmaf0][bmar0]concat=n=2:v=0:a=1,volume=0[a0]", filt, "倒放段照旧静音收尾")

    def test_speed_axis_is_the_chunking_ruler(self):
        # 切块按**变速后的输出时长**：0-70s 挂 2× → 输出 35s → 分块；0-50s 挂 2× → 输出 25s → 整段零回归
        over, _ = screencut.build_concat_filter(
            [(0.0, 70.0, [{"type": "speed", "params": {"rate": 2}}, {"type": "boomerang"}])], True)
        self.assertIn("[bmb0]split=12", over, "70s/2=35s → ceil(35/3)=12 块")
        under, _ = screencut.build_concat_filter(
            [(0.0, 50.0, [{"type": "speed", "params": {"rate": 2}}, {"type": "boomerang"}])], True)
        self.assertIn("[bmb0]reverse[bmr0]", under, "50s/2=25s ≤30s → 整段 reverse 零回归")

    def test_chunked_still_plays_forward_then_backward_with_freeze(self):
        # 分块 + 定格叠加：定格照旧接在正放接倒放之后（合成顺序不变）
        filt, _ = screencut.build_concat_filter(
            [(0.0, 40.0, [{"type": "boomerang"}, {"type": "freeze", "params": {"hold": 1.5}}])], True)
        self.assertIn("[bmf0][bmr0]concat=n=2:v=1:a=0,tpad=stop_mode=clone:stop_duration=1.500[v0]", filt)


@unittest.skipUnless(screencut.ffmpeg_usable(screencut._ffmpeg_bin()),
                     "本机没有可用 ffmpeg，跳过分块反转真机端到端（字符串门禁已全覆盖）")
class TestBoomerangChunkedRealFfmpeg(unittest.TestCase):
    """真机实证：造一个 32s 的源（>30s 阈值），真跑导出一遍挂 boomerang 的段——
    成片时长必须 ≈2× 源（正放+倒放真出来了，不是 filter 串看着像）；且分块图谱 ffmpeg 真吃得下。"""

    @classmethod
    def setUpClass(cls):
        import tempfile
        import subprocess
        cls._ff = screencut._ffmpeg_bin()
        cls._dir = tempfile.mkdtemp(prefix="owl_boom_chunk_")
        cls._src = os.path.join(cls._dir, "in32.mp4")  # 320x240 · 30fps · 32s · 无声（小帧快走·渲染不吃力）
        subprocess.run([cls._ff, "-y", "-hide_banner",
                        "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=32",
                        "-pix_fmt", "yuv420p", cls._src],
                       capture_output=True, timeout=180, check=True)

    @classmethod
    def tearDownClass(cls):
        import shutil
        shutil.rmtree(cls._dir, ignore_errors=True)

    def test_long_segment_boomerang_real_render_doubles_duration(self):
        out = os.path.join(self._dir, "out.mp4")
        ok = screencut.render_keep_segments(self._ff, self._src, [(0.0, 32.0, [{"type": "boomerang"}])], out, False)
        self.assertTrue(ok, "分块反转图谱 ffmpeg 必须真吃得下（渲染成功）")
        self.assertTrue(os.path.isfile(out) and os.path.getsize(out) > 0)
        dur, _ = screencut.probe(self._ff, out)
        self.assertAlmostEqual(dur, 64.0, delta=2.0, msg="成片时长≈2×源（正放+倒放都真在成片里）")


class TestSegOutputDuration(unittest.TestCase):
    """段输出时长纯函数（与前端 clipOutputDuration、与 build_concat_filter 逐段实际产出同一条公式·三处分毫不差）。"""

    def test_plain_segment_is_source_length(self):
        self.assertAlmostEqual(screencut._seg_output_duration(2.0, 8.0, []), 6.0)
        self.assertAlmostEqual(screencut._seg_output_duration(0.0, 5.0, None), 5.0)

    def test_speed_compresses(self):
        # 2× → 段长压一半；0.5× → 拉长一倍
        self.assertAlmostEqual(screencut._seg_output_duration(0.0, 6.0, [{"type": "speed", "params": {"rate": 2}}]), 3.0)
        self.assertAlmostEqual(screencut._seg_output_duration(0.0, 4.0, [{"type": "speed", "params": {"rate": 0.5}}]), 8.0)

    def test_boomerang_doubles(self):
        self.assertAlmostEqual(screencut._seg_output_duration(0.0, 5.0, [{"type": "boomerang"}]), 10.0)

    def test_freeze_adds_hold(self):
        self.assertAlmostEqual(screencut._seg_output_duration(0.0, 5.0, [{"type": "freeze", "params": {"hold": 2}}]), 7.0)

    def test_all_stack_speed_then_boomerang_then_freeze(self):
        # 源 6s ÷2 变速 = 3s，来回循环翻倍 = 6s，定格尾 +1.5s = 7.5s（与 build_concat_filter 合成顺序一致）
        eff = [{"type": "speed", "params": {"rate": 2}}, {"type": "boomerang"}, {"type": "freeze", "params": {"hold": 1.5}}]
        self.assertAlmostEqual(screencut._seg_output_duration(0.0, 6.0, eff), 7.5)


class TestMultiConcatFilter(unittest.TestCase):
    """多素材拼接 filter 串（build_multi_concat_filter）——把取自**多个不同素材**的段归一到同一画布再 concat。
    与单素材 build_concat_filter 并行、共用同一份逐段纯核（_seg_video_parts/_seg_audio_parts），额外做：逐段装画布 + 无音轨素材补静音 + 逐段 aformat。"""

    _CANVAS = {"width": 720, "height": 1280, "fit": "contain"}

    def test_two_sources_video_and_audio(self):
        # 两素材各出一段：视频取 [0:v]/[1:v]、都归一到画布出 [vn0]/[vn1]；两素材都有声 → 各出 [an0]/[an1]；末尾 concat 配对
        filt, maps = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0), (1, 2.0, 8.0)], [True, True], self._CANVAS)
        self.assertIn("[0:v]trim=start=0.000:end=5.000,setpts=PTS-STARTPTS[vseg0]", filt)
        self.assertIn("[1:v]trim=start=2.000:end=8.000,setpts=PTS-STARTPTS[vseg1]", filt)
        self.assertIn("[vseg0]scale=720:1280:force_original_aspect_ratio=decrease:force_divisible_by=2,"
                      "pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30,format=yuv420p[vn0]", filt)
        self.assertIn("[0:a]atrim=start=0.000:end=5.000,asetpts=PTS-STARTPTS[araw0]", filt)
        self.assertIn("[1:a]atrim=start=2.000:end=8.000,asetpts=PTS-STARTPTS[araw1]", filt)
        self.assertIn("[araw0]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[an0]", filt)
        self.assertIn("[vn0][an0][vn1][an1]concat=n=2:v=1:a=1[vout][aout]", filt)
        self.assertEqual(maps, ["-map", "[vout]", "-map", "[aout]"])

    def test_source_index_selects_input(self):
        # 段取自哪个素材由 p 决定：都取素材 2 → 视频/音频都来自 [2:v]/[2:a]（绝不写死 [0:…]）
        filt, _ = screencut.build_multi_concat_filter(
            [(2, 0.0, 3.0)], [False, False, True], self._CANVAS)
        self.assertIn("[2:v]trim=start=0.000:end=3.000", filt)
        self.assertIn("[2:a]atrim=start=0.000:end=3.000", filt)

    def test_audioless_source_gets_silence(self):
        # 某素材无音轨（但别的素材有声 → 整片得有音轨）：该段合成等长静音 anullsrc（长度＝段输出时长 6.0s）再 aformat 归一
        filt, maps = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0), (1, 2.0, 8.0)], [True, False], self._CANVAS)
        self.assertIn("[0:a]atrim=start=0.000:end=5.000,asetpts=PTS-STARTPTS[araw0]", filt)  # 有声那段照旧取真音轨
        self.assertIn("anullsrc=r=44100:cl=stereo,atrim=duration=6.000,asetpts=PTS-STARTPTS[araw1]", filt)  # 无声那段补 6s 静音
        self.assertIn("[araw1]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[an1]", filt)
        self.assertIn("[vn0][an0][vn1][an1]concat=n=2:v=1:a=1[vout][aout]", filt)
        self.assertEqual(maps, ["-map", "[vout]", "-map", "[aout]"])

    def test_silence_matches_segment_output_duration(self):
        # 无声段挂了变速 2×：视频段输出 3s，合成静音也必须是 3s（音画严丝合缝·靠 _seg_output_duration 算准）
        filt, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 6.0, [{"type": "speed", "params": {"rate": 2}}])], [False], self._CANVAS)
        # 没有任何素材有声 → 纯视频输出，压根不补静音
        self.assertNotIn("anullsrc", filt)
        self.assertNotIn("aformat", filt)
        # 反证：有别的素材带声时，无声变速段的静音才按段输出时长 3.0s 补
        filt2, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 6.0, [{"type": "speed", "params": {"rate": 2}}]), (1, 0.0, 2.0)], [False, True], self._CANVAS)
        self.assertIn("anullsrc=r=44100:cl=stereo,atrim=duration=3.000,asetpts=PTS-STARTPTS[araw0]", filt2)

    def test_all_sources_muted_yields_video_only(self):
        # 全部素材都无音轨 → 纯视频输出（a=0）·绝不硬造空音轨、绝不补一堆没意义的静音
        filt, maps = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0), (1, 0.0, 3.0)], [False, False], self._CANVAS)
        self.assertNotIn("anullsrc", filt)
        self.assertNotIn("aformat", filt)
        self.assertNotIn("[a", filt)  # 没有任何音频标签
        self.assertIn("[vn0][vn1]concat=n=2:v=1:a=0[vout]", filt)
        self.assertEqual(maps, ["-map", "[vout]"])

    def test_shared_per_segment_effects_pass_through(self):
        # 逐段效果（变速/画面/声音）走的是与单素材同一份纯核：变速 2× 段同样 setpts=PTS/2 + atempo（证明共用 _seg_video_parts/_seg_audio_parts）
        filt, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 6.0, [{"type": "speed", "params": {"rate": 2}}, {"type": "mute"}])], [True], self._CANVAS)
        self.assertIn("[0:v]trim=start=0.000:end=6.000,setpts=PTS-STARTPTS,setpts=PTS/2.000000[vseg0]", filt)
        self.assertIn("atempo=2.000000", filt)
        self.assertIn("volume=0", filt)  # mute 效果同样透传

    def test_boomerang_segment_still_single_output_pair(self):
        # 多素材里某段来回循环：段内 split/reverse 照旧（走共用纯核），但仍只产一对 [vn0]/[an0]·总段数不变
        filt, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0, [{"type": "boomerang"}])], [True], self._CANVAS)
        self.assertIn("[bmc0]split[bmf0][bmb0]", filt)
        self.assertIn("[bmf0][bmr0]concat=n=2:v=1:a=0[vseg0]", filt)  # 段内来回循环落到 [vseg0]
        self.assertIn("[vseg0]scale=720:1280", filt)                  # 再整段装画布
        self.assertIn("[vn0][an0]concat=n=1:v=1:a=1[vout][aout]", filt)

    def test_canvas_cover_fit_per_segment(self):
        filt, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0)], [False], {"width": 1080, "height": 1080, "fit": "cover"})
        self.assertIn("[vseg0]scale=1080:1080:force_original_aspect_ratio=increase:"
                      "force_divisible_by=2,crop=1080:1080,setsar=1,fps=30,format=yuv420p[vn0]", filt)

    def test_canvas_blur_fit_labels_are_segment_scoped(self):
        # blur 逐段铺底：私有标签都带段号（cbz0a/cbzbg0 …、cbz1a/cbzbg1 …）·两段并存绝不撞名（否则 ffmpeg 报标签重复直接炸）
        filt, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0), (1, 0.0, 3.0)], [False, False], {"width": 720, "height": 1280, "fit": "blur"})
        self.assertIn("[vseg0]split[cbz0a][cbz0b]", filt)
        self.assertIn("[cbzbg0][cbzfg0]overlay=(W-w)/2:(H-h)/2,setsar=1,fps=30,format=yuv420p[vn0]", filt)
        self.assertIn("[vseg1]split[cbz1a][cbz1b]", filt)
        self.assertIn("[cbzbg1][cbzfg1]overlay=(W-w)/2:(H-h)/2,setsar=1,fps=30,format=yuv420p[vn1]", filt)
        # 段号隔离的硬证：cbzbg0 与 cbzbg1 各出现一次、绝不共用
        self.assertEqual(filt.count("[cbzbg0]"), 2)  # 定义一次 + 引用一次
        self.assertEqual(filt.count("[cbzbg1]"), 2)

    def test_unknown_fit_falls_back_to_contain(self):
        filt, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0)], [False], {"width": 720, "height": 1280, "fit": "bogus"})
        self.assertIn("pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=black", filt)  # 认不得的 fit → contain 兜底

    def test_boxed_base_segment_scales_into_box_over_black(self):
        # 底轨这段被拖成画中画小窗（W6·5 元第 5 位 box {x,y,w,h} 归一）：拉伸填满归一框 scale=bw:bh（不保比例·与叠加层 objectFit:fill 同口径）→ pad 到画布·四周留黑。
        #   720×1280 画布 + 框 {0.1,0.1,0.5,0.5}：bw=round(.5*720)=360、bh=round(.5*1280)=640、bx=round(.1*720)=72、by=round(.1*1280)=128。
        filt, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0, [], {"x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5})], [False], self._CANVAS)
        self.assertIn("[vseg0]scale=360:640,pad=720:1280:72:128:color=black,setsar=1,fps=30,format=yuv420p[vn0]", filt)
        self.assertNotIn("force_original_aspect_ratio", filt)  # 走的是拉伸填框·绝不是等比装框（否则就不是「像画中画一样」自由拉伸盒了）

    def test_no_box_multi_is_byte_for_byte_unchanged(self):
        # 没框（3 元 / 4 元·老工程或没拖过）→ 与拖框功能上线前一字不差（零回归）：照旧等比装框补黑边。
        a, _ = screencut.build_multi_concat_filter([(0, 0.0, 5.0)], [False], self._CANVAS)
        b, _ = screencut.build_multi_concat_filter([(0, 0.0, 5.0, [])], [False], self._CANVAS)
        self.assertEqual(a, b)
        self.assertIn("[vseg0]scale=720:1280:force_original_aspect_ratio=decrease:force_divisible_by=2,"
                      "pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30,format=yuv420p[vn0]", a)

    def test_enlarged_base_segment_zooms_and_crops_to_canvas(self):
        # 底轨这段被四角拖大到**超出画布**（放大看局部细节·用户 2026-07-18）：框 1.5 倍居中 {x:-0.25,y:-0.25,w:1.5,h:1.5}。
        #   720×1280 画布：scale 到框大小 1080×1920 → crop 出画布这扇窗口（正中 720×1280·偏移 180,320）→ pad 回原位（0,0·恰好铺满无黑边）。
        #   ＝把画面放大 1.5 倍、只看正中那块；超出画布的四周被裁掉（与预览舞台 overflow:hidden 同口径·所见即所得）。
        filt, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0, [], {"x": -0.25, "y": -0.25, "w": 1.5, "h": 1.5})], [False], self._CANVAS)
        self.assertIn("[vseg0]scale=1080:1920,crop=720:1280:180:320,pad=720:1280:0:0:color=black,"
                      "setsar=1,fps=30,format=yuv420p[vn0]", filt)
        self.assertNotIn("force_original_aspect_ratio", filt)  # 放大裁局部·不是等比装框

    def test_enlarged_base_segment_pans_by_position(self):
        # 放大后拖动改 x/y ＝ 平移选看哪块局部：把框往左上推到底 {x:-0.5,y:-0.5,w:1.5,h:1.5} → 看到的是画面右下那块（crop 偏移 360,640）。
        #   证明「放大 + 拖动」真能选看不同局部（crop 偏移随 x/y 变），且画布恒被盖满（pad 仍 0,0 无黑边）。
        filt, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0, [], {"x": -0.5, "y": -0.5, "w": 1.5, "h": 1.5})], [False], self._CANVAS)
        self.assertIn("[vseg0]scale=1080:1920,crop=720:1280:360:640,pad=720:1280:0:0:color=black,"
                      "setsar=1,fps=30,format=yuv420p[vn0]", filt)

    def test_enlarged_one_axis_zooms_that_axis_letterboxes_other(self):
        # 只一轴放大（宽 1.5 倍越界·高 0.5 占半屏留黑）{x:-0.25,y:0.1,w:1.5,h:0.5}：横向裁（scale 宽 1080·crop 720 偏移 180）、纵向补黑（pad 到 y=128）。
        filt, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0, [], {"x": -0.25, "y": 0.1, "w": 1.5, "h": 0.5})], [False], self._CANVAS)
        self.assertIn("[vseg0]scale=1080:640,crop=720:640:180:0,pad=720:1280:0:128:color=black,"
                      "setsar=1,fps=30,format=yuv420p[vn0]", filt)

    def test_boxed_base_keeps_poster_backdrop(self):
        # 用户 2026-07-18：把底轨主视频拖成画中画框（缩小/改位）后，之前生成的智能海报要**照旧衬在其后当背景**（不再一拖框海报就整片消失）。
        # 海报照旧 split 成 n 份·带框那段把画面 overlay 到自己那份海报上（框外露海报）、没框那段照旧居中叠海报——
        # 每份 [pbg{i}] 都被消费掉、split 份数与用海报的段数恒相等（绝不会「份数 vs 用海报段数」对不上炸 filtergraph）。
        filt, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0, [], {"x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}), (1, 0.0, 3.0)],
            [False, False], self._CANVAS, poster_input=2)  # 画布 720×1280·框 360×640@(72,128)
        self.assertIn("split=2[pbg0][pbg1]", filt)  # 海报仍 split 成 2 份（每段各一份·不再弃用）
        # 带框那段（segment 0）：画面缩到框大小 overlay 到自己那份海报的框位（框外露海报·不再补黑边）
        self.assertIn("[vseg0]scale=360:640,setsar=1[cfz0];[pbg0][cfz0]overlay=72:128:shortest=1,"
                      "setsar=1,fps=30,format=yuv420p[vn0]", filt)
        self.assertNotIn("pad=720:1280:72:128:color=black", filt)  # 框那段不再补黑边（改露海报）
        # 没框那段（segment 1）：照旧居中叠到自己那份海报（与旧口径一致）
        self.assertIn("[pbg1][cfz1]overlay=(W-w)/2:(H-h)/2:shortest=1", filt)
        # 反证一：两段都不带框时·海报照旧 split 垫底（证明拖框那段也进了海报流·非别的原因）
        filt2, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0), (1, 0.0, 3.0)], [False, False], self._CANVAS, poster_input=2)
        self.assertIn("split=2[pbg0][pbg1]", filt2)
        # 反证二：没配海报（poster_input=None）时·带框那段照旧补黑边（零回归·没海报就没得露）
        filt3, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0, [], {"x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}), (1, 0.0, 3.0)],
            [False, False], self._CANVAS)
        self.assertIn("[vseg0]scale=360:640,pad=720:1280:72:128:color=black,"
                      "setsar=1,fps=30,format=yuv420p[vn0]", filt3)
        self.assertNotIn("[pbg0]", filt3)  # 没配海报就没有海报垫底标签

    def test_missing_or_invalid_canvas_raises(self):
        # 多素材没有画布就没有正确的归一目标 → 抛 ValueError（宁可当场失败也绝不产歪 filtergraph 假装能拼）
        for bad in [None, {}, {"width": 0, "height": 100}, {"width": 100, "height": 0}, {"width": "x", "height": 1}]:
            with self.assertRaises(ValueError):
                screencut.build_multi_concat_filter([(0, 0.0, 5.0)], [True], bad)

    def test_effects_optional_three_tuple(self):
        # keeps 项可省略 effects（3 元组 (p,s,e)）：等同无效果·绝不抛
        filt, _ = screencut.build_multi_concat_filter([(0, 0.0, 5.0)], [True], self._CANVAS)
        self.assertIn("[0:v]trim=start=0.000:end=5.000,setpts=PTS-STARTPTS[vseg0]", filt)
        self.assertNotIn("PTS/", filt)  # 无变速
        self.assertNotIn("tpad", filt)  # 无定格

    def test_poster_backing_contain_splits_and_overlays_per_segment(self):
        # 智能海报垫底（仅 contain·唯有黑边留白才露得出海报）：海报输入按 cover 铺满画布→split 成 N 份·逐段各叠一份当底。
        # poster_input=2（第 3 个 -i 是海报）·两段 → split=2[pbg0][pbg1]，每段 contain 分支改用 overlay(shortest=1) 垫海报而非补黑边。
        filt, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0), (1, 0.0, 3.0)], [False, False], self._CANVAS, poster_input=2)
        # 海报铺满画布(cover=increase+crop)→split 成 2 份·段号隔离
        self.assertIn("[2:v]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,"
                      "setsar=1,fps=30,format=yuv420p,split=2[pbg0][pbg1]", filt)
        # 每段：画面缩到内容尺寸→overlay 到海报段中心·shortest=1（海报够长绝不把段拉长）→再统一帧属性
        self.assertIn("[vseg0]scale=720:1280:force_original_aspect_ratio=decrease:force_divisible_by=2,"
                      "setsar=1[cfz0];[pbg0][cfz0]overlay=(W-w)/2:(H-h)/2:shortest=1,"
                      "setsar=1,fps=30,format=yuv420p[vn0]", filt)
        self.assertIn("[pbg1][cfz1]overlay=(W-w)/2:(H-h)/2:shortest=1,"
                      "setsar=1,fps=30,format=yuv420p[vn1]", filt)
        # 有海报时 contain 分支绝不再补黑边（原黑边处改露海报）
        self.assertNotIn("color=black", filt)
        # 段号隔离硬证：pbg0/pbg1 各出现两次（split 定义处 1 次 + 各自段引用 1 次）·绝不共用
        self.assertEqual(filt.count("[pbg0]"), 2)
        self.assertEqual(filt.count("[pbg1]"), 2)

    def test_poster_ignored_on_cover_and_blur(self):
        # cover/blur 天生铺满画布无黑边·海报无处可露 → 不接海报（照常铺满·绝不引入 pbg 标签·海报输入压根不进 filtergraph）
        for fit in ("cover", "blur"):
            filt, _ = screencut.build_multi_concat_filter(
                [(0, 0.0, 5.0)], [False], {"width": 720, "height": 1280, "fit": fit}, poster_input=2)
            self.assertNotIn("pbg", filt, fit)
            self.assertNotIn("[2:v]scale", filt, fit)  # 海报输入不被引用
            self.assertNotIn("shortest=1", filt, fit)

    def test_poster_none_is_zero_regression(self):
        # 不给海报（默认 None）→ contain 照旧补黑边·绝无 pbg 标签、绝无 shortest（没配海报的导出一字不差）
        filt, _ = screencut.build_multi_concat_filter([(0, 0.0, 5.0)], [False], self._CANVAS)
        self.assertIn("pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=black", filt)
        self.assertNotIn("pbg", filt)
        self.assertNotIn("shortest=1", filt)

    def test_poster_out_of_range_or_empty_keeps_no_split(self):
        # 越界海报下标当没配（照旧补黑边）；keeps 为空(n=0)绝不产 split（split=0 是非法 filtergraph·n>0 闸挡住）
        filt_neg, _ = screencut.build_multi_concat_filter(
            [(0, 0.0, 5.0)], [False], self._CANVAS, poster_input=-1)
        self.assertNotIn("pbg", filt_neg)
        self.assertIn("color=black", filt_neg)
        filt_empty, _ = screencut.build_multi_concat_filter([], [], self._CANVAS, poster_input=2)
        self.assertNotIn("pbg", filt_empty)
        self.assertNotIn("split=0", filt_empty)


class TestOverlayParts(unittest.TestCase):
    """叠加层（画中画）条目归一化 _overlay_parts——恒返回十一元组 (source,s,e,t,x,y,w,h,effects,rotate,opacity)，dict 与序列两种入参同义。
    旋转缺省 0、不透明度缺省 1（不是 0·缺省当 0 会让老工程叠加层全透明隐形＝毁灭性回归）。"""

    def test_dict_and_sequence_are_equivalent(self):
        # 前端 JSON 传 dict、内部也接受序列——两种写法归一成同一个十一元组（同一逻辑一处·绝不各认一套）；没给旋转/不透明度＝缺省 0/1
        d = screencut._overlay_parts(
            {"source": 2, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35})
        seq = screencut._overlay_parts((2, 1.0, 4.0, 2.0, 0.6, 0.05, 0.35, 0.35))
        self.assertEqual(d, (2, 1.0, 4.0, 2.0, 0.6, 0.05, 0.35, 0.35, [], 0.0, 1.0))
        self.assertEqual(d, seq)

    def test_effects_optional_and_defaults(self):
        # effects 可省（默认空·v1 叠加层不接段效果）；缺字段一律安全兜底 0（由上层夹紧·本函数只做形状归一）；旋转缺省 0、不透明度缺省 1
        self.assertEqual(screencut._overlay_parts({}),
                         (0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, [], 0.0, 1.0))
        got = screencut._overlay_parts({"source": 1, "s": 0.5, "e": 2.5, "t": 1.0,
                                        "x": 0.1, "y": 0.2, "w": 0.3, "h": 0.4, "effects": [{"type": "x"}]})
        self.assertEqual(got, (1, 0.5, 2.5, 1.0, 0.1, 0.2, 0.3, 0.4, [{"type": "x"}], 0.0, 1.0))

    def test_dirty_values_fall_back_to_zero(self):
        # 脏数值（非数字）不抛·当 0（绝不因一个坏字段整条炸）；旋转脏值→0、不透明度脏值→1（缺省全不透明·不隐形）
        self.assertEqual(screencut._overlay_parts({"source": "x", "w": "nan?"}),
                         (0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, [], 0.0, 1.0))

    def test_rotate_and_opacity_parsed(self):
        # 旋转/不透明度：dict 显式给了就取出（度、0..1）；序列尾部第 10/11 位同义
        d = screencut._overlay_parts(
            {"source": 1, "s": 0.0, "e": 2.0, "t": 0.0, "x": 0.1, "y": 0.1, "w": 0.3, "h": 0.3,
             "rotate": 30, "opacity": 0.5})
        self.assertEqual(d, (1, 0.0, 2.0, 0.0, 0.1, 0.1, 0.3, 0.3, [], 30.0, 0.5))
        seq = screencut._overlay_parts((1, 0.0, 2.0, 0.0, 0.1, 0.1, 0.3, 0.3, [], 30.0, 0.5))
        self.assertEqual(d, seq)

    def test_opacity_default_is_one_not_zero(self):
        # 关键红线：不透明度**缺省 1.0**（全不透明）——没设过的老工程叠加层绝不因缺省 0 变全透明隐形；但显式 0 仍取 0（用户真要全透明）
        self.assertEqual(screencut._overlay_parts({"source": 0})[10], 1.0)          # 缺省＝1
        self.assertEqual(screencut._overlay_parts({"source": 0, "opacity": None})[10], 1.0)  # None→1
        self.assertEqual(screencut._overlay_parts({"source": 0, "opacity": 0})[10], 0.0)     # 显式 0→0


class TestOverlayChain(unittest.TestCase):
    """叠加层（画中画）视频叠合串 build_overlay_chain——把叠加层逐个叠到底面 [bv] 上、按成片时间轴定时显示，恒以 [vout] 收尾。
    纯字符串构造·可离线门禁（真机验证在 export_composite 的 RealFfmpeg 类）。"""

    def test_empty_overlays_relabels_base(self):
        # 没有叠加层 → 底面原样改名到 [vout]（让上层 -map [vout] 一律成立·零特判）
        self.assertEqual(screencut.build_overlay_chain("[bv]", [], 1280, 720), "[bv]null[vout]")

    def test_single_overlay_full_chain(self):
        # 单个叠加层：从第 1 个素材切 [1,4]→平移到成片 2.0s→缩放到叠加框→叠到底面·仅 [2.0,5.0] 窗口显示
        filt = screencut.build_overlay_chain(
            "[bv]", [{"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35}],
            1280, 720)
        # 叠加片段：源内 [1,4]→归零→整体平移到 2.0s（setpts …+2.000/TB）→**拉伸填满框**（框 0.35*1280=448 × 0.35*720=252·没裁分支 scale=框宽:框高·object-fit:fill·缺省框＝素材比例故填满即不变形·用户 2026-07-18）
        self.assertIn(
            "[1:v]trim=start=1.000:end=4.000,setpts=PTS-STARTPTS+2.000/TB,"
            "scale=448:252,setsar=1[ov0]", filt)
        # 叠到底面：框左上角 (0.6*1280=768, 0.05*720=36)·素材等比装框后**框内居中**((框−叠加流实宽/高)/2)·只在 [2.0, 5.0] 窗口显示·放完底面继续（eof_action=pass）
        self.assertIn(
            "[bv][ov0]overlay=x='768+(448-w)/2':y='36+(252-h)/2':"
            "enable='between(t,2.000,5.000)':eof_action=pass[vout]", filt)
        self.assertTrue(filt.endswith("[vout]"))  # 恒以 [vout] 收尾

    def test_source_index_selects_input(self):
        # 叠加片段取自哪个素材由 source 决定（绝不写死 [0:v]）
        filt = screencut.build_overlay_chain(
            "[bv]", [{"source": 3, "s": 0.0, "e": 2.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 0.25, "h": 0.25}],
            1280, 720)
        self.assertIn("[3:v]trim=start=0.000:end=2.000", filt)

    def test_two_overlays_are_stacked_in_order(self):
        # 两个叠加层：第一个叠到底面 [bv]→[vo0]，第二个再叠到 [vo0]→[vout]（逐层往上叠·标签隔离不撞名）
        filt = screencut.build_overlay_chain(
            "[bv]",
            [{"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35},
             {"source": 0, "s": 0.0, "e": 2.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 0.25, "h": 0.25}],
            1280, 720)
        self.assertIn(
            "[bv][ov0]overlay=x='768+(448-w)/2':y='36+(252-h)/2':"
            "enable='between(t,2.000,5.000)':eof_action=pass[vo0]", filt)
        self.assertIn(
            "[0:v]trim=start=0.000:end=2.000,setpts=PTS-STARTPTS+0.000/TB,"
            "scale=320:180,setsar=1[ov1]", filt)
        self.assertIn(
            "[vo0][ov1]overlay=x='0+(320-w)/2':y='0+(180-h)/2':"
            "enable='between(t,0.000,2.000)':eof_action=pass[vout]", filt)
        self.assertTrue(filt.endswith("[vout]"))
        # 中转标签唯一·绝不与最终 [vout] 撞名
        self.assertEqual(filt.count("[vo0]"), 2)   # 定义一次 + 引用一次
        self.assertEqual(filt.count("[vout]"), 1)  # 只在最后收尾一次

    def test_overlay_box_has_minimum_even_size(self):
        # 极小的框（w/h 归一后不足 2px）：至少 2px、且偶数（H.264 约束·绝不产 1px 让 ffmpeg 炸）
        filt = screencut.build_overlay_chain(
            "[bv]", [{"source": 0, "s": 0.0, "e": 1.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 0.0005, "h": 0.0005}],
            1280, 720)
        self.assertIn("scale=2:2", filt)

    def test_never_truncates_base_eof_pass(self):
        # 叠加流放完后底面必须继续走完（eof_action=pass）·绝不因叠加层短就把整片截短
        filt = screencut.build_overlay_chain(
            "[bv]", [{"source": 0, "s": 0.0, "e": 1.0, "t": 0.0, "x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2}],
            1280, 720)
        self.assertIn("eof_action=pass", filt)

    def test_overlay_fills_box_when_not_cropped(self):
        # 用户 2026-07-18：没裁的画中画（视频/图片）**拉伸填满整只框**——scale=框宽:框高（object-fit:fill），
        #   绝不再 force_original_aspect_ratio=decrease 等比装框留黑边。缺省框＝素材比例（pipDefaultBox）故填满恰好不变形；
        #   用户主动把框拖成别的比例才按其意愿铺满。这条钉死：谁给没裁的叠加层改回 decrease（等比装框留黑边）当场红灯。
        filt = screencut.build_overlay_chain(
            "[bv]", [{"source": 1, "s": 0.0, "e": 3.0, "t": 0.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35}],
            1280, 720)
        self.assertIn("scale=448:252,setsar=1[ov0]", filt)                  # 拉伸填满框（scale=框宽:框高·object-fit:fill·框 0.35*1280=448 × 0.35*720=252）
        self.assertNotIn("force_original_aspect_ratio", filt)               # 没裁的叠加层绝不等比装框（那会留黑边·07-18 明令填满）
        self.assertIn("overlay=x='768+(448-w)/2':y='36+(252-h)/2'", filt)   # 居中式仍在：填满时叠加流实宽 w=框宽→偏移 0→正好铺满整只框（旋转时 w>框→负偏移把整幅摆回框心）

    def test_no_rotate_no_opacity_is_byte_for_byte_unchanged(self):
        # 零回归红线：不设旋转/不透明度（或显式 rotate=0/opacity=1）的叠加层 → 一个多余滤镜都不加·scale 串就是没裁 fill 口径 scale=框宽:框高（谁给缺省叠加层平白加 format/rotate/colorchannelmixer 当场红灯）
        base = {"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35}
        for ov in (base, {**base, "rotate": 0, "opacity": 1.0}):
            filt = screencut.build_overlay_chain("[bv]", [ov], 1280, 720)
            self.assertIn(
                "scale=448:252,setsar=1[ov0]", filt)
            self.assertNotIn("format=yuva420p", filt)       # 没设＝不补 alpha 通道
            self.assertNotIn("colorchannelmixer", filt)     # 没设＝不淡
            self.assertNotIn("rotate=", filt)               # 没设＝不转

    def test_opacity_below_one_adds_alpha_and_colormixer(self):
        # 不透明度 <1：先补 format=yuva420p 拿 alpha·再 colorchannelmixer=aa 整幅淡（与预览 CSS opacity 同口径）；插在 scale 之后、setsar 之前·不转就不加 rotate
        filt = screencut.build_overlay_chain(
            "[bv]", [{"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35,
                      "opacity": 0.5}], 1280, 720)
        self.assertIn(
            "scale=448:252,"
            "format=yuva420p,colorchannelmixer=aa=0.5000,setsar=1[ov0]", filt)
        self.assertNotIn("rotate=", filt)  # 只淡不转

    def test_rotate_nonzero_adds_rotate_with_transparent_corners(self):
        # 旋转 ≠0：先补 alpha·再 rotate=弧度:c=none（角落透明）·ow/oh 用 rotw/roth 自动放大容纳整幅（与预览 CSS transform:rotate 同口径·绕框中心）
        rad = math.radians(30)
        filt = screencut.build_overlay_chain(
            "[bv]", [{"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35,
                      "rotate": 30}], 1280, 720)
        self.assertIn(
            "scale=448:252,"
            f"format=yuva420p,rotate={rad:.6f}:ow=rotw({rad:.6f}):oh=roth({rad:.6f}):c=none,setsar=1[ov0]", filt)
        self.assertNotIn("colorchannelmixer", filt)  # 只转不淡

    def test_rotate_and_opacity_stack_alpha_added_once(self):
        # 旋转 + 不透明度同时设：alpha 通道只补一次（format=yuva420p 一处）·先淡后转·居中偏移仍用 overlay 实际 w/h 兜住放大后的外接框
        filt = screencut.build_overlay_chain(
            "[bv]", [{"source": 0, "s": 0.0, "e": 2.0, "t": 0.0, "x": 0.1, "y": 0.1, "w": 0.3, "h": 0.3,
                      "rotate": 45, "opacity": 0.75}], 1280, 720)
        self.assertEqual(filt.count("format=yuva420p"), 1)     # 只补一次 alpha
        self.assertIn("colorchannelmixer=aa=0.7500", filt)     # 淡
        self.assertIn(":c=none", filt)                          # 转·角落透明
        self.assertIn("overlay=x='128+(384-w)/2':y='72+(216-h)/2'", filt)  # 居中仍用实际 w/h（自动兜住旋转后放大的外接框）

    def test_source_crop_inserts_crop_before_scale(self):
        # 用户 2026-07-18「图片在线实时剪切」：叠加层带 crop {x,y,w,h}（相对素材本身 0..1）→ 在装框(scale)**之前**先 crop=iw*cw:ih*ch:iw*cx:ih*cy 从源图裁出选中矩形
        filt = screencut.build_overlay_chain(
            "[bv]", [{"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35,
                      "crop": {"x": 0.25, "y": 0.1, "w": 0.5, "h": 0.5}}], 1280, 720)
        # crop 紧跟在 setpts 之后、scale 之前（顺序不能反：先裁源、再等比装框·与预览裁剪框所见即所得）
        self.assertIn(
            "setpts=PTS-STARTPTS+2.000/TB,"
            "crop=iw*0.500000:ih*0.500000:iw*0.250000:ih*0.100000,"
            "scale=448:252:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[ov0]", filt)

    def test_source_crop_clamps_into_source_bounds(self):
        # 裁剪框越界（x/y 太靠右下·w/h 出格）→ 收口进源图边界：cx/cy 夹到 [0,1−cw]/[0,1−ch]、cw/ch 夹到 [0.02,1]，绝不 crop out-of-bounds 让 ffmpeg 炸
        filt = screencut.build_overlay_chain(
            "[bv]", [{"source": 0, "s": 0.0, "e": 2.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 0.25, "h": 0.25,
                      "crop": {"x": 0.8, "y": 0.8, "w": 0.5, "h": 0.5}}], 1280, 720)
        # x/y 0.8 被夹回 0.5（=1−0.5·右下角贴边不越界）·w/h 0.5 原样
        self.assertIn("crop=iw*0.500000:ih*0.500000:iw*0.500000:ih*0.500000,scale=", filt)

    def test_no_crop_and_full_frame_crop_are_byte_for_byte_unchanged(self):
        # 零回归红线：不设 crop、或满幅 crop {0,0,1,1}（整幅都要·没真裁）→ 一个 crop 滤镜都不加·串与旧版逐字节一致（谁给没裁的叠加层平白加 crop 当场红灯）
        base = {"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35}
        for ov in (base, {**base, "crop": {"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0}},
                   {**base, "crop": None}, {**base, "crop": "not-a-dict"}):
            filt = screencut.build_overlay_chain("[bv]", [ov], 1280, 720)
            self.assertIn(
                "setpts=PTS-STARTPTS+2.000/TB,"
                "scale=448:252,setsar=1[ov0]", filt)
            self.assertNotIn("crop=", filt)  # build_overlay_chain 只在真裁时才出现 crop（去黑边那套 crop 不在本链里）


class TestSourceCropNorm(unittest.TestCase):
    """源图裁剪框归一 _crop_norm——把 {x,y,w,h}（相对素材本身 0..1）收口成合法 (cx,cy,cw,ch)；满幅/非法/缺字段一律 None＝不裁（零回归）。纯函数。"""

    def test_full_frame_and_invalid_return_none(self):
        self.assertIsNone(screencut._crop_norm(None))                                  # 缺省
        self.assertIsNone(screencut._crop_norm("x"))                                   # 非 dict
        self.assertIsNone(screencut._crop_norm({"x": 0.0, "y": 0.0, "w": 1.0}))        # 缺 h
        self.assertIsNone(screencut._crop_norm({"x": 0.0, "y": 0.0, "w": "nan?", "h": 1.0}))  # 脏值
        self.assertIsNone(screencut._crop_norm({"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0}))     # 满幅＝不裁

    def test_valid_crop_passes_through(self):
        self.assertEqual(screencut._crop_norm({"x": 0.25, "y": 0.1, "w": 0.5, "h": 0.5}),
                         (0.25, 0.1, 0.5, 0.5))

    def test_size_clamped_to_min_and_one(self):
        # w/h 夹 [0.02,1]：过小抬到 0.02、过大压到 1
        cx, cy, cw, ch = screencut._crop_norm({"x": 0.0, "y": 0.0, "w": 0.001, "h": 3.0})
        self.assertAlmostEqual(cw, 0.02)
        self.assertAlmostEqual(ch, 1.0)

    def test_pos_clamped_into_bounds(self):
        # x/y 夹 [0,1−cw]/[0,1−ch]：负数抬到 0、太大压到贴边（裁剪框整块落在源图内）
        self.assertEqual(screencut._crop_norm({"x": -0.3, "y": 0.9, "w": 0.5, "h": 0.5}),
                         (0.0, 0.5, 0.5, 0.5))


class TestCompositeFilter(unittest.TestCase):
    """画中画整张 filtergraph 组装 build_composite_filter——底轨顺拼成 [bv]（复用 build_multi_concat_filter·同一份拼接逻辑只留一处）
    + 叠加层叠到 [bv] 上产 [vout]（build_overlay_chain）；声音＝底轨声音打底 + 带声叠加层各自延迟(adelay)后混入(amix·normalize=0 保底轨原响度)。
    底轨无声而叠加层有声时垫等长静音床([abed])再混。纯字符串·可离线门禁（真机像素级/音轨实证在 TestExportCompositeRealFfmpeg）。"""

    _CANVAS = {"width": 1280, "height": 720, "fit": "contain"}

    def test_base_concat_into_bv_then_overlay_chain(self):
        # 底轨两段拼成 [bv]/[ba]（复用多素材拼接·只把输出标签改成 [bv]/[ba] 把底面让给 overlay 链），叠加层再叠到 [bv] 上产 [vout]
        filt, maps, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 5.0), (1, 0.0, 3.0)],
            [{"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35}],
            [True, True], self._CANVAS)
        self.assertIn("[vn0][an0][vn1][an1]concat=n=2:v=1:a=1[bv][ba]", filt)  # 底面拼到 [bv]/[ba]·不再直接叫 [vout]
        self.assertIn(  # 叠加层叠到底面 [bv] 上产 [vout]（框 448×252·左上 768,36·素材等比装框后框内居中·绝不拉伸）
            "[bv][ov0]overlay=x='768+(448-w)/2':y='36+(252-h)/2':"
            "enable='between(t,2.000,5.000)':eof_action=pass[vout]", filt)
        self.assertTrue(filt.endswith("[aout]"))  # 视频链后面还接着音频链·整串以 [aout] 收尾（有声）
        self.assertEqual(maps, ["-map", "[vout]", "-map", "[aout]"])
        self.assertTrue(has_audio)

    def test_overlay_audio_delayed_and_mixed(self):
        # 带声的叠加层：声音延迟到它在成片出现的时刻 2.0s（adelay=2000|2000·与画面 setpts …+2.000/TB 对齐）→ 与底轨声混音
        filt, maps, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 5.0)],
            [{"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35}],
            [True, True], self._CANVAS)
        self.assertTrue(has_audio)
        self.assertIn("[1:a]atrim=start=1.000:end=4.000,asetpts=PTS-STARTPTS,adelay=2000|2000,"
                      "aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[oa0]", filt)
        # 底轨声 [ba] 与叠加层声 [oa0] 混音·normalize=0 保底轨原响度·铺满全片
        self.assertIn("[ba][oa0]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,acompressor=threshold=0.85:ratio=4:attack=5:release=50[aout]", filt)
        self.assertEqual(maps, ["-map", "[vout]", "-map", "[aout]"])

    def test_muted_overlay_audio_skipped(self):
        # 挂了 mute 的叠加层（用户 2026-07-19「生成视频自动去声，防止和原视频声音重叠」）：
        # 画面照常被叠上（overlay 链在）、但它的原声绝不混进成片；同片里没挂 mute 的叠加层声音照常混入。
        filt, maps, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 6.0)],
            [
                {"source": 1, "s": 0.0, "e": 3.0, "t": 1.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35, "effects": ["mute"]},
                {"source": 2, "s": 0.0, "e": 3.0, "t": 1.0, "x": 0.05, "y": 0.05, "w": 0.35, "h": 0.35},
            ],
            [True, True, True], self._CANVAS)
        self.assertNotIn("[oa0]", filt, "静音叠加层（j=0）的声音绝不混入")
        self.assertIn("[oa1]", filt, "没挂 mute 的叠加层（j=1）声音照常混入")
        self.assertIn("overlay", filt, "静音层的画面照常叠上（只去声·不去画面）")
        self.assertTrue(has_audio)

    def test_all_overlays_muted_no_fake_audio(self):
        # 全部叠加层都静音、底轨也无声、无纯音频轨 → 成片纯视频（不硬造空音轨）
        filt, maps, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 6.0)],
            [{"source": 1, "s": 0.0, "e": 3.0, "t": 1.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35, "effects": ["mute"]}],
            [False, True], self._CANVAS)
        self.assertFalse(has_audio, "全静音时不硬造空音轨")
        self.assertEqual(maps, ["-map", "[vout]"])

    def test_overlay_without_audio_not_mixed(self):
        # 叠加层的素材无音轨 → 不混它（没有 adelay/amix）·成片只有底轨声、单路改名到 [aout]（绝不硬混一路空声）
        filt, maps, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 5.0)],
            [{"source": 1, "s": 0.0, "e": 3.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 0.3, "h": 0.3}],
            [True, False], self._CANVAS)  # 底轨素材 0 有声·叠加层素材 1 无声
        self.assertTrue(has_audio)
        self.assertNotIn("adelay", filt)
        self.assertNotIn("amix", filt)
        self.assertIn("[ba]anull[aout]", filt)  # 只有底轨声·原样改名
        self.assertEqual(maps, ["-map", "[vout]", "-map", "[aout]"])

    def test_silent_base_gets_bed_then_overlay_audio_mixed(self):
        # 底轨无声、叠加层有声：垫一条与底轨等长(5.0s)的静音床 [abed]·叠加层声音混其上 → 成片带音轨（叠加层原声听得见）
        filt, maps, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 5.0)],
            [{"source": 1, "s": 0.0, "e": 3.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 0.3, "h": 0.3}],
            [False, True], self._CANVAS)  # 底轨素材 0 无声·叠加层素材 1 有声
        self.assertTrue(has_audio, "叠加层有声 → 成片带音轨（垫静音床后混入·绝不把叠加层的声音丢了）")
        self.assertIn("anullsrc=r=44100:cl=stereo,atrim=duration=5.000,asetpts=PTS-STARTPTS,"
                      "aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[abed]", filt)
        self.assertIn("[abed][oa0]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,acompressor=threshold=0.85:ratio=4:attack=5:release=50[aout]", filt)
        self.assertEqual(maps, ["-map", "[vout]", "-map", "[aout]"])
        self.assertIn("[1:v]trim=start=0.000:end=3.000", filt)  # 叠加层画面同样照叠

    def test_two_overlay_audios_all_mixed(self):
        # 两个带声叠加层：底轨声 + 两路叠加层声各自延迟后一起混（amix inputs=3）·各按各的出现时刻延迟
        filt, _, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 6.0)],
            [{"source": 1, "s": 0.0, "e": 2.0, "t": 1.0, "x": 0.0, "y": 0.0, "w": 0.3, "h": 0.3},
             {"source": 2, "s": 0.0, "e": 2.0, "t": 3.5, "x": 0.5, "y": 0.5, "w": 0.3, "h": 0.3}],
            [True, True, True], self._CANVAS)
        self.assertTrue(has_audio)
        self.assertIn("adelay=1000|1000", filt)   # 第一层出现在 1.0s
        self.assertIn("adelay=3500|3500", filt)   # 第二层出现在 3.5s
        self.assertIn("[ba][oa0][oa1]amix=inputs=3:duration=longest:dropout_transition=0:normalize=0,acompressor=threshold=0.85:ratio=4:attack=5:release=50[aout]", filt)

    def test_empty_overlays_still_produces_vout(self):
        # 没有叠加层：底面拼好后原样改名到 [vout]（-map [vout] 一律成立）·声音单路 [ba]→[aout]·仍是合法一整张图
        filt, maps, _ = screencut.build_composite_filter(
            [(0, 0.0, 5.0)], [], [True], self._CANVAS)
        self.assertIn("[bv]null[vout]", filt)
        self.assertIn("[ba]anull[aout]", filt)
        self.assertEqual(maps, ["-map", "[vout]", "-map", "[aout]"])

    def test_no_audio_anywhere_video_only(self):
        # 底轨与叠加层都无声 → 纯视频（a=0·不硬造空音轨·不垫无谓静音床）
        filt, maps, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 5.0)],
            [{"source": 1, "s": 0.0, "e": 3.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 0.3, "h": 0.3}],
            [False, False], self._CANVAS)
        self.assertFalse(has_audio)
        self.assertNotIn("[aout]", filt)
        self.assertNotIn("anullsrc", filt)
        self.assertEqual(maps, ["-map", "[vout]"])

    def test_base_audio_mask_excludes_unreferenced_sources(self):
        # 音频掩码只放行底轨真正引用到的素材：素材 1 有声但底轨没用它（只用了无声的素材 0）·又无叠加层 → 无音轨
        _, maps, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 5.0)], [], [False, True], self._CANVAS)
        self.assertFalse(has_audio)
        self.assertEqual(maps, ["-map", "[vout]"])

    def test_audio_track_delayed_and_mixed(self):
        # 纯音频轨（配音·无画面·素材 1）：延迟到它在成片出现的时刻 2.0s（adelay=2000|2000·对齐它那句字幕）→ 与底轨声混音（amix inputs=2）
        filt, maps, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 5.0)], [],  # 无叠加层·纯配音轨照样铺进成片音轨
            [True, True], self._CANVAS,
            [{"source": 1, "s": 1.0, "e": 4.0, "t": 2.0}])
        self.assertTrue(has_audio)
        self.assertIn("[bv]null[vout]", filt)  # 没叠加层·底面原样改名到 [vout]
        self.assertIn("[1:a]atrim=start=1.000:end=4.000,asetpts=PTS-STARTPTS,adelay=2000|2000,"
                      "aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[xa0]", filt)
        # 底轨声 [ba] 与配音轨声 [xa0] 混音·normalize=0 保底轨原响度·铺满全片
        self.assertIn("[ba][xa0]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,acompressor=threshold=0.85:ratio=4:attack=5:release=50[aout]", filt)
        self.assertEqual(maps, ["-map", "[vout]", "-map", "[aout]"])

    def test_silent_base_gets_bed_then_audio_track_mixed(self):
        # 底轨无声、只有一条配音轨：垫一条与底轨等长(5.0s)的静音床 [abed]·配音混其上 → 成片带音轨（字幕配音听得见）
        filt, maps, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 5.0)], [],
            [False, True], self._CANVAS,  # 底轨素材 0 无声·配音素材 1 有声
            [{"source": 1, "s": 0.0, "e": 3.0, "t": 0.0}])
        self.assertTrue(has_audio, "配音轨有声 → 成片带音轨（垫静音床后混入·绝不把配音丢了）")
        self.assertIn("anullsrc=r=44100:cl=stereo,atrim=duration=5.000,asetpts=PTS-STARTPTS,"
                      "aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[abed]", filt)
        self.assertIn("[1:a]atrim=start=0.000:end=3.000,asetpts=PTS-STARTPTS,adelay=0|0,"
                      "aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[xa0]", filt)
        self.assertIn("[abed][xa0]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,acompressor=threshold=0.85:ratio=4:attack=5:release=50[aout]", filt)
        self.assertEqual(maps, ["-map", "[vout]", "-map", "[aout]"])

    def test_audio_track_source_without_audio_not_mixed(self):
        # 配音轨指到的素材本身没音轨 → 不混它（没有 [xa0]/adelay·绝不硬混一段空声）·成片只有底轨声
        filt, _, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 5.0)], [],
            [True, False], self._CANVAS,  # 底轨素材 0 有声·配音指向的素材 1 无声
            [{"source": 1, "s": 0.0, "e": 3.0, "t": 0.0}])
        self.assertTrue(has_audio)
        self.assertNotIn("[xa0]", filt)
        self.assertNotIn("amix", filt)
        self.assertIn("[ba]anull[aout]", filt)  # 只有底轨声·原样改名

    def test_overlay_and_audio_track_both_mixed(self):
        # 底轨声 + 带声叠加层 + 纯配音轨三路一起混（amix inputs=3）·各按各的出现时刻延迟（叠加层 1.0s、配音 3.5s）
        filt, _, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 6.0)],
            [{"source": 1, "s": 0.0, "e": 2.0, "t": 1.0, "x": 0.0, "y": 0.0, "w": 0.3, "h": 0.3}],
            [True, True, True], self._CANVAS,
            [{"source": 2, "s": 0.0, "e": 2.0, "t": 3.5}])
        self.assertTrue(has_audio)
        self.assertIn("adelay=1000|1000", filt)   # 叠加层声出现在 1.0s → [oa0]
        self.assertIn("[oa0]", filt)
        self.assertIn("adelay=3500|3500", filt)   # 配音轨出现在 3.5s → [xa0]
        self.assertIn("[2:a]atrim=start=0.000:end=2.000,asetpts=PTS-STARTPTS,adelay=3500|3500,"
                      "aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[xa0]", filt)
        self.assertIn("[ba][oa0][xa0]amix=inputs=3:duration=longest:dropout_transition=0:normalize=0,acompressor=threshold=0.85:ratio=4:attack=5:release=50[aout]", filt)

    def test_audio_track_zero_length_not_mixed(self):
        # 切不出实长的配音轨（e-s<=0）→ 不混（build 层按 e-s>0 过滤·export 层另有 <=0.02 夹紧·两处都不产空声）
        filt, _, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 5.0)], [],
            [True, True], self._CANVAS,
            [{"source": 1, "s": 2.0, "e": 2.0, "t": 0.0}])
        self.assertTrue(has_audio)  # 底轨自己有声
        self.assertNotIn("[xa0]", filt)
        self.assertNotIn("amix", filt)
        self.assertIn("[ba]anull[aout]", filt)

    def test_invalid_canvas_raises(self):
        # 画布非法 → 沿用 build_multi_concat_filter 的 ValueError（校验只在拼底面那一处·绝不产歪图假装能合成）
        for bad in (None, {}, {"width": 0, "height": 720}):
            with self.assertRaises(ValueError):
                screencut.build_composite_filter([(0, 0.0, 5.0)], [], [True], bad)


class TestSingleExportForcesCfrCmd(unittest.TestCase):
    """离线确定性：单素材导出（render_keep_segments）下发的 ffmpeg 命令必须带 -r 30。
    MediaRecorder 录屏产出的是**可变帧率**（VFR·画面静止不产帧、软编跟不上就丢帧）webm，不强制规范帧率
    直接重编码，成片播放会一顿一顿（用户「导出的视频也是卡的」病根之一）。这里打桩 procutil.run 截获
    真正下发的命令，钉死 -r 30 的存在与位置（CI 无 ffmpeg 也能跑·真正 CFR 化的真机实证在 TestSingleExportCfrRealFfmpeg）。"""

    def test_cmd_carries_r_30_before_output(self):
        import tempfile
        import shutil
        from unittest import mock
        d = tempfile.mkdtemp(prefix="owl-cfr-cmd-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        src = os.path.join(d, "in.webm")
        open(src, "wb").close()
        out = os.path.join(d, "out.mp4")
        captured = {}

        class _P:
            returncode = 0

        def fake_run(cmd, **kw):
            captured["cmd"] = list(cmd)
            with open(out, "wb") as f:
                f.write(b"X")  # 让 render_keep_segments 据「产出文件非空」判成功
            return _P()

        with mock.patch.object(screencut.procutil, "run", side_effect=fake_run):
            ok = screencut.render_keep_segments("ffmpeg", src, [(0.0, 5.0)], out, False)
        self.assertTrue(ok, "打桩下 render_keep_segments 应判成功（产出文件非空）")
        cmd = captured.get("cmd", [])
        self.assertIn("-r", cmd, "单素材导出必须显式 -r 强制帧率（VFR 录屏→CFR·防播放卡顿）")
        ri = cmd.index("-r")
        self.assertEqual(cmd[ri + 1], str(screencut._MULTI_FPS),
                         "强制帧率必须＝多素材路同一目标帧率（30）·两路口径一致")
        self.assertLess(cmd.index("-r"), cmd.index(out),
                        "-r 必须在输出文件之前（作输出选项·才真规范成片帧率）")


@unittest.skipUnless(screencut.ffmpeg_usable(screencut._ffmpeg_bin()),
                     "本机没有可用 ffmpeg，跳过单素材导出 CFR 真机验（离线 cmd 门禁已钉死 -r 30）")
class TestSingleExportCfrRealFfmpeg(unittest.TestCase):
    """真机端到端：造一个**非 30fps（24fps）**的源，真跑 render_keep_segments 导一遍，再从 ffmpeg -i 读成片帧率——
    必须被规范成恒定 30fps（证明 -r 30 真把异帧率/VFR 源 CFR 化，是「录制/预览/导出都卡」里导出那一环的根治，
    不是「命令看着像」而已）。没 ffmpeg 时整类跳过（离线 cmd 门禁已钉死 -r 30·此类只加一层真机实证）。"""

    @classmethod
    def setUpClass(cls):
        import tempfile
        import subprocess
        cls._ff = screencut._ffmpeg_bin()
        cls._dir = tempfile.mkdtemp(prefix="owl_cfr_gate_")
        cls._src = os.path.join(cls._dir, "in24.mp4")  # 320x240 · 24fps · 3s · 无声
        subprocess.run([cls._ff, "-y", "-hide_banner",
                        "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=3",
                        "-pix_fmt", "yuv420p", cls._src],
                       capture_output=True, timeout=120)

    @classmethod
    def tearDownClass(cls):
        import shutil
        shutil.rmtree(cls._dir, ignore_errors=True)

    def _probe_fps(self, path):
        import subprocess
        import re as _re
        p = subprocess.run([self._ff, "-hide_banner", "-i", path],
                           capture_output=True, timeout=60)
        err = (p.stderr or b"").decode("utf-8", "ignore")
        m = _re.search(r"(\d+(?:\.\d+)?)\s*fps", err)
        return float(m.group(1)) if m else 0.0

    def test_single_source_export_is_cfr_30(self):
        # 先确认源确实是 24fps（不是 30·否则「被规范成 30」测不出区别）
        self.assertAlmostEqual(self._probe_fps(self._src), 24.0, delta=1.0, msg="测试源应为 24fps")
        out = os.path.join(self._dir, "out.mp4")
        ok = screencut.render_keep_segments(self._ff, self._src, [(0.0, 3.0)], out, False)
        self.assertTrue(ok, "单素材导出真机渲染应成功")
        self.assertTrue(os.path.isfile(out) and os.path.getsize(out) > 0)
        self.assertAlmostEqual(self._probe_fps(out), 30.0, delta=1.0,
                               msg="单素材导出成片帧率必须被强制规范成 30fps（CFR·防播放卡顿）")


@unittest.skipUnless(screencut.ffmpeg_usable(screencut._ffmpeg_bin()),
                     "本机没有可用 ffmpeg，跳过多素材拼接真机端到端（字符串门禁已全覆盖）")
class TestMultiConcatRealFfmpeg(unittest.TestCase):
    """真机端到端：拿 ffmpeg 现造两个**不同分辨率/不同帧率/有声与无声**的素材，真跑 render_multi_segments 拼一遍，
    再 probe 成片核对时长/音轨/尺寸——证明生成的 filtergraph ffmpeg 真吃得下、拼出来的是对的（不是「串看着像」而已）。
    没 ffmpeg 时整类跳过（字符串门禁已全覆盖逻辑·此类只加一层真机实证）。"""

    @classmethod
    def setUpClass(cls):
        import tempfile
        import subprocess
        cls._ff = screencut._ffmpeg_bin()
        cls._dir = tempfile.mkdtemp(prefix="owl_multi_gate_")
        cls._srcA = os.path.join(cls._dir, "a.mp4")  # 640x480 · 25fps · 4s · 有声
        cls._srcB = os.path.join(cls._dir, "b.mp4")  # 320x240 · 30fps · 3s · 无声
        subprocess.run([cls._ff, "-y", "-hide_banner",
                        "-f", "lavfi", "-i", "testsrc2=size=640x480:rate=25:duration=4",
                        "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
                        "-shortest", "-pix_fmt", "yuv420p", cls._srcA],
                       capture_output=True, timeout=120)
        subprocess.run([cls._ff, "-y", "-hide_banner",
                        "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=3",
                        "-pix_fmt", "yuv420p", cls._srcB],
                       capture_output=True, timeout=120)

    @classmethod
    def tearDownClass(cls):
        import shutil
        shutil.rmtree(cls._dir, ignore_errors=True)

    def test_concat_two_diff_sources_mixed_audio(self):
        # 3s（有声素材）＋ 2s（无声素材·自动补静音）拼到 480x480 画布 → 成片应 ~5s、有音轨、480x480
        _, aA = screencut.probe(self._ff, self._srcA)
        _, aB = screencut.probe(self._ff, self._srcB)
        self.assertTrue(aA)          # 素材 A 确有音轨
        self.assertFalse(aB)         # 素材 B 确无音轨
        out = os.path.join(self._dir, "mixed.mp4")
        ok = screencut.render_multi_segments(
            self._ff, [self._srcA, self._srcB],
            [(0, 0.0, 3.0), (1, 0.5, 2.5)], out, [aA, aB],
            {"width": 480, "height": 480, "fit": "contain"})
        self.assertTrue(ok, "多素材拼接真机渲染应成功")
        self.assertTrue(os.path.isfile(out) and os.path.getsize(out) > 0)
        dur, aud = screencut.probe(self._ff, out)
        w, h = screencut._probe_dims(self._ff, out)
        self.assertAlmostEqual(dur, 5.0, delta=0.4)   # 3+2=5s（编码±几帧）
        self.assertTrue(aud, "有声素材参与 → 成片必带音轨（无声段已补静音·长度对齐）")
        self.assertEqual((w, h), (480, 480), "逐段归一到 480x480 画布")

    def test_concat_all_muted_yields_playable_video_only(self):
        # 两段都取自无声素材 → 纯视频成片（a=0）·仍应真能拼出、尺寸正确
        _, aB = screencut.probe(self._ff, self._srcB)
        out = os.path.join(self._dir, "vonly.mp4")
        ok = screencut.render_multi_segments(
            self._ff, [self._srcB], [(0, 0.0, 1.5), (0, 1.0, 2.5)], out, [aB],
            {"width": 360, "height": 640, "fit": "blur"})
        self.assertTrue(ok, "全无声多素材拼接（blur 装框）真机渲染应成功")
        dur, aud = screencut.probe(self._ff, out)
        w, h = screencut._probe_dims(self._ff, out)
        self.assertAlmostEqual(dur, 3.0, delta=0.4)   # 1.5+1.5=3s
        self.assertFalse(aud, "全程无声 → 成片不带音轨")
        self.assertEqual((w, h), (360, 640))


class TestExportSegmentsMulti(unittest.TestCase):
    """「按时间线导出成片·多素材版」编排 export_segments_multi：逐素材探时长/有无声音 → 逐段夹紧到**各自素材**时长 →
    render_multi_segments 拼 → 与单素材共用的 _finish_export 收尾（整片效果 + 烧字幕·同一逻辑只留一处）。
    脱真 ffmpeg：把 _ffmpeg_bin/ffmpeg_usable/probe/render_multi_segments（及收尾要用的整片渲染/烧字幕）打桩，
    逐素材 probe 由 path 分派（各素材各异）；真机拼接由 TestExportSegmentsMultiRealFfmpeg 采样证明。"""

    def _install(self, *, render_ok=True, durA=20.0, durB=10.0, audA=True, audB=False):
        import shutil
        import tempfile
        d = tempfile.mkdtemp(prefix="owl-expmulti-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        self.d = d
        self.srcA = os.path.join(d, "a.webm"); open(self.srcA, "wb").close()
        self.srcB = os.path.join(d, "b.webm"); open(self.srcB, "wb").close()
        durs = {self.srcA: durA, self.srcB: durB}  # 逐素材各异的时长（夹紧要用各自的·不能一把尺子量所有）
        auds = {self.srcA: audA, self.srcB: audB}
        self.render_calls = []
        self.canvas = {"width": 720, "height": 720, "fit": "contain"}

        old = {
            "bin": screencut._ffmpeg_bin, "usable": screencut.ffmpeg_usable,
            "probe": screencut.probe, "dims": screencut._probe_dims,
            "multi": screencut.render_multi_segments,
            "beautify": screencut.make_beautify_video, "progress": screencut.make_progress_video,
            "burn": screencut.render_burn_ass,
        }
        screencut._ffmpeg_bin = lambda: "ffmpeg"
        screencut.ffmpeg_usable = lambda ff: True
        screencut.probe = lambda ff, path: (durs.get(path, 0.0), auds.get(path, False))
        screencut._probe_dims = lambda ff, path: (1280, 720)  # 成片画幅（字幕走原生 ASS 烧录·据此定字号/切分·此处短句放得下·零影响）

        def fake_multi(ff, srcs, keeps, out, sources_audio, canvas):
            self.render_calls.append({"srcs": list(srcs), "keeps": list(keeps),
                                      "audios": list(sources_audio), "canvas": dict(canvas)})
            if render_ok:
                with open(out, "wb") as f:
                    f.write(b"MULTI")
            return render_ok

        def make_fake(name):
            def fn(src, out, *, on_status=None):
                with open(out, "wb") as f:
                    f.write(name.encode())
                return {"ok": True, "outPath": out, "report": {}}
            return fn

        def fake_burn_ass(ff, src, ass_path, out, has_audio, *, vf_prefix=None):
            with open(out, "wb") as f:
                f.write(b"SUBBED")  # _burn_export_subtitles 要 os.replace(burned→video)·必须真写出来
            return True

        screencut.render_multi_segments = fake_multi
        screencut.make_beautify_video = make_fake("beautify")
        screencut.make_progress_video = make_fake("progress")
        screencut.render_burn_ass = fake_burn_ass
        self.addCleanup(lambda: (
            setattr(screencut, "_ffmpeg_bin", old["bin"]),
            setattr(screencut, "ffmpeg_usable", old["usable"]),
            setattr(screencut, "probe", old["probe"]),
            setattr(screencut, "_probe_dims", old["dims"]),
            setattr(screencut, "render_multi_segments", old["multi"]),
            setattr(screencut, "make_beautify_video", old["beautify"]),
            setattr(screencut, "make_progress_video", old["progress"]),
            setattr(screencut, "render_burn_ass", old["burn"]),
        ))

    def test_two_sources_concat_ok(self):
        self._install()
        out = os.path.join(self.d, "m.mp4")
        res = screencut.export_segments_multi(
            [self.srcA, self.srcB], out, [[0, 0.0, 5.0], [1, 1.0, 3.0]], canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(len(self.render_calls), 1)
        call = self.render_calls[0]
        self.assertEqual(call["srcs"], [self.srcA, self.srcB])
        self.assertEqual(call["keeps"], [(0, 0.0, 5.0, []), (1, 1.0, 3.0, [])])
        self.assertEqual(call["audios"], [True, False], "逐素材 probe 的有无声音传给拼接（无声段补静音靠它）")
        r = res["report"]
        self.assertTrue(r.get("multi_track"))
        self.assertEqual(r.get("source_count"), 2)
        self.assertEqual(r.get("segment_count"), 2)
        self.assertEqual(r.get("segments"), [(0, 0.0, 5.0), (1, 1.0, 3.0)], "多素材报表带 source 序号")
        self.assertAlmostEqual(r.get("final_s"), 7.0)  # 5 + 2
        self.assertTrue(r.get("has_audio"))
        self.assertEqual(r["canvas"], {"width": 720, "height": 720, "fit": "contain"})

    def test_clamps_to_each_source_duration(self):
        # 各段夹紧到**各自素材**的时长（A=8s·B=4s）；越界端点收进各自上限——绝不拿一把尺子量所有素材
        self._install(durA=8.0, durB=4.0)
        out = os.path.join(self.d, "m.mp4")
        res = screencut.export_segments_multi(
            [self.srcA, self.srcB], out, [[0, 2.0, 100.0], [1, 0.0, 100.0]], canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["keeps"], [(0, 2.0, 8.0, []), (1, 0.0, 4.0, [])])

    def test_out_of_range_source_skipped(self):
        # source 序号指到不存在的素材 → 跳过那段（绝不越界取错素材）
        self._install()
        out = os.path.join(self.d, "m.mp4")
        res = screencut.export_segments_multi(
            [self.srcA, self.srcB], out, [[0, 0.0, 3.0], [5, 0.0, 3.0], [-1, 0.0, 3.0]], canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["keeps"], [(0, 0.0, 3.0, [])])

    def test_all_segments_invalid_no_segments(self):
        # 全越界/全零长 → no_segments，且绝不白跑渲染
        self._install()
        out = os.path.join(self.d, "m.mp4")
        res = screencut.export_segments_multi(
            [self.srcA], out, [[9, 0.0, 3.0], [0, 5.0, 5.0]], canvas=self.canvas)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_segments")
        self.assertEqual(self.render_calls, [])

    def test_effects_threaded_per_segment(self):
        self._install()
        out = os.path.join(self.d, "m.mp4")
        effs = [{"type": "mute"}]
        res = screencut.export_segments_multi(
            [self.srcA], out, [[0, 0.0, 5.0, effs]], canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["keeps"], [(0, 0.0, 5.0, effs)])

    def test_finish_tail_shared_with_single_parity(self):
        # 多素材版收尾与单素材共用 _finish_export：整片效果 + 逐句字幕都真套上、report 如实回执
        #   （证明不是「只拼接、把字幕/整片效果悄悄丢了」——那样预览像那么回事、导出却少东西＝欺骗）
        self._install()
        out = os.path.join(self.d, "m.mp4")
        cues = [{"start": 1.0, "end": 3.0, "text": "多素材也能烧字幕"}]
        res = screencut.export_segments_multi(
            [self.srcA, self.srcB], out, [[0, 0.0, 5.0], [1, 0.0, 3.0]],
            canvas=self.canvas, output_effects=["progress", "beautify"], cues=cues)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(res["report"].get("output_effects"), ["beautify", "progress"], "整片效果去重定序后如实回执")
        self.assertEqual(res["report"].get("subtitle_cues"), 1, "逐句字幕真烧进·如实回执句数")

    def test_missing_source_file_honest(self):
        self._install()
        out = os.path.join(self.d, "m.mp4")
        res = screencut.export_segments_multi(
            [self.srcA, os.path.join(self.d, "ghost.webm")], out, [[0, 0.0, 3.0]], canvas=self.canvas)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_source")

    def test_no_sources_honest(self):
        self._install()
        out = os.path.join(self.d, "m.mp4")
        res = screencut.export_segments_multi([], out, [[0, 0.0, 3.0]], canvas=self.canvas)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_source")

    def test_missing_or_bad_canvas_honest(self):
        # 画布缺省/为 0 都不行（各素材尺寸各异·没画布无从归一拼起）；且绝不白跑渲染
        self._install()
        out = os.path.join(self.d, "m.mp4")
        for bad in (None, {}, {"width": 0, "height": 720}, {"width": 720, "height": 0}):
            res = screencut.export_segments_multi([self.srcA], out, [[0, 0.0, 3.0]], canvas=bad)
            self.assertFalse(res.get("ok"), bad)
            self.assertEqual(res.get("reason"), "no_canvas", bad)
        self.assertEqual(self.render_calls, [])

    def test_probe_failed_honest(self):
        self._install(durA=0.0)  # 读不出时长
        out = os.path.join(self.d, "m.mp4")
        res = screencut.export_segments_multi([self.srcA], out, [[0, 0.0, 3.0]], canvas=self.canvas)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "probe_failed")

    def test_render_failed_honest(self):
        self._install(render_ok=False)
        out = os.path.join(self.d, "m.mp4")
        res = screencut.export_segments_multi([self.srcA], out, [[0, 0.0, 5.0]], canvas=self.canvas)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "render_failed")


class TestExportSegmentsMultiRealFfmpeg(unittest.TestCase):
    """真机端到端：拿 ffmpeg 现造两个**不同分辨率/帧率/有声无声**的素材，走完整 export_segments_multi（探时长→逐段夹紧→拼），
    再 probe 成片核对时长/音轨/尺寸——证明公开编排层真机走得通（不止字符串门禁）。没 ffmpeg 时整类跳过。"""

    # 缺少 ffmpeg 时，先判断用例的跳过条件，再决定是否创建测试素材。
    def setUp(self):
        import tempfile
        import subprocess
        self._ff = screencut._ffmpeg_bin()
        folder = tempfile.TemporaryDirectory(prefix="owl_expmulti_gate_")
        self.addCleanup(folder.cleanup)
        self._dir = folder.name
        self._srcA = os.path.join(self._dir, "a.mp4")  # 640x480 · 25fps · 4s · 有声
        self._srcB = os.path.join(self._dir, "b.mp4")  # 320x240 · 30fps · 3s · 无声
        subprocess.run([self._ff, "-y", "-hide_banner",
                        "-f", "lavfi", "-i", "testsrc2=size=640x480:rate=25:duration=4",
                        "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
                        "-shortest", "-pix_fmt", "yuv420p", self._srcA],
                       capture_output=True, timeout=120, check=True)
        subprocess.run([self._ff, "-y", "-hide_banner",
                        "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=3",
                        "-pix_fmt", "yuv420p", self._srcB],
                       capture_output=True, timeout=120, check=True)

    @unittest.skipUnless(screencut.ffmpeg_usable(screencut._ffmpeg_bin()), "本机无可用 ffmpeg，跳过多素材导出真机端到端")
    def test_export_two_diff_sources_end_to_end(self):
        # 3s（有声素材 A）＋ 2s（无声素材 B·自动补静音）→ 装 480x480 画布 → 成片 ~5s、有音轨、480x480
        out = os.path.join(self._dir, "export.mp4")
        res = screencut.export_segments_multi(
            [self._srcA, self._srcB], out, [[0, 0.0, 3.0], [1, 0.5, 2.5]],
            canvas={"width": 480, "height": 480, "fit": "contain"})
        self.assertTrue(res.get("ok"), res)
        self.assertTrue(os.path.isfile(out) and os.path.getsize(out) > 0)
        r = res["report"]
        self.assertTrue(r.get("multi_track"))
        self.assertEqual(r.get("source_count"), 2)
        dur, aud = screencut.probe(self._ff, out)
        w, h = screencut._probe_dims(self._ff, out)
        self.assertAlmostEqual(dur, 5.0, delta=0.4)
        self.assertTrue(aud, "有声素材参与 → 成片必带音轨（无声段已补静音·长度对齐）")
        self.assertEqual((w, h), (480, 480))


class TestExportComposite(unittest.TestCase):
    """「按时间线导出成片·画中画（多轨叠加）版」编排 export_composite：逐素材探时长/有无声音 →
    底轨逐段夹紧到各自素材时长 + 叠加层逐层夹紧（到各自素材时长/画布内）→ render_composite 合成 →
    与单/多素材共用的 _finish_export 收尾（整片效果 + 烧字幕·同一逻辑只留一处）。
    脱真 ffmpeg：把 _ffmpeg_bin/ffmpeg_usable/probe/render_composite（及收尾要用的整片渲染/烧字幕）打桩；
    真机像素级实证在 TestExportCompositeRealFfmpeg（证叠加层真叠上、底轨没被截短）。"""

    def _install(self, *, render_ok=True, durA=20.0, durB=10.0, audA=True, audB=False):
        import shutil
        import tempfile
        d = tempfile.mkdtemp(prefix="owl-composite-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        self.d = d
        self.srcA = os.path.join(d, "a.webm"); open(self.srcA, "wb").close()
        self.srcB = os.path.join(d, "b.webm"); open(self.srcB, "wb").close()
        durs = {self.srcA: durA, self.srcB: durB}  # 逐素材各异（底轨夹紧、叠加层夹紧都用各自时长）
        auds = {self.srcA: audA, self.srcB: audB}
        self.render_calls = []
        self.canvas = {"width": 720, "height": 720, "fit": "contain"}

        old = {
            "bin": screencut._ffmpeg_bin, "usable": screencut.ffmpeg_usable,
            "probe": screencut.probe, "dims": screencut._probe_dims,
            "composite": screencut.render_composite,
            "beautify": screencut.make_beautify_video, "progress": screencut.make_progress_video,
            "burn": screencut.render_burn_ass,
            "ovpre": screencut._prepare_overlay_pre_assets,
        }
        screencut._ffmpeg_bin = lambda: "ffmpeg"
        screencut.ffmpeg_usable = lambda ff: True
        screencut.probe = lambda ff, path: (durs.get(path, 0.0), auds.get(path, False))
        screencut._probe_dims = lambda ff, path: (1280, 720)  # 成片画幅（字幕走原生 ASS 烧录·据此定字号/切分·此处短句放得下·零影响）
        # 预渲染走真 ffmpeg 子进程·编排类门禁不该拉起它（快/稳·预渲染本身由 TestOverlayPreAssets 真跑守）——这里钉成「无资产」（照旧链）
        screencut._prepare_overlay_pre_assets = lambda *a, **k: (None, [], None)

        def fake_composite(ff, srcs, base_keeps, overlays, out, sources_audio, canvas, audios=None,
                           input_flags=None, poster_input=None, pre=None, extra_inputs=None):
            self.render_calls.append({"srcs": list(srcs), "base_keeps": list(base_keeps),
                                      "overlays": list(overlays), "audios": list(sources_audio),
                                      "canvas": dict(canvas), "audio_tracks": list(audios or []),
                                      "input_flags": [list(x) for x in input_flags] if input_flags else None,
                                      "poster_input": poster_input,
                                      "pre": pre, "extra_inputs": list(extra_inputs or [])})
            if render_ok:
                with open(out, "wb") as f:
                    f.write(b"PIP")
            return render_ok

        def make_fake(name):
            def fn(src, out, *, on_status=None):
                with open(out, "wb") as f:
                    f.write(name.encode())
                return {"ok": True, "outPath": out, "report": {}}
            return fn

        def fake_burn_ass(ff, src, ass_path, out, has_audio, *, vf_prefix=None):
            with open(out, "wb") as f:
                f.write(b"SUBBED")  # _burn_export_subtitles 要 os.replace(burned→video)·必须真写出来
            return True

        screencut.render_composite = fake_composite
        screencut.make_beautify_video = make_fake("beautify")
        screencut.make_progress_video = make_fake("progress")
        screencut.render_burn_ass = fake_burn_ass
        self.addCleanup(lambda: (
            setattr(screencut, "_ffmpeg_bin", old["bin"]),
            setattr(screencut, "ffmpeg_usable", old["usable"]),
            setattr(screencut, "probe", old["probe"]),
            setattr(screencut, "_probe_dims", old["dims"]),
            setattr(screencut, "render_composite", old["composite"]),
            setattr(screencut, "make_beautify_video", old["beautify"]),
            setattr(screencut, "make_progress_video", old["progress"]),
            setattr(screencut, "render_burn_ass", old["burn"]),
            setattr(screencut, "_prepare_overlay_pre_assets", old["ovpre"]),
        ))

    def test_base_and_overlay_ok(self):
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out,
            [[0, 0.0, 5.0]],
            [{"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35}],
            canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(len(self.render_calls), 1)
        call = self.render_calls[0]
        self.assertEqual(call["srcs"], [self.srcA, self.srcB])
        self.assertEqual(call["base_keeps"], [(0, 0.0, 5.0, [])])
        self.assertEqual(call["overlays"],
                         [{"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35}])
        self.assertEqual(call["audios"], [True, False], "逐素材 probe 的有无声音传给合成（底轨补静音靠它）")
        r = res["report"]
        self.assertTrue(r.get("composite"))
        self.assertEqual(r.get("segment_count"), 1)
        self.assertEqual(r.get("overlay_count"), 1)
        self.assertEqual(r.get("source_count"), 2)
        self.assertEqual(r.get("segments"), [(0, 0.0, 5.0)], "底轨报表带 source 序号")
        self.assertEqual(r.get("overlays"),
                         [{"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35}])
        self.assertAlmostEqual(r.get("final_s"), 5.0)  # 底轨段原长（叠加层不改成片时长）
        self.assertTrue(r.get("has_audio"))            # 底轨用到有声素材 0
        self.assertEqual(r["canvas"], {"width": 720, "height": 720, "fit": "contain"})

    def test_overlay_clamped_to_source_and_canvas(self):
        # 叠加层：s/e 夹到素材时长(B=10s)、t 夹到 >=0、x/y/w/h 夹到 [0,1]——绝不把越界坐标原样喂给 ffmpeg
        self._install(durB=10.0)
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out,
            [[0, 0.0, 5.0]],
            [{"source": 1, "s": -3.0, "e": 100.0, "t": -1.0, "x": 1.5, "y": -0.2, "w": 2.0, "h": 0.4}],
            canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["overlays"],
                         [{"source": 1, "s": 0.0, "e": 10.0, "t": 0.0,
                           "x": 1.0, "y": 0.0, "w": 1.0, "h": 0.4}])

    def test_overlay_rotate_opacity_normalized_and_reported(self):
        # 叠加层旋转/不透明度：越界 rotate 夹到 [-360,360]、opacity 夹到 [0,1]，
        # 归一后原样喂给合成核并进 report（只在非默认时才带这两个键）
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out,
            [[0, 0.0, 5.0]],
            [{"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35,
              "rotate": 500.0, "opacity": 1.7},   # rotate 夹到 360·opacity 夹到 1.0（1.0=默认→不带键）
             {"source": 1, "s": 0.0, "e": 3.0, "t": 0.0, "x": 0.1, "y": 0.1, "w": 0.3, "h": 0.3,
              "rotate": -30.0, "opacity": 0.5}],   # 正常范围·两键都带
            canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        ov = self.render_calls[0]["overlays"]
        self.assertEqual(len(ov), 2)
        # 第一条：rotate 夹到 360（带键）·opacity 夹到 1.0（=默认→不带键）
        self.assertEqual(ov[0]["rotate"], 360.0)
        self.assertNotIn("opacity", ov[0], "opacity 夹到默认 1.0 → 不带键（零回归·和不填一样）")
        # 第二条：两键都在正常范围·如实带上
        self.assertEqual(ov[1]["rotate"], -30.0)
        self.assertEqual(ov[1]["opacity"], 0.5)
        # report 里的 overlays 与喂给合成核的同口径
        self.assertEqual(res["report"]["overlays"], ov)

    def test_default_overlay_report_has_no_rotate_opacity_keys(self):
        # 零回归红线：不填 rotate/opacity 的叠加层，归一后的字典与老版逐键一致——
        # 绝不凭空多出 rotate/opacity 两个键（老工程/老导出计划一字不动）
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out,
            [[0, 0.0, 5.0]],
            [{"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35}],
            canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        ov = self.render_calls[0]["overlays"][0]
        self.assertEqual(set(ov.keys()), {"source", "s", "e", "t", "x", "y", "w", "h"},
                         "默认叠加层字典只有这八个键·不多不少（零回归）")
        # 显式填 rotate:0 / opacity:1.0（即默认值）也不带键——和不填等价
        res2 = screencut.export_composite(
            [self.srcA, self.srcB], out,
            [[0, 0.0, 5.0]],
            [{"source": 1, "s": 1.0, "e": 4.0, "t": 2.0, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35,
              "rotate": 0.0, "opacity": 1.0}],
            canvas=self.canvas)
        self.assertTrue(res2.get("ok"), res2)
        ov2 = self.render_calls[-1]["overlays"][0]
        self.assertEqual(set(ov2.keys()), {"source", "s", "e", "t", "x", "y", "w", "h"},
                         "显式填默认值(rotate=0/opacity=1) 等价于不填·不带这两个键")

    def test_overlay_out_of_range_source_dropped(self):
        # 叠加层 source 指到不存在的素材 → 丢那条（绝不越界取错素材）·别的照叠
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out,
            [[0, 0.0, 5.0]],
            [{"source": 9, "s": 0.0, "e": 2.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 0.3, "h": 0.3},
             {"source": 1, "s": 0.0, "e": 2.0, "t": 0.0, "x": 0.1, "y": 0.1, "w": 0.3, "h": 0.3}],
            canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        ov = self.render_calls[0]["overlays"]
        self.assertEqual(len(ov), 1)
        self.assertEqual(ov[0]["source"], 1)

    def test_zero_size_or_zero_len_overlay_dropped(self):
        # 空层：切不出实长(e-s<=0.02) 或 框塌成 0 宽/0 高 → 丢掉（绝不叠个隐形层假装叠了）
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out,
            [[0, 0.0, 5.0]],
            [{"source": 1, "s": 1.0, "e": 1.01, "t": 0.0, "x": 0.0, "y": 0.0, "w": 0.3, "h": 0.3},  # 零时长
             {"source": 1, "s": 0.0, "e": 2.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 0.0, "h": 0.3}],  # 零宽
            canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["overlays"], [])
        self.assertEqual(res["report"].get("overlay_count"), 0)

    def test_malformed_overlay_skipped(self):
        # 坏叠加层（太短的序列取不齐 8 个字段）→ 跳过那条·不连累别的（绝不整条炸）
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out,
            [[0, 0.0, 5.0]],
            [(1, 0.0),  # 太短·取不齐字段
             {"source": 1, "s": 0.0, "e": 2.0, "t": 0.0, "x": 0.1, "y": 0.1, "w": 0.3, "h": 0.3}],
            canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(len(self.render_calls[0]["overlays"]), 1)

    def test_no_overlays_is_valid(self):
        # 没有叠加层也合法（退化成纯底轨顺拼·仍走合成路·overlay_count=0）
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA], out, [[0, 0.0, 5.0]], [], canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["overlays"], [])
        self.assertEqual(res["report"].get("overlay_count"), 0)

    def test_base_clamped_to_each_source_duration(self):
        # 底轨各段夹紧到**各自素材**时长（A=8s·B=4s）·与多素材版同口径
        self._install(durA=8.0, durB=4.0)
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out, [[0, 2.0, 100.0], [1, 0.0, 100.0]], [], canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["base_keeps"], [(0, 2.0, 8.0, []), (1, 0.0, 4.0, [])])

    def test_base_empty_no_segments(self):
        # 底轨一段不剩 → no_segments（哪怕有叠加层也不产片·画中画得先有底面）·绝不白跑渲染
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out,
            [[9, 0.0, 3.0]],  # 底轨全越界
            [{"source": 1, "s": 0.0, "e": 2.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 0.3, "h": 0.3}],
            canvas=self.canvas)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_segments")
        self.assertEqual(self.render_calls, [])

    def test_overlay_audio_counts_toward_has_audio(self):
        # 底轨无声、但叠加层用了有声素材 → 成片带音轨（叠加层原声会被混入·report 如实标 has_audio）
        self._install()  # A 有声 · B 无声
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out,
            [[1, 0.0, 5.0]],  # 底轨用无声的 B
            [{"source": 0, "s": 0.0, "e": 2.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 0.3, "h": 0.3}],  # 叠加层用有声的 A
            canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertTrue(res["report"].get("has_audio"), "叠加层有声 → 成片带音轨（叠加层原声混入·绝不假装没声）")

    def test_no_audio_anywhere_report_silent(self):
        # 底轨与叠加层都无声 → 成片无音轨（report has_audio False·不硬造空音轨）
        self._install()  # A 有声 · B 无声
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcB], out,  # 只有无声素材 B
            [[0, 0.0, 5.0]],
            [{"source": 0, "s": 0.0, "e": 2.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 0.3, "h": 0.3}],
            canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertFalse(res["report"].get("has_audio"))

    def test_audio_track_passed_and_reported(self):
        # 纯音频轨（配音/配乐·无画面）：归一到 {source,s,e,t} 传给 render_composite·report 如实带 audio_track_count/audio_tracks
        self._install()  # A 有声 · B 无声
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out,
            [[1, 0.0, 5.0]],  # 底轨用无声的 B（成片本无声）
            [],
            canvas=self.canvas,
            audio_tracks=[{"source": 0, "s": 0.0, "e": 3.0, "t": 2.0}])  # 配音取自有声素材 A·出现在 2.0s
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["audio_tracks"],
                         [{"source": 0, "s": 0.0, "e": 3.0, "t": 2.0}], "配音轨归一后原样传给合成核")
        r = res["report"]
        self.assertEqual(r.get("audio_track_count"), 1)
        self.assertEqual(r.get("audio_tracks"), [{"source": 0, "s": 0.0, "e": 3.0, "t": 2.0}])
        self.assertTrue(r.get("has_audio"), "配音轨用了有声素材 → 成片带音轨（哪怕底轨无声·字幕配音听得见）")

    def test_audio_track_e_none_means_fill_to_end(self):
        # ★2026-09-12 审查发现（诚实红线）：一键成片的解说/配乐产出 e=None（铺满全片），
        #   原先 float(None) 被吞、整条声音静默丢弃还报「已合成」。钉死：e=None＝铺满＝铺到全片结束。
        self._install(durA=20.0)  # A 有声 20s · B 无声 10s
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out,
            [[1, 0.0, 5.0]],  # 底轨 B 5 秒 → 全片输出总长 5s
            [],
            canvas=self.canvas,
            audio_tracks=[{"source": 0, "s": 0.0, "e": None, "t": 0.0}])  # 解说铺满全片
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["audio_tracks"],
                         [{"source": 0, "s": 0.0, "e": 5.0, "t": 0.0}],
                         "e=None 必须归一成「铺到全片结束」（底轨 5s → e=5.0），绝不再整条丢")
        self.assertEqual(res["report"].get("audio_track_count"), 1, "报表必须如实记 1 条音轨（不再 audio_track_count=0）")

    def test_audio_track_e_none_clamped_by_source_and_position(self):
        # e=None 的两个边界：①素材比全片短 → 铺到素材尽头；②t 靠后出现 → 只铺剩余那段
        self._install(durA=20.0)
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out,
            [[1, 0.0, 10.0]],  # 底轨 B 全段 10s
            [],
            canvas=self.canvas,
            audio_tracks=[{"source": 0, "s": 8.0, "e": None, "t": 7.0}])  # 从 7s 铺到 10s＝源内取 3s（8→11）
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["audio_tracks"],
                         [{"source": 0, "s": 8.0, "e": 11.0, "t": 7.0}],
                         "t=7 铺到全片 10s → 源内取 3s（e=11.0）")

    def test_audio_track_clamped_and_dropped(self):
        # 配音轨：s/e 夹到素材时长(A=20s)、t 夹到 >=0、越界 source 丢、切不出实长(e-s<=0.02)丢——绝不把脏值喂给 ffmpeg
        self._install(durA=20.0)
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out, [[0, 0.0, 5.0]], [],
            canvas=self.canvas,
            audio_tracks=[
                {"source": 0, "s": -3.0, "e": 100.0, "t": -1.0},   # 夹成 s=0,e=20,t=0
                {"source": 9, "s": 0.0, "e": 2.0, "t": 0.0},        # 越界 source·丢
                {"source": 0, "s": 5.0, "e": 5.01, "t": 0.0},       # 切不出实长·丢
            ])
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["audio_tracks"],
                         [{"source": 0, "s": 0.0, "e": 20.0, "t": 0.0}])
        self.assertEqual(res["report"].get("audio_track_count"), 1)

    def test_audio_track_malformed_skipped(self):
        # 坏配音项（缺字段/类型不对）→ 跳过那条·不连累别的（绝不整条炸）
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA], out, [[0, 0.0, 5.0]], [],
            canvas=self.canvas,
            audio_tracks=[
                {"source": 0},                                       # 缺 s/e·跳过
                {"s": 0.0, "e": 2.0, "t": 0.0},                      # 缺 source·跳过
                {"source": 0, "s": 0.0, "e": 3.0, "t": 1.0},         # 好的·留
            ])
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["audio_tracks"],
                         [{"source": 0, "s": 0.0, "e": 3.0, "t": 1.0}])

    def test_no_audio_tracks_is_valid(self):
        # 不给配音轨（默认）→ 零回归·audio_track_count=0·audio_tracks 空（现有全部合成导出行为丝毫不变）
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite([self.srcA], out, [[0, 0.0, 5.0]], [], canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["audio_tracks"], [])
        self.assertEqual(res["report"].get("audio_track_count"), 0)
        self.assertEqual(res["report"].get("audio_tracks"), [])

    def _touch_img(self, name="pic.png"):
        p = os.path.join(self.d, name)
        with open(p, "wb") as f:
            f.write(b"\x89PNG\r\n\x1a\n")  # 假 PNG 头·只需文件存在（静态图源不走 probe·不读内容）
        return p

    def test_image_source_skips_probe_and_loops_into_video(self):
        # 静态图源：不走 probe（单张图无「时长」概念·probe 会读出 0 秒误判坏文件）→ 给哨兵时长、恒无声，
        # 并按它被叠加层引用到的最晚结束秒 -loop 1 -t 循环成定长视频流喂进现成叠加链（画框/定时/定位全复用）。
        self._install()
        probed: list = []
        real_probe = screencut.probe
        screencut.probe = lambda ff, path: (probed.append(path), real_probe(ff, path))[1]
        self.addCleanup(lambda: setattr(screencut, "probe", real_probe))
        img = self._touch_img()  # 不在 probe 时长表里·若被 probe 会读出 0 秒 → 若没跳过就会 probe_failed
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, img], out,
            [[0, 0.0, 5.0]],
            [{"source": 1, "s": 0.0, "e": 3.0, "t": 1.0, "x": 0.6, "y": 0.05, "w": 0.3, "h": 0.3}],
            canvas=self.canvas, image_sources=[1])
        self.assertTrue(res.get("ok"), res)
        self.assertNotIn(img, probed, "静态图源绝不走 probe（图没有时长概念·跳过才不会被误判坏文件）")
        self.assertIn(self.srcA, probed, "真视频素材照常 probe")
        flags = self.render_calls[0]["input_flags"]
        self.assertIsNotNone(flags, "有静态图源时应把每素材 -i 前置参数传给渲染")
        self.assertEqual(flags[0], [], "视频素材前置参数留空（裸 -i·零回归）")
        self.assertEqual(flags[1][:3], ["-loop", "1", "-t"], "静态图源以 -loop 1 -t 循环成定长视频流")
        self.assertAlmostEqual(float(flags[1][3]), 3.0 + screencut._IMAGE_LOOP_PAD, places=3,
                               msg="循环时长＝被叠加层引用到的最晚结束秒 + 防丢末帧余量")
        self.assertEqual(self.render_calls[0]["audios"], [True, False], "静态图源恒无声（有无声音表里图恒 False）")
        self.assertEqual(res["report"].get("image_source_count"), 1)

    def test_image_loop_duration_is_max_referenced_end(self):
        # 同一张图被多个叠加层引用 → 循环时长取「最晚结束秒」(+余量)·保证显示最久那次也不被截短
        self._install()
        img = self._touch_img()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, img], out,
            [[0, 0.0, 10.0]],
            [{"source": 1, "s": 0.0, "e": 2.0, "t": 0.0, "x": 0.1, "y": 0.1, "w": 0.3, "h": 0.3},
             {"source": 1, "s": 0.0, "e": 6.0, "t": 3.0, "x": 0.6, "y": 0.6, "w": 0.3, "h": 0.3}],
            canvas=self.canvas, image_sources=[1])
        self.assertTrue(res.get("ok"), res)
        flags = self.render_calls[0]["input_flags"]
        self.assertAlmostEqual(float(flags[1][3]), 6.0 + screencut._IMAGE_LOOP_PAD, places=3,
                               msg="多层引用同图·循环时长取最晚结束秒")

    def test_no_image_sources_is_zero_regression(self):
        # 不给静态图源（默认）→ 渲染不带任何前置参数（input_flags=None·裸 -i·现有合成行为丝毫不变）
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, self.srcB], out, [[0, 0.0, 5.0]],
            [{"source": 1, "s": 0.0, "e": 3.0, "t": 1.0, "x": 0.6, "y": 0.05, "w": 0.3, "h": 0.3}],
            canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertIsNone(self.render_calls[0]["input_flags"], "无静态图源时不传前置参数（零回归）")
        self.assertEqual(res["report"].get("image_source_count"), 0)

    def test_image_source_index_out_of_range_ignored(self):
        # imageSources 指到不存在的素材下标 → 忽略（绝不越界）·当作没有静态图源·不带前置参数
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA], out, [[0, 0.0, 5.0]], [],
            canvas=self.canvas, image_sources=[9, -1])
        self.assertTrue(res.get("ok"), res)
        self.assertIsNone(self.render_calls[0]["input_flags"])
        self.assertEqual(res["report"].get("image_source_count"), 0)

    def test_poster_source_baked_when_contain(self):
        # 智能海报（背景图·非画中画）：contain 装框时把它当静态图并进来→透传成 render 的 poster_input·loop 到整片时长·回执 poster=True。
        self._install()
        img = self._touch_img("poster.png")
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, img], out,
            [[0, 0.0, 5.0]], [],
            canvas={"width": 720, "height": 720, "fit": "contain"},
            poster_source=1)
        self.assertTrue(res.get("ok"), res)
        call = self.render_calls[0]
        self.assertEqual(call["poster_input"], 1, "海报下标应透传给合成核当垫底背景")
        flags = call["input_flags"]
        self.assertIsNotNone(flags, "有海报（静态图）时应把每素材 -i 前置参数传给渲染")
        self.assertEqual(flags[1][:3], ["-loop", "1", "-t"], "海报以 -loop 1 -t 循环成定长背景流")
        self.assertAlmostEqual(float(flags[1][3]), 5.0 + screencut._IMAGE_LOOP_PAD, places=3,
                               msg="海报循环时长＝底轨总时长 + 防丢末帧余量（铺满整片·配合 overlay shortest=1 不拉长段）")
        self.assertEqual(call["audios"], [True, False], "海报作静态图恒无声")
        r = res["report"]
        self.assertTrue(r.get("poster"), "回执应如实报海报已烧进成片")
        self.assertEqual(r.get("image_source_count"), 0, "海报不计入画中画静态图数（单列 poster 字段）")

    def test_poster_dropped_on_cover_and_blur(self):
        # cover/blur 铺满画布无黑边·海报无处可露 → 弃用（poster_input=None·回执 poster=False）·但海报 -i 仍占位不越界（兜底 loop）
        self._install()
        img = self._touch_img("poster.png")
        out = os.path.join(self.d, "pip.mp4")
        for fit in ("cover", "blur"):
            self.render_calls.clear()
            res = screencut.export_composite(
                [self.srcA, img], out, [[0, 0.0, 5.0]], [],
                canvas={"width": 720, "height": 720, "fit": fit},
                poster_source=1)
            self.assertTrue(res.get("ok"), (fit, res))
            self.assertIsNone(self.render_calls[0]["poster_input"], f"{fit} 铺满无黑边·海报应弃用")
            self.assertFalse(res["report"].get("poster"), f"{fit} 回执 poster 应为 False")

    def test_poster_source_out_of_range_ignored(self):
        # posterSource 指到不存在的下标 → 忽略（poster_input=None·回执 poster=False·零回归）
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA], out, [[0, 0.0, 5.0]], [],
            canvas=self.canvas, poster_source=9)
        self.assertTrue(res.get("ok"), res)
        self.assertIsNone(self.render_calls[0]["poster_input"])
        self.assertFalse(res["report"].get("poster"))

    def test_no_poster_is_zero_regression(self):
        # 不给海报（默认）→ poster_input=None·回执 poster=False（现有导出行为丝毫不变）
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite([self.srcA], out, [[0, 0.0, 5.0]], [], canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertIsNone(self.render_calls[0]["poster_input"])
        self.assertFalse(res["report"].get("poster"))

    def test_base_box_threaded_into_base_keeps_as_fifth(self):
        # 底轨这段被拖成画中画框（W6·导出段第 5 位 box）→ base_keeps 里成 5 元 (p,s,e,effects,box·收口画布内)；
        #   报表 segments 仍只报 (p,s,e)、final_s 仍是底轨段原长——框只改「这段画面摆哪、多大」，绝不改成片时长/结构报表。
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA], out,
            [[0, 0.0, 5.0, [], {"x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}]],
            [], canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["base_keeps"],
                         [(0, 0.0, 5.0, [], {"x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5})])
        self.assertEqual(res["report"]["segments"], [(0, 0.0, 5.0)], "报表段仍 (p,s,e)·框不进结构报表")
        self.assertAlmostEqual(res["report"]["final_s"], 5.0, msg="成片时长＝底轨段原长·拖框不改")

    def test_base_zero_area_box_falls_back_to_no_box(self):
        # 框塌成 0 面积（脏/退化）→ 当没拖框·base_keeps 回落 4 元（照旧铺满画布·零回归）
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA], out,
            [[0, 0.0, 5.0, [], {"x": 0.1, "y": 0.1, "w": 0.0, "h": 0.5}]],
            [], canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["base_keeps"], [(0, 0.0, 5.0, [])])

    def test_base_no_box_is_zero_regression(self):
        # 没框（老工程/没拖过）→ base_keeps 4 元·与拖框功能上线前一字不差
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite([self.srcA], out, [[0, 0.0, 5.0]], [], canvas=self.canvas)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.render_calls[0]["base_keeps"], [(0, 0.0, 5.0, [])])

    def test_finish_tail_shared(self):
        # 收尾与单/多素材共用 _finish_export：整片效果 + 逐句字幕都真套上·如实回执（绝不预览像样、导出却少东西）
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        cues = [{"start": 1.0, "end": 3.0, "text": "画中画也能烧字幕"}]
        res = screencut.export_composite(
            [self.srcA], out, [[0, 0.0, 5.0]], [],
            canvas=self.canvas, output_effects=["progress", "beautify"], cues=cues)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(res["report"].get("output_effects"), ["beautify", "progress"], "整片效果去重定序后如实回执")
        self.assertEqual(res["report"].get("subtitle_cues"), 1, "逐句字幕真烧进·如实回执句数")

    def test_missing_source_file_honest(self):
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite(
            [self.srcA, os.path.join(self.d, "ghost.webm")], out, [[0, 0.0, 3.0]], [], canvas=self.canvas)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_source")

    def test_no_sources_honest(self):
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite([], out, [[0, 0.0, 3.0]], [], canvas=self.canvas)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_source")

    def test_missing_or_bad_canvas_honest(self):
        # 画布缺省/为 0 都不行（底轨归一、叠加框定位都要画布）·且绝不白跑渲染
        self._install()
        out = os.path.join(self.d, "pip.mp4")
        for bad in (None, {}, {"width": 0, "height": 720}, {"width": 720, "height": 0}):
            res = screencut.export_composite([self.srcA], out, [[0, 0.0, 3.0]], [], canvas=bad)
            self.assertFalse(res.get("ok"), bad)
            self.assertEqual(res.get("reason"), "no_canvas", bad)
        self.assertEqual(self.render_calls, [])

    def test_probe_failed_honest(self):
        self._install(durA=0.0)  # 读不出时长
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite([self.srcA], out, [[0, 0.0, 3.0]], [], canvas=self.canvas)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "probe_failed")

    def test_render_failed_honest(self):
        self._install(render_ok=False)
        out = os.path.join(self.d, "pip.mp4")
        res = screencut.export_composite([self.srcA], out, [[0, 0.0, 5.0]], [], canvas=self.canvas)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "render_failed")


@unittest.skipUnless(screencut.ffmpeg_usable(screencut._ffmpeg_bin()),
                     "本机没有可用 ffmpeg，跳过画中画合成真机像素级实证")
class TestExportCompositeRealFfmpeg(unittest.TestCase):
    """真机端到端·**像素级 + 音轨实证**：底轨纯红 1.5s（无声），叠加层纯绿(lime)铺满画布只在 [0,1]s 显示。
    ① 采成片 t=0.5s 的帧应**绿色为主**（证明叠加层真叠上去了·不是没画、也不是画个假效果糊弄），
       t=1.3s 的帧应**红色为主**（证明叠加流放完后底轨继续走完·eof_action=pass 没把底轨截短）；成片时长 ~1.5s（底轨全长）。
    ② 底轨无声、叠加层带 440Hz 正弦声：成片应**真带音轨**（证明叠加层原声被垫静音床后混入·不是悄悄丢了假装没声）。没 ffmpeg 时整类跳过。"""

    @classmethod
    def setUpClass(cls):
        import tempfile
        import subprocess
        cls._ff = screencut._ffmpeg_bin()
        cls._dir = tempfile.mkdtemp(prefix="owl_composite_gate_")
        cls._red = os.path.join(cls._dir, "red.mp4")            # 纯红 320x240 · 15fps · 1.5s · 无声（底轨）
        cls._green = os.path.join(cls._dir, "green.mp4")        # 纯绿(lime) 320x240 · 15fps · 1.0s · 无声（叠加层·像素证）
        cls._greensnd = os.path.join(cls._dir, "greensnd.mp4")  # 纯绿(lime) + 440Hz 正弦声 · 1.0s（叠加层·音轨证）
        cls._blue_png = os.path.join(cls._dir, "blue.png")      # 纯蓝静态图 320x240（静态图源/智能海报背景·证「图垫底/循环成视频流真叠上」）
        cls._rednarrow = os.path.join(cls._dir, "rednarrow.mp4")  # 窄红 80x240 · 15fps · 1.5s · 无声（底轨·装进 320x240 画布 contain 留左右黑边→给海报露出）
        subprocess.run([cls._ff, "-y", "-hide_banner",
                        "-f", "lavfi", "-i", "color=c=red:size=320x240:rate=15:duration=1.5",
                        "-pix_fmt", "yuv420p", cls._red], capture_output=True, timeout=120)
        subprocess.run([cls._ff, "-y", "-hide_banner",
                        "-f", "lavfi", "-i", "color=c=red:size=80x240:rate=15:duration=1.5",
                        "-pix_fmt", "yuv420p", cls._rednarrow], capture_output=True, timeout=120)
        subprocess.run([cls._ff, "-y", "-hide_banner",
                        "-f", "lavfi", "-i", "color=c=lime:size=320x240:rate=15:duration=1.0",
                        "-pix_fmt", "yuv420p", cls._green], capture_output=True, timeout=120)
        subprocess.run([cls._ff, "-y", "-hide_banner",
                        "-f", "lavfi", "-i", "color=c=lime:size=320x240:rate=15:duration=1.0",
                        "-f", "lavfi", "-i", "sine=frequency=440:duration=1.0",
                        "-shortest", "-pix_fmt", "yuv420p", cls._greensnd], capture_output=True, timeout=120)
        subprocess.run([cls._ff, "-y", "-hide_banner",
                        "-f", "lavfi", "-i", "color=c=blue:size=320x240",
                        "-frames:v", "1", cls._blue_png], capture_output=True, timeout=120)

    @classmethod
    def tearDownClass(cls):
        import shutil
        shutil.rmtree(cls._dir, ignore_errors=True)

    def _sample_rgb(self, path, t):
        # 采成片 t 秒处一帧、缩到 1×1（整帧取平均色·底/叠都是纯色故平均即该色）、转 rgb24 读 3 字节 → (R,G,B)
        import subprocess
        p = subprocess.run(
            [self._ff, "-hide_banner", "-nostats", "-i", path, "-ss", f"{t:.3f}",
             "-vf", "scale=1:1,format=rgb24", "-frames:v", "1", "-f", "rawvideo", "-"],
            capture_output=True, timeout=60)
        data = p.stdout or b""
        self.assertGreaterEqual(len(data), 3, "应能从成片采到 1 像素 RGB")
        return data[0], data[1], data[2]

    def test_overlay_composites_and_base_survives(self):
        out = os.path.join(self._dir, "pip.mp4")
        res = screencut.export_composite(
            [self._red, self._green], out,
            [[0, 0.0, 1.5]],  # 底轨：纯红全程 1.5s
            [{"source": 1, "s": 0.0, "e": 1.0, "t": 0.0,
              "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0}],  # 叠加层：纯绿铺满画布·成片 [0,1]s 显示
            canvas={"width": 320, "height": 240, "fit": "contain"})
        self.assertTrue(res.get("ok"), res)
        self.assertTrue(os.path.isfile(out) and os.path.getsize(out) > 0)
        r = res["report"]
        self.assertTrue(r.get("composite"))
        self.assertEqual(r.get("overlay_count"), 1)
        self.assertEqual(r.get("segment_count"), 1)

        # t=0.5s：叠加层（绿）正显示、铺满画布 → 采样绿色为主（G 明显高于 R/B）——叠加层真叠上去了
        r0, g0, b0 = self._sample_rgb(out, 0.5)
        self.assertGreater(g0, r0 + 40, f"t=0.5 应绿色为主（叠加层真叠上）·实采 RGB=({r0},{g0},{b0})")
        self.assertGreater(g0, b0 + 40, f"t=0.5 应绿色为主·实采 RGB=({r0},{g0},{b0})")

        # t=1.3s：叠加层已结束(>1.0s)、底轨继续(eof_action=pass) → 采样红色为主（R 明显高于 G/B）——底轨没被截短
        r1, g1, b1 = self._sample_rgb(out, 1.3)
        self.assertGreater(r1, g1 + 40, f"t=1.3 应红色为主（底轨没被截短）·实采 RGB=({r1},{g1},{b1})")
        self.assertGreater(r1, b1 + 40, f"t=1.3 应红色为主·实采 RGB=({r1},{g1},{b1})")

        # 成片时长 ~1.5s（底轨全长）——叠加层只 1.0s 也没把成片截短（再证 eof_action=pass）
        dur, _ = screencut.probe(self._ff, out)
        self.assertAlmostEqual(dur, 1.5, delta=0.4, msg="成片应保底轨全长 1.5s·叠加层短也不截短")

    def test_base_track_cover_image_first_second_really_renders(self):
        # 智能封面上轨（用户 2026-07-20「封面图在轨道上占用1秒时间·导出的视频前一秒就是封面图」）：
        # 底轨首段＝静态封面图（image_sources 循环成定长视频流）、后接视频段——成片前一秒必须真是封面图、之后是视频。
        import subprocess
        cover = os.path.join(self._dir, "cover.png")
        subprocess.run(
            [self._ff, "-y", "-hide_banner", "-loglevel", "error",
             "-f", "lavfi", "-i", "color=c=blue:size=320x240", "-frames:v", "1", cover],
            check=True, capture_output=True, timeout=60)
        out = os.path.join(self._dir, "covered.mp4")
        res = screencut.export_composite(
            [cover, self._red], out,
            [[0, 0.0, 1.0], [1, 0.0, 1.5]],  # 底轨：封面图 1s（静图）＋ 红视频 1.5s（导出顺拼·空档已被时间线层抹掉）
            [],  # 无叠加层（封面就在底轨上）
            canvas={"width": 320, "height": 240, "fit": "contain"}, image_sources=[0])
        self.assertTrue(res.get("ok"), f"封面图在底轨的导出必须成功: {res}")
        # t=0.5：封面图（蓝）正显示——前一秒就是封面
        r0, g0, b0 = self._pixel_at(out, 0.5, 160, 120)
        self.assertGreater(b0, r0 + 40, f"t=0.5 应是封面图（蓝）·实采 RGB=({r0},{g0},{b0})")
        self.assertGreater(b0, g0 + 40, f"t=0.5 应是封面图（蓝）·实采 RGB=({r0},{g0},{b0})")
        # t=1.5：封面已过、视频段（红）在播——封面只占 1 秒不多不少
        r1, g1, b1 = self._pixel_at(out, 1.5, 160, 120)
        self.assertGreater(r1, g1 + 40, f"t=1.5 应是视频段（红）·实采 RGB=({r1},{g1},{b1})")
        dur, _ = screencut.probe(self._ff, out)
        self.assertAlmostEqual(dur, 2.5, delta=0.4, msg="成片时长＝封面 1s + 视频 1.5s")

    def test_overlay_audio_mixed_into_silent_base(self):
        # 旗舰场景（摄像头麦克声叠在无声的桌面录屏上）：底轨无声、叠加层带 440Hz 正弦声。
        # 成片必须真带音轨——证明叠加层原声被垫上静音床后混进成片、不是悄悄丢了假装没声。
        out = os.path.join(self._dir, "pip_audio.mp4")
        res = screencut.export_composite(
            [self._red, self._greensnd], out,
            [[0, 0.0, 1.5]],  # 底轨：纯红全程 1.5s（无声）
            [{"source": 1, "s": 0.0, "e": 1.0, "t": 0.0,
              "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0}],  # 叠加层：带 440Hz 声·成片 [0,1]s 显示
            canvas={"width": 320, "height": 240, "fit": "contain"})
        self.assertTrue(res.get("ok"), res)
        self.assertTrue(os.path.isfile(out) and os.path.getsize(out) > 0)
        # 回执如实说「有音轨」（底轨无声但叠加层有声 → has_audio 应为 True）
        self.assertTrue(res["report"].get("has_audio"), "底轨无声+叠加层有声·回执应如实报有音轨")
        # 成片真带音轨（探流·证明叠加层原声真混进去了·不是回执吹牛）
        dur, has_audio = screencut.probe(self._ff, out)
        self.assertTrue(has_audio, "成片应真带音轨（叠加层原声被垫静音床后混入）")

    def test_muted_overlay_audio_really_removed(self):
        # 挂 mute 的叠加层（用户 2026-07-19「生成视频自动去声」）：画面照常被叠上，但它的 440Hz 原声绝不进成片。
        #   真机实证——这条曾真抓到 bug：export_composite 归一层曾把 effects 丢掉、静音被悄悄抹掉（滤镜层对、归一层丢）。
        out = os.path.join(self._dir, "pip_muted.mp4")
        res = screencut.export_composite(
            [self._red, self._greensnd], out,
            [[0, 0.0, 1.5]],  # 底轨：纯红全程 1.5s（无声）
            [{"source": 1, "s": 0.0, "e": 1.0, "t": 0.0,
              "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0, "effects": ["mute"]}],  # 挂 mute 的带声叠加层
            canvas={"width": 320, "height": 240, "fit": "contain"})
        self.assertTrue(res.get("ok"), res)
        # 底轨无声、唯一叠加层被静音 → 成片应无音轨（既不混它的原声、也不硬造空音轨）
        dur, has_audio = screencut.probe(self._ff, out)
        self.assertFalse(has_audio, "挂 mute 的叠加层原声绝不进成片（底轨无声时也不硬造空音轨）")
        # 画面照常叠上：t=0.5 采样绿色为主（静音只去声·不去画面）
        r0, g0, b0 = self._sample_rgb(out, 0.5)
        self.assertGreater(g0, r0 + 40, f"静音层画面照常叠上·实采 RGB=({r0},{g0},{b0})")
        self.assertAlmostEqual(dur, 1.5, delta=0.4, msg="成片应保底轨全长 1.5s")

    def _pixel_at(self, path, t, x, y):
        # 采成片 t 秒处指定坐标的单像素 RGB（crop 1×1 到 (x,y)·-ss 前置快速定位）——外形遮罩/玻璃亮环要逐点看，整帧平均看不出来
        import subprocess
        p = subprocess.run(
            [self._ff, "-hide_banner", "-nostats", "-ss", f"{t:.3f}", "-i", path,
             "-vf", f"crop=1:1:{x}:{y},format=rgb24", "-frames:v", "1", "-f", "rawvideo", "-"],
            capture_output=True, timeout=60)
        data = p.stdout or b""
        self.assertGreaterEqual(len(data), 3, f"应能从成片采到像素 ({x},{y})")
        return data[0], data[1], data[2]

    def test_circle_glass_border_really_renders(self):
        # 圆形+玻璃边框组合真渲染（用户 2026-07-20 真机坑：geq 选项名 `alpha=` 非法→ffmpeg 拒整张滤镜图→「画中画合成导出失败」）。
        #   字符串门禁看串「像」对的抓不到，必须真跑一次成片（7e）。顺带像素级证：圆外透底、圆内是叠加层、贴缘亮环真提亮。
        out = os.path.join(self._dir, "pip_circle_glass.mp4")
        res = screencut.export_composite(
            [self._red, self._green], out,
            [[0, 0.0, 1.5]],  # 底轨：纯红全程 1.5s
            [{"source": 1, "s": 0.0, "e": 1.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0,
              "shape": "circle", "border": "glass"}],  # 纯绿铺满画布·圆形+玻璃边
            canvas={"width": 320, "height": 240, "fit": "contain"})
        self.assertTrue(res.get("ok"), f"圆形+玻璃边框导出必须成功（geq 选项名非法曾让这步 render_failed）: {res}")
        # 圆心 (160,120)：叠加层的绿（遮罩内原样保留）
        r0, g0, b0 = self._pixel_at(out, 0.5, 160, 120)
        self.assertGreater(g0, r0 + 40, f"圆心应是叠加层的绿·实采 RGB=({r0},{g0},{b0})")
        self.assertGreater(g0, b0 + 40, f"圆心应是叠加层的绿·实采 RGB=({r0},{g0},{b0})")
        # 角 (5,5)：圆外→alpha 清 0→透出底轨的红（圆形遮罩真烧）
        r1, g1, b1 = self._pixel_at(out, 0.5, 5, 5)
        self.assertGreater(r1, g1 + 40, f"圆外角点应透出底轨的红·实采 RGB=({r1},{g1},{b1})")
        self.assertGreater(r1, b1 + 40, f"圆外角点应透出底轨的红·实采 RGB=({r1},{g1},{b1})")
        # 圆内顶左 (100,80)：也是内容的绿——色度面回归（geq 的 cb/cr 只有一半分辨率·曾把亮环的色度归中错位烧进内容区染出灰斑）
        r4, g4, b4 = self._pixel_at(out, 0.5, 100, 80)
        self.assertGreater(g4, r4 + 40, f"圆内顶左应是内容的绿（色度绝不错位染灰）·实采 RGB=({r4},{g4},{b4})")
        self.assertGreater(g4, b4 + 40, f"圆内顶左应是内容的绿（色度绝不错位染灰）·实采 RGB=({r4},{g4},{b4})")
        # 贴圆缘 (279,120)：半径 119 落在高光棱线带（宽 max(2,240×0.006)=2px·对齐预览 2px 亮环）→近纯白（红蓝通道比圆心明显抬）
        r2, g2, b2 = self._pixel_at(out, 0.5, 279, 120)
        self.assertGreater(r2, r0 + 15, f"玻璃亮环比圆心提亮·圆心 R={r0} 环 R={r2}")
        # 棱线内侧 (277,120)：半径 117 落在深色勾线带（压暗 −26↔−38·保留内容色）→ 比圆心明显暗但仍是绿（刻面立体感）
        r6, g6, b6 = self._pixel_at(out, 0.5, 277, 120)
        self.assertLess(g6, g0 - 25, f"高光棱线内侧深色勾线必须比内容暗（明暗相衬棱线才立体）·圆心 G={g0} 勾线 G={g6}")
        self.assertGreater(g6, r6 + 40, f"深色勾线只压亮度不染色（仍是内容的绿）·实采 RGB=({r6},{g6},{b6})")

    def test_rounded_glass_border_really_renders(self):
        # 圆角+玻璃边框组合真渲染（与圆形同根 bug 的另一分支·一起钉死）。
        out = os.path.join(self._dir, "pip_rounded_glass.mp4")
        res = screencut.export_composite(
            [self._red, self._green], out,
            [[0, 0.0, 1.5]],
            [{"source": 1, "s": 0.0, "e": 1.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0,
              "shape": "rounded", "border": "glass"}],
            canvas={"width": 320, "height": 240, "fit": "contain"})
        self.assertTrue(res.get("ok"), f"圆角+玻璃边框导出必须成功: {res}")
        r0, g0, b0 = self._pixel_at(out, 0.5, 160, 120)          # 中心：叠加层的绿
        self.assertGreater(g0, r0 + 40, f"圆角中心应是叠加层的绿·实采 RGB=({r0},{g0},{b0})")
        r1, g1, b1 = self._pixel_at(out, 0.5, 3, 3)              # 圆弧外远角点：外形遮罩清空内容→透出红底（距圆弧远·光晕已淡尽）
        self.assertGreater(r1, 180, f"圆弧外远角点红底仍透出（内容已遮罩清空）·实采 RGB=({r1},{g1},{b1})")
        r5, g5, b5 = self._pixel_at(out, 0.5, 8, 8)              # 贴圆弧外 3~4px：玻璃光晕贴着圆弧烧上来（与预览一致）→ B 被抬起
        self.assertGreater(b5, 40, f"贴圆弧处有玻璃光晕（蓝白·与预览形外光晕一致）·实采 RGB=({r5},{g5},{b5})")
        r2, g2, b2 = self._pixel_at(out, 0.5, 160, 1)            # 顶边贴缘 1px：亮核环（宽 2px·旧式 r+bd 边带会把顶边 41px 全刷亮·已根治）
        self.assertGreater(r2, r0 + 15, f"玻璃亮环比中心提亮·中心 R={r0} 环 R={r2}")
        r3, g3, b3 = self._pixel_at(out, 0.5, 160, 30)           # 顶边内 30px（旧式边带会误刷亮）：必须是内容绿·绝不被环带误染
        self.assertGreater(g3, r3 + 40, f"顶边内 30px 应是内容绿（环带绝不吃进内容区·旧式 r+bd 边带会把这里刷白）·实采 RGB=({r3},{g3},{b3})")

    def test_glass_border_breathes_over_time_really_renders(self):
        # ★用户 2026-07-20「玻璃边框导出的视频就没有预览的呼吸效果了·和预览差距较大」——亮环亮度随帧时间 T 按 3.2s 周期正弦呼吸。
        #   真渲染 3.2s（圆形+矩形两路都验）：sin 峰值 T=0.8s（lum≈255）vs 谷值 T=2.4s（lum≈225·幅度已收敛）采同一环点——
        #   峰值必须明显亮于谷值（呼吸真动·不是静态环）、谷值仍明显亮于内容（环始终在不消失）。
        import subprocess
        red4 = os.path.join(self._dir, "red4.mp4")
        green4 = os.path.join(self._dir, "green4.mp4")
        for path, col, dur in ((red4, "red", 3.4), (green4, "lime", 3.4)):
            subprocess.run(
                [self._ff, "-y", "-hide_banner", "-loglevel", "error",
                 "-f", "lavfi", "-i", f"color=c={col}:size=320x240:rate=15:duration={dur}",
                 "-c:v", "libx264", "-pix_fmt", "yuv420p", path],
                check=True, capture_output=True, timeout=120)

        # ① 圆形+玻璃：环点 (278,120)——半径 120·亮核带 118~120（宽 max(2,240×0.006)=2px）·该点距心 118 必在环上
        out = os.path.join(self._dir, "pip_circle_glass_breath.mp4")
        res = screencut.export_composite(
            [red4, green4], out,
            [[0, 0.0, 3.2]],
            [{"source": 1, "s": 0.0, "e": 3.2, "t": 0.0, "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0,
              "shape": "circle", "border": "glass"}],
            canvas={"width": 320, "height": 240, "fit": "contain"})
        self.assertTrue(res.get("ok"), f"圆形+玻璃 3.2s 导出必须成功: {res}")
        rc, _, _ = self._pixel_at(out, 0.5, 160, 120)           # 圆心内容（绿·R≈0·对照组）
        peak = self._pixel_at(out, 0.8, 278, 120)[0]
        trough = self._pixel_at(out, 2.4, 278, 120)[0]
        self.assertGreaterEqual(peak, trough + 4, f"亮环必须随时间呼吸：峰值 R={peak} 谷值 R={trough}（幅度已收敛·静态环则两刻相等）")
        self.assertGreater(trough, rc + 60, f"谷值亮环仍在不消失：谷值 R={trough} 内容 R={rc}")

        # ② 矩形+玻璃（drawbox→geq 呼吸新路的真渲染实证）：环点 (1,120)——贴左边亮核带（厚 max(2,240×0.006)=2px·对齐预览 2px）
        out2 = os.path.join(self._dir, "pip_rect_glass_breath.mp4")
        res2 = screencut.export_composite(
            [red4, green4], out2,
            [[0, 0.0, 3.2]],
            [{"source": 1, "s": 0.0, "e": 3.2, "t": 0.0, "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0,
              "border": "glass"}],
            canvas={"width": 320, "height": 240, "fit": "contain"})
        self.assertTrue(res2.get("ok"), f"矩形+玻璃（geq 呼吸描边）导出必须成功: {res2}")
        rc2, _, _ = self._pixel_at(out2, 0.5, 160, 120)
        peak2 = self._pixel_at(out2, 0.8, 1, 120)[0]
        trough2 = self._pixel_at(out2, 2.4, 1, 120)[0]
        self.assertGreaterEqual(peak2, trough2 + 4, f"矩形亮环同样呼吸：峰值 R={peak2} 谷值 R={trough2}（幅度已收敛）")
        self.assertGreater(trough2, rc2 + 60, f"矩形谷值亮环仍在：谷值 R={trough2} 内容 R={rc2}")

    def test_glass_glow_outside_shape_really_renders(self):
        # ★用户 2026-07-20「加上玻璃边框，导出的视频还是没有和视频预览中的效果」——预览最抢眼的是**形外那圈柔和呼吸光晕**，
        #   导出此前只有贴形亮环。真渲染实证形外光晕：在**外形之外**的底面上采样（红底·B≈0），光晕（蓝白）把 B 抬起、且随时间呼吸（峰>谷）。
        import subprocess
        red4 = os.path.join(self._dir, "red4g.mp4")
        green4 = os.path.join(self._dir, "green4g.mp4")
        for path, col in ((red4, "red"), (green4, "lime")):
            subprocess.run(
                [self._ff, "-y", "-hide_banner", "-loglevel", "error",
                 "-f", "lavfi", "-i", f"color=c={col}:size=320x240:rate=15:duration=3.4",
                 "-c:v", "libx264", "-pix_fmt", "yuv420p", path],
                check=True, capture_output=True, timeout=120)

        # ① 圆形：圆半径 120、圆心 (160,120) → 形外光晕采样点 (286,120)（距心 126·圆外 6px 的光晕区·垫边内）
        out = os.path.join(self._dir, "pip_circle_glow.mp4")
        res = screencut.export_composite(
            [red4, green4], out, [[0, 0.0, 3.2]],
            [{"source": 1, "s": 0.0, "e": 3.2, "t": 0.0, "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0,
              "shape": "circle", "border": "glass"}],
            canvas={"width": 320, "height": 240, "fit": "contain"})
        self.assertTrue(res.get("ok"), f"圆形+玻璃光晕导出必须成功: {res}")
        base_b = self._pixel_at(out, 0.8, 10, 10)[2]            # 远角：光晕外·纯红底 B≈0（对照）
        gp = self._pixel_at(out, 0.8, 286, 120)[2]              # 光晕区·呼吸峰值
        gt = self._pixel_at(out, 2.4, 286, 120)[2]              # 光晕区·呼吸谷值
        self.assertGreater(gt, base_b + 8, f"圆形形外必须有光晕（谷值也在）：谷值 B={gt} 底 B={base_b}")
        self.assertGreaterEqual(gp, gt + 20, f"光晕必须随时间呼吸：峰值 B={gp} 谷值 B={gt}")
        # 内容区绝不被光晕染：圆心仍是绿
        r0, g0, b0 = self._pixel_at(out, 0.8, 160, 120)
        self.assertGreater(g0, r0 + 40, f"圆心仍是叠加层的绿·实采 RGB=({r0},{g0},{b0})")

        # ② 矩形（半幅框 [80,240)×[60,180)）：形外采样点 (78,120)——内容左缘外 2px 的光晕区
        out2 = os.path.join(self._dir, "pip_rect_glow.mp4")
        res2 = screencut.export_composite(
            [red4, green4], out2, [[0, 0.0, 3.2]],
            [{"source": 1, "s": 0.0, "e": 3.2, "t": 0.0, "x": 0.25, "y": 0.25, "w": 0.5, "h": 0.5,
              "border": "glass"}],
            canvas={"width": 320, "height": 240, "fit": "contain"})
        self.assertTrue(res2.get("ok"), f"矩形+玻璃光晕导出必须成功: {res2}")
        base_b2 = self._pixel_at(out2, 0.8, 10, 10)[2]
        gp2 = self._pixel_at(out2, 0.8, 78, 120)[2]
        gt2 = self._pixel_at(out2, 2.4, 78, 120)[2]
        self.assertGreater(gt2, base_b2 + 8, f"矩形形外必须有光晕（谷值也在）：谷值 B={gt2} 底 B={base_b2}")
        self.assertGreaterEqual(gp2, gt2 + 20, f"矩形光晕同样呼吸：峰值 B={gp2} 谷值 B={gt2}")
        # 内容区绝不被光晕染：框中心仍是绿
        r1, g1, b1 = self._pixel_at(out2, 0.8, 160, 120)
        self.assertGreater(g1, r1 + 40, f"矩形框中心仍是叠加层的绿·实采 RGB=({r1},{g1},{b1})")

    def test_circle_no_crop_auto_square_crop_really_renders(self):
        # ★用户 2026-07-20「圆形被拉伸变形·横向变窄竖向变长」真渲染实证（7e）：圆形画中画**没显式裁剪**时，
        #   导出链自动按素材真实宽高 min(iw,ih) 居中方形裁（与前端 circleAutoCrop 同一口径）——
        #   横版 640×360 叠加层左缘 30% 红竖条：自动裁（取源中 50%·160~480px）把红条（0~192px）裁得只剩细缝→采样点纯绿；
        #   若退回旧 fill 拉伸，红条被压到框左 30%（x<96）仍盖住采样点→红。一个像素点铁证「裁 vs 拉伸」。
        import subprocess
        src = os.path.join(self._dir, "redbar_green.mp4")
        subprocess.run(
            [self._ff, "-y", "-hide_banner", "-loglevel", "error",
             "-f", "lavfi", "-i", "color=c=lime:size=640x360:rate=15:duration=1.0,drawbox=x=0:y=0:w=192:h=360:color=red:t=fill",
             "-c:v", "libx264", "-pix_fmt", "yuv420p", src],
            check=True, capture_output=True, timeout=120)
        out = os.path.join(self._dir, "pip_circle_nocrop.mp4")
        res = screencut.export_composite(
            [self._red, src], out,
            [[0, 0.0, 1.5]],  # 底轨：纯红全程 1.5s
            [{"source": 1, "s": 0.0, "e": 1.0, "t": 0.0, "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0,
              "shape": "circle"}],  # 圆形·无 crop（老工程形态）→ 必须自动居中方形裁
            canvas={"width": 320, "height": 240, "fit": "contain"})
        self.assertTrue(res.get("ok"), f"圆形无裁导出必须成功: {res}")
        # 采样点 (80,120)：圆内左缘（dist=80<R=120）。自动裁→源裁区 160~480 里红条只剩 x<32/360≈9%→框内 x<61 才是红·该点纯绿；
        #   旧 fill 拉伸→红条占框左 30%（x<96）·该点红。
        r0, g0, b0 = self._pixel_at(out, 0.5, 80, 120)
        self.assertGreater(g0, r0 + 40, f"圆内左缘应是绿（红竖条已被自动方形裁裁掉·没裁则此点必红）·实采 RGB=({r0},{g0},{b0})")
        # 圆心 (160,120)：两种路径都绿（源中 50% 本是绿）·作对照组证采样法本身没坏
        r1, g1, b1 = self._pixel_at(out, 0.5, 160, 120)
        self.assertGreater(g1, r1 + 40, f"圆心应是绿·实采 RGB=({r1},{g1},{b1})")

    def test_static_image_overlay_composites_and_base_survives(self):
        # 字幕一键配图旗舰场景：一张**静态图**（纯蓝 PNG·无「时长」）当画中画叠到无声红底轨上。
        # 证 image_sources 把图 -loop 1 -t 循环成定长视频流后，真的叠上去了（t=0.5s 采样蓝色为主），
        # 且叠加层结束(>1.0s)后底轨继续走完（t=1.3s 采样红色为主·图循环时长按引用结束秒算·没截短底轨）。
        out = os.path.join(self._dir, "pip_image.mp4")
        res = screencut.export_composite(
            [self._red, self._blue_png], out,
            [[0, 0.0, 1.5]],  # 底轨：纯红全程 1.5s（无声·真视频）
            [{"source": 1, "s": 0.0, "e": 1.0, "t": 0.0,
              "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0}],  # 叠加层：纯蓝静态图铺满画布·成片 [0,1]s 显示
            canvas={"width": 320, "height": 240, "fit": "contain"},
            image_sources=[1])  # 下标 1 是静态图·不走 probe·循环成视频流
        self.assertTrue(res.get("ok"), res)
        self.assertTrue(os.path.isfile(out) and os.path.getsize(out) > 0)
        r = res["report"]
        self.assertTrue(r.get("composite"))
        self.assertEqual(r.get("overlay_count"), 1)
        self.assertEqual(r.get("image_source_count"), 1, "回执应如实报有 1 个静态图源")

        # t=0.5s：静态图叠加层（蓝）正显示、铺满画布 → 采样蓝色为主（B 明显高于 R/G）——图真循环成视频流叠上去了
        r0, g0, b0 = self._sample_rgb(out, 0.5)
        self.assertGreater(b0, r0 + 40, f"t=0.5 应蓝色为主（静态图真叠上）·实采 RGB=({r0},{g0},{b0})")
        self.assertGreater(b0, g0 + 40, f"t=0.5 应蓝色为主·实采 RGB=({r0},{g0},{b0})")

        # t=1.3s：静态图叠加层已结束(>1.0s)、底轨继续(eof_action=pass) → 采样红色为主——底轨没被图截短
        r1, g1, b1 = self._sample_rgb(out, 1.3)
        self.assertGreater(r1, g1 + 40, f"t=1.3 应红色为主（底轨没被截短）·实采 RGB=({r1},{g1},{b1})")
        self.assertGreater(r1, b1 + 40, f"t=1.3 应红色为主·实采 RGB=({r1},{g1},{b1})")

        # 成片时长 ~1.5s（底轨全长）——静态图只 [0,1]s 显示也没把成片截短（图循环时长恰好覆盖引用段·不多不少）
        dur, _ = screencut.probe(self._ff, out)
        self.assertAlmostEqual(dur, 1.5, delta=0.4, msg="成片应保底轨全长 1.5s·静态图叠加层短也不截短")

    def _sample_rgb_region(self, path, t, x, y, w=8, h=8):
        # 采成片 t 秒处、以 (x,y) 为左上角的 w×h 小块、取平均色（块内纯色故平均即该色）→ (R,G,B)。
        # 与整帧 _sample_rgb 不同：海报只从「画面之外的留白」露出，必须能分别采「中间画面」与「左侧留白」两处才证得了。
        import subprocess
        p = subprocess.run(
            [self._ff, "-hide_banner", "-nostats", "-i", path, "-ss", f"{t:.3f}",
             "-vf", f"crop={w}:{h}:{x}:{y},scale=1:1,format=rgb24", "-frames:v", "1",
             "-f", "rawvideo", "-"],
            capture_output=True, timeout=60)
        data = p.stdout or b""
        self.assertGreaterEqual(len(data), 3, "应能从成片指定区域采到 1 像素 RGB")
        return data[0], data[1], data[2]

    def test_poster_baked_into_letterbox_bars(self):
        # 智能海报旗舰场景：窄画面(80×240 红)装进 320×240 画布(contain)本会留左右黑边——
        # 一张蓝色海报当背景垫底后，原本的黑边处应露出**蓝色海报**（不再是黑边）、中间仍是红色视频画面。
        out = os.path.join(self._dir, "poster.mp4")
        res = screencut.export_composite(
            [self._rednarrow, self._blue_png], out,
            [[0, 0.0, 1.5]],  # 底轨：窄红全程 1.5s（无声）
            [],               # 无画中画
            canvas={"width": 320, "height": 240, "fit": "contain"},
            poster_source=1)  # 下标 1 是智能海报背景（纯蓝 PNG）
        self.assertTrue(res.get("ok"), res)
        self.assertTrue(os.path.isfile(out) and os.path.getsize(out) > 0)
        r = res["report"]
        self.assertTrue(r.get("composite"))
        self.assertTrue(r.get("poster"), "回执应如实报海报已烧进成片")
        self.assertEqual(r.get("image_source_count"), 0, "海报不计入画中画静态图数")

        # 中间区(x≈150·内容 80px 居中于画布 → 占 x∈[120,200])：视频画面 → 采样红色为主
        rc, gc, bc = self._sample_rgb_region(out, 0.7, 150, 110)
        self.assertGreater(rc, gc + 40, f"中间应红（视频画面）·实采 RGB=({rc},{gc},{bc})")
        self.assertGreater(rc, bc + 40, f"中间应红·实采 RGB=({rc},{gc},{bc})")

        # 左侧留白区(x≈30·原本的黑边处)：智能海报透出 → 采样蓝色为主（证明黑边被海报垫掉了·不再是黑）
        rl, gl, bl = self._sample_rgb_region(out, 0.7, 30, 110)
        self.assertGreater(bl, rl + 40, f"左侧留白应蓝（海报垫底·不再是黑边）·实采 RGB=({rl},{gl},{bl})")
        self.assertGreater(bl, gl + 40, f"左侧留白应蓝·实采 RGB=({rl},{gl},{bl})")

        # 成片时长 ~1.5s（底轨全长）——海报 loop 到整片、overlay shortest=1 既没把段拉长也没截短
        dur, _ = screencut.probe(self._ff, out)
        self.assertAlmostEqual(dur, 1.5, delta=0.4, msg="海报垫底不改成片时长（底轨全长 1.5s）")

    def test_boxed_base_keeps_poster_backdrop_rendered(self):
        # 用户 2026-07-18 旗舰回归：把底轨主视频拖成画中画小窗（缩小/改位）后，之前生成的智能海报要**留在背后当背景**——
        # 不再像旧版那样「一拖框海报就整片消失、框外全黑」。窄红(80×240)拖成 320×240 画布里居中偏小的框
        # {x0.25,y0.25,w0.5,h0.5→160×120@(80,60)}·一张蓝海报垫底：框内应是红色视频画面、框外留白处应露出蓝色海报。
        out = os.path.join(self._dir, "poster_boxed.mp4")
        res = screencut.export_composite(
            [self._rednarrow, self._blue_png], out,
            [[0, 0.0, 1.5, [], {"x": 0.25, "y": 0.25, "w": 0.5, "h": 0.5}]],  # 底轨：窄红拖成居中小窗
            [],               # 无画中画
            canvas={"width": 320, "height": 240, "fit": "contain"},
            poster_source=1)  # 下标 1 是智能海报背景（纯蓝 PNG）
        self.assertTrue(res.get("ok"), res)
        self.assertTrue(os.path.isfile(out) and os.path.getsize(out) > 0)
        self.assertTrue(res["report"].get("poster"), "拖框后海报仍烧进成片·回执 poster 应为 True")
        # 框内(x≈150·框 [80,240]×[60,180] 内)：拖动后的主视频画面 → 采样红色为主
        rc, gc, bc = self._sample_rgb_region(out, 0.7, 150, 115)
        self.assertGreater(rc, gc + 40, f"框内应红（拖动后的主视频画面）·实采 RGB=({rc},{gc},{bc})")
        self.assertGreater(rc, bc + 40, f"框内应红·实采 RGB=({rc},{gc},{bc})")
        # 框外(x≈20,y≈20·框左上外·旧版这里是黑边)：智能海报透出 → 采样蓝色为主（证明海报衬在主视频之后·没消失）
        rl, gl, bl = self._sample_rgb_region(out, 0.7, 20, 20)
        self.assertGreater(bl, rl + 40, f"框外留白应蓝（智能海报衬在主视频之后·不再消失）·实采 RGB=({rl},{gl},{bl})")
        self.assertGreater(bl, gl + 40, f"框外留白应蓝·实采 RGB=({rl},{gl},{bl})")

    def test_poster_source_on_cover_still_renders_and_ignored(self):
        # cover 铺满画布无黑边·海报无处可露 → 弃用；但海报 -i 仍作输入占位（兜底 loop）·
        # 证明「有海报输入但 filtergraph 不引用它」的成片真能渲染出来、绝不因多一个没用的输入就炸。
        out = os.path.join(self._dir, "poster_cover.mp4")
        res = screencut.export_composite(
            [self._rednarrow, self._blue_png], out,
            [[0, 0.0, 1.5]], [],
            canvas={"width": 320, "height": 240, "fit": "cover"},
            poster_source=1)
        self.assertTrue(res.get("ok"), res)
        self.assertTrue(os.path.isfile(out) and os.path.getsize(out) > 0)
        self.assertFalse(res["report"].get("poster"), "cover 铺满·回执 poster 应为 False（海报弃用）")
        # cover 把窄红放大裁满画布 → 整帧红（海报被盖住·压根没露）
        rc, gc, bc = self._sample_rgb_region(out, 0.7, 160, 120)
        self.assertGreater(rc, gc + 40, f"cover 应满屏红（海报不露）·实采 RGB=({rc},{gc},{bc})")
        self.assertGreater(rc, bc + 40, f"cover 应满屏红·实采 RGB=({rc},{gc},{bc})")


class TestSegSpeedRate(unittest.TestCase):
    """段效果链 → 变速倍率纯函数（与前端 clipSpeedRate 同口径·两端「段输出时长」分毫不差，字幕才对得上轴）。"""

    def test_no_speed_effect_returns_one(self):
        self.assertEqual(screencut._seg_speed_rate([]), 1.0)
        self.assertEqual(screencut._seg_speed_rate([{"type": "mute"}, {"type": "fade"}]), 1.0)
        self.assertEqual(screencut._seg_speed_rate(None), 1.0)

    def test_reads_rate_param(self):
        self.assertEqual(screencut._seg_speed_rate([{"type": "speed", "params": {"rate": 2}}]), 2.0)
        self.assertEqual(screencut._seg_speed_rate([{"type": "speed", "params": {"rate": 0.5}}]), 0.5)

    def test_clamps_to_range(self):
        self.assertEqual(screencut._seg_speed_rate([{"type": "speed", "params": {"rate": 100}}]), screencut._SPEED_MAX)
        self.assertEqual(screencut._seg_speed_rate([{"type": "speed", "params": {"rate": 0.01}}]), screencut._SPEED_MIN)

    def test_bad_or_missing_rate_returns_one(self):
        # 挂了 speed 但 rate 缺失/非数/<=0 → 1.0（不变速·绝不拿脏值瞎压时间轴）
        self.assertEqual(screencut._seg_speed_rate([{"type": "speed"}]), 1.0)
        self.assertEqual(screencut._seg_speed_rate([{"type": "speed", "params": {"rate": 0}}]), 1.0)
        self.assertEqual(screencut._seg_speed_rate([{"type": "speed", "params": {"rate": -2}}]), 1.0)
        self.assertEqual(screencut._seg_speed_rate([{"type": "speed", "params": {"rate": "fast"}}]), 1.0)
        self.assertEqual(screencut._seg_speed_rate([{"type": "speed", "params": None}]), 1.0)

    def test_string_effects_ignored(self):
        # 老式字符串效果项（非 dict）一律忽略、绝不抛
        self.assertEqual(screencut._seg_speed_rate(["speed", "mute"]), 1.0)


class TestSegFreezeHold(unittest.TestCase):
    """段效果链 → 定格结尾多停秒数纯函数（与前端 clipFreezeHold 同口径·两端「段输出时长」分毫不差，字幕才对得上轴）。"""

    def test_no_freeze_effect_returns_zero(self):
        self.assertEqual(screencut._seg_freeze_hold([]), 0.0)
        self.assertEqual(screencut._seg_freeze_hold([{"type": "mute"}, {"type": "speed", "params": {"rate": 2}}]), 0.0)
        self.assertEqual(screencut._seg_freeze_hold(None), 0.0)

    def test_freeze_no_param_uses_default(self):
        # 挂了 freeze 但没给 hold → 用默认 _FREEZE_HOLD_S（2 秒），绝不当没挂
        self.assertEqual(screencut._seg_freeze_hold([{"type": "freeze"}]), screencut._FREEZE_HOLD_S)
        self.assertEqual(screencut._seg_freeze_hold([{"type": "freeze", "params": None}]), screencut._FREEZE_HOLD_S)

    def test_reads_hold_param(self):
        self.assertEqual(screencut._seg_freeze_hold([{"type": "freeze", "params": {"hold": 3.5}}]), 3.5)

    def test_clamps_to_max(self):
        self.assertEqual(screencut._seg_freeze_hold([{"type": "freeze", "params": {"hold": 999}}]), screencut._FREEZE_MAX_HOLD)

    def test_bad_or_nonpositive_hold_falls_back_to_default(self):
        # 挂了 freeze 但 hold 非数/<=0 → 回落默认 2 秒（绝不拿脏值瞎延长·也绝不 0 秒等于没定格）
        self.assertEqual(screencut._seg_freeze_hold([{"type": "freeze", "params": {"hold": 0}}]), screencut._FREEZE_HOLD_S)
        self.assertEqual(screencut._seg_freeze_hold([{"type": "freeze", "params": {"hold": -3}}]), screencut._FREEZE_HOLD_S)
        self.assertEqual(screencut._seg_freeze_hold([{"type": "freeze", "params": {"hold": "long"}}]), screencut._FREEZE_HOLD_S)

    def test_string_effects_ignored(self):
        # 老式字符串效果项（非 dict）一律忽略、绝不抛
        self.assertEqual(screencut._seg_freeze_hold(["freeze", "mute"]), 0.0)


class TestSegHasBoomerang(unittest.TestCase):
    """段效果链 → 是否来回循环纯函数（与前端 clipHasBoomerang 同口径·决定该段输出是否翻倍，字幕才对得上轴）。"""

    def test_no_boomerang_effect_returns_false(self):
        self.assertFalse(screencut._seg_has_boomerang([]))
        self.assertFalse(screencut._seg_has_boomerang([{"type": "mute"}, {"type": "speed", "params": {"rate": 2}}]))
        self.assertFalse(screencut._seg_has_boomerang(None))

    def test_boomerang_present_returns_true(self):
        self.assertTrue(screencut._seg_has_boomerang([{"type": "boomerang"}]))
        self.assertTrue(screencut._seg_has_boomerang([{"type": "speed", "params": {"rate": 2}}, {"type": "boomerang"}]))

    def test_string_effects_ignored(self):
        # 老式字符串效果项（非 dict）一律忽略、绝不抛
        self.assertFalse(screencut._seg_has_boomerang(["boomerang", "mute"]))


class TestSegBox(unittest.TestCase):
    """底轨画面框（W6·所有视频都能像画中画一样拖动缩放）两个纯核：
       _keep_box 从「多素材保留段」取第 5 位框（拼接时逐段装框用）；_seg_box_norm 从「导出段」取第 5 位框并收口画布内（编排时归一用）。
       都是「没这一位 / 脏值 / 0 面积→None（照旧铺满画布·零回归）」，绝不把脏框透进 filtergraph。"""

    def test_keep_box_reads_fifth_element(self):
        self.assertEqual(screencut._keep_box((0, 0.0, 5.0, [], {"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.5})),
                         {"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.5})

    def test_keep_box_none_for_three_or_four_tuple(self):
        # 3 元（无效果）/ 4 元（有效果）都没第 5 位框 → None（没拖过·铺满画布）
        self.assertIsNone(screencut._keep_box((0, 0.0, 5.0)))
        self.assertIsNone(screencut._keep_box((0, 0.0, 5.0, [{"type": "mute"}])))

    def test_keep_box_none_for_non_dict_fifth(self):
        # 第 5 位不是 dict（脏数据）→ None，绝不误当框
        self.assertIsNone(screencut._keep_box((0, 0.0, 5.0, [], "nope")))

    def test_seg_box_norm_clamps_and_rounds(self):
        # 归一 + 四舍五入到 4 位小数（防超长浮点尾巴污染 filter 串）
        self.assertEqual(
            screencut._seg_box_norm([0, 0.0, 5.0, [], {"x": 0.123456, "y": 0.2, "w": 0.5, "h": 0.5}]),
            {"x": 0.1235, "y": 0.2, "w": 0.5, "h": 0.5})

    def test_seg_box_norm_collapses_into_canvas(self):
        # 框贴右下越界（x=0.9 且 w=0.5 会探出画布）→ 收口 x=min(0.9, 1−0.5)=0.5（没放大的小框不许探出画布·与前端 setClipBox 同口径·零回归）
        self.assertEqual(
            screencut._seg_box_norm([0, 0.0, 5.0, [], {"x": 0.9, "y": 0.9, "w": 0.5, "h": 0.5}]),
            {"x": 0.5, "y": 0.5, "w": 0.5, "h": 0.5})

    def test_seg_box_norm_allows_enlarged_box_over_canvas(self):
        # 框被四角拖大到超出画布（放大看局部·用户 2026-07-18）：w/h>1 原样留住（不再缩回画布内）——放大倍数就是拖出来的那么大。
        self.assertEqual(
            screencut._seg_box_norm([0, 0.0, 5.0, [], {"x": -0.25, "y": -0.25, "w": 1.5, "h": 1.5}]),
            {"x": -0.25, "y": -0.25, "w": 1.5, "h": 1.5})

    def test_seg_box_norm_enlarged_position_pans_and_covers_canvas(self):
        # 放大后 x/y 收口在 [1−size, 0]＝放大的画面平移选看哪块局部、且恒盖满画布不露黑：
        #   x=0.5 超出上界 → 收口到 0（框左上角贴画布左上角·不能再往右露黑）；x=-1.0 超出下界 → 收口到 1−1.5=−0.5（不能再往左露黑）。
        self.assertEqual(screencut._seg_box_norm([0, 0.0, 5.0, [], {"x": 0.5, "y": 0.5, "w": 1.5, "h": 1.5}]),
                         {"x": 0.0, "y": 0.0, "w": 1.5, "h": 1.5})
        self.assertEqual(screencut._seg_box_norm([0, 0.0, 5.0, [], {"x": -1.0, "y": -1.0, "w": 1.5, "h": 1.5}]),
                         {"x": -0.5, "y": -0.5, "w": 1.5, "h": 1.5})

    def test_seg_box_norm_caps_scale_at_max(self):
        # 放大倍数收在 _BOX_MAX_SCALE（画布 8 倍·纵深防御：脏值/越界不至于让 scale 巨到吃爆内存）
        self.assertEqual(screencut._seg_box_norm([0, 0.0, 5.0, [], {"x": 0.0, "y": 0.0, "w": 20.0, "h": 20.0}]),
                         {"x": 0.0, "y": 0.0, "w": 8.0, "h": 8.0})

    def test_box_pos_norm_zero_regression_when_not_enlarged(self):
        # size<1（没放大）→ _box_pos_norm 与旧口径逐字节一致（收口 [0,1−size]·小窗留在画布内）：
        self.assertEqual(screencut._box_pos_norm(0.9, 0.5), 0.5)   # 越右下界 → 1−0.5
        self.assertEqual(screencut._box_pos_norm(-0.3, 0.5), 0.0)  # 越左上界 → 0
        self.assertEqual(screencut._box_pos_norm(0.2, 0.5), 0.2)   # 界内 → 原样

    def test_box_pos_norm_enlarged_clamps_between_neg_and_zero(self):
        # size≥1（放大）→ 收口在 [1−size, 0]（两端都 ≤0）＝盖满画布；size=1 两端都给 0（连续过渡）。
        self.assertEqual(screencut._box_pos_norm(0.3, 2.0), 0.0)    # 上界 0
        self.assertEqual(screencut._box_pos_norm(-5.0, 2.0), -1.0)  # 下界 1−2=−1
        self.assertEqual(screencut._box_pos_norm(-0.4, 2.0), -0.4)  # 界内原样（平移选看局部）
        self.assertEqual(screencut._box_pos_norm(0.3, 1.0), 0.0)    # size=1 → 恒 0

    def test_seg_box_norm_none_for_no_box(self):
        # 没第 5 位框（老工程/没拖过）→ None（照旧铺满画布·零回归）
        self.assertIsNone(screencut._seg_box_norm([0, 0.0, 5.0, []]))

    def test_seg_box_norm_none_for_zero_area(self):
        # 框塌成 0 宽 / 0 高·看不见 → 当没拖框（铺满画布），绝不喂一个隐形框给 ffmpeg
        self.assertIsNone(screencut._seg_box_norm([0, 0.0, 5.0, [], {"x": 0.1, "y": 0.1, "w": 0.0, "h": 0.5}]))
        self.assertIsNone(screencut._seg_box_norm([0, 0.0, 5.0, [], {"x": 0.1, "y": 0.1, "w": 0.5, "h": 0.0}]))

    def test_seg_box_norm_none_for_dirty_values(self):
        # 非数值（脏 JSON）→ None（防御纵深·绝不抛、绝不透脏框）
        self.assertIsNone(screencut._seg_box_norm([0, 0.0, 5.0, [], {"x": "abc", "y": 0.1, "w": 0.5, "h": 0.5}]))
        self.assertIsNone(screencut._seg_box_norm([0, 0.0, 5.0, [], "dirty"]))


class TestSegEffectFilters(unittest.TestCase):
    """「效果层」翻成 ffmpeg 片段（声音组：去掉声音 mute / 清理杂音 denoise / 统一音量 loudnorm）。
    主流剪辑式非破坏叠加的执行地基：每段挂的效果 → 该段 trim 之后追加的额外 filter，别的段不受牵连。"""

    def test_keep_parts_accepts_two_or_three_tuple(self):
        # 2 元组（autocut 那路）→ effects 空；3 元组 → 带出效果清单。零回归的关键归一化点。
        self.assertEqual(screencut._keep_parts((1.0, 5.0)), (1.0, 5.0, []))
        eff = [{"type": "mute"}]
        self.assertEqual(screencut._keep_parts((1.0, 5.0, eff)), (1.0, 5.0, eff))
        # 第三位不是 list（脏值）→ 当没效果，绝不炸
        self.assertEqual(screencut._keep_parts((1.0, 5.0, "mute")), (1.0, 5.0, []))

    def test_seg_effect_filters_mute_puts_volume_zero_on_audio(self):
        vextra, aextra = screencut.seg_effect_filters([{"type": "mute"}])
        self.assertEqual(vextra, [])
        self.assertEqual(aextra, ["volume=0"])  # 真静音：音频链尾加 volume=0，不是丢整条音轨

    def test_seg_effect_filters_denoise_reuses_whole_clip_denoise_chain(self):
        # 清理杂音追加模块级同一条 _DENOISE_AF（highpass 去低频轰隆 + afftdn 压稳态底噪）——同一份常量，绝不各造一套。
        vextra, aextra = screencut.seg_effect_filters([{"type": "denoise"}])
        self.assertEqual(vextra, [])
        self.assertEqual(aextra, [screencut._DENOISE_AF])
        self.assertEqual(screencut._DENOISE_AF, "highpass=f=90,afftdn=nf=-25")

    def test_seg_effect_filters_loudnorm_reuses_whole_clip_loudnorm_chain(self):
        # 统一音量追加模块级同一条 _LOUDNORM_AF（EBU R128 响度归一）。
        vextra, aextra = screencut.seg_effect_filters([{"type": "loudnorm"}])
        self.assertEqual(vextra, [])
        self.assertEqual(aextra, [screencut._LOUDNORM_AF])
        self.assertEqual(screencut._LOUDNORM_AF, "loudnorm=I=-16:TP=-1.5:LRA=11")

    def test_sound_effects_stack_in_attach_order(self):
        # 多个声音效果按挂载顺序依次追加：先清杂音再统一音量 → denoise 链在前、loudnorm 在后。
        _, aextra = screencut.seg_effect_filters([{"type": "denoise"}, {"type": "loudnorm"}])
        self.assertEqual(aextra, [screencut._DENOISE_AF, screencut._LOUDNORM_AF])

    def test_denoise_burns_into_that_segment_audio_chain(self):
        # 端到端：某段挂 denoise → 该段 a0 链尾接上整条降噪滤镜，别的段原样有声、不被牵连。
        filt, _ = screencut.build_concat_filter(
            [(0.0, 5.0, [{"type": "denoise"}]), (10.0, 15.0)], True,
        )
        self.assertIn(
            "[0:a]atrim=start=0.000:end=5.000,asetpts=PTS-STARTPTS,highpass=f=90,afftdn=nf=-25[a0]",
            filt,
        )
        self.assertIn("[0:a]atrim=start=10.000:end=15.000,asetpts=PTS-STARTPTS[a1]", filt)

    def test_seg_effect_filters_sharpen_puts_unsharp_on_video(self):
        # 「锐化增清」是第一个上线 burn 的画面类可叠加效果：往视频链尾追加逐帧 unsharp，音频链不动。
        vextra, aextra = screencut.seg_effect_filters([{"type": "sharpen"}])
        self.assertEqual(vextra, [screencut._SHARPEN_VF])
        self.assertEqual(aextra, [])
        # DRY：逐段 burn 与整段一键 render_sharpen 必须共用同一条 unsharp 串（绝不各造一套）。
        self.assertEqual(
            screencut._SHARPEN_VF,
            "unsharp=luma_msize_x=5:luma_msize_y=5:luma_amount=1.00:chroma_amount=0.0",
        )

    def test_sharpen_burns_into_that_segment_video_chain(self):
        # 端到端：某段挂 sharpen → 该段 v0 链尾接上 unsharp，别的段画面原样、不被牵连；音频链一概不动。
        filt, _ = screencut.build_concat_filter(
            [(0.0, 5.0, [{"type": "sharpen"}]), (10.0, 15.0)], True,
        )
        self.assertIn(
            "[0:v]trim=start=0.000:end=5.000,setpts=PTS-STARTPTS,%s[v0]" % screencut._SHARPEN_VF,
            filt,
        )
        self.assertIn("[0:v]trim=start=10.000:end=15.000,setpts=PTS-STARTPTS[v1]", filt)
        # 画面效果绝不动音频：两段音频链都保持原样（没有多余滤镜）。
        self.assertIn("[0:a]atrim=start=0.000:end=5.000,asetpts=PTS-STARTPTS[a0]", filt)

    def test_seg_effect_filters_fade_puts_fade_on_both_chains(self):
        # 「首尾淡入淡出」是画面 + 声音一起淡：给了段长就往视频链尾加 fade、往音频链尾加 afade。
        #   淡化时长走 _fade_duration_for（与整段一键 render_fade 同一套「淡入+淡出绝不吃满整段」逻辑·绝不各写一套）。
        d = screencut._fade_duration_for(9.0)  # 9 秒段：min(0.6, 9/3)=0.6
        self.assertEqual(d, 0.6)
        vextra, aextra = screencut.seg_effect_filters([{"type": "fade"}], seg_dur=9.0)
        self.assertEqual(vextra, [screencut._fade_vf(d, 9.0 - d)])
        self.assertEqual(aextra, [screencut._fade_af(d, 9.0 - d)])

    def test_seg_effect_filters_fade_clamps_on_short_segment(self):
        # 短段（0.9 秒）：淡化时长压到段长三分之一（0.3 秒），淡出起点 0.6 ≥ 2×0.3——两段淡化绝不交叠、不整段发黑。
        d = screencut._fade_duration_for(0.9)
        self.assertEqual(d, 0.3)
        vextra, _ = screencut.seg_effect_filters([{"type": "fade"}], seg_dur=0.9)
        self.assertEqual(vextra, ["fade=t=in:st=0:d=0.300,fade=t=out:st=0.600:d=0.300"])

    def test_seg_effect_filters_fade_without_duration_is_noop(self):
        # 不知道段长（seg_dur 缺省）就没法把淡出放到段尾——干脆不做，绝不产半截效果（诚实）。
        self.assertEqual(screencut.seg_effect_filters([{"type": "fade"}]), ([], []))
        self.assertEqual(screencut.seg_effect_filters([{"type": "fade"}], seg_dur=0), ([], []))

    def test_fade_burns_into_that_segment_both_chains(self):
        # 端到端：某段挂 fade → 该段 v0 链尾接 fade、a0 链尾接 afade，都按**该段自己的时长**(9 秒)算淡化；别的段原样不淡。
        d = screencut._fade_duration_for(9.0)
        filt, _ = screencut.build_concat_filter(
            [(1.0, 10.0, [{"type": "fade"}]), (20.0, 25.0)], True,
        )
        self.assertIn(
            "[0:v]trim=start=1.000:end=10.000,setpts=PTS-STARTPTS,%s[v0]" % screencut._fade_vf(d, 9.0 - d),
            filt,
        )
        self.assertIn(
            "[0:a]atrim=start=1.000:end=10.000,asetpts=PTS-STARTPTS,%s[a0]" % screencut._fade_af(d, 9.0 - d),
            filt,
        )
        # 第二段没挂 fade → 原样不淡（画面/声音链都不带 fade）
        self.assertIn("[0:v]trim=start=20.000:end=25.000,setpts=PTS-STARTPTS[v1]", filt)

    def test_seg_effect_filters_empty_and_unknown_are_noops(self):
        self.assertEqual(screencut.seg_effect_filters([]), ([], []))
        self.assertEqual(screencut.seg_effect_filters(None), ([], []))
        # 认不得的效果一律忽略，绝不臆造 filter（未上线 burn 的效果如 speed/freeze 到了这里也当没有）
        self.assertEqual(screencut.seg_effect_filters([{"type": "no_such_fx"}]), ([], []))
        self.assertEqual(screencut.seg_effect_filters([{"type": "speed"}]), ([], []))
        self.assertEqual(screencut.seg_effect_filters(["not_a_dict"]), ([], []))

    def test_mute_effect_silences_only_that_segment(self):
        # 第 0 段挂 mute、第 1 段不挂：只有 a0 链尾出现 volume=0，a1 原样有声。这才是主流剪辑式「按片段静音」。
        filt, maps = screencut.build_concat_filter(
            [(0.0, 5.0, [{"type": "mute"}]), (10.0, 15.0)], True,
        )
        self.assertIn("[0:a]atrim=start=0.000:end=5.000,asetpts=PTS-STARTPTS,volume=0[a0]", filt)
        self.assertIn("[0:a]atrim=start=10.000:end=15.000,asetpts=PTS-STARTPTS[a1]", filt)
        self.assertNotIn("asetpts=PTS-STARTPTS,volume=0[a1]", filt)  # 第 1 段绝不被牵连
        # 视频链完全不受 mute 影响
        self.assertIn("[0:v]trim=start=0.000:end=5.000,setpts=PTS-STARTPTS[v0]", filt)
        self.assertIn("[v0][a0][v1][a1]concat=n=2:v=1:a=1[vout][aout]", filt)
        self.assertEqual(maps, ["-map", "[vout]", "-map", "[aout]"])

    def test_mute_on_video_without_audio_is_noop(self):
        # 源本身没音轨：挂了 mute 也没有音频链可加 volume=0，绝不冒出 atrim、绝不报错（本就是静的）。
        filt, maps = screencut.build_concat_filter(
            [(0.0, 5.0, [{"type": "mute"}])], False,
        )
        self.assertNotIn("atrim", filt)
        self.assertNotIn("volume=0", filt)
        self.assertIn("[v0]concat=n=1:v=1:a=0[vout]", filt)
        self.assertEqual(maps, ["-map", "[vout]"])

    def test_plain_two_tuples_are_byte_for_byte_unchanged(self):
        # 不挂任何效果的老调用（2 元组）→ 与加效果层之前逐字节一致（autocut 那路零回归的铁证）。
        filt, maps = screencut.build_concat_filter([(0.0, 5.0), (10.0, 15.0)], True)
        self.assertEqual(
            filt,
            "[0:v]trim=start=0.000:end=5.000,setpts=PTS-STARTPTS[v0];"
            "[0:a]atrim=start=0.000:end=5.000,asetpts=PTS-STARTPTS[a0];"
            "[0:v]trim=start=10.000:end=15.000,setpts=PTS-STARTPTS[v1];"
            "[0:a]atrim=start=10.000:end=15.000,asetpts=PTS-STARTPTS[a1];"
            "[v0][a0][v1][a1]concat=n=2:v=1:a=1[vout][aout]",
        )
        self.assertEqual(maps, ["-map", "[vout]", "-map", "[aout]"])


class TestCanvasVfilter(unittest.TestCase):
    def test_contain_scales_then_pads_to_exact_size(self):
        vf = screencut.build_canvas_vfilter(720, 1280, "contain")
        self.assertEqual(
            vf,
            "scale=720:1280:force_original_aspect_ratio=decrease:force_divisible_by=2,"
            "pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=black",
        )

    def test_cover_scales_then_crops_to_exact_size(self):
        vf = screencut.build_canvas_vfilter(1080, 1080, "cover")
        self.assertEqual(
            vf,
            "scale=1080:1080:force_original_aspect_ratio=increase:"
            "force_divisible_by=2,crop=1080:1080",
        )

    def test_unknown_fit_falls_back_to_contain(self):
        self.assertEqual(
            screencut.build_canvas_vfilter(720, 1280, "wat"),
            screencut.build_canvas_vfilter(720, 1280, "contain"),
        )

    def test_odd_dims_forced_even(self):
        # H.264 + yuv420p 要偶数宽高：721×1281 → 720×1280
        vf = screencut.build_canvas_vfilter(721, 1281, "contain")
        self.assertIn("scale=720:1280:", vf)
        self.assertIn("pad=720:1280:", vf)

    def test_blur_splits_scales_bgfg_and_overlays(self):
        # 模糊铺满：同画面拆两路——背景放大裁满整块画布+高斯模糊填留白、前景等比缩进框内居中盖上。逐字节钉死。
        vf = screencut.build_canvas_vfilter(720, 1280, "blur")
        self.assertEqual(
            vf,
            "split[cbz0][cbz1];"
            "[cbz0]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,gblur=sigma=20[cbzbg];"
            "[cbz1]scale=720:1280:force_original_aspect_ratio=decrease:force_divisible_by=2[cbzfg];"
            "[cbzbg][cbzfg]overlay=(W-w)/2:(H-h)/2,setsar=1",
        )

    def test_blur_wraps_validly_between_vcat_and_vout(self):
        # 上层把本串拼成 [vcat]{vf}[vout]：首链 split 接住 [vcat]、末链 setsar 产出 [vout]，
        # 中间私有标签绝不与整图既有标签撞名——多链装框整图仍合法。
        vf = screencut.build_canvas_vfilter(1080, 1920, "blur")
        self.assertTrue(vf.startswith("split["))     # [vcat] 前缀能正确接上 split 的输入
        self.assertTrue(vf.endswith("setsar=1"))      # [vout] 后缀能正确接上末滤镜的输出
        self.assertIn("gblur=sigma=20", vf)
        self.assertIn("overlay=(W-w)/2:(H-h)/2", vf)
        for lbl in ("[vcat]", "[vout]", "[v0]", "[a0]"):
            self.assertNotIn(lbl, vf)

    def test_blur_odd_dims_forced_even(self):
        vf = screencut.build_canvas_vfilter(721, 1281, "blur")
        self.assertIn("crop=720:1280", vf)
        self.assertIn("scale=720:1280:force_original_aspect_ratio=decrease", vf)

    def test_blur_embeds_in_full_export_graph(self):
        # 整条导出图里：concat 落中转 [vcat]，画布串接住它 split→bg/fg→overlay 产 [vout]，-map 出 [vout]。
        filt, maps = screencut.build_concat_filter(
            [(0.0, 5.0)], False, {"width": 720, "height": 1280, "fit": "blur"},
        )
        self.assertIn("concat=n=1:v=1:a=0[vcat]", filt)
        self.assertIn("[vcat]split[cbz0][cbz1];", filt)
        self.assertIn("gblur=sigma=20", filt)
        self.assertTrue(filt.endswith("overlay=(W-w)/2:(H-h)/2,setsar=1[vout]"))
        self.assertEqual(maps, ["-map", "[vout]"])


class TestNormalizeExportCanvas(unittest.TestCase):
    def test_valid_dict_kept_with_even_dims(self):
        self.assertEqual(
            screencut.normalize_export_canvas({"width": 720, "height": 1280, "fit": "contain"}),
            {"width": 720, "height": 1280, "fit": "contain"},
        )

    def test_fit_defaults_to_contain(self):
        self.assertEqual(
            screencut.normalize_export_canvas({"width": 1080, "height": 1080})["fit"], "contain")
        self.assertEqual(
            screencut.normalize_export_canvas({"width": 1080, "height": 1080, "fit": "zzz"})["fit"], "contain")

    def test_fit_cover_preserved(self):
        self.assertEqual(
            screencut.normalize_export_canvas({"width": 1080, "height": 1920, "fit": "cover"})["fit"], "cover")

    def test_fit_blur_preserved(self):
        self.assertEqual(
            screencut.normalize_export_canvas({"width": 1080, "height": 1920, "fit": "blur"})["fit"], "blur")

    def test_odd_dims_forced_even(self):
        c = screencut.normalize_export_canvas({"width": 721, "height": 1281, "fit": "contain"})
        self.assertEqual((c["width"], c["height"]), (720, 1280))

    def test_missing_or_bad_returns_none(self):
        self.assertIsNone(screencut.normalize_export_canvas(None))
        self.assertIsNone(screencut.normalize_export_canvas("nope"))
        self.assertIsNone(screencut.normalize_export_canvas({}))
        self.assertIsNone(screencut.normalize_export_canvas({"width": 0, "height": 0}))
        self.assertIsNone(screencut.normalize_export_canvas({"width": "abc", "height": 10}))


class TestSubtitleVMargin(unittest.TestCase):
    """字幕「档位定位」（底/顶槽）竖直安全区边距 _subtitle_vmargin_px：
    用户 2026-07-18「默认离最下方至少留七分之一」→ 2026-07-21「竖版字幕的位置再往上挪一点」——
    竖版（高>宽·手机 9:16）留画面高 24% 避开手机上下缘系统 UI；横版/方形沿用 ~1/18（零回归·不动横版）。
    与前端 timeline.subtitleVMarginPct 竖版同口径（预览与导出所见即所得）。"""

    def test_portrait_is_twentyfour_percent(self):
        # 竖版 9:16：底/顶都留画面高 24%（round·2026-07-21 由 1/7→18%→22%·同日「再往上挪2%」→24%）
        self.assertEqual(screencut._subtitle_vmargin_px(1080, 1920), round(1920 * 0.24))
        self.assertEqual(screencut._subtitle_vmargin_px(720, 1280), round(1280 * 0.24))

    def test_landscape_is_one_eighteenth(self):
        # 横版 16:9：仍 ~1/18（历史值·不动横版）
        self.assertEqual(screencut._subtitle_vmargin_px(1920, 1080), round(1080 / 18))
        self.assertEqual(screencut._subtitle_vmargin_px(1280, 720), round(720 / 18))

    def test_square_treated_as_non_portrait(self):
        # 方形（宽==高·非竖版）：走 1/18 一档
        self.assertEqual(screencut._subtitle_vmargin_px(1080, 1080), round(1080 / 18))

    def test_portrait_margin_bigger_than_landscape(self):
        # 同一画面高下竖版留得比横版多（这正是「竖版多留 24%」）
        self.assertGreater(
            screencut._subtitle_vmargin_px(1080, 1920),
            screencut._subtitle_vmargin_px(1920, 1080),
        )

    def test_small_canvas_floor_16(self):
        # 再小的画面也至少 16px 防贴边（竖版 64×0.22≈14 → 抬到 16；横版 48/18≈3 → 抬到 16）
        self.assertEqual(screencut._subtitle_vmargin_px(36, 64), 16)
        self.assertEqual(screencut._subtitle_vmargin_px(84, 48), 16)

    def test_bad_height_falls_back_40(self):
        # 读不出高（<=0）→ 兜底 40（绝不返回 0 把字幕贴死边）
        self.assertEqual(screencut._subtitle_vmargin_px(1920, 0), 40)
        self.assertEqual(screencut._subtitle_vmargin_px(1920, -5), 40)
        self.assertEqual(screencut._subtitle_vmargin_px(0, 0), 40)

    def test_bad_width_treated_as_non_portrait(self):
        # 读不出宽（<=0）但有高 → 不当竖版（w>0 且 h>w 才竖版）·走 1/18
        self.assertEqual(screencut._subtitle_vmargin_px(0, 1920), round(1920 / 18))


class TestFfmpegBinLocate(unittest.TestCase):
    def test_env_override_wins_when_exists(self):
        old = os.environ.get("OWLAGENT_FFMPEG_BIN")
        os.environ["OWLAGENT_FFMPEG_BIN"] = sys.executable  # 指到一个真实存在、能执行的文件
        try:
            self.assertEqual(screencut._ffmpeg_bin(), sys.executable)
        finally:
            if old is None:
                os.environ.pop("OWLAGENT_FFMPEG_BIN", None)
            else:
                os.environ["OWLAGENT_FFMPEG_BIN"] = old

    def test_falls_back_to_a_nonempty_name(self):
        old = os.environ.get("OWLAGENT_FFMPEG_BIN")
        os.environ.pop("OWLAGENT_FFMPEG_BIN", None)
        try:
            self.assertTrue(screencut._ffmpeg_bin())  # 至少回 "ffmpeg" 让 PATH 兜底
        finally:
            if old is not None:
                os.environ["OWLAGENT_FFMPEG_BIN"] = old


class TestFilterScriptArgsByFfmpegMajor(unittest.TestCase):
    """ffmpeg 9.0 移除 -filter_complex_script（远端 CI·choco ffmpeg 9.0.1 实证 26 条渲染红）——
    传法按大版本分档：≥9 用 -/filter_complex <file>，<9 用 -filter_complex_script。钉死防回潮。"""

    def _run_with_fake_version(self, banner: bytes):
        class _P:
            returncode = 0
            stdout = banner
        old = screencut.procutil.run
        screencut.procutil.run = lambda *a, **k: _P()
        return old

    def test_major9_uses_file_read_syntax(self):
        screencut._FF_MAJOR.clear()
        old = self._run_with_fake_version(b"ffmpeg version 9.0.1-essentials_build")
        try:
            args = screencut._filter_script_args("ff9", "x.filter.txt")
            self.assertEqual(args, ["-/filter_complex", "x.filter.txt"], "9.0 起必须用 -/filter_complex <file>")
        finally:
            screencut.procutil.run = old
            screencut._FF_MAJOR.clear()

    def test_major8_keeps_legacy_flag(self):
        screencut._FF_MAJOR.clear()
        old = self._run_with_fake_version(b"ffmpeg version 8.1.1-full_build")
        try:
            args = screencut._filter_script_args("ff8", "x.filter.txt")
            self.assertEqual(args, ["-filter_complex_script", "x.filter.txt"], "8.x 只认原参数（-/filter_complex 它不懂）")
        finally:
            screencut.procutil.run = old
            screencut._FF_MAJOR.clear()

    def test_major_version_of_every_common_build(self):
        """发行版和静态包常写成 n9.0.1；从源码编的没有版本号，看 libavutil。认成 0 的话，9.x 上剪辑、画中画全部导不出来。"""
        built = b"\nbuilt with gcc\nlibavutil      %d. 19.100 / %d. 19.100\nlibavcodec     63. 24.100\n"
        for banner, major in (
            (b"ffmpeg version 9.0.1-essentials_build", 9), (b"ffmpeg version n9.0.1 Copyright (c)", 9), (b"ffmpeg version 7.1.1-1ubuntu1", 7),
            (b"ffmpeg version n8.1.4-43-gfc652537fd", 8),
            (b"ffmpeg version N-129895-g2e35c08f41-https://x" + built % (61, 61), 9), (b"ffmpeg version 2025-02-17-git-b92577405b-full_build" + built % (59, 59), 7),
            (b"garbage", 0), (b"", 0),
        ):
            self.assertEqual(toolpaths.parse_ff_major(banner), major, banner)

    def test_version_probe_failure_keeps_legacy(self):
        # 探测不到大版本（0）→ 走原参数（新老 ffmpeg 都认它；绝不拿未知当 9 处理）
        screencut._FF_MAJOR.clear()
        class _P:
            returncode = 1
            stdout = b"garbage"
        old = screencut.procutil.run
        screencut.procutil.run = lambda *a, **k: _P()
        try:
            args = screencut._filter_script_args("ffx", "x.filter.txt")
            self.assertEqual(args, ["-filter_complex_script", "x.filter.txt"], "探测失败必须按老 ffmpeg 处理（绝不拿未知当 9）")
        finally:
            screencut.procutil.run = old
            screencut._FF_MAJOR.clear()


class TestAutocutCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.autocut_video（不碰真 ffmpeg），只钉 stdin→stdout 契约。"""

    def _patch(self, fn):
        old = screencut.autocut_video
        screencut.autocut_video = fn
        self.addCleanup(lambda: setattr(screencut, "autocut_video", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_autocut, {"outPath": "out.mp4"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_autocut, {"srcPath": "in.webm"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法自动剪辑"})
        events = _run(cli.cmd_studio_autocut, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result")

    def test_no_dead_air_reports_cut_false(self):
        self._patch(lambda src, out, **kw: {"ok": True, "cut": False,
                                            "report": {"cut": False}, "message": "没有发现明显的停顿废片"})
        events = _run(cli.cmd_studio_autocut, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertFalse(data["cut"], "没废片时如实 cut:false（上层原样返回，不假装剪过）")

    def test_cut_success_returns_outpath(self):
        self._patch(lambda src, out, **kw: {"ok": True, "cut": True, "outPath": out,
                                            "report": {"cut": True, "cut_count": 2, "removed_s": 11.0}})
        events = _run(cli.cmd_studio_autocut, {"srcPath": "in.webm", "outPath": "D:/tmp/out.mp4"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertTrue(data["cut"])
        self.assertEqual(data["outPath"], "D:/tmp/out.mp4")
        self.assertEqual(data["report"]["cut_count"], 2)

    def test_options_forwarded_to_engine(self):
        seen = {}

        def spy(src, out, **kw):
            seen.update(kw)
            return {"ok": True, "cut": False, "report": {}, "message": "ok"}

        self._patch(spy)
        _run(cli.cmd_studio_autocut, {
            "srcPath": "in.webm", "outPath": "out.mp4",
            "minIdleMs": 5000, "maxCutRatio": 0.4, "noiseDb": -35, "freezeDb": -55, "padMs": 300,
        })
        self.assertEqual(seen.get("min_idle_ms"), 5000)
        self.assertEqual(seen.get("max_cut_ratio"), 0.4)
        self.assertEqual(seen.get("noise_db"), -35)
        self.assertEqual(seen.get("freeze_db"), -55)
        self.assertEqual(seen.get("pad_ms"), 300)

    def test_bad_options_ignored_not_crash(self):
        seen = {}

        def spy(src, out, **kw):
            seen.update(kw)
            return {"ok": True, "cut": False, "report": {}, "message": "ok"}

        self._patch(spy)
        events = _run(cli.cmd_studio_autocut, {
            "srcPath": "in.webm", "outPath": "out.mp4", "minIdleMs": "abc", "maxCutRatio": None,
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertNotIn("min_idle_ms", seen, "非法选项忽略、绝不带进引擎")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_autocut, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-autocut"]).func, cli.cmd_studio_autocut)


class TestDurationFallback(unittest.TestCase):
    """真机血泪：浏览器 MediaRecorder 录的 WebM 头里恒是 `Duration: N/A`（直播式封装、总时长不写进头），
    「录屏创作」自己录完点「自动剪掉停顿」一律 502「读不出视频时长，可能不是有效的视频文件」——
    先前只在**合成 mp4**（头里有时长）上验过就误判已交付。修法＝头读不到就真解码量末帧时间戳。钉死这条兜底真接上。"""

    class _R:
        def __init__(self, err):
            self.stderr = err.encode("utf-8")

    def test_parse_progress_picks_last_time(self):
        err = (
            "frame=  30 fps=0 q=-0.0 size=N/A time=00:00:01.00 bitrate=N/A speed=1x\n"
            "frame=  90 fps=0 q=-0.0 size=N/A time=00:00:03.00 bitrate=N/A speed=1x\n"
            "frame= 240 fps=0 q=-0.0 size=N/A time=00:00:08.02 bitrate=N/A speed=1x\n"
        )
        self.assertAlmostEqual(screencut.parse_progress_duration(err), 8.02, places=2)

    def test_parse_progress_empty(self):
        self.assertEqual(screencut.parse_progress_duration(""), 0.0)
        self.assertEqual(screencut.parse_progress_duration("no progress lines here"), 0.0)

    def test_probe_falls_back_to_decode_when_header_na(self):
        # 第一趟 `ffmpeg -i`：头 Duration: N/A（浏览器 WebM）＋有音轨；第二趟解码(-f null)：进度 time= 到 8.02
        def fake_run(cmd, **kw):
            if "null" in cmd:
                return self._R("frame=240 time=00:00:08.02 bitrate=N/A speed=1x\n")
            return self._R(
                "Input #0, matroska,webm\n  Duration: N/A, start: 0.000000, bitrate: N/A\n"
                "    Stream #0:0: Video: vp8, yuv420p, 320x240\n"
                "    Stream #0:1: Audio: opus, 48000 Hz\n"
            )
        old = screencut.procutil.run
        screencut.procutil.run = fake_run
        try:
            dur, has_audio = screencut.probe("ffmpeg", "rec.webm")
        finally:
            screencut.procutil.run = old
        self.assertAlmostEqual(dur, 8.02, places=2)
        self.assertTrue(has_audio, "音轨识别不受头时长缺失影响")

    def test_probe_keeps_header_duration_and_skips_decode(self):
        # 头里有正常 Duration（如 mp4）→ 直接用头里的、绝不白跑解码趟
        calls = []

        def fake_run(cmd, **kw):
            calls.append(cmd)
            return self._R(
                "Input #0, mov,mp4\n  Duration: 00:00:12.05, start: 0.0, bitrate: 1000 kb/s\n"
                "    Stream #0:0: Video: h264\n"
            )
        old = screencut.procutil.run
        screencut.procutil.run = fake_run
        try:
            dur, has_audio = screencut.probe("ffmpeg", "clip.mp4")
        finally:
            screencut.procutil.run = old
        self.assertAlmostEqual(dur, 12.05, places=2)
        self.assertFalse(has_audio)
        self.assertEqual(len(calls), 1, "头里有时长就一趟搞定，绝不多跑解码")

    def test_probe_zero_when_both_fail(self):
        # 头无时长且解码也量不出（真不是有效视频）→ 仍诚实回 0.0，让上层给「读不出视频时长」
        def fake_run(cmd, **kw):
            return self._R("Input #0\n  Duration: N/A\n")  # 解码趟也没有任何 time=
        old = screencut.procutil.run
        screencut.procutil.run = fake_run
        try:
            dur, _ = screencut.probe("ffmpeg", "broken.bin")
        finally:
            screencut.procutil.run = old
        self.assertEqual(dur, 0.0, "真读不出就诚实 0.0，绝不编造时长")


class TestTranscodeCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.transcode_to_mp4（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「转成 MP4」＝把浏览器录的 WebM 原样重编码成通吃各端的 MP4（不剪辑），真 ffmpeg 那趟靠合成视频真机门禁验。"""

    def _patch(self, fn):
        old = screencut.transcode_to_mp4
        screencut.transcode_to_mp4 = fn
        self.addCleanup(lambda: setattr(screencut, "transcode_to_mp4", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_transcode, {"outPath": "out.mp4"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_transcode, {"srcPath": "in.webm"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法转换格式"})
        events = _run(cli.cmd_studio_transcode, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装转过）")

    def test_success_returns_outpath_and_report(self):
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 8.02, "has_audio": True}})
        events = _run(cli.cmd_studio_transcode, {"srcPath": "in.webm", "outPath": "D:/tmp/out.mp4"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/out.mp4")
        self.assertEqual(data["report"]["duration_s"], 8.02)
        self.assertTrue(data["report"]["has_audio"])

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("转换为 MP4（H.264）…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_transcode, {"srcPath": "in.webm", "outPath": "out.mp4"})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("转换为 MP4（H.264）…", statuses, "转换进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_transcode, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-transcode"]).func, cli.cmd_studio_transcode)


class TestGifCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.video_to_gif（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「转成 GIF」＝把短录屏降帧+缩宽转成到处能自动循环播放的动图（贴进聊天/文档/工单即播），真 ffmpeg 那趟靠合成视频真机门禁验。"""

    def _patch(self, fn):
        old = screencut.video_to_gif
        screencut.video_to_gif = fn
        self.addCleanup(lambda: setattr(screencut, "video_to_gif", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_gif, {"outPath": "out.gif"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_gif, {"srcPath": "in.webm"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法转成 GIF"})
        events = _run(cli.cmd_studio_gif, {"srcPath": "in.webm", "outPath": "out.gif"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装转过）")

    def test_success_returns_outpath_and_report(self):
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 6.5, "fps": 12}})
        events = _run(cli.cmd_studio_gif, {"srcPath": "in.webm", "outPath": "D:/tmp/out.gif"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/out.gif")
        self.assertEqual(data["report"]["duration_s"], 6.5)
        self.assertEqual(data["report"]["fps"], 12)

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("转换为 GIF（降帧压体积）…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_gif, {"srcPath": "in.webm", "outPath": "out.gif"})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("转换为 GIF（降帧压体积）…", statuses, "转换进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_gif, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-gif"]).func, cli.cmd_studio_gif)


class TestTrimCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.trim_head_tail（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「裁掉片头片尾」＝掐掉开头几秒的手忙脚乱、去掉结尾伸手去停的几秒，是录屏最常用的一刀。
    真 ffmpeg 那趟靠合成视频真机门禁验；掐头去尾加起来比整段还长要如实告知、绝不产空片。"""

    def _patch(self, fn):
        old = screencut.trim_head_tail
        screencut.trim_head_tail = fn
        self.addCleanup(lambda: setattr(screencut, "trim_head_tail", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_trim, {"outPath": "out.mp4", "headSec": 1})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_trim, {"srcPath": "in.webm", "headSec": 1})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法裁剪"})
        events = _run(cli.cmd_studio_trim, {"srcPath": "in.webm", "outPath": "out.mp4", "headSec": 1})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装裁过）")

    def test_nothing_to_trim_is_honest_error(self):
        # 掐头去尾都填 0 → 没什么可裁的，如实告知，绝不原样拷一份假装裁过
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "nothing_to_trim",
                                            "message": "掐头和去尾都填了 0，没有要裁掉的片段"})
        events = _run(cli.cmd_studio_trim, {"srcPath": "in.webm", "outPath": "out.mp4",
                                            "headSec": 0, "tailSec": 0})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "nothing_to_trim")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_over_trim_is_honest_error(self):
        # 掐头去尾加起来 ≥ 整段时长 → 裁完就没画面了，如实告知，绝不产空片
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "over_trim",
                                            "message": "掐头去尾加起来比整段还长，裁完就没有画面了"})
        events = _run(cli.cmd_studio_trim, {"srcPath": "in.webm", "outPath": "out.mp4",
                                            "headSec": 30, "tailSec": 30})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "over_trim")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_success_returns_outpath_and_report(self):
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 12.0, "head_s": 1.5,
                                                       "tail_s": 2.0, "result_s": 8.5}})
        events = _run(cli.cmd_studio_trim, {"srcPath": "in.webm", "outPath": "D:/tmp/out.mp4",
                                            "headSec": 1.5, "tailSec": 2.0})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/out.mp4")
        self.assertEqual(data["report"]["result_s"], 8.5)
        self.assertEqual(data["report"]["head_s"], 1.5)

    def test_head_tail_forwarded_to_engine(self):
        seen = {}

        def fake(src, out, head_s=0.0, tail_s=0.0, on_status=None, **kw):
            seen["head_s"] = head_s
            seen["tail_s"] = tail_s
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        _run(cli.cmd_studio_trim, {"srcPath": "in.webm", "outPath": "out.mp4",
                                   "headSec": 3.25, "tailSec": 1.75})
        self.assertEqual(seen["head_s"], 3.25, "掐头秒数要原样传给引擎")
        self.assertEqual(seen["tail_s"], 1.75, "去尾秒数要原样传给引擎")

    def test_bad_head_tail_ignored_not_crash(self):
        seen = {}

        def fake(src, out, head_s=0.0, tail_s=0.0, on_status=None, **kw):
            seen["head_s"] = head_s
            seen["tail_s"] = tail_s
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_trim, {"srcPath": "in.webm", "outPath": "out.mp4",
                                            "headSec": "abc", "tailSec": None})
        self.assertEqual(events[-1]["type"], "done", "填了乱七八糟的秒数不能崩，当 0 处理")
        self.assertEqual(seen["head_s"], 0.0)
        self.assertEqual(seen["tail_s"], 0.0)

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("裁掉片头片尾…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_trim, {"srcPath": "in.webm", "outPath": "out.mp4", "headSec": 1})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("裁掉片头片尾…", statuses, "裁剪进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_trim, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-trim"]).func, cli.cmd_studio_trim)


class TestSpeedCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.change_speed（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「变速快进/慢放」＝把长教程按 2×/4× 快进着看、把手速细节按 0.5× 慢放着看。
    真 ffmpeg 那趟靠合成视频真机门禁验；音频用 atempo 变速但保持音调（说话不变尖/变粗、仍听得清）；
    倍率 ≤0、=1（原速没变）、超出支持范围都要如实告知、绝不产一个原样没变的假成片。"""

    def _patch(self, fn):
        old = screencut.change_speed
        screencut.change_speed = fn
        self.addCleanup(lambda: setattr(screencut, "change_speed", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_speed, {"outPath": "out.mp4", "speed": 2})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_speed, {"srcPath": "in.webm", "speed": 2})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法变速"})
        events = _run(cli.cmd_studio_speed, {"srcPath": "in.webm", "outPath": "out.mp4", "speed": 2})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装变速过）")

    def test_bad_speed_is_honest_error(self):
        # 倍率 =1（原速没变）→ 如实告知，绝不原样拷一份假装变速过
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "bad_speed",
                                            "message": "1 倍就是原速，没有要变的"})
        events = _run(cli.cmd_studio_speed, {"srcPath": "in.webm", "outPath": "out.mp4", "speed": 1})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "bad_speed")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_success_returns_outpath_and_report(self):
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 12.0, "speed": 2.0,
                                                       "result_s": 6.0}})
        events = _run(cli.cmd_studio_speed, {"srcPath": "in.webm", "outPath": "D:/tmp/out.mp4",
                                             "speed": 2.0})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/out.mp4")
        self.assertEqual(data["report"]["result_s"], 6.0)
        self.assertEqual(data["report"]["speed"], 2.0)

    def test_speed_forwarded_to_engine(self):
        seen = {}

        def fake(src, out, speed=1.0, on_status=None, **kw):
            seen["speed"] = speed
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        _run(cli.cmd_studio_speed, {"srcPath": "in.webm", "outPath": "out.mp4", "speed": 4.0})
        self.assertEqual(seen["speed"], 4.0, "变速倍率要原样传给引擎")

    def test_bad_speed_value_ignored_not_crash(self):
        seen = {}

        def fake(src, out, speed=1.0, on_status=None, **kw):
            seen["speed"] = speed
            return {"ok": False, "reason": "bad_speed", "message": "1 倍就是原速，没有要变的"}

        self._patch(fake)
        events = _run(cli.cmd_studio_speed, {"srcPath": "in.webm", "outPath": "out.mp4",
                                             "speed": "abc"})
        self.assertEqual(events[-1]["type"], "error", "填了乱七八糟的倍率不能崩，当默认 1（原速）交引擎诚实拒")
        self.assertEqual(seen["speed"], 1.0)

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("按 2 倍速变速…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_speed, {"srcPath": "in.webm", "outPath": "out.mp4", "speed": 2})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("按 2 倍速变速…", statuses, "变速进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_speed, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-speed"]).func, cli.cmd_studio_speed)


class TestFrameCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.grab_frame（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「截取封面图」＝把某一刻的画面定格存成一张静帧 PNG，用作视频封面/缩略图/文档配图。
    真 ffmpeg 那趟靠合成视频真机门禁验；原生分辨率无损 PNG（不缩放不改画质）；
    时间点非法（负数、超出片长）都要如实告知、绝不产一张空图假装截过。"""

    def _patch(self, fn):
        old = screencut.grab_frame
        screencut.grab_frame = fn
        self.addCleanup(lambda: setattr(screencut, "grab_frame", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_frame, {"outPath": "out.png", "atSec": 2})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_frame, {"srcPath": "in.webm", "atSec": 2})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法截取封面图"})
        events = _run(cli.cmd_studio_frame, {"srcPath": "in.webm", "outPath": "out.png", "atSec": 2})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装截过图）")

    def test_bad_time_is_honest_error(self):
        # 截取时刻超出片长 → 如实告知，绝不糊一张空图假装截过
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "bad_time",
                                            "message": "这段视频只有 4.0 秒，截不到第 99 秒"})
        events = _run(cli.cmd_studio_frame, {"srcPath": "in.webm", "outPath": "out.png", "atSec": 99})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "bad_time")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_success_returns_outpath_and_report(self):
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 12.0, "at_s": 2.5,
                                                       "width": 640, "height": 360}})
        events = _run(cli.cmd_studio_frame, {"srcPath": "in.webm", "outPath": "D:/tmp/cover.png",
                                             "atSec": 2.5})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/cover.png")
        self.assertEqual(data["report"]["width"], 640)
        self.assertEqual(data["report"]["height"], 360)
        self.assertEqual(data["report"]["at_s"], 2.5)

    def test_at_forwarded_to_engine(self):
        seen = {}

        def fake(src, out, at_s=0.0, on_status=None, **kw):
            seen["at_s"] = at_s
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        _run(cli.cmd_studio_frame, {"srcPath": "in.webm", "outPath": "out.png", "atSec": 3.5})
        self.assertEqual(seen["at_s"], 3.5, "截取时刻要原样传给引擎")

    def test_bad_at_value_ignored_not_crash(self):
        seen = {}

        def fake(src, out, at_s=0.0, on_status=None, **kw):
            seen["at_s"] = at_s
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_frame, {"srcPath": "in.webm", "outPath": "out.png",
                                             "atSec": "abc"})
        self.assertNotEqual(events[-1]["type"], "error", "填了乱七八糟的时刻不能崩，当默认 0（片头第一帧）交引擎")
        self.assertEqual(seen["at_s"], 0.0)

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("截取第 2 秒的画面…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_frame, {"srcPath": "in.webm", "outPath": "out.png", "atSec": 2})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("截取第 2 秒的画面…", statuses, "截图进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_frame, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-frame"]).func, cli.cmd_studio_frame)


class TestCompressCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.compress_for_share（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「压缩变小·方便分享」＝把动辄几十兆的屏幕录像缩到 ≤1280 宽 + 提高压缩率重编码成小得多的 MP4，
    方便发微信 / 邮件 / 上传（和「转成 MP4」两回事：那条只求到处能播、不缩体积）。零配置、一键。
    真 ffmpeg 那趟靠合成视频真机门禁验；ffmpeg 缺失/读不出/压缩失败都要如实告知、绝不产半截假文件。"""

    def _patch(self, fn):
        old = screencut.compress_for_share
        screencut.compress_for_share = fn
        self.addCleanup(lambda: setattr(screencut, "compress_for_share", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_compress, {"outPath": "out.mp4"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_compress, {"srcPath": "in.webm"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法压缩视频"})
        events = _run(cli.cmd_studio_compress, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装压过）")

    def test_probe_failed_is_honest_error(self):
        # 读不出时长（不是有效视频）→ 如实告知，绝不糊一个空 MP4 假装压过
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "probe_failed",
                                            "message": "读不出视频时长，可能不是有效的视频文件"})
        events = _run(cli.cmd_studio_compress, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "probe_failed")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_success_returns_outpath_and_report(self):
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 12.0, "has_audio": True,
                                                       "width": 1280, "height": 720}})
        events = _run(cli.cmd_studio_compress, {"srcPath": "in.webm", "outPath": "D:/tmp/share.mp4"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/share.mp4")
        self.assertEqual(data["report"]["width"], 1280)
        self.assertEqual(data["report"]["height"], 720)
        self.assertTrue(data["report"]["has_audio"])

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("压缩视频（H.264）…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_compress, {"srcPath": "in.webm", "outPath": "out.mp4"})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("压缩视频（H.264）…", statuses, "压缩进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_compress, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-compress"]).func, cli.cmd_studio_compress)


class TestStoryboardCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.make_storyboard（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「视频概览图」＝把整段录像等距抽 9 帧（3×3）拼成一张缩略图墙 PNG，贴进文档/工单让人一眼看懂
    这段视频讲了啥（和「截取封面图」两回事：那条是某一刻的单张主图、这条是全片一览的缩略图墙）。零配置、一键。
    真 ffmpeg 那趟靠合成视频真机门禁验；ffmpeg 缺失/读不出/拼图失败都要如实告知、绝不产半张空图。"""

    def _patch(self, fn):
        old = screencut.make_storyboard
        screencut.make_storyboard = fn
        self.addCleanup(lambda: setattr(screencut, "make_storyboard", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_storyboard, {"outPath": "out.png"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_storyboard, {"srcPath": "in.webm"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法生成概览图"})
        events = _run(cli.cmd_studio_storyboard, {"srcPath": "in.webm", "outPath": "out.png"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装拼过图）")

    def test_probe_failed_is_honest_error(self):
        # 读不出时长（不是有效视频）→ 如实告知，绝不糊半张空图假装拼过
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "probe_failed",
                                            "message": "读不出视频时长，可能不是有效的视频文件"})
        events = _run(cli.cmd_studio_storyboard, {"srcPath": "in.webm", "outPath": "out.png"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "probe_failed")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_success_returns_outpath_and_report(self):
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 30.0, "cols": 3, "rows": 3,
                                                       "shots": 9, "width": 1452, "height": 828}})
        events = _run(cli.cmd_studio_storyboard, {"srcPath": "in.webm", "outPath": "D:/tmp/board.png"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/board.png")
        self.assertEqual(data["report"]["shots"], 9)
        self.assertEqual(data["report"]["cols"], 3)
        self.assertEqual(data["report"]["rows"], 3)
        self.assertEqual(data["report"]["width"], 1452)

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("抽帧拼成概览图…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_storyboard, {"srcPath": "in.webm", "outPath": "out.png"})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("抽帧拼成概览图…", statuses, "拼图进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_storyboard, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-storyboard"]).func, cli.cmd_studio_storyboard)


class TestFadeCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.fade_edges（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「首尾淡入淡出」＝片头从黑场淡入、片尾淡出到黑场（有声音则声音一起淡入淡出）——分享录屏时别硬切，
    加一点淡入淡出看起来更像成片、更专业。零配置、一键；淡入淡出时长引擎定死（默认约 0.6 秒）。
    诚实红线：片子太短放不下两段淡化 → 自动把淡化时长缩短并如实报 fade_s（绝不硬叠导致整段发黑、绝不假装用了 0.6 秒）；
    真 ffmpeg 那趟靠合成视频真机门禁验；ffmpeg 缺失/读不出/重编码失败都要如实告知、绝不产半截假文件。"""

    def _patch(self, fn):
        old = screencut.fade_edges
        screencut.fade_edges = fn
        self.addCleanup(lambda: setattr(screencut, "fade_edges", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_fade, {"outPath": "out.mp4"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_fade, {"srcPath": "in.webm"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法加淡入淡出"})
        events = _run(cli.cmd_studio_fade, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装加过淡化）")

    def test_probe_failed_is_honest_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "probe_failed",
                                            "message": "读不出视频时长，可能不是有效的视频文件"})
        events = _run(cli.cmd_studio_fade, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "probe_failed")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_success_returns_outpath_and_report(self):
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 12.5, "fade_s": 0.6, "had_audio": True,
                                                       "width": 1280, "height": 720}})
        events = _run(cli.cmd_studio_fade, {"srcPath": "in.webm", "outPath": "D:/tmp/fade.mp4"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/fade.mp4")
        self.assertEqual(data["report"]["fade_s"], 0.6)
        self.assertEqual(data["report"]["width"], 1280)

    def test_short_clip_shrinks_fade_honestly(self):
        # 诚实红线：片子太短（放不下两段 0.6 秒淡化）→ 自动缩短淡化时长并如实报 fade_s，绝不硬叠成全黑、绝不谎报 0.6
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 1.2, "fade_s": 0.4, "had_audio": False,
                                                       "width": 640, "height": 360}})
        events = _run(cli.cmd_studio_fade, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertLess(data["report"]["fade_s"], 0.6, "短片淡化时长必须缩短、如实上报")

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("给片头片尾加淡入淡出（黑场过渡）…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_fade, {"srcPath": "in.webm", "outPath": "out.mp4"})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("给片头片尾加淡入淡出（黑场过渡）…", statuses, "淡化进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_fade, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-fade"]).func, cli.cmd_studio_fade)


class TestAutocropCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.autocrop_video（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「去黑边」＝用 ffmpeg cropdetect 自动认出四周均匀的黑边（录竖屏手机源 / 某个窗口带黑底 / 录制区域含黑填充时常见），
    把黑边裁掉、只留有画面的那块重新导出——零配置、一键，不用手动框选区域。声音原样保留。
    诚实红线：① 压根没有黑边（cropdetect 认出的就是整帧）→ 没什么可裁的，如实报 no_bars 错误（绝不重编码一份和原片一模一样的
    文件假装裁过、白占空间）；② 只裁四周均匀黑边、绝不裁进画面内容。真 ffmpeg 那趟靠合成带黑边视频真机门禁验（量成品尺寸真缩小到内容区）；
    ffmpeg 缺失/读不出/重编码失败都要如实告知、绝不产半截假文件。"""

    def _patch(self, fn):
        old = screencut.autocrop_video
        screencut.autocrop_video = fn
        self.addCleanup(lambda: setattr(screencut, "autocrop_video", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_autocrop, {"outPath": "out.mp4"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_autocrop, {"srcPath": "in.webm"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法去黑边"})
        events = _run(cli.cmd_studio_autocrop, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装裁过黑边）")

    def test_probe_failed_is_honest_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "probe_failed",
                                            "message": "读不出视频时长，可能不是有效的视频文件"})
        events = _run(cli.cmd_studio_autocrop, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "probe_failed")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_no_bars_is_honest_error(self):
        # 诚实红线：压根没黑边 → 没什么可裁的，如实报 no_bars 错误、绝不重编码一份一模一样的文件假装裁过
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_bars",
                                            "message": "没有检测到黑边，无需裁剪"})
        events = _run(cli.cmd_studio_autocrop, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "no_bars")
        self.assertIn("黑边", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "没黑边可裁绝不冒 result")

    def test_success_returns_outpath_and_report(self):
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 12.5, "width": 320, "height": 240,
                                                       "src_width": 480, "src_height": 360}})
        events = _run(cli.cmd_studio_autocrop, {"srcPath": "in.webm", "outPath": "D:/tmp/crop.mp4"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/crop.mp4")
        self.assertEqual(data["report"]["width"], 320)
        self.assertEqual(data["report"]["src_width"], 480)

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("检测黑边…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_autocrop, {"srcPath": "in.webm", "outPath": "out.mp4"})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("检测黑边…", statuses, "检测/裁剪进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_autocrop, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-autocrop"]).func, cli.cmd_studio_autocrop)


class TestVerticalCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.make_vertical_video（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「转竖屏」＝把横屏录像一键转成 9:16 手机竖屏：画面居中按宽铺满、上下留白处拿同一画面放大模糊铺底——
    不留黑边、不变形、不裁掉内容，专供发抖音/视频号/小红书竖屏短视频。零配置、一键。声音原样保留。
    诚实红线：① 源画面已经是竖屏（高 ≥ 宽）→ 本就是竖屏、无需再转，如实报 already_vertical 错误（绝不重编码一份几乎一样的文件假装转过）；
    ② 只在横屏画布上按 9:16 重排、绝不拉伸变形。真 ffmpeg 那趟靠合成横屏视频真机门禁验（量成品是 9:16、宽 < 高）；
    ffmpeg 缺失/读不出/重编码失败都要如实告知、绝不产半截假文件。"""

    def _patch(self, fn):
        old = screencut.make_vertical_video
        screencut.make_vertical_video = fn
        self.addCleanup(lambda: setattr(screencut, "make_vertical_video", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_vertical, {"outPath": "out.mp4"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_vertical, {"srcPath": "in.webm"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法转竖屏"})
        events = _run(cli.cmd_studio_vertical, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装转过竖屏）")

    def test_probe_failed_is_honest_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "probe_failed",
                                            "message": "读不出视频画面尺寸，可能不是有效的视频文件"})
        events = _run(cli.cmd_studio_vertical, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "probe_failed")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_already_vertical_is_honest_error(self):
        # 诚实红线：源本就是竖屏（高 ≥ 宽）→ 无需再转，如实报 already_vertical、绝不重编码一份一样的文件假装转过
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "already_vertical",
                                            "message": "画面已经是竖屏，无需转换"})
        events = _run(cli.cmd_studio_vertical, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "already_vertical")
        self.assertIn("竖屏", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "本就竖屏绝不冒 result")

    def test_success_returns_outpath_and_report(self):
        # 横屏 1280×720 → 竖屏 720×1280：成品宽 < 高（真 9:16）
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 12.5, "width": 720, "height": 1280,
                                                       "src_width": 1280, "src_height": 720}})
        events = _run(cli.cmd_studio_vertical, {"srcPath": "in.webm", "outPath": "D:/tmp/vertical.mp4"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/vertical.mp4")
        self.assertEqual(data["report"]["width"], 720)
        self.assertEqual(data["report"]["height"], 1280)
        self.assertLess(data["report"]["width"], data["report"]["height"], "转竖屏成品必须宽 < 高")

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("生成模糊背景、居中铺画面…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_vertical, {"srcPath": "in.webm", "outPath": "out.mp4"})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("生成模糊背景、居中铺画面…", statuses, "重排进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_vertical, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-vertical"]).func, cli.cmd_studio_vertical)


class TestProgressCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.make_progress_video（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「加进度条」＝给一段录像在最底部压一条随播放从左向右填满的细进度条（录教程/演示时观众一眼知道还剩多少）：
    画面尺寸、内容、声音一律不动，只多一条底部进度条。零配置、一键。真 ffmpeg 那趟（drawbox 逐帧按 t/总时长长条）
    靠合成视频真机门禁验；ffmpeg 缺失/读不出/重编码失败都要如实告知、绝不产一个没有进度条的假成品。"""

    def _patch(self, fn):
        old = screencut.make_progress_video
        screencut.make_progress_video = fn
        self.addCleanup(lambda: setattr(screencut, "make_progress_video", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_progress, {"outPath": "out.mp4"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_progress, {"srcPath": "in.webm"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法加进度条"})
        events = _run(cli.cmd_studio_progress, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装加过进度条）")

    def test_probe_failed_is_honest_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "probe_failed",
                                            "message": "读不出视频时长，可能不是有效的视频文件"})
        events = _run(cli.cmd_studio_progress, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "probe_failed")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_success_returns_outpath_and_report(self):
        # 加进度条不动画面尺寸：成品宽高 == 源宽高
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 10.0, "width": 1280, "height": 720,
                                                       "bar": 8, "had_audio": True}})
        events = _run(cli.cmd_studio_progress, {"srcPath": "in.webm", "outPath": "D:/tmp/progress.mp4"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/progress.mp4")
        self.assertEqual(data["report"]["width"], 1280)
        self.assertEqual(data["report"]["height"], 720)
        self.assertGreater(data["report"]["bar"], 0, "进度条厚度必须报出来（> 0）")

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("在底部压进度条…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_progress, {"srcPath": "in.webm", "outPath": "out.mp4"})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("在底部压进度条…", statuses, "进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_progress, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-progress"]).func, cli.cmd_studio_progress)


class _FakeProc:
    def __init__(self, returncode):
        self.returncode = returncode
        self.stdout = b""
        self.stderr = b""


class TestProgressRender(unittest.TestCase):
    """脱真 ffmpeg 钉 make_progress_video 的**滤镜构造**与诚实分支：把 probe/_probe_dims/ffmpeg 外壳打桩，
    只捕获真正拼出来的 ffmpeg 命令行，验证进度条是「随播放时间从左往右长满、贴在最底部、品牌蓝」的正确构造——
    底轨用静态 drawbox、增长条用 overlay(x 表达式含时间戳 t + eval=frame 逐帧重算)。
    注意：脱真 ffmpeg 只能钉「命令行结构对不对」，真正「像素是否随时间增长」由 7e 真跑 ffmpeg 采样证明——
    血泪：曾用 drawbox 的 w=...*t（drawbox 的 t 是边框粗细不是时间戳、还被同条 t=fill 污染）拼出一条不动的死杠，
    单测只字符串匹配到「t/10.000」就绿了、假 ffmpeg 也跑不出真相，最后是 7e 真采样才抓出来。故此处只做结构钉死。"""

    def _install(self, *, usable=True, duration=10.0, has_audio=True, dims=(1280, 720), rc=0):
        self.captured = {}
        old = {
            "bin": screencut._ffmpeg_bin, "usable": screencut.ffmpeg_usable,
            "probe": screencut.probe, "dims": screencut._probe_dims,
            "run": screencut.procutil.run,
        }
        screencut._ffmpeg_bin = lambda: "ffmpeg"
        screencut.ffmpeg_usable = lambda ff: usable
        screencut.probe = lambda ff, src: (duration, has_audio)
        screencut._probe_dims = lambda ff, path: dims

        def fake_run(cmd, **kw):
            self.captured["cmd"] = list(cmd)
            out = cmd[-1]
            if rc == 0:
                try:
                    with open(out, "wb") as f:
                        f.write(b"\x00\x01\x02\x03")
                except Exception:  # noqa: BLE001
                    pass
            return _FakeProc(rc)

        screencut.procutil.run = fake_run
        self.addCleanup(lambda: (
            setattr(screencut, "_ffmpeg_bin", old["bin"]),
            setattr(screencut, "ffmpeg_usable", old["usable"]),
            setattr(screencut, "probe", old["probe"]),
            setattr(screencut, "_probe_dims", old["dims"]),
            setattr(screencut.procutil, "run", old["run"]),
        ))

    def _mktmp(self):
        import shutil
        import tempfile
        d = tempfile.mkdtemp(prefix="owl-progtest-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        src = os.path.join(d, "in.webm")
        open(src, "wb").close()
        return d, src

    def _fc(self):
        cmd = self.captured["cmd"]
        i = cmd.index("-filter_complex")
        return cmd[i + 1]

    def test_progress_bar_is_time_based_and_at_bottom(self):
        d, src = self._mktmp()
        out = os.path.join(d, "progress.mp4")
        self._install(duration=10.0, has_audio=True, dims=(1280, 720))
        res = screencut.make_progress_video(src, out)
        self.assertTrue(res.get("ok"), res)
        cmd = self.captured["cmd"]
        fc = self._fc()
        # 底轨＝一条静态 drawbox（无时间变量，铺满底部就好）；增长条绝不用 drawbox（其 t 是边框粗细不是时间）。
        self.assertEqual(fc.count("drawbox"), 1, "只一条静态 drawbox 当底轨槽；增长条改走 overlay")
        self.assertIn("overlay=", fc, "增长条必须用 overlay（其 x 表达式才真的支持时间戳 t）")
        # 命门：overlay 的 x 位移含 t/总时长且逐帧重算——这才是「随播放从左往右长满」，不含 t 就是不动的死杠
        self.assertIn("1280*t/10.000-1280", fc, "进度位移必须随播放时间 t 走（x=画面宽*t/总时长-画面宽，右缘=宽*t/总时长）")
        self.assertIn("eval=frame", fc, "x 必须逐帧重算，缺 eval=frame 只在初始化算一次＝又变死杠")
        self.assertIn("setsar=1[v]", fc, "收尾 setsar=1（像素比归一，别让播放器拉伸）")
        self.assertIn(":shortest=1", fc, "主片结束时停止叠加，不能把辅助色块多出的秒数带进片尾")
        self.assertIn("y=712", fc, "进度条贴在最底部（y = 高 - 条厚 = 720-8）")
        # 品牌蓝这次是第二路 lavfi 色块输入（整条蓝滑入），色值在命令行的 color 源里
        self.assertTrue(any("color=c=0x4F7CFF" in str(a) for a in cmd), "进度用品牌蓝 accent 色块，一眼能认")
        r = res["report"]
        self.assertEqual((r["width"], r["height"]), (1280, 720), "加进度条不改画面尺寸")
        self.assertEqual(r["bar"], 8, "720p 进度条厚 8px")

    def test_audio_kept_when_present(self):
        d, src = self._mktmp()
        self._install(has_audio=True)
        screencut.make_progress_video(src, os.path.join(d, "o.mp4"))
        cmd = self.captured["cmd"]
        self.assertIn("aac", cmd, "有声音就保留（-c:a aac）")
        self.assertNotIn("-an", cmd)

    def test_silent_source_gets_no_audio(self):
        d, src = self._mktmp()
        self._install(has_audio=False)
        screencut.make_progress_video(src, os.path.join(d, "o.mp4"))
        cmd = self.captured["cmd"]
        self.assertIn("-an", cmd, "没声音就 -an，别硬编一条空音轨")

    def test_no_source_is_honest(self):
        res = screencut.make_progress_video("D:/nope/none.webm", "D:/tmp/o.mp4")
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_source")

    def test_no_ffmpeg_is_honest(self):
        d, src = self._mktmp()
        self._install(usable=False)
        res = screencut.make_progress_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_ffmpeg")

    def test_probe_failed_is_honest(self):
        d, src = self._mktmp()
        self._install(duration=0.0)
        res = screencut.make_progress_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "probe_failed")

    def test_render_failure_is_honest(self):
        d, src = self._mktmp()
        self._install(rc=1)
        res = screencut.make_progress_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "render_failed")
        self.assertIsNone(res.get("outPath"), "失败绝不给 outPath 假成品")


class TestBeautifyCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.make_beautify_video（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「美化衬底」＝把一段生录像裱进柔和深色衬底、四周留出边距，像张演示卡一样精致（发朋友圈/贴进 PPT 更好看）：
    成片尺寸不变、内容居中缩放不裁切，只是四周多了一圈边距衬底。零配置、一键。真 ffmpeg 那趟（scale 缩进 + pad 居中衬底）
    靠合成视频真机门禁验；ffmpeg 缺失/读不出/重编码失败都要如实告知、绝不产一个没美化过的假成品。"""

    def _patch(self, fn):
        old = screencut.make_beautify_video
        screencut.make_beautify_video = fn
        self.addCleanup(lambda: setattr(screencut, "make_beautify_video", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_beautify, {"outPath": "out.mp4"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_beautify, {"srcPath": "in.webm"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法美化"})
        events = _run(cli.cmd_studio_beautify, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装美化过）")

    def test_probe_failed_is_honest_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "probe_failed",
                                            "message": "读不出视频尺寸，可能不是有效的视频文件"})
        events = _run(cli.cmd_studio_beautify, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "probe_failed")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_success_returns_outpath_and_report(self):
        # 美化衬底不动成片尺寸：宽高 == 源宽高（内容缩进、四周衬底补齐）
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 10.0, "width": 1280, "height": 720,
                                                       "margin": 42, "had_audio": True}})
        events = _run(cli.cmd_studio_beautify, {"srcPath": "in.webm", "outPath": "D:/tmp/beautify.mp4"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/beautify.mp4")
        self.assertEqual(data["report"]["width"], 1280)
        self.assertEqual(data["report"]["height"], 720)
        self.assertGreater(data["report"]["margin"], 0, "边距必须报出来（> 0）")

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("套上衬底、留出边距…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_beautify, {"srcPath": "in.webm", "outPath": "out.mp4"})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("套上衬底、留出边距…", statuses, "进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_beautify, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-beautify"]).func, cli.cmd_studio_beautify)


class TestBeautifyRender(unittest.TestCase):
    """脱真 ffmpeg 钉 make_beautify_video 的**滤镜构造**与诚实分支：把 probe/_probe_dims/ffmpeg 外壳打桩，
    只捕获真正拼出来的 ffmpeg 命令行，验证是「内容按比例缩进(不变形不裁切) + 居中 + 四周柔和衬底 + 成片尺寸不变」——
    这是美化会不会做歪的命门（缩放不保比例就会拉伸变形、不居中就会歪、不铺满就露黑边）。
    注意：脱真 ffmpeg 只钉命令行结构，真正「角落是衬底色、中心是原内容、尺寸没变」由 7e 真跑 ffmpeg 采样证明。"""

    def _install(self, *, usable=True, duration=10.0, has_audio=True, dims=(1280, 720), rc=0):
        self.captured = {}
        old = {
            "bin": screencut._ffmpeg_bin, "usable": screencut.ffmpeg_usable,
            "probe": screencut.probe, "dims": screencut._probe_dims,
            "run": screencut.procutil.run,
        }
        screencut._ffmpeg_bin = lambda: "ffmpeg"
        screencut.ffmpeg_usable = lambda ff: usable
        screencut.probe = lambda ff, src: (duration, has_audio)
        screencut._probe_dims = lambda ff, path: dims

        def fake_run(cmd, **kw):
            self.captured["cmd"] = list(cmd)
            out = cmd[-1]
            if rc == 0:
                try:
                    with open(out, "wb") as f:
                        f.write(b"\x00\x01\x02\x03")
                except Exception:  # noqa: BLE001
                    pass
            return _FakeProc(rc)

        screencut.procutil.run = fake_run
        self.addCleanup(lambda: (
            setattr(screencut, "_ffmpeg_bin", old["bin"]),
            setattr(screencut, "ffmpeg_usable", old["usable"]),
            setattr(screencut, "probe", old["probe"]),
            setattr(screencut, "_probe_dims", old["dims"]),
            setattr(screencut.procutil, "run", old["run"]),
        ))

    def _mktmp(self):
        import shutil
        import tempfile
        d = tempfile.mkdtemp(prefix="owl-beautytest-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        src = os.path.join(d, "in.webm")
        open(src, "wb").close()
        return d, src

    def _vf(self):
        cmd = self.captured["cmd"]
        i = cmd.index("-vf")
        return cmd[i + 1]

    def test_content_framed_centered_on_soft_background(self):
        d, src = self._mktmp()
        out = os.path.join(d, "beautify.mp4")
        self._install(duration=10.0, has_audio=True, dims=(1280, 720))
        res = screencut.make_beautify_video(src, out)
        self.assertTrue(res.get("ok"), res)
        vf = self._vf()
        # 内容按比例缩进（decrease 保原比例＝绝不拉伸变形）到「尺寸 - 2*边距」的内框
        self.assertIn("force_original_aspect_ratio=decrease", vf, "缩放必须保原比例，绝不拉伸变形")
        self.assertIn("scale=1196:636", vf, "内容缩进内框（1280-2*42 × 720-2*42）")
        # 居中铺回原尺寸，四周用衬底色补齐（尺寸不变）
        self.assertIn("pad=1280:720:", vf, "补齐回原尺寸 1280×720（成片尺寸不变）")
        self.assertIn("(ow-iw)/2", vf, "水平居中")
        self.assertIn("(oh-ih)/2", vf, "垂直居中")
        self.assertIn("0x1E1B2E", vf, "四周用柔和深色衬底（暖蓝紫暗色，on-brand）")
        self.assertTrue(vf.rstrip().endswith("setsar=1"), "收尾 setsar=1（像素比归一，别让播放器拉伸）")
        r = res["report"]
        self.assertEqual((r["width"], r["height"]), (1280, 720), "美化不改成片尺寸")
        self.assertEqual(r["margin"], 42, "720p 边距 42px（约画面短边 6%、取偶）")

    def test_audio_kept_when_present(self):
        d, src = self._mktmp()
        self._install(has_audio=True)
        screencut.make_beautify_video(src, os.path.join(d, "o.mp4"))
        cmd = self.captured["cmd"]
        self.assertIn("aac", cmd, "有声音就保留（-c:a aac）")
        self.assertNotIn("-an", cmd)

    def test_silent_source_gets_no_audio(self):
        d, src = self._mktmp()
        self._install(has_audio=False)
        screencut.make_beautify_video(src, os.path.join(d, "o.mp4"))
        cmd = self.captured["cmd"]
        self.assertIn("-an", cmd, "没声音就 -an，别硬编一条空音轨")

    def test_no_source_is_honest(self):
        res = screencut.make_beautify_video("D:/nope/none.webm", "D:/tmp/o.mp4")
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_source")

    def test_no_ffmpeg_is_honest(self):
        d, src = self._mktmp()
        self._install(usable=False)
        res = screencut.make_beautify_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_ffmpeg")

    def test_probe_failed_is_honest(self):
        d, src = self._mktmp()
        self._install(dims=(0, 0))
        res = screencut.make_beautify_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "probe_failed")

    def test_render_failure_is_honest(self):
        d, src = self._mktmp()
        self._install(rc=1)
        res = screencut.make_beautify_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "render_failed")
        self.assertIsNone(res.get("outPath"), "失败绝不给 outPath 假成品")


class TestFreezeCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.make_freeze_video（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「定格结尾」＝在录像末尾把最后一帧克隆着多停几秒，让观众把最终结果看清、来得及截图（录教程/演示的收尾标配）：
    只在片尾加时长，画面尺寸、内容、前面每一帧一律不动。零配置、一键。真 ffmpeg 那趟（tpad 克隆末帧 + apad 补静音）
    靠合成视频真机门禁验；ffmpeg 缺失/读不出/重编码失败都要如实告知、绝不产一个没定格过的假成品。"""

    def _patch(self, fn):
        old = screencut.make_freeze_video
        screencut.make_freeze_video = fn
        self.addCleanup(lambda: setattr(screencut, "make_freeze_video", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_freeze, {"outPath": "out.mp4"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_freeze, {"srcPath": "in.webm"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法定格结尾"})
        events = _run(cli.cmd_studio_freeze, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装定格过）")

    def test_probe_failed_is_honest_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "probe_failed",
                                            "message": "读不出视频尺寸，可能不是有效的视频文件"})
        events = _run(cli.cmd_studio_freeze, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "probe_failed")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_success_returns_outpath_and_report(self):
        # 定格结尾不动成片尺寸：宽高 == 源宽高（只在片尾把末帧多停几秒）
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 10.0, "width": 1280, "height": 720,
                                                       "hold_s": 2.0, "had_audio": True}})
        events = _run(cli.cmd_studio_freeze, {"srcPath": "in.webm", "outPath": "D:/tmp/freeze.mp4"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/freeze.mp4")
        self.assertEqual(data["report"]["width"], 1280)
        self.assertEqual(data["report"]["height"], 720)
        self.assertGreater(data["report"]["hold_s"], 0, "定格时长必须报出来（> 0）")

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("把最后一帧多停几秒…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_freeze, {"srcPath": "in.webm", "outPath": "out.mp4"})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("把最后一帧多停几秒…", statuses, "进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_freeze, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-freeze"]).func, cli.cmd_studio_freeze)


class TestFreezeRender(unittest.TestCase):
    """脱真 ffmpeg 钉 make_freeze_video 的**滤镜构造**与诚实分支：把 probe/_probe_dims/ffmpeg 外壳打桩，
    只捕获真正拼出来的 ffmpeg 命令行，验证是「克隆末帧延长片尾 + 有声就补等长静音 + 成片尺寸/前段每帧不变」——
    这是定格会不会做歪的命门（不是 clone 末帧就成了黑屏/静止图丢失、音画不等长就会音轨提前结束或对不齐）。
    注意：脱真 ffmpeg 只钉命令行结构，真正「片尾那几秒就是原末帧、时长确实变长、前段没被动」由 7e 真跑 ffmpeg 采样证明。"""

    def _install(self, *, usable=True, duration=10.0, has_audio=True, dims=(1280, 720), rc=0):
        self.captured = {}
        old = {
            "bin": screencut._ffmpeg_bin, "usable": screencut.ffmpeg_usable,
            "probe": screencut.probe, "dims": screencut._probe_dims,
            "run": screencut.procutil.run,
        }
        screencut._ffmpeg_bin = lambda: "ffmpeg"
        screencut.ffmpeg_usable = lambda ff: usable
        screencut.probe = lambda ff, src: (duration, has_audio)
        screencut._probe_dims = lambda ff, path: dims

        def fake_run(cmd, **kw):
            self.captured["cmd"] = list(cmd)
            out = cmd[-1]
            if rc == 0:
                try:
                    with open(out, "wb") as f:
                        f.write(b"\x00\x01\x02\x03")
                except Exception:  # noqa: BLE001
                    pass
            return _FakeProc(rc)

        screencut.procutil.run = fake_run
        self.addCleanup(lambda: (
            setattr(screencut, "_ffmpeg_bin", old["bin"]),
            setattr(screencut, "ffmpeg_usable", old["usable"]),
            setattr(screencut, "probe", old["probe"]),
            setattr(screencut, "_probe_dims", old["dims"]),
            setattr(screencut.procutil, "run", old["run"]),
        ))

    def _mktmp(self):
        import shutil
        import tempfile
        d = tempfile.mkdtemp(prefix="owl-freezetest-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        src = os.path.join(d, "in.webm")
        open(src, "wb").close()
        return d, src

    def _vf(self):
        cmd = self.captured["cmd"]
        i = cmd.index("-vf")
        return cmd[i + 1]

    def _af(self):
        cmd = self.captured["cmd"]
        i = cmd.index("-af")
        return cmd[i + 1]

    def test_clones_last_frame_and_extends_tail(self):
        d, src = self._mktmp()
        out = os.path.join(d, "freeze.mp4")
        self._install(duration=10.0, has_audio=True, dims=(1280, 720))
        res = screencut.make_freeze_video(src, out)
        self.assertTrue(res.get("ok"), res)
        vf = self._vf()
        # 克隆末帧（不是补黑场、不是补静止空图）延长片尾
        self.assertIn("tpad=", vf, "必须用 tpad 在时间轴上补帧")
        self.assertIn("stop_mode=clone", vf, "补的必须是克隆的最后一帧（stop_mode=clone），不是黑场/灰场")
        self.assertIn("stop_duration=2.000", vf, "默认在片尾多停 2 秒")
        r = res["report"]
        self.assertEqual((r["width"], r["height"]), (1280, 720), "定格不改成片尺寸")
        self.assertEqual(r["hold_s"], 2.0, "默认定格 2.0 秒")
        self.assertEqual(r["duration_s"], 10.0, "报告的是源时长（片尾另加 hold_s）")

    def test_audio_padded_to_match_when_present(self):
        d, src = self._mktmp()
        self._install(has_audio=True)
        screencut.make_freeze_video(src, os.path.join(d, "o.mp4"))
        cmd = self.captured["cmd"]
        self.assertIn("aac", cmd, "有声音就保留（-c:a aac）")
        self.assertNotIn("-an", cmd)
        af = self._af()
        self.assertIn("apad=", af, "定格那几秒音轨要补等长静音，别让声音提前结束、别音画错位")
        self.assertIn("pad_dur=2.000", af, "补的静音长度 == 定格时长")

    def test_silent_source_gets_no_audio(self):
        d, src = self._mktmp()
        self._install(has_audio=False)
        screencut.make_freeze_video(src, os.path.join(d, "o.mp4"))
        cmd = self.captured["cmd"]
        self.assertIn("-an", cmd, "没声音就 -an，别硬编一条空音轨、也别去 apad 一段静音")
        self.assertNotIn("-af", cmd, "无声源不该出现音频滤镜")

    def test_no_source_is_honest(self):
        res = screencut.make_freeze_video("D:/nope/none.webm", "D:/tmp/o.mp4")
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_source")

    def test_no_ffmpeg_is_honest(self):
        d, src = self._mktmp()
        self._install(usable=False)
        res = screencut.make_freeze_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_ffmpeg")

    def test_probe_failed_is_honest(self):
        d, src = self._mktmp()
        self._install(dims=(0, 0))
        res = screencut.make_freeze_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "probe_failed")

    def test_render_failure_is_honest(self):
        d, src = self._mktmp()
        self._install(rc=1)
        res = screencut.make_freeze_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "render_failed")
        self.assertIsNone(res.get("outPath"), "失败绝不给 outPath 假成品")


class TestBoomerangCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.make_boomerang_video（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「来回循环」＝把录像正放一遍、再倒放一遍拼成一段来回循环短片（像 boomerang），
    网页/朋友圈自动循环播放时不会有从末尾硬跳回开头的接缝——短 UI 演示、动效展示的分享利器。
    倒放要把整段画面缓存进内存，故只对短录像开放（超上限如实拒、绝不降级/绝不假装）；倒放的声音没意义，成片一律无声。
    真 ffmpeg 那趟（reverse + concat）靠合成视频真机门禁验；ffmpeg 缺失/读不出/太长/编码失败都要如实告知、绝不产假成品。"""

    def _patch(self, fn):
        old = screencut.make_boomerang_video
        screencut.make_boomerang_video = fn
        self.addCleanup(lambda: setattr(screencut, "make_boomerang_video", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_boomerang, {"outPath": "out.mp4"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_boomerang, {"srcPath": "in.webm"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法做来回循环"})
        events = _run(cli.cmd_studio_boomerang, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装循环过）")

    def test_too_long_is_honest_error(self):
        # 太长 → 如实拒（倒放要缓存整段进内存），绝不降级、绝不产半截
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "too_long",
                                            "message": "视频太长（90 秒），来回循环要把整段缓存进内存做倒放，请先剪到 30 秒内再来回循环"})
        events = _run(cli.cmd_studio_boomerang, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "too_long")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_probe_failed_is_honest_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "probe_failed",
                                            "message": "读不出视频尺寸，可能不是有效的视频文件"})
        events = _run(cli.cmd_studio_boomerang, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "probe_failed")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_success_returns_outpath_and_report(self):
        # 来回循环不动成片尺寸：宽高 == 源宽高；成片时长≈2×源
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"source_duration_s": 3.0, "out_duration_s": 6.0,
                                                       "width": 1280, "height": 720, "had_audio": False}})
        events = _run(cli.cmd_studio_boomerang, {"srcPath": "in.webm", "outPath": "D:/tmp/boom.mp4"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/boom.mp4")
        self.assertEqual(data["report"]["width"], 1280)
        self.assertEqual(data["report"]["height"], 720)
        self.assertGreater(data["report"]["out_duration_s"], data["report"]["source_duration_s"], "来回循环时长必须比源长（正放+倒放）")

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("正放接倒放、拼成来回循环…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_boomerang, {"srcPath": "in.webm", "outPath": "out.mp4"})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("正放接倒放、拼成来回循环…", statuses, "进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_boomerang, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-boomerang"]).func, cli.cmd_studio_boomerang)


class TestBoomerangRender(unittest.TestCase):
    """脱真 ffmpeg 钉 make_boomerang_video 的**滤镜构造**与诚实分支：把 probe/_probe_dims/ffmpeg 外壳打桩，
    只捕获真正拼出来的 ffmpeg 命令行，验证是「正放 split 一路、reverse 倒放另一路、concat 两段拼成来回循环 + 一律无声 + 尺寸不变」——
    这是循环会不会做歪的命门（不 reverse 就只是原样重播、不 concat 拼不成来回、留了声音倒放会变成鬼畜音）。
    注意：脱真 ffmpeg 只钉命令行结构，真正「后半段确实是倒放、成片时长≈2×源、尺寸没变」由 7e 真跑 ffmpeg 采样证明。"""

    def _install(self, *, usable=True, duration=3.0, has_audio=True, dims=(1280, 720), out_duration=6.0, rc=0):
        self.captured = {}
        self._probe_calls = []
        old = {
            "bin": screencut._ffmpeg_bin, "usable": screencut.ffmpeg_usable,
            "probe": screencut.probe, "dims": screencut._probe_dims,
            "run": screencut.procutil.run,
        }
        screencut._ffmpeg_bin = lambda: "ffmpeg"
        screencut.ffmpeg_usable = lambda ff: usable

        def fake_probe(ff, path):
            # 源 probe 返回源时长；成片 probe（渲染后再探）返回 out_duration，好让 report 报出≈2×
            self._probe_calls.append(path)
            if self.captured.get("cmd") is not None and path == self.captured["cmd"][-1]:
                return (out_duration, False)
            return (duration, has_audio)

        screencut.probe = fake_probe
        screencut._probe_dims = lambda ff, path: dims

        def fake_run(cmd, **kw):
            self.captured["cmd"] = list(cmd)
            out = cmd[-1]
            if rc == 0:
                try:
                    with open(out, "wb") as f:
                        f.write(b"\x00\x01\x02\x03")
                except Exception:  # noqa: BLE001
                    pass
            return _FakeProc(rc)

        screencut.procutil.run = fake_run
        self.captured["cmd"] = None
        self.addCleanup(lambda: (
            setattr(screencut, "_ffmpeg_bin", old["bin"]),
            setattr(screencut, "ffmpeg_usable", old["usable"]),
            setattr(screencut, "probe", old["probe"]),
            setattr(screencut, "_probe_dims", old["dims"]),
            setattr(screencut.procutil, "run", old["run"]),
        ))

    def _mktmp(self):
        import shutil
        import tempfile
        d = tempfile.mkdtemp(prefix="owl-boomtest-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        src = os.path.join(d, "in.webm")
        open(src, "wb").close()
        return d, src

    def _fc(self):
        cmd = self.captured["cmd"]
        i = cmd.index("-filter_complex")
        return cmd[i + 1]

    def test_forward_then_reverse_concat(self):
        d, src = self._mktmp()
        out = os.path.join(d, "boom.mp4")
        self._install(duration=3.0, has_audio=True, dims=(1280, 720), out_duration=6.0)
        res = screencut.make_boomerang_video(src, out)
        self.assertTrue(res.get("ok"), res)
        fc = self._fc()
        self.assertIn("split", fc, "必须把画面 split 成两路（一路正放、一路拿去倒放）")
        self.assertIn("reverse", fc, "必须真倒放（reverse），不然只是原样重播两遍、不是来回循环")
        self.assertIn("concat=n=2", fc, "必须把正放段+倒放段 concat 成一段来回循环")
        r = res["report"]
        self.assertEqual((r["width"], r["height"]), (1280, 720), "来回循环不改成片尺寸")
        self.assertEqual(r["source_duration_s"], 3.0, "报告源时长")
        self.assertGreater(r["out_duration_s"], r["source_duration_s"], "成片时长≈2×源，必须比源长")

    def test_always_silent(self):
        d, src = self._mktmp()
        self._install(has_audio=True)  # 即便源有声，来回循环也一律去声（倒放音没意义）
        res = screencut.make_boomerang_video(src, os.path.join(d, "o.mp4"))
        cmd = self.captured["cmd"]
        self.assertIn("-an", cmd, "来回循环一律无声（倒放的声音是鬼畜音、没意义），必须 -an")
        self.assertNotIn("-c:a", cmd, "不该保留/编码任何音轨")
        self.assertFalse(res["report"]["had_audio"], "报告如实标注成片无声")

    def test_too_long_rejected_without_render(self):
        d, src = self._mktmp()
        self._install(duration=999.0, dims=(1280, 720))  # 远超上限
        res = screencut.make_boomerang_video(src, os.path.join(d, "o.mp4"), max_s=30.0)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "too_long")
        self.assertIsNone(res.get("outPath"), "太长就别产半截假成品")
        self.assertIsNone(self.captured["cmd"], "太长必须在 spawn ffmpeg 之前就拦下，绝不真去倒放撑爆内存")

    def test_no_source_is_honest(self):
        res = screencut.make_boomerang_video("D:/nope/none.webm", "D:/tmp/o.mp4")
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_source")

    def test_no_ffmpeg_is_honest(self):
        d, src = self._mktmp()
        self._install(usable=False)
        res = screencut.make_boomerang_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_ffmpeg")

    def test_probe_failed_is_honest(self):
        d, src = self._mktmp()
        self._install(dims=(0, 0))
        res = screencut.make_boomerang_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "probe_failed")

    def test_render_failure_is_honest(self):
        d, src = self._mktmp()
        self._install(rc=1)
        res = screencut.make_boomerang_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "render_failed")
        self.assertIsNone(res.get("outPath"), "失败绝不给 outPath 假成品")


class TestSharpenCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.make_sharpen_video（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「锐化增清」＝给偏软/被压过的录屏做适度锐化，让文字、边缘更清晰（教程、演示的可读性利器）。
    它是逐帧滤镜、不缓存整段，故对任意时长开放（没有「太长」这道闸）；画面尺寸不变、声音原样保留。
    真 ffmpeg 那趟（unsharp）靠合成视频真机门禁验；ffmpeg 缺失/读不出/编码失败都要如实告知、绝不产假成品。"""

    def _patch(self, fn):
        old = screencut.make_sharpen_video
        screencut.make_sharpen_video = fn
        self.addCleanup(lambda: setattr(screencut, "make_sharpen_video", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_sharpen, {"outPath": "out.mp4"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_sharpen, {"srcPath": "in.webm"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "no_ffmpeg",
                                            "message": "本机没有可用的 ffmpeg，无法锐化增清"})
        events = _run(cli.cmd_studio_sharpen, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装锐化过）")

    def test_probe_failed_is_honest_error(self):
        self._patch(lambda src, out, **kw: {"ok": False, "reason": "probe_failed",
                                            "message": "读不出视频尺寸，可能不是有效的视频文件"})
        events = _run(cli.cmd_studio_sharpen, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "probe_failed")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_success_returns_outpath_and_report(self):
        # 锐化增清不动成片尺寸：宽高 == 源宽高；声音原样保留
        self._patch(lambda src, out, **kw: {"ok": True, "outPath": out,
                                            "report": {"duration_s": 8.0, "width": 1280, "height": 720,
                                                       "had_audio": True}})
        events = _run(cli.cmd_studio_sharpen, {"srcPath": "in.webm", "outPath": "D:/tmp/sharp.mp4"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/sharp.mp4")
        self.assertEqual(data["report"]["width"], 1280)
        self.assertEqual(data["report"]["height"], 720)
        self.assertTrue(data["report"]["had_audio"], "有声源锐化后声音必须原样保留")

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("锐化增清、让文字边缘更清楚…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_sharpen, {"srcPath": "in.webm", "outPath": "out.mp4"})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("锐化增清、让文字边缘更清楚…", statuses, "进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_sharpen, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-sharpen"]).func, cli.cmd_studio_sharpen)


class TestSharpenRender(unittest.TestCase):
    """脱真 ffmpeg 钉 make_sharpen_video 的**滤镜构造**与诚实分支：把 probe/_probe_dims/ffmpeg 外壳打桩，
    只捕获真正拼出来的 ffmpeg 命令行，验证是「-vf unsharp 适度锐化 + 有声保声/无声去声 + 尺寸不变」——
    这是锐化会不会做歪的命门（不带 unsharp 就没锐化、把音轨丢了就哑了、误加时长闸就把长视频挡了）。
    注意：脱真 ffmpeg 只钉命令行结构，真正「边缘确实变锐（过冲/欠冲）、尺寸/声音/时长没变」由 7e 真跑 ffmpeg 采样证明。"""

    def _install(self, *, usable=True, duration=8.0, has_audio=True, dims=(1280, 720), rc=0):
        self.captured = {}
        old = {
            "bin": screencut._ffmpeg_bin, "usable": screencut.ffmpeg_usable,
            "probe": screencut.probe, "dims": screencut._probe_dims,
            "run": screencut.procutil.run,
        }
        screencut._ffmpeg_bin = lambda: "ffmpeg"
        screencut.ffmpeg_usable = lambda ff: usable
        screencut.probe = lambda ff, path: (duration, has_audio)
        screencut._probe_dims = lambda ff, path: dims

        def fake_run(cmd, **kw):
            self.captured["cmd"] = list(cmd)
            out = cmd[-1]
            if rc == 0:
                try:
                    with open(out, "wb") as f:
                        f.write(b"\x00\x01\x02\x03")
                except Exception:  # noqa: BLE001
                    pass
            return _FakeProc(rc)

        screencut.procutil.run = fake_run
        self.captured["cmd"] = None
        self.addCleanup(lambda: (
            setattr(screencut, "_ffmpeg_bin", old["bin"]),
            setattr(screencut, "ffmpeg_usable", old["usable"]),
            setattr(screencut, "probe", old["probe"]),
            setattr(screencut, "_probe_dims", old["dims"]),
            setattr(screencut.procutil, "run", old["run"]),
        ))

    def _mktmp(self):
        import shutil
        import tempfile
        d = tempfile.mkdtemp(prefix="owl-sharptest-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        src = os.path.join(d, "in.webm")
        open(src, "wb").close()
        return d, src

    def _vf(self):
        cmd = self.captured["cmd"]
        i = cmd.index("-vf")
        return cmd[i + 1]

    def test_unsharp_filter_applied(self):
        d, src = self._mktmp()
        out = os.path.join(d, "sharp.mp4")
        self._install(duration=8.0, has_audio=True, dims=(1280, 720))
        res = screencut.make_sharpen_video(src, out)
        self.assertTrue(res.get("ok"), res)
        vf = self._vf()
        self.assertIn("unsharp", vf, "必须用 unsharp 做锐化，不然根本没增清")
        r = res["report"]
        self.assertEqual((r["width"], r["height"]), (1280, 720), "锐化不改成片尺寸")
        self.assertEqual(r["duration_s"], 8.0, "报告源时长")

    def test_keeps_audio_when_present(self):
        d, src = self._mktmp()
        self._install(has_audio=True)  # 有声源：锐化只动画面，声音必须原样保留
        res = screencut.make_sharpen_video(src, os.path.join(d, "o.mp4"))
        cmd = self.captured["cmd"]
        self.assertIn("-c:a", cmd, "有声源必须保留并编码音轨（锐化只改画面、不该把声音丢了）")
        self.assertNotIn("-an", cmd, "有声源不该去声")
        self.assertTrue(res["report"]["had_audio"], "报告如实标注成片有声")

    def test_silent_source_stays_silent(self):
        d, src = self._mktmp()
        self._install(has_audio=False)  # 无声源：照旧无声，别硬塞空音轨
        res = screencut.make_sharpen_video(src, os.path.join(d, "o.mp4"))
        cmd = self.captured["cmd"]
        self.assertIn("-an", cmd, "无声源就 -an，别硬塞空音轨")
        self.assertFalse(res["report"]["had_audio"], "报告如实标注成片无声")

    def test_no_length_cap(self):
        # 锐化是逐帧滤镜、不缓存整段，故对任意时长开放：哪怕很长也照样锐化、绝不像来回循环那样拒
        d, src = self._mktmp()
        self._install(duration=36000.0, dims=(1280, 720))  # 10 小时
        res = screencut.make_sharpen_video(src, os.path.join(d, "o.mp4"))
        self.assertTrue(res.get("ok"), "锐化没有时长上限，长视频也该正常出片")
        self.assertIsNotNone(self.captured["cmd"], "长视频也真去跑 ffmpeg，不该被任何时长闸拦下")

    def test_no_source_is_honest(self):
        res = screencut.make_sharpen_video("D:/nope/none.webm", "D:/tmp/o.mp4")
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_source")

    def test_no_ffmpeg_is_honest(self):
        d, src = self._mktmp()
        self._install(usable=False)
        res = screencut.make_sharpen_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_ffmpeg")

    def test_probe_failed_is_honest(self):
        d, src = self._mktmp()
        self._install(dims=(0, 0))
        res = screencut.make_sharpen_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "probe_failed")

    def test_render_failure_is_honest(self):
        d, src = self._mktmp()
        self._install(rc=1)
        res = screencut.make_sharpen_video(src, os.path.join(d, "o.mp4"))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "render_failed")
        self.assertIsNone(res.get("outPath"), "失败绝不给 outPath 假成品")


class TestSubtitlesFilter(unittest.TestCase):
    """纯函数：把「字幕烧进视频」的 ffmpeg 滤镜串（subtitles=…:force_style=…）拼对——这是烧字幕会不会做歪的命门：
    没有 subtitles 滤镜就根本没烧；Alignment 不是 2（底部居中）字幕就飘到别处；字号/下边距不随画面高走就要么小得看不清、
    要么盖住内容。字幕文件名走裸名（配合 ffmpeg 的 cwd＝字幕所在目录），绕开 Windows 盘符冒号在滤镜串里的转义地狱。"""

    def test_contains_subtitles_and_force_style(self):
        vf = screencut.build_subtitles_filter("sub.srt", font_size=28, margin_v=40)
        self.assertIn("subtitles=sub.srt", vf, "必须真挂 subtitles 滤镜，否则根本没烧字幕")
        self.assertIn("force_style=", vf, "要带 force_style 才能定字体/字号/位置")
        self.assertIn("Alignment=2", vf, "底部居中（Alignment=2）才是字幕该在的地方")
        self.assertIn(f"FontSize={round(28 * screencut._ASS_FONT_SIZE_RATIO)}", vf, "字号要随画面高传进去并乘 libass 校准比（思源黑体度量太大·不校准字比预览小 1/3）")
        self.assertIn("MarginV=40", vf, "下边距要留安全区，别贴边或盖内容")

    def test_bare_srt_name_no_drive_colon(self):
        # 传裸文件名（靠 cwd 定位），滤镜串里不该出现盘符冒号那种需要转义的绝对路径
        vf = screencut.build_subtitles_filter("sub.srt", font_size=24, margin_v=30)
        self.assertNotIn(":\\", vf)
        self.assertNotIn(":/", vf)

    def test_font_is_licence_free_never_yahei(self):
        # 对外成品防侵权红线（用户 2026-07-14）：烧进画面的字幕字体绝不点名**需版权授权的微软雅黑**，
        # 必须用开源可商用字体（思源黑体 / Noto Sans SC，SIL OFL 1.1）。烧字幕会把字形烤进发出去的视频像素里，
        # 用微软雅黑＝侵权；这条门禁把「绝不再点名雅黑、必须用合规字体」钉死，防哪天有人手滑改回去。
        vf = screencut.build_subtitles_filter("sub.srt", font_size=28, margin_v=40)
        self.assertIn("FontName=Noto Sans SC", vf, "字幕字体必须是开源可商用的思源黑体 / Noto Sans SC")
        self.assertNotIn("Microsoft YaHei", vf, "绝不点名需授权的微软雅黑（对外成品会侵权）")
        self.assertNotIn("微软雅黑", vf)
        self.assertNotIn("YaHei", vf)
        self.assertEqual(screencut._ASS_FONT, "Noto Sans SC", "字幕字体族名常量也必须是合规字体")

    def test_fontsdir_wires_bundled_font_dir_relative(self):
        # 内置合规字体走**相对** fontsdir（配合 cwd＝字幕/字体同目录），让 libass 认这份随包字体、
        # 不依赖系统装没装；且相对目录不引入盘符冒号，绕开 Windows 转义地狱。
        vf = screencut.build_subtitles_filter("sub.srt", font_size=28, margin_v=40, fonts_dir=".")
        self.assertIn("fontsdir=.", vf, "给了内置字体目录就要挂进滤镜串，libass 才认这份随包字体")
        self.assertNotIn(":\\", vf)
        self.assertNotIn(":/", vf)
        # 不给 fonts_dir 时绝不凭空冒出 fontsdir（退回系统 fontconfig 按族名解析）
        vf2 = screencut.build_subtitles_filter("sub.srt", font_size=28, margin_v=40)
        self.assertNotIn("fontsdir=", vf2)

    def test_default_style_unchanged_backward_compatible(self):
        # 字幕样式 v1（颜色/位置）向后兼容红线：不给 color/position 时，force_style 必须与老版逐字节一致——
        # 白字（PrimaryColour=&H00FFFFFF）、黑描边（OutlineColour=&H00000000）、底部居中（Alignment=2）。
        # 老工程/未选样式的导出走的就是这条默认路，绝不能因为加了样式功能就把默认观感改了。
        vf = screencut.build_subtitles_filter("sub.srt", font_size=28, margin_v=40)
        self.assertIn("PrimaryColour=&H00FFFFFF", vf, "默认必须仍是白字")
        self.assertIn("OutlineColour=&H00000000", vf, "默认必须仍是黑描边")
        self.assertIn("Alignment=2", vf, "默认必须仍是底部居中")

    def test_style_color_white_yellow_black_with_readable_outline(self):
        # 颜色：白（默认）/黄/黑三档，且描边自动取对比色让字在任意画面上都读得清——
        #   白字→黑描边、黄字→黑描边、黑字→白描边（黑字配黑描边会糊成一团、看不清，那是假功能）。
        white = screencut.build_subtitles_filter("s.srt", font_size=28, margin_v=40, color="white")
        self.assertIn("PrimaryColour=&H00FFFFFF", white)
        self.assertIn("OutlineColour=&H00000000", white, "白字配黑描边")
        yellow = screencut.build_subtitles_filter("s.srt", font_size=28, margin_v=40, color="yellow")
        self.assertIn("PrimaryColour=&H0000FFFF", yellow, "黄字＝libass &H0000FFFF（BGR：蓝0 绿FF 红FF）")
        self.assertIn("OutlineColour=&H00000000", yellow, "黄字配黑描边")
        black = screencut.build_subtitles_filter("s.srt", font_size=28, margin_v=40, color="black")
        self.assertIn("PrimaryColour=&H00000000", black, "黑字")
        self.assertIn("OutlineColour=&H00FFFFFF", black, "黑字必须配白描边才读得清（绝不黑配黑糊成一团）")
        # 认不得的颜色名 → 安全退回默认白字黑描边（绝不因为传了脏值就崩或出怪色）
        bad = screencut.build_subtitles_filter("s.srt", font_size=28, margin_v=40, color="不存在的颜色")
        self.assertIn("PrimaryColour=&H00FFFFFF", bad)
        self.assertIn("OutlineColour=&H00000000", bad)

    def test_style_position_bottom_top(self):
        # 位置：底部（默认 Alignment=2）/顶部（Alignment=6）。顶部用于画面底部有重要内容（如任务栏/字幕条）时把字幕挪开。
        # 命门：此 ffmpeg/libass 的 force_style 用**旧版 SSA 对齐编号**（2＝底部居中、6＝顶部居中），
        #   经真 ffmpeg 实测——Alignment=8 会把字幕落到**屏幕正中**而非顶部（详见 test_style_color_position_reach…）。
        bottom = screencut.build_subtitles_filter("s.srt", font_size=28, margin_v=40, position="bottom")
        self.assertIn("Alignment=2", bottom, "底部居中＝Alignment=2")
        top = screencut.build_subtitles_filter("s.srt", font_size=28, margin_v=40, position="top")
        self.assertIn("Alignment=6", top, "顶部居中＝Alignment=6（旧版 SSA 编号·真 ffmpeg 实测 8 会落到屏幕中央）")
        self.assertNotIn("Alignment=2", top, "选了顶部就不该还留底部对齐")
        # 认不得的位置名 → 安全退回默认底部
        bad = screencut.build_subtitles_filter("s.srt", font_size=28, margin_v=40, position="斜着")
        self.assertIn("Alignment=2", bad)


class TestBurnSubtitlesCli(unittest.TestCase):
    """CLI 薄层：打桩 screencut.burn_subtitles（不碰真 ffmpeg），只钉 stdin→stdout 契约。
    「把字幕烧进视频」＝拿一段视频 + 一份字幕（SRT），用 ffmpeg 的 subtitles 滤镜把字幕硬烧进画面出成片。
    真 ffmpeg 那趟（含中文字体渲染）靠 7e 真跑采样证明；缺视频/缺字幕/ffmpeg 缺失/读不出/编码失败都要如实告知、绝不产假成品。"""

    def _patch(self, fn):
        old = screencut.burn_subtitles
        screencut.burn_subtitles = fn
        self.addCleanup(lambda: setattr(screencut, "burn_subtitles", old))

    def test_missing_src_is_friendly_error(self):
        events = _run(cli.cmd_studio_burn, {"outPath": "out.mp4", "srtPath": "sub.srt"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_missing_out_is_friendly_error(self):
        events = _run(cli.cmd_studio_burn, {"srcPath": "in.webm", "srtPath": "sub.srt"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("outPath", events[0]["error"])

    def test_missing_srt_is_friendly_error(self):
        events = _run(cli.cmd_studio_burn, {"srcPath": "in.webm", "outPath": "out.mp4"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srtPath", events[0]["error"])

    def test_engine_failure_becomes_error(self):
        self._patch(lambda src, out, srt, **kw: {"ok": False, "reason": "no_ffmpeg",
                                                 "message": "本机没有可用的 ffmpeg，无法把字幕烧进视频"})
        events = _run(cli.cmd_studio_burn, {"srcPath": "in.webm", "outPath": "out.mp4", "srtPath": "sub.srt"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("ffmpeg", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events), "失败绝不冒出 result（绝不假装烧过）")

    def test_no_subtitle_is_honest_error(self):
        self._patch(lambda src, out, srt, **kw: {"ok": False, "reason": "no_subtitle",
                                                 "message": "没有可烧录的字幕内容"})
        events = _run(cli.cmd_studio_burn, {"srcPath": "in.webm", "outPath": "out.mp4", "srtPath": "empty.srt"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "no_subtitle")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_success_returns_outpath_and_report(self):
        self._patch(lambda src, out, srt, **kw: {"ok": True, "outPath": out,
                                                 "report": {"duration_s": 8.0, "width": 1280, "height": 720,
                                                            "had_audio": True, "cues": 3}})
        events = _run(cli.cmd_studio_burn, {"srcPath": "in.webm", "outPath": "D:/tmp/burn.mp4", "srtPath": "sub.srt"})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["outPath"], "D:/tmp/burn.mp4")
        self.assertEqual(data["report"]["cues"], 3, "如实报烧进了几句字幕")
        self.assertTrue(data["report"]["had_audio"], "有声源烧字幕后声音必须原样保留")

    def test_status_forwarded_to_frontend(self):
        def fake(src, out, srt, on_status=None, **kw):
            if on_status:
                on_status("读取视频信息…")
                on_status("把字幕烧进画面…")
            return {"ok": True, "outPath": out, "report": {}}

        self._patch(fake)
        events = _run(cli.cmd_studio_burn, {"srcPath": "in.webm", "outPath": "out.mp4", "srtPath": "sub.srt"})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("把字幕烧进画面…", statuses, "进度实时透给前端，别让用户干瞪一句写死的")

    def test_bad_json_is_friendly_error(self):
        events = _run(cli.cmd_studio_burn, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-burn"]).func, cli.cmd_studio_burn)


class TestBurnSubtitlesRender(unittest.TestCase):
    """脱真 ffmpeg 钉 burn_subtitles 的**滤镜构造**与诚实分支：把 probe/_probe_dims/ffmpeg 外壳打桩，
    只捕获真正拼出来的 ffmpeg 命令行，验证是「-vf subtitles=…:force_style=… + 有声保声/无声去声 + 尺寸不变」——
    这是烧字幕会不会做歪的命门（不带 subtitles 就没烧、把音轨丢了就哑了、把字幕当空的照样出片就是假成品）。
    注意：脱真 ffmpeg 只钉命令行结构，真正「中文字幕确实烧进画面且清晰可读、尺寸/声音没变」由 7e 真跑 ffmpeg 采样证明。"""

    def _install(self, *, usable=True, duration=8.0, has_audio=True, dims=(1280, 720), rc=0):
        self.captured = {}
        old = {
            "bin": screencut._ffmpeg_bin, "usable": screencut.ffmpeg_usable,
            "probe": screencut.probe, "dims": screencut._probe_dims,
            "run": screencut.procutil.run,
        }
        screencut._ffmpeg_bin = lambda: "ffmpeg"
        screencut.ffmpeg_usable = lambda ff: usable
        screencut.probe = lambda ff, path: (duration, has_audio)
        screencut._probe_dims = lambda ff, path: dims

        def fake_run(cmd, **kw):
            self.captured["cmd"] = list(cmd)
            self.captured["cwd"] = kw.get("cwd")
            out = cmd[-1]
            if rc == 0:
                try:
                    with open(out, "wb") as f:
                        f.write(b"\x00\x01\x02\x03")
                except Exception:  # noqa: BLE001
                    pass
            return _FakeProc(rc)

        screencut.procutil.run = fake_run
        self.captured["cmd"] = None
        self.addCleanup(lambda: (
            setattr(screencut, "_ffmpeg_bin", old["bin"]),
            setattr(screencut, "ffmpeg_usable", old["usable"]),
            setattr(screencut, "probe", old["probe"]),
            setattr(screencut, "_probe_dims", old["dims"]),
            setattr(screencut.procutil, "run", old["run"]),
        ))

    def _mktmp(self, srt_body="1\n00:00:00,000 --> 00:00:02,000\n你好世界\n\n2\n00:00:02,000 --> 00:00:04,000\n第二句\n"):
        import shutil
        import tempfile
        d = tempfile.mkdtemp(prefix="owl-burntest-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        src = os.path.join(d, "in.webm")
        open(src, "wb").close()
        srt = os.path.join(d, "sub.srt")
        with open(srt, "w", encoding="utf-8") as f:
            f.write(srt_body)
        return d, src, srt

    def _vf(self):
        cmd = self.captured["cmd"]
        i = cmd.index("-vf")
        return cmd[i + 1]

    def test_subtitles_filter_applied(self):
        d, src, srt = self._mktmp()
        out = os.path.join(d, "burn.mp4")
        self._install(duration=8.0, has_audio=True, dims=(1280, 720))
        res = screencut.burn_subtitles(src, out, srt)
        self.assertTrue(res.get("ok"), res)
        self.assertIn("subtitles=", self._vf(), "必须真挂 subtitles 滤镜才是把字幕烧进画面")
        self.assertIn("force_style=", self._vf())
        # 字幕文件走裸名 + cwd＝字幕所在目录，绕开盘符冒号转义
        self.assertEqual(self.captured["cwd"], d, "ffmpeg 的 cwd 要设成字幕所在目录，滤镜里才能用裸文件名")
        self.assertIn("sub.srt", self._vf())

    def test_keeps_audio_when_source_has_audio(self):
        d, src, srt = self._mktmp()
        self._install(has_audio=True)
        screencut.burn_subtitles(src, os.path.join(d, "o.mp4"), srt)
        cmd = self.captured["cmd"]
        self.assertIn("aac", cmd, "有声源烧字幕后必须保留声音（-c:a aac）")
        self.assertNotIn("-an", cmd)

    def test_drops_audio_track_when_silent(self):
        d, src, srt = self._mktmp()
        self._install(has_audio=False)
        screencut.burn_subtitles(src, os.path.join(d, "o.mp4"), srt)
        cmd = self.captured["cmd"]
        self.assertIn("-an", cmd, "无声源就明确 -an，不硬编一条空音轨")

    def test_report_counts_cues(self):
        d, src, srt = self._mktmp()  # 两句字幕
        self._install(dims=(1280, 720))
        res = screencut.burn_subtitles(src, os.path.join(d, "o.mp4"), srt)
        self.assertEqual(res["report"]["cues"], 2, "如实数出 SRT 里有几句字幕")
        self.assertEqual(res["report"]["width"], 1280)
        self.assertEqual(res["report"]["height"], 720)

    def test_no_source_is_honest(self):
        _d, _src, srt = self._mktmp()
        res = screencut.burn_subtitles("D:/nope/none.webm", "D:/tmp/o.mp4", srt)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_source")

    def test_no_subtitle_file_is_honest(self):
        d, src, _srt = self._mktmp()
        self._install()
        res = screencut.burn_subtitles(src, os.path.join(d, "o.mp4"), "D:/nope/none.srt")
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_subtitle")
        self.assertIsNone(self.captured["cmd"], "没有字幕就绝不去 spawn ffmpeg，绝不产没字幕的假成片")

    def test_empty_subtitle_is_honest(self):
        d, src, srt = self._mktmp(srt_body="   \n\n")  # 没有一条带时间的字幕
        self._install()
        res = screencut.burn_subtitles(src, os.path.join(d, "o.mp4"), srt)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_subtitle")
        self.assertIsNone(self.captured["cmd"], "字幕是空的就不烧，绝不假装烧过")

    def test_no_ffmpeg_is_honest(self):
        d, src, srt = self._mktmp()
        self._install(usable=False)
        res = screencut.burn_subtitles(src, os.path.join(d, "o.mp4"), srt)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_ffmpeg")

    def test_probe_failed_is_honest(self):
        d, src, srt = self._mktmp()
        self._install(dims=(0, 0))
        res = screencut.burn_subtitles(src, os.path.join(d, "o.mp4"), srt)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "probe_failed")

    def test_render_failure_is_honest(self):
        d, src, srt = self._mktmp()
        self._install(rc=1)
        res = screencut.burn_subtitles(src, os.path.join(d, "o.mp4"), srt)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "render_failed")
        self.assertIsNone(res.get("outPath"), "失败绝不给 outPath 假成品")

    def test_style_color_position_reach_ffmpeg_force_style(self):
        # 字幕颜色/位置一路真传到 ffmpeg 的 force_style（burn_subtitles→render_burn_subtitles→build_subtitles_filter 整条真路）
        d, src, srt = self._mktmp()
        out = os.path.join(d, "burn.mp4")
        self._install(dims=(1280, 720))
        res = screencut.burn_subtitles(src, out, srt, color="yellow", position="top")
        self.assertTrue(res.get("ok"), res)
        vf = self._vf()
        self.assertIn("PrimaryColour=&H0000FFFF", vf, "黄字必须真进 force_style（一路传到 ffmpeg，绝不半路丢）")
        self.assertIn("Alignment=6", vf, "顶部位置必须真进 force_style（旧版 SSA 编号 6＝顶部居中）")

    def test_default_style_is_white_bottom_zero_regression(self):
        d, src, srt = self._mktmp()
        out = os.path.join(d, "burn.mp4")
        self._install(dims=(1280, 720))
        res = screencut.burn_subtitles(src, out, srt)  # 不给样式
        self.assertTrue(res.get("ok"), res)
        vf = self._vf()
        self.assertIn("PrimaryColour=&H00FFFFFF", vf, "没给样式＝白字（零回归·和历史成片逐帧一致）")
        self.assertIn("Alignment=2", vf, "没给位置＝底部居中（零回归）")


class TestExportSegmentsSubtitles(unittest.TestCase):
    """按时间线导出成片时把「可编辑字幕轨」硬烧进成片：export_segments(cues=…)。
    cues＝[{start,end,text}]（秒·**成片压缩后时间**，由前端 exportSubtitleCues 重映射好）——引擎转毫秒 → studio 排版 → **原生 ASS** →
    复用 render_burn_ass（同一条 libass 硬字幕管道·同一逻辑只留一处）烧到拼好的成片上。
    走原生 ASS（非 SRT）是因为字幕可在预览里**拖动位置 / 拖四角缩放**——这些自由 \\pos/\\fscx 只有原生 ASS 才摆得准（真 ffmpeg 实测 SRT+subtitles 那条 \\pos 不生效）。
    脱真 ffmpeg：把 render_keep_segments（拼接）与 render_burn_ass（烧字幕）打桩、捕获引擎真产的 ASS，只钉编排/换算/诚实分支；
    「中文字幕确实烧进画面且对得上」由 7e 真跑 ffmpeg 采样证明。
    改前必红：export_segments 尚不认 cues 参数、拼好就返回、根本不烧字幕时本类必红。"""

    def _install(self, *, burn_ok=True):
        import shutil
        import tempfile
        self.captured = {"burn_called": False, "ass": None}
        d = tempfile.mkdtemp(prefix="owl-exportsub-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        self.d = d
        self.src = os.path.join(d, "in.webm")
        open(self.src, "wb").close()

        old = {
            "bin": screencut._ffmpeg_bin, "usable": screencut.ffmpeg_usable,
            "probe": screencut.probe, "dims": screencut._probe_dims,
            "keep": screencut.render_keep_segments, "burn": screencut.render_burn_ass,
        }
        screencut._ffmpeg_bin = lambda: "ffmpeg"
        screencut.ffmpeg_usable = lambda ff: True
        screencut.probe = lambda ff, path: (20.0, True)
        screencut._probe_dims = lambda ff, path: (1280, 720)  # 成片画幅（横版·据此定字号/切分·此处短句放得下不切）

        def fake_keep(ff, src, keeps, out, has_audio, canvas=None, crop=None):
            with open(out, "wb") as f:
                f.write(b"\x00\x01\x02\x03")  # 假成片（拼接产物）
            return True

        def fake_burn_ass(ff, src, ass_path, out, has_audio, *, vf_prefix=None):
            self.captured["burn_called"] = True
            with open(ass_path, "r", encoding="utf-8") as f:
                self.captured["ass"] = f.read()  # 捕获引擎真产的原生 ASS（含默认 Style 与逐句覆盖标签）
            if not burn_ok:
                return False
            with open(out, "wb") as f:
                f.write(b"\x09\x09\x09")  # 带字幕的成片（os.replace 到成片上）
            return True

        screencut.render_keep_segments = fake_keep
        screencut.render_burn_ass = fake_burn_ass
        self.addCleanup(lambda: (
            setattr(screencut, "_ffmpeg_bin", old["bin"]),
            setattr(screencut, "ffmpeg_usable", old["usable"]),
            setattr(screencut, "probe", old["probe"]),
            setattr(screencut, "_probe_dims", old["dims"]),
            setattr(screencut, "render_keep_segments", old["keep"]),
            setattr(screencut, "render_burn_ass", old["burn"]),
        ))

    def test_cues_burned_and_counted(self):
        self._install()
        out = os.path.join(self.d, "export.mp4")
        cues = [{"start": 1.0, "end": 3.0, "text": "第一句"}, {"start": 4.0, "end": 6.0, "text": "第二句"}]
        res = screencut.export_segments(self.src, out, [[0, 10]], cues=cues)
        self.assertTrue(res.get("ok"), res)
        self.assertTrue(self.captured["burn_called"], "有字幕 cue 必须真把字幕烧进成片（走原生 ASS）")
        ass = self.captured["ass"] or ""
        self.assertIn("第一句", ass)
        self.assertIn("第二句", ass)
        # 秒→毫秒→ASS 厘秒时间戳：1.0s 应是 0:00:01.00
        self.assertIn("0:00:01.00", ass, "cues 的秒必须换算成 ASS 厘秒时间戳（1.0s→0:00:01.00）")
        self.assertEqual(res["report"].get("subtitle_cues"), 2, "report 必须如实数出烧进了几句字幕")

    def test_no_cues_is_backward_compatible(self):
        self._install()
        out = os.path.join(self.d, "export.mp4")
        res = screencut.export_segments(self.src, out, [[0, 10]])
        self.assertTrue(res.get("ok"), res)
        self.assertFalse(self.captured["burn_called"], "没给 cues 就绝不烧字幕（零回归）")
        self.assertNotIn("subtitle_cues", res.get("report", {}), "没字幕就不摆 subtitle_cues 字段")

    def test_burn_failure_is_honest_not_silent(self):
        self._install(burn_ok=False)
        out = os.path.join(self.d, "export.mp4")
        cues = [{"start": 1.0, "end": 3.0, "text": "会烧失败"}]
        res = screencut.export_segments(self.src, out, [[0, 10]], cues=cues)
        self.assertFalse(res.get("ok"), "用户要字幕却烧不进，绝不悄悄返回一个没字幕的成片假装成功")
        self.assertEqual(res.get("reason"), "subtitle_burn_failed")

    def test_bad_cues_ignored_not_crash(self):
        self._install()
        out = os.path.join(self.d, "export.mp4")
        # 空文字 / 倒挂 / NaN 全是坏 cue，规整后为空 → 不烧、正常出片（不崩）
        cues = [{"start": 1.0, "end": 3.0, "text": "   "}, {"start": 5.0, "end": 5.0, "text": "零长"},
                {"start": float("nan"), "end": 2.0, "text": "坏数"}]
        res = screencut.export_segments(self.src, out, [[0, 10]], cues=cues)
        self.assertTrue(res.get("ok"), res)
        self.assertFalse(self.captured["burn_called"], "全是坏 cue 时不该调烧字幕")

    def test_cue_style_threaded_to_burn(self):
        # 整片默认字幕颜色/位置一路从 export_segments 传到烧录、落进原生 ASS 的 Default Style（绝不半路丢）
        self._install()
        out = os.path.join(self.d, "export.mp4")
        cues = [{"start": 1.0, "end": 3.0, "text": "带样式"}]
        res = screencut.export_segments(self.src, out, [[0, 10]], cues=cues,
                                        cue_style={"color": "yellow", "position": "top"})
        self.assertTrue(res.get("ok"), res)
        self.assertTrue(self.captured["burn_called"])
        style_line = next(l for l in (self.captured["ass"] or "").splitlines() if l.startswith("Style: Default,"))
        fields = style_line.split(",")
        self.assertEqual(fields[3], "&H0000FFFF", "整片默认色＝黄 → Default Style 主色是黄")
        self.assertEqual(fields[17], "8", "整片默认位置＝顶 → Default Style 对齐＝小键盘 8（顶部居中）")

    def test_no_cue_style_defaults_white_bottom(self):
        # 没给样式＝白字底部（零回归）——历史导出无样式概念，默认必须逐帧等价老行为（原生 ASS 的 Default Style 白字 + 小键盘 2）
        self._install()
        out = os.path.join(self.d, "export.mp4")
        cues = [{"start": 1.0, "end": 3.0, "text": "默认"}]
        res = screencut.export_segments(self.src, out, [[0, 10]], cues=cues)
        self.assertTrue(res.get("ok"), res)
        style_line = next(l for l in (self.captured["ass"] or "").splitlines() if l.startswith("Style: Default,"))
        fields = style_line.split(",")
        self.assertEqual(fields[3], "&H00FFFFFF", "没给 cueStyle 就默认白字")
        self.assertEqual(fields[17], "2", "没给 cueStyle 就默认底部居中（小键盘 2）")


class TestPerCueSubtitleLook(unittest.TestCase):
    """逐句字幕外观（颜色/位置/字号·主流剪辑式）——每一句字幕都能单独调，而不是整条统一（用户需求）：
    做法＝在这一句 SRT 正文最前贴一段 libass **内联覆盖标签** {\\anN\\1c…\\3c…\\fscx…\\fscy…}，
    复用现成那条 SRT 硬字幕管道（同一逻辑只留一处·不改写 ASS·不依赖探测分辨率）。
    命门：①全默认（白/底/常规）的句子绝不带标签——那句文本一字不动，与历史成片逐帧一致（零回归）；
      ②内联 \\an 走**小键盘编号**（底＝2、顶＝8），与 force_style 那套旧版 SSA 编号（顶＝6）体系不同，绝不混用；
      ③描边自动取对比色（白/黄字配黑边、黑字配白边），黑配黑会糊成一团＝假功能；
      ④脏值/手改工程照单兜住安全退默认，绝不抛、绝不出怪色。
    改前必红：subtitle_look_tags / normalize_export_cues 认 style→look / cues_to_srt 贴内联标签 任一没做，本类即红。"""

    def test_default_look_no_tags_zero_regression(self):
        # 全默认外观＝空标签串（该句原文一字不动·零回归）——这是「加了逐句功能却不动老片」的命门
        self.assertEqual(studio.subtitle_look_tags({"color": "white", "pos": "bottom", "size": "normal"}), "")
        self.assertEqual(studio.subtitle_look_tags(None), "")
        self.assertTrue(studio.is_default_look({"color": "white", "pos": "bottom", "size": "normal"}))
        self.assertTrue(studio.is_default_look({}), "缺字段＝退默认＝仍算默认外观")

    def test_yellow_top_large_inline_tags(self):
        # 黄字 / 顶部 / 大字 → {\an8}{\1c&H00FFFF\3c&H000000\fscx140\fscy140}
        #   \an8＝顶部（小键盘编号，不是 force_style 的 6）；\1c＝字色（内联 6 位 &Hbbggrr）；\3c＝描边色；\fscx/\fscy＝相对百分比字号
        #   ⚠️\an8 必须独立成首块（详见 test_an_alignment_must_be_isolated_own_block）
        tags = studio.subtitle_look_tags({"color": "yellow", "pos": "top", "size": "large"})
        self.assertEqual(tags, r"{\an8}{\1c&H00FFFF\3c&H000000\fscx140\fscy140}")

    def test_black_gets_white_outline_readable(self):
        # 黑字必须配白描边才读得清（黑配黑＝糊成一团＝假功能）；小字＝80%
        tags = studio.subtitle_look_tags({"color": "black", "pos": "bottom", "size": "small"})
        self.assertEqual(tags, r"{\an2}{\1c&H000000\3c&HFFFFFF\fscx80\fscy80}")

    def test_an_alignment_must_be_isolated_own_block(self):
        # 命门（真 ffmpeg 逐帧实测得来的血泪根因）：内联 \an 必须**单独成一个 {} 块、放最前**，
        #   绝不能与 \1c/\3c/\fscx/\fscy 挤在同一个 {} 块里——本仓内置 libass 一旦见 \an 后面同块还跟别的标签，
        #   就把 \an 整个丢弃、顶部字幕悄悄掉回底部（＝用户报的"顶部字幕在竖版看不到"）。
        # 这条锁死"\an 独立首块"这个不变量，防任何人把两块又合回一块导致顶部字幕回归失效。
        for look in (
            {"color": "yellow", "pos": "top", "size": "large"},
            {"color": "white", "pos": "top", "size": "normal"},
            {"color": "black", "pos": "top", "size": "small"},
            {"color": "yellow", "pos": "bottom", "size": "large"},
        ):
            tags = studio.subtitle_look_tags(look)
            an = 8 if look["pos"] == "top" else 2
            self.assertIn(r"{\an%d}{" % an, tags,
                          "内联 \\an 必须独立成首块 {\\anN}{…}（与其余外观标签分块），否则内置 libass 丢弃 \\an、顶部字幕掉回底部：%r" % tags)
            self.assertNotIn(r"{\an%d\1c" % an, tags,
                             "\\an 绝不能与颜色/字号标签挤在同一 {} 块里（那样内置 libass 会丢弃 \\an）：%r" % tags)

    def test_inline_color_is_six_digit_no_alpha(self):
        # 内联 \1c/\3c 用 6 位 &Hbbggrr（不含 alpha）——从色表的 8 位 &HAABBGGRR 剥掉 AA 段；
        # 若误带 8 位 alpha，libass 会把这句字幕整片透明＝看不见（假功能）
        tags = studio.subtitle_look_tags({"color": "white", "pos": "top", "size": "normal"})
        self.assertIn(r"\1c&HFFFFFF", tags, "白字内联色＝6 位 &HFFFFFF")
        self.assertIn(r"\3c&H000000", tags, "白字黑描边内联色＝6 位 &H000000")
        self.assertNotIn("&H00FFFFFF", tags, "内联色绝不带 8 位 alpha（&HAABBGGRR 会让字透明消失）")

    def test_dirty_look_safe_defaults_never_raise(self):
        # 脏值 / 手改工程 / 认不得的轴 → 逐轴安全退默认（白/底/常规），绝不抛、绝不出怪色
        nl = studio.normalize_subtitle_look({"color": "紫色", "pos": "斜着", "size": "巨大"})
        self.assertEqual(nl, {"color": "white", "pos": "bottom", "size": "normal"})
        self.assertEqual(studio.normalize_subtitle_look("不是字典"), {"color": "white", "pos": "bottom", "size": "normal"})
        self.assertEqual(studio.normalize_subtitle_look(None), {"color": "white", "pos": "bottom", "size": "normal"})
        # 半脏（只有颜色合法）→ 合法轴保留、脏轴退默认
        self.assertEqual(studio.normalize_subtitle_look({"color": "yellow", "pos": "歪", "size": "大"}),
                         {"color": "yellow", "pos": "bottom", "size": "normal"})

    def test_shared_color_table_single_source(self):
        # DRY：烧字幕整片默认（screencut force_style）与逐句内联标签（studio cues_to_srt）**共用同一份色表**，
        # 绝不各存一份（改一处漏一处就会颜色对不上）——screencut 直接别名引用 studio 的权威色表
        self.assertIs(screencut._SUBTITLE_COLORS, studio.SUBTITLE_COLORS,
                      "颜色表必须单一可信来源：screencut._SUBTITLE_COLORS 是 studio.SUBTITLE_COLORS 的别名")

    def test_normalize_export_cues_attaches_look_only_when_non_default(self):
        # 前端每句 cue 带 style（颜色/位置/字号）→ 非默认才挂 look（交给 cues_to_srt 编成内联标签）；
        # 默认（白/底/常规）或压根没 style ＝不挂 look 键（该句文本一字不动·零回归）
        cues = [
            {"start": 1.0, "end": 2.0, "text": "默认句", "style": {"color": "white", "pos": "bottom", "size": "normal"}},
            {"start": 2.0, "end": 3.0, "text": "无样式句"},
            {"start": 3.0, "end": 4.0, "text": "花样句", "style": {"color": "yellow", "pos": "top", "size": "large"}},
        ]
        out = screencut.normalize_export_cues(cues)
        self.assertEqual(len(out), 3)
        self.assertNotIn("look", out[0], "默认外观的 cue 绝不挂 look（零回归）")
        self.assertNotIn("look", out[1], "没 style 的 cue 绝不挂 look")
        self.assertEqual(out[2].get("look"), {"color": "yellow", "pos": "top", "size": "large"},
                         "非默认外观的 cue 必须挂上归一后的 look")

    def test_cues_to_srt_prepends_inline_tag_only_for_styled_cue(self):
        # 端到端到 SRT：带 look 的句子正文最前贴内联标签；不带 look 的句子原文一字不动
        laid = studio.layout_subtitles([
            {"start": 1000, "end": 2000, "text": "普通", "look": None},
            {"start": 2000, "end": 3000, "text": "花样", "look": {"color": "yellow", "pos": "top", "size": "large"}},
        ])
        srt = studio.cues_to_srt(laid)
        self.assertIn(r"{\an8}{\1c&H00FFFF\3c&H000000\fscx140\fscy140}花样", srt,
                      "带外观的句子必须在正文最前贴内联标签（\\an 独立首块）")
        # 普通句原文一字不动（前面绝不冒出内联标签花括号）
        self.assertNotIn(r"{\an", srt.split("花样")[0].rsplit("普通", 1)[0] + "普通",
                         "没外观的句子绝不带内联标签")
        self.assertRegex(srt, r"(?m)^普通$", "普通句必须原样成行、正文最前没有任何 {\\an…} 标签")

    def test_export_segments_burns_per_cue_inline_tags(self):
        # 走完整导出：一句带外观、一句默认——烧进的原生 ASS 里只有带外观那句有覆盖标签，默认句原文一字不动（零回归）
        import shutil
        import tempfile
        captured = {"ass": None}
        d = tempfile.mkdtemp(prefix="owl-percue-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        src = os.path.join(d, "in.webm")
        open(src, "wb").close()
        old = {"bin": screencut._ffmpeg_bin, "usable": screencut.ffmpeg_usable,
               "probe": screencut.probe, "dims": screencut._probe_dims,
               "keep": screencut.render_keep_segments, "burn": screencut.render_burn_ass}
        screencut._ffmpeg_bin = lambda: "ffmpeg"
        screencut.ffmpeg_usable = lambda ff: True
        screencut.probe = lambda ff, path: (20.0, True)
        screencut._probe_dims = lambda ff, path: (1280, 720)  # 成片画幅（烧字幕按此切一行放不下的字幕·此处短句都放得下·零影响）

        def fake_keep(ff, s, keeps, out, has_audio, canvas=None, crop=None):
            with open(out, "wb") as f:
                f.write(b"\x00")
            return True

        def fake_burn_ass(ff, s, ass_path, out, has_audio, *, vf_prefix=None):
            with open(ass_path, "r", encoding="utf-8") as f:
                captured["ass"] = f.read()
            with open(out, "wb") as f:
                f.write(b"\x09")
            return True

        screencut.render_keep_segments = fake_keep
        screencut.render_burn_ass = fake_burn_ass
        self.addCleanup(lambda: (
            setattr(screencut, "_ffmpeg_bin", old["bin"]),
            setattr(screencut, "ffmpeg_usable", old["usable"]),
            setattr(screencut, "probe", old["probe"]),
            setattr(screencut, "_probe_dims", old["dims"]),
            setattr(screencut, "render_keep_segments", old["keep"]),
            setattr(screencut, "render_burn_ass", old["burn"]),
        ))
        out = os.path.join(d, "export.mp4")
        cues = [
            {"start": 1.0, "end": 2.0, "text": "默认句"},
            {"start": 2.0, "end": 3.0, "text": "花样句", "style": {"color": "yellow", "pos": "top", "size": "large"}},
        ]
        res = screencut.export_segments(src, out, [[0, 10]], cues=cues)
        self.assertTrue(res.get("ok"), res)
        ass = captured["ass"] or ""
        self.assertIn(r"{\an8}{\fscx140\fscy140\1c&H00FFFF\3c&H000000}花样句", ass,
                      "带外观那句必须把覆盖标签烧进原生 ASS（\\an 独立首块·外观另起一块·字号在前）")
        # 默认句原文一字不动：那条 Dialogue 正文（第 9 个逗号之后）就是纯文本、没有任何覆盖标签（零回归）
        dflt = next(l for l in ass.splitlines() if l.startswith("Dialogue:") and "默认句" in l)
        self.assertEqual(dflt.split(",", 9)[-1], "默认句", "默认句必须原文一字不动、正文最前没有任何覆盖标签（零回归）")

    def test_export_splits_long_subtitle_into_one_line_cues_by_frame(self):
        # 用户 2026-07-18：导出时按**成片真实画幅**把一行放不下的字幕切成多条、每条只一行——竖版画幅切得更碎（一行放得少）。
        import shutil
        import tempfile
        captured = {"ass": None}
        d = tempfile.mkdtemp(prefix="owl-1line-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        src = os.path.join(d, "in.webm")
        open(src, "wb").close()
        old = {"bin": screencut._ffmpeg_bin, "usable": screencut.ffmpeg_usable,
               "probe": screencut.probe, "dims": screencut._probe_dims,
               "keep": screencut.render_keep_segments, "burn": screencut.render_burn_ass}
        screencut._ffmpeg_bin = lambda: "ffmpeg"
        screencut.ffmpeg_usable = lambda ff: True
        screencut.probe = lambda ff, path: (20.0, True)
        screencut._probe_dims = lambda ff, path: (720, 1280)  # 竖版成片：一行约 10 字

        def fake_keep(ff, s, keeps, out, has_audio, canvas=None, crop=None):
            with open(out, "wb") as f:
                f.write(b"\x00")
            return True

        def fake_burn_ass(ff, s, ass_path, out, has_audio, *, vf_prefix=None):
            with open(ass_path, "r", encoding="utf-8") as f:
                captured["ass"] = f.read()
            with open(out, "wb") as f:
                f.write(b"\x09")
            return True

        screencut.render_keep_segments = fake_keep
        screencut.render_burn_ass = fake_burn_ass
        self.addCleanup(lambda: (
            setattr(screencut, "_ffmpeg_bin", old["bin"]),
            setattr(screencut, "ffmpeg_usable", old["usable"]),
            setattr(screencut, "probe", old["probe"]),
            setattr(screencut, "_probe_dims", old["dims"]),
            setattr(screencut, "render_keep_segments", old["keep"]),
            setattr(screencut, "render_burn_ass", old["burn"]),
        ))
        out = os.path.join(d, "export.mp4")
        long = "这是一段很长的中文字幕需要切成好几段每段只显示一行才行"
        res = screencut.export_segments(src, out, [[0, 10]], cues=[{"start": 0.0, "end": 3.0, "text": long}])
        self.assertTrue(res.get("ok"), res)
        ass = captured["ass"] or ""
        # 解析原生 ASS 的 Dialogue 正文（第 9 个逗号之后）：每条 cue 只一行（正文绝不含 \\N 换行）、且不超过竖版一行字数；拼起来一字不丢。
        texts = [l.split(",", 9)[-1] for l in ass.splitlines() if l.startswith("Dialogue: 2,")]
        self.assertEqual(ass.count(",Default,Plate,"), len(texts) * 2)
        self.assertGreater(len(texts), 1, "竖版一行放不下·必须切成多条 cue")
        self.assertTrue(all("\\N" not in t for t in texts), "每条 cue 只能有一行（正文绝不含换行 \\N）")
        joined = "".join(texts)
        self.assertEqual(joined, long, "切分绝不丢字、绝不改字")
        self.assertTrue(all(len(t) <= 10 for t in texts), "每行不超过竖版一行字数")


class TestNormalizeOutputEffects(unittest.TestCase):
    """整片输出效果清单归一 normalize_output_effects：白名单（beautify/progress）、去重、按固定顺序（先衬底后进度条）。
    脏值/非清单/未知一律丢，绝不臆造效果。这层是「同一逻辑只留一处」的兜底——前端后端各清一遍，引擎再兜一道。"""

    def test_none_and_non_list_to_empty(self):
        for bad in (None, "beautify", 3, {"type": "beautify"}):
            self.assertEqual(screencut.normalize_output_effects(bad), [], f"非清单 {bad!r} 应归一成空")

    def test_whitelist_dedup_and_fixed_order(self):
        # 乱序 + 重复 + 未知：只留白名单、去重、恒「先 beautify 后 progress」
        got = screencut.normalize_output_effects(["progress", "beautify", "progress", "unknown"])
        self.assertEqual(got, ["beautify", "progress"], "白名单去重后必按固定顺序先衬底后进度条")

    def test_accepts_dict_shape_like_clip_effects(self):
        # 前端可能送 {type:…} 对象（与逐段效果同形），也要认得
        got = screencut.normalize_output_effects([{"type": "progress"}, {"type": "beautify"}])
        self.assertEqual(got, ["beautify", "progress"])

    def test_only_unknown_to_empty(self):
        self.assertEqual(screencut.normalize_output_effects(["fade", "sharpen", "xxx"]), [],
                         "全是非整片效果（逐段效果名/未知）时归一成空——绝不误当整片效果")


class TestExportSegmentsOutputEffects(unittest.TestCase):
    """按时间线导出成片时对「拼好的整段成片」套整片输出效果：export_segments(output_effects=…)。
    整片效果＝美化衬底 / 加进度条（项目级·作用于整条成片，区别于逐段效果）——复用现成 make_beautify_video /
    make_progress_video（同一逻辑只留一处），在拼好后、烧字幕前对整片整体套一遍（固定先衬底后进度条·字幕永远压最上层）。
    脱真 ffmpeg：把 render_keep_segments / render_burn_ass / 两个整片渲染函数打桩，记录调用顺序，只钉编排与诚实分支；
    「衬底/进度条真烧进画面」由 7e 真跑 ffmpeg 采样证明。
    改前必红：export_segments 尚不认 output_effects、拼好就返回、根本不套整片效果时本类必红。"""

    def _install(self, *, beautify_ok=True, progress_ok=True):
        import shutil
        import tempfile
        self.calls = []  # 记录整片效果与烧字幕的先后（证明整片效果都在烧字幕之前）
        d = tempfile.mkdtemp(prefix="owl-exportwo-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        self.d = d
        self.src = os.path.join(d, "in.webm")
        open(self.src, "wb").close()

        old = {
            "bin": screencut._ffmpeg_bin, "usable": screencut.ffmpeg_usable,
            "probe": screencut.probe, "dims": screencut._probe_dims,
            "keep": screencut.render_keep_segments,
            "burn": screencut.render_burn_ass,
            "beautify": screencut.make_beautify_video, "progress": screencut.make_progress_video,
        }
        screencut._ffmpeg_bin = lambda: "ffmpeg"
        screencut.ffmpeg_usable = lambda ff: True
        screencut.probe = lambda ff, path: (20.0, True)
        screencut._probe_dims = lambda ff, path: (1280, 720)  # 成片画幅（烧字幕走原生 ASS 需据此定字号/切分）

        def fake_keep(ff, src, keeps, out, has_audio, canvas=None, crop=None):
            with open(out, "wb") as f:
                f.write(b"CONCAT")  # 假成片（拼接产物）
            return True

        def make_fake(name, ok):
            def fn(src, out, *, on_status=None):
                self.calls.append(name)
                # 整片渲染函数必须能就地覆盖：读源写目标（此处只写标记字节）
                with open(out, "wb") as f:
                    f.write(name.encode())
                if not ok:
                    return {"ok": False, "reason": "render_failed", "message": f"{name} 失败"}
                return {"ok": True, "outPath": out, "report": {}}
            return fn

        def fake_burn_ass(ff, src, ass_path, out, has_audio, *, vf_prefix=None):
            self.calls.append("burn")
            with open(out, "wb") as f:
                f.write(b"SUBBED")
            return True

        screencut.render_keep_segments = fake_keep
        screencut.render_burn_ass = fake_burn_ass
        screencut.make_beautify_video = make_fake("beautify", beautify_ok)
        screencut.make_progress_video = make_fake("progress", progress_ok)
        self.addCleanup(lambda: (
            setattr(screencut, "_ffmpeg_bin", old["bin"]),
            setattr(screencut, "ffmpeg_usable", old["usable"]),
            setattr(screencut, "probe", old["probe"]),
            setattr(screencut, "_probe_dims", old["dims"]),
            setattr(screencut, "render_keep_segments", old["keep"]),
            setattr(screencut, "render_burn_ass", old["burn"]),
            setattr(screencut, "make_beautify_video", old["beautify"]),
            setattr(screencut, "make_progress_video", old["progress"]),
        ))

    def test_effects_applied_in_fixed_order(self):
        self._install()
        out = os.path.join(self.d, "export.mp4")
        # 乱序给：progress 先、beautify 后——引擎必须按固定顺序先衬底后进度条套
        res = screencut.export_segments(self.src, out, [[0, 10]], output_effects=["progress", "beautify"])
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.calls, ["beautify", "progress"], "整片效果必按固定顺序先衬底后进度条")
        self.assertEqual(res["report"].get("output_effects"), ["beautify", "progress"],
                         "report 如实回执真套上的整片效果（去重定序后）")

    def test_effects_applied_before_subtitle_burn(self):
        # 整片效果在烧字幕之前——字幕永远压在最上层，不被衬底缩小
        self._install()
        out = os.path.join(self.d, "export.mp4")
        cues = [{"start": 1.0, "end": 3.0, "text": "字幕在最上层"}]
        res = screencut.export_segments(self.src, out, [[0, 10]], cues=cues,
                                        output_effects=["beautify", "progress"])
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.calls, ["beautify", "progress", "burn"],
                         "整片效果都要在烧字幕之前套完（字幕最后烧、永远在最上层）")

    def test_no_output_effects_is_backward_compatible(self):
        self._install()
        out = os.path.join(self.d, "export.mp4")
        res = screencut.export_segments(self.src, out, [[0, 10]])
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.calls, [], "没给整片效果就绝不套（零回归）")
        self.assertNotIn("output_effects", res.get("report", {}), "没套就不摆 output_effects 字段")

    def test_failure_is_honest_not_silent(self):
        # 用户勾了整片效果却套不上——绝不悄悄返回没套效果的成片假装成功
        self._install(beautify_ok=False)
        out = os.path.join(self.d, "export.mp4")
        res = screencut.export_segments(self.src, out, [[0, 10]], output_effects=["beautify", "progress"])
        self.assertFalse(res.get("ok"), "整片效果套不上，绝不假装成功")
        self.assertEqual(res.get("reason"), "output_effect_failed")
        self.assertEqual(self.calls, ["beautify"], "第一个效果就失败，绝不接着套后面的假装无事")

    def test_dirty_output_effects_ignored_not_crash(self):
        # 未知/脏值一律丢，正常出片（不崩、不臆造效果）
        self._install()
        out = os.path.join(self.d, "export.mp4")
        res = screencut.export_segments(self.src, out, [[0, 10]], output_effects=["unknown", 3, None])
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.calls, [], "全是脏值时不套任何整片效果")


class TestIsMeaningfulCrop(unittest.TestCase):
    """去黑边「真有黑边可裁」的唯一判定 _is_meaningful_crop——一键去黑边 & 导出去黑边共用这一条红线（同一逻辑只留一处）。"""

    def test_none_or_bad_dims_is_false(self):
        self.assertFalse(screencut._is_meaningful_crop(None, 1280, 720))
        self.assertFalse(screencut._is_meaningful_crop((1280, 720, 0, 0), 0, 720))
        self.assertFalse(screencut._is_meaningful_crop((1280, 720, 0, 0), 1280, 0))

    def test_full_frame_is_false(self):
        # cropdetect 认出的就是整帧（w>=sw 且 h>=sh）→ 没黑边可裁
        self.assertFalse(screencut._is_meaningful_crop((1280, 720, 0, 0), 1280, 720))
        self.assertFalse(screencut._is_meaningful_crop((1290, 730, 0, 0), 1280, 720))

    def test_below_threshold_is_false(self):
        # 四边裁量都不到阈值（取整噪声/边缘一两像素）→ 不当黑边、绝不重编码一份几乎一样的文件
        self.assertFalse(screencut._is_meaningful_crop((1278, 718, 1, 1), 1280, 720))

    def test_real_letterbox_is_true(self):
        # 上下各裁 8 像素的真黑边（1280×704 装在 1280×720）→ 真有黑边可裁
        self.assertTrue(screencut._is_meaningful_crop((1280, 704, 0, 8), 1280, 720))
        # 左右真黑边同理
        self.assertTrue(screencut._is_meaningful_crop((1200, 720, 40, 0), 1280, 720))


class TestExportSegmentsDeblack(unittest.TestCase):
    """按时间线导出成片时的「去黑边」开关：export_segments(deblack=True) 导出前先探测源四周黑边、装画布之前裁掉。
    脱真 ffmpeg：把 detect_crop / _probe_dims / render_keep_segments 打桩，钉「有黑边→拿到裁剪框传进拼接、report 如实标注；
    没黑边→crop=None 照常出片、report.applied=False；没开→根本不探测（零回归）」。真裁进画面由 7e 真跑 ffmpeg 采样证明。
    改前必红：export_segments 尚不认 deblack 时本类必红。"""

    def _install(self, *, det=(1280, 704, 0, 8), src_dims=(1280, 720)):
        import shutil
        import tempfile
        self.crop_seen = "UNSET"     # 记录真传给 render_keep_segments 的 crop（证明黑边框一路传到拼接）
        self.detect_called = 0       # 记录 detect_crop 被调几次（没开去黑边＝0·零回归）
        d = tempfile.mkdtemp(prefix="owl-deblack-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        self.d = d
        self.src = os.path.join(d, "in.webm")
        open(self.src, "wb").close()

        old = {
            "bin": screencut._ffmpeg_bin, "usable": screencut.ffmpeg_usable,
            "probe": screencut.probe, "keep": screencut.render_keep_segments,
            "detect": screencut.detect_crop, "dims": screencut._probe_dims,
        }
        screencut._ffmpeg_bin = lambda: "ffmpeg"
        screencut.ffmpeg_usable = lambda ff: True
        screencut.probe = lambda ff, path: (20.0, True)

        def fake_detect(ff, path):
            self.detect_called += 1
            return det

        def fake_keep(ff, src, keeps, out, has_audio, canvas=None, crop=None):
            self.crop_seen = crop
            with open(out, "wb") as f:
                f.write(b"CONCAT")
            return True

        screencut.detect_crop = fake_detect
        screencut._probe_dims = lambda ff, path: src_dims
        screencut.render_keep_segments = fake_keep
        self.addCleanup(lambda: (
            setattr(screencut, "_ffmpeg_bin", old["bin"]),
            setattr(screencut, "ffmpeg_usable", old["usable"]),
            setattr(screencut, "probe", old["probe"]),
            setattr(screencut, "render_keep_segments", old["keep"]),
            setattr(screencut, "detect_crop", old["detect"]),
            setattr(screencut, "_probe_dims", old["dims"]),
        ))

    def test_deblack_detects_and_crops(self):
        # 有黑边：探测出裁剪框 → 传进拼接（装画布前裁掉）→ report.deblack.applied=True 带上框
        self._install(det=(1280, 704, 0, 8), src_dims=(1280, 720))
        out = os.path.join(self.d, "export.mp4")
        res = screencut.export_segments(self.src, out, [[0, 10]], deblack=True)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.detect_called, 1, "开了去黑边必探测一次源黑边")
        self.assertEqual(self.crop_seen, (1280, 704, 0, 8), "探测出的裁剪框必一路传进拼接")
        db = res["report"].get("deblack")
        self.assertEqual(db.get("applied"), True)
        self.assertEqual((db.get("width"), db.get("height"), db.get("x"), db.get("y")), (1280, 704, 0, 8))
        self.assertEqual((db.get("src_width"), db.get("src_height")), (1280, 720))

    def test_deblack_no_bars_exports_normally(self):
        # 没黑边（探测出整帧）：crop=None 照常出片，report.applied=False·reason=no_bars——绝不因勾了去黑边就报错/不产片
        self._install(det=(1280, 720, 0, 0), src_dims=(1280, 720))
        out = os.path.join(self.d, "export.mp4")
        res = screencut.export_segments(self.src, out, [[0, 10]], deblack=True)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.detect_called, 1)
        self.assertIsNone(self.crop_seen, "没黑边就绝不给拼接传裁剪框（照常原尺寸出片）")
        db = res["report"].get("deblack")
        self.assertEqual(db.get("applied"), False)
        self.assertEqual(db.get("reason"), "no_bars")

    def test_deblack_off_is_backward_compatible(self):
        # 没开去黑边（默认）：根本不探测、不裁，report 里连 deblack 字段都不摆（零回归）
        self._install()
        out = os.path.join(self.d, "export.mp4")
        res = screencut.export_segments(self.src, out, [[0, 10]])
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.detect_called, 0, "没开去黑边就绝不探测（零回归）")
        self.assertIsNone(self.crop_seen, "没开去黑边就绝不给拼接传裁剪框")
        self.assertNotIn("deblack", res.get("report", {}), "没开就不摆 deblack 字段")

    def test_deblack_stacks_with_canvas(self):
        # 去黑边 + 画布同开：裁剪框和画布都一路传进拼接（先去黑边、再装画布，可叠加）
        self._install(det=(1280, 704, 0, 8), src_dims=(1280, 720))
        out = os.path.join(self.d, "export.mp4")
        res = screencut.export_segments(self.src, out, [[0, 10]],
                                        canvas={"width": 720, "height": 1280, "fit": "contain"}, deblack=True)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.crop_seen, (1280, 704, 0, 8), "去黑边与画布并存时裁剪框仍传进拼接")
        self.assertEqual(res["report"]["deblack"].get("applied"), True)
        self.assertEqual(res["report"]["canvas"].get("fit"), "contain")


class TestAutosubBurn(unittest.TestCase):
    """录屏一键字幕：给一段（刚录好的）视频，自动抽音频 → 转写出带时间轴字幕 → 硬烧回这段视频，出带字幕成片。
    单次上传、服务端一条龙——绝不让用户二次选文件 / 二次上传大视频。转写实现按注入的 transcribe_fn 打桩
    （真机接火山逐句时间；此处注入 stub 只钉编排与诚实分支），ffmpeg 外壳（抽音频 / 烧字幕）脱真打桩——
    真正「中文字幕烧进画面清晰可读」由 7e 真跑 ffmpeg 采样证明。
    诚实红线：找不到视频 / ffmpeg 缺失 / 抽音频失败 / 转写异常 / 只出整段文字没有逐句时间轴（no_timing）——
    绝不瞎编时间硬烧、绝不产假成品；no_timing 时把识别到的整段文字如实带回，让用户手改后再烧。"""

    def _install(self, *, usable=True, duration=8.0, has_audio=True, dims=(1280, 720), rc=0, extract_ok=True):
        self.captured = {"cmds": []}
        old = {
            "bin": screencut._ffmpeg_bin, "usable": screencut.ffmpeg_usable,
            "probe": screencut.probe, "dims": screencut._probe_dims,
            "run": screencut.procutil.run,
        }
        screencut._ffmpeg_bin = lambda: "ffmpeg"
        screencut.ffmpeg_usable = lambda ff: usable
        screencut.probe = lambda ff, path: (duration, has_audio)
        screencut._probe_dims = lambda ff, path: dims

        def fake_run(cmd, **kw):
            self.captured["cmds"].append(list(cmd))
            out = cmd[-1]
            is_extract = "-vn" in cmd  # 抽音频那趟带 -vn；烧字幕那趟带 -vf
            ok = extract_ok if is_extract else (rc == 0)
            if ok:
                try:
                    with open(out, "wb") as f:
                        f.write(b"\x00\x01\x02\x03")
                except Exception:  # noqa: BLE001
                    pass
            return _FakeProc(0 if ok else 1)

        screencut.procutil.run = fake_run
        self.addCleanup(lambda: (
            setattr(screencut, "_ffmpeg_bin", old["bin"]),
            setattr(screencut, "ffmpeg_usable", old["usable"]),
            setattr(screencut, "probe", old["probe"]),
            setattr(screencut, "_probe_dims", old["dims"]),
            setattr(screencut.procutil, "run", old["run"]),
        ))

    def _mksrc(self):
        import shutil
        import tempfile
        d = tempfile.mkdtemp(prefix="owl-autosubtest-")
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        src = os.path.join(d, "in.webm")
        open(src, "wb").close()
        return d, src

    def _seg(self):
        return [{"start": 0, "end": 2000, "text": "你好，这是自动字幕"},
                {"start": 2000, "end": 4000, "text": "第二句话"}]

    def test_no_source_is_honest(self):
        self._install()
        res = screencut.autosub_burn("D:/nope/none.webm", "D:/tmp/o.mp4",
                                     transcribe_fn=lambda wav: ("你好", [{"start": 0, "end": 2000, "text": "你好"}]))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_source")

    def test_no_ffmpeg_is_honest(self):
        d, src = self._mksrc()
        self._install(usable=False)
        res = screencut.autosub_burn(src, os.path.join(d, "o.mp4"),
                                     transcribe_fn=lambda wav: ("你好", [{"start": 0, "end": 2000, "text": "你好"}]))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_ffmpeg")

    def test_extract_failure_is_honest(self):
        d, src = self._mksrc()
        self._install(extract_ok=False)
        called = {"n": 0}

        def tf(wav):
            called["n"] += 1
            return ("你好", [{"start": 0, "end": 2000, "text": "你好"}])

        res = screencut.autosub_burn(src, os.path.join(d, "o.mp4"), transcribe_fn=tf)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "extract_failed")
        self.assertEqual(called["n"], 0, "抽音频就失败了，绝不还去调转写")

    def test_transcribe_exception_is_honest(self):
        d, src = self._mksrc()
        self._install()

        def boom(wav):
            raise RuntimeError("识别服务连不上")

        res = screencut.autosub_burn(src, os.path.join(d, "o.mp4"), transcribe_fn=boom)
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "transcribe_failed")
        self.assertIn("识别服务连不上", res.get("message", ""))
        self.assertFalse(any("-vf" in c for c in self.captured["cmds"]), "转写就出错了，绝不还去烧一份假字幕")

    def test_no_timing_keeps_transcript(self):
        d, src = self._mksrc()
        self._install()
        # 只识别出整段文字、火山没回逐句时间 → 绝不瞎编时间硬烧，如实回 no_timing + 整段文字
        res = screencut.autosub_burn(src, os.path.join(d, "o.mp4"),
                                     transcribe_fn=lambda wav: ("这是一整段没有逐句时间的文字", []))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_timing")
        self.assertIn("这是一整段没有逐句时间的文字", res.get("transcript", ""), "识别到的文字要如实带回，别让用户白录一场")
        self.assertFalse(any("-vf" in c for c in self.captured["cmds"]), "没有逐句时间轴绝不烧字幕（绝不产没字幕的假成片）")

    def test_nothing_recognized_is_honest(self):
        d, src = self._mksrc()
        self._install()
        res = screencut.autosub_burn(src, os.path.join(d, "o.mp4"),
                                     transcribe_fn=lambda wav: ("", []))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_timing")
        self.assertIn("没识别出文字", res.get("message", ""))

    def test_happy_path_burns_and_reports(self):
        d, src = self._mksrc()
        self._install(duration=8.0, has_audio=True, dims=(1280, 720))
        out = os.path.join(d, "o.mp4")
        res = screencut.autosub_burn(src, out,
                                     transcribe_fn=lambda wav: ("你好，这是自动字幕。第二句话", self._seg()))
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(res.get("outPath"), out)
        rep = res.get("report") or {}
        self.assertGreaterEqual(rep.get("cues", 0), 2, "如实报烧进了几句字幕")
        self.assertEqual(rep.get("width"), 1280)
        self.assertEqual(rep.get("height"), 720)
        self.assertTrue(rep.get("had_audio"), "有声源烧字幕后声音必须原样保留")
        self.assertIn("第二句话", res.get("transcript", ""), "整段文字一并带回供复制")
        self.assertTrue(
            any("-vf" in c and any("subtitles=" in str(a) for a in c) for c in self.captured["cmds"]),
            "必须真挂 subtitles 滤镜才是把字幕烧进画面",
        )

    def test_transcribe_gets_extracted_16k_mono_wav(self):
        d, src = self._mksrc()
        self._install()
        seen = {}

        def tf(wav):
            seen["wav"] = wav
            seen["exists"] = os.path.exists(wav)
            return ("你好", [{"start": 0, "end": 2000, "text": "你好"}])

        screencut.autosub_burn(src, os.path.join(d, "o.mp4"), transcribe_fn=tf)
        self.assertTrue(seen.get("wav", "").endswith(".wav"), "转写拿到的应是抽出来的 wav 路径")
        self.assertTrue(seen.get("exists"), "转写时抽出来的 wav 必须已经落盘")
        extract_cmds = [c for c in self.captured["cmds"] if "-vn" in c]
        self.assertTrue(extract_cmds, "必须先从视频里抽音频")
        ec = extract_cmds[0]
        self.assertIn("16000", ec, "抽成 16k 采样率喂 ASR")
        self.assertIn("-ac", ec)

    # ---- 2.8 视觉纠错 correct_fn 接缝（对照画面纠正字幕里的同音词 / 术语；由 cli 注入，缺画面 / 缺模型则为 None）----
    def test_correction_applied_and_reported(self):
        d, src = self._mksrc()
        self._install()
        seen = {"cues": None}
        statuses = []

        def correct(cues):
            seen["cues"] = [dict(c) for c in cues]  # 确认真拿到了字幕去校
            fixed = [dict(c) for c in cues]
            fixed[0]["text"] = "校正后的第一句"
            return fixed, 1

        res = screencut.autosub_burn(
            src, os.path.join(d, "o.mp4"),
            transcribe_fn=lambda wav: ("你好，这是自动字幕。第二句话", self._seg()),
            correct_fn=correct, on_status=lambda t: statuses.append(t))
        self.assertTrue(res.get("ok"), res)
        self.assertIsNotNone(seen["cues"], "有 correct_fn 就必须真把字幕交去校正")
        self.assertEqual((res.get("report") or {}).get("corrected"), 1, "如实报靠画面校正了几处同音词 / 术语")
        self.assertTrue(any("校正" in s for s in statuses), "校正阶段要给用户一句进度")

    def test_correction_exception_never_breaks_burn(self):
        d, src = self._mksrc()
        self._install()

        def boom(cues):
            raise RuntimeError("纠错模型崩了")

        res = screencut.autosub_burn(
            src, os.path.join(d, "o.mp4"),
            transcribe_fn=lambda wav: ("你好。第二句话", self._seg()), correct_fn=boom)
        self.assertTrue(res.get("ok"), "纠错失败绝不连累出片")
        self.assertNotIn("corrected", res.get("report") or {}, "没成功校正就别谎报校正数")
        self.assertTrue(
            any("-vf" in c and any("subtitles=" in str(a) for a in c) for c in self.captured["cmds"]),
            "纠错失败也照样把（未纠错的）字幕烧进画面",
        )

    def test_no_correct_fn_is_zero_regression(self):
        d, src = self._mksrc()
        self._install()
        res = screencut.autosub_burn(
            src, os.path.join(d, "o.mp4"),
            transcribe_fn=lambda wav: ("你好。第二句话", self._seg()))
        self.assertTrue(res.get("ok"), res)
        self.assertNotIn("corrected", res.get("report") or {}, "没注入纠错就不该冒出 corrected 字段（零回归）")

    # ---- autosub_cues：前半程只出「带时间轴的可编辑字幕」，绝不烧录（供剪辑台在时间线上建可编辑字幕轨）----
    def test_cues_returns_timed_cues_without_burning(self):
        d, src = self._mksrc()
        self._install(duration=8.0, has_audio=True, dims=(1280, 720))
        res = screencut.autosub_cues(
            src, transcribe_fn=lambda wav: ("你好，这是自动字幕。第二句话", self._seg()))
        self.assertTrue(res.get("ok"), res)
        cues = res.get("cues") or []
        self.assertGreaterEqual(len(cues), 2, "逐句字幕原样带回，供在时间线上逐条编辑")
        self.assertTrue(all(("start" in c and "end" in c and "text" in c) for c in cues), "每句要带起止时间与文字")
        self.assertLess(cues[0]["start"], cues[0]["end"], "起止时间轴要真实成立")
        self.assertIn("第二句话", res.get("transcript", ""), "整段文字一并带回")
        self.assertFalse(any("-vf" in c for c in self.captured["cmds"]), "只出可编辑字幕，绝不烧录（不产任何成片）")

    def test_cues_no_timing_keeps_transcript(self):
        d, src = self._mksrc()
        self._install()
        res = screencut.autosub_cues(
            src, transcribe_fn=lambda wav: ("这是一整段没有逐句时间的文字", []))
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "no_timing")
        self.assertIn("这是一整段没有逐句时间的文字", res.get("transcript", ""), "没逐句时间也把整段文字如实带回")
        self.assertFalse(any("-vf" in c for c in self.captured["cmds"]))

    # ---- 多视频混音识别（用户 2026-07-17：没选中某段时把时间线上所有视频——含画中画——一起抽音混合识别）----
    def test_extra_srcs_mixed_with_amix(self):
        # 主视频 + 额外视频（画中画）→ 各自抽成 16k 单声道 wav 后用 amix 混成一路交识别（转写拿到的是混好的 wav）
        d, src = self._mksrc()
        cam = os.path.join(d, "cam.webm")
        open(cam, "wb").close()
        self._install(duration=8.0, has_audio=True, dims=(1280, 720))
        got = {}

        def tf(wav):
            got["wav"], got["exists"] = wav, os.path.exists(wav)
            return ("你好", self._seg())

        res = screencut.autosub_cues(src, transcribe_fn=tf, extra_srcs=[cam])
        self.assertTrue(res.get("ok"), res)
        self.assertTrue(got.get("exists"), "混好的 wav 必须已落盘再交转写")
        self.assertTrue(any(any("amix=inputs=2" in str(a) for a in c) for c in self.captured["cmds"]),
                        "主视频 + 额外视频必须 amix 混成一路（含画中画的声音一并识别）")
        self.assertGreaterEqual(len([c for c in self.captured["cmds"] if "-vn" in c]), 2,
                                "每路视频都要先各自抽成 16k 单声道 wav 再混")

    def test_single_source_never_mixes_zero_regression(self):
        # 只一个视频（选中某段 / 没有画中画）→ 绝不走 amix，与旧路径分毫不差（零回归）
        d, src = self._mksrc()
        self._install(duration=8.0, has_audio=True, dims=(1280, 720))
        res = screencut.autosub_cues(src, transcribe_fn=lambda wav: ("你好", self._seg()))
        self.assertTrue(res.get("ok"), res)
        self.assertFalse(any(any("amix" in str(a) for a in c) for c in self.captured["cmds"]),
                         "单个视频绝不混音（仍是直接抽单源·零回归）")

    def test_mix_skips_silent_track_uses_talking_one(self):
        # 双轨：屏幕轨没人声（抽音失败）+ 摄像头轨有讲解 → 自动跳过没声那路、用有声那路识别（正是用户那个双轨场景）
        d, src = self._mksrc()
        cam = os.path.join(d, "cam.webm")
        open(cam, "wb").close()
        self._install(duration=8.0, has_audio=True, dims=(1280, 720))
        real_extract = screencut._extract_wav_16k_mono

        def fake_extract(ff, s, wav):
            if s == src:
                return False  # 屏幕轨没人声 / 抽不出
            return real_extract(ff, s, wav)  # 摄像头轨照常抽

        screencut._extract_wav_16k_mono = fake_extract
        self.addCleanup(lambda: setattr(screencut, "_extract_wav_16k_mono", real_extract))
        got = {}

        def tf(wav):
            got["called"] = True
            return ("你好", self._seg())

        res = screencut.autosub_cues(src, transcribe_fn=tf, extra_srcs=[cam])
        self.assertTrue(res.get("ok"), res)
        self.assertTrue(got.get("called"), "有一路有声就照常识别（绝不因另一路没声整体失败）")

    def test_all_tracks_silent_is_honest_extract_failed(self):
        # 主视频 + 额外视频都没声（都抽不出）→ 如实 extract_failed，绝不假装识别
        d, src = self._mksrc()
        cam = os.path.join(d, "cam.webm")
        open(cam, "wb").close()
        self._install(extract_ok=False)
        called = {"n": 0}

        def tf(wav):
            called["n"] += 1
            return ("你好", self._seg())

        res = screencut.autosub_cues(src, transcribe_fn=tf, extra_srcs=[cam])
        self.assertFalse(res.get("ok"))
        self.assertEqual(res.get("reason"), "extract_failed")
        self.assertEqual(called["n"], 0, "所有路都没声就绝不还去调转写")

    def test_burn_delegates_to_cues(self):
        # autosub_burn 前半程就是 autosub_cues：打桩 autosub_cues 后，autosub_burn 必须复用它的产出去烧（DRY）
        d, src = self._mksrc()
        self._install(duration=8.0, has_audio=True, dims=(1280, 720))
        called = {"n": 0}
        real = screencut.autosub_cues

        def spy(*a, **kw):
            called["n"] += 1
            return real(*a, **kw)

        screencut.autosub_cues = spy
        self.addCleanup(lambda: setattr(screencut, "autosub_cues", real))
        res = screencut.autosub_burn(
            src, os.path.join(d, "o.mp4"),
            transcribe_fn=lambda wav: ("你好。第二句话", self._seg()))
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(called["n"], 1, "烧录前半程必须复用 autosub_cues，绝不各写一套")


class TestAutosubCli(unittest.TestCase):
    """CLI 薄层（studio-autosub）：打桩 screencut.autosub_cues（不碰真 ffmpeg / 网络），钉 stdin→stdout 契约
    与「没配可出逐句时间的识别就如实报错」。真机接火山逐句识别靠 7e 证明。出的是**逐句带时间轴的可编辑字幕（cues）**，
    交给剪辑台在时间线上建可编辑字幕轨，绝不再一次性烧死一个文件；no_timing 时识别到的整段文字要如实带回前端。"""

    _ARK = "https://ark.cn-beijing.volces.com/api/v3"

    def _patch_autosub(self, fn):
        old = screencut.autosub_cues
        screencut.autosub_cues = fn
        self.addCleanup(lambda: setattr(screencut, "autosub_cues", old))

    def _patch_volc_is(self, val):
        from owlagent_engine import volcvoice
        old = volcvoice.is_volces
        volcvoice.is_volces = lambda base: val
        self.addCleanup(lambda: setattr(volcvoice, "is_volces", old))

    def test_missing_src(self):
        events = _run(cli.cmd_studio_autosub, {"asrGen": {"baseURL": self._ARK, "model": "m"}})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("srcPath", events[0]["error"])

    def test_no_outpath_required(self):
        # 生成可编辑字幕轨不再落成品文件，故不该再强求 outPath——给了 srcPath+asrGen 就该往下走（打桩出 cues）
        self._patch_volc_is(True)
        self._patch_autosub(lambda src, transcribe_fn=None, correct_fn=None, on_status=None, **kw: {
            "ok": True, "cues": [{"start": 0, "end": 1000, "text": "你好"}], "transcript": "你好"})
        events = _run(cli.cmd_studio_autosub, {"srcPath": "in.webm",
                                               "asrGen": {"baseURL": self._ARK, "model": "m", "apiKey": "k"}})
        self.assertEqual(events[-1]["type"], "done")
        self.assertFalse(any("outPath" in str(e.get("error", "")) for e in events), "不该再因缺 outPath 报错")

    def test_missing_asrgen_is_honest(self):
        events = _run(cli.cmd_studio_autosub, {"srcPath": "in.webm"})
        self.assertEqual(events[0]["type"], "error")
        self.assertTrue(any(k in events[0]["error"] for k in ("识别", "ASR", "语音")))

    def test_non_volces_asr_is_honest(self):
        self._patch_volc_is(False)
        events = _run(cli.cmd_studio_autosub, {"srcPath": "in.webm",
                                               "asrGen": {"baseURL": "https://api.other.com", "model": "m", "apiKey": "k"}})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("火山", events[-1]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_success_emits_cues_and_done(self):
        self._patch_volc_is(True)
        self._patch_autosub(lambda src, transcribe_fn=None, correct_fn=None, on_status=None, **kw: {
            "ok": True, "transcript": "你好世界",
            "cues": [{"start": 0, "end": 1200, "text": "第一句", "lines": ["第一句"]},
                     {"start": 1200, "end": 2400, "text": "第二句"},
                     {"start": 2400, "end": 3600, "text": "第三句"}]})
        events = _run(cli.cmd_studio_autosub, {"srcPath": "in.webm",
                                               "asrGen": {"baseURL": self._ARK, "model": "m", "apiKey": "k"}})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(len(data["cues"]), 3, "把逐句字幕原样交给剪辑台建可编辑字幕轨")
        self.assertEqual(data["cues"][0]["start"], 0)
        self.assertEqual(data["cues"][0]["end"], 1200)
        self.assertEqual(data["cues"][0]["text"], "第一句")
        self.assertEqual(data["transcript"], "你好世界", "整段文字一并带回")
        self.assertFalse(any(e.get("type") == "result" and "outPath" in e.get("data", {}) for e in events),
                         "不再产成品文件，绝不冒出 outPath")

    def test_no_timing_surfaces_transcript(self):
        self._patch_volc_is(True)
        self._patch_autosub(lambda src, transcribe_fn=None, correct_fn=None, on_status=None, **kw: {
            "ok": False, "reason": "no_timing",
            "message": "只识别出整段文字、没有逐句时间轴，无法生成可编辑的字幕轨",
            "transcript": "这是识别到的整段文字"})
        events = _run(cli.cmd_studio_autosub, {"srcPath": "in.webm",
                                               "asrGen": {"baseURL": self._ARK, "model": "m", "apiKey": "k"}})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1].get("reason"), "no_timing")
        self.assertIn("这是识别到的整段文字", events[-1].get("transcript", ""), "识别到的文字要如实带回")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_status_forwarded(self):
        self._patch_volc_is(True)

        def fake(src, transcribe_fn=None, correct_fn=None, on_status=None, **kw):
            if on_status:
                on_status("从这段录像里抽出声音…")
                on_status("识别语音、生成逐句字幕…")
            return {"ok": True, "cues": [{"start": 0, "end": 1000, "text": "你好"}], "transcript": "你好"}

        self._patch_autosub(fake)
        events = _run(cli.cmd_studio_autosub, {"srcPath": "in.webm",
                                               "asrGen": {"baseURL": self._ARK, "model": "m", "apiKey": "k"}})
        statuses = [e["text"] for e in events if e.get("type") == "status"]
        self.assertIn("识别语音、生成逐句字幕…", statuses)

    def test_corrected_forwarded(self):
        # 靠画面校正了几处同音词 / 术语时，如实把 corrected 带回前端（供诚实汇报）
        self._patch_volc_is(True)
        self._patch_autosub(lambda src, transcribe_fn=None, correct_fn=None, on_status=None, **kw: {
            "ok": True, "cues": [{"start": 0, "end": 1000, "text": "你好"}], "transcript": "你好", "corrected": 2})
        events = _run(cli.cmd_studio_autosub, {"srcPath": "in.webm",
                                               "asrGen": {"baseURL": self._ARK, "model": "m", "apiKey": "k"}})
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data.get("corrected"), 2)

    def test_transcribe_fn_wraps_recognize_with_timing(self):
        # CLI 组装的 transcribe_fn 应把 wav 读出来 base64 后交给火山 recognize_with_timing，把 (text, segments) 原样返回
        self._patch_volc_is(True)
        from owlagent_engine import volcvoice
        captured = {}
        old = volcvoice.recognize_with_timing

        def fake_recog(base_url, api_key, model, audio_b64, fmt="wav", **kw):
            captured.update(base_url=base_url, api_key=api_key, model=model, b64=audio_b64, fmt=fmt)
            return ("识别文字", [{"start": 0, "end": 1000, "text": "识别文字"}])

        volcvoice.recognize_with_timing = fake_recog
        self.addCleanup(lambda: setattr(volcvoice, "recognize_with_timing", old))

        grabbed = {}

        def fake_autosub(src, transcribe_fn=None, correct_fn=None, on_status=None, **kw):
            import base64
            import tempfile
            wav = os.path.join(tempfile.mkdtemp(prefix="owl-autosubcli-"), "a.wav")
            payload = b"RIFFxxxxWAVE\x11\x22\x33"
            with open(wav, "wb") as f:
                f.write(payload)
            text, segs = transcribe_fn(wav)
            grabbed.update(text=text, segs=segs, expect_b64=base64.b64encode(payload).decode("ascii"))
            return {"ok": True, "cues": [{"start": 0, "end": 1000, "text": text}], "transcript": text}

        self._patch_autosub(fake_autosub)
        _run(cli.cmd_studio_autosub, {"srcPath": "in.webm",
                                      "asrGen": {"baseURL": self._ARK, "model": "ep-x", "apiKey": "sk-1"}})
        self.assertEqual(captured.get("model"), "ep-x")
        self.assertEqual(captured.get("api_key"), "sk-1")
        self.assertEqual(captured.get("b64"), grabbed.get("expect_b64"), "wav 要被读出来 base64 后交给火山")
        self.assertEqual(grabbed.get("text"), "识别文字")

    def test_bad_json(self):
        events = _run(cli.cmd_studio_autosub, "{not json")
        self.assertEqual(events[0]["type"], "error")

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-autosub"]).func, cli.cmd_studio_autosub)


class TestOverlayShape(unittest.TestCase):
    """画中画外形遮罩（用户 2026-07-20「右侧增加圆角、圆形的按钮」）：_overlay_shape 读取 + _shape_mask_f 滤镜串 + 链路真接。"""

    def test_shape_read(self):
        self.assertEqual(screencut._overlay_shape({"shape": "circle"}), "circle")
        self.assertEqual(screencut._overlay_shape({"shape": "rounded"}), "rounded")
        for bad in ({"shape": "triangle"}, {"shape": 3}, {}, "x", None):
            self.assertIsNone(screencut._overlay_shape(bad), f"脏形状一律当矩形: {bad!r}")

    def test_circle_mask_uses_center_radius(self):
        f = screencut._shape_mask_f("circle")
        self.assertIn("format=yuva420p", f)
        self.assertIn("min(W,H)*min(W,H)/4", f, "圆形＝以 min(宽,高)/2 为半径")
        self.assertIn("alpha(X,Y),0", f, "圆外 alpha 清 0、圆内原样保留")

    def test_rounded_mask_has_corner_arcs(self):
        f = screencut._shape_mask_f("rounded")
        self.assertIn("min(W,H)*0.15", f, "圆角半径取 min(宽,高)×0.15")
        self.assertIn("alpha(X,Y),0", f)
        self.assertEqual(screencut._shape_mask_f(None), "")
        self.assertEqual(screencut._shape_mask_f("triangle"), "", "未知形状不加滤镜（零回归）")

    def test_chain_burns_shape_only_when_set(self):
        canvas = {"width": 640, "height": 480, "fit": "contain"}
        f_circle = screencut.build_overlay_chain("[bv]", [{"source": 1, "s": 0, "e": 2, "t": 1, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35, "shape": "circle"}], 640, 480)
        self.assertIn("geq=", f_circle, "圆形画中画必须烧 geq 遮罩")
        self.assertIn("min(W,H)*min(W,H)/4", f_circle)
        f_rect = screencut.build_overlay_chain("[bv]", [{"source": 1, "s": 0, "e": 2, "t": 1, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35}], 640, 480)
        self.assertNotIn("geq=", f_rect, "默认矩形一个多余滤镜都不加（零回归）")

    def test_export_composite_norm_keeps_shape(self):
        # 归一层（export_composite 的 ov_norm）必须把 shape 随行带过——否则预览是圆的、导出却是方的（与 effects 曾被丢同坑）
        src = inspect.getsource(screencut.export_composite)
        self.assertIn('_overlay_shape(item)', src, "归一层必须读 _overlay_shape 并随行带过")

    def test_glass_border_rect_drawbox_and_shape_ring(self):
        # 玻璃边框（用户 2026-07-20）：矩形→geq 贴边双层玻璃环；圆/圆角→外形 geq 并入边缘亮环（同一条 geq 路）
        # 加强（用户 2026-07-20「玻璃边框导出后就没了」）：双层环（近白亮核·cb/cr=128 + 内侧磨砂带·随短边比例化）
        # 呼吸（用户 2026-07-20「导出的视频没有预览的呼吸效果」）：亮度随帧时间 T 按 3.2s 周期正弦呼吸（与预览 se-glass-flow 同节奏）——
        #   drawbox 颜色静态做不了呼吸，矩形描边整体改走 geq（真渲染实证见 TestExportCompositeRealFfmpeg 呼吸测试）。
        f = screencut._glass_rect_f()
        self.assertIn("geq=", f, "矩形玻璃描边走 geq（drawbox 静态做不了呼吸）")
        self.assertNotIn("drawbox", f, "矩形玻璃描边不再走静态 drawbox")
        self.assertIn("sin(6.2831853*T/3.2)", f, "亮环随时间呼吸（3.2s 周期与预览 se-glass-flow 同节奏）")
        self.assertIn("min(min(X/SW,W/SW-1-X/SW),min(Y/SH,H/SH-1-Y/SH))", f, "边缘距离＝到四边最近距离（贴边环·坐标按 SW/SH 归一·色度面不错位）")
        self.assertIn("max(2,min(W/SW,H/SH)*0.006)", f, "环厚对齐预览 2px 亮环（≈短边 0.6%·至少 2px·用户「导出的比预览宽好多」）")
        self.assertIn("128,if(", f, "高光棱线色度归中＝纯白（浅色内容上也一眼可见）；磨砂带色度微拉中性＝牛奶玻璃质感")
        self.assertIn("max(lum(X,Y)-(", f, "高光棱线内侧有深色勾线（压暗·明暗相衬＝刻面立体感·用户「质感和高级感」）")
        self.assertIn("cb(X,Y)*0.72+35.8", f, "磨砂带色度 28% 拉向中性＝牛奶玻璃（绝非整片泛白的糊）")
        self.assertIn(":a='alpha(X,Y)'", f, "alpha 原样保留（geq 合法选项名 a=·旋转透明角不受影响）")
        fc = screencut._shape_mask_f("circle", border=True)
        self.assertIn("sin(6.2831853*T/3.2)", fc, "圆形玻璃亮核随时间呼吸（峰 255↔谷 225·幅度收敛·谷值环仍在）")
        self.assertIn(",128,if(", fc, "高光棱线色度归中＝纯白（不再是只提亮的伪环）·磨砂带牛奶玻璃质感")
        self.assertIn("max(2,min(W/SW,H/SH)*0.006)", fc, "环宽对齐预览 2px 亮环（用户「导出的比预览宽好多」·小框下与预览同为 2px）")
        self.assertIn("X/SW-W/SW/2", fc, "位置条件按 SW/SH 归一（geq 色度面只有一半分辨率·裸 X/W 会把亮环色度归中错位烧进内容区）")
        self.assertIn("lum(X,Y)+if", fc, "内侧磨砂带仍提亮（保留内容色＝玻璃厚度感）")
        self.assertIn("255,0", fc, "环外清 0")
        fr = screencut._shape_mask_f("rounded", border=True)
        self.assertIn("min(W/SW,H/SH)*0.15", fr, "圆角玻璃边沿圆角轮廓提亮（坐标按 SW/SH 归一）")
        self.assertIn("sin(6.2831853*T/3.2)", fr, "圆角亮核同款呼吸")
        self.assertIn("max(2,min(W/SW,H/SH)*0.006)", fr, "圆角环宽同样对齐预览 2px")
        self.assertIn("max(1,(min(W/SW,H/SH)*0.15)-", fr, "圆角亮环＝形内减内缩形（角半径随内缩收窄·钳 ≥1 防小框负半径）")
        self.assertIn("lte(Y/SH,H/SH-(max(2,min(W/SW,H/SH)*0.006)))", fr, "内缩判定四轴边界带全（旧式 r+bd 边带会把顶/底整条 ≈15% 短边高区域全刷亮）")
        self.assertNotIn("0.022", fr, "旧式 r+bd 宽边带公式绝不再回潮（用户「导出的比预览宽好多」）")
        # 形外柔光晕（用户 2026-07-20「导出还是没有预览的效果」——预览最抢眼的是形外那圈呼吸光晕）
        for shp in ("circle", "rounded", None):
            g = screencut._glass_glow_f(shp)
            self.assertIn("pad=w='iw+", g, f"先垫透明边容纳光晕（引号保护 min() 逗号）·shape={shp}")
            self.assertIn("color=black@0", g, f"垫边必须透明·shape={shp}")
            self.assertIn("sin(6.2831853*T/3.2)", g, f"光晕浓度随时间呼吸（3.2s·与预览同节奏）·shape={shp}")
            self.assertIn("0.7+0.2*", g, f"光晕呼吸幅度收敛 0.5↔0.9（用户「呼吸的效果幅度小一些」·原 0.2↔0.9 太猛烈）·shape={shp}")
            self.assertIn("pow(max(0,1-", g, f"光晕按到外形边缘的距离 1.5 次幂淡出·shape={shp}")
            self.assertIn("H-1-Y))/6", g, f"帧缘 6px 淡出（角区光晕接近垫边帧缘·绝不硬切成直角白边/白角块）·shape={shp}")
            self.assertIn("if(gt(alpha(X/SW,Y/SH),0),alpha(X,Y)", g, f"只在透明处写光晕·绝不盖掉内容与亮环（alpha 采样按 SW/SH 归一·色度面不错位）·shape={shp}")
        self.assertIn("sqrt((X-W/2)", screencut._glass_glow_f("circle"), "圆形光晕按到圆心距离")
        self.assertNotIn("sqrt", screencut._glass_glow_f(None), "矩形光晕按到矩形边的距离（不算圆距）")
        gr = screencut._glass_glow_f("rounded")
        self.assertIn("abs(X-W/2)", gr, "圆角光晕走到圆角轮廓的精确距离（SDF·角区沿圆弧衰减）")
        self.assertIn("sqrt(pow(max(", gr, "圆角光晕角区按到圆弧的距离（绝不按到方角的切比雪夫距离·那会烧出大白角块）")
        # 无 border：与旧串逐字节一致（零回归）
        self.assertNotIn("lum(X,Y)+if", screencut._shape_mask_f("circle"))
        # 归一层与读取
        self.assertEqual(screencut._overlay_border({"border": "glass"}), "glass")
        self.assertIsNone(screencut._overlay_border({"border": "gold"}))
        self.assertIsNone(screencut._overlay_border({}))
        src = inspect.getsource(screencut.export_composite)
        self.assertIn('_overlay_border(item)', src, "归一层必须读 _overlay_border 并随行带过")

    def test_geq_alpha_option_name_must_be_valid(self):
        # 2026-07-20 真机坑（用户「导出未成功·画中画合成导出失败」）：玻璃边框两个分支把 geq 的 alpha 通道选项名
        #   写成了非法的 `alpha='...'`——geq 合法的选项名是 a=（或 alpha_expr=），ffmpeg 直接拒整张滤镜图、导出 render_failed。
        #   字符串门禁看串「像」对的根本抓不到，这里钉死非法写法绝不再进；真渲染实证见 TestExportCompositeRealFfmpeg 两条组合测试。
        for shp in ("circle", "rounded"):
            for brd in (False, True):
                f = screencut._shape_mask_f(shp, border=brd)
                self.assertNotIn(":alpha='", f, f"geq 选项名 `alpha=` 非法（合法 a=/alpha_expr=）·shape={shp} border={brd}")
                self.assertRegex(f, r"(:a=|:alpha_expr=)", f"alpha 通道必须用合法选项名写出·shape={shp} border={brd}")
        fr = screencut._glass_rect_f()
        self.assertNotIn(":alpha='", fr, "矩形玻璃 geq 同样绝不用非法选项名 alpha=")
        self.assertRegex(fr, r"(:a=|:alpha_expr=)", "矩形玻璃 geq 的 alpha 通道必须用合法选项名写出")

    def test_chain_burns_glass_border(self):
        f = screencut.build_overlay_chain("[bv]", [{"source": 1, "s": 0, "e": 2, "t": 1, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35, "border": "glass"}], 640, 480)
        self.assertIn("geq=", f, "矩形玻璃边真烧进叠加链（geq 双层呼吸环）")
        self.assertIn("sin(6.2831853*T/3.2)", f, "矩形玻璃边随时间呼吸")
        self.assertIn("pad=w='iw+", f, "玻璃形外光晕（垫透明边）真烧进叠加链")
        f2 = screencut.build_overlay_chain("[bv]", [{"source": 1, "s": 0, "e": 2, "t": 1, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35, "shape": "circle", "border": "glass"}], 640, 480)
        self.assertIn("sin(6.2831853*T/3.2)", f2, "圆形+玻璃边＝外形 geq 并入呼吸亮核环")
        self.assertNotIn("drawbox", f2, "圆形不走矩形描边（亮环并入外形遮罩）")
        f3 = screencut.build_overlay_chain("[bv]", [{"source": 1, "s": 0, "e": 2, "t": 1, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35}], 640, 480)
        self.assertNotIn("geq", f3, "无边框一个多余滤镜都不加（零回归）")
        self.assertNotIn("drawbox", f3, "无边框一个多余滤镜都不加（零回归）")

    def test_circle_without_crop_auto_center_square_crop(self):
        # ★用户 2026-07-20「圆形被拉伸变形·横向变窄竖向变长」：圆形画中画**没显式裁剪**时，导出链必须自动按素材真实宽高
        #   min(iw,ih) 居中方形裁 + decrease 等比装框（方形内容配方形框·圆形绝不拉伸·与前端 circleAutoCrop 同一口径）。
        f = screencut.build_overlay_chain("[bv]", [{"source": 1, "s": 0, "e": 2, "t": 1, "x": 0.4, "y": 0.3, "w": 0.23, "h": 0.36, "shape": "circle"}], 2560, 1600)
        self.assertIn("crop=w='min(iw,ih)':h='min(iw,ih)':x='(iw-min(iw,ih))/2':y='(ih-min(iw,ih))/2'", f,
                      "圆形无显式裁→自动居中方形裁（素材运行时真实宽高·老工程一并救回）")
        self.assertIn("scale=588:576:force_original_aspect_ratio=decrease", f, "自动裁后走 decrease 等比装框（绝非 fill 拉伸铺满）")
        # 显式裁过的圆形：用用户的裁剪框·绝不再叠加自动方形裁
        f2 = screencut.build_overlay_chain("[bv]", [{"source": 1, "s": 0, "e": 2, "t": 1, "x": 0.4, "y": 0.3, "w": 0.23, "h": 0.36,
                                                     "shape": "circle", "crop": {"x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}}], 2560, 1600)
        self.assertIn("crop=iw*0.500000:ih*0.500000:iw*0.100000:ih*0.100000", f2, "显式裁→用用户的裁剪框")
        self.assertNotIn("min(iw,ih)", f2, "显式裁过绝不再加自动方形裁")
        # 圆角/矩形无裁：绝不加自动方形裁（零回归·fill 铺满不变）
        for shp in ("rounded", None):
            it = {"source": 1, "s": 0, "e": 2, "t": 1, "x": 0.4, "y": 0.3, "w": 0.23, "h": 0.36}
            if shp:
                it["shape"] = shp
            f3 = screencut.build_overlay_chain("[bv]", [it], 2560, 1600)
            self.assertNotIn("min(iw,ih)", f3, f"shape={shp} 绝不加自动方形裁（零回归）")


class TestOverlayPreAssets(unittest.TestCase):
    """画中画外形遮罩/玻璃边框「一次性预渲染」提速（用户 2026-07-22 实测：玻璃边框 geq 每帧逐像素算＝导出慢的真凶·
    30s 圆形+玻璃导出 51.9s→7.2s）：
      · 覆盖情形（没旋转/没显式裁剪）→ 走「alphamerge 贴静态遮罩 + overlay 叠预渲染玻璃呼吸层」快链；
      · 旋转/显式裁剪/pre=None → 照旧原 geq 链（零回归·正确性优先）；资产渲染失败→该层回退旧链。"""

    def test_content_dims_covered_cases(self):
        # 没裁没形的 fill 框 → (bw,bh)；圆形无显式裁（自动方形裁）→ (min,min)；旋转/显式裁剪 → None（回退旧链）
        d = screencut._overlay_content_dims({"source": 1, "s": 0, "e": 1, "t": 0, "x": 0, "y": 0, "w": 0.3, "h": 0.3}, 432, 768)
        self.assertEqual(d, (432, 768), "fill 框＝框本身")
        d = screencut._overlay_content_dims({"source": 1, "s": 0, "e": 1, "t": 0, "x": 0, "y": 0, "w": 0.3, "h": 0.3, "shape": "circle"}, 432, 768)
        self.assertEqual(d, (432, 432), "圆形自动方形裁→方形 min(bw,bh)")
        d = screencut._overlay_content_dims({"source": 1, "s": 0, "e": 1, "t": 0, "x": 0, "y": 0, "w": 0.3, "h": 0.3, "rotate": 15}, 432, 768)
        self.assertIsNone(d, "旋转→尺寸预知不准→回退旧链")
        d = screencut._overlay_content_dims({"source": 1, "s": 0, "e": 1, "t": 0, "x": 0, "y": 0, "w": 0.3, "h": 0.3,
                                             "crop": {"x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}}, 432, 768)
        self.assertIsNone(d, "显式裁剪→回退旧链")

    def test_fast_chain_uses_alphamerge_and_glass_overlay(self):
        ov = {"source": 1, "s": 0, "e": 2, "t": 1, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35, "shape": "circle", "border": "glass"}
        pre = {"by_overlay": {0: {"mask_in": 2, "glass_in": 3}}, "inputs": {2: {"kind": "mask", "path": "m.png"}, 3: {"kind": "glass", "path": "g.mov"}}}
        fast = screencut.build_overlay_chain("[bv]", [ov], 640, 480, pre=pre)
        self.assertIn("alphamerge", fast, "外形遮罩必须走 alphamerge 贴预渲染静态遮罩")
        self.assertEqual(fast.count("overlay="), 2, "内容一层 overlay + 玻璃层一层 overlay")
        self.assertNotIn("geq", fast, "快链绝不再带每帧逐像素计算的 geq")
        self.assertIn("format=gray", fast, "遮罩输入流转 gray（贴 alpha 用）")
        self.assertIn("format=yuva420p", fast, "玻璃层输入流转 yuva420p")
        # 同一工程不给 pre → 与旧版逐字节一致（零回归）
        old = screencut.build_overlay_chain("[bv]", [ov], 640, 480)
        self.assertIn("geq", old, "无 pre 必须照旧走 geq 链")
        self.assertNotIn("alphamerge", old, "无 pre 绝不出 alphamerge（零回归）")
        # 多层共享一份玻璃资产：同尺寸同外形两段只引一次输入、split 成两路
        ov2 = dict(ov, t=5, s=2, e=4)
        pre2 = {"by_overlay": {0: {"mask_in": 3, "glass_in": 4}, 1: {"mask_in": 3, "glass_in": 4}},
                "inputs": {3: {"kind": "mask", "path": "m.png"}, 4: {"kind": "glass", "path": "g.mov"}}}
        fast2 = screencut.build_overlay_chain("[bv]", [ov, ov2], 640, 480, pre=pre2)
        self.assertIn("split=2", fast2, "两段共享一份资产必须 split 成两路")
        self.assertEqual(fast2.count("alphamerge"), 2, "两段各自 alphamerge")

    def test_prepare_assets_renders_real_files(self):
        # 真 ffmpeg：遮罩 PNG 形内 255/形外 0（format=gray 防受限色域把 255/0 压成 178/79）；玻璃层 MOV 有 alpha、环上不透明、内容区全透明。
        import shutil as _sh
        import subprocess as _sp
        import tempfile
        from PIL import Image  # 引擎测试环境有 PIL（pdfocr 等已用）
        import numpy as np
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("无 ffmpeg")
        tmp = tempfile.mkdtemp(prefix="ovpre-gate-")
        try:
            mp = os.path.join(tmp, "m.png")
            self.assertTrue(screencut._render_shape_mask_png(ff, "circle", 200, 200, mp), "遮罩必须渲得出来")
            a = np.array(Image.open(mp).convert("L"))
            self.assertEqual(int(a[100, 100]), 255, "形内必须纯白（受限色域曾压成 178→内容发暗）")
            self.assertEqual(int(a[4, 4]), 0, "形外必须纯黑")
            gp = os.path.join(tmp, "g.mov")
            self.assertTrue(screencut._render_glass_layer_mov(ff, "circle", 200, 200, gp), "玻璃层必须渲得出来")
            fr = os.path.join(tmp, "g.png")
            _sp.run([ff, "-y", "-loglevel", "error", "-ss", "0.8", "-i", gp, "-frames:v", "1", "-update", "1", fr],
                    check=True, capture_output=True)
            im = np.array(Image.open(fr))
            self.assertEqual(im.shape[2], 4, "玻璃层必须带 alpha")
            h, w = im.shape[0], im.shape[1]
            self.assertEqual(int(im[h // 2, w // 2, 3]), 0, "内容区必须全透明（只画边框·不盖内容）")
            ring = im[h // 2, w // 2 + 100 - 1]
            self.assertGreater(int(ring[3]), 200, "环上必须不透明")
            self.assertGreater(int(ring[0]), 200, "环上必须近白（高光棱线）")
        finally:
            _sh.rmtree(tmp, ignore_errors=True)

    def test_export_fast_path_end_to_end(self):
        # 真导出圆形+玻璃：预渲染快链跑通、环上仍有亮白、内容与旧链一致（7e 真跑）。
        import subprocess as _sp
        import tempfile
        from PIL import Image
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("无 ffmpeg")
        tmp = tempfile.mkdtemp(prefix="ovpre-e2e-")
        try:
            base = os.path.join(tmp, "b.mp4")
            cam = os.path.join(tmp, "c.mp4")
            for out, col in ((base, "0x224488"), (cam, "0x888822")):
                _sp.run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                         f"color=c={col}:size=1280x720:duration=4:rate=24", "-pix_fmt", "yuv420p", out],
                        check=True, capture_output=True)
            out = os.path.join(tmp, "out.mp4")
            r = screencut.export_composite([base, cam], out, [(0, 0, 4)],
                                           [{"source": 1, "s": 0, "e": 4, "t": 0, "x": 0.62, "y": 0.3, "w": 0.30, "h": 0.17,
                                             "shape": "circle", "border": "glass"}],
                                           canvas={"width": 1440, "height": 2560})
            self.assertTrue(r.get("ok"), f"预渲染快链导出必须成功: {r}")
            fr = os.path.join(tmp, "f.png")
            _sp.run([ff, "-y", "-loglevel", "error", "-ss", "2", "-i", out, "-frames:v", "1", "-update", "1", fr],
                    check=True, capture_output=True)
            im = Image.open(fr).convert("RGB")
            # 框 x=0.62*1440=893 y=0.3*2560=768 w=432 h=435→圆内容方形 432² 居中→中心 (1109, 985) R=216
            px = im.getpixel((1109, 985))
            self.assertGreater(px[0], 100, f"圆心必须是摄像头内容色（遮罩绝不再发暗·178/79 色域坑）·实采 {px}")
            best = max(im.getpixel((1109 + dx, 985))[0] for dx in range(212, 220))  # 环带 ±4px 内取最亮（边界亚像素混合·按窗取峰）
            self.assertGreater(best, 200, f"环上必须有亮白棱线（提速后效果仍在）·环带最亮 R={best}")
        finally:
            import shutil as _sh
            _sh.rmtree(tmp, ignore_errors=True)


class TestPerSegmentBeautify(unittest.TestCase):
    """逐段美化衬底（用户 2026-07-22「选中某个素材点美化衬底，只有这个素材生效」）：
    挂了的段归一画布后裱衬底（内容缩进、四周垫 _BEAUTIFY_BG），没挂的段照旧补黑边/露海报——逐段效果与整片输出效果互不干扰。"""

    def test_seg_has_beautify_pure(self):
        self.assertTrue(screencut._seg_has_beautify([{"type": "beautify"}]))
        self.assertTrue(screencut._seg_has_beautify([{"type": "fade"}, {"type": "beautify"}]))
        self.assertFalse(screencut._seg_has_beautify([{"type": "fade"}]))
        self.assertFalse(screencut._seg_has_beautify(None))
        self.assertFalse(screencut._seg_has_beautify([{"type": "BEAUTIFY"}]), "类型名大小写敏感·脏值不认")

    def test_concat_filter_beautifies_only_tagged_segment(self):
        # ★用户 2026-07-22「导出把海报/背景也裱进去了」：衬底必须在**归一画布之前**裱（海报铺衬底外·与预览一致）——
        #   挂了的段：vseg 先裱（_BEAUTIFY_EXPR_F 的 color=0x1E1B2E）→ 装框补边同色（pad_color）；
        #   没挂的段：照旧黑色补边、绝不沾衬底色。
        canvas = {"width": 1440, "height": 2560}
        filt, _maps = screencut.build_multi_concat_filter(
            [(0, 0.0, 4.0, [{"type": "beautify"}]), (0, 4.0, 8.0)], [False], canvas)
        self.assertIn("color=0x1E1B2E", filt, "挂了的段必须垫柔和深色衬底")
        self.assertIn("[vseg0b]", filt, "裱过的段先裱再装框（vseg→vseg_b→vn）")
        self.assertNotIn("[vseg1b]", filt, "没挂的段绝不裱")
        # 裱在归一画布**之前**（衬底链出现在该段 canvas 装框之前·海报/背景绝不被框进去）
        self.assertLess(filt.index("color=0x1E1B2E"), filt.index("[vn0]"), "衬底必须先裱后装框（海报铺在衬底外·与预览一致）")
        # 不挂 → 与旧版逐字节一致（零回归）
        filt2, _ = screencut.build_multi_concat_filter([(0, 0.0, 4.0), (0, 4.0, 8.0)], [False], canvas)
        self.assertNotIn("0x1E1B2E", filt2, "没挂美化衬底绝不冒衬底色（零回归）")

    def test_beautified_segment_really_renders_backdrop(self):
        # 真 ffmpeg 渲染（7e）：前段挂美化衬底→角上是衬底深色；后段没挂→角上是补边的黑（各归各位）
        import shutil as _sh
        import subprocess as _sp
        import tempfile
        from PIL import Image
        import numpy as np
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("无 ffmpeg")
        tmp = tempfile.mkdtemp(prefix="beautify-gate-")
        try:
            src = os.path.join(tmp, "s.mp4")
            _sp.run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                     "color=c=0x888822:size=1280x720:duration=8:rate=24", "-pix_fmt", "yuv420p", src],
                    check=True, capture_output=True)
            out = os.path.join(tmp, "o.mp4")
            ok = screencut.render_multi_segments(ff, [src],
                                                 [(0, 0.0, 4.0, [{"type": "beautify"}]), (0, 4.0, 8.0)],
                                                 out, [False], {"width": 1440, "height": 2560})
            self.assertTrue(ok, "逐段美化衬底导出必须成功")
            for t, want_bg in ((2.0, True), (6.0, False)):
                fr = os.path.join(tmp, f"f{int(t)}.png")
                _sp.run([ff, "-y", "-loglevel", "error", "-ss", str(t), "-i", out, "-frames:v", "1", "-update", "1", fr],
                        check=True, capture_output=True)
                im = np.array(Image.open(fr).convert("RGB"))
                corner = im[5, 5].tolist()
                if want_bg:
                    self.assertLess(abs(corner[0] - 30) + abs(corner[1] - 27) + abs(corner[2] - 46), 24,
                                    f"t={t} 角上应是衬底深色 0x1E1B2E·实采 {corner}")
                else:
                    self.assertLess(max(corner), 24, f"t={t} 没挂的段角上应是补边黑（绝不被衬底染）·实采 {corner}")
        finally:
            _sh.rmtree(tmp, ignore_errors=True)


class TestOverlayBeautify(unittest.TestCase):
    """画中画小窗级美化衬底（用户 2026-07-22「选中画中画点美化衬底不生效」）：
    叠加层挂 beautify → 装框后把这个小窗自己裱进柔和深色衬底（字面量链保预渲染尺寸严丝合缝·显式裁剪走表达式版）；没挂＝零回归。"""

    def test_chain_has_beautify_only_when_tagged(self):
        ov = {"source": 1, "s": 0, "e": 2, "t": 1, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35, "effects": ["beautify"]}
        f = screencut.build_overlay_chain("[bv]", [ov], 640, 480)
        self.assertIn("color=0x1E1B2E", f, "挂了美化衬底的画中画必须垫衬底深色")
        f2 = screencut.build_overlay_chain("[bv]", [{"source": 1, "s": 0, "e": 2, "t": 1, "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35}], 640, 480)
        self.assertNotIn("0x1E1B2E", f2, "没挂＝绝不出衬底链（零回归）")
        # 预渲染快链同走（圆形+玻璃+衬底）：遮罩尺寸必须与衬底链字面量严丝合缝（保 alphamerge 不炸）
        pre = {"by_overlay": {0: {"mask_in": 2, "glass_in": 3}}, "inputs": {2: {"kind": "mask", "path": "m.png"}, 3: {"kind": "glass", "path": "g.mov"}}}
        f3 = screencut.build_overlay_chain("[bv]", [dict(ov, shape="circle", border="glass")], 640, 480, pre=pre)
        self.assertIn("alphamerge", f3)
        self.assertIn("color=0x1E1B2E", f3, "圆形+玻璃+衬底同走：衬底链必须在（且在 alphamerge 之前·尺寸不变）")
        self.assertLess(f3.index("color=0x1E1B2E"), f3.index("alphamerge"), "衬底必须在贴遮罩之前（尺寸已垫回·alphamerge 尺寸才不炸）")

    def test_overlay_beautify_really_renders(self):
        # 真渲染（7e）：画中画挂美化衬底→框内贴边是衬底深色、框中心是内容、框外是底轨（小窗级裱衬底真烧）
        import shutil as _sh
        import subprocess as _sp
        import tempfile
        from PIL import Image
        import numpy as np
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("无 ffmpeg")
        tmp = tempfile.mkdtemp(prefix="ovbeaut-gate-")
        try:
            base = os.path.join(tmp, "b.mp4")
            cam = os.path.join(tmp, "c.mp4")
            for out, col in ((base, "0x224488"), (cam, "0x888822")):
                _sp.run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                         f"color=c={col}:size=1280x720:duration=4:rate=24", "-pix_fmt", "yuv420p", out],
                        check=True, capture_output=True)
            out = os.path.join(tmp, "o.mp4")
            r = screencut.export_composite([base, cam], out, [(0, 0, 4)],
                                           [{"source": 1, "s": 0, "e": 4, "t": 0, "x": 0.62, "y": 0.30, "w": 0.30, "h": 0.17,
                                             "effects": ["beautify"]}],
                                           canvas={"width": 1440, "height": 2560})
            self.assertTrue(r.get("ok"), f"画中画美化衬底导出必须成功: {r}")
            fr = os.path.join(tmp, "f.png")
            _sp.run([ff, "-y", "-loglevel", "error", "-ss", "2", "-i", out, "-frames:v", "1", "-update", "1", fr],
                    check=True, capture_output=True)
            im = np.array(Image.open(fr).convert("RGB"))
            edge = im[780, 900].tolist()   # 框内贴边（框 x893.. y768..）
            self.assertLess(abs(edge[0] - 30) + abs(edge[1] - 27) + abs(edge[2] - 46), 24,
                            f"框内贴边应是衬底深色 0x1E1B2E·实采 {edge}")
            center = im[985, 1109].tolist()
            self.assertGreater(center[0], 100, f"框中心应是内容色（衬底绝不吃掉内容）·实采 {center}")
        finally:
            _sh.rmtree(tmp, ignore_errors=True)


class TestGlassHighlights(unittest.TestCase):
    def test_glass_border_breathes_inside_video_range(self):
        import re
        from owlagent_engine import screencutfilters as filters

        # 按实际导出滤镜提取高光曲线，检查整周期的亮度上、下界。
        radiance = filters._GLASS_CORE_LUM
        self.assertIn(radiance, filters._glass_rect_f())
        formula = re.fullmatch(r"([\d.]+)\+([\d.]+)\*sin\(([\d.]+)\*T/([\d.]+)\)", radiance)
        self.assertIsNotNone(formula)
        offset, amplitude, radians, period = map(float, formula.groups())
        self.assertGreater(period, 0)
        samples = [offset + amplitude * math.sin(radians * frame / 120) for frame in range(121)]
        self.assertGreaterEqual(min(samples), 16)
        self.assertLessEqual(max(samples), 235)
        self.assertGreater(max(samples) - min(samples), 10)
        self.assertAlmostEqual(samples[0], samples[-1], places=4)


class TestSubtitlePillFilters(unittest.TestCase):
    """用同一条 ASS 轨道绘制字幕、透明底板和侧边线。"""

    def test_geometry_and_colors(self):
        laid = [
            {"start": 500, "end": 2000, "text": "底部句", "look": {"color": "white", "pos": "bottom", "size": "normal"}},
            {"start": 2000, "end": 3500, "text": "顶部句", "look": {"color": "white", "pos": "top", "size": "normal"}},
            {"start": 3500, "end": 5000, "text": "自由句", "look": {"color": "black", "pos": "bottom", "size": "xsmall", "x": 0.5, "y": 0.3}},
        ]
        fs, mv = 116, 614
        import re
        plates = screencut._subtitle_plates(laid, 1440, 2560, fs, mv)
        self.assertEqual(len(plates), 6)
        self.assertIn(r"\1c&H1A130D&\1a&H48&", plates[0])
        self.assertIn(r"\1c&HFFFFFF&\1a&H28&", plates[4])
        self.assertIn("0:00:00.50,0:00:02.00", plates[0])
        for i, expected in enumerate((2560 - mv - .68 * fs, mv + .79 * fs, .3 * 2560)):
            plate, rule = plates[2*i:2*i+2]
            self.assertEqual(plate.split(",", 9)[1:3], rule.split(",", 9)[1:3])
            self.assertIn(r"\1c&H4130EB&", rule)
            x, y = map(int, re.search(r"\\pos\((\d+),(\d+)\)", plate).groups())
            # Read the actual vector extents, independent of the renderer implementation.
            numbers = list(map(int, re.findall(r"\d+", plate.split("}", 1)[1])))
            width, height = max(numbers[::2]), max(numbers[1::2])
            self.assertAlmostEqual(x + width / 2, 720, delta=1)
            self.assertAlmostEqual(y + height / 2, expected, delta=1)
            if i < 2:
                self.assertAlmostEqual(height, fs * 1.8, delta=1)
        self.assertEqual(screencut._subtitle_plates([], 1440, 2560, fs, mv), [])

    def test_short_and_default_plates(self):
        laid = [None, {"start": 0, "end": 90, "text": "短句"}, {"start": 90, "end": 90, "text": "空"}]
        plates = screencut._subtitle_plates(laid, 1920, 1080, 38, 60, color="black", position="top")
        self.assertEqual(len(plates), 2)
        self.assertIn("0:00:00.00,0:00:00.09", plates[0])
        self.assertIn(r"\1c&HFFFFFF&", plates[0])
        self.assertIn(",56)", plates[0])

    def test_burn_really_draws_translucent_pill(self):
        # 真烧录（7e）：红底 + 白字句→衬底像素＝红与黑的混合色（半透明·绝不不透明黑、也绝不没有衬底）
        import shutil as _sh
        import subprocess as _sp
        import tempfile
        from PIL import Image
        import numpy as np
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("无 ffmpeg")
        tmp = tempfile.mkdtemp(prefix="pill-gate-")
        try:
            src = os.path.join(tmp, "v.mp4")
            _sp.run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                     "color=c=0xCC2222:size=1440x2560:duration=3:rate=24", "-pix_fmt", "yuv420p", src],
                    check=True, capture_output=True)
            r = screencut._burn_export_subtitles(src, [{"start": 500, "end": 2500, "text": "衬底验证"}], color="white", position="bottom")
            self.assertTrue(r.get("ok"), f"烧录必须成功: {r}")
            fr = os.path.join(tmp, "f.png")
            _sp.run([ff, "-y", "-loglevel", "error", "-ss", "1.5", "-i", src, "-frames:v", "1", "-update", "1", fr],
                    check=True, capture_output=True)
            im = np.array(Image.open(fr).convert("RGB"))
            # 扫衬底区（底部安全区上沿一带·文字行的下方避开字形）：期望 暗红（红底透过深灰底板）
            found = None
            for y in range(1860, 1960, 4):
                row = im[y]
                cand = [x for x in range(400, 1040) if 60 < row[x][0] < 160 and row[x][1] < 60 and row[x][2] < 60]
                if cand:
                    found = (y, im[y, cand[len(cand)//2]].tolist())
                    break
            self.assertIsNotNone(found, "必须找到半透明衬底像素（红与黑的混合色）")
            px = found[1]
            self.assertGreater(px[0], 60, f"衬底绝不再是死板不透明黑（红要透出来）·实采 {px}")
            self.assertLess(px[0], 170, f"衬底绝不消失（要比纯红底深得多）·实采 {px}")
        finally:
            _sh.rmtree(tmp, ignore_errors=True)


class TestLeadGapBlankSegment(unittest.TestCase):
    """底轨开头空档补黑场段（用户 2026-07-22「LOGO 前面留了 1 秒空白，导出却没留·LOGO 和封面的 LOGO 重复出现」）：
    智能封面把全轨后移 1 秒→底轨第一段从 1 秒开始；引擎从第 0 秒直接拼底轨会把开头空白压掉（封面/LOGO/视频叠在第 0 秒）。
    lead_gap_s>0 时底轨最前补一段等长黑场（封面叠在上面·开头空白真留在成片里）。"""

    def test_lead_gap_keeps_blank_first_second(self):
        import shutil as _sh
        import subprocess as _sp
        import tempfile
        from PIL import Image
        import numpy as np
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("无 ffmpeg")
        tmp = tempfile.mkdtemp(prefix="leadgap-gate-")
        try:
            base = os.path.join(tmp, "b.mp4")
            cover = os.path.join(tmp, "c.png")
            logo = os.path.join(tmp, "l.png")
            _sp.run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                     "color=c=0x224488:size=1280x720:duration=6:rate=24", "-pix_fmt", "yuv420p", base],
                    check=True, capture_output=True)
            _sp.run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                     "color=c=0xCC2222:size=1440x2560:duration=1:rate=1", "-frames:v", "1", "-update", "1", cover],
                    check=True, capture_output=True)
            _sp.run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                     "color=c=0x22CC22:size=200x200:duration=1:rate=1", "-frames:v", "1", "-update", "1", logo],
                    check=True, capture_output=True)
            out = os.path.join(tmp, "o.mp4")
            r = screencut.export_composite([base, cover, logo], out, [(0, 0, 6)], [
                {"source": 1, "s": 0, "e": 1, "t": 0, "x": 0, "y": 0, "w": 1, "h": 1},   # 封面满画布占第 0 秒
                {"source": 2, "s": 0, "e": 5, "t": 1, "x": 0.4, "y": 0.05, "w": 0.2, "h": 0.2},  # LOGO 从第 1 秒起
            ], canvas={"width": 1440, "height": 2560}, image_sources=[1, 2], lead_gap_s=1.0)
            self.assertTrue(r.get("ok"), f"带黑场段的导出必须成功: {r}")
            self.assertEqual((r.get("report") or {}).get("final_s"), 7.0, "成片时长＝底轨 6 秒＋开头空白 1 秒")
            fr0 = os.path.join(tmp, "f0.png")
            fr1 = os.path.join(tmp, "f1.png")
            _sp.run([ff, "-y", "-loglevel", "error", "-ss", "0.5", "-i", out, "-frames:v", "1", "-update", "1", fr0],
                    check=True, capture_output=True)
            _sp.run([ff, "-y", "-loglevel", "error", "-ss", "1.5", "-i", out, "-frames:v", "1", "-update", "1", fr1],
                    check=True, capture_output=True)
            im0 = np.array(Image.open(fr0).convert("RGB"))
            self.assertGreater(im0[1280, 720][0], 150, "第 0 秒中央必须是封面（红）·空白真留在成片里")
            self.assertGreater(im0[200, 800][0], 150, "第 0 秒 LOGO 区也必须是封面（LOGO 绝不出现在封面上·不再俩 LOGO）")
            im1 = np.array(Image.open(fr1).convert("RGB"))
            self.assertGreater(im1[1280, 720][2], 100, "第 1 秒起中央是底轨视频（蓝）")
            self.assertGreater(im1[200, 800][1], 150, "第 1 秒起 LOGO 才出现（绿）")
        finally:
            _sh.rmtree(tmp, ignore_errors=True)

    def test_zero_lead_gap_is_byte_identical(self):
        # lead_gap_s=0（默认）→ 绝不出黑场段（零回归）
        f1, _ = screencut.build_multi_concat_filter([(0, 0.0, 4.0)], [False], {"width": 1280, "height": 720})
        self.assertNotIn("color=c=black:size", f1)


class TestMixSpecExtraction(unittest.TestCase):
    """保留片段混音规格切片+定时混音（用户 2026-07-22「音频轨人声漏识别 / 已删段落字幕残留」双坑同根）：
    被删段落不参与识别、音频轨人声不漏、混出来就是剪辑后时间线。"""

    def test_mix_spec_slices_and_aligns(self):
        import shutil as _sh
        import subprocess as _sp
        import tempfile
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("无 ffmpeg")
        tmp = tempfile.mkdtemp(prefix="mixspec-gate-")
        try:
            a = os.path.join(tmp, "a.mp3")
            b = os.path.join(tmp, "b.mp4")
            _sp.run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=10", a],
                    check=True, capture_output=True)
            _sp.run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=880:duration=10",
                     "-f", "lavfi", "-i", "color=c=black:size=320x240:duration=10:rate=10",
                     "-pix_fmt", "yuv420p", "-shortest", b], check=True, capture_output=True)
            wav = os.path.join(tmp, "m.wav")
            ok = screencut._extract_wav_16k_mono_mix_spec(ff, [a, b], [
                {"source": 0, "s": 2, "e": 5, "t": 0},   # 底轨保留源 2~5 → 时间线 0
                {"source": 1, "s": 4, "e": 6, "t": 3},   # 摄像头保留源 4~6 → 时间线 3
            ], wav)
            self.assertTrue(ok, "按规格切片混音必须成功")
            dur, _a = screencut.probe(ff, wav)
            self.assertAlmostEqual(dur, 5.0, delta=0.15, msg="混音总长＝max(0+3, 3+2)＝5 秒（剪辑后时间线）")
            import struct
            with open(wav, "rb") as audio:
                data = audio.read()[44:]

            def rms_at(sec):
                i = int(sec * 16000) * 2
                chunk = data[i:i + 32000]
                vals = struct.unpack(f"<{len(chunk)//2}h", chunk)
                return (sum(v * v for v in vals) / max(1, len(vals))) ** 0.5
            self.assertGreater(rms_at(1.0), 500, "0~3 秒只有底轨切片的声音（有内容）")
            self.assertGreater(rms_at(4.0), 500, "3~5 秒两路混音（有内容）")
            self.assertLess(rms_at(5.5), 50, "★5 秒之后必须静音——被剪掉的源区间绝不漏进识别")
            # 没音轨的源上的条目被跳过·其余照常
            silent = os.path.join(tmp, "s.mp4")
            _sp.run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                     "color=c=black:size=320x240:duration=5:rate=10", "-pix_fmt", "yuv420p", silent],
                    check=True, capture_output=True)
            wav2 = os.path.join(tmp, "m2.wav")
            ok2 = screencut._extract_wav_16k_mono_mix_spec(ff, [a, silent], [
                {"source": 1, "s": 0, "e": 3, "t": 0},  # 静音源→跳过
                {"source": 0, "s": 0, "e": 2, "t": 1},   # 有声源→照常
            ], wav2)
            self.assertTrue(ok2, "静音源的条目必须被跳过、有声的照常混出")
            # 全部没声 → False（调用方如实 extract_failed·绝不假装混出）
            self.assertFalse(screencut._extract_wav_16k_mono_mix_spec(ff, [silent], [
                {"source": 0, "s": 0, "e": 3, "t": 0}], os.path.join(tmp, "m3.wav")), "全没声→False")
        finally:
            _sh.rmtree(tmp, ignore_errors=True)


class TestBeautifyAlphaPadAndFontRatio(unittest.TestCase):
    """①美化衬底透明衬边（用户 2026-07-23「两侧的灰色背景把背景海报盖住了，应该透过去看到海报」）：
       contain+海报＝衬边透明透出海报（预览海报垫在衬底色之上）；无海报/cover/blur＝深色衬边（预览即深色衬底）。
       ②字幕字号校准（用户 2026-07-23「导出的字比预览小一些」）：思源黑体度量太大·libass 按 0.679 渲染，
       交 libass 的 Fontsize 必须乘 1.472 才和预览一样大。"""

    def test_poster_shows_through_beautify_margin(self):
        import shutil as _sh
        import subprocess as _sp
        import tempfile
        from PIL import Image
        import numpy as np
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("无 ffmpeg")
        tmp = tempfile.mkdtemp(prefix="alphapad-gate-")
        try:
            base = os.path.join(tmp, "b.mp4")
            poster = os.path.join(tmp, "p.png")
            _sp.run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                     "color=c=0x888822:size=1280x720:duration=4:rate=24", "-pix_fmt", "yuv420p", base],
                    check=True, capture_output=True)
            _sp.run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                     "color=c=0xCC2222:size=1440x2560:duration=1:rate=1", "-frames:v", "1", "-update", "1", poster],
                    check=True, capture_output=True)
            out = os.path.join(tmp, "o.mp4")
            r = screencut.export_composite([base, poster], out, [(0, 0, 4, [{"type": "beautify"}])], [],
                                           canvas={"width": 1440, "height": 2560},
                                           image_sources=[1], poster_source=1)
            self.assertTrue(r.get("ok"), f"带海报的衬底导出必须成功: {r}")
            fr = os.path.join(tmp, "f.png")
            _sp.run([ff, "-y", "-loglevel", "error", "-ss", "2", "-i", out, "-frames:v", "1", "-update", "1", fr],
                    check=True, capture_output=True)
            im = np.array(Image.open(fr).convert("RGB"))
            edge = im[1280, 30].tolist()
            self.assertGreater(edge[0], 150, f"★有海报时衬边必须透出海报（红）·绝不再盖深色衬底·实采 {edge}")
            center = im[1280, 720].tolist()
            self.assertGreater(center[0], 100, f"画面中心仍是内容色（缩进不丢内容）·实采 {center}")
            # 无海报对照：衬边仍是衬底深色（预览没海报时就是深色衬底）
            out2 = os.path.join(tmp, "o2.mp4")
            r2 = screencut.export_composite([base], out2, [(0, 0, 4, [{"type": "beautify"}])], [],
                                            canvas={"width": 1440, "height": 2560})
            self.assertTrue(r2.get("ok"))
            fr2 = os.path.join(tmp, "f2.png")
            _sp.run([ff, "-y", "-loglevel", "error", "-ss", "2", "-i", out2, "-frames:v", "1", "-update", "1", fr2],
                    check=True, capture_output=True)
            im2 = np.array(Image.open(fr2).convert("RGB"))
            e2 = im2[1280, 30].tolist()
            self.assertLess(abs(e2[0] - 30) + abs(e2[1] - 26) + abs(e2[2] - 46), 24,
                            f"无海报时衬边仍是衬底深色（与预览深色衬底一致）·实采 {e2}")
        finally:
            _sh.rmtree(tmp, ignore_errors=True)

    def test_chain_uses_alpha_pad_only_with_poster_contain(self):
        # contain+海报→透明衬边（yuva420p+black@0.0）；无海报/cover→深色衬边
        with_poster = screencut.build_multi_concat_filter(
            [(0, 0.0, 4.0, [{"type": "beautify"}])], [False], {"width": 1280, "height": 720, "fit": "contain"},
            poster_input=1)[0]
        self.assertIn("color=black@0.0", with_poster, "contain+海报必须透明衬边（透出海报）")
        self.assertIn("format=yuva420p", with_poster, "透明衬边必须先补 alpha 通道")
        no_poster = screencut.build_multi_concat_filter(
            [(0, 0.0, 4.0, [{"type": "beautify"}])], [False], {"width": 1280, "height": 720, "fit": "contain"})[0]
        self.assertNotIn("color=black@0.0", no_poster, "无海报绝不透明衬边（预览没海报时是深色衬底）")
        cover = screencut.build_multi_concat_filter(
            [(0, 0.0, 4.0, [{"type": "beautify"}])], [False], {"width": 1280, "height": 720, "fit": "cover"})[0]
        self.assertNotIn("color=black@0.0", cover, "cover 铺满无海报·深色衬边")

    def test_subtitle_font_size_calibrated_to_preview(self):
        # 真烧录（7e）：校准后字面必须和预览一样大（校准前 44px 墨迹·校准后 ≈64px @xsmall 60% of 116）
        import shutil as _sh
        import subprocess as _sp
        import tempfile
        from PIL import Image
        import numpy as np
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("无 ffmpeg")
        tmp = tempfile.mkdtemp(prefix="fontratio-gate-")
        try:
            src = os.path.join(tmp, "v.mp4")
            _sp.run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                     "color=c=0x224488:size=1440x2560:duration=3:rate=24", "-pix_fmt", "yuv420p", src],
                    check=True, capture_output=True)
            r = screencut._burn_export_subtitles(
                src, [{"start": 300, "end": 2500, "text": "但使用了两天", "look": {"color": "white", "pos": "bottom", "size": "xsmall"}}],
                color="white", position="bottom")
            self.assertTrue(r.get("ok"), f"烧录必须成功: {r}")
            fr = os.path.join(tmp, "f.png")
            _sp.run([ff, "-y", "-loglevel", "error", "-ss", "1.5", "-i", src, "-frames:v", "1", "-update", "1", fr],
                    check=True, capture_output=True)
            im = np.array(Image.open(fr).convert("RGB")).astype(int)
            white = (im[:, :, 0] > 200) & (im[:, :, 1] > 200) & (im[:, :, 2] > 200)
            ys = np.argwhere(white).T[0]
            ink_h = int(ys.max()) - int(ys.min()) + 1
            self.assertGreater(ink_h, 55, f"★校准后字面必须和预览一样大（校准前只有 44px·实采 {ink_h}px）")
            self.assertLess(ink_h, 90, f"校准也绝不能过量（实采 {ink_h}px）")
            # 常量钉死（防回潮）
            self.assertAlmostEqual(screencut._ASS_FONT_SIZE_RATIO, 1.472, places=3)
        finally:
            _sh.rmtree(tmp, ignore_errors=True)


class TestOverlayCropThroughExportComposite(unittest.TestCase):
    """在线裁剪过的图片画中画导出必须真裁（用户 2026-07-23「被在线裁剪过的图片，导出的时候显示的还是完整图片」）：
    病根＝export_composite 归一叠加层时漏带 crop 字段（build_overlay_chain 收不到→永远整幅）。钉死归一层带 crop + 真渲染裁出正确区域。"""

    def test_export_composite_keeps_crop_and_really_crops(self):
        import shutil as _sh
        import subprocess as _sp
        import tempfile
        from PIL import Image
        import numpy as np
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("无 ffmpeg")
        tmp = tempfile.mkdtemp(prefix="ovcrop-gate-")
        try:
            base = os.path.join(tmp, "b.mp4")
            img = os.path.join(tmp, "i.png")
            _sp.run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                     "color=c=0x224488:size=1280x720:duration=4:rate=24", "-pix_fmt", "yuv420p", base],
                    check=True, capture_output=True)
            im = Image.new("RGB", (400, 400))
            px = im.load()
            for y in range(400):
                for x in range(400):
                    if x < 200 and y < 200:
                        px[x, y] = (220, 40, 40)
                    elif x >= 200 and y < 200:
                        px[x, y] = (40, 200, 40)
                    elif x < 200 and y >= 200:
                        px[x, y] = (40, 40, 220)
                    else:
                        px[x, y] = (220, 220, 40)
            im.save(img)
            out = os.path.join(tmp, "o.mp4")
            r = screencut.export_composite([base, img], out, [(0, 0, 4)], [
                {"source": 1, "s": 0, "e": 4, "t": 0, "x": 0.6, "y": 0.05, "w": 0.3, "h": 0.3,
                 "crop": {"x": 0.0, "y": 0.0, "w": 0.5, "h": 0.5}},  # 在线裁剪：只要左上 1/4（红）
            ], canvas={"width": 1440, "height": 2560}, image_sources=[1])
            self.assertTrue(r.get("ok"), f"带裁剪的导出必须成功: {r}")
            # 报表里 crop 必须带着（归一层不再丢）
            ov = (r.get("report") or {}).get("overlays") or []
            self.assertTrue(ov and ov[0].get("crop"), "★归一后的叠加层必须带 crop（病根：归一层漏带→导出永远完整图）")
            fr = os.path.join(tmp, "f.png")
            _sp.run([ff, "-y", "-loglevel", "error", "-ss", "2", "-i", out, "-frames:v", "1", "-update", "1", fr],
                    check=True, capture_output=True)
            f = np.array(Image.open(fr).convert("RGB"))
            center = f[512, 1080].tolist()
            self.assertGreater(center[0], 180, f"★小窗中心必须是裁剪区（红）·实采 {center}（绿/蓝/黄＝还在显示完整图）")
            self.assertLess(center[1], 90, f"裁剪区是红（绿通道必须低）·实采 {center}")
        finally:
            _sh.rmtree(tmp, ignore_errors=True)


class TestNormalizeCuesSlotDedup(unittest.TestCase):
    """同槽叠字收口（用户 2026-07-23「字幕顺序会变，显示的和预览播放的还是有所不同」）：
    预览同一槽位同一时刻只显示最早那句（后来者在前句放完前不露头）；导出与预览同规则——
    同槽后来者起点压到前句结尾之后（被整句盖住的丢弃），绝不两句同槽叠烧。"""

    def test_same_slot_later_cue_clipped_or_dropped(self):
        cues = screencut.normalize_export_cues([
            {"start": 1.0, "end": 5.0, "text": "先来的"},
            {"start": 3.0, "end": 7.0, "text": "后来的"},
        ])
        self.assertEqual(len(cues), 2, "不同时间段的部分要留住（只是不叠烧）")
        self.assertEqual(cues[1]["start"], 5000, "后来的起点必须压到前一句结尾（预览同规则）")
        self.assertEqual(cues[1]["end"], 7000)
        # 整句被盖住 → 丢弃
        cues2 = screencut.normalize_export_cues([
            {"start": 1.0, "end": 9.0, "text": "长句"},
            {"start": 3.0, "end": 6.0, "text": "被盖住的"},
        ])
        self.assertEqual(len(cues2), 1, "整句被前一句盖住的必须丢弃（预览里根本不露头）")
        # 不同槽（底/顶）互不影响
        cues3 = screencut.normalize_export_cues([
            {"start": 1.0, "end": 9.0, "text": "底部句"},
            {"start": 3.0, "end": 6.0, "text": "顶部句", "style": {"color": "white", "pos": "top"}},
        ])
        self.assertEqual(len(cues3), 2, "不同槽（底/顶）绝不互相压")
        self.assertEqual(cues3[1]["start"], 3000)
        # 自由位与底部档互不影响
        cues4 = screencut.normalize_export_cues([
            {"start": 1.0, "end": 9.0, "text": "底部句"},
            {"start": 3.0, "end": 6.0, "text": "自由句", "style": {"color": "white", "pos": "bottom", "x": 0.5, "y": 0.3}},
        ])
        self.assertEqual(len(cues4), 2, "自由位是独立槽位·不被底部档压")
        # 零回归：本来就不叠的 cue 一字不动
        cues5 = screencut.normalize_export_cues([
            {"start": 1.0, "end": 3.0, "text": "一"},
            {"start": 3.0, "end": 5.0, "text": "二"},
        ])
        self.assertEqual([(c["start"], c["end"]) for c in cues5], [(1000, 3000), (3000, 5000)], "不叠的 cue 分毫不动")


class TestAudioTrackFade(unittest.TestCase):
    """纯音频轨首尾淡入淡出（用户「导出与预览一致」补齐）：挂 fade 的配音/配乐声音必须 afade 同步淡（与底轨同一时长式）。"""

    def test_audio_track_fade_uses_afade(self):
        filt, _maps, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 8.0)], [], [True, True], {"width": 640, "height": 480},
            audios=[{"source": 1, "s": 0, "e": 6, "t": 0, "fade": True}])
        self.assertTrue(has_audio)
        self.assertIn("afade=t=in:st=0:d=0.600", filt, "挂 fade 的纯音频轨必须 afade 淡入（与底轨同一时长式）")
        self.assertIn("afade=t=out:st=5.400:d=0.600", filt, "afade 淡出必须落在片尾窗口")
        filt2, _, _ = screencut.build_composite_filter(
            [(0, 0.0, 8.0)], [], [True, True], {"width": 640, "height": 480},
            audios=[{"source": 1, "s": 0, "e": 6, "t": 0}])
        self.assertNotIn("afade", filt2, "没挂 fade 绝不淡（零回归）")
        # 变速+淡出：淡出窗口按变速后时长
        filt3, _, _ = screencut.build_composite_filter(
            [(0, 0.0, 8.0)], [], [True, True], {"width": 640, "height": 480},
            audios=[{"source": 1, "s": 0, "e": 6, "t": 0, "rate": 2.0, "fade": True}])
        self.assertIn("afade=t=out:st=2.400:d=0.600", filt3, "变速后淡出窗口必须按变速后时长（6÷2−0.6）")


class TestOverlayFxSpeedSharpenFade(unittest.TestCase):
    """画中画变速/锐化/淡入淡出（用户 2026-07-23「画中画效果也要所见即所得」）：
    引擎链必须按倍率缩放素材区间（setpts÷rate·原声 atempo）、挂锐化走 unsharp、挂淡入淡出走 fade·时长与底轨同式。"""

    def test_chain_has_rate_setpts_sharpen_fade(self):
        ov = {"source": 1, "s": 0, "e": 6, "t": 1, "x": 0.6, "y": 0.05, "w": 0.3, "h": 0.3,
              "rate": 2.0, "effects": ["sharpen", "fade"]}
        f = screencut.build_overlay_chain("[bv]", [ov], 640, 480)
        self.assertIn("(PTS-STARTPTS)/2.000000", f, "变速必须按倍率压缩素材时间轴（setpts÷rate）")
        self.assertIn("unsharp=", f, "挂锐化必须走 unsharp（与底轨同一串）")
        self.assertIn("fade=t=in:st=0:d=0.600", f, "挂淡入淡出必须走 fade（与底轨同一时长式）")
        self.assertIn("between(t,1.000,4.000)", f, "变速 2× 后 enable 窗口必须缩到 3 秒（素材 6s÷2）")
        # 零回归：没挂没变速 → 一条多余滤镜都不加
        f2 = screencut.build_overlay_chain("[bv]", [{"source": 1, "s": 0, "e": 2, "t": 1, "x": 0.6, "y": 0.05, "w": 0.3, "h": 0.3}], 640, 480)
        self.assertNotIn("unsharp", f2)
        self.assertNotIn("fade=t=", f2)
        self.assertIn("setpts=PTS-STARTPTS+1.000/TB", f2, "没变速必须维持原 setpts 形式（零回归）")
        self.assertNotIn("(PTS-STARTPTS)/2.000000", f2, "没变速绝不按倍率缩放（零回归）")

    def test_audio_gets_atempo_with_rate(self):
        # 带声叠加层变速：声音必须 atempo 同步变速（声画对齐）
        filt, _maps, has_audio = screencut.build_composite_filter(
            [(0, 0.0, 8.0)], [{"source": 1, "s": 0, "e": 6, "t": 0, "x": 0.6, "y": 0.05, "w": 0.3, "h": 0.3, "rate": 2.0}],
            [True, True], {"width": 640, "height": 480})
        self.assertTrue(has_audio)
        self.assertIn("atempo=2.000000", filt, "变速叠加层的原声必须 atempo 同步变速")
        # 纯音频轨变速同样 atempo
        filt2, _, _ = screencut.build_composite_filter(
            [(0, 0.0, 8.0)], [], [True, True], {"width": 640, "height": 480},
            audios=[{"source": 1, "s": 0, "e": 6, "t": 0, "rate": 0.5}])
        self.assertIn("atempo=0.500000", filt2, "纯音频轨变速也必须 atempo")

    def test_pip_sound_fades_with_fade_effect(self):
        # 画中画挂淡入淡出：它自己的原声也必须 afade（画面淡了·声音不能还满格·用户 2026-07-23 一致性补齐）
        filt, _maps, _ = screencut.build_composite_filter(
            [(0, 0.0, 8.0)],
            [{"source": 1, "s": 0, "e": 4, "t": 0, "x": 0.6, "y": 0.05, "w": 0.3, "h": 0.3, "effects": ["fade"]}],
            [True, True], {"width": 640, "height": 480})
        self.assertIn("afade=t=in:st=0:d=0.600", filt, "画中画挂 fade：它的原声必须 afade 淡入")
        self.assertIn("afade=t=out:st=3.400:d=0.600", filt, "画中画原声淡出必须落在它的片尾窗口")

    def test_overlay_rate_helper(self):
        self.assertEqual(screencut._overlay_rate({"rate": 2.0}), 2.0)
        self.assertEqual(screencut._overlay_rate({"rate": 0.5}), 0.5)
        self.assertEqual(screencut._overlay_rate({}), 1.0, "缺省原速（零回归）")
        self.assertEqual(screencut._overlay_rate({"rate": "abc"}), 1.0, "脏值原速")
        self.assertEqual(screencut._overlay_rate({"rate": 99}), 4.0, "夹到 4 倍上限")
        self.assertEqual(screencut._overlay_rate({"rate": 0.01}), 0.25, "夹到 0.25 下限")


if __name__ == "__main__":
    unittest.main()
