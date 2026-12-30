"""三维动画插件的文件面：片子 / 资料包文件夹的定位、读写，以及「脚本认可」。

为什么要有「脚本认可」：片子的场景脚本、资料包的建模脚本是**会被执行的代码**。没开放「运行命令」的对话
（外部通道、未授权的账号）不能借这个插件绕过去跑任意代码——所以：
  · 改脚本类文件（.py、film.json）只在开放了运行命令、且有人值守的对话里允许；
  · 每个片子 / 资料包文件夹留一份带签名的脚本清单；没开放运行命令的对话只运行清单对得上的文件夹。
签名密钥放在数据根下一个按密钥文件对待的位置（读写文件的通用工具碰不到它）。
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import shutil
import time
from pathlib import Path

FILMS_DIR = "影片"
PACKS_DIR = "资料包"
PACK_CFG = "产品.json"
FILM_CFG = "film.json"
STATE_DIR = ".owl"
HEAVY_DIRS = {"frames", "work", "out", "sig", "参考成片", "输出", "__pycache__"}
TEXT_EXT = {".py", ".json", ".txt", ".md"}
READ_LIMIT = 200_000
LIST_LIMIT = 400
TRACKED_MAX_BYTES = 8 * 1024 * 1024


class ScopeError(Exception):
    """找不到片子 / 资料包，或路径不在它的文件夹里。消息直接给模型看。"""


def _heavy(name: str) -> bool:
    return name in HEAVY_DIRS or name.startswith("frames") or name.startswith(".")


def _load(file: Path):
    try:
        return json.loads(file.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None


def films(data: Path) -> list[tuple[Path, dict]]:
    out = []
    base = data / FILMS_DIR
    if base.is_dir():
        for folder in sorted(base.iterdir()):
            cfg = _load(folder / FILM_CFG) if folder.is_dir() else None
            if isinstance(cfg, dict):
                out.append((folder, cfg))
    return out


def packs(data: Path) -> list[tuple[Path, dict]]:
    out = []
    base = data / PACKS_DIR
    if base.is_dir():
        for folder in sorted(base.iterdir()):
            if not folder.is_dir() or folder.name.startswith("_"):
                continue
            cfg = _load(folder / PACK_CFG)
            if isinstance(cfg, dict):
                out.append((folder, cfg))
    return out


def find_film(data: Path, key: str) -> Path:
    key = str(key or "").strip()
    for folder, cfg in films(data):
        if key and key in (str(cfg.get("id") or ""), folder.name, str(cfg.get("name") or "")):
            return folder
    names = "、".join(f"{cfg.get('id')}（{folder.name}）" for folder, cfg in films(data)) or "还没有片子"
    raise ScopeError(f"没有找到片子“{key}”。现有：{names}。")


def find_pack(data: Path, key: str) -> Path:
    key = str(key or "").strip()
    for folder, cfg in packs(data):
        if key and key in (folder.name, str(cfg.get("型号") or "")):
            return folder
    names = "、".join(folder.name for folder, _ in packs(data)) or "还没有资料包"
    raise ScopeError(f"没有找到资料包“{key}”。现有：{names}。")


def scopes(data: Path) -> list[Path]:
    return [folder for folder, _ in films(data)] + [folder for folder, _ in packs(data)]


def resolve_inside(base: Path, rel: str) -> Path:
    """base 下的相对路径 → 真实位置；绝对路径、.. 、经链接跳出去的一律拒。"""
    rel = str(rel or "").strip().replace("\\", "/")
    if not rel:
        raise ScopeError("没给文件路径（相对这个文件夹的路径，比如 text.json）。")
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    if os.path.isabs(rel) or ":" in rel or ".." in parts:
        raise ScopeError("路径只能是这个文件夹里面的相对路径。")
    target = base.joinpath(*parts)
    real_base = os.path.realpath(base)
    real = os.path.realpath(target)
    try:
        inside = os.path.commonpath([real_base, real]) == real_base
    except ValueError:  # 经链接跳到了另一个盘：两条路径没有公共部分
        inside = False
    if not inside:
        raise ScopeError("路径跳出了这个文件夹，已拒绝。")
    return target


def is_code(path: Path) -> bool:
    return path.suffix.lower() == ".py" or path.name == FILM_CFG


def listing(base: Path) -> list[str]:
    rows = []
    for root, dirs, names in os.walk(base):
        dirs[:] = sorted(d for d in dirs if not _heavy(d))
        for name in sorted(names):
            file = Path(root) / name
            try:
                size = file.stat().st_size
            except OSError:
                continue
            rows.append(f"{file.relative_to(base).as_posix()}  （{size} 字节）")
            if len(rows) >= LIST_LIMIT:
                rows.append(f"…… 文件很多，只列了前 {LIST_LIMIT} 个")
                return rows
    return rows


def read_text(file: Path, lines: str = "") -> str:
    if file.suffix.lower() not in TEXT_EXT:
        raise ScopeError("这里只读文字类文件（.py / .json / .txt / .md）。")
    if not file.is_file():
        raise ScopeError(f"没有这个文件：{file.name}。")
    rows = file.read_text(encoding="utf-8-sig", errors="replace").splitlines()
    total = len(rows)
    lo, hi = 1, total
    spec = str(lines or "").strip()
    if spec:
        a, _, b = spec.partition("-")
        if not a.strip().isdigit() or (b.strip() and not b.strip().isdigit()):
            raise ScopeError("lines 写成 起始行-结束行，比如 1-200。")
        lo = max(1, int(a))
        hi = min(total, int(b) if b.strip() else lo)
    picked = []
    used = 0
    last = lo - 1
    for number in range(lo, hi + 1):
        row = rows[number - 1]
        if used + len(row) + 1 > READ_LIMIT and picked:
            break
        picked.append(row)
        used += len(row) + 1
        last = number
    head = f"【{file.name}】共 {total} 行，这里是第 {lo}–{last} 行"
    if last < hi:
        head += f"（内容很长，没读完；接着读用 lines={last + 1}-{hi}）"
    return head + "\n" + "\n".join(picked)


def backup(data: Path, base: Path, file: Path) -> None:
    """改之前留一份旧的：<工作目录>/.owl/backup/<影片|资料包>/<文件夹>/<相对路径>.<时间>。"""
    if not file.is_file():
        return
    rel = file.relative_to(base)
    target = data / STATE_DIR / "backup" / base.parent.name / base.name / rel.parent / f"{rel.name}.{time.strftime('%Y%m%d_%H%M%S')}"
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(file, target)


def write_text(data: Path, base: Path, file: Path, content: str) -> None:
    if file.suffix.lower() not in TEXT_EXT:
        raise ScopeError("这里只写文字类文件（.py / .json / .txt / .md）。")
    if file.suffix.lower() == ".json":
        try:
            json.loads(content)
        except ValueError as exc:
            raise ScopeError(f"内容不是合法的 JSON，没有保存：{exc}") from exc
    backup(data, base, file)
    file.parent.mkdir(parents=True, exist_ok=True)
    with open(file, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(content.replace("\r\n", "\n"))


# ------------------------------------------------------------------ 脚本认可
def _app_data() -> Path:
    return Path((os.environ.get("OWLAGENT_APP_DATA") or "").strip() or (Path.home() / ".owlagent" / "app"))


def key_path() -> Path:
    return _app_data() / "plugin-data" / "animation3d-trust.key"


def _key() -> bytes:
    file = key_path()
    for _ in range(2):
        try:
            value = file.read_text(encoding="ascii").strip()
            if len(value) >= 32:
                return value.encode("ascii")
        except OSError:
            pass
        file.parent.mkdir(parents=True, exist_ok=True)
        try:
            handle = os.open(file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            continue
        with os.fdopen(handle, "w", encoding="ascii") as stream:
            stream.write(secrets.token_hex(32))
    raise ScopeError("脚本认可用的密钥读不出来，已停止。")


def tracked(scope: Path) -> dict:
    """文件夹里会影响「运行什么代码」的文件 → 内容指纹。"""
    out = {}
    for root, dirs, names in os.walk(scope):
        dirs[:] = sorted(d for d in dirs if not _heavy(d))
        for name in sorted(names):
            file = Path(root) / name
            if not (is_code(file) or name == PACK_CFG):
                continue
            try:
                if file.stat().st_size > TRACKED_MAX_BYTES:
                    out[file.relative_to(scope).as_posix()] = "too-large"
                    continue
                out[file.relative_to(scope).as_posix()] = hashlib.sha256(file.read_bytes()).hexdigest()
            except OSError:
                out[file.relative_to(scope).as_posix()] = "unreadable"
    return out


def _trust_file(data: Path, scope: Path) -> Path:
    return data / STATE_DIR / "trust" / f"{scope.parent.name}-{scope.name}.json"


def _mac(scope: Path, files: dict) -> str:
    body = json.dumps({"scope": f"{scope.parent.name}/{scope.name}", "files": files}, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hmac.new(_key(), body.encode("utf-8"), hashlib.sha256).hexdigest()


def approve(data: Path, scope: Path) -> None:
    files = tracked(scope)
    file = _trust_file(data, scope)
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(json.dumps({"files": files, "mac": _mac(scope, files)}, ensure_ascii=False, indent=1), encoding="utf-8")


def approved(data: Path, scope: Path) -> bool:
    record = _load(_trust_file(data, scope))
    if not isinstance(record, dict) or not isinstance(record.get("files"), dict):
        return False
    files = tracked(scope)
    if files != record["files"] or "too-large" in files.values() or "unreadable" in files.values():
        return False
    return hmac.compare_digest(str(record.get("mac") or ""), _mac(scope, files))


def snapshot(data: Path) -> dict:
    return {scope: approved(data, scope) for scope in scopes(data)}


def settle(data: Path, before: dict, acted: Path | None, shell: bool) -> None:
    """一步跑完后更新认可：这一步之前就认可的、这一步新建出来的，以及（开放了运行命令时）这一步操作的那个文件夹。"""
    for scope in scopes(data):
        if before.get(scope) or scope not in before or (shell and acted is not None and scope == acted):
            approve(data, scope)


def pack_route(content: str) -> str:
    try:
        cfg = json.loads(content)
    except ValueError:
        return ""
    model = cfg.get("模型") if isinstance(cfg, dict) else None
    return str(model.get("路线") or "") if isinstance(model, dict) else ""
