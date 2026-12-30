# -*- coding: utf-8 -*-
"""
studiooneclick —— 录屏创作台·一键成片/图文成片编排族（2026-08-27 从 studio.py 等价拆出·第三族）：
计划生成（plan_one_click·按能力裁步骤/plan_text_video_scenes·文章分镜）、工程状态机（_one_click_init/add_source/apply）、
执行器（run_one_click·步骤重试+进度+回执）、图文成片工程构建（text_video_project）。
编排步骤顺序与标签（ONE_CLICK_ORDER/STEP_CAPS/STEP_LABEL）随迁；共享件从 studio 运行期读。
"""
from . import studio as _S

ONE_CLICK_ORDER = ("edit", "subtitle", "narration", "bgm", "cover", "pip")

# 每步所需模型用途（用途键与服务端能力探测一致：dialogue/vision/asr/voice/image/music）
ONE_CLICK_STEP_CAPS = {
    "edit": ("dialogue",),               # 智能剪辑靠对话推理产 EDL；缺则走确定性兜底（光标空闲段/剪停顿）
    "subtitle": ("asr",),                # 智能字幕靠语音识别；缺则无从生成，诚实跳过
    "narration": ("dialogue", "voice"),  # 智能解说＝对话拟稿 + 语音合成，缺一即跳过
    "bgm": ("music",),                   # 智能配乐靠音乐生成
    "cover": ("image",),                 # 智能封面海报靠平面生图
    "pip": ("image",),                   # 智能画中画靠平面生图（动态画中画另需视频生成，属可选增强）
}

# 步骤中文名（逐步回报诚实展示）
ONE_CLICK_STEP_LABEL = {
    "edit": "智能剪辑",
    "subtitle": "智能字幕",
    "narration": "智能解说配音",
    "bgm": "智能配乐",
    "cover": "智能封面海报",
    "pip": "智能画中画",
}

# 用途中文名（诚实告知缺什么）
_ONE_CLICK_CAP_LABEL = {
    "dialogue": "对话推理模型",
    "vision": "视觉理解模型",
    "asr": "语音识别",
    "voice": "语音合成",
    "image": "平面生图",
    "music": "音乐生成",
}

# 一步"贡献"里代表真有产出的字段（用于诚实判定 ok / empty）
_ONE_CLICK_CONTRIB_KEYS = ("segments", "cues", "audios", "poster", "overlays")


def plan_one_click(capabilities, *, has_telemetry: bool = False, has_asr_alignment: bool = False) -> list:
    """一键成片编排「排程」纯函数：据各模型用途是否就绪，为固定 6 步逐步定
    action ∈ {run(用模型跑), fallback(缺模型但走确定性兜底), skip(缺模型且无兜底·诚实跳过)}，附诚实 reason。
    剪辑缺对话模型时，仅在有光标遥测或语音时间轴可凭时才 fallback（空闲段/剪停顿），否则一并如实 skip；
    绝不臆造能力、缺什么标什么。纯函数，供单测与前端灰显对齐。"""
    caps = capabilities or {}
    plan = []
    for step in ONE_CLICK_ORDER:
        need = ONE_CLICK_STEP_CAPS[step]
        missing = [c for c in need if not caps.get(c)]
        label = ONE_CLICK_STEP_LABEL[step]
        if not missing:
            plan.append({"step": step, "label": label, "action": "run", "reason": ""})
            continue
        if step == "edit" and (has_telemetry or has_asr_alignment):
            how = "光标空闲段自动剪辑" if has_telemetry else "剪停顿"
            plan.append({"step": step, "label": label, "action": "fallback",
                         "reason": f"未配置对话推理模型，降级为『{how}』确定性剪辑（请预览确认）"})
            continue
        miss_txt = "、".join(_ONE_CLICK_CAP_LABEL.get(c, c) for c in missing)
        plan.append({"step": step, "label": label, "action": "skip",
                     "reason": f"未配置{miss_txt}，本步跳过（绝不编造）"})
    return plan


def _one_click_init_project(spec) -> dict:
    """初始化"工程"累加器（即 export_composite 合成入参）。缺剪辑步时底轨兜底为第一素材整段直通，
    故哪怕一个模型都没配，也能装配出一份可导出的直通草稿（降级红线：基础导出始终可用）。
    时长经 spec.durations（每素材秒数）传入——纯层不做 ffprobe，探测在 cli 层。"""
    spec = spec or {}
    srcs = [str(s) for s in (spec.get("srcPaths") or []) if str(s or "").strip()]
    project = {
        "srcPaths": srcs,
        "segments": [],       # 底轨（edit 步产出；缺则下方兜底整段直通）
        "overlays": [],       # 画中画（pip 步产出）
        "audios": [],         # 配音/配乐（narration/bgm 步产出）
        "imageSources": [],   # 静态图素材下标
        "cues": [],           # 字幕（subtitle 步产出）
        "cueStyle": None,
        "posterSource": None, # 海报背景素材下标（cover 步产出）
        "canvas": spec.get("canvas"),
        "outputEffects": [],
    }
    durs = spec.get("durations") or []
    if srcs:
        try:
            d0 = float(durs[0]) if durs else 0.0
        except (TypeError, ValueError, IndexError):
            d0 = 0.0
        if d0 > 0:
            project["segments"] = [[0, 0.0, round(d0, 3)]]
    return project


def _one_click_add_source(project, path) -> int:
    """把新产出的媒体（解说音/配乐/海报/画中画素材）登记进 srcPaths 并返回其下标（同路径去重复用）。"""
    path = str(path or "").strip()
    if not path:
        return -1
    srcs = project.setdefault("srcPaths", [])
    for i, s in enumerate(srcs):
        if s == path:
            return i
    srcs.append(path)
    return len(srcs) - 1


def _one_click_apply(project, step, contribution) -> dict:
    """把某步产出并入工程（步间传工程）。各步只需返回"贡献"（引用新素材用路径），下标登记在此统一做，
    让执行器与下标簿记解耦、更好测。未知/空贡献一律安全忽略（不污染工程）。"""
    c = contribution or {}
    if step == "edit":
        segs = c.get("segments")
        if isinstance(segs, list) and segs:
            project["segments"] = segs
    elif step == "subtitle":
        cues = c.get("cues")
        if isinstance(cues, list) and cues:
            project["cues"] = cues
            style = c.get("cueStyle")
            if style:
                project["cueStyle"] = style
    elif step in ("narration", "bgm"):
        for a in (c.get("audios") or []):
            idx = _one_click_add_source(project, a.get("path"))
            if idx < 0:
                continue
            track = {"source": idx, "s": a.get("s", 0), "e": a.get("e"), "t": a.get("t", 0)}
            if a.get("ducking"):
                track["ducking"] = True
            project["audios"].append(track)
    elif step == "cover":
        poster = c.get("poster") or {}
        idx = _one_click_add_source(project, poster.get("path"))
        if idx >= 0:
            project["posterSource"] = idx
    elif step == "pip":
        for o in (c.get("overlays") or []):
            idx = _one_click_add_source(project, o.get("path"))
            if idx < 0:
                continue
            project["overlays"].append({
                "source": idx, "s": o.get("s", 0), "e": o.get("e"), "t": o.get("t", 0),
                "x": o.get("x"), "y": o.get("y"), "w": o.get("w"), "h": o.get("h"),
            })
            if o.get("isImage"):  # 静态图叠加层：标记为图源（导出时 -loop 循环成定长画面流叠上·与字幕配图同口径）
                imgs = project.setdefault("imageSources", [])
                if idx not in imgs:
                    imgs.append(idx)
    return project


# ════════════════════════════ 4.2 图文成片 ════════════════════════════
#   把一篇文章直接变成「逐镜配图 + 逐镜配音 + 逐镜字幕」的视频。本块是纯核（不调模型·可全离线单测）：
#   ①plan_text_video_scenes 把文章按标点铁律拆成分镜并估时长；②text_video_project 把已配好图/配音的分镜
#   装配成 export_composite 工程。配图/配音的生成交 cli 层（联模型·可注入）。
TEXT_VIDEO_CHARS_PER_SEC = 4.2   # 中文解说语速经验值（字/秒·估每镜时长用）
TEXT_VIDEO_MIN_SCENE_S = 2.0     # 每镜最短停留（太短一闪而过）
TEXT_VIDEO_MAX_SCENE_S = 12.0    # 每镜最长停留（太长画面发闷）
_TEXT_SCENE_TARGET_CHARS = 42    # 每镜目标字数（接近就合流下一短句）


def plan_text_video_scenes(text: str, max_scenes: int = 30) -> list[dict]:
    """把一篇图文拆成「分镜」清单：每镜 {text, start, end}（秒·估算）。
    先按句末标点断句（复用 _S._split_sentences·每句都从标点收尾、绝不以标点开头），再把太短的邻句合流成
    一镜（向目标字数靠拢·绝不为凑数把一句劈开）；每镜时长按字数÷语速估算并夹 [MIN,MAX]，各镜首尾相接。
    空文本/断不出句 → []（上层如实提示·绝不编造分镜）。纯函数。"""
    sentences = _S._split_sentences(text or "")
    if not sentences:
        return []
    scenes: list[str] = []
    buf = ""
    for s in sentences:
        if buf and len(buf) >= _TEXT_SCENE_TARGET_CHARS:
            scenes.append(buf)
            buf = s
        else:
            buf = (buf + " " + s).strip() if buf else s
    if buf:
        scenes.append(buf)
    scenes = scenes[: max(1, int(max_scenes))]
    out: list[dict] = []
    cursor = 0.0
    for i, sc in enumerate(scenes):
        est = len(sc) / TEXT_VIDEO_CHARS_PER_SEC
        dur = min(TEXT_VIDEO_MAX_SCENE_S, max(TEXT_VIDEO_MIN_SCENE_S, est))
        start = cursor
        cursor = round(cursor + dur, 3) if i < len(scenes) - 1 else cursor
        end = round(start + dur, 3)
        out.append({"text": sc, "start": round(start, 3), "end": end})
        cursor = end
    return out


def text_video_project(scenes: list) -> dict:
    """把「每镜已配好图+配音」的分镜装配成 export_composite 工程（纯函数·媒体文件路径引用）。
    scenes 每项 {text, start, end, image?, voice?}：image＝该镜配图路径、voice＝该镜解说音路径（可缺省=该镜静默）。
    产出与一键成片同形：底轨＝逐镜配图（imageSources 全部标记为图源·导出循环成定长画面流）、
    每镜配音落成纯音频轨（对齐该镜出现时刻）、每镜字幕（逐句样式留给导出缺省）。"""
    project = {"srcPaths": [], "segments": [], "overlays": [], "audios": [],
               "imageSources": [], "cues": [], "cueStyle": None, "posterSource": None,
               "canvas": None, "outputEffects": []}
    for sc in scenes or []:
        if not isinstance(sc, dict):
            continue
        text = str(sc.get("text") or "").strip()
        try:
            start, end = float(sc.get("start", 0)), float(sc.get("end", 0))
        except (TypeError, ValueError):
            continue
        if not text or end - start <= 0.02:
            continue
        img = str(sc.get("image") or "").strip()
        if img:
            idx = _one_click_add_source(project, img)
            project["segments"].append([idx, 0.0, round(end - start, 3)])
            if idx >= 0 and idx not in project["imageSources"]:
                project["imageSources"].append(idx)
        voice = str(sc.get("voice") or "").strip()
        if voice:
            vidx = _one_click_add_source(project, voice)
            if vidx >= 0:
                project["audios"].append({"source": vidx, "s": 0, "e": round(end - start, 3), "t": round(start, 3)})
        project["cues"].append({"start": round(start, 3), "end": round(end, 3), "text": text})
    return project


def run_one_click(spec, capabilities, runners, *, on_status=None, telemetry=None,
                  alignment=None, max_retry: int = 1) -> dict:

    """一键成片编排「按序驱动」纯排程：按固定顺序驱动 6 步，步间把各步产出并入同一份工程，逐步回报，
    单步失败降级重试(默认1次)后诚实跳过、绝不阻塞整条流水线。
    runners＝{step: callable(project, spec, ctx) -> contribution}（可注入：真机接真模型/门禁接桩）；
    ctx 带 {'action':'run'|'fallback','telemetry','alignment','capabilities'} 供执行器判走模型还是确定性兜底。
    返回 {'project': 合成导出入参, 'report':[逐步 {step,label,status,reason}]}。
    status ∈ {ok(跑通有产出), degraded(走兜底), empty(跑了但诚实没产出), skipped(缺能力/未接执行器), failed(重试后仍失败)}。"""
    caps = capabilities or {}
    runners = runners or {}
    plan = plan_one_click(caps, has_telemetry=bool(telemetry), has_asr_alignment=bool(alignment))
    project = _one_click_init_project(spec)
    report = []
    retries = max(0, int(max_retry))
    for p in plan:
        step, label, action = p["step"], p["label"], p["action"]
        if on_status:
            on_status(f"一键成片 · {label}…")
        if action == "skip":
            report.append({"step": step, "label": label, "status": "skipped", "reason": p["reason"]})
            continue
        runner = runners.get(step)
        if runner is None:
            report.append({"step": step, "label": label, "status": "skipped",
                           "reason": "该步骤执行器未接入（编排骨架占位）"})
            continue
        ctx = {"action": action, "telemetry": telemetry, "alignment": alignment, "capabilities": caps}
        contribution, last_err = None, ""
        for _ in range(retries + 1):
            try:
                contribution = runner(project, spec, ctx)
                last_err = ""
                break
            except Exception as e:  # noqa: BLE001 单步失败：降级重试，绝不阻塞整条流水线
                last_err = str(e)[:200] or e.__class__.__name__
        if last_err:
            report.append({"step": step, "label": label, "status": "failed",
                           "reason": f"执行失败（已重试{retries}次）：{last_err}；本步跳过、不影响其余步骤"})
            continue
        produced = bool(contribution) and any((contribution or {}).get(k) for k in _ONE_CLICK_CONTRIB_KEYS)
        _one_click_apply(project, step, contribution or {})
        note = (contribution or {}).get("note") or p["reason"]
        if not produced:
            report.append({"step": step, "label": label, "status": "empty",
                           "reason": note or "本步未产出内容（已诚实跳过其产物）"})
        else:
            report.append({"step": step, "label": label,
                           "status": "degraded" if action == "fallback" else "ok",
                           "reason": note})
    return {"project": project, "report": report}

