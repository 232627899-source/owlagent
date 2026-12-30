# -*- coding: utf-8 -*-
"""演示文稿页数目标（T125·2026-09-05）：用户说「做 30 页」就真出 30 页。

闭环＝**数出来不够就接着补**（确定性拆节补页 + 差额诚实回执），不是数出来不够只报个数。
铁律 0 两条钉死：① 页数**只放宽不收窄**（多于目标一律不动，绝不删页＝绝不弄丢内容）；
② 补页只改 markdown 本身、旁车记的就是真正渲染那份 → 「在线编辑重渲与原件分毫不差」这条既有能力毫发无损。
全程 with_images=False / 无生图上下文，零网络零花钱。
"""
import io
import unittest

from owlagent_engine import tools  # noqa: F401  先加载注册表（doctools ← tools 有循环导入，必须 tools 先进）
from owlagent_engine import doctools, wordcount
from owlagent_engine.pptxgen import markdown_to_pptx


def _md(sections: int, bullets: int = 6) -> str:
    """造一段结构确定的演示大纲：sections 个小节、每节 bullets 条要点。"""
    body = "\n\n".join(
        "## 第%d节\n\n" % i + "\n".join("- 第%d节要点%d" % (i, j) for j in range(1, bullets + 1))
        for i in range(1, sections + 1)
    )
    return "# 年度汇报\n\n" + body


def _slides(data: bytes) -> int:
    from pptx import Presentation

    return len(Presentation(io.BytesIO(data)).slides)


def _pages_of(md: str, title: str = "年度汇报") -> int:
    """探针口径：不配图渲一遍数 role_sink 条数（每张幻灯片恰好一条）。"""
    roles = []
    markdown_to_pptx(title, md, with_images=False, role_sink=roles)
    return len(roles)


class TestProbeRuler(unittest.TestCase):
    def test_probe_matches_real_render(self):
        md = _md(4)
        roles = []
        data = markdown_to_pptx("年度汇报", md, with_images=False, role_sink=roles)
        self.assertEqual(len(roles), _slides(data), "role_sink 条数＝真实页数（页数真源，绝不另写公式）")

    def test_split_adds_exactly_one_page_each(self):
        md = _md(4)
        base = _pages_of(md)
        for need in (1, 2, 3, 4):
            self.assertEqual(_pages_of(wordcount.split_sections_for_pages(md, need)), base + need,
                             "拆一节＝多一页，确定性")


class TestTargetPagesClosure(unittest.TestCase):
    def setUp(self):
        wordcount.clear_doc_gap()
        wordcount.set_word_target(0)
        wordcount.set_page_target(0)

    tearDown = setUp

    def _make(self, md, **extra):
        args = {"format": "pptx", "title": "年度汇报", "content": md, "with_images": False}
        args.update(extra)
        return doctools.tool_make_document(args)

    def test_hits_target_within_one(self):
        md = _md(4)                       # 自然 7 页
        natural = _pages_of(md)
        target = natural + 4
        res = self._make(md, target_pages=target)
        self.assertIsInstance(res, dict)
        got = _slides(res["side"]["file"]["b64"] and __import__("base64").b64decode(res["side"]["file"]["b64"]))
        self.assertLessEqual(abs(got - target), 1, "目标 %d 页 → 实际 %d 页（允许 ±1）" % (target, got))
        self.assertEqual(wordcount.doc_gap(), {}, "补够了就没有差额账")

    def test_twenty_samples_all_within_one(self):
        """「一次达标率」的离线确定性代理：4 种结构 × 5 个页数目标＝20 例，全部落在 ±1。

        取样范围＝**确定性补页够得着的那一档**（缺口不超过可拆小节数）——这就是这一层机制的能力边界，
        超出这一档由差额账交给模型补小节（见 test_beyond_reach_is_honest，绝不假装也能一次到位）。
        """
        misses = []
        for sections, bullets in ((5, 6), (6, 6), (8, 8), (10, 4)):
            md = _md(sections, bullets)
            natural = _pages_of(md)
            for extra in (1, 2, 3, 4, 5):
                target = natural + extra
                got = _pages_of(wordcount.split_sections_for_pages(md, target - natural))
                if abs(got - target) > 1:
                    misses.append((sections, bullets, target, got))
        self.assertEqual(misses, [], "20 例补页样本必须全部落在目标 ±1：%r" % (misses,))

    def test_beyond_reach_is_honest(self):
        """缺口超过可拆小节数（拆无可拆）→ 补到能补的极限就停，**如实**记差额账让模型补小节。

        绝不为了凑页数把要点拆碎成一句一页——那是把「做够」变成「看起来做够」，比少做更糟。
        """
        md = _md(3, 6)                      # 只有 3 个小节可拆 → 顶多补 3 页
        natural = _pages_of(md)
        res = self._make(md, target_pages=natural + 5)
        got = _slides(__import__("base64").b64decode(res["side"]["file"]["b64"]))
        self.assertEqual(got, natural + 3, "补到拆无可拆为止（不多不少）")
        self.assertTrue(res["side"]["file"], "补不齐也必须先把文件交出去")
        gap = wordcount.doc_gap()
        self.assertEqual(gap.get("kind"), "pages")
        self.assertEqual(gap.get("gap"), natural + 5 - got, "差几页如实记几页")

    def test_more_pages_than_target_untouched(self):
        """★只放宽不收窄：页数多于目标一律不动（绝不删页），也不记差额账、不啰嗦。"""
        md = _md(8)
        natural = _pages_of(md)
        res = self._make(md, target_pages=max(1, natural - 5))
        got = _slides(__import__("base64").b64decode(res["side"]["file"]["b64"]))
        self.assertEqual(got, natural, "多于目标一个页都不许删")
        self.assertEqual(res["side"]["file"]["source"]["markdown"], md, "原文逐字节未改")
        self.assertEqual(wordcount.doc_gap(), {}, "多了不算差额")

    def test_no_target_is_byte_identical(self):
        """不给 target_pages ＝ 逐字节零回归（旁车 markdown 就是原始入参）。"""
        md = _md(4)
        res = self._make(md)
        self.assertEqual(res["side"]["file"]["source"]["markdown"], md)
        self.assertEqual(_slides(__import__("base64").b64decode(res["side"]["file"]["b64"])), _pages_of(md))
        self.assertEqual(wordcount.doc_gap(), {})

    def test_source_sidecar_is_the_rendered_markdown(self):
        """★命根子：补页后旁车记的必须是**真正渲染那一份**，否则在线编辑重渲会与原件对不上。"""
        md = _md(4)
        target = _pages_of(md) + 3
        res = self._make(md, target_pages=target)
        side_md = res["side"]["file"]["source"]["markdown"]
        self.assertNotEqual(side_md, md, "补过页了，旁车不该还是原文")
        self.assertIn("（续）", side_md)
        self.assertEqual(_pages_of(side_md), _slides(__import__("base64").b64decode(res["side"]["file"]["b64"])),
                         "拿旁车重渲＝与成品页数分毫不差")

    def test_fill_never_loses_a_word(self):
        """补页只重排行 + 插续节标题，正文一个字都不增删。"""
        md = _md(4)
        target = _pages_of(md) + 3
        res = self._make(md, target_pages=target)
        side_md = res["side"]["file"]["source"]["markdown"]
        keep = [l for l in md.split("\n") if l.strip() and not l.lstrip().startswith("#")]
        after = [l for l in side_md.split("\n") if l.strip() and not l.lstrip().startswith("#")]
        self.assertEqual(keep, after, "要点一行不少、一字不改")

    def test_shortfall_reports_gap_and_keeps_file(self):
        """补不齐（没有可拆的节）→ 文件照出 + 回执如实说还差几页 + 记差额账让下一轮补小节。"""
        md = "# 汇报\n\n## A\n\n- a1\n- a2\n\n## B\n\n- b1\n- b2\n"   # 每节 2 条，拆不动
        res = self._make(md, target_pages=30)
        self.assertTrue(res["side"]["file"], "★补不齐也必须先把文件交出去")
        self.assertIn("差 ", res["text"])
        self.assertIn("页", res["text"])
        gap = wordcount.doc_gap()
        self.assertEqual(gap.get("kind"), "pages")
        self.assertEqual(gap.get("target"), 30)

    def test_module_target_used_when_model_omits_it(self):
        wordcount.set_page_target(_pages_of(_md(4)) + 3)   # cli_chat 从用户原话注进来的同源值
        md = _md(4)
        res = self._make(md)
        self.assertIn("（续）", res["side"]["file"]["source"]["markdown"], "模型没填就吃本轮注入的页数目标")


class TestImagesNotRedrawn(unittest.TestCase):
    """补页探针**不生图**：整条链路 generate_all 最多调一次（探针那趟一次都不调）。"""

    def setUp(self):
        wordcount.clear_doc_gap()
        wordcount.set_page_target(0)

    tearDown = setUp

    def test_probe_does_not_generate_images(self):
        from owlagent_engine import ppt_assets

        calls = {"n": 0}
        _orig_gen, _orig_avail = ppt_assets.generate_all, ppt_assets.available
        ppt_assets.generate_all = lambda *a, **k: calls.__setitem__("n", calls["n"] + 1)
        ppt_assets.available = lambda: True
        try:
            md = _md(4)
            doctools.tool_make_document({"format": "pptx", "title": "配图汇报", "content": md,
                                         "with_images": True, "target_pages": _pages_of(md) + 3})
        finally:
            ppt_assets.generate_all, ppt_assets.available = _orig_gen, _orig_avail
        self.assertLessEqual(calls["n"], 1, "探针那趟 with_images=False，绝不多花一次生图")


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
