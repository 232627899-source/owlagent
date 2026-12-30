# -*- coding: utf-8 -*-
"""操作电脑测试共用的小工具：把「当前是哪个系统」固定下来，免得同一条用例在不同电脑上跑出不同结果。"""
from owlagent_engine import cscreen, desktop_port, tools


def pin_platform(key):
    """返回 (setUpModule, tearDownModule)：整个测试文件都按 key（win / mac / linux）判平台，
    同时不去读这台电脑真实的前台窗口、输入焦点和别的虚拟桌面上的窗口。"""
    saved = {}

    def set_up():
        saved.update(key=desktop_port.platform_key, fg=cscreen.foreground_window, ff=tools._focused_field, od=cscreen.other_desktop_windows)
        desktop_port.platform_key = lambda: key
        cscreen.foreground_window = lambda: {}
        cscreen.other_desktop_windows = lambda: []
        tools._focused_field = lambda: {"password": False, "secret_label": False, "known": True}

    def tear_down():
        desktop_port.platform_key = saved["key"]
        cscreen.foreground_window = saved["fg"]
        cscreen.other_desktop_windows = saved["od"]
        tools._focused_field = saved["ff"]

    return set_up, tear_down
