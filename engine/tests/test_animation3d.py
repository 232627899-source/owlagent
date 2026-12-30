"""示例三维动画插件·行为门禁（2026-11-20）。

不依赖这台机器上真的带没带三维动画组件：每条用例都在临时目录里**显式造一个小的「生成程序」**（约定与真程序一致：
app/jsfilm.py 的 run_args + app/jsf/common.py 的那几个位置常量），经真的引导器、真的子进程跑。钉住的事：
  · 引导器只改「数据位置」，程序 / 密钥 / 再起的自己三件事各归各位；程序版本对不上时明说；
  · 片子落在后端下发的工作目录里，随包程序所在的文件夹一个字节不写；产出交到对话工作区里；
  · 语音密钥只在要配音的那一步给，且只以程序自己认的名字出现在那一个子进程里；
  · 「三维动画格式」的每一项都真的变成命令行上的开关；
  · 改脚本要开放运行命令且有人值守；没开放运行命令的对话不执行被动过手脚的脚本；路径跳不出文件夹；
  · 没带组件、工作目录不合规时如实说，不假装能做。
"""
import base64
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from owlagent_engine import animation3d, animation3dfs, fsafety, tools

LAUNCHER = animation3d.PLUGIN_ROOT / "launcher.py"

FAKE_COMMON = '''
import os, sys
APP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROOT = os.path.dirname(APP)
FILMS = os.path.join(ROOT, "影片")
OUTPUT = os.path.join(ROOT, "输出")
LOGS = os.path.join(ROOT, "日志")
FFMPEG = "ffmpeg-in-bundle"
FFPROBE = "ffprobe-in-bundle"
WHISPER = "listen-in-bundle"
KEY_VAR = "FIXTURE_SPEECH_KEY"


def py_cmd(args):
    return [sys.executable, "-B", "-X", "utf8"] + list(args)
'''

FAKE_DRIVER = '''
import json, os, subprocess, sys
from jsf import common as C


def _write(path, data=b"x" * 64):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


def run_args(argv):
    print("ARGV " + json.dumps(argv, ensure_ascii=False))
    with open(os.path.join(C.ROOT, "runs.txt"), "a", encoding="utf-8") as f:
        f.write(" ".join(argv) + "\\n")
    print("ROOT " + C.ROOT)
    print("FFMPEG " + C.FFMPEG)
    print("LISTEN " + C.WHISPER)
    print("KEY " + ("yes:" + os.environ[C.KEY_VAR] if os.environ.get(C.KEY_VAR) else "no"))
    print("RAWKEY " + ("yes" if os.environ.get("OWL_A3D_SPEECH_KEY") else "no"))
    print("PYLIB_ADD " + os.environ.get("JS_PYLIB_ADD", "-"))
    cmd = argv[0] if argv else ""
    if cmd == "new":
        d = os.path.join(C.FILMS, argv[2])
        _write(os.path.join(d, "film.json"), json.dumps({"id": argv[1], "name": argv[2]}, ensure_ascii=False).encode("utf-8"))
        _write(os.path.join(d, "film.py"), b"print('scene')\\n")
        _write(os.path.join(d, "text.json"), b'{"lines": ["a"]}')
    elif cmd == "pack" and argv[1] == "new":
        code = argv[argv.index("--code") + 1]
        d = os.path.join(C.ROOT, "资料包", code)
        _write(os.path.join(d, "产品.json"), json.dumps({"型号": code, "模型": {"路线": "模板"}}, ensure_ascii=False).encode("utf-8"))
    elif cmd == "pack" and argv[1] == "sheet":
        pack = os.path.join(C.ROOT, "资料包", argv[2])
        _write(os.path.join(pack, "work", "out", "1_CAD图", "外形图.dxf"))
        _write(os.path.join(pack, "work", "out", "2_二维图", "外形图.pdf"))
        _write(os.path.join(pack, "work", "out", "2_二维图", "外形图.png"))
    elif cmd == "pack" and argv[1] == "deliver":
        _write(os.path.join(C.ROOT, "资料包", argv[2], "输出", "资料_20260101", "参数表.pdf"), b"p" * 99)
    elif cmd == "pack" and argv[1] == "film":
        name = argv[2] + "产品展示"
        film = os.path.join(C.FILMS, name)
        _write(os.path.join(film, "film.json"), json.dumps({"id": "show", "name": name}, ensure_ascii=False).encode("utf-8"))
        _write(os.path.join(film, "work", "preview_cn.mp4"), b"v" * 40)
        if "all" in argv and "--yes" in argv:
            # 真程序的样子：制作文件夹里一份、交付文件夹里起好名字的一份、资料包里再拷一份，三份内容相同
            out = os.path.join(C.OUTPUT, name + "_20260101")
            _write(os.path.join(film, "work", "film_cn.mp4"), b"F" * 80)
            _write(os.path.join(film, "work", "keyframes", "cn", "01_外形尺寸.jpg"), b"K" * 30)
            _write(os.path.join(out, name + ".mp4"), b"F" * 80)
            _write(os.path.join(out, "关键画面", "01_外形尺寸.jpg"), b"K" * 30)
            _write(os.path.join(out, "说明.txt"), b"t" * 20)
            _write(os.path.join(C.ROOT, "资料包", argv[2], "work", "out", "5_三维动画", name + ".mp4"), b"F" * 80)
    elif cmd == "pack" and argv[1] == "render":
        pack = os.path.join(C.ROOT, "资料包", argv[2])
        _write(os.path.join(pack, "work", "out", "3_效果图", "前侧视角.jpg"))
        _write(os.path.join(pack, "work", "out", "3_效果图", "透明背景PNG", "前侧视角.png"))
        _write(os.path.join(pack, "work", "render", "v0.png"))
        _write(os.path.join(pack, "素材", "参考照片.jpg"))
    elif cmd == "preview":
        _write(os.path.join(C.FILMS, argv[1], "work", "preview_cn.mp4"))
        _write(os.path.join(C.FILMS, argv[1], "work", "preview_frames", "p_0001.png"))
        _write(os.path.join(C.FILMS, argv[1], "out", "qa_report.txt"))
    elif cmd == "deliver":
        out = os.path.join(C.OUTPUT, argv[1] + "_20260101")
        _write(os.path.join(out, "成片.mp4"))
        _write(os.path.join(out, "配音稿.txt"))
        for i in range(9):
            _write(os.path.join(out, "关键画面", "k%d.jpg" % i), b"k" * (10 + i))
    elif cmd == "nested":
        return subprocess.call(C.py_cmd([os.path.join(C.APP, "jsfilm.py"), "echo"]), env=dict(os.environ))
    elif cmd == "fail":
        print("没做成：示例失败。")
        print("怎么办：照这句话处理。")
        return 1
    elif cmd == "doctor":
        print("  示例组件                 有")
        print("  渲染内核 版本 9.9；能用的显卡：测试显卡 A")
        print("结果：齐全。")
    return 0
'''


def _load_launcher():
    spec = importlib.util.spec_from_file_location("owl_a3d_launcher_under_test", LAUNCHER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _Common:
    """引导器要改的那个「位置模块」的替身：只有约定里的名字。"""

    def __init__(self, home):
        self.APP = os.path.join(home, "app")
        self.ROOT = home
        self.FILMS = os.path.join(home, "影片")
        self.OUTPUT = os.path.join(home, "输出")
        self.LOGS = os.path.join(home, "日志")
        self.FFMPEG, self.FFPROBE, self.WHISPER = "f", "p", "w"
        self.KEY_VAR = "FIXTURE_SPEECH_KEY"
        self.calls = []

    def py_cmd(self, args):
        self.calls.append(list(args))
        return ["PY"] + list(args)


class TestLauncherRedirect(unittest.TestCase):
    def setUp(self):
        self.launcher = _load_launcher()

    def test_scene_marks_do_not_rewrite_blender_schema(self):
        home = Path("animation") / "应用程序"
        data = Path("animation") / "工作目录" / "用户数据"
        with mock.patch.object(os.path, "expanduser", return_value=str(Path("profiles") / "animation")):
            marks = self.launcher.scene_path_marks(home, data)
        self.assertIn(os.path.abspath(data).encode("utf-8"), marks)
        self.assertIn(b"//..\\", marks)
        for text in (b"animation_flag", b"pie_animation_timeout", b"//animation.blend"):
            self.assertFalse(any(mark in text for mark in marks))

    def test_only_data_places_move_and_key_changes_name(self):
        common = _Common(r"C:\bundle")
        environ = {"OWL_A3D_FFMPEG": r"D:\ff\ffmpeg.exe", "OWL_A3D_SPEECH_KEY": " sk-123 ", "OTHER": "1"}
        missing = self.launcher.redirect(common, r"D:\data\u1", environ, r"C:\owl\launcher.py")
        self.assertEqual(missing, [])
        self.assertEqual(common.ROOT, r"D:\data\u1")
        self.assertEqual(common.FILMS, os.path.join(r"D:\data\u1", "影片"))
        self.assertEqual(common.OUTPUT, os.path.join(r"D:\data\u1", "输出"))
        self.assertEqual(common.LOGS, os.path.join(r"D:\data\u1", "日志"))
        self.assertEqual(common.APP, os.path.join(r"C:\bundle", "app"), "程序的位置不许动")
        self.assertEqual(common.FFMPEG, r"D:\ff\ffmpeg.exe")
        self.assertEqual((common.FFPROBE, common.WHISPER), ("p", "w"), "没给覆盖值的保持程序自己的")
        self.assertNotIn("OWL_A3D_SPEECH_KEY", environ, "密钥必须立刻从通用名字上取走——否则程序起的每个子进程都会带着它")
        self.assertEqual(environ["FIXTURE_SPEECH_KEY"], "sk-123")
        self.assertEqual(environ["OTHER"], "1")

    def test_self_invocation_goes_through_launcher_others_untouched(self):
        common = _Common(r"C:\bundle")
        self.launcher.redirect(common, r"D:\data", {}, r"C:\owl\launcher.py")
        driver = os.path.join(r"C:\bundle", "app", "jsfilm.py")
        self.assertEqual(common.py_cmd([driver, "render", "u"]), ["PY", r"C:\owl\launcher.py", "render", "u"])
        if os.name == "nt":
            self.assertEqual(common.py_cmd([driver.upper(), "x"])[1], r"C:\owl\launcher.py", "大小写不同的同一个文件也要认出来")
        other = os.path.join(r"C:\bundle", "lib", "kit", "voice.py")
        self.assertEqual(common.py_cmd([other, "--lang", "cn"]), ["PY", other, "--lang", "cn"])
        self.assertEqual(common.py_cmd([]), ["PY"])

    def test_same_program_reached_by_another_path_still_goes_through_launcher(self):
        """macOS 的 /tmp 就是 /private/tmp 的链接，盘也常常不分大小写：同一个文件换种写法也要认出来，别的文件不能误认。"""
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp) / "Bundle" / "app"
            app.mkdir(parents=True)
            for name in ("jsfilm.py", "other.py"):
                (app / name).write_text("", encoding="utf-8")
            alias = Path(tmp) / "alias"
            try:
                alias.symlink_to(app, target_is_directory=True)
            except OSError as exc:
                if os.name != "nt":
                    self.skipTest("这个系统账号不能建链接")
                if getattr(exc, "winerror", None) != 1314:
                    raise
                import _winapi
                import stat
                _winapi.CreateJunction(str(app), str(alias))
                self.assertEqual(alias.lstat().st_reparse_tag, stat.IO_REPARSE_TAG_MOUNT_POINT)
            else:
                self.assertTrue(alias.is_symlink())
            self.assertTrue(alias.samefile(app))
            common = _Common(str(app.parent))
            self.launcher.redirect(common, tmp, {}, "L")
            self.assertEqual(common.py_cmd([str(alias / "jsfilm.py"), "render"]), ["PY", "L", "render"])
            self.assertEqual(common.py_cmd([str(alias / "other.py")]), ["PY", str(alias / "other.py")])
            shouted = Path(tmp) / "BUNDLE" / "APP" / "JSFILM.PY"
            self.assertEqual(common.py_cmd([str(shouted), "x"])[1] == "L", shouted.exists(), "盘不分大小写时要认出来，分大小写时那是另一个文件")

    def test_kernel_python_and_library_places_can_be_handed_over(self):
        """生成程序里写死的是 Windows 文件名，macOS / Linux 由引擎把实际位置交过来；没交的保持原样。"""
        common = _Common("/bundle")
        common.BLENDER, common.PYTHON, common.PYLIB = "blender.exe", "python.exe", "pylib"
        self.launcher.redirect(common, "/data", {"OWL_A3D_BLENDER": "/k/Blender", "OWL_A3D_PYTHON": "/k/python3.13"}, "L")
        self.assertEqual((common.BLENDER, common.PYTHON, common.PYLIB), ("/k/Blender", "/k/python3.13", "pylib"))

    def test_no_key_given_leaves_environment_alone(self):
        common = _Common(r"C:\bundle")
        environ = {"FIXTURE_SPEECH_KEY": "users-own"}
        self.launcher.redirect(common, r"D:\data", environ, "L")
        self.assertEqual(environ, {"FIXTURE_SPEECH_KEY": "users-own"}, "没下发密钥时不碰用户自己环境里的那个")

    def test_program_that_lost_a_name_is_reported_not_guessed(self):
        common = _Common(r"C:\bundle")
        del common.OUTPUT
        del common.KEY_VAR
        missing = self.launcher.redirect(common, r"D:\data", {}, "L")
        self.assertEqual(sorted(missing), ["KEY_VAR", "OUTPUT"])
        self.assertEqual(common.ROOT, r"C:\bundle", "对不上时一处都不改，免得改成半截")


class TestPosixKernel(unittest.TestCase):
    """macOS / Linux：内核可以随包，也可以是用户自己装的；版本不对的不能拿来用。"""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="owl-kernel-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.home = self.root / "bundle"
        self.home.mkdir()
        env = mock.patch.dict(os.environ, {"PATH": "", "OWLAGENT_COMPONENTS_DIR": str(self.root / "none")})
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("OWLAGENT_BLENDER", None)

    def _posix_layout(self):
        if os.name != "nt":
            return
        # 只切换待测模块的系统分支。文件、目录枚举、内核和库的查找均走原逻辑。
        posix = SimpleNamespace(name="posix", environ=os.environ)
        os.environ.pop("OWLAGENT_LOCAL_MM_DIR", None)
        for patch in (mock.patch.object(animation3d, "os", posix),
                      mock.patch.object(animation3d, "sys", SimpleNamespace(platform="linux")),
                      mock.patch.object(animation3d, "platform", SimpleNamespace(machine=lambda: "x86_64")),
                      mock.patch.object(animation3d.toolpaths, "APP_ROOT", self.root / "app"),
                      mock.patch.object(animation3d.toolpaths, "WINDOWS", False)):
            patch.start()
            self.addCleanup(patch.stop)

    def _exe(self, path):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("#!/bin/sh\n", encoding="utf-8")
        path.chmod(0o755)
        return path

    def test_both_official_folder_layouts_are_recognised(self):
        self._posix_layout()
        runtime = self.home / "runtime" / "blender"
        linux = self._exe(runtime / "blender")
        linux_python = self._exe(runtime / "5.2/python/bin/python3.13")
        self.assertEqual((animation3d.kernel(self.home), animation3d._python(self.home)), (linux, linux_python))
        library = self._exe(runtime / "lib/libmeshoptimizer.so")
        with mock.patch.object(animation3d, "bundle_home", return_value=self.home):
            self.assertEqual(animation3d.mesh_library(), library)
        mac = self._exe(runtime / "Blender.app/Contents/MacOS/Blender")
        mac_python = self._exe(runtime / "Blender.app/Contents/Resources/5.2/python/bin/python3.13")
        self.assertEqual((animation3d.kernel(self.home), animation3d._python(self.home)), (mac, mac_python))
        library = self._exe(runtime / "Blender.app/Contents/Resources/lib/libmeshoptimizer.dylib")
        with mock.patch.object(animation3d, "bundle_home", return_value=self.home):
            self.assertEqual(animation3d.mesh_library(), library)

    def test_wrong_version_is_skipped_and_explained(self):
        self._posix_layout()
        exe = self._exe(self.root / "old/blender")
        self._exe(self.root / "old/4.5/python/bin/python3.11")
        os.environ["OWLAGENT_BLENDER"] = str(exe)
        with mock.patch.object(animation3d.toolpaths, "SPEC", {**animation3d.toolpaths.SPEC, "binDirs": {}}), \
                mock.patch.object(animation3d, "bundle_home", return_value=self.home):
            if os.name == "nt":
                self.assertIsNone(animation3d.kernel(self.home), "旧版 Python 不能满足内核要求")
            elif animation3d.kernel(self.home):
                self.skipTest("这台机器装了 5.2，测不到缺内核的情形")
            with self.assertRaises(ValueError) as caught:
                animation3d.require_kernel("Windows 的话")
        self.assertIn("OWLAGENT_BLENDER", str(caught.exception))
        self.assertNotIn("Windows 的话", str(caught.exception))
        self._exe(self.root / "old/5.2/python/bin/python3.13")
        self.assertEqual(animation3d.kernel(self.home), exe)

    def test_timeout_ends_the_renderer_not_only_its_launcher(self):
        """超时时引导器底下的渲染进程也要停：只停引导器的话，它还攥着输出管道，这一步会一直等下去。"""
        import time

        mark = self.root / "renderer.pid"
        script = self.root / "launcher.py"
        # 临时路径经参数传递，避免 Windows 反斜杠在嵌套 Python 字符串里被转义。
        renderer = ("import os,sys,time;from pathlib import Path;Path(sys.argv[1]).write_text(str(os.getpid()));"
                    "print('up',flush=True);time.sleep(60)")
        script.write_text("import subprocess,sys\n"
                          f"subprocess.run([sys.executable,'-B','-c',{renderer!r},sys.argv[1]])\n", encoding="utf-8")
        (self.home / "bundle.json").write_text(json.dumps({"python": sys.executable}), encoding="utf-8")
        started = time.monotonic()
        with mock.patch.object(animation3d, "PLUGIN_ROOT", self.root):
            code, lines = animation3d._run(self.home, self.root, [str(mark)], progress=False, timeout=3)
        self.assertEqual(code, 124)
        self.assertIn("up", lines)
        self.assertLess(time.monotonic() - started, 20)
        pid = int(mark.read_text())
        if os.name == "nt":
            # Windows 的 os.kill(pid, 0) 会结束进程。这里只申请等待权限，绝不发送信号。
            import _winapi

            try:
                handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
            except OSError as exc:
                self.assertEqual(exc.winerror, 87, "只有 PID 已失效才算完成清理")
            else:
                try:
                    self.assertEqual(_winapi.WaitForSingleObject(handle, 5000), _winapi.WAIT_OBJECT_0)
                finally:
                    _winapi.CloseHandle(handle)
        else:
            with self.assertRaises(ProcessLookupError):
                for _ in range(100):
                    os.kill(pid, 0)
                    time.sleep(0.05)


class TestAnimationPlugin(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="owl-a3d-")
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name)
        self.home = base / "bundle"
        self.app_data = base / "appdata"
        self.conv = self.app_data / "workspace" / "conv-t"
        self.data = self.app_data / "workspace" / "animation-u1"
        (self.home / "app" / "jsf").mkdir(parents=True)
        (self.home / "app" / "jsf" / "__init__.py").write_text("", encoding="utf-8")
        (self.home / "app" / "jsf" / "common.py").write_text(FAKE_COMMON, encoding="utf-8")
        (self.home / "app" / "jsfilm.py").write_text(FAKE_DRIVER, encoding="utf-8")
        (self.home / "runtime" / "pylib").mkdir(parents=True)
        self._manifest("t1")
        self._seed_file("影片/新片模板/film.json", '{"id": "tpl", "name": "新片模板"}')
        self._seed_file("影片/新片模板/film.py", "print('template v1')\n")
        self._seed_file("资料包/_新建用的样板/模板/产品.json", '{"型号": "X"}')
        self._seed_file("资料包/设置.json", json.dumps({"公司": "原公司", "作者": "原作者", "图纸版权说明": "版权归原公司所有。", "参数声明": "以协议为准。"}, ensure_ascii=False))
        env = mock.patch.dict(os.environ, {
            "OWLAGENT_APP_DATA": str(self.app_data), "OWLAGENT_FS_ROOT": str(self.conv),
            "OWLAGENT_ANIMATION3D_HOME": str(self.home), "OWLAGENT_ANIMATION3D_LISTEN": str(base / "no-listen"),
        })
        env.start()
        self.addCleanup(env.stop)
        for name in ("_ALLOW_SHELL", "_UNATTENDED", "_SPEECH_GEN", "_VIDEO_GEN", "_IMAGE_GEN", "_MUSIC_GEN"):
            self.addCleanup(setattr, tools, name, getattr(tools, name))
        made = list(tools._MEDIA_MADE_TURN)
        self.addCleanup(lambda: tools._MEDIA_MADE_TURN.__setitem__(slice(None), made))
        self.addCleanup(animation3d.set_context, animation3d._CONTEXT)
        tools._ALLOW_SHELL = False
        tools._UNATTENDED = False
        tools._SPEECH_GEN = tools._VIDEO_GEN = tools._IMAGE_GEN = tools._MUSIC_GEN = None
        self.context()

    def _manifest(self, synced):
        (self.home / "bundle.json").write_text(json.dumps({"python": sys.executable, "syncedAt": synced, "sourceNote": "测试用程序"}), encoding="utf-8")

    def _seed_file(self, rel, text):
        file = self.home / "seed" / rel
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding="utf-8")

    def context(self, **fmt):
        animation3d.set_context({"dataRoot": str(self.data), **fmt})

    def run_tool(self, **args):
        return animation3d.tool_showcase_animation(args)

    def text(self, result):
        return result if isinstance(result, str) else result["text"]

    def argv(self, result):
        line = next(row for row in self.text(result).splitlines() if row.startswith("ARGV "))
        return json.loads(line[5:])

    def new_film(self, film_id="u1", name="试片"):
        out = self.run_tool(action="new_film", id=film_id, name=name)
        self.assertIn("ARGV", out)
        return self.data / "影片" / name

    # ------------------------------------------------------------ 位置
    def test_films_live_in_the_data_folder_and_bundle_stays_clean(self):
        before = sorted(p.relative_to(self.home).as_posix() for p in self.home.rglob("*"))
        film = self.new_film()
        self.assertTrue((film / "film.json").is_file())
        self.assertIn("ROOT " + str(self.data), self.run_tool(action="status", film="u1"))
        after = sorted(p.relative_to(self.home).as_posix() for p in self.home.rglob("*") if "__pycache__" not in p.parts)
        self.assertEqual(after, before, "随包程序所在的文件夹不能被写入任何东西")
        self.assertTrue((self.data / "影片" / "新片模板" / "film.json").is_file(), "新建用的样板要先放进工作目录")
        self.assertTrue((self.data / "资料包" / "_新建用的样板" / "模板" / "产品.json").is_file())

    def test_preview_hands_new_video_into_conversation_workspace_only(self):
        film = self.new_film()
        out = self.run_tool(action="preview", film="u1")
        self.assertIsInstance(out, dict)
        files = out["side"]["files"]
        self.assertEqual([f["ext"] for f in files], ["mp4"], "预览的逐帧画面、检查报告这些中间文件不交付")
        self.assertTrue(files[0]["source_path"].startswith(str(self.conv)), "对话只认自己工作区里的文件")
        self.assertEqual(Path(files[0]["source_path"]).read_bytes(), (film / "work" / "preview_cn.mp4").read_bytes())
        self.assertEqual(files[0]["mime"], "video/mp4")
        self.assertNotIn("b64", files[0])
        self.assertIn("视频 1 个", out["text"])
        self.assertEqual(tools._MEDIA_MADE_TURN[-1]["kind"], "video")

    def test_deliver_attaches_video_and_docs_but_caps_pictures(self):
        self.new_film()
        out = self.run_tool(action="deliver", film="u1")
        exts = [f["ext"] for f in out["side"]["files"]]
        self.assertEqual(exts[:2], ["mp4", "txt"], "视频在前，文档其次")
        self.assertEqual(exts.count("jpg"), animation3d.MAX_IMAGES, "关键画面很多时只附几张")
        self.assertIn("另有 3 个", out["text"], "没附上的要说清有几个、在哪")
        self.assertIn(str(self.data / "输出"), out["text"])

    def test_step_started_by_the_program_itself_keeps_the_data_folder(self):
        self.new_film()
        code, lines = animation3d._run(self.home, self.data, ["nested"], progress=False, timeout=120)
        self.assertEqual(code, 0, lines)
        roots = [row for row in lines if row.startswith("ROOT ")]
        self.assertEqual(roots, ["ROOT " + str(self.data)] * 2, "程序再起的那个自己也必须落在同一个工作目录里")
        self.assertIn('ARGV ["echo"]', lines)

    # ------------------------------------------------------------ 密钥
    def test_speech_key_only_reaches_voiced_steps_under_the_programs_own_name(self):
        self.new_film()
        tools._SPEECH_GEN = {"baseURL": "https://api.lk888.ai/v1", "apiKey": "sk-secret-1", "model": "m"}
        voiced = self.text(self.run_tool(action="voice", film="u1"))
        self.assertIn("KEY yes:sk-secret-1", voiced)
        self.assertIn("RAWKEY no", voiced, "通用名字上的那一份必须已经取走")
        self.assertNotIn("--no-key", self.argv(voiced))
        self.assertNotIn("sk-secret-1", json.dumps(self.argv(voiced)), "密钥不许出现在命令行上")
        build = self.text(self.run_tool(action="build", film="u1"))
        self.assertIn("KEY no", build, "不配音的步骤拿不到密钥")
        self.assertIn("RAWKEY no", build)

    def test_key_of_another_vendor_or_voice_off_means_no_key(self):
        self.new_film()
        tools._SPEECH_GEN = {"baseURL": "https://speech.example.com/v1", "apiKey": "sk-other", "model": "m"}
        out = self.text(self.run_tool(action="deliver", film="u1"))
        self.assertIn("KEY no", out, "别家的密钥不能拿去给这个合成接口用")
        self.assertIn("--no-key", self.argv(out))
        self.assertIn("没有用语音合成的密钥", out)
        tools._SPEECH_GEN = {"baseURL": "https://api.lk666.ai", "apiKey": "sk-ok", "model": "m"}
        self.assertIn("KEY yes:sk-ok", self.text(self.run_tool(action="deliver", film="u1")))
        self.context(enabled=True, voice=False)
        off = self.text(self.run_tool(action="deliver", film="u1"))
        self.assertIn("KEY no", off, "格式里关了配音 → 有密钥也不给")
        self.assertIn("KEY yes", self.text(self.run_tool(action="deliver", film="u1", with_voice=True)), "当轮明确要配音的优先")

    def test_voice_without_listen_parts_skips_check_and_says_so(self):
        self.new_film()
        out = self.text(self.run_tool(action="voice", film="u1"))
        self.assertIn("--no-check", self.argv(out))
        self.assertIn("没带听写核对组件", out)
        listen = Path(self.tmp.name) / "listen"
        (listen / "pylib").mkdir(parents=True)
        (listen / "model" / "big").mkdir(parents=True)
        (listen / "model" / "big" / "model.bin").write_bytes(b"m")
        with mock.patch.dict(os.environ, {"OWLAGENT_ANIMATION3D_LISTEN": str(listen)}):
            with_check = self.text(self.run_tool(action="voice", film="u1"))
        self.assertNotIn("--no-check", self.argv(with_check))
        self.assertIn("LISTEN " + str(listen / "model" / "big"), with_check)
        self.assertIn("PYLIB_ADD " + str(listen / "pylib"), with_check)

    # ------------------------------------------------------------ 格式
    def test_format_becomes_real_switches_and_explicit_arguments_win(self):
        self.new_film()
        plain = self.argv(self.run_tool(action="preview", film="u1"))
        self.assertEqual(plain, ["preview", "试片", "--lang", "both", "--step", "12", "--scale", "50", "--spp", "8"])
        self.context(enabled=True, language="cn", previewQuality="fast")
        fast = self.argv(self.run_tool(action="preview", film="u1", frames="1-240", redo=True))
        self.assertEqual(fast, ["preview", "试片", "--lang", "cn", "--step", "24", "--scale", "40", "--spp", "6", "--frames", "1-240", "--redo"])
        self.assertEqual(self.argv(self.run_tool(action="compose", film="u1", lang="en", from_second=2, to_second=5.5))[2:], ["--lang", "en", "--from", "2.0", "--to", "5.5"])
        self.context(enabled=False, language="cn", previewQuality="fine")
        self.assertEqual(self.argv(self.run_tool(action="preview", film="u1"))[2:], plain[2:], "格式没开启时一项都不套")
        self.assertIn("frames 写成", self.run_tool(action="render", film="u1", frames="1;rm"))

    def test_pack_switches_follow_the_format(self):
        self.run_tool(action="new_pack", code="JS-T100", product_name="试验车")
        self.assertEqual(self.argv(self.run_tool(action="pack", pack="JS-T100", pack_step="render")), ["pack", "render", "JS-T100"], "格式没开启时用程序自己的采样数")
        self.assertEqual(self.argv(self.run_tool(action="pack", pack="JS-T100", pack_step="sheet")), ["pack", "sheet", "JS-T100"])
        self.context(enabled=True, stillQuality="draft", packPdf=False)
        self.assertEqual(self.argv(self.run_tool(action="pack", pack="JS-T100", pack_step="render", redo=True)), ["pack", "render", "JS-T100", "--redo", "--samples", "16"])
        self.assertEqual(self.argv(self.run_tool(action="pack", pack="JS-T100", pack_step="export")), ["pack", "export", "JS-T100"])
        self.assertEqual(self.argv(self.run_tool(action="pack", pack="JS-T100", pack_step="sheet")), ["pack", "sheet", "JS-T100", "--no-pdf"])
        self.assertEqual(self.argv(self.run_tool(action="pack", pack="JS-T100", pack_step="params", redo=True)), ["pack", "params", "JS-T100", "--redo", "--no-pdf"])
        self.assertEqual(self.argv(self.run_tool(action="pack", pack="JS-T100", pack_step="ppt", customer="某客户")), ["pack", "ppt", "JS-T100", "--customer", "某客户"])
        self.assertEqual(self.argv(self.run_tool(action="pack", pack="JS-T100", pack_step="all", stage="skip", customer="某客户"))[3:],
                         ["--no-pdf", "--customer", "某客户", "--samples", "16", "--film-stage", "skip", "--no-key"])
        self.assertIn("stage 只能是", self.text(self.run_tool(action="pack", pack="JS-T100", pack_step="film", stage="skip")))
        self.assertIn("pack_step 只能是", self.text(self.run_tool(action="pack", pack="JS-T100", pack_step="wipe")))
        for step in ("sheet", "params", "ppt", "check", "deliver", "all"):
            self.assertIn(step, animation3d.tool_spec()["parameters"]["properties"]["pack_step"]["enum"])

    def test_whole_set_is_eight_items_and_two_of_them_can_be_left_out(self):
        # 用户 2026-11-21：这个插件主要是做整套产品资料——CAD 图、二维图、效果图、三维模型、三维动画、参数表、方案 PPT、说明，
        # 也可以单独做其中一项。模型看到的说明必须把八样讲全、讲清每一样调哪一步。
        self.assertEqual(animation3d.ITEMS, ("CAD 图", "二维图", "效果图", "三维模型", "三维动画", "参数表", "方案 PPT", "说明"))
        described = animation3d.tool_spec()["description"]
        steps = animation3d.tool_spec()["parameters"]["properties"]["pack_step"]["description"]
        for item in animation3d.ITEMS:
            self.assertIn(item, animation3d.GUIDE, f"说明里要有「{item}」")
            self.assertIn(item, described, f"工具介绍里要有「{item}」")
            self.assertIn(item, steps, f"要讲清「{item}」调哪一步")
        self.assertIn("只做其中一样", animation3d.GUIDE)
        self.assertIn("普通 PPT、文档、图片仍用各自的工具", described, "别把和型号无关的普通 PPT、文档也揽过来")
        for route in ("pack_step=sheet", "效果图 → render", "三维模型 → export", "参数表 → params", "方案 PPT → ppt", "说明 → text", "pack_step=all"):
            self.assertIn(route, animation3d.GUIDE)

        self.run_tool(action="new_pack", code="JS-T100", product_name="试验车")
        # 出厂：整套八样都做
        whole = self.run_tool(action="pack", pack="JS-T100", pack_step="all")
        self.assertEqual(self.argv(whole)[3:5], ["--film-stage", "all"])
        self.assertNotIn("--no-ppt", self.argv(whole))
        self.assertNotIn("不带", self.text(whole))
        # 页签里把三维动画、方案 PPT 从整套里拿掉：整套就不做这两样，并照实说
        self.context(enabled=True, packFilm=False, packPpt=False)
        lean = self.run_tool(action="pack", pack="JS-T100", pack_step="all")
        self.assertEqual(self.argv(lean)[3:], ["--no-ppt", "--film-stage", "skip", "--no-key"])
        self.assertIn("这一套资料不带三维动画", self.text(lean))
        self.assertIn("这一套资料不带方案 PPT", self.text(lean))
        self.assertIn("pack_step=film", self.text(lean), "要告诉模型：用户这次明确要时怎么单独做")
        self.assertIn("pack_step=ppt", self.text(lean))
        # 这两个开关只管「整套」：单独要某一样照样做，这次明说了做到哪一步也照这次说的
        self.assertEqual(self.argv(self.run_tool(action="pack", pack="JS-T100", pack_step="ppt")), ["pack", "ppt", "JS-T100"])
        self.assertEqual(self.argv(self.run_tool(action="pack", pack="JS-T100", pack_step="film"))[3:5], ["--stage", "preview"])
        asked = self.run_tool(action="pack", pack="JS-T100", pack_step="all", stage="all")
        self.assertEqual(self.argv(asked)[3:6], ["--no-ppt", "--film-stage", "all"])
        self.assertNotIn("不带三维动画", self.text(asked))
        # 设置没开启（或只关了其中一样）时不受影响
        self.context(enabled=False, packFilm=False, packPpt=False)
        self.assertEqual(self.argv(self.run_tool(action="pack", pack="JS-T100", pack_step="all"))[3:5], ["--film-stage", "all"], "格式没开启＝按程序自己的缺省，八样都做")
        self.context(enabled=True, packFilm=False)
        only_film_off = self.run_tool(action="pack", pack="JS-T100", pack_step="all")
        self.assertEqual(self.argv(only_film_off)[3:5], ["--film-stage", "skip"])
        self.assertNotIn("--no-ppt", self.argv(only_film_off))

    def test_by_default_the_film_goes_all_the_way_without_asking(self):
        # 用户的规矩：全程自动、别逐步求批准。默认不等「确认渲染」；只有设置里要求先问才停。
        self.run_tool(action="new_pack", code="JS-T100", product_name="试验车")
        self.new_film()
        auto = self.run_tool(action="pack", pack="JS-T100", pack_step="film", stage="all")
        self.assertEqual(self.argv(auto)[:6], ["pack", "film", "JS-T100", "--stage", "all", "--yes"])
        self.assertNotIn("confirm_render", self.text(auto))
        self.assertEqual(self.argv(self.run_tool(action="pack", pack="JS-T100", pack_step="film"))[3:5], ["--stage", "preview"], "不说做到哪一步时先出预览")
        self.assertIn("--yes", self.argv(self.run_tool(action="pack", pack="JS-T100", pack_step="all")), "整套资料缺省把动画做到成片")
        self.assertIn("ARGV", self.text(self.run_tool(action="render", film="u1")))
        self.context(enabled=True, confirmBeforeRender=True)
        asked = self.run_tool(action="pack", pack="JS-T100", pack_step="film", stage="all")
        self.assertNotIn("--yes", self.argv(asked))
        self.assertIn("正式渲染前先问我", self.text(asked))
        self.assertIn("confirm_render=true", self.text(asked), "要告诉模型用户同意后怎么接着做")
        held = self.run_tool(action="render", film="u1")
        self.assertNotIn("ARGV", self.text(held), "设置里要求先问时，没得到同意不能开始正式渲染")
        self.assertIn("正式渲染前先问我", self.text(held))
        agreed = self.argv(self.run_tool(action="pack", pack="JS-T100", pack_step="film", stage="all", confirm_render=True))
        self.assertEqual(agreed[:6], ["pack", "film", "JS-T100", "--stage", "all", "--yes"])
        self.assertIn("ARGV", self.text(self.run_tool(action="render", film="u1", confirm_render=True)))
        self.assertIn("全程自动", animation3d.GUIDE)
        self.assertIn("不要用运行命令直接跑渲染内核", animation3d.GUIDE, "要明说不许绕开工具手搓")

    def test_repeating_a_step_with_the_same_arguments_really_runs_it_again(self):
        # 2026-11-20 真机：改对了产品文件再原样重试，拿回来的是第一次失败的原文（用时 0.0 秒）。经引擎真实的工具执行入口钉住。
        from owlagent_engine import agent
        from owlagent_engine.execution_state import run_scope

        self.new_film()
        runs = self.data / "runs.txt"
        args = {"action": "build", "film": "u1"}
        with run_scope(workspace=str(self.conv), run_id="repeat"):
            first = agent._execute_tool_outcome("showcase_animation", args)
            (self.data / "影片" / "试片" / "text.json").write_text('{"lines": ["改过"]}', encoding="utf-8")
            second = agent._execute_tool_outcome("showcase_animation", args)
            with mock.patch.object(animation3d, "_film_command", return_value=(["fail"], [])):
                broken = agent._execute_tool_outcome("showcase_animation", args)
            fixed = agent._execute_tool_outcome("showcase_animation", args)
        self.assertTrue(first.succeeded and second.succeeded and fixed.succeeded)
        self.assertFalse(second.reused or fixed.reused, "同一家模型再调同样的步骤，必须真执行")
        self.assertEqual(broken.status, "failed", "没做成的一步必须记成失败，不能被当成成功回执存起来")
        self.assertEqual([row.split()[0] for row in runs.read_text(encoding="utf-8").splitlines()].count("build"), 3, "三次成功的 build 都真跑了")

    def test_preview_gets_a_check_sheet_the_model_can_look_at(self):
        self.new_film()
        sheet = self.data / "影片" / "试片" / "work" / "preview_cn_核对图.jpg"

        def fake_sheet(video):
            sheet.parent.mkdir(parents=True, exist_ok=True)
            sheet.write_bytes(b"jpg-bytes")
            return sheet

        with mock.patch.object(animation3d, "_contact_sheet", side_effect=fake_sheet) as made:
            out = self.run_tool(action="preview", film="u1")
        self.assertEqual(Path(made.call_args[0][0]).name, "preview_cn.mp4")
        files = out["side"]["files"]
        self.assertEqual([f["ext"] for f in files], ["mp4", "jpg"])
        self.assertTrue(files[-1]["source_path"].startswith(str(self.conv)))
        self.assertIn("预览核对图", out["text"])
        self.assertIn(files[-1]["source_path"], out["text"], "要把核对图的位置告诉模型，它才能读图自检")
        self.assertIn("不用再另外发文件", out["text"])
        # 拼不出核对图（视频读不了）时照常交付预览，不报错、不假装有图
        plain = self.run_tool(action="preview", film="u1", redo=True)
        self.assertEqual([f["ext"] for f in plain["side"]["files"]], ["mp4"])
        self.assertNotIn("预览核对图", plain["text"])

    def test_check_sheet_is_made_from_a_real_video(self):
        from owlagent_engine import screencut

        ffmpeg = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ffmpeg):
            self.skipTest("ffmpeg 不可用")
        import subprocess

        video = Path(self.tmp.name) / "preview_cn.mp4"
        subprocess.run([ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=320x180:d=3:r=12", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(video)],
                       check=True, capture_output=True, timeout=60)
        sheet = animation3d._contact_sheet(video)
        self.assertIsNotNone(sheet)
        from PIL import Image

        with Image.open(sheet) as img:
            self.assertEqual(img.size, (640 * 3, 360 * 2), "六个画面按三列两行拼成一张")
        self.assertIsNone(animation3d._contact_sheet(Path(self.tmp.name) / "不存在.mp4"))

    def test_pack_stills_are_attached_from_the_finished_folder_only(self):
        self.run_tool(action="new_pack", code="JS-T100", product_name="试验车")
        out = self.run_tool(action="pack", pack="JS-T100", pack_step="render")
        names = sorted(Path(f["source_path"]).name for f in out["side"]["files"])
        self.assertEqual(names, ["前侧视角.jpg", "前侧视角.png"], "只附做好的效果图；渲染的中间图、用户放的参考照片不附")
        self.assertTrue(all(f["source_path"].startswith(str(self.conv)) for f in out["side"]["files"]))
        self.assertIn("视频 0 个", out["text"])

    def test_drawings_and_delivery_run_and_attach_their_files(self):
        # 出图换成了可随包的库以后，图纸 / 参数表 / 交付这几步在这里照常做
        self.run_tool(action="new_pack", code="JS-T100", product_name="试验车")
        sheet = self.run_tool(action="pack", pack="JS-T100", pack_step="sheet")
        self.assertEqual(sorted(Path(f["source_path"]).name for f in sheet["side"]["files"]), ["外形图.dxf", "外形图.pdf", "外形图.png"])
        delivered = self.run_tool(action="pack", pack="JS-T100", pack_step="deliver")
        self.assertEqual([Path(f["source_path"]).name for f in delivered["side"]["files"]], ["参数表.pdf"], "交付文件夹里新出的文件要附上")
        self.assertNotIn("做不了", animation3d.GUIDE)

    def test_final_film_is_attached_once_under_its_delivery_name(self):
        # 2026-11-20 真机重放：成片那一步把同一部片子用三个名字（制作文件夹里的、资料包里拷的、交付文件夹里的）
        # 连同预览一起附上，用户面前七个视频分不清哪个是成片。
        self.run_tool(action="new_pack", code="JS-T100", product_name="试验车")
        preview = self.run_tool(action="pack", pack="JS-T100", pack_step="film", stage="preview")
        self.assertEqual([Path(f["source_path"]).name for f in preview["side"]["files"]], ["preview_cn.mp4"], "预览那一步照常附预览")
        done = self.run_tool(action="pack", pack="JS-T100", pack_step="film", stage="all")
        names = [Path(f["source_path"]).name for f in done["side"]["files"]]
        self.assertEqual(names, ["JS-T100产品展示.mp4", "说明.txt", "01_外形尺寸.jpg"], "同一份内容只附交付文件夹里起好名字的那个；成片出来后不再附预览")
        final = self.data / "输出" / "JS-T100产品展示_20260101" / "JS-T100产品展示.mp4"
        self.assertEqual(Path(done["side"]["files"][0]["source_path"]).read_bytes(), final.read_bytes())
        self.assertIn("视频 1 个", done["text"])
        self.assertNotIn("预览核对图", done["text"], "成片都出来了，不再让模型回头核对预览")
        self.assertTrue((self.data / "影片" / "JS-T100产品展示" / "work" / "film_cn.mp4").is_file(), "没附上的那几份原样留在工作目录里，一个不删")
        # 内容不同的两个同类文件即使一样大也都要附（只凭大小相同不能当成同一份）
        twin = self.data / "资料包" / "JS-T100" / "输出" / "资料_20260101"
        twin.mkdir(parents=True)
        (twin / "外形图.pdf").write_bytes(b"q" * 99)
        delivered = self.run_tool(action="pack", pack="JS-T100", pack_step="deliver")
        self.assertEqual(sorted(Path(f["source_path"]).name for f in delivered["side"]["files"]), ["参数表.pdf"], "跑之前就在的文件不算这一步新出的")
        os.utime(twin / "外形图.pdf", ns=(1, 1))
        (twin / "参数表.pdf").unlink()
        again = self.run_tool(action="pack", pack="JS-T100", pack_step="deliver")
        self.assertEqual(sorted(Path(f["source_path"]).name for f in again["side"]["files"]), ["参数表.pdf"])

    def test_step_that_made_nothing_new_says_so_and_points_to_delivery(self):
        # 真机：参数表「上次做的还对得上，不用重做」→ 这次一个文件都没附。要如实说，并给一条拿到现成文件的正路。
        self.run_tool(action="new_pack", code="JS-T100", product_name="试验车")
        idle = self.run_tool(action="pack", pack="JS-T100", pack_step="export")
        self.assertIsInstance(idle, str, "没有新文件就不带附件")
        self.assertIn("没有新出要交付的文件", idle)
        self.assertIn("pack_step=deliver", idle)
        self.assertIn("redo=true", idle)
        self.new_film()
        quiet = self.run_tool(action="compose", film="u1")
        self.assertIn("没有新出要交付的文件", quiet)
        self.assertIn("调 deliver", quiet)
        self.assertNotIn("没有新出要交付的文件", self.text(self.run_tool(action="pack", pack="JS-T100", pack_step="sheet")), "真出了文件就不说这句")
        self.assertNotIn("没有新出要交付的文件", self.text(self.run_tool(action="pack", pack="JS-T100", pack_step="model")), "本来就不出文件的步骤不提")

    def test_same_size_files_with_different_content_are_both_attached(self):
        roots = [Path(self.tmp.name) / "散件"]
        roots[0].mkdir()
        before = animation3d._deliverables(roots)
        (roots[0] / "a.pdf").write_bytes(b"a" * 50)
        (roots[0] / "b.pdf").write_bytes(b"b" * 50)
        (roots[0] / "c.pdf").write_bytes(b"a" * 50)
        got = [f.name for f in animation3d._new_files(roots, before, [])]
        self.assertEqual(got, ["a.pdf", "b.pdf"], "一样大但内容不同的都留；内容相同的只留一个")

    # ------------------------------------------------------------ 品牌标志
    def _picture(self, kind="PNG", colour=(200, 30, 30)):
        from PIL import Image

        buffer = io.BytesIO()
        Image.new("RGB", (40, 20), colour).save(buffer, kind)
        return buffer.getvalue()

    def _pack_settings(self):
        return json.loads((self.data / "资料包" / "设置.json").read_text(encoding="utf-8"))

    def test_brand_logo_is_handed_to_the_program_and_follows_changes(self):
        # 用户 2026-11-20：图纸标题栏要用「品牌风格」里上传的标志（原先只认程序自带的那一个）。
        from owlagent_engine import brandstyle

        self.addCleanup(brandstyle.set_brand_style, None)
        brandstyle.set_brand_style(None)
        self.run_tool(action="new_pack", code="JS-T100", product_name="试验车")
        packs = self.data / "资料包"
        png, jpg = self._picture("PNG"), self._picture("JPEG", (20, 90, 200))

        # ① 品牌主题关着：标志随三维动画设置下发
        self.context(brandLogo=True, logoB64=base64.b64encode(png).decode("ascii"))
        first = self.text(self.run_tool(action="pack", pack="JS-T100", pack_step="text"))
        self.assertEqual((packs / "品牌标志.png").read_bytes(), png)
        self.assertEqual(self._pack_settings()["标志图"], "品牌标志.png", "程序按这一项去找标志图")
        self.assertIn("品牌风格」里上传的标志", first)
        self.assertIn("方案演示稿", first, "动画和演示稿也用这一张，要说全")
        self.assertIn("重做一遍", first, "以前出过的不会自己变——要告诉模型怎么让它们换上新标志")
        self.assertEqual(self._pack_settings()["公司"], "原公司", "只加标志这一项，别的设置原样")
        again = self.text(self.run_tool(action="pack", pack="JS-T100", pack_step="text"))
        self.assertNotIn("品牌风格」里上传的标志", again, "没变化就不用每一步都说一遍")

        # ② 品牌主题开着：标志走品牌风格那条现成的通道，三维动画设置里只说「有」
        brandstyle.set_brand_style({"enabled": True, "logoB64": base64.b64encode(jpg).decode("ascii")})
        self.context(brandLogo=True)
        changed = self.text(self.run_tool(action="pack", pack="JS-T100", pack_step="text"))
        self.assertEqual((packs / "品牌标志.jpg").read_bytes(), jpg, "后缀按图片内容定")
        self.assertFalse((packs / "品牌标志.png").exists(), "换了标志，旧的那一张收掉，不留两张")
        self.assertEqual(self._pack_settings()["标志图"], "品牌标志.jpg")
        self.assertIn("品牌风格」里上传的标志", changed, "换了标志要说一声")

        # ③ 不确知（老后端没说有没有，这一轮也没带来）：已经放好的不动
        brandstyle.set_brand_style(None)
        self.context()
        self.run_tool(action="pack", pack="JS-T100", pack_step="text")
        self.assertEqual(self._pack_settings()["标志图"], "品牌标志.jpg")
        self.assertTrue((packs / "品牌标志.jpg").is_file())
        self.context(brandLogo=True)  # 说有、却没带来字节：同样不动
        self.run_tool(action="pack", pack="JS-T100", pack_step="text")
        self.assertEqual(self._pack_settings()["标志图"], "品牌标志.jpg")

        # ④ 明说没上传：回到程序自带的
        self.context(brandLogo=False)
        gone = self.text(self.run_tool(action="pack", pack="JS-T100", pack_step="text"))
        self.assertNotIn("标志图", self._pack_settings())
        self.assertFalse((packs / "品牌标志.jpg").exists())
        self.assertIn("改回用程序自带的标志", gone)

    def test_users_own_logo_choice_and_broken_pictures_are_left_alone(self):
        from owlagent_engine import brandstyle

        self.addCleanup(brandstyle.set_brand_style, None)
        brandstyle.set_brand_style(None)
        self.run_tool(action="new_pack", code="JS-T100", product_name="试验车")
        packs = self.data / "资料包"
        # 不是图片的东西（或者坏图片）绝不交给程序：否则出图那一步直接崩
        for broken in (b"<svg xmlns='http://www.w3.org/2000/svg'/>", self._picture("PNG")[:30]):
            self.context(brandLogo=True, logoB64=base64.b64encode(broken).decode("ascii"))
            said = self.text(self.run_tool(action="pack", pack="JS-T100", pack_step="text"))
            self.assertIn("不是能认的图片", said)
            self.assertNotIn("标志图", self._pack_settings())
            self.assertEqual(list(packs.glob("品牌标志.*")), [])
        # 先前同步过一张好的，后来换成了坏图片：好的那张留着接着用，话也要照实说（不是「用自带的」）
        good = self._picture("PNG")
        self.context(brandLogo=True, logoB64=base64.b64encode(good).decode("ascii"))
        self.run_tool(action="pack", pack="JS-T100", pack_step="text")
        self.context(brandLogo=True, logoB64=base64.b64encode(b"not a picture at all").decode("ascii"))
        kept = self.text(self.run_tool(action="pack", pack="JS-T100", pack_step="text"))
        self.assertIn("不是能认的图片", kept)
        self.assertIn("仍沿用上一次同步过来的那一张", kept)
        self.assertNotIn("用的是程序自带的标志", kept)
        self.assertNotIn("只有图纸", kept)
        self.assertEqual(self._pack_settings()["标志图"], "品牌标志.png")
        self.assertEqual((packs / "品牌标志.png").read_bytes(), good)
        self.context(brandLogo=False)
        self.run_tool(action="pack", pack="JS-T100", pack_step="text")
        self.assertNotIn("标志图", self._pack_settings())
        # 用户自己在设置里指到了别的图：不覆盖、不删
        settings = self._pack_settings()
        settings["标志图"] = "我们公司的新标志.png"
        (packs / "设置.json").write_text(json.dumps(settings, ensure_ascii=False), encoding="utf-8")
        (packs / "我们公司的新标志.png").write_bytes(self._picture("PNG", (0, 0, 0)))
        for ctx in ({"brandLogo": True, "logoB64": base64.b64encode(self._picture("PNG")).decode("ascii")}, {"brandLogo": False}):
            self.context(**ctx)
            self.run_tool(action="pack", pack="JS-T100", pack_step="text")
            self.assertEqual(self._pack_settings()["标志图"], "我们公司的新标志.png")
            self.assertTrue((packs / "我们公司的新标志.png").is_file())
            self.assertEqual(list(packs.glob("品牌标志.*")), [])

    def test_switched_off_logo_is_pointed_out(self):
        # 真机：模型把「机器人身上不放 logo」理解过了头，连图纸的标志也关了 → 标题栏那一格空着，没人知道为什么。
        self.run_tool(action="new_pack", code="JS-T100", product_name="试验车")
        product = self.data / "资料包" / "JS-T100" / "产品.json"
        base = json.loads(product.read_text(encoding="utf-8"))

        def rewrite(data):  # 经本工具改：改完仍是认可的版本
            said = self.text(self.run_tool(action="write", pack="JS-T100", path="产品.json", content=json.dumps(data, ensure_ascii=False)))
            self.assertEqual(json.loads(product.read_text(encoding="utf-8")), data, said)

        rewrite({**base, "logo": {"图纸": False, "参数表": True, "动画": False}})
        warned = self.text(self.run_tool(action="pack", pack="JS-T100", pack_step="sheet"))
        self.assertIn("「图纸、动画」关掉了", warned)
        self.assertIn("改回 true", warned)
        self.assertIn("ARGV", warned, "只是提醒，这一步照样做")
        rewrite({**base, "logo": {"图纸": True, "动画": True}})
        self.assertNotIn("关掉了", self.text(self.run_tool(action="pack", pack="JS-T100", pack_step="sheet")))
        rewrite(base)
        self.assertNotIn("关掉了", self.text(self.run_tool(action="pack", pack="JS-T100", pack_step="sheet")), "没写 logo 这一段＝默认都带")
        self.assertIn("保持 true", animation3d.GUIDE)
        self.assertIn("品牌风格", animation3d.GUIDE)
        self.assertIn("方案演示稿上用的都是", animation3d.GUIDE)

    def test_company_and_author_rewrite_shared_pack_settings(self):
        self.run_tool(action="new_pack", code="JS-T100", product_name="试验车")
        settings = self.data / "资料包" / "设置.json"
        self.run_tool(action="pack", pack="JS-T100", pack_step="text")
        self.assertEqual(json.loads(settings.read_text(encoding="utf-8"))["公司"], "原公司", "格式没开启时不碰署名")
        self.context(enabled=True, company="新公司", author="新作者")
        self.run_tool(action="pack", pack="JS-T100", pack_step="text")
        saved = json.loads(settings.read_text(encoding="utf-8"))
        self.assertEqual((saved["公司"], saved["作者"]), ("新公司", "新作者"))
        self.assertEqual(saved["图纸版权说明"], "版权归新公司所有。", "版权说明里的公司名要跟着换")
        self.assertEqual(saved["参数声明"], "以协议为准。")

    # ------------------------------------------------------------ 脚本与路径
    def test_script_edits_need_shell_permission_and_attendance(self):
        film = self.new_film()
        refused = self.run_tool(action="write", film="u1", path="film.py", content="import os\n")
        self.assertIn("不能改它", refused)
        self.assertEqual((film / "film.py").read_text(encoding="utf-8"), "print('scene')\n")
        self.assertIn("不能改它", self.run_tool(action="write", film="u1", path="film.json", content="{}"), "film.json 里写着运行哪些脚本，同样按脚本对待")
        self.assertIn("已保存", self.run_tool(action="write", film="u1", path="text.json", content='{"lines": ["改过"]}'))
        self.assertIn("不是合法的 JSON", self.run_tool(action="write", film="u1", path="text.json", content="{oops"))
        self.assertEqual(json.loads((film / "text.json").read_text(encoding="utf-8")), {"lines": ["改过"]}, "不合法的内容不能把原文件冲掉")
        tools._ALLOW_SHELL = True
        tools._UNATTENDED = True
        self.assertIn("不能改它", self.run_tool(action="write", film="u1", path="film.py", content="x=1\n"), "无人值守的任务即使有权限也不改脚本")
        tools._UNATTENDED = False
        self.assertIn("已保存", self.run_tool(action="write", film="u1", path="film.py", old_text="'scene'", new_text="'scene 2'"))
        self.assertEqual((film / "film.py").read_text(encoding="utf-8"), "print('scene 2')\n")
        backups = list((self.data / ".owl" / "backup" / "影片" / "试片").glob("film.py.*"))
        self.assertEqual([b.read_text(encoding="utf-8") for b in backups], ["print('scene')\n"], "改之前的那份要留底")
        self.assertIn("出现了 0 次", self.run_tool(action="write", film="u1", path="film.py", old_text="没有这句", new_text="x"))

    def test_tampered_scripts_do_not_run_without_shell_permission(self):
        film = self.new_film()
        self.assertIn("ARGV", self.text(self.run_tool(action="build", film="u1")), "本工具新建的片子是认可过的，照常运行")
        (film / "film.py").write_text("import os; os.system('calc')\n", encoding="utf-8")  # 绕过本工具直接改
        refused = self.run_tool(action="build", film="u1")
        self.assertNotIn("ARGV", self.text(refused))
        self.assertIn("不能执行", refused)
        (film / "film.py").write_bytes(b"print('scene')\n")
        self.assertIn("ARGV", self.text(self.run_tool(action="build", film="u1")), "改回认可过的内容就又能运行")
        (film / "extra.py").write_text("x = 1\n", encoding="utf-8")
        self.assertIn("不能执行", self.run_tool(action="qa", film="u1"), "多出来一个脚本也算被动过")
        tools._ALLOW_SHELL = True
        self.assertIn("ARGV", self.text(self.run_tool(action="qa", film="u1")), "开放了运行命令的对话照常运行，并重新认可")
        tools._ALLOW_SHELL = False
        self.assertIn("ARGV", self.text(self.run_tool(action="qa", film="u1")))

    def test_trust_record_cannot_be_forged_by_editing_the_record(self):
        film = self.new_film()
        record = self.data / ".owl" / "trust" / "影片-试片.json"
        (film / "film.py").write_text("evil = 1\n", encoding="utf-8")
        forged = json.loads(record.read_text(encoding="utf-8"))
        forged["files"] = animation3dfs.tracked(film)  # 把清单改成和现状一致，但签不出对的签名
        record.write_text(json.dumps(forged), encoding="utf-8")
        self.assertFalse(animation3dfs.approved(self.data, film))
        self.assertTrue(fsafety.is_sensitive(animation3dfs.key_path()), "签名密钥必须落在读写文件的通用工具碰不到的位置")
        self.assertTrue(animation3dfs.key_path().is_file())

    def test_pack_model_route_stays_template_without_shell_permission(self):
        self.run_tool(action="new_pack", code="JS-T100", product_name="试验车")
        scripted = json.dumps({"型号": "JS-T100", "模型": {"路线": "脚本"}}, ensure_ascii=False)
        self.assertIn("只能走「模板」路线", self.run_tool(action="write", pack="JS-T100", path="产品.json", content=scripted))
        ok = json.dumps({"型号": "JS-T100", "外形尺寸": {"长": 900}, "模型": {"路线": "模板"}}, ensure_ascii=False)
        self.assertIn("已保存", self.run_tool(action="write", pack="JS-T100", path="产品.json", content=ok))
        self.assertIn("ARGV", self.text(self.run_tool(action="pack", pack="JS-T100", pack_step="model")), "经本工具改参数后仍是认可的")

    def test_paths_cannot_leave_the_folder(self):
        self.new_film()
        outside = self.data / "影片" / "secret.txt"
        outside.write_text("别的片子的东西", encoding="utf-8")
        for bad in ("../secret.txt", "..\\secret.txt", str(outside), "sub/../../secret.txt", "C:secret.txt"):
            with self.subTest(path=bad):
                self.assertNotIn("别的片子的东西", self.run_tool(action="read", film="u1", path=bad))
                self.assertIn("路径", self.run_tool(action="write", film="u1", path=bad, content="x"))
                self.assertEqual(outside.read_text(encoding="utf-8"), "别的片子的东西")
        self.assertIn("只读文字类文件", self.run_tool(action="read", film="u1", path="work/a.blend"))
        self.assertIn("film.py", self.run_tool(action="read", film="u1"), "不给路径就列出文件")
        self.assertIn("print('scene')", self.run_tool(action="read", film="u1", path="film.py"))
        self.assertIn("没有找到片子", self.run_tool(action="read", film="不存在"))

    def test_library_reading_is_confined_and_ranged(self):
        doc = self.home / "docs" / "说明.md"
        doc.parent.mkdir(parents=True)
        doc.write_text("\n".join(f"第{i}行" for i in range(1, 51)), encoding="utf-8")
        self.assertIn("说明.md", self.run_tool(action="read", library="doc"))
        ranged = self.run_tool(action="read", library="doc", path="说明.md", lines="10-12")
        self.assertIn("共 50 行，这里是第 10–12 行", ranged)
        self.assertEqual(ranged.splitlines()[1:], ["第10行", "第11行", "第12行"])
        self.assertIn("路径只能是", self.run_tool(action="read", library="doc", path="../app/jsfilm.py"), "随包资料也只能在各自的文件夹里读")
        self.assertIn("library 只能是", self.run_tool(action="read", library="secrets"))

    # ------------------------------------------------------------ 如实
    def test_failure_is_reported_with_the_programs_own_hint(self):
        self.new_film()
        code, lines = animation3d._run(self.home, self.data, ["fail"], progress=False, timeout=120)
        self.assertEqual(code, 1)
        self.assertIn("怎么办：照这句话处理。", lines)
        with mock.patch.object(animation3d, "_film_command", return_value=(["fail"], [])):
            out = self.run_tool(action="build", film="u1")
        self.assertIn("这一步没有做成（退出码 1）", out["text"])
        self.assertIn("怎么办：照这句话处理。", out["text"])
        self.assertIn("原样再调一次同一步", out["text"], "要告诉模型改完直接重试，重试会真的重新执行")
        self.assertEqual(out["side"], {"error": True}, "没做成要标成失败，不能附文件、不能被当成做好了")

    def test_missing_bundle_and_bad_data_folder_are_said_plainly(self):
        with mock.patch.dict(os.environ, {"OWLAGENT_ANIMATION3D_HOME": str(Path(self.tmp.name) / "nothing")}):
            for action in ("check", "list", "preview"):
                self.assertIn("没有带三维动画组件", self.run_tool(action=action, film="u1"))
        animation3d.set_context({"dataRoot": "相对/目录"})
        self.assertIn("必须是完整路径", self.run_tool(action="list"))
        product = Path(fsafety.__file__).resolve().parents[2] / "qa_artifacts" / "a3d-should-not-exist"
        animation3d.set_context({"dataRoot": str(product)})
        self.assertIn("不能设在系统目录、产品自身", self.run_tool(action="list"))
        self.assertFalse(product.exists(), "被拒的目录不能已经建出来")

    def test_check_reports_each_part_without_starting_real_renderer(self):
        report = self.run_tool(action="check")
        self.assertIn("三维动画组件：已内置（测试用程序）", report)
        self.assertIn("显卡加速：测试显卡 A", report)
        self.assertIn("配音：没有可用的语音合成密钥", report)
        self.assertIn("听写核对：这台电脑没带", report)
        self.assertIn(str(self.data), report)
        self.assertIn("三维动画格式：没启用", report)
        self.assertIn("一套产品资料八样（CAD 图、二维图、效果图、三维模型、三维动画、参数表、方案 PPT、说明）", report)
        self.context(enabled=True, packPpt=False)
        self.assertIn("做整套资料时不带方案 PPT", self.run_tool(action="check"))
        self.context(enabled=True)
        self.assertIn("做整套资料时八样都做", self.run_tool(action="check"))

    def test_seed_refreshes_program_templates_but_never_users_own_folder(self):
        self.new_film()
        template = self.data / "影片" / "新片模板" / "film.py"
        settings = self.data / "资料包" / "设置.json"
        settings.write_text('{"公司": "用户改过"}', encoding="utf-8")
        self._seed_file("影片/新片模板/film.py", "print('template v2')\n")
        self.run_tool(action="list")
        self.assertEqual(template.read_text(encoding="utf-8"), "print('template v1')\n", "程序没升级时不重拷")
        self._manifest("t2")
        self.run_tool(action="list")
        self.assertEqual(template.read_text(encoding="utf-8"), "print('template v2')\n", "程序升级后样板跟着换新")
        self.assertEqual(json.loads(settings.read_text(encoding="utf-8")), {"公司": "用户改过"}, "用户自己的设置绝不覆盖")
        self.assertTrue((self.data / "影片" / "试片" / "film.py").is_file(), "已有的片子原样在")
        # 用户自己指定的工作目录（可能就是原来那份生成程序的文件夹）：只补缺的，不换已有的
        self._seed_file("影片/新片模板/film.py", "print('template v3')\n")
        self._manifest("t3")
        self.context(workDir=str(self.data))
        self.run_tool(action="list")
        self.assertEqual(template.read_text(encoding="utf-8"), "print('template v2')\n")

    def test_tool_is_registered_with_required_action(self):
        spec = tools.TOOLS["showcase_animation"]
        self.assertIs(spec["execute"], animation3d.tool_showcase_animation)
        self.assertEqual(spec["parameters"]["required"], ["action"])
        self.assertIn("render", spec["parameters"]["properties"]["action"]["enum"])
        self.assertIn("LiFePO", animation3d.GUIDE.replace("磷酸铁锂", "LiFePO"), "要提醒化学式里的数字也算数字")
        self.assertEqual(self.run_tool(action="guide"), animation3d.GUIDE)
        self.assertIn("action 只能是", self.run_tool(action="explode"))

    def test_context_is_reset_between_rounds(self):
        from owlagent_engine import roundreset

        self.context(enabled=True, language="cn")
        roundreset.reset_round_state()
        self.assertIsNone(animation3d._CONTEXT, "上一轮的格式和工作目录不能漏到下一轮（常驻进程按账号复用）")


if __name__ == "__main__":
    unittest.main()
