# -*- coding: utf-8 -*-
"""门禁：网页抓取·临时进度台账（fetchledger）—— 治用户 2026-07-15 真机「网页抓取老是重复抓取、在原地打转」。

背景：web_fetch **无状态**、引擎又是「一轮对话一个子进程」（模块级变量按轮清空），模型一丢上下文就把同一批网址
反复重抓、永远抓不完。对策＝给每个抓取任务开一座**临时台账夹**（落受管根下「网页抓取临时」）：每抓成功一页存一份 .md +
记进「抓取索引.json」（按规整网址去重）；抓之前先查台账**抓过就跳过、绝不重复联网**（这就是"原地打转"的解药）；台账落盘、
跨轮持久 → 随时"接着上次进度继续抓还没抓过的"；闲置超 TTL（12h·视作完成/放弃）→ 下次一活动整座自动清掉、绝不占磁盘。

本组把每条红线钉死：
  ① 规整网址（去重键）：scheme/主机小写、丢 #fragment、**保留 path/query**（分页靠 query 区分绝不能抹）、非 http(s)→空串；
  ② record 一次成功抓取：正文原样存进临时夹的一份 .md（在 pages/ 子夹）+ 更新索引 + 刷新人话「抓取进度.md」；
  ③ lookup 去重命中：同址第二次直接返回台账条目（含 abs_file 绝对路径），供上层"跳过、不重复联网"；
  ④ 自愈：那份 .md 被删了 → lookup 按"没抓过"处理（返回 None），内容有机会重新抓；
  ⑤ TTL 自动清理：把索引 mtime 往前拨过 TTL → 下次 lookup/sweep 整座夹连 .md 带索引一起删掉（"完事就删")；没过期→纹丝不动；
  ⑥ cleanup 立刻清：任务明确结束时不看 TTL 直接清空整座台账；
  ⑦ 端到端·绝不重复联网：连着两次 tool_web_fetch 同一个网址 → 第二次走台账**跳过**、**底层 opener 只被真正打开过一次**
     （钉死"原地打转"不再复现）。

全程纯本地文件操作、无网络无模型（端到端那条把 opener 整段桩替、离线零真请求）、受管根锚临时目录、跑完即清。
钉死：谁日后把去重跳过那步去了、或把"完事自动删"改没了、或把规整网址把 query 抹了（分页全撞成一页），立刻红灯。
"""
import os
import time
import json
import tempfile
import unittest
from pathlib import Path

from owlagent_engine import fetchledger
from owlagent_engine import fsafety
from owlagent_engine import tools
from owlagent_engine import webtools


class _Base(unittest.TestCase):
    """受管根锚到临时目录、跑完即清（每个用例都在自己的干净受管根里，绝不碰用户真实工作区）。"""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="owlagent-fetchledger-"))
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = str(self.tmp)
        from owlagent_engine import webtools

        webtools._FETCH_REPEATS.clear()  # 「本轮同一网址撞上台账几次」从零起（别的用例留下的计数不带进来）

    def tearDown(self):
        import shutil
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _ledger_dir(self) -> Path:
        return fsafety.managed_root() / fetchledger._LEDGER_DIRNAME

    def _index_path(self) -> Path:
        return self._ledger_dir() / fetchledger._INDEX_NAME


# ============== ① 规整网址（去重键） ==============
class TestNormalizeUrl(_Base):
    def test_scheme_and_host_lowercased_fragment_dropped_path_query_kept(self):
        got = fetchledger.normalize_url("HTTP://Example.COM/Path/A?b=1&C=2#frag")
        # scheme/主机小写；#fragment 丢掉；path 大小写原样保留；query 原样保留
        self.assertEqual(got, "http://example.com/Path/A?b=1&C=2")

    def test_fragment_only_difference_dedupes_to_same_key(self):
        a = fetchledger.normalize_url("https://a.com/p")
        b = fetchledger.normalize_url("https://a.com/p#section-2")
        self.assertEqual(a, b, "只差 #锚点 视为同一页（去重键相同）")

    def test_query_difference_stays_distinct(self):
        p2 = fetchledger.normalize_url("https://a.com/list?page=2")
        p3 = fetchledger.normalize_url("https://a.com/list?page=3")
        self.assertNotEqual(p2, p3, "分页常靠 query 区分——绝不能抹掉，第 2 页第 3 页必须是不同的键")

    def test_non_http_and_garbage_return_empty(self):
        for bad in ("", "   ", "ftp://x/y", "file:///etc/passwd", "not a url", "javascript:alert(1)"):
            self.assertEqual(fetchledger.normalize_url(bad), "", f"非 http(s)/垃圾输入应返回空串：{bad!r}")


# ============== ②③④⑥ record / lookup / 自愈 / cleanup ==============
class TestRecordLookup(_Base):
    URL = "https://example.com/company/leads?page=1"
    TEXT = "某某公司 联系电话 13912345678 线索XYZ"

    def test_record_writes_md_index_and_progress(self):
        md = fetchledger.record(self.URL, self.TEXT, title="某某公司")
        self.assertIsNotNone(md, "record 应返回落盘 .md 的路径")
        self.assertTrue(Path(md).exists(), "那份 .md 必须真落盘")
        self.assertIn("pages", str(md), "每页正文 .md 应落在 pages/ 子夹")
        body = Path(md).read_text(encoding="utf-8")
        self.assertIn(self.TEXT, body, "正文原样存进 .md（一字不漏）")
        self.assertIn(self.URL, body, "md 头部应记来源网址")
        # 索引 json 存在且按规整网址收了这条
        idx = json.loads(self._index_path().read_text(encoding="utf-8"))
        key = fetchledger.normalize_url(self.URL)
        self.assertIn(key, idx, "索引应按规整网址收录这条")
        self.assertEqual(idx[key]["chars"], len(self.TEXT), "索引记录真实字数")
        self.assertEqual(idx[key]["title"], "某某公司")
        # 人话进度表存在、含这条网址
        prog = fetchledger.progress_path().read_text(encoding="utf-8")
        self.assertIn(self.URL, prog, "人话「抓取进度.md」应列出已抓网址")
        self.assertEqual(fetchledger.count(), 1)

    def test_lookup_hit_after_record(self):
        fetchledger.record(self.URL, self.TEXT)
        hit = fetchledger.lookup(self.URL)
        self.assertIsInstance(hit, dict, "抓过的网址 lookup 应命中")
        self.assertTrue(Path(hit["abs_file"]).exists(), "命中条目要给出真实存在的正文文件绝对路径")
        self.assertEqual(hit["chars"], len(self.TEXT))
        # 只差 #锚点 的同一页也算抓过（去重键相同）
        self.assertIsNotNone(fetchledger.lookup(self.URL + "#p2"))

    def test_lookup_miss_for_never_scraped(self):
        fetchledger.record(self.URL, self.TEXT)
        self.assertIsNone(fetchledger.lookup("https://other.com/never"), "没抓过的网址 lookup 应返回 None")

    def test_lookup_self_heals_when_md_deleted(self):
        fetchledger.record(self.URL, self.TEXT)
        hit = fetchledger.lookup(self.URL)
        Path(hit["abs_file"]).unlink()  # 那份 .md 被删了
        self.assertIsNone(fetchledger.lookup(self.URL), "正文文件已不在 → 按'没抓过'处理，让内容有机会重新抓")

    def test_cleanup_purges_whole_ledger(self):
        fetchledger.record(self.URL, self.TEXT)
        self.assertTrue(self._ledger_dir().exists())
        self.assertTrue(fetchledger.cleanup(), "cleanup 应真删了台账")
        self.assertFalse(self._ledger_dir().exists(), "整座临时台账夹连 .md 带索引一起清掉")
        self.assertEqual(fetchledger.count(), 0)


# ============== ⑤ TTL 自动清理（"完事就删、别占磁盘"） ==============
class TestTtlSweep(_Base):
    URL = "https://example.com/x"

    def _backdate_index(self, seconds_ago: float) -> None:
        p = self._index_path()
        old = time.time() - seconds_ago
        os.utime(p, (old, old))

    def test_stale_ledger_swept_on_next_activity(self):
        fetchledger.record(self.URL, "正文内容")
        self.assertTrue(self._ledger_dir().exists())
        # 把索引 mtime 往前拨过 TTL（视作任务已完成/放弃）
        self._backdate_index(fetchledger._TTL_SECONDS + 3600)
        # 下次一 lookup（或 sweep）就整座清掉、且按"没抓过"处理
        self.assertIsNone(fetchledger.lookup(self.URL), "过期台账一律按'没抓过'处理")
        self.assertFalse(self._ledger_dir().exists(), "闲置超 TTL → 整座临时台账夹自动删掉，绝不长期占磁盘")

    def test_fresh_ledger_not_swept(self):
        fetchledger.record(self.URL, "正文内容")
        self.assertFalse(fetchledger.sweep_stale(), "刚抓过、没过期 → sweep 什么都不做")
        self.assertTrue(self._ledger_dir().exists(), "正在抓的任务绝不能被误清（续抓不受影响）")
        self.assertIsNotNone(fetchledger.lookup(self.URL), "没过期 → 抓过的仍认得出")

    def test_sweep_returns_true_only_when_actually_deleted(self):
        fetchledger.record(self.URL, "正文内容")
        self._backdate_index(fetchledger._TTL_SECONDS + 60)
        self.assertTrue(fetchledger.sweep_stale(), "确实过期时 sweep 应报告删了")
        self.assertFalse(fetchledger.sweep_stale(), "已经没有台账了 → 再 sweep 什么也没删")


# ============== ⑦ 端到端·连着两次抓同一网址：第二次跳过、底层只真联网一次 ==============
class TestEndToEndNoRefetch(_Base):
    URL = "http://example.com/page-a"

    class _Resp:
        def __init__(self, body: bytes, ctype: str):
            self._b = body

            class _H(dict):
                def get(self, k, d=""):
                    return dict.get(self, k, d)

            self.headers = _H({"Content-Type": ctype})

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self, n=-1):
            return self._b

    class _CountingOpener:
        """记账 opener：每真打开一次 .open 计一次数——用来证明第二次抓取根本没碰网络。"""

        def __init__(self, body: bytes, ctype: str):
            self.body = body
            self.ctype = ctype
            self.calls = 0

        def open(self, req, timeout=20):
            self.calls += 1
            return TestEndToEndNoRefetch._Resp(self.body, self.ctype)

    def test_second_fetch_of_same_url_skips_and_does_not_reopen(self):
        from unittest import mock
        opener = self._CountingOpener("这是一段很短的网页正文_SENTINEL_线索13800001111".encode("utf-8"),
                                      "text/plain; charset=utf-8")
        with mock.patch.object(tools, "is_safe_url", lambda u: True), \
             mock.patch.object(tools, "_safe_web_opener", lambda u: opener):
            first = tools.tool_web_fetch({"url": self.URL})
            self.assertIn("SENTINEL", first, "第一次应真抓到正文并原样内联返回")
            self.assertEqual(opener.calls, 1, "第一次真联网一次")

            second = tools.tool_web_fetch({"url": self.URL})
            self.assertEqual(opener.calls, 1, "第二次抓同一网址：**底层 opener 绝不能再被打开**（不重复联网＝原地打转的解药）")
            # 2026-09-27 本机自检 F-02：这一轮头一次撞上台账，直接给那次存下的正文（省一次 read_file），写明是存下的、要最新带 refresh
            self.assertIn("SENTINEL", second, "这一轮头一次重复：给存下的正文（不联网）")
            self.assertIn("refresh=true", second)
            third = tools.tool_web_fetch({"url": self.URL})
            self.assertEqual(opener.calls, 1, "第三次照样不联网")
            self.assertNotIn("SENTINEL", third, "同一轮里再来就不再给整篇正文（防原地打转）")
            for kw in ("已经抓过", "跳过", "read_file"):
                self.assertIn(kw, third, f"再来应给出'已抓过·直接跳过·可 read_file 再看'的说明（缺关键词：{kw}）")
            tools.tool_web_fetch({"url": self.URL, "refresh": True})
            self.assertEqual(opener.calls, 2, "带 refresh=true：重新联网拿最新")

    def test_short_page_inline_return_unchanged_by_ledger(self):
        """反向哨兵：加了台账后，寻常短页第一次抓取仍是**整篇原样内联**、绝不因台账改了回执形态。"""
        from unittest import mock
        opener = self._CountingOpener("短页正文_ONLY_ONCE".encode("utf-8"), "text/plain; charset=utf-8")
        with mock.patch.object(tools, "is_safe_url", lambda u: True), \
             mock.patch.object(tools, "_safe_web_opener", lambda u: opener):
            out = tools.tool_web_fetch({"url": "http://example.com/short-once"})
        self.assertIn("短页正文_ONLY_ONCE", out, "短页照旧整篇内联")
        self.assertNotIn("read_file", out, "短页不该出现 read_file 指路（回执形态没被台账改动）")


# ============== ⑧ 搜索结果·台账感知（原地打转的另一侧解药） ==============
class TestSearchLedgerAware(_Base):
    """web_search 结果里，之前**已抓过**的链接就地标 ✓、引导模型优先抓没标 ✓ 的——跨轮尤其关键：新一轮重搜同一
    关键词时，上几轮抓过的会带着 ✓ 回来，模型一眼看出进度往前走，不再把同一批链接反复喂给 web_fetch。台账为空时
    一个 ✓ 都不加、输出与从前逐字一致（反向哨兵）。web_search 走网页轨道 build_web_opener，这里整段桩替、离线零真请求。"""

    # 两条 DuckDuckGo 风格结果（result__a 标题 + result__snippet 摘要），解析器 flush 后得两条带 url 的结果。
    HTML = (
        '<html><body>'
        '<a class="result__a" href="https://site-a.com/p1">甲页标题</a>'
        '<a class="result__snippet">甲页摘要SNIP_A</a>'
        '<a class="result__a" href="https://site-b.com/p2">乙页标题</a>'
        '<a class="result__snippet">乙页摘要SNIP_B</a>'
        '</body></html>'
    ).encode("utf-8")

    class _Resp:
        def __init__(self, body):
            self._b = body
            self.headers = {"Content-Type": "text/html; charset=utf-8"}

        def read(self, n=-1):
            return self._b

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def _patch_search(self):
        from unittest import mock

        class _O:
            def open(_self, req, timeout=12):
                return TestSearchLedgerAware._Resp(TestSearchLedgerAware.HTML)

        return mock.patch.object(tools, "build_web_opener", lambda u: _O())

    def setUp(self):
        super().setUp()
        tools.pop_pending_sources()
        webtools._SEARCH_BLOCKED_UNTIL.clear()  # 这份样本是另一家的结果页：必应看不到自己的结果栏会判「被拦下」冷却两分钟（2026-09-28）——别留给后面的用例

    def tearDown(self):
        webtools._SEARCH_BLOCKED_UNTIL.clear()
        tools.pop_pending_sources()
        super().tearDown()

    def test_scraped_link_marked_fresh_shows_snippet(self):
        fetchledger.record("https://site-a.com/p1", "甲页正文一二三四五")  # 甲页"抓过了"
        with self._patch_search():
            out = tools.tool_web_search({"query": "随便搜"})
        self.assertIn("✓已抓过", out, "抓过的甲页应就地标 ✓")
        self.assertIn("read_file", out, "标 ✓ 那条应指向 read_file 读已存内容、不再劝去重复抓")
        self.assertIn("SNIP_B", out, "没抓过的乙页照常显示摘要（不受影响）")
        self.assertNotIn("SNIP_A", out, "抓过的甲页改标 ✓ + 指 read_file，不再挤摘要")
        self.assertIn("别再重复抓", out, "应给出'优先抓没标 ✓ 的'汇总引导")

    def test_empty_ledger_no_checkmark_reverse_sentinel(self):
        with self._patch_search():
            out = tools.tool_web_search({"query": "随便搜"})
        self.assertNotIn("✓已抓过", out, "台账为空时绝不该出现任何 ✓（输出与加台账前逐字一致）")
        self.assertNotIn("别再重复抓", out, "没有已抓过的就不该出现汇总引导")
        self.assertIn("SNIP_A", out, "两条都没抓过 → 都照常显示摘要")
        self.assertIn("SNIP_B", out)

    def test_all_results_scraped_gives_offramp_and_progress(self):
        # 两条结果都抓过 → 整批全 ✓：应给"别再重复搜、换关键词/换网站或收尾汇总"的下车道 + 一句总进度（治"原地打转"最后一寸）
        fetchledger.record("https://site-a.com/p1", "甲页正文一二三四五六七八")
        fetchledger.record("https://site-b.com/p2", "乙页正文一二三四五六七八")
        with self._patch_search():
            out = tools.tool_web_search({"query": "随便搜"})
        self.assertIn("全都之前抓过了", out, "整批结果都抓过 → 明确告知全抓过了")
        self.assertIn("换个关键词", out, "给出'换关键词/换网站或收尾汇总'的下车道，别再原地重复搜")
        self.assertIn("已抓", out, "附一句总进度（已抓 N 个网址）——证 summary() 已真接上、不再是死代码")
        self.assertIn("进度表见", out, "总进度一句应指向人话「抓取进度.md」")
        self.assertNotIn("优先抓没标", out, "全抓过了就不该出现'优先抓没标✓'那句（那是还有没抓过时才对）")


# ============== ⑨ 内容块级去重（用户 2026-07-15 再提：同一页里的重复内容·如一级/二级评论也别再抓） ==============
class TestBlockDedupUnit(_Base):
    """内容块级去重的纯函数行为：登记 / 读取 / 过滤 / 短块放行 / 空台账零回归 / 随台账 TTL 一并清。"""

    def test_seen_empty_initially(self):
        self.assertEqual(fetchledger.load_seen_blocks(), set(), "还没抓过任何页 → 指纹集为空")

    def test_record_registers_long_blocks(self):
        fetchledger.record("https://a.com/x", "第一段足够长的内容甲甲甲甲甲\n第二段也足够长乙乙乙乙乙乙")
        self.assertEqual(len(fetchledger.load_seen_blocks()), 2, "两段够长的内容各登记一枚指纹")

    def test_filter_drops_seen_keeps_new(self):
        fetchledger.record("https://a.com/x", "共享的长评论这条足够长AAAAAA\n甲页独有段落这条也够长")
        new, dropped = fetchledger.filter_seen_blocks("共享的长评论这条足够长AAAAAA\n乙页全新段落这条也够长")
        self.assertEqual(dropped, 1, "共享的那段此前抓过→被滤掉")
        self.assertNotIn("共享的长评论", new, "抓过的段落不再重复收录")
        self.assertIn("乙页全新段落", new, "新段落照常保留")

    def test_short_blocks_never_deduped(self):
        # 短行（<_MIN_BLOCK_LEN）即便字面相同也一律放行——绝不把两条不同用户的短评（赞/顶/沙发）误当重复删掉
        fetchledger.record("https://a.com/x", "赞\n顶\n沙发")
        self.assertEqual(fetchledger.load_seen_blocks(), set(), "短块一枚指纹都不登记")
        new, dropped = fetchledger.filter_seen_blocks("赞\n顶\n沙发")
        self.assertEqual((new, dropped), ("赞\n顶\n沙发", 0), "短块一律放行、原样保留")

    def test_empty_ledger_filter_is_identity(self):
        txt = "任意一段内容甲甲甲甲甲甲甲\n第二段乙乙乙乙乙乙乙"
        self.assertEqual(fetchledger.filter_seen_blocks(txt), (txt, 0), "无指纹时过滤是恒等（首抓/无重叠零回归）")

    def test_whitespace_variation_still_deduped(self):
        fetchledger.record("https://a.com/x", "同一段内容只是空白排布不同甲甲甲甲")
        new, dropped = fetchledger.filter_seen_blocks("同一段内容只是空白排布不同甲甲甲甲")
        self.assertEqual(dropped, 1, "空白折叠后判为同一段（换个空格/缩进仍算抓过）")
        self.assertEqual(new.strip(), "", "整段都抓过 → 滤空")

    def test_fingerprints_swept_with_ledger_ttl(self):
        fetchledger.record("https://a.com/x", "够长的内容甲甲甲甲甲甲甲甲")
        self.assertTrue(fetchledger.load_seen_blocks(), "记完至少有一枚指纹")
        p = self._index_path()  # 把索引 mtime 拨过 TTL → 下次活动整座清（指纹文件也随之没）
        old = time.time() - (fetchledger._TTL_SECONDS + 60)
        os.utime(p, (old, old))
        self.assertEqual(fetchledger.load_seen_blocks(), set(), "过期清台账时内容指纹一并清掉、不长期占磁盘")


class TestEndToEndWithinPageDedup(_Base):
    """端到端：跨**不同网址**抓到相同内容块（典型翻页评论）→ 第二页只回**新**内容、重复段落滤掉并如实说明；
    首抓一页（空台账）仍整篇原样返回、绝不因块级去重改了回执（反向哨兵）。全程离线桩替 opener、零真请求。"""

    SHARED1 = "共享的第一条长评论这条足够长会被登记指纹甲甲甲"
    SHARED2 = "共享的第二条长评论这条同样够长也会被登记乙乙乙"
    UNIQUE_A = "甲页独有的一段正文丙丙丙丙丙丙丙丙丙"
    UNIQUE_B = "乙页独有的一段全新正文丁丁丁丁丁丁丁丁"

    class _Resp:
        def __init__(self, body):
            self._b = body
            self.headers = {"Content-Type": "text/html; charset=utf-8"}

        def read(self, n=-1):
            return self._b

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def _page(self, blocks) -> bytes:
        return ("<html><body>" + "".join("<p>%s</p>" % b for b in blocks) + "</body></html>").encode("utf-8")

    def _opener_for(self, body):
        resp = TestEndToEndWithinPageDedup._Resp(body)

        class _O:
            def open(_self, req, timeout=20):
                return resp

        return _O()

    def test_second_page_returns_only_new_blocks(self):
        from unittest import mock
        bodies = {
            "http://x.com/a": self._page([self.UNIQUE_A, self.SHARED1, self.SHARED2]),
            "http://x.com/b": self._page([self.SHARED1, self.SHARED2, self.UNIQUE_B]),
        }
        with mock.patch.object(tools, "is_safe_url", lambda u: True), \
             mock.patch.object(tools, "_safe_web_opener", lambda u: self._opener_for(bodies[u])):
            first = tools.tool_web_fetch({"url": "http://x.com/a"})
            self.assertIn(self.SHARED1, first, "首抓甲页（空台账）整篇原样返回")
            self.assertIn(self.UNIQUE_A, first)
            self.assertNotIn("没有重复收录", first, "首抓无重复 → 绝不出现去重说明（反向哨兵·零回归）")

            second = tools.tool_web_fetch({"url": "http://x.com/b"})
            self.assertIn(self.UNIQUE_B, second, "乙页独有的新内容照常返回")
            self.assertNotIn(self.SHARED1, second, "两页共享的评论此前抓过 → 这次滤掉、不重复收录")
            self.assertNotIn(self.SHARED2, second)
            self.assertIn("没有重复收录", second, "如实说明有内容被跳过")
            self.assertIn("2 段", second, "两段共享评论被滤掉")

    def test_all_duplicate_page_honestly_reports_no_new(self):
        from unittest import mock
        bodies = {
            "http://x.com/a": self._page([self.SHARED1, self.SHARED2]),
            "http://x.com/dup": self._page([self.SHARED1, self.SHARED2]),  # 另一网址、内容全是甲页那批
        }
        with mock.patch.object(tools, "is_safe_url", lambda u: True), \
             mock.patch.object(tools, "_safe_web_opener", lambda u: self._opener_for(bodies[u])):
            tools.tool_web_fetch({"url": "http://x.com/a"})
            out = tools.tool_web_fetch({"url": "http://x.com/dup"})
        self.assertIn("之前都已经抓过了", out, "整页都是抓过的内容 → 如实告知、不重复收录")
        self.assertNotIn(self.SHARED1, out, "绝不把重复正文再整篇吐一遍")
        for kw in ("read_file", "没有重复收录"):
            self.assertIn(kw, out, f"应指路 read_file 看已存内容（缺关键词：{kw}）")


if __name__ == "__main__":
    unittest.main()
