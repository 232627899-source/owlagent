# -*- coding: utf-8 -*-
"""篇19 操作电脑·防风控拟人化（crisk）门禁——纯逻辑、零外设、注入定种子 rng → 输出完全确定可断言。

钉死的契约：
  ① 聊天软件识别：微信/企业微信/钉钉/飞书都认得；**企业微信名字含"微信"二字，必须判成 wxwork、绝不误归 wechat**
     （顺序坑：wxwork 模式要先于 wechat）；标题或进程名任一命中即算；大小写不敏感；都不是 → ""；坏入参 → ""、绝不抛。
  ② 打字节奏 typing_plan：逐字、每字带不等停顿；一个字都不丢（拼回原文）；同 text+同种子 → 完全相同；空串 → []。
  ③ 鼠标轨迹 mouse_path：至少两点；**末点必精确落在目标 (x1,y1)**（绝不因抖动错过）；同种子 → 同轨迹；坏坐标退化、绝不抛。
  ④ 按键停留 click_hold：落在档位区间内；同种子 → 同值。
诚实边界：本层只算"像人"的节奏，**降低**被风控识别概率、绝不保证不被封号——节奏由 cexec.HumanizingSink 真正发出去。"""
import unittest

from owlagent_engine import crisk


class TestClassifyIM(unittest.TestCase):
    def test_wechat(self):
        self.assertEqual(crisk.classify_im("张三 - 微信"), "wechat")
        self.assertEqual(crisk.classify_im("WeChat"), "wechat")
        self.assertEqual(crisk.classify_im("", "WeChat.exe"), "wechat")
        self.assertEqual(crisk.classify_im("", "weixin.exe"), "wechat")

    def test_wxwork_not_misread_as_wechat(self):
        # 最关键的坑：企业微信含"微信"二字，必须判 wxwork，绝不被 wechat 抢走。
        self.assertEqual(crisk.classify_im("企业微信"), "wxwork")
        self.assertEqual(crisk.classify_im("企业微信", "WXWork.exe"), "wxwork")
        self.assertEqual(crisk.classify_im("WeCom"), "wxwork")
        self.assertEqual(crisk.classify_im("", "wxwork.exe"), "wxwork")
        self.assertEqual(crisk.classify_im("某某 企业号"), "wxwork")

    def test_dingtalk(self):
        self.assertEqual(crisk.classify_im("钉钉"), "dingtalk")
        self.assertEqual(crisk.classify_im("DingTalk"), "dingtalk")
        self.assertEqual(crisk.classify_im("", "DingTalk.exe"), "dingtalk")

    def test_feishu(self):
        self.assertEqual(crisk.classify_im("飞书"), "feishu")
        self.assertEqual(crisk.classify_im("Feishu"), "feishu")
        self.assertEqual(crisk.classify_im("Lark"), "feishu")
        self.assertEqual(crisk.classify_im("", "Feishu.exe"), "feishu")

    def test_non_im(self):
        self.assertEqual(crisk.classify_im("无标题 - 记事本", "notepad.exe"), "")
        self.assertEqual(crisk.classify_im("Google Chrome", "chrome.exe"), "")
        self.assertEqual(crisk.classify_im("", ""), "")

    def test_case_insensitive(self):
        self.assertEqual(crisk.classify_im("WECHAT"), "wechat")
        self.assertEqual(crisk.classify_im("dingtalk"), "dingtalk")

    def test_bad_input_never_raises(self):
        self.assertEqual(crisk.classify_im(None, None), "")
        # 即便给了非字符串也不抛（退化成空）。
        self.assertEqual(crisk.classify_im(123, 456), "")

    def test_title_or_process_either_hits(self):
        # 标题不像 IM、但进程名是 → 仍算命中。
        self.assertEqual(crisk.classify_im("聊天窗口", "WeChat.exe"), "wechat")

    def test_im_label(self):
        self.assertEqual(crisk.im_label("wxwork"), "企业微信")
        self.assertEqual(crisk.im_label("wechat"), "微信")
        self.assertEqual(crisk.im_label("dingtalk"), "钉钉")
        self.assertEqual(crisk.im_label("feishu"), "飞书")
        self.assertEqual(crisk.im_label("nope"), "")
        self.assertEqual(crisk.im_label(""), "")


class TestTypingPlan(unittest.TestCase):
    def test_one_per_char_and_lossless(self):
        plan = crisk.typing_plan("你好world", crisk.new_rng(1))
        self.assertEqual(len(plan), len("你好world"))
        self.assertEqual("".join(ch for ch, _ in plan), "你好world", "一个字都不能丢")

    def test_delays_in_light_range(self):
        # light 档无偶发停顿 → 每字停顿稳定落在 [0.012,0.05]（含四舍五入余量）。
        plan = crisk.typing_plan("abcdefghij", crisk.new_rng(7), profile="light")
        for _, d in plan:
            self.assertGreaterEqual(d, 0.01)
            self.assertLessEqual(d, 0.06)

    def test_im_delays_positive_and_bounded(self):
        # im 档每字停顿 >= 0.04（基础下限），偶发"想一下"最多再加 0.7 → 总不超 ~0.87。
        plan = crisk.typing_plan("一二三四五六七八九十", crisk.new_rng(9), profile="im")
        for _, d in plan:
            self.assertGreaterEqual(d, 0.039)
            self.assertLessEqual(d, 0.88)
            self.assertGreater(d, 0.0, "绝不能是 0（那就是秒输、露馅）")

    def test_deterministic(self):
        a = crisk.typing_plan("Hello 世界", crisk.new_rng(42))
        b = crisk.typing_plan("Hello 世界", crisk.new_rng(42))
        self.assertEqual(a, b, "同 text + 同种子 → 完全相同")

    def test_different_seed_differs(self):
        a = crisk.typing_plan("aaaaaaaaaa", crisk.new_rng(1))
        b = crisk.typing_plan("aaaaaaaaaa", crisk.new_rng(2))
        self.assertNotEqual([d for _, d in a], [d for _, d in b], "不同种子节奏应不同")

    def test_empty_and_bad(self):
        self.assertEqual(crisk.typing_plan("", crisk.new_rng(1)), [])
        self.assertEqual(crisk.typing_plan(None, crisk.new_rng(1)), [])


class TestMousePath(unittest.TestCase):
    def test_last_point_exact(self):
        path = crisk.mouse_path(10, 20, 800, 600, crisk.new_rng(3))
        self.assertGreaterEqual(len(path), 2)
        lx, ly, _ = path[-1]
        self.assertEqual((lx, ly), (800, 600), "末点必精确落在目标、绝不因抖动错过")

    def test_deterministic(self):
        a = crisk.mouse_path(0, 0, 500, 500, crisk.new_rng(5))
        b = crisk.mouse_path(0, 0, 500, 500, crisk.new_rng(5))
        self.assertEqual(a, b, "同种子 → 同轨迹")

    def test_delays_nonnegative(self):
        for _, _, d in crisk.mouse_path(0, 0, 300, 200, crisk.new_rng(8)):
            self.assertGreaterEqual(d, 0.0)

    def test_bad_coords_land_on_target(self):
        # x0 坏掉、但目标坐标可用 → 退化成"一步到位"，且仍落在目标点。
        path = crisk.mouse_path("oops", 0, 100, 200, crisk.new_rng(1))
        self.assertEqual(path, [(100, 200, 0.0)])

    def test_fully_bad_coords_never_raises(self):
        # 连目标都坏 → 兜底 (0,0)，绝不抛。
        path = crisk.mouse_path("a", "b", "c", "d", crisk.new_rng(1))
        self.assertEqual(path, [(0, 0, 0.0)])

    def test_light_fewer_steps_than_im_on_average(self):
        # 不强求每次，但同种子下 light 段数 <= im（档位本意：别处更快）。比形状即可，主验"都 >= 2 点"。
        self.assertGreaterEqual(len(crisk.mouse_path(0, 0, 999, 999, crisk.new_rng(2), "light")), 2)
        self.assertGreaterEqual(len(crisk.mouse_path(0, 0, 999, 999, crisk.new_rng(2), "im")), 2)


class TestClickHold(unittest.TestCase):
    def test_in_range_im(self):
        for seed in range(20):
            h = crisk.click_hold(crisk.new_rng(seed), "im")
            self.assertGreaterEqual(h, 0.049)
            self.assertLessEqual(h, 0.141)

    def test_in_range_light(self):
        for seed in range(20):
            h = crisk.click_hold(crisk.new_rng(seed), "light")
            self.assertGreaterEqual(h, 0.019)
            self.assertLessEqual(h, 0.061)

    def test_deterministic(self):
        self.assertEqual(crisk.click_hold(crisk.new_rng(11)), crisk.click_hold(crisk.new_rng(11)))


class TestClassifyAction(unittest.TestCase):
    """高危批量动作识别：把"落点下控件标签"归成 addfriend / groupsend / ''（保守、只认强信号、绝不误伤寻常动作）。
    种类码与 cgov.HIGH_RISK 的键**同一套词表**——这层与治理层对齐、绝不各写一套。"""

    def test_addfriend_phrases(self):
        for label in ("添加到通讯录", "添加好友", "加好友", "加为好友", "添加为朋友",
                      "申请添加", "添加朋友", "Add Contact", "add friend"):
            self.assertEqual(crisk.classify_action(label), "addfriend", label)

    def test_groupsend_phrases(self):
        for label in ("群发", "群发助手", "群发消息", "分别发送", "群发助手 ▸"):
            self.assertEqual(crisk.classify_action(label), "groupsend", label)

    def test_substring_hit(self):
        # 强信号短语含在更长的标签里也算（按钮常带前后缀 / 图标说明）。
        self.assertEqual(crisk.classify_action("＋ 添加到通讯录"), "addfriend")
        self.assertEqual(crisk.classify_action("打开群发助手发消息"), "groupsend")

    def test_case_insensitive_english(self):
        self.assertEqual(crisk.classify_action("ADD FRIEND"), "addfriend")
        self.assertEqual(crisk.classify_action("Add Contact"), "addfriend")

    def test_not_misfire_on_ordinary_actions(self):
        # 关键：寻常动作绝不误判成高危——"添加"单独不算（添加表情 / 添加备注），"发送"本身不算。
        for label in ("添加表情", "添加备注", "发送", "发送一条消息", "发送文件",
                      "表情", "更多", "设置", "搜索", "返回", ""):
            self.assertEqual(crisk.classify_action(label), "", label)

    def test_kinds_align_with_cgov_vocabulary(self):
        # "同一逻辑只留一处"：本层产出的种类码必须都在 cgov.HIGH_RISK 的键里。
        from owlagent_engine import cgov
        for kind in ("addfriend", "groupsend"):
            self.assertIn(kind, cgov.HIGH_RISK)

    def test_bad_input_never_raises(self):
        self.assertEqual(crisk.classify_action(None), "")
        self.assertEqual(crisk.classify_action(12345), "")
        self.assertEqual(crisk.classify_action("   "), "")


if __name__ == "__main__":
    unittest.main()
