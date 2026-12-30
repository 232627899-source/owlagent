# -*- coding: utf-8 -*-
"""门禁：找客户电话（精准线索决策人）工具的**展示口径**（用户 2026-07-07 两条硬要求）。

要求一：涉及三星 / 二星手机号，星标务必**紧跟在号码后面**（⭐⭐⭐＝三星、⭐⭐＝二星）——
        单条、多条、乃至做表格 / 文档时都要保留，用户据此判断先打哪个号。
要求二：用户看到的「KP」一律改叫「决策人」（KP 是英文简称、用户看不懂）。

这里在**缓存命中**路径上真跑 tool_find_kp_contacts（零 API、零网络）：喂一份含三星手机、二星手机、
无星座机的联系人，钉死——
  ① 三星手机号后紧跟 ⭐⭐⭐、二星手机号后紧跟 ⭐⭐（星标在号码后面）；
  ② 展示文案叫「决策人精准电话」、通篇不出现「KP」；
  ③ 工具**给模型的说明**里也不再有「KP」、且带上「把号码整理进表格/文档也要保留星标」的硬指令。

★ T124（2026-09-05）另钉三件（各自独立验收，全部离线零网络）：
  a) **名单台账**——117 家名单中断再续 0 重复查询、台账行数=名单数、结果表永远覆盖整份名单；
  b) **负缓存**——「没搜到」的 24 小时内 0 次 API，但 24 小时后自动回落真查、refresh=true 立刻绕过（绝不永久封死）；
  c) **凭据错误分清**——401/402/403/429/200-空 五种响应五种回执且前四种**不含**「没搜到」误导；
     批量 50 家全 401 → 实际请求 ≤3 次；50 家全 429（限流）→ **照样逐家查完、绝不中止**（铁律 0：非凭据错不砍能力）。
"""
import json
import os
import shutil
import tempfile
import time
import unittest
from unittest import mock

from owlagent_engine import jingxiansuo, leadledger, tools


def _text_of(res):
    """工具返回可能是 str（零计费）或 {'text','side'}（有计费）——统一取正文。"""
    return res if isinstance(res, str) else res["text"]


def _first_table_rows(text):
    """取第一张「公司 | 老板/决策人电话」表的数据行（不含表头与分隔行）。"""
    lines = text.splitlines()
    i = lines.index("| 公司 | 老板/决策人电话 |")
    rows = []
    for ln in lines[i + 2:]:
        if not ln.startswith("|"):
            break
        rows.append(ln)
    return rows


class TestKpContactsDisplay(unittest.TestCase):
    CO = "测试机器人科技有限公司"

    def setUp(self):
        # 造一份「查询缓存」文件，让工具走缓存命中路径 → 不调外部接口、纯测展示口径。
        self._fd, self._path = tempfile.mkstemp(suffix=".json")
        os.close(self._fd)
        cache = {
            "users": {
                "u": [
                    {
                        "key": "kp:" + self.CO,
                        "data": {
                            "name": self.CO,
                            "contacts": [
                                {"person": "张总", "position": "董事长", "detail": "13800138000",
                                 "marks": ["三星", "活跃号"], "from": "工商登记"},
                                {"person": "李经理", "position": "销售总监", "detail": "13911112222",
                                 "marks": ["二星"], "from": "企业名录"},
                                {"person": "前台", "position": "", "detail": "010-88886666",
                                 "marks": [], "from": ""},
                            ],
                        },
                    }
                ]
            }
        }
        with open(self._path, "w", encoding="utf-8") as f:
            json.dump(cache, f, ensure_ascii=False)
        self._saved_ctx = tools._BIGDATA_CTX
        tools._BIGDATA_CTX = {
            "base": "https://example.invalid",  # 命中缓存不会用到；真用到就会连不上（证明没走 API）
            "appId": "x", "secret": "y",
            "cacheFile": self._path, "username": "u",
        }

    def tearDown(self):
        tools._BIGDATA_CTX = self._saved_ctx
        try:
            os.unlink(self._path)
        except OSError:
            pass

    def test_star_marks_follow_the_number(self):
        """要求一：三星手机号后紧跟 ⭐⭐⭐、二星手机号后紧跟 ⭐⭐（星标就在号码后面）。"""
        out = tools.tool_find_kp_contacts({"company": self.CO})
        self.assertIsInstance(out, str)  # 缓存命中不计费 → 直接返回字符串
        self.assertIn("13800138000 ⭐⭐⭐", out)  # 三星手机号，三颗星紧跟其后
        self.assertIn("13911112222 ⭐⭐", out)     # 二星手机号，两颗星紧跟其后
        # 二星那颗别被误标成三星（保证 ⭐⭐ 后面不是又一颗 ⭐）
        self.assertNotIn("13911112222 ⭐⭐⭐", out)

    def test_user_text_says_juecerne_not_kp(self):
        """要求二：用户看到的是「决策人精准电话」，通篇不出现英文「KP」。"""
        out = tools.tool_find_kp_contacts({"company": self.CO})
        self.assertIn("决策人精准电话", out)
        self.assertNotIn("KP", out)

    def test_tool_description_dropped_kp_and_mandates_star_kept(self):
        """给模型的工具说明：不再有「KP」；且明确要求把号码整理进表格 / 文档时保留星标。"""
        desc = tools.TOOLS["find_kp_contacts"]["description"]
        self.assertIn("决策人", desc)
        self.assertNotIn("KP", desc)          # 连模型读的说明里都不留 KP（防它照抄给用户）
        self.assertIn("⭐⭐⭐", desc)           # 星标口径写进说明
        self.assertIn("保留", desc)
        self.assertIn("表格", desc)
        self.assertIn("文档", desc)


class TestKpContactsBatch(unittest.TestCase):
    """★批量找电话（2026-08-30 真机高频任务向导化：「表格里的公司老板电话都找出来放新列」）。
    一次调用逐家查（缓存优先、节流、如实标注），输出按公司逐行的表——星标紧跟号码（与单家同一套铁律）、
    未查到绝不编造。单次上限 50 家（压在 15 分钟看门狗安全线内），更长分批。"""

    CO_A = "甲科技有限公司"
    CO_B = "乙贸易有限公司"

    def setUp(self):
        # T124：批量会往受管根写「名单台账」——每条用例各自隔离一个临时根，用例之间绝不互相污染。
        self._fsroot = tempfile.mkdtemp(prefix="t124_batch_")
        self._saved_fsroot = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._fsroot
        tools.kp_reset_session()  # 会话台账/本轮计数归零（同进程跑多条用例时不串）
        self._fd, self._path = tempfile.mkstemp(suffix=".json")
        os.close(self._fd)
        cache = {
            "users": {
                "u": [
                    {
                        "key": "kp:" + self.CO_A,
                        "data": {
                            "name": self.CO_A,
                            "contacts": [
                                {"person": "王老板", "position": "执行董事", "detail": "13700137000",
                                 "marks": ["三星", "活跃号"], "from": "工商登记"},
                                {"person": "前台", "position": "", "detail": "010-66667777", "marks": [], "from": ""},
                            ],
                        },
                    }
                ]
            }
        }
        with open(self._path, "w", encoding="utf-8") as f:
            json.dump(cache, f, ensure_ascii=False)
        self._saved_ctx = tools._BIGDATA_CTX
        tools._BIGDATA_CTX = {
            "base": "https://example.invalid",
            "appId": "x", "secret": "y",
            "cacheFile": self._path, "username": "u",
        }

    def tearDown(self):
        tools._BIGDATA_CTX = self._saved_ctx
        tools.kp_reset_session()
        if self._saved_fsroot is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._saved_fsroot
        shutil.rmtree(self._fsroot, ignore_errors=True)
        try:
            os.unlink(self._path)
        except OSError:
            pass

    def test_batch_table_stars_and_honest_miss(self):
        # 甲命中缓存；乙在传输层模拟断网，保留真实的请求构造、重试和失败回执。
        with mock.patch.object(jingxiansuo._DIRECT, "open", side_effect=OSError("离线")) as send, \
                mock.patch.object(jingxiansuo.time, "sleep"):
            res = tools.tool_find_kp_contacts({"companies": [self.CO_A, self.CO_B]})
        self.assertEqual(send.call_count, 3, "未命中只请求乙，首次失败后重试两次")
        for attempt in send.call_args_list:
            self.assertEqual(json.loads(attempt.args[0].data)["keywords"], self.CO_B)
        self.assertIsInstance(res, dict, "有一次计费尝试（乙的 search）→ 应带 side.bigdata")
        text = res["text"]
        self.assertIn("| 公司 | 老板/决策人电话 |", text, "输出是按公司逐行的表")
        self.assertIn("13700137000 ⭐⭐⭐", text, "命中行：星标紧跟号码（铁律与单家同套）")
        self.assertIn("〔手机〕", text, "手机号标注〔手机〕（可直接外呼）")
        self.assertIn(self.CO_A, text)
        self.assertIn("未查到", text, "未命中行必须如实标注")
        self.assertNotIn("13", text.split(self.CO_B)[1][:20].replace("未查到", ""), "乙行绝不能编造号码")
        self.assertIn("命中 1/2", text, "汇总命中数如实")
        self.assertIn("1 家命中缓存", text, "缓存命中如实报（免计费）")

    def test_batch_cap_50_with_full_list_rows(self):
        """单次真查上限仍是 50 家，但**结果表覆盖整份 60 家名单**（没轮到的标「待查」）——
        T124 前这里会把后 10 家静默丢掉、名单里根本不出现（＝丢数据）。节流与查询单元桩掉·秒级。"""
        self._orig_query, self._orig_pace = tools._kp_query, tools._KP_BATCH_PACE_S
        tools._kp_query = lambda cfg, name, refresh=False: (
            name, [{"person": "X", "position": "Y", "detail": "13800138000", "marks": ["三星"], "from": ""}], [], "", ""
        )
        tools._KP_BATCH_PACE_S = 0
        try:
            res = tools.tool_find_kp_contacts({"companies": ["公司%d" % i for i in range(60)]})
            text = _text_of(res)
            self.assertIn("50 家", text, "单次真查上限仍是 50 家")
            self.assertIn("分批", text, "更长名单必须提示分批续做（绝不静默丢）")
            self.assertIn("已查 50/60", text, "回执如实报进度")
            self.assertEqual(text.count("13800138000 ⭐⭐⭐"), 50, "正好 50 行命中（星标紧跟号码）")
            rows = _first_table_rows(text)
            self.assertEqual(len(rows), 60, "★结果表覆盖整份名单——后 10 家绝不静默丢")
            self.assertIn("待查", text, "还没轮到的家如实标「待查」")
            for i in range(60):
                self.assertIn("公司%d " % i, text, "名单里的「公司%d」丢了" % i)
        finally:
            tools._kp_query, tools._KP_BATCH_PACE_S = self._orig_query, self._orig_pace

    def test_batch_receipt_has_round_counter(self):
        """回执附「本轮累计已查 X 家/命中 Y」——模型据此知道查过什么、别再重复调（卡片 c 的口径）。"""
        self._orig_query, self._orig_pace = tools._kp_query, tools._KP_BATCH_PACE_S
        tools._kp_query = lambda cfg, name, refresh=False: (
            name, [{"person": "X", "position": "", "detail": "13800138000", "marks": ["三星"], "from": ""}], [], "", ""
        )
        tools._KP_BATCH_PACE_S = 0
        try:
            text = _text_of(tools.tool_find_kp_contacts({"companies": ["甲", "乙", "丙"]}))
            self.assertIn("本轮累计已查 3 家/命中 3", text)
        finally:
            tools._kp_query, tools._KP_BATCH_PACE_S = self._orig_query, self._orig_pace

    def test_single_company_unchanged(self):
        # 单家路径零回归：companies 不传/只 1 家时走原单家逻辑（缓存命中·无 side）
        res = tools.tool_find_kp_contacts({"company": self.CO_A})
        self.assertIsInstance(res, str, "纯缓存命中单家＝字符串（无计费·零回归）")
        self.assertIn("决策人精准电话", res)
        self.assertIn("13700137000 ⭐⭐⭐", res)

    def test_schema_documents_batch(self):
        # 模型知道的能力等于存在：schema 必须写明 companies 批量参数与「原样整份传 + 自动续做」的口径
        import json as _j
        spec = _j.dumps(tools.tool_specs_openai(), ensure_ascii=False)
        self.assertIn("companies", spec)
        self.assertIn("原样传全量", spec, "长名单该怎么传必须写给模型（model-first）")
        self.assertIn("自动续做", spec, "分批续做的用法必须写给模型（否则模型仍会自己切 50 家一批）")

    def test_schema_documents_refresh(self):
        # T124b 的逃生门要让模型知道：不写进 schema 的能力等于不存在
        import json as _j
        spec = _j.dumps(tools.tool_specs_openai(), ensure_ascii=False)
        self.assertIn("refresh", spec)
        self.assertIn("强制重查", spec)


class _KpCase(unittest.TestCase):
    """T124 b/c 两组用例的公共底座：隔离的受管根 + 空缓存文件 + 可换的假接口（全程零网络）。"""

    CO = "甲科技有限公司"
    CID = "a" * 24  # 形如精准线索 id（_ID_RE 认的十六进制串）

    def setUp(self):
        self._fsroot = tempfile.mkdtemp(prefix="t124_case_")
        self._saved_fsroot = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._fsroot
        tools.kp_reset_session()
        self._fd, self._path = tempfile.mkstemp(suffix=".json")
        os.close(self._fd)
        self._write_cache({})
        self._saved_ctx = tools._BIGDATA_CTX
        tools._BIGDATA_CTX = {
            "base": "https://example.invalid",  # 假接口全打桩；真走网络就会连不上（证明没偷偷发请求）
            "appId": "x", "secret": "y",
            "cacheFile": self._path, "username": "u",
        }
        self._saved_pace = tools._KP_BATCH_PACE_S
        tools._KP_BATCH_PACE_S = 0
        self._saved_search, self._saved_contacts = jingxiansuo.search_company, jingxiansuo.kp_contacts
        self.calls = {"search": 0, "contacts": 0}

    def tearDown(self):
        jingxiansuo.search_company, jingxiansuo.kp_contacts = self._saved_search, self._saved_contacts
        tools._BIGDATA_CTX = self._saved_ctx
        tools._KP_BATCH_PACE_S = self._saved_pace
        tools.kp_reset_session()
        if self._saved_fsroot is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._saved_fsroot
        shutil.rmtree(self._fsroot, ignore_errors=True)
        try:
            os.unlink(self._path)
        except OSError:
            pass

    def _write_cache(self, entries):
        """entries: {key: data} → 写成后端 bigdata-cache.json 的形状。"""
        with open(self._path, "w", encoding="utf-8") as f:
            json.dump({"users": {"u": [{"key": k, "data": v} for k, v in entries.items()]}}, f, ensure_ascii=False)

    def _stub_search(self, ret):
        """ret 可以是固定的 (status, co)，也可以是按调用次序取的序列。"""
        def _fn(name, app_id, secret, base=None):
            i = self.calls["search"]
            self.calls["search"] += 1
            return ret[i] if isinstance(ret, list) else ret
        jingxiansuo.search_company = _fn

    def _stub_contacts(self, ret):
        def _fn(cid, app_id, secret, base=None):
            self.calls["contacts"] += 1
            return ret
        jingxiansuo.kp_contacts = _fn


class TestKpFailureKinds(_KpCase):
    """T124c：查不到要**分清真因**——密钥无效 / 令牌过期 / 额度限流 / 连不上 / 真没这家，五种五种说法。
    最要命的是别把「凭据出问题」说成「没搜到这家公司」——那会让用户以为客户根本不存在、白丢一批线索。"""

    def test_five_error_codes_five_texts(self):
        self._stub_search([(401, None), (402, None), (403, None), (429, None), (200, None)])
        outs = [_text_of(tools.tool_find_kp_contacts({"company": "公司%d" % i})) for i in range(5)]
        self.assertEqual(len(set(outs)), 5, "五种响应必须五种回执，不许一律「查询失败」")
        for i, t in enumerate(outs[:4]):
            self.assertNotIn("没搜到", t, "第 %d 段是查不成、不是没这家公司——绝不能误导" % (i + 1))
            self.assertIn("不是「查不到这家公司」", t)
            self.assertIn("AI大数据", t, "要指路去检查配置")
            self.assertIn("web_search", t, "非凭据类也仍保留联网搜的出路（绝不砍兜底能力）")
        self.assertIn("密钥无效或无权限", outs[0])
        self.assertIn("授权令牌已过期", outs[1])
        self.assertIn("密钥无效或无权限", outs[2])
        self.assertIn("额度不足或被限流", outs[3])
        self.assertIn("没搜到", outs[4])   # ★只有 200＋零记录才说没搜到
        self.assertIn("web_search", outs[4])

    def test_batch_401_stops_within_3_requests(self):
        """50 家全 401：只有凭据类错才连击中止——实际请求 ≤3 次，且名单 50 行一家不丢。"""
        self._stub_search((401, None))
        text = _text_of(tools.tool_find_kp_contacts({"companies": ["公司%d" % i for i in range(50)]}))
        self.assertLessEqual(self.calls["search"], 3, "凭据失效再查下去也是白花时间")
        self.assertIn("已中止", text)
        self.assertIn("密钥无效或无权限", text, "汇总要报真因（凭据失效）")
        self.assertEqual(len(_first_table_rows(text)), 50, "中止也照样把整份名单列出来（其余标待查）")

    def test_batch_429_does_not_abort(self):
        """10 家全 429（限流）：退避但**绝不中止**——一遇限流就废掉整批＝把本来能查完的活砍了（铁律 0）。"""
        self._stub_search((429, None))
        text = _text_of(tools.tool_find_kp_contacts({"companies": ["公司%d" % i for i in range(10)]}))
        self.assertEqual(self.calls["search"], 10, "限流要逐家查完，不许中止")
        self.assertNotIn("已中止", text)
        self.assertIn("额度不足或被限流", text)

    def test_contacts_error_is_not_reported_as_no_phone(self):
        """搜到了公司但拉联系人失败：说「没查成」，绝不说成「这家没有可用电话」（两回事）。"""
        self._stub_search((200, {"id": self.CID, "name": self.CO}))
        self._stub_contacts((500, []))
        t = _text_of(tools.tool_find_kp_contacts({"company": self.CO}))
        self.assertIn("服务端异常", t)
        self.assertNotIn("没有可展示的电话", t)


class TestKpNegativeCache(_KpCase):
    """T124b：查过确实没有的短期别重复查——但**绝不能把「这次出错」当成「查过没有」**，
    也绝不能永久封死（公司后来上了库还得追得回）。"""

    def test_same_company_thrice_bills_once(self):
        """同会话对同一家调 3 次 → 只计费 1 次（后两次零 side、零 API）。"""
        self._stub_search((200, {"id": self.CID, "name": self.CO}))
        self._stub_contacts((200, [{"person": "王老板", "position": "执行董事", "detail": "13700137000",
                                    "marks": ["三星"], "from": "工商登记"}]))
        outs = [tools.tool_find_kp_contacts({"company": self.CO}) for _ in range(3)]
        self.assertEqual((self.calls["search"], self.calls["contacts"]), (1, 1), "同会话重复查绝不重复计费")
        self.assertIsInstance(outs[0], dict, "第 1 次真查 → 带 side 记账")
        for o in outs[1:]:
            self.assertIsInstance(o, str, "第 2/3 次零计费 → 不带 side")
            self.assertIn("13700137000", o, "零计费不等于零结果，照样给号码")

    def test_miss_negative_cache_zero_api_second_time(self):
        """「没搜到」要写负缓存；第 2 次（换轮后）0 次 API、回执如实说是缓存。"""
        self._stub_search((200, None))
        res = tools.tool_find_kp_contacts({"company": self.CO})
        miss = [c for c in res["side"]["bigdata"] if c.get("cacheType") == "miss"]
        self.assertEqual(len(miss), 1, "200＋零记录要写一条负缓存")
        data = miss[0]["cacheData"]
        self.assertTrue(data["miss"])
        self.assertEqual(data["contacts"], [])
        self.assertIsInstance(data["at"], int)
        self._write_cache({"kp:" + self.CO: data})  # 模拟后端 cacheSet 把它落盘
        tools.kp_reset_session()                     # 换一轮对话（会话台账清空）
        self.calls["search"] = 0
        t = _text_of(tools.tool_find_kp_contacts({"company": self.CO}))
        self.assertEqual(self.calls["search"], 0, "24 小时内不再重复花钱去查")
        self.assertIn("上次也未查到", t)
        self.assertIn("web_search", t, "逃生门：仍指出可改联网搜")
        self.assertIn("refresh", t, "逃生门：告诉用户怎么强制重查")

    def test_miss_cache_expires_after_24h(self):
        """负缓存**只压 24 小时**：超时自动回落到真查——公司后来上了库还追得回（绝不永久封死）。"""
        stale = {"name": self.CO, "contacts": [], "miss": True, "at": int(time.time()) - 86401}
        self._write_cache({"kp:" + self.CO: stale})
        self._stub_search((200, {"id": self.CID, "name": self.CO}))
        self._stub_contacts((200, [{"person": "王老板", "position": "", "detail": "13700137000", "marks": [], "from": ""}]))
        t = _text_of(tools.tool_find_kp_contacts({"company": self.CO}))
        self.assertEqual(self.calls["search"], 1, "过期的负缓存必须真查一次")
        self.assertIn("13700137000", t)

    def test_refresh_bypasses_negative_cache(self):
        """refresh=true：一句「再查一次」就能绕过负缓存与会话台账（用户永远能把优化绕过去）。"""
        fresh = {"name": self.CO, "contacts": [], "miss": True, "at": int(time.time())}
        self._write_cache({"kp:" + self.CO: fresh})
        self._stub_search((200, None))
        tools.tool_find_kp_contacts({"company": self.CO, "refresh": True})
        self.assertEqual(self.calls["search"], 1, "强制重查必须真发请求")

    def test_transient_error_is_never_cached_as_miss(self):
        """★铁律 0：这次网络出错**绝不能**被当成「查过没有」——不写负缓存、也不进会话台账，下次照样真查。"""
        self._stub_search((0, None))
        res = tools.tool_find_kp_contacts({"company": self.CO})
        self.assertEqual([c for c in res["side"]["bigdata"] if c.get("cacheType") == "miss"], [], "出错绝不写负缓存")
        tools.tool_find_kp_contacts({"company": self.CO})
        self.assertEqual(self.calls["search"], 2, "同会话里再问一次照样真查（出错不进会话台账）")


class TestKpLeadLedger(unittest.TestCase):
    """T124a：名单台账——查了哪些、命中哪些、还缺哪些有账可查；中断再续 0 重复查询、名单一家不丢。"""

    def setUp(self):
        self._fsroot = tempfile.mkdtemp(prefix="t124_ledger_")
        self._saved_fsroot = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._fsroot
        tools.kp_reset_session()
        self._saved_ctx, self._saved_query, self._saved_pace = tools._BIGDATA_CTX, tools._kp_query, tools._KP_BATCH_PACE_S
        tools._BIGDATA_CTX = {"base": "https://example.invalid", "appId": "x", "secret": "y"}
        tools._KP_BATCH_PACE_S = 0
        self.asked = []

    def tearDown(self):
        tools._BIGDATA_CTX, tools._kp_query, tools._KP_BATCH_PACE_S = self._saved_ctx, self._saved_query, self._saved_pace
        tools.kp_reset_session()
        if self._saved_fsroot is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._saved_fsroot
        shutil.rmtree(self._fsroot, ignore_errors=True)

    def _stub_query(self, boom_at=None):
        def _fn(cfg, name, refresh=False):
            self.asked.append(name)
            if boom_at is not None and len(self.asked) > boom_at:
                raise RuntimeError("模拟中断（进程被杀 / 断网）")
            return name, [{"person": "老板", "position": "", "detail": "13800138000", "marks": ["三星"], "from": "工商登记"}], [], "", ""
        tools._kp_query = _fn

    def test_117_resume_zero_duplicate(self):
        """117 家名单连调 3 次：唯一公司数 = 117、总查询次数 ≤ 140（每公司调用倍数 ≤1.2×）、
        每次的表都是 117 行、台账文件恰好 117 行。"""
        names = ["公司%03d" % i for i in range(117)]
        self._stub_query()
        for _ in range(3):
            text = _text_of(tools.tool_find_kp_contacts({"companies": names}))
            self.assertEqual(len(_first_table_rows(text)), 117, "每次都要覆盖整份名单")
        self.assertEqual(len(set(self.asked)), 117, "117 家每家都真查到了")
        self.assertLessEqual(len(self.asked), 140, "每公司调用倍数必须 ≤1.2×（0 重复查询）")
        self.assertEqual(len(self.asked), 117, "台账续做＝一家都不重复查")
        path = leadledger.path_for(leadledger.fingerprint(names))
        with open(path, encoding="utf-8") as f:
            self.assertEqual(len([ln for ln in f if ln.strip()]), 117, "台账导出行数 = 名单数")

    def test_ledger_survives_interrupt(self):
        """第 20 家上模拟中断：已查的 19 家留在台账；再调一次同一名单从第 20 家接着做，前 19 家 0 次查询。"""
        names = ["公司%03d" % i for i in range(30)]
        self._stub_query(boom_at=19)
        with self.assertRaises(RuntimeError):
            tools.tool_find_kp_contacts({"companies": names})
        path = leadledger.path_for(leadledger.fingerprint(names))
        with open(path, encoding="utf-8") as f:
            self.assertEqual(len([ln for ln in f if ln.strip()]), 19, "查完一家落一家——被杀也只丢正在查的那家")
        self.asked.clear()
        self._stub_query()
        text = _text_of(tools.tool_find_kp_contacts({"companies": names}))
        self.assertEqual(self.asked, names[19:], "从断点续做：前 19 家一次都不再查")
        self.assertEqual(len(_first_table_rows(text)), 30)

    def test_ledger_retries_error_rows_but_not_hits(self):
        """★铁律 0：出错行下次照样真查（绝不因为写进过台账就当成「查过没有」）；命中行则不重复花钱。"""
        names = ["甲", "乙"]
        fp = leadledger.fingerprint(names)
        leadledger.append(fp, leadledger.make_record("甲", "hit", mobile="13800138000"))
        leadledger.append(fp, leadledger.make_record("乙", "net", note="连不上（未查成）"))
        self._stub_query()
        tools.tool_find_kp_contacts({"companies": names})
        self.assertEqual(self.asked, ["乙"], "只补查出错的那家；已命中的不再计费")

    def test_batch_refresh_requeries_everything(self):
        """refresh=true 在批量里同样是逃生门：整份名单绕过台账重查（用户一句「重新查一遍」就能把优化绕过去）。"""
        names = ["甲", "乙", "丙"]
        fp = leadledger.fingerprint(names)
        for n in names:
            leadledger.append(fp, leadledger.make_record(n, "hit", mobile="13800138000"))
        self._stub_query()
        tools.tool_find_kp_contacts({"companies": names, "refresh": True})
        self.assertEqual(self.asked, names, "强制重查必须整份名单真查一遍")

    def test_batch_max_is_only_raisable(self):
        """OWLAGENT_KP_BATCH_MAX 只上不下：调高生效、调低一律忽略（本来能一次查 50 家，绝不被环境变量砍成 5 家）。"""
        saved = os.environ.get("OWLAGENT_KP_BATCH_MAX")
        try:
            os.environ["OWLAGENT_KP_BATCH_MAX"] = "5"
            self.assertEqual(tools._kp_batch_max(), 50, "调低一律忽略")
            os.environ["OWLAGENT_KP_BATCH_MAX"] = "200"
            self.assertEqual(tools._kp_batch_max(), 200, "调高照办")
            os.environ["OWLAGENT_KP_BATCH_MAX"] = "不是数字"
            self.assertEqual(tools._kp_batch_max(), 50, "填坏了也退回默认，不炸")
        finally:
            if saved is None:
                os.environ.pop("OWLAGENT_KP_BATCH_MAX", None)
            else:
                os.environ["OWLAGENT_KP_BATCH_MAX"] = saved

    def test_batch_second_table_is_fixed_header_excel_ready(self):
        """批量汇总附一张固定表头的可导 Excel 表：手机号第 1 列、行数 = 名单数（与展示表同一份数据）。"""
        names = ["甲公司", "乙公司", "丙公司"]
        self._stub_query()
        text = _text_of(tools.tool_find_kp_contacts({"companies": names}))
        self.assertIn("可直接导出 Excel 的固定表头版", text)
        head = [ln for ln in text.splitlines() if ln.startswith("| 手机 |")]
        self.assertEqual(len(head), 1, "固定表头表的第 1 列必须是「手机」")
        self.assertIn("| 手机 | 公司 | 座机 | 邮箱 | 来源 | 时间 | 状态 |", text)
        idx = text.splitlines().index(head[0])
        body = [ln for ln in text.splitlines()[idx + 2:] if ln.startswith("|")]
        self.assertEqual(len(body), 3)
        self.assertEqual(text.count("13800138000"), 6, "两张表各 3 行、号码都在（同一份数据绝不会对不上）")


if __name__ == "__main__":
    unittest.main()
