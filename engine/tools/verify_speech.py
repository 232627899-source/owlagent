"""本地语音真机验收：真加载两个模型，把一段中文念成音频，再转回文字，看对不对得上。

用引擎虚拟环境里的 Python 直接运行这个文件。

需要先装好语音组件（macOS / Linux：node scripts/install-optional.mjs voice）。两个服务起在临时端口上，
不碰正在用的那一套；结束时只停自己起的进程。加载模型时约占 1 GB 内存。
"""
from __future__ import annotations

import difflib
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from owlagent_engine import procutil, toolpaths  # noqa: E402
from owlagent_engine.net import direct_opener  # noqa: E402

TEXT = "今天下午三点，我们在会议室讨论新产品的报价方案。"


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def post(url: str, body: dict, timeout: float) -> bytes:
    import urllib.request

    request = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with direct_opener().open(request, timeout=timeout) as reply:
        return reply.read()


def start(script: str, env: dict, cwd: Path, port: int, log) -> subprocess.Popen:
    process = procutil.popen([str(toolpaths.speech_python()), str(toolpaths.component_path("engines/" + script))],
                             cwd=str(cwd), env={**os.environ, **env}, stdout=log, stderr=log)
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline and process.poll() is None:
        try:
            direct_opener().open(f"http://127.0.0.1:{port}/health", timeout=2).read()
            return process
        except OSError:
            time.sleep(0.3)
    raise SystemExit(f"{script} 没有起来，日志：{log.name}")


def main() -> int:
    if not toolpaths.speech_python().is_file():
        raise SystemExit("没有安装语音组件。" + toolpaths.install_hint("voice", "请用「一键配置」安装。"))
    folder = Path(tempfile.mkdtemp(prefix="owl-speech-check-"))
    kokoro, sense = toolpaths.component_path("models/kokoro"), toolpaths.component_path("models/sense-voice")
    running = []
    result: dict = {"python": str(toolpaths.speech_python()), "folder": str(folder)}
    try:
        with open(folder / "tts.log", "wb") as log:
            port = free_port()
            running.append(start("tts_server.py", {"TTS_PORT": str(port), "TTS_MODELS_DIR": str(kokoro.parent)}, folder, port, log))
            started = time.monotonic()
            audio = post(f"http://127.0.0.1:{port}/speak", {"text": TEXT}, 600)
            result["first_speak_s"] = round(time.monotonic() - started, 1)
            started = time.monotonic()
            post(f"http://127.0.0.1:{port}/speak", {"text": TEXT}, 600)
            result["next_speak_s"] = round(time.monotonic() - started, 1)
            procutil.kill_tree(running.pop())
        speech = folder / "中文 音频.wav"
        speech.write_bytes(audio)
        with wave.open(str(speech)) as file:
            result["audio_s"] = round(file.getnframes() / file.getframerate(), 1)
        with open(folder / "asr.log", "wb") as log:
            port = free_port()
            running.append(start("asr_gpu_server.py", {"ASR_GPU_PORT": str(port), "ASR_MODELS_DIR": "."}, sense, port, log))
            started = time.monotonic()
            raw = post(f"http://127.0.0.1:{port}/transcribe", {"audio_path": str(speech), "use_gpu": True, "num_threads": 4}, 600).decode("utf-8")
            result["transcribe_s"] = round(time.monotonic() - started, 1)
        last = json.loads([line for line in raw.splitlines() if line.startswith("data:")][-1][5:])
        result.update(heard=last.get("text"), device=last.get("device"), error=last.get("error"))

        def plain(text):
            return "".join(ch for ch in text or "" if ch.isalnum()).replace("3", "三")

        result["similarity"] = round(difflib.SequenceMatcher(None, plain(TEXT), plain(result["heard"])).ratio(), 3)
        result["ok"] = result["similarity"] >= 0.85 and result["audio_s"] > 2
    finally:
        for process in running:
            procutil.kill_tree(process)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
