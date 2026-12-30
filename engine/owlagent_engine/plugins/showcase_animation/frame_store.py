"""仅复用同一次受控渲染中的已完成帧。进程重试时逐文件验证，损坏或不匹配即重渲。"""
import hashlib
import json
from pathlib import Path


def _hash(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


class Frames:
    def __init__(self, root, blend, job, version):
        self.root = root
        signature = dict(job)
        signature.pop("gpu", None)
        signature["source"] = _hash(Path(blend))
        signature["blender"] = version
        signature["engines"] = [_hash(Path(__file__).with_name(p)) for p in (
            "surface.py", "cinematography.py", "industrial_finish.py", "takes.py",
            "precision.py", "surface_maps.py")]
        signature["maps"] = {p.name: _hash(p) for p in sorted(Path(__file__).parent.glob("*_rough_1k.jpg"))}
        self.key = hashlib.sha256(json.dumps(signature, sort_keys=True).encode()).hexdigest()

    def valid(self, path):
        try:
            note = path.with_suffix(".done")
            if path.is_symlink() or note.is_symlink() or not path.is_file() or not note.is_file():
                return False
            return note.read_text("ascii") == self.key + path.name + _hash(path)
        except (OSError, UnicodeError):
            return False

    def finish(self, stage, path):
        stamp = self.key + path.name + _hash(stage)
        stage.replace(path)
        path.with_suffix(".done").write_text(stamp, encoding="ascii")
