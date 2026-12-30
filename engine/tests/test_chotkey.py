# -*- coding: utf-8 -*-
"""篇19 操作电脑·全局急停热键（chotkey）门禁——脱机确定性测监听循环与优雅降级。

真 Win32 绑定（RegisterHotKey/GetMessage）另由真机冒烟验；这里注入一个**假 api**（用队列确定性投递消息），
把监听循环的契约钉死：① 按下热键 → 回调被调；② 注册失败 → ok=False 优雅降级；③ 回调抛错 → 循环不死、后续按下仍处理；
④ 拆除幂等且必 UnregisterHotKey；⑤ api 任何方法抛错 → install 绝不抛、返回「没装上」；⑥ 默认组合文案与对外引用保持同步。
"""
import queue
import threading
import unittest

from owlagent_engine import chotkey


class _FakeAPI:
    """假 Win32 原语：用 queue 把「按下」「退出」确定性投给监听线程，无需真热键、无时序抖动。"""

    def __init__(self, register_ok=True):
        self.q = queue.Queue()
        self._register_ok = register_ok
        self.registered = False
        self.unregistered = False
        self.queue_ensured = False
        self.tid = 4242

    def current_thread_id(self):
        return self.tid

    def ensure_queue(self):
        self.queue_ensured = True

    def register_hotkey(self):
        self.registered = True
        return self._register_ok

    def get_message(self):
        return self.q.get()  # 阻塞取一条：(WM_HOTKEY, id) 或 None=退出

    def unregister_hotkey(self):
        self.unregistered = True

    def post_quit(self, tid):
        self.q.put(None)

    # —— 测试辅助：合成一次「按下」 ——
    def press(self):
        self.q.put((chotkey._WM_HOTKEY, chotkey._HOTKEY_ID))


class TestPanicHotkey(unittest.TestCase):
    def test_press_triggers_callback_and_clean_uninstall(self):
        fired = threading.Event()
        api = _FakeAPI()
        h = chotkey.install_panic_hotkey(lambda: fired.set(), api=api)
        self.assertTrue(h.ok, "假 api 注册成功 → 应 ok")
        self.assertTrue(api.queue_ensured, "进循环前应先逼出消息队列（防 PostThreadMessage 竞态丢 WM_QUIT）")
        self.assertTrue(api.registered)
        api.press()
        self.assertTrue(fired.wait(2.0), "按下热键应触发回调")
        h.uninstall()
        self.assertTrue(api.unregistered, "拆除必 UnregisterHotKey，绝不把系统级热键泄漏到回合外")

    def test_register_fail_degrades_gracefully(self):
        api = _FakeAPI(register_ok=False)
        h = chotkey.install_panic_hotkey(lambda: None, api=api)
        self.assertFalse(h.ok, "注册失败（如组合被占用）→ ok=False，绝不抛")
        h.uninstall()  # 不抛即可

    def test_callback_exception_does_not_kill_loop(self):
        got = []
        done = threading.Event()

        def boom():
            got.append(1)
            if len(got) >= 2:
                done.set()
            raise RuntimeError("回调里炸一下")

        api = _FakeAPI()
        h = chotkey.install_panic_hotkey(boom, api=api)
        api.press()
        api.press()
        self.assertTrue(done.wait(2.0), "回调抛错后监听循环必须继续、第二次按下仍被处理")
        h.uninstall()
        self.assertTrue(api.unregistered)

    def test_uninstall_is_idempotent(self):
        api = _FakeAPI()
        h = chotkey.install_panic_hotkey(lambda: None, api=api)
        h.uninstall()
        h.uninstall()  # 第二次不抛、不重复动作
        self.assertTrue(api.unregistered)

    def test_install_never_throws_even_if_api_raises(self):
        class _BoomAPI:
            def current_thread_id(self):
                raise RuntimeError("x")

            def ensure_queue(self):
                raise RuntimeError("x")

            def register_hotkey(self):
                raise RuntimeError("x")

            def get_message(self):
                return None

            def unregister_hotkey(self):
                pass

            def post_quit(self, tid):
                pass

        h = chotkey.install_panic_hotkey(lambda: None, api=_BoomAPI())
        self.assertFalse(h.ok, "api 抛错 → 优雅降级成「没装上」，主路绝不被可选保险栓拖垮")
        h.uninstall()  # 不抛

    def test_combo_text_stays_documented(self):
        # 确认卡片/提示文案都引用 PANIC_COMBO_TEXT；改了默认组合这条会提醒同步话术。
        self.assertEqual(chotkey.PANIC_COMBO_TEXT, "Ctrl+Alt+Esc")


if __name__ == "__main__":
    unittest.main()
