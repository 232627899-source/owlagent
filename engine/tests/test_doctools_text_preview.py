# -*- coding: utf-8 -*-
"""门禁·T144「成品正文随文件事件带出」（外部通道「把刚才那份 Word 做成 PPT」的地基）。

为什么非钉不可：外部通道 / 定时任务里 allow_fs_read 恒 false（安全红线，不动），模型手上根本没有 read_file——
它**看不见自己刚做出来的那份文件写了什么**。于是用户在微信里说「把刚才那份文档做成 PPT」，它要么凭空另做一个
（内容对不上、白做），要么干说一句「正在读取…」占位（骗用户干等）。T144 的地基就是这里：在**出文件的同一处**
把已经在手里的成品正文（去 Markdown 记号）随文件事件带出去，后端落进通道记录、下一轮回挂给模型。

钉住的铁律（改 doctools.py 时这些必须仍绿）：
  · **缺省不设上限**（铁律 0：绝不给「不限产出」凭空加新上限）——只有显式配了 OWLAGENT_PRODUCT_TEXT_PREVIEW>0
      才封顶，且封顶时必须标 text_truncated＝真（后端据此改走读盘抽全文，拿到的比内联更多，绝不少字）。
  · **绝不丢实义字**：去的只是 Markdown 记号（#、**、表格竖线、链接壳），单元格文字、要点文字一个不少。
  · **分卷各带各卷**：回挂哪一卷就看到哪一卷，口径不串。
  · **正文为空＝不挂字段**（老路逐字节零回归）。

纯 stdlib unittest、全程离线（doctools 出文件是纯拼装；transform 那条用桩模型）。跑法（engine/ 目录下）：
    python -m unittest tests.test_doctools_text_preview -v
"""
import base64
import os
import sys
import unittest

# 让本测试无论怎么调起都能 import 到引擎包（把 engine/ 放进 sys.path）。
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import tools as T  # noqa: E402  必须先引 tools（doctools 与它互为再导出，反过来引会撞循环导入）
from owlagent_engine import digest as D  # noqa: E402
from owlagent_engine import doctools  # noqa: E402

_ENV = "OWLAGENT_PRODUCT_TEXT_PREVIEW"


class _EnvClean(unittest.TestCase):
    """每条用例都从「没配上限」的干净环境起步，跑完还原（别把上限漏给别的用例）。"""

    def setUp(self):
        self._env_bak = os.environ.pop(_ENV, None)
        T.set_user_format_hint(None)

    def tearDown(self):
        os.environ.pop(_ENV, None)
        if self._env_bak is not None:
            os.environ[_ENV] = self._env_bak
        T.set_user_format_hint(None)


class TestPlainPreview(_EnvClean):
    """去记号是「给模型看内容」，不是排版——记号可以去，实义字一个都不能丢。"""

    def test_headings_and_marks_stripped(self):
        t = doctools._plain_preview("# 大标题\n\n**加粗要点**正文一\n\n- 要点A\n- 要点B\n> 引用句\n")
        for keep in ("大标题", "加粗要点", "正文一", "要点A", "要点B", "引用句"):
            self.assertIn(keep, t, "实义字「%s」绝不能被去记号顺手删掉" % keep)
        self.assertNotIn("#", t)
        self.assertNotIn("**", t)
        self.assertNotIn(">", t)

    def test_table_keeps_every_cell(self):
        t = doctools._plain_preview("| 姓名 | 电话 |\n|---|---|\n| 张三 | 13800000000 |\n")
        for keep in ("姓名", "电话", "张三", "13800000000"):
            self.assertIn(keep, t, "表格单元格文字「%s」必须全留（这是客户名单类成品的命根）" % keep)
        self.assertNotIn("|", t)
        self.assertNotIn("---", t)

    def test_link_keeps_text_image_dropped(self):
        t = doctools._plain_preview("见[官网首页](https://x.example/a)与![配图](https://x.example/i.png)结尾")
        self.assertIn("官网首页", t, "链接壳去掉、文字留下")
        self.assertIn("结尾", t)
        self.assertNotIn("https://", t)

    def test_empty_body_no_field(self):
        """正文为空＝一个字段都不挂（老路逐字节不变）。"""
        self.assertEqual(doctools._attach_preview({"name": "x"}, ""), {"name": "x"})
        self.assertEqual(doctools._attach_preview({"name": "x"}, None), {"name": "x"})
        self.assertNotIn("text_preview", doctools._attach_preview({"name": "x"}, "   \n  "))


class TestPreviewCap(_EnvClean):
    """上限是**可选**的，缺省 0＝全文；配歪了一律当没配（绝不因一个环境变量配错就砍字）。"""

    def test_default_is_no_cap(self):
        self.assertEqual(doctools._preview_cap(), 0, "缺省必须是 0＝不设限（铁律 0）")

    def test_bad_value_falls_back_to_no_cap(self):
        for bad in ("", "  ", "abc", "-5", "0"):
            os.environ[_ENV] = bad
            self.assertEqual(doctools._preview_cap(), 0, "配成 %r 也只能当「不设限」，绝不砍字" % bad)

    def test_cap_marks_truncated(self):
        os.environ[_ENV] = "50"
        ev = doctools._attach_preview({}, "正文" * 200)
        self.assertEqual(len(ev["text_preview"]), 50)
        self.assertIs(ev["text_truncated"], True, "封顶时必须标真——后端据此改走读盘抽全文，用户不少看一个字")


class TestMakeDocumentCarriesPreview(_EnvClean):
    """make_document 六条出文路径的地基：文件事件必须随带成品正文。"""

    _MD = "# 季度经营分析\n\n**营收 1234 万**，毛利 32%。\n\n- 华东占比 58%\n- Q4 新签 17 单\n"

    def test_docx_carries_preview(self):
        r = doctools.tool_make_document({"format": "docx", "title": "季度经营分析", "content": self._MD})
        self.assertIsInstance(r, dict)
        ev = r["side"]["file"]
        self.assertTrue(base64.b64decode(ev["b64"]).startswith(b"PK\x03\x04"), "文件本身照常出（能力零削弱）")
        p = ev["text_preview"]
        for keep in ("季度经营分析", "营收 1234 万", "华东占比 58%", "Q4 新签 17 单"):
            self.assertIn(keep, p, "成品正文里的「%s」必须随事件带出（下一轮模型就靠它）" % keep)
        self.assertNotIn("#", p)
        self.assertNotIn("**", p)
        self.assertNotIn("text_truncated", ev, "缺省不设限＝不该有截断标记")

    def test_xlsx_carries_preview(self):
        r = doctools.tool_make_document({
            "format": "xlsx", "title": "客户名单",
            "content": "| 姓名 | 电话 |\n| --- | --- |\n| 张三 | 13800000000 |\n",
        })
        p = r["side"]["file"]["text_preview"]
        self.assertIn("张三", p)
        self.assertIn("13800000000", p, "表格类成品的每个单元格都得带出去")

    def test_no_cap_by_default_full_text(self):
        """3 万字正文缺省一字不砍——这条直接钉死铁律 0（绝不给「不限产出」凭空加新上限）。"""
        body = "# 长稿\n\n" + ("这是一段完整的正文内容。" * 2500)  # 约 3 万字
        r = doctools.tool_make_document({"format": "docx", "title": "长稿", "content": body})
        self.assertGreaterEqual(len(r["side"]["file"]["text_preview"]), 29000)
        self.assertNotIn("text_truncated", r["side"]["file"])

    def test_env_cap_applies_and_marks(self):
        os.environ[_ENV] = "80"
        r = doctools.tool_make_document({"format": "docx", "title": "长稿", "content": "# 长稿\n\n" + "正文" * 500})
        ev = r["side"]["file"]
        self.assertLessEqual(len(ev["text_preview"]), 80)
        self.assertIs(ev["text_truncated"], True)

    def test_volumes_each_carry_own_body(self):
        """分卷：回挂哪一卷就看到哪一卷，口径绝不串卷。"""
        head, tail = "卷首特征串甲", "卷末特征串乙"
        body = "# 超长稿\n\n" + head + "\n\n" + ("填充正文。" * (T._VOL_LIMIT // 5)) + "\n\n" + tail + "\n"
        r = doctools.tool_make_document({"format": "docx", "title": "超长稿", "content": body})
        evs = r["side"]["files"]
        self.assertGreater(len(evs), 1, "这么长必须分卷（分卷能力本身也不许退化）")
        for ev in evs:
            self.assertIn("text_preview", ev, "每一卷都要各带各卷的正文")
        self.assertIn(head, evs[0]["text_preview"])
        self.assertNotIn(tail, evs[0]["text_preview"], "第一卷绝不能串进末卷的内容")
        self.assertIn(tail, evs[-1]["text_preview"])


class TestTransformDocumentCarriesPreview(_EnvClean):
    """transform_document（整本翻译/校对/润色/逐字规整）同样要把整理稿正文带出来。"""

    def setUp(self):
        super().setUp()
        self._orig = D._summarize
        T.set_chat_providers([{"baseURL": "http://x", "model": "m"}])
        D._summarize = lambda providers, system, user: "[译]" + user  # 桩：原文全留、加前缀证明过了模型

    def tearDown(self):
        D._summarize = self._orig
        T.set_chat_providers(None)
        super().tearDown()

    def test_transform_carries_preview(self):
        r = T.tool_transform_document({"instruction": "把这份逐字翻译成英文", "content": "关键句甲乙丙。" * 50, "title": "测试译稿"})
        self.assertIsInstance(r, dict)
        ev = r["side"]["file"]
        self.assertTrue(base64.b64decode(ev["b64"]).startswith(b"PK\x03\x04"))
        self.assertIn("关键句甲乙丙", ev["text_preview"], "整理稿正文必须随事件带出（下一轮据它接着加工）")


if __name__ == "__main__":
    unittest.main()
