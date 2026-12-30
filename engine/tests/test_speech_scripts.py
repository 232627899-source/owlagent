# -*- coding: utf-8 -*-
"""本地语音的三个脚本：下载模型、手动启动、识别服务。全部离线：下载用本机假服务器，服务用几行的替身。"""
import contextlib
import hashlib
import http.server
import importlib.util
import io
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import textwrap
import threading
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ENGINES = Path(__file__).resolve().parents[2] / "本地多模态" / "engines"


def _load(name):
    spec = importlib.util.spec_from_file_location("owl_" + name, ENGINES / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@unittest.skipUnless((ENGINES / "download_tts_model.py").is_file(), "这份副本没带本地多模态脚本")
class TestDownload(unittest.TestCase):
    def setUp(self):
        self.module = _load("download_tts_model")
        self.good = os.urandom(3_000_000)
        self.asked = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                outer.asked.append((self.path, self.headers.get("Range")))
                if self.path == "/renewed":
                    if self.headers.get("Range"):
                        self.send_error(416)
                        return
                    self.path = "/good"
                body = {"/good": outer.good, "/changed": outer.good[:2_000_000], "/tampered": bytes(len(outer.good))}.get(self.path)
                if body is None:
                    self.send_error(404)
                    return
                start = int((re.search(r"bytes=(\d+)-", self.headers.get("Range") or "") or [0, 0])[1])
                if start and start >= len(body):
                    self.send_error(416)
                    return
                self.send_response(206 if start else 200)
                self.send_header("Content-Length", str(len(body) - start))
                self.end_headers()
                self.wfile.write(body[start:])

            def log_message(self, *_args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.handle_error = lambda *_args: None  # 客户端发现大小不对会提前断开，不用打印
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.base = f"http://127.0.0.1:{server.server_port}"
        tmp = tempfile.TemporaryDirectory(prefix="owl-tts-")
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        for patch in (mock.patch.object(self.module.time, "sleep"), mock.patch.dict(os.environ, {"no_proxy": "*"})):
            patch.start()
            self.addCleanup(patch.stop)

    def get(self, *paths, older=()):
        with contextlib.redirect_stdout(io.StringIO()):
            return self.module.download_one("m.onnx", len(self.good), hashlib.sha256(self.good).hexdigest(),
                                            [self.base + path for path in paths], older, self.folder)

    def installed(self):
        return (self.folder / "m.onnx").read_bytes() == self.good

    def test_resumes_from_where_it_stopped(self):
        (self.folder / "m.onnx.part").write_bytes(self.good[:1_000_000])
        self.assertTrue(self.get("/good"))
        self.assertTrue(self.installed())
        self.assertEqual(self.asked, [("/good", "bytes=1000000-")])

    def test_leftover_that_can_never_be_continued_is_thrown_away(self):
        """上次下完的是旧版文件（长度到头、内容不对）：以前每次续传都得到 416，永远下不成。"""
        for leftover in (os.urandom(len(self.good)), os.urandom(len(self.good) + 10), os.urandom(500_000)):
            with self.subTest(size=len(leftover)):
                (self.folder / "m.onnx").unlink(missing_ok=True)
                (self.folder / "m.onnx.part").write_bytes(leftover)
                self.assertTrue(self.get("/good"))
                self.assertTrue(self.installed())

    def test_wrong_size_or_content_moves_on_to_the_next_address(self):
        self.assertTrue(self.get("/changed", "/missing", "/tampered", "/good"))
        self.assertTrue(self.installed())

    def test_all_bad_reports_failure_and_leaves_no_fake_file(self):
        self.assertFalse(self.get("/tampered", "/missing"))
        self.assertFalse((self.folder / "m.onnx").exists())

    def test_response_is_closed_before_retry_or_switching_mirrors(self):
        errors = []
        open_url = self.module.urllib.request.urlopen

        def observe(*args, **kwargs):
            self.assertTrue(all(error.closed for error in errors), "重试之前必须释放上一条错误响应")
            try:
                return open_url(*args, **kwargs)
            except urllib.error.HTTPError as error:
                errors.append(error)
                self.addCleanup(error.close)
                raise

        for missing, path, codes in ((True, "/good", [404]), (False, "/renewed", [416])):
            with self.subTest(path=path), mock.patch.object(self.module.urllib.request, "urlopen", observe):
                errors.clear()
                (self.folder / "m.onnx").unlink(missing_ok=True)
                if missing:
                    self.assertTrue(self.get("/missing", path))
                else:
                    (self.folder / "m.onnx.part").write_bytes(self.good[:256])
                    self.assertTrue(self.get(path))
                self.assertEqual([e.code for e in errors], codes)
                self.assertTrue(all(e.closed for e in errors))
                self.assertTrue(self.installed())

    def test_model_from_an_earlier_release_is_kept(self):
        (self.folder / "m.onnx").write_bytes(b"old release")
        self.assertTrue(self.get("/good", older=(11,)))
        self.assertEqual(self.asked, [])

    def test_plan_is_complete(self):
        for name, size, sha256, urls, _older in self.module.PLAN:
            self.assertGreater(size, 0)
            self.assertRegex(sha256, r"^[0-9a-f]{64}$", name)
            self.assertTrue(all(url.startswith("https://") for url in urls))


FAKE_SERVICE = '''
import http.server, json, os, sys
IDENT = %r
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"status": "ok", "service": IDENT}).encode()
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
if os.environ.get("OWL_TEST_CRASH"): print("缺少某个文件"); sys.exit(4)
open(os.environ["OWL_TEST_PIDS"], "a").write("%%d\\n" %% os.getpid())
with http.server.HTTPServer(("127.0.0.1", int(os.environ[%r])), H) as server:
    server.timeout = 0.1
    while not os.path.exists(os.environ["OWL_TEST_PIDS"] + ".stop"):
        server.handle_request()
'''


@unittest.skipUnless((ENGINES / "start_speech.py").is_file(), "这份副本没带本地多模态脚本")
class TestStart(unittest.TestCase):
    def setUp(self):
        self.module = _load("start_speech")
        tmp = tempfile.TemporaryDirectory(prefix="owl-speech-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.pids = self.root / "pids"
        self.pids.write_text("")
        self.processes = []
        self.logs = self.root / "服务 日志"
        self.logs.mkdir()
        # 只把本次服务的日志放进临时目录，服务退出后由 TemporaryDirectory 一起收回。
        def service_log(**options):
            return tempfile.NamedTemporaryFile(dir=self.logs, **options)

        self.module.tempfile = SimpleNamespace(NamedTemporaryFile=service_log)
        start = self.module.Service.start

        def remember(service, python, log):
            process = start(service, python, log)
            self.processes.append(process)
            return process

        patcher = mock.patch.object(self.module.Service, "start", remember)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self._stop_mine)
        for name, ident, port_env in (("asr_gpu_server.py", "asr-gpu", "ASR_GPU_PORT"), ("tts_server.py", "tts", "TTS_PORT")):
            (self.root / name).write_text(FAKE_SERVICE % (ident, port_env), encoding="utf-8")
        for rel in ("sense-voice/tokens.txt", "sense-voice/model.int8.onnx", "kokoro/kokoro-v1.1-zh.onnx", "kokoro/voices-v1.1-zh.bin", "kokoro/config.json"):
            path = self.root / "models" / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("x")
        self.ports = [self._free_port(), self._free_port()]
        for patch in (mock.patch.object(self.module, "HERE", self.root), mock.patch.object(self.module, "WAIT_S", 20), mock.patch.dict(os.environ, {
            "OWLAGENT_LOCAL_MM_DIR": str(self.root), "OWLAGENT_SPEECH_PYTHON": sys.executable, "OWL_TEST_PIDS": str(self.pids),
            "ASR_GPU_PORT": str(self.ports[0]), "TTS_PORT": str(self.ports[1]),
        })):
            patch.start()
            self.addCleanup(patch.stop)

    def test_component_home_and_relative_folders_are_stable_for_services(self):
        with mock.patch.object(self.module, "WINDOWS", False), mock.patch.dict(os.environ, {
            "HOME": str(self.root), "USERPROFILE": str(self.root), "OWLAGENT_LOCAL_MM_DIR": " ",
            "OWLAGENT_COMPONENTS_DIR": "  ~/自定义 组件  ",
        }):
            self.assertEqual(self.module.roots(), [self.root / "自定义 组件", self.root.parent])
            os.environ["OWLAGENT_COMPONENTS_DIR"] = "  另放 组件  "
            self.assertEqual(self.module.roots(), [Path.cwd() / "另放 组件", self.root.parent])
            os.environ["OWLAGENT_LOCAL_MM_DIR"] = "  专用 模型  "
            self.assertEqual(self.module.roots(), [Path.cwd() / "专用 模型"])

    @staticmethod
    def _free_port():
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            return probe.getsockname()[1]

    def _stop_mine(self):
        # Windows 的 venv 会多一层启动进程。让服务自己关套接字并等待启动进程退出，
        # 临时目录才能安全回收，也不用对可能已被复用的 PID 发信号。
        self.pids.with_suffix(".stop").touch()
        for process in self.processes:
            process.wait(timeout=10)

    def run_main(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = self.module.main(list(args))
        return code, out.getvalue()

    def test_starts_both_and_reuses_them_next_time(self):
        code, text = self.run_main()
        self.assertEqual(code, 0, text)
        self.assertEqual(len(self.pids.read_text().split()), 2)
        code, text = self.run_main()
        self.assertEqual((code, text.count("已经在运行")), (0, 2), text)
        self.assertEqual(len(self.pids.read_text().split()), 2, "已经在运行的不许再起一份")

    def test_port_used_by_another_program_is_left_alone(self):
        with socket.socket() as stranger:
            stranger.bind(("127.0.0.1", self.ports[0]))
            stranger.listen()
            with mock.patch.object(self.module.urllib.request.OpenerDirector, "open", side_effect=TimeoutError()):
                ok, note = self.module.bring_up(self.module.Service(*self.module.SERVICES[0]), Path(sys.executable), False)
            self.assertFalse(ok)
            self.assertIn(f"端口 {self.ports[0]} 被别的程序占着", note)
            self.assertGreaterEqual(stranger.fileno(), 0)
        self.assertEqual(self.pids.read_text(), "")

    def test_missing_model_is_named_and_the_other_service_still_starts(self):
        (self.root / "models/kokoro/voices-v1.1-zh.bin").write_bytes(b"")
        code, text = self.run_main()
        self.assertEqual(code, 1)
        self.assertIn("voices-v1.1-zh.bin", text)
        self.assertIn("[正常] 语音转文字", text)
        self.assertIn("[未就绪] 语音合成", text, "没起来的绝不能打印成功")

    def test_service_that_dies_reports_why(self):
        with mock.patch.dict(os.environ, {"OWL_TEST_CRASH": "1"}):
            code, text = self.run_main()
        self.assertEqual(code, 1)
        self.assertIn("退出码 4", text)
        self.assertIn("缺少某个文件", text)
        logs = list(self.logs.glob("*.log"))
        self.assertEqual(len(logs), len(self.module.SERVICES))
        for log in logs:
            self.assertIn(f"完整日志：{log}\n", text)

    def test_check_only_looks(self):
        code, text = self.run_main("--check")
        self.assertEqual(code, 1)
        self.assertIn("可以启动", text)
        self.assertEqual(self.pids.read_text(), "")


@unittest.skipUnless((ENGINES / "asr_gpu_server.py").is_file(), "这份副本没带本地多模态脚本")
class TestRecognitionServer(unittest.TestCase):
    def run_server_code(self, code, sherpa="", **env):
        """在独立进程里载入识别服务（重依赖换成空壳），跑一小段代码。"""
        with tempfile.TemporaryDirectory(prefix="owl-asr-") as tmp:
            stubs = {
                "uvicorn": "", "pydantic": "class BaseModel: pass",
                "fastapi/__init__": "class HTTPException(Exception): pass\nclass FastAPI:\n    def __init__(self, **k): pass\n"
                                    "    def get(self, *a, **k): return lambda f: f\n    post = get\n",
                "fastapi/responses": "class StreamingResponse: pass", "sherpa_onnx/__init__": "__version__ = 'test'\n" + textwrap.dedent(sherpa),
            }
            for name, body in stubs.items():
                path = Path(tmp) / f"{name}.py"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(body, encoding="utf-8")
            model = Path(tmp) / "模型"
            model.mkdir()
            for name in ("tokens.txt", "model.int8.onnx"):
                (model / name).write_text("x")
            script = f"import sys\nsys.path[:0] = [{tmp!r}, {str(ENGINES)!r}]\nimport asr_gpu_server as s\n" + textwrap.dedent(code)
            clean = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON")}
            # 服务给中文路径创建的模型联接随这次测试一起清理。
            public = Path(tmp) / "public"
            public.mkdir()
            child_env = {**clean, "ASR_MODELS_DIR": str(model), **env}
            # Windows 不区分变量名大小写，调用方也可能传入 Public。
            child_env = {k: v for k, v in child_env.items() if k.upper() != "PUBLIC"}
            child_env["PUBLIC"] = str(public)
            return subprocess.run([sys.executable, "-B", "-c", script], capture_output=True, timeout=60,
                                  env=child_env)

    RECOGNIZER = """
        class OfflineRecognizer:
            used = []
            @classmethod
            def from_sense_voice(cls, provider, **options):
                cls.used.append(provider)
                return object()
    """

    def test_messages_never_break_model_loading_whatever_the_console_encoding(self):
        done = self.run_server_code("sys.exit(0 if s.load_model() else 5)", self.RECOGNIZER, PYTHONIOENCODING="ascii", LC_ALL="C")
        self.assertEqual(done.returncode, 0, done.stderr.decode("utf-8", "replace"))

    def test_graphics_card_only_used_when_the_library_supports_it(self):
        code = """
            s._gpu_found = (True, "NVIDIA RTX 测试", 0)
            assert s.load_model()
            assert s.sherpa_onnx.OfflineRecognizer.used == ["cpu"], s.sherpa_onnx.OfflineRecognizer.used
            assert s.current_device == "CPU", "没用上显卡就不能说用了"
            open(s.Path(s.sherpa_onnx.__file__).parent / "libonnxruntime_providers_cuda.so", "w").close()
            assert s.load_model()
            assert s.sherpa_onnx.OfflineRecognizer.used == ["cpu", "cuda"]
            assert s.current_device == "GPU (CUDA)"
        """
        done = self.run_server_code(code, self.RECOGNIZER)
        self.assertEqual(done.returncode, 0, done.stderr.decode("utf-8", "replace"))


def _shell(env, node=None):
    """Windows 只用 Git 的 sh 跑原启动脚本，不尝试调用 WSL 或用户配置。"""
    if os.name != "nt":
        return "/bin/sh"
    git = shutil.which("git")
    if not git:
        raise AssertionError("运行 POSIX 脚本测试需要 Git for Windows")
    shell = Path(git).resolve().parents[1] / "usr/bin/sh.exe"
    if not shell.is_file():
        raise AssertionError("找不到 Git for Windows 的 sh.exe")
    home = env["HOME"]
    env.update(SystemRoot=os.environ["SystemRoot"], USERPROFILE=home, TEMP=home, TMP=home,
               PATH=os.pathsep.join(([str(node.parent)] if node else []) + [str(shell.parent)]),
               LC_ALL="C.UTF-8", OWLAGENT_WER_DUMPS="0")
    return str(shell)


@unittest.skipIf(os.name != "nt" and not shutil.which("node"), "macOS / Linux 的启动脚本，要用到 Node")
class TestShellEntrances(unittest.TestCase):
    """从终端直接运行两个脚本（没有任何环境变量）：要能自己找到组件装在哪。"""

    def test_finds_components_beside_the_data_folder(self):
        source = ENGINES.parents[1] / "scripts"
        node_exe = shutil.which("node")
        self.assertIsNotNone(node_exe, "启动脚本测试需要 Node")
        node = Path(node_exe).resolve()
        for layout in ("source", "installed"):
            with self.subTest(layout=layout), tempfile.TemporaryDirectory(prefix="owl-shell-") as folder:
                base = Path(folder).resolve()
                home = base / "home"
                home.mkdir()
                root = base / "source"
                components = home / ".owlagent/components"
                if layout == "installed":
                    install = base / "OwlAgent.app/Contents/Resources" if sys.platform == "darwin" else base
                    root = install / "app"
                    bundled_node = install / "runtime/node/bin/node"
                    bundled_node.parent.mkdir(parents=True)
                    if os.name == "nt":
                        # 从安装目录的 Unix 入口调用真实 Node。只让本次进程按 Linux 判断布局。
                        probe = base / "linux.cjs"
                        probe.write_text("Object.defineProperty(process, 'platform', {value:'linux'});\n", encoding="utf-8")
                        bundled_node.write_text('#!/bin/sh\nexec "$TEST_NODE" --require "$TEST_PLATFORM" "$@"\n',
                                                encoding="utf-8", newline="\n")
                    else:
                        bundled_node.symlink_to(node)
                    if sys.platform != "darwin":
                        components = install / "data/components"
                # 只复制入口和 --where 所需模块，绝不在现有安装的 data 里放测试组件。
                scripts = root / "scripts"
                scripts.mkdir(parents=True)
                for name in ("start-speech.sh", "start-local-chat.sh", "install-optional.mjs",
                             "supervisor-policy.mjs", "archive-read.mjs", "process-mark.mjs"):
                    shutil.copyfile(source / name, scripts / name)
                python = components / "engines/asr-python/bin/python3"
                python.parent.mkdir(parents=True)
                python.write_text('#!/bin/sh\necho "用的是组件里的 Python：$@"\n', encoding="utf-8", newline="\n")
                python.chmod(0o755)
                env = {"HOME": str(home), "PATH": os.path.dirname(shutil.which("node")) + ":/usr/bin:/bin"}

                shell = _shell(env, node if layout == "source" else None)
                if os.name == "nt" and layout == "installed":
                    env.update(TEST_NODE=node.as_posix(), TEST_PLATFORM=probe.as_posix())

                def run(script):
                    return subprocess.run([shell, (scripts / script).as_posix(), "--check"],
                                          capture_output=True, text=True, encoding="utf-8", timeout=30, env=env)

                done = run("start-speech.sh")
                self.assertEqual(done.returncode, 0, done.stderr)
                self.assertIn("用的是组件里的 Python", done.stdout)
                self.assertIn("start_speech.py --check", done.stdout)
                server = components / "engines/local-chat/runtime/llama-server"
                server.parent.mkdir(parents=True)
                server.write_text("#!/bin/sh\n", newline="\n")
                server.chmod(0o755)
                missing = run("start-local-chat.sh")
                self.assertEqual(missing.returncode, 1, missing.stderr)
                self.assertIn("没有找到模型文件", missing.stderr)
                # Windows 上 Node 输出原生目录，sh 在其后拼接 Unix 子目录。
                message = missing.stderr.replace("/", os.sep) if os.name == "nt" else missing.stderr
                self.assertIn(str(components / "engines/local-chat"), message, "缺模型时要指出放在哪")


class TestLocalChatScript(unittest.TestCase):
    """离线对话启动脚本：密钥只有自己能读、坏了不悄悄覆盖；参数与 Windows 一致；外来的 LLAMA_ARG_* 不生效。"""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="owl-chat-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.server = self.root / "llama-server"
        self.server.write_text('#!/bin/sh\n[ "$1" = --version ] && exit 0\nprintf "%s\\n" "$@"\n'
                               'echo "KEY=$LLAMA_API_KEY"\necho "ARG=${LLAMA_ARG_HOST:-none}"\n', newline="\n")
        self.server.chmod(0o755)
        (self.root / "model.gguf").write_text("x")
        self.key = self.root / ".owlagent/local-chat/access.txt"

    def run_script(self, **env):
        script = ENGINES.parents[1] / "scripts" / "start-local-chat.sh"
        base = {"HOME": str(self.root), "PATH": "/usr/bin:/bin", "OWLAGENT_COMPONENTS_DIR": str(self.root / "components"),
                "OWLAGENT_LLAMA_SERVER": str(self.server), "OWLAGENT_CHAT_MODEL": str(self.root / "model.gguf")}
        args = [_shell(base)]
        if os.name == "nt":
            # NTFS 的 stat 不提供 POSIX 模式位。记录真实 mkdir 时的掩码和 chmod 成功后的参数。
            observe = (
                'umask 022\n'
                'mkdir() { command mkdir "$@" || return $?; '
                'if [ "$*" = "-p $HOME/.owlagent/local-chat" ]; then umask > "$HOME/mask"; fi; }\n'
                'chmod() { command chmod "$@" || return $?; '
                'if [ "$2" = "$HOME/.owlagent/local-chat/access.txt" ]; then echo "$1" > "$HOME/mode"; fi; }\n'
                '. "$0"\n'
            )
            args.extend(["-c", observe])
        return subprocess.run([*args, script.as_posix()], capture_output=True, text=True, encoding="utf-8",
                              timeout=30, env={**base, **env})

    def test_manual_chat_and_speech_use_component_paths_without_node(self):
        scripts = self.root / "启动 脚本"
        scripts.mkdir()
        names = ("start-local-chat.sh", "start-speech.sh")
        for name in names:
            shutil.copyfile(ENGINES.parents[1] / "scripts" / name, scripts / name)
        model = "engines/local-chat/qwen2.5-1.5b-instruct-q4_k_m.gguf"
        python = "engines/asr-python/bin/python3"
        check = '[ "$OWLAGENT_COMPONENTS_DIR" = "$HOME/自定义 组件" ] || exit 2\n'
        self.server.write_text('#!/bin/sh\n[ "$1" = --version ] && exit 0\n' + check +
                               f'[ "$1" = -m ] && [ "$2" = "$EXPECTED/{model}" ]\n', encoding="utf-8", newline="\n")
        env = {"HOME": str(self.root), "PATH": "/usr/bin:/bin", "OWLAGENT_WER_DUMPS": "0",
               "OWLAGENT_COMPONENTS_DIR": "  ~/自定义 组件  ", "OWLAGENT_NODE": "no-such-node"}
        shell = _shell(env)
        for directory in ("自定义 组件", "另放 组件"):
            folder = self.root / directory
            (folder / model).parent.mkdir(parents=True)
            (folder / model).write_text("fixture")
            (folder / python).parent.mkdir(parents=True)
            (folder / python).write_text('#!/bin/sh\n' + check + f'[ "$0" = "$EXPECTED/{python}" ] && [ "$2" = --check ]\n',
                                         encoding="utf-8", newline="\n")
            (folder / python).chmod(0o755)
            if directory == "另放 组件":
                env["OWLAGENT_LOCAL_MM_DIR"] = "  另放 组件  "
            for name in names:
                with self.subTest(directory=directory, script=name):
                    launch = ('export HOME="$PWD" EXPECTED="$PWD/$1" OWLAGENT_LLAMA_SERVER="$PWD/llama-server"\n'
                              'exec /bin/sh "启动 脚本/$2" --check')
                    done = subprocess.run([shell, "-c", launch, "test", directory, name], cwd=self.root,
                                          capture_output=True, text=True, encoding="utf-8", timeout=30, env=env)
                    self.assertEqual(done.returncode, 0, done.stderr)

            server = folder / "engines/local-chat/runtime/llama-server"
            server.parent.mkdir(parents=True)
            shutil.copyfile(self.server, server)
            server.chmod(0o755)
            for name in names:
                with self.subTest(directory=directory, script=name, executable_is_directory=True):
                    launch = ('export HOME="$PWD" EXPECTED="$PWD/$1" OWLAGENT_LLAMA_SERVER="$PWD" OWLAGENT_SPEECH_PYTHON="$PWD"\n'
                              'exec /bin/sh "启动 脚本/$2" --check')
                    done = subprocess.run([shell, "-c", launch, "test", directory, name], cwd=self.root,
                                          capture_output=True, text=True, encoding="utf-8", timeout=30, env=env)
                    self.assertEqual(done.returncode, 0, done.stderr)

    def test_private_key_and_local_only_service(self):
        done = self.run_script(LLAMA_ARG_HOST="0.0.0.0")
        self.assertEqual(done.returncode, 0, done.stderr)
        lines = done.stdout.splitlines()
        self.assertEqual(lines[lines.index("--host") + 1], "127.0.0.1")
        self.assertEqual(lines[lines.index("--port") + 1], "18792")
        self.assertIn("ARG=none", lines)
        key = self.key.read_text()
        self.assertRegex(key, r"^[0-9a-f]{48}$")
        self.assertIn("KEY=" + key, lines)
        self.assertNotIn(key, lines[:lines.index("KEY=" + key)][lines.index("-m"):], "密钥不能出现在命令行参数里")
        if os.name == "nt":
            mask = int((self.root / "mask").read_text(), 8)
            self.assertEqual(0o777 & ~mask, 0o700)
            self.assertEqual(0o666 & ~mask, 0o600)
            self.assertEqual(int((self.root / "mode").read_text(), 8), 0o600)
        else:
            self.assertEqual(self.key.stat().st_mode & 0o777, 0o600)
            self.assertEqual(self.key.parent.stat().st_mode & 0o777, 0o700)
        again = self.run_script()
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(self.key.read_text(), key, "密钥要一直不变，否则模型配置里填的就失效了")

    def test_damaged_key_stops_and_is_not_overwritten(self):
        self.key.parent.mkdir(parents=True)
        for bad in ("short", "Z" * 48, ""):
            self.key.write_text(bad)
            done = self.run_script()
            self.assertEqual(done.returncode, 1)
            self.assertIn("密钥格式不正确", done.stderr)
            self.assertEqual(self.key.read_text(), bad)

    def test_missing_parts_are_explained(self):
        done = self.run_script(OWLAGENT_CHAT_MODEL=str(self.root / "没有.gguf"))
        self.assertEqual(done.returncode, 1)
        self.assertIn("没有找到模型文件", done.stderr)
        self.server.write_text("#!/bin/sh\nexit 1\n", newline="\n")
        self.assertIn("运行不起来", self.run_script().stderr)


if __name__ == "__main__":
    unittest.main()
