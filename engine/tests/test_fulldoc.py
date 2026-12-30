# -*- coding: utf-8 -*-
"""真·逐段全文输出（fulldoc.py + tool_transform_document）回归测试——钉住用户 2026-06-20「两边都要」第二步：

逐字 / 逐段 / 翻译 / 校对 / 润色 这类活，绝不能像 digest 那样压成纪要——要按段切、每段**全文转换**、
再按原序拼回整本，输出 ≥ 原文、一字不缩水。某段失败退回该段原文（绝不丢内容），整本照出。

纯 stdlib unittest、全程离线：complete_fn 用桩（绝不连任何模型），只验"分类/口径/全文输出/原序/绝不丢内容/工具出真 docx"。
跑法（engine/ 目录下）：python -m unittest tests.test_fulldoc -v
或全部引擎门禁一起：python -m unittest discover -s tests -v
"""
import base64
import glob
import os
import shutil
import sys
import tempfile
import threading
import unittest

# 让本测试无论怎么调起都能 import 到引擎包（把 engine/ 放进 sys.path）。
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import fulldoc as F  # noqa: E402
from owlagent_engine import digest as D  # noqa: E402
from owlagent_engine import tools as T  # noqa: E402
from owlagent_engine import doctools as TD  # noqa: E402


class TestClassifyOp(unittest.TestCase):
    """操作分类是逐段处理的源头——把每类代表说法 + 翻译目标语言钉死，免误把"翻译"做成"润色"。"""

    def test_translate(self):
        for s in ["把这份文档翻译成英文", "帮我译成日文", "全文英译", "请翻成法文", "translate this doc"]:
            op, _ = F.classify_op(s)
            self.assertEqual(op, "translate", s)

    def test_proofread(self):
        for s in ["逐段校对这篇稿子", "帮我校正错别字", "勘误一下", "挑错别字"]:
            self.assertEqual(F.classify_op(s)[0], "proofread", s)

    def test_polish(self):
        for s in ["润色一下全文", "帮我润饰这段", "提升文笔", "改写得更专业些"]:
            self.assertEqual(F.classify_op(s)[0], "polish", s)

    def test_verbatim(self):
        for s in ["把这段逐字整理成规范的 Word", "逐句誊抄", "整理成正式公文", "逐条规整"]:
            self.assertEqual(F.classify_op(s)[0], "verbatim", s)

    def test_ambiguous_defaults_verbatim(self):
        # 拿不准 → verbatim（最忠实、原样规范化不增删）
        for s in ["处理一下这份文档", "弄一下", ""]:
            self.assertEqual(F.classify_op(s)[0], "verbatim", s)

    def test_translate_beats_others(self):
        # 优先级：翻译 > 校对 > 润色 > 逐字。"翻译并校对" → 以翻译为准
        self.assertEqual(F.classify_op("翻译成英文并顺手校对")[0], "translate")
        self.assertEqual(F.classify_op("校对并润色")[0], "proofread")

    def test_detect_lang(self):
        cases = {
            "翻译成英文": "英文", "译成日文": "日文", "翻成中文": "中文",
            "英译": "英文", "中译": "中文", "日译": "日文",
        }
        for s, want in cases.items():
            self.assertEqual(F.classify_op(s)[1], want, s)

    def test_translate_no_lang_returns_none(self):
        # 抠不到目标语言 → None（由工具兜默认"英文"）
        self.assertIsNone(F.classify_op("帮我翻译一下")[1])


class TestBuildOpSystem(unittest.TestCase):
    """每段系统提示必须是"全文输出"口径——绝不能漏掉"绝不概括/一句不漏"的铁律，否则会被做成摘要。"""

    def test_common_rules_in_every_op(self):
        for op in ("translate", "proofread", "polish", "verbatim"):
            sysmsg = F.build_op_system(op, target="英文")
            self.assertIn("绝不概括", sysmsg, op)
            self.assertIn("一句不漏", sysmsg, op)

    def test_translate_mentions_target_lang(self):
        self.assertIn("日文", F.build_op_system("translate", target="日文"))
        # 没给目标语言 → 兜默认英文
        self.assertIn("英文", F.build_op_system("translate", target=None))

    def test_each_op_flavor(self):
        self.assertIn("校对", F.build_op_system("proofread"))
        self.assertIn("润色", F.build_op_system("polish"))
        self.assertIn("逐字", F.build_op_system("verbatim"))


class TestChunkNoLoss(unittest.TestCase):
    """fulldoc 复用 digest._chunk 切段——切完拼回必须一字不丢（忠实底座）。"""

    def test_join_equals_original(self):
        text = "甲乙丙。" * 5000
        chunks = F._chunk(text, F.SEG_CHARS)
        self.assertGreater(len(chunks), 1)
        self.assertEqual("".join(chunks), text)

    def test_segment_keeps_whitespace_only_gaps(self):
        """_chunk 会把**纯空白块整块丢掉**（末行 `if c.strip()`）——旧版拼回塞 \\n\\n 时被噪声掩盖，
        改成按原边界拼回后这就是真丢字。_segment 必须把这些空白逐字兜回（绝不丢字是本管线的命根）。"""
        text = "甲乙丙。" + "\n" * 20000 + "丁戊己。"
        chunks = F._chunk(text, F.SEG_CHARS)
        self.assertLess(len("".join(chunks)), len(text))  # 先证实 _chunk 确实丢了空白（前提成立才有这层兜底）
        seg_chunks, seps, head = F._segment(text, F.SEG_CHARS)
        self.assertEqual(seg_chunks, chunks)  # 切法一个字不改（照旧复用 digest._chunk）
        self.assertEqual(head + "".join(c + s for c, s in zip(seg_chunks, seps)), text)  # 逐字节恒等

    def test_whitespace_heavy_text_survives_whole_pipeline(self):
        # 整条管线（切→转→拼）跑一遍 identity：万余个换行一个不少
        text = "甲乙丙。" + "\n" * 20000 + "丁戊己。"
        out, _total, fails, _info = F.transform_fulltext(lambda s, u: u, text, "verbatim")
        self.assertEqual(fails, 0)  # 空白不算正文：那段"四个字 + 六千换行"绝不该被误判成缩水
        self.assertEqual(out, text)


class TestTransformFulltext(unittest.TestCase):
    """逐段全文转换的核心契约：全文输出 / 原序回填 / 某段失败退回原文（绝不丢内容）。"""

    def test_empty(self):
        for t in ("", "   "):
            out, total, fails, info = F.transform_fulltext(lambda s, u: "X", t, "verbatim")
            self.assertEqual((out, total, fails), ("", 0, 0))
            self.assertEqual(info["fallbacks"], [])
            self.assertEqual(info["total"], 0)

    def test_single_segment_success(self):
        out, total, fails, _info = F.transform_fulltext(lambda s, u: "译文：" + u, "你好世界。", "translate")
        self.assertEqual((total, fails), (1, 0))
        self.assertEqual(out, "译文：你好世界。")

    def test_single_segment_failure_keeps_original(self):
        # 单段也失败（返回空）→ 退回原文，fails=1，绝不丢内容
        out, total, fails, _info = F.transform_fulltext(lambda s, u: "", "原文一段。", "verbatim")
        self.assertEqual((out, total, fails), ("原文一段。", 1, 1))

    def test_single_segment_exception_keeps_original(self):
        def boom(s, u):
            raise RuntimeError("模型挂了")

        out, total, fails, _info = F.transform_fulltext(boom, "原文一段。", "verbatim")
        self.assertEqual((out, total, fails), ("原文一段。", 1, 1))

    def test_multi_every_segment_processed(self):
        # 每段都打上标记 → 标记次数 == 段数（证明每段都过了一遍、没漏段）
        text = "甲乙丙。" * 5000
        total_chunks = len(F._chunk(text, F.SEG_CHARS))
        out, total, fails, _info = F.transform_fulltext(lambda s, u: "T:" + u, text, "verbatim")
        self.assertEqual(total, total_chunks)
        self.assertEqual(fails, 0)
        self.assertEqual(out.count("T:"), total_chunks)

    def test_multi_order_and_no_loss(self):
        # identity 转换 + 原文无换行 → 去掉拼接插入的 \n\n 后必须 == 原文（同时验"原序"与"绝不丢字"）
        text = "甲乙丙丁戊。" * 4000
        out, total, fails, _info = F.transform_fulltext(lambda s, u: u, text, "verbatim")
        self.assertGreater(total, 1)
        self.assertEqual(fails, 0)
        self.assertEqual(out.replace("\n\n", ""), text)

    def test_multi_all_fail_keeps_whole_original(self):
        # 整本每段都失败 → 输出仍是原文逐段拼回，fails==total（最坏也绝不丢一个字）
        text = "甲乙丙。" * 5000
        total_chunks = len(F._chunk(text, F.SEG_CHARS))
        out, total, fails, _info = F.transform_fulltext(lambda s, u: "", text, "verbatim")
        self.assertEqual((total, fails), (total_chunks, total_chunks))
        self.assertEqual(out.replace("\n\n", ""), text)

    def test_multi_partial_fail_no_loss(self):
        # 一部分段"两次都失败"、一部分 identity 成功（失败退回原段=identity）→ 整本无损，且确有失败计数。
        # 按段号（而非调用序号）决定失败：加了"疑似缩水重试一次"之后，只按调用序号丢空会被重试救回来、
        # fails 归零——那是新行为的正常表现，不是这条用例要钉的东西。这条钉的是"确凿失败的段照样不丢字"。
        text = "甲乙丙。" * 5000
        seen = set()
        lock = threading.Lock()

        def flaky(s, u):
            i, _tot = F.current_segment()
            with lock:
                seen.add(i)
            return "" if i % 2 == 0 else u  # 偶数段号（第 2、4…段）两次都返回空 → 确凿失败、退回原段

        out, total, fails, info = F.transform_fulltext(flaky, text, "verbatim")
        self.assertGreater(fails, 0)
        self.assertLessEqual(fails, total)
        self.assertEqual(len(info["fallbacks"]), fails)  # 退回的段逐段记账，回执才列得出来
        self.assertEqual(seen, set(range(1, total + 1)))  # 每段都被处理过（段号 1..total 全覆盖）
        self.assertEqual(out, text)  # 失败段退回原段=identity → 整本仍逐字无损

    def test_transient_empty_is_rescued_by_retry(self):
        # 只是一次性抽风（第一次返回空、重试给全文）→ 重试救回来：fails==0、retries>0，绝不白白退回原文
        text = "甲乙丙。" * 5000

        def flaky(s, u):
            # 靠 system 里有没有那句"二次强调"判断是不是重试轮（并发下按调用序号数奇偶不可靠）
            return u if F._RETRY_SUFFIX in s else ""

        out, total, fails, info = F.transform_fulltext(flaky, text, "verbatim")
        self.assertEqual(fails, 0)
        self.assertEqual(info["retries"], total)
        self.assertEqual(out, text)

    def test_status_cb_called(self):
        calls = []
        F.transform_fulltext(lambda s, u: u, "甲乙丙。" * 5000, "verbatim", status_cb=calls.append)
        self.assertTrue(calls)  # 逐段进度有播报


class TestShrinkGuard(unittest.TestCase):
    """T175 逐段缩水校验：疑似缩水 → 换硬提示重做一次；两次都确凿不达标才退回该段原文并**逐段记账**。
    命门＝绝不丢字：宁可回执里老老实实说「第 N 段没能补齐」，也绝不静默交一份缩水的成稿。
    同样命门的另一面（铁律 0）＝**绝不把「合格但偏紧凑」的产出丢掉**换回一段没处理的原文。"""

    def test_shrink_triggers_one_retry(self):
        # 第一次回 200 字摘要、重试给全文 → 重试计数 1、无退回段、全文进成品
        text = "甲乙丙丁戊。" * 1000  # 单段
        def stub(s, u):
            return u if F._RETRY_SUFFIX in s else "以下是本段摘要：讲了甲乙丙丁戊若干轮。"

        out, total, fails, info = F.transform_fulltext(stub, text, "verbatim")
        self.assertEqual((total, fails), (1, 0))
        self.assertEqual(info["retries"], 1)
        self.assertEqual(info["fallbacks"], [])
        self.assertEqual(out, text)

    def test_shrink_twice_falls_back_and_records(self):
        # 只有第 3 段（index==2）两次都回 200 字摘要 → 那一段退回原文，且逐段记账（回执据此列"第 3 段（约 6000 字）"）
        text = "甲乙丙。" * 5000
        chunks = F._chunk(text, F.SEG_CHARS)
        self.assertGreaterEqual(len(chunks), 3)

        def stub(s, u):
            i, _tot = F.current_segment()
            return ("以下是本段摘要：" + "要点若干。" * 30) if i == 3 else u

        out, total, fails, info = F.transform_fulltext(stub, text, "verbatim")
        self.assertEqual(fails, 1)
        self.assertEqual(info["retries"], 1)
        self.assertEqual(len(info["fallbacks"]), 1)
        self.assertEqual(info["fallbacks"][0]["index"], 2)             # 0 起段号 → 回执里报"第 3 段"
        self.assertTrue(5900 <= info["fallbacks"][0]["chars"] <= 6100)  # 约 6000 字
        self.assertEqual(out, text)                                     # 退回的是原段逐字，整本一字不丢

    def test_translate_en_50_percent_not_shrunk(self):
        # 中→英字符本来就会变多/变少，50% 不该被判疑似（英文线 0.45）
        text = "甲乙丙丁戊。" * 1000

        def half(s, u):
            self.assertNotIn(F._RETRY_SUFFIX, s)  # 压根不该走到重试
            return u[: len(u) // 2]

        out, total, fails, info = F.transform_fulltext(half, text, "translate", target="英文")
        self.assertEqual((total, fails), (1, 0))
        self.assertEqual(info["retries"], 0)
        self.assertEqual(len(out), len(text) // 2)  # 用的是模型那份，不是原文

    def test_translate_zh_35_percent_not_shrunk(self):
        # 英→中字符会大幅变少，35% 也不该判疑似（中文线 0.3）——只认 'en'/'ja' 的表在这里必错
        text = "A quick brown fox jumps over the lazy dog. " * 400

        def third(s, u):
            self.assertNotIn(F._RETRY_SUFFIX, s)
            return u[: int(len(u) * 0.35)]

        _out, _total, fails, info = F.transform_fulltext(third, text, "translate", target="中文")
        self.assertEqual((fails, info["retries"]), (0, 0))

    def test_short_but_valid_output_is_kept(self):
        """铁律 0 钉子：偏短但成立的产出**照样采用**。
        丢掉一份合格却紧凑的译文、换回一段没翻译的原文，才是把「本来能做到的事」换成「做不到」。"""
        text = "甲乙丙丁戊。" * 1000  # 单段·verbatim → 疑似线 0.6、硬地板 0.3

        def half(s, u):
            return "△" + u[: int(len(u) * 0.5) - 1]  # 50%：低于疑似线、远高于硬地板；带记号证明用的是模型那份

        out, _total, fails, info = F.transform_fulltext(half, text, "verbatim")
        self.assertEqual(fails, 0)                 # **没有**退回原文
        self.assertEqual(info["retries"], 1)       # 疑似 → 试过一次
        self.assertEqual(len(info["short"]), 1)    # 但如实备案"这段偏短"
        self.assertTrue(out.startswith("△"))       # 成品里是模型那份

    def test_hard_floor_falls_back(self):
        # 6000 字的段两次都只回 20 字（跌破硬地板）→ 确凿缩水，退回原段并记账
        text = "甲乙丙。" * 5000
        _out, _total, fails, info = F.transform_fulltext(lambda s, u: "只回二十个字的产出。", text, "verbatim")
        self.assertGreater(fails, 0)
        self.assertEqual(len(info["fallbacks"]), fails)

    def test_summary_head_in_source_not_misjudged(self):
        """防误伤：原段本身就以「以下是…」开头时，产出同样开头不算摘要——
        误判会把一段好好的校对稿丢掉、换回原文＝弱化能力。"""
        text = "以下是本次会议议程：第一项甲乙丙。" * 400

        def echo(s, u):
            self.assertNotIn(F._RETRY_SUFFIX, s)
            return u

        _out, _total, fails, info = F.transform_fulltext(echo, text, "verbatim")
        self.assertEqual((fails, info["retries"]), (0, 0))

    def test_env_ratio_clamped(self):
        """阈值可由 OWLAGENT_FULLDOC_SHRINK_RATIO 调整，且钳到 [0, 1]（>1 等于要求产出比原文还长，荒唐）。"""
        key = "OWLAGENT_FULLDOC_SHRINK_RATIO"
        old = os.environ.get(key)
        try:
            for raw, want in (("0.9", 0.9), ("2", 1.0), ("-1", 0.0), ("abc", 0.6), ("", 0.6)):
                os.environ[key] = raw
                self.assertEqual(F._env_ratio(key, 0.6), want, raw)
            os.environ.pop(key, None)
            self.assertEqual(F._env_ratio(key, 0.6), 0.6)  # 没设就用默认
        finally:
            if old is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = old

    def test_shrink_guard_can_be_disabled(self):
        """filewrite 的「重排/精简」那条路要求变短是**用户要的**，判它缩水就是拒绝干活（铁律 0）——
        关掉两个闸后 10 字摘要照单全收、零重试、零退回，行为与加闸前逐字一致。"""
        text = "甲乙丙。" * 5000
        out, _total, fails, info = F.transform_fulltext(
            lambda s, u: "以下是精简后的一句话。", text, "verbatim",
            shrink_ratio=0.0, summary_guard=False,
        )
        self.assertEqual((fails, info["retries"]), (0, 0))
        self.assertEqual(info["short"], [])
        self.assertIn("以下是精简后的一句话。", out)

    def test_empty_still_falls_back_when_guard_disabled(self):
        # 闸关了，但"空产出/抛错退回原段"这条老规矩绝不能跟着关掉（否则就是丢内容）
        text = "甲乙丙。" * 5000
        out, total, fails, _info = F.transform_fulltext(
            lambda s, u: "", text, "verbatim", shrink_ratio=0.0, summary_guard=False,
        )
        self.assertEqual(fails, total)
        self.assertEqual(out, text)

    def test_current_segment_visible_to_complete_fn(self):
        # 注入的 complete_fn 能拿到"第 i/共 N 段"（限流退避时靠它播报进度，否则界面几分钟死等）
        text = "甲乙丙。" * 5000
        seen, lock = set(), threading.Lock()

        def probe(s, u):
            with lock:
                seen.add(F.current_segment())
            return u

        _out, total, _fails, _info = F.transform_fulltext(probe, text, "verbatim")
        self.assertEqual(seen, {(i, total) for i in range(1, total + 1)})
        self.assertEqual(F.current_segment(), (0, 0))  # 出了逐段处理就归零，绝不留跨轮残留

    def test_retry_hint_visible_to_complete_fn(self):
        # 自带 system 的调用方（filewrite 重排路）靠 retry_hint() 把重试硬提示补回去，否则重试等于白问一遍
        text = "甲乙丙丁戊。" * 1000
        hints = []

        def stub(s, u):
            hints.append(F.retry_hint())
            return u if F._RETRY_SUFFIX in s else "以下是本段摘要：略。"

        F.transform_fulltext(stub, text, "verbatim")
        self.assertEqual(hints, ["", F._RETRY_SUFFIX])

    def test_join_uses_original_boundaries(self):
        """按原切点边界拼回：identity 产出必须与原文**逐字节相等**，且不新增段落断裂（\\n\\n 计数不增）。"""
        text = "# 标题\n\n正文一段。这是第二句。\n\n## 小节\n- 要点一\n- 要点二\n\n" * 800
        out, total, fails, _info = F.transform_fulltext(lambda s, u: u, text, "verbatim")
        self.assertGreater(total, 1)
        self.assertEqual(fails, 0)
        self.assertEqual(out, text)
        self.assertEqual(out.count("\n\n"), text.count("\n\n"))

    def test_latin_glue_space_between_segments(self):
        """拼回不再无脑塞 \\n\\n 之后，两段之间原文没空白、两侧又都是拉丁字符时补一个半角空格——
        否则译文会出现 '…is complete.This clause…' 这种黏连。"""
        results = ["Clause one is complete.", "This clause follows."]
        glued = F._assemble(results, [True, True], ["", ""], "")
        self.assertEqual(glued, "Clause one is complete. This clause follows.")
        # 两段都是原文回填时**一个字不加**（保原文逐字）
        raw = F._assemble(results, [False, False], ["", ""], "")
        self.assertEqual(raw, "Clause one is complete.This clause follows.")
        # 原文本来就有空白时照原样用它，绝不再加一个
        keep = F._assemble(results, [True, True], ["\n\n", ""], "")
        self.assertEqual(keep, "Clause one is complete.\n\nThis clause follows.")
        # 硬切落在词中间（左边收尾是字母）时**绝不补空格**——补了就是把一个词劈成两半
        mid = F._assemble(["internatio", "nalization"], [True, True], ["", ""], "")
        self.assertEqual(mid, "internationalization")


class TestSplitMarkdownVolumes(unittest.TestCase):
    """tools._split_markdown_volumes 是 make_document（主力功能）与 transform_document 共用的「超长自动分卷」底座，
    铁律＝『只在行边界切·绝不切断一行·绝不丢一个字』。此前零测试覆盖，专钉它的「绝不丢字」契约——
    谁日后动切分边界把内容切丢了，立刻红（出整本几十万字 Word 时这道缝一断就静默缩水）。"""

    @staticmethod
    def _content_chars(s):
        # 比「内容字符」是否守恒：卷与卷接缝处的纯空行会被修掉（多文件各自成稿·属设计内的装饰性裁剪），
        # 故只比非空白字符——这些一个都不能少（真·绝不丢字）。
        return "".join(s.split())

    def test_under_limit_single_volume(self):
        s = "甲乙丙。\n" * 100
        self.assertEqual(T._split_markdown_volumes(s, limit=10000), [s])  # 不超长→原样单元素返回

    def test_multi_volume_no_content_loss(self):
        body = "".join(f"## 第{i}章\n这一章正文甲乙丙丁戊。\n\n" for i in range(2000))
        vols = T._split_markdown_volumes(body, limit=5000)
        self.assertGreater(len(vols), 1)
        self.assertEqual(self._content_chars("\n".join(vols)), self._content_chars(body))  # 拼回去内容字一个不少

    def test_each_volume_within_limit(self):
        body = "甲乙丙丁戊。\n" * 5000
        limit = 3000
        vols = T._split_markdown_volumes(body, limit=limit)
        self.assertGreater(len(vols), 1)
        for v in vols:
            self.assertLessEqual(len(v), limit)  # 每卷都不超限

    def test_lines_not_split_at_soft_boundary(self):
        # 普通分卷绝不腰斩一行：每卷按 \n 拆出来的行，都是原文里完整存在过的整行
        body = "".join(f"第{i}行的完整内容甲乙丙。\n" for i in range(4000))
        orig_lines = set(body.split("\n"))
        vols = T._split_markdown_volumes(body, limit=6000)
        self.assertGreater(len(vols), 1)
        for v in vols:
            for ln in v.split("\n"):
                self.assertIn(ln, orig_lines)  # 没有半行/被腰斩的行

    def test_no_newline_blob_hard_split_lossless(self):
        # 极端无换行超长单行 → 硬切成若干≤limit的块、拼回去一个字不丢
        blob = "甲" * 25000
        limit = 4000
        vols = T._split_markdown_volumes(blob, limit=limit)
        self.assertGreater(len(vols), 1)
        for v in vols:
            self.assertLessEqual(len(v), limit)
        self.assertEqual("".join(vols), blob)  # 无换行场景拼回＝原文（硬切也绝不丢字）


class _ToolBase(unittest.TestCase):
    """工具层：注入对话模型回退链 + 用桩替掉 digest._summarize（绝不真连模型）。"""

    def setUp(self):
        self._orig = D._summarize
        T.set_chat_providers([{"baseURL": "http://x", "model": "m"}])

    def tearDown(self):
        D._summarize = self._orig
        T.set_chat_providers(None)

    def _patch(self, fn):
        D._summarize = fn


class TestTransformDocumentTool(_ToolBase):
    def test_no_providers_friendly(self):
        T.set_chat_providers(None)
        r = T.tool_transform_document({"instruction": "翻译成英文", "content": "你好。"})
        self.assertIsInstance(r, str)
        self.assertIn("没有可用的对话模型", r)

    def test_empty_content_friendly(self):
        r = T.tool_transform_document({"instruction": "翻译成英文"})
        self.assertIsInstance(r, str)
        self.assertIn("没拿到要转换的原文", r)

    def test_translate_makes_real_docx(self):
        self._patch(lambda providers, system, user, **kw: "[EN]" + user)  # 桩：保留全部原文字符、加前缀证明过了模型
        r = T.tool_transform_document({"instruction": "把这份逐字翻译成英文", "content": "你好世界。" * 300, "title": "测试译稿"})
        self.assertIsInstance(r, dict)
        self.assertIn("file", r["side"])
        ev = r["side"]["file"]
        self.assertEqual(ev["ext"], "docx")
        data = base64.b64decode(ev["b64"])
        self.assertTrue(data.startswith(b"PK\x03\x04"))  # 真·Office(zip) 文件，不是空壳
        self.assertIn("翻译成英文", r["text"])  # 如实说明做的是翻译

    def test_default_name_by_op(self):
        self._patch(lambda providers, system, user, **kw: user)
        r = T.tool_transform_document({"instruction": "帮我校对这篇稿子", "content": "甲乙丙。" * 50})
        self.assertEqual(r["side"]["file"]["name"], "校对稿")  # 没给 title → 按操作类型起名
        self.assertIn("校对", r["text"])

    def test_explicit_op_overrides(self):
        self._patch(lambda providers, system, user, **kw: user)
        r = T.tool_transform_document({"op": "polish", "content": "甲乙丙。" * 50})
        self.assertEqual(r["side"]["file"]["name"], "润色稿")
        self.assertIn("润色", r["text"])

    def test_failure_count_reported_no_loss(self):
        self._patch(lambda providers, system, user, **kw: "")  # 整本每段都失败 → 退回原文、如实报"保留了原文"
        r = T.tool_transform_document({"instruction": "翻译成英文", "content": "甲乙丙。" * 3000, "title": "稿"})
        self.assertIsInstance(r, dict)
        self.assertIn("保留了原文", r["text"])  # 如实告知有段落退回原文，绝不假装全转成功
        data = base64.b64decode(r["side"]["file"]["b64"]) if "file" in r["side"] else base64.b64decode(r["side"]["files"][0]["b64"])
        self.assertTrue(data.startswith(b"PK\x03\x04"))

    def test_receipt_lists_fallback_segments(self):
        """T175 命门：某段两次都被判为「写成了摘要」而退回原文时，回执必须**逐段列出是哪一段、多少字**，
        并且绝不再说「整本一字不缩水」——宁可老实说没补齐，也不静默交一份缩水的成稿。"""
        def stub(providers, system, user, **kw):
            i, _tot = F.current_segment()
            return ("以下是本段摘要：" + "要点若干。" * 20) if i == 3 else user

        self._patch(stub)
        r = T.tool_transform_document({"instruction": "翻译成英文", "content": "甲乙丙。" * 5000, "title": "稿"})
        self.assertIsInstance(r, dict)
        self.assertIn("第 3 段（约 ", r["text"])
        self.assertIn("保留原文", r["text"])
        self.assertIn("保留了原文", r["text"])
        # 有段落没补齐就绝不敢再夸口——回执里连「一字不缩水 / 未缩水」这类字样都不许出现
        self.assertNotIn("一字不缩水", r["text"])
        self.assertNotIn("未缩水", r["text"])
        self.assertEqual([d["index"] for d in r["meta"]["fulldoc"]["fallbacks"]], [2])

    def test_receipt_says_no_shrink_when_all_ok(self):
        self._patch(lambda providers, system, user, **kw: user)
        r = T.tool_transform_document({"instruction": "翻译成英文", "content": "甲乙丙。" * 3000, "title": "稿"})
        self.assertIn("未缩水", r["text"])
        self.assertNotIn("保留原文", r["text"])
        self.assertEqual(r["meta"]["fulldoc"]["fallbacks"], [])
        self.assertEqual(r["meta"]["fulldoc"]["short"], [])
        self.assertGreaterEqual(r["meta"]["fulldoc"]["total"], 1)

    def test_receipt_flags_kept_but_short_segments(self):
        """一段都没退回，但有段落重做后仍明显短于原文时，**照样不许说「未缩水」**——
        那种段落已采用（丢了它换回没翻译的原文才是弱化能力），但必须在回执里点名请用户核对，绝不混过去。"""
        # 英文线 0.45、硬地板 0.225：30% 落在两者之间＝采用 + 记账「偏短」
        self._patch(lambda providers, system, user, **kw: user[: int(len(user) * 0.3)])
        r = T.tool_transform_document({"instruction": "翻译成英文", "content": "甲乙丙。" * 3000, "title": "稿"})
        self.assertIsInstance(r, dict)
        self.assertEqual(r["meta"]["fulldoc"]["fallbacks"], [])   # 一段都没退回原文
        self.assertGreaterEqual(len(r["meta"]["fulldoc"]["short"]), 1)
        self.assertIn("产出仅约原文", r["text"])
        self.assertIn("已采用但请用户核对", r["text"])
        self.assertNotIn("未缩水", r["text"])
        self.assertNotIn("一字不缩水", r["text"])

    def test_fallback_note_caps_the_list(self):
        # 退回段很多时只逐条列前 8 段、其余报数（工具回灌有字数上限，防刷屏挤掉有用信息）
        info = {"fallbacks": [{"index": i, "chars": 6000} for i in range(20)], "retries": 3, "short": [], "total": 40}
        note = TD._fallback_note(info)
        self.assertIn("第 1 段（约 6000 字）保留原文", note)
        self.assertIn("第 8 段（约 6000 字）保留原文", note)
        self.assertNotIn("第 9 段", note)
        self.assertIn("另 12 段同样保留原文", note)
        self.assertIn("3 段首次产出偏短", note)
        self.assertEqual(TD._fallback_note({"fallbacks": [], "retries": 5}), "")  # 没退回段也没偏短段就一个字不啰嗦

    def test_fallback_note_lists_kept_but_short_segments(self):
        """采用了、但重做后仍明显短于原文的段也得点名——不点名就是「看着完整、其实偷偷压过」的静默缩水。
        （这类段**照样采用**：丢了它换回一段没处理的原文才是弱化能力；但必须在回执里如实说出来。）"""
        note = TD._fallback_note({"fallbacks": [], "retries": 2, "total": 9,
                                  "short": [{"index": 4, "ratio": 0.31}, {"index": 6, "ratio": 0.28}]})
        self.assertIn("第 5 段（产出仅约原文 31%）", note)
        self.assertIn("第 7 段（产出仅约原文 28%）", note)
        self.assertIn("已采用但请用户核对", note)
        self.assertNotIn("保留了原文", note)  # 一段都没退回就别乱说退回
        # 偏短段也会逐条列到 8 段封顶、其余报数
        many = TD._fallback_note({"fallbacks": [], "retries": 0,
                                  "short": [{"index": i, "ratio": 0.3} for i in range(12)]})
        self.assertIn("第 8 段（产出仅约原文 30%）", many)
        self.assertNotIn("第 9 段", many)
        self.assertIn("另 4 段同样偏短", many)


class TestDigestStashHandoff(_ToolBase):
    """#206↔#205 接缝（整条"绝不缩水"的命脉·端到端钉死）：超长 segment_local「对话内上传」被 digest
    完整落盘后，transform_document 必须能凭指针里的 source_path 把整本原文读回、逐段全文转换出真 docx。
    两侧各自单测都绿，但这道缝一断（落盘路径格式变了 / 读取端越界护栏改了 / 指针不再带路径）就**静默缩水**，
    故单独钉死。受管根指临时目录、用桩替模型，绝不连网、不污染真受管根。"""

    def setUp(self):
        super().setUp()
        self._root = tempfile.mkdtemp(prefix="owlagent_handoff_test_")
        self._orig_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._root

    def tearDown(self):
        if self._orig_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._orig_root
        shutil.rmtree(self._root, ignore_errors=True)
        super().tearDown()

    def test_stashed_fulltext_read_back_and_transformed(self):
        # 桩：每段加 [EN] 前缀、其余字符原样 → 既证"过了模型"又证"一字没少"
        self._patch(lambda providers, system, user, **kw: "[EN]" + user)
        original = "甲乙丙。" * 50000  # 200000 字 > 150000 → digest 落盘改道、绝不压缩
        msgs = [{"role": "user", "content": "把这份文档逐字翻译成英文",
                 "files": [{"name": "合同", "text": original}]}]
        D.condense_media([{"baseURL": "http://x", "model": "m"}], msgs)
        # 这份附件已被改写成指针：叫模型改走 transform_document，并给出落盘原文的路径
        pointer = msgs[0]["files"][0]["text"]
        self.assertIn("transform_document", pointer)
        self.assertIn("source_path", pointer)
        # digest 确实落了恰一个原文文件，且指针指向的就是它
        stashed = glob.glob(os.path.join(os.path.realpath(self._root), "_pending_fulltext", "*.txt"))
        self.assertEqual(len(stashed), 1)
        self.assertIn(os.path.basename(stashed[0]), pointer)
        # 指针第二行＝落盘原文绝对路径；照模型据指针调 transform_document 的真实走法，用它当 source_path
        src = pointer.split("\n")[1].strip()
        self.assertEqual(os.path.basename(src), os.path.basename(stashed[0]))
        r = T.tool_transform_document({"instruction": "把这份逐字翻译成英文", "source_path": src, "title": "合同译稿"})
        # 整本读回、逐段全文转换、出真 docx（PK 签名）——这道缝是活的、绝不缩水
        self.assertIsInstance(r, dict)
        ev = r["side"]["file"] if "file" in r["side"] else r["side"]["files"][0]
        data = base64.b64decode(ev["b64"])
        self.assertTrue(data.startswith(b"PK\x03\x04"))
        self.assertIn("翻译成英文", r["text"])  # 如实说明做的是翻译（绝不悄悄改做别的）


if __name__ == "__main__":
    unittest.main()
