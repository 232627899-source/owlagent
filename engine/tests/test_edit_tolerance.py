# -*- coding: utf-8 -*-
"""改文档 / 生成流程时认得出 AI 的常见写法（2026-09-26·会话日志里真出现过的失败）：
① 表格插列写「在 B 列」（at:'B'）→ 以前只认数字、整次没改成，AI 只好把整张表重新生成一遍（又慢又可能漏行）；
   现在列字母 / 数字 / 坐标都认，插列还能一次把整列填好（values 从第 1 行往下）。
② 改动漏写 op（只给 {find,text}）或把动作名当键（{delete:'…'}）→ 以前报「不支持的 op：」连名字都空着、整条不认；
   现在认得出意图明确的写法；猜不准的（只有 find——是删还是改？）一个字不动，如实说「没写 op」并列出这种文件能用的改法。
③ 流程草稿里「调用能力」那步把参数写在 args 外面、或干脆没写 args → 以前整份草稿被拦；现在参数收进 args
   （执行那边本来就把「没写 args」当空参数），写错类型的照旧拦。"""
import io
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import docedit_ops as O  # noqa: E402
from owlagent_engine import tools  # noqa: E402
from owlagent_engine.rpa import store as rpa_store  # noqa: E402
from owlagent_engine.rpa.dsl import DslError, normalize_plugin_call_steps, validate_flow  # noqa: E402
from tests.test_rpa_chat_tools import _TmpDataRoot  # noqa: E402


def _xlsx(rows):
    import openpyxl
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "S1"
    for r in rows:
        ws.append(r)
    b = io.BytesIO()
    wb.save(b)
    return b.getvalue()


def _grid(raw):
    import openpyxl
    ws = openpyxl.load_workbook(io.BytesIO(raw))["S1"]
    return [[c.value for c in row] for row in ws.iter_rows()]


class TestColumnsAndRows(unittest.TestCase):
    def test_insert_col_by_letter_fills_whole_column(self):
        raw = _xlsx([["关键词", "来源"], ["robot", "A站"], ["agv", "B站"]])
        r = O.edit_xlsx(raw, [{"op": "insert_col", "sheet": "S1", "at": "B", "values": ["中文翻译", "机器人", "自动导引车"]}])
        self.assertTrue(r["ok"], r["failed"])
        self.assertEqual(_grid(r["out"]), [["关键词", "中文翻译", "来源"], ["robot", "机器人", "A站"], ["agv", "自动导引车", "B站"]])

    def test_column_accepts_lowercase_digit_string_and_cell_ref(self):
        raw = _xlsx([["a", "b", "c", "d"]])
        for at, want in (("c", ["a", "b", "d"]), ("2", ["a", "c", "d"]), ("D1", ["a", "b", "c"]), (1, ["b", "c", "d"])):
            r = O.edit_xlsx(raw, [{"op": "delete_col", "sheet": "S1", "at": at}])
            self.assertTrue(r["ok"], (at, r["failed"]))
            self.assertEqual(_grid(r["out"]), [want], at)

    def test_row_accepts_digit_string_cell_ref_and_float(self):
        raw = _xlsx([["h"], ["r2"], ["r3"], ["r4"]])
        for at, want in (("3", [["h"], ["r2"], ["r4"]]), ("A4", [["h"], ["r2"], ["r3"]]), (2.0, [["h"], ["r3"], ["r4"]])):
            r = O.edit_xlsx(raw, [{"op": "delete_row", "sheet": "S1", "at": at}])
            self.assertTrue(r["ok"], (at, r["failed"]))
            self.assertEqual(_grid(r["out"]), want, at)

    def test_bad_position_is_explained_not_a_raw_error(self):
        r = O.edit_xlsx(_xlsx([["a", "b"]]), [{"op": "insert_col", "sheet": "S1", "at": "第二列"}])
        self.assertFalse(r["ok"])
        msg = " ".join(r["failed"])
        self.assertIn("列字母", msg)
        self.assertNotIn("invalid literal", msg)
        r = O.edit_xlsx(_xlsx([["a"]]), [{"op": "insert_row", "sheet": "S1", "at": "开头"}])
        self.assertIn("第几行", " ".join(r["failed"]))


class TestOpInference(unittest.TestCase):
    def test_find_text_without_op_is_replace(self):
        r = O.apply_surgical("甲乙丙", "txt", [{"find": "乙", "text": "丁"}])
        self.assertTrue(r["ok"], r["failed"])
        self.assertEqual(r["out"], "甲丁丙")

    def test_verb_as_key_delete(self):
        r = O.apply_surgical("甲乙丙", "txt", [{"delete": "乙"}])
        self.assertTrue(r["ok"], r["failed"])
        self.assertEqual(r["out"], "甲丙")

    def test_type_or_action_alias(self):
        r = O.apply_surgical("甲乙丙", "txt", [{"type": "replace_text", "find": "甲", "text": "戊"}, {"action": "delete", "find": "丙"}])
        self.assertTrue(r["ok"], r["failed"])
        self.assertEqual(r["out"], "戊乙")

    def test_cell_value_without_op_is_set_cell(self):
        r = O.apply_surgical(_xlsx([["a", 1]]), "xlsx", [{"sheet": "S1", "cell": "B1", "value": 2}])
        self.assertTrue(r["ok"], r["failed"])
        self.assertEqual(_grid(r["out"]), [["a", 2]])

    def test_ambiguous_find_only_is_not_guessed(self):
        r = O.apply_surgical("甲乙丙", "txt", [{"find": "乙"}])
        self.assertFalse(r["ok"])
        self.assertEqual(r["out"], "甲乙丙", "只有 find：猜不出是删还是改——一个字都不动")
        self.assertTrue(any("没写 op" in f and "replace_text" in f for f in r["failed"]), r["failed"])

    def test_unsupported_op_lists_what_this_format_can_do(self):
        r = O.apply_surgical(_xlsx([["a"]]), "xlsx", [{"op": "delete", "find": "a"}])
        self.assertFalse(r["ok"])
        msg = " ".join(r["failed"])
        self.assertIn("delete_row", msg)
        self.assertIn("set_cell", msg)


def _plugin_step(params):
    return {"id": "s1", "kind": "plugin.call", "risk": "low", "params": params,
            "success_check": {"not_empty": True}, "on_error": "abort"}


class TestRpaPluginCallArgs(unittest.TestCase):
    def test_params_outside_args_are_folded_in(self):
        out = normalize_plugin_call_steps([_plugin_step({"tool": "browser", "action": "read"})])
        self.assertEqual(out[0]["params"], {"tool": "browser", "args": {"action": "read"}})

    def test_plugin_alias_json_string_args_and_missing_args(self):
        out = normalize_plugin_call_steps([
            _plugin_step({"plugin": "web_fetch", "args": '{"url": "https://example.com"}'}),
            _plugin_step({"tool": "rpa_list_flows"}) | {"id": "s2"},
        ])
        self.assertEqual(out[0]["params"], {"tool": "web_fetch", "args": {"url": "https://example.com"}})
        self.assertEqual(out[1]["params"], {"tool": "rpa_list_flows", "args": {}})
        validate_flow({"name": "收进 args 之后过得了校验", "steps": out})

    def test_wrong_type_args_still_rejected(self):
        out = normalize_plugin_call_steps([_plugin_step({"tool": "web_fetch", "args": ["https://example.com"]})])
        with self.assertRaises(DslError):
            validate_flow({"name": "args 是数组", "steps": out})

    def test_generate_flow_saves_draft_with_args_outside(self):
        with _TmpDataRoot() as ctx:
            out = tools.run_tool("rpa_generate_flow", {"name": "读网页草稿", "steps": [
                {"id": "s1", "kind": "browser.navigate", "risk": "low", "params": {"url": "https://example.com"},
                 "success_check": {"not_empty": True}, "on_error": "abort"},
                _plugin_step({"tool": "browser", "action": "read"}) | {"id": "s2"},
            ]})
            self.assertIn("已保存", out[0])
            flow = [f for f in rpa_store.FlowStore(ctx.d).list_all() if f["name"] == "读网页草稿"][0]
            self.assertEqual(flow["steps"][1]["params"], {"tool": "browser", "args": {"action": "read"}})


class TestBatchPatchHint(unittest.TestCase):
    """一次打多处补丁、某条没对上原文时的线索（2026-09-26·会话日志里的回执是「最接近的在第   行附近、相似 线%」——
    把一句线索当成（行号, 相似度）两格来取，取出来的是一个空格和一个「线」字，模型拿不到线索只能瞎试）。"""

    def setUp(self):
        tools._FILE_STATE.clear()

    def test_batch_miss_gives_real_line_and_similarity(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "报价.md"
            p.write_text("标题\n\n| 采购节奏 | 首期 30 台 |\n| 交付 | 60 天 |\n", encoding="utf-8")
            tools._note_file_state(p)
            out = tools.tool_edit_file({"path": str(p), "edits": [
                {"old": "| 采购节奏 | 首期 20 台 |", "new": "| 采购节奏 | 首期 50 台 |"},
                {"old": "| 交付 | 60 天 |", "new": "| 交付 | 45 天 |"},
            ]})
            self.assertIn("打上 1/2 处", out)
            self.assertIn("第 3 行附近", out)
            self.assertRegex(out, r"相似 \d+%")
            self.assertNotIn("相似 线", out)


if __name__ == "__main__":
    unittest.main()
