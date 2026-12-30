"""用户明确请求时，用原始工程和同一份证据生成工业现场试验资料。"""
from __future__ import annotations

import base64
import io
import json
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

from . import animation3d, fsafety, media_budget, procutil, project_plan, videoqa

_REQUIRED = {"read_file", "write_file", "make_document", "make_image", "trim_video", "showcase_animation", "run_command"}


def _blender(root, src, job):
    from . import tools
    exe = animation3d.require_kernel("请先通过一键配置包安装三维动画组件")
    cmd = [str(exe), "--background", "--factory-startup", "--disable-autoexec", "--offline-mode",
           "-t", str(media_budget.render_threads()), str(src), "--python-exit-code", "9",
           "--python", str(animation3d.PLUGIN_ROOT / "takes.py"), "--", str(root)]
    env = procutil.public_env()
    for k in list(env):
        if k.upper().startswith(("PYTHON", "BLENDER_")):
            env.pop(k)
    with media_budget.slot("blender", 1, tools._task_status):
        for gpu in (True, False):
            if job:
                job["gpu"] = gpu and env.get("CUDA_VISIBLE_DEVICES") != "-1"
            (root / "job.json").write_text(json.dumps(job), "utf-8")
            with (root / "engine.log").open("wb") as log:
                with procutil.popen(cmd, cwd=str(root), stdout=log, stderr=subprocess.STDOUT, env=env) as p:
                    procutil.link_child(p)
                    try:
                        # 精细长片按最后一帧完成时间判断卡顿。正常出帧不受总时长限制。
                        last = -1
                        stalled = False
                        idle = 0
                        while True:
                            try:
                                p.wait(timeout=10)
                                break
                            except subprocess.TimeoutExpired:
                                count = sum(1 for _ in root.glob("take_*.done")) if job else 0
                                idle = 0 if job and count != last else idle + 1
                                last = count
                                if idle >= (270 if job else 12):
                                    stalled = True
                                    break
                                if job:
                                    yield f"正在渲染三维动作，已出 {count} / {len(job['frames'])} 帧"
                    finally:
                        if p.poll() is None:
                            p.kill()
                            p.wait()
            if not stalled and p.returncode == 0:
                return
            if not job.get("gpu"):
                if stalled:
                    raise ValueError("三维引擎长时间没有进展，请检查工程或显存")
                break
            yield "显卡未能完成渲染，正在核对已完成的帧并用处理器续渲"
    raise ValueError("无法渲染，请检查相机、动画范围，并将贴图与外部资源打包到工程中")


def segments(scene, shots, quality, *, complete=False):
    fps = scene["fps"]
    if not 1 <= fps <= 120 or min(scene["size"]) <= 0 or max(scene["size"]) > 6 * min(scene["size"]):
        raise ValueError("工程尺寸或帧率不支持")
    width, samples, seconds = {"精细": (1920, 48, 3), "标准": (1280, 12, 2), "预览": (960, 6, 1)}[quality]
    x, y = scene["size"]
    size = [max(2, round(width * v / max(x, y) / 2) * 2) for v in (x, y)]
    cuts, frames = [], []
    for shot in shots:
        available = shot["end"] - shot["start"]
        count = min(round(min(30, fps) * seconds), round(available * min(30, fps) / fps))
        if complete:
            count = available
        if count < 2:
            raise ValueError("机位过短，无法生成连续动作")
        start = shot["start"] if complete else shot["start"] + max(0, (available - round(count * fps / min(fps, 30))) // 2)
        if len(frames) + count > 21600:
            raise ValueError("时间线超过单次完整验片的 21600 帧上限，请按场景分段")
        take = range(start, shot["end"]) if complete else [min(shot["end"] - 1, start + round(i * fps / min(fps, 30))) for i in range(count)]
        cuts.append(dict(name=shot["name"], offset=len(frames), count=count, first=take[0], last=take[-1]))
        frames.extend(take)
    return dict(frames=frames, samples=samples, size=size), cuts, fps if complete else min(30, fps)


def _image(target, prompt):
    from . import tools
    from PIL import Image, ImageStat
    text, side = tools.run_tool("make_image", {"prompt": prompt, "size": "16:9"})
    images = (side or {}).get("images") or []
    if not images or not images[0].get("b64"):
        raise ValueError("未收到可核验的生图结果，请检查生图模型和可用额度")
    with Image.open(io.BytesIO(base64.b64decode(images[0]["b64"]))) as im:
        if min(im.size) < 128 or max(ImageStat.Stat(im.convert("RGB")).stddev) < 4:
            raise ValueError("配图尺寸不足或接近纯色，已停止交付")
        im.convert("RGB").save(target, "PNG")


def footage(ff, files, fields):
    source = videoqa.probe_media(videoqa._ffprobe_bin(ff), str(files["mp4"]), count_frames=False)
    if files["srt"].stat().st_size > 2_000_000:
        raise ValueError("字幕文件过大")
    parsed = videoqa.parse_srt(files["srt"].read_text("utf-8-sig"))
    cues = project_plan.choose_footage(fields, parsed, source["format"]["duration_s"] or 0)
    project_plan.attach_labels(fields, cues)
    from . import project_audio
    return dict(source["video"], 使用原声=project_audio.check(fields, source, parsed)), cues, parsed


def camera_plan(job, cuts, fields):
    job["lighting"] = fields["光影"]
    job["shots"] = [dict(offset=cut["offset"], count=cut["count"], move=move)
                    for cut, move in zip(cuts, fields["镜头"])]


def attach_optics(root, cuts):
    optics = root / "optics.json"
    if optics.is_file():
        for cut, report in zip(cuts, json.loads(optics.read_text("utf-8"))):
            cut["摄影"] = report


def _build(providers, request, root, output):
    from . import screencut
    folder, _, text = request.partition("\n")
    fields = project_plan.brief(text)
    files = project_plan.inputs(folder.strip().strip('"'))
    facts = project_plan.specs(files["docx"], fields["型号"])
    if "photo" in files and not project_plan.matches_model(files["photo"].stem, fields["型号"]):
        raise ValueError("产品图文件名未包含完整型号，请核对图片")
    ff = screencut._ffmpeg_bin()
    yield "正在核对型号参数、原片字幕和三维机位"
    video, cues, parsed = footage(ff, files, fields)
    yield from _blender(root, files["blend"], {})
    scene = json.loads((root / "scene.json").read_text("utf-8"))
    shots, checks = project_plan.plan(providers, text, fields, scene["shots"])
    job, cuts, fps = segments(scene, shots, fields.get("画质", "标准"))
    camera_plan(job, cuts, fields)
    yield "选用机位 · " + " / ".join(c["name"] for c in cuts)
    art = output / "场景概念图.png"
    _image(art, fields.get("配图") or (fields["主题"] + "，现场环境概念图，写实摄影，无文字、无标识"))
    yield "概念图已生成，正在按原工程时间线渲染"
    yield from _blender(root, files["blend"], job)
    attach_optics(root, cuts)
    from . import project_edit, project_pages
    yield "正在根据实拍字幕剪辑，并逐帧检查输出"
    qc = project_edit.produce(ff, root, files["mp4"], output, fields, cues, cuts, fps, video, parsed)
    yield "正在排版试验方案、汇报稿和现场记录表"
    project_pages.create(root, output, files.get("photo"), fields, facts, checks, cuts)
    from . import office_quality, office_runtime
    if office_runtime.find_soffice():
        for doc in sorted(p for p in output.iterdir() if p.suffix in {".docx", ".pptx"}):
            yield "正在渲染核对 " + doc.name
            report = office_quality.inspect_office_path(doc)
            qc[doc.suffix[1:]] = {k: report[k] for k in ("status", "issues", "pages") if k in report}
            if not report.get("ok"):
                raise ValueError(doc.name + " 无法正常导出供核对，请检查文档转换组件")
            if report["status"] != "passed":
                yield doc.name + " 有待复核项，详见制作核对记录"
    else:
        qc["版面"] = "未安装文档转换组件，未进行 PDF 排版核对"
    note = dict(型号=fields["型号"], 参数=facts, 机位=cuts, 实拍=cues, 帧率=fps, 画质=fields.get("画质", "标准"),
                版式=fields.get("版式", "交替"), 质量检查=qc,
                画幅=fields["画幅"], 镜头=fields["镜头"], 光影=fields["光影"], 转场=fields["转场"], 字幕样式=fields["字幕样式"],
                三维字幕=[] if fields["字幕样式"] == "无字幕" else [project_edit._line(action, fields, i) for i, action in enumerate(fields["动作"])],
                试验方法=checks)
    (output / "制作核对.json").write_text(json.dumps(note, ensure_ascii=False, indent=2), "utf-8")


def deliver(providers, request, catalog, *, film=False):
    from . import tools
    if film:
        from . import project_film
    missing = (project_film.REQUIRED if film else _REQUIRED) - catalog.keys()
    if missing or tools._UNATTENDED or not tools._ALLOW_SHELL:
        hint = "、".join(sorted(missing))
        yield {"type": "text", "text": "请在有本机读写和运行权限的交互对话中使用。" + ("" if film else "请配置生图模型。") +
               ("未启用 " + hint if hint else "")}
        return
    import secrets
    from .execution_state import process_restart_required

    try:
        with tempfile.TemporaryDirectory(prefix="oa-project-") as tmp, tools._tool_heartbeat("showcase_animation"):
            root = Path(tmp)
            output = root / "交付"
            output.mkdir()
            task = project_film.build(request, root, output) if film else _build(providers, request, root, output)
            for status in task:
                yield {"type": "status", "text": status}
            dest = fsafety.resolve_in_root(("三维成片-" if film else "成套方案-") + secrets.token_hex(5))
            if dest.parent != fsafety.managed_root():
                raise PermissionError("交付目录不在对话工作区")
            files = sorted(output.iterdir())
            archive = "三维成片.zip" if film else "现场试验资料.zip"
            with tempfile.TemporaryDirectory(dir=dest.parent, prefix=".oa-stage-") as staging:
                ready = Path(staging) / "package"
                ready.mkdir()
                with zipfile.ZipFile(ready / archive, "x") as bundle:
                    for path in files:
                        bundle.write(path, arcname=path.name)
                        if path.suffix != ".json":
                            shutil.copyfile(path, ready / path.name)
                ready.rename(dest)
            for path in [dest / archive] + [dest / p.name for p in files if p.suffix != ".json"]:
                event = animation3d._file_event(path)
                if path.suffix == ".zip":
                    event["mime"] = "application/zip"
                yield {"type": "file", **event}
            yield {"type": "text", "text": "三维成片已生成。压缩包附机位、原始帧号与成片检查记录。" if film else "现场试验资料已生成。压缩包附原片时间码和三维帧号。概念图仅作氛围参考，现场条件和配置仍需实测确认。"}
    except Exception as exc:
        if process_restart_required(exc):
            raise
        detail = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
        yield {"type": "error", "error": ("三维成片" if film else "成套方案") + f"未完成，{detail[:500]}", "transient": False}
