# -*- coding: utf-8 -*-
"""门禁：对话工具 `make_knowledge_base_doc`（把已归集的「微信资料整理」汇编成知识库 Word）的接线契约。

把上一程的一次性脱机脚手架沉淀成常驻断言：注入假对话模型补全（按 knowledge_base 的系统提示前缀路由），
钉死——正常出带章节的合法 docx、自定义标题/save_to 透传、嵌套「微信资料整理/提取文字」也能认、
没配模型/文件夹不存在/缺『提取文字』/空参 四种都友好告知、真没料不编造空书、工具在注册表里挂载无误。
工具核心 `compile_knowledge_base` 另有 test_knowledge_base.py 17 条引擎级门禁；本文件只钉「工具接线」这一层。
"""
import base64
import io
import os
import shutil
import tempfile
import unittest
import zipfile

from owlagent_engine import tools
from owlagent_engine import digest
from chatlog_organizer import wechat_materials as wm


def _write_md(root, stem, body):
    md_dir = os.path.join(root, wm.MD_FOLDER)  # 用归集端的单一真源常量，钉死写/读两端的文件夹名契约
    os.makedirs(md_dir, exist_ok=True)
    with open(os.path.join(md_dir, stem + ".md"), "w", encoding="utf-8") as f:
        f.write("# %s\n\n%s" % (stem, body))


def _docx_of(ev):
    data = base64.b64decode(ev["b64"])
    xml = zipfile.ZipFile(io.BytesIO(data)).read("word/document.xml").decode("utf-8")
    return data, xml


class FakeLLM:
    """按 knowledge_base 的 system 前缀路由的假补全。distill_empty=True 时让逐份提炼全判『无可沉淀』。"""

    def __init__(self, distill_empty=False):
        self.distill_empty = distill_empty

    def __call__(self, providers, system, user, status_cb=None, *, raise_fatal_timeout=False):
        # 与真 digest._summarize 同签名：对话工具/面板的 _complete 都会带 status_cb（进度播报）+ raise_fatal_timeout
        # （单次调用越墙钟硬超时→抛 FatalModelTimeout 交上层从断点重启/续做）。假补全须照收这两参，否则测出的是
        # 「mock 签名过时」而非真契约（用户 2026-08-08 对话版补齐断点续做后，_complete 也带上了这两参）。
        if system.startswith("你在编写《"):        # expand 逐章正文
            return "这一章说清要点：先讲背景，再讲做法，最后给可复用的话术与案例。" * 3
        if system.startswith("下面是为《"):        # outline 章节大纲
            return "客户与需求\n报价与成交\n竞品对比"
        if self.distill_empty:                      # distill → 全份无料
            return "（无可沉淀知识点）"
        return "- 知识点：客户最关心交付周期\n- 卖点：本地部署、数据不出内网"


class _Base(unittest.TestCase):
    def setUp(self):
        self._orig_summarize = digest._summarize
        digest._summarize = FakeLLM()
        tools.set_chat_providers([("dummy", object())])
        # BUG-29（黑盒报告）：断点/产物落点必须隔到临时数据根，绝不写真实 ~/.owlagent
        self._orig_app_data = os.environ.get("OWLAGENT_APP_DATA")
        self._fake_data = tempfile.mkdtemp()
        os.environ["OWLAGENT_APP_DATA"] = self._fake_data
        self.root = tempfile.mkdtemp()
        _write_md(self.root, "客户A", "和客户A谈到价格与交付周期。")
        _write_md(self.root, "客户B", "客户B关心售后与本地部署。")

    def tearDown(self):
        digest._summarize = self._orig_summarize
        tools.set_chat_providers(None)
        if self._orig_app_data is None:
            os.environ.pop("OWLAGENT_APP_DATA", None)
        else:
            os.environ["OWLAGENT_APP_DATA"] = self._orig_app_data
        shutil.rmtree(self._fake_data, ignore_errors=True)
        shutil.rmtree(self.root, ignore_errors=True)


class TestKnowledgeBaseTool(_Base):
    def test_happy_returns_docx_with_chapters(self):
        out = tools.tool_make_knowledge_base_doc(
            {"folder": self.root, "kb_type": "销售", "target_words": 30000})
        self.assertIsInstance(out, dict)
        evs = out["side"]["files"]
        self.assertEqual(len(evs), 1)
        ev = evs[0]
        self.assertEqual(ev["ext"], "docx")
        self.assertEqual(ev["name"], "销售知识库")
        data, xml = _docx_of(ev)
        self.assertEqual(data[:2], b"PK")           # 确是合法 docx(zip)
        self.assertIn("客户与需求", xml)
        self.assertIn("报价与成交", xml)
        self.assertIn("已把这些资料汇编成《销售知识库》", out["text"])

    def test_compile_progress_is_reported_for_live_timer(self):
        # 回归·让「死等」看得见：把资料汇编成一本书这几分钟（逐份提炼→汇总→规划章节→逐章扩写）全靠模型跑，
        # 对话工具 make_knowledge_base_doc 先前没把 compile 的 on_status 接上——用户干瞪眼几分钟、界面一动不动
        # （面板那条 cli.py knowledge-base 早接了 on_status=_status，同一个 compile_knowledge_base，工具这条漏了）。
        # 这里钉死：工具跑一趟必把这几段进度经 set_task_progress 实时播出去。前端据这些文案点亮「已用时」心跳，
        # 其中「规划章节 / 逐章编写」最长的那几分钟要靠状态里带『章节 / 编写』二词被 timedStatus.ts 认作长阶段——
        # 谁把这两个词从状态文案里改没了，这条会红、提醒同步改 timedStatus.ts（跨文件契约从引擎侧也钉一道）。
        captured = []
        tools.set_task_progress(lambda t: captured.append(t))
        try:
            out = tools.tool_make_knowledge_base_doc(
                {"folder": self.root, "kb_type": "销售", "target_words": 30000})
        finally:
            tools.set_task_progress(None)
        self.assertIsInstance(out, dict, "应正常出书")
        self.assertTrue(captured, "汇编知识库必须实时播报进度、绝不让用户干等几分钟（用户最恨的『死等』）")
        # 头一段（提炼）——这词 timedStatus 早已认，作『确有在播报』的基本锚点
        self.assertTrue(any("提炼" in t for t in captured), "应播报『提炼』阶段进度")
        # 关键补认的两段：规划章节 + 逐章编写（最长的一段）。前端靠『章节 / 编写』点亮已用时，故这两词必须在状态里出现。
        self.assertIn("正在规划知识库章节…", captured,
                      "应播报『规划章节』（状态含『章节』，前端 timedStatus 靠它认作长阶段）")
        self.assertTrue(
            any(("编写" in t and "章" in t) for t in captured),
            "应逐章播报『正在编写：x（第 a/共 b 章）…』（状态含『编写』，前端靠它认作长阶段）")

    def test_custom_title_and_save_to_propagate(self):
        out = tools.tool_make_knowledge_base_doc(
            {"folder": self.root, "kb_type": "产品", "title": "我的产品手册", "save_to": "桌面"})
        ev = out["side"]["files"][0]
        self.assertEqual(ev["name"], "我的产品手册")
        self.assertEqual(ev.get("save_to"), "桌面")

    def test_nested_materials_dir_resolved(self):
        # folder 给到上一层、真资料嵌在 <folder>/微信资料整理/提取文字/ 也要能认
        outer = tempfile.mkdtemp()
        try:
            _write_md(os.path.join(outer, wm.BASE_FOLDER), "客户C", "客户C关心价格。")
            out = tools.tool_make_knowledge_base_doc({"folder": outer})
            self.assertIsInstance(out, dict)
            self.assertEqual(out["side"]["files"][0]["name"], "销售知识库")
        finally:
            shutil.rmtree(outer, ignore_errors=True)

    def test_no_providers_is_friendly(self):
        tools.set_chat_providers(None)
        msg = tools.tool_make_knowledge_base_doc({"folder": self.root})
        self.assertIsInstance(msg, str)
        self.assertIn("没有可用的对话模型", msg)

    def test_missing_folder_is_friendly(self):
        msg = tools.tool_make_knowledge_base_doc({"folder": os.path.join(self.root, "不存在")})
        self.assertIsInstance(msg, str)
        self.assertIn("没找到这个文件夹", msg)

    def test_no_md_layer_is_friendly(self):
        bare = tempfile.mkdtemp()
        try:
            msg = tools.tool_make_knowledge_base_doc({"folder": bare})
            self.assertIsInstance(msg, str)
            self.assertIn("提取文字", msg)
        finally:
            shutil.rmtree(bare, ignore_errors=True)

    def test_blank_folder_param_is_friendly(self):
        msg = tools.tool_make_knowledge_base_doc({"folder": "   "})
        self.assertIsInstance(msg, str)
        self.assertIn("文件夹在哪", msg)

    def test_no_material_does_not_fabricate(self):
        digest._summarize = FakeLLM(distill_empty=True)
        msg = tools.tool_make_knowledge_base_doc({"folder": self.root})
        self.assertIsInstance(msg, str)
        self.assertIn("没有编造一本空知识库", msg)

    def test_harvest_first_from_source_folder_open_kb_type(self):
        # 「批量整理知识库」对话版：给一个原始夹（含一份明文 .txt），工具应先归集→抽 md→再汇编，一步出 docx；
        # kb_type 开放式（这里用「服务」，不再限销售/产品）。这条把对话里的 harvest-first 端到端钉死。
        src = tempfile.mkdtemp()
        dest = tempfile.mkdtemp()
        try:
            with open(os.path.join(src, "客户F.txt"), "w", encoding="utf-8") as f:
                f.write("客户F关心交付周期与本地部署，预算充足、决策快。")
            out = tools.tool_make_knowledge_base_doc(
                {"folder": dest, "source_folder": src, "kb_type": "服务", "target_words": 20000})
            self.assertIsInstance(out, dict, "给了原始夹应先归集再汇编、一步出书")
            ev = out["side"]["files"][0]
            self.assertEqual(ev["name"], "服务知识库", "kb_type 开放式：服务也认（不再限销售/产品）")
            data, _xml = _docx_of(ev)
            self.assertEqual(data[:2], b"PK", "确是合法 docx")
            # harvest-first 真落了盘：dest 下生成「微信资料整理/提取文字」；原件没被动（只读源、绝不动原件）
            self.assertTrue(
                os.path.isdir(os.path.join(dest, wm.BASE_FOLDER, wm.MD_FOLDER)),
                "harvest-first 应在 dest 下建出「微信资料整理/提取文字」")
            self.assertTrue(os.path.exists(os.path.join(src, "客户F.txt")), "只读源、绝不动原件")
        finally:
            shutil.rmtree(src, ignore_errors=True)
            shutil.rmtree(dest, ignore_errors=True)

    def test_harvest_first_reports_progress_not_silent(self):
        # 回归·别让「先归集再汇编」的前奏是黑箱：给了原始夹（source_folder）时，工具要先归集→抽文字稿、再汇编。
        # 汇编那几分钟先前（#452）已经会实时播报了，但它前面这段「归集→抽 md」先前是**静默**的——面板长任务
        # （cli.py knowledge-base）早有进度、对话工具这条漏了，用户点完对着不动的界面猜「是不是卡了」。#453 补齐：
        # 归集/抽取一开跑就报「正在归集明文资料…」、归完报「已归集 N 份…正在抽成文字稿…」，再自然接上汇编的『提炼』。
        # 这里钉死这三段都真播出去了（谁把那两句 _task_status 或 on_event 接线删了，这条会红）。
        # 注：不断言 harvest/extract 的**逐文件** on_event 进度——那按 wechat_materials 内部节流（每扫 50 个 /
        # 每抽 25 篇才报一次）只对大批量触发，小样本本就不会冒；逐文件文案的正确性另由 test_wechat_materials 的
        # TestProgressTextSingleSource 单钉。本条只钉「对话工具这条前奏不再静默」这一用户可见保证（与样本大小无关）。
        src = tempfile.mkdtemp()
        dest = tempfile.mkdtemp()
        captured = []
        tools.set_task_progress(lambda t: captured.append(t))
        try:
            with open(os.path.join(src, "客户H.txt"), "w", encoding="utf-8") as f:
                f.write("客户H关心交付周期与售后，预算充足、看重本地部署。")
            out = tools.tool_make_knowledge_base_doc(
                {"folder": dest, "source_folder": src, "kb_type": "销售", "target_words": 20000})
        finally:
            tools.set_task_progress(None)
            shutil.rmtree(src, ignore_errors=True)
            shutil.rmtree(dest, ignore_errors=True)
        self.assertIsInstance(out, dict, "给了原始夹应先归集再汇编、一步出书")
        self.assertTrue(captured, "先归集再汇编这条：归集/抽取的前奏也必须实时播报、绝不静默让用户干猜")
        self.assertTrue(any("正在归集明文资料" in t for t in captured),
                        "归集一开跑就该报『正在归集明文资料…』（先前这段是静默的·#453）")
        self.assertTrue(any(("已归集" in t and "抽成文字稿" in t) for t in captured),
                        "归完该报『已归集 N 份…正在抽成文字稿…』，让用户知道进到抽取这步了")
        self.assertTrue(any("提炼" in t for t in captured),
                        "前奏之后要自然接上汇编的『提炼』——整条链从归集到汇编全程可见、不断档")

    def test_harvest_first_missing_source_is_friendly(self):
        # 给了原始夹但路径不存在 → 友好告知、不硬跑（即便 folder 自身已有提取文字，也先拦下不存在的原始夹）
        out = tools.tool_make_knowledge_base_doc(
            {"folder": self.root, "source_folder": os.path.join(self.root, "查无此夹")})
        self.assertIsInstance(out, str)
        self.assertIn("没找到要整理的原始文件夹", out)

    def test_harvest_first_empty_source_does_not_fabricate(self):
        # 原始夹存在但没有可整理的资料 → 友好告知，绝不编造空书
        empty = tempfile.mkdtemp()
        dest = tempfile.mkdtemp()
        try:
            out = tools.tool_make_knowledge_base_doc({"folder": dest, "source_folder": empty})
            self.assertIsInstance(out, str)
            self.assertIn("没找到能整理成知识库的资料", out)
        finally:
            shutil.rmtree(empty, ignore_errors=True)
            shutil.rmtree(dest, ignore_errors=True)

    def test_harvest_first_in_place_no_separate_dest(self):
        # 最常见对话用法：只给一个原始夹、不另指保存处 → 工具就地在该夹下建「微信资料整理」整理再汇编、一步出书；
        # 关键：不得把自己刚建出的归集目录当资料重收（自吞翻倍），原件只读不动。这条把就地一步成稿钉死。
        src = tempfile.mkdtemp()
        try:
            with open(os.path.join(src, "客户G.txt"), "w", encoding="utf-8") as f:
                f.write("客户G关心交付与售后，预算中等、看重长期合作。")
            out = tools.tool_make_knowledge_base_doc(
                {"source_folder": src, "kb_type": "品牌", "target_words": 15000})
            self.assertIsInstance(out, dict, "只给原始夹（不另指保存处）也应就地归集再汇编、一步出书")
            ev = out["side"]["files"][0]
            self.assertEqual(ev["name"], "品牌知识库", "kb_type 开放式：品牌也认")
            data, _xml = _docx_of(ev)
            self.assertEqual(data[:2], b"PK", "确是合法 docx")
            self.assertTrue(
                os.path.isdir(os.path.join(src, wm.BASE_FOLDER, wm.MD_FOLDER)),
                "就地整理应在原始夹下建出「微信资料整理/提取文字」")
            self.assertTrue(os.path.exists(os.path.join(src, "客户G.txt")), "只读源、绝不动原件")
            docs = os.listdir(os.path.join(src, wm.BASE_FOLDER, "文档"))
            self.assertEqual(len(docs), 1, "就地整理不得把自己的输出当资料重收（绝不自吞翻倍）")
        finally:
            shutil.rmtree(src, ignore_errors=True)

    def test_harvest_first_keeps_secrets_out_of_md_and_book(self):
        # 隐私焊死·批量整理知识库路径：把一个混了密钥/凭据文件的原始夹整理成知识库时，敏感文件绝不被归集、
        # 更不进「提取文字」那层 md（喂成品书的那层）——也就绝不可能漏进可下载/可分享的知识库 Word 成品。
        src = tempfile.mkdtemp()
        dest = tempfile.mkdtemp()
        try:
            with open(os.path.join(src, "客户H.txt"), "w", encoding="utf-8") as f:
                f.write("客户H关心交付与本地部署，签了三年框架。")
            with open(os.path.join(src, "credentials.txt"), "wb") as f:
                f.write(b"secret-token")          # 文件名含 credential → 命中敏感、绝不收
            out = tools.tool_make_knowledge_base_doc(
                {"folder": dest, "source_folder": src, "kb_type": "服务"})
            self.assertIsInstance(out, dict, "含敏感文件也照常出书（只是敏感那份被挡在外）")
            base = os.path.join(dest, wm.BASE_FOLDER)
            for _root, _dirs, files in os.walk(base):
                self.assertNotIn("credentials.txt", files, "敏感凭据绝不进资料夹任何角落（隐私底线）")
            md_dir = os.path.join(base, wm.MD_FOLDER)
            mds = os.listdir(md_dir) if os.path.isdir(md_dir) else []
            self.assertTrue(mds, "合法资料应抽出 md")
            self.assertFalse(
                any("credential" in n.lower() for n in mds),
                "敏感文件绝不进『提取文字』md 层（绝不漏进可下载成品书）")
            self.assertTrue(os.path.exists(os.path.join(src, "credentials.txt")), "只读源、绝不动原件")
        finally:
            shutil.rmtree(src, ignore_errors=True)
            shutil.rmtree(dest, ignore_errors=True)

    def test_organize_then_compile_end_to_end_in_chat(self):
        # 对话窗口里最常走的两步：先「帮我整理微信资料」(organize_materials 把原始夹归集+抽 md)，
        # 再「整理成知识库」(make_knowledge_base_doc 读上一步的产出汇编成书)。这条把两个对话工具的接缝
        # 端到端钉死——organize 写到 <save_to>/微信资料整理/提取文字/，compile 指 folder=<save_to> 必须正好认得、出书。
        src = tempfile.mkdtemp()
        dest = tempfile.mkdtemp()
        try:
            with open(os.path.join(src, "客户I.txt"), "w", encoding="utf-8") as f:
                f.write("客户I关心交付周期、本地部署与长期服务。")
            step1 = tools.tool_organize_materials({"source_folder": src, "save_to": dest})
            self.assertIsInstance(step1, dict, "第一步：整理资料应正常归集并报清单")
            step2 = tools.tool_make_knowledge_base_doc({"folder": dest, "kb_type": "销售"})
            self.assertIsInstance(step2, dict, "第二步：compile 应认得上一步整理出的『微信资料整理/提取文字』并出书")
            ev = step2["side"]["files"][0]
            self.assertEqual(ev["name"], "销售知识库")
            data, _xml = _docx_of(ev)
            self.assertEqual(data[:2], b"PK", "确是合法 docx")
            self.assertTrue(os.path.exists(os.path.join(src, "客户I.txt")), "只读源、绝不动原件")
        finally:
            shutil.rmtree(src, ignore_errors=True)
            shutil.rmtree(dest, ignore_errors=True)

    def test_registry_wired(self):
        spec = tools.TOOLS["make_knowledge_base_doc"]
        self.assertIs(spec["execute"], tools.tool_make_knowledge_base_doc)
        self.assertTrue(spec["side_effect"])
        self.assertFalse(spec["terminal"])
        props = spec["parameters"]["properties"]
        for key in ("folder", "source_folder", "kb_type", "title", "target_words", "save_to"):
            self.assertIn(key, props)

    def test_reader_honors_writer_folder_constants(self):
        # 写/读两端共用 wechat_materials 的单一真源常量（BASE_FOLDER/MD_FOLDER）：md 落进 <root>/<MD_FOLDER>/ 工具就认；
        # 落进别的名字（模拟有人改了常量名却没同步工具，或把工具改回写死字面量）则认不出、走友好兜底。这条把接缝焊死。
        good = tempfile.mkdtemp()
        bad = tempfile.mkdtemp()
        try:
            md_good = os.path.join(good, wm.MD_FOLDER)
            os.makedirs(md_good, exist_ok=True)
            with open(os.path.join(md_good, "客户D.md"), "w", encoding="utf-8") as f:
                f.write("# 客户D\n\n客户D关心交付周期。")
            out = tools.tool_make_knowledge_base_doc({"folder": good})
            self.assertIsInstance(out, dict, "md 落在写入端常量目录里，工具必须能认出并出书")

            md_bad = os.path.join(bad, wm.MD_FOLDER + "_别名")
            os.makedirs(md_bad, exist_ok=True)
            with open(os.path.join(md_bad, "客户E.md"), "w", encoding="utf-8") as f:
                f.write("# 客户E\n\n客户E关心售后。")
            msg = tools.tool_make_knowledge_base_doc({"folder": bad})
            self.assertIsInstance(msg, str, "md 落在非约定目录名时工具不该误认")
            self.assertIn("提取文字", msg)
        finally:
            shutil.rmtree(good, ignore_errors=True)
            shutil.rmtree(bad, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
