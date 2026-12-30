"""Package the Windows component picker and its independently verified archives."""
import hashlib
import json
import zipfile
from pathlib import Path


def check_release(root: Path, items: list):
    """Catch stale installers and incompatible neighbouring packages, including upgrades."""
    scripts = Path(__file__).resolve().parent
    spec = json.loads((scripts / "components-v2.json").read_text(encoding="utf-8-sig"))
    if spec["version"] != 2 or sorted(row["id"] for row in items) != sorted(spec["modules"]):
        raise ValueError("Component IDs do not match the main program")
    installer = "install-optional.ps1"
    if (root / installer).read_bytes() != (scripts / installer).read_bytes():
        raise ValueError("Refresh install-optional.ps1 from scripts before packaging")
    with zipfile.ZipFile(root / "modules" / "voice.zip") as voice:
        for name in ("tts_server.py", "asr_gpu_server.py", "start_speech.py", "download_tts_model.py", "下载语音合成模型.cmd"):
            server = f"本地多模态/engines/{name}"
            if voice.read("app/" + server) != (scripts.parent / server).read_bytes():
                raise ValueError(f"Refresh {name} in voice.zip")
    with zipfile.ZipFile(root / "modules" / "animation.zip") as models:
        for relative in ("lib/kit/overlay.py", "examples/影片/无人叉车/overlay_f.py", "examples/影片/潜伏顶升机器人/overlay_u.py"):
            source = "本地多模态/engines/animation3d/" + relative
            if models.read("app/" + source) != (scripts.parent / source).read_bytes():
                raise ValueError(f"Refresh {relative} in animation.zip")
        for code in ("Demo-101", "Demo-100"):
            asset = f"app/本地多模态/engines/animation3d/lib/assets_extra/{code}.blend"
            if asset not in models.NameToInfo or not models.getinfo(asset).file_size:
                raise ValueError(f"Missing 3D template reference: {code}")
    for edition in ("OwlAgent", "OwlAgent-cloud-server"):
        for suffix, prefix in (("", ""), ("-upgrade", "payload/")):
            name = edition + suffix
            relative = prefix + "app/scripts/components-v2.json"
            folder = root.parent / name
            archive = folder.with_suffix(".zip")
            if folder.is_dir():
                if json.loads((folder / relative).read_text(encoding="utf-8-sig")) != spec:
                    raise ValueError(f"Incompatible components: {name}")
                print("Matched", name, flush=True)
            if archive.is_file():
                with zipfile.ZipFile(archive) as z:
                    if json.loads(z.read(name + "/" + relative)) != spec:
                        raise ValueError(f"Incompatible components: {archive.name}")
                print("Matched", archive.name, flush=True)


def pack(root: Path, verify_only: bool = False):
    items = json.loads((root / "components.json").read_text(encoding="utf-8-sig"))
    check_release(root, items)
    files = ["一键配置.exe", "使用说明.txt", "components.json", "install-optional.ps1"]
    hashes = {"modules/" + row["id"] + ".zip": row["sha256"] for row in items}
    paths = files + list(hashes)
    dest = root.with_suffix(".zip")
    if not verify_only:
        with zipfile.ZipFile(dest, "x", zipfile.ZIP_STORED, allowZip64=True) as z:
            for name in paths:
                z.write(root / name, root.name + "/" + name)
    with zipfile.ZipFile(dest) as z:
        if sorted(z.namelist()) != sorted(root.name + "/" + name for name in paths):
            raise ValueError("Unexpected or duplicate files in component archive")
        for name in paths:
            with z.open(root.name + "/" + name) as f:
                sha = hashlib.file_digest(f, "sha256").hexdigest()
            if name in hashes:
                expected = hashes[name]
                if verify_only:
                    with (root / name).open("rb") as f:
                        if hashlib.file_digest(f, "sha256").hexdigest() != expected:
                            raise ValueError(f"Changed module: {name}")
            else:
                expected = hashlib.sha256((root / name).read_bytes()).hexdigest()
            if sha != expected:
                raise ValueError(name)
            print("Verified", name, flush=True)
    with dest.open("rb") as f:
        print(dest.name, dest.stat().st_size, hashlib.file_digest(f, "sha256").hexdigest())


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--verify", action="store_true", help="Recheck an existing release without rebuilding")
    args = parser.parse_args()
    pack(args.root, args.verify)
