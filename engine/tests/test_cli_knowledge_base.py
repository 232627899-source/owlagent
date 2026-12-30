# -*- coding: utf-8 -*-
"""门禁：引擎 CLI `knowledge-base` 子命令（微信资料整理·第③步「整理成知识库 Word」）的流式契约。

后端将 spawn `python -m owlagent_engine.cli knowledge-base`、从 stdin 喂 {dir,kb_type?,target_words?,title?,providers}、
按 JSONL 边收边汇报、拿回 docx 给用户下载。本门禁用临时『提取文字/』假资料 ＋ 注入式假对话模型（按系统提示
前缀路由 distill/outline/expand，绝不连网），钉死——正常汇编吐出进度 status、恰一份 docx file（合法 zip、名＝
<类型>知识库）、一条 kb_stats、一个总 done；两种资料目录写法（直接给归集根 / 给上一层）都认；没给 dir／文件夹
不存在／缺『提取文字』／没配模型／没料／坏 JSON 六种都吐友好 error，绝不编造空知识库。汇编核心另有
test_knowledge_base 17 条门禁，本文件只钉「CLI 接缝」薄层。
"""
import argparse
import base64
import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest

from owlagent_engine import cli
from owlagent_engine import digest as _digest


def _fake_summarize(providers, system, user, status_cb=None, **_kwargs):
    """假对话模型：按 knowledge_base 各步的系统提示前缀路由，离线产出可用文本（绝不连网）。
    收下 status_cb（kb-compile 现在会把"等配额"状态回调传进来，甲方案）——离线桩用不上、忽略即可。"""
    if ("章节目录" in system) or ("章节标题列表" in system):      # outline
        return "客户与需求\n产品卖点与价值\n报价与成交"
    if "你在编写" in system:                                       # expand 某一章
        return "本章正文：要点一……要点二……可直接拿来用。"
    if "压缩成一份更紧凑" in system:                               # condense
        return user
    return "- 客户最关心交付周期与价格\n- 本地部署是卖点"         # distill（默认）


def _run(req):
    """假 stdin 喂请求、捕获 stdout，调 cmd_knowledge_base，返回逐行解析出的事件列表。"""
    buf = io.StringIO()
    old_stdin = sys.stdin
    sys.stdin = io.StringIO(req if isinstance(req, str) else json.dumps(req))
    try:
        with contextlib.redirect_stdout(buf):
            cli.cmd_knowledge_base(argparse.Namespace())
    finally:
        sys.stdin = old_stdin
    return [json.loads(ln) for ln in buf.getvalue().splitlines() if ln.strip()]


def _run_with_model(req):
    """happy path 用：临时把 digest._summarize 换成离线假模型，跑完即恢复。"""
    old = _digest._summarize
    _digest._summarize = _fake_summarize
    try:
        return _run(req)
    finally:
        _digest._summarize = old


def _xor(data: bytes, key: int) -> bytes:
    """单字节异或——既造微信 .dat 混淆图样本、也是它的还原（异或自反）。"""
    return bytes(b ^ key for b in data)


# 合成「图」：只需带真图片头（魔数）即可，解码只认头、还原是整段逐字节 XOR。
_FAKE_JPG = b"\xff\xd8\xff\xe0" + bytes(range(80)) + b"\xff\xd9"


class TestCliKnowledgeBase(unittest.TestCase):
    def setUp(self):
        # root 直接含「提取文字/」（归集根写法）
        self.root = tempfile.mkdtemp()
        md_dir = os.path.join(self.root, "提取文字")
        os.makedirs(md_dir)
        with open(os.path.join(md_dir, "销售笔记.md"), "w", encoding="utf-8") as f:
            f.write("# 销售笔记\n\n客户最关心交付周期与价格，本地部署是卖点，常被竞品 X 压价。")
        # parent 含「微信资料整理/提取文字/」（上一层写法）
        self.parent = tempfile.mkdtemp()
        nested = os.path.join(self.parent, "微信资料整理", "提取文字")
        os.makedirs(nested)
        with open(os.path.join(nested, "产品笔记.md"), "w", encoding="utf-8") as f:
            f.write("# 产品笔记\n\n支持本地部署，单机可跑，常见问题是初次配置较繁。")
        self.dummy_provs = [{"baseURL": "http://example.invalid", "model": "stub"}]

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)
        shutil.rmtree(self.parent, ignore_errors=True)

    def _file(self, events):
        fs = [e for e in events if e.get("type") == "file"]
        self.assertEqual(len(fs), 1, "应恰有一份 docx 成品")
        return fs[0]

    def _kb_stats(self, events):
        st = [e for e in events if e.get("type") == "kb_stats"]
        self.assertEqual(len(st), 1, "应恰有一条 kb_stats")
        return st[0]

    def test_happy_compile_root(self):
        events = _run_with_model({"dir": self.root, "providers": self.dummy_provs})
        types = [e.get("type") for e in events]
        self.assertEqual(types[-1], "done")
        self.assertEqual(types.count("done"), 1, "全程只能有一个总 done")
        self.assertTrue(any(t == "status" for t in types), "应有进度 status 事件")
        f = self._file(events)
        self.assertEqual(f["ext"], "docx")
        self.assertIn("wordprocessingml", f["mime"])
        self.assertEqual(f["name"], "销售知识库")   # 默认 kb_type 销售、未给 title
        data = base64.b64decode(f["b64"])
        self.assertEqual(data[:2], b"PK", "docx 应是合法 zip/docx 字节")
        st = self._kb_stats(events)
        self.assertEqual(st["kb_type"], "销售")
        self.assertEqual(st["files"], 1)
        self.assertEqual(st["title"], "销售知识库")

    def test_nested_dir_resolved(self):
        # 给上一层、其下嵌「微信资料整理/提取文字/」也能认
        events = _run_with_model({"dir": self.parent, "kb_type": "产品", "providers": self.dummy_provs})
        f = self._file(events)
        self.assertEqual(f["name"], "产品知识库")
        st = self._kb_stats(events)
        self.assertEqual(st["kb_type"], "产品")
        self.assertEqual([e.get("type") for e in events][-1], "done")

    def test_custom_title(self):
        events = _run_with_model({"dir": self.root, "title": "金牌销售手册", "providers": self.dummy_provs})
        self.assertEqual(self._file(events)["name"], "金牌销售手册")

    def test_file_carries_markdown_for_import(self):
        # file 事件除 docx b64 外还须带成品整本「正文 markdown」（text）——后端「一键导入知识库」据它切条入库，
        # 绝不另跑一遍模型。正文应是带章节标题（##）的 markdown，且含逐章扩写出的内容。
        events = _run_with_model({"dir": self.root, "providers": self.dummy_provs})
        f = self._file(events)
        self.assertIn("text", f, "file 事件应带成品正文 markdown，供后端一键导入知识库切条入库")
        md = f["text"]
        self.assertTrue(md.strip(), "成品正文不应为空")
        self.assertIn("##", md, "成品正文应是带章节标题的 markdown")
        self.assertIn("本章正文", md, "正文应含逐章扩写出的内容（假模型 expand 产物）")

    def test_harvest_image_timeout_emits_recoverable_restart(self):
        from chatlog_organizer import wechat_materials as wm
        old = wm.make_image_describer

        def fatal_describer(_providers, **_kwargs):
            def describe(_path):
                raise _digest.FatalModelTimeout("image timeout")
            return describe, ""

        wm.make_image_describer = fatal_describer
        src = tempfile.mkdtemp()
        dest = tempfile.mkdtemp()
        try:
            with open(os.path.join(src, "x.png"), "wb") as f:
                f.write(b"\x89PNG\r\n\x1a\n" + b"x" * 100)
            with self.assertRaises(SystemExit) as ctx:
                _run({"dir": dest, "harvest": True, "source_roots": [src],
                      "providers": self.dummy_provs, "run_id": "run-image"})
            self.assertEqual(ctx.exception.code, 75)
        finally:
            wm.make_image_describer = old
            shutil.rmtree(src, ignore_errors=True)
            shutil.rmtree(dest, ignore_errors=True)

    def test_harvest_first_then_compile(self):
        # 用户一键流：harvest=True + source_roots（一份明文 .txt）→ 引擎先归集、抽 md、再汇编，
        # 用户不必先手点「整理」。应先吐带「归集」字样的 status，再恰一份 docx、一个总 done；
        # 且确实把资料归集落盘（dest 下生成「微信资料整理/提取文字」）。
        src = tempfile.mkdtemp()
        dest = tempfile.mkdtemp()
        try:
            with open(os.path.join(src, "销售资料.txt"), "w", encoding="utf-8") as f:
                f.write("客户最关心交付周期与价格，本地部署是卖点，常被竞品压价。")
            events = _run_with_model({
                "dir": dest, "harvest": True, "source_roots": [src],
                "providers": self.dummy_provs,
            })
            md_layer = os.path.isdir(os.path.join(dest, "微信资料整理", "提取文字"))
        finally:
            shutil.rmtree(src, ignore_errors=True)
            shutil.rmtree(dest, ignore_errors=True)
        types = [e.get("type") for e in events]
        self.assertEqual(types[-1], "done")
        self.assertTrue(
            any(e.get("type") == "status" and "归集" in (e.get("text") or "") for e in events),
            "一键流应先吐『归集』进度 status")
        f = self._file(events)
        self.assertEqual(f["ext"], "docx")
        self.assertEqual(f["name"], "销售知识库")
        self.assertTrue(md_layer, "一键流应把资料归集落盘并抽出『提取文字』那一层")

    def test_harvest_surfaces_dat_recovery_stats(self):
        # #215〔自检／查漏〕：归集时从微信 .dat 还原的战果，必须经一条 materials_stats 透出到 stdout——
        # 后端 kbcompile 据它在「知识库已生成」那句里如实告诉用户（#214 只补了前端没入口的 materials 任务、白说了）。
        # 这条钉死「引擎→后端」那个接缝：能还原的 .dat 必出 materials_stats(dat_recovered≥1)；没 .dat 时绝不冒这条。
        # ① 源里有一份明文 .txt（供汇编）＋ 一张能还原的 .dat（XOR 混淆 JPEG）→ 应吐 materials_stats 报 dat_recovered=1
        src = tempfile.mkdtemp()
        dest = tempfile.mkdtemp()
        try:
            with open(os.path.join(src, "销售资料.txt"), "w", encoding="utf-8") as f:
                f.write("客户最关心交付周期与价格，本地部署是卖点，常被竞品压价。")
            with open(os.path.join(src, "缩略图.dat"), "wb") as f:
                f.write(_xor(_FAKE_JPG, 0x5A))   # 单字节异或的混淆 JPEG：引擎认得出头、能逐字节还原
            events = _run_with_model({
                "dir": dest, "harvest": True, "source_roots": [src],
                "providers": self.dummy_provs,
            })
        finally:
            shutil.rmtree(src, ignore_errors=True)
            shutil.rmtree(dest, ignore_errors=True)
        self.assertEqual([e.get("type") for e in events][-1], "done")
        ms = [e for e in events if e.get("type") == "materials_stats"]
        # .dat 战果事件（另有「图片/扫描PDF识别战果」事件是2026-07-22图片→markdown新增·两条各管各的）
        ms_dat = [e for e in ms if "dat_recovered" in e]
        self.assertEqual(len(ms_dat), 1, "归集还原了 .dat，就该恰吐一条 dat 战果 materials_stats 透出给后端")
        self.assertEqual(ms_dat[0].get("dat_recovered"), 1, "能还原的 .dat 必如实报 dat_recovered（否则用户永远看不到这张图被救回）")
        self.assertEqual(ms_dat[0].get("dat_undecodable"), 0, "这张能还原、没有认不出的，undecodable 应为 0")

        # ② 源里没有任何 .dat：绝不平白冒出 materials_stats（守住「没还原就半个字不提」的闸）
        src2 = tempfile.mkdtemp()
        dest2 = tempfile.mkdtemp()
        try:
            with open(os.path.join(src2, "产品资料.txt"), "w", encoding="utf-8") as f:
                f.write("支持本地部署，单机可跑，初次配置较繁。")
            events2 = _run_with_model({
                "dir": dest2, "harvest": True, "source_roots": [src2],
                "providers": self.dummy_provs,
            })
        finally:
            shutil.rmtree(src2, ignore_errors=True)
            shutil.rmtree(dest2, ignore_errors=True)
        self.assertEqual([e.get("type") for e in events2][-1], "done")
        self.assertFalse(any(e.get("type") == "materials_stats" for e in events2),
                         "这一趟没 .dat，就绝不冒出 materials_stats（守住『没还原就不提』的闸）")

    def test_harvest_reports_files_it_could_not_copy(self):
        """归集途中目标盘写满：没拷成几份要报给后端；一份都没拷成就直接说明原因，不能让用户以为是文件夹选错了。"""
        real_copy = shutil.copy2

        def run(good):
            src, dest = tempfile.mkdtemp(), tempfile.mkdtemp()

            def copy(a, b, **kw):
                if os.path.basename(a) in good:
                    return real_copy(a, b, **kw)
                raise OSError(28, "No space left on device")

            try:
                for i in range(3):
                    with open(os.path.join(src, f"资料{i}.txt"), "w", encoding="utf-8") as f:
                        f.write(f"第 {i} 份：客户最关心交付周期与价格，本地部署是卖点。")
                shutil.copy2 = copy
                return _run_with_model({"dir": dest, "harvest": True, "source_roots": [src], "providers": self.dummy_provs})
            finally:
                shutil.copy2 = real_copy
                shutil.rmtree(src, ignore_errors=True)
                shutil.rmtree(dest, ignore_errors=True)

        events = run({"资料0.txt"})
        self.assertEqual(events[-1].get("type"), "done")
        self.assertEqual([e.get("copy_failed") for e in events if e.get("type") == "materials_stats"], [2])

        events = run(set())
        self.assertEqual(events[-1].get("type"), "error")
        self.assertRegex(events[-1]["error"], "3 份资料一份都没拷过来.*磁盘满了")

    def test_extract_only_no_base_folder_only_md_then_word(self):
        # 「批量整理知识库」面板（extract_only=True）：用户 2026-06-19 实机点明「两个功能不要共用同一条流」
        # 「不需要把原文件分类导入导出夹、只要 md＋最后的知识库 Word」。故导出夹里**只**抽出「提取文字/」——
        # 绝不建「微信资料整理」子夹、绝不拷原件分类副本、绝不写清单；且照样汇编出 docx（成品 Word 由后端据 b64 落盘）。
        src = tempfile.mkdtemp()
        dest = tempfile.mkdtemp()
        try:
            with open(os.path.join(src, "销售资料.txt"), "w", encoding="utf-8") as f:
                f.write("客户最关心交付周期与价格，本地部署是卖点，常被竞品压价。")
            # 放一份图片原件：extract_only 抽不出文字、绝不该把它拷进导出夹
            with open(os.path.join(src, "照片.jpg"), "wb") as f:
                f.write(b"JPG-BYTES")
            events = _run_with_model({
                "dir": dest, "harvest": True, "extract_only": True, "source_roots": [src],
                "providers": self.dummy_provs,
            })
            has_base = os.path.exists(os.path.join(dest, "微信资料整理"))
            md_layer = os.path.isdir(os.path.join(dest, "提取文字"))
            top = sorted(os.listdir(dest))
        finally:
            shutil.rmtree(src, ignore_errors=True)
            shutil.rmtree(dest, ignore_errors=True)
        types = [e.get("type") for e in events]
        self.assertEqual(types[-1], "done")
        f = self._file(events)
        self.assertEqual(f["ext"], "docx")
        self.assertEqual(f["name"], "销售知识库")
        self.assertFalse(has_base, "extract_only 绝不在导出夹建「微信资料整理」子夹（与微信资料整理面板分家）")
        self.assertTrue(md_layer, "md 应直接抽到导出夹的「提取文字/」里")
        self.assertEqual(top, ["提取文字"], "导出夹里只该有「提取文字/」——绝无原件分类副本/清单（Word 引擎只回吐 b64、由后端落盘）")
        self.assertTrue(
            any(e.get("type") == "status" and "不拷原件" in (e.get("text") or "") for e in events),
            "extract_only 应吐『只抽文字、不拷原件』的进度 status")

    def test_missing_dir_is_friendly_error(self):
        events = _run({"providers": self.dummy_provs})
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("资料文件夹", events[0]["error"])

    def test_nonexistent_dir_is_friendly_error(self):
        events = _run({"dir": os.path.join(self.root, "并不存在"), "providers": self.dummy_provs})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("没找到", events[0]["error"])

    def test_missing_md_layer_is_friendly_error(self):
        empty = tempfile.mkdtemp()
        try:
            events = _run({"dir": empty, "providers": self.dummy_provs})
        finally:
            shutil.rmtree(empty, ignore_errors=True)
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("提取文字", events[0]["error"])

    def test_no_model_is_friendly_error(self):
        events = _run({"dir": self.root})   # 没 providers / baseURL+model
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("模型", events[0]["error"])

    def test_no_material_does_not_fabricate(self):
        # 「提取文字」存在但没有有效 md（空目录）→ 汇编返回 [] → 友好告知、绝不编造空知识库（且没料是在
        # compile 阶段返回、没连模型，故无 file 事件）
        bare = tempfile.mkdtemp()
        os.makedirs(os.path.join(bare, "提取文字"))
        try:
            events = _run({"dir": bare, "providers": self.dummy_provs})
        finally:
            shutil.rmtree(bare, ignore_errors=True)
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("没有编造", events[0]["error"])
        self.assertFalse(any(e.get("type") == "file" for e in events))

    def test_bad_json_is_friendly_error(self):
        events = _run("{not json")
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["type"], "error")

    def test_registered_subcommand(self):
        parser = cli.build_parser()
        ns = parser.parse_args(["knowledge-base"])
        self.assertIs(ns.func, cli.cmd_knowledge_base)


if __name__ == "__main__":
    unittest.main()
