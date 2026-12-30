# -*- coding: utf-8 -*-
"""门禁：网络分流两条轨道（用户 2026-06-30 明令）。

用户原话：「除了 OpenAI 和 Claude 大模型，走的是 VPN 网络代理，
其他国内大模型，都不要走 VPN 网络代理。」——真机故障：同事的 DeepSeek 没开 VPN 也连不上
（urlopen error timed out），根因是旧的"黑名单"把没列进名单的国产域名误判成"该走代理"，
撞上系统残留的一个已关 VPN 代理 → 超时。

修法＝把【大模型轨道】改成**白名单**：只有 PROXY_DOMAINS（OpenAI、Claude）走代理，
其余一律直连；新接任何国产模型默认直连、不必维护名单（从根上杜绝该故障）。
【网页/下载轨道】仍走黑名单（搜索引擎等海外网页本就要代理），两条各自最合身、互不影响。

全程零真请求：只检查 build_opener / build_web_opener 产出的 opener 里 ProxyHandler 的 proxies 字典——
有就是"会走代理"，空 {} 就是"直连"。
"""
import os
import pathlib
import socket
import ssl
import unittest
import urllib.error
import urllib.request

from owlagent_engine import net

_PROXY = "http://127.0.0.1:7890"  # 假代理串，仅用于判定"会不会塞进 opener"，绝不真连


def _proxies_of(opener):
    """从 opener 里掏出 ProxyHandler 的 proxies 字典：{} ＝直连，非空＝会走代理。

    注意 urllib 的怪癖：`ProxyHandler({})`（空代理）不贡献任何 *_open 方法，故 build_opener 压根
    不会把它加进 opener.handlers——"没有 ProxyHandler"本身就等于"直连"。所以找不到时返回 {}（＝直连），
    这正是国产模型那条路的产物（空 ProxyHandler 同时顶替掉会读环境代理的默认 ProxyHandler → 彻底直连）。"""
    for h in opener.handlers:
        if isinstance(h, urllib.request.ProxyHandler):
            return h.proxies
    return {}


class TestHostMatchStrictSuffix(unittest.TestCase):
    """_host_matches：严格域名后缀匹配，绝不子串包含（防 openai.com.evil.cn 之类被误判）。"""

    def test_exact_and_subdomain_match(self):
        self.assertTrue(net._host_matches("openai.com", net.PROXY_DOMAINS), "根域命中")
        self.assertTrue(net._host_matches("api.openai.com", net.PROXY_DOMAINS), "子域命中")
        self.assertTrue(net._host_matches("api.anthropic.com", net.PROXY_DOMAINS), "Claude 接口子域命中")

    def test_lookalike_never_matches(self):
        self.assertFalse(net._host_matches("openai.com.evil.cn", net.PROXY_DOMAINS), "李鬼后缀绝不命中")
        self.assertFalse(net._host_matches("notopenai.com", net.PROXY_DOMAINS), "前缀粘连绝不命中（非子串包含）")
        self.assertFalse(net._host_matches("fakeanthropic.com", net.PROXY_DOMAINS), "前缀粘连绝不命中")
        self.assertFalse(net._host_matches("anthropic.com.evil.cn", net.PROXY_DOMAINS), "anthropic.com 被加坏后缀绝不命中")


class TestIsProxyDomain(unittest.TestCase):
    """is_proxy_domain（大模型轨道·白名单）：海外大模型 True、国产/本地 False、认不出 False。"""

    def test_overseas_true(self):
        for u in (
            "https://api.openai.com/v1/chat/completions",
            "https://api.anthropic.com/v1/messages",
        ):
            self.assertTrue(net.is_proxy_domain(u), f"海外大模型应走代理：{u}")

    def test_domestic_models_false(self):
        for u in (
            "https://api.deepseek.com/v1/chat/completions",
            "https://ark.cn-beijing.volces.com/api/v3/chat/completions",  # 火山方舟
            "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",  # 通义
            "https://open.bigmodel.cn/api/paas/v4/chat/completions",  # 智谱
            "https://api.moonshot.cn/v1/chat/completions",  # Kimi
            "http://localhost:11434/v1/chat/completions",  # 本地 Ollama
        ):
            self.assertFalse(net.is_proxy_domain(u), f"国产/本地大模型绝不走代理：{u}")

    def test_unparseable_false(self):
        self.assertFalse(net.is_proxy_domain("not a url"), "认不出的 URL 按非海外（→直连·最保守）")


class TestModelTrackAllowlist(unittest.TestCase):
    """build_opener（大模型轨道）：设了代理时，只有海外大模型 opener 带代理，国产/本地一律空。"""

    def setUp(self):
        self._saved = os.environ.get("OWLAGENT_PROXY")
        os.environ["OWLAGENT_PROXY"] = _PROXY

    def tearDown(self):
        if self._saved is None:
            os.environ.pop("OWLAGENT_PROXY", None)
        else:
            os.environ["OWLAGENT_PROXY"] = self._saved

    def test_overseas_goes_proxy(self):
        op = net.build_opener("https://api.openai.com/v1/chat/completions")
        self.assertEqual(_proxies_of(op), {"http": _PROXY, "https": _PROXY}, "OpenAI→走代理")
        op2 = net.build_opener("https://api.anthropic.com/v1/messages")
        self.assertEqual(_proxies_of(op2), {"http": _PROXY, "https": _PROXY}, "Claude API→走代理")

    def test_deepseek_goes_direct_even_with_proxy_set(self):
        """★核心回归：DeepSeek 即便环境里设了代理，也必须直连（正是真机故障那条）。"""
        op = net.build_opener("https://api.deepseek.com/v1/chat/completions")
        self.assertEqual(_proxies_of(op), {}, "DeepSeek 即使设了代理也强制直连（空 ProxyHandler）")

    def test_other_domestic_models_go_direct(self):
        for u in (
            "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
            "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
            "https://open.bigmodel.cn/api/paas/v4/chat/completions",
        ):
            self.assertEqual(_proxies_of(net.build_opener(u)), {}, f"国产模型直连：{u}")

    def test_no_proxy_env_means_direct(self):
        os.environ.pop("OWLAGENT_PROXY", None)
        op = net.build_opener("https://api.openai.com/v1/chat/completions")
        self.assertEqual(_proxies_of(op), {}, "没配代理时，连海外大模型也只能直连（无代理可走）")


class TestRelayStationDirectConnect(unittest.TestCase):
    """中转站（第三方代理站 / one-api 聚合）大模型：和国产大模型同等待遇——一律**直连**、绝不走 VPN 代理
    （用户 2026-07-05 明令核查「中转站的大模型，不走 VPN 网络代理，和国内的大模型一样」）。

    什么是中转站：它转售 OpenAI / Claude，模型名照样叫 gpt-4o / claude-3-5-sonnet，但**接入地址是它自己的
    第三方域名**（api.openai-sb.com / openai.acheng.me / oneapi.example.com …），国内可直连、本就不需要 VPN。

    为什么现有逻辑天然正确：分流只认**接入地址的域名**（is_proxy_domain 严格后缀匹配白名单五家），
    **从不看模型名**。中转站的域名再像 openai——前缀粘连（openai-sb.com）、拿 openai 当子域标签
    （openai.acheng.me）、甚至把 openai.com 整个当子串（api.openai.com.cn）——只要不是白名单五家的根域或其子域，
    就判直连。这条钉死这份「和国产一样直连」的承诺：谁日后手滑把分流改成「按模型名 gpt-*/claude-* 走代理」，
    中转站就会被误塞进代理而连不上（正是国产模型踩过的那种坑）——本测试当场红。"""

    # 一批真实形态的中转站接入地址：转售 GPT/Claude，但域名是第三方自有（非白名单五家）。
    RELAY_URLS = (
        "https://api.openai-sb.com/v1/chat/completions",   # "openai" 前缀粘连的中转站
        "https://openai.acheng.me/v1/chat/completions",    # "openai" 只是第三方域名的一个子域标签
        "https://api.openai.com.cn/v1/chat/completions",   # 含完整 "openai.com" 子串、却是第三方 .com.cn
        "https://oneapi.example.com/v1/chat/completions",  # 通用 one-api 聚合站（名字里压根没 openai）
        "https://api.gptgod.online/v1/chat/completions",   # "gpt" 中转站、冷门后缀
        "https://claude.example.com/v1/messages",          # 转售 Claude 的中转站（第三方域名）
    )

    def test_is_proxy_domain_false_for_relays(self):
        for u in self.RELAY_URLS:
            self.assertFalse(
                net.is_proxy_domain(u),
                f"中转站接入地址是第三方域名→判直连（只认域名、不看它转售什么模型）：{u}")

    def test_build_opener_direct_even_with_proxy_set(self):
        saved = os.environ.get("OWLAGENT_PROXY")
        os.environ["OWLAGENT_PROXY"] = _PROXY
        try:
            for u in self.RELAY_URLS:
                self.assertEqual(
                    _proxies_of(net.build_opener(u)), {},
                    f"中转站即使环境里设了代理也强制直连（空 ProxyHandler）：{u}")
        finally:
            if saved is None:
                os.environ.pop("OWLAGENT_PROXY", None)
            else:
                os.environ["OWLAGENT_PROXY"] = saved


class TestDirectOpenerForcesDirect(unittest.TestCase):
    """direct_opener（同机 / 国产本地服务·**无条件强制直连**）：环境里有没有代理都恒直连、绝不继承任何代理来源。

    钉死血泪（DeepSeek 真机故障同族）：本机 ASR（127.0.0.1:38081）等同机服务此前用**裸 urllib.request.urlopen**——
    落到默认 opener 的默认 ProxyHandler，会读 getproxies()（含系统/环境代理）；机器上残留一个"已关 VPN 的代理"
    就把本机调用也塞进那个死代理 → 转写"服务没起"般静默失败。修法＝收口到 net.direct_opener（空 ProxyHandler、
    顶替掉会读代理的默认 ProxyHandler）。这里用**标准 http_proxy** 环境变量真实复现该病：先有"对比组"证明裸 opener
    确会把代理读进来（暴露真实存在），再证 direct_opener 一点不沾——否则这条测试就是摆设。

    注意：验的是**标准** http_proxy（默认 opener 读的就是它），不是 OWLAGENT_PROXY（那是产品自己的、白名单轨道才读）。"""

    def setUp(self):
        # 模拟"系统/环境里残留了个代理"：设标准 http(s)_proxy（默认 opener 会读它）；顺带清 OWLAGENT_PROXY 排除干扰。
        self._saved = {k: os.environ.get(k) for k in ("http_proxy", "https_proxy", "OWLAGENT_PROXY")}
        os.environ["http_proxy"] = _PROXY
        os.environ["https_proxy"] = _PROXY
        os.environ.pop("OWLAGENT_PROXY", None)

    def tearDown(self):
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def test_bare_opener_would_inherit_env_proxy(self):
        """对比组（证明暴露真实存在）：裸 urllib.request.build_opener() 会把标准 http_proxy 读进 opener——
        正因如此，本机 / 国产调用绝不能用裸 urlopen / 裸 build_opener，否则残留代理一来就中招。"""
        bare = _proxies_of(urllib.request.build_opener())
        self.assertEqual(
            bare.get("http"), _PROXY,
            "裸 opener 确会继承系统/环境代理——这正是本机/国产调用必须走 direct_opener 的原因")

    def test_direct_opener_never_inherits(self):
        self.assertEqual(
            _proxies_of(net.direct_opener()), {},
            "direct_opener 必须空 ProxyHandler、绝不继承任何代理（同机/国产服务无条件直连）")

    def test_local_asr_calls_use_direct_opener_not_bare_urlopen(self):
        """★源码门禁：本机 ASR 转写（videotranscribe）触达 127.0.0.1 的出网调用必须走 net.direct_opener，
        绝不能回退成裸 urllib.request.urlopen（那会继承系统/环境代理·正是本次修掉的病根）。"""
        from owlagent_engine import videotranscribe
        src = pathlib.Path(videotranscribe.__file__).read_text(encoding="utf-8")
        self.assertNotIn(
            "urllib.request.urlopen(", src,
            "videotranscribe 不得再用裸 urlopen 触达本机 ASR（会继承残留代理）——改走 direct_opener")
        self.assertIn(
            "direct_opener(", src,
            "videotranscribe 的本机 ASR 调用应走 net.direct_opener（强制直连）")


class TestWebTrackBlocklist(unittest.TestCase):
    """build_web_opener（网页/下载轨道）：海外网页走代理、国产站点直连——与大模型轨道相反、各自合身。"""

    def setUp(self):
        self._saved = os.environ.get("OWLAGENT_PROXY")
        os.environ["OWLAGENT_PROXY"] = _PROXY

    def tearDown(self):
        if self._saved is None:
            os.environ.pop("OWLAGENT_PROXY", None)
        else:
            os.environ["OWLAGENT_PROXY"] = self._saved

    def test_overseas_web_goes_proxy(self):
        for u in (
            "https://html.duckduckgo.com/html/",  # 联网搜索
            "https://www.google.com/search",
            "https://en.wikipedia.org/wiki/X",
        ):
            self.assertEqual(
                _proxies_of(net.build_web_opener(u)), {"http": _PROXY, "https": _PROXY}, f"海外网页走代理：{u}"
            )

    def test_domestic_sites_go_direct(self):
        for u in (
            "https://www.douyin.com/video/123",
            "https://v.kuaishou.com/abc",
            "https://www.bilibili.com/video/BV1",
            "https://api.deepseek.com/x",
        ):
            self.assertEqual(_proxies_of(net.build_web_opener(u)), {}, f"国产站点直连：{u}")

    def test_two_tracks_disagree_on_purpose(self):
        """同一个海外搜索引擎：网页轨道走代理，但它不是大模型白名单成员→大模型轨道会判直连。
        这正是"两条轨道各管各"的体现（搜索要代理、但它不是要计费的海外大模型）。"""
        ddg = "https://html.duckduckgo.com/html/"
        self.assertEqual(_proxies_of(net.build_web_opener(ddg)), {"http": _PROXY, "https": _PROXY})
        self.assertEqual(_proxies_of(net.build_opener(ddg)), {}, "DuckDuckGo 不在大模型白名单→大模型轨道判直连")


    def test_lingke_cdn_goes_direct(self):
        """2026-08-31 云端真机：灵刻中转站的成品 CDN（tos.lingkeai.vip）此前不在直连名单——
        服务器上有残留/拦截代理时，「生成 API 直连通、下载成品却被拽走代理」→ SSL 校验失败、重复生图。
        灵刻（国产统一媒体网关）API 与 CDN 一律强制直连。"""
        for u in (
            "https://tos.lingkeai.vip/uploads/2026.08/31/x.png",   # 成品 CDN（真机出事的那个域名）
            "https://api.lingkeai.vip/v1/media/generate",         # API 域名
        ):
            self.assertTrue(net.is_direct(u), f"灵刻域名判直连：{u}")
            self.assertEqual(_proxies_of(net.build_web_opener(u)), {}, f"灵刻域名下载直连：{u}")


class TestSslContextCertifi(unittest.TestCase):
    """出站 HTTPS 校验用随包 certifi（Mozilla 根证书集），不依赖宿主机根证书库状态
    （2026-08-31 云端真机：服务器浏览器能开图、Python 下载却 SSL 失败——Schannel 会现场补证书，Python 不会）。
    缺 certifi 的开发环境退回系统证书库（行为与旧版一致）。"""

    def test_ssl_context_prefers_certifi(self):
        import ssl as _ssl
        from unittest import mock
        calls = []
        real = _ssl.create_default_context

        def spy(**kw):
            calls.append(kw)
            return real()

        with mock.patch.object(_ssl, "create_default_context", spy):
            net._ssl_context()
        import certifi  # 受控环境必带（requirements.lock 已锁）
        self.assertEqual(calls and calls[0].get("cafile"), certifi.where(), "有 certifi 时必须用它建上下文")

    def test_ssl_context_falls_back_without_certifi(self):
        import ssl as _ssl
        import sys
        from unittest import mock
        calls = []
        real = _ssl.create_default_context

        def spy(**kw):
            calls.append(kw)
            return real()

        with mock.patch.dict(sys.modules, {"certifi": None}), \
                mock.patch.object(_ssl, "create_default_context", spy):
            net._ssl_context()
        self.assertEqual(calls, [{}], "没 certifi 时退回系统证书库（无参 create_default_context）")

    def test_openers_carry_https_handler_with_context(self):
        """三个 opener 都必须挂上带显式上下文的 HTTPSHandler（否则 certifi 根本不会被用到）。"""
        for op in (net.build_opener("https://api.deepseek.com/x"),
                   net.build_web_opener("https://example.com"),
                   net.direct_opener()):
            hs = [h for h in op.handlers if isinstance(h, urllib.request.HTTPSHandler)]
            self.assertTrue(hs, "opener 必须带 HTTPSHandler")
            # urllib 把 context 存在 handler 上（私有名）；只断言「带了 context 非空」即可
            self.assertTrue(any(getattr(h, "_context", None) is not None or getattr(h, "context", None) is not None
                                for h in hs), "HTTPSHandler 必须带显式 SSL 上下文")


class TestProxyFallbackToDirect(unittest.TestCase):
    """网页/下载轨道·代理失败自动回退直连（2026-09-01 收口·用户服务器「残留坏代理让下载 SSL 全灭」的终极免疫）：
    连接类失败（拒绝/重置/超时/SSL 被拦）→ 回退直连；HTTP 错误/业务错 → 原样上抛不回退。"""

    def test_conn_failure_kinds(self):
        for e in (urllib.error.URLError(ConnectionRefusedError("refused")),
                  urllib.error.URLError(TimeoutError("timed out")),
                  ConnectionResetError("reset"),
                  socket.timeout("read timeout"),
                  ssl.SSLError("certificate verify failed"),
                  urllib.error.URLError("ssl: CERTIFICATE_VERIFY_FAILED")):
            self.assertTrue(net._is_proxy_conn_failure(e), f"应判连接失败：{e!r}")

    def test_http_error_not_conn_failure(self):
        for code in (407, 500, 502):
            e = urllib.error.HTTPError("https://x", code, "e", {}, None)
            self.addCleanup(e.close)
            self.assertFalse(net._is_proxy_conn_failure(e), f"HTTP {code} 不回退")
        self.assertFalse(net._is_proxy_conn_failure(ValueError("参数错")))

    def _proxy_opener_that_raises(self, exc):
        """造一个一调 open 就抛指定异常的「代理」opener（模拟死代理）。"""
        class _Dead(urllib.request.OpenerDirector):
            def open(self, req, data=None, timeout=None):
                raise exc
        return _Dead()

    def test_fallback_on_conn_failure(self):
        calls = []
        fallback = net._ProxyFallbackOpener(
            "https://example.com", "http://127.0.0.1:7890",
            [], [],
            direct_builder=lambda *hs: calls.append("direct") or self._proxy_opener_that_raises.__class__ and _DirectOk(),
        )

        class _DirectOk:
            def open(self, req, data=None, timeout=None):
                return "DIRECT-OK"

        # 用「父类 open 必抛连接拒绝」的子类实例替换 super 行为：直接实例化后换掉其 handlers 打开的入口——
        # 更简单：子类覆写 super 路径。这里用 monkeypatch 父类 open。
        import unittest.mock as _m
        with _m.patch.object(urllib.request.OpenerDirector, "open",
                             side_effect=urllib.error.URLError(ConnectionRefusedError("refused"))):
            out = fallback.open(type("R", (), {"full_url": "https://example.com/x"})())
        self.assertEqual(out, "DIRECT-OK", "连接类失败必须回退直连")
        self.assertEqual(calls, ["direct"], "回退直连恰好一次")

    def test_no_fallback_on_http_error(self):
        fallback = net._ProxyFallbackOpener("https://example.com", "http://p", [], [],
                                            direct_builder=lambda *hs: (_ for _ in ()).throw(AssertionError("不该回退")))
        import unittest.mock as _m
        with _m.patch.object(urllib.request.OpenerDirector, "open",
                             side_effect=urllib.error.HTTPError("https://x", 502, "bad gateway", {}, None)):
            with self.assertRaises(urllib.error.HTTPError) as caught:
                fallback.open(type("R", (), {"full_url": "https://example.com/x"})())
            self.addCleanup(caught.exception.close)
            self.assertFalse(caught.exception.closed)

    def test_direct_domains_use_plain_opener_not_fallback(self):
        """国产域名（直连名单）根本不需要回退机制——直接给普通直连 opener。"""
        os.environ["OWLAGENT_PROXY"] = _PROXY
        try:
            op = net.build_web_opener("https://tos.lingkeai.vip/x.png")
            self.assertNotIsInstance(op, net._ProxyFallbackOpener, "直连名单域名不套回退层")
            op2 = net.build_web_opener("https://www.google.com/search")
            self.assertIsInstance(op2, net._ProxyFallbackOpener, "海外域名走代理时套回退层")
        finally:
            os.environ.pop("OWLAGENT_PROXY", None)


if __name__ == "__main__":
    unittest.main()
