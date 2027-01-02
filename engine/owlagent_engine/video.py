"""视频生成（文生视频 / 图生视频 / 多模态参考生视频）：火山方舟 seedance 异步任务接口。

净室原创实现：标准库 urllib，零外部依赖。流程＝POST /contents/generations/tasks 建任务
→ 轮询 /contents/generations/tasks/{id} → 成功后下载 video_url 的 mp4 字节回传。
（2026-06-14 用真实 agent-plan 密钥实测：doubao-seedance-1.5-pro 文生/图生均真出 .mp4。）

2026-08-15 接 Seedance 2.5「全模态参考」（官方《创建视频生成任务 API》docs/82379/1520757 + Seedance 2.5 教程）：
  · 多张参考图（1~9 张，base64 内联，role=reference_image）；
  · 参考视频（0~3 个，仅公网 URL / asset:// 素材ID，role=reference_video）；
  · 参考音频（0~3 段，URL 或 base64，role=reference_audio；不能只给音频、至少要有一张图或一个视频）；
  · 自动配音 generate_audio（仅 2.x / 1.5 pro；台词建议用双引号包裹以对齐口型）；
  · resolution / ratio / duration 改走官方推荐的「request body 直接传参」（强校验），提示词保持干净、不再追加 --参数；
  · duration 上限按模型系列放开：2.5 至 30s、2.0 至 15s（或 -1 智能时长）、1.5 至 12s、1.0 至 12s。

调用通道与凭据由后端在 payload.videoGen 下发（同 imageGen 那套），cli 注入 set_video_gen。
"""

import base64
import json
import random
import re
import time
import urllib.request
import urllib.parse
import urllib.error

from .media_poll import MediaPollWindow
from .net import build_opener, close_http_error, consuming_http_error, is_safe_url, safe_web_opener

# #305：生成的视频整段读进内存再 base64 回传——给"读多少字节"封顶，防超大/异常响应把内存撑爆。
# 500MB 对 5~12 秒的生成视频远远够用（绝不误拦正常出片），纯防失控膨胀（同抓网页 web_fetch 设上限那条规矩）。
_VIDEO_MAX = 500 * (1 << 20)

# 轮询进度容忍"瞬时"抖动，但连续这么多次都失败＝不再是瞬时了：当场如实报网络/权限问题，
# 绝不把错误"悄悄咽下去"空转到假超时（与 3D 同一根因，改一处先摸全链——视频这条也一起收口）。
_VIDEO_POLL_MAX_ERRS = 10


def _req(url, api_key, body=None, method="POST", timeout=60):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = build_opener(url)
    with opener.open(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", "replace"))


def _err_msg(e):
    """提炼接口错误正文里的 message（OpenAI / 火山方舟风格）。"""
    detail = ""
    try:
        detail = e.read().decode("utf-8", "replace")
    except Exception:
        detail = ""
    try:
        j = json.loads(detail)
        return (j.get("error") or {}).get("message") or j.get("message") or detail
    except Exception:
        return detail


def _volces_tasks_base(base_url):
    """把火山方舟视频「接入地址」归一回基地址：用户照服务商 API 文档把**完整端点**
    .../contents/generations/tasks 整段填进「接入地址」时，削回基地址，避免下游拼成两遍
    .../contents/generations/tasks/contents/generations/tasks（建任务 404、出片失败）。
    与生图 image._openai_images_base、音乐 _minimax_music_url、语音 _minimax_t2a_url 同一类容错；
    首尾空白 / 末尾斜杠也一并容错（真机粘贴常带）。灵刻地址不到这里（函数开头已分流走 lingke）。"""
    b = (base_url or "").strip().rstrip("/")
    suffix = "/contents/generations/tasks"
    if b.endswith(suffix):
        b = b[: -len(suffix)]
    return b.rstrip("/")


# ── Seedance 模型系列识别（官方 API 文档的各系列能力差异：时长区间/参考素材/自动配音）──
_SEEDANCE_25_RE = re.compile(r"seedance[-_ ]?2[._\- ]?5", re.I)
_SEEDANCE_20_RE = re.compile(r"seedance[-_ ]?2", re.I)
_SEEDANCE_15_RE = re.compile(r"seedance[-_ ]?1[._\- ]?5", re.I)
_SEEDANCE_ANY_RE = re.compile(r"seedance", re.I)


def seedance_caps(model):
    """按模型名认 Seedance 系列 → (时长上限s, 时长下限s, 支持参考素材, 支持自动配音, 支持-1智能时长)。
    官方文档：2.5 单次最长 30s；2.0 系列 [4,15] 或 -1；1.5 pro [4,12] 或 -1；1.0 [2,12]。
    参考图/视频/音频与 generate_audio 仅 2.0 系列支持（generate_audio 1.5 pro 也支持）。
    非命名模型保守按通用区间（不虚标能力，宁可让接口的强校验如实回话）。"""
    m = model or ""
    if _SEEDANCE_25_RE.search(m):
        return 30, 4, True, True, True
    if _SEEDANCE_20_RE.search(m):
        return 15, 4, True, True, True
    if _SEEDANCE_15_RE.search(m):
        return 12, 4, False, True, True
    if _SEEDANCE_ANY_RE.search(m):
        return 12, 2, False, False, False
    return 12, 2, False, False, False


def validate_reference_inputs(model, reference_images=None, reference_video_urls=None,
                              reference_audios=None, first_frame=False):
    """参考素材诚实校验（不阉割·不瞎猜·当场给中文指引）。违反官方接口约束的输入在这里拦下、
    绝不带病发出去吃一个莫名的 400。全部合法则原样通过。"""
    n_img = len(reference_images or [])
    n_vid = len(reference_video_urls or [])
    n_aud = len(reference_audios or [])
    if not (n_img or n_vid or n_aud):
        return
    _, _, supports_ref, _, _ = seedance_caps(model)
    if not supports_ref:
        raise RuntimeError(
            "这个视频模型不支持参考素材（多张参考图/参考视频/参考音频是豆包 Seedance 2.0/2.5 系列的"
            "「多模态参考生视频」能力）——请到『模型 → 视频』换一个 Seedance 2.x 模型（如 "
            "doubao-seedance-2-5），或去掉参考素材、只用文字/单图首帧来做。"
        )
    if n_img > 9:
        raise RuntimeError(f"参考图最多 9 张，这次给了 {n_img} 张——请挑最相关的几张（可在提示词里说明每张图各当什么用）。")
    if n_vid > 3:
        raise RuntimeError(f"参考视频最多 3 个，这次给了 {n_vid} 个——请减少参考视频数量。")
    if n_aud > 3:
        raise RuntimeError(f"参考音频最多 3 段，这次给了 {n_aud} 段——请减少参考音频数量。")
    if n_aud and not (n_img or n_vid or first_frame):
        raise RuntimeError("不能只给参考音频——至少要有一张参考图或一个参考视频（官方接口要求，音频只能作陪衬参考）。")
    for u in reference_video_urls or []:
        if not str(u).startswith(("http://", "https://", "asset://")):
            raise RuntimeError(
                "参考视频要填**公网可访问的 mp4/mov 地址**（或 asset:// 素材ID）——接口不支持上传本地视频字节。"
                "请把视频放到有公网地址的地方（如对象存储/图床的视频外链），把地址发我再试。"
            )


def _minimax_host(base_url):
    host = (urllib.parse.urlsplit(base_url or "").hostname or "").lower()
    return any(host == root or host.endswith("." + root) for root in ("minimaxi.com", "minimax.io", "minimax.cn"))


def _hailuo_options(model, n_images, video_urls, n_audios, first_frame, seconds, generate_audio, resolution):
    """海螺 2.x 的试运行和提交共用相同素材限制、时长和分辨率。"""
    errors, notes = [], []
    if (model or "").lower() not in ("minimax-hailuo-2.3", "minimax-hailuo-2.3-fast", "minimax-hailuo-02"):
        errors.append("该 MiniMax 型号未接入海螺 2.x 视频接口，请选择对应的海螺视频模型。")
    if video_urls or n_audios or n_images + int(bool(first_frame)) > 1:
        errors.append("海螺 2.x 只接受文字或一张首帧图片，不支持多张参考图、参考视频或参考音频。")
    if not first_frame and not n_images and (model or "").lower().endswith("-fast"):
        errors.append("海螺 Fast 需要一张首帧图片。")
    if generate_audio:
        errors.append("海螺 2.x 不支持同步生成音频，可在生成视频后添加配音。")
    try:
        want = int(seconds if seconds is not None else 6)
    except (TypeError, ValueError):
        want = 0
    if want < 1:
        errors.append("海螺 2.x 需要指定 6 秒或 10 秒。")
    requested = str(resolution or "768P").upper()
    if requested == "1080P" and want > 6:
        errors.append("海螺 1080P 仅支持 6 秒，10 秒请使用 768P。")
    if want > 10:
        errors.append("海螺 2.x 单段最长 10 秒，请分镜生成。")
    duration = 6 if want <= 6 else 10
    quality = "1080P" if requested == "1080P" else "768P"
    if not errors and (want != duration or requested != quality):
        notes.append(f"海螺将按 {duration} 秒、{quality} 生成")
    return {"duration": duration, "resolution": quality}, errors, notes


def _hailuo_video(base, key, model, prompt, frame, mime, options, timeout, on_progress):
    """MiniMax 原生任务接口。创建只提交一次，状态和文件查询可独立重试。"""
    from .lingke import _download_with_retry

    root = base.strip().rstrip("/").removesuffix("/video_generation").removesuffix("/v1") + "/v1"
    body = {"model": model, "prompt": prompt, **options}
    if frame:
        body["first_frame_image"] = _data_url(frame, mime)

    def call(path, data=None):
        try:
            result = _req(root + path, key, data, method="POST" if data is not None else "GET")
        except urllib.error.HTTPError as exc:
            if data is None and (exc.code == 429 or exc.code >= 500):
                raise
            close_http_error(exc)
            raise RuntimeError(f"海螺视频接口返回 HTTP {exc.code}，请检查模型权限和参数。") from exc
        meta = result.get("base_resp") or {}
        if meta.get("status_code") not in (0, "0", None):
            raise RuntimeError("海螺视频接口返回错误：" + str(meta.get("status_msg") or meta["status_code"])[:200])
        return result

    tid = str(call("/video_generation", body).get("task_id") or "")
    if not tid:
        raise RuntimeError("海螺未返回任务编号，请先核对服务商任务记录。")
    window = MediaPollWindow(timeout, time.monotonic, on_progress)
    file_id = ""
    failures = 0
    while window.remaining() > 0:
        try:
            if file_id:
                record = call("/files/retrieve?" + urllib.parse.urlencode({"file_id": file_id}))
                url = (record.get("file") or {}).get("download_url")
                if not url:
                    raise RuntimeError(f"海螺任务 {tid} 已完成，但未返回文件地址。请在服务商任务记录中下载。")
                data = _download_with_retry(url, _VIDEO_MAX, "视频", task_id=tid)
                return {"b64": base64.b64encode(data).decode("ascii"), "mime": "video/mp4"}
            status = call("/query/video_generation?" + urllib.parse.urlencode({"task_id": tid}))
            failures = 0
            state = str(status.get("status") or "").lower()
            window.observe(state, status.get("progress"))
            if state == "success":
                file_id = str(status.get("file_id") or "")
                if not file_id:
                    raise RuntimeError(f"海螺任务 {tid} 已完成，但未返回文件编号。")
                continue
            if state in ("fail", "failed", "canceled", "cancelled", "expired"):
                raise RuntimeError(f"海螺任务 {tid} 生成失败或已取消，请检查任务记录。")
            if state not in ("preparing", "queueing", "processing", "queued"):
                raise RuntimeError(f"海螺任务 {tid} 的状态无法识别，请先核对任务记录。")
        except (urllib.error.URLError, TimeoutError, ConnectionError) as exc:
            close_http_error(exc)
            failures += 1
            if failures >= _VIDEO_POLL_MAX_ERRS:
                raise RuntimeError(f"海螺任务 {tid} 查询中断，可到服务商任务记录查看，请勿重复提交。") from exc
        time.sleep(min(5, window.remaining()))
    raise RuntimeError(f"海螺任务 {tid} 查询超时，任务可能仍在进行，请先核对任务记录。")


def input_issues(base_url, model, n_images=0, video_urls=(), n_audios=0, first_frame=False, seconds=None, generate_audio=None, resolution=None):
    """真调前本机就看得出的问题——纯本地、零网络（2026-09-26·自检 F-24）：返回 (拒绝原因列表, 提醒列表)。
    生视频与试运行同一把尺，绝不出现「试运行说能做、真调却被拒」：
      · 火山方舟路：参考素材不合官方约束 / 不支持智能时长 / 不支持自动配音 → 拒（真调当场抛第一条，顺序同原先）；
      · 灵刻路按文档校验素材类型、数量和时长。"""
    from . import lingke as _lingke
    from . import tokenhub_video
    group = tokenhub_video.service(base_url, model)
    if group:
        errors, notes, _, _ = tokenhub_video.constraints(group, model, n_images, video_urls, n_audios, first_frame,
                                                         seconds, generate_audio, resolution)
        return errors, notes
    if _minimax_host(base_url):
        _, errors, notes = _hailuo_options(model, n_images, video_urls, n_audios, first_frame, seconds, generate_audio, resolution)
        return errors, notes
    if _lingke.is_lingke(base_url):
        _, errors, notes = _lingke.video_inputs(model, n_images, len(video_urls or ()), n_audios,
                                                first_frame, generate_audio)
        snap = _lingke.video_duration_note(model, seconds) if seconds is not None else ""
        return errors, notes + ([snap] if snap else [])
    refusals = []
    try:
        validate_reference_inputs(model, [0] * int(n_images or 0), list(video_urls or ()), [0] * int(n_audios or 0),
                                  first_frame=first_frame)
    except RuntimeError as e:
        refusals.append(str(e))
    dur_max, dur_min, _, supports_audio_gen, supports_smart = seedance_caps(model)
    try:
        smart = seconds is not None and int(seconds) == -1
    except (TypeError, ValueError):
        smart = False
    if smart and not supports_smart:
        refusals.append("这个视频模型不支持「智能时长」（-1）——请给一个具体秒数（如 5）。")
    if generate_audio is not None and not supports_audio_gen:
        refusals.append("这个视频模型不支持自动配音（画面同步人声/音效/配乐是豆包 Seedance 2.x / 1.5 pro 的能力）"
                        "——请到『模型 → 视频』换 Seedance 2.x 模型，或不要指定配音。")
    try:
        want = int(seconds) if seconds is not None else None
    except (TypeError, ValueError):
        want = None
    notes = []
    if want is not None and want != -1 and not dur_min <= want <= dur_max:  # 真调按型号上下限夹紧——如实说会按几秒做
        notes.append("这款视频模型时长在 %d~%d 秒之间，会按 %d 秒做（你要的是 %d 秒）" % (dur_min, dur_max, max(dur_min, min(want, dur_max)), want))
    return refusals, notes


def _data_url(b64, mime):
    """图片/音频 base64 内联 data URL（官方要求 <格式> 小写，如 data:image/png;base64,…）。"""
    return "data:%s;base64,%s" % ((mime or "application/octet-stream").lower(), b64)


def build_task_content(prompt, image_b64=None, image_mime="image/jpeg",
                       reference_images=None, reference_video_urls=None, reference_audios=None):
    """构造建任务 content 数组（纯函数·离线可测）。提示词干净不带 --参数（参数走 request body，官方强校验）；
    首帧图 role=first_frame；参考素材 role=reference_image / reference_video / reference_audio（三种场景互斥，由调用方决定）。"""
    content = [{"type": "text", "text": prompt or ""}]
    if image_b64:
        content.append({
            "type": "image_url",
            "image_url": {"url": _data_url(image_b64, image_mime)},
            "role": "first_frame",
        })
    for img in reference_images or []:
        content.append({
            "type": "image_url",
            "image_url": {"url": _data_url(img.get("b64") or "", img.get("mime") or "image/jpeg")},
            "role": "reference_image",
        })
    for u in reference_video_urls or []:
        content.append({"type": "video_url", "video_url": {"url": str(u)}, "role": "reference_video"})
    for a in reference_audios or []:
        if isinstance(a, dict):
            url = a.get("url") or (a.get("b64") and _data_url(a["b64"], a.get("mime") or "audio/wav")) or ""
        else:
            url = str(a or "")
        content.append({"type": "audio_url", "audio_url": {"url": url}, "role": "reference_audio"})
    return content


def generate_video(
    base_url,
    api_key,
    model,
    prompt,
    image_b64=None,
    image_mime="image/jpeg",
    seconds=5,
    resolution="720p",
    ratio="adaptive",
    reference_images=None,
    reference_video_urls=None,
    reference_audios=None,
    generate_audio=None,
    poll_timeout=300,
    on_progress=None,
    user_params=None,
):
    """生成视频：返回 {"b64": <mp4 base64>, "mime": "video/mp4"}；失败抛 RuntimeError（友好中文）。

    模式（按官方 API 三种互斥场景）：
      · 文生视频：只给 prompt；
      · 图生视频-首帧：给 image_b64（那张图作首帧）；
      · 多模态参考生视频（Seedance 2.0/2.5）：给 reference_images（1~9 张）/
        reference_video_urls（0~3 个公网地址）/ reference_audios（0~3 段）任一组合。
    参数：resolution(480p/720p/1080p)、ratio(16:9/4:3/1:1/3:4/9:16/21:9/adaptive)、
    duration=seconds（按模型系列有界；2.x/1.5 支持 -1 智能时长）、generate_audio=None 不发
    （按模型默认，2.x 默认开）/ True 有声（人声+音效+配乐）/ False 无声。
    参数一律走 request body（官方推荐·强校验），提示词不再追加 --参数。
    user_params＝用户在「参数配置」里为该灵刻模型选的参数（仅灵刻走统一端点时用；火山方舟路径忽略）。"""
    # 灵刻（lk888/lk666）自成一套「统一媒体异步端点」——只在这家的接入地址时改走 lingke 适配器，
    # 零词元的 TokenHub 型号和直连海螺分别按各自协议提交。
    from . import lingke as _lingke
    from . import tokenhub_video
    group = tokenhub_video.service(base_url, model)
    if group:
        refs = list(reference_images or [])
        if not image_b64 and refs:
            ref = refs.pop(0)
            if not isinstance(ref, dict) or not ref.get("b64"):
                raise tokenhub_video.VideoRequestError("无法读取参考图，请重新添加图片。")
            image_b64, image_mime = ref["b64"], ref.get("mime") or "image/jpeg"
        frame = _data_url(image_b64, image_mime) if image_b64 else None
        return tokenhub_video.generate(group, base_url, api_key, model, prompt, frame, seconds, resolution, ratio,
                                       generate_audio, len(refs), reference_video_urls, len(reference_audios or []),
                                       poll_timeout, on_progress)
    if _minimax_host(base_url):
        options, errors, _ = _hailuo_options(model, len(reference_images or []), reference_video_urls, len(reference_audios or []),
                                             bool(image_b64), seconds, generate_audio, resolution)
        if errors:
            raise RuntimeError(errors[0])
        if reference_images:
            img = reference_images[0]
            image_b64 = img.get("b64") if isinstance(img, dict) else None
            if not image_b64:
                raise RuntimeError("海螺需要可读取的首帧图片。")
            image_mime = img.get("mime") or "image/jpeg"
        return _hailuo_video(base_url, api_key, model, prompt, image_b64, image_mime, options, poll_timeout, on_progress)
    flash = _lingke.is_lingke(base_url) and model == "seedance-2.5-flash"
    if _lingke.is_lingke(base_url) and not flash:
        return _lingke.generate_video(
            base_url, api_key, model, prompt,
            image_b64=image_b64, image_mime=image_mime,
            seconds=seconds, resolution=resolution, ratio=ratio,
            poll_timeout=max(poll_timeout or 0, 600), on_progress=on_progress,
            user_params=user_params, reference_images=reference_images, reference_video_urls=reference_video_urls,
            reference_audios=reference_audios, generate_audio=generate_audio,
        )
    base = _volces_tasks_base(base_url)
    if flash:
        # Flash 的文档示例使用方舟任务协议，模型 ID 与目录别名不同。
        base = _lingke._media_root(base_url)[:-3] + "/api/v3"
        selected = _lingke._build_params(_lingke._fetch_schema("", "", model), kind="video",
                                          seconds=seconds or 5, resolution=resolution, ratio=ratio,
                                          user_params=user_params)
        seconds = -1 if selected.get("duration") == "auto" else selected.get("duration", 5)
        ratio = selected.get("aspect_ratio", "adaptive")
        resolution = selected.get("resolution", "720p")
    dur_max, dur_min, _, _, _ = seedance_caps(model)
    # 本机看得出的拒绝（参考素材约束 / 智能时长 / 自动配音）：与试运行同一处判断，当场抛第一条、绝不带病发出去。
    refusals, _ = input_issues(base_url, model, n_images=len(reference_images or []), video_urls=reference_video_urls or (),
                               n_audios=len(reference_audios or []), first_frame=bool(image_b64),
                               seconds=seconds, generate_audio=generate_audio)
    if refusals:
        raise RuntimeError(refusals[0])
    # 时长：具体秒数按模型系列有界夹紧；-1＝智能时长（模型自主选合适长度，仅 2.x/1.5 支持，不支持的上面已拒）。
    try:
        secs = int(seconds if seconds is not None else 5)
    except (TypeError, ValueError):
        secs = 5
    if secs == -1:
        dur = -1
    else:
        dur = max(dur_min, min(secs, dur_max))
    content = build_task_content(prompt, image_b64=image_b64, image_mime=image_mime,
                                 reference_images=reference_images,
                                 reference_video_urls=reference_video_urls,
                                 reference_audios=reference_audios)
    if flash:
        _lingke._checked_refs([part["image_url"]["url"] for part in content if part["type"] == "image_url"]
                              + [part["audio_url"]["url"] for part in content if part["type"] == "audio_url"], None)
    body = {
        "model": "doubao-seedance-2-5-flash-261115" if flash else model,
        "content": content,
        "resolution": (resolution or "720p").strip() or "720p",
        "ratio": (ratio or "adaptive").strip() or "adaptive",
        "duration": dur,
    }
    # 自动配音：None＝不发（按模型默认，2.x 默认即有声）；True/False 明确下发（仅 2.x / 1.5 pro 支持，不支持的上面已拒）。
    if generate_audio is not None:
        body["generate_audio"] = bool(generate_audio)

    # 1) 建任务（429/5xx 退避重试，避开短时限流）
    created = None
    for attempt in range(4):
        try:
            created = _req(base + "/contents/generations/tasks", api_key, body)
            break
        except urllib.error.HTTPError as e:
            if (e.code == 429 or 500 <= e.code < 600) and attempt < 3:
                close_http_error(e)
                time.sleep(min((2 ** attempt) + random.uniform(0, 1.0), 15))
                continue
            with consuming_http_error(e):
                raise RuntimeError(f"视频接口 {e.code}：{(_err_msg(e) or e.reason)[:300]}（模型 {model}）") from e
    tid = (created or {}).get("id") or (created or {}).get("task_id") or ""
    if not tid:
        raise RuntimeError("视频任务创建失败：接口没有返回任务 id。")

    # 2) 轮询直到出片（视频通常几十秒到几分钟）
    window = MediaPollWindow(poll_timeout, time.monotonic, on_progress)
    poll_errs = 0  # 连续查询失败计数：一旦成功读到就清零；连续累计到上限＝真问题，当场如实报错，绝不空转到假超时
    last_poll_err = ""
    while (remaining := window.remaining()) > 0:
        time.sleep(min(6, remaining))
        try:
            st = _req(base + f"/contents/generations/tasks/{tid}", api_key, None, method="GET")
        except urllib.error.HTTPError as e:
            poll_errs += 1
            with consuming_http_error(e):
                last_poll_err = _err_msg(e) or f"HTTP {e.code}"
            if poll_errs >= _VIDEO_POLL_MAX_ERRS:
                raise RuntimeError(
                    f"连续 {poll_errs} 次查询视频任务进度失败（{last_poll_err[:200]}），"
                    "疑似网络/代理不通或密钥没有权限——任务可能仍在后台跑，请检查网络后再试。"
                ) from e
            continue
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            poll_errs += 1
            last_poll_err = str(getattr(e, "reason", "") or e)
            if poll_errs >= _VIDEO_POLL_MAX_ERRS:
                raise RuntimeError(
                    f"连续 {poll_errs} 次连不上视频任务进度接口（{last_poll_err[:200]}），"
                    "疑似网络/代理不通——任务可能仍在后台跑，请检查网络后再试。"
                ) from e
            continue
        poll_errs = 0  # 读到了就清零：只有"连续"失败才算真问题
        status = st.get("status", "")
        window.observe(status, st.get("progress"))
        if status == "succeeded":
            content_out = st.get("content") or {}
            vurl = content_out.get("video_url") or st.get("video_url") or ""
            if not vurl:
                raise RuntimeError("视频已生成但接口未返回可下载地址。")
            # 3) 下载 mp4 字节（火山 TOS 临时 url，趁早取回落盘，避免过期丢片）。
            #    #304：取片也走 SSRF 安全闸——生成接口万一返回内网/本机地址就当场拒、绝不闷头下载
            #    （与抓网页 #302 / 短视频 #303 共用 net.py 同一道闸，把"凡是连出去下载"这一类收口）。
            #    2026-09-01：下载独立重试（与灵刻同族）——几分钟生成的视频，一个网络抖动不该全废；
            #    重试用尽抛 MediaDownloadError（**绝不重新生成**，带成品地址可直点下载）。
            from .lingke import _download_with_retry
            # 火山的任务号只能在火山自己后台查，本产品没有凭它取回的通道 → 只带号、不承诺「取回」（retrievable 保持默认 False）。
            data = _download_with_retry(vurl, _VIDEO_MAX, "视频", task_id=tid)
            return {"b64": base64.b64encode(data).decode("ascii"), "mime": "video/mp4"}
        if status in ("failed", "cancelled", "expired"):
            reason = (st.get("error") or {}).get("message") if isinstance(st.get("error"), dict) else st.get("error")
            label = {"failed": "失败", "cancelled": "被取消", "expired": "超时过期（平台侧）"}[status]
            raise RuntimeError(f"视频生成{label}：{reason or status}")
    raise RuntimeError(f"视频任务 {tid} 长时间没有新进展，可能仍在后台运行，请先核对服务商记录，避免重复提交。")
