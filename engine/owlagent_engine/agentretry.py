# -*- coding: utf-8 -*-
"""
agentretry —— 主循环·连接复用与重试族（2026-08-25 从 agent.py 等价拆出·第二族；首族＝agentdraft 草稿与兜底交付）：
可恢复错误类型（_Recoverable·退避无效后触发沿回退链降级）、无人值守耐心档读取（_UNATTENDED/set_unattended 主权留 agent——可变 int 全局·跨模块再导出会成死副本；本族调用期经宿主读·打桩面穿透）、
重试实况钩子（_RETRY_EVENT_HOOK/set_retry_event_hook/_retry_notify·未注入＝静默旧行为）、
httpx 连接复用池（_httpx_client_for/_HTTPX_CLIENTS/_PooledHTTPError/_PooledResp/_open_pooled——按代理与否分池 keep-alive·
白名单判定与 net.build_opener 同口径·错误统一映射回 urllib 系类型·OWLAGENT_NO_HTTPX=1 一键回退）、
带退避的开连接（_open_with_retry）、断线续接（_reconnect_cap/_call_with_reconnect·工具长任务读流被掐原地续跑不重来）。
patch 面不变：循环在 agent 命名空间直呼 _open_with_retry/_call_with_reconnect（agent 全局再导出·打桩 agent.X 照旧穿透）。
"""
from contextlib import suppress
from contextvars import ContextVar
import os
import threading
import time
import urllib.error
import urllib.parse

from .execution_state import mark_error, reset_execution_state
from .net import ModelPolicyError, close_http_error, is_proxy_domain, model_redirect_headers, _model_url_allowed


# 模型在长推理期间可能数分钟不发一个字节。读取按连续静默计时，不限制生成总时长。
# 仍保留较短的 TCP 建连、上传和连接池等待上限，不能让死连接占满会话资源。
def _model_idle_seconds(value):
    value = (value or "").strip()
    if value.isascii() and value.isdigit() and len(value) <= 9 and 1 <= int(value) <= 86400:
        return int(value)
    return 1800


MODEL_STREAM_IDLE_S = _model_idle_seconds(os.environ.get("OWLAGENT_MODEL_IDLE_S"))


def _stream_timeout(http, seconds=MODEL_STREAM_IDLE_S):
    wait = float(seconds)
    return http.Timeout(wait, connect=min(20.0, wait), write=min(120.0, wait), pool=min(30.0, wait))


class ModelReadIdle(TimeoutError):
    """请求已发出并耗尽读等待时间，重新提交可能重复执行或计费。"""


class _Recoverable(Exception):
    """可恢复错误：退避重试无效后，触发沿回退链降级（§2.5）。"""




_RETRY_EVENT_HOOK = None  # 首响加速⑥：连接重试实况钩子（cli_chat 注入 status 事件发射器；未注入＝静默旧行为·零回归）


def set_retry_event_hook(fn):
    """注入「重试实况」回调（《首响加速升级优化方案》主张⑤：首事件前的静默重试要让用户看得见）。
    fn(text) 被调即向用户发一条状态；传 None 复原。只在事件流上下文（cli chat）注入；其余调用方不设＝行为一字不变。"""
    global _RETRY_EVENT_HOOK
    _RETRY_EVENT_HOOK = fn


def _retry_notify(attempt, delay, reason):
    """重试发生、即将退避前告知（有人看得见：不等满 12 轮干瞪眼——用户「3~10 秒空窗不知道在干嘛」同款场景）。
    失败绝不连累重试主流程（钩子异常自吞）。"""
    fn = _RETRY_EVENT_HOOK
    if not fn:
        return
    try:
        fn(f"模型连接瞬时不顺（{reason}），正在第 {attempt + 2} 次尝试（约等 {delay:.0f} 秒）…")
    except Exception:  # noqa: BLE001
        pass


# 连接复用池（首响加速⑩·文档阶段3.1「常驻工作进程+连接复用」）：模型调用原先每轮新建 TCP+TLS（经代理实测 ~0.3-0.6s/轮）。
#   常驻工作进程里按「走不走代理」分池 keep-alive，第 2 轮起免握手；一次性进程内同轮多次调用（重试/多 provider）同样受益。
#   行为铁律：① 代理白名单规则与 net.build_opener 完全一致（白名单域名走 OWLAGENT_PROXY、其余显式直连·trust_env=False 屏蔽环境代理）；
#   ② 池化只在成功/分类错误路径上与 urllib 同语义（错误统一映射回 urllib 系类型，下游分类零改动）；③ OWLAGENT_NO_HTTPX=1 一键回退全 urllib。
# ★惰性加载（2026-08-30 冷启动优化）：httpx 是引擎冷启动最大单件（实测 ~0.6s，连带 rich/click/email.parser），
#   而引擎「每条消息一个进程」——纯本地命令（pptx2pdf/字幕/剪辑/md2docx/txt 转写缓存命中…）根本不联网也白付。
#   改为**首次池化调用时**才 import：不联网的进程冷启动直接省下；联网进程首调多付一次 import（同进程仅一次，
#   后续 keep-alive 复用的收益远大于此）。OWLAGENT_NO_HTTPX=1 时压根不 import（一键回退全 urllib）。
_httpx = None  # 哨兵：None=未试；False=试过且环境没装（回退 urllib）；模块对象=就绪
_HTTPX_LOCK = threading.RLock()
_HTTPX_CLIENTS: dict = {}
_ERROR_BODY_LIMIT = 256 * 1024


class _PoolUnavailable(Exception):
    """尚未发请求，连接池初始化失败时可以安全地换客户端。"""


def _close_clients():
    with _HTTPX_LOCK:
        clients = list(_HTTPX_CLIENTS.values())
        _HTTPX_CLIENTS.clear()
    for client in clients:
        try:
            client.close()
        except Exception:  # noqa: BLE001 不影响其他连接池的释放
            pass


def _get_httpx():
    """首次使用才导入。所有并发调用看到同一个初始化结果。"""
    global _httpx
    if _httpx is None:
        with _HTTPX_LOCK:
            if _httpx is None:
                try:
                    import httpx
                    import atexit
                    atexit.register(_close_clients)
                    _httpx = httpx
                except ImportError:
                    _httpx = False
    return _httpx or None


def _httpx_ready() -> bool:
    return os.environ.get("OWLAGENT_NO_HTTPX") != "1" and _get_httpx() is not None


def _httpx_client_for(url):
    """按代理地址复用连接，路由与 net.build_opener 使用同一份白名单。"""
    h = _get_httpx()
    proxy = (os.environ.get("OWLAGENT_PROXY") or "").strip()
    use = proxy if (proxy and is_proxy_domain(url)) else None
    key = use or "__direct__"
    with _HTTPX_LOCK:
        client = _HTTPX_CLIENTS.get(key)
        if client is None or client.is_closed:
            from http.cookiejar import CookieJar, DefaultCookiePolicy
            client = h.Client(
                proxy=use,
                trust_env=False,
                follow_redirects=False,  # 逐跳复核目标、协议与敏感头
                cookies=CookieJar(policy=DefaultCookiePolicy(allowed_domains=())),  # 只复用连接，不记服务端 Cookie
                limits=h.Limits(max_keepalive_connections=8, max_connections=16, keepalive_expiry=60.0),
                timeout=_stream_timeout(h),
            )
            _HTTPX_CLIENTS[key] = client
        return client


def _error_prefix(response):
    """保留已知状态和可用的诊断文本。错误页中断或过大均不能让已经提交的请求重发。"""
    body = bytearray()
    try:
        for chunk in response.iter_bytes():
            body.extend(chunk[:_ERROR_BODY_LIMIT - len(body)])
            if len(body) == _ERROR_BODY_LIMIT:
                break
    except (OSError, _httpx.HTTPError):
        pass
    finally:
        try:
            response.close()
        except (OSError, _httpx.HTTPError):
            pass
    return bytes(body)


class _PooledHTTPError(urllib.error.HTTPError):
    """池化路的 HTTP 状态错误——**就是** urllib.error.HTTPError 子类（.code/.read()/_body_text 同口径），
    下游重试分类/识图拒收判词/账单死账识别全部零改动（与 urllib 抛出的逐字段同语义）。"""

    def __init__(self, url, code, body: bytes):
        super().__init__(url, code, f"HTTP {code}", {}, None)
        self.close()  # HTTPError 为无 fp 的错误创建临时流。正文已单独保存在内存，立即释放空流。
        self._body = body
        self._body_text = body.decode("utf-8", "replace")  # 与旧 e._body_text 通道同口径（识图拒收判词直接用）

    def read(self, *args, **kwargs):  # 与 HTTPResponse.read 同签名（下游 e.read() 零改动）
        return self._body


# 流尾读完再关（首响提速③·2026-09-22）：两条通道的 SSE 循环都在**终态事件**处 break（openai 的 [DONE] /
#   Anthropic 的 message_stop），这时流其实还差一个分块结尾没读；httpx 对「没读完的流」调 close
#   ＝直接丢弃这条连接（不能回池），于是下一轮又是一次 TCP + TLS 握手——常驻工位 cProfile 实测每轮 1.1 秒
#   （三轮 3.46 秒全在 do_handshake），比模型自己的首字（0.2~0.9 秒）还长。修法：退出前把剩下的流尾读完（正常就是
#   几十字节、几毫秒），连接才真正回到 keep-alive 池。**有界**：读流尾在后台线程做、最多等 _DRAIN_MAX_S；某家终态之后
#   挂着不收尾 → 照旧关掉丢弃（与改动前同），并记住这家、本进程后续不再等它（能力协商缓存·与 anthropic_chat._NO_CACHE_HOSTS 同款思路）。
_DRAIN_MAX_S = 0.6
_NO_DRAIN_HOSTS: set = set()


def _drain_host_of(url) -> str:
    try:
        return (urllib.parse.urlsplit(str(url or "")).hostname or "").lower()
    except Exception:  # noqa: BLE001
        return ""


class _PooledResp:
    """池化流式响应——外形对齐 urllib 响应（上下文管理 + 按行迭代 bytes），下游消费零改动。"""

    def __init__(self, r):
        self._r = r
        self.status = r.status_code
        self._lines = None  # 逐行迭代器：__iter__ 建、收尾 _drain 接着读完流尾（同一个迭代器，绝不重开流）

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self._drain()
        try:
            self._r.close()  # 读完流尾的连接归还 keep-alive 池；没读完的（超时 / 异常）就地关掉丢弃
        except Exception:  # noqa: BLE001
            pass
        return False

    def _drain(self) -> bool:
        """把流尾读完让连接回池；回 True＝读完了。没迭代过 / 这家已知不收尾 → 不等，直接交给 close。"""
        it = self._lines
        if it is None:
            return False
        host = _drain_host_of(getattr(self._r, "url", ""))
        if host in _NO_DRAIN_HOSTS:
            return False
        done = threading.Event()

        def _run():
            try:
                for _ in it:
                    pass
            except Exception:  # noqa: BLE001 读流尾出错＝这条连接本来就不能复用，交给 close 丢弃
                pass
            finally:
                done.set()

        threading.Thread(target=_run, daemon=True, name="owl-sse-drain").start()
        ok = done.wait(_DRAIN_MAX_S)
        if not ok and host:
            _NO_DRAIN_HOSTS.add(host)  # 这家终态之后挂着不收尾：本进程后续不再等（回到改动前的直接关闭）
        return ok

    def __iter__(self):
        # urllib 响应按行迭代 bytes；httpx iter_lines 给 str——逐行编回 utf-8，消费方 decode 口径不变。
        # 读流中途断（掐线/半包）也把 httpx 异常映射回 urllib 系（URLError/TimeoutError）——
        # _net_guard 的「读流中断→_Recoverable→断点续写」链路与旧路径同口径（2026-08-24 真机回归实证）。
        try:
            if self._lines is None:
                self._lines = self._r.iter_lines()
            for line in self._lines:
                yield line.encode("utf-8")
        except _httpx.TimeoutException as e:
            if isinstance(e, getattr(_httpx, "ReadTimeout", ())):
                raise ModelReadIdle(str(e)) from e
            raise TimeoutError(str(e)) from e
        except _httpx.HTTPError as e:
            raise urllib.error.URLError(str(e)) from e


def _open_pooled(url, data: bytes, headers: dict, timeout=MODEL_STREAM_IDLE_S):
    """池化打开（连接复用）；逐跳复核重定向，网络错误统一映射回 urllib 系。"""
    current, method, body, request_headers = url, "POST", data, dict(headers or {})
    hops = []
    for _ in range(6):
        if not _model_url_allowed(current):
            raise ModelPolicyError()
        try:
            client = _httpx_client_for(current)
        except (ImportError, ValueError, TypeError, OSError) as e:
            if hops:
                raise urllib.error.URLError(str(e)) from e
            raise _PoolUnavailable() from e
        try:
            req2 = client.build_request(
                method, current, content=body, headers=request_headers,
                timeout=_stream_timeout(_httpx, timeout),
            )
            r = client.send(req2, stream=True)
        except _httpx.TimeoutException as e:
            if isinstance(e, getattr(_httpx, "ReadTimeout", ())):
                raise ModelReadIdle(str(e)) from e
            raise TimeoutError(str(e)) from e
        except _httpx.HTTPError as e:
            raise urllib.error.URLError(str(e)) from e
        if r.status_code in (301, 302, 303, 307, 308):
            hops.append(r.status_code)
            location = r.headers.get("location")
            try:
                r.close()
            except Exception:  # noqa: BLE001
                pass
            if not location:
                raise urllib.error.URLError("重定向缺少目标地址")
            next_url = urllib.parse.urljoin(current, location)
            request_headers = model_redirect_headers(current, next_url, request_headers)
            if r.status_code in (301, 302, 303) and method == "POST":
                method, body = "GET", None
            current = next_url
            continue
        if r.status_code >= 400:
            _err = _PooledHTTPError(current, r.status_code, _error_prefix(r))
            retry_after = (getattr(r, "headers", None) or {}).get("retry-after")
            if retry_after:
                _err.headers["Retry-After"] = retry_after
            _err._redirect_hops = hops
            raise _err
        return _PooledResp(r)
    raise urllib.error.URLError("重定向次数超过上限")


# ★「这个 HTTP 码算不算瞬时故障」——全引擎唯一那把尺（_open_with_retry 与
#   anthropic_chat.note_cache_fallback 共用；后者拿它分「先记疑犯」还是「就地定罪」）。
#
# 判据按**完备分类**写，不按白名单枚举（这是本仓反复栽过的形状）：
#   · 4xx 里只有两条是瞬时的——408（对方响应超时）、429（限流/配额窗口）；其余 4xx 是请求本身的毛病，重发无意义。
#   · 5xx 一律算瞬时：RFC 9110 §15.6 的定义就是「服务端自认出错、或做不到这件事」，
#     客户端原样重发是标准收场——**但排除下面三条**，它们说的是「我永远不做这件事」，重发一万次也一样：
#     501 Not Implemented / 505 HTTP Version Not Supported / 510 Not Extended。
#   · 600+ 这类非标准码不算（既不属 4xx 也不属 5xx，语义未知，保守判非瞬时）。
#
# 改动前是 (429, 500, 502, 503, 504, 529, 408) 这张白名单，漏掉的都是真实会撞上的：
#   520~527（边缘网关一族：源站不可达 / 连接超时 / 握手失败…）、598/599（代理侧读超时/连接超时）、
#   507（存储不足）、509（带宽超限）。漏判的代价有两层：① 该退避重试的没重试，一次抖动就把整轮顶掉；
#   ② 更隐蔽——note_cache_fallback 拿它分档，于是一次 520 会被当成「这家不认缓存断点」**就地定罪**，
#   本进程后续对这台主机的提示词缓存被永久关掉，还不打一个字（C16 第二轮复核留下的未做项）。
# 新判据对老白名单里的 7 个码逐字保持原判，只增不减——不构成任何能力弱化。
_PERMANENT_5XX = frozenset({501, 505, 510})  # 「我永远不做这件事」：重发无意义


def is_transient_http(code) -> bool:
    """这个 HTTP 状态码是不是「过会儿再来多半能成」的瞬时故障？（全引擎唯一判据）"""
    try:
        c = int(code)
    except (TypeError, ValueError):
        return False  # 拿不到码就别猜（未知不等于坏，也不等于好）
    if c in (408, 429):
        return True
    return 500 <= c <= 599 and c not in _PERMANENT_5XX


# T111：529（对方过载）与 408（对方响应超时）也在重试之列——与 digest._is_rate_limited（429/529）和
#   agentturn._HTTP_BRIEF 的归类同一把尺；只重试「打开连接」这一步（此刻还没有任何流式输出），故绝不会重复已发出的正文。
# 529 专用**短预算**：它就是「这家现在满负荷」，守着等几分钟不如早点交给回退链换一家
#   （与 _is_at_capacity「重跑同一个没用、该换不该守」同一条道理）；相对改动前「529 一次都不重试」仍是净增，
#   不构成能力弱化。其余码沿用完整 tries（有人 12 / 无人 24）。
_OVERLOAD_TRIES = 3

# 仅在有备用通道的交互请求取得首个事件前缩短限流等待。把标记限定在 next() 内，
# 生成器一让出控制权就复原，后续工具调用、断点续做及同一工作进程的新任务不会继承。
_FIRST_WITH_BACKUP = ContextVar("first_with_backup", default=False)


def start_with_backup(events):
    it = iter(events)
    token = _FIRST_WITH_BACKUP.set(True)
    try:
        first = next(it, None)
    finally:
        _FIRST_WITH_BACKUP.reset(token)
    if first is not None:
        yield first
        yield from it


def readable_error_body(body):
    """部分网关用 JSON Unicode 转义返回中文的余额和配额提示。"""
    if "\\u" in body and body.lstrip().startswith(("{", "[")):
        import json
        try:
            return json.dumps(json.loads(body), ensure_ascii=False)
        except (ValueError, RecursionError):
            pass
    return body


def limit_reason(code, body):
    """返回提示与瞬时性。重试策略不依赖中文提示的具体措辞。"""
    from .digest import _billing_dead_text
    if code == 402 or _billing_dead_text(body):
        return "账户或计费受限", False
    if any(word in body.lower() for word in ("insufficient_quota", "quota_exhausted", "额度用尽", "配额不足")):
        return "可用额度不足", False
    if code == 429:
        return "暂时被限流", True
    return "请求受限", is_transient_http(code)


def _open_with_retry(url, req, timeout=MODEL_STREAM_IDLE_S, tries=None):
    """打开连接，对瞬时错误(网络抖动/429/5xx/连接超时)按退避重试，读等待耗尽不重发（§2.5 退避重试）。

    长任务（写十万字、抓几小时）期间上游偶发的"忙/限流/超时"绝不该让整条任务白干——
    故这里「值守重试不停」：多试几轮、退避封顶 30 秒（约 3~4 分钟内把短时抖动扛过去再继续），
    只有真·持续不可用（试满仍失败）才把错误抛上去、交回退链/收尾处理。
    —— 成功路径零改动（一次就通就立即返回）；4xx（参数/鉴权，自己不会好）仍立即抛、绝不空等；
       可重试类试满 → 原样抛 HTTPError（保留 HTTP 码，供 run_agent 判额度/限流再切备用模型）。
    —— 只重试「打开连接」这一步（在任何流式输出之前），故绝不会重复已发出的正文。
    —— 用户点"停止"会杀子进程 → 当场打断 sleep，重试再久也不拖慢即时停止。
    —— tries 缺省按值守档取：有人 12 轮 / 无人值守 24 轮，交互首连有备用时限流最多 2 轮；显式传参则尊重调用方。"""
    from . import agent as _ag  # 调用期解析宿主面：tests 打桩 agent._UNATTENDED/build_opener 照旧穿透（与 agentdraft 同款缝）
    interactive_backup = tries is None and not _ag._UNATTENDED and _FIRST_WITH_BACKUP.get()
    if tries is None:
        tries = 24 if _ag._UNATTENDED else 12
    delay = 0.6
    last = None
    use_pooled = _httpx_ready()
    for attempt in range(tries):
        try:
            if use_pooled:
                try:
                    return _open_pooled(url, req.data, dict(req.header_items()), timeout=timeout)
                except _PoolUnavailable:
                    use_pooled = False  # 只在发送前回落。网络异常与 HTTP 状态共用下方的尝试次数。
            # urllib 在连接建立/写入失败时封装为 URLError，等待响应头超时则直接抛 TimeoutError。
            opener = _ag.build_opener(url)
            try:
                return opener.open(req, timeout=timeout)
            except TimeoutError as e:
                raise ModelReadIdle(str(e)) from e
        except urllib.error.HTTPError as e:
            last = e
            # 这一发到底试了几次（含本次）——挂在异常上供上层判断「退避阶梯是不是已经烧完了」。
            # 是**事实**不是推断：open_with_param_fallback 据此决定第二发还要不要再等一轮退避。
            e._owl_tries_spent = attempt + 1
            # 账户级死账（余额不足/欠费/无资源包）：等再久也不会自己好——不当限流空守，立即抛给回退链
            # （用户 2026-08-16 真机：GLM 余额不足被当限流守 12 轮≈几分钟「思考中」不回复）。
            _budget = min(tries, _OVERLOAD_TRIES) if e.code == 529 else tries
            if e.code in (429, 402):
                # 保留错误正文给上层分类。更换可选参数不能解除限额，避免再提交一次。
                e._owl_limit_reached = True
                _, transient = limit_reason(e.code, readable_error_body(err_body(e)))
                if not transient:
                    raise
                if interactive_backup:
                    if (e.headers or {}).get("Retry-After"):
                        raise
                    _budget = 2
            if is_transient_http(e.code) and attempt + 1 < _budget:
                # 确定丢弃才关。最后一次和不可重试的错误仍由上层读取正文。
                with suppress(Exception):
                    e.close()
                _retry_notify(attempt, delay, f"HTTP {e.code}"
                              + ("（限流/满负荷）" if e.code == 429 else ("（对方过载）" if e.code == 529 else "")))
                time.sleep(delay)
                delay = min(delay * 2, 30.0)
                continue
            raise  # 4xx(参数/鉴权)不可重试；可重试类试满 → 原样抛(保留 HTTP 码供回退链判额度)
        except (ModelPolicyError, ModelReadIdle):
            raise
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            last = e
            if attempt + 1 < tries:
                _retry_notify(attempt, delay, "网络抖动/超时")
                time.sleep(delay)
                delay = min(delay * 2, 30.0)
                continue
            raise _Recoverable(str(e)) from e
    if last:
        raise _Recoverable(str(last))


def open_with_param_fallback(url, build_req, payload, drop, timeout=None, unrelated=None, on_http_error=None):
    """「非必需增强参数」兜底（T146 归一）。

    先按原样发；万一这套账号/线路不认某个**可选**参数（加速档 service_tier、推理摘要
    reasoning.summary、记账用的 stream_options、提示缓存断点 cache_control…）被顶回来，就调
    drop(payload) 摘掉这些参数**原样重发**——绝不让一个可有可无的参数把本来能用的模型打成不可用
    （智能与标准完全一致，只是不再走加速线路 / 不再实时展示思考摘要 / 这一笔没有 token 数 / 不再省那笔缓存钱）。
    drop(payload) 摘到了东西返回 True（值得重发）；没什么可摘就返回 False → 原样抛。
    核心参数（推理强度 effort、max_tokens…）绝不在此处动。

    ★判据是「默认拒绝」，不是状态码清单（C16 复核实测改）：改动前只认 400/404/422。
      **我们并不知道**各家中转口把「不认识这个字段」包成什么码回来——本仓没有任何真机对账数据说得清，
      而这正是不该按码放行的理由：猜漏一个码，那条线路上正文就**永远不会**重发，本来能用的通道当场变不可用；
      多发一次的代价只是一次重传。两边代价不对等，所以现在只要「我方确实带了可选参数」且
      「这一发以某个 HTTP 状态告终」，就摘掉重发一次（每次调用至多一次），已识别的限流和计费错误除外。
      拿不到状态的失败（连不上/读流超时）不在此列：那不是「对方回绝了我的参数」，
      而且 _open_with_retry 的耐心已经花完了，把整份 payload 再传一遍也没有任何理由会好。

    unrelated(e)：调用方给的**正向排除**钩子——只有当它能拿出证据说明「这次失败与我加的可选参数无关」
      （例如识图拒收的判词）时才跳过重发，省掉一次整份 payload 的重传。判不出＝照常重发（默认重发），
      所以钩子漏判只是多传一次，绝不会把通道打死。

    on_http_error(e)：调用方给的**只读旁观钩子**——真要摘参数重发之前，把那一发的失败原样递给调用方看一眼
      （调用方据此决定「这家到底认不认这个参数」要不要记成永久结论，见 anthropic_chat.send 的定罪判据）。
      它**不参与**要不要重发的判断（钩子抛异常也一律吞掉），所以判据仍与状态码无关。

    第二发的耐心：第一发若已经在退避阶梯上试了不止一次（`_owl_tries_spent` 是 _open_with_retry 留下的事实），
      说明这类错误的等待预算已经花完，第二发只发一次——绝不让用户为同一次失败连等两轮退避。"""
    from . import agent as _ag  # 调用期解析宿主面：tests 打桩 agent._open_with_retry 照旧穿透
    _kw = {} if timeout is None else {"timeout": timeout}  # 缺省不带 timeout：与各调用点改动前逐字节同形
    try:
        return _ag._open_with_retry(url, build_req(payload), **_kw)
    except urllib.error.HTTPError as e:
        if getattr(e, "_owl_limit_reached", False):
            raise
        if unrelated is not None:
            try:
                if unrelated(e):
                    raise  # 有证据说明与可选参数无关 → 不做整份重传（判不出的一律走下面的默认重发）
            except urllib.error.HTTPError:
                raise
            except Exception:  # noqa: BLE001 钩子自己出错绝不改变兜底行为（退回默认重发）
                pass
        if not drop(payload):
            raise
        try:
            if on_http_error is not None:
                on_http_error(e)
        except Exception:  # noqa: BLE001 旁观钩子出错绝不改变兜底行为（它只是被告知，不做决定）
            pass
        finally:
            # 钩子还要读第一发的正文，读完就释放，不占着连接等第二发。
            with suppress(Exception):
                e.close()
        _kw2 = dict(_kw)
        if int(getattr(e, "_owl_tries_spent", 1) or 1) > 1:
            _kw2["tries"] = 1
        return _ag._open_with_retry(url, build_req(payload), **_kw2)


def _reconnect_cap():
    """就地重连上限按值守档取（用户 2026-08-12）：有人 4 次 / 无人值守 8 次——
    每次重连前 _open_with_retry 自己还会退避重试（有人 12 轮 / 无人 24 轮），两层叠加扛持续抖动。"""
    from . import agent as _ag
    return 8 if _ag._UNATTENDED else 4


_RECONNECT_NUDGE = "网络刚断了一下，正在自动重连、接着往下做…"

# 流中途断「从断点接着写」（用户 2026-08-15「任务又失败了，之前不是改进过吗」）：
# 正文已开始吐、读流被掐——就地重连不能跑（会重复正文）、草稿文件续写救不了「直接写在对话框里」的回复，
# 过去这半截只能整轮报废报错。现在：把已吐的半截作为 assistant 消息回灌、追加一句「从停下的地方接着写完」，
# 让模型接着续（不重复已写内容）。有界（每轮 ≤3 次），防上游持续抖动时无限续。
_MIDSTREAM_RESUME_CAP = 3
_MIDSTREAM_CONTINUE_NUDGE = (
    "（上一条回复因网络中断被截断了。请从你刚才停下的地方**接着写完**：不要重新开头、不要重复已写过的内容、"
    "不要道歉或解释断线，直接续写直到完整收尾。）"
)


def _call_with_reconnect(make_call, sink=None, rescue=None):
    """一次模型流式调用的「就地重连」外壳（生成器）：读流中途断线、且**尚未吐出最终正文**时，
    只把**当前这一次没跑完的调用**重连重跑，让长工具任务接着往下做，而不是整条报错中断、逼用户从头再来。

    为什么这样能救回长工具任务（Bug C·用户抖音搜索长任务「中途两次中断」）：
      `_Recoverable` 只从**模型流式调用**里抛出（读流被掐 / 连接开不了）。此刻**本轮已完成的每一轮工具往返
      都还在本 loop 的 messages/input_items 里**——丢的只是「当前这一次还没跑完的调用」。故这里只重连重跑当前这次
      （messages 一字不动、已查到的资料/已操作过的浏览器全保住），模型接着从原处往下做。

    make_call(state): 回调，收一个可变 state 字典、返回一个新的 `_one_*_call(...)` 生成器（内部重开连接）；
        该生成器一旦吐出**最终正文**（非 <think> 思考）就把 state["answered"] 置真。
    返回：该次调用的返回值（openai＝(text, tool_calls)；anthropic＝(text, tool_calls, blocks)）。

    三道闸缺一不重连（绝不重复正文、绝不空烧被限流的模型、绝不无限重连）：
      ① 尚未吐过最终正文（state["answered"] 为假）——只在纯思考/纯工具调用阶段断才重连；已在吐正文再断→抛回上层，
         绝不重发已吐出的答案（交给 run_agent 的长稿断点续写或如实收尾）；
      ② 不是「这个具体模型被官方限流/满负荷」(_is_at_capacity)——重跑同一个没用，抛回上层去换模型（用户血泪坑：
         「明明有额度却老用不了」＝这个模型被限流，该换不该守）；
      ③ 没超重连上限（_reconnect_cap()：有人 4 / 无人值守 8）。
    抛回上层后 run_agent 行为与本改动前逐字节一致——本壳只多救「中途断线的工具任务」这一类，其余路径零变化。

    sink（2026-09-05·T112）：调用方传一个字典进来，本壳就**用它当 state**（每次尝试前清空重置，语义与自造字典
        一字不差），调用返回后调用方即可读到本次调用留下的 answered / partial / truncated 等信号。
        不传＝自造字典＝旧行为逐字节一致（既有调用点里只有各条循环的主调用点会传）。

    rescue（2026-09-15·优化盘点）：调用方给的 HTTP 错误救援钩子（见 agentcompress.ctx_rescuer）——模型报「上下文超窗」时它把消息列
        **就地**压缩并回一句状态话术，本壳原样重发这一次（还没吐正文才救；救几次由钩子自己封顶）；钩子回 None＝照旧上抛。
        不传＝旧行为逐字节一致。"""
    from . import agent as _ag  # 调用期解析宿主面（_is_at_capacity 等在 agent·打桩穿透）
    attempts = 0
    while True:
        state = reset_execution_state(sink)
        try:
            return (yield from make_call(state))
        except _Recoverable as e:
            mark_error(state, e)
            # 半截正文随异常带上去（上层据此「从断点接着写」，不再只能整轮报废）
            if state.get("partial"):
                e.partial = state["partial"]
            if state["answered"] or _ag._is_at_capacity(str(e)) or attempts >= _reconnect_cap():
                raise
            attempts += 1
            yield {"type": "status", "text": _RECONNECT_NUDGE}
        except urllib.error.HTTPError as e:
            mark_error(state, e)
            # 上下文超窗就地救援（rescue 钩子）：还没吐正文、且钩子真把消息列压小了才重发；否则原样上抛（run_agent 照旧分类收尾）
            nudge = rescue(e) if (rescue is not None and not state["answered"]) else None
            if not nudge:
                raise
            close_http_error(e)  # 只在钩子已读完并决定重发时释放，发出状态后调用方可能停止迭代。
            yield {"type": "status", "text": nudge}


# —— 提示缓存断点重试专用的两个辅助件（2026-09-07 从 agent.py 搬来）——
#   它们只服务本模块的 open_with_param_fallback（unrelated 钩子就在这儿消费），
#   放在 agent.py 里既撑破了那份文件的行数封顶，也不是它们的归宿。
#   agent.py 侧保留同名转发，调用点一个字不用改。
def err_body(e) -> str:
    """读一次 HTTP 错误正文并存回 `e._body_text`，供下游（识图拒收判词 / friendly 报文）照常取用。
    响应体只能读一次，所以「谁先读谁负责存回去」——与 digest._exc_is_billing_dead 同款做法。"""
    body = getattr(e, "_body_text", None)
    if isinstance(body, str):
        return body
    try:
        body = e.read().decode("utf-8", "replace")
    except Exception:  # noqa: BLE001 读不到就当空正文（判不出＝按默认路径走，绝不因此改变行为）
        body = ""
    try:
        e._body_text = body
    except Exception:  # noqa: BLE001
        pass
    return body


def is_param_capability_error(e, param_keys) -> bool:
    """首错是否足以证明「这些可选参数本身不被接受」，可供延迟提交能力结论使用。

    401/403 是凭据问题，408/429/5xx 一律是瞬时或服务端问题；即使正文碰巧提到参数名，
    也不能据此给模型永久定罪。其余状态仍必须让错误正文明确点到本次下发的参数名。
    """
    try:
        code = int(getattr(e, "code", 0) or 0)
    except (TypeError, ValueError):
        return False
    if code in (401, 403, 408, 429) or 500 <= code <= 599:
        return False
    body = err_body(e).lower()
    return any(str(key or "").lower() in body for key in param_keys if str(key or "").strip())


def cache_retry_unrelated(e) -> bool:
    """这次失败能不能**拿出证据**说明与提示缓存断点无关？（C16 复核·发现 6）

    只有一种证据够硬：识图拒收判词命中——那是「这条通道不收图」，与我们加的 cache_control 毫无关系，
    而 Anthropic 通道恰恰是唯一把 PDF 原件、不压缩长图整包发上去的那条路，失败路径上再整份重传一遍很贵。
    判不出的一律回 False＝照常摘掉断点重发：漏判只多传一次，少发一次却可能让整条通道当场死，两边代价不对等。
    """
    try:
        from . import agent as _ag   # 惰性取宿主面：与本模块其余函数同一写法，绝不在模块级互相 import
        return _ag._is_vision_reject(err_body(e))
    except Exception:  # noqa: BLE001 判定出错按「判不出」处理（走默认重发）
        return False


# —— 上下文超窗判词（2026-09-15 优化盘点）——
#   各家把「输入超过模型上下文窗口」包成 400/422 的各色原话。认出来有两层意义：
#   ① 这不是限流/额度——老判词里的 "exceeded" 会把 context_length_exceeded 误当「额度用尽」、标成瞬时类，
#      定时任务/外部通道照原样整轮重跑两次，必然一样超，白烧两轮额度；
#   ② 这是**能就地救回来**的错：协议循环把较早的过程明细压缩（原文落盘可回读）后原样重发即可，不必换家、不重跑工具。
_CTX_OVERFLOW_MARKERS = (
    "context_length_exceeded", "context length", "context window", "maximum context", "max context",
    "prompt is too long", "input is too long", "too many tokens", "exceed context", "exceeds the context",
    "exceeded model token limit", "range of input length", "input length exceeds", "input tokens exceed",
    "reduce the length", "上下文长度", "上下文窗口", "上下文超", "超出最大上下文", "超过模型最大", "输入过长", "输入长度超",
    "prompt 超长", "prompt超长",
)
# 每分钟 token / 请求数限速（TPM/RPM）的原话里也常带 token、limit、exceeded——那是限流不是超窗，绝不混判。
_RATE_LIMIT_MARKERS = ("per min", "per minute", "tpm", "rpm", "rate limit", "rate_limit", "requests per")


def is_context_overflow(code, body) -> bool:
    """这次 HTTP 失败是不是「输入超出了模型的上下文窗口」（只认 400/422 + 超窗原话；限速原话一律不算）。"""
    try:
        code = int(code or 0)
    except (TypeError, ValueError):
        code = 0
    if code not in (400, 422):
        return False
    low = str(body or "").lower()
    if any(k in low for k in _RATE_LIMIT_MARKERS):
        return False
    return any(k in low for k in _CTX_OVERFLOW_MARKERS)
