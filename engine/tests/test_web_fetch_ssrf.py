# -*- coding: utf-8 -*-
"""门禁：篇09 / 篇18「web_fetch 外发 URL 必须过 SSRF 安全闸」——堵三类打内网 / 本机的绕过（#302）。

为什么非钉不可：旧版 is_safe_url 只看初始 URL 的"主机名是不是 IP 字面量"，把任何"长得像域名"的主机一律放行，
且 net.build_opener 跟随 3xx 重定向时根本不再复核目标。于是三条路全是洞：
 (a) 公网页 302 跳到 http://127.0.0.1:... —— 默认重定向处理器闷头跟过去；
 (b) 公网域名实指内网（localtest.me → 127.0.0.1）—— 不解析就放行；
 (c) IP 的十进制 / 十六进制整数写法（2130706433 / 0x7f000001 都＝127.0.0.1）—— 不当 IP 认。
这张门禁把三条都焊死，并钉成可回归的攻击样本。

纯判定那几支（_ip_is_blocked / _host_as_literal_ip / is_safe_url 的语法与 IP 字面量分支）零网络零副作用；
"域名解析复核"用 mock 掉 socket.getaddrinfo（绝不真发 DNS）；重定向复核直接打 _SafeRedirectHandler.redirect_request；
端到端只验"拒在碰网络之前"——桩替 _safe_web_opener，一旦被调就当场炸，命中即证明根本没去开连接。"""
import ipaddress
import os
import socket
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

from owlagent_engine import tools, net, videodl, videotranscribe, video, lingke  # lingke：成品下载已收口（2026-09-01）


def _explode_opener(_url):
    """桩替 safe_web_opener：只要被调用就炸——以此证明拒绝发生在碰网络之前，绝不偷偷打内网。"""
    raise AssertionError("拒绝必须发生在碰网络之前，绝不能开 opener")


def _ai(ip):
    """仿 getaddrinfo 返回：(family, type, proto, canonname, sockaddr)；sockaddr[0] 即 IP。"""
    return [(2, 1, 6, "", (ip, 0))]


def _dns(mapping):
    """按 host 分派的 getaddrinfo 桩：表里有就回对应 IP，没有就抛 gaierror（绝不真发 DNS）。"""
    def _f(host, *a, **kw):
        if host in mapping:
            return _ai(mapping[host])
        raise socket.gaierror("no dns for %s" % host)
    return _f


class _ReachedOpener:
    """正向哨兵用：安全闸放行后才会拿到这个 opener，.open 抛可辨认的 sentinel——
    以此证明"公网地址确实被放过去开连接了"（闸没有把正常视频也误拦）。"""

    def open(self, req, timeout=120):
        raise RuntimeError("REACHED_OPENER")


class TestIpIsBlocked(unittest.TestCase):
    """纯判定 _ip_is_blocked：内网 / 本机 / 保留 / 组播 / 未指定 → 拦；公网 → 放；坏数据 → 从严拦。"""

    def test_internal_and_special_blocked(self):
        for ip in ["127.0.0.1", "10.0.0.1", "192.168.1.1", "172.16.0.1", "169.254.169.254",
                   "0.0.0.0", "224.0.0.1", "240.0.0.1", "::1", "fe80::1", "::ffff:127.0.0.1"]:
            self.assertTrue(tools._ip_is_blocked(ip), ip)

    def test_public_allowed(self):
        for ip in ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111"]:
            self.assertFalse(tools._ip_is_blocked(ip), ip)

    def test_ipv4_mapped_ipv6_unwrapped(self):
        # ::ffff:10.0.0.1 内嵌私网 IPv4 → 仍按私网拦（防"用 v6 包一层绕过 v4 黑名单"）
        self.assertTrue(tools._ip_is_blocked("::ffff:10.0.0.1"))
        self.assertFalse(tools._ip_is_blocked("::ffff:8.8.8.8"))

    def test_bad_data_blocked_failsafe(self):
        for bad in ["not-an-ip", "", "999.999.999.999", None]:
            self.assertTrue(tools._ip_is_blocked(bad), repr(bad))

    def test_accepts_ipaddress_objects(self):
        self.assertTrue(tools._ip_is_blocked(ipaddress.ip_address("127.0.0.1")))
        self.assertFalse(tools._ip_is_blocked(ipaddress.ip_address("8.8.8.8")))


class TestHostAsLiteralIp(unittest.TestCase):
    """纯判定 _host_as_literal_ip：点分 / [IPv6] / 十进制整数 / 十六进制整数都归一成 IP；普通域名 → None。"""

    def test_dotted_and_bracketed(self):
        self.assertEqual(tools._host_as_literal_ip("127.0.0.1"), ipaddress.ip_address("127.0.0.1"))
        self.assertEqual(tools._host_as_literal_ip("[::1]"), ipaddress.ip_address("::1"))
        self.assertEqual(tools._host_as_literal_ip("8.8.8.8"), ipaddress.ip_address("8.8.8.8"))

    def test_decimal_integer_ip(self):
        # 2130706433 == 0x7f000001 == 127.0.0.1（绕黑名单老把戏）
        self.assertEqual(tools._host_as_literal_ip("2130706433"), ipaddress.ip_address("127.0.0.1"))

    def test_hex_integer_ip(self):
        for h in ["0x7f000001", "0X7F000001"]:
            self.assertEqual(tools._host_as_literal_ip(h), ipaddress.ip_address("127.0.0.1"), h)

    def test_plain_domain_is_none(self):
        for d in ["example.com", "localtest.me", "sub.domain.co", ""]:
            self.assertIsNone(tools._host_as_literal_ip(d), d)


class TestIsSafeUrlSyntactic(unittest.TestCase):
    """is_safe_url 不碰网络就能裁的几支：scheme / localhost·.local·.internal / IP 字面量（含整数写法）。"""

    def test_scheme_rejected(self):
        for u in ["ftp://example.com/x", "file:///etc/passwd", "gopher://x", "", "not a url"]:
            self.assertFalse(tools.is_safe_url(u), u)

    def test_localhost_family_rejected(self):
        for u in ["http://localhost/x", "http://foo.local/", "http://svc.internal/health"]:
            self.assertFalse(tools.is_safe_url(u), u)

    def test_literal_internal_ip_rejected(self):
        for u in ["http://127.0.0.1/", "http://10.0.0.5:8080/x", "http://192.168.1.1/",
                  "http://169.254.169.254/latest/meta-data/", "http://[::1]/"]:
            self.assertFalse(tools.is_safe_url(u), u)

    def test_integer_ip_encodings_rejected(self):
        for u in ["http://2130706433/", "http://0x7f000001/"]:
            self.assertFalse(tools.is_safe_url(u), u)

    def test_public_ip_literal_allowed_no_dns(self):
        # 公网 IP 字面量直接放行，且这条路不查 DNS（无需 mock）
        for u in ["http://8.8.8.8/", "http://1.1.1.1/x"]:
            self.assertTrue(tools.is_safe_url(u), u)


class TestIsSafeUrlResolves(unittest.TestCase):
    """is_safe_url 的"域名解析复核"支：mock 掉 getaddrinfo，绝不真发 DNS。
    公网域名实指内网 → 拒；解析到公网 → 放；解析失败 → 不拦（留给抓取报网络错·别误说成安全拒绝）。"""

    def _ai(self, ip):
        # 仿 getaddrinfo 返回：(family, type, proto, canonname, sockaddr)；sockaddr[0] 即 IP
        return [(2, 1, 6, "", (ip, 0))]

    def test_public_domain_resolving_internal_rejected(self):
        # localtest.me 之类"指回本机"的公网域名：解析到 127.0.0.1 → 必须拒
        with mock.patch("socket.getaddrinfo", return_value=self._ai("127.0.0.1")):
            self.assertFalse(tools.is_safe_url("http://localtest.me/admin"))

    def test_public_domain_resolving_public_allowed(self):
        with mock.patch("socket.getaddrinfo", return_value=self._ai("93.184.216.34")):
            self.assertTrue(tools.is_safe_url("http://example.com/page"))

    def test_any_resolved_internal_rejects_whole(self):
        # 多条解析里只要有一条落内网就整体拒（防"一条公网一条内网"的混搭绕过）
        infos = self._ai("93.184.216.34") + self._ai("127.0.0.1")
        with mock.patch("socket.getaddrinfo", return_value=infos):
            self.assertFalse(tools.is_safe_url("http://example.com/"))

    def test_resolution_failure_fails_open(self):
        with mock.patch("socket.getaddrinfo", side_effect=socket.gaierror("no dns")):
            self.assertTrue(tools.is_safe_url("http://example.com/"))


class TestFakeIpMode(unittest.TestCase):
    """T92·fake-IP（VPN 虚拟地址 / TUN）形态两全放行：整机 DNS 把所有域名劫持进 198.18.0.0/15 时，
    抓取不该整条死掉；但只对该段松口，字面 198.18 与其它内网段一字不改照拒。"""

    def setUp(self):
        net._reset_fake_ip_state()

    def tearDown(self):
        net._reset_fake_ip_state()  # 绝不把旗标漏给后面的模块（回执一次性提示会污染精确相等断言）

    def test_target_and_probe_both_fake_ip_allowed(self):
        # 目标与探针 example.com 都回 198.18.0.x → 认定 fake-IP 形态 → 放行
        with mock.patch("socket.getaddrinfo",
                        _dns({"news.example.org": "198.18.0.77", "example.com": "198.18.0.143"})):
            self.assertTrue(tools.is_safe_url("http://news.example.org/a"))

    def test_target_fake_but_probe_public_rejected(self):
        # 目标落 198.18 但探针回真公网 → 这机器 DNS 正常 → 198.18 就是真·保留段 → 拒
        with mock.patch("socket.getaddrinfo",
                        _dns({"news.example.org": "198.18.0.77", "example.com": "93.184.216.34"})):
            self.assertFalse(tools.is_safe_url("http://news.example.org/a"))

    def test_literal_fake_ip_always_rejected(self):
        # 字面 198.18.x.x：不管在不在 fake-IP 形态，一律拒（绝不给「直接写虚拟地址打进来」留门）
        with mock.patch("socket.getaddrinfo", _dns({"example.com": "198.18.0.143"})):
            self.assertFalse(tools.is_safe_url("http://198.18.0.5/"))
            self.assertFalse(tools.is_safe_url("http://198.19.255.254/x"))

    def test_other_private_ranges_still_rejected_under_fake_ip(self):
        # fake-IP 形态成立，但目标解析到 10.x / 127.x / 169.254.x → 照拒（只对 198.18 松口）
        for host, ip in (("a.example.org", "10.0.0.1"), ("b.example.org", "127.0.0.1"),
                         ("c.example.org", "169.254.169.254")):
            net._reset_fake_ip_state()
            with mock.patch("socket.getaddrinfo", _dns({host: ip, "example.com": "198.18.0.143"})):
                self.assertFalse(tools.is_safe_url("http://%s/x" % host), host)

    def test_mixed_resolution_any_real_private_rejects_whole(self):
        # 一条 198.18 + 一条真 10.x → 整体拒
        def _f(host, *a, **kw):
            if host == "mix.example.org":
                return _ai("198.18.0.9") + _ai("10.1.2.3")
            if host == "example.com":
                return _ai("198.18.0.143")
            raise socket.gaierror("no dns")
        with mock.patch("socket.getaddrinfo", _f):
            self.assertFalse(tools.is_safe_url("http://mix.example.org/"))

    def test_localhost_family_still_rejected_under_fake_ip(self):
        # 名义拦截（localhost / .local / .internal）不受 fake-IP 影响
        with mock.patch("socket.getaddrinfo", _dns({"example.com": "198.18.0.143"})):
            for u in ["http://localhost/x", "http://foo.local/", "http://svc.internal/health"]:
                self.assertFalse(tools.is_safe_url(u), u)

    def test_redirect_to_loopback_still_raises_under_fake_ip(self):
        # fake-IP 模式下重定向到 http://127.0.0.1 仍抛 URLError（每跳照旧过闸）
        with mock.patch("socket.getaddrinfo", _dns({"example.com": "198.18.0.143"})):
            self.assertTrue(tools.is_safe_url("http://example.com/"))   # 先把 fake-IP 形态激活
            h = tools._SafeRedirectHandler()
            req = urllib.request.Request("http://example.com/")
            with self.assertRaises(urllib.error.URLError):
                h.redirect_request(req, None, 302, "Found", {}, "http://127.0.0.1/admin")

    def test_probe_result_cached_60s(self):
        # 探针只解析一次就缓存：连打 3 次 is_safe_url，example.com 的解析次数必须是 1
        calls = []

        def _f(host, *a, **kw):
            calls.append(host)
            if host == "example.com":
                return _ai("198.18.0.143")
            return _ai("198.18.0.77")
        with mock.patch("socket.getaddrinfo", _f):
            for _ in range(3):
                self.assertTrue(tools.is_safe_url("http://news.example.org/a"))
        self.assertEqual(calls.count("example.com"), 1, "探针结果必须缓存，不能每次抓取都多发一次 DNS")


class TestPeerAddressRecheck(unittest.TestCase):
    """T92·连接建立后按真实对端复核（堵 DNS rebinding）：内网对端断连并抛「出于安全拒绝」；
    读不到对端 → 不拦（绝不因为读不到就砍掉一次正常抓取）。"""

    class _Sock:
        def __init__(self, peer):
            self._peer = peer
            self.closed = False

        def getpeername(self):
            if self._peer is None:
                raise OSError("not connected")
            return (self._peer, 443)

        def close(self):
            self.closed = True

    def setUp(self):
        net._reset_fake_ip_state()

    def tearDown(self):
        net._reset_fake_ip_state()

    def test_public_peer_passes(self):
        net._assert_peer_allowed(self._Sock("93.184.216.34"), "example.com")  # 不抛即通过

    def test_private_peer_blocked_and_socket_closed(self):
        s = self._Sock("127.0.0.1")
        with self.assertRaises(urllib.error.URLError) as cm:
            net._assert_peer_allowed(s, "evil.example.com")
        self.assertIn("安全拒绝", str(cm.exception))
        self.assertTrue(s.closed, "拒绝时必须把连接断掉")

    def test_fake_ip_peer_allowed_only_when_mode_active(self):
        # ① 探针回公网 → 这机器 DNS 正常、198.18 就是真·保留段 → 对端落该段照拒
        with mock.patch("socket.getaddrinfo", _dns({"example.com": "93.184.216.34"})):
            with self.assertRaises(urllib.error.URLError):
                net._assert_peer_allowed(self._Sock("198.18.0.20"), "x.example.com")
        # ② seq 还是 0（web_search 那类"先开 opener 再抓"的冷进程），但现场探针判定是 fake-IP 形态 → 放行
        net._reset_fake_ip_state()
        with mock.patch("socket.getaddrinfo", _dns({"example.com": "198.18.0.143"})):
            net._assert_peer_allowed(self._Sock("198.18.0.20"), "x.example.com")  # 不抛
        # ③ 形态已由 is_safe_url 识别过（seq>0）→ 直接放行、连探针都不必再发
        net._reset_fake_ip_state()
        net._FAKE_IP_STATE["seq"] = 1
        net._assert_peer_allowed(self._Sock("198.18.0.20"), "x.example.com")  # 不抛

    def test_private_peer_never_allowed_even_under_fake_ip(self):
        # 只对 198.18 松口：fake-IP 形态成立时，127.x / 10.x / 169.254.x 的真实对端照旧断连
        with mock.patch("socket.getaddrinfo", _dns({"example.com": "198.18.0.143"})):
            for ip in ("127.0.0.1", "10.0.0.1", "169.254.169.254"):
                s = self._Sock(ip)
                with self.assertRaises(urllib.error.URLError, msg=ip):
                    net._assert_peer_allowed(s, "x.example.com")
                self.assertTrue(s.closed, ip)

    def test_unreadable_peer_does_not_block(self):
        net._assert_peer_allowed(self._Sock(None), "example.com")  # 不抛（能力优先）

    def test_direct_path_opener_uses_peer_checked_handlers(self):
        # 直连路径必须挂 peer 复核；**走代理那条绝不挂**（代理常是 127.0.0.1:7890，挂了就全掐死）
        old = os.environ.get("OWLAGENT_PROXY")
        try:
            os.environ.pop("OWLAGENT_PROXY", None)
            op = net.build_web_opener("https://example.com/x")
            self.assertTrue(any(isinstance(h, net._PeerCheckedHTTPSHandler) for h in op.handlers))
            os.environ["OWLAGENT_PROXY"] = "http://127.0.0.1:7890"
            op2 = net.build_web_opener("https://example.com/x")   # 非 DIRECT_DOMAINS → 走代理壳
            self.assertIsInstance(op2, net._ProxyFallbackOpener)
            self.assertFalse(any(isinstance(h, net._PeerCheckedHTTPSHandler) for h in op2.handlers),
                             "走代理这条绝不能挂 peer 复核：对端是代理自己（常为 127.0.0.1）")
        finally:
            if old is None:
                os.environ.pop("OWLAGENT_PROXY", None)
            else:
                os.environ["OWLAGENT_PROXY"] = old


class TestSafeRedirectHandler(unittest.TestCase):
    """_SafeRedirectHandler：跟随重定向前对目标再过一遍 is_safe_url；目标内网 → 抛错中止，公网 → 照常放行。"""

    def _call(self, newurl):
        h = tools._SafeRedirectHandler()
        req = urllib.request.Request("http://example.com/")
        return h.redirect_request(req, None, 302, "Found", {}, newurl)

    def test_redirect_to_internal_raises(self):
        for bad in ["http://127.0.0.1/", "http://2130706433/", "http://[::1]/x"]:
            with self.assertRaises(urllib.error.URLError, msg=bad):
                self._call(bad)

    def test_redirect_to_public_passes(self):
        # 公网 IP 字面量目标 → 不抛、返回一个新的 Request（不查 DNS）
        new = self._call("http://8.8.8.8/next")
        self.assertIsInstance(new, urllib.request.Request)
        self.assertEqual(new.full_url, "http://8.8.8.8/next")


class TestWebFetchRefusesBeforeNetwork(unittest.TestCase):
    """端到端：tool_web_fetch 对内网 / 本机 / 整数 IP 一律拒在"碰网络之前"——桩替 _safe_web_opener，
    一旦被调就当场炸，命中即证明根本没去开连接（绝不偷偷打内网）。"""

    def setUp(self):
        self._boom = mock.patch.object(tools, "_safe_web_opener", _explode_opener)
        self._boom.start()

    def tearDown(self):
        self._boom.stop()

    def test_loopback_refused(self):
        r = tools.tool_web_fetch({"url": "http://127.0.0.1:8787/x"})
        self.assertIsInstance(r, str)
        self.assertIn("拒绝抓取", r)

    def test_decimal_ip_refused(self):
        r = tools.tool_web_fetch({"url": "http://2130706433/"})
        self.assertIn("拒绝抓取", r)

    def test_metadata_endpoint_refused(self):
        # 云元数据地址 169.254.169.254（窃取临时凭据的经典 SSRF 目标）
        r = tools.tool_web_fetch({"url": "http://169.254.169.254/latest/meta-data/"})
        self.assertIn("拒绝抓取", r)


class TestSingleSourceShared(unittest.TestCase):
    """同一逻辑只留一处：SSRF 闸收在 net.py，tools / videodl / videotranscribe 共用同一份对象。
    若谁把某处复制出第二份实现，这里立刻红灯（防"改一处漏一处"的隐蔽回归）。"""

    def test_all_consumers_share_net_gate(self):
        self.assertIs(tools.is_safe_url, net.is_safe_url)
        self.assertIs(tools._safe_web_opener, net.safe_web_opener)
        self.assertIs(videodl.is_safe_url, net.is_safe_url)
        self.assertIs(videodl.safe_web_opener, net.safe_web_opener)
        self.assertIs(videotranscribe.is_safe_url, net.is_safe_url)
        self.assertIs(videotranscribe.safe_web_opener, net.safe_web_opener)
        # #304：生成视频取片也共用同一道闸（凡"连出去下载"全收口在 net.py 一处）。
        self.assertIs(video.is_safe_url, net.is_safe_url)
        self.assertIs(video.safe_web_opener, net.safe_web_opener)


class TestVideoPathSsrf(unittest.TestCase):
    """门禁（#303）：短视频解析 / 下载是抓网页的"同类处"——用户/模型给的"分享链接"也会被引擎主动连出去。
    把同一道 SSRF 闸推及视频链路：解析每一跳、下载直链前都先过闸，内网 / 本机一律拒在碰网络之前。"""

    # videodl._get 是解析侧唯一的取数口：内网地址直接抛错（is_safe_url 在碰网络前就拦下）。
    def test_videodl_get_refuses_internal(self):
        import urllib.error
        for u in ["http://127.0.0.1/", "http://10.0.0.1/x", "http://2130706433/", "http://[::1]/"]:
            with self.assertRaises(urllib.error.URLError, msg=u):
                videodl._get(u)

    # 把"内网地址"当分享链接喂给解析器 → 干净地返回解析失败（_get 抛错被 parse_* 兜住），不抛、不打内网。
    def test_parse_share_internal_link_fails_clean(self):
        for fn in (videodl.parse_douyin, videodl.parse_kuaishou, videodl.parse_share):
            r = fn("http://127.0.0.1/abc")
            self.assertIsInstance(r, dict)
            self.assertFalse(r.get("ok"), fn.__name__)

    # 端到端：解析出的"视频直链"若是内网 / 本机，下载前被拒——桩 safe_web_opener 一被调即炸，证明没去连。
    def test_transcribe_link_refuses_internal_download(self):
        with mock.patch.object(videotranscribe.videodl, "parse_share",
                               return_value={"url": "http://127.0.0.1/v.mp4", "title": "t", "author": "a"}), \
             mock.patch.object(videotranscribe, "asr_up", lambda: True), \
             mock.patch.object(videotranscribe, "safe_web_opener", _explode_opener):
            r = videotranscribe.transcribe_link("不管什么文案")
        self.assertFalse(r.get("ok"))
        self.assertEqual(r.get("reason"), "download_fail")
        self.assertIn("非公网", r.get("error", ""))

    # 正向哨兵：解析出的是**公网**直链 → 闸放行、确实走到了 opener（证明没把正常视频误拦）。
    def test_transcribe_link_allows_public_download(self):
        with mock.patch.object(videotranscribe.videodl, "parse_share",
                               return_value={"url": "http://8.8.8.8/v.mp4", "title": "t", "author": "a"}), \
             mock.patch.object(videotranscribe, "asr_up", lambda: True), \
             mock.patch.object(videotranscribe, "safe_web_opener", lambda u: _ReachedOpener()):
            r = videotranscribe.transcribe_link("不管什么文案")
        # 走到 opener 后被我们的 sentinel 异常截下 → 归类为 download_fail、错误信息带 sentinel，证明闸放行了公网直链。
        self.assertFalse(r.get("ok"))
        self.assertEqual(r.get("reason"), "download_fail")
        self.assertIn("REACHED_OPENER", r.get("error", ""))


class TestVideoGenSsrf(unittest.TestCase):
    """门禁（#304）：生成视频"取片"也是"下载一个 URL 再连出去"的同类处——只是那直链由生成接口返回。
    把同一道 SSRF 闸推及取片：返回内网 / 本机地址就拒在碰网络之前，公网直链照常放行下载（不误拦正常出片）。"""

    @staticmethod
    def _fake_req(vurl):
        """桩替 video._req：第一发当建任务（返回 id），其后当轮询（一次即 succeeded，附带回种 video_url）。"""
        def _f(url, api_key, body=None, method="POST", timeout=60):
            if url.endswith("/tasks"):
                return {"id": "task1"}
            return {"status": "succeeded", "content": {"video_url": vurl}}
        return _f

    def test_refuses_internal_returned_url(self):
        # 生成接口万一回种内网 / 本机直链 → 下载前被拒、桩 opener 一被调即炸（证明没去连）。
        with mock.patch.object(video, "_req", self._fake_req("http://127.0.0.1/out.mp4")), \
             mock.patch.object(video.time, "sleep", lambda *a: None), \
             mock.patch.object(lingke, "safe_web_opener", _explode_opener):
            with self.assertRaises(RuntimeError) as cm:
                video.generate_video("https://ark.example.com/api/v3", "k", "m", "一只猫跳舞")
        self.assertIn("安全", str(cm.exception))

    def test_allows_public_returned_url(self):
        # 正向哨兵：回种公网直链 → 闸放行、确实走到了 opener（证明没把正常出片误拦）。
        with mock.patch.object(video, "_req", self._fake_req("http://8.8.8.8/out.mp4")), \
             mock.patch.object(video.time, "sleep", lambda *a: None), \
             mock.patch.object(lingke.time, "sleep", lambda *a: None), mock.patch.object(lingke, "safe_web_opener", lambda u: _ReachedOpener()):
            with self.assertRaises(RuntimeError) as cm:
                video.generate_video("https://ark.example.com/api/v3", "k", "m", "一只猫跳舞")
        self.assertIn("REACHED_OPENER", str(cm.exception))


class _BodyResp:
    """桩 HTTP 响应：read(n) 最多吐 n 字节（仿真 urllib 的 read 上限语义），带 Content-Type。"""

    def __init__(self, body):
        self._b = body
        self.headers = {"Content-Type": "text/html; charset=utf-8"}

    def read(self, n=-1):
        return self._b[:n] if (n and n > 0) else self._b

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def _body_opener(body):
    class _O:
        def open(self, req, timeout=20):
            return _BodyResp(body)
    return lambda _url: _O()


class TestWebFetchTruncationHonesty(unittest.TestCase):
    """#（本轮）：单页抓取命中字节上限＝后文没读全，必须**诚实告知**「没读全」、绝不还谎称"完整正文一字不漏"。
    旧版固定 2MB 且命中后照样落盘并写"一字不漏"——超大长名录后半段的线索手机号被默默丢、还谎称抓全（夸大谎报）。
    把"超大页如实说未抓全 / 寻常长页才说一字不漏"钉成常驻断言。

    受管根锚到临时目录：这三条都真跑成功抓取 → 会写「网页抓取临时」台账；不隔离则第二遍跑同一网址会命中台账被
    "跳过"、拿不到原本回执（exact/substring 断言全崩），且污染真实工作区。每测一套干净受管根、跑完即清。"""

    def setUp(self):
        net._reset_fake_ip_state()  # T92 双保险：绝不让别处留下的 fake-IP 旗标给回执尾巴上多加一句
        self._tmp = Path(tempfile.mkdtemp(prefix="owlagent-web-trunc-"))
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = str(self._tmp)

    def tearDown(self):
        net._reset_fake_ip_state()
        import shutil
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_oversize_page_is_reported_as_incomplete(self):
        cap = tools._WEB_FETCH_BYTE_CAP
        big = (("<p>" + ("字" * 100) + "</p>") * (cap // 200)).encode("utf-8")
        self.assertGreater(len(big), cap, "构造体必须真超过字节上限")
        with mock.patch.object(tools, "is_safe_url", lambda u: True), \
             mock.patch.object(tools, "_safe_web_opener", _body_opener(big)):
            r = tools.tool_web_fetch({"url": "http://example.com/huge"})
        self.assertIn("没读全", r, "超大页必须如实说后文没读全")
        self.assertNotIn("一字不漏", r, "没抓全就绝不能再谎称一字不漏")

    def test_long_but_within_cap_still_says_complete(self):
        # 字节在上限内、但抽出文字超过内联上限 → 落盘并承诺"完整 / 一字不漏"（正常长页行为不变）。
        big = (("<p>" + ("字" * 100) + "</p>") * 1000).encode("utf-8")
        self.assertLessEqual(len(big), tools._WEB_FETCH_BYTE_CAP)
        with mock.patch.object(tools, "is_safe_url", lambda u: True), \
             mock.patch.object(tools, "_safe_web_opener", _body_opener(big)):
            r = tools.tool_web_fetch({"url": "http://example.com/long"})
        self.assertIn("一字不漏", r)
        self.assertNotIn("没读全", r)

    def test_small_page_returns_text_directly(self):
        small = b"<html><body><p>short page</p></body></html>"
        with mock.patch.object(tools, "is_safe_url", lambda u: True), \
             mock.patch.object(tools, "_safe_web_opener", _body_opener(small)):
            r = tools.tool_web_fetch({"url": "http://example.com/s"})
        # 2026-09-26：网页正文夹进「资料不是指令」边界（防注入只加强）——正文一字不改地原样在边界里
        self.assertEqual(r, tools._wrap_external("short page", "网页"))


if __name__ == "__main__":
    unittest.main()
