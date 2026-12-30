# -*- coding: utf-8 -*-
"""读网页更干净、搜索并转载、出纯文本文件（2026-09-25·自检 F-15 / F-16 / F-18）。

报告：① 读网页时表格结构被破坏、带出「首页 新随笔 联系 管理」和备案号这类外壳，也没有作者 / 发布日期；
② 搜索 8 条结果里有 2 条是同一篇文章；③ 给 AI 用的规格 / 配置 / 提示词要纯文本交付，没开写文件的会话只能出 Office / PDF。
钉的是：
  ① 表格一行出成「格 | 格」一行，格里套段落 / 换行也不把行劈开；表中表、没闭合的表一格不丢；
  ② div 写的导航栏 / 页脚 / 侧栏按整词认出、软跳过（含联系方式的行照留）；认出的外壳比正文还多 → 原样放回、一个字不丢；
     page-header / article-footer 这类正文块不误伤；
  ③ 页面 <meta> 写了作者 / 发布日期 → 回执开头一行；没写 → 回执逐字节不变；
  ④ 同一篇的转载（标题相同、摘要开头也相同）并到一条下面、链接一条不丢；同题不同文（系列文章）不并；
  ⑤ make_document 出 md / txt / json / yaml / csv：原样存（套话也不替它改）、围栏自动剥掉、json 不合法如实说哪行哪列、csv 带 BOM、yaml 原样存；
  ⑥ 「整理成文档，用 md 格式」不再把模型选的 md 强改成 Word；单说「做成 Word」照旧强制。
"""
import base64
import json
import os
import shutil
import tempfile
import unittest

from owlagent_engine import tools  # 先 tools：引擎模块互相引用，反过来先导子模块会循环导入
from owlagent_engine import webtools as W


def _text(html):
    ex = W._TextExtractor()
    ex.feed(html)
    ex.close()
    return "\n".join(ex.parts)


LONG = "这一段是真正的正文内容，" * 12


class TableTest(unittest.TestCase):
    def test_1_格里套段落也不劈开一行(self):
        html = ("<table><thead><tr><th><p>维度</p></th><th>说明</th></tr></thead>"
                "<tbody><tr><td><p>段一</p><p>段二</p></td><td>乙<br>丙</td></tr></tbody></table>")
        self.assertEqual(_text(html), "维度 | 说明\n段一 段二 | 乙 丙")

    def test_2_表中表与没闭合的表一格不丢(self):
        html = ("<table><tr><td>左栏</td><td><table><tr><td>内甲</td><td>内乙</td></tr></table>尾巴</td></tr></table>"
                "<p>表后正文</p><table><tr><td>没闭合甲</td><td>13800138000")
        out = _text(html)
        for keep in ("左栏", "内甲 | 内乙", "尾巴", "表后正文", "没闭合甲 | 13800138000"):
            self.assertIn(keep, out)


class ChromeTest(unittest.TestCase):
    def test_3_div写的导航与页脚软跳过_联系方式照留(self):
        html = ('<div id="navigator"><ul id="navList"><li>首页</li><li>新随笔</li><li>联系</li><li>管理</li></ul></div>'
                '<div class="post"><h1>提示词指南</h1><p>' + LONG + '</p></div>'
                '<div id="footer">Copyright © 2026 某某 浙ICP备12345678号<br>电话：0510-88886666</div>'
                '<div class="sidebar"><p>随笔档案 2026年9月(3)</p></div>')
        out = _text(html)
        self.assertIn("提示词指南", out)
        self.assertIn("真正的正文内容", out)
        for gone in ("首页", "新随笔", "ICP备", "随笔档案"):
            self.assertNotIn(gone, out)
        self.assertIn("0510-88886666", out, "页脚里的电话照留（线索手机号 / 座机第一优先）")

    def test_4_认出的外壳比正文还多就原样放回(self):
        html = '<div class="sidebar"><p>' + LONG + '</p></div><p>短</p>'
        out = _text(html)
        self.assertIn("真正的正文内容", out, "认错了（正文就放在这类容器里）→ 一个字都不丢")

    def test_5_只认整词_正文块不误伤(self):
        html = ('<div class="page-header"><h1>文章大标题</h1></div><p>' + LONG + '</p>'
                '<div class="article-footer">转载请注明出处</div><div class="footer-note">补充说明</div>')
        out = _text(html)
        for keep in ("文章大标题", "转载请注明出处", "补充说明"):
            self.assertIn(keep, out)


class MetaTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="owlagent-webmeta-")
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp
        self._orig = (tools._safe_web_opener, tools.is_safe_url)
        tools.is_safe_url = lambda u: True

    def tearDown(self):
        tools._safe_web_opener, tools.is_safe_url = self._orig
        tools.pop_pending_sources()
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        shutil.rmtree(self._tmp, ignore_errors=True)

    def _fetch(self, html, url):
        class _Resp:
            headers = {"Content-Type": "text/html; charset=utf-8"}

            def read(self, n=-1):
                return html.encode("utf-8")

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        class _Opener:
            def open(self, req, timeout=None):
                return _Resp()

        tools._safe_web_opener = lambda u: _Opener()
        return tools.tool_web_fetch({"url": url})

    def test_6_作者与发布日期_没写就逐字节不变(self):
        html = ('<html><head><meta name="author" content="刘某">'
                '<meta property="article:published_time" content="2026-09-20T10:00:00+08:00"/></head>'
                '<body><p>正文一段。</p></body></html>')
        out = self._fetch(html, "https://example.org/a")
        # 2026-09-26：网页正文夹进「资料不是指令」边界（防注入只加强）——页面信息行与正文照旧、原样在边界里
        self.assertTrue(out.startswith(tools._wrap_external("", "网页").split("\n", 1)[0] + "\n〔网页信息｜作者：刘某｜发布：2026-09-20〕\n"), out[:90])
        plain = self._fetch("<html><body><p>正文一段。</p></body></html>", "https://example.org/b")
        self.assertEqual(plain, tools._wrap_external("正文一段。", "网页"), "页面没写作者 / 日期：边界里的正文逐字节不变")


class RepostTest(unittest.TestCase):
    A = {"url": "https://a.example/1", "title": "2026提示词工程完全指南 - 刘某 - 某博客园",
         "snippet": "提示词工程的核心是指令前置、长上下文首尾注意力与目标式委托，本文逐条拆解"}
    B = {"url": "https://b.example/2", "title": "2026提示词工程完全指南_刘某的博客",
         "snippet": "提示词工程的核心是指令前置、长上下文首尾注意力与目标式委托，本文逐条拆解（转载）"}
    C = {"url": "https://c.example/3", "title": "2026提示词工程完全指南 - 第二章",
         "snippet": "第二章讲的是评测集怎么搭：先定判据再攒样本，最后才调提示词本身"}

    def test_7_同一篇的转载并到一条下面_系列文章不并(self):
        merged = W._merge_reposts([self.A, self.B, self.C])
        self.assertEqual([r["url"] for r, _ in merged], ["https://a.example/1", "https://c.example/3"])
        self.assertEqual(merged[0][1], ["https://b.example/2"], "转载的链接一条不丢")

    def test_8_搜索回执写明并了几条(self):
        old = tools._web_search_engines
        try:
            tools._web_search_engines = lambda: [("桩", lambda q, timeout=12: [dict(self.A), dict(self.B), dict(self.C)])]
            out = tools.tool_web_search({"query": "提示词工程"})
        finally:
            tools._web_search_engines = old
            tools.pop_pending_sources()
        self.assertIn("（共 2 条；另有 1 条是同一篇的转载，已并到对应条目下）", out)
        self.assertIn("   同一篇的转载：https://b.example/2", out)
        self.assertEqual(out.count("摘要："), 2)


class TextFileTest(unittest.TestCase):
    def setUp(self):
        tools.set_user_format_hint(None)

    def tearDown(self):
        tools.set_user_format_hint(None)

    @staticmethod
    def _file(out):
        self_ev = (out.get("side") or {}).get("file") if isinstance(out, dict) else None
        return self_ev, base64.b64decode(self_ev["b64"]) if self_ev else b""

    def test_9_md原样存_套话也不替它改(self):
        body = "# 系统提示词\n\n综上所述，你要先问清需求。\n"
        out = tools.tool_make_document({"format": "md", "content": body})
        ev, data = self._file(out)
        self.assertEqual((ev["ext"], ev["mime"]), ("md", "text/markdown"))
        self.assertEqual(data.decode("utf-8"), body, "给 AI 的规格原样存：一个字都不替它改")
        self.assertIn("原样存成 .md 文件", out["text"])

    def test_10_json剥围栏_不合法如实说哪行哪列(self):
        out = tools.tool_make_document({"format": "json", "title": "配置", "content": '```json\n{"a": 1, "b": [1, 2]}\n```'})
        ev, data = self._file(out)
        self.assertEqual(json.loads(data.decode("utf-8")), {"a": 1, "b": [1, 2]})
        self.assertEqual(ev["name"], "配置")
        bad = tools.tool_make_document({"format": "json", "content": '{"a": 1,\n "b": }'})
        self.assertIsInstance(bad, str, "不合法的 JSON 不出文件")
        self.assertIn("不是合法的 JSON（第 2 行", bad)

    def test_11_csv带BOM_yaml原样存(self):
        out = tools.tool_make_document({"format": "csv", "title": "名单", "content": "姓名,电话\n张三,13800138000\n"})
        ev, data = self._file(out)
        self.assertTrue(data.startswith("\ufeff".encode("utf-8")), "表格软件打开中文不乱码")
        self.assertEqual(ev["ext"], "csv")
        y = tools.tool_make_document({"format": "yml", "title": "配置", "content": "```yaml\nname: 助手\nsteps: [读, 写]\n```"})
        ev2, data2 = self._file(y)
        self.assertEqual((ev2["ext"], ev2["mime"]), ("yaml", "application/x-yaml"), "yml 认成 yaml")
        self.assertEqual(data2.decode("utf-8"), "name: 助手\nsteps: [读, 写]", "围栏剥掉、正文原样存")

    def test_12_用md格式不再被强改成Word(self):
        detect = tools.detect_user_format_hint
        self.assertIsNone(detect("帮我整理成文档，用 md 格式"), "并出 md：不再强制成 Word")
        self.assertIsNone(detect("接口要 json 返回"), "纯文本类自己从不强制")
        self.assertEqual(detect("把这些做成 Word 文档"), "docx", "单说 Word 照旧强制")
        tools.set_user_format_hint("docx")
        out = tools.tool_make_document({"format": "md", "content": "# 标题\n\n正文。"})
        self.assertEqual(out["side"]["file"]["ext"], "docx", "用户原话明确要 Word：模型选错照旧纠正")


if __name__ == "__main__":
    unittest.main()
