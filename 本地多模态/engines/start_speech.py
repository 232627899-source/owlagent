# -*- coding: utf-8 -*-
"""手动启动本地语音服务（语音转文字 + 语音合成），Windows / macOS / Linux 共用。

平时不用跑它：OwlAgent 用到语音时会自己把服务拉起来，闲下来自动关。想让服务一直开着、
或者单独排查语音问题时才用。只依赖 Python 标准库。

    python start_speech.py            启动能启动的服务，如实说明每一个的结果
    python start_speech.py --check    只看现状，不启动

端口被占时先问一句「你是谁」：是自家的语音服务就直接用；是别的程序就说明情况，绝不去结束它。
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
WINDOWS = os.name == "nt"
WAIT_S = 90


def roots():
    """放 engines/ 与 models/ 的目录，与后端、引擎同一口径。"""
    explicit = (os.environ.get("OWLAGENT_LOCAL_MM_DIR") or "").strip()
    if explicit:
        return [Path(explicit).absolute()]
    if WINDOWS:
        return [HERE.parent]
    components = (os.environ.get("OWLAGENT_COMPONENTS_DIR") or "").strip()
    data = (os.environ.get("OWLAGENT_APP_DATA") or "").strip()
    base = Path(os.path.expanduser(components)) if components else (Path(data) if data else Path.home() / ".owlagent" / "app").parent / "components"
    return [base.absolute(), HERE.parent]


def locate(relative):
    places = [root / relative for root in roots()]
    return next((place for place in places if place.exists()), places[0])


def filled(path):
    try:
        return path.is_file() and path.stat().st_size > 0
    except OSError:
        return False


class Service:
    def __init__(self, name, ident, script, port_env, port, model, need):
        self.name, self.ident, self.script = name, ident, HERE / script
        self.port_env, self.port = port_env, int(os.environ.get(port_env) or port)
        self.model, self.need = locate("models/" + model), need

    @property
    def url(self):
        return f"http://127.0.0.1:{self.port}"

    def missing(self):
        """模型缺哪些文件（need 里用 | 隔开的几个有一个就行）。"""
        return [names for names in self.need if not any(filled(self.model / name) for name in names.split("|"))]

    def who(self):
        """端口上是谁：ours＝自家服务，other＝别的程序，free＝没人用。"""
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # 本机地址绝不走代理
        try:
            with opener.open(self.url + "/health", timeout=3) as reply:
                return "ours" if json.loads(reply.read(4096)).get("service") == self.ident else "other"
        except urllib.error.HTTPError:
            return "other"
        except urllib.error.URLError as exc:
            return "free" if isinstance(exc.reason, ConnectionRefusedError) else "other"
        except (OSError, ValueError, AttributeError):
            return "other"

    def start(self, python, log):
        env = dict(os.environ, **{self.port_env: str(self.port)}, PYTHONUTF8="1")
        env.pop("ASR_IDLE_EXIT_S", None)  # 手动启动的一直开着，不自动退出
        env.pop("TTS_IDLE_EXIT_S", None)
        if self.ident == "asr-gpu":
            env["ASR_MODELS_DIR"], cwd = ".", self.model  # 识别库读不了中文路径，进到模型文件夹里用相对路径
        else:
            env["TTS_MODELS_DIR"], cwd = str(self.model.parent), HERE
            env.setdefault("TTS_VOICE", "zf_001")
        options = {"creationflags": 0x08000008} if WINDOWS else {"start_new_session": True}
        return subprocess.Popen([str(python), str(self.script)], cwd=str(cwd), env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log, **options)


SERVICES = (
    ("语音转文字", "asr-gpu", "asr_gpu_server.py", "ASR_GPU_PORT", 38081, "sense-voice", ("tokens.txt", "model.onnx|model.int8.onnx")),
    ("语音合成", "tts", "tts_server.py", "TTS_PORT", 38086, "kokoro", ("kokoro-v1.1-zh.onnx", "voices-v1.1-zh.bin", "config.json")),
)


def install_hint():
    if WINDOWS:
        return "请打开「一键配置」安装「本地语音合成与识别」；只缺语音合成模型时，也可以双击 engines\\下载语音合成模型.cmd。"
    script = HERE.parents[1] / "scripts" / "install-optional.mjs"
    return f'请在终端运行 node "{script}" voice 安装语音组件。'


def bring_up(service, python, only_check):
    """启动一个服务，返回（好了没有, 说明）。"""
    owner = service.who()
    if owner == "ours":
        return True, f"已经在运行 {service.url}"
    if owner == "other":
        return False, f"端口 {service.port} 被别的程序占着，没有启动。请先关掉那个程序，或设环境变量 {service.port_env} 换一个端口（OwlAgent 那边要一起改）。"
    missing = service.missing()
    if missing:
        return False, f"没有启动：{service.model} 里缺 {'、'.join(missing)}。{install_hint()}"
    if not filled(python):
        return False, f"没有启动：缺语音组件自带的 Python（{python}）。{install_hint()}"
    if only_check:
        return False, "没有在运行（装好了，可以启动）"
    with tempfile.NamedTemporaryFile(prefix=f"owl-{service.ident}-", suffix=".log", delete=False) as log:
        process = service.start(python, log)
    print(f"  {service.name}：正在启动…", flush=True)
    deadline = time.monotonic() + WAIT_S
    while time.monotonic() < deadline:
        if service.who() == "ours":
            os.unlink(log.name) if not WINDOWS else None  # 启动成功就不用留日志；Windows 上服务还占着它
            return True, f"已启动 {service.url}"
        if process.poll() is not None:
            break
        time.sleep(0.5)
    tail = Path(log.name).read_text(encoding="utf-8", errors="replace").strip().splitlines()[-8:]
    state = f"启动后自己退出了（退出码 {process.returncode}）" if process.poll() is not None else f"等了 {WAIT_S} 秒还没有准备好"
    return False, f"{state}。完整日志：{log.name}\n    " + "\n    ".join(tail)


def main(argv):
    if any(arg not in ("--check",) for arg in argv):
        print(__doc__)
        return 2
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    python = Path(sys.executable) if WINDOWS else locate("engines/asr-python/bin/python3")
    explicit = (os.environ.get("OWLAGENT_SPEECH_PYTHON") or "").strip()
    if explicit:
        python = Path(explicit)
    good = True
    for row in SERVICES:
        service = Service(*row)
        ok, note = bring_up(service, python, "--check" in argv)
        good = good and ok
        print(f"  [{'正常' if ok else '未就绪'}] {service.name}：{note}", flush=True)
    if good:
        print("两个服务都在后台运行，这个窗口可以关掉。")
    return 0 if good else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
