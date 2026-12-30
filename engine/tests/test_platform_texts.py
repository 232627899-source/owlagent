# -*- coding: utf-8 -*-
"""提示词与工具说明按当前系统如实写。三个系统各起一个进程、把「这是什么系统」换掉再载入，比对模型真正看到的文字：
  · macOS / Linux：不出现只有 Windows 才有的命令、盘符示例；说清系统、外壳、路径写法；
  · Windows：没有新加的那几句，原有写法都在；
  · 同一个系统里稳定段每次都一样（提示缓存靠它）。"""
import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

ENGINE_DIR = str(Path(__file__).resolve().parent.parent)
_DUMP = r"""
import json, sys
from owlagent_engine import platforminfo as p
kind = sys.argv[1]
p.system = lambda: kind
p.has_desktop = lambda: True
from owlagent_engine import tools as T, prompt as P
def clean(o):
    if isinstance(o, dict): return {k: clean(v) for k, v in o.items() if not callable(v)}
    if isinstance(o, (list, tuple)): return [clean(x) for x in o]
    return o if isinstance(o, (str, int, float, bool, type(None))) else ""
def parts(names, **kw): return P.build_system_prompt_parts(exposed_tools=names, caller_system="角色", **kw)[0]
few, desk = {"read_file", "run_command"}, {"run_command", "operate_computer"}
sys.stdout.reconfigure(encoding="utf-8")
print(json.dumps({"tools": clean(T.TOOLS), "legacy": parts(None), "adaptive": parts(few, prompt_profile="adaptive"),
                  "again": parts(few, prompt_profile="adaptive", memory_block="别的记忆"), "desk": parts(desk, prompt_profile="adaptive"),
                  "fast": parts(few, prompt_profile="adaptive", fast_lane=True), "tray": T._TRAY_OVERFLOW_HINT,
                  "cutout": T.TOOLS["cutout_batch"]["execute"]({})}, ensure_ascii=False))
"""


class TestTextsPerSystem(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.seen = {}
        for kind in ("windows", "macos", "linux"):
            r = subprocess.run([sys.executable, "-c", _DUMP, kind], cwd=ENGINE_DIR, capture_output=True, timeout=120)
            if r.returncode:
                raise AssertionError(r.stderr.decode("utf-8", "replace")[-2000:])
            cls.seen[kind] = json.loads(r.stdout.decode("utf-8").strip().splitlines()[-1])

    def _command(self, kind):
        spec = self.seen[kind]["tools"]["run_command"]
        return spec["description"] + spec["parameters"]["properties"]["command"]["description"]

    def test_mac_and_linux_never_see_windows_only_instructions(self):
        for kind in ("macos", "linux"):
            blob = json.dumps(self.seen[kind], ensure_ascii=False)
            for word in ("findstr", "由 cmd 执行", "写 py ", "C:\\\\Users", "D:\\\\", "「D:/", "C 盘"):
                self.assertNotIn(word, blob, kind)

    def test_mac_and_linux_are_told_what_they_run_on(self):
        for kind, name, home in (("macos", "macOS", "/Users/"), ("linux", "Linux", "/home/")):
            for key in ("legacy", "adaptive"):
                text = self.seen[kind][key]
                self.assertIn("【这台电脑】" + name, text)
                self.assertIn(home, text)
            self.assertIn("这台电脑是 " + name, self._command(kind))
            self.assertIn("可以写多行", self._command(kind))
            self.assertIn("聊天正文整理不了", self.seen[kind]["tools"]["organize_chat_records"]["description"])
            self.assertIn(home, self.seen[kind]["tools"]["list_dir"]["description"])

    def test_desktop_mapping_lives_in_desktop_tools_only(self):
        # 桌面上的对应关系只跟着「操作电脑」那几件工具走（desktop_wording），没带这些工具的对话不为它多花字数
        self.assertNotIn("程序坞", self.seen["macos"]["adaptive"])
        self.assertIn("菜单栏图标", self.seen["macos"]["tools"]["list_windows"]["description"])
        self.assertIn("Command", self.seen["macos"]["tools"]["operate_computer"]["description"])
        self.assertIn("任务栏", self.seen["windows"]["tools"]["list_windows"]["description"])

    def test_windows_keeps_its_own_wording(self):
        win = self.seen["windows"]
        for key in ("legacy", "adaptive", "desk"):
            self.assertNotIn("【这台电脑】", win[key])
        for want in ("Windows 上由 cmd 执行、不是 PowerShell", "*.xls 也列出 .xlsx", 'findstr /i /e ".xls"', "写 py 或它的完整路径",
                     "`dir`（Windows；其他系统用 `ls`）", "改系统设置（注册表、服务、计划任务、防火墙、账号）"):
            self.assertIn(want, self._command("windows"))
        self.assertIn("∧", win["tray"])
        self.assertNotIn("聊天正文整理不了", win["tools"]["organize_chat_records"]["description"])

    def test_wechat_text_is_never_promised_where_it_cannot_be_read(self):
        for kind in ("macos", "linux"):
            seen = self.seen[kind]
            for text in (seen["legacy"], seen["tools"]["organize_chat_records"]["description"]):
                self.assertNotIn("微信开着**", text, kind)
                self.assertNotIn("必须调用 `organize_chat_records`", text, kind)
                self.assertNotIn("导出成文件", text, "微信电脑版没有这个功能")
                self.assertIn("复制出来", text)
            self.assertIn("这台电脑读不到微信聊天正文", seen["legacy"])
            self.assertIn("企业微信／钉钉／飞书的聊天记录在哪个系统上都还没接入", seen["legacy"])
            self.assertIn("编造聊天内容来糊弄", seen["legacy"], "不许编造这条三个系统都要在")
        win = self.seen["windows"]
        self.assertIn("**必须调用 `organize_chat_records`**", win["legacy"])
        self.assertIn("**整理要本机微信开着**：调用前先跟用户说一句", win["legacy"])
        self.assertIn("要本机**微信开着**", win["tools"]["organize_chat_records"]["description"])

    def test_path_wording_and_examples_match_the_system(self):
        self.assertIn("；盘符路径、项目里的相对网页路径", self.seen["windows"]["legacy"])
        self.assertIn("C:\\...\\项目\\assets", self.seen["windows"]["cutout"])
        for kind, home in (("macos", "/Users/"), ("linux", "/home/")):
            self.assertIn("；/ 或 ~/ 开头的完整路径、项目里的相对网页路径", self.seen[kind]["legacy"])
            self.assertIn("（如 " + home, self.seen[kind]["cutout"])

    def test_stable_part_does_not_move_with_the_conversation(self):
        for kind, seen in self.seen.items():
            self.assertEqual(seen["adaptive"], seen["again"], kind)
            self.assertLess(len(seen["fast"]), 1100, "直答那一路不背这些：没有工具可用")
            self.assertNotIn("【这台电脑】", seen["fast"])


class TestMessagesPerSystem(unittest.TestCase):
    """缺组件、没权限、危险快捷键这几类回话：Mac / Linux 上没有「一键配置」，也没有 Win 键。"""

    def test_missing_media_component(self):
        from owlagent_engine import music_timing, toolpaths, video_framing, videoqa
        broken = {"b64": "不是视频"}
        lost = mock.patch("owlagent_engine.screencut._ffmpeg_bin", side_effect=FileNotFoundError("ffmpeg"))
        with mock.patch.object(toolpaths, "WINDOWS", True), lost:
            self.assertTrue(music_timing.finish({"b64": "QQ=="}, 5, True)[1].endswith("请从一键配置包安装「音视频处理」，无需重新生成。"))
            self.assertEqual(video_framing.finish(broken, 5)[1], "构图复核未完成，已保留原片。请检查一键配置包中的「音视频处理」组件。")
        if sys.platform == "win32":
            return
        with mock.patch.object(toolpaths, "WINDOWS", False), lost:
            said = music_timing.finish({"b64": "QQ=="}, 5, True)[1]
            self.assertIn("install-optional.mjs", said)
            self.assertNotIn("。，", said)
            with mock.patch.object(videoqa, "ffmpeg_tools_usable", return_value=False):
                self.assertIn("install-optional.mjs", video_framing.finish(broken, 5)[1])
            with mock.patch.object(videoqa, "ffmpeg_tools_usable", return_value=True):
                self.assertNotIn("安装", video_framing.finish(broken, 5)[1], "组件好好的，别叫人去装")

    def test_one_click_setup_is_only_mentioned_to_windows(self):
        for file in sorted(Path(ENGINE_DIR, "owlagent_engine").rglob("*.py")):
            lines = file.read_text("utf-8").split("\n")
            for i, line in enumerate(lines):
                if "一键配置" in line and not line.lstrip().startswith("#"):
                    near = "\n".join(lines[max(0, i - 4):i + 1])
                    self.assertRegex(near, r"install_hint\(|require_kernel\(|WINDOWS|os\.name", f"{file.name}:{i + 1} 没分系统")

    def test_permission_denied(self):
        from owlagent_engine import cmdtools
        for name, want, never in (("nt", "关掉占用它的程序", "chmod"), ("posix", "chmod +x", "占着")):
            with mock.patch.object(cmdtools.os, "name", name):
                notes = [n for n in cmdtools._cmd_err_notes("", "bash: ./a.sh: Permission denied") if "没有权限" in n[0]]
            self.assertEqual(len(notes), 1, name)
            self.assertIn(want, notes[0][0])
            self.assertNotIn(never, "".join(notes[0]))

    def test_blocked_shortcut_reason(self):
        from owlagent_engine import csafety
        for keys in ("win+l", "super+r", "meta+x"):
            blocked, why = csafety.is_blocked_hotkey(keys, "mac")
            self.assertTrue(blocked, "换了说法，拦还是要拦")
            self.assertRegex(why, "^这是危险快捷键，按安全红线不予执行：Mac 上没有 Win 键.*请直接写 cmd\\+字母。$")
            self.assertFalse(csafety.is_blocked_hotkey("cmd+" + keys[-1], "mac")[0], "说了能这么写，就得真放行")
            self.assertIn("Win+", csafety.is_blocked_hotkey(keys, "win")[1])
        self.assertIn("锁屏（Control+Command+Q）", csafety.is_blocked_hotkey("ctrl+win+q", "mac")[1])


if __name__ == "__main__":
    unittest.main()
