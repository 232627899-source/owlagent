# -*- coding: utf-8 -*-
"""可选程序在哪：ffmpeg、LibreOffice、Poppler、三维渲染程序、语音服务的 Python、离线对话服务、Node。

引擎侧的唯一真源。候选位置写在同目录 tool_locations.json，后端 media/tool-paths.ts 读同一份、走同样的顺序，
所以同一台机器上两边找到的是同一个程序。

macOS / Linux 的顺序：显式环境变量 → 可选组件目录 → 程序目录里的随包位置 → 系统常见安装位置 → PATH。
Windows 保持原来的位置和先后（程序目录里的「本地多模态」与 vendor），各工具的 Windows 分支由调用方保留。
"""
from __future__ import annotations

import json
import os
import re
import stat
import sys
from pathlib import Path

WINDOWS = os.name == "nt"
APP_ROOT = Path(__file__).resolve().parents[2]
SPEC = json.loads(Path(__file__).with_name("tool_locations.json").read_text(encoding="utf-8"))


def components_dir(env=None) -> Path:
    """macOS / Linux 的可选组件目录：OWLAGENT_COMPONENTS_DIR，缺省放在应用数据目录旁边。"""
    env = os.environ if env is None else env
    explicit = (env.get("OWLAGENT_COMPONENTS_DIR") or "").strip()
    if explicit:
        return Path(explicit).expanduser()
    data = (env.get("OWLAGENT_APP_DATA") or "").strip()
    return (Path(data) if data else Path.home() / ".owlagent" / "app").parent / "components"


def multimodal_roots(env=None) -> list[Path]:
    """放 engines/ 与 models/ 的目录，先后就是查找顺序。显式指定了 OWLAGENT_LOCAL_MM_DIR 就只认它。"""
    env = os.environ if env is None else env
    explicit = (env.get("OWLAGENT_LOCAL_MM_DIR") or "").strip()
    if explicit:
        return [Path(explicit)]
    bundled = APP_ROOT / "本地多模态"
    return [bundled] if WINDOWS else [components_dir(env), bundled]


def component_path(relative: str, env=None) -> Path:
    """组件里的一个文件或文件夹。几处都没有时返回首选位置，给「缺什么」的提示用。"""
    places = [root / relative for root in multimodal_roots(env)]
    return next((place for place in places if place.exists()), places[0])


def _bundled_roots(relative: str, env) -> list[Path]:
    if relative.startswith("vendor/"):
        return [components_dir(env), APP_ROOT]
    return multimodal_roots(env)


def _version_key(path) -> list:
    return [(1, int(part), "") if part.isdigit() else (0, 0, part) for part in re.split(r"(\d+)", str(path))]


def _expand(pattern, root=None) -> list[str]:
    """把路径里的 * 展开（只匹配一层名字），版本号大的排前面；没有 * 就原样返回。"""
    # 根目录由程序或用户给出，只有位置表中的相对路径使用模板语法。
    pattern = os.path.expanduser(str(pattern)) if root is None else str(pattern)
    if "*" not in pattern:
        return [pattern if root is None else str(Path(root) / pattern)]
    found = ["" if root is None else str(root).rstrip("/")]
    for part in pattern.split("/")[1 if root is None else 0:]:
        if "*" not in part:
            found = [base + "/" + part for base in found]
            continue
        rule = re.compile("".join(".*" if ch == "*" else re.escape(ch) for ch in part) + r"\Z")
        grown = []
        for base in found:
            try:
                names = [name for name in os.listdir(base or "/") if rule.match(name)]
            except OSError:
                continue
            grown.extend(base + "/" + name for name in names)
        found = grown
    return sorted((path for path in found if os.path.exists(path)), key=_version_key, reverse=True)


def runnable(path) -> bool:
    try:
        return os.path.isfile(path) and os.access(path, os.X_OK)
    except (OSError, TypeError, ValueError):
        return False


def is_snap(path) -> bool:
    """snap 装的程序，含发行版放在 /usr/bin 下、转手去调 snap 的那种小脚本。"""
    if str(path).startswith("/snap/") or os.path.realpath(path) == "/usr/bin/snap":
        return True
    try:
        with open(path, "rb") as file:
            head = file.read(4096)
    except OSError:
        return False
    return head.startswith(b"#!") and b"/snap/bin/" in head


def _spec(name: str) -> dict:
    if name in SPEC["tools"]:
        return SPEC["tools"][name]
    return next(spec for spec in SPEC["tools"].values() if name in spec.get("exe", ()))


def _tool_directory(base: str) -> str | None:
    """普通缺失文件仍查同目录；遇到权限错误、目录成环等情况时跳过这个位置。"""
    try:
        return base if stat.S_ISDIR(os.stat(base).st_mode) else os.path.dirname(base)
    except FileNotFoundError:
        return os.path.dirname(base)
    except OSError:
        return None


def candidates(name: str, *, env=None, platform: str | None = None, bundled=()) -> list[tuple[str, str]]:
    """macOS / Linux 上真实存在且可执行的候选，按查找顺序排好，每项是（来源, 路径）。
    bundled＝调用方额外知道的随包位置（组件放在自定义目录时），排在约定的随包位置之前。"""
    env = os.environ if env is None else env
    platform = platform or sys.platform
    spec = _spec(name)
    out: list[tuple[str, str]] = []
    deferred: list[tuple[str, str]] = []

    seen = set()

    def consider(source, path):
        if path in seen or not runnable(path):
            return
        seen.add(path)
        (deferred if source in ("system", "path") and is_snap(path) else out).append((source, path))

    def add(source, pattern, root=None):
        for path in _expand(str(pattern).replace("{exe}", name), root):
            consider(source, path)

    explicit = (env.get(spec["env"]) or "").strip()
    if explicit:
        # 环境变量也可以写成目录（Poppler 历来如此）：几个常见的层次都看一眼。
        base = os.path.expanduser(explicit)
        if spec.get("exe"):
            directory = _tool_directory(base)
            if directory is not None:
                for folder in ("bin", "Library/bin", ""):
                    consider("env", str(Path(directory) / folder / name))
        elif os.path.exists(base):
            consider("env", base)
        else:
            add("env", base)
    for place in bundled:
        consider("bundled", str(place))
    for relative in spec.get("bundled", ()):
        for root in _bundled_roots(relative, env):
            add("bundled", relative, root)
    for relative in spec.get("runtime", ()):
        for root in (APP_ROOT.parent, APP_ROOT):
            add("bundled", relative, root / "runtime")
    for pattern in spec.get(platform, ()):
        add("system", pattern)
    for folder in SPEC["binDirs"].get(platform, ()):
        for exe in spec.get("bin", ()):
            add("system", folder + "/" + exe)
    # PATH 里的目录名是原文，只有位置表中的文件名可以替换占位符。
    folders = dict.fromkeys((env.get("PATH") or "").split(os.pathsep))
    for exe in spec.get("bin", ()):
        for folder in folders:
            if os.path.isabs(folder):
                consider("path", os.path.join(folder, exe.replace("{exe}", name)))
    return out + deferred


def find(name: str, **options) -> str | None:
    """找到就返回绝对路径，找不到返回 None。只用于 macOS / Linux；参数同 candidates。"""
    found = candidates(name, **options)
    return found[0][1] if found else None


# ── ffmpeg / ffprobe ────────────────────────────────────────────────────────

_LACKS: dict = {}


def ffmpeg_lacks(ffmpeg: str) -> list[str]:
    """这份 ffmpeg 缺哪些必需的编码器和滤镜（每个文件只探一次）；探不出来按全缺算。"""
    from . import procutil

    try:
        key = (ffmpeg, os.stat(ffmpeg).st_mtime_ns)
    except OSError:
        key = (ffmpeg, 0)
    if key not in _LACKS:
        lacks = []
        for kind, names in SPEC["ffmpegNeeds"].items():
            try:
                done = procutil.run([ffmpeg, "-hide_banner", "-" + kind], capture_output=True, timeout=15)
                listed = set(re.findall(r"^\s*[A-Z.|]+\s+(\S+)", done.stdout.decode("utf-8", "replace"), re.M))
            except Exception:  # noqa: BLE001 跑不起来就是不能用
                listed = set()
            lacks.extend(name for name in names if name not in listed)
        _LACKS[key] = lacks
    return _LACKS[key]


def ffmpeg() -> str:
    """定位 ffmpeg。都没有时返回裸名 ffmpeg，由调用方探测后如实提示。"""
    if WINDOWS:
        env = os.environ.get("OWLAGENT_FFMPEG_BIN")
        if env and os.path.exists(env):
            return env
        bundled = multimodal_roots()[0] / "engines" / "ffmpeg" / "ffmpeg.exe"
        return str(bundled) if bundled.exists() else "ffmpeg"
    found = candidates("ffmpeg")
    if not found:
        return "ffmpeg"
    if found[0][0] in ("env", "bundled") or len(found) == 1:
        return found[0][1]
    # 系统里装了不止一份（常见于精简版和完整版并存）：挑第一份编码器和字幕滤镜齐全的。
    return next((path for _, path in found if not ffmpeg_lacks(path)), found[0][1])


def ffprobe(ffmpeg_path: str) -> str:
    """定位 ffprobe：显式指定 → 与 ffmpeg 同目录 → 单独按同样的顺序找。"""
    env = os.environ.get("OWLAGENT_FFPROBE_BIN")
    if env and os.path.isfile(env):
        return env
    folder = os.path.dirname(ffmpeg_path)
    if folder:
        sibling = os.path.join(folder, "ffprobe.exe" if WINDOWS else "ffprobe")
        if os.path.isfile(sibling):
            return sibling
    return (find("ffprobe") if not WINDOWS else None) or "ffprobe"


def speech_python() -> Path:
    """语音服务专用的 Python（库是单独装的一套，不拿系统 Python 顶替）。没装时返回它该在的位置。"""
    if WINDOWS:
        return multimodal_roots()[0] / "engines" / "asr-python" / "python.exe"
    return Path(find("speech-python") or component_path("engines/asr-python/bin/python3"))


# ── 装不上 / 没装时怎么说 ────────────────────────────────────────────────────

def _linux_package_command(packages: dict) -> str:
    commands = {"apt": "sudo apt install", "dnf": "sudo dnf install", "pacman": "sudo pacman -S", "zypper": "sudo zypper install"}
    for manager, command in commands.items():
        if manager in packages and any(runnable(f"{folder}/{manager}") for folder in ("/usr/bin", "/bin")):
            return f"{command} {packages[manager]}"
    return ""


def install_command(module: str) -> str:
    """可以原样粘贴到终端里的安装命令。"""
    node = find("node") or "node"
    script = APP_ROOT / "scripts" / "install-optional.mjs"
    return f'"{node}" "{script}" {module}'


def install_hint(module: str, windows: str) -> str:
    """缺某个组件时告诉用户怎么装。Windows 用调用方给的原文案；macOS / Linux 给出能直接执行的命令。"""
    if WINDOWS:
        return windows
    spec = SPEC["modules"][module]
    if spec.get("manual"):
        return spec["manual"].replace("{components}", str(components_dir())) + "。"
    own = spec.get("darwin", "") if sys.platform == "darwin" else _linux_package_command(spec.get("linux") or {})
    return f"请在终端运行 {install_command(module)} 安装「{spec['name']}」" + (f"，也可以自己装（{own}）" if own else "") + "。"


def parse_ff_major(banner: bytes) -> int:
    """从 `ffmpeg -version` 的输出认大版本；认不出回 0（纯函数）。
    正式版写 9.0.1，不少 Linux 发行版和静态包写 n9.0.1；从源码仓库编的写 N-118000-g… 或日期 2025-02-17-git-…，
    没有版本号可读，改看 libavutil 的大版本（ffmpeg 4 配 56，此后每升一个大版本加一）。"""
    m = re.search(rb"ffmpeg version n?(\d+)\.\d", banner)
    if m:
        return int(m.group(1))
    m = re.search(rb"^libavutil\s+(\d+)\.", banner, re.M)
    return max(0, int(m.group(1)) - 52) if m else 0
