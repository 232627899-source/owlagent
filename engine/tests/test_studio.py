# -*- coding: utf-8 -*-
"""门禁（智能录屏创作系统 · C1–C8 纯核心）：studio.py 的行为规格测试。

对齐《技术开发文档》第 9/11 章与《产品需求文档》第 9 章，只测**纯函数核心**
（不联模型）：EDL 解析/安全校验/空闲降级(C3)、字幕断行排版/SRT·VTT/ASR 段落派生
时间轴(C2)、封面/海报提示词与品牌注入(C1/C8)、海报"中央耐脏"校验(C8)、解说逐句
同步规划(C6)、多模态对齐表、旧工程背景归一化(8.6 兼容)、抽帧计划、能力成熟度诚实矩阵。

铁律映射：
  · §9.2/9.3 EDL：强 JSON schema、总删除比例上限、保护片段不可删、越界即判不合格；解析失败绝不编造。
  · §11 字幕排版：每行字数/最多行数/最短停留/下 2/3 安全区；本地 ASR 无词级时间戳→逐句时间为诚实派生。
  · §7.8/§11 海报：中央覆盖区低对比"耐脏"校验，强主体判不合格。
  · §7.7 解说：以字幕时长为目标逐句对齐，误差 ≤ 120ms，套不进则建议微调该句时长（绝不谎报已对齐）。
  · §13 品牌：深蓝 #163A7A/#1E4A92、金 #F2B91F(<10%)、口号；复用 brandstyle.image_clause 不另造一套。
纯函数/模块级状态；每个用例自管 brandstyle 注入与复位。
"""
import ast
import builtins
import inspect
import json
import unittest

from owlagent_engine import brandstyle
from owlagent_engine import studio
from owlagent_engine import studiosub


_BRAND_CFG = {
    "enabled": True,
    "colors": {"deep": "#163A7A", "brand": "#1E4A92", "gold": "#F2B91F"},
    "fonts": {"zh": "微软雅黑", "en": "Montserrat"},
    "tone": "稳重专业、值得信赖",
    "forbidden": ["低俗", "山寨感"],
}


class TestConstants(unittest.TestCase):
    def test_brand_vi_constants(self):
        # §13 品牌 VI 硬编码基线，供品牌未启用时兜底。
        self.assertEqual(studio.BRAND_DEEP_BLUE, "#163A7A")
        self.assertEqual(studio.BRAND_BLUE, "#1E4A92")
        self.assertEqual(studio.BRAND_GOLD, "#F2B91F")
        self.assertIn("把品牌交给内行", studio.BRAND_SLOGAN)
        self.assertEqual(studio.BRAND_NAME, "OwlAgent")

    def test_frame_sizes_both_aspects(self):
        for aspect in ("16:9", "9:16"):
            self.assertIn(aspect, studio.COVER_SIZE)
            self.assertIn(aspect, studio.POSTER_SIZE)
            w, h = studio.COVER_SIZE[aspect].split("x")
            self.assertTrue(int(w) > 0 and int(h) > 0)
        # 横屏更宽、竖屏更高
        self.assertGreater(*[int(x) for x in studio.COVER_SIZE["16:9"].split("x")])
        self.assertLess(*[int(x) for x in studio.COVER_SIZE["9:16"].split("x")])

    def test_edl_schema_shape(self):
        sch = studio.EDL_SCHEMA
        self.assertEqual(sch["type"], "object")
        self.assertIn("segments", sch["required"])
        items = sch["properties"]["segments"]["items"]
        self.assertEqual(set(items["required"]), {"segId", "start", "end", "action"})
        self.assertEqual(
            set(items["properties"]["action"]["enum"]),
            {"keep", "cut", "speed", "highlight", "chapter"},
        )


# ── 画面比例任意化（用户 2026-07-18：配图/图生视频按钮加 1:1 与自定义 W:H 比例）──
class TestAspectRatio(unittest.TestCase):
    def test_parse_aspect_valid_and_fallback(self):
        self.assertEqual(studio.parse_aspect("16:9"), (16, 9))
        self.assertEqual(studio.parse_aspect("9:16"), (9, 16))
        self.assertEqual(studio.parse_aspect("1:1"), (1, 1))
        self.assertEqual(studio.parse_aspect(" 7 : 3 "), (7, 3), "两侧/冒号旁空白要容忍")
        # 空 / 非法 / 含 0 一律回退横屏 16:9（绝不返回 0 或负数·供尺寸换算安全用）
        for bad in ("", "abc", "16-9", "0:5", "5:0", "-1:2", "1:2:3", None):
            self.assertEqual(studio.parse_aspect(bad), (16, 9), f"{bad!r} 应回退 16:9")

    def test_size_for_aspect_presets_byte_identical(self):
        # 两个既有预设逐字节零回归——与封面档完全一致
        self.assertEqual(studio.size_for_aspect("16:9"), studio.COVER_SIZE["16:9"])
        self.assertEqual(studio.size_for_aspect("9:16"), studio.COVER_SIZE["9:16"])
        self.assertEqual(studio.size_for_aspect("16:9"), "1280x720")
        self.assertEqual(studio.size_for_aspect("9:16"), "720x1280")

    def test_size_for_aspect_square_and_custom(self):
        self.assertEqual(studio.size_for_aspect("1:1"), "1280x1280", "方形：长边 1280、正方")
        # 自定义横向 7:3：长边 1280、短边 round(1280*3/7)=549→取偶 548
        self.assertEqual(studio.size_for_aspect("7:3"), "1280x548")
        # 自定义纵向 3:7：镜像
        self.assertEqual(studio.size_for_aspect("3:7"), "548x1280")
        # 自定义 4:5（竖）：短边 round(1280*4/5)=1024
        self.assertEqual(studio.size_for_aspect("4:5"), "1024x1280")

    def test_size_for_aspect_always_even_positive(self):
        for a in ("1:1", "7:3", "3:7", "4:5", "21:9", "2:3", "1:3", "11:7"):
            w, h = (int(x) for x in studio.size_for_aspect(a).split("x"))
            self.assertTrue(w > 0 and h > 0, f"{a} 尺寸必须正")
            self.assertEqual(w % 2, 0, f"{a} 宽必须偶数")
            self.assertEqual(h % 2, 0, f"{a} 高必须偶数")
            self.assertTrue(max(w, h) == 1280, f"{a} 长边固定 1280")

    def test_aspect_word_presets_unchanged_plus_square_custom(self):
        self.assertEqual(studio._aspect_word("16:9"), "横屏 16:9", "既有横屏词不变")
        self.assertEqual(studio._aspect_word("9:16"), "竖屏 9:16", "既有竖屏词不变")
        self.assertEqual(studio._aspect_word("1:1"), "方形 1:1")
        self.assertEqual(studio._aspect_word("7:3"), "横屏 7:3")
        self.assertEqual(studio._aspect_word("3:7"), "竖屏 3:7")

    def test_illustration_keeps_subject_and_direction_before_boilerplate(self):
        caption = "A blue robot at a charging station"
        prompt = studio.build_illustrate_prompt(caption, "16:9", "室内背景")
        self.assertTrue(prompt.startswith(caption))
        self.assertEqual(prompt.count("室内背景"), 1)
        self.assertLess(prompt.index("室内背景"), 60)

    def test_build_illustrate_prompt_square_says_square(self):
        p = studio.build_illustrate_prompt("一只在草地上奔跑的狗", "1:1")
        self.assertIn("方形", p, "方形比例的配图提示词要说方形构图")
        self.assertNotIn("横屏构图", p, "1:1 不该说横屏构图")
        # 既有两档朝向词一字不改（零回归）
        self.assertIn("横屏构图", studio.build_illustrate_prompt("x", "16:9"))
        self.assertIn("竖屏构图", studio.build_illustrate_prompt("x", "9:16"))


# ───────────────────────── C3 智能剪辑：EDL 解析 ─────────────────────────
class TestParseEdl(unittest.TestCase):
    def test_clean_object(self):
        out = studio.parse_edl('{"segments":[{"segId":"a","start":0,"end":100,"action":"keep"}]}')
        self.assertNotIn("error", out)
        self.assertEqual(len(out["segments"]), 1)

    def test_strips_code_fence(self):
        raw = "```json\n{\"segments\":[{\"segId\":\"a\",\"start\":0,\"end\":50,\"action\":\"cut\",\"reason\":\"静默\"}]}\n```"
        out = studio.parse_edl(raw)
        self.assertEqual(out["segments"][0]["action"], "cut")

    def test_extracts_from_surrounding_prose(self):
        raw = "好的，这是剪辑方案：\n{\"segments\": [{\"segId\":\"s1\",\"start\":0,\"end\":10,\"action\":\"highlight\"}]}\n以上。"
        out = studio.parse_edl(raw)
        self.assertEqual(out["segments"][0]["action"], "highlight")

    def test_bare_array_wrapped(self):
        out = studio.parse_edl('[{"segId":"a","start":0,"end":100,"action":"keep"}]')
        self.assertEqual(len(out["segments"]), 1)

    def test_garbage_returns_error_never_fabricates(self):
        out = studio.parse_edl("模型今天不想干活，什么也没给你")
        self.assertEqual(out["segments"], [])
        self.assertIn("error", out)


# ───────────────────────── C3 智能剪辑：EDL 安全校验 ─────────────────────────
class TestValidateEdl(unittest.TestCase):
    def test_valid_passes_and_computes_cut_ratio(self):
        segs = [
            {"segId": "a", "start": 0, "end": 4000, "action": "keep"},
            {"segId": "b", "start": 4000, "end": 6000, "action": "cut", "reason": "静默"},
        ]
        r = studio.validate_edl(segs, total_ms=10000, max_cut_ratio=0.6)
        self.assertTrue(r["ok"], r.get("errors"))
        self.assertAlmostEqual(r["cut_ratio"], 0.2, places=3)  # 2000 / 10000

    def test_cut_ratio_over_limit_fails(self):
        segs = [{"segId": "a", "start": 0, "end": 8000, "action": "cut"}]
        r = studio.validate_edl(segs, total_ms=10000, max_cut_ratio=0.6)
        self.assertFalse(r["ok"])
        self.assertTrue(any("删除比例" in e or "cut_ratio" in e for e in r["errors"]))

    def test_out_of_bounds_fails(self):
        r = studio.validate_edl(
            [{"segId": "a", "start": 5000, "end": 20000, "action": "cut"}],
            total_ms=10000,
        )
        self.assertFalse(r["ok"])

    def test_start_ge_end_fails(self):
        r = studio.validate_edl(
            [{"segId": "a", "start": 5000, "end": 5000, "action": "cut"}],
            total_ms=10000,
        )
        self.assertFalse(r["ok"])

    def test_overlapping_cuts_fail(self):
        segs = [
            {"segId": "a", "start": 0, "end": 3000, "action": "cut"},
            {"segId": "b", "start": 2000, "end": 4000, "action": "cut"},
        ]
        r = studio.validate_edl(segs, total_ms=10000)
        self.assertFalse(r["ok"])

    def test_cut_over_locked_range_fails(self):
        segs = [{"segId": "a", "start": 1000, "end": 3000, "action": "cut"}]
        r = studio.validate_edl(segs, total_ms=10000, locked_ranges=[(2000, 2500)])
        self.assertFalse(r["ok"])
        self.assertTrue(any("保护" in e or "locked" in e for e in r["errors"]))

    def test_unknown_action_fails(self):
        r = studio.validate_edl(
            [{"segId": "a", "start": 0, "end": 100, "action": "teleport"}],
            total_ms=10000,
        )
        self.assertFalse(r["ok"])

    def test_speed_factor_must_be_positive(self):
        r = studio.validate_edl(
            [{"segId": "a", "start": 0, "end": 100, "action": "speed", "factor": 0}],
            total_ms=10000,
        )
        self.assertFalse(r["ok"])

    def test_empty_segments_ok_no_edits(self):
        r = studio.validate_edl([], total_ms=10000)
        self.assertTrue(r["ok"])
        self.assertEqual(r["cut_ratio"], 0.0)


# ─────────────────── C3 降级：按光标空闲段自动剪辑 ───────────────────
class TestIdleAutoEdl(unittest.TestCase):
    def test_gap_becomes_cut(self):
        # 0..1000 有操作，之后静默到 6000 才又有操作 → 中间约 5s 空闲被剪
        tele = [{"t": 0}, {"t": 500}, {"t": 1000}, {"t": 6000}, {"t": 6200}]
        r = studio.idle_auto_edl(tele, total_ms=8000, min_idle_ms=3000)
        cuts = [s for s in r["segments"] if s["action"] == "cut"]
        self.assertEqual(len(cuts), 1)
        self.assertGreaterEqual(cuts[0]["start"], 1000)
        self.assertLessEqual(cuts[0]["end"], 6000)

    def test_no_idle_no_cut(self):
        tele = [{"t": i} for i in range(0, 8000, 500)]
        r = studio.idle_auto_edl(tele, total_ms=8000, min_idle_ms=3000)
        self.assertEqual([s for s in r["segments"] if s["action"] == "cut"], [])


# ─────────────────── C3 降级末档：按语音时间轴剪停顿 ───────────────────
class TestSilenceAutoEdl(unittest.TestCase):
    def _asr(self, spans):
        return [{"t": st, "kind": "asr", "text": "…", "end": en} for st, en in spans]

    def test_interior_gap_becomes_cut(self):
        # 两句旁白：0..2000 和 8000..10000，中间 6s 无人说话 → 剪掉句间那段
        align = self._asr([(0, 2000), (8000, 10000)])
        r = studio.silence_auto_edl(align, total_ms=10000, min_silence_ms=4000)
        cuts = [s for s in r["segments"] if s["action"] == "cut"]
        self.assertEqual(len(cuts), 1)
        self.assertEqual(cuts[0]["start"], 2000)
        self.assertEqual(cuts[0]["end"], 8000)

    def test_never_trims_head_or_tail(self):
        # 首句从 5000 才开始（片头 5s 没旁白）、尾句 8000 结束到片尾 20000（片尾 12s 没旁白）
        # → 这两段是可能没配旁白的演示画面，绝不能剪；只有句间没有长间隔时应一段都不剪
        align = self._asr([(5000, 6000), (6500, 8000)])
        r = studio.silence_auto_edl(align, total_ms=20000, min_silence_ms=4000)
        self.assertEqual([s for s in r["segments"] if s["action"] == "cut"], [])

    def test_short_gap_not_cut(self):
        # 句间只空 1s（< 阈值）→ 不剪
        align = self._asr([(0, 2000), (3000, 5000)])
        r = studio.silence_auto_edl(align, total_ms=5000, min_silence_ms=4000)
        self.assertEqual([s for s in r["segments"] if s["action"] == "cut"], [])

    def test_less_than_two_sentences_empty(self):
        # 只有一句旁白 → 无从判断"句间"，返回空、绝不硬造
        align = self._asr([(1000, 3000)])
        r = studio.silence_auto_edl(align, total_ms=10000, min_silence_ms=4000)
        self.assertEqual(r["segments"], [])

    def test_no_asr_rows_empty(self):
        # 对齐表里只有画面帧/字幕、没有语音行 → 没有语音时间轴，返回空
        align = [{"t": 0, "kind": "frame", "desc": "x"}, {"t": 3000, "kind": "subtitle", "text": "y"}]
        r = studio.silence_auto_edl(align, total_ms=10000, min_silence_ms=4000)
        self.assertEqual(r["segments"], [])

    def test_overlapping_speech_merged_no_false_gap(self):
        # 三段语音有重叠(0..3000 与 2000..4000)，合并后其实一直在说话到 4000；
        # 4000..9000 才是真停顿 → 只剪这一段，不因重叠缝隙误判
        align = self._asr([(0, 3000), (2000, 4000), (9000, 11000)])
        r = studio.silence_auto_edl(align, total_ms=11000, min_silence_ms=4000)
        cuts = [s for s in r["segments"] if s["action"] == "cut"]
        self.assertEqual(len(cuts), 1)
        self.assertEqual(cuts[0]["start"], 4000)
        self.assertEqual(cuts[0]["end"], 9000)


# ─────────────── 剪辑决策 → 合成底轨片段（cut→keep 补集·毫秒→秒）───────────────
class TestEdlToBaseSegments(unittest.TestCase):
    """把校验后的 EDL（cut 域·毫秒）折算成 export_composite 的底轨片段（keep 补集·source 索引·秒）。
    这是一键成片『剪辑决策 → 可导出底轨』的单一真相源，纯几何、必须诚实（绝不产空片、绝不错位）。"""

    def test_no_cut_is_full_passthrough(self):
        # 全是 keep（没有一段 cut）→ 整段原片直通
        segs = [{"start": 0, "end": 6000, "action": "keep"}]
        self.assertEqual(studio.edl_to_base_segments(segs, 6000), [[0, 0.0, 6.0]])

    def test_single_cut_becomes_two_keeps(self):
        # 剪掉 [2000,4000] → 保留 [0,2000] 和 [4000,6000] 两段（毫秒→秒）
        segs = [{"start": 2000, "end": 4000, "action": "cut"}]
        self.assertEqual(studio.edl_to_base_segments(segs, 6000), [[0, 0.0, 2.0], [0, 4.0, 6.0]])

    def test_head_cut_drops_leading(self):
        # 剪掉片头 [0,1500] → 只留 [1500,5000]
        segs = [{"start": 0, "end": 1500, "action": "cut"}]
        self.assertEqual(studio.edl_to_base_segments(segs, 5000), [[0, 1.5, 5.0]])

    def test_tail_cut_drops_trailing(self):
        # 剪掉片尾 [4000,5000] → 只留 [0,4000]
        segs = [{"start": 4000, "end": 5000, "action": "cut"}]
        self.assertEqual(studio.edl_to_base_segments(segs, 5000), [[0, 0.0, 4.0]])

    def test_adjacent_cuts_merge_before_complement(self):
        # 相邻/重叠的 cut 先合并再取补集，不产出零长或错位段
        segs = [{"start": 1000, "end": 2000, "action": "cut"},
                {"start": 2000, "end": 3000, "action": "cut"}]
        self.assertEqual(studio.edl_to_base_segments(segs, 6000), [[0, 0.0, 1.0], [0, 3.0, 6.0]])

    def test_keep_and_speed_actions_do_not_remove(self):
        # 只有 cut 才从底轨移除；keep/speed/highlight/chapter 一律不剪（v1 底轨只做 trim+concat）
        segs = [{"start": 0, "end": 2000, "action": "keep"},
                {"start": 2000, "end": 3000, "action": "speed", "factor": 2},
                {"start": 3000, "end": 4000, "action": "cut"},
                {"start": 4000, "end": 6000, "action": "highlight"}]
        self.assertEqual(studio.edl_to_base_segments(segs, 6000), [[0, 0.0, 3.0], [0, 4.0, 6.0]])

    def test_source_index_is_applied(self):
        segs = [{"start": 1000, "end": 2000, "action": "cut"}]
        base = studio.edl_to_base_segments(segs, 5000, source=3)
        self.assertTrue(all(s[0] == 3 for s in base))

    def test_full_cut_yields_empty_not_fake_clip(self):
        # 极端：整段都被剪（补集为空）→ 返回 []（上层据此保留原片直通，绝不产出空片）
        segs = [{"start": 0, "end": 5000, "action": "cut"}]
        self.assertEqual(studio.edl_to_base_segments(segs, 5000), [])

    def test_zero_total_is_empty(self):
        self.assertEqual(studio.edl_to_base_segments([{"start": 0, "end": 1, "action": "cut"}], 0), [])

    def test_out_of_bounds_cut_clamped(self):
        # cut 越界（end 超总时长）→ 夹紧到 [0,total]，补集不越界
        segs = [{"start": 3000, "end": 99999, "action": "cut"}]
        self.assertEqual(studio.edl_to_base_segments(segs, 5000), [[0, 0.0, 3.0]])

    def test_dirty_segments_are_ignored_not_crash(self):
        # 脏段（缺 start/end、非 dict）安全跳过，绝不抛
        segs = [None, {"action": "cut"}, {"start": "x", "end": "y", "action": "cut"},
                {"start": 2000, "end": 3000, "action": "cut"}]
        self.assertEqual(studio.edl_to_base_segments(segs, 6000), [[0, 0.0, 2.0], [0, 3.0, 6.0]])


class TestRemapCuesToOutput(unittest.TestCase):
    """把「源时间」字幕（毫秒）按底轨保留段重映射到「成片压缩后时间」（毫秒）。
    剪辑一旦剪掉废段，字幕必须跟着平移对齐，否则整体错位——这是一键成片字幕不飘的单一真相源，纯几何、必须诚实。"""

    def test_passthrough_maps_one_to_one(self):
        # 没剪任何段（整段直通）→ 字幕时间原样不动
        base = [[0, 0.0, 6.0]]
        cues = [{"start": 1000, "end": 2000, "text": "第一句"},
                {"start": 3000, "end": 4000, "text": "第二句"}]
        self.assertEqual(studio.remap_cues_to_output(cues, base),
                         [{"start": 1000, "end": 2000, "text": "第一句"},
                          {"start": 3000, "end": 4000, "text": "第二句"}])

    def test_cut_shifts_later_cues_earlier(self):
        # 剪掉 [2000,4000] → 底轨 [[0,0,2],[0,4,6]]；剪点之后的字幕整体前移剪掉的时长
        base = [[0, 0.0, 2.0], [0, 4.0, 6.0]]
        cues = [{"start": 500, "end": 1500, "text": "前"},
                {"start": 4500, "end": 5500, "text": "后"}]
        self.assertEqual(studio.remap_cues_to_output(cues, base),
                         [{"start": 500, "end": 1500, "text": "前"},
                          {"start": 2500, "end": 3500, "text": "后"}])

    def test_cue_fully_inside_cut_is_dropped(self):
        # 整条字幕都落在被剪掉的 [2000,4000] 里 → 自然丢弃，绝不硬塞
        base = [[0, 0.0, 2.0], [0, 4.0, 6.0]]
        cues = [{"start": 2500, "end": 3500, "text": "被剪掉的解说"}]
        self.assertEqual(studio.remap_cues_to_output(cues, base), [])

    def test_cue_straddling_cut_is_split(self):
        # 横跨剪辑点的字幕按保留段拆成两条、各自平移到成片位置（文本一字不改）
        base = [[0, 0.0, 2.0], [0, 4.0, 6.0]]
        cues = [{"start": 1500, "end": 4500, "text": "跨越"}]
        self.assertEqual(studio.remap_cues_to_output(cues, base),
                         [{"start": 1500, "end": 2000, "text": "跨越"},
                          {"start": 2000, "end": 2500, "text": "跨越"}])

    def test_empty_base_yields_empty(self):
        # 底轨为空（整段被剪光）→ 无处可放字幕，返回 []
        self.assertEqual(studio.remap_cues_to_output([{"start": 0, "end": 1000, "text": "x"}], []), [])

    def test_output_sorted_by_start(self):
        base = [[0, 0.0, 6.0]]
        cues = [{"start": 3000, "end": 4000, "text": "后"},
                {"start": 1000, "end": 2000, "text": "先"}]
        out = studio.remap_cues_to_output(cues, base)
        self.assertEqual([c["start"] for c in out], [1000, 3000])

    def test_blank_text_cue_dropped_and_trimmed(self):
        base = [[0, 0.0, 6.0]]
        cues = [{"start": 1000, "end": 2000, "text": "   "},
                {"start": 3000, "end": 4000, "text": "  留白裁掉  "}]
        self.assertEqual(studio.remap_cues_to_output(cues, base),
                         [{"start": 3000, "end": 4000, "text": "留白裁掉"}])

    def test_dirty_inputs_are_safe(self):
        # 脏 cue（非 dict / 缺键 / 非数）与脏底轨段安全跳过，绝不抛
        base = [None, [0], [0, "a", "b"], [0, 0.0, 2.0]]
        cues = [None, {"text": "无时间"}, {"start": "x", "end": "y", "text": "坏"},
                {"start": 500, "end": 1500, "text": "好"}]
        self.assertEqual(studio.remap_cues_to_output(cues, base),
                         [{"start": 500, "end": 1500, "text": "好"}])


# ───────────────────────── C2 智能字幕 ─────────────────────────
class TestSubtitleLayout(unittest.TestCase):
    def test_short_ends_stay_with_their_clause_in_portrait(self):
        for text, parts in [
            ("取出托盘，向后退出货位。", ["取出托盘，", "向后退出货位。"]),
            ("货叉抬起托盘，整托退出。", ["货叉抬起托盘，", "整托退出。"]),
            ("一二三四五六七八九十甲", ["一二三四五六", "七八九十甲"]),
        ]:
            cues = studio.one_line_cues({"start": 120, "end": 3360, "text": text}, 10)
            self.assertEqual([c["text"] for c in cues], parts)
            self.assertEqual(cues[0]["start"], 120)
            self.assertEqual(cues[-1]["end"], 3360)
            self.assertGreaterEqual(min(c["end"] - c["start"] for c in cues), 1200)
            self.assertEqual(cues[0]["end"], cues[1]["start"])

    def test_rebalancing_does_not_join_numbers_or_split_model_ids(self):
        for token in ["1.25 米", "90–1600mm", "JS-F1400-SSC-03", "1.5m/s", "1750×1020×1850mm"]:
            text = f"确认{token}，再把托盘放回原位。"
            parts = studio.split_text_to_lines(text, 10)
            self.assertIn(token, "|".join(parts))
            self.assertEqual("".join(parts), text)
        self.assertEqual(studio.split_text_to_lines("  甲  乙\n丙", 10), ["甲 乙 丙"])

    def test_split_cjk_by_cpl(self):
        lines = studio.split_text_to_lines("这是一段很长的中文字幕需要换行显示", max_cpl=8)
        self.assertTrue(all(len(x) <= 8 for x in lines))
        self.assertEqual("".join(lines), "这是一段很长的中文字幕需要换行显示")

    def test_split_does_not_break_ascii_word(self):
        lines = studio.split_text_to_lines("启用 OwlAgent 智能创作", max_cpl=6)
        self.assertTrue(any("OwlAgent" in x for x in lines))
        self.assertTrue(all("OwlAgen" != x[:7] or "OwlAgent" in x for x in lines))

    def test_min_dwell_extends_short_cue(self):
        cues = [{"start": 0, "end": 300, "text": "太短"}]
        out = studio.layout_subtitles(cues, min_dwell_ms=1200)
        self.assertGreaterEqual(out[0]["end"] - out[0]["start"], 1200)

    def test_min_dwell_clamped_by_next_cue(self):
        cues = [
            {"start": 0, "end": 300, "text": "一"},
            {"start": 800, "end": 2000, "text": "二"},
        ]
        out = studio.layout_subtitles(cues, min_dwell_ms=1200)
        self.assertLessEqual(out[0]["end"], 800)  # 不与下一条重叠

    def test_position_lower_center_safe_zone(self):
        out = studio.layout_subtitles([{"start": 0, "end": 2000, "text": "字幕"}])
        st = out[0]["style"]
        self.assertEqual(st["align"], "center")
        self.assertAlmostEqual(st["x"], 50, delta=1)
        self.assertGreaterEqual(st["y"], 66)  # 下 2/3
        self.assertLessEqual(st["y"], 95)

    def test_flat_cap_splits_into_one_line_cues(self):
        # 用户 2026-07-18：每个字幕只显示一行、一行放不下的切成多条顺序显示（不再断成 2 行塞一条）。
        cues = [{"start": 0, "end": 3000, "text": "一二三四五六七八九十一二三四五六七八九十一二三"}]
        out = studio.layout_subtitles(cues, max_cpl=6)
        self.assertGreater(len(out), 1, "一行放不下必须切成多条 cue")
        self.assertTrue(all(len(c["lines"]) == 1 for c in out), "每条 cue 只能有一行")
        self.assertTrue(all(len(c["text"]) <= 6 for c in out), "每条不超过一行字数上限")
        self.assertEqual("".join(c["text"] for c in out), "一二三四五六七八九十一二三四五六七八九十一二三", "切分绝不丢字")
        for a, b in zip(out, out[1:]):
            self.assertLessEqual(a["end"], b["start"], "各段时间首尾相接、不重叠")
        # 末段覆盖到原 cue 结尾；若末段偏短·最短驻留会把它顺势延长（后面没有别的字幕来卡它）。
        self.assertGreaterEqual(out[-1]["end"], 3000, "末段结尾不早于原 cue 结尾")

    def test_authoring_keeps_whole_sentence_one_cue(self):
        # 没给画布 / 没给 max_cpl（供前端建可编辑字幕轨）→ 保持整句一条（切分交给预览/导出时按当时画布做·所见即所得）。
        long = "这是一段很长的中文字幕需要切成好几段每段只显示一行才行"
        out = studio.layout_subtitles([{"start": 0, "end": 3000, "text": long}])
        self.assertEqual(len(out), 1, "建轨阶段整句一条·不预切")
        self.assertEqual(out[0]["text"], long)

    def test_orientation_aware_split_portrait_vs_landscape(self):
        # 同一句：竖版（9:16·一行约 10 字）切成多条、横版（16:9·一行约 32 字）放得下一条——横竖版自适应。
        long = "这是一段很长的中文字幕需要切成好几段每段只显示一行才行"
        portrait = studio.layout_subtitles([{"start": 0, "end": 3000, "text": long}], canvas={"width": 720, "height": 1280})
        landscape = studio.layout_subtitles([{"start": 0, "end": 3000, "text": long}], canvas={"width": 1280, "height": 720})
        self.assertGreater(len(portrait), 1, "竖版一行放不下·必须切成多条")
        self.assertEqual(len(landscape), 1, "横版一行放得下·不切")
        self.assertTrue(all(len(c["lines"]) == 1 for c in portrait), "竖版每条也只一行")

    def test_max_cpl_for_canvas_formula(self):
        # 横竖版 + 字号 → 每行字数（分辨率无关·只认宽高比与字号）；脏输入安全退默认、绝不算出 0。
        self.assertEqual(studio.max_cpl_for_canvas(1280, 720, 100), 32)
        self.assertEqual(studio.max_cpl_for_canvas(720, 1280, 100), 10)
        self.assertEqual(studio.max_cpl_for_canvas(1920, 1080, 100), 32, "同比例不同分辨率结果一致")
        self.assertEqual(studio.max_cpl_for_canvas(9, 16, 100), 10, "直接给比例也当宽高用")
        self.assertGreater(studio.max_cpl_for_canvas(720, 1280, 60), studio.max_cpl_for_canvas(720, 1280, 140),
                           "字号越大·一行放得越少")
        self.assertEqual(studio.max_cpl_for_canvas(0, 0, 100), studio.DEFAULT_MAX_CPL)
        self.assertEqual(studio.max_cpl_for_canvas("x", None, 100), studio.DEFAULT_MAX_CPL)

    def test_one_line_cues_never_breaks_word_and_keeps_look(self):
        # 英文单词整体不拆（绝不出现结尾把一个词劈成两段）；逐句外观 look / 来源 source 原样带过。
        cue = {"start": 0, "end": 2000, "text": "启用 OwlAgent 智能创作 platform",
               "look": {"color": "yellow", "pos": "top", "size": "large"}, "source": "asr"}
        out = studio.one_line_cues(cue, 6)
        self.assertTrue(any("OwlAgent" in c["text"] for c in out), "OwlAgent 必须整体保留")
        self.assertTrue(all("OwlAgen" != c["text"][:7] or "OwlAgent" in c["text"] for c in out), "绝不劈成 OwlAgen/t")
        self.assertTrue(all(c.get("look") == cue["look"] for c in out), "逐句外观必须原样带过")
        self.assertTrue(all(c.get("source") == "asr" for c in out), "来源必须原样带过")


class TestSubtitleFreeTransform(unittest.TestCase):
    """用户 2026-07-18：字幕可在预览里**拖动位置**、拖**四角缩放大小**——自由位置(x/y 归一中心) + 自由缩放(scale)。
    这些自由变换只有走**原生 ASS** 的 \\pos/\\fscx 才摆得准（SRT+subtitles 滤镜的 \\pos 不生效·真 ffmpeg 实测确认）。
    单一可信来源：前端预览、后端烧录都过 normalize_subtitle_look / subtitle_effective_pct 这一套，绝不各判各的。"""

    def test_normalize_free_position_pair_passthrough(self):
        # x/y 成对且有限 → 原样带上（供 \pos 到帧像素中心）
        nl = studio.normalize_subtitle_look({"x": 0.25, "y": 0.75})
        self.assertAlmostEqual(nl["x"], 0.25)
        self.assertAlmostEqual(nl["y"], 0.75)

    def test_normalize_free_position_requires_pair(self):
        # 只给 x 不给 y（缺一个）→ 都不认（不算自由定位·回到档位定位·零回归）
        nl = studio.normalize_subtitle_look({"x": 0.25})
        self.assertNotIn("x", nl)
        self.assertNotIn("y", nl)

    def test_normalize_free_position_clamped_to_frame(self):
        # 拖出画面外 → 夹回 0..1（绝不摆到画外看不见）
        nl = studio.normalize_subtitle_look({"x": -3, "y": 9})
        self.assertEqual(nl["x"], 0.0)
        self.assertEqual(nl["y"], 1.0)

    def test_normalize_scale_clamped_and_dropped(self):
        # scale 夹到 0.1..10；<=0 或 NaN/inf → 不认（不是自由缩放·走档位字号）
        self.assertEqual(studio.normalize_subtitle_look({"scale": 99})["scale"], 10.0)
        self.assertEqual(studio.normalize_subtitle_look({"scale": 0.001})["scale"], 0.1)
        self.assertNotIn("scale", studio.normalize_subtitle_look({"scale": 0}))
        self.assertNotIn("scale", studio.normalize_subtitle_look({"scale": -1}))
        self.assertNotIn("scale", studio.normalize_subtitle_look({"scale": float("nan")}))
        self.assertNotIn("scale", studio.normalize_subtitle_look({"scale": float("inf")}))

    def test_normalize_dirty_axes_fall_back_but_keep_free(self):
        # 认不得的颜色/位置/字号安全退默认，同时自由变换仍保留（各轴独立·互不牵连）
        nl = studio.normalize_subtitle_look({"color": "紫", "pos": "斜", "size": "巨", "x": 0.5, "y": 0.5, "scale": 1.5})
        self.assertEqual((nl["color"], nl["pos"], nl["size"]), ("white", "bottom", "normal"))
        self.assertAlmostEqual(nl["x"], 0.5)
        self.assertAlmostEqual(nl["scale"], 1.5)

    def test_effective_pct_scale_overrides_size_tier(self):
        # 有效字号：拖过四角有 scale → round(scale×100)（覆盖档位）；否则吃档位表
        self.assertEqual(studio.subtitle_effective_pct({"size": "large"}), 140)
        self.assertEqual(studio.subtitle_effective_pct({"size": "xsmall"}), 60)
        self.assertEqual(studio.subtitle_effective_pct({"scale": 1.8}), 180)
        self.assertEqual(studio.subtitle_effective_pct({"size": "large", "scale": 2.0}), 200, "自由缩放覆盖档位")
        self.assertEqual(studio.subtitle_effective_pct(None), 100)

    def test_is_default_look_false_when_free_transform_present(self):
        # 全默认外观（白/底/常规·没拖过）→ True（不带标签·零回归）；拖过位置或大小 → False（必须带外观进 ASS）
        self.assertTrue(studio.is_default_look(None))
        self.assertTrue(studio.is_default_look({"color": "white", "pos": "bottom", "size": "normal"}))
        self.assertFalse(studio.is_default_look({"x": 0.5, "y": 0.5}), "拖过位置就不是默认")
        self.assertFalse(studio.is_default_look({"scale": 1.5}), "拖过大小就不是默认")
        self.assertFalse(studio.is_default_look({"color": "yellow"}))

    def test_ms_to_ass_timestamp_centiseconds(self):
        self.assertEqual(studio.ms_to_ass_ts(0), "0:00:00.00")
        self.assertEqual(studio.ms_to_ass_ts(2000), "0:00:02.00")
        self.assertEqual(studio.ms_to_ass_ts(6500), "0:00:06.50")
        self.assertEqual(studio.ms_to_ass_ts(3661230), "1:01:01.23")
        self.assertEqual(studio.ms_to_ass_ts(-5), "0:00:00.00", "负数夹 0")

    def test_cue_override_default_look_is_slot_only(self):
        # 显式默认外观 → 只有 {\an2}（底部锚点·无字号/颜色段）
        self.assertEqual(studio.cue_ass_override({"color": "white", "pos": "bottom", "size": "normal"}, 1280, 720),
                         r"{\an2}")

    def test_cue_override_slot_top_large_yellow(self):
        # 档位：顶部 + 大字 + 黄 → {\an8}{\fscx140\fscy140\1c…\3c…}（\an 独占首块·外观另起一块）
        ov = studio.cue_ass_override({"color": "yellow", "pos": "top", "size": "large"}, 1280, 720)
        self.assertEqual(ov, r"{\an8}{\fscx140\fscy140\1c&H00FFFF\3c&H000000}")

    def test_cue_override_free_pos_maps_to_frame_pixels(self):
        # 自由位置 → {\an5\pos(px,py)}：归一中心 × 画幅、四舍五入到整像素（\an5 居中锚点）
        self.assertEqual(studio.cue_ass_override({"x": 0.25, "y": 0.25}, 1280, 720), r"{\an5\pos(320,180)}")

    def test_cue_override_free_pos_plus_scale_plus_color(self):
        # 自由位置 + 自由放大 + 换色 → 位置块 + 外观块都在
        ov = studio.cue_ass_override({"x": 0.75, "y": 0.75, "scale": 1.8, "color": "yellow"}, 1280, 720)
        self.assertEqual(ov, r"{\an5\pos(960,540)}{\fscx180\fscy180\1c&H00FFFF\3c&H000000}")

    def test_cues_to_ass_playres_is_true_frame_size(self):
        # PlayResX/Y = 成片真实画幅（自由位置的归一中心 × 它才得真像素坐标·免缩放漂移）
        ass = studio.cues_to_ass([], width=1280, height=720, font="Noto Sans SC", font_size=32, margin_v=40)
        self.assertIn("PlayResX: 1280", ass)
        self.assertIn("PlayResY: 720", ass)
        self.assertIn("ScriptType: v4.00+", ass)

    def test_cues_to_ass_bad_dims_fall_back_1080p(self):
        ass = studio.cues_to_ass([], width=0, height=-5, font="Noto Sans SC", font_size=32, margin_v=40)
        self.assertIn("PlayResX: 1920", ass)
        self.assertIn("PlayResY: 1080", ass)

    def test_cues_to_ass_default_cue_has_no_override(self):
        # 没 look 的 cue（整片默认外观）→ 不带任何覆盖标签·就吃 Style Default（与旧 force_style 逐字一致·零回归）
        ass = studio.cues_to_ass([{"start": 0, "end": 2000, "text": "DEFAULT"}],
                                 width=1280, height=720, font="Noto Sans SC", font_size=32, margin_v=40)
        self.assertIn("Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,DEFAULT", ass)
        self.assertNotIn(r"\an", ass, "默认 cue 绝不带内联标签")

    def test_cues_to_ass_free_and_slot_cues_carry_overrides(self):
        cues = [
            {"start": 0, "end": 2000, "text": "TOP", "look": {"color": "yellow", "pos": "top", "size": "large"}},
            {"start": 2000, "end": 4000, "text": "FREE", "look": {"x": 0.25, "y": 0.25}},
        ]
        ass = studio.cues_to_ass(cues, width=1280, height=720, font="Noto Sans SC", font_size=32, margin_v=40)
        self.assertIn(r"{\an8}{\fscx140\fscy140\1c&H00FFFF\3c&H000000}TOP", ass)
        self.assertIn(r"{\an5\pos(320,180)}FREE", ass)

    def test_cues_to_ass_escapes_braces_and_newlines(self):
        # 正文里的 {} 会被误当覆盖标签定界符 → 换成全角同形字；残留换行折成空格（每条只一行）
        ass = studio.cues_to_ass([{"start": 0, "end": 1000, "text": "a{b}c\nd"}],
                                 width=1280, height=720, font="Noto Sans SC", font_size=32, margin_v=40)
        self.assertIn("a｛b｝c d", ass)
        self.assertNotIn("a{b}c", ass)

    def test_layout_split_honors_effective_scale(self):
        # 所见即所得：同一句同一横版画面，拖大到 200% → 一行放得少 → 切成多条；不放大 → 一行放得下不切。
        text = "一二三四五六七八九十一二三四五六七八九十一二三四"  # 24 字
        canvas = {"width": 1280, "height": 720}
        plain = studio.layout_subtitles([{"start": 0, "end": 3000, "text": text}], canvas=canvas)
        big = studio.layout_subtitles([{"start": 0, "end": 3000, "text": text, "look": {"scale": 2.0}}], canvas=canvas)
        self.assertEqual(len(plain), 1, "常规字号一行放得下·不切")
        self.assertGreater(len(big), 1, "放大到 200% 一行放不下·必须切成多条")
        self.assertTrue(all(len(c["lines"]) == 1 for c in big), "切出来每条也只一行")
        self.assertEqual("".join(c["text"] for c in big), text, "切分绝不丢字")
        self.assertTrue(all(c.get("look") == {"scale": 2.0} for c in big), "自由缩放 look 原样带过每一段")


class TestCuesFromAsr(unittest.TestCase):
    def test_single_sentence_keeps_asr_source(self):
        segs = [{"start": 0, "end": 2000, "text": "你好世界"}]
        cues = studio.cues_from_asr_segments(segs)
        self.assertEqual(cues[0]["source"], "asr")
        self.assertEqual(cues[0]["start"], 0)
        self.assertEqual(cues[0]["end"], 2000)

    def test_multi_sentence_derives_timing_honestly(self):
        # 一个 4s 的 ASR 段含两句 → 逐句时间按字数比例诚实派生，标注 source=asr-derived
        segs = [{"start": 0, "end": 4000, "text": "第一句。第二句更长一些。"}]
        cues = studio.cues_from_asr_segments(segs)
        self.assertEqual(len(cues), 2)
        self.assertTrue(all(c["source"] == "asr-derived" for c in cues))
        self.assertEqual(cues[0]["start"], 0)
        self.assertEqual(cues[-1]["end"], 4000)
        self.assertLessEqual(cues[0]["end"], cues[1]["start"])


class TestSubtitleCorrection(unittest.TestCase):
    """2.8 智能字幕·视觉纠错：纯函数（提示 / 解析 / 回填）+ 逐行对应协议（对不上 / 空 → 退原文，绝不错位、绝不瞎改）。"""

    def test_frame_reference_dedup_skip_empty_and_limit(self):
        frames = [
            {"t": 0, "desc": "打开 Kubernetes 部署页面"},
            {"t": 500, "desc": ""},               # 空描述跳过
            {"t": 900, "desc": "打开 Kubernetes 部署页面"},  # 重复去掉
            "not-a-dict",                          # 非法项跳过
            {"t": 1200, "desc": "点击 保存 按钮"},
        ]
        refs = studio.frame_reference_texts(frames)
        self.assertEqual(refs, ["打开 Kubernetes 部署页面", "点击 保存 按钮"])
        # 限量：超过 limit 截断
        many = [{"t": i, "desc": f"画面{i}"} for i in range(200)]
        self.assertEqual(len(studio.frame_reference_texts(many, limit=10)), 10)

    def test_build_system_includes_reference_or_says_none(self):
        s = studio.build_subtitle_correction_system(["Kubernetes 部署页", "保存 按钮"])
        self.assertIn("Kubernetes 部署页", s)
        self.assertIn("画面参考", s)
        s0 = studio.build_subtitle_correction_system([])
        self.assertIn("无画面信息", s0)  # 没参考也明确「原样返回」，不让模型乱改

    def test_lines_payload_one_line_per_cue_flattens_newlines(self):
        payload = studio.subtitle_lines_payload(["第一句", "第二\n句带换行", "第三句"])
        self.assertEqual(payload.split("\n"), ["第一句", "第二 句带换行", "第三句"])

    def test_parse_exact_n_lines(self):
        got = studio.parse_subtitle_corrections("甲\n乙\n丙", 3)
        self.assertEqual(got, ["甲", "乙", "丙"])

    def test_parse_trailing_blank_trimmed_but_count_must_match(self):
        # 模型常以 \n 收尾——只去尾部空行后仍须恰好 n 行
        self.assertEqual(studio.parse_subtitle_corrections("甲\n乙\n", 2), ["甲", "乙"])

    def test_parse_mismatch_returns_none(self):
        self.assertIsNone(studio.parse_subtitle_corrections("甲\n乙\n丙", 2))  # 多一行
        self.assertIsNone(studio.parse_subtitle_corrections("甲", 2))          # 少一行
        self.assertIsNone(studio.parse_subtitle_corrections("", 2))            # 空
        self.assertIsNone(studio.parse_subtitle_corrections("甲\n乙", 0))       # n<=0

    def test_apply_only_changes_differing_lines_and_counts(self):
        cues = [
            {"start": 0, "end": 1000, "text": "库伯耐提斯很好用", "lines": ["库伯耐提斯很好用"], "source": "asr"},
            {"start": 1000, "end": 2000, "text": "这句没错", "source": "asr"},
        ]
        new, changed = studio.apply_subtitle_corrections(cues, ["Kubernetes很好用", "这句没错"])
        self.assertEqual(changed, 1)
        self.assertEqual(new[0]["text"], "Kubernetes很好用")
        self.assertNotIn("lines", new[0])           # 文本变了，lines 缓存清掉交排版重断行
        self.assertEqual(new[0]["start"], 0)         # 时间绝不动
        self.assertEqual(new[0]["end"], 1000)
        self.assertEqual(new[1]["text"], "这句没错")  # 未变的原样

    def test_apply_empty_correction_keeps_original_uncounted(self):
        cues = [{"start": 0, "end": 1000, "text": "原文"}]
        new, changed = studio.apply_subtitle_corrections(cues, ["   "])  # 空 → 保留原文，不计
        self.assertEqual(changed, 0)
        self.assertEqual(new[0]["text"], "原文")

    def test_apply_length_mismatch_returns_original(self):
        cues = [{"start": 0, "end": 1000, "text": "A"}, {"start": 1000, "end": 2000, "text": "B"}]
        new, changed = studio.apply_subtitle_corrections(cues, ["A"])  # 长度不一致
        self.assertEqual(changed, 0)
        self.assertEqual([c["text"] for c in new], ["A", "B"])

    def test_end_to_end_with_fake_model(self):
        """模拟对话模型：读画面参考 + 逐行字幕 → 逐行对应纠错 → 回填。时间轴与句数一分不动。"""
        cues = studio.cues_from_asr_segments([
            {"start": 0, "end": 1500, "text": "先打开库伯耐提斯的控制台"},
            {"start": 1500, "end": 3000, "text": "然后点击部署"},
        ])
        frame_texts = studio.frame_reference_texts([{"t": 100, "desc": "Kubernetes 控制台首页，有 部署 按钮"}])

        def fake_model(system: str, user: str) -> str:
            # 断言：画面参考进了 system、逐行字幕进了 user
            assert "Kubernetes" in system
            lines = user.split("\n")
            assert len(lines) == 2
            return "先打开Kubernetes的控制台\n然后点击部署"

        system = studio.build_subtitle_correction_system(frame_texts)
        payload = studio.subtitle_lines_payload([c["text"] for c in cues])
        parsed = studio.parse_subtitle_corrections(fake_model(system, payload), len(cues))
        new, changed = studio.apply_subtitle_corrections(cues, parsed)
        self.assertEqual(changed, 1)
        self.assertEqual(new[0]["text"], "先打开Kubernetes的控制台")
        self.assertEqual(len(new), 2)                 # 句数不变
        self.assertEqual(new[0]["start"], cues[0]["start"])
        self.assertEqual(new[-1]["end"], cues[-1]["end"])


class TestSrtVtt(unittest.TestCase):
    def test_ms_to_srt_ts(self):
        self.assertEqual(studio.ms_to_srt_ts(3661000 + 250), "01:01:01,250")

    def test_srt_roundtrip(self):
        cues = [
            {"start": 1000, "end": 3000, "lines": ["第一条"]},
            {"start": 3500, "end": 5000, "lines": ["第二条", "换行"]},
        ]
        srt = studio.cues_to_srt(cues)
        self.assertIn("00:00:01,000 --> 00:00:03,000", srt)
        back = studio.parse_srt(srt)
        self.assertEqual(len(back), 2)
        self.assertEqual(back[0]["start"], 1000)
        self.assertEqual(back[1]["end"], 5000)
        self.assertIn("换行", back[1]["text"])

    def test_vtt_header(self):
        vtt = studio.cues_to_vtt([{"start": 0, "end": 1000, "lines": ["hi"]}])
        self.assertTrue(vtt.startswith("WEBVTT"))
        self.assertIn("00:00:00.000 --> 00:00:01.000", vtt)


# ───────────────────────── C1/C8 提示词与品牌注入 ─────────────────────────
class TestPrompts(unittest.TestCase):
    def tearDown(self):
        brandstyle.set_brand_style(None)

    def test_cover_prompt_default_vi_when_brand_off(self):
        brandstyle.set_brand_style(None)
        p = studio.build_cover_prompt(title="产品演示", summary="讲解A功能", frame_desc="操作界面", aspect="9:16")
        self.assertIn("产品演示", p)
        self.assertIn(studio.BRAND_DEEP_BLUE, p)  # 品牌关也要有 OwlAgent VI 基线
        self.assertIn(studio.BRAND_GOLD, p)
        self.assertIn("竖", p)  # 竖屏构图提示

    def test_cover_prompt_reuses_image_clause_when_brand_on(self):
        brandstyle.set_brand_style(_BRAND_CFG)
        p = studio.build_cover_prompt(title="T", summary="S", frame_desc="F", aspect="16:9")
        self.assertIn("【品牌规范】", p)  # 复用 brandstyle.image_clause，不另造

    def test_cover_prompt_account_ref_and_brief_user(self):
        # 剪辑器智能封面（用户 2026-07-20「再参考知识库/记忆」）：build_cover_prompt 带 account_ref＝创意方向融进提示词（空串零回归）；
        #   build_cover_brief_user 把全部字幕/讲解 + 账号要点拼给对话模型；COVER_BRIEF_SYSTEM 走与海报同一「标题+创意方向」两行协议。
        brandstyle.set_brand_style(None)
        p = studio.build_cover_prompt(title="T", summary="S", frame_desc="F", aspect="16:9", account_ref="深蓝科技质感")
        self.assertIn("深蓝科技质感", p, "创意方向要融进封面生图提示词")
        self.assertIn("创意方向", p)
        p0 = studio.build_cover_prompt(title="T", summary="S", frame_desc="F", aspect="16:9")
        self.assertNotIn("画面创意方向（结合本账号", p0, "空 account_ref 零回归（不出现创意方向段）")
        u = studio.build_cover_brief_user("主题", "第一句 第二句", "画面", "账号要点ABC", "9:16")
        self.assertIn("第一句 第二句", u)
        self.assertIn("账号要点ABC", u)
        self.assertIn("竖", u)
        self.assertIn("封面", studio.COVER_BRIEF_SYSTEM)
        self.assertIn("标题：", studio.COVER_BRIEF_SYSTEM)
        self.assertIn("创意方向：", studio.COVER_BRIEF_SYSTEM)
        # 提炼输出仍走海报同一个两行解析器（同一协议·同一逻辑只留一处）
        t, d = studio.parse_poster_brief("标题：三分钟看懂新品\n创意方向：深蓝质感")
        self.assertEqual(t, "三分钟看懂新品")
        self.assertEqual(d, "深蓝质感")

    def test_poster_prompt_center_clean_and_edges(self):
        brandstyle.set_brand_style(None)
        p = studio.build_poster_prompt(title="教学", summary="要点", frame_desc="代码", aspect="9:16")
        self.assertTrue("中央" in p and ("低对比" in p or "耐脏" in p or "简洁" in p))
        self.assertIn("边缘", p)
        self.assertIn("LOGO", p)  # 竖版顶部为 LOGO/口号预留

    def test_poster_prompt_portrait_title_on_top(self):
        # 用户 2026-07-18：海报标题直接让生图大模型画进带标题的背景（撤掉「不画标题·另叠清晰大字」那套·实测另叠效果差：排版乱、字过大、有灰底纹）。
        #   竖版海报标题靠上（居中或居左）——竖版提示词必须把主标题放到「靠上」，且带上标题本身。
        brandstyle.set_brand_style(None)
        p = studio.build_poster_prompt(title="季度复盘要点", summary="", frame_desc="", aspect="9:16")
        self.assertIn("季度复盘要点", p, "竖版海报提示词应带上主标题文字")
        self.assertIn("靠上", p, "竖版标题应放画面靠上")
        self.assertTrue("居中" in p and "靠左" in p, "竖版标题靠上·居中或靠左皆可")

    def test_poster_prompt_custom_takes_priority(self):
        # 用户：按钮下方自填提示词「完全按照这个提示词来自定义背景海报」——custom 必须进提示词、且放在最前、标注最高优先。
        brandstyle.set_brand_style(None)
        custom = "极简暖橙色调、左上角留出大标题、右下角一只猫头鹰剪影"
        p = studio.build_poster_prompt(title="主题", summary="", frame_desc="", aspect="16:9", custom=custom)
        self.assertIn(custom, p, "自定义提示词必须原样进入生图提示词")
        self.assertIn("最高优先", p, "自定义提示词要被标注为最高优先")
        # custom 出现在标准构图规则之前（放最前）
        self.assertLess(p.index(custom), p.index("背景海报"), "自定义提示词应放在标准构图规则之前")
        # 即便完全自定义，「中央供视频覆盖」这条背景衬底硬约束仍保留（诚实：它是背景，中央要能被视频盖住）
        self.assertIn("中央", p)

    def test_poster_prompt_no_custom_unchanged_shape(self):
        # 不填自定义提示词时，提示词不含「用户明确要求」这段（零回归·老路径原样）。
        brandstyle.set_brand_style(None)
        p = studio.build_poster_prompt(title="主题", summary="", frame_desc="", aspect="16:9")
        self.assertNotIn("用户明确要求", p)
        self.assertNotIn("最高优先", p)

    def test_poster_prompt_account_ref_woven_in(self):
        # 用户 2026-07-17「像对话窗口一样参考知识库/记忆/技能」：account_ref（提炼出的创意方向）必须进提示词，
        #   放在 custom 之后、构图铁律之前，且明确"不违背用户要求与构图铁律"。
        brandstyle.set_brand_style(None)
        ar = "深蓝科技底色、四角电路光纹、暖橙点睛、稳重专业气质"
        p = studio.build_poster_prompt(title="主题", summary="", frame_desc="", aspect="16:9", account_ref=ar)
        self.assertIn(ar, p, "创意方向必须原样进入生图提示词")
        self.assertIn("结合本账号资料的创意方向", p)
        self.assertLess(p.index(ar), p.index("背景海报"), "创意方向应放在标准构图规则之前")
        # 融入而非凌驾：明确要求不违背用户要求与构图铁律
        self.assertTrue("不违背" in p and "构图铁律" in p, "创意方向须声明不违背用户要求与构图铁律")

    def test_poster_prompt_account_ref_after_custom(self):
        # custom（用户明确要求）优先级最高、排最前；account_ref（创意方向）排其后。
        brandstyle.set_brand_style(None)
        custom = "左上角大标题、右下角猫头鹰剪影"
        ar = "科技深蓝配色"
        p = studio.build_poster_prompt(title="主题", summary="", frame_desc="", aspect="16:9", custom=custom, account_ref=ar)
        self.assertLess(p.index(custom), p.index(ar), "用户明确要求应排在创意方向之前（custom 最高优先）")

    def test_poster_prompt_no_account_ref_unchanged_shape(self):
        # 不给创意方向时，提示词不含「结合本账号资料的创意方向」这段（零回归·老路径原样）。
        brandstyle.set_brand_style(None)
        p = studio.build_poster_prompt(title="主题", summary="", frame_desc="", aspect="16:9")
        self.assertNotIn("结合本账号资料的创意方向", p)

    def test_poster_prompt_bounds_long_summary_in_image_prompt(self):
        # 用户 2026-07-17：前端把「所有字幕全文」当 summary 交上来（让 AI 总结）——生图提示词本身只用其开头一小段（≤200 字）·防臃肿/跑偏。
        brandstyle.set_brand_style(None)
        long_summary = "字幕" * 500  # 1000 字的整段字幕全文
        p = studio.build_poster_prompt(title="主题", summary=long_summary, frame_desc="", aspect="16:9")
        self.assertNotIn(long_summary, p, "整段字幕全文绝不原样塞进生图提示词（防臃肿/跑偏）")
        # 模板本身不含「字幕」二字，故摘要处正好保留开头 200 字＝100 个「字幕」，不多不少。
        self.assertEqual(p.count("字幕"), 100, "生图提示词的摘要只保留开头 200 字（100 个「字幕」）")
        # 短摘要原样保留（零回归·不误伤正常短摘要）。
        p2 = studio.build_poster_prompt(title="主题", summary="要点三条", frame_desc="", aspect="16:9")
        self.assertIn("要点三条", p2)

    def test_poster_brief_user_carries_full_long_summary(self):
        # 用户 2026-07-17「把所有字幕总结后交 AI」：交给对话模型总结那步（build_poster_brief_user）必须带上**完整字幕全文**（模型读完再提炼），绝不截断。
        long_summary = "".join(f"第{i}句讲了一个要点。" for i in range(300))  # ~ 数千字整段字幕
        u = studio.build_poster_brief_user(
            title="主题", summary=long_summary, frame_desc="", custom="", context="", aspect="16:9",
        )
        self.assertIn(long_summary, u, "整段字幕全文必须完整交给对话模型（把所有字幕交给 AI 总结·不截断）")

    def test_poster_brief_user_carries_all_fields(self):
        # build_poster_brief_user（纯函数）：把视频信息 + 账号要点拼成让对话模型提炼创意方向的 user 消息。
        u = studio.build_poster_brief_user(
            title="季度复盘", summary="三大增长点", frame_desc="折线图", custom="暖色调",
            context="本账号主打企业级 SaaS，客户是中大型制造业", aspect="16:9",
        )
        self.assertIn("季度复盘", u)
        self.assertIn("三大增长点", u)
        self.assertIn("折线图", u)
        self.assertIn("暖色调", u)
        self.assertIn("企业级 SaaS", u)  # 账号要点原样带上供模型取舍

    def test_poster_brief_user_skips_empty(self):
        # 各字段为空自动略过（不产生空标签）。
        u = studio.build_poster_brief_user(title="主题", summary="", frame_desc="", custom="", context="", aspect="16:9")
        self.assertIn("主题", u)
        self.assertNotIn("内容摘要", u)
        self.assertNotIn("代表画面语义", u)
        self.assertNotIn("用户对海报的明确要求", u)
        self.assertNotIn("资料要点", u)

    def test_poster_brief_system_constraints(self):
        # 系统提示（艺术总监）核心约束：做背景海报、中央留白供视频覆盖、绝不编造账号没有的事实。
        s = studio.POSTER_BRIEF_SYSTEM
        self.assertIn("背景海报", s)
        self.assertTrue("中央" in s and ("留白" in s or "覆盖" in s), "须声明中央留白供视频覆盖")
        self.assertTrue("绝不编造" in s or "不编造" in s, "须声明绝不编造账号资料里没有的事实")

    def test_poster_brief_user_notes_frame_image_when_present(self):
        # 用户 2026-07-17「像在对话窗口发张截图那样」：有截图时 user 消息要明确告诉模型"见图、参考实际画面风格"
        #   （图本身走看图通道喂进去，这里只做文字提示）。
        u = studio.build_poster_brief_user(title="主题", summary="", frame_desc="", custom="", context="", aspect="16:9", has_frame_image=True)
        self.assertIn("截图", u)
        self.assertTrue("见图" in u or "画面风格" in u, "须提示模型看图、参考实际画面风格")

    def test_poster_brief_user_no_frame_image_unchanged(self):
        # 没截图（默认 has_frame_image=False）→ 不含截图提示（零回归）。
        u = studio.build_poster_brief_user(title="主题", summary="", frame_desc="", custom="", context="料", aspect="16:9")
        self.assertNotIn("随附了这条视频的代表画面截图", u)

    def test_poster_brief_system_handles_screenshot_center_clean(self):
        # 系统提示要交代：附了截图就参考其风格，但绝不把截图内容照搬到海报中央（中央留白供视频覆盖）。
        s = studio.POSTER_BRIEF_SYSTEM
        self.assertIn("截图", s)
        self.assertTrue("照搬" in s or "复制" in s, "须声明绝不把截图主体照搬进中央")

    def test_poster_brief_system_asks_for_title(self):
        # 用户 2026-07-17「标题要总结全片、不再截前 24 字」：系统提示必须让对话模型**先凝练主标题**，再给创意方向（两段都要）。
        s = studio.POSTER_BRIEF_SYSTEM
        self.assertIn("标题", s, "系统提示须要求先凝练一个主标题")
        self.assertIn("创意方向", s, "系统提示须同时要求给出创意方向")
        self.assertIn("主旨", s, "标题须概括整条视频主旨（不是截取片段）")

    def test_poster_brief_system_cinematic_not_cartoon(self):
        # 用户 2026-07-17「要电影级高级质感、不要动画/卡通感」+ 2026-07-21「要手机拍照的真实感」：系统提示须把创意方向导向真实摄影、明令排除 AI 感/动画感。
        s = studio.POSTER_BRIEF_SYSTEM
        self.assertIn("真实摄影", s, "创意方向须走真实摄影（手机实拍感）")
        self.assertIn("电影级", s, "创意方向须走电影级高级质感")
        self.assertIn("卡通", s, "须明令排除卡通/漫画/插画风")
        self.assertIn("AI 生成感", s, "须明令排除 AI 生成感（塑料感/虚假光效）")

    def test_poster_prompt_cinematic_texture_not_cartoon(self):
        # 生图提示词本身（t2i 真正读到的那份）也必须钉死：写实摄影铁律（真实照片质感·电影级高级感·排除 AI 感/动画感）。
        brandstyle.set_brand_style(None)
        p = studio.build_poster_prompt(title="主题", summary="", frame_desc="", aspect="16:9")
        self.assertIn("写实摄影铁律", p, "海报生图提示词须带写实摄影铁律")
        self.assertIn("真实照片", p, "须要求是真实照片的质感（手机实拍感）")
        self.assertIn("电影级", p, "海报生图提示词须要求电影级高级质感")
        self.assertIn("AI 生成感", p, "须明令绝不要 AI 生成感（塑料感/虚假光效）")
        self.assertIn("动画感", p, "须明令绝不要动画感")
        self.assertIn("CG", p, "须明令排除 3D 渲染/CG")

    def test_cover_prompt_photo_real_clause(self):
        # 封面同一段写实摄影铁律（同一逻辑只留一处·封面/海报共用 PHOTO_REAL_CLAUSE·用户 2026-07-21）。
        brandstyle.set_brand_style(None)
        p = studio.build_cover_prompt(title="T", summary="S", frame_desc="F", aspect="16:9")
        self.assertIn("写实摄影铁律", p, "封面生图提示词须带写实摄影铁律")
        self.assertIn("真实照片", p)
        self.assertIn("AI 生成感", p)
        self.assertIn("动画感", p)
        s = studio.COVER_BRIEF_SYSTEM
        self.assertIn("真实摄影", s, "封面提炼协议同样须走真实摄影路线")
        self.assertIn("AI 生成感", s)

    def test_illustrate_prompt_photo_real_clause(self):
        # 字幕一键配图同一段写实摄影铁律（用户 2026-07-21「为这句配图，也要真实照片的质感」·与封面/海报共用同一段）。
        p = studio.build_illustrate_prompt("我们今天发布新品", "16:9")
        self.assertIn("写实摄影铁律", p, "一键配图提示词须带写实摄影铁律")
        self.assertIn("真实照片", p)
        self.assertIn("AI 生成感", p)
        self.assertIn("动画感", p)
        self.assertIn("不要出现任何文字", p, "配图原有的「画面内不出文字」约束不变（零回归）")

    def test_parse_poster_brief_two_lines(self):
        # 标准两行输出：主标题 + 创意方向，各归其位。
        title, direction = studio.parse_poster_brief("标题：季度增长复盘\n创意方向：深蓝科技底色、四角光纹、暖橙点睛")
        self.assertEqual(title, "季度增长复盘")
        self.assertEqual(direction, "深蓝科技底色、四角光纹、暖橙点睛")

    def test_parse_poster_brief_strips_markdown_and_quotes(self):
        # 容错：** 加粗前缀、包裹引号都要剥掉，只留干净标题。
        title, direction = studio.parse_poster_brief("**标题：** 「增长复盘」\n创意方向：暖橙点睛")
        self.assertEqual(title, "增长复盘")
        self.assertEqual(direction, "暖橙点睛")

    def test_parse_poster_brief_paragraph_fallback(self):
        # 模型没按格式、只吐一段话：标题退空（调用方退回原标题），整段话当创意方向（与旧行为等价·零回归）。
        title, direction = studio.parse_poster_brief("深蓝科技风格，四角光纹点睛，稳重专业、留白干净。")
        self.assertEqual(title, "", "没有标题标签→标题退空（调用方退回原标题）")
        self.assertEqual(direction, "深蓝科技风格，四角光纹点睛，稳重专业、留白干净。", "整段输出当创意方向·内容不丢")

    def test_parse_poster_brief_title_only_uses_rest_as_direction(self):
        # 有标题、但创意方向没打标签：把标题行以外的正文当创意方向（不丢内容）。
        title, direction = studio.parse_poster_brief("标题：增长复盘\n深蓝科技风、四角光纹点睛")
        self.assertEqual(title, "增长复盘")
        self.assertEqual(direction, "深蓝科技风、四角光纹点睛")

    def test_parse_poster_brief_discards_overlong_title(self):
        # 模型把一大段塞进标题行（>24 字）：判为没给规范标题→丢弃（调用方退回原标题），绝不把长句当标题印上海报。
        title, direction = studio.parse_poster_brief("标题：" + "很长的一句话" * 10)
        self.assertEqual(title, "", "超长标题丢弃")
        self.assertTrue(direction, "创意方向仍兜底拿到内容·不为空")

    def test_parse_poster_brief_one_line_combined(self):
        # 两段被模型挤进同一行「标题：X 创意方向：Y」也能切开分别归位。
        title, direction = studio.parse_poster_brief("标题：增长复盘 创意方向：深蓝科技风")
        self.assertEqual(title, "增长复盘")
        self.assertEqual(direction, "深蓝科技风")

    def test_parse_poster_brief_empty(self):
        # 空/纯空白 → ("", "")：绝不抛错。
        self.assertEqual(studio.parse_poster_brief(""), ("", ""))
        self.assertEqual(studio.parse_poster_brief("   \n  "), ("", ""))

    def test_prompts_never_leak_other_brands(self):
        brandstyle.set_brand_style(None)
        for p in (
            studio.build_cover_prompt("t", "s", "f", "16:9"),
            studio.build_poster_prompt("t", "s", "f", "16:9"),
        ):
            for bad in ("苹果", "微软", "Apple", "Microsoft"):
                self.assertNotIn(bad, p)

    def test_image_to_video_prompt_carries_caption(self):
        # 图生视频：把配图对应的那句字幕一并交给视频大模型（用户 2026-07-16），提示词必须带上这句话、要求画面动起来贴合它。
        p = studio.build_image_to_video_prompt("清晨的海边，渔船缓缓归港")
        self.assertIn("清晨的海边", p, "图生视频提示词应带上这张图对应的那句字幕")
        self.assertIn("首帧", p, "应说明以这张图作首帧")
        self.assertTrue("动起来" in p or "运动" in p or "运镜" in p, "应要求画面自然动起来")
        self.assertIn("不要出现任何文字", p, "视频里绝不冒出文字/字幕/水印（字幕由播放器另叠）")

    def test_image_to_video_prompt_no_caption_generic_motion(self):
        # 没有对应字幕（如导入的图）：退回「只按图自然运动」的通用运镜，绝不编造无关剧情。
        p = studio.build_image_to_video_prompt("")
        self.assertIn("首帧", p)
        self.assertTrue("运动" in p or "运镜" in p)
        self.assertNotIn("这句台词", p, "无字幕时不得凭空生造「根据这句台词」的剧情")


# ───────────────────────── C8 海报"中央耐脏"校验 ─────────────────────────
class TestPosterCenterClean(unittest.TestCase):
    def _grid(self, fill):
        return [[fill for _ in range(9)] for _ in range(9)]

    def test_flat_center_passes(self):
        r = studio.poster_center_clean_check(self._grid(128))
        self.assertTrue(r["ok"])
        self.assertAlmostEqual(r["center_variance"], 0.0, places=3)

    def test_busy_center_fails(self):
        g = self._grid(30)
        # 在正中央塞入强主体（高对比方块）
        for y in range(3, 6):
            for x in range(3, 6):
                g[y][x] = 250 if (x + y) % 2 == 0 else 5
        r = studio.poster_center_clean_check(g)
        self.assertFalse(r["ok"])
        self.assertTrue(len(r["reason"]) > 0)


# ───────────────────────── C6 解说逐句同步 ─────────────────────────
class TestNarrationSync(unittest.TestCase):
    def test_fits_within_tolerance(self):
        cues = [{"start": 0, "end": 2000, "text": "十个字的一句话啊"}]  # 8 字
        plan = studio.narration_sync_plan(cues, natural_ms_per_char=200, tolerance_ms=120)
        self.assertFalse(plan[0]["needs_time_adjust"])
        self.assertGreater(plan[0]["suggested_speed"], 0)

    def test_too_tight_flags_time_adjust(self):
        cues = [{"start": 0, "end": 400, "text": "这是很长的一整句解说词需要读完"}]  # 远超 400ms
        plan = studio.narration_sync_plan(cues, natural_ms_per_char=200, tolerance_ms=120)
        self.assertTrue(plan[0]["needs_time_adjust"])  # 变速夹到上限也塞不进→诚实建议微调该句时长


# ───────────────────────── 多模态对齐表 ─────────────────────────
class TestAlignment(unittest.TestCase):
    def test_merges_on_timeline_sorted(self):
        asr = [{"start": 2000, "end": 3000, "text": "句B"}, {"start": 0, "end": 1000, "text": "句A"}]
        frames = [{"t": 500, "desc": "画面1"}, {"t": 2500, "desc": "画面2"}]
        rows = studio.build_alignment(asr, frames)
        ts = [r["t"] for r in rows]
        self.assertEqual(ts, sorted(ts))
        kinds = {r["kind"] for r in rows}
        self.assertEqual(kinds, {"asr", "frame"})


# ───────────────────────── 8.6 旧工程背景归一化 ─────────────────────────
class TestNormalizeBackground(unittest.TestCase):
    def test_legacy_wallpaper_id_to_solid(self):
        bg = studio.normalize_background({"wallpaperId": 12, "padding": 40})
        self.assertEqual(bg["type"], "solid")
        self.assertEqual(bg["padding"], 40)  # 其它字段保留
        self.assertIn("color", bg)

    def test_poster_passthrough(self):
        bg = studio.normalize_background({"type": "poster", "ref": "files/x.png"})
        self.assertEqual(bg["type"], "poster")
        self.assertEqual(bg["ref"], "files/x.png")

    def test_none_defaults_solid(self):
        bg = studio.normalize_background(None)
        self.assertEqual(bg["type"], "solid")


# ───────────────────────── 抽帧计划 ─────────────────────────
class TestFrameSampling(unittest.TestCase):
    def test_spacing_and_cap(self):
        ts = studio.plan_frame_sampling(60000, interval_s=6, max_frames=40)
        self.assertTrue(5 <= len(ts) <= 11)
        self.assertEqual(ts, sorted(ts))
        self.assertGreaterEqual(ts[0], 0)
        self.assertLess(ts[-1], 60000)

    def test_cap_enforced_on_long_video(self):
        ts = studio.plan_frame_sampling(6_000_000, interval_s=6, max_frames=40)
        self.assertEqual(len(ts), 40)


# ───────────────────────── 能力成熟度诚实矩阵 ─────────────────────────
class TestCapabilityStatus(unittest.TestCase):
    def test_honest_maturity_markers(self):
        m = {c["capability"]: c["status"] for c in studio.capability_status()}
        self.assertEqual(m["image"], "✅")
        self.assertEqual(m["asr"], "✅")
        self.assertEqual(m["tts"], "✅")
        self.assertEqual(m["music"], "🟡")
        self.assertEqual(m["videotranscribe"], "⚠️")
        self.assertEqual(m["pv_pipeline"], "✅", "2026-07-20 真机端到端验收通过后翻绿（六步全真跑出完整成片）")

    def test_subtitle_timing_note_is_honest(self):
        # 本地 ASR 无词级时间戳，逐句时间为派生——必须诚实写明，不谎报"词级精确"
        self.assertTrue("词级" in studio.SUBTITLE_TIMING_NOTE or "逐句" in studio.SUBTITLE_TIMING_NOTE)


# ───────────────────────── 4.1 一键成片编排 · 纯排程核心 ─────────────────────────
class TestOneClickOrchestration(unittest.TestCase):
    """需求 4.1：按序驱动 剪辑→字幕→解说→配乐→封面海报→画中画；步间传工程；逐步回报；单步降级重试。
    只测纯排程核心（执行器注入桩），无需真机模型。红线：模型缺失不阻塞、单步失败不连累整条、绝不编造。"""

    ALL_CAPS = {"dialogue": True, "vision": True, "asr": True, "voice": True, "image": True, "music": True}

    def _all_runners(self):
        """一套桩执行器：各步返回一份典型贡献（引用新素材用路径，下标由核心登记）。"""
        return {
            "edit": lambda proj, spec, ctx: {"segments": [[0, 0.0, 3.0], [0, 4.0, 6.0]]},
            "subtitle": lambda proj, spec, ctx: {"cues": [{"start": 0, "end": 2000, "text": "你好"}],
                                                 "cueStyle": {"color": "white", "position": "bottom"}},
            "narration": lambda proj, spec, ctx: {"audios": [{"path": "/m/narr.wav", "s": 0, "e": 2.0, "t": 0}]},
            "bgm": lambda proj, spec, ctx: {"audios": [{"path": "/m/bgm.wav", "s": 0, "e": 6.0, "t": 0, "ducking": True}]},
            "cover": lambda proj, spec, ctx: {"poster": {"path": "/m/poster.png"}},
            "pip": lambda proj, spec, ctx: {"overlays": [{"path": "/m/pip.png", "s": 0, "e": 3.0, "t": 1.0,
                                                          "x": 0.6, "y": 0.05, "w": 0.35, "h": 0.35}]},
        }

    # ── 排程决策 plan_one_click ──
    def test_order_is_fixed_six_steps(self):
        plan = studio.plan_one_click(self.ALL_CAPS)
        self.assertEqual([p["step"] for p in plan],
                         ["edit", "subtitle", "narration", "bgm", "cover", "pip"])
        self.assertEqual(studio.ONE_CLICK_ORDER,
                         ("edit", "subtitle", "narration", "bgm", "cover", "pip"))

    def test_all_caps_all_run(self):
        plan = studio.plan_one_click(self.ALL_CAPS)
        self.assertTrue(all(p["action"] == "run" for p in plan))
        self.assertTrue(all(p["reason"] == "" for p in plan))

    def test_no_models_all_skip_and_honest(self):
        # 一个模型都没配、也没有遥测/语音时间轴：六步全 skip，理由须诚实点名缺什么、含"绝不编造"
        plan = studio.plan_one_click({})
        self.assertTrue(all(p["action"] == "skip" for p in plan))
        by = {p["step"]: p for p in plan}
        self.assertIn("对话推理模型", by["edit"]["reason"])
        self.assertIn("语音识别", by["subtitle"]["reason"])
        self.assertIn("语音合成", by["narration"]["reason"])
        self.assertIn("音乐生成", by["bgm"]["reason"])
        self.assertIn("平面生图", by["cover"]["reason"])
        self.assertTrue(all("绝不编造" in p["reason"] for p in plan))

    def test_edit_fallback_with_telemetry(self):
        # 缺对话模型但有光标遥测 → 剪辑降级为"空闲段"确定性剪辑（fallback，非 skip）
        plan = studio.plan_one_click({}, has_telemetry=True)
        edit = next(p for p in plan if p["step"] == "edit")
        self.assertEqual(edit["action"], "fallback")
        self.assertIn("空闲段", edit["reason"])
        self.assertEqual(next(p for p in plan if p["step"] == "subtitle")["action"], "skip")

    def test_edit_fallback_with_asr_alignment_only(self):
        # 缺对话模型、无遥测但有语音时间轴 → 剪辑降级为"剪停顿"
        plan = studio.plan_one_click({}, has_asr_alignment=True)
        edit = next(p for p in plan if p["step"] == "edit")
        self.assertEqual(edit["action"], "fallback")
        self.assertIn("剪停顿", edit["reason"])

    def test_narration_needs_both_dialogue_and_voice(self):
        # 解说＝对话拟稿 + 语音合成，缺一即跳过
        p1 = {p["step"]: p for p in studio.plan_one_click({"dialogue": True})}
        self.assertEqual(p1["narration"]["action"], "skip")
        self.assertIn("语音合成", p1["narration"]["reason"])
        p2 = {p["step"]: p for p in studio.plan_one_click({"voice": True})}
        self.assertEqual(p2["narration"]["action"], "skip")
        self.assertIn("对话推理模型", p2["narration"]["reason"])
        p3 = {p["step"]: p for p in studio.plan_one_click({"dialogue": True, "voice": True})}
        self.assertEqual(p3["narration"]["action"], "run")

    # ── 按序驱动 run_one_click ──
    def test_happy_path_assembles_composite_project(self):
        spec = {"srcPaths": ["/m/src.mp4"], "durations": [6.0],
                "canvas": {"width": 1280, "height": 720, "fit": "contain"}}
        res = studio.run_one_click(spec, self.ALL_CAPS, self._all_runners())
        proj, rep = res["project"], res["report"]
        self.assertEqual([r["status"] for r in rep], ["ok"] * 6)          # 逐步回报：六步全 ok
        self.assertEqual(proj["segments"], [[0, 0.0, 3.0], [0, 4.0, 6.0]])  # 底轨由 edit 步替换
        self.assertEqual(proj["cues"][0]["text"], "你好")
        self.assertEqual(proj["cueStyle"]["color"], "white")
        # 新素材登记进 srcPaths 且下标正确：src(0) narr(1) bgm(2) poster(3) pip(4)
        self.assertEqual(proj["srcPaths"],
                         ["/m/src.mp4", "/m/narr.wav", "/m/bgm.wav", "/m/poster.png", "/m/pip.png"])
        self.assertEqual([a["source"] for a in proj["audios"]], [1, 2])
        self.assertTrue(proj["audios"][1]["ducking"])                     # 配乐带闪避标记
        self.assertEqual(proj["posterSource"], 3)
        self.assertEqual(proj["overlays"][0]["source"], 4)
        for k in ("srcPaths", "segments", "overlays", "audios", "cues", "canvas", "posterSource"):
            self.assertIn(k, proj)                                        # 工程即合成入参，字段齐全

    def test_passthrough_draft_when_all_skipped(self):
        # 降级红线：一个模型都没配，仍装配出可导出的整段直通草稿（底轨=第一素材全长）
        spec = {"srcPaths": ["/m/src.mp4"], "durations": [6.0]}
        res = studio.run_one_click(spec, {}, self._all_runners())
        proj, rep = res["project"], res["report"]
        self.assertEqual([r["status"] for r in rep], ["skipped"] * 6)
        self.assertEqual(proj["segments"], [[0, 0.0, 6.0]])
        self.assertEqual(proj["cues"], [])
        self.assertEqual(proj["audios"], [])
        self.assertEqual(proj["overlays"], [])
        self.assertIsNone(proj["posterSource"])

    def test_single_step_failure_isolated_not_abort(self):
        # 单步失败重试后诚实 failed，绝不连累其余步骤（其余照常产出并入工程）
        runners = self._all_runners()
        def boom(proj, spec, ctx):
            raise RuntimeError("配乐服务超时")
        runners["bgm"] = boom
        spec = {"srcPaths": ["/m/src.mp4"], "durations": [6.0]}
        res = studio.run_one_click(spec, self.ALL_CAPS, runners, max_retry=1)
        rep = {r["step"]: r for r in res["report"]}
        self.assertEqual(rep["bgm"]["status"], "failed")
        self.assertIn("配乐服务超时", rep["bgm"]["reason"])
        self.assertIn("不影响其余步骤", rep["bgm"]["reason"])
        self.assertEqual(rep["edit"]["status"], "ok")
        self.assertEqual(rep["pip"]["status"], "ok")
        self.assertEqual([a["source"] for a in res["project"]["audios"]], [1])  # 只有解说、无配乐

    def test_retry_then_succeed(self):
        # max_retry=1：首次抛错、重试成功 → ok
        calls = {"n": 0}
        def flaky(proj, spec, ctx):
            calls["n"] += 1
            if calls["n"] == 1:
                raise RuntimeError("瞬时抖动")
            return {"cues": [{"start": 0, "end": 1000, "text": "重试成功"}]}
        spec = {"srcPaths": ["/m/src.mp4"], "durations": [6.0]}
        res = studio.run_one_click(spec, {"asr": True}, {"subtitle": flaky}, max_retry=1)
        rep = {r["step"]: r for r in res["report"]}
        self.assertEqual(calls["n"], 2)
        self.assertEqual(rep["subtitle"]["status"], "ok")
        self.assertEqual(res["project"]["cues"][0]["text"], "重试成功")

    def test_empty_contribution_is_honest_empty(self):
        # 执行器诚实报告本步没产出（只给 note）→ status empty、理由带 note、工程不受污染
        runners = {"pip": lambda proj, spec, ctx: {"note": "画面里没有可作画中画的合适素材"}}
        spec = {"srcPaths": ["/m/src.mp4"], "durations": [6.0]}
        res = studio.run_one_click(spec, {"image": True}, runners)
        rep = {r["step"]: r for r in res["report"]}
        self.assertEqual(rep["pip"]["status"], "empty")
        self.assertIn("没有可作画中画", rep["pip"]["reason"])
        self.assertEqual(res["project"]["overlays"], [])

    def test_degraded_status_when_fallback(self):
        # 剪辑走确定性兜底（fallback）且执行器有产出 → status degraded（非 ok，诚实标"降级"）
        runners = {"edit": lambda proj, spec, ctx: {"segments": [[0, 0.0, 5.0]]}}
        spec = {"srcPaths": ["/m/src.mp4"], "durations": [6.0]}
        res = studio.run_one_click(spec, {}, runners, telemetry=[{"t": 0}])
        rep = {r["step"]: r for r in res["report"]}
        self.assertEqual(rep["edit"]["status"], "degraded")

    def test_runner_receives_action_and_context(self):
        # 执行器能拿到 ctx.action（run/fallback）与遥测/对齐，用以判走模型还是兜底
        seen = {}
        def spy(proj, spec, ctx):
            seen.update(ctx)
            return {"segments": [[0, 0.0, 6.0]]}
        spec = {"srcPaths": ["/m/src.mp4"], "durations": [6.0]}
        studio.run_one_click(spec, {}, {"edit": spy}, telemetry=[{"t": 0}], alignment=[{"t": 0, "kind": "asr"}])
        self.assertEqual(seen["action"], "fallback")
        self.assertEqual(seen["telemetry"], [{"t": 0}])
        self.assertEqual(seen["alignment"], [{"t": 0, "kind": "asr"}])

    def test_source_dedup_reuses_index(self):
        # 同一媒体路径被多步引用 → 只登记一次、复用下标（不重复堆进 srcPaths）
        proj = {"srcPaths": ["/m/a.mp4"]}
        i1 = studio._one_click_add_source(proj, "/m/b.wav")
        i2 = studio._one_click_add_source(proj, "/m/b.wav")
        self.assertEqual(i1, 1)
        self.assertEqual(i2, 1)
        self.assertEqual(proj["srcPaths"], ["/m/a.mp4", "/m/b.wav"])

    def test_status_values_within_documented_set(self):
        # 任何组合下 report 的 status 只落在文档化取值集合内（防新增未声明状态漂移）
        allowed = {"ok", "degraded", "empty", "skipped", "failed"}
        runners = self._all_runners()
        runners["bgm"] = lambda p, s, c: (_ for _ in ()).throw(RuntimeError("x"))
        runners["pip"] = lambda p, s, c: {"note": "无素材"}
        spec = {"srcPaths": ["/m/src.mp4"], "durations": [6.0]}
        for caps in ({}, {"asr": True}, self.ALL_CAPS):
            res = studio.run_one_click(spec, caps, runners)
            for r in res["report"]:
                self.assertIn(r["status"], allowed)

    def test_missing_runner_skipped_gracefully(self):
        # 编排骨架阶段：能力就绪但执行器尚未接入 → 诚实 skipped（占位），不崩
        spec = {"srcPaths": ["/m/src.mp4"], "durations": [6.0]}
        res = studio.run_one_click(spec, self.ALL_CAPS, {})
        self.assertTrue(all(r["status"] == "skipped" for r in res["report"]))
        self.assertTrue(any("执行器未接入" in r["reason"] for r in res["report"]))


class TestFillerAutoEdl(unittest.TestCase):
    """口头禅/语气词整句检测（用户 2026-07-19：一键智能剪辑自动去「嗯嗯啊啊」类无效口头禅）。"""

    def test_pure_filler_detected(self):
        for t in ["嗯", "嗯嗯", "啊", "嗯，啊。", "呃……", "那个那个", "哦", "嗯嗯嗯", "唉"]:
            self.assertTrue(studio.is_filler_utterance(t), f"应判口头禅: {t!r}")

    def test_real_content_never_killed(self):
        for t in ["嗯这个道理是这样的", "今天我们讲三个重点", "啊这个功能很关键", "那个方案我觉得可行", "好的我们开始了", "嗯哼这确实不错"]:
            self.assertFalse(studio.is_filler_utterance(t), f"含实义内容绝不错杀: {t!r}")
        self.assertFalse(studio.is_filler_utterance(""))
        self.assertFalse(studio.is_filler_utterance("，。…"))

    def test_filler_edl_cut_segments(self):
        asr = [
            {"start": 1000, "end": 2000, "text": "大家好今天我们讲产品"},
            {"start": 2200, "end": 3000, "text": "嗯嗯"},
            {"start": 3000, "end": 3800, "text": "那个"},
            {"start": 4000, "end": 6000, "text": "第一个重点是质量"},
        ]
        edl = studio.filler_auto_edl(asr, 10000)["segments"]
        self.assertEqual(len(edl), 1, "相邻的「嗯嗯」「那个」合并成一段")
        self.assertEqual(edl[0]["action"], "cut")
        self.assertEqual((edl[0]["start"], edl[0]["end"]), (2200, 3800))
        self.assertIn("口头禅", edl[0]["reason"])
        # 全部有实义 → 空清单（诚实不硬凑）
        self.assertEqual(studio.filler_auto_edl([asr[0], asr[3]], 10000)["segments"], [])
        # 越界夹紧 + 超短碎段不剪
        tiny = studio.filler_auto_edl([{"start": 50, "end": 120, "text": "嗯"}], 1000)["segments"]
        self.assertEqual(tiny, [])


class TestPickHighlights(unittest.TestCase):
    """重点句挑选解析（用户 2026-07-19：重要内容自动配图、关键内容自动配生成视频）。"""

    def test_parse_ok(self):
        p = studio.parse_pick_highlights('{"images":[1,3],"videos":[2]}', 5, 3, 1)
        self.assertEqual(p, {"images": [1, 3], "videos": [2]})

    def test_parse_strips_fences_and_clamps(self):
        p = studio.parse_pick_highlights('```json\n{"images":[0,9,2,2],"videos":[7]}\n```', 4, 3, 1)
        self.assertEqual(p, {"images": [0, 2], "videos": []}, "围栏剥掉·越界编号丢弃·去重·限量")

    def test_parse_garbage_returns_none(self):
        for bad in ["", "不是JSON", "[1,2]", '{"images":"x"}', '{"images":[true,false]}']:
            p = studio.parse_pick_highlights(bad, 3, 2, 1)
            if bad == '{"images":[true,false]}':
                self.assertEqual(p, {"images": [], "videos": []}, "布尔不算编号")
            elif bad == '{"images":"x"}':
                self.assertEqual(p, {"images": [], "videos": []})
            else:
                self.assertIsNone(p, f"坏输入必须 None（诚实跳过·绝不编造）: {bad!r}")

    def test_build_user_payload(self):
        cues = [{"text": "第一句"}, {"text": "第二句"}, {"text": ""}, {"text": "第四句"}]
        u = studio.build_pick_highlights_user(cues, 3, 1)
        self.assertIn("0: 第一句", u)
        self.assertIn("至多 3 句", u)
        self.assertNotIn("2:", u, "空字幕不进挑选清单")


class TestTextVideo(unittest.TestCase):
    """4.2 图文成片纯核（贴文章直接出视频）：plan_text_video_scenes 分镜 + text_video_project 装配工程。"""

    LEAD = set("，。！？；、：,.!?;:%）)]」』”’…—·~～")

    def test_plan_empty(self):
        self.assertEqual(studio.plan_text_video_scenes(""), [])
        self.assertEqual(studio.plan_text_video_scenes("   "), [])
        self.assertEqual(studio.plan_text_video_scenes(None), [])

    def test_plan_scenes_never_lead_punct_and_continuous(self):
        sc = studio.plan_text_video_scenes("大家好。今天我们介绍这款产品。它有三个亮点：第一，质量好；第二，价格优；第三，服务快。谢谢大家。")
        self.assertGreaterEqual(len(sc), 2)
        for s in sc:
            self.assertNotIn(s["text"][0], self.LEAD, f"分镜绝不以标点开头: {s['text']!r}")
            self.assertGreater(s["end"], s["start"], "每镜时长>0")
        for a, b in zip(sc, sc[1:]):
            self.assertAlmostEqual(a["end"], b["start"], msg="各镜首尾相接")
        self.assertEqual(sc[0]["start"], 0.0)

    def test_plan_duration_clamped_and_capped(self):
        long_text = "短句。" * 100
        sc = studio.plan_text_video_scenes(long_text)
        for s in sc:
            self.assertLessEqual(s["end"] - s["start"], studio.TEXT_VIDEO_MAX_SCENE_S + 1e-6, "单镜不超上限")
            self.assertGreaterEqual(s["end"] - s["start"], studio.TEXT_VIDEO_MIN_SCENE_S - 1e-6, "单镜不短于下限")
        sc2 = studio.plan_text_video_scenes("一。" * 100, max_scenes=5)
        self.assertLessEqual(len(sc2), 5, "分镜数不超过上限")

    def test_project_assembles_images_voices_cues(self):
        p = studio.text_video_project([
            {"text": "开场", "start": 0, "end": 2, "image": "/m/1.png", "voice": "/m/1.mp3"},
            {"text": "第二镜", "start": 2, "end": 5, "image": "/m/2.png"},
            {"text": "空镜", "start": 5, "end": 5, "image": "/m/3.png"},  # 零时长→丢
            {"text": "", "start": 5, "end": 7},  # 空文本→丢
        ])
        self.assertEqual(p["segments"], [[0, 0.0, 2.0], [2, 0.0, 3.0]], "底轨＝逐镜配图（源下标+显示秒数）")
        self.assertEqual(p["imageSources"], [0, 2], "配图全部标记为图源")
        self.assertEqual(p["audios"], [{"source": 1, "s": 0, "e": 2.0, "t": 0.0}], "配音对齐它那一镜的出现时刻")
        self.assertEqual([c["text"] for c in p["cues"]], ["开场", "第二镜"])
        self.assertEqual(p["srcPaths"], ["/m/1.png", "/m/1.mp3", "/m/2.png"], "媒体按路径登记、去重")

    def test_project_no_media_is_honest_draft(self):
        # 一镜图/音都没配 → 只有字幕轨的诚实草稿（绝不编造媒体）
        p = studio.text_video_project([{"text": "只有文字", "start": 0, "end": 2}])
        self.assertEqual(p["segments"], [])
        self.assertEqual(p["cues"], [{"start": 0.0, "end": 2.0, "text": "只有文字"}])


class TestSubtitleNoLeadPunct(unittest.TestCase):
    """标点绝不落句首（用户 2026-07-19）：每段字幕从标点结尾断开，标点只放句中/句尾、绝不放句首。
    同一铁律只留一处（_strip_lead_punct），断行/断句/ASR 派生全过它。"""

    LEAD = set("，。！？；、：,.!?;:%）)]」』”’…—·~～")

    def _assert_no_lead(self, lines):
        for ln in lines:
            self.assertTrue(ln.strip(), f"绝不出空行: {lines!r}")
            self.assertNotIn(ln.strip()[0], self.LEAD, f"行首出现标点: {ln!r}")

    def test_split_text_to_lines_never_leads_with_punct(self):
        # 长句带逗号/句号：按宽度断开后，任何一行都不以标点开头；逗号落在上一行行尾
        lines = studio.split_text_to_lines("大家好欢迎来到今天的分享，我们一起来看看这个产品怎么用，首先打开主页。", 12)
        self.assertGreater(len(lines), 1, "长句确实被断开")
        self._assert_no_lead(lines)
        self.assertIn("分享，", "".join(lines), "逗号应收尾在某一行尾而不是开头")

    def test_strip_lead_punct_moves_leading_punct_to_prev_tail(self):
        out = studio._strip_lead_punct(["大家好，", ",欢迎", "，来到", "今天。"])
        self._assert_no_lead(out)
        # 行首标点并回上一行行尾（本行正文仍自成一行），文字一个字符都不丢
        self.assertEqual(out, ["大家好，,", "欢迎，", "来到", "今天。"])
        self.assertEqual("".join(out), "大家好，,欢迎，来到今天。")

    def test_strip_lead_punct_first_line_leading_punct_stripped(self):
        self.assertEqual(studio._strip_lead_punct(["，大家好。"]), ["大家好。"], "全文以标点开头→剥掉句首标点")
        # 纯标点行不单独成段、并入上一行
        self.assertEqual(studio._strip_lead_punct(["你好", "，", "世界"]), ["你好，", "世界"])

    def test_split_sentences_never_leads_with_punct(self):
        self._assert_no_lead(studio._split_sentences("你好。，世界!真的吗?是的"))

    def test_cues_from_asr_segments_never_leads_with_punct_and_timing_kept(self):
        cues = studio.cues_from_asr_segments([{"start": 0, "end": 9000, "text": "大家好欢迎来到分享。今天讲三个重点。分别是第一第二第三。"}])
        self.assertGreater(len(cues), 1)
        self._assert_no_lead([c["text"] for c in cues])
        # 与人声对齐红线：首尾相接铺满原区间、末句钉在原结尾
        self.assertEqual(cues[0]["start"], 0)
        self.assertEqual(cues[-1]["end"], 9000)
        for a, b in zip(cues, cues[1:]):
            self.assertEqual(a["end"], b["start"], "相邻字幕必须首尾相接（对齐人声·不留缝不重叠）")
        # 段首带标点的脏识别文本也能兜底
        dirty = studio.cues_from_asr_segments([{"start": 0, "end": 4000, "text": "，大家好。世界。"}])
        self._assert_no_lead([c["text"] for c in dirty])

    def test_one_line_cues_never_leads_with_punct(self):
        cue = {"start": 0, "end": 8000, "text": "这一句比较长的话，需要在导出时按画面宽度切开，切完每段都不许以标点开头。"}
        pieces = studio.one_line_cues(cue, 10)
        self.assertGreater(len(pieces), 1)
        self._assert_no_lead([p["text"] for p in pieces])
        self.assertEqual(pieces[-1]["end"], 8000, "切分后末段仍钉在原结尾（对齐）")



class TestSubtitleBoxStyle(unittest.TestCase):
    """字幕半透明底衬（用户 2026-07-22「导出的视频字幕显示有问题，和预览播放的不一样」）：
    内置 libass 的 BorderStyle=3 衬底盒**不吃 alpha**（实测全画不透明黑块）——底衬改由 screencut 侧逐句 drawbox 垫在文字下（半透明真生效），
    ASS 只负责文字（BorderStyle=1 描边·绝不画盒）。本类钉死「ASS 绝不再画衬底盒」这条线（drawbox 几何由 test_screencut 守）。"""

    def test_ass_default_style_never_uses_box(self):
        for base in ("white", "black", "yellow"):
            ass = studio.cues_to_ass([{"start": 0, "end": 1000, "text": "一句"}],
                                     width=1440, height=2560, font="Noto Sans SC", font_size=116, margin_v=600,
                                     base_color=base)
            style_line = [l for l in ass.splitlines() if l.startswith("Style: Default,")][0]
            self.assertIn(",1,2,0,", style_line, f"base={base}：ASS 必须 BorderStyle=1 描边（衬底盒已弃用·半透明衬底走 drawbox）")
            self.assertNotIn(",3,", style_line.split("Style: Default,")[1][:60], f"base={base}：绝不再用 BorderStyle=3（内置 libass 画不出半透明盒）")

    def test_per_cue_override_has_no_box_tags(self):
        # 逐句颜色覆盖只带字色/描边（\4c/\4a 衬色标签随衬底盒一起弃用·drawbox 按颜色档衬）
        tags = studio.cue_ass_override({"color": "black"}, 1440, 2560)
        self.assertIn("\\1c&H000000", tags)
        self.assertNotIn("\\4c", tags, "逐句覆盖绝不再带衬色标签（衬底盒已弃用）")
        self.assertNotIn("\\4a", tags)
        tags2 = studio.subtitle_look_tags({"color": "yellow", "pos": "top", "size": "large"})
        self.assertNotIn("\\4c", tags2, "SRT 内联同样不带衬色标签")


class TestNoCloneLeftovers(unittest.TestCase):
    """防再克隆门禁（2026-08-30 清创）：studio.py 从 studiosub/studioprompt/studiooneclick import 再导出的名字，
    不得再在 studio.py 本地重新定义——此前拆族时残留过 590 行逐字克隆（后定义覆盖 import，两份恰好逐字相同才没漂移；
    其中 studiosub 版 _ratio_dims 因缺 parse_aspect 从未真正跑通，全靠克隆版在跑）。谁再留下克隆，当场红。"""

    def test_no_local_redefinition_of_reexported_names(self):
        src = inspect.getsource(studio)
        tree = ast.parse(src)
        reexported = set()
        for node in tree.body:
            if isinstance(node, ast.ImportFrom) and node.module in ("studiosub", "studioprompt", "studiooneclick"):
                reexported.update(a.asname or a.name for a in node.names)
        locally_defined = set()
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                locally_defined.add(node.name)
            elif isinstance(node, ast.Assign):
                for t in ast.walk(node):
                    if isinstance(t, ast.Name) and isinstance(t.ctx, ast.Store):
                        locally_defined.add(t.id)
        overlap = reexported & locally_defined
        self.assertEqual(overlap, set(),
                         f"studio.py 再导出的名字又被本地定义覆盖（拆族克隆残留·改 studiosub/studioprompt/studiooneclick 真源即可）：{sorted(overlap)}")

    def test_studiosub_no_undefined_globals(self):
        """studiosub 真源自洽：顶层函数体引用的全局名必须本模块有定义（防「从未跑通」的死代码再混进来）。"""
        tree = ast.parse(inspect.getsource(studiosub))
        defined = set(dir(builtins))
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.ClassDef)):
                defined.add(node.name)
            elif isinstance(node, ast.Import):
                for a in node.names:
                    defined.add((a.asname or a.name).split(".")[0])
            elif isinstance(node, ast.ImportFrom):
                for a in node.names:
                    defined.add(a.asname or a.name)
            elif isinstance(node, ast.Assign):
                for t in ast.walk(node):
                    if isinstance(t, ast.Name) and isinstance(t.ctx, ast.Store):
                        defined.add(t.id)
        problems = []
        for node in tree.body:
            if not isinstance(node, ast.FunctionDef):
                continue
            local = set()
            for sub in ast.walk(node):
                if isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Store):
                    local.add(sub.id)
                elif isinstance(sub, ast.arg):
                    local.add(sub.arg)
                elif isinstance(sub, (ast.FunctionDef, ast.ClassDef)):
                    local.add(sub.name)
            for sub in ast.walk(node):
                if isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Load):
                    if sub.id not in local and sub.id not in defined:
                        problems.append(f"{node.name} 用到未定义全局 {sub.id}@{sub.lineno}")
        self.assertEqual(problems, [], f"studiosub 存在未定义全局（死代码隐患）：{problems}")


if __name__ == "__main__":
    unittest.main()
