# -*- coding: utf-8 -*-
"""门禁：联网搜索「多引擎兜底」——把「云服务器 / 没 VPN 用国产大模型的桌面端也能联网搜」这条钉死（用户 2026-07-13）。

背景（真机坑）：联网搜索原先**只走 DuckDuckGo**（海外）。云服务器没代理、桌面端用户没翻墙时，
直连一个国内访问不了的站→`<urlopen error timed out>`，联网搜索整个用不了。
根治：加一个**国内可直连**的搜索引擎（必应中国站 cn.bing.com）做兜底，并按「有没有代理」排先后——
没代理就先打能直连的必应、绝不白等一次海外超时；任一引擎搜到即返回。

全程离线（桩替掉网络 opener，绝不真发请求）：
  · 必应结果页解析器 _BingResultParser：从固定 HTML 样本抽出「标题/真链接/摘要」，含 <strong> 内嵌、含 /ck/a 跟踪链解码；
  · 引擎排序 _web_search_engines：有代理→DuckDuckGo 优先；没代理→必应中国站优先（proxy-aware）；
  · **兜底真发生**：海外引擎超时/连不上→自动落到必应中国站并返回结果（这条就是云端 / 没 VPN 桌面端的救命路径）；
  · cn.bing.com 在 net.DIRECT_DOMAINS 里→强制直连（没代理也能连、有代理也不绕道海外）；
  · 诚实边界：所有引擎都连不上→回「搜索失败」；连上了但都没命中→回「没搜到」（绝不谎报来源）。
跑法（在 engine/ 目录下）：python -m unittest tests.test_web_search_fallback -v
"""
import base64
import os
import unittest

from owlagent_engine import tools
from owlagent_engine import net
from owlagent_engine import webtools


# ---- 固定 HTML 样本（照必应中国站真实结构裁剪：标题+真链接在 <h2><a href>，摘要在 <div class="b_caption"><p>）----
BING_HTML = (
    '<ol id="b_results">'
    '<li class="b_algo"><h2><a href="https://www.wuxi.gov.cn/gjj/2026.html">'
    '<strong>2026</strong>年无锡住房公积金缴存基数</a></h2>'
    '<div class="b_caption"><p class="b_lineclamp2">2026年度无锡住房公积金月缴存基数上限36549元、下限2490元。</p></div></li>'
    '<li class="b_algo"><h2><a href="https://baike.baidu.com/item/gjj">'
    '住房公积金_百度百科</a></h2>'
    '<div class="b_caption"><p>住房公积金是单位及其在职职工缴存的长期住房储金。</p></div></li>'
    '</ol>'
).encode("utf-8")

# DuckDuckGo html 版结构（result__a / result__snippet）——用于验证 DDG 引擎那条仍能解析。
DDG_HTML = (
    '<div class="result">'
    '<a class="result__a" href="https://example.org/ddg">DDG标题</a>'
    '<a class="result__snippet">DDG摘要文本</a>'
    '</div>'
).encode("utf-8")


class _FakeResp:
    def __init__(self, body: bytes):
        self._body = body
        self.headers = {"Content-Type": "text/html; charset=utf-8"}

    def read(self, n: int = -1) -> bytes:
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class _UrlAwareOpener:
    """按请求 URL 分派假响应：命中必应域→给必应样本；命中 duckduckgo→按 ddg 参数（给样本 / 抛错）。
    记录每次请求，供断言「查询词确实带上了」「到底打了哪个引擎」。"""

    def __init__(self, bing=BING_HTML, ddg=DDG_HTML, ddg_raise=False):
        self.bing = bing
        self.ddg = ddg
        self.ddg_raise = ddg_raise
        self.hits = []  # [(engine, full_url_or_data)]

    def open(self, req, timeout=None):
        url = req.full_url
        if "cn.bing.com" in url:
            self.hits.append(("bing_cn", url))
            if self.bing is None:
                raise OSError("bing down (simulated)")
            return _FakeResp(self.bing)
        if "duckduckgo" in url:
            body = req.data or b""
            self.hits.append(("duckduckgo", (url + "?" + body.decode("utf-8", "replace"))))
            if self.ddg_raise:
                raise OSError("timed out (simulated overseas block)")
            return _FakeResp(self.ddg)
        raise AssertionError("意外的请求 URL：" + url)


class TestBingParser(unittest.TestCase):
    """必应结果页解析器：抽标题/真链接/摘要；<strong> 内嵌文字要拼进标题；只认 h2 里第一个锚点。"""

    def test_extracts_title_url_snippet(self):
        p = tools._BingResultParser()
        p.feed(BING_HTML.decode("utf-8"))
        p.flush()
        res = [r for r in p.results if r.get("url")]
        self.assertEqual(len(res), 2, "两条结果都要解析出来")
        self.assertEqual(res[0]["url"], "https://www.wuxi.gov.cn/gjj/2026.html", "真链接直接落在 h2>a 的 href 上")
        self.assertEqual(res[0]["title"], "2026年无锡住房公积金缴存基数", "<strong>2026</strong> 与后文要拼成完整标题")
        self.assertIn("36549", res[0]["snippet"], "摘要取 b_caption 里的正文")
        self.assertEqual(res[1]["url"], "https://baike.baidu.com/item/gjj")

    def test_ck_tracking_link_decoded(self):
        """少数必应结果是 /ck/a?...&u=a1<base64url真链接> 跟踪链——必须解出真链接（不给用户一个跳板 URL）。"""
        real = "https://mp.weixin.qq.com/s/AbCdEf-123"
        u = "a1" + base64.urlsafe_b64encode(real.encode("utf-8")).decode("ascii").rstrip("=")
        href = "/ck/a?!&&p=deadbeef&u=" + u
        self.assertEqual(tools._bing_real_url(href), real, "跟踪链要解码成真链接")

    def test_plain_href_untouched(self):
        self.assertEqual(tools._bing_real_url("https://a.example/x"), "https://a.example/x")
        self.assertEqual(tools._bing_real_url(""), "")


class TestEngineOrdering(unittest.TestCase):
    """引擎排序按「有没有代理」翻转（proxy-aware）——这决定没代理时第一枪就打在能直连的必应上。"""

    def setUp(self):
        self._had = os.environ.get("OWLAGENT_PROXY")

    def tearDown(self):
        if self._had is None:
            os.environ.pop("OWLAGENT_PROXY", None)
        else:
            os.environ["OWLAGENT_PROXY"] = self._had

    def test_no_proxy_puts_bing_first(self):
        os.environ.pop("OWLAGENT_PROXY", None)
        order = [n for n, _ in tools._web_search_engines()]
        self.assertEqual(order[0], "bing_cn", "没代理→国内直连的必应中国站优先，绝不白等海外超时")
        self.assertIn("duckduckgo", order, "海外引擎仍在，作为兜底")

    def test_with_proxy_puts_ddg_first(self):
        os.environ["OWLAGENT_PROXY"] = "http://127.0.0.1:7890"
        order = [n for n, _ in tools._web_search_engines()]
        self.assertEqual(order[0], "duckduckgo", "有 VPN→海外 DuckDuckGo 优先")
        self.assertIn("bing_cn", order)


class TestFallbackBehavior(unittest.TestCase):
    """核心：多引擎兜底真的会发生——这条就是云服务器 / 没 VPN 桌面端「联网搜索能用」的命根子。"""

    def setUp(self):
        self._orig = tools.build_web_opener
        self._had = os.environ.get("OWLAGENT_PROXY")
        tools.pop_pending_sources()
        webtools._SEARCH_BLOCKED_UNTIL.clear()  # 用例之间别留下「刚被拦过」的冷却（2026-09-28 空壳页改判被拦）
        webtools._NO_HIT_STREAK["n"] = 0

    def tearDown(self):
        webtools._SEARCH_BLOCKED_UNTIL.clear()
        webtools._NO_HIT_STREAK["n"] = 0
        tools.build_web_opener = self._orig
        if self._had is None:
            os.environ.pop("OWLAGENT_PROXY", None)
        else:
            os.environ["OWLAGENT_PROXY"] = self._had
        tools.pop_pending_sources()

    def test_no_proxy_uses_bing_and_never_waits_on_ddg(self):
        """没代理：必应中国站第一枪就命中→直接返回，**根本不去打 DuckDuckGo**（不白等一次海外超时）。"""
        os.environ.pop("OWLAGENT_PROXY", None)
        opener = _UrlAwareOpener()
        tools.build_web_opener = lambda url: opener
        out = tools.tool_web_search({"query": "2026无锡公积金基数"})
        self.assertIn("无锡住房公积金", out, "返回必应搜到的结果")
        engines_hit = [e for e, _ in opener.hits]
        self.assertEqual(engines_hit, ["bing_cn"], "只打了必应中国站，没白打 DuckDuckGo")
        # 查询词确实带上了
        self.assertIn("2026", opener.hits[0][1])
        srcs = tools.pop_pending_sources()
        self.assertTrue(any(s["ref"] == "https://www.wuxi.gov.cn/gjj/2026.html" for s in srcs), "真搜到→登记联网来源")

    def test_overseas_engine_down_falls_back_to_bing(self):
        """有代理但海外引擎连不上（超时/被挡）→自动落到必应中国站并返回结果。兜底的真价值在此。"""
        os.environ["OWLAGENT_PROXY"] = "http://127.0.0.1:7890"  # 有代理→本应 DDG 优先
        opener = _UrlAwareOpener(ddg_raise=True)                 # 但 DDG 超时
        tools.build_web_opener = lambda url: opener
        out = tools.tool_web_search({"query": "公积金缴存基数"})
        self.assertIn("无锡住房公积金", out, "DuckDuckGo 挂了也能靠必应中国站兜住")
        engines_hit = [e for e, _ in opener.hits]
        self.assertEqual(engines_hit, ["duckduckgo", "bing_cn"], "先试 DDG（失败）再落必应（成功）")

    def test_all_engines_down_reports_honest_failure(self):
        """所有引擎都连不上→回「搜索失败」，且一条联网来源都不记（§10.3 绝不谎报）。"""
        os.environ.pop("OWLAGENT_PROXY", None)
        opener = _UrlAwareOpener(bing=None, ddg_raise=True)  # 两个都抛错
        tools.build_web_opener = lambda url: opener
        out = tools.tool_web_search({"query": "全网都断了"})
        self.assertIn("搜索失败", out)
        self.assertEqual(tools.pop_pending_sources(), [], "全失败绝不记来源")

    def test_reachable_but_empty_reports_no_results(self):
        """引擎都连上了、只是都没命中→回「没搜到」（区别于「搜索失败」，诚实且不误导）。"""
        os.environ.pop("OWLAGENT_PROXY", None)
        # 真的查无结果：两家的结果页照样有结果栏（2026-09-28：连结果栏都没有的空壳页改判「被拦下」，见 test_selfcheck_20260928_h2）
        opener = _UrlAwareOpener(bing='<html><ol id="b_results"><li class="b_no"><h1>没有找到与「查无此物」相关的结果</h1></li></ol></html>'.encode("utf-8"),
                                 ddg=b'<html><div id="links" class="results"><div class="no-results">No results.</div></div></html>')
        tools.build_web_opener = lambda url: opener
        out = tools.tool_web_search({"query": "查无此物"})
        self.assertIn("没搜到", out)
        self.assertEqual(tools.pop_pending_sources(), [])


class TestBingDirectRouting(unittest.TestCase):
    """cn.bing.com 必须在网页轨道被判「强制直连」——没代理也能连、有代理也不绕道海外节点。"""

    def test_bing_cn_is_direct(self):
        self.assertTrue(net.is_direct("https://cn.bing.com/search?q=x"), "必应中国站强制直连")

    def test_bing_cn_forced_direct_even_with_proxy_set(self):
        """设了代理时：必应中国站的 opener **不带任何活动代理**（直连）；对照海外站则确实带代理——
        对照组证明「直连判定真在起作用」，不是空 opener 蒙对的假绿。"""
        import urllib.request as ur

        def active_proxy(opener):
            # 空 ProxyHandler 不贡献任何 <type>_open 方法→根本不进 opener.handlers；
            # 只有真带了 http/https 代理映射的 ProxyHandler 才在此列出（＝真会走代理）。
            return [h for h in opener.handlers if isinstance(h, ur.ProxyHandler) and getattr(h, "proxies", None)]

        had = os.environ.get("OWLAGENT_PROXY")
        os.environ["OWLAGENT_PROXY"] = "http://127.0.0.1:7890"
        try:
            self.assertEqual(
                active_proxy(net.build_web_opener("https://cn.bing.com/search?q=x")), [],
                "即便设了代理，必应中国站也强制直连（opener 不带活动代理）",
            )
            self.assertNotEqual(
                active_proxy(net.build_web_opener("https://html.duckduckgo.com/html/")), [],
                "对照：海外站设了代理就走代理——证明直连判定真在起作用（非假绿）",
            )
        finally:
            if had is None:
                os.environ.pop("OWLAGENT_PROXY", None)
            else:
                os.environ["OWLAGENT_PROXY"] = had


if __name__ == "__main__":
    unittest.main(verbosity=2)
