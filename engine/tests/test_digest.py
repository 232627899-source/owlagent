# -*- coding: utf-8 -*-
"""附件长文档"分段提炼"（digest.py · condense_media）回归测试——钉住用户 2026-06-20「两边都要」：

长文档喂进对话前，不再被一律压成笼统"会议纪要"，而是**按意图分流**：
  · 逐字/逐段/翻译/校对/润色 → segment_local（**绝不压缩**：中等长度全量过；超长则把原文完整落盘 + 留指针
      改走 transform_document 整本逐段全文输出，绝不缩水——「两边都要」"不压全转"那条腿在预处理阶段的落地）
  · 做PPT/综述/据此做/整理成 → synthesis（上下文塞不下、必须压，但走"高保真忠实提炼"，保留事实/数据/原话）
  · 明确要总结/摘要/纪要 → summary（才压成简洁会议纪要）
  · 拿不准 → plain（偏保真：中等文档全量过、超大才高保真提炼）

纯 stdlib unittest、全程离线：用桩替掉 digest._complete（绝不连任何模型）+ OWLAGENT_FS_ROOT 指向临时目录（落盘不污染真受管根），
只验"分流/阈值/口径/绝不破坏原文/超长 segment_local 落盘改道而非压缩"。
跑法（engine/ 目录下）：python -m unittest tests.test_digest -v
或全部引擎门禁一起：python -m unittest discover -s tests -v
"""
import glob
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
import urllib.error

# 让本测试无论怎么调起都能 import 到引擎包（把 engine/ 放进 sys.path）。
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import digest as D  # noqa: E402
from owlagent_engine import anthropic_chat as AC  # noqa: E402


class TestClassifyDocIntent(unittest.TestCase):
    """意图分流是整套分流的源头——把每一类的代表说法钉死，免日后误把"逐字/做PPT"也压成纪要。"""

    def test_segment_local(self):
        for s in ["把这份文档逐字整理成规范的Word", "帮我翻译这份合同", "逐段校对这篇稿子",
                  "润色一下全文", "逐句注释这段内容"]:
            self.assertEqual(D.classify_doc_intent(s), "segment_local", s)

    def test_summary(self):
        for s in ["总结一下这份报告", "给我一份摘要", "提炼一下要点", "归纳成纪要", "精简概括这份资料"]:
            self.assertEqual(D.classify_doc_intent(s), "summary", s)

    def test_synthesis(self):
        for s in ["据这份手册做一套PPT", "把这份资料整理成Word", "参考这份做个方案",
                  "据此写成一份报告", "把它做成产品介绍"]:
            self.assertEqual(D.classify_doc_intent(s), "synthesis", s)

    def test_faithful_assert_overrides_summary(self):
        # "总结/提炼/要点"本归 summary，但同时说"完整/忠实/不要遗漏/原文"→ 绝不该压成纪要，归 synthesis（高保真）
        self.assertEqual(D.classify_doc_intent("提炼要点但要完整、不要遗漏"), "synthesis")
        self.assertEqual(D.classify_doc_intent("忠实总结、原文细节都要保留"), "synthesis")

    def test_segment_local_beats_summary(self):
        # 逐字/翻译 是最忠实的意图：哪怕句尾捎带"简要总结"，也以逐段忠实为准
        self.assertEqual(D.classify_doc_intent("逐字翻译，并附一句简要总结"), "segment_local")

    def test_plain(self):
        for s in ["看看这个文档", "这是什么", "帮我看下这份资料", ""]:
            self.assertEqual(D.classify_doc_intent(s), "plain", s)


class TestChunkKeepsAll(unittest.TestCase):
    """分段不能丢字（无论有没有标点）——这是"忠实/绝不丢内容"的底座。"""

    def test_sentence_pack_no_loss(self):
        text = "甲乙丙。" * (D.CHUNK_CHARS * 5 // 2 // 4 + 1)  # 按 CHUNK_CHARS 撑到 ~2.5 块，远超单块
        self.assertGreater(len(text), D.CHUNK_CHARS)
        chunks = D._chunk(text, D.CHUNK_CHARS)
        self.assertGreater(len(chunks), 1)
        self.assertTrue(all(len(c) <= int(D.CHUNK_CHARS * 1.6) for c in chunks))
        self.assertEqual("".join(chunks), text)  # 一字不丢

    def test_no_punctuation_hard_split(self):
        size = 7000
        text = "x" * (size * 2 + 5)  # 无任何句末标点 → 必须硬切，绝不无限长
        chunks = D._chunk(text, size)
        self.assertGreaterEqual(len(chunks), 2)
        self.assertTrue(all(len(c) <= int(size * 1.6) for c in chunks))
        self.assertEqual("".join(chunks), text)  # 硬切也一字不丢


class _CondenseBase(unittest.TestCase):
    """共用：用桩替掉 digest._complete（记录每次用的 system 提示词、绝不真连模型）。"""

    def setUp(self):
        self.systems = []
        self._orig = D._complete

        def fake_complete(provider, system, user, timeout=150):
            self.systems.append(system)
            return "（已提炼的要点）"

        D._complete = fake_complete
        self.providers = [{"baseURL": "http://x", "model": "m"}]
        # 受管根指向临时目录：segment_local 超长会把原文落盘，绝不污染真实受管根（测试要 hermetic）。
        self._root = tempfile.mkdtemp(prefix="owlagent_digest_test_")
        self._orig_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._root

    def tearDown(self):
        D._complete = self._orig
        if self._orig_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._orig_root
        shutil.rmtree(self._root, ignore_errors=True)

    def _msgs(self, content, name, text):
        return [{"role": "user", "content": content, "files": [{"name": name, "text": text}]}]


class TestCondenseRouting(_CondenseBase):
    def test_synthesis_uses_faithful_and_wraps_detail(self):
        msgs = self._msgs("据这份手册做一套PPT", "手册", "甲" * 200000)  # >150000 → 必须压
        D.condense_media(self.providers, msgs)
        self.assertIn(D._FAITHFUL_MAP_SYS, self.systems)     # 走高保真提炼
        self.assertIn(D._FAITHFUL_REDUCE_SYS, self.systems)
        self.assertNotIn(D._MAP_SYS, self.systems)           # 绝不用"会议纪要"口径
        self.assertTrue(msgs[0]["files"][0]["text"].startswith("［「手册」详细要点"))

    def test_segment_local_huge_stashes_to_transform(self):
        # 逐字/翻译/校对/润色 + 超长 → **绝不压缩**：完整落盘 + 把附件改写成指针、改走 transform_document（绝不缩水）
        original = "甲乙丙。" * 50000  # 200000 字 > 150000 阈值
        msgs = self._msgs("把这份文档逐字翻译成英文", "合同", original)
        D.condense_media(self.providers, msgs)
        self.assertEqual(self.systems, [])  # 根本没调模型压缩（绝不把要逐字翻译的整本压成 digest）
        new = msgs[0]["files"][0]["text"]
        self.assertIn("transform_document", new)  # 指针明确叫模型改走整本全文工具
        self.assertIn("source_path", new)
        # 落盘文件确实在临时受管根下、内容＝完整原文（一字不缩水），且指针里给的就是这个文件
        stashed = glob.glob(os.path.join(os.path.realpath(self._root), "_pending_fulltext", "*.txt"))
        self.assertEqual(len(stashed), 1)
        self.assertIn(os.path.basename(stashed[0]), new)
        with open(stashed[0], encoding="utf-8") as fh:
            self.assertEqual(fh.read(), original)

    def test_segment_local_stash_failure_falls_back_to_compress(self):
        # 落盘失败（磁盘满/权限等极少见）→ 跌回高保真压缩兜底，绝不更差、绝不丢内容（仍出"详细要点"压缩稿）
        orig_stash = D._stash_fulltext
        D._stash_fulltext = lambda name, text: None
        try:
            msgs = self._msgs("把这份逐字翻译成英文", "合同", "甲" * 200000)
            D.condense_media(self.providers, msgs)
        finally:
            D._stash_fulltext = orig_stash
        self.assertIn(D._FAITHFUL_MAP_SYS, self.systems)  # 跌回高保真压缩（绝不"会议纪要"口径）
        self.assertNotIn(D._MAP_SYS, self.systems)
        self.assertTrue(msgs[0]["files"][0]["text"].startswith("［「合同」详细要点"))

    def test_segment_local_multi_file_each_stashed(self):
        # 一条消息里同时上传多份超长原文要逐字翻译 → 每一份都各自落盘、各留各的指针，绝不漏处理、绝不互相覆盖
        a, b = "甲乙丙。" * 50000, "丁戊己。" * 50000  # 各 200000 字 > 150000，且内容不同 → 两个落点
        msgs = [{"role": "user", "content": "把这两份文档逐字翻译成英文",
                 "files": [{"name": "合同A", "text": a}, {"name": "合同B", "text": b}]}]
        D.condense_media(self.providers, msgs)
        self.assertEqual(self.systems, [])  # 两份都没被压缩（绝不把要逐字翻译的整本压成 digest）
        ta, tb = msgs[0]["files"][0]["text"], msgs[0]["files"][1]["text"]
        for t in (ta, tb):
            self.assertIn("transform_document", t)  # 各自都拿到改走整本全文工具的指针
            self.assertIn("source_path", t)
        # 落盘两个不同文件，且各自的指针指向各自那份（绝不张冠李戴）
        stashed = glob.glob(os.path.join(os.path.realpath(self._root), "_pending_fulltext", "*.txt"))
        self.assertEqual(len(stashed), 2)
        by_content = {}
        for p in stashed:
            with open(p, encoding="utf-8") as fh:
                by_content[fh.read()] = os.path.basename(p)
        self.assertEqual(set(by_content), {a, b})  # 两份原文都各自一字不缩水地落了盘
        self.assertIn(by_content[a], ta)
        self.assertIn(by_content[b], tb)

    def test_summary_uses_minutes_prompt(self):
        # 明确要"总结" → summary 口径，阈值 PER_FILE_CHARS；按常量动态撑过它才会触发压缩。
        msgs = self._msgs("总结一下这份资料", "资料X", "甲" * (D.PER_FILE_CHARS + 6000))
        D.condense_media(self.providers, msgs)
        self.assertIn(D._MAP_SYS, self.systems)              # 明确要总结 → 会议纪要口径
        self.assertNotIn(D._FAITHFUL_MAP_SYS, self.systems)
        self.assertTrue(msgs[0]["files"][0]["text"].startswith("［「资料X」内容纪要"))

    def test_under_threshold_untouched(self):
        original = "甲" * 1000
        msgs = self._msgs("据这份做PPT", "小文档", original)  # <150000 → 全量过、绝不压
        D.condense_media(self.providers, msgs)
        self.assertEqual(self.systems, [])                   # 根本没调模型
        self.assertEqual(msgs[0]["files"][0]["text"], original)  # 原文一字不动

    def test_plain_threshold_between(self):
        # 拿不准（plain）：阈值 = max(PER_FILE_CHARS, 48000)——阈值内全量过、超过才高保真提炼。
        # 按常量动态取「阈值内 / 阈值外」两点，随常量调大而水涨船高、绝不因调参失效。
        thr = max(D.PER_FILE_CHARS, 48000)
        under, over = thr - 8000, thr + 8000
        small = self._msgs("看看这个文档", "甲", "甲" * under)
        D.condense_media(self.providers, small)
        self.assertEqual(small[0]["files"][0]["text"], "甲" * under)  # 阈值内不动
        big = self._msgs("看看这个文档", "乙", "甲" * over)
        D.condense_media(self.providers, big)
        self.assertIn(D._FAITHFUL_MAP_SYS, self.systems)
        self.assertTrue(big[0]["files"][0]["text"].startswith("［「乙」详细要点"))


class TestCondenseNeverDestroys(_CondenseBase):
    """归纳失败/没模型 → 绝不动原文（铁律：最坏退回"可能溢出"，但绝不因归纳本身丢内容）。"""

    def test_model_failure_keeps_original(self):
        def boom(provider, system, user, timeout=150):
            raise RuntimeError("模型挂了")

        D._complete = boom
        original = "甲" * 200000
        msgs = self._msgs("据这份做PPT", "手册", original)
        D.condense_media(self.providers, msgs)
        self.assertEqual(msgs[0]["files"][0]["text"], original)  # 失败 → 原文一字不动

    def test_no_providers_noop(self):
        original = "甲" * 200000
        msgs = self._msgs("据这份做PPT", "手册", original)
        D.condense_media([], msgs)
        self.assertEqual(msgs[0]["files"][0]["text"], original)


class TestCondenseCachesAcrossTurns(_CondenseBase):
    """用户 2026-07-12 体验坑：同一对话窗口里做多步任务，第一步做完，第二步基于第一步结果继续时，
    AI 会把第一步已经提炼过的**同一份附件**从头「再分段提炼一遍」——前端每轮把上一轮的附件原文又发一遍，
    引擎每轮无记忆地从头 map-reduce，屏幕上重播"正在分段提炼…共N段"＝看起来在重做第一步、还白烧模型调用。
    根治＝按「原文＋提炼口径」把提炼结果落盘缓存：第二轮命中缓存直接沿用，一次模型都不再调、不再重播分段提炼。
    只缓存成功结果、失败不落盘（下轮照常重试）；换了口径（这轮总结、上轮忠实提炼）缓存键不同、自然分开互不串味。
    受管根指向临时目录（_CondenseBase 已设 OWLAGENT_FS_ROOT）→ 缓存落临时区、不污染真受管根。"""

    def test_same_attachment_second_turn_hits_cache(self):
        text = "甲" * 200000  # >150000 → synthesis（做PPT）口径必压
        # 第一轮：真正分段提炼（确实调了若干次模型）
        msgs1 = self._msgs("据这份手册做一套PPT", "手册", text)
        D.condense_media(self.providers, msgs1)
        first_calls = len(self.systems)
        self.assertGreater(first_calls, 0)  # 第一轮确实真提炼了（有模型调用）
        out1 = msgs1[0]["files"][0]["text"]
        self.assertTrue(out1.startswith("［「手册」详细要点"))
        # 第二轮：同一份原文、同一提炼口径（还是做PPT）→ 必须命中缓存，一次模型都不再调（没重做第一步）
        status = []
        msgs2 = self._msgs("据这份手册做一套PPT", "手册", text)
        D.condense_media(self.providers, msgs2, status_cb=status.append)
        self.assertEqual(len(self.systems), first_calls)  # 没有任何新的模型调用（第一步没被重做）
        self.assertFalse(any("正在分段提炼" in s for s in status))  # 屏幕上不再重播分段提炼
        self.assertTrue(any("沿用" in s for s in status))           # 而是明确告知"沿用上一步已提炼的内容"
        self.assertEqual(msgs2[0]["files"][0]["text"], out1)         # 两轮提炼稿逐字一致（沿用第一轮·零回归）

    def test_different_kou_jing_not_cross_contaminated(self):
        text = "甲" * 200000
        # 第一轮：做PPT → 高保真忠实提炼口径，落一份缓存
        msgs1 = self._msgs("据这份手册做一套PPT", "手册", text)
        D.condense_media(self.providers, msgs1)
        after_first = len(self.systems)
        # 第二轮：明确要"总结成纪要" → 会议纪要口径，缓存键不同 → 该真重新提炼（绝不拿高保真结果冒充总结）
        msgs2 = self._msgs("把这份手册总结成纪要", "手册", text)
        D.condense_media(self.providers, msgs2)
        self.assertGreater(len(self.systems), after_first)  # 换了口径 → 确实又真提炼了一次
        self.assertIn(D._MAP_SYS, self.systems)             # 第二轮用的是会议纪要口径
        self.assertTrue(msgs2[0]["files"][0]["text"].startswith("［「手册」内容纪要"))

    def test_cache_survives_fresh_process(self):
        # 引擎是「每轮一个全新子进程」——缓存必须是**磁盘**级的才顶用：
        # 清掉进程内 prune 标记、并确认命中来自磁盘文件（而非任何内存态），模拟"换了一轮、新进程"仍命中。
        text = "甲" * 200000
        msgs1 = self._msgs("据这份手册做一套PPT", "手册", text)
        D.condense_media(self.providers, msgs1)
        calls_after_first = len(self.systems)
        cached_files = glob.glob(os.path.join(os.path.realpath(self._root), "_digest_cache", "*.txt"))
        self.assertEqual(len(cached_files), 1)  # 提炼结果确实落到了磁盘缓存
        D._DIGEST_PRUNED = False  # 模拟全新子进程（进程内一次性标记复位）
        msgs2 = self._msgs("据这份手册做一套PPT", "手册", text)
        D.condense_media(self.providers, msgs2)
        self.assertEqual(len(self.systems), calls_after_first)  # 新"进程"仍命中磁盘缓存、不重做


class TestStashFulltext(unittest.TestCase):
    """segment_local 超长原文落盘助手：完整保存、幂等、内容不同则路径不同、源名清洗——
    供 transform_document 经 source_path 整本读回逐段全文处理（绝不缩水）。受管根指向临时目录、不污染真受管根。"""

    def setUp(self):
        self._root = tempfile.mkdtemp(prefix="owlagent_stash_test_")
        self._orig_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._root

    def tearDown(self):
        if self._orig_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._orig_root
        shutil.rmtree(self._root, ignore_errors=True)

    def test_roundtrip_full_content(self):
        text = "甲乙丙。" * 50000
        p = D._stash_fulltext("合同", text)
        self.assertTrue(p and os.path.isfile(p))
        with open(p, encoding="utf-8") as fh:
            self.assertEqual(fh.read(), text)  # 落盘内容＝完整原文，一字不缩水

    def test_idempotent_same_content(self):
        text = "重复上传的同一份。" * 1000
        p1 = D._stash_fulltext("资料", text)
        p2 = D._stash_fulltext("资料", text)
        self.assertEqual(p1, p2)  # 同名同内容 → 同一落点，绝不堆副本（幂等）

    def test_different_content_different_path(self):
        p1 = D._stash_fulltext("资料", "内容甲")
        p2 = D._stash_fulltext("资料", "内容乙")
        self.assertNotEqual(p1, p2)  # 内容不同 → 路径不同，互不覆盖

    def test_unsafe_name_sanitized(self):
        # 源名带路径分隔符/空格 → 落点文件名被清洗成安全名（防越出待处理区），仍能落盘
        p = D._stash_fulltext("合同 v2/草稿\\终版", "x" * 10)
        self.assertTrue(p and os.path.isfile(p))
        base = os.path.basename(p)
        self.assertNotIn("/", base)
        self.assertNotIn("\\", base)


class TestCompleteDispatch(unittest.TestCase):
    """「选哪个模型就调哪个」的派发铁律：_complete 必须按 provider.type 把活交给对的实现。
    尤其 anthropic（API key）要走 _complete_anthropic（Anthropic Messages 接口），
    绝不能再被当成 OpenAI 式去敲 /chat/completions——那会必败 → _summarize 静默退到回退链下一个有 baseURL 的模型
    （如 DeepSeek），造成「选了 Claude，却全程在用别家、还按别家计费」（用户 2026-06-20 实机踩到、已查实根因）。"""

    def setUp(self):
        self._orig = (D._complete_openai, D._complete_anthropic)
        D._complete_openai = lambda p, s, u, t: "openai"
        D._complete_anthropic = lambda p, s, u, t: "anthropic"

    def tearDown(self):
        D._complete_openai, D._complete_anthropic = self._orig

    def test_anthropic_apikey_goes_anthropic(self):
        self.assertEqual(D._complete({"type": "anthropic"}, "s", "u"), "anthropic")

    def test_openai_compatible_goes_openai(self):
        self.assertEqual(D._complete({"type": "openai-compatible"}, "s", "u"), "openai")

    def test_unknown_type_falls_to_openai(self):
        self.assertEqual(D._complete({"type": "ollama"}, "s", "u"), "openai")


class _FakeResp:
    """假 SSE 响应：可作上下文管理器、按行 yield bytes（喂给 _complete_anthropic 的流式读取）。"""

    def __init__(self, lines):
        self._lines = lines

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def __iter__(self):
        return iter(self._lines)


class TestAnthropicComplete(unittest.TestCase):
    """钉死 _complete_anthropic 真把请求发到 Anthropic Messages 接口（/messages）、用对鉴权：
    API key（anthropic）＝x-api-key。并能从 content_block_delta 的 text_delta 流式拼回正文。
    用假 opener 拦下请求、不连任何网络——直接拦住「又把 Claude 当 OpenAI 去敲 /chat/completions」的回潮。"""

    def _run(self, provider):
        sink = {}

        def fake_opener(_url):
            class _O:
                def open(self, req, timeout=None):
                    sink["url"] = req.full_url
                    sink["headers"] = {k.lower(): v for k, v in req.headers.items()}
                    sink["body_raw"] = req.data
                    return _FakeResp([
                        b'event: content_block_delta\n',
                        b'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"\xe4\xbd\xa0\xe5\xa5\xbd"}}\n',
                        b'data: {"type":"message_stop"}\n',
                    ])
            return _O()

        orig = D.build_opener
        D.build_opener = fake_opener
        try:
            out = D._complete_anthropic(provider, "你是简洁助手", "在线吗", 30)
        finally:
            D.build_opener = orig
        return out, sink

    def test_apikey_hits_messages_with_x_api_key(self):
        out, sink = self._run({
            "type": "anthropic", "baseURL": "https://api.anthropic.com/v1",
            "model": "claude-sonnet-4-6", "apiKey": "KEY123",
        })
        self.assertEqual(out, "你好")  # text_delta 流式拼回正文
        self.assertTrue(sink["url"].endswith("/messages"), sink["url"])
        self.assertNotIn("chat/completions", sink["url"])  # 绝不再走 OpenAI 式端点
        self.assertEqual(sink["headers"].get("x-api-key"), "KEY123")
        self.assertNotIn("authorization", sink["headers"])  # API key 不用 Bearer
        # C16：提炼通道**不打**缓存断点——它自己组 body、不走 anthropic_chat.send；
        #   一次性短调用给它建缓存是白付写入费（写入按倍率计价），这层隔离本就存在，这条钉死它不被后人顺手打破。
        self.assertNotIn(b"cache_control", sink["body_raw"])


class TestIsRateLimited(unittest.TestCase):
    """限流/额度识别——决定「该守在你选的模型上等一等重试」还是「当真故障切走」。
    识别准了，甲方案才不会把真故障误当限流空转、也不会把限流误当真故障偷偷换别家计费。"""

    def test_http_429_and_529_are_ratelimited(self):
        with urllib.error.HTTPError("u", 429, "Too Many Requests", {}, None) as e:
            self.assertTrue(D._is_rate_limited(e))
        with urllib.error.HTTPError("u", 529, "Overloaded", {}, None) as e:
            self.assertTrue(D._is_rate_limited(e))  # Anthropic 过载

    def test_quota_keywords_are_ratelimited(self):
        for e in [RuntimeError("rate limit exceeded"), RuntimeError("usage limit reached"),
                  RuntimeError("insufficient quota"), RuntimeError("额度不足"),
                  RuntimeError("配额已用满"), RuntimeError("Overloaded")]:
            self.assertTrue(D._is_rate_limited(e), e)

    def test_other_errors_are_not_ratelimited(self):
        with urllib.error.HTTPError("u", 404, "Not Found", {}, None) as e:
            self.assertFalse(D._is_rate_limited(e))
        with urllib.error.HTTPError("u", 400, "Bad Request", {}, None) as e:
            self.assertFalse(D._is_rate_limited(e))
        with urllib.error.HTTPError("u", 500, "Server Error", {}, None) as e:
            self.assertFalse(D._is_rate_limited(e))
        self.assertFalse(D._is_rate_limited(ValueError("connection reset by peer")))


class TestSummarizeStickToSelected(unittest.TestCase):
    """甲方案（用户 2026-06-20 拍板，针对那笔 ¥23.9 DeepSeek 计费）：
    你选的那个模型（providers 排第一）撞限流/额度时——守着它退避重试、把「正在等配额」播报出来，
    **绝不偷偷换别家计费**（病根：digest 原先静默滑到 DeepSeek、还按 DeepSeek 计费）；
    只有它发生「非限流真故障」才退到备用模型（保留原有健壮性）。配额中途回来则仍落在你选的模型上。"""

    def setUp(self):
        self._orig_complete = D._complete
        self._orig = (D._RL_MAX_TRIES, D._RL_BACKOFF_BASE, D._RL_BACKOFF_CAP)
        D._RL_MAX_TRIES = 4
        D._RL_BACKOFF_BASE = 0.0   # 退避置 0 → time.sleep(0) 瞬时，测试不真等
        D._RL_BACKOFF_CAP = 0.0
        # 排第一＝你选的 Claude；第二＝DeepSeek（病根里被悄悄顶上去计费的那个）
        self.provs = [{"baseURL": "b1", "model": "claude", "type": "anthropic"},
                      {"baseURL": "b2", "model": "deepseek", "type": "openai-compatible"}]

    def tearDown(self):
        D._complete = self._orig_complete
        D._RL_MAX_TRIES, D._RL_BACKOFF_BASE, D._RL_BACKOFF_CAP = self._orig

    def test_primary_ratelimit_never_switches_and_warns(self):
        calls = []

        def fake(provider, system, user, timeout=150):
            calls.append(provider["model"])
            raise urllib.error.HTTPError("u", 429, "Too Many Requests", {}, None)

        D._complete = fake
        msgs = []
        out = D._summarize(self.provs, "s", "u", status_cb=msgs.append)
        self.assertIsNone(out)                           # 限流熬到预算耗尽 → 这一段宁缺
        self.assertEqual(set(calls), {"claude"})         # 自始至终只敲你选的 claude
        self.assertNotIn("deepseek", calls)              # 绝不偷偷换到 DeepSeek（核心铁律）
        self.assertEqual(calls.count("claude"), 4)       # 守着主模型重试满预算（_RL_MAX_TRIES=4）
        self.assertTrue(any(("等配额" in m or "用量上限" in m) for m in msgs))  # 状态明示"正在等配额"
        self.assertTrue(any("绝不" in m for m in msgs))   # 明说不换别家

    def test_primary_ratelimit_recovers_stays_on_selected(self):
        seq = {"n": 0}

        def fake(provider, system, user, timeout=150):
            if provider["model"] == "claude":
                seq["n"] += 1
                if seq["n"] < 3:
                    raise urllib.error.HTTPError("u", 429, "Too Many Requests", {}, None)
                return "CLAUDE_OK"
            return "DEEPSEEK_ANSWER"

        D._complete = fake
        out = D._summarize(self.provs, "s", "u")
        self.assertEqual(out, "CLAUDE_OK")               # 配额回来 → 仍落在你选的模型，绝不是 DeepSeek

    def test_primary_hard_error_falls_back_to_backup(self):
        calls = []

        def fake(provider, system, user, timeout=150):
            calls.append(provider["model"])
            if provider["model"] == "claude":
                raise ValueError("connection reset by peer")   # 非限流真故障
            return "DEEPSEEK_ANSWER"

        D._complete = fake
        out = D._summarize(self.provs, "s", "u")
        self.assertEqual(out, "DEEPSEEK_ANSWER")         # 真故障 → 备用兜底（健壮性保留）
        self.assertEqual(calls, ["claude", "deepseek"])  # 主模型只试一次（不把真故障当限流空转）即退备用


class TestSplitDataUrl(unittest.TestCase):
    """`_split_data_url` 是喂给 Claude / Anthropic 看图通道的 data URL 解析器：
    把 `data:image/png;base64,XXXX` 拆成 (media_type, base64)。它若悄悄出错，
    扫描件 OCR 的图就会被静默丢掉（识图通道拿不到图）——纯函数，钉死边界。"""

    def test_valid_png(self):
        self.assertEqual(D._split_data_url("data:image/png;base64,QUJD"), ("image/png", "QUJD"))

    def test_valid_jpeg_keeps_media_type(self):
        # 不同图片类型要如实带回各自 media_type，别一律当 png（Anthropic 通道按它定 media_type）
        self.assertEqual(D._split_data_url("data:image/jpeg;base64,/9j/4AAQ"), ("image/jpeg", "/9j/4AAQ"))

    def test_missing_media_defaults_to_png(self):
        # `data:;base64,...` 没写类型 → 兜底当 image/png，绝不返回空类型让下游崩
        self.assertEqual(D._split_data_url("data:;base64,QUJD"), ("image/png", "QUJD"))

    def test_payload_whitespace_stripped(self):
        self.assertEqual(D._split_data_url("data:image/png;base64,  QUJD  "), ("image/png", "QUJD"))

    def test_not_base64_data_url_rejected(self):
        # 没有 `;base64` 段（明文 data URL）→ (None, None)，由各通道自行决定，绝不当 base64 误发
        self.assertEqual(D._split_data_url("data:image/png,rawnotbase64"), (None, None))

    def test_empty_payload_rejected(self):
        self.assertEqual(D._split_data_url("data:image/png;base64,"), (None, None))

    def test_http_url_rejected(self):
        # http(s) 链接不是 base64 data URL → (None, None)，绝不冒充内嵌图
        self.assertEqual(D._split_data_url("http://example.com/a.png"), (None, None))

    def test_empty_and_none_and_nonstr_rejected(self):
        for bad in ("", None, 123, b"data:image/png;base64,QUJD", "data:"):
            self.assertEqual(D._split_data_url(bad), (None, None), bad)


class TestFatalModelDeadline(unittest.TestCase):
    def test_deadline_requires_process_restart_instead_of_ordinary_timeout(self):
        gate = threading.Event()
        started = time.monotonic()
        with self.assertRaises(D.FatalModelTimeout) as ctx:
            D._call_with_deadline(lambda: gate.wait(5), deadline_s=0.02)
        self.assertLess(time.monotonic() - started, 0.5)
        self.assertTrue(ctx.exception.process_restart_required)
        self.assertIsInstance(ctx.exception, Exception)
        gate.set()

    def test_fatal_summarize_does_not_fall_back_to_another_model(self):
        providers = [
            {"baseURL": "https://one.invalid", "model": "one"},
            {"baseURL": "https://two.invalid", "model": "two"},
        ]
        old = D._complete
        calls = []

        def fake(provider, *_args, **_kwargs):
            calls.append(provider["model"])
            if provider["model"] == "one":
                raise D.FatalModelTimeout("timeout")
            return "备用结果"

        D._complete = fake
        try:
            with self.assertRaises(D.FatalModelTimeout):
                D._summarize(providers, "s", "u")
        finally:
            D._complete = old
        self.assertEqual(calls, ["one"], "致命超时须退 75，不能由备用模型接住后继续在本进程跑")


if __name__ == "__main__":
    unittest.main()
