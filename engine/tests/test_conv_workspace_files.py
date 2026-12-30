# -*- coding: utf-8 -*-
"""门禁：对话工作区「跨轮文件发现」——AI 生成的文档/音视频镜像进 conv 工作区 + 历史轮上传按显示名从磁盘兜回。

用户 2026-07-02 真机两坑：
  (A) 上传 word 做一个任务、同一对话再发第二个任务 → "找不到文档"；
  (B) 让 AI 做一个 word、同一对话再让它把这个 word 做成 PPT → "找不到文档"（对话文件夹是空的）。
根因统一＝一段对话里的文件在后续轮次不可靠地"找得到"：
  · AI **生成**的文档从没写进对话工作区(conv-<id>)，只发了下载卡片 → (B) 里"把刚生成的X做成PPT"当场空；
  · 用户**上传**的文件字节前端跨轮不再重发、引擎每轮全新子进程内存清单清空 → (A) 里"上一轮传的这一轮读"落空
    （文件其实还在 _pending_uploads/ 磁盘上）。
两条一起钉死：
  ① run_tool 出**文档/音视频**成品时同名镜像进对话工作区，落盘名 = 下载卡片显示名（含全角括号等）；
     图片不进；只在 OWLAGENT_FS_ROOT 已分配（真有对话工作区）时才镜像。
  ② 按显示名找不到内存清单时，去磁盘兜（工作区根的镜像成品 + _pending_uploads 的历史上传），带不带扩展名都能命中。
谁日后把镜像摘了 / 把磁盘兜底删了，"接着把刚生成的做成PPT""上一轮传的这一轮读"就会再次找不到——这里当场红灯。

全程离线：python-docx 现造文档，绝不连网、绝不调任何模型。
"""
import base64
import io
import os
import shutil
import tempfile
import unittest

from owlagent_engine import tools
from owlagent_engine import prompt

_DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
_XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def _data_url(mime, raw):
    return "data:%s;base64,%s" % (mime, base64.b64encode(raw).decode("ascii"))


def _docx_bytes(text):
    from docx import Document

    d = Document()
    d.add_paragraph(text)
    buf = io.BytesIO()
    d.save(buf)
    return buf.getvalue()


class _WorkspaceBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="owlagent_convws_")
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp
        tools._UPLOADED_PDFS.clear()
        tools._UPLOADED_FILES.clear()

    def tearDown(self):
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        tools._UPLOADED_PDFS.clear()
        tools._UPLOADED_FILES.clear()
        shutil.rmtree(self._tmp, ignore_errors=True)


class TestGeneratedDocMirroredToWorkspace(_WorkspaceBase):
    """① AI 生成的文档要同名镜像进对话工作区，下一轮能按名接着加工（专治场景 B）。"""

    # 用户明令的硬约束：conv 工作区里保存的文件名（主名）= 下载卡片显示名，逐字一致（含全角括号）。
    _TITLE = "今日新闻简报（2026年7月2日）"

    def test_make_document_lands_in_workspace_with_exact_card_name(self):
        _out, side = tools.run_tool("make_document", {
            "title": self._TITLE, "format": "docx",
            "content": "# " + self._TITLE + "\n\n今天的要点：一、二、三。",
        })
        ev = side.get("file")
        self.assertIsInstance(ev, dict, "make_document 应回一张文件下载卡片")
        card_name = ev["name"]
        self.assertEqual(card_name, self._TITLE, "下载卡片名就是标题（不含扩展名）")
        # 工作区根里应出现同名文件；主名（去扩展名）与卡片名**逐字相同**——全角括号绝不被改写/转义。
        p = os.path.join(self._tmp, self._TITLE + ".docx")
        self.assertTrue(os.path.isfile(p), "生成的 Word 必须镜像进对话工作区，供下一轮接着加工")
        self.assertEqual(os.path.splitext(os.path.basename(p))[0], card_name,
                         "工作区落盘主名必须与下载卡片名逐字一致（用户明令）")

    def test_mirrored_doc_readable_next_turn_by_both_names(self):
        body = "合同金额十万元，交付日期以附件为准。"
        tools.run_tool("make_document", {
            "title": self._TITLE, "format": "docx",
            "content": "# " + self._TITLE + "\n\n" + body,
        })
        # 模拟"下一轮"全新子进程：内存清单 + 只读去重缓存都清空（磁盘上的镜像文件仍在；每轮本是独立进程）。
        tools._UPLOADED_FILES.clear()
        tools._UPLOADED_PDFS.clear()
        tools._READ_SERVED.clear()
        # 模型带扩展名读 → 直接命中工作区镜像文件。
        out1 = tools.tool_read_file({"path": self._TITLE + ".docx"})
        self.assertNotIn("没找到这个文件", out1, "带扩展名读刚生成的文档不该找不到")
        self.assertIn("合同金额十万元", out1)
        # 又一轮（独立进程）：模型照下载卡片名（不带扩展名）读 → 也要能兜回那份 .docx。
        tools._READ_SERVED.clear()
        out2 = tools.tool_read_file({"path": self._TITLE})
        self.assertNotIn("没找到这个文件", out2, "按下载卡片名（不带扩展名）读也要能兜回")
        self.assertIn("合同金额十万元", out2)

    def test_transform_document_finds_generated_doc_next_turn(self):
        """场景 B 正题：把"刚生成的 Word"逐段转换（做成 PPT 前常先抽正文）也要按名找得到。"""
        from unittest import mock

        from docx import Document

        from owlagent_engine import digest

        old_providers = tools._CHAT_PROVIDERS
        tools._CHAT_PROVIDERS = [{"baseURL": "http://test", "model": "test-model"}]
        try:
            tools.run_tool("make_document", {
                "title": self._TITLE, "format": "docx",
                "content": "# " + self._TITLE + "\n\n第一条要闻。第二条要闻。",
            })
            tools._UPLOADED_FILES.clear()
            tools._UPLOADED_PDFS.clear()
            # transform_document 按下载卡片名（不带扩展名）取原文：不该报"文件不存在"。
            # 保留一次空产出后的重试，第二次回传带可辨记号的正文，确保实际取回并转换了文件。
            def complete(providers, system, user, **kwargs):
                return "" if dialogue.call_count == 1 else user.replace("第一条要闻", "第一条本地润色要闻")

            with mock.patch.object(digest, "_summarize", side_effect=complete) as dialogue:
                out = tools.tool_transform_document({"source_path": self._TITLE, "instruction": "润色"})
            missing = isinstance(out, str) and ("source_path 指的文件不存在" in out or "没拿到要转换的原文" in out)
            self.assertFalse(missing, "刚生成的文档必须能按名兜回、绝不报文件不存在：" + str(out)[:120])
            self.assertEqual(dialogue.call_count, 2)
            for attempt in dialogue.call_args_list:
                self.assertIn("第一条要闻。第二条要闻。", attempt.args[2])
            self.assertIsInstance(out, dict)
            doc = Document(io.BytesIO(base64.b64decode(out["side"]["file"]["b64"])))
            self.assertIn("第一条本地润色要闻。第二条要闻。", "\n".join(p.text for p in doc.paragraphs))
        finally:
            tools._CHAT_PROVIDERS = old_providers

    def test_documents_and_audio_mirrored(self):
        docx_ev = {"name": "纪要", "mime": _DOCX_MIME, "ext": "docx",
                   "b64": base64.b64encode(_docx_bytes("会议纪要正文")).decode("ascii")}
        mp3_ev = {"name": "语音播报", "mime": "audio/mpeg", "ext": "mp3",
                  "b64": base64.b64encode(b"ID3 fake audio").decode("ascii")}
        tools._mirror_output_docs_to_workspace({"file": docx_ev})
        tools._mirror_output_docs_to_workspace({"file": mp3_ev})
        self.assertTrue(os.path.isfile(os.path.join(self._tmp, "纪要.docx")), "文档要镜像")
        self.assertTrue(os.path.isfile(os.path.join(self._tmp, "语音播报.mp3")), "音频源文件也要镜像供后续处理")

    def test_multi_volume_files_all_mirrored(self):
        evs = [
            {"name": "长稿（卷1·共2）", "mime": _DOCX_MIME, "ext": "docx",
             "b64": base64.b64encode(_docx_bytes("卷一")).decode("ascii")},
            {"name": "长稿（卷2·共2）", "mime": _DOCX_MIME, "ext": "docx",
             "b64": base64.b64encode(_docx_bytes("卷二")).decode("ascii")},
        ]
        tools._mirror_output_docs_to_workspace({"files": evs})
        self.assertTrue(os.path.isfile(os.path.join(self._tmp, "长稿（卷1·共2）.docx")))
        self.assertTrue(os.path.isfile(os.path.join(self._tmp, "长稿（卷2·共2）.docx")))

    def test_mirror_gated_on_fs_root(self):
        """没分配对话工作区（OWLAGENT_FS_ROOT 未设）→ 绝不镜像（不污染兜底工作区/无关单测）。"""
        os.environ.pop("OWLAGENT_FS_ROOT", None)
        alt = tempfile.mkdtemp(prefix="owlagent_appdata_")
        old_app = os.environ.get("OWLAGENT_APP_DATA")
        os.environ["OWLAGENT_APP_DATA"] = alt
        try:
            docx_ev = {"name": "不该落地", "mime": _DOCX_MIME, "ext": "docx",
                       "b64": base64.b64encode(_docx_bytes("x")).decode("ascii")}
            tools._mirror_output_docs_to_workspace({"file": docx_ev})
            self.assertFalse(os.path.isfile(os.path.join(alt, "workspace", "不该落地.docx")),
                             "没分配对话工作区就绝不镜像")
        finally:
            if old_app is None:
                os.environ.pop("OWLAGENT_APP_DATA", None)
            else:
                os.environ["OWLAGENT_APP_DATA"] = old_app
            os.environ["OWLAGENT_FS_ROOT"] = self._tmp  # 复位，交回 tearDown
            shutil.rmtree(alt, ignore_errors=True)

    def test_mirror_overwrites_same_name(self):
        """同一对话里重名成品以最新为准（覆盖，不堆副本）。"""
        ev1 = {"name": "周报", "mime": _DOCX_MIME, "ext": "docx",
               "b64": base64.b64encode(_docx_bytes("第一版内容")).decode("ascii")}
        ev2 = {"name": "周报", "mime": _DOCX_MIME, "ext": "docx",
               "b64": base64.b64encode(_docx_bytes("第二版内容·已更新")).decode("ascii")}
        tools._mirror_output_docs_to_workspace({"file": ev1})
        tools._mirror_output_docs_to_workspace({"file": ev2})
        out = tools.tool_read_file({"path": "周报.docx"})
        self.assertIn("第二版内容", out, "重名成品以最新为准")
        self.assertNotIn("第一版内容", out)


class TestPriorTurnUploadFoundOnDisk(_WorkspaceBase):
    """② 上一轮上传的文件、这一轮内存清单清空后，仍要能按显示名从磁盘兜回（专治场景 A）。"""

    def test_prior_turn_upload_found_after_registry_cleared(self):
        f = {"name": "汪总文档.docx", "mime": _DOCX_MIME,
             "dataUrl": _data_url(_DOCX_MIME, _docx_bytes("这是汪总的项目文档：合同金额与交付时间。"))}
        tools.enrich_attachments_in_messages([{"role": "user", "content": "读一下", "files": [f]}])
        self.assertIsNotNone(tools._match_uploaded_file_by_name("汪总文档.docx"), "本轮内存清单能兜回")
        # 下一轮：全新子进程 → 内存清单清空（磁盘 _pending_uploads 里那份还在）。
        tools._UPLOADED_FILES.clear()
        tools._UPLOADED_PDFS.clear()
        rec = tools._match_uploaded_file_by_name("汪总文档.docx")
        self.assertIsNotNone(rec, "上一轮上传这一轮仍要能按显示名从磁盘兜回")
        self.assertTrue(os.path.isfile(rec["path"]))
        out = tools.tool_read_file({"path": "汪总文档.docx"})
        self.assertNotIn("没找到这个文件", out, "上一轮上传这一轮 read_file 不该报找不到")
        self.assertIn("合同金额", out)

    def test_absent_name_still_missing(self):
        self.assertIsNone(tools._match_uploaded_file_by_name("压根没传过.docx"), "没传过的名字绝不乱兜")
        self.assertIsNone(tools._find_stashed_upload_on_disk("压根没传过.docx"))
        out = tools.tool_read_file({"path": "压根没传过.docx"})
        if isinstance(out, dict):  # 没找到现带 side.error 结构化信号（2026-08-16）；文本口径不变
            self.assertTrue(out.get("side", {}).get("error"))
            out = out.get("text", "")
        self.assertIn("没找到这个文件", out)

    def test_disk_scan_ext_filter_and_bare_name(self):
        p = tools._stash_attachment_bytes("报表.xlsx", _XLSX_MIME, _data_url(_XLSX_MIME, b"PKfake-xlsx-bytes"))
        self.assertTrue(p and os.path.isfile(p))
        tools._UPLOADED_FILES.clear()
        self.assertTrue(tools._find_stashed_upload_on_disk("报表.xlsx"), "要 .xlsx → 命中")
        self.assertIsNone(tools._find_stashed_upload_on_disk("报表.docx"), "要 .docx（错扩展名）→ 不命中")
        self.assertTrue(tools._find_stashed_upload_on_disk("报表"), "只给主名（不带扩展名）→ 命中")

    def test_pdf_prior_turn_found_on_disk(self):
        p = tools._stash_pdf_bytes("报告.pdf", _data_url("application/pdf", b"%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n"))
        self.assertTrue(p and os.path.isfile(p))
        tools._UPLOADED_PDFS.clear()
        tools._UPLOADED_FILES.clear()
        rec = tools._match_uploaded_pdf_by_name("报告.pdf")
        self.assertIsNotNone(rec, "上一轮上传的 PDF 这一轮仍能按名从磁盘兜回")
        self.assertTrue(os.path.isfile(rec["path"]))
        self.assertIsNotNone(tools._match_uploaded_pdf_by_name("报告"), "只给主名也能兜回 PDF")

    def test_disk_scan_most_recent_wins(self):
        """同显示名、内容不同 → 两个不同指纹落点；取最近改动的那份。"""
        p_old = tools._stash_attachment_bytes("稿.docx", _DOCX_MIME, _data_url(_DOCX_MIME, _docx_bytes("旧版内容")))
        p_new = tools._stash_attachment_bytes("稿.docx", _DOCX_MIME, _data_url(_DOCX_MIME, _docx_bytes("新版内容，最新")))
        self.assertTrue(p_old and p_new and p_old != p_new, "内容不同 → 落点不同（各按内容指纹）")
        early = os.path.getmtime(p_new) - 100
        os.utime(p_old, (early, early))  # 把旧那份 mtime 调早
        tools._UPLOADED_FILES.clear()
        self.assertEqual(tools._find_stashed_upload_on_disk("稿.docx"), p_new, "多份同名取最近改动的")


class TestListConversationFiles(_WorkspaceBase):
    """③ 把「本对话里生成/上传、现仍在」的文件列出来（注进 system 让 AI 先读再据它做新成品）。

    用户 2026-07-03 真机坑：搜新闻做成 Word 后让「做成 PPT」，AI 不看那份 Word、从头另做一个；
    根子在 AI 压根不知道「那份文件此刻就在对话工作区、可按名读取」。这一节钉死 list_conversation_files
    确实把这批文件列了出来（口径与 _find_stashed_upload_on_disk 一致：工作区根的成品 + _pending_uploads 的历史上传）。"""

    def _touch(self, name, raw=b"x"):
        p = os.path.join(self._tmp, name)
        with open(p, "wb") as fp:
            fp.write(raw)
        return p

    def test_generated_doc_appears_in_list(self):
        title = "今日新闻简报（2026年7月2日）"
        tools.run_tool("make_document", {
            "title": title, "format": "docx",
            "content": "# " + title + "\n\n要点一二三。",
        })
        names = [f["name"] for f in tools.list_conversation_files()]
        self.assertIn(title + ".docx", names, "AI 刚生成的文档必须出现在「本对话已有的文件」清单里")

    def test_prior_upload_listed_defingerprinted(self):
        """历史轮上传落盘名是 主名_12位指纹.ext；列出来要**去指纹**、显示用户看到的原名。"""
        tools._stash_attachment_bytes("报表.xlsx", _XLSX_MIME, _data_url(_XLSX_MIME, b"PKfake-xlsx"))
        names = [f["name"] for f in tools.list_conversation_files()]
        self.assertIn("报表.xlsx", names, "历史上传要按原名列出（去掉内容指纹）")
        self.assertFalse(any("_" in n and n.startswith("报表_") for n in names),
                         "绝不把带指纹的落盘名（报表_<指纹>.xlsx）直接摆给模型")

    def test_documents_and_av_listed_not_images(self):
        """文档与可继续探测/裁剪的音视频进清单；图片仍不在本范围。"""
        self._touch("纪要.docx")
        self._touch("语音.mp3")
        self._touch("海报.png")
        self._touch("片子.mp4")
        names = [f["name"] for f in tools.list_conversation_files()]
        for expected in ("纪要.docx", "语音.mp3", "片子.mp4"):
            self.assertIn(expected, names)
        self.assertNotIn("海报.png", names, "图片不在本次音视频源文件链范围内")

    def test_empty_without_fs_root(self):
        """没分配对话工作区 → 空清单（绝不去兜底工作区乱扒，也不污染无关场景）。"""
        self._touch("纪要.docx")
        os.environ.pop("OWLAGENT_FS_ROOT", None)
        try:
            self.assertEqual(tools.list_conversation_files(), [], "没 OWLAGENT_FS_ROOT 就返回空清单")
        finally:
            os.environ["OWLAGENT_FS_ROOT"] = self._tmp  # 复位，交回 tearDown

    def test_skips_dotfiles(self):
        self._touch(".secret.md")
        self._touch("正经.md")
        names = [f["name"] for f in tools.list_conversation_files()]
        self.assertIn("正经.md", names)
        self.assertNotIn(".secret.md", names, "隐藏文件不列")

    def test_most_recent_first_and_capped(self):
        for i in range(5):
            p = self._touch("稿%d.docx" % i)
            os.utime(p, (1000 + i, 1000 + i))  # 序号越大 mtime 越新
        got = tools.list_conversation_files(limit=3)
        self.assertEqual(len(got), 3, "limit=3 只列 3 个")
        self.assertEqual(got[0]["name"], "稿4.docx", "最近改动的排最前")

    def test_same_display_name_deduped(self):
        """同一份文件既是工作区根成品、又能从 _pending_uploads 去指纹成同名 → 只列一次。"""
        root_p = self._touch("稿.docx")
        os.utime(root_p, (2000, 2000))  # 根成品更新
        pend = tools._stash_attachment_bytes("稿.docx", _DOCX_MIME, _data_url(_DOCX_MIME, _docx_bytes("旧上传")))
        os.utime(pend, (1000, 1000))    # 历史上传更旧
        names = [f["name"] for f in tools.list_conversation_files()]
        self.assertEqual(names.count("稿.docx"), 1, "同显示名只留一份（取最近改动那份）")


class TestPromptGroundingBlock(unittest.TestCase):
    """④ build_system_prompt 要据 conversation_files 注入【本对话已有的文件】那节 + 铁律；没有文件就不注入。
    另有一条**静态兜底规则**（不依赖清单）：基于之前做过/传过的文件再做，先 read_file 读它、别从头另做、别原样发回。"""

    # 动态块的完整表头（区别于静态兜底规则里那句"见…【本对话已有的文件】那一节"的交叉引用——两者共前缀，用全名才不误伤）。
    _MARK = "【本对话已有的文件·可按名接着加工】"

    def test_block_injected_with_files_and_rule(self):
        sp = prompt.build_system_prompt(conversation_files=[
            {"name": "今日新闻简报.docx", "ext": "docx"},
            {"name": "客户名单.xlsx", "ext": "xlsx"},
        ])
        self.assertIn(self._MARK, sp, "有文件就要注入【本对话已有的文件】那节")
        self.assertIn("今日新闻简报.docx", sp)
        self.assertIn("客户名单.xlsx", sp)
        self.assertIn("read_file", sp, "要点名用 read_file 先读")
        self.assertIn("原样发回", sp, "要明令：绝不把旧文件原样发回")

    def test_no_block_when_no_files(self):
        for empty in (None, [], [{"name": ""}], [{"nope": 1}], "not-a-list"):
            sp = prompt.build_system_prompt(conversation_files=empty)
            self.assertNotIn(self._MARK, sp, "没有可接着加工的文件就绝不注入这节（不占 token、不误导）：%r" % (empty,))

    def test_static_backstop_rule_always_present(self):
        """哪怕这轮清单是空的（镜像偶发漏了 / 文件是罕见类型），静态兜底规则也一直在，教会正确行为。"""
        sp = prompt.build_system_prompt()
        self.assertIn("基于「之前做过", sp, "静态兜底规则必须常在")
        self.assertIn("先 `read_file` 读它", sp)


if __name__ == "__main__":
    unittest.main()
