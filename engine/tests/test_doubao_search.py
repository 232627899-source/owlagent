# -*- coding: utf-8 -*-
"""门禁：火山方舟·豆包搜索（联网搜索 · 直连 REST web_search）接进对话——tool_doubao_search 工具全链。

为什么非钉不可：豆包搜索由「模型 → 搜索 → 搜索引擎」开关 + 后端注入的火山方舟套餐专属密钥（planKey）共同把关，
模型在对话里按需调用。端点/鉴权/请求体/结果字段均取自火山方舟官方开源实现（mcp_server_askecho_search_infinity），非臆造。
这条链任一环回归都会让「开了开关却不搜 / 没配密钥却假装能用 / 关了还偷偷连 / 把英文 JSON 摆给用户 / 搜到了却不进依据来源」
这类问题悄悄溜回来。这张门禁用一个**本地假 web_search server**把整条链钉死，全程离线、确定、零真实网络：

  ① 授权门：默认不暴露；只有「开了 doubaoSearch 开关 且 拿到 planKey」两者都满足才把 doubao_search 放给模型；
  ② 请求正确：POST /search_api/web_search，带 Authorization: Bearer <planKey> 与 X-Traffic-Tag，body 含 Query/SearchType/Count/NeedSummary；
  ③ 端到端：齐备时 run_tool 真去假 server 搜索、把「标题+链接+摘要」回灌给模型；
  ④ 用户 2026-07-08：气泡显示是干净中文（side.display），绝不摆英文/JSON；搜到的网页登记为「联网」依据来源；
  ⑤ 纵深防御：关了还硬按名字调（提示注入 / 本地模型抽风）→ 执行关口一律拒；
  ⑥ 缺 query → 友好中文提示，不抛裸异常，且★铁律：失败/空结果绝不谎报来源；
  ⑦ 用户 2026-07-08「自动兜底」：豆包搜索没成功（密钥无效/额度不足/网络波动/没查到结果）→
     自动改走一次普通联网搜索（web_search），并如实带上豆包为何没成功；成功时绝不重复搜（不 double 花费/延时）；
     未启用（预期关闭）不算失败、绝不兜底；连普通搜索也没成 → 如实说两个都没成，绝不崩、绝不谎报来源。

setUp 快照模块级 _HARNESS_CTX 与来源累加器，tearDown 原样还原，绝不污染其它用例。
"""
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

from owlagent_engine import tools

# 假 web_search 返回体（与官方 SearchResult 同形：Title/Url/Snippet/Summary/SiteName…；顶层 results 数组）
DOUBAO_PAYLOAD = {
    "results": [
        {
            "Id": "1", "SortId": 1, "Title": "小米集团发布 2024 年财报",
            "Url": "https://example.com/mi-2024", "Snippet": "小米集团公布 2024 年营业收入…",
            "Summary": "小米 2024 全年营收创新高。", "SiteName": "示例财经",
        },
        {
            "Id": "2", "SortId": 2, "Title": "雷军谈小米汽车",
            "Url": "https://example.com/su7", "Snippet": "小米 SU7 交付进展…",
            "Summary": "SU7 交付创纪录。", "SiteName": "示例科技",
        },
    ]
}

# 用户 2026-07-08 真机·用真密钥抓到的豆包 Global 版**实际**返回骨架：结果嵌在 Result.WebResults 里
#   （顶层 ResponseMetadata + Result；Result 下有 ResultCount / WebResults[] / SearchContext…）。
#   旧解析器只认 results/items/data 这些键，不认 WebResults → 明明 200 有结果却误报「未识别到结果」。这就是真因。
DOUBAO_GLOBAL_PAYLOAD = {
    "ResponseMetadata": {"RequestId": "REQ-1", "Action": "", "Version": "", "Service": "", "Region": ""},
    "Result": {
        "ResultCount": 2,
        "WebResults": [
            {
                "Id": "7660100661183103523", "SortId": 1, "Title": "小米集团发布 2024 年财报",
                "SiteName": "今日头条", "Url": "http://m.toutiao.com/group/7660100661183103523/",
                "Snippet": "小米集团公布 2024 年营业收入…", "Summary": "小米 2024 全年营收创新高。",
                "Content": "小米 2024 全年营收创新高。", "PublishTime": "2026-07-08T18:23:02+08:00",
            },
            {
                "Id": "2", "SortId": 2, "Title": "雷军谈小米汽车",
                "SiteName": "示例科技", "Url": "https://example.com/su7",
                "Snippet": "小米 SU7 交付进展…", "Summary": "SU7 交付创纪录。",
            },
        ],
        "SearchContext": {"OriginQuery": "小米 2024 财报", "SearchType": "web"},
        "TimeCost": 220, "LogId": "LOG-1", "Choices": None, "Usage": None,
        "ImageResults": None, "CardResults": None,
    },
}


class _FakeWebSearchHandler(BaseHTTPRequestHandler):
    """最小可用的假豆包搜索 server：只认 POST /search_api/web_search。
    server.mode 切换 ok / empty（空结果）/ http_error（429）。收到的鉴权头与请求体记在 server 上供断言。"""

    def log_message(self, *a):  # 静默
        pass

    def do_POST(self):
        srv = self.server
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        srv.last_headers = {k: v for k, v in self.headers.items()}
        try:
            srv.last_body = json.loads(raw.decode("utf-8"))
        except Exception:  # noqa: BLE001
            srv.last_body = None
        if srv.mode == "http_error":
            body = json.dumps({"error": {"message": "quota exceeded"}}).encode("utf-8")
            self.send_response(429)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if srv.mode == "custom":
            # HTTP 200，但回一段测试指定的原始体（模拟豆包「计费成功却没给结果」的各种真实响应：错误信封/受限说明/结构异常/非 JSON）
            body = srv.custom_body if isinstance(srv.custom_body, bytes) else (srv.custom_body or "").encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        payload = {"results": []} if srv.mode == "empty" else DOUBAO_PAYLOAD
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class _ServerMixin:
    def _start_server(self, mode="ok", body=None):
        httpd = HTTPServer(("127.0.0.1", 0), _FakeWebSearchHandler)
        httpd.mode = mode
        httpd.custom_body = body  # mode=="custom" 时按原样回这段体（HTTP 200）
        httpd.last_headers = None
        httpd.last_body = None
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()

        def _stop():
            httpd.shutdown()
            httpd.server_close()  # 关掉监听 socket，避免 ResourceWarning

        self.addCleanup(_stop)
        host, port = httpd.server_address
        return httpd, f"http://{host}:{port}/search_api/web_search"


def _spec_names(specs):
    out = set()
    for s in specs:
        if not isinstance(s, dict):
            continue
        fn = s.get("function")
        if isinstance(fn, dict) and fn.get("name"):
            out.add(fn["name"])
        elif s.get("name"):
            out.add(s["name"])
    return out


def _exposed():
    """当前暴露给模型的工具名（openai ∪ responses）。"""
    return _spec_names(tools.tool_specs_openai()) | _spec_names(tools.tool_specs_responses())


class TestDoubaoSearchTool(_ServerMixin, unittest.TestCase):
    def setUp(self):
        self._snap = dict(tools._HARNESS_CTX)
        tools.pop_pending_sources()  # 清空模块级来源累加器，别让上一用例漏进本用例
        # 受管根锚到临时目录：豆包搜索现会查抓取台账、给已抓过的结果标 ✓（读态·与 web_search 同款去重感知，
        #   改一处先摸全链）——隔离掉真实工作区台账保确定性，也绝不在用户真机工作区留下建夹/读台账的副作用。
        self._tmp = Path(tempfile.mkdtemp(prefix="owlagent-doubao-"))
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = str(self._tmp)

    def tearDown(self):
        import shutil
        tools.set_harness(self._snap)
        tools.pop_pending_sources()
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        shutil.rmtree(self._tmp, ignore_errors=True)

    # ① 授权门：默认不暴露；doubaoSearch 与 planKey **两者都齐**才把 doubao_search 放给模型
    def test_gate_requires_both_flag_and_key(self):
        tools.set_harness({})
        self.assertNotIn("doubao_search", _exposed(), "默认（未开关、无密钥）绝不暴露豆包搜索工具")
        tools.set_harness({"doubaoSearch": True})
        self.assertNotIn("doubao_search", _exposed(), "只开开关、没配套餐密钥时绝不暴露（不假装能用）")
        tools.set_harness({"planKey": "PLAN-TEST"})
        self.assertNotIn("doubao_search", _exposed(), "有密钥但没开开关时也不暴露")
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-TEST"})
        self.assertIn("doubao_search", _exposed(), "开关+密钥齐备时才把豆包搜索工具暴露给模型")

    # ②③④ 端到端 + 请求正确（鉴权头/traffic tag/请求体）+ 中文显示 + 联网依据来源
    def test_run_tool_end_to_end(self):
        httpd, url = self._start_server()
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-XYZ", "doubaoSearchUrl": url})
        out, side = tools.run_tool("doubao_search", {"query": "小米 2024 财报"})
        # 回灌给模型的文本含标题/链接/摘要（模型据此作答/引用）
        self.assertIn("小米集团发布 2024 年财报", out, "端到端应把搜索结果回灌给模型")
        self.assertIn("https://example.com/mi-2024", out, "回灌文本里要有真实链接")
        # 请求正确：官方鉴权头 + traffic tag + 请求体字段
        self.assertEqual(httpd.last_headers.get("Authorization"), "Bearer PLAN-XYZ", "须带 Bearer 套餐密钥")
        self.assertEqual(httpd.last_headers.get("X-Traffic-Tag"), "ark_mcp_server_web_search", "须带官方 traffic tag")
        self.assertEqual(httpd.last_body.get("Query"), "小米 2024 财报")
        self.assertEqual(httpd.last_body.get("SearchType"), "web")
        self.assertTrue(httpd.last_body.get("NeedSummary"), "web 搜索须请求摘要")
        # 用户 2026-07-08：气泡显示（side.display）是干净中文，绝不摆英文/JSON/网址
        disp = side.get("display") or ""
        self.assertIn("联网搜到", disp, "气泡显示应是中文")
        self.assertNotIn("{", disp, "气泡显示里绝不出现 JSON 花括号")
        self.assertNotIn("http", disp, "气泡显示里绝不摆网址")
        self.assertIsNone(side.get("file"), "检索类工具不产出下载附件")
        # 用户 2026-07-08：搜到的网页登记为「联网」依据来源
        srcs = tools.pop_pending_sources()
        self.assertTrue(
            any(s.get("source") == "web" and s.get("ref") == "https://example.com/mi-2024" for s in srcs),
            "真搜到的网页 URL 应登记为『联网』依据来源",
        )

    # 用户 2026-07-15 · 改一处先摸全链：豆包搜索与普通联网搜索是一对孪生入口，去重感知（给已抓过的链接标 ✓、
    #   引导别重复抓）必须两条通道口径一致——否则模型改走豆包这条又会在同一批结果上原地打转。这里钉死豆包也标 ✓、
    #   把抓过那条的摘要换成 read_file 指引、并在还有没抓过时末尾引导「优先抓没标 ✓ 的」。
    def test_already_scraped_links_get_check_and_offramp(self):
        from owlagent_engine import fetchledger
        # 先在（隔离的临时受管根）抓取台账里"抓过"第一条结果（mi-2024）；第二条（su7）没抓过
        fetchledger.record("https://example.com/mi-2024", "小米 2024 财报正文，先前已抓过并落盘一份。")
        httpd, url = self._start_server()
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-XYZ", "doubaoSearchUrl": url})
        out, _side = tools.run_tool("doubao_search", {"query": "小米 2024 财报"})
        self.assertIn("✓已抓过", out, "抓过的链接要就地标 ✓，别让模型重复抓")
        self.assertIn("read_file", out, "标了 ✓ 的要指到 read_file 读已抓正文，而不是再抓一遍")
        self.assertNotIn("小米 2024 全年营收创新高", out, "抓过那条不再重复摆网页摘要（换成读文件指引）")
        self.assertIn("SU7 交付创纪录", out, "没抓过的第二条照常显示摘要（不误伤）")
        self.assertIn("优先抓没标", out, "一批里还有没抓过的，末尾要引导优先抓没标 ✓ 的、别原地打转")

    # ⑤ 纵深防御：关了还硬按名字调 → 执行关口一律拒
    def test_hard_call_when_disabled_is_refused(self):
        tools.set_harness({})
        out, _side = tools.run_tool("doubao_search", {"query": "随便问点什么"})
        self.assertIn("未开启或未授权", out, "关闭状态下硬调必须被执行关口拒绝")

    # ⑥ 缺 query → 友好中文（在请求 server 之前就拦下）
    def test_missing_query_friendly_error(self):
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-TEST"})
        out, _side = tools.run_tool("doubao_search", {})
        self.assertIn("缺少 query", out, "没给检索词应友好提示，而不是抛裸异常")

    def _fake_web(self, result):
        """把 tools.tool_web_search 换成离线假实现：记录每次调用、返回给定字符串（或抛出给定异常）。
        addCleanup 原样还原，绝不真连 DuckDuckGo，保证兜底链路全程离线、确定。"""
        calls = []
        orig = tools.tool_web_search

        def fake(args):
            calls.append(dict(args) if isinstance(args, dict) else {"raw": args})
            if isinstance(result, BaseException):
                raise result
            return result

        tools.tool_web_search = fake
        self.addCleanup(lambda: setattr(tools, "tool_web_search", orig))
        return calls

    # ⑦ HTTP 错误（如 429 额度/限流）→ 自动兜底走普通联网搜索，并如实告知豆包为何没成功
    def test_http_error_falls_back_to_web(self):
        _httpd, url = self._start_server(mode="http_error")
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-TEST", "doubaoSearchUrl": url})
        calls = self._fake_web("搜索「x」的结果（共 1 条）：\n1. 普通搜索命中\n   链接：https://ok.example/x")
        out, side = tools.run_tool("doubao_search", {"query": "x"})
        self.assertEqual(len(calls), 1, "豆包 HTTP 失败后应自动兜底调用一次普通联网搜索")
        self.assertEqual(calls[0].get("query"), "x", "兜底须把原查询词透传给普通搜索")
        self.assertIn("429", out, "要如实带上豆包失败的原因（状态码）")
        self.assertIn("普通联网搜索", out, "要明确告诉用户已改用普通联网搜索")
        self.assertIn("普通搜索命中", out, "兜底的普通搜索结果要接给模型")
        disp = side.get("display") or ""
        self.assertNotIn("{", disp, "兜底气泡也要干净中文、不摆 JSON")
        self.assertNotIn("http", disp, "兜底气泡里绝不摆网址/原始 HTTP 报文")
        # ★用户看得见「为什么没成」：气泡要带上可行动的失败短因（429＝额度/限流），别只笼统说「没成功」
        self.assertTrue(("额度" in disp) or ("限流" in disp), f"气泡应带上可行动的失败原因（额度/限流），实际：{disp}")

    # ⑦ 真·空结果（响应确带 results 容器但为空）→ 自动兜底走普通联网搜索，气泡如实说「没查到」
    def test_empty_falls_back_to_web(self):
        _httpd, url = self._start_server(mode="empty")
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-TEST", "doubaoSearchUrl": url})
        calls = self._fake_web("搜索「冷门」的结果（共 1 条）：\n1. 兜底命中\n   链接：https://ok.example/y")
        out, side = tools.run_tool("doubao_search", {"query": "冷门无结果词"})
        self.assertEqual(len(calls), 1, "豆包没查到结果应自动兜底走普通联网搜索")
        self.assertEqual(calls[0].get("query"), "冷门无结果词", "兜底须透传原查询词")
        self.assertIn("兜底命中", out, "兜底的普通搜索结果要接给模型")
        self.assertIn("没查到", side.get("display") or "", "气泡应如实说豆包没查到（再说明已改用普通搜索）")

    # ★用户 2026-07-08 真机：豆包有额度、显示用了几次，却总说「没查到」——根因是豆包 HTTP 200 计费成功、
    #   但返回体不是普通结果而是「错误/受限说明」，我们旧代码一律笼统当「没查到」，害得用户看不出真因。
    #   下面三条钉死：200 但没有结果时，必须如实区分「豆包自己回了错误说明 / 真·空结果 / 结构不认识」，把真因带出来。

    # ⑦-a 豆包 200 但回了错误信封（顶层 code+message）→ 必须把豆包自己的原话带出来，绝不再谎报「没查到」
    def test_error_code_envelope_is_surfaced(self):
        body = json.dumps({"code": 1001, "message": "web search not activated for this key"}, ensure_ascii=False)
        _httpd, url = self._start_server(mode="custom", body=body)
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-TEST", "doubaoSearchUrl": url})
        calls = self._fake_web("搜索「x」的结果（共 1 条）：\n1. 兜底命中\n   链接：https://ok.example/x")
        out, side = tools.run_tool("doubao_search", {"query": "x"})
        self.assertEqual(len(calls), 1, "豆包没给结果仍自动兜底，别让用户空手而归")
        self.assertIn("web search not activated", out, "必须把豆包自己回的失败原话如实带给模型/用户（这就是「查失败原因」）")
        disp = side.get("display") or ""
        self.assertIn("异常", disp, "气泡应点明是『豆包返回异常』，而不是误导性的『没查到』")
        self.assertNotIn("没查到", disp, "豆包明明回了错误说明，绝不能笼统谎报成『没查到』")
        self.assertNotIn("{", disp, "气泡仍要干净中文、不摆 JSON 花括号")

    # ⑦-b 豆包 200 但回了 error 对象（{"error":{"message","code"}}）→ 同样把真因带出来
    def test_error_object_is_surfaced(self):
        body = json.dumps({"error": {"message": "trial quota restricted", "code": "Forbidden"}}, ensure_ascii=False)
        _httpd, url = self._start_server(mode="custom", body=body)
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-TEST", "doubaoSearchUrl": url})
        calls = self._fake_web("兜底命中")
        out, side = tools.run_tool("doubao_search", {"query": "x"})
        self.assertEqual(len(calls), 1)
        self.assertIn("trial quota restricted", out, "error 对象里的 message 要如实带出")
        self.assertIn("异常", side.get("display") or "", "气泡点明豆包返回异常")

    # ⑦-c 豆包 200 但返回结构完全不认识（既无结果容器也无错误字段）→ 附一小段原始返回体，别笼统说「没查到」误导排查
    def test_unrecognized_shape_shows_raw(self):
        body = json.dumps({"foo": "bar", "unexpected": 123}, ensure_ascii=False)
        _httpd, url = self._start_server(mode="custom", body=body)
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-TEST", "doubaoSearchUrl": url})
        calls = self._fake_web("兜底命中")
        out, side = tools.run_tool("doubao_search", {"query": "x"})
        self.assertEqual(len(calls), 1, "结构不认识仍兜底给答案")
        self.assertIn("bar", out, "认不出的返回结构要附上原始返回体片段，便于排查（不凭空说没查到）")
        self.assertNotIn("没查到", side.get("display") or "", "结构异常不是『没查到』，气泡不能这么说")

    # ⑦-d 用户 2026-07-08「有 VPN 有没有关系」：豆包接口是国内地址、本应直连；若被全局 VPN/系统代理带到海外出口，
    #   国内网关常在 HTTP 200 回一个「网页/挑战页」而非数据（计费照走、额度照扣）→ 要一眼点破是「返回网页·被代理/VPN 拦截」，
    #   而不是含糊的「未识别到结果」，好让用户知道去关 VPN / 让国内接口直连。
    def test_webpage_gateway_says_intercepted(self):
        body = (
            "<!DOCTYPE html><html><head><title>407 Proxy Authentication Required</title></head>"
            "<body>Access to open.feedcoopapi.com requires proxy authentication.</body></html>"
        )
        _httpd, url = self._start_server(mode="custom", body=body)
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-TEST", "doubaoSearchUrl": url})
        calls = self._fake_web("兜底命中")
        out, side = tools.run_tool("doubao_search", {"query": "x"})
        self.assertEqual(len(calls), 1, "被网关拦截仍自动兜底，别让用户空手而归")
        disp = side.get("display") or ""
        self.assertTrue(
            ("代理" in disp) or ("VPN" in disp) or ("网页" in disp) or ("拦截" in disp),
            f"返回的是网页而非数据（典型被代理/VPN 拦截），气泡应点破，实际：{disp}",
        )
        self.assertNotIn("没查到", disp, "被拦截不是『没查到』")
        self.assertNotIn("未识别到结果", disp, "既然识别出是『网页/被拦截』，就别再含糊说『未识别到结果』")
        self.assertNotIn("<", disp, "气泡里绝不摆 HTML 尖括号")

    # ★用户 2026-07-08 真机·用真密钥抓到的实际返回：结果嵌在 Result.WebResults 里——旧解析器不认这个键，
    #   200 有结果却误报「未识别到结果」并去兜底。下面两条钉死：Global 版这种 Result.WebResults 结构必须能正常解析出结果。
    def test_global_result_webresults_is_parsed(self):
        body = json.dumps(DOUBAO_GLOBAL_PAYLOAD, ensure_ascii=False)
        _httpd, url = self._start_server(mode="custom", body=body)
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-TEST", "doubaoSearchUrl": url})
        calls = self._fake_web("不该被调用")
        out, side = tools.run_tool("doubao_search", {"query": "小米 2024 财报"})
        self.assertEqual(len(calls), 0, "Global 版能正常解析出结果时，绝不该再误判失败去兜底走普通搜索")
        self.assertIn("小米集团发布 2024 年财报", out, "Result.WebResults 里的标题要被解析、回灌给模型")
        self.assertIn("http://m.toutiao.com/group/7660100661183103523/", out, "结果链接要带出")
        disp = side.get("display") or ""
        self.assertIn("联网搜到", disp, "应显示正常的『联网搜到 N 条』，而不是异常/没查到")
        self.assertNotIn("未识别", disp, "明明解析出结果，绝不能再说『未识别到结果』")
        self.assertNotIn("异常", disp, "正常结果不是异常")
        srcs = tools.pop_pending_sources()
        self.assertTrue(
            any(s.get("ref") == "http://m.toutiao.com/group/7660100661183103523/" for s in srcs),
            "解析出的网页 URL 要登记为『联网』依据来源",
        )

    # Result.WebResults 为空 → 才是真·没查到（而不是含糊的『未识别到结果』）
    def test_global_empty_webresults_says_not_found(self):
        body = json.dumps({"ResponseMetadata": {"RequestId": "x"}, "Result": {"ResultCount": 0, "WebResults": []}}, ensure_ascii=False)
        _httpd, url = self._start_server(mode="custom", body=body)
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-TEST", "doubaoSearchUrl": url})
        calls = self._fake_web("兜底命中")
        out, side = tools.run_tool("doubao_search", {"query": "冷门"})
        self.assertEqual(len(calls), 1, "真·空结果仍自动兜底")
        self.assertIn("没查到", side.get("display") or "", "WebResults 空＝真没查到，须说『没查到』而非『未识别到结果』")

    # 用户 2026-07-08「继续优化」：豆包搜索本职是查最新时事/资讯，真实返回每条都带 PublishTime；
    #   过去把发布时间丢了→模型分不清哪条新哪条旧。补上：结果行要带简洁发布时间（YYYY-MM-DD HH:MM），且绝不摆原始 ISO 串。
    def test_publish_time_is_shown(self):
        body = json.dumps(DOUBAO_GLOBAL_PAYLOAD, ensure_ascii=False)  # 首条带 PublishTime=2026-07-08T18:23:02+08:00
        _httpd, url = self._start_server(mode="custom", body=body)
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-TEST", "doubaoSearchUrl": url})
        self._fake_web("不该被调用")
        out, _side = tools.run_tool("doubao_search", {"query": "今日新闻"})
        self.assertIn("2026-07-08 18:23", out, "有 PublishTime 的结果要带上简洁发布时间，便于模型判断新旧")
        self.assertNotIn("2026-07-08T18:23:02", out, "别把原始 ISO 时间串（带 T/时区/秒）摆给模型，要收拾干净")

    # ⑦ 豆包成功时绝不重复搜（不触发兜底、不 double 花费/延时）
    def test_success_does_not_fall_back(self):
        _httpd, url = self._start_server(mode="ok")
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-XYZ", "doubaoSearchUrl": url})
        calls = self._fake_web("不该被调用")
        out, _side = tools.run_tool("doubao_search", {"query": "小米 2024 财报"})
        self.assertEqual(len(calls), 0, "豆包搜索成功时绝不再调用普通搜索（不重复花费/延时）")
        self.assertIn("小米集团发布 2024 年财报", out, "成功时应直接回豆包结果")

    # ⑦ 兜底的普通搜索也失败 → 如实说两个都没成，绝不崩、绝不谎报
    def test_both_fail_is_honest(self):
        _httpd, url = self._start_server(mode="http_error")
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-TEST", "doubaoSearchUrl": url})
        calls = self._fake_web("搜索失败：连接超时（可能网络/代理波动，可稍后重试或换个关键词）")
        out, side = tools.run_tool("doubao_search", {"query": "x"})
        self.assertEqual(len(calls), 1, "仍应尝试兜底一次")
        self.assertIn("429", out, "如实带上豆包失败原因")
        self.assertIn("普通搜索也没成功", out, "如实告知兜底的普通搜索也没成功")
        self.assertNotIn("{", side.get("display") or "")
        self.assertEqual(tools.pop_pending_sources(), [], "两个都没成时绝不登记任何依据来源（不谎报）")

    # ⑦ 兜底调用本身抛异常也不能把工具搞崩（兜底绝不炸）
    def test_web_fallback_exception_is_safe(self):
        _httpd, url = self._start_server(mode="http_error")
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-TEST", "doubaoSearchUrl": url})
        self._fake_web(RuntimeError("boom"))
        out, _side = tools.run_tool("doubao_search", {"query": "x"})
        self.assertIsInstance(out, str, "兜底自身异常也不得抛裸异常")
        self.assertIn("429", out, "豆包失败原因仍要如实带上")

    # 直调工具本体（绕过 run_tool 的门）也自带一道守卫：未启用时如实说明、绝不假装、且★绝不兜底
    def test_tool_internal_guard(self):
        tools.set_harness({})
        calls = self._fake_web("不该被调用")
        out = tools.tool_doubao_search({"query": "x"})
        self.assertIn("豆包搜索当前未启用", out, "工具本体应自带一道未启用守卫（纵深防御）")
        self.assertEqual(len(calls), 0, "未启用是「预期关闭」而非「失败」，绝不兜底去调普通搜索")


if __name__ == "__main__":
    unittest.main()
