# -*- coding: utf-8 -*-
"""录制转换智能升级·网址类操作：URL 形态识别表 / 窗口浏览器特征 / 升级配对 / 规范化 / IME 互斥 / 质量分联动。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.rpa import recorder  # noqa: E402

EDGE = "百度一下 - Microsoft Edge"
CHROME = "新标签页 - Google Chrome"
NOTEPAD = "无标题 - 记事本"


def _desk_input(value, window, **kw):
    return recorder.make_event("input", target={"window": window}, value=value, window=window, **kw)


def _desk_enter(window, **kw):
    return recorder.make_event("hotkey", target={"window": window}, value="enter", window=window, **kw)


class TestUrlShape(unittest.TestCase):
    def test_legal_urls_recognized(self):
        legal = [
            "www.baidu.com", "baidu.com", "https://www.baidu.com", "http://example.org/path",
            "baidu.com/abc", "news.sina.com.cn", "https://a.b.io/x?y=1", "shop.taobao.com",
            "sub.domain.co.uk/p", "www.gov.cn",
        ]
        for v in legal:
            self.assertTrue(recorder.normalize_url_like(v), f"合法网址应识别：{v}")

    def test_doubtful_shapes_rejected(self):
        illegal = [
            "hello",                 # 无点号
            "www baidu com",         # 含空格
            "baidu.unknownext",      # TLD 不在常见表
            "a.b",                   # 单字符 TLD 不在表
            "www.baidu.com 试试",     # 含空格
            "http://",               # 空主机
            "",                      # 空串
            "localhost",             # 无点号
            "192.168.1.1",           # 纯数字点串（IP）·TLD 不在表
            "foo.bar",               # bar 不在常见表
        ]
        for v in illegal:
            self.assertEqual(recorder.normalize_url_like(v), "", f"存疑形态应拒绝：{v!r}")

    def test_url_normalization(self):
        self.assertEqual(recorder.normalize_url_like("www.baidu.com"), "https://www.baidu.com")
        self.assertEqual(recorder.normalize_url_like("baidu.com/abc"), "https://baidu.com/abc")
        self.assertEqual(recorder.normalize_url_like("http://example.org"), "http://example.org")
        self.assertEqual(recorder.normalize_url_like("https://x.cn"), "https://x.cn")


class TestBrowserWindowHint(unittest.TestCase):
    def test_browser_windows(self):
        for w in ["百度一下 - Microsoft Edge", "新标签页 - Google Chrome", "示例页面",
                  "XX浏览器", "chrome 窗口"]:
            self.assertTrue(recorder.is_browser_window(w), f"应判为浏览器窗口：{w}")

    def test_non_browser_windows(self):
        for w in ["无标题 - 记事本", "文档1 - Word", "", "计算器"]:
            self.assertFalse(recorder.is_browser_window(w), f"不应判为浏览器窗口：{w!r}")


class TestUrlUpgrade(unittest.TestCase):
    def test_type_url_enter_upgrades_to_navigate(self):
        steps = recorder.events_to_dsl_steps([_desk_input("www.baidu.com", EDGE), _desk_enter(EDGE)])
        self.assertEqual(len(steps), 1)
        s = steps[0]
        self.assertEqual(s["kind"], "browser.navigate")
        self.assertEqual(s["params"]["url"], "https://www.baidu.com")
        self.assertNotIn("locator", s)
        self.assertIn("智能识别", s.get("note", ""))  # 注记保留原文——前端据此亮 🌐 徽章

    def test_ime_typing_never_upgraded(self):
        # 输入法开着时录到的是按键流（可能是拼音）——哪怕形态像网址也绝不升级
        ev = _desk_input("www.baidu.com", EDGE)
        ev["ime"] = True
        steps = recorder.events_to_dsl_steps([ev, _desk_enter(EDGE)])
        self.assertEqual([s["kind"] for s in steps], ["desktop.type", "desktop.hotkey"])
        self.assertTrue(steps[0]["params"].get("ime"))

    def test_notepad_window_never_upgraded(self):
        steps = recorder.events_to_dsl_steps([_desk_input("www.baidu.com", NOTEPAD), _desk_enter(NOTEPAD)])
        self.assertEqual([s["kind"] for s in steps], ["desktop.type", "desktop.hotkey"])

    def test_different_windows_not_upgraded(self):
        steps = recorder.events_to_dsl_steps([_desk_input("www.baidu.com", EDGE), _desk_enter(NOTEPAD)])
        self.assertEqual([s["kind"] for s in steps], ["desktop.type", "desktop.hotkey"])

    def test_doubtful_url_not_upgraded(self):
        for v in ["hello", "foo.bar", "www baidu com"]:
            steps = recorder.events_to_dsl_steps([_desk_input(v, EDGE), _desk_enter(EDGE)])
            self.assertEqual([s["kind"] for s in steps], ["desktop.type", "desktop.hotkey"],
                             f"存疑形态不升级：{v}")

    def test_no_enter_not_upgraded(self):
        steps = recorder.events_to_dsl_steps([_desk_input("www.baidu.com", EDGE)])
        self.assertEqual(steps[0]["kind"], "desktop.type")

    def test_non_enter_hotkey_not_upgraded(self):
        hk = recorder.make_event("hotkey", target={"window": EDGE}, value="ctrl+a", window=EDGE)
        steps = recorder.events_to_dsl_steps([_desk_input("www.baidu.com", EDGE), hk])
        self.assertEqual([s["kind"] for s in steps], ["desktop.type", "desktop.hotkey"])

    def test_empty_window_not_upgraded(self):
        ev = recorder.make_event("input", target={"x": 10, "y": 20}, value="www.baidu.com")
        hk = recorder.make_event("hotkey", target={"x": 10, "y": 20}, value="enter")
        steps = recorder.events_to_dsl_steps([ev, hk])
        self.assertEqual([s["kind"] for s in steps], ["desktop.type", "desktop.hotkey"])

    def test_full_pipeline_mixed_events(self):
        # 真机混合：点一下 → 地址栏输网址+回车（升级）→ 输入法打字（留桌面）→ 普通打字（留桌面）
        events = [
            recorder.make_event("click", target={"x": 100, "y": 50, "window": EDGE}, window=EDGE),
            _desk_input("baidu.com", EDGE),
            _desk_enter(EDGE),
        ]
        ime_ev = _desk_input("nihao ", EDGE)
        ime_ev["ime"] = True
        events += [ime_ev, _desk_input("hello", NOTEPAD)]
        flow = recorder.create_flow_from_recording(events, "混合流程")
        kinds = [s["kind"] for s in flow["steps"]]
        self.assertEqual(kinds, ["desktop.click", "browser.navigate", "desktop.type", "desktop.type"])
        nav = flow["steps"][1]
        self.assertEqual(nav["params"]["url"], "https://baidu.com")
        self.assertTrue(flow["steps"][2]["params"].get("ime"))
        self.assertEqual(flow["steps"][3]["params"]["value"], "hello")


class TestQualityScoreLinkage(unittest.TestCase):
    def test_upgraded_navigate_scores_as_stable(self):
        # 升级步按稳定定位器计分：纯 navigate 流程满分
        steps = [{"kind": "browser.navigate", "params": {"url": "https://www.baidu.com"}}]
        self.assertEqual(recorder.recording_quality_score(steps), 1.0)

    def test_upgrade_improves_flow_score(self):
        raw = [_desk_input("www.baidu.com", EDGE), _desk_enter(EDGE)]
        upgraded = recorder.create_flow_from_recording(raw)["recording_metadata"]["quality_score"]
        # 若不升级，两步桌面步无定位器（input 无坐标）——分数显著更低
        self.assertGreaterEqual(upgraded, 0.8)
        self.assertEqual(recorder.quality_label(upgraded), "green")


if __name__ == "__main__":
    unittest.main()
