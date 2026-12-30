# -*- coding: utf-8 -*-
"""微信资料整理·第③步：把抽出的 markdown 汇编成「知识库」Word（knowledge_base）回归测试。

纯 stdlib unittest（引擎 zero-dep），用记录式假补全 complete_fn 离线跑，不连真模型。
跑法（在 engine/ 目录下）：
    python -m unittest tests.test_knowledge_base -v
    或直接：python tests/test_knowledge_base.py

钉住的铁律（改 knowledge_base.py 时这些必须仍绿）：
  · 没资料 / 全份炼不出 → 返回 []（上层告知用户、绝不编造空知识库）
  · 大纲炼不出 → 退回内置章节框架，仍能成书（销售/产品各有内置框架）
  · 逐章扩写全失败 → 把已炼要点原样汇成一篇，绝不丢已得的料
  · 单份资料炼崩 → 只跳过这一份，其余照常成书（不带崩整本）
  · target_words＝成品总篇幅软目标：均摊进每一章扩写提示，并据此估章节数
  · 长资料：单份内部 map-reduce（分块抽取再合并），不靠一次喂全
"""
import inspect
import io
import json
import os
import re
import sys
import shutil
import tempfile
import threading
import time
import unittest
import unittest.mock
import zipfile

# 让本测试无论怎么调起都能 import 到引擎包（把 engine/ 放进 sys.path）。
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from chatlog_organizer import knowledge_base as K  # noqa: E402

_MD = "提取文字"


def write_materials(root, items):
    """在 <root>/提取文字/ 下写若干 md：items＝{文件名stem: 正文}，每篇带首行『# stem』。"""
    md_dir = os.path.join(root, _MD)
    os.makedirs(md_dir, exist_ok=True)
    for stem, body in items.items():
        with open(os.path.join(md_dir, stem + ".md"), "w", encoding="utf-8") as f:
            f.write("# %s\n\n%s" % (stem, body))


def docx_xml(data):
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        return z.read("word/document.xml").decode("utf-8")


class RecLLM:
    """记录式假补全：记下每次 (system, user)，按 system 类别回不同内容；线程安全（逐份提炼并发要用）。

    各 reply 可单独置空/置 '无可沉淀知识点' 来模拟某一步失败；raise_on 命中 user 子串则在提炼阶段抛异常。
    """

    def __init__(self, distill="知识点：客户最看重交付周期；报价含安装。",
                 reduce="合并后要点：交付周期、含安装报价。",
                 condense="汇总要点：交付周期、报价、卖点。",
                 outline="一、客户与需求\n二、产品卖点\n三、报价与成交",
                 expand="本章正文：把相关要点系统化讲透。", raise_on=None):
        self.calls = []
        self.lock = threading.Lock()
        self.distill = distill
        self.reduce = reduce
        self.condense = condense
        self.outline = outline
        self.expand = expand
        self.raise_on = raise_on

    def __call__(self, system, user):
        with self.lock:
            self.calls.append((system, user))
        k = self.kind(system)
        if self.raise_on and self.raise_on in user and k in ("distill", "distill_map"):
            raise RuntimeError("boom")
        if k in ("distill", "distill_map"):
            return self.distill
        if k == "distill_reduce":
            return self.reduce
        if k == "condense":
            return self.condense
        if k == "outline":
            return self.outline
        if k == "expand":
            return self.expand
        return ""

    @staticmethod
    def kind(system):
        if system.startswith("你在编写《"):
            return "expand"
        if system.startswith("你在帮用户把资料整理进"):
            return "distill"
        if system.startswith("下面是一份较长资料的其中一部分"):
            return "distill_map"
        if system.startswith("下面是同一份资料分段提炼出的"):
            return "distill_reduce"
        if system.startswith("下面是一批资料各自提炼出的"):
            return "condense"
        if system.startswith("下面是为《"):
            return "outline"
        return "other"

    def of(self, k):
        return [(s, u) for (s, u) in self.calls if self.kind(s) == k]


class TestBundleAndCache(unittest.TestCase):
    """大资料量两道闸（用户 2026-08-04「成千上万个 markdown 塞给大模型整理百万字 Word 会失败」）：
    ①小文件打包提炼（小 md 合并成 ~7000 字的包一次提炼，调用量降一个数量级、绝不丢字）；
    ②提炼结果逐份落盘缓存（挂死/重续只炼新的、绝不从头重炼——「继续整理」真接着做）。"""

    def test_bundle_small_files_merges_tinies_keeps_big_solo(self):
        small = "要点文字" * 20
        big = "长" * (K.DISTILL_CHUNK_CHARS - 100)
        units = K._bundle_materials([("a小", small), ("b小", small), ("c大", big), ("d小", small)])
        names = [u[0] for u in units]
        self.assertEqual(len(units), 3, "三个小文件该打包的打包、大文件单份")
        self.assertEqual(names[1], "c大", "大文件必须单份、绝不乱拼")
        self.assertEqual(names[0], "a小、b小", "小包显示名列全成员（要点能指回出处）")
        joined = "\n\n".join(u[1] for u in units)
        for stem in ("a小", "b小", "d小"):
            self.assertIn("【%s】" % stem, joined, "包内每份都带文件名标注（要点能指回出处）")
        self.assertIn(big, joined, "绝不丢字：大文件全文单份进列")

    def test_bundle_boundary_is_content_defined_no_cascade(self):
        # 内容定界（用户 2026-08-11）：包边界锚在**各文件自身内容哈希**上、与位置无关——在**开头**插入一份新文件，
        #   不该像旧的「按累计长度贪心切」那样让其后所有包的成员整体重排（那会使提炼缓存指纹全变、续做/重跑缓存命中骤降）。
        #   验证：靠后那些文件的**分包归属**在插入前后保持一致（成员集合逐包相同），只有新文件所在的局部可能变。
        import random
        rnd = random.Random(42)
        mats = [("f%03d" % i, "内容" + str(rnd.random()) * rnd.randint(3, 40)) for i in range(120)]
        before = K._bundle_materials(mats)
        after = K._bundle_materials([("新插入", "开头新来的一小段")] + mats)

        def member_sets(units):
            return [frozenset(n for n, _ in u[2]) for u in units]

        bset, aset = member_sets(before), member_sets(after)
        # 取靠后一半的包成员集合：绝大多数应在插入后原样保留（内容定界 → 不级联）。旧的贪心切法这里几乎全会变。
        tail_before = set(bset[len(bset) // 2:])
        tail_after = set(aset)
        kept = sum(1 for s in tail_before if s in tail_after)
        self.assertGreaterEqual(kept, len(tail_before) * 0.8,
                                "内容定界：开头插一份后，靠后大多数包的成员集合应原样保留（不级联重排）")

    def test_distill_cache_resume_only_new(self):
        with tempfile.TemporaryDirectory() as root:
            write_materials(root, {"甲": "客户问交付周期，答 30 天。", "乙": "报价含安装调试。"})
            llm = RecLLM()
            files1 = K.compile_knowledge_base(root, complete_fn=llm, kb_type="销售")
            self.assertTrue(files1, "首跑必须成书")
            n1 = len(llm.of("distill")) + len(llm.of("distill_map"))
            self.assertGreater(n1, 0, "首跑必须真提炼过")
            cache_dir = os.path.join(root, "提取文字", K._DISTILL_CACHE_DIR)  # 缓存藏进提取文字子夹·不破「只留提取文字」契约
            self.assertTrue(os.path.isdir(cache_dir) and os.listdir(cache_dir), "提炼结果必须落盘缓存")
            llm2 = RecLLM(raise_on="")  # 二跑提炼口全炸：有缓存照样成书＝断点续做真成立
            files2 = K.compile_knowledge_base(root, complete_fn=llm2, kb_type="销售")
            self.assertTrue(files2, "有缓存时提炼口全炸也必须照样成书（只炼新的/全走缓存）")


class TestPureHelpers(unittest.TestCase):
    def test_angle_by_type(self):
        self.assertNotEqual(K._angle("销售"), K._angle("产品"))
        self.assertEqual(K._angle("莫须有类型"), K._ANGLE_DEFAULT)

    def test_fallback_chapters_by_type(self):
        self.assertEqual(K._fallback_chapters("产品"), K._FALLBACK_CHAPTERS["产品"])
        self.assertNotEqual(K._fallback_chapters("销售"), K._fallback_chapters("产品"))
        self.assertEqual(K._fallback_chapters("莫须有类型"), K._FALLBACK_DEFAULT)
        # 返回的是副本，外部改了不污染内置框架
        got = K._fallback_chapters("销售")
        got.append("脏数据")
        self.assertNotIn("脏数据", K._FALLBACK_CHAPTERS["销售"])

    def test_parse_outline_strips_dedups_drops_longlines(self):
        raw = ("1. 客户与需求\n"
               "二、产品卖点\n"
               "- 报价与成交\n"
               "## 竞品对比\n"
               "这一行是正文不是章名所以特别特别长长到超过四十个字应当被丢弃别混进目录里去呀真的很长\n"
               "客户与需求")  # 末行与首行重复 → 去重
        chs = K._parse_outline(raw)
        self.assertEqual(chs, ["客户与需求", "产品卖点", "报价与成交", "竞品对比"])

    def test_parse_outline_keeps_digit_glued_titles(self):
        # 章名本身以「数字/第X 紧贴正文」开头（3D打印、5G应用、4S店、第三方、第一代…都是常见业务词）
        # 时，绝不能把开头那个字当成「章号」剥掉——_outline_sys 明令模型「只给主题式章名、不要带第几章编号」，
        # 这类题材的章名就是原样返回的，剥了会变成「D打印」「方支付」这种缺字残句。
        raw = ("3D打印工艺\n"        # 数字紧贴字母 → 整体保留
               "- 5G行业应用\n"       # 前面还带项目符号 → 只剥符号、数字留住
               "第三方支付平台\n"      # 第X 紧贴正文（非「第X章」）→ 整体保留
               "第一代产品体系\n"      # 同上
               "2B业务拓展")          # 2B/2C 这种也算
        self.assertEqual(
            K._parse_outline(raw),
            ["3D打印工艺", "5G行业应用", "第三方支付平台", "第一代产品体系", "2B业务拓展"],
        )

    def test_parse_outline_still_strips_real_enumeration(self):
        # 反向零回归：真正的「章号 + 分隔符/空格」仍要照剥（数字后面跟着 、. ) ： 章 或空格才算章号）。
        raw = ("1. 客户与需求\n"
               "二、产品卖点\n"
               "5 售后体系\n"          # 数字 + 空格 = 章号
               "第五章 组织架构\n"      # 第X章 + 空格
               "3）渠道网络")          # 数字 + 中文右括号
        self.assertEqual(
            K._parse_outline(raw),
            ["客户与需求", "产品卖点", "售后体系", "组织架构", "渠道网络"],
        )

    def test_norm_title_keeps_digit_glued_prefix(self):
        # 回声比对用的归一同源自 _OUTLINE_PREFIX：修好后「3D…」「第三方…」开头不再被吃字，
        # 章名与正文首行标题两侧同源归一、仍能对上（此断言把「整条链一致」钉死）。
        self.assertEqual(K._norm_title("3D打印工艺"), K._norm_title("## 3D 打印工艺"))
        self.assertEqual(K._norm_title("第三方支付"), K._norm_title("### 第三方支付"))
        self.assertTrue(K._norm_title("3D打印工艺").startswith("3d"))  # 开头的 3 不再被剥

    def test_parse_outline_empty(self):
        self.assertEqual(K._parse_outline(""), [])
        self.assertEqual(K._parse_outline(None), [])

    def test_budget_hint(self):
        self.assertEqual(K._budget_hint(None), "")
        self.assertEqual(K._budget_hint(0), "")
        h = K._budget_hint(3000)
        self.assertIn("3000", h)
        self.assertIn("不少于", h)  # 用户要的「不低于 N 字」下限语气，不再是「字上下」
        self.assertIn("注水", h)   # 防注水叮嘱必须在


class TestCompileFallbacks(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="owlagent_kb_")

    def tearDown(self):
        shutil.rmtree(self.d, ignore_errors=True)

    def test_no_md_dir_returns_empty(self):
        # 连「提取文字」目录都没有 → []
        self.assertEqual(K.compile_knowledge_base(self.d, complete_fn=RecLLM()), [])

    def test_empty_md_dir_returns_empty(self):
        os.makedirs(os.path.join(self.d, _MD), exist_ok=True)
        self.assertEqual(K.compile_knowledge_base(self.d, complete_fn=RecLLM()), [])

    def test_all_distill_fail_returns_empty(self):
        # 每份都炼出「无可沉淀知识点」→ 全无料 → []（绝不假装出一本空知识库）
        write_materials(self.d, {"甲": "随便一段", "乙": "另一段"})
        llm = RecLLM(distill="（无可沉淀知识点）")
        self.assertEqual(K.compile_knowledge_base(self.d, complete_fn=llm), [])

    def test_outline_failure_uses_fallback_chapters(self):
        # 大纲炼空 → 退回内置「产品」章节框架，仍出书
        write_materials(self.d, {"手册": "产品功能甲乙丙，使用步骤一二三。"})
        llm = RecLLM(outline="")
        files = K.compile_knowledge_base(self.d, complete_fn=llm, kb_type="产品")
        self.assertEqual(len(files), 1)
        xml = docx_xml(files[0][1])
        for ch in K._FALLBACK_CHAPTERS["产品"]:
            self.assertIn(ch, xml)  # 内置框架每一章都进了成品

    def test_all_expand_fail_is_explicit_error(self):
        # 任何规划章节扩写为空都不能冒充成功成书。
        write_materials(self.d, {"客户A": "聊了交付周期", "客户B": "聊了报价"})
        llm = RecLLM(distill="知识点：交付周期要短、报价要透明。", expand="")
        with self.assertRaises(K.ExpansionCoverageError):
            K.compile_knowledge_base(self.d, complete_fn=llm)


class TestCompileHappyAndBudget(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="owlagent_kb_")
        write_materials(self.d, {
            "客户甲": "甲很看重交付周期，担心安装麻烦。",
            "客户乙": "乙比较价格，问能不能分期。",
        })

    def tearDown(self):
        shutil.rmtree(self.d, ignore_errors=True)

    def test_produces_docx_with_chapters_and_toc(self):
        files = K.compile_knowledge_base(self.d, complete_fn=RecLLM(), kb_type="销售")
        self.assertEqual(len(files), 1)
        name, data = files[0]
        self.assertEqual(name, "销售知识库.docx")
        self.assertGreater(len(data), 500)
        self.assertEqual(data[:2], b"PK")  # docx 即 zip（OOXML），必以 PK 开头
        xml = docx_xml(data)
        self.assertIn("TOC", xml)           # 自动目录域必须在
        self.assertIn("客户与需求", xml)     # 大纲三章都各自成节
        self.assertIn("产品卖点", xml)
        self.assertIn("报价与成交", xml)

    def test_custom_title(self):
        files = K.compile_knowledge_base(self.d, complete_fn=RecLLM(), title="用户的销冠手册")
        self.assertEqual(files[0][0], "用户的销冠手册.docx")

    def test_target_words_reaches_prompts(self):
        llm = RecLLM()
        K.compile_knowledge_base(self.d, complete_fn=llm, kb_type="销售", target_words=30000)
        # 估章节数的提示进了大纲系统词
        self.assertIn("大约分", llm.of("outline")[0][0])
        # 每一章扩写都带篇幅预算
        exps = llm.of("expand")
        self.assertEqual(len(exps), len(K._plan_sections(["客户与需求", "产品卖点", "报价与成交"], 30000)))
        for s, _u in exps:
            self.assertIn("不少于", s)  # 每个有界小节都带「不少于 N 字」下限

    def test_no_target_no_hint_anywhere(self):
        llm = RecLLM()
        K.compile_knowledge_base(self.d, complete_fn=llm, target_words=None)
        for s, u in llm.calls:
            self.assertNotIn("不少于", s)
            self.assertNotIn("大约分", s)


class TestCompileResilience(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="owlagent_kb_")

    def tearDown(self):
        shutil.rmtree(self.d, ignore_errors=True)

    def test_failed_bundle_salvages_surviving_members(self):
        # 打包失败拆回逐份（用户 2026-08-04 承诺·2026-08-11 落地）：两份小文件被合并成一个「包」，
        #   整包提炼因客户B触发崩溃而失败——绝不能把客户A的内容也一起静默丢掉。应拆回逐份重炼、救回客户A、只丢客户B。
        write_materials(self.d, {"客户A": "AAA 交付周期", "客户B": "BBB 触发崩溃"})
        llm = RecLLM(distill="知识点：交付周期稳定。", expand="正文", raise_on="BBB")
        out = K.compile_knowledge_base(self.d, complete_fn=llm)
        # 决定性证据：不救回则整包失败→pieces 空→返回 []；救回客户A→pieces 非空→出成书。
        self.assertTrue(out, "整包失败也应拆份救回客户A，绝不返回空")
        # 且确实发生了「拆回逐份」：对客户A单独原文（非合并包文本）发起过一次提炼调用。
        distill_users = [u for (s, u) in llm.calls if llm.kind(s) in ("distill", "distill_map")]
        self.assertIn("AAA 交付周期", distill_users, "应对客户A单独重炼（拆回逐份）")

    def test_distill_all_fail_returns_empty(self):
        # 全部资料都真失败（连拆份重炼也炼不出）→ 返回 []，让上层如实告知、绝不假装出一本空知识库。
        write_materials(self.d, {"客户A": "XXX 交付周期", "客户B": "XXX 触发崩溃"})
        llm = RecLLM(distill="知识点：交付周期。", expand="正文", raise_on="XXX")
        self.assertEqual(K.compile_knowledge_base(self.d, complete_fn=llm), [])

    def test_long_material_internal_map_reduce(self):
        # 单份资料超长 → 内部分块抽取（map ≥2）再合并（reduce 1）
        # 按 DISTILL_CHUNK_CHARS 动态撑到 ~2.5 块（≥2 map），随常量调大而水涨船高、绝不因调参失效。
        unit = "这是一句用于把单份资料撑过分块上限的内容反复出现。"
        body = unit * (K.DISTILL_CHUNK_CHARS * 5 // 2 // len(unit) + 1)
        self.assertGreater(len(body), K.DISTILL_CHUNK_CHARS)
        write_materials(self.d, {"长稿": body})
        llm = RecLLM()
        files = K.compile_knowledge_base(self.d, complete_fn=llm)
        self.assertEqual(len(files), 1)
        self.assertGreaterEqual(len(llm.of("distill_map")), 2)
        self.assertEqual(len(llm.of("distill_reduce")), 1)
        self.assertEqual(len(llm.of("distill")), 0)  # 长资料不走单块直炼

    def test_global_condense_when_points_huge(self):
        # 全局要点超长（> CONDENSE_CHUNK_CHARS）→ 触发汇总压缩这一层
        # 按 CONDENSE_CHUNK_CHARS 动态撑到 ~1.5 倍，随常量调大而水涨船高、绝不因调参失效。
        unit = "要点条目，互不相同的知识点很多很多。"
        big_points = unit * (K.CONDENSE_CHUNK_CHARS * 3 // 2 // len(unit) + 1)
        self.assertGreater(len(big_points), K.CONDENSE_CHUNK_CHARS)
        write_materials(self.d, {"料": "短输入即可"})
        llm = RecLLM(distill=big_points, condense="压缩后的紧凑要点。")
        files = K.compile_knowledge_base(self.d, complete_fn=llm)
        self.assertEqual(len(files), 1)
        self.assertGreaterEqual(len(llm.of("condense")), 1)


class TestEchoHeadingStrip(unittest.TestCase):
    """逐章扩写时模型常在正文开头回声章标题（甚至带源文章号『第五章』），而流水线已加唯一 `## 章名`，
    故贴正文前必须剥掉这种回声——既治『标题印两遍』，又治『不同源文章号互相撞号』；且绝不误删正文小标题。"""

    def test_strip_markdown_echo_equal_chapter(self):
        body = "## 销售演示与谈判技巧\n\n### 一、演示前准备\n要点甲乙丙。"
        out = K._strip_echo_heading(body, "销售演示与谈判技巧")
        self.assertFalse(out.startswith("## 销售演示与谈判技巧"))
        self.assertIn("一、演示前准备", out)   # 正文小标题保留
        self.assertIn("要点甲乙丙", out)

    def test_strip_chapter_number_echo(self):
        body = "第五章 定价策略与报价体系\n\n正文开始：净利率红线不可破。"
        out = K._strip_echo_heading(body, "定价策略与报价体系")
        self.assertNotIn("第五章", out)        # 源文章号被连根剥掉，杜绝撞号
        self.assertIn("净利率红线", out)

    def test_strip_two_line_echo(self):
        body = "# 第六章\n## 追款与收口策略\n\n真正的正文。"
        out = K._strip_echo_heading(body, "追款与收口策略")
        self.assertNotIn("第六章", out)
        self.assertNotIn("## 追款与收口策略", out)
        self.assertIn("真正的正文", out)

    def test_keep_unrelated_subheading(self):
        # 正文第一行是与章名无关的小标题 → 一字不动（只剥回声、不动正文结构）
        body = "### 客户分级标准\nP0/P1/P2 三级。"
        self.assertEqual(K._strip_echo_heading(body, "渠道合作与管理"), body.strip())

    def test_empty_and_plain_body(self):
        self.assertEqual(K._strip_echo_heading("", "任意"), "")
        self.assertEqual(K._strip_echo_heading("纯正文，没有任何标题。", "某章"), "纯正文，没有任何标题。")


class TestProductionStyleGuards(unittest.TestCase):
    """用户 2026-06-20：成品化要求必须进到给大模型的提示里——禁套话、不重标题、不做章节分析、注重细节突出重点、字数下限。"""

    def test_expand_prompt_bans_meta_and_echo(self):
        s = K._expand_sys("销售", "某手册", "报价与成交", 3000)
        for ban in ("根据资料显示", "从资料中看出", "统一口径", "综上所述", "由此可见"):
            self.assertIn(ban, s)               # 点名这些套话，提示模型不要写
        self.assertIn("不要在开头重复本章标题", s)  # 治标题重复（提示层）
        self.assertIn("不要做", s)                # 不要章节分析
        self.assertIn("注重细节", s)
        self.assertIn("突出重点", s)

    def test_expand_prompt_bans_cross_chapter_numbers(self):
        # 治『看起来从第五章开始』：小标题自成体系编号、绝不照搬源文的跨章旧章号
        s = K._expand_sys("销售", "某手册", "客户分级", 3000)
        self.assertIn("自成体系", s)             # 小标题要自成体系地编号
        self.assertIn("跨章节", s)               # 点名『跨章节的旧编号』要避开
        for leaked in ("第五章", "5.1", "5.1.1"):
            self.assertIn(leaked, s)             # 点名这些旧编号样式，告诉模型别照抄

    def test_outline_prompt_bans_chapter_numbers(self):
        s = K._outline_sys("销售", "某手册", "")
        self.assertIn("不要带", s)
        self.assertIn("第几章", s)               # 大纲层也不让带『第几章』编号，双保险防撞号

    def test_expand_prompt_bans_chapter_summary_sections(self):
        # 治『有的章配了本章小结、有的章没有』的半成品观感：明确禁止章末附加小结回顾段
        s = K._expand_sys("销售", "某手册", "运营推广", 3000)
        for ban in ("本章小结", "本章总结", "小结："):
            self.assertIn(ban, s)               # 点名这些小结标签，提示模型别在章末附加
        self.assertIn("回顾段落", s)
        self.assertIn("半成品", s)               # 点破『有的章有、有的章没有』正是半成品观感


class TestEchoHeadingEndToEnd(unittest.TestCase):
    """端到端：模型每章都回声『## 第三章 章名』，成品里每个章名只作唯一章标题出现（目录＋正文各一次），
    回声章号被剥得干干净净——这正是质检发现的『标题印两遍 / 两个第五章』的根治验证。"""

    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="owlagent_kb_")
        write_materials(self.d, {"甲": "客户看重交付周期", "乙": "客户比价、问分期"})

    def tearDown(self):
        shutil.rmtree(self.d, ignore_errors=True)

    def test_chapter_titles_not_duplicated_in_docx(self):
        import re as _re

        def fn(system, user):
            if system.startswith("你在编写《"):                 # expand：回声带源文章号的标题 + 正文（正文不含章名）
                m = _re.search(r"一章：\*\*(.+?)\*\*", system)
                ch = m.group(1) if m else "X"
                return f"## 第三章 {ch}\n\n这是本章的正文内容，把要点讲透。"
            if system.startswith("下面是为《"):                 # outline
                return "一、客户与需求\n二、报价与成交"
            if system.startswith("你在帮用户把资料整理进"):       # distill
                return "知识点：交付周期、报价、分期。"
            return ""

        files = K.compile_knowledge_base(self.d, complete_fn=fn, kb_type="销售")
        self.assertEqual(len(files), 1)
        text = _re.sub(r"<[^>]+>", "", docx_xml(files[0][1]))
        self.assertNotIn("第三章", text)                     # 回声章号被剥干净
        self.assertEqual(text.count("客户与需求"), 2)         # 目录 1 + 正文章标题 1，无第三次（回声已剥）
        self.assertEqual(text.count("报价与成交"), 2)


class TestLargeBatchCheckpointing(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="owlagent_kb_large_")
        self.checkpoint = os.path.join(self.d, "task-checkpoint")

    def tearDown(self):
        shutil.rmtree(self.d, ignore_errors=True)

    def test_long_material_over_40_chunks_covers_every_unique_marker(self):
        chunks = []
        for i in range(45):
            marker = f"UNIQUE_MARKER_{i:02d}"
            chunks.append(marker + "。" + ("内容" * (K.DISTILL_CHUNK_CHARS // 2)))
        seen = []

        def fn(system, user):
            if system.startswith("下面是一份较长资料的其中一部分"):
                seen.extend(re.findall(r"UNIQUE_MARKER_\d+", user))
                return "\n".join(re.findall(r"UNIQUE_MARKER_\d+", user)) or "有料"
            if system.startswith("下面是同一份资料分段提炼出的"):
                return "全部分块已覆盖"
            return ""

        out = K._distill_one("超长稿", "".join(chunks), fn, "销售")
        self.assertTrue(out)
        self.assertEqual(set(seen), {f"UNIQUE_MARKER_{i:02d}" for i in range(45)})

    def test_condense_never_hard_slices_when_model_makes_no_progress(self):
        # 模型原样回传（压不动）→ 必显式失败、绝不硬截。文本需 > CONDENSE_CHUNK_CHARS 才进归并层，
        # 故按常量动态撑够（~1.5 倍），随常量调大而水涨船高。
        per = 300
        n = K.CONDENSE_CHUNK_CHARS * 3 // 2 // (per + 8) + 1
        markers = [f"M{i:04d}" for i in range(n)]
        text = "\n".join(m + ("x" * per) for m in markers)
        self.assertGreater(len(text), K.CONDENSE_CHUNK_CHARS)
        with self.assertRaises(K.ReductionCoverageError):
            K._condense_points(text, lambda _s, u: u, "销售")

    def test_condense_accepts_best_effort_when_large_corpus_plateaus(self):
        # 大语料真有「互不相同的知识点多于 limit」时（用户 2026-08-08 真机：资料一多汇总阶段频繁报『归并未能缩小到
        # 模型上下文范围』直接失败）：模型确实压小过、但压到自然下限就压不动了 → 接受这份**未截断的最小稿**当 digest，
        # 绝不再把大语料判死。这里造一个「每次归并把长度压掉一截、但最终稳定在 limit 之上」的模型来钉死这条新契约。
        unit = "互不相同的知识点。"
        original = unit * (K.CONDENSE_CHUNK_CHARS * 3 // len(unit) + 1)  # 远大于 CONDENSE_CHUNK_CHARS
        self.assertGreater(len(original), K.CONDENSE_CHUNK_CHARS)

        def shrinking_then_plateau(_system, user):
            # 每个分块回一个约为其 70% 长度的“压缩”结果：整体逐层缩小，最终自然停在互异知识点的下限（仍 > limit）。
            n = max(1, int(len(user) * 0.7))
            return ("要" * n)

        out = K._condense_points(original, shrinking_then_plateau, "销售")
        self.assertTrue(out.strip())                 # 有产出、成书可继续
        self.assertLess(len(out), len(original))     # 确实压小过（做了真活）
        self.assertNotIn("\x00", out)                # 未截断、无占位垃圾

    def test_one_million_target_is_split_into_bounded_sections(self):
        import math
        chapters = ["客户与需求", "报价与成交"]
        plan = K._plan_sections(chapters, 1_000_000)
        # 期望节数按 MAX_SECTION_TARGET_CHARS 动态算：每章预算 ÷ 每节上限（向上取整）后求和，
        # 随常量调大而变少、绝不因调参失效。核心不变量是「有界＋预算精确求和」，不是某个魔法数。
        base, rem = divmod(1_000_000, len(chapters))
        expected = sum(math.ceil((base + (1 if i < rem else 0)) / K.MAX_SECTION_TARGET_CHARS)
                       for i in range(len(chapters)))
        self.assertEqual(len(plan), expected)
        self.assertGreater(len(plan), 1)  # 百万字必被拆成多节，不会一次大调用
        self.assertTrue(all(0 < item["budget"] <= K.MAX_SECTION_TARGET_CHARS for item in plan))
        self.assertEqual(sum(item["budget"] for item in plan), 1_000_000)

    def test_crash_resume_skips_done_sections_and_preserves_order(self):
        # 本例钉的是「断点续写正确性」——已落盘小节跳过、崩的那节重来、恢复后按规划顺序组装。
        # 这是串行语义的不变量，故本例锁 WORKERS=1（去掉并发时序的不确定：崩溃时哪些并发节恰好落了盘）
        # 并把单节上限收小，保证每章确实拆成 ≥2 节、能触到「客户与需求-2」这个崩点。
        write_materials(self.d, {"甲": "客户看重交付周期和报价。"})
        calls = []
        crash_once = {"yes": True}
        self._patchers = [
            unittest.mock.patch.object(K, "WORKERS", 1),
            unittest.mock.patch.object(K, "MAX_SECTION_TARGET_CHARS", 3000),
        ]
        for p in self._patchers:
            p.start()
            self.addCleanup(p.stop)

        def fn(system, user):
            kind = RecLLM.kind(system)
            if kind == "distill": return "知识点"
            if kind == "outline": return "客户与需求\n报价与成交"
            if kind == "expand":
                chapter = re.search(r"一章：\*\*(.+?)\*\*", system).group(1)
                section = re.search(r"第 (\d+)/(\d+) 节", system)
                key = f"{chapter}-{section.group(1) if section else '1'}"
                calls.append(key)
                if key == "客户与需求-2" and crash_once["yes"]:
                    crash_once["yes"] = False
                    raise K.FatalCompileError("simulated crash")
                return f"正文-{key}"
            return user

        with self.assertRaises(BaseException):
            K.compile_knowledge_base(self.d, complete_fn=fn, target_words=12000,
                                     checkpoint_dir=self.checkpoint)
        first_calls = list(calls)
        files = K.compile_knowledge_base(self.d, complete_fn=fn, target_words=12000,
                                         checkpoint_dir=self.checkpoint)
        self.assertTrue(files)
        self.assertEqual(calls.count("客户与需求-1"), 1, "已落盘小节必须跳过、绝不重跑")
        self.assertIn("客户与需求-2", calls[len(first_calls):])
        with open(os.path.join(self.checkpoint, "book.partial.md"), encoding="utf-8") as f:
            partial = f.read()
        positions = [partial.index(f"正文-{key}") for key in ("客户与需求-1", "客户与需求-2", "报价与成交-1", "报价与成交-2")]
        self.assertEqual(positions, sorted(positions), "恢复后必须按规划顺序组装")

    def test_corrupt_or_stale_checkpoint_is_ignored(self):
        write_materials(self.d, {"甲": "第一版资料"})
        os.makedirs(self.checkpoint)
        with open(os.path.join(self.checkpoint, "manifest.json"), "w", encoding="utf-8") as f:
            f.write("{broken")
        K.compile_knowledge_base(self.d, complete_fn=RecLLM(), checkpoint_dir=self.checkpoint)
        with open(os.path.join(self.checkpoint, "manifest.json"), encoding="utf-8") as f:
            manifest = json.load(f)
        sig1 = manifest["source_signature"]
        write_materials(self.d, {"甲": "第二版资料（签名必须变化）"})
        K.compile_knowledge_base(self.d, complete_fn=RecLLM(), checkpoint_dir=self.checkpoint)
        with open(os.path.join(self.checkpoint, "manifest.json"), encoding="utf-8") as f:
            manifest2 = json.load(f)
        self.assertNotEqual(sig1, manifest2["source_signature"])

    def test_atomic_writes_use_unique_temp_names(self):
        self.assertNotIn('.tmp")', inspect.getsource(K._atomic_write_text))
        names = set()
        real_replace = os.replace

        def capture(src, dst):
            names.add(src)
            return real_replace(src, dst)

        os.makedirs(self.checkpoint)
        with unittest.mock.patch.object(os, "replace", capture):
            threads = [threading.Thread(target=K._atomic_write_text,
                                        args=(os.path.join(self.checkpoint, "x.txt"), str(i))) for i in range(8)]
            for t in threads: t.start()
            for t in threads: t.join()
        self.assertEqual(len(names), 8)

    def test_empty_map_chunk_fails_full_distillation_instead_of_omitting_it(self):
        text = ("第一块。" + "甲" * K.DISTILL_CHUNK_CHARS
                + "第二块。" + "乙" * K.DISTILL_CHUNK_CHARS)
        calls = {"map": 0}

        def fn(system, user):
            if system.startswith("下面是一份较长资料的其中一部分"):
                calls["map"] += 1
                return "" if calls["map"] == 2 else "第一块要点"
            return "归并结果"

        with self.assertRaises(K.ReductionCoverageError):
            K._distill_one("长资料", text, fn, "销售")

    def test_any_empty_expansion_section_fails_without_marking_it_complete(self):
        write_materials(self.d, {"甲": "客户需求与报价资料。"})

        def fn(system, user):
            kind = RecLLM.kind(system)
            if kind == "distill": return "知识点"
            if kind == "outline": return "客户需求"
            if kind == "expand": return ""
            return user

        with self.assertRaises(K.ExpansionCoverageError):
            K.compile_knowledge_base(self.d, complete_fn=fn, target_words=6000,
                                     checkpoint_dir=self.checkpoint)
        with open(os.path.join(self.checkpoint, "manifest.json"), encoding="utf-8") as f:
            manifest = json.load(f)
        self.assertEqual(manifest["completed"], [])
        self.assertFalse(os.path.exists(os.path.join(self.checkpoint, "book.partial.md")))

    def test_generation_changes_on_signature_invalidation_and_sequence_restarts(self):
        write_materials(self.d, {"甲": "第一版资料"})
        K.compile_knowledge_base(self.d, complete_fn=RecLLM(), checkpoint_dir=self.checkpoint)
        with open(os.path.join(self.checkpoint, "manifest.json"), encoding="utf-8") as f:
            first = json.load(f)
        self.assertGreater(first["checkpoint_seq"], 0)
        write_materials(self.d, {"甲": "第二版资料"})
        K.compile_knowledge_base(self.d, complete_fn=RecLLM(), checkpoint_dir=self.checkpoint)
        with open(os.path.join(self.checkpoint, "manifest.json"), encoding="utf-8") as f:
            second = json.load(f)
        self.assertNotEqual(first["generation"], second["generation"])
        self.assertEqual(second["checkpoint_seq"], len(second["completed"]))

    def test_checkpoint_claim_fences_old_run_and_hash_rejects_corrupt_section(self):
        write_materials(self.d, {"甲": "客户需求与报价资料。"})
        first_calls = []

        def fn(system, user):
            kind = RecLLM.kind(system)
            if kind == "distill": return "知识点"
            if kind == "outline": return "客户需求"
            if kind == "expand":
                first_calls.append("expand")
                return "完整正文"
            return user

        K.compile_knowledge_base(self.d, complete_fn=fn, target_words=1000,
                                 checkpoint_dir=self.checkpoint, run_id="run-a")
        with open(os.path.join(self.checkpoint, "manifest.json"), encoding="utf-8") as f:
            manifest = json.load(f)
        section = os.path.join(self.checkpoint, manifest["artifacts"]["sections"]["0"]["path"])
        with open(section, "w", encoding="utf-8") as f:
            f.write("篡改但非空")
        stale = dict(manifest)
        K._checkpoint_claim(self.checkpoint, stale, "run-b")
        with self.assertRaises(K.CheckpointOwnershipError):
            K._checkpoint_save(self.checkpoint, manifest, expected_run_id="run-a")
        K.compile_knowledge_base(self.d, complete_fn=fn, target_words=1000,
                                 checkpoint_dir=self.checkpoint, run_id="run-b")
        self.assertEqual(len(first_calls), 2, "哈希不符的非空小节必须重算")

    def test_distillation_submission_is_bounded_and_timeout_cancels_queued_calls(self):
        started = []
        blocker = threading.Event()

        class Fatal(Exception):
            process_restart_required = True

        units = [(f"u{i}", f"内容{i}", [(f"u{i}", f"内容{i}")]) for i in range(20)]

        def distill(name, *_args):
            started.append(name)
            if name == "u0":
                raise Fatal("timeout")
            blocker.wait(1)
            return "ok"

        with unittest.mock.patch.object(K, "_distill_one", distill):
            started_at = time.monotonic()
            with self.assertRaises(Fatal):
                K._distill_units_bounded(units, [None] * len(units), self.d, lambda *_: "", "销售")
            self.assertLess(time.monotonic() - started_at, 0.5)
        blocker.set()
        self.assertLessEqual(len(started), K.WORKERS, "fatal 后排队任务绝不能继续启动")

    def test_partial_snapshot_is_written_only_at_cadence_and_final(self):
        write_materials(self.d, {"甲": "客户需求与报价资料。"})
        writes = []
        real = K._atomic_write_text

        def capture(path, text):
            if path.endswith("book.partial.md"):
                writes.append(path)
            return real(path, text)

        with unittest.mock.patch.object(K, "PARTIAL_SNAPSHOT_EVERY", 10), \
             unittest.mock.patch.object(K, "_atomic_write_text", capture):
            K.compile_knowledge_base(self.d, complete_fn=RecLLM(), target_words=36000,
                                     checkpoint_dir=self.checkpoint)
        self.assertLessEqual(len(writes), 2, "12 个小节不应每节重建/fsync 全书")


if __name__ == "__main__":
    unittest.main(verbosity=2)
