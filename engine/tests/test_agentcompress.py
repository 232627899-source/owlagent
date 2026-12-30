# -*- coding: utf-8 -*-
"""门禁：上下文压缩**绝不把用户当前正在做的那件事压没了**（T113·2026-09-05）。

真机形态（复现脚本实测，各通道全中）：长任务跑到第 20 轮，用户中途补一句「只要江苏的」——
它落在消息流中间，压缩按「预算裁旧轮」时连人带轮一起裁掉，模型从此不知道用户改过口。
「上下文满了就砍前面」正是最典型的丢数据形态，本文件把四条口径钉死：

  ① **首尾都留**：最初任务（head）一字不动，另把「最后一条真实用户消息」钉在 head 之后；
     钉住的那条下一轮要能被 head 扫描吸收进 head——只活一轮＝等于没钉（anthropic 曾写死 messages[:1]，必红）。
  ② **配对不拆**：assistant(tool_calls)↔tool / tool_use↔tool_result / function_call↔output 整轮进出。
  ③ **归档可回读**：被裁的往返全文一字不落落盘受管根 _context_archive，上下文里回注**恰好一条**摘要
     （每次压缩先剔旧再重生成，绝不叠加成新的上下文炸弹）；受管根写不进时回落系统临时目录，绝不静默丢。
  ④ **阈值随窗口只涨不缩**：推断档与现状 80000/30000 取 max（绝不比现状更早压缩）；显式配了窗口才照配。

全程离线纯函数：不起进程、不连网，只喂消息列表给三个 _compress_*。
"""
import glob
import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

from owlagent_engine import agentcompress as ac
from owlagent_engine import tools as _tools

BIG = "结果原文" * 1500  # 6000 字：20 轮就把默认 80000 阈值顶穿
MARKER = "★这段被裁掉的原文必须能在存档里一字不落找回★"


def _openai_case(steer_at=5, rounds=20):
    ms = [{"role": "system", "content": "你是助手"}, {"role": "user", "content": "最初任务：整理江苏水产养殖大县"}]
    for i in range(rounds):
        ms.append({
            "role": "assistant", "content": "",
            "tool_calls": [{"id": "c%d" % i, "type": "function",
                            "function": {"name": "web_search", "arguments": '{"q":"第%d次"}' % i}}],
        })
        ms.append({"role": "tool", "tool_call_id": "c%d" % i, "content": (MARKER if i == 0 else "") + BIG})
        if i == steer_at:
            ms.append({"role": "user", "content": "只要江苏的"})
    return ms


def _anthropic_case(steer_at=5, rounds=20):
    ms = [{"role": "user", "content": "最初任务：整理江苏水产养殖大县"}]
    for i in range(rounds):
        ms.append({"role": "assistant", "content": [{"type": "tool_use", "id": "c%d" % i,
                                                     "name": "web_search", "input": {"q": "第%d次" % i}}]})
        ms.append({"role": "user", "content": [{"type": "tool_result", "tool_use_id": "c%d" % i,
                                                "content": (MARKER if i == 0 else "") + BIG}]})
        if i == steer_at:
            ms.append({"role": "user", "content": "只要江苏的"})
    return ms


def _more_openai(dst, lo, hi):
    for i in range(lo, hi):
        dst.append({"role": "assistant", "content": "",
                    "tool_calls": [{"id": "d%d" % i, "type": "function",
                                    "function": {"name": "web_search", "arguments": '{"q":"续%d"}' % i}}]})
        dst.append({"role": "tool", "tool_call_id": "d%d" % i, "content": BIG})
    return dst


def _more_anthropic(dst, lo, hi):
    for i in range(lo, hi):
        dst.append({"role": "assistant", "content": [{"type": "tool_use", "id": "d%d" % i,
                                                      "name": "web_search", "input": {"q": "续%d" % i}}]})
        dst.append({"role": "user", "content": [{"type": "tool_result", "tool_use_id": "d%d" % i, "content": BIG}]})
    return dst


def _dump(x):
    return json.dumps(x, ensure_ascii=False)


class _CompressBase(unittest.TestCase):
    """每条用例自带受管根隔离（绝不落进真实数据根），并把模块级压缩状态归零。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_ctxcompress_")
        self._env = {k: os.environ.get(k) for k in
                     ("OWLAGENT_APP_DATA", "OWLAGENT_FS_ROOT", "OWL_CTX_SOFT_LIMIT", "OWL_CTX_KEEP_BUDGET")}
        os.environ["OWLAGENT_APP_DATA"] = os.path.join(self.tmp, "appdata")
        os.environ["OWLAGENT_FS_ROOT"] = os.path.join(self.tmp, "conv-x")
        os.environ.pop("OWL_CTX_SOFT_LIMIT", None)
        os.environ.pop("OWL_CTX_KEEP_BUDGET", None)
        self._job = _tools._JOB_ID
        _tools.set_job_id("jobA")
        ac.configure_limits({})           # 回到现状档 80000/30000
        ac._ARCHIVED_ROUNDS = 0
        ac._SPILL_COUNT = 0
        ac._LAST_SPILL = ""

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        _tools.set_job_id(self._job)
        ac.configure_limits({})
        shutil.rmtree(self.tmp, ignore_errors=True)

    def archive_root(self):
        return os.path.join(self.tmp, "conv-x", "_context_archive")

    def notes(self, out):
        return [m for m in out if ac._is_archive_note(m)]


class TestCurrentTaskKept(_CompressBase):
    """A 组·用户当前正在做的那件事必须留下来（改前各通道全为 False）。"""

    def test_openai_keeps_last_real_user(self):
        src = _openai_case()
        out = ac._compress_openai(src)
        self.assertLess(len(out), len(src), "该压没压＝夹具没顶穿阈值，门禁会空转")
        self.assertIn("只要江苏的", _dump(out), "用户中途补的当前任务被压没了（本卡要修的正是它）")
        self.assertIn("最初任务", _dump(out), "最初任务也必须留——绝不为了钉住新的而裁掉开头")

    def test_anthropic_keeps_last_real_user(self):
        src = _anthropic_case()
        out = ac._compress_anthropic(src)
        self.assertLess(len(out), len(src))
        self.assertIn("只要江苏的", _dump(out))
        self.assertIn("最初任务", _dump(out))

    def test_anthropic_tool_result_user_is_not_a_real_user(self):
        """含 tool_result 的 user 消息是工具回灌，绝不能被当成「当前任务」钉住（钉错＝真正的那句还是丢）。"""
        src = _anthropic_case(steer_at=5)
        out = ac._compress_anthropic(src)
        pin = ac._pin_of(src[1:], ac._is_real_user_anthropic)
        self.assertEqual(pin.get("content"), "只要江苏的", "钉住的必须是纯文本 user，而不是最后那条 tool_result")
        self.assertIn("只要江苏的", _dump(out))


class TestPairsNotSplit(_CompressBase):
    """B 组·工具调用与其结果整轮进出，绝不拆散（拆了接口直接报错）。"""

    def test_openai_pairs(self):
        out = ac._compress_openai(_openai_case())
        ids = set()
        for m in out:
            for tc in m.get("tool_calls") or []:
                ids.add(tc.get("id"))
        for m in out:
            if m.get("role") == "tool":
                self.assertIn(m.get("tool_call_id"), ids, "出现了没有 assistant 配对的孤儿 tool 结果")
        first_after_head = [m for m in out if m.get("role") in ("assistant", "tool")]
        self.assertEqual(first_after_head[0].get("role"), "assistant", "压缩结果不许以孤儿 tool 结果开头")

    def test_anthropic_pairs(self):
        out = ac._compress_anthropic(_anthropic_case())
        uses = set()
        for m in out:
            for b in m.get("content") or []:
                if isinstance(b, dict) and b.get("type") == "tool_use":
                    uses.add(b.get("id"))
        for m in out:
            for b in m.get("content") or []:
                if isinstance(b, dict) and b.get("type") == "tool_result":
                    self.assertIn(b.get("tool_use_id"), uses, "出现了没有 tool_use 配对的孤儿 tool_result")



class TestSurvivesSecondCompression(_CompressBase):
    """C 组·钉住的当前任务必须**跨轮长期存活**（只活一轮＝等于没钉）。"""

    def _twice(self, mk, more, fn):
        out1 = fn(mk())
        out2 = fn(more(list(out1), 20, 40))
        return out1, out2

    def test_openai_pin_survives(self):
        _, out2 = self._twice(_openai_case, _more_openai, ac._compress_openai)
        self.assertIn("只要江苏的", _dump(out2))
        self.assertIn("最初任务", _dump(out2))

    def test_anthropic_pin_survives(self):
        _, out2 = self._twice(_anthropic_case, _more_anthropic, ac._compress_anthropic)
        self.assertIn("只要江苏的", _dump(out2), "anthropic head 写死 messages[:1] 时这条必红（钉住的下一轮被当孤儿弹掉）")
        self.assertIn("最初任务", _dump(out2))



class TestArchiveNote(_CompressBase):
    """D 组·归档摘要在场、路径真存在、全文可回读、且绝不叠加。"""

    def test_note_present_and_file_readable(self):
        out = ac._compress_openai(_openai_case())
        notes = self.notes(out)
        self.assertEqual(len(notes), 1, "压缩后必须恰有一条归档摘要")
        text = notes[0]["content"]
        self.assertTrue(text.startswith(ac._ARCHIVE_MARK))
        path = ac._LAST_SPILL
        self.assertIn(path, text, "摘要必须引用真实落地路径（供 read_file 回读）")
        self.assertTrue(os.path.isfile(path), "摘要引用的存档文件必须真的存在")
        self.assertEqual(os.path.normcase(os.path.realpath(os.path.dirname(path))), os.path.normcase(os.path.realpath(self.archive_root())),  # realpath 归一（8.3 短名别名）
                         "存档必须落在受管根 _context_archive 下（随对话删除一起清）")
        with open(path, "r", encoding="utf-8") as f:
            body = f.read()
        self.assertIn(MARKER, body, "被裁掉的原文必须一字不落留在存档里（绝不丢产出）")

    def test_note_never_stacked(self):
        src = _openai_case()
        out = ac._compress_openai(src)
        for lo in (20, 40, 60):
            out = ac._compress_openai(_more_openai(list(out), lo, lo + 20))
            self.assertEqual(len(self.notes(out)), 1, "连压多次也只许有一条摘要（叠加＝新的上下文炸弹）")
            self.assertLessEqual(len(self.notes(out)[0]["content"]), ac._ARCHIVE_NOTE_CAP)

    def test_note_channel_shapes(self):
        """anthropic 走 user 角色字符串——形态错了接口直接报错。"""
        na = self.notes(ac._compress_anthropic(_anthropic_case()))
        self.assertEqual(len(na), 1)
        self.assertEqual(na[0]["role"], "user", "Messages 接口不接受 messages 里的 system 角色")
        self.assertIsInstance(na[0]["content"], str)

    def test_note_tells_truth_about_read_file(self):
        """无人值守通道不开放文件读取时，摘要绝不许对模型许一个它够不着的诺（诚实收口）。"""
        old = _tools._ALLOW_FS_READ
        try:
            _tools._ALLOW_FS_READ = False
            t1 = self.notes(ac._compress_openai(_openai_case()))[0]["content"]
            self.assertIn("本次运行不开放文件读取", t1)
            self.assertNotIn("用 read_file 回读", t1)
            _tools._ALLOW_FS_READ = True
            ac._ARCHIVED_ROUNDS = 0
            t2 = self.notes(ac._compress_openai(_openai_case()))[0]["content"]
            self.assertIn("用 read_file 回读", t2)
        finally:
            _tools._ALLOW_FS_READ = old


class TestConfigureLimits(_CompressBase):
    """E 组·阈值随模型窗口：推断档只涨不缩、显式档照配、环境变量最高优先级。"""

    def test_explicit_window_1m(self):
        self.assertEqual(ac.configure_limits({"contextWindow": 1000000}), (1200000, 500000))
        big = _openai_case(rounds=60)  # 60 轮 ≈ 36 万字，1M 窗口下根本不该触发压缩
        self.assertIs(ac._compress_openai(big), big, "1M 模型下 36 万字上下文必须原样返回、不压")

    def test_known_model_names(self):
        self.assertEqual(ac.configure_limits({"model": "claude-opus-4"}), (240000, 100000))
        self.assertEqual(ac.configure_limits({"model": "deepseek-v3"}), (153600, 64000))

    def test_unknown_model_counts_as_million(self):
        """用户 2026-09-20：「现在的大模型都是百万上下文窗口了，是标配」——表里认不出的按百万算。"""
        self.assertEqual(ac._guess_window("某不认识的模型"), 1000000)
        self.assertEqual(ac._guess_window("MiniMax-M3"), 1000000)
        self.assertEqual(ac.configure_limits({"model": "某不认识的模型"}), (1200000, 500000))
        big = _openai_case(rounds=60)  # 60 轮 ≈ 36 万字：按百万算的模型不该这么早就压
        self.assertIs(ac._compress_openai(big), big, "按百万算的模型下 36 万字上下文必须原样返回、不压")

    def test_small_mark_or_no_name_stays_today(self):
        """兜底：名字自带小窗标记的、没有模型名的、名字不是字符串的，一律仍按现状保守值——绝不硬套百万。"""
        for name in ("my-llama3-8b-8k", "自建模型-32K", "foo_16k_chat", "bar 4k"):
            self.assertEqual(ac._guess_window(name), 0, name)
            self.assertEqual(ac.configure_limits({"model": name}), (80000, 30000), name)
        for name in ("model-8b", "k3", "gk-video-3.5", "tt-6-astra", "64kb-cache-model"):
            self.assertEqual(ac._guess_window(name), 1000000, "不是小窗标记（%s）就不该被当成小窗" % name)
        self.assertEqual(ac._guess_window(""), 0)
        self.assertEqual(ac._guess_window(None), 0)
        self.assertEqual(ac._guess_window(12345), 0)
        self.assertEqual(ac.configure_limits({}), (80000, 30000))
        self.assertEqual(ac.configure_limits(None), (80000, 30000))

    def test_inferred_never_earlier_than_today(self):
        """铁律 0：内置表里每一档推断出来的阈值都不许低于现状——绝不比今天更早开始裁。"""
        for key, _win in ac._CTX_WINDOW_TABLE:
            soft, keep = ac.configure_limits({"model": "厂商-" + key + "-测试款"})
            self.assertGreaterEqual(soft, 80000, "推断档 %s 比现状更早压缩＝弱化能力" % key)
            self.assertGreaterEqual(keep, 30000, "推断档 %s 保留预算低于现状＝丢更多上下文" % key)

    def test_explicit_small_window_has_no_floor(self):
        """显式档不设地板：小窗模型上不早压＝直接吃接口上下文溢出（能力归零），照配才是保住能力那条路。"""
        self.assertEqual(ac.configure_limits({"contextWindow": 32000}), (38400, 16000))

    def test_env_overrides_everything(self):
        os.environ["OWL_CTX_SOFT_LIMIT"] = "12345"
        os.environ["OWL_CTX_KEEP_BUDGET"] = "999"
        try:
            self.assertEqual(ac.configure_limits({"contextWindow": 1000000}), (12345, 999))
        finally:
            os.environ.pop("OWL_CTX_SOFT_LIMIT", None)
            os.environ.pop("OWL_CTX_KEEP_BUDGET", None)


class TestArchiveFailurePreservesOriginal(_CompressBase):
    """两条归档路都断时，宁可保留超长原文，也不能删掉唯一一份内容。"""

    def _check(self, make, compress):
        src = make()
        before = _dump(src)
        state = (ac.COMPACT_EPOCH, ac._SPILL_COUNT, ac._LAST_SPILL, ac._ARCHIVED_ROUNDS)
        with mock.patch.object(ac, "_spill_path", side_effect=OSError("受管根写盘失败")) as primary, \
                mock.patch.object(ac, "_spill_path_fallback", side_effect=OSError("临时目录写盘失败")) as fallback:
            out = compress(src)
        primary.assert_called_once_with()
        fallback.assert_called_once_with()
        self.assertIs(out, src, "双路归档失败必须返回原始 original 对象")
        self.assertEqual(_dump(out), before, "归档失败不得减少或改写原文")
        self.assertEqual(self.notes(out), [], "归档失败不得回注 archive note")
        self.assertNotIn("已归档", _dump(out))
        self.assertEqual(
            (ac.COMPACT_EPOCH, ac._SPILL_COUNT, ac._LAST_SPILL, ac._ARCHIVED_ROUNDS),
            state,
            "只有完整归档成功才允许推进 epoch、计数、最近路径和累计轮数",
        )

    def test_openai_both_archive_paths_fail(self):
        self._check(_openai_case, ac._compress_openai)

    def test_anthropic_both_archive_paths_fail(self):
        self._check(_anthropic_case, ac._compress_anthropic)

    def test_spill_failure_is_explicit(self):
        with mock.patch.object(ac, "_spill_path", side_effect=OSError("受管根写盘失败")), \
                mock.patch.object(ac, "_spill_path_fallback", side_effect=OSError("临时目录写盘失败")):
            self.assertIsNone(ac._spill_dropped([{"role": "tool", "content": "唯一原文"}]))


class TestSpillLanding(_CompressBase):
    """F 组·转存落点：受管根按作业分文件、每次现算；受管根写不进时回落，绝不静默丢。"""

    def test_per_job_files_in_managed_root(self):
        with mock.patch.object(ac, "_spill_path_fallback", wraps=ac._spill_path_fallback) as fallback:
            _tools.set_job_id("jobA")
            ac._compress_openai(_openai_case())
            _tools.set_job_id("jobB")
            ac._compress_openai(_openai_case())
        names = sorted(os.path.basename(p) for p in glob.glob(os.path.join(self.archive_root(), "*.jsonl")))
        self.assertEqual(names, ["jobA.jsonl", "jobB.jsonl"], "不同作业必须落不同文件（旧版进程级缓存会写进同一个）")
        fallback.assert_not_called()

    def test_job_id_with_path_chars_is_sanitized(self):
        _tools.set_job_id("../evil/job id")
        ac._compress_openai(_openai_case())
        files = glob.glob(os.path.join(self.archive_root(), "*.jsonl"))
        self.assertEqual(len(files), 1)
        self.assertEqual(os.path.basename(files[0]), "___evil_job_id.jsonl", "作业号里的路径字符必须被抹平")

    def test_falls_back_when_managed_root_unwritable(self):
        src = _openai_case()
        with tempfile.TemporaryDirectory(prefix="oa_ctxcompress_fallback_") as fallback_dir, \
                mock.patch.object(ac.tempfile, "gettempdir", return_value=fallback_dir), \
                mock.patch.object(ac, "_spill_path", side_effect=OSError("受管根不可写（模拟磁盘满/只读挂载）")):
            out = ac._compress_openai(src)
            expected = os.path.join(fallback_dir, "owlagent_上下文转存_jobA.jsonl")
            self.assertLess(len(out), len(src), "受管根失败但临时目录归档成功时，长上下文压缩能力保持不变")
            self.assertEqual(ac._LAST_SPILL, expected, "归档摘要必须引用本次实际写成的临时文件")
            with open(expected, "r", encoding="utf-8") as f:
                self.assertIn(MARKER, f.read())

    def test_no_spill_no_note_when_below_threshold(self):
        """短任务远到不了阈值：行为与现状逐字节一致——不压、不落盘、不注摘要。"""
        src = _openai_case(rounds=2)
        out = ac._compress_openai(src)
        self.assertIs(out, src)
        self.assertFalse(os.path.isdir(self.archive_root()) and os.listdir(self.archive_root()))


if __name__ == "__main__":
    unittest.main()
