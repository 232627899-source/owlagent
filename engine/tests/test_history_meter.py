"""多轮压缩按用户约束、协议配对和归档真实性验收。全程在临时工作区内。"""
import copy
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from owlagent_engine import agentcompress as ac, tools
from owlagent_engine.agentreceipts import _openai_image_message


def rounds(kind, start=0, count=25):
    result = []
    for i in range(start, start + count):
        cid = "id%d" % i
        content = "历史%d " % i + "数据" * 1000
        if kind == "openai":
            call = {"id": cid, "type": "function", "function": {"name": "read_file", "arguments": "{}"}}
            result.append({"role": "assistant", "tool_calls": [call]})
            result.append({"role": "tool", "tool_call_id": cid, "content": content})
        else:
            result.append({"role": "assistant", "content": [
                {"type": "tool_use", "id": cid, "name": "read_file", "input": {}}]})
            result.append({"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": cid, "content": content}]})
    return result


class HistoryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for change in (
            patch.dict(os.environ, OWLAGENT_FS_ROOT=tmp.name, OWL_CTX_SOFT_LIMIT="", OWL_CTX_KEEP_BUDGET=""),
            patch.object(ac, "_CTX_SOFT_LIMIT", 30000),
            patch.object(ac, "_CTX_KEEP_BUDGET", 12000),
            patch.object(ac, "_CTX_WINDOW", 0),
            patch.object(ac, "_SPILL_COUNT", 0),
            patch.object(ac, "_LAST_SPILL", ""),
            patch.object(ac, "_ARCHIVED_ROUNDS", 0),
            patch.object(ac, "COMPACT_EPOCH", 0),
            patch.object(tools, "_DISABLED_TOOLS", set()),
            patch.object(tools, "_FAST_LANE", False),
        ):
            change.start()
            self.addCleanup(change.stop)

    def test_incremental_measurement_and_overflow_replacement(self):
        for kind in ("openai", "anthropic"):
            with self.subTest(kind=kind):
                measure, _ = ac._FORCE_COMPRESSORS[kind]
                history = [{"role": "user", "content": "初始任务"}] + rounds(kind, count=10)
                calls = []
                def recording(m):
                    calls.append(m)
                    return measure(m)
                meter = ac.HistoryMeter()
                meter.size(history, recording)
                calls.clear()
                steer = {"role": "user", "content": "只要今年"}
                history.append(steer)
                self.assertEqual(meter.size(history, recording), sum(map(measure, history)))
                self.assertEqual(calls, [steer])
                history[1] = {"role": "assistant", "content": "内容替换"}
                self.assertEqual(meter.size(history, recording), sum(map(measure, history)))
                history[:] = ac.force_compress(kind, history)
                history.extend(rounds(kind, 10, 12))
                self.assertEqual(meter.size(history, recording),
                                 sum(measure(m) for m in history if not ac._is_archive_note(m)))
                replacement = copy.deepcopy(history)
                replacement[0]["content"] = "另一次运行"
                self.assertEqual(meter.size(replacement, recording),
                                 sum(measure(m) for m in replacement if not ac._is_archive_note(m)))

    def test_earlier_requirements_survive_second_compression_without_duplicate_pins(self):
        for kind, compress in (("openai", ac._compress_openai), ("anthropic", ac._compress_anthropic)):
            with self.subTest(kind=kind):
                first = {"role": "user", "content": "生成区域简报"}
                constraints = {"role": "user", "content": "必须含编号" + "示例" * 200 + "仅限江苏"}
                latest = {"role": "user", "content": "尾部附加名单"}
                messages = [first] + rounds(kind, count=3) + [constraints] + rounds(kind, 3, 3) + [latest] + rounds(kind, 6)
                before = copy.deepcopy(messages)
                out = compress(messages)
                self.assertEqual(before, messages)
                for seq in (out, compress(out + rounds(kind, 31))):
                    notes = [m for m in seq if ac._is_archive_note(m)]
                    self.assertEqual(len(notes), 1)
                    self.assertEqual(set(notes[0]), {"role", "content"})
                    self.assertEqual(notes[0]["role"], "user")
                    self.assertLessEqual(len(notes[0]["content"]), ac._ARCHIVE_NOTE_CAP)
                    wire = json.dumps(seq, ensure_ascii=False)
                    for text in ("必须含编号", "仅限江苏", "尾部附加名单", "生成区域简报"):
                        self.assertEqual(wire.count(text), 1)
                    self.assertIn("仅供参考", wire)

    def test_user_or_tool_content_with_archive_prefix_is_not_a_control_signal(self):
        marker = ac._ARCHIVE_MARK + "这是用户原始输入"
        msgs = [{"role": "system", "content": "系统"}, {"role": "developer", "content": "配置"},
                {"role": "user", "content": "初始"}] + rounds("openai")
        msgs[-1]["content"] = ac._ARCHIVE_MARK + "真实回执"
        msgs.append({"role": "user", "content": marker})
        out = ac._compress_openai(msgs)
        self.assertEqual(out[:3], msgs[:3])
        self.assertEqual(out[-3:], msgs[-3:])
        self.assertEqual(sum(ac._is_archive_note(m) for m in out), 1)

    def test_screenshot_does_not_displace_latest_real_request(self):
        actual = {"role": "user", "content": [{"type": "text", "text": "保留这张图"},
                                             {"type": "image_url", "image_url": {"url": "data:image/png;base64,user-image"}}]}
        screen = _openai_image_message(["data:image/png;base64,tool-screenshot"])
        msgs = [{"role": "user", "content": "最初"}] + rounds("openai", count=1) + [actual, screen] + rounds("openai", 1)
        out = ac._compress_openai(msgs)
        self.assertTrue(any(m is actual for m in out))
        self.assertNotIn("tool-screenshot", json.dumps(out))
        self.assertIn("tool-screenshot", Path(ac._LAST_SPILL).read_text(encoding="utf-8"))

    def test_no_binary_or_false_read_permission_in_summary(self):
        secret = "inline-image-data" * 30
        result = {"role": "user", "content": [{"type": "tool_result", "content": [
            {"type": "image", "source": {"type": "base64", "data": secret}},
            {"type": "text", "text": "截屏就绪"}]}]}
        with patch.object(tools, "_ALLOW_FS_READ", True), patch.object(tools, "_DISABLED_TOOLS", {"read_file"}):
            note = ac._archive_note([result], 1, "archive.jsonl")
        self.assertIn("截屏就绪", note)
        self.assertNotIn("inline-image-data", note)
        self.assertIn("本次运行不开放文件读取", note)

    def test_small_window_keeps_middle_correction_and_each_excerpt_tail(self):
        ac.configure_limits({"contextWindow": 4096})
        for kind, compress in (("openai", ac._compress_openai), ("anthropic", ac._compress_anthropic)):
            with self.subTest(kind=kind):
                first = {"role": "user", "content": "最初约定代号青山"}
                latest = {"role": "user", "content": "现在的代号是什么？"}
                msgs = [first]
                for i in range(1, 15):
                    suffix = "更正代号为海棠" if i == 8 else "本条完毕%d" % i
                    msgs.extend([{"role": "assistant", "content": "以" * 170},
                                 {"role": "user", "content": "第%d条" % i + "例" * 195 + suffix}])
                msgs.extend([{"role": "assistant", "content": "明白"}, latest])
                out = compress(msgs)
                note = next(m for m in out if ac._is_archive_note(m))
                self.assertIs(first, out[0])
                self.assertIs(latest, out[-1])
                self.assertIn("更正代号为海棠", note["content"])
                self.assertLessEqual(len(note["content"]), 1024)
                self.assertEqual(len(note.requests), 8)
                for request in note.requests:
                    self.assertIn(request[:4], note["content"])
                    self.assertIn(request[-6:], note["content"])

    def test_earlier_middle_correction_precedes_newest_request_after_repeat(self):
        ac.configure_limits({"contextWindow": 4096})
        for kind, compress in (("openai", ac._compress_openai), ("anthropic", ac._compress_anthropic)):
            with self.subTest(kind=kind):
                latest = {"role": "user", "content": "最终只交付修正稿"}
                msgs = [{"role": "user", "content": "最初代号是青山"}]
                for i in range(19):
                    hint = "更正：代号改为海棠。" if i == 2 else "继续"
                    text = "第%d条" % i + "说明" * 160 + hint + "附件" * 130
                    content = text if kind == "openai" else [{"type": "text", "text": text}]
                    msgs.extend([{"role": "assistant", "content": "明白"}, {"role": "user", "content": content}])
                msgs.extend([{"role": "assistant", "content": "好"}, latest])
                msgs += rounds(kind, count=10)
                before = copy.deepcopy(msgs)
                first = compress(msgs)
                self.assertEqual(before, msgs)
                for seq in (first, compress(first + rounds(kind, 20, 10))):
                    notes = [m for m in seq if ac._is_archive_note(m)]
                    self.assertEqual(len(notes), 1)
                    note = notes[0]
                    self.assertLessEqual(len(note["content"]), 1024)
                    self.assertIn("代号改为海棠", note["content"])
                    self.assertIn("第18条", note["content"])
                    self.assertEqual(seq.count(latest), 1)
                    self.assertLess(seq.index(note), seq.index(latest))
                    self.assertEqual(seq[0]["content"], "最初代号是青山")

    def test_only_user_corrections_are_selected_and_kept_in_order(self):
        def request(txt):
            return {"role": "user", "content": txt}
        users = [request("更正代号为" + code) for code in ("甲", "乙", "丙")]
        users.extend(request("后续%d" % i) for i in range(9))
        tools_only = [{"role": "assistant", "content": "更正代号为假"},
                      {"role": "tool", "content": "更正代号为假"},
                      {"role": "user", "content": [{"type": "tool_result", "content": "更正代号为假"}]}]
        chosen = ac._recent_requests(users + tools_only, ac._is_real_user_anthropic, set(), ())
        self.assertEqual(chosen[-2:], ("更正代号为丙", "更正代号为乙"))
        self.assertNotIn("假", "".join(chosen))
        note = ac._archive_note([], 1, "x.jsonl", requests=chosen)
        self.assertLess(note.index("更正代号为乙"), note.index("更正代号为丙"))
        for limit in (40, 80, 200):
            excerpt = ac._excerpt("A" * 300 + " CORRECTION: use Blue. " + "Z" * 300, limit)
            self.assertLessEqual(len(excerpt), limit)
            self.assertIn("use Blue", excerpt)
            self.assertTrue(excerpt.startswith("A") and excerpt.endswith("Z"))

    def test_tool_result_with_context_marker_stays_with_its_call(self):
        rows = [{"role": "user", "content": "初始任务"}] + rounds("anthropic")
        rows[2]["content"].append({"type": "text", "text": ac.VOLATILE_HEAD + "附加文字"})
        out = ac._compress_anthropic(rows)
        self.assertNotIn(rows[1], out)
        self.assertNotIn(rows[2], out)
        archived = Path(ac._LAST_SPILL).read_text(encoding="utf-8")
        self.assertIn("附加文字", archived)
        self.assertIn('"tool_use_id": "id0"', archived)

    def test_window_alias_and_budget_stay_local_during_recovery(self):
        self.assertEqual(ac.configure_limits({"context_window": 8192}), (9830, 4096))
        limits = (ac._CTX_SOFT_LIMIT, ac._CTX_KEEP_BUDGET)
        original = ac._spill_dropped
        def spill(records):
            self.assertEqual(limits, (ac._CTX_SOFT_LIMIT, ac._CTX_KEEP_BUDGET))
            return original(records)
        with patch.object(ac, "_spill_dropped", spill):
            rows = [{"role": "user", "content": "任务"}] + rounds("anthropic", count=4)
            self.assertLess(len(ac.force_compress("anthropic", rows)), len(rows))

    def test_never_enlarge_request_to_archive_a_short_exchange(self):
        msgs = [{"role": "user", "content": "开始"}, {"role": "assistant", "content": "好"},
                {"role": "user", "content": "继续"}, {"role": "assistant", "content": "长" * 50000}]
        self.assertIs(ac._compress_openai(msgs), msgs)
        self.assertEqual(ac._SPILL_COUNT, 0)


if __name__ == "__main__":
    unittest.main()
