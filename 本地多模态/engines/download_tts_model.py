# -*- coding: utf-8 -*-
"""下载 Kokoro-82M v1.1-zh 中文语音合成模型到「本地多模态/models/kokoro」。

Kokoro-82M 是 Apache 2.0 协议的开源小模型，纯 CPU 就能跑，中文专版带 103 个音色。
Windows 双击「下载语音合成模型.cmd」；macOS / Linux 用 scripts/install-optional.mjs voice（连运行环境一起装）。

支持断点续传；每个文件下完都核对大小和 SHA-256；几个地址轮流试；已经装好的不会重复下。
只用 Python 标准库。
"""
import hashlib
import os
import sys
import time
import urllib.error
import urllib.request
from contextlib import suppress
from pathlib import Path

MODELS_DIR = Path(__file__).resolve().parent.parent / "models" / "kokoro"
_RELEASE = "github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1"
_CONFIG = "hexgrad/Kokoro-82M-v1.1-zh/resolve/01e7505bd6a7a2ac4975463114c3a7650a9f7218/config.json"


def _release(name):
    return [f"https://gh-proxy.com/https://{_RELEASE}/{name}", f"https://ghfast.top/https://{_RELEASE}/{name}", f"https://{_RELEASE}/{name}"]


# 文件名、大小、SHA-256、下载地址、以前发布过的同名文件的大小（装着那一版的不用重下，两版都能用）
PLAN = [
    ("kokoro-v1.1-zh.onnx", 325506167, "859f9ded9f53be16c24857cdab3254a45da53c3afd5ba6ef134c7de3f822e326", _release("kokoro-v1.1-zh.onnx"), (343605188,)),
    ("voices-v1.1-zh.bin", 53815880, "14cb6186c99e4f6016871405f62046c5df863ae27465cbdc4ee08be7dd703acd", _release("voices-v1.1-zh.bin"), ()),
    ("config.json", 3228, "bc333efa5ce4ceff433c8c8e5d027a1eca0166001e4e4a62bea2d26ff7a46890",
     ["https://modelscope.cn/models/hexgrad/Kokoro-82M-v1.1-zh/resolve/master/config.json", "https://hf-mirror.com/" + _CONFIG, "https://huggingface.co/" + _CONFIG], ()),
]
CHUNK = 1 << 20


def human(size):
    return f"{size / 1048576:.1f}MB"


def _size(path):
    try:
        return path.stat().st_size
    except OSError:
        return 0


def _digest(path):
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        while block := file.read(CHUNK):
            digest.update(block)
    return digest.hexdigest()


def fetch(url, part, expect):
    """从一个地址下载，接着 part 已有的部分。接不上就从头下；长度不对抛 OSError。"""
    have = _size(part)
    request = urllib.request.Request(url, headers={"User-Agent": "OwlAgent-Optional/1", **({"Range": f"bytes={have}-"} if have else {})})
    try:
        reply = urllib.request.urlopen(request, timeout=60)
    except urllib.error.HTTPError as exc:
        if exc.code == 416 and have:  # 已有的部分接不上了（对方换过文件，或上次多下了）：丢掉，从头来
            with suppress(OSError):
                exc.close()
            part.unlink()
            return fetch(url, part, expect)
        raise
    with reply:
        resumed = reply.status == 206
        got = have if resumed else 0
        total = got + int(reply.headers.get("Content-Length") or 0)
        if total != got and total != expect:
            raise OSError(f"对方的文件是 {total} 字节，应为 {expect} 字节")
        with open(part, "ab" if resumed else "wb") as out:
            started, before, shown = time.time(), got, 0.0
            while block := reply.read(CHUNK):
                out.write(block)
                got += len(block)
                if time.time() - shown > 0.5 or got == expect:
                    shown = time.time()
                    speed = (got - before) / 1048576 / max(shown - started, 0.1)
                    print(f"\r    {human(got)}/{human(expect)}  {speed:.1f}MB/s ", end="", flush=True)
    print()
    if got != expect:
        raise OSError(f"只收到 {got} 字节，应为 {expect} 字节")


def download_one(name, expect, sha256, urls, older=(), folder=None):
    target = (folder or MODELS_DIR) / name
    if _size(target) in older or (_size(target) == expect and _digest(target) == sha256):
        print(f"  [已在] {name}（{human(_size(target))}）")
        return True
    part = target.with_name(target.name + ".part")
    for turn in range(2 * len(urls)):
        url = urls[turn % len(urls)]
        if _size(part) >= expect and _digest(part) != sha256:
            part.unlink()  # 上次留下的、已经够长但内容不对的：不丢掉的话每次续传都会失败
        if _size(part) != expect:
            print(f"  [下载] {name}  从 {url.split('/')[2]}（已下 {human(_size(part))}/{human(expect)}）")
            try:
                fetch(url, part, expect)
            except (OSError, ValueError) as exc:
                # HTTPError 仍持有服务器响应。换地址之前关掉，不要等回收器清理连接。
                if isinstance(exc, urllib.error.HTTPError):
                    with suppress(OSError):
                        exc.close()
                print(f"\n  [换一个地址] {name}：{exc}")
                time.sleep(1)
                continue
        if _digest(part) == sha256:
            os.replace(part, target)
            print(f"  [完成] {name}")
            return True
        part.unlink()
        print(f"  [校验失败] {name} 的内容和登记的不一样，已丢弃，换一个地址重下")
    return False


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    print(f"下载 Kokoro-82M 中文语音模型（约 380MB，断了可以接着下）到 {MODELS_DIR}")
    failed = [row[0] for row in PLAN if not download_one(*row)]
    if failed:
        print(f"没有下好：{'、'.join(failed)}。检查网络后重新运行即可，已下好的部分会接着用。")
        return 1
    print("全部就绪，「朗读语音」里选「本地语音合成」就能用。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
