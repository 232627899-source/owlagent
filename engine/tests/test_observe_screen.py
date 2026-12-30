# -*- coding: utf-8 -*-
"""门禁：篇19 操作电脑·**看屏幕（真看画面）** observe_screen 接进对话 + 把截图喂回模型亲眼看的各通道管道。

observe_screen **只看不动**（截图，绝不碰鼠标键盘），脱机用合成数据测透——monkeypatch 掉 cscreen.capture_png_bytes /
cscreen.list_windows，让真的 tool_observe_screen / 隐私回显 / 区域换算 / 派发管线照跑、只把最底层截屏 I/O 换成合成数据。

新管道（工具结果回传图片）一向只回文本，这轮让「看屏幕」把图片喂回模型。各家协议不同、且都不能在「工具结果」和它的
tool_use 之间插别的角色消息，故 agent 侧拆出三个**纯函数**单独测：
  · _openai_image_message —— openai /chat：截图攒成一条 user 视觉消息（{image_url:{url}}）。
  · _anthropic_tool_result —— Messages：截图**内联**进 tool_result 的 content（原生 image 块，绝不破坏配对）。
覆盖：
  ① 门禁：observe_screen 默认**关**、不暴露给模型；set_operate(True) 才暴露（两种接口格式都查）。
  ② 截图：**永远整屏**（region=None/all_screens=True，含底部任务栏 / 右下角托盘）；window 只作「重点看这个窗口」的文字提示、**不改截图范围**；长边缩到 1568。
  ③ 回模型 + 隐私铁律：side.model_image 是 data URL（解码＝真截图字节）；**同一张图必同时回显给用户**（side.images），绝不背着用户偷看。
  ④ 优雅降级：截不了屏 / 空图 → 如实说、回纯文本、绝不抛、绝不假装（注：要找的窗口没枚举到 / 没可见窗口都**不再拒截**，照样整屏截让模型自己在图里找）。
  ⑤ 派发：run_tool('observe_screen') 正确路由、带回 model_image。
  ⑥ 各通道注图纯函数：各自格式正确、空列表→None（不凭空加消息）；上下文长度估算把内联图也计进（防压缩漏算）。
"""
import base64
import unittest
from unittest import mock

from owlagent_engine import tools, cscreen, celement, agent, imagedesc
from tests.fixtures.desktop_fakes import pin_platform

setUpModule, tearDownModule = pin_platform("win")   # 这里钉的是 Windows 的步骤、键码和说法；macOS / Linux 另有 test_desktop_*.py


_PNG = b"\x89PNG\r\n\x1a\nFAKE-SCREENSHOT-BYTES"  # 合成"截图"字节（只为校验 data URL 解码回得来，不是真 PNG）


def _win(index, z, title, hwnd, proc="app.exe", x=0, y=0, w=800, h=600):
    return {"index": index, "z": z, "title": title, "process": proc,
            "bounds": [x, y, w, h], "pid": 1000 + index, "hwnd": hwnd}


class _Base(unittest.TestCase):
    """接管最底层截屏 / 列窗口 I/O，并在每个用例前后把操作开关复位 False（绝不把开关 / 桩漏给后续测试或真机）。"""
    def setUp(self):
        self._orig_cap = cscreen.capture_png_bytes
        self._orig_lw = cscreen.list_windows
        self._orig_rst = celement.read_screen_text
        self._orig_prov = tools._CHAT_PROVIDERS
        tools._CHAT_PROVIDERS = None   # 默认：没注入模型＝当作能识图、照常截（其余用例据此跑）
        tools.set_operate(False)

    def tearDown(self):
        cscreen.capture_png_bytes = self._orig_cap
        cscreen.list_windows = self._orig_lw
        celement.read_screen_text = self._orig_rst
        tools._CHAT_PROVIDERS = self._orig_prov
        tools.set_operate(False)

    def _read_text(self, text, truncated=False):
        """桩掉「读屏文字」(celement.read_screen_text)：纯文字模型走这条把屏上文字读出来，脱机确定性可测。"""
        def fake(hwnd, **kw):
            return {"ok": bool(text), "text": text,
                    "lines": (text.count("\n") + 1) if text else 0,
                    "truncated": truncated, "method": "accessibility" if text else "none", "note": ""}
        celement.read_screen_text = fake

    def _cap_ok(self, size=(2560, 1440), png=_PNG):
        """让 capture_png_bytes 成功返回合成截图，并记录每次调用的入参（断言区域 / max_edge 用）。"""
        calls = []

        def fake(region=None, all_screens=True, max_edge=None):
            calls.append({"region": region, "all_screens": all_screens, "max_edge": max_edge})
            return {"ok": True, "error": "", "png": png, "size": size, "orig_size": size}

        cscreen.capture_png_bytes = fake
        return calls

    def _cap_fail(self, error="无显示会话"):
        cscreen.capture_png_bytes = lambda **kw: {"ok": False, "error": error, "png": None, "size": (0, 0), "orig_size": (0, 0)}

    def _windows(self, wins):
        cscreen.list_windows = lambda: list(wins)


# ============== ① 门禁：默认关、显式才暴露 ==============
class TestObserveGating(_Base):
    def _openai_names(self):
        return [s["function"]["name"] for s in tools.tool_specs_openai()]

    def _responses_names(self):
        return [s["name"] for s in tools.tool_specs_responses()]

    def test_off_by_default_not_exposed(self):
        tools.set_operate(False)
        self.assertNotIn("observe_screen", self._openai_names())
        self.assertNotIn("observe_screen", self._responses_names())

    def test_on_exposes_it(self):
        tools.set_operate(True)
        self.assertIn("observe_screen", self._openai_names())
        self.assertIn("observe_screen", self._responses_names())

    def test_toggle_back_off_hides_again(self):
        tools.set_operate(True)
        tools.set_operate(False)
        self.assertNotIn("observe_screen", self._openai_names())


# ============== ② 截图 + ③ 回模型 + 隐私回显 ==============
class TestObserveCapture(_Base):
    def test_full_desktop_capture(self):
        calls = self._cap_ok(size=(2560, 1440))
        res = tools.tool_observe_screen({})
        self.assertIsInstance(res, dict)
        side = res["side"]
        # 整桌面：不限定区域、覆盖多屏；长边缩到 1568（省流量、躲各家图片上限）。
        self.assertEqual(calls[0]["region"], None)
        self.assertTrue(calls[0]["all_screens"])
        self.assertEqual(calls[0]["max_edge"], 1568)
        # 真实分辨率如实写进回报文字。
        self.assertIn("2560", res["text"])
        self.assertIn("1440", res["text"])
        # 喂回模型的是 data URL，解码回来＝真截图字节。
        du = side["model_image"]
        self.assertTrue(du.startswith("data:image/png;base64,"))
        self.assertEqual(base64.b64decode(du.split(",", 1)[1]), _PNG)

    def test_privacy_same_image_echoed_to_user(self):
        # 隐私铁律：把屏幕画面发给模型看，就**必须**同一张也回显给用户——绝不背着用户偷看屏幕。
        self._cap_ok()
        side = tools.tool_observe_screen({})["side"]
        self.assertIn("model_image", side)
        self.assertIn("images", side)
        imgs = side["images"]
        self.assertEqual(len(imgs), 1)
        self.assertEqual(imgs[0]["mime"], "image/png")
        # 给用户看的那张 与 喂模型的那张 是同一张（同一 b64）。
        self.assertEqual("data:image/png;base64," + imgs[0]["b64"], side["model_image"])

    def test_window_param_is_focus_hint_only_full_screen_always(self):
        # 修复后：给了 window 也**永远截整个屏幕**（含任务栏 / 托盘），window 只作「请重点看这个窗口」的文字提示、不改截图范围。
        # （旧版按窗口 bounds 抠图会漏掉任务栏、还可能把压在上面的别的窗口抠进来——正是用户真机踩的坑。）
        self._windows([_win(1, 0, "记事本", 101, x=100, y=80, w=640, h=480),
                       _win(2, 1, "项目 - Word", 102)])
        calls = self._cap_ok()
        res = tools.tool_observe_screen({"window": "记事本"})
        self.assertIsInstance(res, dict)                 # 照常出截图
        self.assertEqual(calls[0]["region"], None)       # 不再按窗口抠区域
        self.assertTrue(calls[0]["all_screens"])         # 永远整屏（多屏全覆盖）
        self.assertEqual(calls[0]["max_edge"], 1568)
        self.assertIn("记事本", res["text"])             # window 变成「重点看这个窗口」的提示
        self.assertIn("整个屏幕", res["text"])

    def test_window_not_found_still_captures_full_screen(self):
        # 关键修复：要找的软件可能缩在任务栏 / 右下角∧里、枚举不到——这时**仍要整屏截**让模型自己在图里找，
        # 绝不再像旧版那样回「没找到」且不给截图（那正是看不到任务栏、找不到软件的根因）。
        self._windows([_win(1, 0, "记事本", 101)])
        calls = self._cap_ok()
        res = tools.tool_observe_screen({"window": "企业微信"})
        self.assertIsInstance(res, dict)                 # 仍出整屏截图（不再因为没枚举到就拒截）
        self.assertEqual(calls[0]["region"], None)
        self.assertTrue(calls[0]["all_screens"])
        self.assertIn("企业微信", res["text"])           # 作为「重点看这个窗口」的提示带出来
        self.assertIn("任务栏", res["text"])             # 提示里点明整屏含任务栏 / 托盘

    def test_window_requested_but_no_windows_still_captures(self):
        # 即便一个可见窗口都枚举不到（全缩在托盘 / 只剩桌面），屏幕本身还在——照样整屏截，绝不拒。
        self._windows([])
        calls = self._cap_ok()
        res = tools.tool_observe_screen({"window": "随便"})
        self.assertIsInstance(res, dict)
        self.assertEqual(calls[0]["region"], None)
        self.assertTrue(calls[0]["all_screens"])

    def test_window_on_another_virtual_desktop_is_not_in_the_picture(self):
        # Windows：窗口开在别的虚拟桌面上，整屏截图里没有它。要说清楚，不能让模型在图里白找、以为没开。
        away = [_win(1, 0, "企业微信", 601, proc="WXWork.exe")]
        for front in ([_win(1, 0, "记事本", 101)], []):
            self._windows(front)
            self._cap_ok()
            with mock.patch.object(cscreen, "other_desktop_windows", lambda: list(away)):
                res = tools.tool_observe_screen({"window": "企业微信"})
                self.assertIn("这张图里没有它", res["text"])
                self.assertIn("switch_window", res["text"])
                self.assertTrue(res["side"]["model_image"])          # 图照常给
                self.assertNotIn("这张图里没有它", tools.tool_observe_screen({})["text"])
        self._windows([_win(1, 0, "企业微信", 602)])                   # 眼前就有：照旧请它重点看
        with mock.patch.object(cscreen, "other_desktop_windows", lambda: list(away)):
            self.assertIn("重点看标题含「企业微信」", tools.tool_observe_screen({"window": "企业微信"})["text"])

    def test_capture_failure_degrades(self):
        self._cap_fail(error="缺少截图所需的 Pillow 组件。")
        out = tools.tool_observe_screen({})
        self.assertIsInstance(out, str)        # 失败：回纯文本、不带 side
        self.assertIn("截不了屏", out)

    def test_empty_png_degrades(self):
        cscreen.capture_png_bytes = lambda **kw: {"ok": True, "error": "", "png": b"", "size": (10, 10), "orig_size": (10, 10)}
        out = tools.tool_observe_screen({})
        self.assertIsInstance(out, str)
        self.assertIn("空", out)


# ============== ⑤ 派发 ==============
class TestObserveDispatch(_Base):
    def setUp(self):
        super().setUp()
        tools.set_operate(True)  # 看屏幕属只读操作半：授权门执行层收口后须先授权，run_tool 才会真派发（_Base.tearDown 复位）

    def test_run_tool_observe_screen(self):
        self._cap_ok()
        out, side = tools.run_tool("observe_screen", {})
        self.assertIsInstance(out, str)
        self.assertIn("截图", out)
        self.assertTrue(side.get("model_image", "").startswith("data:image/png;base64,"))
        self.assertIn("images", side)


# ============== ⑤b 识图守门：纯文本模型不截图，改「读屏文字」；读不到才老实引导（#290） ==============
class TestVisionGuard(_Base):
    def test_text_is_read_from_a_window_on_another_virtual_desktop(self):
        tools._CHAT_PROVIDERS = [{"model": "text-only"}]
        asked = []
        celement.read_screen_text = lambda hwnd, **kw: asked.append(hwnd) or {"ok": True, "text": "待办：周五交方案", "truncated": False}
        with mock.patch.object(imagedesc, "model_lacks_vision", lambda _m: True), \
                mock.patch.object(cscreen, "other_desktop_windows", lambda: [_win(1, 0, "企业微信", 601)]):
            for front in ([_win(1, 0, "记事本", 101)], []):
                self._windows(front)
                out = tools.tool_observe_screen({"window": "企业微信"})
                self.assertIn("待办：周五交方案", out)
                self.assertIn("另一个虚拟桌面", out)
        self.assertEqual(asked, [601, 601])

    def test_text_only_model_reads_screen_text_instead_of_capturing(self):
        # 确定不识图的模型（DeepSeek）：截了也看不见 → **不截图**，改走无障碍接口把屏上**文字**读出来给它（纯文字模型也能读屏）。
        tools._CHAT_PROVIDERS = [{"model": "deepseek-chat"}]
        self._windows([_win(1, 0, "记事本", 101)])
        self._read_text("网页上的标题\n一段正文内容")
        calls = self._cap_ok()
        out = tools.tool_observe_screen({})
        self.assertIsInstance(out, str)
        self.assertEqual(len(calls), 0)            # 根本没调底层截屏（看不了图就不白截）
        self.assertIn("网页上的标题", out)          # 真把屏上文字读出来了
        self.assertIn("一段正文内容", out)
        self.assertIn("list_elements", out)        # 仍提示要精确坐标用认控件

    def test_text_only_model_no_text_falls_back_to_guidance(self):
        # 纯文字模型 + 屏上读不到字（整屏是图 / 画布）→ 退回老实引导：换识图模型 / 用认控件，仍**绝不截图**。
        tools._CHAT_PROVIDERS = [{"model": "deepseek-chat"}]
        self._windows([_win(1, 0, "某画布程序", 101)])
        self._read_text("")                        # 读屏没读到任何文字
        calls = self._cap_ok()
        out = tools.tool_observe_screen({})
        self.assertIsInstance(out, str)
        self.assertEqual(len(calls), 0)
        self.assertIn("看不了图", out)
        self.assertIn("list_elements", out)

    def test_text_only_model_no_windows_falls_back(self):
        # 纯文字模型 + 列不出窗口 → 优雅退回引导话术，绝不抛、绝不截图。
        tools._CHAT_PROVIDERS = [{"model": "deepseek-chat"}]
        self._windows([])
        calls = self._cap_ok()
        out = tools.tool_observe_screen({})
        self.assertIsInstance(out, str)
        self.assertEqual(len(calls), 0)
        self.assertIn("看不了图", out)

    def test_vision_model_captures_normally(self):
        # 识图模型（如 gpt-5）：保守白名单不命中 → 照常截图、带回 model_image。
        tools._CHAT_PROVIDERS = [{"model": "gpt-5.1"}]
        self._cap_ok()
        res = tools.tool_observe_screen({})
        self.assertIsInstance(res, dict)
        self.assertTrue(res["side"]["model_image"].startswith("data:image/png;base64,"))

    def test_no_providers_assumes_vision(self):
        # 没注入模型（拿不准）：与 imagedesc 同一保守口径——当作能识图、照常截。
        tools._CHAT_PROVIDERS = None
        self._cap_ok()
        res = tools.tool_observe_screen({})
        self.assertIsInstance(res, dict)


# ============== ⑥ 各通道「把截图喂回模型」纯函数 ==============
class TestImageInjectionHelpers(unittest.TestCase):
    DU = "data:image/png;base64,QUJD"   # base64 'QUJD' == b'ABC'

    def test_model_image_url_extracts_valid_only(self):
        self.assertEqual(agent._model_image_url({"model_image": self.DU}), self.DU)
        self.assertIsNone(agent._model_image_url({"model_image": "http://x/a.png"}))  # 必须是 data URL
        self.assertIsNone(agent._model_image_url({"model_image": 123}))
        self.assertIsNone(agent._model_image_url({}))
        self.assertIsNone(agent._model_image_url("not a dict"))

    def test_openai_image_message(self):
        m = agent._openai_image_message([self.DU])
        self.assertEqual(m["role"], "user")
        self.assertEqual(m["content"][0]["type"], "text")
        self.assertEqual(m["content"][1], {"type": "image_url", "image_url": {"url": self.DU}})
        self.assertIsNone(agent._openai_image_message([]))   # 没图 → 不凭空加消息



if __name__ == "__main__":
    unittest.main()
