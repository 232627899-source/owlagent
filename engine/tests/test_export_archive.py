# -*- coding: utf-8 -*-
"""聊天记录·原始档案出档链路（organize + chatlog_doc）回归测试——把「绝不丢内容」这条铁律钉死。

纯 stdlib unittest（引擎 zero-dep），全程离线、不连任何模型：这一段链路本就不调模型，
只做去重 / 时间段筛 / 分册 / 出 Word / 反向读回对账。跑法（在 engine/ 目录下）：
    python -m unittest tests.test_export_archive -v
    或两套引擎门禁一起：python -m unittest discover -s tests -v

钉住的铁律（改 organize.py / chatlog_doc.py 时这些必须仍绿）：
  · 对账 round-trip：出档前应有的条数 == 从成品 Word 反读回的条数（写法与读法必须永远咬合）
      —— 这是「绝不丢内容」最后一道闸；写消息行的格式（chatlog_doc:_conv_section）
         和反读的正则（chatlog_doc:_MSG_LINE_RE）一旦各改各的就会静默漏数，这里把它焊死。
  · 时间未知（戳=0）的消息也照样落档、照样数得回（占位「-----??-??」两头都认）
  · 多行正文并成一行（软回车标记 ⏎）后仍只算一条、内容一字不丢
  · 分册：会话整本不拆开；单个会话再大也独占一册（绝不从中间切断某个人的聊天）
  · 时间段筛：含两端；一旦设了范围，没时间戳的消息就丢掉免污染；没设范围则全留
  · 去重：会话+时间+发送人+正文 全同才算重复、去掉；只要有一处不同就都留；保序
  · 分组排序：组间「最近活跃在前」（按**最后一条**消息时间倒序，不是第一条）、组内按时间升序
      —— 写成正序、或拿「第一条时间」当排序键，会让成品里会话次序错乱却不丢内容（对账照样绿），单钉一刀
"""
import os
import sys
import unittest

# 让本测试无论怎么调起都能 import 到引擎包（把 engine/ 放进 sys.path）。
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from chatlog_organizer.models import Message, Conversation  # noqa: E402
from chatlog_organizer import organize as O  # noqa: E402
from chatlog_organizer import chatlog_doc as D  # noqa: E402


def msg(chat_id, chat_name, sender, ts, text):
    """造一条消息（sender 同时当内部标识与显示名，省事）。"""
    return Message("wechat", chat_id, chat_name, sender, sender, ts, text)


def conv(chat_id, name, msgs):
    return Conversation(chat_id, name, list(msgs))


class TestArchiveRoundTrip(unittest.TestCase):
    """对账铁律：出档→反读回，条数必须分毫不差（含时间未知、含多行正文）。"""

    def _build_and_verify(self, convs):
        files = D.build_archive(convs, base_title="对账测试")
        ok, expected, got = D.verify_archive(files, convs)
        return files, ok, expected, got

    def test_roundtrip_matches_message_count(self):
        c1 = conv("a", "张三", [
            msg("a", "张三", "张三", 1_700_000_000, "你好"),
            msg("a", "张三", "我", 1_700_000_060, "在的"),
            msg("a", "张三", "张三", 1_700_000_120, "明天见"),
        ])
        c2 = conv("b", "项目群", [
            msg("b", "项目群", "用户", 1_700_001_000, "进度怎么样"),
            msg("b", "项目群", "李四", 1_700_001_060, "今天能交"),
        ])
        files, ok, expected, got = self._build_and_verify([c1, c2])
        self.assertEqual(expected, 5)          # 出档前应有 5 条
        self.assertEqual(got, 5)               # 反读回也必须是 5 条
        self.assertTrue(ok)                    # 相符＝绝不丢内容

    def test_zero_timestamp_message_still_counted(self):
        # 时间未知（戳=0）走「-----??-??」占位，写得出也读得回，绝不漏数。
        c = conv("a", "无时间", [
            msg("a", "无时间", "甲", 0, "这条没有时间戳"),
            msg("a", "无时间", "乙", 1_700_000_000, "这条有"),
        ])
        _files, ok, expected, got = self._build_and_verify([c])
        self.assertEqual((expected, got), (2, 2))
        self.assertTrue(ok)

    def test_corrupt_timestamp_still_counted_and_not_crash(self):
        # 坏时间戳（毫秒级 / 负数，来源庞杂常见）绝不能崩掉出档：毫秒经 safe_localtime 降幂成真实日期，
        # 负数落「-----??-??」占位——两者都写得出也读得回，一条不漏（Windows 上 fromtimestamp 越界原会崩）。
        c = conv("a", "坏戳", [
            msg("a", "坏戳", "甲", 1_700_000_000_000, "毫秒级时间戳这条"),
            msg("a", "坏戳", "乙", -1, "负数坏戳这条"),
            msg("a", "坏戳", "丙", 1_700_000_060, "正常这条"),
        ])
        _files, ok, expected, got = self._build_and_verify([c])
        self.assertEqual((expected, got), (3, 3))
        self.assertTrue(ok)

    def test_multiline_body_counts_once_and_preserved(self):
        # 多行正文并成一行（⏎ 标记）后只算「一条」，且内容一字不丢。
        body = "第一行\n第二行\n第三行"
        c = conv("a", "多行", [msg("a", "多行", "甲", 1_700_000_000, body)])
        files, ok, expected, got = self._build_and_verify([c])
        self.assertEqual((expected, got), (1, 1))   # 三行正文仍只算一条
        self.assertTrue(ok)
        plain = D.render_plain([c])
        self.assertIn("第一行", plain)
        self.assertIn("第二行", plain)
        self.assertIn("第三行", plain)
        self.assertIn("⏎", plain)                   # 软回车保留、不丢行

    def test_index_file_is_last_and_is_docx(self):
        c = conv("a", "张三", [msg("a", "张三", "甲", 1_700_000_000, "x")])
        files = D.build_archive([c], base_title="对账测试")
        name, data = files[-1]
        self.assertIn("总目录", name)               # 末尾一项是总目录
        self.assertEqual(data[:2], b"PK")           # docx 即 zip(OOXML)，必以 PK 开头
        bodies = [n for n, _ in files if "总目录" not in n]
        self.assertEqual(len(bodies), 1)            # 小数据：一本正档 + 一本总目录


class TestSplitIntoFiles(unittest.TestCase):
    """分册铁律：贪心打包、会话整本不拆、绝不丢会话。"""

    def test_greedy_pack_under_budget(self):
        convs = [conv(f"c{i}", f"C{i}", [msg(f"c{i}", "x", "x", 1, "m")] * 2) for i in range(3)]
        files = D.split_into_files(convs, budget=5)
        self.assertEqual(len(files), 2)                     # [2+2] | [2]
        self.assertEqual([sum(c.count for c in g) for g in files], [4, 2])

    def test_oversized_conversation_kept_whole(self):
        big = conv("big", "大群", [msg("big", "大群", "x", i, "m") for i in range(10)])
        files = D.split_into_files([big], budget=5)
        self.assertEqual(len(files), 1)                     # 再大也不从中间切
        self.assertEqual(files[0][0].count, 10)

    def test_no_conversation_lost(self):
        convs = [conv(f"c{i}", f"C{i}", [msg(f"c{i}", "x", "x", 1, "m")] * (i + 1)) for i in range(7)]
        files = D.split_into_files(convs, budget=4)
        flat = [c for g in files for c in g]
        self.assertEqual(len(flat), 7)                      # 七个会话一个不少
        self.assertEqual(sum(c.count for c in flat), sum(c.count for c in convs))


class TestTimeFilterBoundary(unittest.TestCase):
    """时间段筛铁律：含两端、设了范围就丢无时间戳、没设范围全留（对应「最近一年/某段时间」）。"""

    def _msgs(self):
        return [
            msg("a", "A", "x", 100, "t100"),
            msg("a", "A", "x", 200, "t200"),
            msg("a", "A", "x", 300, "t300"),
            msg("a", "A", "x", 0, "no-ts"),
        ]

    def test_inclusive_both_ends_and_drops_zero_ts(self):
        out = O.filter_by_time(self._msgs(), since=200, until=300)
        self.assertEqual([m.timestamp for m in out], [200, 300])   # 含两端、丢 100、丢无戳

    def test_open_lower_bound(self):
        out = O.filter_by_time(self._msgs(), since=None, until=200)
        self.assertEqual([m.timestamp for m in out], [100, 200])   # 只设上界

    def test_no_range_keeps_everything_including_zero_ts(self):
        out = O.filter_by_time(self._msgs(), since=None, until=None)
        self.assertEqual(len(out), 4)                              # 没设范围＝一条不丢（含无戳）


class TestDedup(unittest.TestCase):
    """去重铁律：四元组全同才去、有一处不同就都留、保序。"""

    def test_exact_duplicate_removed_order_kept(self):
        a = msg("a", "A", "甲", 100, "你好")
        b = msg("a", "A", "甲", 100, "你好")   # 与 a 完全相同
        c = msg("a", "A", "甲", 100, "在吗")   # 正文不同 → 不算重复
        out = O.dedup([a, b, c])
        self.assertEqual([m.text for m in out], ["你好", "在吗"])  # 去掉一条重复、保序

    def test_same_text_different_time_both_kept(self):
        a = msg("a", "A", "甲", 100, "刷屏")
        b = msg("a", "A", "甲", 101, "刷屏")   # 同文不同时 → 都留（不是真重复）
        self.assertEqual(len(O.dedup([a, b])), 2)


class TestGroupOrdering(unittest.TestCase):
    """分组排序铁律：组间「最近活跃在前」（按最后一条消息时间倒序）、组内按时间升序。
    著名 footgun：把倒序写成正序、或拿「第一条时间」当排序键，会让成品里会话次序错乱、
    可对账/分册测试照样全绿（条数没丢），故单钉这一刀——交叉布局让两种错法都立刻翻车。"""

    def test_groups_ordered_by_latest_activity_desc(self):
        # 交叉布局：A 开场早(100)但收尾最晚(500)；B 开场晚(200)却更早冷场(400)。
        # 正确＝按「最后一条时间」倒序 → [A, B]；若误用「第一条时间」或写成正序，都会变 [B, A]。
        msgs = [
            msg("A", "甲群", "x", 100, "A 开场"),
            msg("B", "乙群", "x", 200, "B 开场"),
            msg("B", "乙群", "x", 400, "B 收尾"),
            msg("A", "甲群", "x", 500, "A 收尾"),
        ]
        convs = O.group_by_chat(msgs)
        self.assertEqual(
            [c.chat_id for c in convs], ["A", "B"],
            "应按『最后一条消息时间』倒序（A 末 500 > B 末 400）；正序或拿『第一条时间』当键都会错成 [B, A]",
        )

    def test_messages_sorted_ascending_within_chat(self):
        # 同一会话内乱序喂入 → 必须按时间升序排好（成品里顺着读、不跳序）。
        msgs = [
            msg("a", "会话", "x", 500, "最后说的"),
            msg("a", "会话", "x", 100, "最先说的"),
            msg("a", "会话", "x", 300, "中间说的"),
        ]
        convs = O.group_by_chat(msgs)
        self.assertEqual(len(convs), 1)
        self.assertEqual([m.timestamp for m in convs[0].messages], [100, 300, 500])


class TestOrganizePipeline(unittest.TestCase):
    """一站式 organize() 铁律：去重→（可选）丢系统→（可选）按人/会话筛→（可选）按时间筛→分组，顺序固定；
    且对外的统计数字 OrganizeStats（原始/去重后/重复数/筛后/会话数/发言人数/系统提示数）必须如实——
    这些数字会写进成品的「整理口径与数据范围说明」给用户看，错一个就等于对用户谎报"处理了多少、还剩多少"。
    filter_by_sender / filter_by_chat / drop_system / 筛选叠加 此前零覆盖，这里补齐。"""

    def test_filter_by_sender_id_or_name(self):
        # 按人筛：命中"内部标识"或"显示名"其一即留；都不命中即丢（造 id≠name 才能真分辨两路）。
        a = Message("wechat", "c", "群", "uid_1", "张三", 100, "hi")   # 靠 id 命中
        b = Message("wechat", "c", "群", "uid_2", "李四", 200, "yo")   # 靠 name 命中
        c = Message("wechat", "c", "群", "uid_3", "王五", 300, "no")   # 两路都不命中
        out = O.filter_by_sender([a, b, c], ids={"uid_1"}, names={"李四"})
        self.assertEqual([m.text for m in out], ["hi", "yo"], "命中 id 或 name 其一即留")
        self.assertEqual(len(O.filter_by_sender([a, b, c])), 3, "不传任何条件＝原样全留，绝不全丢")

    def test_filter_by_chat_id_or_name(self):
        a = msg("c1", "项目群", "甲", 100, "x")
        b = msg("c2", "闲聊群", "乙", 200, "y")
        out = O.filter_by_chat([a, b], names={"项目群"})
        self.assertEqual([m.chat_id for m in out], ["c1"], "按会话名筛只留该会话")
        self.assertEqual(len(O.filter_by_chat([a, b])), 2, "不传条件＝全留")

    def test_organize_stats_truthful(self):
        # 1 对完全重复 + 1 条系统提示 + 3 个发言人 → 验 stats 每个字段都如实（默认不丢系统、不筛）。
        sys_m = Message("wechat", "c", "群", "sys", "系统", 50, "你已添加，现在可以聊天了", is_system=True)
        a = msg("c", "群", "张三", 100, "你好")
        a_dup = msg("c", "群", "张三", 100, "你好")      # 与 a 完全相同 → 1 条重复
        b = msg("c", "群", "李四", 200, "在")
        convs, st = O.organize([sys_m, a, a_dup, b])
        self.assertEqual(st.raw, 4)
        self.assertEqual(st.after_dedup, 3, "去掉 1 条完全重复")
        self.assertEqual(st.duplicates, 1)
        self.assertEqual(st.after_filter, 3, "没设任何筛选 → 与去重后相等")
        self.assertEqual(st.system, 1, "系统提示未丢时仍如实计入")
        self.assertEqual(st.senders, 3, "sys/张三/李四 三个发送人")
        self.assertEqual(st.conversations, 1)

    def test_organize_drop_system_and_compose_filters(self):
        # drop_system 丢系统提示；且不同筛选可叠加（按人 AND 按时间各自生效），顺序固定不串味。
        sys_m = Message("wechat", "c", "群", "sys", "系统", 50, "系统提示", is_system=True)
        a = msg("c", "群", "张三", 100, "早")           # 张三、ts100：留
        b = msg("c", "群", "张三", 500, "晚")           # 张三、ts500：被时间界刷掉
        d = msg("c", "群", "李四", 150, "我是李四")      # 李四：被按人筛刷掉
        convs, st = O.organize(
            [sys_m, a, b, d], drop_system=True,
            sender_names={"张三"}, since=90, until=200,
        )
        texts = [m.text for c in convs for m in c.messages]
        self.assertEqual(texts, ["早"], "丢系统 + 只留张三 + 时间[90,200] 叠加后只剩 a")
        self.assertEqual(st.system, 0, "丢系统后留存里 0 条系统提示")
        self.assertEqual(st.after_filter, 1)
        self.assertEqual(st.senders, 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
