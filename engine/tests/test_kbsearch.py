# -*- coding: utf-8 -*-
"""门禁：干活中途查知识库（2026-09-21·优化清单第 1 条）——引擎侧四条契约：
  · 两件工具 search_knowledge / read_knowledge_entry 登记在册、带说明与参数；**只有后端随负载下发了检索票才暴露给模型**
    （没开知识库 / 这一面不给 → 如实不给，绝不假装能查）；
  · 回调只走同机直连 opener、令牌只在请求头、票只在请求体，绝不进 URL；
  · 查到→资料块 + 每条 entry_id；查不到→如实说没有（绝不编）；接口报错 / 连不上→如实说没查成；
  · 读全文按段翻页、末尾告诉下一段 offset；子代理负载沿用父会话的票。
全程离线：把 direct_opener 换成假的，不起服务、不联网。
"""
import io
import json
import unittest
import urllib.error

from owlagent_engine import tools  # 先进 tools（它再导出 delegate；反过来先进 delegate 会撞循环引用）
from owlagent_engine import delegate, kbsearch, roundreset  # noqa: E402


class _Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class _FakeOpener:
    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def open(self, req, timeout=60):
        body = json.loads(req.data.decode("utf-8")) if req.data else {}
        self.calls.append({"url": req.full_url, "headers": dict(req.header_items()), "body": body, "timeout": timeout})
        out = self.handler(req.full_url, body)
        if isinstance(out, Exception):
            raise out
        return _Resp(json.dumps(out).encode("utf-8"))


class TestExposure(unittest.TestCase):
    def setUp(self):
        kbsearch.set_kb_grant("")

    def test_registered_with_schema(self):
        for name in ("search_knowledge", "read_knowledge_entry"):
            t = tools.TOOLS[name]
            self.assertEqual(t["gated"], "kb_search")
            self.assertFalse(t["side_effect"], "查库是只读动作")
            self.assertTrue(t["description"])
        self.assertIn("query", tools.TOOLS["search_knowledge"]["parameters"]["properties"])
        self.assertIn("entry_id", tools.TOOLS["read_knowledge_entry"]["parameters"]["properties"])
        from owlagent_engine import prompt
        self.assertIn("search_knowledge", prompt.TOOL_GUIDE, "工具指南要教模型什么时候中途查库（模型不知道的能力等于不存在）")
        self.assertIn("read_knowledge_entry", prompt.TOOL_GUIDE)

    def test_hidden_without_grant_visible_with_grant(self):
        names = lambda: {s["function"]["name"] for s in tools.tool_specs_openai()}  # noqa: E731
        self.assertNotIn("search_knowledge", names(), "没有检索票→不暴露（如实不给）")
        self.assertNotIn("read_knowledge_entry", names())
        kbsearch.set_kb_grant("a" * 48)
        self.assertIn("search_knowledge", names())
        self.assertIn("read_knowledge_entry", names())
        kbsearch.set_kb_grant(None)
        self.assertNotIn("search_knowledge", names(), "每轮重设：票清掉就不暴露")


def _run(name, args):
    """run_tool 回 (正文, 附带信息) 元组：只看正文。"""
    out = tools.run_tool(name, args)
    return out[0] if isinstance(out, tuple) else out



class TestCalls(unittest.TestCase):
    def setUp(self):
        kbsearch.set_kb_grant("f" * 48)
        self._orig = tools.direct_opener
        self._env = dict(kbsearch._os.environ)
        kbsearch._os.environ["OWLAGENT_INTERNAL_TOKEN"] = "tok-unit"
        kbsearch._os.environ["OWLAGENT_PORT"] = "8799"

    def tearDown(self):
        tools.direct_opener = self._orig
        kbsearch._os.environ.clear()
        kbsearch._os.environ.update(self._env)
        kbsearch.set_kb_grant("")

    def _install(self, handler):
        op = _FakeOpener(handler)
        tools.direct_opener = lambda *a: op
        return op

    def test_search_hit_lists_entry_ids(self):
        op = self._install(lambda url, body: {
            "block": "【知识库资料】…\n1. 型号命名规则：UR = 潜伏式AGV",
            "items": [{"source": "kb-own", "ref": "型号命名规则", "entryId": "e-1", "score": 5}],
            "truncated": True,
        })
        out = _run("search_knowledge", {"query": "UR 代表什么"})
        self.assertIn("UR = 潜伏式AGV", out)
        self.assertIn("entry_id=e-1", out)
        self.assertIn("read_knowledge_entry", out)
        self.assertIn("还有更多", out)
        c = op.calls[0]
        self.assertEqual(c["url"], "http://127.0.0.1:8799/api/knowledge-internal/search")
        self.assertEqual(c["headers"].get("X-owlagent-internal"), "tok-unit", "令牌只走请求头")
        self.assertEqual(c["body"]["grant"], "f" * 48, "票只走请求体")
        self.assertNotIn("f" * 48, c["url"], "票绝不进 URL")
        self.assertEqual(c["body"]["query"], "UR 代表什么")

    def test_same_entry_listed_once_with_hit_count(self):
        """同一条资料命中几段：条目清单只列一次、写明命中几段；资料正文块一段不少（2026-09-23·自检方案 KB-01）。"""
        block = "【知识库资料】…\n1. 销售话术：报价后 48 小时追问\n2. 销售话术：成交后 30 天挖单\n3. 产品手册：29 款机型"
        self._install(lambda url, body: {
            "block": block,
            "items": [
                {"source": "kb-own", "ref": "销售话术", "entryId": "e-1", "score": 9},
                {"source": "kb-own", "ref": "销售话术", "entryId": "e-1", "score": 7},
                {"source": "kb-shared", "ref": "产品手册", "entryId": "e-2", "score": 5},
            ],
            "truncated": False,
        })
        out = _run("search_knowledge", {"query": "报价和成交之后分别做什么"})
        self.assertIn("报价后 48 小时追问", out, "资料正文块照旧全给")
        self.assertIn("成交后 30 天挖单", out, "同一条资料的第二段正文一个字不少")
        self.assertEqual(out.count("entry_id=e-1"), 1, "同一个条目号只列一次（此前连列两行，模型会当成两份资料）")
        self.assertIn("命中 2 段", out)
        self.assertEqual(out.count("entry_id=e-2"), 1)
        self.assertNotIn("产品手册 — entry_id=e-2（共享标准库·命中", out, "只命中一段的不加注")
        lines = [ln for ln in out.splitlines() if " — entry_id=" in ln]  # 表头那行也含 entry_id=…，只取清单行
        self.assertTrue(lines[0].startswith("1. 销售话术") and lines[1].startswith("2. 产品手册"), "清单按首次出现的顺序重新编号")

    def test_search_miss_is_honest(self):
        self._install(lambda url, body: {"block": "", "items": [], "truncated": False})
        out = _run("search_knowledge", {"query": "不存在的东西"})
        self.assertIn("没有查到", out)
        self.assertIn("别编造", out)

    def test_search_errors_are_honest(self):
        self._install(lambda url, body: urllib.error.HTTPError(url, 403, "forbidden", {}, io.BytesIO(b'{"error":"grant invalid or expired"}')))
        out = _run("search_knowledge", {"query": "x"})
        self.assertIn("没查成", out)
        self.assertIn("403", out)
        self.assertIn("grant invalid", out)
        self._install(lambda url, body: OSError("connection refused"))
        self.assertIn("连不上", _run("search_knowledge", {"query": "x"}))
        kbsearch.set_kb_grant("")
        self.assertIn("未就绪", kbsearch.tool_search_knowledge({"query": "x"}), "没票时直接如实说（正常不会走到：没票根本不暴露）")

    def test_read_pages(self):
        op = self._install(lambda url, body: {"title": "型号命名规则", "total": 30000, "offset": body.get("offset", 0), "text": "正文" * 100, "next": (body.get("offset", 0) or 0) + 200, "shared": False})
        out = _run("read_knowledge_entry", {"entry_id": "e-1", "offset": 200, "length": 200})
        self.assertIn("《型号命名规则》", out)
        self.assertIn("共 30000 字", out)
        self.assertIn("第 201~400 字", out)
        self.assertIn("offset=400", out)
        self.assertEqual(op.calls[0]["body"], {"entryId": "e-1", "offset": 200, "length": 200, "grant": "f" * 48})
        self.assertEqual(op.calls[0]["url"], "http://127.0.0.1:8799/api/knowledge-internal/read")
        self.assertIn("要读哪条", _run("read_knowledge_entry", {}))

    def test_delegate_payload_inherits_grant(self):
        # delegate 构造子代理负载的那一段：复核字段在（不真起子进程）
        self.assertTrue(hasattr(delegate, "tool_delegate_task"))
        with open(delegate.__file__, encoding="utf-8") as fh:
            src = fh.read()
        self.assertIn('"kb_grant": _tools._kbsearch._KB_GRANT', src, "子代理负载沿用父会话的检索票")


if __name__ == "__main__":
    unittest.main()


class TestRoundResetGrant(unittest.TestCase):
    def test_roundreset_keeps_grant(self):
        """检索票按「一条请求」发、跨多条工具往返：回合边界绝不能清（真机长任务第二轮起 403）。"""
        kbsearch.set_kb_grant('ticket-123')
        roundreset.reset_round_state()
        self.assertEqual(kbsearch._KB_GRANT, 'ticket-123')
        kbsearch.set_kb_grant(None)
