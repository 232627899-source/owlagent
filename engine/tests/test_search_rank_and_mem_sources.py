# -*- coding: utf-8 -*-
"""搜索结果按来源排先后 + 转载不重复进依据来源 + 按需取的记忆进依据来源（2026-09-25·自检 F-16 / F-09 收尾）。

钉死：
  ① 政务 / 教育 / 科研、官方开发者与帮助中心、主要官方媒体往前，转载聚合 / 文库 / 自媒体号往后；**只调先后、一条不删**，
     同档保持搜索引擎原序；认不出的站不动（用户自建文档站 docs.qq.com 这类不因名字像官方就往前）；
  ② web_search 与豆包搜索同一把尺；同一篇的转载并条后主条目是靠前那档（多半是原始出处），依据来源只记并条后的主条目；
  ③ 模型用 load_rules 真取了「这一轮先没展开的记忆」→ 这几条记进依据来源（记忆组·标「按需取用」）；取别的包一条不记。
"""
import json
import os
import tempfile
import unittest
from unittest import mock

from owlagent_engine import tools  # 先进 tools（避免先导子模块的循环导入）
from owlagent_engine import prompt as P
from owlagent_engine import webtools as W
from tests.test_doubao_search import _ServerMixin  # 与豆包搜索那组同一个假服务


class TierTest(unittest.TestCase):
    def test_1_分档(self):
        cases = {
            "https://www.stats.gov.cn/sj/": 0, "https://www.moe.gov.cn/x": 0, "https://www.pku.edu.cn/a": 0,
            "https://www.cas.ac.cn/b": 0, "https://www.people.com.cn/n1/": 0, "http://www.news.cn/2026/": 0,
            "https://developer.mozilla.org/zh-CN/": 0, "https://help.aliyun.com/x": 0,
            "https://blog.csdn.net/u/article/1": 2, "http://www.360doc.com/content/1": 2, "https://wenku.baidu.com/view/1": 2,
            "https://baijiahao.baidu.com/s?id=1": 2, "https://www.sohu.com/a/123_456": 2, "https://www.163.com/dy/article/X.html": 2,
            "https://www.sohu.com/other": 1, "https://example.com/a": 1, "https://docs.qq.com/doc/abc": 1,
            "not a url": 1, "": 1,
        }
        for url, tier in cases.items():
            self.assertEqual(W._source_tier(url), tier, url)

    def test_2_只调先后_一条不删_同档保持原序(self):
        items = [{"url": u} for u in ("https://blog.csdn.net/1", "https://a.example/1", "https://www.gov.cn/1",
                                      "https://b.example/2", "https://www.360doc.com/2", "https://www.pku.edu.cn/3")]
        got = [r["url"] for r in W._rank_by_source(items)]
        self.assertEqual(got, ["https://www.gov.cn/1", "https://www.pku.edu.cn/3", "https://a.example/1", "https://b.example/2",
                               "https://blog.csdn.net/1", "https://www.360doc.com/2"])
        self.assertEqual(sorted(got), sorted(r["url"] for r in items), "一条不删")


class WebSearchTest(unittest.TestCase):
    TITLE = "2026 年一季度国民经济运行情况"
    SNIP = "一季度国内生产总值同比增长，规模以上工业增加值稳步回升，消费市场持续恢复"

    def setUp(self):
        tools.pop_pending_sources()
        self._tmp = tempfile.TemporaryDirectory()
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp.name

    def tearDown(self):
        tools.pop_pending_sources()
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        self._tmp.cleanup()

    def test_3_转载排后_主条目是原始出处_来源只记主条目(self):
        results = [
            {"url": "https://blog.csdn.net/u/article/9", "title": self.TITLE + " - 某某的博客", "snippet": self.SNIP},
            {"url": "https://c.example/other", "title": "别的文章", "snippet": "完全不同的一段摘要内容，讲的是另一回事情"},
            {"url": "https://www.stats.gov.cn/sj/zxfb/1.html", "title": self.TITLE, "snippet": self.SNIP},
        ]
        with mock.patch.object(tools, "_web_search_engines", return_value=[("fake", lambda q, timeout=12: results)]):
            out = tools.tool_web_search({"query": "一季度 国民经济"})
        self.assertIn("1. " + self.TITLE + "\n   链接：https://www.stats.gov.cn/sj/zxfb/1.html", out, "政务原始出处排第一、当主条目")
        self.assertIn("同一篇的转载：https://blog.csdn.net/u/article/9", out, "转载地址一条不丢，列在主条目下")
        refs = [s["ref"] for s in tools.pop_pending_sources()]
        self.assertEqual(refs, ["https://www.stats.gov.cn/sj/zxfb/1.html", "https://c.example/other"], "依据来源只记并条后的主条目")


class DoubaoRankTest(_ServerMixin, unittest.TestCase):
    def setUp(self):
        self._snap = dict(tools._HARNESS_CTX)
        tools.pop_pending_sources()
        self._tmp = tempfile.TemporaryDirectory()
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp.name

    def tearDown(self):
        tools.set_harness(self._snap)
        tools.pop_pending_sources()
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        self._tmp.cleanup()

    def test_4_豆包搜索同一把尺(self):
        body = json.dumps({"results": [
            {"Title": "转载一篇", "Url": "https://www.360doc.com/content/1", "Summary": "转载的摘要"},
            {"Title": "官方发布", "Url": "https://www.gov.cn/zhengce/1.htm", "Summary": "官方的摘要"},
        ]}, ensure_ascii=False)
        _httpd, url = self._start_server(mode="custom", body=body)
        tools.set_harness({"doubaoSearch": True, "planKey": "PLAN-TEST", "doubaoSearchUrl": url})
        out, _side = tools.run_tool("doubao_search", {"query": "政策"})
        self.assertLess(out.index("官方发布"), out.index("转载一篇"), "官方发布排在转载前")
        self.assertIn("1. 官方发布", out)


class OnDemandMemorySourceTest(unittest.TestCase):
    def setUp(self):
        tools.pop_pending_sources()
        P.set_on_demand_memory([{"name": "敏感信息", "text": "- 张总手机 13800001111\n- 开户行 招商银行 6222 0000 1111 2222",
                                 "note": "2 条"}])

    def tearDown(self):
        P.set_on_demand_memory(None)
        tools.pop_pending_sources()

    def test_5_真取了才记_标按需取用(self):
        out = tools.tool_load_rules({"name": "记忆：敏感信息"})
        self.assertIn("张总手机 13800001111", out)
        got = tools.pop_pending_sources()
        self.assertEqual([(s["source"], s["ref"]) for s in got],
                         [("mem", "（按需取用）张总手机 13800001111"), ("mem", "（按需取用）开户行 招商银行 6222 0000 1111 2222")])
        tools.tool_load_rules({"name": "敏感信息"})  # 只写名目也认
        self.assertEqual(len(tools.pop_pending_sources()), 2)

    def test_6_取别的包一条不记(self):
        tools.tool_load_rules({"name": "coding"})
        tools.tool_load_rules({"name": "不存在的包"})
        self.assertEqual(tools.pop_pending_sources(), [])
        self.assertEqual(P.resolve_on_demand_memory("coding"), "")
        self.assertEqual(P.on_demand_memory_lines(""), [])


if __name__ == "__main__":
    unittest.main()
