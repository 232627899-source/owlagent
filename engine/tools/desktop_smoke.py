# -*- coding: utf-8 -*-
"""操作电脑·真机自测：自己开一个小窗口，只在这个窗口里真点、真打字、真截屏，核对每一样是不是真的生效。

用引擎自己的 Python 在 engine 目录里运行 tools/desktop_smoke.py：
    macOS：  先给启动它的程序开「辅助功能」「录屏」「输入监控」权限。
    Linux：  在 X11 桌面里运行；没有桌面的机器可以套一层虚拟桌面：xvfb-run -s "-screen 0 1280x800x24" <上面那条命令>
             （虚拟桌面里请加环境变量 OWLAGENT_DESKTOP_SESSION=x11）

动手前每一步都先确认最前面的就是自己这个窗口，不是就立刻停。运行期间请不要动鼠标键盘，全程约 15 秒。
退出码：0 全部通过；1 有没通过的；3 这台电脑现在操作不了（会说明原因）。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

TITLE = "OwlAgent 桌面自测窗口"
COLOR = (51, 102, 204)
TEXT = "Hello A1! 你好，世界"


def window(state_path: str) -> None:
    """子进程：一个色块（数点击、拖拽、滚轮）加一个输入框，把收到的一切写进文件。"""
    import tkinter as tk
    root = tk.Tk()
    root.title(TITLE)
    root.geometry("520x320+220+160")
    pad = tk.Canvas(root, bg="#%02x%02x%02x" % COLOR, height=200, highlightthickness=0)
    pad.pack(fill="both", expand=True)
    box = tk.Entry(root, font=("", 16))
    box.pack(fill="x", padx=12, pady=12)
    st = {"left": 0, "right": 0, "double": 0, "drag": 0, "wheel": 0, "keys": []}

    def bump(k, n=1):
        st[k] += n
    pad.bind("<Button-1>", lambda e: bump("left"))
    pad.bind("<Double-Button-1>", lambda e: bump("double"))
    for b in ("<Button-2>", "<Button-3>") if sys.platform == "darwin" else ("<Button-3>",):
        pad.bind(b, lambda e: bump("right"))
    pad.bind("<B1-Motion>", lambda e: bump("drag"))
    pad.bind("<MouseWheel>", lambda e: bump("wheel", 1 if e.delta > 0 else -1))
    pad.bind("<Button-4>", lambda e: bump("wheel"))
    pad.bind("<Button-5>", lambda e: bump("wheel", -1))
    root.bind("<Key>", lambda e: st["keys"].append(e.keysym))

    def save():
        st.update(text=box.get(), w=root.winfo_width(),
                  pad=[pad.winfo_rootx() + pad.winfo_width() // 2, pad.winfo_rooty() + pad.winfo_height() // 2],
                  box=[box.winfo_rootx() + box.winfo_width() // 2, box.winfo_rooty() + box.winfo_height() // 2])
        tmp = state_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(st, f)
        os.replace(tmp, state_path)
        root.after(50, save)
    root.after(200, save)
    root.after(60_000, root.destroy)          # 主进程万一没了，窗口最多留一分钟
    root.mainloop()


class Smoke:
    def __init__(self, state_path):
        from owlagent_engine import cexec, cinput, csafety, cscreen, desktop_port
        self.cexec, self.cinput, self.cscreen, self.port = cexec, cinput, cscreen, desktop_port
        csafety.reset_stop()
        self.path, self.failed = state_path, []

    def state(self):
        time.sleep(0.35)
        with open(self.path, encoding="utf-8") as f:
            return json.load(f)

    def check(self, name, ok, detail=""):
        print(("通过  " if ok else "没通过 ") + name + ("" if ok else "：" + str(detail)), flush=True)
        if not ok:
            self.failed.append(name)

    def do(self, steps):
        """真发一组步骤。发之前先确认前台就是自己的窗口，免得点到用户别的窗口上。"""
        r = self.cexec.run_steps([("ensure_foreground", TITLE), *steps], sink=self.cexec.real_sink())
        if not r["ok"]:
            raise RuntimeError(r["error"])

    def act(self, action, **params):
        plan = self.cinput.plan_action(action, params)
        if not plan["ok"]:
            raise RuntimeError(plan["error"])
        self.do(plan["steps"])

    def run(self):
        for _ in range(60):
            if os.path.exists(self.path):
                break
            time.sleep(0.1)
        wins = [w for w in self.cscreen.list_windows() if TITLE in w["title"]]
        self.check("窗口列表里有自测窗口", len(wins) == 1, self.cscreen.windows_to_text(self.cscreen.list_windows(), self.cscreen.windows_problem()))
        r = self.cexec.run_steps([("focus_window", TITLE)], sink=self.cexec.real_sink())
        self.check("切到最前面", r["ok"], r["error"])
        if not r["ok"]:
            return
        s = self.state()
        self.act("click", point=s["pad"])
        self.check("左键单击", self.state()["left"] == 1, self.state())
        time.sleep(0.6)
        self.act("double_click", point=s["pad"])
        self.check("双击", self.state()["double"] == 1, self.state())
        self.act("right_click", point=s["pad"])
        self.check("右键", self.state()["right"] == 1, self.state())
        self.act("scroll", point=s["pad"], direction="up", amount=2)
        self.check("滚轮向上", self.state()["wheel"] > 0, self.state())
        x, y = s["pad"]
        self.act("drag", **{"from": [x - 80, y], "to": [x + 80, y + 10]})
        self.check("拖拽", self.state()["drag"] >= 3, self.state())

        self.do([("move", s["box"]), *self.cinput.plan_click(), ("type_text", TEXT)])
        self.check("打字（中英文、大写、符号）", self.state()["text"] == TEXT, repr(self.state()["text"]))
        self.act("key", keys="end")
        self.act("key", keys="backspace")
        self.check("End 与退格", self.state()["text"] == TEXT[:-1], repr(self.state()["text"]))
        self.act("key", keys="shift+home")
        self.act("key", keys="del")
        self.check("Shift+Home 选中再删除", self.state()["text"] == "", repr(self.state()["text"]))

        shot = self.cscreen.capture_screen()
        bounds = self.cscreen.virtual_screen_bounds()
        self.check("截屏尺寸和坐标同一把尺", shot["ok"] and tuple(shot["size"]) == tuple(bounds[2:]), shot["error"] or (shot["size"], bounds))
        if shot["ok"]:
            px = shot["image"].convert("RGB").getpixel((x - bounds[0] - 60, y - bounds[1] - 40))
            self.check("图上的位置就是屏幕上的位置", all(abs(a - b) < 40 for a, b in zip(px, COLOR)), px)

        self.panic()
        self.recorder(s)
        before = self.state()["w"]
        self.do([("maximize_window", None)])
        time.sleep(0.5)
        self.check("最大化", self.state()["w"] > before, (before, self.state()["w"]))
        el = self.port.native().elements(wins[0]["hwnd"]) if self.port.native() else ([], "")
        print("参考  认控件：%d 个%s（这个自测窗口本身不提供控件信息，数量为 0 不算没通过）" % (len(el[0]), "，" + el[1] if el[1] else ""))

    def panic(self):
        from owlagent_engine import chotkey
        hits = []
        h = chotkey.install_panic_hotkey(lambda: hits.append(1))
        try:
            if not h.ok:
                self.check("全局急停热键", False, h.reason)
                return
            time.sleep(0.2)
            self.act("key", keys="ctrl+alt+esc")
            time.sleep(0.4)
            self.check("全局急停热键", hits == [1], hits)
        finally:
            h.uninstall()

    def recorder(self, s):
        why = self.port.native().record_problem() if self.port.native() else ""
        if why:
            self.check("录制", False, why)
            return
        src = self.port.native().make_recorder_source()
        src.start()
        try:
            time.sleep(0.2)
            src.poll()
            self.do([("move", s["box"]), *self.cinput.plan_click()])
            self.act("key", keys="a")
            self.act("key", keys="shift+left")
            time.sleep(0.3)
            evs = src.poll()
        finally:
            src.stop()
        got = [(e.get("button") or e.get("name"), e.get("mods")) for e in evs]
        self.check("录制点击、按键、组合键", [g[0] for g in got] == ["left", "a", "left"] and got[-1][1] == ["shift"], got)


def main() -> int:
    from owlagent_engine import desktop_port
    st = desktop_port.status()
    print("系统 %s，会话 %s" % (st["platform"], st["session"]))
    if desktop_port.platform_key() == "win":
        print("Windows 上请用产品本身验证，这个脚本只管 macOS 和 Linux。")
        return 3
    if not st["ready"]["act"]["ok"]:
        print("现在操作不了：" + st["ready"]["act"]["reason"])
        return 3
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "state.json")
        # 随包的 Python 不带 tkinter，开窗口要另找一个带的
        child = subprocess.Popen([os.environ.get("OWL_SMOKE_WINDOW_PYTHON") or sys.executable, os.path.abspath(__file__), "--window", path])
        smoke = Smoke(path)
        try:
            smoke.run()
        except Exception as e:  # noqa: BLE001 中途失败也要把窗口关掉、把结果说清楚
            smoke.check("中途停下", False, e)
        finally:
            child.terminate()
            child.wait(5)
    print("全部通过" if not smoke.failed else "没通过 %d 项：%s" % (len(smoke.failed), "、".join(smoke.failed)))
    return 1 if smoke.failed else 0


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--window":
        window(sys.argv[2])
    else:
        sys.exit(main())
