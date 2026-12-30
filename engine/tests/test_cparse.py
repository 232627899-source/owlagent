# -*- coding: utf-8 -*-
"""门禁：篇19「操作电脑」模型输出解析 cparse —— 把助手的输出稳健解析成结构化动作，并和安全闸接通。

对应开发文档第五章「模型输出的解析」四要点：分离想法与动作 / 解析动作参数 / 坐标归一化（大值像素·小值比例）/
兼容多种写法（JSON·围栏·散文·单引号字典·标签式·方框·单点）。再加 decide() 把"解析→csafety 安全闸"串成
指令分发层闭环。重点钉两面：① 各种写法都能解析对；② 脏 / 乱 / 空输入**绝不抛异常、绝不编造动作**（ok=False+原因）。
全程离线、无模型、无网络、零外设。
"""
import unittest

from owlagent_engine import cparse as p


# ============== ① 坐标归一化（开发§五·③ 大值像素·小值比例） ==============
class TestNormalizePoint(unittest.TestCase):
    def test_ratio_to_pixel(self):
        self.assertEqual(p.normalize_point(0.5, 0.5, 1920, 1080), (960, 540))
        self.assertEqual(p.normalize_point(0, 0, 1920, 1080), (0, 0))
        self.assertEqual(p.normalize_point(1.0, 1.0, 1920, 1080), (1920, 1080))  # 1.0=右下边缘=比例

    def test_pixel_stays_pixel(self):
        self.assertEqual(p.normalize_point(640, 360, 1920, 1080), (640, 360))
        self.assertEqual(p.normalize_point(2, 3, 1920, 1080), (2, 3))  # 最大绝对值 >1 → 像素（不换算）

    def test_one_one_is_ratio_per_doc(self):
        # 文档规则"偏小按比例"：1,1 最大绝对值=1.0≤1 → 比例（右下角）。这是文档明定的取舍，钉死以防回归。
        self.assertEqual(p.normalize_point(1, 1, 1920, 1080), (1920, 1080))

    def test_negative_multimonitor_is_pixel(self):
        # 副屏在主屏左侧 → 负的大像素坐标，绝对值大 → 按像素，不误判成比例。
        self.assertEqual(p.normalize_point(-1920, 200, 1920, 1080), (-1920, 200))

    def test_default_origin_zero_regression(self):
        # 不传原点＝默认 (0,0)：与历史逐值一致（单屏 / 副屏在右下、虚拟原点本就为 0）。
        self.assertEqual(p.normalize_point(0.5, 0.5, 1920, 1080, 0, 0), (960, 540))
        self.assertEqual(p.normalize_point(0.5, 0.5, 1920, 1080), (960, 540))

    def test_ratio_with_negative_origin_multimonitor(self):
        # 副屏 1920 宽在主屏(2560×1600)左侧 → 虚拟原点(-1920,0)、虚拟尺寸(4480,1600)。
        # 比例只相对整块虚拟桌面量：正中 (0.5,0.5) → 真屏 (-1920+0.5×4480, 0.5×1600)=(320,800)。
        self.assertEqual(p.normalize_point(0.5, 0.5, 4480, 1600, -1920, 0), (320, 800))
        # 左上角 (0,0) → 就是虚拟桌面原点本身 (-1920,0)（副屏最左上像素）。
        self.assertEqual(p.normalize_point(0, 0, 4480, 1600, -1920, 0), (-1920, 0))

    def test_pixel_branch_ignores_origin(self):
        # 已是真屏绝对像素（>1）→ 像素分支，**绝不再加原点**（免二次偏移）；给了原点也不动。
        self.assertEqual(p.normalize_point(1280, 800, 4480, 1600, -1920, 0), (1280, 800))
        self.assertEqual(p.normalize_point(-500, 300, 4480, 1600, -1920, 0), (-500, 300))

    def test_origin_top_secondary_above(self):
        # 副屏在主屏正上方 → 原点在 y 为负。比例 (0.5,0.5) 的 y 应带上 origin_y。
        self.assertEqual(p.normalize_point(0.5, 0.5, 2560, 2680, 0, -1080), (1280, 260))


class TestNormalizeBox(unittest.TestCase):
    def test_ratio_box(self):
        self.assertEqual(p.normalize_box([0.1, 0.1, 0.3, 0.3], 1000, 1000), [100, 100, 300, 300])

    def test_pixel_box(self):
        self.assertEqual(p.normalize_box([100, 100, 300, 300], 1000, 1000), [100, 100, 300, 300])

    def test_reversed_corners_regularized(self):
        # 模型把右下、左上写反 → 规整成左上→右下。
        self.assertEqual(p.normalize_box([300, 300, 100, 100], 1000, 1000), [100, 100, 300, 300])

    def test_center(self):
        self.assertEqual(p.box_center([100, 100, 300, 300]), (200, 200))

    def test_bad_box(self):
        self.assertIsNone(p.normalize_box([1, 2, 3], 1000, 1000))   # 不足 4 个
        self.assertIsNone(p.normalize_box(["a", "b", "c", "d"], 1000, 1000))  # 非数

    def test_box_default_origin_zero_regression(self):
        # 默认原点 (0,0)：与历史一致。
        self.assertEqual(p.normalize_box([0.1, 0.1, 0.3, 0.3], 1000, 1000, 0, 0), [100, 100, 300, 300])

    def test_box_ratio_with_negative_origin(self):
        # 副屏在主屏左侧、虚拟原点(-1920,0)、尺寸(4480,1600)：比例框加原点后落到真屏。
        self.assertEqual(p.normalize_box([0.5, 0.0, 0.75, 0.5], 4480, 1600, -1920, 0), [320, 0, 1440, 800])

    def test_box_pixel_ignores_origin(self):
        # 已是真屏像素框（>1）→ 不加原点（免二次偏移）。
        self.assertEqual(p.normalize_box([100, 100, 300, 300], 1000, 1000, -1920, 0), [100, 100, 300, 300])


# ============== ② JSON 主路解析（开发§五·②④） ==============
class TestJsonParsing(unittest.TestCase):
    def test_plain_json_element_id(self):
        r = p.parse_action('{"thought":"点登录","action":"click","target":"B1"}')
        self.assertTrue(r["ok"])
        self.assertEqual(r["action"], "click")
        self.assertEqual(r["thought"], "点登录")        # ① 想法留痕
        self.assertEqual(r["params"]["target"], "B1")

    def test_ratio_point_normalized(self):
        r = p.parse_action('{"action":"click","point":[0.5,0.5]}', 1920, 1080)
        self.assertEqual(r["params"]["point"], [960, 540])

    def test_pixel_point_kept(self):
        r = p.parse_action('{"action":"click","point":[640,360]}', 1920, 1080)
        self.assertEqual(r["params"]["point"], [640, 360])

    def test_box_gives_center(self):
        r = p.parse_action('{"action":"click","box":[0.1,0.1,0.3,0.3]}', 1000, 1000)
        self.assertEqual(r["params"]["box"], [100, 100, 300, 300])
        self.assertEqual(r["params"]["point"], [200, 200])

    def test_x_y_fields(self):
        r = p.parse_action('{"action":"click","x":0.5,"y":0.25}', 800, 800)
        self.assertEqual(r["params"]["point"], [400, 200])

    def test_ratio_point_with_origin_threaded(self):
        # 原点从 parse_action 一路透传到 normalize_point：多屏副屏在左、虚拟原点(-1920,0)、尺寸(4480,1600)。
        r = p.parse_action('{"action":"click","point":[0.5,0.5]}', 4480, 1600, -1920, 0)
        self.assertEqual(r["params"]["point"], [320, 800])
        # 拖拽 from/to 两点也带原点。
        r2 = p.parse_action('{"action":"drag","from":[0.0,0.0],"to":[0.5,0.5]}', 4480, 1600, -1920, 0)
        self.assertEqual(r2["params"]["from"], [-1920, 0])
        self.assertEqual(r2["params"]["to"], [320, 800])

    def test_box_center_with_origin_threaded(self):
        # 方框（比例）经 parse_action 带原点归一化，中心点也随之偏移。
        r = p.parse_action('{"action":"click","box":[0.5,0.0,0.75,0.5]}', 4480, 1600, -1920, 0)
        self.assertEqual(r["params"]["box"], [320, 0, 1440, 800])
        self.assertEqual(r["params"]["point"], [880, 400])

    def test_fenced_json_in_prose(self):
        txt = '我先看看屏幕。\n```json\n{"action":"type","target":"T1","text":"你好，世界"}\n```\n然后提交。'
        r = p.parse_action(txt)
        self.assertTrue(r["ok"])
        self.assertEqual(r["action"], "type")
        self.assertEqual(r["params"]["text"], "你好，世界")

    def test_single_quoted_python_dict(self):
        # ast.literal_eval 兜底（安全、不执行代码）。
        r = p.parse_action("{'action':'key','keys':'ctrl+c'}")
        self.assertTrue(r["ok"])
        self.assertEqual(r["action"], "key")
        self.assertEqual(r["params"]["keys"], "ctrl+c")

    def test_braces_inside_text_value_dont_break(self):
        # 打字内容里含花括号，不能破坏 JSON 配平提取。
        r = p.parse_action('{"action":"type","text":"价格区间 {100, 200} 元"}')
        self.assertTrue(r["ok"])
        self.assertEqual(r["params"]["text"], "价格区间 {100, 200} 元")

    def test_code_fence_in_typed_text_survives_live_path(self):
        # 打字/发消息内容里含 ``` 三反引号代码块，绝不能被"去围栏"静默削掉——否则替用户在
        # 企业微信/微信里发一段代码给同事，围栏与语言标记会被悄悄抹没，消息被改坏。
        # 用 json.dumps 复刻 live operate_computer 真喂进来的形状（tool_operate_computer 就这么建 model_text）。
        import json
        msg = "把这段发给他：\n```python\nprint('hi')\n```\n谢谢"
        for act in ("type", "send_message"):
            raw = json.dumps({"action": act, "text": msg}, ensure_ascii=False)
            r = p.parse_action(raw)
            self.assertTrue(r["ok"], act)
            self.assertEqual(r["params"]["text"], msg, act)  # 一字不差、围栏与 python 标记都在

    def test_stray_triple_backtick_in_message_survives(self):
        # 哪怕正文里只夹一处裸 ```，也不许被吞。
        import json
        raw = json.dumps({"action": "send_message", "text": "分隔符就是 ``` 这个"}, ensure_ascii=False)
        r = p.parse_action(raw)
        self.assertEqual(r["params"]["text"], "分隔符就是 ``` 这个")

    def test_message_field_recognized_as_content(self):
        # 执行层 cinput.plan_action 发消息认 text / message / content 三种字段；解析层必须认全、绝不丢。
        # 对 send_message 这个"发消息"动作，message 恰是最自然的字段名——放进 message 也要归一到 text、照常能发出去，
        # 绝不出现"明明给了正文却报'没有要发的内容'"。message 与 content 同理都当正文。
        for field in ("message", "content"):
            r = p.parse_action('{"action":"send_message","%s":"你好呀，在吗"}' % field)
            self.assertTrue(r["ok"], field)
            self.assertEqual(r["action"], "send_message", field)
            self.assertEqual(r["params"].get("text"), "你好呀，在吗", field)

    def test_text_field_wins_over_message_zero_regression(self):
        # 同时给 text 与 message 时以 text 为准（优先级 text > message > content，与执行层取正文一致）；
        # 只给 text 的老写法逐字不变——零回归。
        r = p.parse_action('{"action":"send_message","text":"甲","message":"乙"}')
        self.assertEqual(r["params"].get("text"), "甲")
        r2 = p.parse_action('{"action":"send_message","text":"就这一句"}')
        self.assertEqual(r2["params"].get("text"), "就这一句")

    def test_all_action_shapes(self):
        cases = {
            '{"action":"scroll","direction":"down","amount":5}': ("scroll", {"direction": "down", "amount": 5}),
            '{"action":"drag","from":[0.1,0.1],"to":[0.9,0.9]}': ("drag", None),
            '{"action":"double_click","target":"I3"}': ("double_click", {"target": "I3"}),
            '{"action":"wait","seconds":2}': ("wait", {"seconds": 2.0}),
            '{"action":"done"}': ("done", {}),
        }
        for txt, (act, partial) in cases.items():
            r = p.parse_action(txt, 1000, 1000)
            self.assertTrue(r["ok"], txt)
            self.assertEqual(r["action"], act, txt)
            if partial is not None:
                for k, v in partial.items():
                    self.assertEqual(r["params"].get(k), v, txt + " key " + k)

    def test_drag_points_normalized(self):
        r = p.parse_action('{"action":"drag","from":[0.1,0.1],"to":[0.9,0.9]}', 1000, 1000)
        self.assertEqual(r["params"]["from"], [100, 100])
        self.assertEqual(r["params"]["to"], [900, 900])

    def test_first_valid_action_object_wins(self):
        # 多个花括号块时，取第一个含 action 的。
        r = p.parse_action('{"note":"无关"} 然后 {"action":"click","target":"B2"}')
        self.assertTrue(r["ok"])
        self.assertEqual(r["params"]["target"], "B2")


# ============== ③ 标签式兜底（开发§五·④ 兼容多写法） ==============
class TestTaggedFallback(unittest.TestCase):
    def test_tagged_click_element(self):
        r = p.parse_action("想法：我要点这个登录按钮\n动作：click(B1)")
        self.assertTrue(r["ok"])
        self.assertEqual(r["action"], "click")
        self.assertEqual(r["thought"], "我要点这个登录按钮")
        self.assertEqual(r["params"]["target"], "B1")

    def test_tagged_coords(self):
        r = p.parse_action("动作: click(0.25, 0.75)", 800, 600)
        self.assertEqual(r["params"]["point"], [200, 450])

    def test_tagged_key(self):
        r = p.parse_action("动作：key(ctrl+s)")
        self.assertEqual(r["action"], "key")
        self.assertEqual(r["params"]["keys"], "ctrl+s")

    def test_tagged_english(self):
        r = p.parse_action("Thought: I will type the name\nAction: type(\"Alice\")")
        self.assertEqual(r["action"], "type")
        self.assertEqual(r["params"]["text"], "Alice")


# ============== ④ 稳健性：脏 / 空 / 乱输入绝不抛、绝不编造 ==============
class TestRobustness(unittest.TestCase):
    def test_empty_and_nonstr(self):
        for bad in ["", "   ", None, 123, {"a": 1}, ["x"]]:
            r = p.parse_action(bad)
            self.assertFalse(r["ok"], repr(bad))
            self.assertEqual(r["action"], "")

    def test_pure_prose_no_action(self):
        r = p.parse_action("我觉得今天的界面看起来不错，但我不确定下一步该做什么。")
        self.assertFalse(r["ok"])
        self.assertIn("没能", r["error"])

    def test_json_without_action_key(self):
        r = p.parse_action('{"thought":"在想","note":"还没决定"}')
        self.assertFalse(r["ok"])

    def test_malformed_json_does_not_crash(self):
        for bad in ['{"action":"click", "target": }', '{action: click', '{"action":', '}{]['] :
            r = p.parse_action(bad)
            self.assertIn("ok", r)  # 不抛异常即可
            self.assertIsInstance(r["ok"], bool)

    def test_no_screen_size_keeps_raw_coords(self):
        # 不传屏幕尺寸时，坐标保留原始数值（不瞎归一化），调用方自行决定。
        r = p.parse_action('{"action":"click","point":[0.5,0.5]}')
        self.assertEqual(r["params"]["point"], [0.5, 0.5])


# ============== ⑤ decide()：解析 → 安全闸 闭环（开发§一 Layer1） ==============
class TestDecideComposesWithSafety(unittest.TestCase):
    def setUp(self):
        from owlagent_engine import csafety
        csafety.reset_stop()

    def tearDown(self):
        from owlagent_engine import csafety
        csafety.reset_stop()

    def test_safe_action_auto(self):
        r = p.decide('{"action":"screenshot"}')
        self.assertTrue(r["ok"])
        self.assertEqual(r["verdict"]["kind"], "auto")

    def test_mutating_needs_confirm(self):
        r = p.decide('{"action":"click","target":"B1"}', 1920, 1080, window_title="Notepad")
        self.assertEqual(r["verdict"]["kind"], "needs_confirm")

    def test_secret_text_blocked(self):
        r = p.decide('{"action":"type","text":"sk-abcdEFGH1234567890ijkl"}')
        self.assertFalse(r["verdict"]["ok"])
        self.assertEqual(r["verdict"]["kind"], "sensitive_text")

    def test_secret_in_message_field_blocked(self):
        # 关键闭环：正文放进 message 字段（发消息最自然的字段名）也要过内容安全闸——归一到 text 后被
        # precheck_action 认出密钥、当场拦下。若解析层漏认 message，这段夹密钥的正文会绕过安全闸、还可能被发给对方。
        r = p.decide('{"action":"send_message","message":"sk-abcdEFGH1234567890ijkl"}')
        self.assertFalse(r["verdict"]["ok"])
        self.assertEqual(r["verdict"]["kind"], "sensitive_text")

    def test_normal_message_field_needs_confirm(self):
        # 正常一句话放进 message 字段：认成正文、当作会改电脑状态的发消息动作、照常需用户确认（不误拦）。
        r = p.decide('{"action":"send_message","message":"你好呀，在吗"}', window_title="企业微信")
        self.assertTrue(r["ok"])
        self.assertTrue(r["verdict"]["ok"])
        self.assertEqual(r["verdict"]["kind"], "needs_confirm")

    def test_blocked_app(self):
        r = p.decide('{"action":"click","target":"B1"}', window_title="招商银行手机银行")
        self.assertEqual(r["verdict"]["kind"], "blocked_app")

    def test_blocked_hotkey(self):
        r = p.decide('{"action":"hotkey","keys":"win+l"}')
        self.assertEqual(r["verdict"]["kind"], "blocked_hotkey")

    def test_emergency_stop_highest(self):
        from owlagent_engine import csafety
        csafety.request_stop("急停")
        r = p.decide('{"action":"screenshot"}')
        self.assertEqual(r["verdict"]["kind"], "stopped")

    def test_parse_error_does_not_enter_gate(self):
        r = p.decide("随便聊聊，没有动作")
        self.assertFalse(r["ok"])
        self.assertEqual(r["verdict"]["kind"], "parse_error")


if __name__ == "__main__":
    unittest.main()
