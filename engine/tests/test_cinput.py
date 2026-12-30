# -*- coding: utf-8 -*-
"""门禁：篇19「操作电脑·动作翻译层」cinput —— 把已解析的动作翻成精确底层步骤＋键名映射成虚拟键码。
**只翻译、不发出**：纯逻辑、离线、不碰外设。重点钉：① 键码映射对、且与安全闸 csafety 用同一套键名别名；
② 组合键"修饰键先按、反序放开"的顺序；③ 各类动作分发正确、缺参不崩不编造；④ 计划能翻成人话给确认卡用。
"""
import unittest

from owlagent_engine import cinput as ci
from owlagent_engine import csafety
from tests.fixtures.desktop_fakes import pin_platform

setUpModule, tearDownModule = pin_platform("win")   # 这里钉的是 Windows 的步骤、键码和说法；macOS / Linux 另有 test_desktop_*.py


# ============== ① 键名 → 虚拟键码 ==============
class TestKeyToVk(unittest.TestCase):
    def test_named_keys(self):
        self.assertEqual(ci.key_to_vk("ctrl"), 0x11)
        self.assertEqual(ci.key_to_vk("enter"), 0x0D)
        self.assertEqual(ci.key_to_vk("esc"), 0x1B)
        self.assertEqual(ci.key_to_vk("f5"), 0x74)
        self.assertEqual(ci.key_to_vk("up"), 0x26)
        self.assertEqual(ci.key_to_vk("win"), 0x5B)

    def test_letters_and_digits(self):
        self.assertEqual(ci.key_to_vk("a"), 0x41)
        self.assertEqual(ci.key_to_vk("S"), 0x53)      # 不分大小写
        self.assertEqual(ci.key_to_vk("5"), 0x35)

    def test_alias_consistent_with_csafety(self):
        # 安全闸把 control→ctrl、windows→win、return→enter、delete→del；执行层必须认同一套、给对应键码。
        self.assertEqual(ci.key_to_vk("control"), 0x11)
        self.assertEqual(ci.key_to_vk("windows"), 0x5B)
        self.assertEqual(ci.key_to_vk("return"), 0x0D)
        self.assertEqual(ci.key_to_vk("delete"), 0x2E)

    def test_extra_aliases(self):
        self.assertEqual(ci.key_to_vk("pgup"), 0x21)
        self.assertEqual(ci.key_to_vk("arrowdown"), 0x28)
        self.assertEqual(ci.key_to_vk("backspace"), 0x08)

    def test_unknown_returns_none_never_guesses(self):
        for bad in ["florp", "", None, "明天", "f99"]:
            self.assertIsNone(ci.key_to_vk(bad), repr(bad))


# ============== ② 组合键顺序 ==============
class TestPlanHotkey(unittest.TestCase):
    def test_ctrl_s_order(self):
        steps, unknown = ci.plan_hotkey("ctrl+s")
        self.assertEqual(steps, [("key_down", "ctrl"), ("key_down", "s"),
                                 ("key_up", "s"), ("key_up", "ctrl")])
        self.assertEqual(unknown, [])

    def test_three_key_reverse_release(self):
        steps, _ = ci.plan_hotkey("ctrl+shift+esc")
        self.assertEqual(steps, [("key_down", "ctrl"), ("key_down", "shift"), ("key_down", "esc"),
                                 ("key_up", "esc"), ("key_up", "shift"), ("key_up", "ctrl")])

    def test_single_key(self):
        steps, _ = ci.plan_hotkey("enter")
        self.assertEqual(steps, [("key_down", "enter"), ("key_up", "enter")])

    def test_list_input(self):
        steps, unknown = ci.plan_hotkey(["ctrl", "c"])
        self.assertEqual(steps[0], ("key_down", "ctrl"))
        self.assertEqual(unknown, [])

    def test_unknown_key_collected_not_silent(self):
        steps, unknown = ci.plan_hotkey("ctrl+florp")
        self.assertIn("florp", unknown)

    def test_planning_is_not_gating(self):
        # 翻译层不做安全判断：Win+L 安全闸会拦，但翻译层照样能翻（同一套键名都认得）。
        # 钉死"安全闸拦 / 翻译层认"两件分开，且词汇一致——绝不出现"闸按一套名、手按另一套名"。
        blocked, _ = csafety.is_blocked_hotkey("win+l")
        self.assertTrue(blocked)
        steps, unknown = ci.plan_hotkey("win+l")
        self.assertEqual(unknown, [])                  # 同一套别名，都认得
        self.assertTrue(len(steps) == 4)


# ============== ③ 各动作分发 ==============
class TestPlanAction(unittest.TestCase):
    def test_click_with_point(self):
        r = ci.plan_action("click", {"point": [100, 200]})
        self.assertTrue(r["ok"])
        self.assertEqual(r["steps"], [("move", (100, 200)), ("mouse_down", "left"), ("mouse_up", "left")])

    def test_click_without_point_clicks_in_place(self):
        r = ci.plan_action("click", {})
        self.assertEqual(r["steps"], [("mouse_down", "left"), ("mouse_up", "left")])

    def test_double_click(self):
        r = ci.plan_action("double_click", {"point": [10, 10]})
        downs = [s for s in r["steps"] if s[0] == "mouse_down"]
        self.assertEqual(len(downs), 2)

    def test_right_click(self):
        r = ci.plan_action("right_click", {"point": [5, 5]})
        self.assertIn(("mouse_down", "right"), r["steps"])

    def test_type(self):
        r = ci.plan_action("type", {"text": "你好，世界"})
        self.assertEqual(r["steps"], [("type_text", "你好，世界")])

    def test_key_ok(self):
        r = ci.plan_action("key", {"keys": "ctrl+c"})
        self.assertTrue(r["ok"])
        self.assertEqual(r["steps"][0], ("key_down", "ctrl"))

    def test_key_all_unknown_fails(self):
        r = ci.plan_action("hotkey", {"keys": "florp+blarg"})
        self.assertFalse(r["ok"])
        self.assertIn("认不出", r["error"])

    def test_scroll_down(self):
        r = ci.plan_action("scroll", {"direction": "down", "amount": 5})
        self.assertEqual(r["steps"], [("scroll_v", -600)])   # 5 格 × 120，向下为负

    def test_scroll_up_and_horizontal(self):
        self.assertEqual(ci.plan_action("scroll", {"direction": "up", "amount": 1})["steps"], [("scroll_v", 120)])
        self.assertEqual(ci.plan_action("scroll", {"direction": "right", "amount": 2})["steps"], [("scroll_h", 240)])

    def test_drag(self):
        r = ci.plan_action("drag", {"from": [0, 0], "to": [100, 100]})
        self.assertEqual(r["steps"], [("move", (0, 0)), ("mouse_down", "left"),
                                      ("move", (100, 100)), ("mouse_up", "left")])

    def test_drag_missing_endpoint_fails(self):
        self.assertFalse(ci.plan_action("drag", {"from": [0, 0]})["ok"])

    def test_move_requires_point(self):
        self.assertTrue(ci.plan_action("move", {"point": [3, 4]})["ok"])
        self.assertFalse(ci.plan_action("hover", {})["ok"])

    def test_wait(self):
        r = ci.plan_action("wait", {"seconds": 2})
        self.assertEqual(r["steps"], [("wait", 2.0)])

    def test_switch_window(self):
        r = ci.plan_action("switch_window", {"target": "设置"})
        self.assertEqual(r["steps"], [("focus_window", "设置")])

    def test_maximize_window_and_aliases(self):
        # 状态感知最大化（用户 2026-06-23 真机指正后新立的顶层动作）：各写法都翻成同一个 maximize_window 步，
        # 该步以 2 元组承载（("maximize_window", None)）——describe_plan 解包要两值，绝不能退化成裸单元组。
        for act in ("maximize_window", "maximize", "maximise_window", "maximise", "max_window", "maximize_current"):
            r = ci.plan_action(act, {})
            self.assertTrue(r["ok"], act)
            self.assertEqual(r["kind"], "maximize_window", act)
            self.assertEqual(r["steps"], [("maximize_window", None)], act)
            # 钉死：绝不退化成裸 Win+↑（那个在已最大化窗口上会反切回还原）。
            self.assertNotIn(("key_down", "up"), r["steps"], act)
            self.assertNotIn(("key_down", "win"), r["steps"], act)

    # 发送前的姊妹保险：只核实"仍在目标窗口"、绝不切窗。这组别名在 csafety（分级）与 cinput（翻译）**两处各写了一份**，
    # 最怕日后只改一处就半残——一处认得是安全动作、另一处却翻不成步骤。下面这条门禁把"两处口径一致"钉死。
    _ENSURE_FG_ALIASES = ("ensure_foreground", "verify_window", "confirm_window", "assert_window", "still_on_window")

    def test_ensure_foreground_aliases_consistent_across_modules(self):
        for act in self._ENSURE_FG_ALIASES:
            # ① 翻译侧（cinput）：每个别名都翻成同一个 ensure_foreground 步。
            r = ci.plan_action(act, {"target": "飞书"})
            self.assertTrue(r["ok"], act)
            self.assertEqual(r["steps"], [("ensure_foreground", "飞书")], act)
            self.assertEqual(r["kind"], "ensure_foreground", act)
            # ② 分级侧（csafety）：每个别名都归"安全类"（只读复核·auto·无需逐次确认），绝不被当改动类要确认。
            self.assertEqual(csafety.classify_action(act), "safe", act)
            self.assertFalse(csafety.is_mutating_action(act), act)

    def test_safe_actions_give_empty_steps(self):
        for act in ("screenshot", "list_windows", "done", "ask_user"):
            r = ci.plan_action(act, {})
            self.assertTrue(r["ok"], act)
            self.assertEqual(r["steps"], [], act)

    def test_unknown_action_fails_not_fabricates(self):
        r = ci.plan_action("teleport", {})
        self.assertFalse(r["ok"])
        self.assertEqual(r["steps"], [])

    def test_robust_against_garbage(self):
        for bad_action, bad_params in [(None, None), ("", {}), ("click", None), ("type", {"text": None})]:
            r = ci.plan_action(bad_action, bad_params)
            self.assertIn("ok", r)
            self.assertIsInstance(r["ok"], bool)


# ============== ④ 计划 → 人话 ==============
class TestDescribePlan(unittest.TestCase):
    def test_click_described(self):
        s = ci.describe_plan(ci.plan_action("click", {"point": [12, 34]})["steps"])
        self.assertIn("移动到(12,34)", s)
        self.assertIn("按下左键", s)
        self.assertIn("松开左键", s)

    def test_hotkey_described(self):
        s = ci.describe_plan(ci.plan_action("key", {"keys": "ctrl+s"})["steps"])
        self.assertIn("按下[ctrl]", s)
        self.assertIn("按下[s]", s)

    def test_type_described(self):
        s = ci.describe_plan([("type_text", "报价单")])
        self.assertIn("输入", s)
        self.assertIn("报价单", s)

    def test_scroll_described(self):
        s = ci.describe_plan([("scroll_v", -600)])
        self.assertIn("纵向滚动5格", s)

    def test_ensure_foreground_described(self):
        s = ci.describe_plan([("ensure_foreground", "飞书")])
        self.assertIn("确认仍在窗口[飞书]", s)

    def test_maximize_window_described(self):
        # describe_plan 对 maximize_window 步要说人话、且点明"已最大化则不动"——别让审计卡里冒出生键码。
        s = ci.describe_plan([("maximize_window", None)])
        self.assertIn("最大化", s)
        self.assertIn("不动", s)

    def test_wait_window_described_to_human(self):
        # describe_plan 对 wait_window 步要说人话："等某窗口出现、最多几秒、出现即继续"——审计卡里绝不冒英文步骤名。
        s = ci.describe_plan([("wait_window", {"name": "企业微信", "timeout": ci._LAUNCH_TIMEOUT})])
        self.assertIn("企业微信", s)
        self.assertIn("窗口出现", s)
        self.assertIn("出现即继续", s)
        self.assertNotIn("wait_window", s, "英文步骤名绝不漏进给人看的描述里")

    def test_empty(self):
        self.assertEqual(ci.describe_plan([]), "（无操作）")


# ============== ⑤ 统一动作：打开软件 / 进某人聊天框（用户 2026-06-22 口径） ==============
# 把用户口述的键盘流程固化成确定性步骤序列：开软件＝Win→打名→回车→最大化；进聊天＝（可选点搜索框清空）→打名→回车。
# 钉死：① 步骤序列与顺序对（修饰键先按反序放、回车在打字之后、最大化在启动之后）；② 缺名不编造、ok=False；
# ③ 一组别名都认得、都翻成同一种；④ 与安全闸 csafety 口径一致（都归改动类）。
class TestPlanOpenApp(unittest.TestCase):
    def test_open_app_full_sequence(self):
        steps = ci.plan_open_app("企业微信")
        # 回车后走 **wait_window 有限轮询**（窗口一出现就继续、到点没出现就如实报错），替掉旧版写死等 1.5 秒——
        # 用户 2026-06-24 优化（开发文档 4.5：窗口没出现→有限轮询→超时明确报错、不盲目动别的窗口）。
        # 窗口出现后**先 focus_window 切到前台并核实、再最大化**——用户 2026-06-24 真机修"开完没最大化、搜索框
        # 也没进好友名"：wait_window 只确认窗口"在不在"、不保证它是前台；不先切前台就最大化/搜索会落到错窗口。
        # 末尾最大化走「状态感知」的 maximize_window 步（执行层据 IsZoomed 判断、已最大化就不动），不再发裸 Win+↑。
        self.assertEqual(steps, [
            ("key_down", "win"), ("key_up", "win"),
            ("wait", ci._START_MENU_SETTLE),
            ("type_text", "企业微信"),
            ("wait", ci._SEARCH_SETTLE),
            ("key_down", "enter"), ("key_up", "enter"),
            ("wait_window", {"name": "企业微信", "timeout": ci._LAUNCH_TIMEOUT}),
            ("focus_window", "企业微信"),
            ("maximize_window", None),
            ("wait", ci._MAXIMIZE_SETTLE),
        ])

    def test_open_app_focuses_window_before_maximize(self):
        # 钉死用户 2026-06-24 真机修法：开软件序列里，**切到前台并核实(focus_window) 必须排在最大化之前、且在等窗口出现之后**。
        # 否则最大化作用在还占着前台的旧窗口上、目标软件没被最大化，且它没拿到键盘焦点 → 紧接的搜索 Ctrl+F／键入全落别处。
        steps = ci.plan_open_app("企业微信")
        self.assertIn(("focus_window", "企业微信"), steps, "开软件必须先把它切到前台并核实")
        i_wait = steps.index(("wait_window", {"name": "企业微信", "timeout": ci._LAUNCH_TIMEOUT}))
        i_focus = steps.index(("focus_window", "企业微信"))
        i_max = steps.index(("maximize_window", None))
        self.assertTrue(i_wait < i_focus < i_max, "顺序固定：等窗口出现 → 切到前台并核实 → 再最大化")

    def test_open_app_polls_for_window_not_blind_wait(self):
        # 钉死「不再写死盲等启动」这条优化：开软件序列里**绝不再出现写死的 1.5 秒启动盲等**，
        # 必须是带软件名+超时上限的 wait_window 有限轮询步（哪天有人改回写死等一个数立刻红灯）。
        steps = ci.plan_open_app("企业微信")
        self.assertNotIn(("wait", 1.5), steps, "绝不再写死等 1.5 秒赌窗口已浮现")
        self.assertIn(("wait_window", {"name": "企业微信", "timeout": ci._LAUNCH_TIMEOUT}), steps,
                      "回车后必须有限轮询等窗口出现")
        self.assertFalse(hasattr(ci, "_LAUNCH_SETTLE"), "写死的启动盲等常量已删除、不留回头路")

    def test_open_app_no_longer_emits_raw_win_up(self):
        # 钉死：开软件序列里**绝不再出现**裸 Win+↑ 那一组按键（防日后有人手滑改回去又把已最大化窗口弄还原）。
        steps = ci.plan_open_app("企业微信")
        self.assertNotIn(("key_down", "up"), steps)
        self.assertNotIn(("key_up", "up"), steps)
        self.assertIn(("maximize_window", None), steps)

    def test_open_app_via_plan_action_text(self):
        r = ci.plan_action("open_app", {"text": "微信"})
        self.assertTrue(r["ok"])
        self.assertEqual(r["kind"], "open_app")
        self.assertEqual(r["steps"], ci.plan_open_app("微信"))

    def test_open_app_name_from_target_fallback(self):
        # 名字落在 target（window）字段也认（模型把软件名写进 window 时不至于失败）。
        r = ci.plan_action("open_app", {"target": "飞书"})
        self.assertTrue(r["ok"])
        self.assertEqual(r["steps"], ci.plan_open_app("飞书"))

    def test_open_app_aliases(self):
        for act in ("open_app", "launch_app", "open_software", "start_app", "open_program", "run_app"):
            r = ci.plan_action(act, {"text": "钉钉"})
            self.assertTrue(r["ok"], act)
            self.assertEqual(r["kind"], "open_app", act)

    def test_open_app_missing_name_fails_not_fabricates(self):
        r = ci.plan_action("open_app", {})
        self.assertFalse(r["ok"])
        self.assertEqual(r["steps"], [])
        self.assertIn("软件名", r["error"])


class TestPlanOpenChat(unittest.TestCase):
    def test_open_chat_no_point_sequence(self):
        steps = ci.plan_open_chat("王升鑫")
        # 用户 2026-06-23 真机指正后：键入好友名**之前**先用 Ctrl+F 把焦点确定性打进搜索框（否则字全落空、
        # 好友名根本没进搜索框、搜不到人），再清残留、键入、回车进对话——不再「默认搜索框已聚焦、直接键入」。
        # 用户 2026-06-24 真机三连指正后：**到回车进对话为止、刻意不在末尾按 Tab**——进对话后光标通常已自动在
        # 输入框里，固定按 Tab 反而会把它挤出去；光标在不在框因机因时而异、且文字光标闪动截图未必拍得到，
        # 所以 Tab 改由上层模型按"发完有没有冒气泡"判断后当补救动作，不进确定性宏。
        self.assertEqual(steps, [
            ("key_down", "ctrl"), ("key_down", "f"), ("key_up", "f"), ("key_up", "ctrl"),   # Ctrl+F 聚焦搜索框
            ("wait", ci._CLICK_SETTLE),
            ("key_down", "ctrl"), ("key_down", "a"), ("key_up", "a"), ("key_up", "ctrl"),   # 选中残留
            ("key_down", "del"), ("key_up", "del"),                                          # 清空残留
            ("type_text", "王升鑫"),
            ("wait", ci._SEARCH_SETTLE),
            ("key_down", "enter"), ("key_up", "enter"),
            ("wait", ci._ENTER_SETTLE),
        ])

    def test_open_chat_with_point_clicks_and_clears_first(self):
        steps = ci.plan_open_chat("王升鑫", [100, 50])
        # 给了坐标先点一下作兜底，但 Ctrl+F 仍是最后那记权威聚焦（点歪了也能把焦点拉回搜索框）。
        # 同样到回车进对话为止、不在末尾按 Tab（理由见 test_open_chat_no_point_sequence 注释）。
        self.assertEqual(steps, [
            ("move", (100, 50)), ("mouse_down", "left"), ("mouse_up", "left"),
            ("wait", ci._CLICK_SETTLE),
            ("key_down", "ctrl"), ("key_down", "f"), ("key_up", "f"), ("key_up", "ctrl"),   # Ctrl+F 聚焦搜索框
            ("wait", ci._CLICK_SETTLE),
            ("key_down", "ctrl"), ("key_down", "a"), ("key_up", "a"), ("key_up", "ctrl"),  # 选中
            ("key_down", "del"), ("key_up", "del"),                                          # 清空残留
            ("type_text", "王升鑫"),
            ("wait", ci._SEARCH_SETTLE),
            ("key_down", "enter"), ("key_up", "enter"),
            ("wait", ci._ENTER_SETTLE),
        ])

    def test_open_chat_always_focuses_search_box_before_typing(self):
        # 钉死用户 2026-06-23 真机修法：无论给不给坐标，键入好友名**之前**必有一记 Ctrl+F 把焦点打进搜索框，
        # 否则字会全部落空（这正是"没有在搜索框中输入好友名称"那个真机故障的根因）。
        for steps in (ci.plan_open_chat("王升鑫"), ci.plan_open_chat("王升鑫", [100, 50])):
            self.assertIn(("key_down", "f"), steps, "必发 Ctrl+F 聚焦搜索框")
            i_focus = steps.index(("key_down", "f"))
            i_type = steps.index(("type_text", "王升鑫"))
            self.assertLess(i_focus, i_type, "Ctrl+F 必须在键入好友名之前")

    def test_open_chat_does_not_auto_tab_after_entering(self):
        # 钉死用户 2026-06-24 真机三连指正：open_chat **绝不**在末尾固定按 Tab——进对话后光标通常已在输入框里，
        # 固定按 Tab 反而会把它挤出去；况且光标在不在框因机因时而异、文字光标闪动截图未必拍得到，没法在宏里预知。
        # 计划必须停在"回车进对话 + 收尾 settle"，整条里不得出现任何 Tab（Tab 由上层模型视发送结果当补救动作）。
        for steps in (ci.plan_open_chat("王升鑫"), ci.plan_open_chat("王升鑫", [100, 50])):
            self.assertNotIn(("key_down", "tab"), steps, "open_chat 不得含固定 Tab")
            self.assertNotIn(("key_up", "tab"), steps, "open_chat 不得含固定 Tab")
            # 最后一记按键必须是回车（进对话），其后只跟一个 ENTER settle——确认计划就停在进对话那一刻。
            self.assertEqual(steps[-3:], [("key_down", "enter"), ("key_up", "enter"), ("wait", ci._ENTER_SETTLE)])

    def test_open_chat_via_plan_action_passes_point(self):
        r = ci.plan_action("open_chat", {"text": "王升鑫", "point": [100, 50]})
        self.assertTrue(r["ok"])
        self.assertEqual(r["kind"], "open_chat")
        self.assertEqual(r["steps"], ci.plan_open_chat("王升鑫", [100, 50]))

    def test_open_chat_aliases(self):
        for act in ("open_chat", "open_conversation", "find_chat", "open_contact", "goto_chat"):
            r = ci.plan_action(act, {"text": "张三"})
            self.assertTrue(r["ok"], act)
            self.assertEqual(r["kind"], "open_chat", act)

    def test_open_chat_missing_name_fails_not_fabricates(self):
        r = ci.plan_action("open_chat", {})
        self.assertFalse(r["ok"])
        self.assertEqual(r["steps"], [])
        self.assertIn("好友名", r["error"])

    def test_open_chat_described_to_human(self):
        s = ci.describe_plan(ci.plan_action("open_chat", {"text": "王升鑫"})["steps"])
        self.assertIn("输入", s)
        self.assertIn("王升鑫", s)
        self.assertIn("按下[enter]", s)


class TestPlanSendMessage(unittest.TestCase):
    """发消息「统一动作」——用户 2026-06-23 真机指正"找到对话窗口却没发信息"（光按空回车、一个字没打）。
    本门禁钉死：① 打字必在回车**之前**（焊死、杜绝空回车）；② 空 / 纯空白正文当场挡掉、连一记回车都不发；
    ③ 给了输入框坐标先点一下聚焦作兜底；④ 各别名都认；⑤ 正文落在 message / content 别的字段也能取到。"""

    def test_send_message_no_point_types_then_enter(self):
        steps = ci.plan_send_message("你好呀")
        self.assertEqual(steps, [
            ("type_text", "你好呀"),
            ("key_down", "enter"), ("key_up", "enter"),
            ("wait", ci._ENTER_SETTLE),
        ])

    def test_send_message_with_point_clicks_input_first(self):
        steps = ci.plan_send_message("你好呀", [400, 1500])
        self.assertEqual(steps, [
            ("move", (400, 1500)), ("mouse_down", "left"), ("mouse_up", "left"),
            ("wait", ci._CLICK_SETTLE),
            ("type_text", "你好呀"),
            ("key_down", "enter"), ("key_up", "enter"),
            ("wait", ci._ENTER_SETTLE),
        ])

    def test_send_message_always_types_before_enter(self):
        # 核心铁律：无论给不给坐标，打字步骤必在回车之前——这正是堵死"光按空回车发空"那个真机坑的结构保证。
        for steps in (ci.plan_send_message("在吗"), ci.plan_send_message("在吗", [400, 1500])):
            self.assertIn(("type_text", "在吗"), steps)
            i_type = steps.index(("type_text", "在吗"))
            i_enter = steps.index(("key_down", "enter"))
            self.assertLess(i_type, i_enter, "打字必须在回车之前，绝不先按回车")

    def test_send_message_via_plan_action(self):
        r = ci.plan_action("send_message", {"text": "你好呀"})
        self.assertTrue(r["ok"])
        self.assertEqual(r["kind"], "send_message")
        self.assertEqual(r["steps"], ci.plan_send_message("你好呀"))

    def test_send_message_passes_point(self):
        r = ci.plan_action("send_message", {"text": "你好呀", "point": [400, 1500]})
        self.assertTrue(r["ok"])
        self.assertEqual(r["steps"], ci.plan_send_message("你好呀", [400, 1500]))

    def test_send_message_aliases(self):
        for act in ("send_message", "send_msg", "send_chat", "send_reply", "reply_message", "send_text", "send"):
            r = ci.plan_action(act, {"text": "在吗"})
            self.assertTrue(r["ok"], act)
            self.assertEqual(r["kind"], "send_message", act)

    def test_send_message_reads_alternate_text_fields(self):
        for key in ("text", "message", "content"):
            r = ci.plan_action("send_message", {key: "顺道一问"})
            self.assertTrue(r["ok"], key)
            self.assertIn(("type_text", "顺道一问"), r["steps"], key)

    def test_send_message_empty_refused_never_fires(self):
        # 空正文、纯空白、缺字段——一律 ok=False、steps=[]，连回车都不发（cplan 据此 executable=False、什么都不按）。
        for params in ({"text": ""}, {"text": "   "}, {"text": "\n\t "}, {}):
            r = ci.plan_action("send_message", params)
            self.assertFalse(r["ok"], params)
            self.assertEqual(r["steps"], [], params)
            self.assertEqual(r["kind"], "send_message", params)
            self.assertTrue(r["error"], params)

    def test_send_message_single_line_no_soft_newline(self):
        # 零回归：单行正文＝直接键入＋一记真回车，绝不掺 Shift+Enter。
        steps = ci.plan_send_message("就一行")
        self.assertEqual(steps, [
            ("type_text", "就一行"),
            ("key_down", "enter"), ("key_up", "enter"),
            ("wait", ci._ENTER_SETTLE),
        ])
        self.assertNotIn(("soft_newline", None), steps, "单行绝不出现软换行")

    def test_send_message_multiline_uses_shift_enter_between_lines(self):
        # 多行：行间走 Shift+Enter 软换行（不发送），最后才一记真回车发整条——绝不让换行把消息劈成几条乱发。
        # T162 起软换行折成**一条复合原语**（1 步），真发到系统的键序仍是 Shift↓ 回车↓↑ Shift↑
        # ——展开钉子在 test_cexec.TestSoftNewlinePrimitive，端到端键序钉子在 test_operate_computer。
        steps = ci.plan_send_message("第一行\n第二行")
        self.assertEqual(steps, [
            ("type_text", "第一行"),
            ("soft_newline", None),
            ("type_text", "第二行"),
            ("key_down", "enter"), ("key_up", "enter"),
            ("wait", ci._ENTER_SETTLE),
        ])

    def test_send_message_multiline_only_one_real_send(self):
        # 铁律：不管几行，真正"发送"的裸回车只有结尾一记；行间的换行都走软换行复合原语＝不发送。
        steps = ci.plan_send_message("一\n二\n三\n四")
        real_sends = [s for s in steps if s == ("key_down", "enter")]
        self.assertEqual(len(real_sends), 1, "无论多少行，真正发送的回车只有结尾一记")
        self.assertEqual(steps.count(("soft_newline", None)), 3, "三个换行 → 三记软换行")

    def test_send_message_normalizes_crlf_and_cr(self):
        # \r\n（Windows）与 \r（旧 Mac）都先归一成换行、按软换行处理，绝不漏出裸回车。
        c = ci.plan_send_message("甲\n乙")
        self.assertEqual(ci.plan_send_message("甲\r\n乙"), c)
        self.assertEqual(ci.plan_send_message("甲\r乙"), c)

    def test_send_message_trims_trailing_blank_lines(self):
        # 模型极常在收尾甩一两个换行（"…好的\n\n"）：照直打进去会让发出的消息气泡下面拖着空行、显得"发得乱七八糟"。
        # 掐掉末尾纯空白行后，"在吗\n\n" 应与干净的 "在吗" 完全一致——绝不多出结尾的软换行。
        clean = ci.plan_send_message("在吗")
        self.assertEqual(ci.plan_send_message("在吗\n\n"), clean)
        self.assertEqual(ci.plan_send_message("在吗\n"), clean)
        self.assertEqual(ci.plan_send_message("在吗\n  \n"), clean, "末尾纯空白（含空格）行也要掐掉")
        self.assertNotIn(("soft_newline", None), ci.plan_send_message("在吗\n\n"), "掐掉末尾空行后绝不残留软换行")

    def test_send_message_trims_leading_blank_lines(self):
        # 正文开头的空行同样掐掉（"\n\n好的" → "好的"），免得气泡顶上顶着一截空白。
        clean = ci.plan_send_message("好的")
        self.assertEqual(ci.plan_send_message("\n\n好的"), clean)
        self.assertEqual(ci.plan_send_message("  \n好的"), clean)

    def test_send_message_keeps_internal_blank_lines(self):
        # 只掐首尾、绝不动正文内部的空行：分点/分段的留白是模型有意为之，要原样按软换行保留。
        steps = ci.plan_send_message("第一段\n\n第二段")
        self.assertEqual(steps, [
            ("type_text", "第一段"),
            ("soft_newline", None),                                                                  # 段间空行①
            ("soft_newline", None),                                                                  # 段间空行②
            ("type_text", "第二段"),
            ("key_down", "enter"), ("key_up", "enter"),
            ("wait", ci._ENTER_SETTLE),
        ])

    def test_send_message_all_blank_body_does_not_become_bare_enter(self):
        # 红线回归：掐首尾空行绝不能把"全是空白的正文"塌成"只按一记裸回车"——那正是当初焊原子要堵死的"光按回车发空"。
        # 全空白正文本就被上层 plan_action 当场挡掉（走不到这里）；万一被直接调到，也保持原样、绝不新增裸回车发空的口子。
        steps = ci.plan_send_message("\n\n")
        self.assertNotEqual(steps, [("key_down", "enter"), ("key_up", "enter"), ("wait", ci._ENTER_SETTLE)],
                            "全空白正文绝不能塌成一记裸回车（等于凭空发空消息）")
        # plan_action 这一层照旧把全空白挡在门外、连回车都不发（与掐空行改动互不影响）。
        r = ci.plan_action("send_message", {"text": "\n\n"})
        self.assertFalse(r["ok"])
        self.assertEqual(r["steps"], [])

    # —— T162：长消息不该被步数上限腰斩（长度与步数是两码事） ——
    def test_send_message_step_count_is_linear_in_lines(self):
        # 步数与行数解耦：n 行 = n 条 type_text + (n-1) 条 soft_newline + 回车两步 + 一记 settle。
        # 改前一个换行占 4 步，60 行要 299 步——正是撞爆 200 步上限、把长消息腰斩的根子。
        for n, expect in ((1, 4), (2, 6), (60, 60 + 59 + 3), (120, 120 + 119 + 3)):
            body = "\n".join("第%d行内容" % i for i in range(1, n + 1))
            self.assertEqual(len(ci.plan_send_message(body)), expect, "行数 %d" % n)

    def test_send_message_soft_newline_is_one_step(self):
        steps = ci.plan_send_message("甲\n乙")
        self.assertEqual(steps.count(("soft_newline", None)), 1)
        self.assertNotIn(("key_down", "shift"), steps, "软换行已折成一条复合原语，不再散成四步")

    def test_send_message_long_body_fires_completely_through_crun(self):
        # 端到端（本卡的命门）：60 行 / 120 行正文经 crun.fire 必须**全部发完**、且真正发送的回车恰 1 记。
        from owlagent_engine import cexec, crun
        VK_ENTER, VK_SHIFT = 0x0D, 0x10
        for n in (60, 120):
            body = "\n".join("第%d行内容" % i for i in range(1, n + 1))
            steps = ci.plan_send_message(body)
            s = cexec.CollectorSink()
            r = crun.fire({"phase": "ready",
                           "plan": {"executable": True, "steps": steps,
                                    "action": "send_message", "params": {}}},
                          sink=s, max_steps=max(200, len(steps) + 50))   # 与 operate.py 同一把尺
            self.assertTrue(r["ok"], "%d 行正文必须发完（改前实测 fired=200、回车根本没发）" % n)
            self.assertEqual(r["fired"], len(steps))
            real = [i for i, c in enumerate(s.calls)
                    if c == ("key_down", VK_ENTER) and (i == 0 or s.calls[i - 1] != ("key_down", VK_SHIFT))]
            self.assertEqual(len(real), 1, "%d 行也只有结尾一记真回车发送" % n)
            self.assertEqual(len([c for c in s.calls if c[0] == "type_text"]), n, "每一行都要真打进去")

    def test_soft_newline_described_to_human(self):
        # 确认卡 / 审计留痕给用户看——绝不冒 "soft_newline(None)" 这种英文步骤名。
        s = ci.describe_plan([("soft_newline", None)])
        self.assertIn("软换行", s)
        self.assertNotIn("soft_newline", s)


class TestOpenActionsConsistentWithCsafety(unittest.TestCase):
    """这几个统一动作在 csafety（分级 / 内容闸）与 cinput（翻译）两处各写了一份键名 / 动作集，最怕日后只改一处。
    本门禁把"两处口径一致"钉死：csafety 认得是改动类、cinput 翻得成步骤，且共用同一套动作别名集。"""

    def test_open_app_safe_consistency(self):
        for act in csafety.OPEN_APP_ACTIONS:
            self.assertTrue(csafety.is_mutating_action(act), act)               # 分级侧：改动类
            r = ci.plan_action(act, {"text": "记事本"})                          # 翻译侧：翻得成步骤
            self.assertTrue(r["ok"], act)
            self.assertEqual(r["kind"], "open_app", act)

    def test_open_chat_safe_consistency(self):
        for act in csafety.OPEN_CHAT_ACTIONS:
            self.assertTrue(csafety.is_mutating_action(act), act)
            r = ci.plan_action(act, {"text": "王升鑫"})
            self.assertTrue(r["ok"], act)
            self.assertEqual(r["kind"], "open_chat", act)

    def test_send_message_safe_consistency(self):
        # 发消息每个别名：csafety 认得是改动类、cinput 都翻得成 send_message 步骤——绝不出现"只在一处加了别名"的漏。
        for act in csafety.SEND_MESSAGE_ACTIONS:
            self.assertTrue(csafety.is_mutating_action(act), act)
            r = ci.plan_action(act, {"text": "你好呀"})
            self.assertTrue(r["ok"], act)
            self.assertEqual(r["kind"], "send_message", act)


if __name__ == "__main__":
    unittest.main()
