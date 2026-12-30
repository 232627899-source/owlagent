# -*- coding: utf-8 -*-
"""门禁（C16·2026-09-07）：Anthropic 通道提示缓存断点。

这套断言全是**行为断言**——真造 payload、真跑 send()、真看落在线上的那份请求体字节。

红线只有一条：**打不上缓存标记的通道必须照常能用**。
  · 带断点被顶回来（**任何** HTTP 状态）→ 摘掉断点**原样重发**，正文一个字不少；
  · 判据只看我方事实（「我确实摘掉了至少一个 cache_control」），既不匹配对方的错误措辞、也不看状态码；
  · 第二发也炸 → 说明那次失败与断点无关：异常原样抛、且**不**把这家标成「不认缓存」
    （否则一次无关的失败会把本进程后续所有缓存永久关掉、静默降级）。

另钉死三件「照直觉写就会出事」的：
  · 不污染入参（system 块跨迭代复用、messages 逐轮追加，原地写就是逐轮累积 + 事后甩不掉）；
  · 断点数恒 ≤4（超了接口直接 400）；
  · 没人说哪几块稳定时 system 一律不打标。
"""
import contextlib
import io
import json
import unittest
import urllib.error

from owlagent_engine import agent, anthropic_chat as AC


class _FakeResp:
    """假流式响应：外形对齐 urllib 响应（上下文管理 + 按行迭代 bytes）。"""

    def __init__(self, lines=()):
        self._lines = list(lines)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def __iter__(self):
        for blk in self._lines:
            yield blk

    def read(self):
        return b"".join(self._lines)


def _http_error(code=400, body='{"error":{"message":"bad request"}}'):
    """真 urllib.error.HTTPError（open_with_param_fallback 只看 .code）。

    ★ body 里**故意不含** cache_control / ephemeral 字样：证明兜底不依赖对方措辞。
    """
    return urllib.error.HTTPError("https://api.example.invalid/v1/messages", code, "Bad Request", {},
                                  io.BytesIO(body.encode("utf-8")))


def _quiet():
    """把「这家不认缓存断点」那几行 INFO 挡在测试输出之外（全域遍历会打几百行）。

    只挡输出、不挡行为：那行 INFO 本身由 test_marking_always_says_so_out_loud 真捕获 stderr 验，
    绝不因为「看不见」就当它不存在。
    """
    return contextlib.redirect_stderr(io.StringIO())


def _count_cc(obj) -> int:
    """整棵树上 cache_control 的个数（判据与 drop 同源：看树、不看「我记得放哪」）。

    容器覆盖 dict/list/tuple 三种——与 `json.dumps` 会往下递归的那三种对齐，
    量具比被量的东西窄一点点，都会让「没摘干净」看着像摘干净了。
    """
    n = 0
    stack = [obj]
    while stack:
        cur = stack.pop()
        if isinstance(cur, dict):
            if "cache_control" in cur:
                n += 1
            stack.extend(cur.values())
        elif isinstance(cur, (list, tuple)):
            stack.extend(cur)
    return n


def _payload(system=None, messages=None, tools=None):
    p = {"model": "claude-x", "max_tokens": 32000, "stream": True,
         "system": AC.build_system("OwlAgent 的真人设") if system is None else system,
         "messages": [{"role": "user", "content": [{"type": "text", "text": "你好"}]}] if messages is None else messages}
    if tools is not None:
        p["tools"] = tools
    return p


_TOOLS = [{"name": "read_file", "description": "读", "input_schema": {"type": "object", "properties": {}}}]


class TestApplyBreakpoints(unittest.TestCase):
    def setUp(self):
        AC.reset_no_cache()

    def test_does_not_touch_caller_objects(self):
        """不污染入参：system 块与 messages 跨迭代复用同一批对象，原地改会逐轮累积、且事后甩不掉。"""
        system = AC.build_system("人设")
        messages = [{"role": "user", "content": [{"type": "text", "text": "问"}]}]
        p = _payload(system=system, messages=messages, tools=_TOOLS)
        before = json.dumps(p, ensure_ascii=False, sort_keys=True)
        before_sys = json.dumps(system, ensure_ascii=False, sort_keys=True)
        before_msgs = json.dumps(messages, ensure_ascii=False, sort_keys=True)
        out = AC.apply_cache_breakpoints(p)
        self.assertGreater(_count_cc(out), 0)                       # 副本上真落了断点
        self.assertEqual(_count_cc(p), 0)                           # 原 payload 一个都没有
        self.assertEqual(json.dumps(p, ensure_ascii=False, sort_keys=True), before)
        self.assertEqual(json.dumps(system, ensure_ascii=False, sort_keys=True), before_sys)
        self.assertEqual(json.dumps(messages, ensure_ascii=False, sort_keys=True), before_msgs)

    def test_never_exceeds_four_across_iterations(self):
        """连打 3 轮（模拟工具往返：system 复用、messages 逐轮追加）——断点数恒 ≤4，绝不累积。"""
        system = AC.build_system("人设")
        messages = [{"role": "user", "content": [{"type": "text", "text": "第 0 轮"}]}]
        for i in range(3):
            messages.append({"role": "assistant", "content": [{"type": "text", "text": "答 %d" % i}]})
            messages.append({"role": "user", "content": [{"type": "tool_result", "content": "结果 %d" % i}]})
            out = AC.apply_cache_breakpoints(_payload(system=system, messages=messages, tools=_TOOLS))
            self.assertLessEqual(_count_cc(out), 4, "第 %d 轮断点数超了 4 个" % i)
            self.assertEqual(_count_cc(messages), 0, "第 %d 轮污染了复用的 messages" % i)
            self.assertEqual(_count_cc(system), 0, "第 %d 轮污染了复用的 system 块" % i)

    def test_empty_instructions_means_no_system_block(self):
        """instructions 为空时 build_system 不产任何块、也就无处打标（没有任何「隐含首块」）。"""
        system = AC.build_system("")
        self.assertEqual(len(system), 0)
        out = AC.apply_cache_breakpoints(_payload(system=system, tools=_TOOLS))
        self.assertEqual(_count_cc(out.get("system") or []), 0)

    def test_stable_block_marked_when_two_blocks(self):
        """说清「前两块稳定」时，断点落在稳定段末块（第二块），首块零改动。"""
        system = AC.build_system("人设", volatile="时钟")
        system.append({"type": "text", "text": "再一段"})
        out = AC.apply_cache_breakpoints(_payload(system=system, tools=_TOOLS), system_stable_blocks=2)
        self.assertNotIn("cache_control", out["system"][0])
        self.assertIn("cache_control", out["system"][1])
        self.assertEqual(out["system"][0]["text"], "人设")

    def test_no_stability_fact_means_no_system_breakpoint(self):
        """**没人说哪几块稳定时，system 一律不打断点**——宁可少省一笔，也绝不打一个注定 miss 的断点。

        这条是 C16 复核实测逼出来的：系统提示词末尾恒定追加「当前北京时间 HH:MM」这类**每分钟都在变**
        的内容，断点若打在它之后（真跑一次典型装配：整段 45,003 字符、时钟行在 98.2% 处）跨轮必然 miss，
        这条能力等于没做、还要多付一份写入价。所以拿不到「哪段稳定」这个事实时就不打。
        （普通 list 读不到 .stable ＝ 拿不到事实；build_system 分块时会把它带出来。）
        """
        out = AC.apply_cache_breakpoints(_payload(tools=_TOOLS))   # 普通 list，没有 .stable
        for blk in out["system"]:
            self.assertNotIn("cache_control", blk, ("拿不到稳定块数就不许在 system 上打断点", out["system"]))
        self.assertIn("cache_control", out["tools"][-1], "工具规格那一处照旧打（它本来就是最靠前的稳定前缀）")

    def test_one_stable_block_gets_the_breakpoint(self):
        """稳定块为 1 块（系统提示整段稳定）时，断点落在它末尾。"""
        out = AC.apply_cache_breakpoints(_payload(tools=_TOOLS), system_stable_blocks=1)
        self.assertEqual(len(out["system"]), 1)
        self.assertIn("cache_control", out["system"][0])

    def test_odd_shapes_never_raise(self):
        """异形入参一律不抛，只是少落断点（少一个断点＝命中率略降；抛一次＝一轮对话当场炸）。"""
        cases = [
            _payload(tools=[]),                                              # 快通道：tools 为空列表
            {"model": "m", "messages": []},                                  # 没有 system 键、messages 空
            _payload(messages=[{"role": "user", "content": "纯字符串"}]),      # content 是 str
            _payload(messages=[{"role": "user", "content": []}]),            # content 是空 list
            _payload(messages=[{"role": "user", "content": ["不是 dict"]}]),  # 块不是 dict
            _payload(messages=["整条消息都不是 dict"]),
            _payload(system="系统提示是个字符串"),
            _payload(system=[]),
            {"model": "m"},                                                  # 什么都没有
        ]
        for i, p in enumerate(cases):
            out = AC.apply_cache_breakpoints(p)
            self.assertIsInstance(out, dict, "第 %d 例返回的不是 dict" % i)
            self.assertLessEqual(_count_cc(out), 4)
        self.assertEqual(AC.apply_cache_breakpoints(None), None)  # 非 dict 原样返回
        self.assertEqual(AC.apply_cache_breakpoints("x"), "x")

    def test_drop_walks_whole_tree(self):
        """摘除按「树上还有没有」判，不按「我记得放在哪」——落点将来怎么挪，这里都不用跟着改。

        覆盖前提写清：遍历 dict/list/tuple 三种容器，正好是 json.dumps 会往下递归的那三种，
        所以「能被序列化发出去的 cache_control」都在范围内。tuple 那一支是真会漏的一条
        （改动前只认 dict/list）：json.dumps 把 tuple 当数组发出去，摘的时候却看不见它。
        """
        out = AC.apply_cache_breakpoints(_payload(tools=_TOOLS))
        # 另在两个 apply 根本不会去碰的深处各塞一个，模拟「将来别处误加了一个」
        out["metadata"] = {"nested": [{"cache_control": {"type": "ephemeral"}}]}
        out["extra"] = ({"cache_control": {"type": "ephemeral"}},)  # tuple 容器：json 发得出去，就必须摘得掉
        self.assertIn(b"cache_control", json.dumps(out).encode("utf-8"), "先证明这两个真会被序列化发出去")
        self.assertTrue(AC.drop_cache_breakpoints(out))
        self.assertEqual(_count_cc(out), 0)
        self.assertNotIn(b"cache_control", json.dumps(out).encode("utf-8"), "落到线上的字节里也不许再有")
        self.assertFalse(AC.drop_cache_breakpoints(out))  # 已经干净：没什么可摘，回 False


class TestSendFallback(unittest.TestCase):
    """参数兜底的行为面：正文一个字不少地重发、通道绝不掉线（判据与状态码无关，见下面那条抽样用例）。"""

    def setUp(self):
        AC.reset_no_cache()
        self._orig = agent._open_with_retry

    def tearDown(self):
        agent._open_with_retry = self._orig
        AC.reset_no_cache()

    def test_first_call_carries_breakpoints(self):
        sink = []
        agent._open_with_retry = lambda url, req, **kw: (sink.append(req), _FakeResp())[1]
        AC.send("https://api.example.invalid/v1/messages", "tok", _payload(tools=_TOOLS))
        self.assertEqual(len(sink), 1)
        body = json.loads(sink[0].data.decode("utf-8"))
        self.assertGreater(_count_cc(body), 0)
        self.assertLessEqual(_count_cc(body), 4)
        self.assertEqual(sink[0].headers.get("X-api-key"), "tok")  # 请求头照旧由 headers() 出

    def test_4xx_drops_breakpoints_and_resends_verbatim(self):
        """第一发 400（报文里**没有** cache_control 字样）→ 第二发不带断点、正文逐字节一致。"""
        sink = []

        def fake_open(url, req, **kw):
            sink.append(req.data)
            if len(sink) == 1:
                raise _http_error(400)
            return _FakeResp()

        agent._open_with_retry = fake_open
        url = "https://api.example.invalid/v1/messages"
        p = _payload(tools=_TOOLS)
        original = json.dumps(p, ensure_ascii=False, sort_keys=True)
        AC.send(url, "tok", p)
        self.assertEqual(len(sink), 2)
        first = json.loads(sink[0].decode("utf-8"))
        second = json.loads(sink[1].decode("utf-8"))
        self.assertGreater(_count_cc(first), 0)
        self.assertEqual(_count_cc(second), 0)            # 摘干净了
        self.assertNotIn(b"cache_control", sink[1])       # 字节层面也不含
        self.assertNotIn(b"ephemeral", sink[1])
        # 正文一个字不少：第二发 == 原始 payload（只少了断点这个可选字段）
        self.assertEqual(json.dumps(second, ensure_ascii=False, sort_keys=True), original)
        self.assertFalse(AC.wants_cache(url))             # 这家记下了，后续不再白撞
        self.assertEqual(json.dumps(p, ensure_ascii=False, sort_keys=True), original)  # 入参仍未被改

    def test_4xx_fallback_ignores_error_wording(self):
        """兜底只看我方事实：404 / 422、报文中文、空 body——一律照样摘掉重发。"""
        for code, body in ((400, "参数不合法"), (404, ""), (422, '{"error":"extra inputs not permitted"}')):
            AC.reset_no_cache()
            sink = []

            def fake_open(url, req, _s=sink, **kw):
                _s.append(req.data)
                if len(_s) == 1:
                    raise _http_error(code, body)
                return _FakeResp()

            agent._open_with_retry = fake_open
            AC.send("https://api.example.invalid/v1/messages", "tok", _payload(tools=_TOOLS))
            self.assertEqual(len(sink), 2, "code=%s 没有重发" % code)
            self.assertNotIn(b"cache_control", sink[1])

    def test_second_failure_raises_and_does_not_mark(self):
        """第二发也炸：那次失败显然与断点无关——异常原样抛，且**不**把这家标成不认缓存。"""
        calls = []

        def fake_open(url, req, **kw):
            calls.append(req.data)
            raise _http_error(400)

        agent._open_with_retry = fake_open
        url = "https://api.example.invalid/v1/messages"
        with self.assertRaises(urllib.error.HTTPError) as caught:
            AC.send(url, "tok", _payload(tools=_TOOLS))
        self.addCleanup(caught.exception.close)
        self.assertEqual(len(calls), 2)
        self.assertTrue(AC.wants_cache(url), "一次与断点无关的 400 不该把本进程的缓存永久关掉")

    def test_every_http_status_drops_breakpoints_and_resends_once(self):
        """**整个状态码域**逐个真跑：每一个码都必须摘掉断点重发一次（C16 第二轮复核·抽样改属性）。

        ★为什么把抽样改成遍历（这条闸上一轮被实测打穿）：原先只喂 (500,502,503,413,429,400) 六个码。
          我把判据**改回状态码白名单、内容正好等于这六个码**，引擎全套照样 21/21 全绿——
          也就是说「枚举漏一个码 → 那条线路正文永不重发 → 通道当场死」这个要根治的毛病，
          可以被完整地重新引入而没有任何一条闸会红。抽样闸按定义证不了「判据与码无关」这件事。
        ★所以这里把**输入集换成全域**：100..599 每一个整数，外加网关真会吐的几个非标准值。
          任何小于全域的白名单都会在这条闸上当场红——判据是「域里每一个值都成立」，
          不是「我想得到的那几个值成立」。
        （每次调用至多重发一次；每个码换一个域名，因为「这家不认断点」的记忆按域名存，
          同域名第二轮压根不会再带断点、也就没得摘，那样这条就成了空跑。）
        """
        codes = list(range(100, 600)) + [0, 99, 600, 700, 999]
        for code in codes:
            AC.reset_no_cache()
            calls = []

            def fake_open(url, req, _c=calls, _code=code, **kw):
                _c.append(req.data)
                if len(_c) == 1:
                    raise _http_error(_code, "server error")
                return _FakeResp()

            agent._open_with_retry = fake_open
            with _quiet():
                AC.send("https://h%d.example.invalid/v1/messages" % code, "tok", _payload(tools=_TOOLS))
            self.assertEqual(len(calls), 2, ("HTTP %d 也该摘掉断点重发一次" % code, calls))
            self.assertNotIn(b"cache_control", calls[1], ("第二发必须不带断点（HTTP %d）" % code))
        self.assertGreaterEqual(len(codes), 500, "输入集是全域，被改小了这句先红")

    def test_transient_status_does_not_permanently_kill_cache_on_first_hit(self):
        """瞬时类状态（限流/过载）**第一次**不定罪：断点照带，缓存不被一次抖动永久关掉。

        C16 第二轮复核实测出的副作用：判据改成「任何 HTTP 状态都重发」之后，一次与断点毫无关系的
        429/500/502/503 只要那次额外重发碰巧成功（瞬时错误的典型收场），本进程后续对这家的提示缓存
        就被永久关掉、且不打一个字。改动前这些码压根到不了这条路。
        现在按状态码所属的**类**分两档定罪，判据在 anthropic_chat.note_cache_fallback 一处。
        """
        for code in (429, 500, 502, 503, 504, 529, 408):
            AC.reset_no_cache()
            url = "https://t%d.example.invalid/v1/messages" % code
            calls = []

            def fake_open(u, req, _c=calls, _code=code, **kw):
                _c.append(req.data)
                if len(_c) == 1:
                    raise _http_error(_code, "overloaded")
                return _FakeResp()

            agent._open_with_retry = fake_open
            with _quiet():
                AC.send(url, "tok", _payload(tools=_TOOLS))
            self.assertEqual(len(calls), 2, "瞬时码同样要摘掉断点重发（能力面一分不改）")
            self.assertTrue(AC.wants_cache(url),
                            "HTTP %d 只撞过一次，缓存不该被永久关掉（那是把一次抖动当成了结论）" % code)
            # 下一轮照常带断点（真跑一次看落在线上的字节，而不是只看 wants_cache 这个布尔）
            calls2 = []
            agent._open_with_retry = lambda u, req, _c=calls2, **kw: (_c.append(req.data), _FakeResp())[1]
            AC.send(url, "tok", _payload(tools=_TOOLS))
            self.assertIn(b"cache_control", calls2[0], "HTTP %d 之后下一轮仍要带断点" % code)

    def test_transient_status_twice_on_same_host_finally_marks(self):
        """同一家**再撞一次**瞬时码才定罪：真不认这个字段的线路至多多白撞一次往返。"""
        AC.reset_no_cache()
        url = "https://twice.example.invalid/v1/messages"
        for round_no in (1, 2):
            calls = []

            def fake_open(u, req, _c=calls, **kw):
                _c.append(req.data)
                if len(_c) == 1:
                    raise _http_error(429, "rate limited")
                return _FakeResp()

            agent._open_with_retry = fake_open
            with _quiet():
                AC.send(url, "tok", _payload(tools=_TOOLS))
            self.assertEqual(len(calls), 2, "第 %d 轮该重发一次" % round_no)
        self.assertFalse(AC.wants_cache(url), "同一家第二次撞上就定罪——绝不每一轮都白撞下去")
        calls3 = []
        agent._open_with_retry = lambda u, req, **kw: (calls3.append(req.data), _FakeResp())[1]
        AC.send(url, "tok", _payload(tools=_TOOLS))
        self.assertEqual(len(calls3), 1, "定罪之后只发一次")
        self.assertNotIn(b"cache_control", calls3[0], "定罪之后压根不带断点")

    def test_non_transient_status_marks_on_first_hit_as_before(self):
        """非瞬时类（400/404/422/413…「不认识这个字段」的典型形状）照旧一次就定罪——与改动前逐字节一致。"""
        for code in (400, 404, 422, 413, 402, 501):
            AC.reset_no_cache()
            url = "https://n%d.example.invalid/v1/messages" % code
            calls = []

            def fake_open(u, req, _c=calls, _code=code, **kw):
                _c.append(req.data)
                if len(_c) == 1:
                    raise _http_error(_code)
                return _FakeResp()

            agent._open_with_retry = fake_open
            with _quiet():
                AC.send(url, "tok", _payload(tools=_TOOLS))
            self.assertFalse(AC.wants_cache(url), "HTTP %d 这种形状一次就该记住，别再白撞" % code)

    def test_marked_host_sends_no_breakpoint_at_all(self):
        """已知这家不认之后：请求体压根不带断点，且只发一次（不再白撞一次往返）。"""
        url = "https://api.example.invalid/v1/messages"
        AC.mark_no_cache(url)
        calls = []
        agent._open_with_retry = lambda u, req, **kw: (calls.append(req.data), _FakeResp())[1]
        p = _payload(tools=_TOOLS)
        AC.send(url, "tok", p)
        self.assertEqual(len(calls), 1)
        self.assertNotIn(b"cache_control", calls[0])
        self.assertEqual(json.dumps(json.loads(calls[0].decode("utf-8")), ensure_ascii=False, sort_keys=True),
                         json.dumps(p, ensure_ascii=False, sort_keys=True))

    def test_marking_always_says_so_out_loud(self):
        """定罪与「先记疑点」都**必须**打一行 INFO——静默降级、无人知情正是这次复核点名的毛病。

        真捕获 stderr 看有没有那一行（不是读源码找 print，也不是相信注释）。
        """
        AC.reset_no_cache()
        url = "https://loud.example.invalid/v1/messages"

        def once(code):
            calls = []

            def fake_open(u, req, _c=calls, _code=code, **kw):
                _c.append(req.data)
                if len(_c) == 1:
                    raise _http_error(_code)
                return _FakeResp()

            agent._open_with_retry = fake_open
            buf = io.StringIO()
            with contextlib.redirect_stderr(buf):
                AC.send(url, "tok", _payload(tools=_TOOLS))
            return buf.getvalue()

        first = once(429)
        self.assertIn("HTTP 429", first, ("瞬时码第一次也要出声（只记疑点这件事同样得让人看见）", first))
        self.assertIn(url.split("/v1")[0], first, "要说清是哪一家")
        self.assertTrue(AC.wants_cache(url))
        second = once(429)
        self.assertIn("不认提示缓存断点", second, ("真定罪那一下必须出声", second))
        self.assertFalse(AC.wants_cache(url))

    def test_memo_is_per_host(self):
        """协商缓存按「家」记：一家被顶回来，不连累另一家。"""
        a = "https://a.example.invalid/v1/messages"
        b = "https://b.example.invalid/v1/messages"
        AC.mark_no_cache(a)
        self.assertFalse(AC.wants_cache(a))
        self.assertTrue(AC.wants_cache(b))


class TestAnthropicCallStillWorks(unittest.TestCase):
    """接线回归：_one_anthropic_call 走 send 之后，正文与事件流一字不变。"""

    def setUp(self):
        AC.reset_no_cache()
        self._orig = agent._open_with_retry

    def tearDown(self):
        agent._open_with_retry = self._orig
        AC.reset_no_cache()

    def test_call_yields_text_and_body_carries_breakpoint(self):
        sink = {}

        def fake_open(url, req, **kw):
            sink["body"] = req.data
            return _FakeResp([
                b'event: content_block_start\n',
                b'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n',
                b'\n',
                b'event: content_block_delta\n',
                b'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"\xe5\xa5\xbd"}}\n',
                b'\n',
                b'event: message_stop\n',
                b'data: {"type":"message_stop"}\n',
                b'\n',
            ])

        agent._open_with_retry = fake_open
        system = AC.build_system("人设")
        messages = [{"role": "user", "content": [{"type": "text", "text": "在吗"}]}]
        gen = agent._one_anthropic_call("https://api.example.invalid/v1/messages", "tok", "claude-x",
                                        system, messages, allow_tools=False)
        texts = []
        while True:
            try:
                ev = next(gen)
            except StopIteration:
                break
            if ev.get("type") == "text":
                texts.append(ev["text"])
        self.assertEqual("".join(texts), "好")
        self.assertIn(b"cache_control", sink["body"])            # 断点真的上了线
        self.assertEqual(_count_cc(system), 0)                   # 循环外算一次的 system 块没被污染
        self.assertEqual(_count_cc(messages), 0)                 # 跨迭代复用的 messages 没被污染


if __name__ == "__main__":
    unittest.main()


class TestUnrelatedFailureSkipsResend(unittest.TestCase):
    """与断点无关的失败：拿得出证据就跳过整份重传（复核·发现 6）。

    Anthropic 通道是**唯一**把 PDF 原件、不压缩长图整包发上去的那条路。识图拒收那类失败明摆着与
    cache_control 无关，照常重发只会把几 MB 的 payload 再传一遍、首错延迟也翻倍。
    但判据必须是**正向证据**（拿得出拒收判词才跳过），判不出一律照常重发——
    漏判只多传一次，少发一次却可能让整条通道当场死，两边代价不对等。
    """

    def setUp(self):
        AC.reset_no_cache()
        self._orig = agent._open_with_retry

    def tearDown(self):
        agent._open_with_retry = self._orig
        AC.reset_no_cache()

    def _run(self, body, unrelated):
        calls = []

        def fake_open(url, req, **kw):
            calls.append(req.data)
            if len(calls) == 1:
                raise _http_error(400, body)
            return _FakeResp()

        agent._open_with_retry = fake_open
        url = "https://vr.example.invalid/v1/messages"
        try:
            AC.send(url, "tok", _payload(tools=_TOOLS), unrelated=unrelated)
        except urllib.error.HTTPError as error:
            error.close()
        return calls, url

    def test_vision_reject_wording_skips_the_whole_resend(self):
        """识图拒收判词命中 → 只发一次，几 MB 的正文绝不白传第二遍。"""
        body = '{"error":{"message":"unknown variant `image_url`, expected `text`"}}'
        calls, url = self._run(body, agent._cache_retry_unrelated)
        self.assertEqual(len(calls), 1, ("识图拒收那类失败不该再整份重传", calls))
        self.assertTrue(AC.wants_cache(url), "这次失败与断点无关，绝不把这家标成「不认缓存」")

    def test_other_400_still_resends_verbatim(self):
        """同一个钩子、换一条判不出的 400 → 照常摘掉断点重发（默认重发，绝不因为装了钩子就少发）。"""
        calls, _ = self._run('{"error":{"message":"context length exceeded"}}', agent._cache_retry_unrelated)
        self.assertEqual(len(calls), 2, ("判不出就得照常重发", calls))
        self.assertNotIn(b"cache_control", calls[1])

    def test_hook_that_blows_up_does_not_change_behavior(self):
        """钩子自己炸了也不许改变兜底行为——它只是个「能不能省一次重传」的优化。"""
        def boom(_e):
            raise RuntimeError("钩子炸了")

        calls, _ = self._run('{"error":{"message":"whatever"}}', boom)
        self.assertEqual(len(calls), 2, "钩子异常时退回默认重发")

    def test_body_is_read_once_and_kept_for_downstream(self):
        """判词要读错误正文，而响应体只能读一次——读完必须存回 e._body_text，下游（友好报错）照样取得到。"""
        e = _http_error(400, "does not support image input")
        self.addCleanup(e.close)
        self.assertTrue(agent._cache_retry_unrelated(e), "判词命中")
        self.assertIn("does not support image", getattr(e, "_body_text", ""), "正文要存回去，否则下游只能拿到空报文")
        self.assertTrue(agent._cache_retry_unrelated(e), "再判一次仍成立（不是靠第一次把流读空）")

    def test_wired_into_the_real_call_path(self):
        """接线闸（行为级）：真走 `_one_anthropic_call`，识图拒收那条 400 必须**只发一次**。

        上面几条是直接给 send() 递钩子，证不了「生产那条路真把钩子递进去了」——
        这条从循环里的真实调用点进，钩子没接上就会发两次、当场红。
        """
        calls = []

        def fake_open(url, req, **kw):
            calls.append(req.data)
            raise _http_error(400, '{"error":{"message":"unknown variant `image_url`, expected `text`"}}')

        agent._open_with_retry = fake_open
        gen = agent._one_anthropic_call("https://vr2.example.invalid/v1/messages", "tok", "claude-x",
                                        AC.build_system("人设", volatile="时钟"),
                                        [{"role": "user", "content": [{"type": "text", "text": "看图"}]}],
                                        allow_tools=False)
        with self.assertRaises(urllib.error.HTTPError) as caught:
            for _ in gen:
                pass
        self.addCleanup(caught.exception.close)
        self.assertEqual(len(calls), 1, ("识图拒收的 400 不该把整份 payload（含 PDF 原件/长图）再传一遍", calls))
