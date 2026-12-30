# -*- coding: utf-8 -*-
"""门禁：对话工具 `organize_materials`（微信资料整理·不靠密钥）的接线契约。

让对话窗口也能用「微信资料整理」：把硬盘上的明文资料分类、去重归集，再把文档抽成 markdown。
脱机（临时假源目录、不碰真微信、不连模型）钉死——给原始夹就归集分类去重+抽 md、如实报清单、
没给 save_to 友好要、原始夹不存在友好告知、只读源不动原件、工具在注册表挂载无误。
归集/抽取核心另有 test_wechat_materials.py（11 条）钉死；本文件只钉「对话工具接线」这一层。
跑法（在 engine/ 目录下）：python -m unittest tests.test_materials_tool -v
"""
import os
import shutil
import tempfile
import unittest

from owlagent_engine import tools
from chatlog_organizer import wechat_materials as wm


class TestOrganizeMaterialsTool(unittest.TestCase):
    def setUp(self):
        self.src = tempfile.mkdtemp()
        self.dest = tempfile.mkdtemp()
        # 一份文档 + 一份内容完全相同的副本（验去重）+ 一张图片（验分类）
        with open(os.path.join(self.src, "拜访笔记.txt"), "w", encoding="utf-8") as f:
            f.write("这是一份客户拜访笔记：客户关心价格与交付周期。")
        with open(os.path.join(self.src, "拜访笔记-副本.txt"), "w", encoding="utf-8") as f:
            f.write("这是一份客户拜访笔记：客户关心价格与交付周期。")
        with open(os.path.join(self.src, "名片.png"), "wb") as f:
            f.write(b"\x89PNG\r\n\x1a\n" + b"fakeimage" * 4)

    def tearDown(self):
        tools.set_task_progress(None)  # 别把进度回调泄漏到别的用例（下面那条会装一个捕获器）
        shutil.rmtree(self.src, ignore_errors=True)
        shutil.rmtree(self.dest, ignore_errors=True)

    def test_happy_harvests_dedups_extracts_and_reports(self):
        out = tools.tool_organize_materials({"source_folder": self.src, "save_to": self.dest})
        self.assertIsInstance(out, dict, "正常应返回带清单文本+小气泡的结构")
        text = out["text"]
        self.assertIn("微信资料整理", text, "清单应点明归集到「微信资料整理」文件夹")
        # 真落了盘：dest/微信资料整理/ 下有分类，且文档抽出了 markdown
        base = os.path.join(self.dest, wm.BASE_FOLDER)
        self.assertTrue(os.path.isdir(base), "应在 save_to 下建出「微信资料整理」")
        self.assertTrue(os.path.isdir(os.path.join(base, wm.MD_FOLDER)), "文档应抽成 markdown 落进「提取文字」")
        # 去重生效：两份同内容 txt 只收一份
        docs = os.listdir(os.path.join(base, "文档"))
        self.assertEqual(len(docs), 1, "同内容附件去重后只收一份（绝不翻倍）")
        # 图片归位
        self.assertEqual(len(os.listdir(os.path.join(base, "图片"))), 1, "图片应归到「图片」类")
        # 只读源：原件三个都还在，一个都没被移动/删除
        for n in ("拜访笔记.txt", "拜访笔记-副本.txt", "名片.png"):
            self.assertTrue(os.path.exists(os.path.join(self.src, n)), f"只读源、绝不动原件：{n} 应还在")

    def test_rerun_in_chat_does_not_duplicate(self):
        # 用户在对话里「整理一下」之后又「再整理一遍」是常事——第二遍必须认出已收的、只补新增，绝不翻倍，
        # 也绝不因为「这次没有新料」就错报「没找到能整理的资料」（重跑时已收份数是累计的、仍 > 0）。
        # 这条把「重跑即续传不翻倍」钉到对话工具这一层（归集核心的断点续传另有 test_wechat_materials 钉死）。
        first = tools.tool_organize_materials({"source_folder": self.src, "save_to": self.dest})
        self.assertIsInstance(first, dict)
        docs_dir = os.path.join(self.dest, wm.BASE_FOLDER, "文档")
        pics_dir = os.path.join(self.dest, wm.BASE_FOLDER, "图片")
        self.assertEqual(len(os.listdir(docs_dir)), 1, "首次：同内容附件去重后只收一份")
        second = tools.tool_organize_materials({"source_folder": self.src, "save_to": self.dest})
        self.assertIsInstance(second, dict, "重跑仍正常出清单（认出已收的、绝不错报『没料』让人以为资料没了）")
        self.assertEqual(len(os.listdir(docs_dir)), 1, "重跑认出已收的、绝不翻倍（绝不冒出 _2 副本）")
        self.assertEqual(len(os.listdir(pics_dir)), 1, "图片同理：重跑不翻倍")

    def test_missing_save_to_is_friendly(self):
        msg = tools.tool_organize_materials({"source_folder": self.src})
        self.assertIsInstance(msg, str)
        self.assertIn("哪个文件夹", msg)

    def test_missing_source_folder_is_friendly(self):
        msg = tools.tool_organize_materials(
            {"source_folder": os.path.join(self.src, "查无此夹"), "save_to": self.dest})
        self.assertIsInstance(msg, str)
        self.assertIn("没找到", msg)

    def test_empty_source_is_friendly_not_false_success(self):
        # 体验第一：用户指了个「存在但没有可整理资料」的文件夹（空夹）时——
        # 要友好一句话告知「这夹里没找到能整理的资料、换一个」，并点名是哪个夹（方便换），
        # 绝不能返回小气泡结构谎称「已整理 0 份资料」（line 740 那道 collected==0 的护栏不许被摘掉）。
        empty = tempfile.mkdtemp()
        try:
            out = tools.tool_organize_materials({"source_folder": empty, "save_to": self.dest})
            self.assertIsInstance(out, str, "没料时应友好一句话告知，绝不返回谎称已整理 N 份的结构")
            self.assertIn("没找到", out)
            self.assertIn(empty, out, "要点名是哪个文件夹没料，方便用户换一个")
        finally:
            shutil.rmtree(empty, ignore_errors=True)

    def test_reports_sensitive_and_dat_and_protects_privacy(self):
        # 如实报清单 + 隐私焊死：源里混入敏感凭据文件和 .dat 混淆图，经对话工具整理时——
        # 报告须如实点出「涉及密钥…没收」与「.dat…待解码」（绝不谎报），且敏感文件绝不被拷进资料夹任何角落（隐私底线）。
        with open(os.path.join(self.src, "credentials.txt"), "wb") as f:
            f.write(b"secret-token")            # 文件名含 credential → 命中敏感、不收
        with open(os.path.join(self.src, "thumb.dat"), "wb") as f:
            f.write(b"OBFUSCATED-IMG")          # .dat 混淆图 → 单独计数、待解码
        out = tools.tool_organize_materials({"source_folder": self.src, "save_to": self.dest})
        self.assertIsInstance(out, dict)
        text = out["text"]
        self.assertIn("涉及密钥", text, "敏感文件没收要如实报（绝不谎报）")
        self.assertIn(".dat", text, ".dat 混淆图要如实点名、说待解码")
        base = os.path.join(self.dest, wm.BASE_FOLDER)
        for _root, _dirs, files in os.walk(base):
            self.assertNotIn("credentials.txt", files, "敏感凭据文件绝不拷进资料夹（隐私底线）")

    def test_reports_untranscribed_media_honestly(self):
        # 如实不谎报·体验第一：微信资料里大量是语音/视频，本机没装语音识别模型(ASR)时它们转不出文字、只能跳过——
        # 整理报告必须如实点出「另有 N 个音/视频没转成文字」，绝不让用户以为语音/视频凭空消失了。
        with open(os.path.join(self.src, "语音留言.mp3"), "wb") as f:
            f.write(b"ID3fake-audio-bytes")          # .mp3 → 归类「音频」
        # 钉死「没探到 ASR」这一确定条件（强制成 None，不看测试机真实状态），专验没装识别模型时的如实播报
        orig = wm._default_media_transcriber
        wm._default_media_transcriber = lambda: None
        try:
            out = tools.tool_organize_materials({"source_folder": self.src, "save_to": self.dest})
        finally:
            wm._default_media_transcriber = orig
        self.assertIsInstance(out, dict)
        self.assertIn("没转成文字", out["text"],
                      "没装识别模型时音视频转不出文字要如实点出（绝不让用户以为语音/视频消失了）")
        self.assertEqual(
            len(os.listdir(os.path.join(self.dest, wm.BASE_FOLDER, "音频"))), 1, "音视频原件应归到「音频」类")
        self.assertTrue(os.path.exists(os.path.join(self.src, "语音留言.mp3")), "只读源、绝不动原件")

    def test_harvest_extract_not_silent_reports_progress(self):
        # 体验第一·别让用户对着不动的界面干猜：归集→抽文字稿这一段资料一多要跑上一阵，
        # 先前在对话里是**静默**的（面板早有进度、这条对话工具漏了，正是 #453 在 make_knowledge_base_doc
        # 修过的姊妹缺口，一类毛病同类处一起修）。这条钉死：对话工具跑归集/抽取时必经 _task_status 实时播报，
        # 至少「正在归集…」和「已归集 N 份…抽成文字稿…」两句自带播报要落到进度通道（这两句与源大小无关、
        # 必现；逐文件明细按每 50/25 个才播一次、小测试源不触发，故不依赖它，与 #453 工具门禁同一判法）。
        captured = []
        tools.set_task_progress(lambda t: captured.append(t))
        out = tools.tool_organize_materials({"source_folder": self.src, "save_to": self.dest})
        self.assertIsInstance(out, dict, "正常应出清单（顺带证明整条真跑过、播报不是空转）")
        self.assertTrue(
            any("正在归集" in t for t in captured),
            "归集阶段必须实时播报『正在归集…』，绝不静默让用户干等")
        self.assertTrue(
            any(("已归集" in t and "抽成文字稿" in t) for t in captured),
            "抽文字稿阶段必须播报『已归集 N 份…正在抽成文字稿…』，绝不静默")

    def test_registry_wired(self):
        spec = tools.TOOLS["organize_materials"]
        self.assertIs(spec["execute"], tools.tool_organize_materials)
        self.assertTrue(spec["side_effect"])
        self.assertFalse(spec["terminal"])
        props = spec["parameters"]["properties"]
        for key in ("save_to", "source_folder"):
            self.assertIn(key, props)


if __name__ == "__main__":
    unittest.main()
