"""单独从可信 Blender 工程按机位或指定帧段制作成片。"""
from __future__ import annotations

import json
import re
import shutil
from pathlib import Path

from . import fsafety, project_plan, screencut, toolpaths, videoqa

REQUIRED = {"read_file", "write_file", "trim_video", "showcase_animation", "run_command"}


def sources(value, mixed):
    raw = value.strip().strip('"')
    if not raw or raw.startswith(("\\\\", "//")) or ".." in Path(raw).parts:
        raise ValueError("请提供本地 Blender 工程或素材目录")
    path = fsafety.resolve_for_read(raw)
    if path.is_file() and path.suffix.lower() != ".blend":
        raise ValueError("请指定 .blend 工程或其所在目录")
    direct = path.is_file()
    root = path.parent if direct else path
    if not root.is_dir():
        raise ValueError("找不到三维工程目录")
    found = {}
    for key in (("blend", "mp4", "srt") if mixed else ("blend",)):
        candidates = ([path] if direct and key == "blend" else
                      [p for p in root.iterdir() if p.suffix.casefold() == "." + key and not p.name.startswith((".", "~"))])
        if len(candidates) != 1:
            raise ValueError(f"请在素材目录中只保留本次要使用的一份 {key} 文件")
        file = fsafety.resolve_for_read(str(candidates[0]))
        if file.parent != root or not file.is_file() or candidates[0].is_symlink():
            raise ValueError("仅支持项目内的普通文件")
        found[key] = file
    return found


def _shot(value, shots):
    span = re.fullmatch(r"(\d+)\s*[-–至]\s*(\d+)", value)
    if span:
        start, end = map(int, span.groups())
        selected = [s for s in shots if s["start"] <= start < end < s["end"]]
        if len(selected) == 1:
            return dict(selected[0], start=start, end=end + 1)
        raise ValueError("每段起止帧需位于同一机位内，至少两帧，请检查 " + value)
    exact = [s for s in shots if value.casefold() == s["name"].casefold()]
    selected = exact or [s for s in shots if value and value.casefold() in s["name"].casefold()]
    if len(selected) != 1:
        raise ValueError("分镜应填写唯一机位名或起止帧，请核对 " + value[:72])
    return selected[0]


def _directives(text):
    return "\n".join(s.strip() for s in text.splitlines())


def plan(text, scene):
    text = _directives(text)
    fields = project_plan.fields_from(text)
    shots = scene["shots"]
    if not shots:
        raise ValueError("工程中没有可用相机")
    rows = re.findall(r"(?m)^分镜[：:](.*)$", text)
    if any(line.startswith("分镜") and not re.match(r"^分镜[：:]", line) for line in text.splitlines()):
        raise ValueError("分镜请按“分镜：机位名或起止帧｜标题｜字幕｜运镜”逐行填写")
    chosen, titles, lines, moves = [], [], [], []
    if rows:
        if any(k in fields for k in ("机位", "动作", "三维字幕")):
            raise ValueError("已指定分镜，请在各分镜行内填写机位、标题和字幕")
        for raw in rows:
            parts = [s.strip() for s in re.split("[|｜]", raw)]
            if len(parts) not in (2, 3, 4) or not parts[0] or not 1 <= len(parts[1]) <= 24:
                raise ValueError("每个分镜单独一行，按机位或起止帧、标题、字幕、运镜的顺序用竖线分开")
            chosen.append(_shot(parts[0], shots))
            titles.append(parts[1])
            lines.append(parts[2] if len(parts) > 2 else parts[1])
            moves.append(parts[3] if len(parts) == 4 else "")
    else:
        chosen = shots
        if "机位" in fields:
            fields["机位"] = [s.strip() for s in re.split("[、|｜,，]", fields["机位"])]
            chosen = [_shot(s, shots) for s in fields["机位"]]
        titles = [s["name"][:24] for s in chosen]
        if "动作" in fields:
            titles = [s.strip() for s in re.split("[、|｜,，]", fields["动作"])]
        lines = [s.strip() for s in re.split("[|｜]", fields["三维字幕"])] if "三维字幕" in fields else list(titles)
        if len(titles) != len(chosen) or len(lines) != len(chosen) or any(not 1 <= len(s) <= 24 for s in titles):
            raise ValueError("请用竖线分隔动作和三维字幕，与机位逐一对应，每个动作标题最多 24 字")
    if len(chosen) > 160 or any(s["end"] - s["start"] < 2 for s in chosen):
        raise ValueError("每个机位至少两帧，单次最多 160 段")
    if any(len(s) > 40 for s in lines):
        raise ValueError("每条分镜字幕最多 40 字，请按动作分成短句")
    fields.setdefault("主题", "三维动作演示")
    fields.setdefault("型号", "")
    if not 1 <= len(fields["主题"]) <= 32 or len(fields["型号"]) > 36:
        raise ValueError("主题最多 32 字，型号最多 36 字")
    if fields.get("画质", "标准") not in ("预览", "标准", "精细"):
        raise ValueError("画质可选预览、标准或精细")
    fields["完整机位"] = True
    fields["动作"] = titles
    fields["三维字幕"] = lines
    project_plan.film_options(fields, text)
    if fields["字幕样式"] == "自动":
        fields["字幕样式"] = "浮层"
    for i, move in enumerate(moves):
        if move:
            if move not in project_plan.MOVES:
                raise ValueError("不支持的运镜 " + move[:32])
            fields["镜头"][i] = move
    if "实拍" not in fields and (fields.get("声音") == "原声" or "配乐区间" in fields or "版式" in fields):
        raise ValueError("请先用实拍关键词选取原片片段，再指定混剪版式、原声或配乐")
    if "实拍" in fields:
        keys = [s.strip() for s in re.split("[、,，|｜]", fields["实拍"])]
        if not all(keys) or len(keys) > 16:
            raise ValueError("请用顿号分隔一至十六条实拍字幕关键词")
        fields["实拍"] = keys
    project_plan.placements(fields, text)
    if "实拍" in fields:
        fields.setdefault("版式", "分段")
        if fields["版式"] not in ("分段", "交替", "对照"):
            raise ValueError("版式可选分段、交替或对照")
        if fields["版式"] == "对照" and len(keys) != len(chosen):
            raise ValueError("对照模式请让实拍与分镜一一对应")
        project_plan.labels(fields, text)
    return fields, chosen


def build(request, root, output):
    from . import project, project_edit
    folder, _, text = request.partition("\n")
    text = _directives(text)
    files = sources(folder, "实拍" in project_plan.fields_from(text))
    yield "正在读取相机和动作时间线"
    yield from project._blender(root, files["blend"], {})
    scene = json.loads((root / "scene.json").read_text("utf-8"))
    fields, shots = plan(text, scene)
    quality = fields.get("画质", "标准")
    job, cuts, fps = project.segments(scene, shots, quality, complete=True)
    project.camera_plan(job, cuts, fields)
    ff = screencut._ffmpeg_bin()
    if not ff or not screencut.ffmpeg_usable(ff):
        raise ValueError(toolpaths.install_hint("media", "请通过一键配置安装音视频处理组件"))
    video, cues, reference = None, [], []
    if "mp4" in files:
        video, cues, reference = project.footage(ff, files, fields)
        project_edit.edit_plan(fields, cues, cuts, fps, video, reference)
    # 按 RGB 原始像素估计上限，及早发现临时目录容量不足。
    pixels = job["size"][0] * job["size"][1]
    required = len(job["frames"]) * pixels * 3
    if shutil.disk_usage(root).free < required + 128 * 1024 ** 2:
        raise ValueError("临时磁盘空间不足，请预留约 " + str(round(required / 1024 ** 3 + .2, 1)) + " GB 或分段渲染")
    yield f"准备以{quality}画质渲染 {len(cuts)} 段，共 {len(job['frames'])} 帧"
    yield from project._blender(root, files["blend"], job)
    project.attach_optics(root, cuts)
    yield "正在排版分镜字幕，并检查整条成片"
    report = project_edit.produce(ff, root, files.get("mp4"), output, fields, cues, cuts, fps, video, reference)
    note = dict(主题=fields["主题"], 画质=quality, 尺寸=job["size"], 采样上限=job["samples"],
                帧率=fps, 分镜=cuts, 指令=fields, 实拍=cues, 质量检查=report)
    (output / "制作核对.json").write_text(json.dumps(note, ensure_ascii=False, indent=2), "utf-8")
