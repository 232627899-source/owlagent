# -*- coding: utf-8 -*-
"""模板预览（黑盒 OA-20260819-05）合同测试：
① kind → 中文映射不丢全（DSL 白名单里每个 kind 都有中文名+一句说明；未知 kind 如实兜底不空着）；
② 模板预览风险摘要聚合正确（逐步中文名/将访问站点去重域名/会生成产物/是否调用模型）。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.rpa import templates, modules, dsl  # noqa: E402


class TestKindInfo(unittest.TestCase):
    def test_every_dsl_kind_has_chinese_label(self):
        """kind 中文映射不丢全：DSL 白名单 28 种 kind 每个都必须有非空中文名与说明。"""
        self.assertGreaterEqual(len(dsl.NODE_KINDS), 20)
        for kind in dsl.NODE_KINDS:
            info = modules.kind_info(kind)
            self.assertTrue(info["label"], f"kind {kind} 缺中文名")
            self.assertTrue(info["desc"], f"kind {kind} 缺一句话说明")
            # 中文名绝不能就是内部 kind 原文（那正是黑盒报告的毛病）
            self.assertNotEqual(info["label"], kind, f"kind {kind} 的中文名仍是内部代码")

    def test_kind_info_prefers_module_catalog(self):
        """单一真源：原语模块目录里已有的 label/desc 原样复用（如 打开网页并读正文）。"""
        info = modules.kind_info("browser.navigate")
        self.assertEqual(info["label"], "打开网页并读正文")
        loop = modules.kind_info("loop.forEach")
        self.assertEqual(loop["label"], "循环（逐项）")
        ai = modules.kind_info("ai.generate")
        self.assertEqual(ai["label"], "AI 生成内容")

    def test_kind_info_unknown_honest_fallback(self):
        """未知 kind：如实兜底（label=原文 + 说明点明暂无中文名），绝不空着、绝不编造。"""
        info = modules.kind_info("totally.unknown")
        self.assertEqual(info["label"], "totally.unknown")
        self.assertIn("暂无中文说明", info["desc"])
        self.assertEqual(modules.kind_info("")["label"], "未知步骤")


class TestTemplatePreview(unittest.TestCase):
    def test_competitor_check_preview(self):
        """竞品价格采集：4 步中文名可读、plugin.call 具体化成「生成文档」、域名去重、调模型、出 Excel。"""
        tpl = templates.get_template("tpl_competitor_check")
        pv = templates.template_preview(tpl)
        self.assertEqual([s["label"] for s in pv["steps"]],
                         ["循环（逐项）", "打开网页并读正文", "AI 生成内容", "生成文档"])
        # kind 仍在数据里（前端收进「高级信息」折叠可查）
        self.assertEqual([s["kind"] for s in pv["steps"]],
                         ["loop.forEach", "browser.navigate", "ai.generate", "plugin.call"])
        self.assertEqual(pv["steps"][3].get("tool"), "make_document")
        # ${competitor_urls} 按默认值解析出真实域名（去重）
        self.assertEqual(pv["domains"], ["www.jd.com", "www.tmall.com"])
        self.assertTrue(pv["uses_model"])
        self.assertTrue(any("Excel" in a for a in pv["artifacts"]), f"产物应含 Excel：{pv['artifacts']}")

    def test_customer_archive_preview(self):
        """客户资料归档：read_folder→「深读文件夹」、出 Word、调模型、无站点（本地文件夹不冒充网址）。"""
        pv = templates.template_preview(templates.get_template("tpl_customer_archive"))
        labels = [s["label"] for s in pv["steps"]]
        self.assertEqual(labels, ["深读文件夹", "AI 生成内容", "生成文档"])
        self.assertTrue(any("Word" in a for a in pv["artifacts"]))
        self.assertTrue(pv["uses_model"])
        self.assertEqual(pv["domains"], [])

    def test_daily_report_no_default_no_domains(self):
        """每日数据报表：login_url 无默认值 → 摘要不编造站点（没真值就不给）。"""
        pv = templates.template_preview(templates.get_template("tpl_daily_report"))
        self.assertEqual(pv["domains"], [])
        self.assertFalse(pv["uses_model"])
        self.assertEqual(pv["artifacts"], [])

    def test_custom_template_same_pipeline(self):
        """自定义模板（团队模板 dict）走同一预览函数：内联 URL 收域名、去重、未解析变量不冒充。"""
        tpl = {
            "id": "tpl_custom_x", "name": "团队模板",
            "variables": {"u": {"type": "string", "desc": "网址", "default": "https://bi.example.com/login"}},
            "steps": [
                {"id": "s1", "kind": "browser.navigate", "risk": "low", "params": {"url": "${u}"}},
                {"id": "s2", "kind": "browser.navigate", "risk": "low", "params": {"url": "https://bi.example.com/dash"}},
                {"id": "s3", "kind": "browser.navigate", "risk": "low", "params": {"url": "https://a.cn/x"}},
                {"id": "s4", "kind": "browser.navigate", "risk": "low", "params": {"url": "https://a.cn/y"}},
                {"id": "s5", "kind": "plugin.call", "risk": "low", "params": {"tool": "some_new_tool", "args": {}}},
            ],
        }
        pv = templates.template_preview(tpl)
        self.assertEqual(pv["domains"], ["bi.example.com", "a.cn"], f"域名去重失败：{pv['domains']}")
        # 未收录工具如实回退「调用能力：工具名」，绝不空
        self.assertEqual(pv["steps"][4]["label"], "调用能力：some_new_tool")
        self.assertFalse(pv["uses_model"])

    def test_preview_steps_cover_all_builtin_templates(self):
        """每个内置模板的每一步都有中文名+说明（预览绝不裸奔内部 kind）。"""
        for t in templates.TEMPLATES:
            pv = templates.template_preview(t)
            self.assertEqual(len(pv["steps"]), len(t["steps"]))
            for s in pv["steps"]:
                self.assertTrue(s["label"] and s["desc"], f"{t['id']} 步骤 {s['id']} 缺中文名/说明")


if __name__ == "__main__":
    unittest.main(verbosity=2)
