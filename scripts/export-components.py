"""Export modular Windows components from the verified offline build archives."""
import hashlib
import json
import sys
import tempfile
import threading
import zipfile
import zlib
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path

NAMES = {
    "browser": "浏览器自动化", "office": "文档转换与预览", "media": "音视频处理",
    "voice": "本地语音合成与识别", "animation": "三维动画与听写",
    "promo": "宣传片与视频分析", "chat": "离线对话小模型",
}
FFMPEG = "app/本地多模态/engines/ffmpeg/"
EXTRA_MODELS = "app/本地多模态/engines/animation3d/lib/assets_extra/"
SPEECH_SCRIPTS = tuple("app/本地多模态/engines/" + name for name in (
    "tts_server.py", "asr_gpu_server.py", "start_speech.py", "download_tts_model.py", "下载语音合成模型.cmd"))
# 旧包里有、已经被上面几个取代的，不再往新包里带。
RETIRED = ("app/本地多模态/engines/下载语音合成模型.py",)
TEMPLATE_MODELS = ("Demo-101.blend", "Demo-100.blend")
PROMO_FONTS = "app/engine/owlagent_engine/plugins/showcase_promo/fonts/"


DECK_MODULES = "app/tools/training-deck/node_modules/"
OFFICE_MODULES = "app/vendor/pdf-reader/node_modules/"
PDF_LIBS = ("pdfjs-dist/", "@napi-rs/canvas/", "@napi-rs/canvas-win32-x64-msvc/")


_CHUNK = 1024 * 1024
_POPPLER = "app/vendor/poppler/Library/"
_LARGE_BINARIES = (".bin", ".onnx", ".sf2", ".gguf", ".exe", ".dll", ".node", ".pyd")


def _write_encoded(dest, source, name, stream, method, size):
    """Copy an existing verified data stream without a second compression pass."""
    info = zipfile.ZipInfo(name, source.date_time)
    info.compress_type = method
    info.CRC = source.CRC
    info.file_size = source.file_size
    info.compress_size = size
    info.header_offset = dest.fp.tell()
    dest.fp.write(info.FileHeader(zip64=max(size, source.file_size) > zipfile.ZIP64_LIMIT))
    remaining = size
    while remaining:
        data = stream.read(min(remaining, _CHUNK))
        if not data:
            raise EOFError(source.filename)
        dest.fp.write(data)
        remaining -= len(data)
    dest.start_dir = dest.fp.tell()
    dest.filelist.append(info)
    dest.NameToInfo[name] = info


def copy_entry(archive, source, dest, name):
    if source.flag_bits & 1 or source.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
        raise ValueError(source.filename)
    if name in dest.NameToInfo or name.startswith("/") or set(name.split("/")) & {"", "..", "."} or "\\" in name or ":" in name:
        raise ValueError(name)
    # Some fast Deflate encoders inflate high-entropy data. Compare actual sizes, never
    # load an entire model into memory, and keep the original if it was already smaller.
    if source.file_size >= 8 * _CHUNK and name.lower().endswith(_LARGE_BINARIES):
        with tempfile.TemporaryFile(dir=Path(dest.filename).parent) as trial:
            encoder = zlib.compressobj(4, zlib.DEFLATED, -15)
            with archive.open(source) as data:
                while chunk := data.read(_CHUNK):
                    trial.write(encoder.compress(chunk))
            trial.write(encoder.flush())
            size = trial.tell()
            if size < min(source.file_size, source.compress_size):
                trial.seek(0)
                _write_encoded(dest, source, name, trial, zipfile.ZIP_DEFLATED, size)
                print("repacked", name, source.compress_size - size, flush=True)
                return
    if source.compress_size >= source.file_size:
        with archive.open(source) as data:
            _write_encoded(dest, source, name, data, zipfile.ZIP_STORED, source.file_size)
        return
    with archive.open(source):
        offset = archive.fp.tell()
    archive.fp.seek(offset)
    _write_encoded(dest, source, name, archive.fp, source.compress_type, source.compress_size)


def build(previous, output):
    """Repartition verified modules and migrate legacy embedded assets exactly once."""
    modules = output / "modules"
    modules.mkdir(parents=True, exist_ok=True)
    source = previous / "OwlAgent-components"
    index = json.loads((source / "components.json").read_text(encoding="utf-8-sig"))
    locks = {key: threading.Lock() for key in NAMES}
    with ExitStack() as stack:
        dest = {key: stack.enter_context(zipfile.ZipFile(modules / (key + ".zip"), "x")) for key in NAMES}

        def add(src, entry, original, name):
            # Poppler import libraries, pkg-config entries and headers are SDK inputs only.
            if name in RETIRED:
                return
            if name.startswith((_POPPLER + "lib/", _POPPLER + "include/")) and name.endswith((".lib", ".h", ".pc")):
                return
            if name.startswith(DECK_MODULES) and name[len(DECK_MODULES):].startswith(PDF_LIBS):
                name = OFFICE_MODULES + name[len(DECK_MODULES):]
                target = "office"
            elif name.startswith(FFMPEG):
                target = "media"
            elif name.startswith(PROMO_FONTS):
                target = "promo"
            elif name.startswith(("app/vendor/libreoffice/", "app/vendor/poppler/", "app/vendor/licenses/")) or name == "app/vendor/manifest.json":
                target = "office"
            elif original:
                target = original
            else:
                return
            with locks[target]:
                archive = dest[target]
                if name in archive.NameToInfo:
                    old = archive.getinfo(name)
                    if old.CRC != entry.CRC or old.file_size != entry.file_size:
                        raise ValueError(f"Conflicting component files: {name}")
                    return
                if name in SPEECH_SCRIPTS:
                    return  # 一律用仓库里的当前版本，在下面统一写入
                copy_entry(src, entry, archive, name)

        primary = previous / "OwlAgent.zip"
        if primary.is_file():
            with zipfile.ZipFile(primary) as src:
                for entry in src.infolist():
                    add(src, entry, None, entry.filename.removeprefix("OwlAgent/"))
        elif {row["id"] for row in index} != set(NAMES):
            raise ValueError("Missing primary archive for legacy modules")

        def copy_module(row):
            key = row["id"]
            if key not in NAMES:
                raise ValueError(key)
            path = source / "modules" / (key + ".zip")
            with path.open("rb") as file:
                if hashlib.file_digest(file, "sha256").hexdigest() != row["sha256"]:
                    raise ValueError(f"Invalid source module: {key}")
            with zipfile.ZipFile(path) as src:
                for entry in src.infolist():
                    add(src, entry, key, entry.filename)

        with ThreadPoolExecutor(max_workers=3) as workers:
            list(workers.map(copy_module, index))
        # 语音脚本不从旧包里搬：旧包没有的新脚本也要带上。
        for name in SPEECH_SCRIPTS:
            dest["voice"].write(Path(__file__).resolve().parents[1] / name.removeprefix("app/"), name, compress_type=zipfile.ZIP_DEFLATED)
        # These templates use photo-based models, not the similarly named legacy assets.
        # A verified previous module is sufficient for subsequent offline rebuilds.
        animation = dest["animation"]
        for filename in TEMPLATE_MODELS:
            name = EXTRA_MODELS + filename
            if name not in animation.NameToInfo:
                local = Path(__file__).resolve().parents[1] / name.removeprefix("app/")
                animation.write(local, name, compress_type=zipfile.ZIP_DEFLATED)
        for key, path in (
            *(("animation", EXTRA_MODELS + f) for f in TEMPLATE_MODELS),
            ("media", FFMPEG + "ffmpeg.exe"), ("media", FFMPEG + "ffprobe.exe"),
            ("promo", PROMO_FONTS + "NotoSansCJK-Regular.ttc"),
            ("office", "app/vendor/libreoffice/program/soffice.exe"),
            ("office", "app/vendor/manifest.json"),
            ("office", OFFICE_MODULES + "pdfjs-dist/legacy/build/pdf.mjs"),
            ("office", OFFICE_MODULES + "pdfjs-dist/legacy/build/pdf.worker.mjs"),
            ("office", OFFICE_MODULES + "@napi-rs/canvas/index.js"),
            ("office", OFFICE_MODULES + "@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node"),
            *(("office", "app/vendor/poppler/Library/bin/" + exe + ".exe") for exe in ("pdftotext", "pdfinfo", "pdftoppm")),
        ):
            if dest[key].getinfo(path).file_size <= 0:
                raise ValueError(path)
        if len([n for n in dest["office"].namelist() if n.startswith("app/vendor/licenses/")]) < 2:
            raise ValueError("Missing Office licenses")
    rows = []
    for key, title in NAMES.items():
        p = modules / (key + ".zip")
        with p.open("rb") as f, zipfile.ZipFile(p) as z:
            if not z.infolist():
                raise ValueError(f"Empty component: {key}")
            if bad := z.testzip():
                raise ValueError(bad)
            row = {
                "id": key, "name": title, "sha256": hashlib.file_digest(f, "sha256").hexdigest(),
                "bytes": sum(entry.file_size for entry in z.infolist()), "files": len(z.infolist()),
            }
            rows.append(row)
            print(key, row["files"], row["bytes"], p.stat().st_size, flush=True)
    (output / "components.json").write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    build(*map(Path, sys.argv[1:]))
