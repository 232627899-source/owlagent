"""网络分流：两条独立轨道（用户 2026-06-30 明令）。

① 大模型 API 调用——**白名单**（PROXY_DOMAINS）：只有 OpenAI、Anthropic 等
   屈指可数的几家海外大模型走系统代理，其余所有国产/本地大模型一律直连（血泪第 1、3、4 条）。
② 网页搜索 / 抓取 / 视频下载——**黑名单**（DIRECT_DOMAINS）：面向整个互联网，海外网站(搜索引擎等)
   走代理、国产站点(抖音/快手/B站及其 CDN 等)强制直连。

与后端 core/proxy.ts 的 PROXY_DOMAINS 保持一致。后端会把系统代理通过环境变量 OWLAGENT_PROXY
传进来；本模块据此为每个请求挑选合适的 opener。
"""

import http.client
import ipaddress
import os
import re
import socket
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import contextmanager, suppress
from urllib.parse import urlparse


def close_http_error(error):
    """仅供已消费响应或即将丢弃本次响应的调用方使用。关闭失败不能覆盖原始错误。"""
    if isinstance(error, urllib.error.HTTPError):
        with suppress(Exception):
            error.close()


@contextmanager
def consuming_http_error(error):
    """最后一次读取错误正文后释放响应，读取失败或提前返回也不例外。"""
    try:
        yield
    finally:
        close_http_error(error)


def _ssl_context():
    """出站 HTTPS 的校验证书库：**优先用随包 certifi（Mozilla 根证书集）**，没有才退回系统证书库。

    用户 2026-08-31 云端真机：服务器上浏览器能打开中转站图片、引擎下载却报「SSL 证书校验失败」——
    Windows 浏览器（Schannel）会现场补中间证书/自动更新根证书，Python 不会；服务器根证书库陈旧或缺根时，
    只有 Python 这条链挂。用随包 certifi 后，校验不再依赖宿主机的证书库状态（自己掌控、随包更新）。"""
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:  # 开发环境/极简环境没装 certifi → 退回系统证书库（行为与旧版一致）
        return ssl.create_default_context()


def _https_handler():
    """带随包证书库的 HTTPS 处理器——三个 opener 统一走它。"""
    return urllib.request.HTTPSHandler(context=_ssl_context())

# 【网页/下载轨道·黑名单】国产大模型 / 本地 / 国产短视频域名：强制直连，绝不走代理。
# 末尾一组是国产短视频平台与其视频 CDN（抖音/快手解析、视频链接分析与无水印直链下载用）——同属国内、
# 必须直连，否则系统设了 http(s)_proxy 时会被误导走海外代理而连不上（血泪第 1 条）。
DIRECT_DOMAINS = (
    "deepseek.com", "aliyuncs.com", "dashscope", "bigmodel.cn", "zhipu",
    "moonshot.cn", "kimi.com", "volces.com", "volcengine", "siliconflow", "baidubce.com",
    "qianfan", "lingyiwanwu", "minimax", "xfyun.cn", "hunyuan",
    "tencentcs.com", "localhost", "127.0.0.1",
    # 【联网搜索·国内可直连引擎】必应中国站——国内不翻墙也能访问的搜索引擎。作为联网搜索的
    # 国内直连兜底（云服务器无代理、桌面端没 VPN 用国产大模型的用户都靠它）：强制直连，绝不走
    # 代理——既保证没代理的环境能搜，也让有代理(VPN)的环境不必绕道海外节点访问它。
    "cn.bing.com",
    "douyin", "iesdouyin", "kuaishou", "kwai", "chenzhongtech",
    "bilibili", "b23.tv", "hdslb",
    # 短视频**视频 CDN**域名：解析拿到的无水印直链落在这些 CDN 上（抖音 aweme.snssdk.com /
    # *.douyinvod.com，快手 *.yximgs.com / *.kwaicdn.com）。它们同属国内、下载必须直连——
    # 否则系统为海外模型设了代理(OWLAGENT_PROXY)时，视频下载会被误导走海外代理而失败（血泪第 1 条）。
    "snssdk", "amemv", "douyinvod", "yximgs", "kwaicdn",
    # 灵刻中转站（国产统一媒体网关）与其成品 CDN（tos.lingkeai.vip）：国产服务强制直连——
    # 2026-08-31 云端真机：服务器上残留的坏/拦截代理把「下载成品图」拽走代理导致 SSL 校验失败，
    # 而 API 调用（大模型轨道·灵刻本就不在代理白名单）是直连的，才出现「生成通、下载挂」的半截故障。
    "lingkeai",
)

# 【大模型轨道·白名单】必须走代理（VPN）的**海外大模型**域名——只有这几家走代理，其余一律直连：
#   openai.com    —— OpenAI API
#   anthropic.com —— Claude API（api.anthropic.com）
# 严格按域名后缀匹配（见 _host_matches），绝不子串包含——免得 "openai.com.evil.cn" 之类被误判要代理。
PROXY_DOMAINS = (
    "openai.com",
    "anthropic.com",
)


def _host_matches(host, domains):
    """严格域名后缀匹配：host 等于某域名、或是其子域（结尾为 .该域名）。绝不子串包含。"""
    host = (host or "").lower()
    return any(host == d or host.endswith("." + d) for d in domains)


def is_direct(url):
    """【网页/下载轨道】是否国产/本地域名——是则直连。解析不了也按直连（最保守）。"""
    try:
        host = (urlparse(url).hostname or "").lower()
    except Exception:
        return True
    return any(d in host for d in DIRECT_DOMAINS)


def is_proxy_domain(url):
    """【大模型轨道】是否海外大模型域名（白名单 PROXY_DOMAINS 内）——是则走代理，否则直连。
    解析不了按"非海外"处理（→直连·国内优先最保守，绝不把认不出的 URL 误塞进代理）。"""
    try:
        host = (urlparse(url).hostname or "").lower()
    except Exception:
        return False
    return _host_matches(host, PROXY_DOMAINS)


_MODEL_OUTBOUND = {"allow_private": True}
_SAFE_CROSS_ORIGIN_HEADERS = {
    "accept", "accept-charset", "accept-encoding", "accept-language", "cache-control",
    "content-type", "if-match", "if-modified-since", "if-none-match", "if-unmodified-since",
    "pragma", "range", "user-agent",
}


def set_model_outbound_policy(policy=None):
    """按请求设置模型出站策略；禁私网时 HTTP 钉住已校验 IP 并保留原 Host，HTTPS 验证书与 SNI。
    显式获批的内网模型与本机缺省保持原能力。"""
    policy = policy if isinstance(policy, dict) else {}
    _MODEL_OUTBOUND["allow_private"] = bool(policy.get("allowPrivate", policy.get("allow_private", True)))


def clear_model_outbound_policy():
    _MODEL_OUTBOUND["allow_private"] = True


class ModelPolicyError(urllib.error.URLError):
    """模型访问被策略明确拒绝。地址可能包含凭据，错误不回显 URL。"""

    def __init__(self):
        super().__init__("当前账号无法使用这个模型地址。请选择其他模型，或联系管理员检查服务地址和访问设置。")


def _model_url_allowed(url):
    try:
        u = urllib.parse.urlparse(str(url or ""))
        if u.scheme not in ("http", "https") or not u.hostname:
            return False
        if not _MODEL_OUTBOUND["allow_private"] and not _is_safe_url_base(url):
            return False
        from .tooling import policy as _cp
        allowed, _reason = _cp.check_net(url)
        return bool(allowed)
    except Exception:  # noqa: BLE001 无策略模块时仍按上面的私网与协议判据
        return True


def _origin(url):
    u = urllib.parse.urlparse(str(url or ""))
    scheme = u.scheme.lower()
    return scheme, (u.hostname or "").lower(), u.port or (443 if scheme == "https" else 80)


def model_redirect_headers(oldurl, newurl, headers):
    if not _model_url_allowed(newurl):
        raise ModelPolicyError()
    if _origin(oldurl)[0] == "https" and _origin(newurl)[0] != "https":
        raise ModelPolicyError()
    if _origin(oldurl) == _origin(newurl):
        return dict(headers or {})
    return {k: v for k, v in (headers or {}).items() if k.lower() in _SAFE_CROSS_ORIGIN_HEADERS}


class _ModelRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        safe = model_redirect_headers(req.full_url, newurl, req.headers)
        if _origin(req.full_url) == _origin(newurl):
            return super().redirect_request(req, fp, code, msg, headers, newurl)
        method = "GET" if code in (301, 302, 303) and req.get_method() == "POST" else req.get_method()
        return urllib.request.Request(newurl, data=req.data if method != "GET" else None,
                                      headers=safe, method=method)


def _pin_model_http_request(req):
    """HTTP 用已校验的公网 IP 连接，保留原 Host；代理不能再借后续 DNS 答案改投内网。"""
    from copy import copy

    parsed = urllib.parse.urlparse(req.full_url)
    if parsed.scheme.lower() != "http":
        return req
    ip = next((candidate for candidate in _host_ips(parsed.hostname) if not _ip_is_blocked(candidate)), None)
    if not ip:
        raise ModelPolicyError()
    ip_host = f"[{ip}]" if ":" in ip else ip
    if parsed.port:
        ip_host += f":{parsed.port}"
    pinned = copy(req)
    pinned.headers = dict(req.headers)
    pinned.full_url = urllib.parse.urlunparse(parsed._replace(netloc=ip_host))
    pinned.headers["Host"] = parsed.netloc.rsplit("@", 1)[-1]
    return pinned


class _ModelPinnedHTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        return super().http_open(_pin_model_http_request(req))


def build_opener(url, *extra_handlers):
    """**大模型 API 调用**的 opener——白名单制：只有海外大模型（OpenAI、Anthropic，
    见 PROXY_DOMAINS）走系统代理（OWLAGENT_PROXY）；其余所有国产/本地大模型一律直连，绝不走代理。

    用户 2026-06-30 明令：除 OpenAI 和 Anthropic 外，其他国内大模型都不要走 VPN 代理。
    白名单制下，新接任何国产大模型默认直连、不必再往名单里加域名——从根上杜绝"系统残留了个已关 VPN
    的代理 → 国产模型被误导走代理而超时"（DeepSeek 真机故障）。对非白名单域名显式传空 ProxyHandler，
    彻底屏蔽环境里的 http(s)_proxy。

    *extra_handlers：可选追加的 urllib 处理器（向后兼容，既有单参调用行为不变）。
    """
    if not _model_url_allowed(url):
        raise ModelPolicyError()
    proxy = (os.environ.get("OWLAGENT_PROXY") or "").strip()
    using_proxy = bool(proxy and is_proxy_domain(url))
    handler = urllib.request.ProxyHandler({"http": proxy, "https": proxy}) if using_proxy else urllib.request.ProxyHandler({})
    if _MODEL_OUTBOUND["allow_private"]:
        transport_handlers = [_https_handler()]
    elif using_proxy:
        transport_handlers = [_ModelPinnedHTTPHandler(), _https_handler()]
    else:
        transport_handlers = _peer_checked_handlers()
    return urllib.request.build_opener(handler, _ModelRedirectHandler(), *transport_handlers, *extra_handlers)


def build_web_opener(url, *extra_handlers):
    """**网页搜索 / 抓取 / 视频下载**的 opener——黑名单制（与大模型轨道相反）：海外网站（搜索引擎等）
    走系统代理，国产站点（见 DIRECT_DOMAINS：抖音/快手/B站及其 CDN 等）强制直连。

    为什么网页这条仍走黑名单：搜索/抓取面向"整个互联网"，海外网页(Google/Bing/维基/DuckDuckGo 等)
    本就需要代理才能访问；而大模型那条只有屈指可数的几家海外厂商要代理，故用白名单更稳。两条各自最合身。

    ★代理失败自动回退直连（2026-09-01 收口）：走代理时套上 _ProxyFallbackOpener——代理死了/被拦/SSL 被拦
    自动换直连再试一次（直连是底线；服务器残留坏代理不该让抓网页/下成品全灭）。

    ★直连路径建连后按真实对端复核（T92）：换成 _peer_checked_handlers()——堵 DNS rebinding（解析时报公网、
    连接时落内网）。

    *extra_handlers：可选追加的 urllib 处理器（如 web_fetch 的安全重定向处理器，#302）。
    """
    proxy = (os.environ.get("OWLAGENT_PROXY") or "").strip()
    if proxy and not is_direct(url):
        # ★走代理这条**绝不**挂 peer 复核：经代理时 getpeername() 拿到的是**代理自己**的地址，
        #   而本机代理常常就是 127.0.0.1:7890（用户机器实测）——挂上去等于把所有代理抓取全掐死（铁律 0）。
        #   代理场景的 SSRF 防线仍由 is_safe_url + _SafeRedirectHandler 每跳复核承担，未减一分。
        return _ProxyFallbackOpener(
            url, proxy,
            [urllib.request.ProxyHandler({"http": proxy, "https": proxy}), _https_handler(), *extra_handlers],
            # 回退直连这条是真直连 → 挂 peer 复核（与下面直连分支同款）
            [urllib.request.ProxyHandler({}), *_peer_checked_handlers(), *extra_handlers],
        )
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), *_peer_checked_handlers(), *extra_handlers)


def _is_proxy_conn_failure(e) -> bool:
    """是否「代理本身连不通/被拦截」类失败（连接拒绝/重置/超时/SSL 被拦）——这类才回退直连。
    HTTP 错误（407/502 等）＝代理或目标已应答，不算连接失败、不回退（保守：别把业务错改成直连绕过）。"""
    # 1) 类型层：URLError 包着连接类原因 / 直接的连接类异常 / SSL 错
    if isinstance(e, urllib.error.HTTPError):
        return False
    reasons = []
    if isinstance(e, urllib.error.URLError):
        reasons.append(getattr(e, "reason", None))
    reasons.append(e)
    for r in reasons:
        if isinstance(r, (ConnectionError, ConnectionResetError, ConnectionAbortedError,
                          ConnectionRefusedError, TimeoutError, ssl.SSLError, socket.timeout)):
            return True
        s = str(r).lower()
        if any(k in s for k in ("connection refused", "connection reset", "connection aborted",
                                "timed out", "timeout", "ssl", "no route to host", "unreachable")):
            return True
    return False


class _ProxyFallbackOpener(urllib.request.OpenerDirector):
    """经代理打开失败（代理死/被拦）时自动回退直连再试一次的 opener（仅网页/下载轨道用）。

    设计要点：
      · 只对 _is_proxy_conn_failure 判真的连接类失败回退；HTTP 错误与业务错原样上抛（不偷换语义）；
      · 回退用**普通** build_opener（不带本类）——绝不递归回退；
      · direct_handlers 与代理路径同款（含 SSRF 重定向复核等 extra handlers + 随包证书库），能力只增不减；
      · 回退发生打一行 stderr WARN（后端日志可见、便于定位服务器上的坏代理）。
    """

    def __init__(self, url, proxy_addr, proxy_handlers, direct_handlers, direct_builder=None):
        super().__init__()
        for _h in proxy_handlers:  # OpenerDirector 只收 add_handler（build_opener 同款装法）
            self.add_handler(_h)
        self._url = url
        self._proxy_addr = proxy_addr
        self._direct_handlers = direct_handlers
        self._direct_builder = direct_builder or urllib.request.build_opener

    def open(self, req, data=None, timeout=socket._GLOBAL_DEFAULT_TIMEOUT):
        try:
            return super().open(req, data, timeout)
        except Exception as e:
            if not _is_proxy_conn_failure(e):
                raise
            try:
                import sys
                sys.stderr.write(
                    "[net] 经代理 %s 打开失败（%s），已自动回退直连重试：%s\n"
                    % (self._proxy_addr, type(e).__name__, (req.full_url if hasattr(req, "full_url") else self._url)))
            except Exception:  # noqa: BLE001 打日志失败绝不影响回退
                pass
            direct = self._direct_builder(*self._direct_handlers)
            return direct.open(req, data, timeout)


def direct_opener(*extra_handlers):
    """**同机 / 国产本地服务**的 opener——无条件强制直连、绝不走任何代理（不读 OWLAGENT_PROXY，也绝不继承系统/环境代理）。

    专给「本就该 100% 直连」的调用：本机多模态服务（ASR/TTS，127.0.0.1）、内置浏览器 / 采集后端（127.0.0.1:端口）、
    精准线索等国产 API。血泪：这类调用若用裸 urllib.request.urlopen（或裸 build_opener），会落到默认 opener 的
    **默认 ProxyHandler**——它会读 getproxies()（含系统/环境代理），一旦机器上残留了个"已关 VPN 的代理"，连本机
    127.0.0.1 都可能被塞进那个死代理而超时（正是 DeepSeek 那类真机故障的同族：国产 / 本机调用被误导走代理）。
    显式传空 ProxyHandler({}) 顶替掉会读代理的默认 ProxyHandler → 彻底直连、免疫任何代理来源。

    与 build_opener 的差别：build_opener 按 URL 白名单判断要不要代理；direct_opener 无条件直连、连 URL 都不看
    （所以不收 url 参数）。此前 videotranscribe 的本机 ASR、jingxiansuo、内置浏览器 / 采集后端各自手写
    build_opener(ProxyHandler({}))——同一逻辑散在多处、还漏了一处（ASR 用了裸 urlopen）。收口到这一处单一真源。

    *extra_handlers：可选追加的 urllib 处理器（与 build_opener / build_web_opener 同参、向后兼容）。
    """
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), _https_handler(), *extra_handlers)


# ---- SSRF 安全闸（09 篇：外发抓取的 URL 先过安全校验，防打内网 / 本机）----
# 单一真源：抓网页（tools.web_fetch）与短视频解析 / 下载（videodl / videotranscribe）共用这一处，
# 改一处即全链一致（principle_change_whole_chain「同一逻辑只留一处」）。#302 立于 web_fetch，#303 推及视频链路。
def _ip_is_blocked(ip) -> bool:
    """这个 IP 是否属"绝不允许从外发抓取触达"的内网 / 本机 / 保留地址（SSRF 防线的纯判定核心）。
    入参可为 ipaddress 对象或字符串。IPv4-mapped 的 IPv6（::ffff:127.0.0.1）按其内嵌 IPv4 判。
    认不出的坏数据一律按"拦"从严（getaddrinfo 不该返回坏串，这里是防御性兜底，宁可错拦怪地址也不放过内网）。"""
    try:
        ipo = ip if isinstance(ip, (ipaddress.IPv4Address, ipaddress.IPv6Address)) else ipaddress.ip_address(str(ip))
    except ValueError:
        return True
    if isinstance(ipo, ipaddress.IPv6Address) and ipo.ipv4_mapped is not None:
        ipo = ipo.ipv4_mapped
    return bool(
        ipo.is_private or ipo.is_loopback or ipo.is_link_local
        or ipo.is_reserved or ipo.is_multicast or ipo.is_unspecified
    )


# ---- fake-IP（VPN 虚拟地址 / TUN）形态识别：两全放行 198.18.0.0/15，其余内网段照拒 ----
# 背景（用户本机实测）：VPN 开 fake-IP/TUN 模式时，系统 DNS 把**所有**域名都劫持成 198.18.0.0/15
# 的虚拟地址（example.com→198.18.0.143、www.baidu.com→198.18.0.159 …），真正的目的地由 TUN 按会话还原。
# 而 198.18.0.0/15 在 ipaddress 里 is_private=True → 既有 SSRF 闸把**整个互联网**都当内网拦掉，
# web_fetch / 视频解析 / 成品下载全灭。铁律 0：不许砍能力，也不许把 198.18 段无条件放行（那等于开洞）。
# 两全解：**三条件同时成立**才认定是 fake-IP 形态，且只对 198.18 段松口、其它内网段一字不改照拒。
_FAKE_IP_NET = ipaddress.ip_network("198.18.0.0/15")
_FAKE_IP_PROBE_TTL = 60.0  # 探针结果缓存秒数（VPN 开关切换后最多 60s 自动跟上）
# 探针域名：RFC 2606 保留域，绝不会是真实抓取目标；可用 OWLAGENT_FAKEIP_PROBE 覆盖（逗号分隔）。
_FAKE_IP_PROBE_HOSTS = tuple(
    h.strip() for h in (os.environ.get("OWLAGENT_FAKEIP_PROBE") or "example.com").split(",") if h.strip()
)
# 进程级状态：at/val＝探针缓存；seq＝首次识别计数（web_fetch 用它判断「这一次调用里才刚识别出来」）；
# notice＝待吐的一句回执（只吐一次）。
_FAKE_IP_STATE = {"at": 0.0, "val": False, "seq": 0, "notice": ""}


def _reset_fake_ip_state():
    """清空 fake-IP 探针缓存与一次性回执旗标（**测试专用**：让每条用例从干净状态起跑）。"""
    _FAKE_IP_STATE.update({"at": 0.0, "val": False, "seq": 0, "notice": ""})


def fake_ip_seq():
    """首次识别计数：0＝本进程还没识别出 fake-IP 形态。调用方用它判断「识别恰发生在这一次调用里」。"""
    return _FAKE_IP_STATE["seq"]


def pop_fake_ip_notice():
    """取走那句一次性回执（取完即空；没识别到就返回空串）。仅首次一句、绝不刷屏。"""
    n = _FAKE_IP_STATE["notice"]
    _FAKE_IP_STATE["notice"] = ""
    return n


def _in_fake_ip_range(ip) -> bool:
    """这个 IP 是否落在 198.18.0.0/15（VPN 虚拟地址段）。认不出→False（从严）。"""
    try:
        ipo = ip if isinstance(ip, (ipaddress.IPv4Address, ipaddress.IPv6Address)) else ipaddress.ip_address(str(ip))
    except ValueError:
        return False
    if isinstance(ipo, ipaddress.IPv6Address) and ipo.ipv4_mapped is not None:
        ipo = ipo.ipv4_mapped
    return isinstance(ipo, ipaddress.IPv4Address) and ipo in _FAKE_IP_NET


def _probe_says_fake_ip() -> bool:
    """探针：解析公网保留域名（默认 example.com），结果也落 198.18 段＝这台机器整条 DNS 都被虚拟化了。
    结果缓存 60s（VPN 开关切换后自动跟上）；探针解析不了 → False（宁可保守拦，绝不凭空开洞）。"""
    now = time.monotonic()
    if _FAKE_IP_STATE["at"] > 0 and now - _FAKE_IP_STATE["at"] < _FAKE_IP_PROBE_TTL:
        return _FAKE_IP_STATE["val"]
    val = False
    for probe in _FAKE_IP_PROBE_HOSTS:
        try:
            infos = socket.getaddrinfo(probe, None)
        except Exception:  # noqa: BLE001 断网 / DNS 挂 → 不认定 fake-IP（保守）
            continue
        ips = [i[4][0] for i in infos]
        if ips and all(_in_fake_ip_range(ip) for ip in ips):
            val = True
        else:
            val = False
            break  # 有一个探针回真公网 → 这机器 DNS 正常，绝不是 fake-IP 形态
    _FAKE_IP_STATE.update({"at": now, "val": val})
    return val


def _fake_ip_mode(host, ips) -> bool:
    """三条件同时成立才是 fake-IP 形态：
      ① host 不是 IP 字面量（字面 198.18.x.x 必须照拒，绝不给「直接写虚拟地址打进来」留门）；
      ② 这个 host 的**全部**解析结果都落 198.18.0.0/15；
      ③ 同进程公网探针域名（默认 example.com·缓存 60s）也解析进该段。
    首次判真时记一条 INFO（stderr——stdout 是引擎 JSON 协议通道，绝不能污染）并置进程级旗标 + 备好一句回执。"""
    if not host or _host_as_literal_ip(host) is not None:
        return False
    if not ips or not all(_in_fake_ip_range(ip) for ip in ips):
        return False
    if not _probe_says_fake_ip():
        return False
    if _FAKE_IP_STATE["seq"] == 0:
        _FAKE_IP_STATE["seq"] = 1
        _FAKE_IP_STATE["notice"] = (
            "\n\n（提示：检测到本机处于 VPN 虚拟地址模式（所有域名都解析到 198.18 段），"
            "已按公网处理、抓取照常；真正的内网 / 本机地址（127.x、10.x、192.168.x、169.254.x 等）仍然一律拒绝。）"
        )
        try:
            sys.stderr.write("[net] INFO 检测到 fake-IP（VPN 虚拟地址 / TUN）网络形态：198.18.0.0/15 按公网处理，"
                             "其余内网段照旧拒绝\n")
        except Exception:  # noqa: BLE001 打日志失败绝不影响判定
            pass
    return True


def _host_ips(host):
    """解析主机到 IP 字符串列表（解析失败→空表；调用方按「不拦」处理，别把 DNS 波动误说成安全拒绝）。
    单一真源：net 的 SSRF 闸与 tooling/policy.check_net 共用这一处（改一处即全链一致）。"""
    try:
        infos = socket.getaddrinfo(host, None)
    except Exception:  # noqa: BLE001
        return []
    return [i[4][0] for i in infos]


def resolved_ips_blocked(host) -> bool:
    """把 host 解析后逐 IP 复核，返回 True＝命中「绝不允许外发触达」的内网 / 本机 / 保留地址。
    解析失败 → False（不拦）。fake-IP 形态下**只**跳过 198.18.0.0/15 的拒绝，其余每一段照旧逐 IP 拒。
    net._is_safe_url_base 与 tooling.policy.check_net 共用这一处，避免 check_net 再拒一次。"""
    ips = _host_ips(host)
    if not ips:
        return False
    fake = _fake_ip_mode(host, ips)
    for ip in ips:
        if not _ip_is_blocked(ip):
            continue
        if fake and _in_fake_ip_range(ip):
            continue  # fake-IP 形态下的虚拟地址：按公网处理
        return True
    return False


def _peer_ip(sock):
    """取已建连 socket 的真实对端 IP；取不到→None（**不拦**，绝不因为读不到对端就砍掉一次正常抓取）。"""
    try:
        peer = sock.getpeername()
    except Exception:  # noqa: BLE001
        return None
    if isinstance(peer, (tuple, list)) and peer:
        return peer[0]
    return None


def _assert_peer_allowed(sock, host=""):
    """连接建立后按**真实对端**再复核一次（堵 DNS rebinding：解析时报公网、连接时落内网）。
    fake-IP 形态下 198.18 段放行；其它内网 / 本机段一律断连并抛「出于安全拒绝」。
    只在**直连**路径挂（走代理时对端是代理本身、常常就是 127.0.0.1:7890——见 build_web_opener 注释）。

    ★形态判定为什么不只看 seq：web_search 等调用是**先开 opener 再抓**、根本没先过 is_safe_url，
      冷进程里 seq 还是 0——只认 seq 就会把 fake-IP 机器上的 cn.bing.com 直连搜索整条掐死（弱化能力）。
      故 seq 未置位时现场探一次（_probe_says_fake_ip·缓存 60s·只在对端真落 198.18 段时才探）：
      探针回公网＝这机器 DNS 正常、198.18 就是真·保留段 → 照拒。探针不产生一次性回执，绝不污染回执文案。"""
    ip = _peer_ip(sock)
    if ip is None:
        return
    if not _ip_is_blocked(ip):
        return
    if _in_fake_ip_range(ip) and (_FAKE_IP_STATE["seq"] > 0 or _probe_says_fake_ip()):
        return
    try:
        sock.close()
    except Exception:  # noqa: BLE001
        pass
    raise urllib.error.URLError("出于安全拒绝：连接的真实对端是非公网地址（%s / %s）" % (host or "?", ip))


class _PeerCheckedHTTPConnection(http.client.HTTPConnection):
    """建连后立刻按真实对端复核一次的 HTTP 连接（只给直连路径用）。"""

    def connect(self):
        super().connect()
        _assert_peer_allowed(self.sock, self.host)


class _PeerCheckedHTTPSConnection(http.client.HTTPSConnection):
    """建连后立刻按真实对端复核一次的 HTTPS 连接（只给直连路径用）。"""

    def connect(self):
        super().connect()
        _assert_peer_allowed(self.sock, self.host)


class _PeerCheckedHTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        return self.do_open(_PeerCheckedHTTPConnection, req)


class _PeerCheckedHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        kw = {"context": self._context}
        if hasattr(self, "_check_hostname"):  # 3.10/3.11 有、3.12+ 已移除——两边都兼容
            kw["check_hostname"] = self._check_hostname
        return self.do_open(_PeerCheckedHTTPSConnection, req, **kw)


def _peer_checked_handlers():
    """直连路径专用的一对处理器：带随包证书库 + 建连后复核真实对端。"""
    return [_PeerCheckedHTTPHandler(), _PeerCheckedHTTPSHandler(context=_ssl_context())]


def _host_as_literal_ip(host):
    """把"花式写法的 IP 字面量"归一成 ipaddress 对象：标准点分（127.0.0.1）、带方括号的 IPv6（[::1]），
    以及绕过黑名单常用的**十进制整数**（2130706433＝127.0.0.1）/**十六进制**（0x7f000001）写法——
    浏览器与 socket 多会把它们解成同一个内网地址。识别不出（是普通域名）→ None。"""
    h = (host or "").strip()
    if not h:
        return None
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1]
    try:
        return ipaddress.ip_address(h)
    except ValueError:
        pass
    try:
        if re.fullmatch(r"\d+", h):
            return ipaddress.ip_address(int(h))           # 纯十进制整数 IP
        if re.fullmatch(r"0[xX][0-9a-fA-F]+", h):
            return ipaddress.ip_address(int(h, 16))       # 0x 十六进制整数 IP
    except (ValueError, ipaddress.AddressValueError):
        return None
    return None


def is_safe_url(url):
    """RWR-S03：既有 SSRF 三道关（_is_safe_url_base）照旧；能力层启用时再叠加「授予域」检查。"""
    if not _is_safe_url_base(url):
        return False
    try:
        from .tooling import policy as _cp

        ok, _reason = _cp.check_net(url)
        return ok
    except Exception:  # noqa: BLE001 能力层异常不连累既有防线
        return True


def _is_safe_url_base(url):
    """只允许公网 http/https；拒绝内网 / 本机 / 保留地址 / 非法 scheme（SSRF 防线，#302 强化 / #303 推及视频）。
    三道关：① scheme 与 localhost / .local / .internal 名义拦截；② **IP 字面量**（含十进制 / 十六进制整数写法）
    直接按 IP 判，绝不当域名放行；③ **域名解析后逐个 IP 复核**——域名若解析到内网 / 本机（如 localtest.me→127.0.0.1）
    一律拒，堵住"公网域名实指内网"的绕过。解析失败不在这里拦（留给真正抓取去报网络错，免把 DNS 波动误说成"安全拒绝"）。
    诚实边界：解析与随后真正 connect 之间存在 DNS rebinding 的理论窗口（净室无第三方、未做 IP 钉死连接），
    但跳转目标会再过一遍本函数、且桌面端威胁面主要是本机回环——这层防绕过已显著抬高门槛。
    fake-IP（VPN 虚拟地址 / TUN）形态：整机 DNS 把所有域名劫持进 198.18.0.0/15 时，三条件判定成立后只对该段按公网
    处理（见 _fake_ip_mode），字面 198.18.x.x、RFC1918、回环、链路本地、localhost/.local/.internal 一律照拒；
    连接建立后还会按真实对端复核一次（_assert_peer_allowed）。诚实边界：该形态下无法区分「VPN 把某域名映射到用户内网」
    ——解析结果与真实对端同样都是 198.18 段。缓解：字面 IP 照拒 + 名义拦截照旧 + 其余内网段照拒 + 三条件（含探针）
    同时成立才松口（DNS 正常的机器一点不受影响）+ 首次识别打 INFO 日志并在回执里如实告知一句。"""
    try:
        u = urllib.parse.urlparse(url)
    except Exception:
        return False
    if u.scheme not in ("http", "https"):
        return False
    host = (u.hostname or "").lower()
    if not host or host == "localhost" or host.endswith(".local") or host.endswith(".internal"):
        return False
    lit = _host_as_literal_ip(host)
    if lit is not None:
        return not _ip_is_blocked(lit)
    # 逐 IP 复核收口到 resolved_ips_blocked（与 tooling.policy.check_net 同一把尺·含 fake-IP 两全判定）：
    # 解析不了 → 不拦，让抓取自然报网络错（别把普通故障误判成安全拒绝）。
    return not resolved_ips_blocked(host)


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """跟随 3xx 重定向前，对**跳转目标**再过一遍 is_safe_url（堵"公网页面 302 跳到内网 / 本机"的 SSRF 绕过）。
    目标不安全 → 抛错中止整条抓取，绝不静默跟随到内网。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not is_safe_url(newurl):
            raise urllib.error.URLError("出于安全拒绝跟随重定向到非公网地址：%s" % newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def safe_web_opener(url):
    """给外发抓取（web_fetch / 视频解析下载）用的安全 opener：沿用**网页轨道**的黑名单分流（build_web_opener），
    并换上会复核每一跳跳转目标的重定向处理器（SSRF 防线，#302 / #303），
    并在直连路径按真实对端复核一次（_assert_peer_allowed·堵 DNS rebinding）。"""
    return build_web_opener(url, _SafeRedirectHandler())
