# -*- coding: utf-8 -*-
"""篇19 操作电脑·**动手那半**（operate_computer）门禁——真点击/打字/按键工具接进对话工具层、挂在确认闸后。

钉死的安全契约：
  ① 门禁独立：operate_act 与只读 operate **分开授权**，授了眼睛≠授了手；默认关。
  ② 有人在场即授权、直接真按（用户 2026-06-22 定调：用户开启「操作电脑」本身就是授权，寻常点击/打字/回车不再逐次找他确认）——
     **但硬红线一条没松**（见③）、无人值守仍拒（见④）。确认闭环机件（指纹/confirmed_operate）保留作纵深兜底、本档不再逐步演练。
  ③ 硬红线拦死：急停优先、敏感应用（前台名 + **按落点**双判）、危险快捷键、打字含密钥——一律当场拒、collector 零调用。
  ④ 无人值守（set_attended(False)）会话：凡需当场确认的改动动作直接拒（没人会场、等不到确认）；无副作用动作（移动鼠标/等待）照常做。
  ⑤ 真发经可注入的 _operate_sink（门禁用 CollectorSink 脱机验"会发哪些底层步骤"、**绝不碰真外设**）。
  ⑥ 每步如实留审计痕：被拦 executed=False，真按 executed=True；打字机密落盘前抹星。

全程零外设、合成数据、跨平台脱机测透。"""
import os
import shutil
import tempfile
import unittest

from owlagent_engine import tools, cexec, csafety, caudit, cgov, cinput
from tests.fixtures.desktop_fakes import pin_platform

setUpModule, tearDownModule = pin_platform("win")   # 这里钉的是 Windows 的步骤、键码和说法；macOS / Linux 另有 test_desktop_*.py


def _win(index, z, title, bounds, process="app.exe", pid=1000, hwnd=None):
    return {"index": index, "z": z, "title": title, "process": process,
            "bounds": list(bounds), "pid": pid, "hwnd": hwnd if hwnd is not None else (5000 + index)}


class _Base(unittest.TestCase):
    """每个用例：CollectorSink 替真发后端、stub 屏幕/窗口为合成值、开动手授权、清确认与急停。tearDown 全复位。"""

    def setUp(self):
        from owlagent_engine import cscreen
        self._cscreen = cscreen
        self._save = {
            "sink": tools._operate_sink,
            "vsb": cscreen.virtual_screen_bounds,
            "lw": cscreen.list_windows,
            "op": tools._ALLOW_OPERATE,
            "opact": tools._ALLOW_OPERATE_ACT,
            "conf": tools._CONFIRMED_OPERATE,
            "att": tools._ATTENDED,
        }
        self.col = cexec.CollectorSink()
        self.sink_profiles = []                       # 记录每次真发后端拿到的拟人化档位（验防风控接线：IM→"im"、别处→None）

        def _fake_sink(humanize=None, **k):           # tool 现会带 pre_delay=（频率限速）→ 用 **k 兜住、脱机测里忽略
            self.sink_profiles.append(humanize)
            return self.col
        tools._operate_sink = _fake_sink
        # 合成屏幕 2560×1600、单个普通前台窗口（记事本）——确定性、不依赖真机。
        cscreen.virtual_screen_bounds = lambda: (0, 0, 2560, 1600)
        cscreen.list_windows = lambda: [_win(0, 0, "无标题 - 记事本", [0, 0, 1200, 900], "notepad.exe")]
        tools.set_operate_act(True)
        tools.set_operate(False)
        tools.set_confirmed_operate(None)
        tools.set_attended(True)                      # 缺省有人在场＝交互会话：寻常改动动作直接真按（不再逐次确认）。无人值守那条单测自行 set_attended(False)。
        csafety.reset_stop()
        cgov.reset()                                  # 跨动作治理台是模块单例 → 每例清空，绝不让上一例的频率/重复计数串进来

    def tearDown(self):
        tools._operate_sink = self._save["sink"]
        self._cscreen.virtual_screen_bounds = self._save["vsb"]
        self._cscreen.list_windows = self._save["lw"]
        tools._ALLOW_OPERATE = self._save["op"]
        tools._ALLOW_OPERATE_ACT = self._save["opact"]
        tools._CONFIRMED_OPERATE = self._save["conf"]
        tools.set_attended(self._save["att"])
        csafety.reset_stop()
        cgov.reset()
        cgov.set_clock(None)                          # 复位回真实时钟，别把注入的定值钟漏给别的用例

    # —— 小工具 ——
    def _call(self, **args):
        return tools.tool_operate_computer(args)

    def _fire(self, **args):
        """有人在场（缺省）下寻常改动动作**直接真按**（用户 2026-06-22 定调：开启操作电脑即授权、不再逐次确认）——
        调一次即真发到 collector，返回完成话术。"""
        out = self._call(**args)
        self.assertIsInstance(out, str, "有人在场的改动动作应直接真按、返回完成话术（不再回需确认卡）")
        return out


class TestOperateActGating(_Base):
    def test_off_by_default(self):
        tools.set_operate_act(False)
        self.assertFalse(tools._gate_ok(tools.TOOLS["operate_computer"]))

    def test_on_exposes(self):
        tools.set_operate_act(True)
        self.assertTrue(tools._gate_ok(tools.TOOLS["operate_computer"]))

    def test_toggle_back_hides(self):
        tools.set_operate_act(True)
        tools.set_operate_act(False)
        self.assertFalse(tools._gate_ok(tools.TOOLS["operate_computer"]))

    def test_independent_from_readonly_operate(self):
        # 只授"眼睛"（operate）不授"手"（operate_act）：看屏幕暴露、动手不暴露。
        tools.set_operate(True)
        tools.set_operate_act(False)
        self.assertTrue(tools._gate_ok(tools.TOOLS["observe_screen"]))
        self.assertFalse(tools._gate_ok(tools.TOOLS["operate_computer"]))
        # 反过来：只授"手"不授"眼睛"。
        tools.set_operate(False)
        tools.set_operate_act(True)
        self.assertFalse(tools._gate_ok(tools.TOOLS["observe_screen"]))
        self.assertTrue(tools._gate_ok(tools.TOOLS["operate_computer"]))


class TestOperateAttendedFires(_Base):
    """有人在场（交互会话、缺省）：寻常改动动作**直接真按**——不再先发需确认卡（用户 2026-06-22 定调：开启操作电脑即授权）。
    硬红线仍拦死（见 TestOperateSafetyBlocks/…Recheck）、无人值守仍拒（见 TestOperateUnattended），这里只验"寻常动作一调就真发对的底层步骤"。"""

    def test_click_fires_directly(self):
        out = self._call(action="click", x=500, y=300)
        self.assertIsInstance(out, str)                  # 直接真按＝完成话术（不再是需确认 dict）
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls,
                         [("move", 500, 300), ("mouse_down", "left"), ("mouse_up", "left")])

    def test_type_fires_directly(self):
        out = self._call(action="type", text="你好world")
        self.assertIn("已完成", out)
        self.assertIn(("type_text", "你好world"), self.col.calls)

    def test_key_fires_directly_vk_sequence(self):
        out = self._call(action="key", keys="ctrl+s")
        self.assertIn("已完成", out)
        # ctrl(0x11) 先按、s(0x53) 后按；反序放开。
        self.assertEqual(self.col.calls,
                         [("key_down", 0x11), ("key_down", 0x53),
                          ("key_up", 0x53), ("key_up", 0x11)])

    def test_right_click_fires_directly_right_button(self):
        out = self._call(action="right_click", x=120, y=80)
        self.assertIn("已完成", out)
        self.assertIn(("mouse_down", "right"), self.col.calls)
        self.assertIn(("mouse_up", "right"), self.col.calls)


class TestOperateSafetyBlocks(_Base):
    def test_emergency_stop_blocks(self):
        csafety.request_stop("用户点了停止")
        out = self._call(action="click", x=500, y=300)
        txt = out if isinstance(out, str) else out.get("text", "")
        side = out.get("side", {}) if isinstance(out, dict) else {}
        self.assertIn("紧急停止", txt)
        self.assertTrue(side.get("error"), "急停拒绝必须带结构化 error 信号（RPA 据它判失败，绝不假成功）")
        self.assertEqual(self.col.calls, [])

    def test_secret_text_refused(self):
        out = self._call(action="type", text="登录口令 sk-ABCDEFGH1234567890abcdLMN")
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("不能", txt)
        self.assertEqual(self.col.calls, [], "含密钥的打字绝不真按")

    def test_dangerous_hotkey_refused(self):
        out = self._call(action="key", keys="win+r")  # 打开运行框：危险快捷键黑名单
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("危险快捷键", txt)
        self.assertEqual(self.col.calls, [])

    def test_blocked_front_app(self):
        # 前台就是银行类应用 → 任何动作（连移动都）拦。
        self._cscreen.list_windows = lambda: [_win(0, 0, "中国银行 网上银行", [0, 0, 2560, 1600], "bank.exe")]
        out = self._call(action="click", x=500, y=300)
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("没法执行", txt)
        self.assertEqual(self.col.calls, [])


class TestOperateLocationRecheck(_Base):
    def test_click_landing_on_bank_window_blocked(self):
        # 前台是普通记事本（名字不敏感），但点击落点 (500,300) 真正压在一扇银行窗口上 → 按落点复查拦下。
        self._cscreen.list_windows = lambda: [
            _win(0, 0, "无标题 - 记事本", [0, 0, 100, 100], "notepad.exe"),     # 前台、但不盖落点
            _win(1, 1, "招商银行专业版", [400, 200, 800, 600], "cmbpro.exe"),    # 盖住 (500,300)
        ]
        out = self._call(action="click", x=500, y=300)
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("没法执行", txt)
        self.assertEqual(self.col.calls, [], "落点压在银行窗口上绝不真按")


class TestOperateSensitiveFieldRecheck(_Base):
    """打字落点字段语义复查接线（篇18 §7.4 延后那半）：要把字打进密码框 / 验证码框 → 当场拒、collector 零调用，
    即便打字内容本身看着无害。字段探测经可注入的 tools._password_field_at（门禁注入定值、**绝不真碰无障碍接口**）；
    只验"接对了线 + 拒得住 + 不误伤普通框 + 探不到时不假装"——字段判定本身在 test_csafety/test_celement 测透。"""

    def setUp(self):
        super().setUp()
        self._save_pfa = tools._password_field_at

    def tearDown(self):
        tools._password_field_at = self._save_pfa
        super().tearDown()

    def test_type_into_password_field_refused(self):
        # 落点是密码框 → 拒；内容"abc123"按内容过滤本会放行，靠字段语义补上这一拦。
        tools._password_field_at = lambda x, y: {"password": True, "secret_label": False}
        out = self._call(action="type", x=500, y=300, text="abc123")
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("没法执行", txt)
        self.assertIn("密码", txt)
        self.assertEqual(self.col.calls, [], "往密码框打字绝不真按")

    def test_type_into_verification_code_field_refused(self):
        tools._password_field_at = lambda x, y: {"password": False, "secret_label": True}
        out = self._call(action="type", x=500, y=300, text="123456")
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("没法执行", txt)
        self.assertEqual(self.col.calls, [], "往验证码框打字绝不真按")

    def test_type_into_normal_field_fires_directly(self):
        # 反向哨兵：普通框（两个布尔都 False）不误拦 → 有人在场直接真按、把字打进去。
        tools._password_field_at = lambda x, y: {"password": False, "secret_label": False}
        out = self._call(action="type", x=500, y=300, text="你好")
        self.assertIsInstance(out, str)
        self.assertIn("已完成", out)
        self.assertIn(("type_text", "你好"), self.col.calls)

    def test_type_without_coords_does_not_probe(self):
        # 没给落点 → 不探（探不到就退回内容过滤兜底，绝不假装能凭空知道）：注入一个"被调就记一笔"的探测器，断言从未被调。
        calls = []

        def _spy(x, y):
            calls.append((x, y))
            return {"password": True, "secret_label": False}
        tools._password_field_at = _spy
        out = self._call(action="type", text="abc")          # 无 x/y
        self.assertIn("已完成", out)                           # 没被字段拦 → 直接真按
        self.assertEqual(calls, [], "无坐标的打字绝不探字段")

    def test_non_type_action_does_not_probe(self):
        # 字段探测只对打字动作做：点击带了坐标也不探（点击进的是按钮、不是要填的框）。
        calls = []

        def _spy(x, y):
            calls.append((x, y))
            return {"password": True, "secret_label": False}
        tools._password_field_at = _spy
        out = self._call(action="click", x=500, y=300)
        self.assertIn("已完成", out)                           # 点击直接真按
        self.assertEqual(calls, [], "点击动作绝不探打字字段")


class TestOperateUnattended(_Base):
    """无人在场会话接线（篇18 §7.2）：set_attended(False) 后，操作电脑里凡需当场确认的改动动作 → 直接拒、
    collector 零调用（绝不真按）。裁断本身在 test_csafety/test_cplan 测透，这里只验"接对了线 + 拒得住 + 切回有人即恢复直接真按"。"""

    def setUp(self):
        super().setUp()
        self._save_attended = tools._ATTENDED
        tools.set_attended(False)

    def tearDown(self):
        tools.set_attended(self._save_attended)
        super().tearDown()

    def test_mutating_click_refused_when_unattended(self):
        out = self._call(action="click", x=500, y=300)
        txt = out if isinstance(out, str) else out.get("text", "")
        side = out.get("side", {}) if isinstance(out, dict) else {}
        self.assertNotIn("confirm", side, "直接拒＝绝不是「需确认」卡")
        self.assertTrue(side.get("error"), "被拒必须带 error 信号")
        self.assertIn("没法执行", txt)
        self.assertIn("无人", txt)
        self.assertEqual(self.col.calls, [], "无人在场，改动动作绝不真按")

    def test_type_refused_when_unattended(self):
        out = self._call(action="type", x=500, y=300, text="你好")
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("无人", txt)
        self.assertEqual(self.col.calls, [], "无人在场，打字绝不真按")

    def test_back_to_attended_fires_directly(self):
        # 反向哨兵：切回有人在场 → 同一个点击又回到正常"直接真按"路，证明是"无人"这一条在起拦、别的没误伤。
        tools.set_attended(True)
        out = self._call(action="click", x=500, y=300)
        self.assertIsInstance(out, str)
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls,
                         [("move", 500, 300), ("mouse_down", "left"), ("mouse_up", "left")])


class TestRpaReplayPreapproved(_Base):
    """★T109 铁律 0 哨兵：**确定性回放视同编排时已由人点过头**，无人值守也照跑桌面步骤。

    为什么必须钉死：RPA 流程的步骤是人录好 / 配好、过了 DSL 校验、走完「草稿→测试→复核→发布」才上生产的，
    人的确认发生在**编排时**；而「无人在场更严」防的是**模型临场**想动手却没人能点头。
    不做这个区分，链式触发（A 成功自动跑 B）里 B 的 desktop.click / type / hotkey 就从「今天真跑得起来」
    变成「做不到 + 一句提示」＝弱化能力。下面两例一正一反：豁免只落在回放上，闸没被拆。"""

    def setUp(self):
        super().setUp()
        self._replay = tools._RPA_REPLAY["on"]

    def tearDown(self):
        tools._RPA_REPLAY["on"] = self._replay        # _Base.tearDown 不管这个标记，本类自己收
        super().tearDown()

    def test_replay_click_still_fires_when_unattended(self):
        # 链式 / 定时触发的 RPA 回放：桌面步骤照旧真跑——能力一步没少。
        tools.set_attended(False)
        tools.set_rpa_replay(True)
        out = self._call(action="click", x=500, y=300)
        self.assertIsInstance(out, str, "确定性回放的桌面步骤应照旧直接真按")
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls,
                         [("move", 500, 300), ("mouse_down", "left"), ("mouse_up", "left")])

    def test_non_replay_click_still_refused_when_unattended(self):
        # 反向哨兵：非回放（模型在无人值守对话里自己想点鼠标）照拒——新防线真生效、豁免没扩大。
        tools.set_attended(False)
        tools.set_rpa_replay(False)
        out = self._call(action="click", x=500, y=300)
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("无人", txt)
        self.assertEqual(self.col.calls, [], "非回放的无人值守会话，改动动作绝不真按")

    def test_replay_hard_redline_still_blocks(self):
        # 硬红线不因回放而松：危险快捷键照拒、collector 零调用（豁免只作用在「有没有人能点头」那一档）。
        tools.set_attended(False)
        tools.set_rpa_replay(True)
        out = self._call(action="key", keys="win+r")
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("没法执行", txt)
        self.assertEqual(self.col.calls, [], "回放也绝不放行危险快捷键")


class TestOperateNonMutating(_Base):
    def test_move_fires_without_confirm(self):
        # 移动鼠标无副作用 → 直接做、不走确认。
        out = self._call(action="move", x=640, y=480)
        self.assertIsInstance(out, str)
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls, [("move", 640, 480)])

    def test_wait_fires_without_confirm(self):
        out = self._call(action="wait", seconds=0)
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls, [("wait", 0.0)])

    def test_ensure_foreground_fires_without_confirm(self):
        # 发送前"只核实仍在目标窗口"是只读复核 → 直接做、不走确认（否则自动发消息每条都要弹确认就没法用了）。
        out = self._call(action="ensure_foreground", window="无标题 - 记事本")
        self.assertIsInstance(out, str)
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls, [("ensure_foreground", "无标题 - 记事本")])


class TestOperateGuards(_Base):
    def test_empty_action_prompts(self):
        out = self._call(action="")
        txt = out if isinstance(out, str) else out.get("text", "")
        side = out.get("side", {}) if isinstance(out, dict) else {}
        self.assertIn("没说要做什么", txt)
        self.assertTrue(side.get("error"), "参数没填全＝这一步没做成，必须带 error 信号")
        self.assertEqual(self.col.calls, [])

    def test_done_clean_exit(self):
        out = self._call(action="done")
        self.assertIsInstance(out, str)
        self.assertIn("到这里", out)
        self.assertEqual(self.col.calls, [])

    def test_observe_action_guided_elsewhere(self):
        out = self._call(action="observe")
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("observe_screen", txt)
        self.assertEqual(self.col.calls, [], "只读动作不该从动手工具真按")


class TestOperateArgsMapping(unittest.TestCase):
    """纯映射函数：结构化工具参数 → cparse 认得的动作字典。"""

    def test_click_point(self):
        d = tools._operate_args_to_action_dict({"action": "click", "x": 12, "y": 34})
        self.assertEqual(d["action"], "click")
        self.assertEqual(d["point"], [12, 34])

    def test_drag_from_to(self):
        d = tools._operate_args_to_action_dict({"action": "drag", "x": 1, "y": 2, "to_x": 9, "to_y": 8})
        self.assertEqual(d["from"], [1, 2])
        self.assertEqual(d["to"], [9, 8])
        self.assertNotIn("point", d)

    def test_key_and_scroll(self):
        dk = tools._operate_args_to_action_dict({"action": "key", "keys": "ctrl+c"})
        self.assertEqual(dk["keys"], "ctrl+c")
        ds = tools._operate_args_to_action_dict({"action": "scroll", "direction": "down", "amount": 5})
        self.assertEqual((ds["direction"], ds["amount"]), ("down", 5))

    def test_switch_window_target(self):
        d = tools._operate_args_to_action_dict({"action": "switch_window", "window": "记事本"})
        self.assertEqual(d["target"], "记事本")

    def test_ensure_foreground_target(self):
        d = tools._operate_args_to_action_dict({"action": "ensure_foreground", "window": "飞书"})
        self.assertEqual(d["action"], "ensure_foreground")
        self.assertEqual(d["target"], "飞书")


class TestOperateDispatch(_Base):
    def test_run_tool_routes(self):
        # 有人在场：派发到 operate_computer → 直接真按（不再回 side.confirm）；底层步骤如实发到 collector。
        out, side = tools.run_tool("operate_computer", {"action": "click", "x": 500, "y": 300})
        self.assertIsInstance(out, str)
        self.assertIn("已完成", out)
        self.assertNotIn("confirm", side)
        self.assertEqual(self.col.calls,
                         [("move", 500, 300), ("mouse_down", "left"), ("mouse_up", "left")])


class TestOperateAudit(_Base):
    """审计留痕：被拦 executed=False，真按 executed=True；打字机密落盘前抹星。"""

    def setUp(self):
        super().setUp()
        self._tmp = tempfile.mkdtemp(prefix="owlagent_optest_")
        self._env = os.environ.get("OWLAGENT_APP_DATA")
        os.environ["OWLAGENT_APP_DATA"] = self._tmp

    def tearDown(self):
        if self._env is None:
            os.environ.pop("OWLAGENT_APP_DATA", None)
        else:
            os.environ["OWLAGENT_APP_DATA"] = self._env
        shutil.rmtree(self._tmp, ignore_errors=True)
        super().tearDown()

    def test_blocked_action_logged_not_executed(self):
        # 被硬红线拦下的动作（危险快捷键 win+r）→ 留痕 executed=False（没真按）。
        self._call(action="key", keys="win+r")
        recs = caudit.read_recent()
        self.assertTrue(recs)
        self.assertFalse(recs[-1]["executed"], "被拦这一笔 executed 必须 False")

    def test_fire_logged_executed(self):
        # 有人在场直接真按一次（无副作用的 click）；审计里应有 executed=True 的一笔。
        self._fire(action="click", x=500, y=300)
        recs = caudit.read_recent()
        self.assertTrue([r for r in recs if r.get("executed")], "真按那一笔应记 executed=True")

    def test_secret_typed_redacted_in_audit(self):
        # 含密钥的打字被当场拒（executed=False），且写进审计的内容里机密已抹星——durable 盘上绝不留明文。
        secret = "sk-ABCDEFGH1234567890abcdLMN"
        self._call(action="type", text="登录口令 " + secret)
        recs = caudit.read_recent()
        self.assertTrue(recs)
        self.assertFalse(recs[-1]["executed"], "被拒这一笔 executed 必须 False")
        blob = "\n".join(str(r) for r in recs)
        self.assertNotIn(secret, blob, "审计落盘绝不留密钥明文")


class TestOperateHumanizeWiring(_Base):
    """防风控接线：前台是聊天软件（微信/企业微信/钉钉/飞书）→ 真发后端套 "im" 拟人化档；
    普通程序 → None（不拖慢、零行为变化）。**只验"接对了线"**——识别哪个 IM、节奏形状本身在 test_crisk 测透。
    _operate_sink 只在真发那一刻被调一次，故 sink_profiles 恰好一项。"""

    def test_non_im_front_window_no_humanize(self):
        # 默认前台是记事本（非 IM）→ 真发后端拿到的档位应为 None。
        out = self._fire(action="click", x=500, y=300)
        self.assertIn("已完成", out)
        self.assertEqual(self.sink_profiles, [None], "普通程序绝不套拟人化、不拖慢")

    def test_wechat_front_window_humanizes(self):
        self._cscreen.list_windows = lambda: [_win(0, 0, "张三 - 微信", [0, 0, 1200, 900], "WeChat.exe")]
        out = self._fire(action="type", text="你好")
        self.assertIn("已完成", out)
        self.assertEqual(self.sink_profiles, ["im"], "前台是微信 → 真发套 im 防风控档")

    def test_wxwork_front_window_humanizes(self):
        # 企业微信名字里含"微信"二字，仍应识别成 IM（不被误当个人微信也不漏判）→ 走 im 档。
        self._cscreen.list_windows = lambda: [_win(0, 0, "企业微信", [0, 0, 1200, 900], "WXWork.exe")]
        out = self._fire(action="type", text="在吗")
        self.assertIn("已完成", out)
        self.assertEqual(self.sink_profiles, ["im"], "前台是企业微信 → 真发套 im 防风控档")

    def test_dingtalk_front_window_humanizes(self):
        self._cscreen.list_windows = lambda: [_win(0, 0, "钉钉", [0, 0, 1200, 900], "DingTalk.exe")]
        out = self._fire(action="type", text="收到")
        self.assertIn("已完成", out)
        self.assertEqual(self.sink_profiles, ["im"], "前台是钉钉 → 真发套 im 防风控档")


class TestOperateGroupSendWarning(_Base):
    """跨动作治理接线（cgov）：前台是聊天软件、同一句话短时间反复发 → 完成回执带「⚠️ 风控提醒」且点名"群发"；
    头几次不警示、绝不硬拦（只提醒、让模型与用户自我节制）。注入定值时钟 → 四次都落在群发回看窗口内、完全确定。
    **只验"治理接对了线 + 提醒话术到位"**——计数/阈值本身在 test_cgov 测透。"""

    def setUp(self):
        super().setUp()
        cgov.set_clock(lambda: 1000.0)        # 定值钟：四次发都算"同一刻"，齐落在 120s 群发窗口内
        self._cscreen.list_windows = lambda: [_win(0, 0, "客户群 - 微信", [0, 0, 1200, 900], "WeChat.exe")]

    def test_repeated_same_message_warns_group_send(self):
        MSG = "买课程，今天最后一天优惠"
        # 有人在场：每次打字直接真按、即计入治理台（同一句反复发并计成群发）。
        results = [self._call(action="type", text=MSG) for _ in range(4)]
        # 第 1~3 次发：窗口内累计 < 4 → 不警示。
        self.assertNotIn("风控提醒", results[0], "头一次发绝不误报群发")
        self.assertNotIn("风控提醒", results[2], "第三次仍在阈值内、不警示")
        # 第 4 次发：窗口内累计达 4 → 群发警示（带"风控提醒""群发"、并提醒放慢分散）。
        self.assertIn("风控提醒", results[3])
        self.assertIn("群发", results[3])
        self.assertIn("已完成", results[3], "提醒归提醒、动作照做（绝不硬拦）")

    def test_type_alias_repeated_also_warns_group_send(self):
        # 口径一致回归（改一处漏一处·多入口）：模型用 type 的**同义动作名**（input/fill/set_value…，"按落点复查密码框"
        # 早认全这一整套 _OPERATE_TYPE_ACTIONS）打同一句，群发风控也必须照样认——否则换个动作名（如 input）打同一句，
        # 密码红线照拦、防封号群发提醒却漏判。这里用 "input" 反复发同一句，第 4 次即带「风控提醒·群发」。
        MSG = "限时秒杀，全场五折速抢"
        results = [self._call(action="input", text=MSG) for _ in range(4)]
        self.assertNotIn("风控提醒", results[0], "头一次发绝不误报群发")
        self.assertIn("风控提醒", results[3], "换用 type 别名 input 反复发同一句、到阈值也要提醒（不能因动作名不同而漏判）")
        self.assertIn("群发", results[3])
        self.assertIn("已完成", results[3], "提醒归提醒、动作照做（绝不硬拦）")

    def test_send_alias_repeated_also_warns_group_send(self):
        # 口径一致回归续篇（改一处漏一处·多入口）：send_message 也有**整套别名**——send_msg / reply_message /
        # send_text / send_reply / send_chat / send（共 7 个，执行层 cinput 对这 7 个一视同仁地"打字＋回车真发出去"）。
        # 防封号群发识别必须盯全这同一套 csafety.SEND_MESSAGE_ACTIONS——否则模型换个同义动作名（如 send_msg）反复发同一句，
        # cinput 照样真发出去、群发提醒却漏判（正是我上一轮修 type 别名时，把 send 别名只写了字面量 "send_message" 留下的半拉子）。
        # 这里用 "send_msg" 反复发同一句，第 4 次即带「风控提醒·群发」。
        MSG = "扫码进群领资料，仅限今天"
        results = [self._call(action="send_msg", text=MSG) for _ in range(4)]
        self.assertNotIn("风控提醒", results[0], "头一次发绝不误报群发")
        self.assertIn("风控提醒", results[3], "换用 send_message 别名 send_msg 反复发同一句、到阈值也要提醒（不能因动作名不同而漏判）")
        self.assertIn("群发", results[3])
        self.assertIn("已完成", results[3], "提醒归提醒、动作照做（绝不硬拦）")

    def test_different_messages_no_group_send_warning(self):
        # 内容各不相同 → 不并计成群发，连发四条也不警示（只盯"反复发同一句"）。
        msgs = ["你好", "在吗", "方便聊聊吗", "晚点电话你"]
        outs = [self._call(action="type", text=m) for m in msgs]
        for o in outs:
            self.assertNotIn("风控提醒", o, "不同内容不算群发、绝不误报")
            self.assertIn("已完成", o)


class TestOperateHighRiskWarning(_Base):
    """跨动作高危识别接线（_label_at_point 读落点标签 → crisk.classify_action 归类 → cgov 累计）：
    前台是聊天软件、连点"加好友 / 群发"这类按钮 → 累计到阈值时完成回执带「⚠️ 风控提醒」且点名"加好友"；
    寻常按钮（认不出高危）→ 退回只按普通点击计、绝不误报"封控"；非聊天软件 → 压根不读标签、不进治理。
    标签读取经可注入的 tools._label_at_point（门禁注入定值、**绝不真碰无障碍接口**）。注入定值时钟 → 连点齐落在 600s 高危窗口内、完全确定。
    **只验"接对了线 + 提醒话术到位"**——标签归类在 test_crisk、计数阈值在 test_cgov 测透。"""

    def setUp(self):
        super().setUp()
        self._save_lap = tools._label_at_point
        cgov.set_clock(lambda: 2000.0)        # 定值钟：连点都算"同一刻"，齐落在 600s 高危回看窗口内
        self._cscreen.list_windows = lambda: [_win(0, 0, "通讯录 - 微信", [0, 0, 1200, 900], "WeChat.exe")]

    def tearDown(self):
        tools._label_at_point = self._save_lap
        super().tearDown()

    def _fire_clicks(self, n, label):
        """落点标签读成 label（注入·绝不真碰无障碍接口）；同点连点 n 次，有人在场每次直接真按、即计入治理台。"""
        tools._label_at_point = lambda x, y: label
        return [self._call(action="click", x=400, y=300) for _ in range(n)]

    def test_repeated_add_friend_warns_high_risk(self):
        results = self._fire_clicks(5, "添加到通讯录")
        self.assertNotIn("风控提醒", results[0], "头一次加好友绝不误报")
        self.assertNotIn("风控提醒", results[3], "第四次仍在阈值内、不警示")
        self.assertIn("风控提醒", results[4])
        self.assertIn("加好友", results[4])
        self.assertIn("极易触发封控", results[4])
        self.assertIn("已完成", results[4], "提醒归提醒、动作照做（绝不硬拦）")

    def test_group_send_button_warns_high_risk(self):
        # "群发助手"这类按钮同理累计、点名"群发"。
        results = self._fire_clicks(5, "群发助手")
        self.assertIn("风控提醒", results[4])
        self.assertIn("群发", results[4])

    def test_ordinary_button_label_no_high_risk_warning(self):
        # 落点是寻常按钮（"发送"）→ classify_action 认不出高危 → 连点也只按普通点击计、绝不误报"封控"。
        results = self._fire_clicks(6, "发送")
        for r in results:
            self.assertNotIn("加好友", r)
            self.assertNotIn("极易触发封控", r)
            self.assertIn("已完成", r)

    def test_non_im_front_window_does_not_read_label(self):
        # 前台是记事本（非聊天软件）→ 压根不进治理、不读标签：注入一个"被调用就记一笔"的读取器，断言它从未被调。
        self._cscreen.list_windows = lambda: [_win(0, 0, "无标题 - 记事本", [0, 0, 1200, 900], "notepad.exe")]
        calls = []

        def _spy(x, y):
            calls.append((x, y))
            return "添加到通讯录"
        tools._label_at_point = _spy
        out = self._fire(action="click", x=400, y=300)
        self.assertIn("已完成", out)
        self.assertEqual(calls, [], "非聊天软件绝不读标签、不进高危识别")
        self.assertNotIn("风控提醒", out)


class TestScreenshotCoordScaling(_Base):
    """截图坐标换算（修用户 2026-06-22 真机「反复点偏 / 点不中输入框、联系人行」的根子）：
    observe_screen 把整屏「长边」缩到 1568 给模型看，模型在缩略图上量的「图坐标」比真屏小（2560 屏≈0.61×）——
    直接当真屏像素点会整体偏到左上。这里按本机分辨率把图坐标还原成真坐标（自适应任何分辨率、绝不写死坐标）。
    钉死：① from_screenshot=true 的像素 → ×(2560/1568)≈1.633 放大；② 聊天软件(自绘)前台 → 不带 flag 也兜底换算；
    ③ 比例(≤1)、已是真屏的大坐标、原生应用不带 flag → 一律不动（零回归，list_elements 真坐标不受影响）。"""

    SCALE = 2560 / 1568.0

    # —— 纯函数：换算数学本身（确定、可断言） ——
    def test_scale_factor_downscaled_screen(self):
        self.assertAlmostEqual(tools._screenshot_scale(2560, 1600), self.SCALE, places=9)

    def test_scale_factor_small_screen_is_one(self):
        # 长边没超 1568（没缩）→ 系数 1.0、无需换算。
        self.assertEqual(tools._screenshot_scale(1366, 768), 1.0)
        self.assertEqual(tools._screenshot_scale(1280, 800), 1.0)

    def test_scale_factor_bad_input_is_one(self):
        self.assertEqual(tools._screenshot_scale(None, None), 1.0)
        self.assertEqual(tools._screenshot_scale("x", 1600), 1.0)

    def test_scale_pixels(self):
        out = tools._scale_screenshot_coords({"x": 500, "y": 300}, self.SCALE, 2560, 1600)
        self.assertEqual((out["x"], out["y"]), (816, 490))

    def test_scale_fraction_untouched(self):
        out = tools._scale_screenshot_coords({"x": 0.5, "y": 0.5}, self.SCALE, 2560, 1600)
        self.assertEqual((out["x"], out["y"]), (0.5, 0.5))

    def test_scale_already_realscreen_untouched(self):
        # 模型给了超出缩略图(1568×980)范围的大坐标 → 多半已按真屏分辨率给数，绝不再放大（防双重换算）。
        out = tools._scale_screenshot_coords({"x": 2000, "y": 1500}, self.SCALE, 2560, 1600)
        self.assertEqual((out["x"], out["y"]), (2000, 1500))

    def test_scale_drag_endpoints(self):
        out = tools._scale_screenshot_coords({"x": 100, "y": 100, "to_x": 200, "to_y": 200},
                                             self.SCALE, 2560, 1600)
        self.assertEqual((out["x"], out["y"], out["to_x"], out["to_y"]), (163, 163, 327, 327))

    def test_coerce_bool(self):
        for v in (True, "true", "True", "1", "yes", "on", 1):
            self.assertTrue(tools._coerce_bool(v), v)
        for v in (False, None, "no", "false", "0", 0, ""):
            self.assertFalse(tools._coerce_bool(v), v)

    # —— 接进 operate_computer：整条链上坐标真被还原 / 真不动 ——
    def test_from_screenshot_click_scaled(self):
        # 照截图点（from_screenshot=true）：落点 (500,300) 应被还原成真屏 (816,490) 再点。
        out = self._fire(action="click", x=500, y=300, from_screenshot=True)
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls,
                         [("move", 816, 490), ("mouse_down", "left"), ("mouse_up", "left")])

    def test_native_app_no_flag_unscaled(self):
        # 原生应用(记事本)前台、不带 flag：坐标是 list_elements 真坐标 → 绝不换算（零回归）。
        out = self._fire(action="click", x=500, y=300)
        self.assertEqual(self.col.calls,
                         [("move", 500, 300), ("mouse_down", "left"), ("mouse_up", "left")])

    def test_im_front_scales_without_flag(self):
        # 前台是企业微信(自绘、list_elements 读不到控件)：坐标只可能来自看图 → 不带 flag 也兜底换算。
        self._cscreen.list_windows = lambda: [_win(0, 0, "企业微信", [0, 0, 2560, 1600], "WXWork.exe")]
        out = self._fire(action="move", x=400, y=900)
        self.assertIn("已完成", out)
        self.assertIn(("move", 653, 1469), self.col.calls)
        self.assertEqual(self.sink_profiles[-1], "im", "IM 前台仍套防风控档（换算不影响拟人化接线）")

    def test_im_front_fraction_untouched(self):
        # 企业微信前台、给的是比例(≤1) → 交给 normalize_point ×屏幕，绝不当图坐标二次放大。
        self._cscreen.list_windows = lambda: [_win(0, 0, "企业微信", [0, 0, 2560, 1600], "WXWork.exe")]
        out = self._fire(action="move", x=0.5, y=0.5)
        self.assertIn(("move", 1280, 800), self.col.calls)

    # —— 多显示器：副屏在主屏左/上致虚拟桌面原点为负，图坐标/比例都要加原点偏移才落对 ——
    #    （截图覆盖整块虚拟桌面、图坐标相对其左上角量；用户单屏原点为 (0,0)＝逐值零回归）
    def test_scale_one_coord_with_origin(self):
        # 单坐标：图坐标(>1)＝原点+图坐标×系数；比例(≤1)/超出缩略图范围→None（原点不参与，留给后续判别）。
        scale = 4480 / 1568.0
        self.assertEqual(tools._scale_one_coord(1120, scale, 1568, -1920), 1280)
        self.assertIsNone(tools._scale_one_coord(0.5, scale, 1568, -1920))    # 比例：留给 normalize_point 加原点
        self.assertIsNone(tools._scale_one_coord(3000, scale, 1568, -1920))   # 已超缩略图＝真屏坐标，不动、不加原点

    def test_scale_pixels_with_negative_origin(self):
        # 副屏 1920 宽在主屏(2560×1600)左侧 → 虚拟原点(-1920,0)、尺寸(4480,1600)、系数 4480/1568。
        # 缩略图像素(1120,280)＝主屏中心 → 真屏(-1920+1120×系数, 280×系数)=(1280,800)。
        scale = 4480 / 1568.0
        out = tools._scale_screenshot_coords({"x": 1120, "y": 280}, scale, 4480, 1600, -1920, 0)
        self.assertEqual((out["x"], out["y"]), (1280, 800))

    def test_scale_zero_origin_matches_no_origin(self):
        # 原点缺省 (0,0)（单屏 / 副屏在右下）→ 与不传原点逐值一致（零回归）。
        out = tools._scale_screenshot_coords({"x": 500, "y": 300}, self.SCALE, 2560, 1600, 0, 0)
        self.assertEqual((out["x"], out["y"]), (816, 490))

    def test_from_screenshot_click_scaled_negative_origin(self):
        # 端到端：副屏在主屏左、虚拟原点(-1920,0)。照截图点(1120,280) → 整条链还原真屏(1280,800)再点。
        self._cscreen.virtual_screen_bounds = lambda: (-1920, 0, 4480, 1600)
        out = self._fire(action="click", x=1120, y=280, from_screenshot=True)
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls,
                         [("move", 1280, 800), ("mouse_down", "left"), ("mouse_up", "left")])

    def test_im_front_fraction_negative_origin(self):
        # 端到端：企业微信前台(自绘)、虚拟原点(-1920,0)。比例(0.5,0.5)＝整块虚拟桌面正中 → 真屏(320,800)。
        self._cscreen.virtual_screen_bounds = lambda: (-1920, 0, 4480, 1600)
        self._cscreen.list_windows = lambda: [_win(0, 0, "企业微信", [-1920, 0, 4480, 1600], "WXWork.exe")]
        out = self._fire(action="move", x=0.5, y=0.5)
        self.assertIn(("move", 320, 800), self.col.calls)

    def test_single_monitor_zero_regression_end_to_end(self):
        # 单屏（虚拟原点(0,0)，_Base 缺省）：加原点这条改动对单屏逐值零回归——照截图点仍是老结果(816,490)。
        out = self._fire(action="click", x=500, y=300, from_screenshot=True)
        self.assertEqual(self.col.calls,
                         [("move", 816, 490), ("mouse_down", "left"), ("mouse_up", "left")])

    # —— 紧凑多屏：副屏在左/上、整块虚拟桌面长边≤1568 故「图没缩」(_scale==1.0) 也要加原点 ——
    #    换算门禁除 _scale>1.0 外再补「原点非 0」这一条；否则 _scale==1.0 时会整条跳过换算、照截图的**像素**落点漏加原点。
    #    （比例坐标始终由 cparse 比例分支加原点、与本门禁无关；单屏原点(0,0)门禁不触发＝逐值零回归。）
    def test_compact_multimonitor_scale_is_one(self):
        # 两块小屏拼出的虚拟桌面长边≤1568 → 系数 1.0（图没缩）；此时全靠「原点非 0」这条门禁兜住多屏偏移。
        self.assertEqual(tools._screenshot_scale(1536, 768), 1.0)

    def test_from_screenshot_pixel_compact_multimonitor_origin(self):
        # 端到端·核心：主屏 1024×768 + 512×384 小副屏在其左 → 虚拟原点(-512,0)、尺寸(1536,768)、长边≤1568 不缩(_scale==1.0)。
        # 照截图像素点(200,400)＝相对整块虚拟桌面左上角 → 真屏(-512+200, 400)=(-312,400)。修前 _scale==1.0 漏加原点、会错点到(200,400)。
        self._cscreen.virtual_screen_bounds = lambda: (-512, 0, 1536, 768)
        out = self._fire(action="click", x=200, y=400, from_screenshot=True)
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls,
                         [("move", -312, 400), ("mouse_down", "left"), ("mouse_up", "left")])

    def test_compact_multimonitor_fraction_lands_correct(self):
        # 端到端·比例：同紧凑多屏(_scale==1.0)，比例(0.5,0.5)＝整块虚拟桌面正中 → 真屏(-512+0.5×1536, 0.5×768)=(256,384)。
        # 比例始终由 cparse 比例分支加原点，这里钉死它在 _scale==1.0 下也落对。
        self._cscreen.virtual_screen_bounds = lambda: (-512, 0, 1536, 768)
        out = self._fire(action="move", x=0.5, y=0.5, from_screenshot=True)
        self.assertIn(("move", 256, 384), self.col.calls)

    def test_small_single_monitor_pixel_zero_regression(self):
        # 零回归护栏：小单屏(1366×768、原点(0,0)、_scale==1.0)，照截图像素点(700,400) → 原点为 0、门禁不触发、逐值不动(700,400)。
        self._cscreen.virtual_screen_bounds = lambda: (0, 0, 1366, 768)
        out = self._fire(action="click", x=700, y=400, from_screenshot=True)
        self.assertEqual(self.col.calls,
                         [("move", 700, 400), ("mouse_down", "left"), ("mouse_up", "left")])


class _OpenBase(_Base):
    """开软件 / 进聊天框两个「统一动作」端到端门禁的共用底座。
    继承 _Base：CollectorSink 替真发、合成屏幕/窗口、开动手授权、有人在场（缺省真按）。
    VK 码——cexec 把键名（"win"/"enter"…）转成虚拟键码后才进 sink，故 CollectorSink 记的是 VK 整数。"""

    VK_WIN, VK_UP, VK_ENTER, VK_CTRL, VK_A, VK_DEL, VK_F, VK_SHIFT = 0x5B, 0x26, 0x0D, 0x11, 0x41, 0x2E, 0x46, 0x10


class TestOperateOpenApp(_OpenBase):
    """【统一开软件】用户 2026-06-22 口述流程固化成确定性键盘序列：
    Win 弹开始菜单 → 键入软件名 → 回车启动 → **状态感知最大化**；各步之间留足等待（宁慢勿抢拍）。
    末步用 maximize_window（已最大化就不动）——用户 2026-06-23 真机指正：原先末步硬发 Win+↑，
    若软件开出来本就最大化、这一下反而把它从最大化切回还原。CollectorSink 把这一步记成 ("maximize_window",)。
    端到端验：有人在场一调即真发对的底层步骤；缺软件名 / 名字含密钥 → 当场拒、collector 零调用。"""

    def test_open_app_fires_full_keyboard_sequence(self):
        out = self._fire(action="open_app", text="企业微信")
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls, [
            ("key_down", self.VK_WIN), ("key_up", self.VK_WIN),
            ("wait", cinput._START_MENU_SETTLE),
            ("type_text", "企业微信"),
            ("wait", cinput._SEARCH_SETTLE),
            ("key_down", self.VK_ENTER), ("key_up", self.VK_ENTER),
            ("wait_window", "企业微信", cinput._LAUNCH_TIMEOUT),  # 回车后**有限轮询**等窗口浮现（出现即继续），不再写死盲等
            ("focus_window", "企业微信"),                   # 窗口出现后**先切到前台并核实**（用户 2026-06-24 真机修：否则最大化/搜索落到错窗口）
            ("maximize_window",),                          # 切到位后再状态感知最大化（已最大化则 no-op），不再硬发 Win+↑
            ("wait", cinput._MAXIMIZE_SETTLE),
        ])

    def test_open_app_alias_launch_app_fires(self):
        # 别名（launch_app）也要从对话工具层一路打通到同一串键盘步骤——证派发认全部别名、不只认 open_app。
        out = self._fire(action="launch_app", text="记事本")
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls, [
            ("key_down", self.VK_WIN), ("key_up", self.VK_WIN),
            ("wait", cinput._START_MENU_SETTLE),
            ("type_text", "记事本"),
            ("wait", cinput._SEARCH_SETTLE),
            ("key_down", self.VK_ENTER), ("key_up", self.VK_ENTER),
            ("wait_window", "记事本", cinput._LAUNCH_TIMEOUT),  # 同上：回车后有限轮询等窗口浮现，不再写死盲等
            ("focus_window", "记事本"),                     # 同上：窗口出现后先切到前台并核实，再最大化
            ("maximize_window",),                          # 同上：末步状态感知最大化、绝不硬发 Win+↑
            ("wait", cinput._MAXIMIZE_SETTLE),
        ])

    def test_open_app_no_longer_emits_raw_win_up(self):
        # 用户 2026-06-23 真机栽过的坑钉死：开软件这一串里**绝不能再出现裸 Win+↑**（在已最大化窗口上会反切回还原），
        # 必须是状态感知的 maximize_window。这条独立守着，哪天有人手滑把末步改回 win+up 立刻红灯。
        self._fire(action="open_app", text="企业微信")
        self.assertIn(("maximize_window",), self.col.calls, "末步必须是状态感知最大化")
        self.assertNotIn(("key_down", self.VK_UP), self.col.calls, "绝不再发裸 Win+↑（↑键按下）")
        self.assertNotIn(("key_up", self.VK_UP), self.col.calls, "绝不再发裸 Win+↑（↑键抬起）")

    def test_open_app_focuses_window_before_maximize(self):
        # 用户 2026-06-24 真机指正"开完没最大化、搜索框也没进好友名"的根因钉死：回车启动、等窗口出现后，
        # **必须先把它切到前台并核实(focus_window)、再最大化**——否则最大化作用在还占着前台的旧窗口上、企业微信自己没被
        # 最大化，且它没拿到键盘焦点，紧接着进聊天那记 Ctrl+F／键入好友名全打进别处、搜索框一字未进。
        # 固定顺序：等窗口出现 → 切到前台并核实 → 再最大化（绝不让最大化落到错窗口）。
        self._fire(action="open_app", text="企业微信")
        c = self.col.calls
        self.assertIn(("focus_window", "企业微信"), c, "开软件必须把它切到前台并核实（否则最大化/搜索落到错窗口）")
        i_wait = c.index(("wait_window", "企业微信", cinput._LAUNCH_TIMEOUT))
        i_focus = c.index(("focus_window", "企业微信"))
        i_max = c.index(("maximize_window",))
        self.assertTrue(i_wait < i_focus < i_max,
                        "顺序固定：等窗口出现 → 切到前台并核实 → 再最大化")

    def test_open_app_empty_name_refused_nothing_fired(self):
        # 没给软件名 → 不编造一个去开：如实回"缺软件名"、collector 零调用。
        out = self._call(action="open_app")
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("软件名", txt)
        self.assertEqual(self.col.calls, [], "缺软件名绝不真按")

    def test_open_app_secret_name_refused(self):
        # 软件名字段里塞了密钥 → 内容闸当场拒（绝不把密钥当软件名打进开始菜单）、collector 零调用。
        out = self._call(action="open_app", text="sk-ABCDEFGH1234567890abcdLMN")
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("不能", txt)
        self.assertEqual(self.col.calls, [], "名字含密钥绝不真按")

    def test_open_app_on_blocked_front_still_refused(self):
        # 前台是密码管理器这类敏感应用 → 连"开软件"也一律拦（硬红线先于一切）、collector 零调用。
        self._cscreen.list_windows = lambda: [_win(0, 0, "1Password", [0, 0, 1200, 900], "1Password.exe")]
        out = self._call(action="open_app", text="企业微信")
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("没法执行", txt)
        self.assertEqual(self.col.calls, [], "敏感应用前台绝不真按")


class TestOperateOpenChat(_OpenBase):
    """【统一进某人聊天框】用户口述：在搜索框键好友名 → 回车确认 → 进入该好友对话。
    用户 2026-06-23 真机指正"没有在搜索框中输入好友名称"后扶正：键入好友名**之前**先发一记 Ctrl+F——
    企业微信/微信默认就是用它激活顶部搜索框；开软件/最大化后搜索框其实没焦点，不先聚焦键入全落空。
    可选先点一下搜索框（给了坐标）作兜底，但 Ctrl+F 仍是最后那记权威聚焦；之后 Ctrl+A、Del 清残留再键入。
    端到端验：有人在场一调即真发对的步骤；缺好友名 / 名字含密钥 → 当场拒、collector 零调用；聊天软件前台仍套防风控档。"""

    def test_open_chat_no_point_fires(self):
        out = self._fire(action="open_chat", text="王升鑫")
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls, [
            ("key_down", self.VK_CTRL), ("key_down", self.VK_F),
            ("key_up", self.VK_F), ("key_up", self.VK_CTRL),            # Ctrl+F 把焦点打进搜索框
            ("wait", cinput._CLICK_SETTLE),
            ("key_down", self.VK_CTRL), ("key_down", self.VK_A),
            ("key_up", self.VK_A), ("key_up", self.VK_CTRL),            # Ctrl+A 选中残留
            ("key_down", self.VK_DEL), ("key_up", self.VK_DEL),        # Del 清空残留
            ("type_text", "王升鑫"),
            ("wait", cinput._SEARCH_SETTLE),
            ("key_down", self.VK_ENTER), ("key_up", self.VK_ENTER),
            ("wait", cinput._ENTER_SETTLE),
        ])

    def test_open_chat_with_point_clicks_clears_then_types(self):
        # 给了搜索框坐标 → 先移过去点一下作兜底，再发 Ctrl+F 权威聚焦、Ctrl+A 选中、Del 清掉残留，再键入好友名、回车。
        out = self._fire(action="open_chat", text="王升鑫", x=100, y=50)
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls, [
            ("move", 100, 50),
            ("mouse_down", "left"), ("mouse_up", "left"),
            ("wait", cinput._CLICK_SETTLE),
            ("key_down", self.VK_CTRL), ("key_down", self.VK_F),
            ("key_up", self.VK_F), ("key_up", self.VK_CTRL),            # Ctrl+F 仍是最后那记权威聚焦
            ("wait", cinput._CLICK_SETTLE),
            ("key_down", self.VK_CTRL), ("key_down", self.VK_A),
            ("key_up", self.VK_A), ("key_up", self.VK_CTRL),
            ("key_down", self.VK_DEL), ("key_up", self.VK_DEL),
            ("type_text", "王升鑫"),
            ("wait", cinput._SEARCH_SETTLE),
            ("key_down", self.VK_ENTER), ("key_up", self.VK_ENTER),
            ("wait", cinput._ENTER_SETTLE),
        ])

    def test_open_chat_alias_open_contact_fires(self):
        # 别名（open_contact）端到端打通到同一串无坐标步骤（同样先 Ctrl+F 聚焦搜索框）。
        out = self._fire(action="open_contact", text="张三")
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls, [
            ("key_down", self.VK_CTRL), ("key_down", self.VK_F),
            ("key_up", self.VK_F), ("key_up", self.VK_CTRL),
            ("wait", cinput._CLICK_SETTLE),
            ("key_down", self.VK_CTRL), ("key_down", self.VK_A),
            ("key_up", self.VK_A), ("key_up", self.VK_CTRL),
            ("key_down", self.VK_DEL), ("key_up", self.VK_DEL),
            ("type_text", "张三"),
            ("wait", cinput._SEARCH_SETTLE),
            ("key_down", self.VK_ENTER), ("key_up", self.VK_ENTER),
            ("wait", cinput._ENTER_SETTLE),
        ])

    def test_open_chat_focuses_search_box_before_typing(self):
        # 钉死真机修法：键入好友名**之前**必先发 Ctrl+F 聚焦搜索框，否则字全落空（正是"没在搜索框输入好友名"的根因）。
        self._fire(action="open_chat", text="王升鑫")
        calls = self.col.calls
        self.assertIn(("key_down", self.VK_F), calls, "必发 Ctrl+F 聚焦搜索框")
        i_focus = calls.index(("key_down", self.VK_F))
        i_type = calls.index(("type_text", "王升鑫"))
        self.assertLess(i_focus, i_type, "Ctrl+F 必须在键入好友名之前")

    def test_open_chat_missing_name_refused(self):
        out = self._call(action="open_chat")
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("好友名", txt)
        self.assertEqual(self.col.calls, [], "缺好友名绝不真按")

    def test_open_chat_secret_name_refused(self):
        out = self._call(action="open_chat", text="ghp_ABCDEFGH1234567890abcdefABCDEFGH")
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("不能", txt)
        self.assertEqual(self.col.calls, [], "好友名含密钥绝不真按")

    def test_open_chat_on_im_front_humanizes_and_fires(self):
        # 前台是企业微信（聊天软件）→ 真发套 "im" 防风控档；底层键盘步骤一字不差仍是那一串（含先 Ctrl+F 聚焦搜索框）。
        self._cscreen.list_windows = lambda: [_win(0, 0, "企业微信", [0, 0, 1200, 900], "WXWork.exe")]
        out = self._fire(action="open_chat", text="王升鑫")
        self.assertIn("已完成", out)
        self.assertEqual(self.sink_profiles, ["im"], "聊天软件前台 → 真发套 im 防风控档")
        self.assertEqual(self.col.calls, [
            ("key_down", self.VK_CTRL), ("key_down", self.VK_F),
            ("key_up", self.VK_F), ("key_up", self.VK_CTRL),            # Ctrl+F 把焦点打进搜索框
            ("wait", cinput._CLICK_SETTLE),
            ("key_down", self.VK_CTRL), ("key_down", self.VK_A),
            ("key_up", self.VK_A), ("key_up", self.VK_CTRL),
            ("key_down", self.VK_DEL), ("key_up", self.VK_DEL),
            ("type_text", "王升鑫"),
            ("wait", cinput._SEARCH_SETTLE),
            ("key_down", self.VK_ENTER), ("key_up", self.VK_ENTER),
            ("wait", cinput._ENTER_SETTLE),
        ])


class TestOperateMaximizeWindow(_OpenBase):
    """【状态感知最大化】用户 2026-06-23 真机指正后新立的顶层动作 maximize_window：
    把当前前台窗口最大化，但**已最大化就不动**——绝不像裸 Win+↑ 那样在已最大化时反切回还原。
    端到端验：有人在场一调即真发 ("maximize_window",) 这一步（不再是四下 Win+↑ 键码）；各别名都认。
    （"已最大化就 no-op" 的真判由 cexec 里 IsZoomed 守，见 test_cexec 那条注入假 user32 的确定性单测；
    这里只验对话工具层 → 派发 → cinput → 真发后端整条接通、发的是那一步。）"""

    def test_maximize_window_fires_single_step(self):
        out = self._fire(action="maximize_window")
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls, [("maximize_window",)],
                         "最大化＝单发状态感知那一步，绝不掺裸 Win+↑ 键码")

    def test_maximize_window_aliases_fire(self):
        # 各别名都要从对话工具层一路打通到同一步——证派发认全部写法、不只认 maximize_window。
        for alias in ("maximize", "maximise_window", "maximise", "max_window", "maximize_current"):
            self.col.calls.clear()
            out = self._fire(action=alias)
            self.assertIn("已完成", out, f"别名 {alias} 应真按并回完成")
            self.assertEqual(self.col.calls, [("maximize_window",)],
                             f"别名 {alias} 也该只发状态感知最大化那一步")

    def test_maximize_window_emits_no_raw_win_up(self):
        # 钉死：最大化这一步**绝不退化成裸 Win+↑**（那个在已最大化窗口上会反切回还原，正是用户栽的坑）。
        self._fire(action="maximize_window")
        self.assertNotIn(("key_down", self.VK_WIN), self.col.calls, "最大化绝不发 Win 键码")
        self.assertNotIn(("key_down", self.VK_UP), self.col.calls, "最大化绝不发 ↑ 键码")


class TestOperateSendMessage(_OpenBase):
    """【统一发消息】用户 2026-06-23 真机指正"找到好友对话窗口了，但是没有给好友发信息"——进了对话框、
    却只按了几记空回车、一个字没打，对方啥也没收到。修法＝把"打字＋回车"焊成一个原子动作 send_message。
    端到端验：有人在场一调即真发「先打字、再回车」对的步骤；空 / 纯空白正文当场拒、collector 零调用（连回车都不发）；
    正文含密钥当场拒、零调用；给了输入框坐标先点一下聚焦作兜底；聊天软件前台仍套防风控档；同一句反复发触发群发提醒。"""

    def test_send_message_no_point_fires(self):
        out = self._fire(action="send_message", text="你好呀")
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls, [
            ("type_text", "你好呀"),
            ("key_down", self.VK_ENTER), ("key_up", self.VK_ENTER),
            ("wait", cinput._ENTER_SETTLE),
        ])

    def test_send_message_with_point_clicks_input_first(self):
        out = self._fire(action="send_message", text="你好呀", x=400, y=1500)
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls, [
            ("move", 400, 1500),
            ("mouse_down", "left"), ("mouse_up", "left"),
            ("wait", cinput._CLICK_SETTLE),
            ("type_text", "你好呀"),
            ("key_down", self.VK_ENTER), ("key_up", self.VK_ENTER),
            ("wait", cinput._ENTER_SETTLE),
        ])

    def test_send_message_types_before_enter(self):
        # 核心铁律端到端：真发的步骤里，打字必在回车之前——杜绝"光按空回车发空"那个真机坑。
        self._fire(action="send_message", text="在吗")
        calls = self.col.calls
        self.assertIn(("type_text", "在吗"), calls)
        i_type = calls.index(("type_text", "在吗"))
        i_enter = calls.index(("key_down", self.VK_ENTER))
        self.assertLess(i_type, i_enter, "打字必须在回车之前")

    def test_send_message_alias_send_reply_fires(self):
        out = self._fire(action="send_reply", text="收到")
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls, [
            ("type_text", "收到"),
            ("key_down", self.VK_ENTER), ("key_up", self.VK_ENTER),
            ("wait", cinput._ENTER_SETTLE),
        ])

    def test_send_message_empty_refused_zero_calls(self):
        # 空正文 → 当场拒、绝不发空，collector 一调都没有（连一记回车都不按）。
        out = self._call(action="send_message", text="")
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("空消息", txt)
        self.assertEqual(self.col.calls, [], "空正文绝不真按、连回车都不发")

    def test_send_message_whitespace_refused_zero_calls(self):
        out = self._call(action="send_message", text="   \n\t ")
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("空消息", txt)
        self.assertEqual(self.col.calls, [], "纯空白正文也算空、绝不真按")

    def test_send_message_secret_text_refused_zero_calls(self):
        out = self._call(action="send_message", text="sk-abcdEFGH1234567890ijkl")
        txt = out if isinstance(out, str) else out.get("text", "")
        self.assertIn("不能", txt)
        self.assertEqual(self.col.calls, [], "正文含密钥绝不发出去")

    def test_send_message_on_im_front_humanizes_and_fires(self):
        # 前台是企业微信（聊天软件）→ 真发套 "im" 防风控档；底层步骤仍是「打字→回车」那一串。
        self._cscreen.list_windows = lambda: [_win(0, 0, "企业微信", [0, 0, 1200, 900], "WXWork.exe")]
        out = self._fire(action="send_message", text="你好呀")
        self.assertIn("已完成", out)
        self.assertEqual(self.sink_profiles, ["im"], "聊天软件前台 → 真发套 im 防风控档")
        self.assertEqual(self.col.calls, [
            ("type_text", "你好呀"),
            ("key_down", self.VK_ENTER), ("key_up", self.VK_ENTER),
            ("wait", cinput._ENTER_SETTLE),
        ])

    def test_send_message_multiline_soft_newline_e2e(self):
        # 端到端：多行正文 → 行间真发 Shift+Enter 软换行、只有结尾一记真回车发送（绝不把一条话劈成几条乱发）。
        out = self._fire(action="send_message", text="第一行\n第二行")
        self.assertIn("已完成", out)
        self.assertEqual(self.col.calls, [
            ("type_text", "第一行"),
            ("key_down", self.VK_SHIFT), ("key_down", self.VK_ENTER),
            ("key_up", self.VK_ENTER), ("key_up", self.VK_SHIFT),
            ("type_text", "第二行"),
            ("key_down", self.VK_ENTER), ("key_up", self.VK_ENTER),
            ("wait", cinput._ENTER_SETTLE),
        ])
        real = [i for i, c in enumerate(self.col.calls)
                if c == ("key_down", self.VK_ENTER) and (i == 0 or self.col.calls[i - 1] != ("key_down", self.VK_SHIFT))]
        self.assertEqual(len(real), 1, "多行也只有结尾一记真回车发送")

    def test_send_message_repeated_warns_group_send(self):
        # 钉死防风控接线没因换走 send_message 而漏判群发：同一句反复用 send_message 发 → 第 4 次带「风控提醒·群发」。
        cgov.set_clock(lambda: 1000.0)
        self._cscreen.list_windows = lambda: [_win(0, 0, "客户群 - 微信", [0, 0, 1200, 900], "WeChat.exe")]
        MSG = "买课程，今天最后一天优惠"
        results = [self._call(action="send_message", text=MSG) for _ in range(4)]
        self.assertNotIn("风控提醒", results[0], "头一次发绝不误报群发")
        self.assertIn("风控提醒", results[3], "同一句反复用 send_message 发到阈值也要提醒")
        self.assertIn("群发", results[3])
        self.assertIn("已完成", results[3], "提醒归提醒、动作照做（绝不硬拦）")


class TestOperateFullConversationRound(_OpenBase):
    """【用户的一整轮·持续对话 端到端 composing 门禁】把四个「统一动作」按他口述真实流程串成一整轮走通——
    open_app(企业微信)→maximize_window→open_chat(好友)→send_message(...)——再连发不同内容的多轮。
    逐 macro 的精确键序各自门禁已钉死；这里**只验它们 composing 成一整轮**（跨 macro 不写死任何 settle 常量＝不脆）：
      ① 一整轮四调每环都回「已完成」（任一环报错 / 被拦立刻红灯，证四 macro 串起来无交叉态污染）；
      ② 跨 macro 相对顺序缺一不可：开软件等窗口浮现 → 进聊天 Ctrl+F 聚焦搜索框 → 打好友名 → 打正文 → 回车发出；
      ③ send_message 焊成原子：每条正文紧跟一记发送回车（绝不空回车先把半截发出去）；
      ④ 持续多轮不同内容绝不被跨动作治理台误判群发拦下（用户「我不暂停、一直对话下去」）；
      ⑤ 聊天软件前台时整轮全程套防风控拟人化档（im）。全程零外设。"""

    def setUp(self):
        super().setUp()
        # 模拟「企业微信已在前台」：进聊天 / 发消息这些在对话框里的步骤才走防风控拟人化档（与用户真机一致）。
        self._cscreen.list_windows = lambda: [_win(0, 0, "企业微信", [0, 0, 2560, 1600], "WXWork.exe")]

    def test_one_full_round_composes_in_order(self):
        # 一整轮四调每环都要回「已完成」——任一环报错 / 被拦都立刻红灯（证四 macro 能串成一轮、不互相踩）。
        for label, kw in (("开软件", dict(action="open_app", text="企业微信")),
                          ("最大化", dict(action="maximize_window")),
                          ("进好友对话", dict(action="open_chat", text="王升鑫")),
                          ("发一句", dict(action="send_message", text="你好，在吗？"))):
            self.assertIn("已完成", self._fire(**kw), "「%s」这一环必须回「已完成」、不能报错或被拦" % label)
        c = self.col.calls
        # 跨 macro 相对先后（专验 composing·不写死 settle 常量）：
        i_launch = c.index(("wait_window", "企业微信", cinput._LAUNCH_TIMEOUT))  # open_app 回车后有限轮询等窗口浮现
        i_ctrlf = c.index(("key_down", self.VK_F))                              # open_chat 的 Ctrl+F 聚焦搜索框
        i_name = c.index(("type_text", "王升鑫"))                                # 打好友名
        i_msg = c.index(("type_text", "你好，在吗？"))                           # 打正文
        i_send = c.index(("key_down", self.VK_ENTER), i_msg)                    # 正文之后那记发送回车
        self.assertTrue(i_launch < i_ctrlf < i_name < i_msg < i_send,
                        "一整轮缺一不可、顺序固定：等窗口浮现→进聊天聚焦→打好友名→打正文→回车发出")
        # ③ 正文紧跟发送回车＝send_message 原子性（正文与那记回车之间绝不插别的键入）。
        self.assertEqual(c[i_msg + 1], ("key_down", self.VK_ENTER), "正文打完必须紧跟发送回车（原子·绝不空回车）")
        self.assertEqual(c[i_send + 1], ("key_up", self.VK_ENTER))

    def test_sustained_rounds_not_throttled_and_humanized(self):
        # ④⑤ 持续多轮不同内容：每轮都真发出去、不被误判群发拦下；聊天软件前台全程套防风控拟人化档。
        lines = ["你好", "在吗", "方便聊聊吗", "晚点电话你"]
        for line in lines:
            out = self._fire(action="send_message", text=line)
            self.assertIn("已完成", out, "持续多轮、每轮都该真发出去")
            self.assertNotIn("风控提醒", out, "不同内容的持续多轮绝不被误判群发拦下")
        typed = [x[1] for x in self.col.calls if x[0] == "type_text"]
        self.assertEqual(typed, lines, "四轮不同正文一条没少、顺序一致")
        self.assertTrue(self.sink_profiles and all(p == "im" for p in self.sink_profiles),
                        "聊天软件前台时整轮全程套防风控拟人化档（im）")


# ============== T162·失败出口带结构化 error 信号（假成功判定按真实证据、不按"命令发出去了"） ==============
class TestOperateFailureSignals(_Base):
    """失败出口一律回 {"text": …, "side": {"error": True}}——对话模型只看 text＝观感零变化；
    RPA 回放据 side.error 判**失败**，绝不让「这一步没做成：…」这种非空错误文本被 success_check 的
    not_empty 误判成成功（8 步全绿、实际零动作·2026-08-16 真机教训同款）。
    成功路（「已完成…」）与干净收工（「就到这里」）照旧是纯字符串——这条也有反向哨兵钉着。"""

    def _side(self, out):
        return out.get("side", {}) if isinstance(out, dict) else {}

    def _text(self, out):
        return out if isinstance(out, str) else out.get("text", "")

    def test_blocked_action_carries_error_side(self):
        # 被安全闸拒（前台是银行类应用）→「这一步没法执行：…」必须带 error。
        self._cscreen.list_windows = lambda: [_win(0, 0, "中国银行 网上银行", [0, 0, 2560, 1600], "bank.exe")]
        out = self._call(action="click", x=500, y=300)
        self.assertTrue(self._side(out).get("error"))
        self.assertIn("没法执行", self._text(out))

    def test_wrong_door_readonly_action_carries_error_side(self):
        # 只读动作走错门 →「这是个不需要动手的动作」必须带 error（它确实什么也没做）。
        out = self._call(action="observe")
        self.assertTrue(self._side(out).get("error"))
        self.assertIn("observe_screen", self._text(out))

    def test_not_done_exit_carries_error_side(self):
        # 真发后端把这一步做失败了（sink 抛错被 cexec 收成 ok=False）→「这一步没做成：…」必须带 error。
        class _Boom(cexec.CollectorSink):
            def move(self, x, y):
                raise RuntimeError("驱动炸了")
        boom = _Boom()
        tools._operate_sink = lambda humanize=None, **k: boom
        out = self._call(action="click", x=500, y=300)
        self.assertTrue(self._side(out).get("error"), "没做成必须带 error 信号，绝不被 not_empty 判成成功")
        self.assertIn("没做成", self._text(out))

    def test_fire_raising_carries_error_side(self):
        # 连真发后端都取不到 / 整个 fire 抛了 →「真按时出错…」同样必须带 error。
        def _boom_sink(humanize=None, **k):
            raise RuntimeError("取不到真发后端")
        tools._operate_sink = _boom_sink
        out = self._call(action="click", x=500, y=300)
        self.assertTrue(self._side(out).get("error"))
        self.assertIn("真按时出错", self._text(out))

    def test_stopped_midway_carries_error_side(self):
        # 执行到一半被急停打断 → 也是失败（动作没做成），必须带 error。
        class _StopMidway(cexec.CollectorSink):
            def move(self, x, y):
                super().move(x, y)
                csafety.request_stop("用户中途点了停止")
        tools._operate_sink = lambda humanize=None, **k: _StopMidway()
        out = self._call(action="click", x=500, y=300)
        self.assertTrue(self._side(out).get("error"))
        self.assertIn("紧急停止", self._text(out))

    def test_success_still_plain_string(self):
        # 反向哨兵：成功路照旧是纯文字、观感零变化（对话里绝不因本卡多出任何结构）。
        out = self._call(action="click", x=500, y=300)
        self.assertIsInstance(out, str, "成功路照旧是纯文字")
        self.assertIn("已完成", out)

    def test_done_exit_still_plain_string(self):
        # 干净收工不是失败——绝不带 error（带了就会让 RPA 把「做完了」判成失败）。
        out = self._call(action="done")
        self.assertIsInstance(out, str)
        self.assertIn("到这里", out)


class TestOperateLongMessageFiresCompletely(_OpenBase):
    """T162 命门·端到端：长消息不该被步数上限腰斩（长度和步数是两码事）。
    改前 60 行正文 = 299 步 > 200 上限 → 字打了一半、结尾那记回车根本没按、消息卡在输入框里。"""

    def setUp(self):
        super().setUp()
        # 前台换成聊天软件：走的正是真机那条路（防风控档 + 发消息宏）。
        self._cscreen.list_windows = lambda: [_win(0, 0, "王升鑫 - 企业微信", [0, 0, 1200, 900], "WXWork.exe")]

    def test_120_line_message_sends_completely(self):
        body = "\n".join("第%d行内容" % i for i in range(1, 121))
        out = self._fire(action="send_message", text=body)
        self.assertIn("已完成", out)
        typed = [c for c in self.col.calls if c[0] == "type_text"]
        self.assertEqual(len(typed), 120, "120 行每一行都要真打进去（改前只发到第 200 步就腰斩）")
        real = [i for i, c in enumerate(self.col.calls)
                if c == ("key_down", self.VK_ENTER) and (i == 0 or self.col.calls[i - 1] != ("key_down", self.VK_SHIFT))]
        self.assertEqual(len(real), 1, "结尾恰 1 记真回车——消息发出去了，且没被劈成多条")
        # 软换行真发到系统的键序逐字节没变：119 个换行 → 119 组 Shift↓ 回车↓↑ Shift↑。
        self.assertEqual(self.col.calls.count(("key_down", self.VK_SHIFT)), 119)
        self.assertEqual(self.col.calls.count(("key_up", self.VK_SHIFT)), 119)

    def test_default_cap_still_guards_non_plan_sequences(self):
        # 铁律 0 复核：只在**这个调用点**按本份计划长度放宽，执行层默认 200 步防失控上限一个字没改。
        s = cexec.CollectorSink()
        r = cexec.run_steps([("move", (i, i)) for i in range(300)], sink=s)
        self.assertFalse(r["ok"])
        self.assertEqual(r["fired"], 200, "非计划序列照旧被默认 200 步上限夹住")


if __name__ == "__main__":
    unittest.main()
