# -*- coding: utf-8 -*-
"""聊天记录 →「工作经验手册」（experience.py）回归测试——把「隐私脱敏」这条铁律钉死到文档级。

纯 stdlib unittest（引擎 zero-dep），全程离线、不连任何模型：手册只做归类+提炼+脱敏，本就不调模型。
跑法（在 engine/ 目录下）：
    python -m unittest tests.test_experience -v
    或三套引擎门禁一起：python -m unittest discover -s tests -v

钉住的铁律（改 experience.py / models.py 时这些必须仍绿）：
  · _mask：手机号→[手机号]（连写 11 位，且容忍空格/横杠/点分隔，如 138-1234-5678）；6 位以上长数字→[数字]；普通文字一字不改
  · 文档级脱敏：把含手机号/长数字的真实消息喂进去出册，成品 docx 里**绝不出现**原始号码/长数字，
      只出现脱敏占位——这是「绝不外泄号码」最后一道闸（写法与读法各改各的就会漏，这里焊死到 document.xml）
  · 时间戳兜底：坏时间戳（负数/毫秒/损坏）经 safe_localtime 兜成「时间未知」，绝不抛（Windows 上 fromtimestamp 越界会崩）
  · 健壮：没有可提炼内容（空消息）也照出一本合法 docx、绝不崩——手册是附赠品，绝不连累主产出
"""
import io
import os
import sys
import unittest
import zipfile

# 让本测试无论怎么调起都能 import 到引擎包（把 engine/ 放进 sys.path）。
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from chatlog_organizer.models import Message, safe_localtime  # noqa: E402
from chatlog_organizer import experience as E  # noqa: E402


def msg(text, ts=1_700_000_000, chat_id="a", sender="甲"):
    """造一条消息（sender 同时当内部标识与显示名，省事）。"""
    return Message("wechat", chat_id, "测试会话", sender, sender, ts, text)


def docx_xml(data: bytes) -> str:
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        return z.read("word/document.xml").decode("utf-8")


class TestMaskUnit(unittest.TestCase):
    """脱敏原语：号码/长数字打码、普通文字不动。"""

    def test_mobile_masked(self):
        self.assertEqual(E._mask("电话13800138000找王总"), "电话[手机号]找王总")

    def test_long_digits_masked(self):
        self.assertEqual(E._mask("合同金额888888元"), "合同金额[数字]元")

    def test_mobile_takes_priority_over_digits(self):
        # 11 位手机号先被「手机号」吃掉，不会退化成「数字」。
        self.assertEqual(E._mask("15912345678"), "[手机号]")

    def test_short_numbers_kept(self):
        # 5 位及以内不算长数字（楼层/数量/年份片段），保留原样免误伤。
        self.assertEqual(E._mask("发3件到5楼"), "发3件到5楼")

    def test_plain_text_unchanged(self):
        self.assertEqual(E._mask("先讲价值再谈价格"), "先讲价值再谈价格")

    def test_mobile_with_separators_masked(self):
        # 销售在微信里常把号码写散：空格/横杠/点分隔，也必须打码——只认连写 11 位会漏号泄进「已脱敏」手册。
        self.assertEqual(E._mask("客户手机138 1234 5678记一下"), "客户手机[手机号]记一下")
        self.assertEqual(E._mask("回电138-1234-5678"), "回电[手机号]")
        self.assertEqual(E._mask("联系139.8877.6655"), "联系[手机号]")

    def test_scattered_digits_not_masked_as_phone(self):
        # 前 3 位必须连写作锚点：被拆散的普通数字（编号/年份片段）凑不齐 3 位连写，绝不误当手机号打码。
        self.assertEqual(E._mask("编号 13 2024 1234"), "编号 13 2024 1234")


class TestHandbookRedaction(unittest.TestCase):
    """文档级脱敏铁律：真实号码/长数字绝不进成品 docx，只留脱敏占位。"""

    def test_phone_and_digits_never_reach_docx(self):
        msgs = [
            msg("客户王总的电话13800138000麻烦尽快联系跟进一下开发"),  # 命中「客户开发」
            msg("这个项目合同金额888888元已收款请尽快开发票"),          # 命中「合同财务」
        ]
        data = E.build_handbook(msgs, title="脱敏测试手册")
        self.assertEqual(data[:2], b"PK")  # docx 即 zip(OOXML)，必以 PK 开头
        xml = docx_xml(data)
        self.assertNotIn("13800138000", xml)  # 原始手机号绝不出现
        self.assertNotIn("888888", xml)        # 原始长数字绝不出现
        self.assertIn("[手机号]", xml)          # 确实跑了脱敏（不是把整条丢了）
        self.assertIn("[数字]", xml)

    def test_separated_phone_never_reaches_docx(self):
        # 带分隔符的手机号（销售常写成 138-1234-5678）同样绝不进成品 docx——只留脱敏占位。
        msgs = [msg("客户王总的电话138-1234-5678麻烦尽快联系跟进一下开发")]  # 命中「客户开发」
        data = E.build_handbook(msgs, title="分隔符脱敏测试")
        self.assertEqual(data[:2], b"PK")
        xml = docx_xml(data)
        self.assertNotIn("138-1234-5678", xml)  # 带横杠原始号绝不出现
        self.assertIn("[手机号]", xml)            # 确实跑了脱敏（不是把整条丢了）


class TestHandbookRobust(unittest.TestCase):
    """健壮铁律：没内容也出合法 docx、绝不崩（手册失败绝不能连累聊天档案主产出）。"""

    def test_empty_messages_still_valid_docx(self):
        data = E.build_handbook([], title="空手册")
        self.assertEqual(data[:2], b"PK")
        self.assertGreater(len(data), 500)

    def test_noise_only_messages_still_valid_docx(self):
        # 全是转发链接/卡片残片（_is_useful 会滤掉）→ 提炼不到东西，但仍出合法骨架 docx。
        noise = [msg("https://v.douyin.com/abc 复制打开抖音"), msg("<a href=x>卡片</a>")]
        data = E.build_handbook(noise, title="噪声手册")
        self.assertEqual(data[:2], b"PK")
        self.assertGreater(len(data), 500)

    def test_corrupt_timestamp_does_not_crash(self):
        # 单条坏时间戳（毫秒级 / 负数）绝不能崩掉整本手册——聊天记录来源庞杂、秒与毫秒常混用，
        # Windows 上 fromtimestamp(负数/超大) 会抛 OSError，此前会连累整本手册无声消失。
        msgs = [
            msg("客户跟进得盯紧点，开发新客户要主动", ts=1_700_000_000_000),  # 毫秒级坏戳
            msg("这个合同的价格再谈谈争取拿下", ts=-1),                      # 负数坏戳
            msg("产品培训一定要做扎实带好新人", ts=1_700_000_000),           # 正常戳
        ]
        data = E.build_handbook(msgs, title="坏时间戳健壮性")
        self.assertEqual(data[:2], b"PK")
        self.assertGreater(len(data), 500)


class TestSafeLocaltime(unittest.TestCase):
    """时间戳安全转换（models.safe_localtime）：坏戳绝不抛——整份整理/手册的「绝不崩」都靠它兜底。"""

    def test_normal_seconds_ok(self):
        t = safe_localtime(1_700_000_000)
        self.assertIsNotNone(t)
        self.assertEqual(t.year, 2023)

    def test_millisecond_downshifted_to_seconds(self):
        # 毫秒级（不同微信库/导出常见）应降幂还原成真实年份，而非丢成「时间未知」。
        t = safe_localtime(1_700_000_000_000)
        self.assertIsNotNone(t)
        self.assertEqual(t.year, 2023)

    def test_micro_and_nano_downshifted(self):
        for ts in (1_700_000_000_000_000, 1_700_000_000_000_000_000):
            self.assertEqual(safe_localtime(ts).year, 2023)

    def test_negative_returns_none(self):
        # Windows 上 fromtimestamp(负数) 会抛 OSError[Errno 22]——必须被兜住成 None，绝不崩。
        self.assertIsNone(safe_localtime(-1))
        self.assertIsNone(safe_localtime(-100000))

    def test_zero_and_none_return_none(self):
        self.assertIsNone(safe_localtime(0))
        self.assertIsNone(safe_localtime(None))

    def test_garbage_returns_none(self):
        self.assertIsNone(safe_localtime("abc"))
        self.assertIsNone(safe_localtime(""))

    def test_absurd_huge_never_raises(self):
        # 超大乱值降幂后仍越界 → None，关键是「绝不抛」（不崩即达标）。
        self.assertIsNone(safe_localtime(99999999999999999))


if __name__ == "__main__":
    unittest.main(verbosity=2)
