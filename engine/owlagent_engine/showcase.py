from __future__ import annotations

import json
import hashlib
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

from . import fsafety, media_budget, screencut, toolpaths, videoqa

PLUGIN_ROOT = Path(__file__).resolve().parent / "plugins" / "showcase_promo"
_VARIANTS = None
_RUNTIME_SIGNATURE_VERSION = "2"


def _runtime_source_signature() -> str:
    """Return a cheap metadata signature for files copied into the managed plugin runtime."""
    entries = []
    for relative in ("engine", "variants", "fonts", "make.py", "requirements.txt", "config.json"):
        source = PLUGIN_ROOT / relative
        if source.is_file():
            stat = source.stat()
            entries.append((relative, stat.st_size, stat.st_mtime_ns))
            continue
        if not source.is_dir():
            continue
        for file in sorted(source.rglob("*")):
            if not file.is_file():
                continue
            stat = file.stat()
            entries.append((file.relative_to(PLUGIN_ROOT).as_posix(), stat.st_size, stat.st_mtime_ns))
    digest = hashlib.sha256()
    digest.update(_RUNTIME_SIGNATURE_VERSION.encode("ascii"))
    for relative, size, mtime_ns in entries:
        digest.update(f"{relative}\0{size}\0{mtime_ns}\n".encode("utf-8"))
    return digest.hexdigest()


def template_list() -> list[dict]:
    from copy import deepcopy
    global _VARIANTS
    if _VARIANTS is not None:
        return deepcopy(_VARIANTS)
    references = _reference_manifest()
    out = []
    for file in sorted((PLUGIN_ROOT / "variants").glob("*.json")):
        if file.name.startswith("lang_"):
            continue
        data = json.loads(file.read_text(encoding="utf-8"))
        out.append({
            "name": file.stem,
            "title": data.get("title") or file.stem,
            "language": data.get("lang") or "",
            "vertical": bool(data.get("vertical")),
            "vertical_only": bool(data.get("vertical_only")),
            "reference_available": file.stem in references,
            "outputs": data.get("output_names") or {},
        })
    _VARIANTS = out
    return deepcopy(out)


def _models_root() -> Path:
    base = Path(os.environ.get("OWLAGENT_APP_DATA") or (Path.home() / ".owlagent" / "app"))
    custom = base / "plugin-models" / "showcase_promo"
    bundled = toolpaths.component_path("models/showcase_promo")
    # 完整的自装资源优先。空目录或旧版的半截下载不应遮住随包模型。
    required = ("FluidR3_GM.sf2", "kokoro-multi-lang-v1_0/model.onnx", "kokoro-multi-lang-v1_1/model.onnx",
                "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/model.int8.onnx")
    if bundled.is_dir() and not all((custom / name).is_file() for name in required):
        return bundled
    return custom


def _runtime_root() -> Path:
    root = fsafety.managed_root() / "showcase_promo"
    root.mkdir(parents=True, exist_ok=True)
    signature = _runtime_source_signature()
    marker = root / ".source-signature"
    try:
        current = marker.read_text(encoding="ascii").strip()
    except OSError:
        current = ""
    required = (root / "engine").is_dir() and (root / "variants").is_dir() and (root / "fonts").is_dir()
    if current != signature or not required:
        for name in ("engine", "variants"):
            shutil.copytree(PLUGIN_ROOT / name, root / name, dirs_exist_ok=True)
        import filecmp
        font_root = root / "fonts"
        font_root.mkdir(parents=True, exist_ok=True)
        for source in (PLUGIN_ROOT / "fonts").glob("*"):
            if not source.is_file():
                continue
            target = font_root / source.name
            if target.exists() and filecmp.cmp(source, target, shallow=False):
                continue
            shutil.copy2(source, target)
        for name in ("make.py", "requirements.txt"):
            shutil.copy2(PLUGIN_ROOT / name, root / name)
        marker.write_text(signature, encoding="ascii")
    config = json.loads((PLUGIN_ROOT / "config.json").read_text(encoding="utf-8"))
    config.update({
        "footage_dir": str(root / "footage"),
        "assets_dir": str(PLUGIN_ROOT / "assets"),
        "fonts_dir": str(root / "fonts"),
        "models_dir": str(_models_root()),
        "work_dir": str(root / "work"),
        "output_dir": str(root / "output"),
        "cache_dir": str(root / "cache"),
        "ffmpeg": screencut._ffmpeg_bin(),
        "ffprobe": videoqa._ffprobe_bin(screencut._ffmpeg_bin()),
    })
    for key in ("footage_dir", "models_dir", "work_dir", "output_dir", "cache_dir"):
        Path(config[key]).mkdir(parents=True, exist_ok=True)
    (root / "config.json").write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")
    return root


def _run_make(root: Path, arguments: list[str]) -> None:
    from . import procutil, tools as _t
    command = [sys.executable, str(root / "make.py"), *arguments]
    env = procutil.public_env()
    threads = str(min(3, media_budget.video_threads()))
    env.update(PYTHONUTF8="1", PYTHONIOENCODING="utf-8", JSP_THREADS=threads,
               OPENBLAS_NUM_THREADS=threads, MKL_NUM_THREADS=threads, OMP_NUM_THREADS=threads)
    process = subprocess.Popen(
        command, **procutil.hidden_kwargs({
            "cwd": root, "env": env, "stdout": subprocess.PIPE, "stderr": subprocess.STDOUT,
            "text": True, "encoding": "utf-8", "errors": "replace", "bufsize": 1,
        })
    )
    tail = []
    try:
        assert process.stdout is not None
        for line in process.stdout:
            text = line.strip()
            if text:
                tail.append(text)
                _t._task_status(text[:220])
        code = process.wait()
    finally:
        if process.poll() is None:
            procutil.kill_tree(process)  # 它底下还有 ffmpeg 和配音进程，只停外壳它们会接着跑
    if code:
        detail = "\n".join(tail[-30:])[-6000:]
        raise RuntimeError(f"示例宣传模板执行失败（退出码 {code}）：\n{detail or '没有取得子进程错误信息'}")


def _file_event(file: Path) -> dict:
    ext = file.suffix.lower().lstrip(".")
    mime = "video/quicktime" if ext == "mov" else "video/mp4" if ext == "mp4" else "image/jpeg" if ext in {"jpg", "jpeg"} else "application/x-subrip"
    return {"source_path": str(file), "name": file.stem if ext else file.name, "ext": ext, "mime": mime}


def _output_events(root: Path, started: float, variants: list[str], preview: bool = False, music: str = "") -> list[dict]:
    if preview:
        expected = {variant + "_preview.mp4" for variant in variants}
    else:
        expected = set()
        for variant in variants:
            data = json.loads((PLUGIN_ROOT / "variants" / (variant + ".json")).read_text(encoding="utf-8"))
            style = (data.get("music") or {}).get("style", "orchestral")
            suffix = ("_电子配乐" if data.get("lang") == "cn" else "_electronic") if music == "electronic" and style != "electronic" else "_orchestral" if music == "orchestral" and style != "orchestral" else ""
            for name in (data.get("output_names") or {}).values():
                stem, ext = os.path.splitext(str(name))
                expected.add(stem + suffix + ext)
    events = []
    for file in sorted((root / "output").iterdir()):
        if not file.is_file() or file.name.startswith(".") or file.name not in expected:
            continue
        if file.stat().st_mtime < started - 2:
            continue
        events.append(_file_event(file))
    return events


def _reference_manifest() -> dict:
    file = PLUGIN_ROOT / "references" / "manifest.json"
    if not file.is_file():
        return {}
    data = json.loads(file.read_text(encoding="utf-8"))
    return data.get("variants") if isinstance(data.get("variants"), dict) else {}


def _reference_events(root: Path, variants: list[str]) -> list[dict]:
    references = _reference_manifest()
    events = []
    allowed = {".mp4", ".mov", ".srt", ".jpg", ".jpeg"}
    for variant in variants:
        outputs = (references.get(variant) or {}).get("outputs") or {}
        if not outputs:
            raise RuntimeError(f"模板 {variant} 没有可用的官方参考成片；可以登记素材后重新制作。")
        destination = root / "output" / "reference" / variant
        destination.mkdir(parents=True, exist_ok=True)
        for name in outputs.values():
            name = str(name)
            if not name or Path(name).name != name or Path(name).suffix.lower() not in allowed:
                raise RuntimeError(f"模板 {variant} 的参考文件配置无效，已停止交付。")
            source = PLUGIN_ROOT / "references" / variant / name
            if not source.is_file() or source.stat().st_size <= 0:
                raise RuntimeError(f"模板 {variant} 的参考文件缺失：{name}；请重新安装完整插件，或登记素材重新制作。")
            target = destination / name
            shutil.copyfile(source, target)
            events.append(_file_event(target))
    return events


def tool_showcase_promo(args):
    action = str(args.get("action") or "list").strip().lower()
    if action == "list":
        return json.dumps({"templates": template_list()}, ensure_ascii=False)
    if not (PLUGIN_ROOT / "make.py").is_file():
        return "请先安装有权使用的宣传片模板包。 A licensed template pack is required."
    # 模板清单和素材登记无需安装制作组件。
    if action not in ("register_footage",) and not (PLUGIN_ROOT / "fonts" / "NotoSansCJK-Regular.ttc").is_file():
        return toolpaths.install_hint("promo", "请打开「一键配置」，选择「宣传片与视频分析」并确认安装。音视频依赖会自动装好。")
    # 同一工作区共享素材、时间轴和输出文件。另一个请求不能在导出中途改写它们。
    from . import tools as _t
    workspace = os.path.normcase(str(fsafety.managed_root().resolve()))
    name = "promo-" + hashlib.sha256(workspace.encode("utf-8")).hexdigest()[:24]
    with media_budget.slot(name, 1, _t._task_status):
        return _run_action(args, action, _runtime_root())


def _run_action(args, action, root):
    if action == "check":
        from . import procutil
        process = subprocess.run(
            [sys.executable, str(root / "make.py"), "check"],
            **procutil.hidden_kwargs({
                "cwd": root, "env": procutil.public_env(),
                "capture_output": True, "text": True, "encoding": "utf-8", "errors": "replace", "timeout": 120,
            })
        )
        report = (process.stdout + process.stderr).strip()
        ready = process.returncode == 0 and report.endswith("READY")
        reference_note = f"官方参考成片可用：{len(_reference_manifest())} 个模板；produce 加 use_reference=true 可复用，不需要重新渲染。\n" if _reference_manifest() else ""
        return reference_note + ("重新制作所需环境已就绪。" if ready else "重新制作的环境尚未就绪：缺少的模型或素材已在报告里列明；这不影响已有参考成片复用。") + "\n" + report
    if action == "setup":
        _run_make(root, ["setup"])
        return "示例宣传模板所需的语音模型与音色库已准备好。"
    if action == "register_footage":
        clip_id = str(args.get("clip_id") or "").strip()
        config = json.loads((root / "config.json").read_text(encoding="utf-8"))
        if clip_id not in (config.get("footage_map") or {}):
            return "素材编号必须是 " + "、".join(sorted((config.get("footage_map") or {}).keys()))
        try:
            from .mediatools import _media_source
            source = _media_source({"source_path": args.get("source_path")})
        except Exception as exc:
            return str(exc)
        if source.suffix.lower() not in {".mp4", ".mov", ".mkv", ".avi"}:
            return "素材仅支持 MP4、MOV、MKV 或 AVI。"
        destination = root / "footage" / f"{clip_id}{source.suffix.lower()}"
        previous = [path for path in destination.parent.glob(f"{clip_id}.*")
                    if path.suffix.lower() in {".mp4", ".mov", ".mkv", ".avi"} and path.is_file()]
        if any(path.samefile(source) for path in previous):
            return f"素材 {clip_id} 已登记，无需重复复制。"
        if previous and args.get("overwrite") is not True:
            return f"素材 {clip_id} 已存在；需要替换时请把 overwrite 设为 true。"
        # 写入中断时保留旧素材。新文件完整到位后才清理同编号的其他格式。
        import tempfile
        with tempfile.NamedTemporaryFile(dir=destination.parent, suffix=".part", delete=False) as tmp:
            pending = Path(tmp.name)
        try:
            shutil.copyfile(source, pending)
            pending.replace(destination)
        finally:
            pending.unlink(missing_ok=True)
        for old in previous:
            if old != destination:
                old.unlink(missing_ok=True)
        return f"素材 {clip_id} 已登记：{destination.name}"
    if action != "produce":
        return "action 仅支持 list / check / setup / register_footage / produce。"
    variants = args.get("variants")
    if not isinstance(variants, list) or not variants:
        return "produce 需要至少一个模板编号 variants；先 action=list 查看可选模板。"
    available = {x["name"] for x in template_list()}
    unknown = sorted(set(variants) - available)
    if unknown:
        return "未知模板：" + "、".join(unknown) + "；可用模板：" + "、".join(sorted(available))
    if args.get("use_reference"):
        try:
            events = _reference_events(root, [str(x) for x in variants])
        except (RuntimeError, OSError) as exc:
            return str(exc)
        from . import tools as _t
        _t._note_media_made("video", f"{len(events)} 个参考文件")
        return {
            "text": f"已按选择的模板交付官方参考成片，共 {len(events)} 个文件（含成片/字幕/封面）。保留原镜头、字幕与音轨；这是参考成片复用，不是本次重新渲染。",
            "side": {"files": events},
        }
    command = [str(x) for x in variants]
    music = str(args.get("music") or "").strip()
    if music:
        if music not in {"orchestral", "electronic"}:
            return "music 仅支持 orchestral 或 electronic。"
        command += ["--music", music]
    if args.get("preview"):
        command.append("--preview")
    from . import tools as _t
    # 模板同时用到配音、回听、转码。一次只做一套，且计入现有视频并发额度。
    with media_budget.slot("promo-render", 1, _t._task_status), \
            media_budget.slot("video", media_budget.video_jobs(), _t._task_status):
        started = time.time()
        _run_make(root, command)
    events = _output_events(root, started, [str(x) for x in variants], bool(args.get("preview")), music)
    if not events:
        return "模板执行结束，但没有找到本次新生成的成片；请先通过环境检查，确认模型和素材都已就绪。"
    _t._note_media_made("video", f"{len(events)} 个文件")
    return {
        "text": f"示例宣传片已生成，共 {len(events)} 个文件（含成片/封面/字幕，按模板实际产出为准）。",
        "side": {"files": events},
    }


def tool_spec() -> dict:
    return {
        "description": (
            "示例搬车机器人宣传片插件。只有用户明确点名使用示例模板时调用；普通视频仍用 make_video。"
            "action=list 查看中英文完整版、精简版、竖屏和 15 秒模板；check 检查依赖、模型与素材；setup 下载所需模型与音色库；"
            "register_footage 按 c01–c10 登记用户授权素材；produce 按 variants 真生成宣传片，preview=true 出快速预览。"
            "produce 加 use_reference=true 可复用随插件交付的官方参考成片，保留其原镜头、字幕与音轨；这不是本次重新渲染，回执必须如实说明。"
            "用户要求沿用参考版效果又没有新素材时，优先使用 use_reference=true；有用户新素材、需要换内容或重新配音时才重新制作。"
            "缺模型先 setup，缺素材先 register_footage；不要假装已经生成。"
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "check", "setup", "register_footage", "produce"], "description": "缺省 list。"},
                "variants": {"type": "array", "items": {"type": "string"}, "description": "produce 的模板编号数组；action=list 查看。"},
                "preview": {"type": "boolean", "description": "true 出 720p 无声快速预览，false 正式生成。"},
                "use_reference": {"type": "boolean", "description": "true 交付官方参考成片（不是本次重新渲染）；缺省 false 用素材重新制作。"},
                "music": {"type": "string", "enum": ["orchestral", "electronic"], "description": "可选配乐风格。"},
                "clip_id": {"type": "string", "description": "register_footage 的素材编号 c01–c10。"},
                "source_path": {"type": "string", "description": "register_footage 的授权本机视频路径。"},
                "overwrite": {"type": "boolean", "description": "替换同编号旧素材时设 true。"},
            },
            "required": ["action"],
        },
        "execute": tool_showcase_promo,
        "side_effect": True,
        "danger": "low",
        "terminal": False,
    }
