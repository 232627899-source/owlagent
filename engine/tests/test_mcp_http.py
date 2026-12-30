# -*- coding: utf-8 -*-
"""门禁：火山方舟·专业数据集（远程 streamable-http MCP）接进对话——McpHttpClient 收发协议 + search_pro_dataset 工具全链。

为什么非钉不可：专业数据集不是本地子进程，而是一条**远程 HTTP MCP**（datapro，官方工具名 dataPro_search）。
它由「模型 → 搜索 → 数据集」开关 + 后端注入的火山方舟套餐专属密钥（planKey）共同把关，模型在对话里按需调用。
这条链任一环回归都会让「开了开关却不检索 / 没配密钥却假装能用 / 关了还偷偷连」这类问题悄悄溜回来，
外面根本看不出来。这张门禁用一个**本地假 streamable-http MCP server**把整条链钉死，全程离线、确定、零真实网络：

  ① 协议收发：initialize 握手→记会话 id→initialized 通知→tools/list→tools/call，两种响应形态都认
     （application/json 单条、text/event-stream SSE）；初始化后的每个请求都必须回带 Mcp-Session-Id 会话头；
  ② 连不上 server → 抛 McpError（诚实报错，绝不静默）；
  ③ 授权门：默认不暴露；只有「开了 proDataset 开关 且 拿到 planKey」两者都满足才把 search_pro_dataset 放给模型
     （没配密钥就如实不给、绝不假装能用）；
  ④ 端到端：开关+密钥齐备时，run_tool 真去假 server 检索、把结构化结果提炼成文本回灌；
  ⑤ 纵深防御：关了还硬按名字调（提示注入 / 本地模型抽风）→ 执行关口一律拒；
  ⑥ 缺 query / server 报错 → 友好中文提示，不抛裸异常。

setUp 快照模块级 _HARNESS_CTX，tearDown 原样还原，绝不污染其它用例。
"""
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from owlagent_engine import tools
from owlagent_engine.mcp_client import McpError, McpHttpClient, result_to_text

# 假 server 在 initialize 响应里下发的会话 id——初始化后的每个请求都必须回带它
SESSION_ID = "sess-xyz-123"

# 假 dataPro_search 返回的「datapro 形态」结构化结果（与官方文档同形：code/msg/items…）
DATAPRO_PAYLOAD = json.dumps(
    {
        "code": 0,
        "msg": "success",
        "trace_id": "trace-abc",
        "tool": "dataPro_search",
        "query": "比亚迪 ROE 盈利水平",
        "total": 1,
        "items": [{"title": "比亚迪股份 2024 年报", "roe": "21.6%", "source": "上市公司财报"}],
    },
    ensure_ascii=False,
)


class _FakeMcpHandler(BaseHTTPRequestHandler):
    """一个最小可用的 streamable-http MCP server：认 initialize / initialized / tools/list / tools/call。
    响应形态由 server.sse_mode 切换（application/json 或 text/event-stream）；server.call_error 控制 tools/call 返回错误。"""

    def log_message(self, *a):  # 静默，别把测试输出刷满
        pass

    def _read_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            return json.loads(raw.decode("utf-8") or "{}")
        except Exception:  # noqa: BLE001
            return {}

    def _write(self, status, ctype, body_bytes, session_id=None):
        self.send_response(status)
        if session_id:
            self.send_header("Mcp-Session-Id", session_id)
        if ctype:
            self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body_bytes)))
        self.end_headers()
        if body_bytes:
            self.wfile.write(body_bytes)

    def _reply(self, obj, session_id=None):
        if getattr(self.server, "sse_mode", False):
            body = ("event: message\ndata: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode("utf-8")
            self._write(200, "text/event-stream", body, session_id)
        else:
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self._write(200, "application/json", body, session_id)

    def do_DELETE(self):  # noqa: N802  结束会话（客户端 stop 尽力而为地调）
        self._write(200, "application/json", b"{}")

    def do_POST(self):  # noqa: N802
        srv = self.server
        msg = self._read_body()  # 无论后面怎么回，先把请求体读干净（真实服务器都这么做）
        # 传输层 HTTP 错（如套餐密钥无效 401 / 额度不足 429）：不进 JSON-RPC，直接非 200 响应——
        # 用于验证「按状态码把失败翻成人话（密钥无效/额度不足）」，与豆包搜索同一口径。
        # ★必须在上面读完请求体后再回错误状态：否则服务器不读体就关连接，客户端会收到连接重置(URLError·无状态码)
        #   而不是干净的 HTTPError(401/429)，测试会偶发飘红——这不是被测代码的问题，是假服务器要还原真实服务器的收发礼节。
        hs = getattr(srv, "http_status", 0)
        if hs:
            self._write(hs, "application/json", json.dumps({"error": "plan key rejected"}).encode("utf-8"))
            return
        method = msg.get("method")
        rid = msg.get("id")
        # 记录「初始化之后」的每个请求带没带会话头 / 协议版本头（供门禁断言协议合规）
        if method in ("tools/list", "tools/call", "notifications/initialized"):
            srv.seen_sessions.append(self.headers.get("Mcp-Session-Id"))
            srv.seen_proto.append(self.headers.get("MCP-Protocol-Version"))

        if method == "initialize":
            self._reply(
                {
                    "jsonrpc": "2.0",
                    "id": rid,
                    "result": {
                        "protocolVersion": "2024-11-05",
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "fake-datapro", "version": "9.9"},
                    },
                },
                session_id=SESSION_ID,
            )
            return
        if method == "notifications/initialized":
            self._write(202, None, b"")  # 通知无 id：202 空响应
            return
        if method == "tools/list":
            self._reply(
                {
                    "jsonrpc": "2.0",
                    "id": rid,
                    "result": {
                        "tools": [
                            {
                                "name": "dataPro_search",
                                "description": "专业数据集检索",
                                "inputSchema": {
                                    "type": "object",
                                    "properties": {"query": {"type": "string"}},
                                    "required": ["query"],
                                },
                            }
                        ]
                    },
                }
            )
            return
        if method == "tools/call":
            if getattr(srv, "call_error", False):
                self._reply(
                    {"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": "套餐密钥无效或权限不足"}}
                )
                return
            self._reply(
                {
                    "jsonrpc": "2.0",
                    "id": rid,
                    "result": {"content": [{"type": "text", "text": DATAPRO_PAYLOAD}], "isError": False},
                }
            )
            return
        # 未知方法
        self._reply({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "method not found"}})


def _spec_names(specs):
    """从工具规格里取名（openai 在 function.name、responses 在顶层 name，都认）。"""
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
    """当前暴露给模型的工具名（openai ∪ responses，任一套放出来就算暴露）。"""
    return _spec_names(tools.tool_specs_openai()) | _spec_names(tools.tool_specs_responses())


class _ServerMixin:
    """按需起一个本地假 MCP server，用完自动关（addCleanup）。停服幂等，可手动提前调（如「连不上」用例）。"""

    def _start_server(self, sse_mode=False, call_error=False, http_status=0):
        httpd = HTTPServer(("127.0.0.1", 0), _FakeMcpHandler)
        httpd.sse_mode = sse_mode
        httpd.call_error = call_error
        httpd.http_status = http_status  # 非 0＝所有 POST 直接回该 HTTP 错（模拟套餐密钥无效 401 / 额度不足 429）
        httpd.seen_sessions = []
        httpd.seen_proto = []
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        httpd._serve_thread = t
        httpd._stopped = False
        t.start()
        self.addCleanup(self._stop_server, httpd)
        port = httpd.server_address[1]
        return httpd, f"http://127.0.0.1:{port}/mcp"

    @staticmethod
    def _stop_server(httpd):
        if getattr(httpd, "_stopped", False):
            return
        httpd._stopped = True
        try:
            httpd.shutdown()
        except Exception:  # noqa: BLE001
            pass
        try:
            httpd.server_close()
        except Exception:  # noqa: BLE001
            pass
        t = getattr(httpd, "_serve_thread", None)
        if t is not None and t is not threading.current_thread():
            t.join(timeout=3)


class TestMcpHttpClient(_ServerMixin, unittest.TestCase):
    # ① application/json 形态：完整握手 + 列工具 + 调工具；每个初始化后的请求都回带会话头 / 协议版本
    def test_json_roundtrip(self):
        httpd, url = self._start_server(sse_mode=False)
        client = McpHttpClient(url, headers={"X-Agent-Plan-Key": "PLAN-TEST"}, timeout=8)
        client.start()
        self.assertEqual((client.server_info or {}).get("name"), "fake-datapro", "应记下 server 自报的信息")
        tool_names = [t.get("name") for t in client.list_tools()]
        self.assertIn("dataPro_search", tool_names, "tools/list 应发现 dataPro_search")
        result = client.call_tool("dataPro_search", {"query": "比亚迪 ROE 盈利水平"})
        text = result_to_text(result)
        self.assertIn("比亚迪股份 2024 年报", text, "tools/call 结果应被提炼成文本回灌")
        client.stop()
        # 协议合规：初始化之后的每个请求（通知 + list + call）都必须回带会话头与协议版本
        self.assertTrue(httpd.seen_sessions, "初始化后应至少有请求被记录")
        self.assertTrue(
            all(s == SESSION_ID for s in httpd.seen_sessions),
            f"初始化后每个请求都必须回带 Mcp-Session-Id={SESSION_ID}，实际={httpd.seen_sessions}",
        )
        self.assertTrue(
            all(p == "2024-11-05" for p in httpd.seen_proto),
            f"初始化后每个请求都应带协商好的 MCP-Protocol-Version，实际={httpd.seen_proto}",
        )

    # ② text/event-stream（SSE）形态：同一套高层 API 也能正常收发
    def test_sse_roundtrip(self):
        _httpd, url = self._start_server(sse_mode=True)
        client = McpHttpClient(url, headers={"X-Agent-Plan-Key": "PLAN-TEST"}, timeout=8)
        client.start()
        self.assertIn("dataPro_search", [t.get("name") for t in client.list_tools()])
        result = client.call_tool("dataPro_search", {"query": "碳中和 学位论文"})
        self.assertIn("success", result_to_text(result), "SSE 响应也应被正确解析")
        client.stop()

    # ③ 连不上 server → 抛 McpError（诚实报错，绝不静默吞掉）
    def test_connect_failure_raises_mcperror(self):
        httpd, url = self._start_server()
        # 先把 server 关掉，制造「连接被拒」
        self._stop_server(httpd)
        client = McpHttpClient(url, timeout=3)
        with self.assertRaises(McpError):
            client.start()

    # ④ 传输层 HTTP 错要把状态码带上来（McpError.code）——上层据此把失败翻成人话（密钥无效 / 额度不足），
    #    而不是只有一句笼统的「服务端异常」。这是「查失败原因」在专业数据集上的落点。
    def test_http_error_carries_code(self):
        _httpd, url = self._start_server(http_status=403)
        client = McpHttpClient(url, headers={"X-Agent-Plan-Key": "PLAN-TEST"}, timeout=5)
        with self.assertRaises(McpError) as ctx:
            client.start()
        self.assertEqual(getattr(ctx.exception, "code", None), 403, "传输层 HTTP 错应把状态码挂到 McpError.code 上")


class TestProDatasetTool(_ServerMixin, unittest.TestCase):
    def setUp(self):
        self._snap = dict(tools._HARNESS_CTX)
        tools.pop_pending_sources()  # 清空模块级来源累加器，别让上一用例的来源漏进本用例

    def tearDown(self):
        tools.set_harness(self._snap)
        tools.pop_pending_sources()

    # ③ 授权门：默认不暴露；proDataset 与 planKey **两者都齐**才把 search_pro_dataset 放给模型
    def test_gate_requires_both_flag_and_key(self):
        tools.set_harness({})
        self.assertNotIn("search_pro_dataset", _exposed(), "默认（未开关、无密钥）绝不暴露专业数据集工具")

        tools.set_harness({"proDataset": True})  # 开了开关但没配密钥
        self.assertNotIn("search_pro_dataset", _exposed(), "只开开关、没配套餐密钥时绝不暴露（不假装能用）")

        tools.set_harness({"planKey": "PLAN-TEST"})  # 有密钥但没开开关
        self.assertNotIn("search_pro_dataset", _exposed(), "有密钥但没开开关时也不暴露")

        tools.set_harness({"proDataset": True, "planKey": "PLAN-TEST"})  # 两者齐备
        self.assertIn("search_pro_dataset", _exposed(), "开关+密钥齐备时才把专业数据集工具暴露给模型")

    # ④ 端到端：开关+密钥齐备 → run_tool 真去（假）server 检索、把结构化结果回灌
    def test_run_tool_end_to_end(self):
        _httpd, url = self._start_server()
        tools.set_harness({"proDataset": True, "planKey": "PLAN-TEST", "proDatasetUrl": url})
        out, side = tools.run_tool("search_pro_dataset", {"query": "比亚迪 ROE 盈利水平"})
        self.assertIn("比亚迪股份 2024 年报", out, "端到端应把 dataPro_search 的检索结果回灌给模型")
        self.assertIsNone(side.get("file"), "检索类工具不产出下载附件")
        # 用户 2026-07-08：调用显示要「干净中文」——side.display 是给用户看的那句，绝不摆英文/JSON/接口细节
        disp = side.get("display") or ""
        self.assertIn("专业数据集", disp, "气泡显示应是中文（side.display），而不是英文/JSON")
        self.assertNotIn("{", disp, "气泡显示里绝不出现 JSON 花括号")
        self.assertNotIn("items", disp, "气泡显示里绝不出现英文字段名")
        # 用户 2026-07-08：专业数据集要「加入到依据来源」——真查到就登记一条 dataset 来源（ref＝干净可读的条目标题）
        srcs = tools.pop_pending_sources()
        self.assertTrue(any(s.get("source") == "dataset" for s in srcs), "查到结果应登记为『专业数据集』依据来源")
        self.assertTrue(
            any("比亚迪股份 2024 年报" in (s.get("ref") or "") for s in srcs),
            "来源引用应是数据条目标题（干净可读，绝不是 JSON）",
        )

    # ⑤ 纵深防御：关了还硬按名字调 → 执行关口一律拒（提示注入 / 本地模型抽风也拦得住）
    def test_hard_call_when_disabled_is_refused(self):
        tools.set_harness({})  # 没开、没密钥
        out, _side = tools.run_tool("search_pro_dataset", {"query": "随便问点什么"})
        self.assertIn("未开启或未授权", out, "关闭状态下硬调必须被执行关口拒绝")

    # ⑥ 缺 query → 友好中文提示（在连接 server 之前就拦下）
    def test_missing_query_friendly_error(self):
        tools.set_harness({"proDataset": True, "planKey": "PLAN-TEST"})
        out, _side = tools.run_tool("search_pro_dataset", {})
        self.assertIn("缺少 query", out, "没给检索词应友好提示，而不是抛裸异常")

    # ⑥ server 报错 → 友好中文提示（不把 JSON-RPC 裸错误抛给用户）+ ★铁律：失败绝不谎报来源
    def test_server_error_friendly_string(self):
        _httpd, url = self._start_server(call_error=True)
        tools.set_harness({"proDataset": True, "planKey": "PLAN-TEST", "proDatasetUrl": url})
        out, _side = tools.run_tool("search_pro_dataset", {"query": "比亚迪 ROE"})
        self.assertIn("专业数据集检索失败", out, "server 报错应转成友好中文提示")
        self.assertEqual(tools.pop_pending_sources(), [], "检索失败时绝不登记任何依据来源（不谎报）")

    # 直调工具本体（绕过 run_tool 的门）也自带一道守卫：未启用时如实说明、绝不假装
    def test_tool_internal_guard(self):
        tools.set_harness({})
        out = tools.tool_search_pro_dataset({"query": "x"})
        self.assertIn("专业数据集当前未启用", out, "工具本体应自带一道未启用守卫（纵深防御）")

    # ★查失败原因（用户 2026-07-08，与豆包搜索同一口径）：套餐密钥无效（401/403）→ 气泡如实说「密钥无效」，
    #   别只甩一句笼统「服务端异常」让用户不知道去修哪儿。专业数据集是权威结构化数据，绝不像豆包那样退化去联网兜底。
    def test_http_401_says_key_invalid(self):
        _httpd, url = self._start_server(http_status=401)
        tools.set_harness({"proDataset": True, "planKey": "BAD-KEY", "proDatasetUrl": url})
        out, side = tools.run_tool("search_pro_dataset", {"query": "比亚迪 ROE"})
        self.assertIn("专业数据集检索失败", out, "失败仍给友好中文提示（回灌给模型的文本）")
        disp = (side.get("display") or "")
        self.assertIn("密钥", disp, f"401 应把失败翻成人话「密钥无效」，实际气泡={disp!r}")
        self.assertNotIn("http", disp.lower(), "给用户看的气泡里绝不出现 HTTP 状态码等接口细节")
        self.assertEqual(tools.pop_pending_sources(), [], "检索失败时绝不登记任何依据来源（不谎报）")

    # ★额度不足 / 限流（402/429）→ 气泡如实说「额度不足」或「被限流」
    def test_http_429_says_quota(self):
        _httpd, url = self._start_server(http_status=429)
        tools.set_harness({"proDataset": True, "planKey": "PLAN-TEST", "proDatasetUrl": url})
        out, side = tools.run_tool("search_pro_dataset", {"query": "比亚迪 ROE"})
        self.assertIn("专业数据集检索失败", out)
        disp = (side.get("display") or "")
        self.assertTrue(("额度" in disp) or ("限流" in disp), f"429 应说「额度不足/被限流」，实际气泡={disp!r}")
        self.assertNotIn("http", disp.lower(), "给用户看的气泡里绝不出现 HTTP 状态码等接口细节")


if __name__ == "__main__":
    unittest.main()
