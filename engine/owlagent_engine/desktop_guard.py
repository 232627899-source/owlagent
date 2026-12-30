# -*- coding: utf-8 -*-
"""操作电脑·动手期间的两道保险（desktop_guard）：全局急停热键 + 进程退出时松开按键。

对话和 RPA 回放共用这一处安装——以前只有对话会装，RPA 回放跑飞时按急停没有反应。
"""
from __future__ import annotations

from . import chotkey, csafety


def arm(notify=None):
    """动手之前调一次；返回句柄（用完 `.uninstall()`），绝不抛、绝不拖垮主路。

    notify(文字)：热键没装上、或者只能旁听时，用来告诉用户「这次按热键停不了 / 可能不灵，请点网页上的停止」。
    以前没装上也没人说，确认卡照样写着「随时按 Ctrl+Alt+Esc 急停」，真出事时按了没反应。"""
    from . import cli_chat

    def pressed():
        # ① 先竖急停旗——真按路径（crun 闸三 + cexec 逐步查停）和 RPA 的步间检查下一关即收手。
        csafety.request_stop(f"你按下了全局急停热键（{chotkey.combo_text()}），已立刻收手。")
        # ② 再把「还按着没放」的修饰键 / 鼠标键全松开。用户一脚踩死时往往正卡在「Ctrl 已按下、主键还没敲」
        #    或「左键按着正在拖」中间：不放手的话急停之后 Ctrl 一直粘着，比没停还危险。
        cli_chat._release_pressed_keys()

    try:
        handle = chotkey.install_panic_hotkey(pressed)
    except Exception:  # noqa: BLE001 急停热键是可选保险，装不上也绝不拖垮主路
        handle = None
    try:
        cli_chat._arm_release_atexit()
    except Exception:  # noqa: BLE001 装不上也绝不影响上面那颗已装好的急停热键
        pass
    if notify is not None and handle is not None and (not handle.ok or handle.note):
        try:
            notify("提醒：" + chotkey.panic_hint() + "。")
        except Exception:  # noqa: BLE001
            pass
    return handle


def needs_desktop(steps) -> bool:
    """流程里有没有会动鼠标键盘的步骤（没有就不必装热键）。"""
    for s in steps or []:
        if not isinstance(s, dict):
            continue
        params = s.get("params") if isinstance(s.get("params"), dict) else {}
        if str(s.get("kind") or "").startswith("desktop.") or s.get("kind") == "subprocess.call" \
                or params.get("tool") == "operate_computer":
            return True
    return False
