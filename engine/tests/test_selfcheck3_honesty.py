"""第三份自检方案（2026-09-24）·模型看到的说明只说真话：
  · M01 3D：配的 3D 模型只支持图生时，能力清单写明「先出参照图再转 3D」（与执行期 / 试运行同一把尺）；
  · M01 知识库：语义检索试了却失败、悄悄退成纯关键词时，search_knowledge 回执如实写一句（不带原始报错）；
  · T01 精准线索试运行：缓存口径照实（查到过的一直留着；没查到的只记 24 小时）；
  · U04 步骤摘要：给人看的那份摘掉资料边界标记，模型那份照旧带着。
"""
import io
import json
import unittest

from owlagent_engine import tools  # 先进 tools（先导子模块会循环导入）
from owlagent_engine import kbsearch
from owlagent_engine import anthropic_chat as AC
from owlagent_engine import agent


class _Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class _FakeOpener:
    def __init__(self, payload):
        self.payload = payload

    def open(self, req, timeout=60):
        return _Resp(json.dumps(self.payload).encode("utf-8"))


class TestThreeDCapabilityLine(unittest.TestCase):
    def setUp(self):
        for f in (tools.set_image_gen, tools.set_video_gen, tools.set_threed_gen, tools.set_speech_gen, tools.set_music_gen):
            f(None)

    def tearDown(self):
        self.setUp()

    def test_image_only_3d_model_says_so(self):
        tools.set_threed_gen({"baseURL": "https://x", "model": "doubao-seed3d-1-0"})
        blk = tools.media_capabilities_block()
        self.assertIn("只支持图生 3D", blk, "只能图生的 3D 模型：清单里写明，别让模型以为凭一句话就能出 3D")
        self.assertIn("make_image", blk)

    def test_text_capable_3d_model_unchanged(self):
        tools.set_threed_gen({"baseURL": "https://x", "model": "hyper3d-gen2"})
        blk = tools.media_capabilities_block()
        self.assertIn("3D make_3d", blk)
        self.assertNotIn("只支持图生 3D", blk, "文生图生都行的：一字不加")


class TestKnowledgeRetrievalNote(unittest.TestCase):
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

    def _search(self, retrieval):
        payload = {"block": "【知识库资料】…\n1. 型号命名规则：UR = 潜伏式AGV",
                   "items": [{"source": "kb-own", "ref": "型号命名规则", "entryId": "e-1", "score": 5}],
                   "truncated": False}
        if retrieval is not None:
            payload["retrieval"] = retrieval
        op = _FakeOpener(payload)
        tools.direct_opener = lambda *a: op
        return kbsearch.tool_search_knowledge({"query": "UR 代表什么"})

    def test_semantic_failed_is_said(self):
        out = self._search({"tried": True, "used": False, "failed": True})
        self.assertIn("只用了关键词", out, "语义检索试了却失败：回执如实写一句")
        self.assertNotIn("http", out, "不带原始报错（免得把服务地址之类带进上下文）")

    def test_normal_paths_add_nothing(self):
        for rt in (None, {"tried": False, "used": False, "failed": False}, {"tried": True, "used": True, "failed": False},
                   {"tried": True, "used": False, "failed": False}):
            self.assertNotIn("只用了关键词", self._search(rt), rt)


class TestLeadsDryRunCacheWording(unittest.TestCase):
    def test_wording_matches_cache_rules(self):
        from owlagent_engine import mediatools

        out = mediatools.paid_dry_run("find_kp_contacts", {"companies": ["甲公司", "乙公司"], "dry_run": True})
        self.assertIn("以前查到过的公司走缓存、不计费（查到的结果一直留在本机）", out, "查到过的一直留着（不是只留 24 小时）")
        self.assertIn("24 小时内查过但没查到的也不重复查", out)
        self.assertNotIn("24 小时内查过的走缓存", out, "旧说法不准，别再出现")


class TestStepSummaryDropsWrapMarkers(unittest.TestCase):
    def test_summary_for_people_only(self):
        body = tools._wrap_external("第一段正文。")
        s = agent._summary("【文件：a.md｜1 KB】\n" + body)
        self.assertNotIn("〖", s, "给人看的摘要里不露资料边界标记")
        self.assertIn("第一段正文", s)
        self.assertIn("【文件：a.md", s)


if __name__ == "__main__":
    unittest.main()
