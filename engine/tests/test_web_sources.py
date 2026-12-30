# -*- coding: utf-8 -*-
"""门禁：模块H·联网兜底来源（开发文档 §10.3/§10.6）——AI 真联网搜/抓到内容后，把来源 URL 标成「联网」来源
回传前端，且**只在真有命中时记**（搜不到 / 抓失败 / 拒抓一律不记，§10.3「失败如实告知不编造」绝不谎报来源）。

两层钉死，全程离线（用桩替掉网络 opener，绝不真发请求）：
  一、累加器 + 两个工具的行为：真命中→记一条规整来源；空 url / 搜索失败 / 抓取失败 / 空页面→一条都不记。
  二、agent 主循环的发射对称性（结构断言，孪生 test_agent_dispatch.TestToolChipEmitSymmetry）：
      两条 provider 循环(openai-chat / anthropic-messages)每条工具结果产出后都必须
      `pop_pending_sources()` 排空并 `yield {"type":"sources"...}`——任一循环漏发，那条通道下联网来源就丢。
"""
import os
import tempfile
import unittest
from pathlib import Path

from owlagent_engine import tools
from owlagent_engine import agent
from owlagent_engine import webtools


class _FakeResp:
    """假 HTTP 响应（充当 with opener.open(req) as resp 的上下文管理器）。"""

    def __init__(self, body: bytes, ctype: str = "text/html; charset=utf-8"):
        self._body = body
        self.headers = {"Content-Type": ctype}

    def read(self, n: int = -1) -> bytes:
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class _FakeOpener:
    def __init__(self, resp: _FakeResp):
        self._resp = resp

    def open(self, req, timeout=None):
        return self._resp


class _RaiseOpener:
    def open(self, req, timeout=None):
        raise OSError("network down (simulated)")


class TestWebSourceAccumulator(unittest.TestCase):
    """累加器 _push_web_source / pop_pending_sources 的行为：去重、补标题、空 url 不记、排空即清。"""

    def setUp(self):
        tools.pop_pending_sources()  # 清掉上一测可能残留的模块级累加器，按测隔离

    def tearDown(self):
        tools.pop_pending_sources()

    def test_push_records_regular_shape(self):
        tools._push_web_source("https://a.example/x", "标题甲")
        out = tools.pop_pending_sources()
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0], {"source": "web", "ref": "https://a.example/x", "title": "标题甲"})

    def test_empty_url_not_recorded(self):
        tools._push_web_source("", "有标题没链接")
        tools._push_web_source("   ", "")
        self.assertEqual(tools.pop_pending_sources(), [], "空 / 纯空白 url 一条都不记")

    def test_dedup_same_url_and_title_backfill(self):
        tools._push_web_source("https://a.example/x", "")        # 先无标题
        tools._push_web_source("https://a.example/x", "后补标题")  # 同 url → 不新增、补标题
        tools._push_web_source("https://b.example/y", "乙")        # 不同 url → 新增
        out = tools.pop_pending_sources()
        self.assertEqual(len(out), 2, "同一 URL 只留一条")
        first = next(s for s in out if s["ref"] == "https://a.example/x")
        self.assertEqual(first["title"], "后补标题", "首次无标题、二次补上")

    def test_title_truncated_to_120(self):
        tools._push_web_source("https://a.example/x", "标" * 300)
        out = tools.pop_pending_sources()
        self.assertEqual(len(out[0]["title"]), 120, "标题封顶 120 字")

    def test_pop_drains_and_resets(self):
        tools._push_web_source("https://a.example/x", "甲")
        self.assertEqual(len(tools.pop_pending_sources()), 1)
        self.assertEqual(tools.pop_pending_sources(), [], "排空后再 pop 为空（不串轮）")


class TestWebSearchSourceHonesty(unittest.TestCase):
    """tool_web_search：真搜到→记来源；搜索失败→只回诚实错、一条来源都不记（§10.3）。"""

    def setUp(self):
        # web_search 现走「网页轨道」build_web_opener（黑名单·海外搜索引擎走代理）——这里桩替它即可整段离线。
        # 受管根锚临时目录：web_search 现会查抓取台账给已抓过的结果标 ✓（读态），隔离掉真实工作区台账保确定性。
        self._tmp = Path(tempfile.mkdtemp(prefix="owlagent-web-search-"))
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = str(self._tmp)
        self._orig = tools.build_web_opener
        tools.pop_pending_sources()
        webtools._SEARCH_BLOCKED_UNTIL.clear()  # 用例之间别留下「刚被拦过」的冷却（2026-09-28 空壳页改判被拦）

    def tearDown(self):
        import shutil
        webtools._SEARCH_BLOCKED_UNTIL.clear()
        webtools._NO_HIT_STREAK["n"] = 0
        tools.build_web_opener = self._orig
        tools.pop_pending_sources()
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_real_hit_records_source(self):
        html = (
            b'<html><body>'
            b'<a class="result__a" href="https://example.org/page">\xe6\xa0\x87\xe9\xa2\x98\xe7\xa4\xba\xe4\xbe\x8b</a>'
            b'</body></html>'
        )  # 标题示例（utf-8）
        tools.build_web_opener = lambda url: _FakeOpener(_FakeResp(html))
        out = tools.tool_web_search({"query": "随便搜点啥"})
        self.assertIn("搜索", out)
        srcs = tools.pop_pending_sources()
        self.assertEqual(len(srcs), 1, "搜到一条结果→记一条联网来源")
        self.assertEqual(srcs[0]["source"], "web")
        self.assertEqual(srcs[0]["ref"], "https://example.org/page", "来源 ref＝结果真实链接")

    def test_search_failure_records_nothing(self):
        tools.build_web_opener = lambda url: _RaiseOpener()
        out = tools.tool_web_search({"query": "网断了"})
        self.assertIn("搜索失败", out, "网络波动→诚实回失败")
        self.assertEqual(tools.pop_pending_sources(), [], "搜索失败绝不记联网来源（不谎报）")

    def test_no_results_records_nothing(self):
        # 真的查无结果（两家的查无结果页都照样有结果栏；连结果栏都没有的空壳页改判「被拦下」，见 test_selfcheck_20260928_h2）
        tools.build_web_opener = lambda url: _FakeOpener(_FakeResp(
            b'<html><div id="links" class="results"><div class="no-results">No results.</div></div>'
            b'<ol id="b_results"><li class="b_no">no results</li></ol></html>'))
        out = tools.tool_web_search({"query": "查无此物"})
        self.assertIn("没搜到", out)
        self.assertEqual(tools.pop_pending_sources(), [], "没搜到结果绝不记联网来源")


class TestWebFetchSourceHonesty(unittest.TestCase):
    """tool_web_fetch：真抓到正文→记来源；抓取失败 / 空页面→一条来源都不记（§10.3）。"""

    def setUp(self):
        # 受管根锚到临时目录：本类会真跑成功抓取 → 会写「网页抓取临时」台账；不隔离就会污染真实工作区，
        # 且第二遍跑同一网址会命中台账被"跳过"而拿不到正文（门禁自相矛盾）。每测一套干净受管根、跑完即清。
        self._tmp = Path(tempfile.mkdtemp(prefix="owlagent-web-src-"))
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = str(self._tmp)
        self._orig_opener = tools._safe_web_opener
        self._orig_safe = tools.is_safe_url
        tools.is_safe_url = lambda u: True  # 跳过 DNS 解析判定，保持离线确定性
        tools.pop_pending_sources()

    def tearDown(self):
        import shutil
        tools._safe_web_opener = self._orig_opener
        tools.is_safe_url = self._orig_safe
        tools.pop_pending_sources()
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_real_fetch_records_source(self):
        body = "<html><body><p>真实正文内容长一点便于提取。</p></body></html>".encode("utf-8")
        tools._safe_web_opener = lambda url: _FakeOpener(_FakeResp(body))
        out = tools.tool_web_fetch({"url": "https://example.org/article"})
        self.assertIn("真实正文内容", out)
        srcs = tools.pop_pending_sources()
        self.assertEqual(len(srcs), 1, "抓到正文→记一条联网来源")
        self.assertEqual(srcs[0]["ref"], "https://example.org/article")

    def test_fetch_failure_records_nothing(self):
        tools._safe_web_opener = lambda url: _RaiseOpener()
        out = tools.tool_web_fetch({"url": "https://example.org/down"})
        self.assertIn("抓取失败", out, "抓不到→诚实回失败")
        self.assertEqual(tools.pop_pending_sources(), [], "抓取失败绝不记联网来源")

    def test_overseas_failure_without_proxy_guides(self):
        """2026-09-01 用户云端真机「云端频繁抓取失败、本机没有」：没配代理 + 抓海外站点失败 →
        回执必须带「本机未配置代理…别再反复试同一个海外网址」的环境指路（防模型盲试+让用户知道差在哪）。"""
        import os
        tools._safe_web_opener = lambda url: _RaiseOpener()
        saved = os.environ.pop("OWLAGENT_PROXY", None)
        try:
            out = tools.tool_web_fetch({"url": "https://care-medical.example.com/about"})
            self.assertIn("未配置代理", out, "无代理抓海外站失败必须给环境指路")
            self.assertIn("别再反复试", out)
            out2 = tools.tool_web_fetch({"url": "https://cn.bing.com/x"})
            self.assertNotIn("未配置代理", out2, "国内直连站失败不带代理指路（防止乱指路）")
        finally:
            if saved is not None:
                os.environ["OWLAGENT_PROXY"] = saved

    def test_overseas_failure_with_proxy_no_hint(self):
        """配了代理时失败 → 不带「未配置代理」指路（那是真网络问题，别乱归因）。"""
        import os
        tools._safe_web_opener = lambda url: _RaiseOpener()
        saved = os.environ.get("OWLAGENT_PROXY")
        os.environ["OWLAGENT_PROXY"] = "http://127.0.0.1:7890"
        try:
            out = tools.tool_web_fetch({"url": "https://care-medical.example.com/about"})
            self.assertNotIn("未配置代理", out)
        finally:
            if saved is None:
                os.environ.pop("OWLAGENT_PROXY", None)
            else:
                os.environ["OWLAGENT_PROXY"] = saved

    def test_empty_page_records_nothing(self):
        tools._safe_web_opener = lambda url: _FakeOpener(_FakeResp(b"<html><body></body></html>"))
        out = tools.tool_web_fetch({"url": "https://example.org/blank"})
        self.assertIn("无可提取", out)
        self.assertEqual(tools.pop_pending_sources(), [], "空页面（无正文）绝不记联网来源")


class TestWebSourceEmitSymmetry(unittest.TestCase):
    """结构断言（孪生 test_agent_dispatch.TestToolChipEmitSymmetry）：两条 provider 循环每处工具结果产出后
    都必须排空联网累加器并 yield sources——任一循环漏发，那条通道下「依据来源·联网」就丢。"""

    def test_every_provider_loop_drains_and_emits_web_sources(self):
        src = Path(agent.__file__).read_text(encoding="utf-8")
        n_pop = src.count("_web_sources = pop_pending_sources()")          # 每条循环工具结果后排空
        n_emit = src.count('yield {"type": "sources", "items": _web_sources}')  # 排到就发
        self.assertGreaterEqual(
            n_pop, 2,
            "两条 provider 循环(openai-chat/anthropic)各应有一处工具结果后排空联网来源；"
            f"只数到 {n_pop} 处——多半是写法被改动、字面量没匹配到（谨防假绿）",
        )
        self.assertEqual(
            n_pop, n_emit,
            f"排空({n_pop}处) 必须与发射 sources({n_emit}处) 一一配对——"
            "某条循环只排不发（或反之）会让那条通道的联网来源静默丢失",
        )


if __name__ == "__main__":
    unittest.main()
