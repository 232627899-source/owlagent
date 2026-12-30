# -*- coding: utf-8 -*-
"""9/27 自检提示词第二版·深挖（会话日志 / 运行日志挖出来的，引擎侧）：
① 品牌 LOGO：「不要出现 LOGO」不再算设计词、英文按整词认；办公计划里做海报照样套品牌（只有编程计划的素材才豁免）；
② 备用模型接手必须明说：你选的那个为什么没答上来、这一段改用了谁——状态播报 + 回执第一行，一轮一清；
③ 图片被内容审核拦下：说清原样重试没用、该换哪类说法（原先说「稍后重试 / 检查配置」）；
④ 改文档定位失败：一处都没找到说「没找到」并给最像的一段；跨段落、把表格一整行当 find 的写法点明怎么改。"""
import io
import os
import shutil
import tempfile
import unittest
from unittest import mock

from owlagent_engine import tools  # noqa: F401  先导 tools（真实加载顺序）
from owlagent_engine import brandstyle, digest, mediatools, roundreset


class TestBrandDesignDetection(unittest.TestCase):
    def test_negated_logo_and_latin_words(self):
        no = ["一只橘猫，画面中不要出现任何文字、LOGO、二维码或占位框", "画一只猫，不要品牌元素", "service visible review", "画一张风景照 without logo"]
        yes = ["帮我设计一张品牌海报", "做一张 VI 手册封面", "设计一个logo", "不要额外LOGO的海报", "给公司做个kv主视觉", "a piano logo design"]
        for t in no:
            self.assertFalse(brandstyle.is_design_image(t), t)
        for t in yes:
            self.assertTrue(brandstyle.is_design_image(t), t)

    def test_only_coding_plans_exempt_assets(self):
        saved = (list(tools._CODING_PLAN), tools._PLAN_KIND)
        try:  # 就地改、就地还原：计划列表别处可能拿着同一个对象，整个换掉会让两边对不上
            tools._CODING_PLAN[:] = [{"text": "做海报", "status": "doing"}]
            tools._PLAN_KIND = "office"
            self.assertFalse(mediatools._coding_assets_turn(), "办公计划：照样套品牌")
            tools._PLAN_KIND = "coding"
            self.assertTrue(mediatools._coding_assets_turn(), "编程计划：素材豁免照旧")
            tools._CODING_PLAN[:] = [{"text": "做完了", "status": "done"}]
            self.assertFalse(mediatools._coding_assets_turn())
        finally:
            tools._CODING_PLAN[:] = saved[0]
            tools._PLAN_KIND = saved[1]


class _Http500(Exception):
    code = 500


class TestBackupModelSaidPlainly(unittest.TestCase):
    def tearDown(self):
        digest._FALLBACK_NOTE["note"] = ""

    def test_backup_answer_is_disclosed_once(self):
        provs = [{"model": "甲模型", "baseURL": "https://a.invalid/v1"}, {"model": "乙模型", "baseURL": "https://b.invalid/v1"}]

        def fake(p, system, user, *a, **k):
            if p["model"] == "甲模型":
                raise _Http500("boom")
            return "乙写的整表"

        said = []
        with mock.patch.object(digest, "_complete", side_effect=fake):
            out = digest._summarize(provs, "sys", "user", status_cb=said.append)
        self.assertEqual(out, "乙写的整表")
        want = "你选的「甲模型」这次没答上来（服务商回了 HTTP 500），这一段改用了你配的备用模型「乙模型」"
        self.assertEqual(said, [want], "界面状态当场播")
        line = mediatools.fallback_note("edit_document")
        self.assertEqual(line, "（%s。）\n" % want, "回执第一行写明")
        self.assertEqual(mediatools.fallback_note("edit_document"), "", "取走即清，不串进下一次回执")

    def test_primary_ok_says_nothing_and_round_reset_clears(self):
        with mock.patch.object(digest, "_complete", return_value="甲写的"):
            digest._summarize([{"model": "甲模型", "baseURL": "https://a.invalid/v1"}], "s", "u")
        self.assertEqual(digest.take_fallback_note(), "")
        digest._FALLBACK_NOTE["note"] = "上一轮的"
        roundreset.reset_round_state()
        self.assertEqual(digest.take_fallback_note(), "", "上一轮的说明带不进这一轮")


class TestModerationMessage(unittest.TestCase):
    def test_moderation_rejection(self):
        for raw in ("请求被安全系统拦截，内容违反安全策略", "Your request was rejected by the safety system", "content_policy_violation"):
            msg = mediatools._friendly_image_error(Exception(raw))
            self.assertIn("内容审核", msg, raw)
            self.assertIn("原样重试也会被拦", msg)
            self.assertNotIn("稍后重试", msg)
        self.assertIn("密钥无效", mediatools._friendly_image_error(Exception("HTTP 401 invalid key")), "别的原因照旧")


class TestEditLocateMessages(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_d1_edit_")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_word_not_found_and_cross_paragraph(self):
        from docx import Document

        from owlagent_engine import docedit_ops

        p = os.path.join(self.tmp, "合同.docx")
        d = Document()
        d.add_paragraph("第一条 甲方负责供货。")
        d.add_paragraph("第二条 乙方按月付款。")
        d.save(p)
        with open(p, "rb") as f:
            raw = f.read()
        r = docedit_ops.edit_docx(raw, [{"op": "delete", "find": "第二条 乙方按季付款。"}, {"op": "delete", "find": "第一条 甲方负责供货。\n第二条 乙方按月付款。"}])
        joined = "\n".join(r["failed"])
        self.assertIn("delete 的 find 没找到", joined)
        self.assertIn("第 2 段", joined, "给最像的那一段")
        self.assertIn("跨了第 1、2 段", joined, "跨段的直接写跨了哪几段、怎么拆（2026-09-27 本机自检 F-06 起）")
        self.assertNotIn("定位不唯一", joined)
        dup = docedit_ops.edit_docx(raw, [{"op": "delete", "find": "条"}])
        self.assertIn("对上了 2 段（须唯一", "\n".join(dup["failed"]), "多处命中：说清要多带几个字")

    def test_xlsx_whole_row_find_explained(self):
        from openpyxl import Workbook

        from owlagent_engine import docedit_ops

        wb = Workbook()
        ws = wb.active
        ws.append(["姓名", "部门"])
        ws.append(["张三", "销售部"])
        buf = io.BytesIO()
        wb.save(buf)
        r = docedit_ops.edit_xlsx(buf.getvalue(), [{"op": "replace_text", "find": "R2｜张三｜销售部", "text": "R2｜张三｜市场部"}])
        joined = "\n".join(r["failed"])
        self.assertIn("只在单个格子里找", joined)
        self.assertIn("set_cell", joined)
        r2 = docedit_ops.edit_xlsx(buf.getvalue(), [{"op": "replace_text", "find": "销售布", "text": "市场部"}])
        self.assertIn("销售部", "\n".join(r2["failed"]), "一格都没找到：给最像的格子")


if __name__ == "__main__":
    unittest.main()
