"""3D 生成（图生3D / 文生3D）：火山方舟 doubao-seed3d / hyper3d / hitem3d 异步任务接口。

净室原创实现：标准库 urllib，零外部依赖。与「视频生成」走**同一条**火山方舟异步通道＝
POST /contents/generations/tasks 建任务 → 轮询 /contents/generations/tasks/{id}
→ 成功后下载产物 url（.glb 等三维模型文件字节）回传。

与视频的不同（据火山方舟《3D 生成》官方说明书）：
  · 产物是「三维模型文件」（.glb/.obj/.stl/.fbx/.usdz…），不能像视频那样内联播放——走「下载卡片」交付；
  · 控制参数是 --subdivisionlevel（精度/面数）--fileformat（产物格式），默认 medium + glb；
  · 耗时更长：官方称「分钟级到十数分钟」，故轮询窗口拉长（默认 20 分钟）、间隔放缓；
  · 下载地址仍在 content.video_url（火山方舟同一字段，见官方 Go 示例 getResp.Content.VideoURL）。

模型能力（供工具层做「要不要图」的友好校验）：
  · doubao-seed3d-1-0-250928（火山方舟已上线的豆包 Seed3D 1.0）：仅**图生3D**（必须先有一张图）；产物 glb/obj/usd/usdz。
  · 若账号另配了名字带 hyper3d 的 3D 模型，则它还支持**文生3D**（凭一句话直接建模）；
    以实际在「生图 → 3D图」里配到的模型为准——此处不预列未经证实的模型 ID（净室不编造）。

调用通道与凭据由后端在 payload.threedGen 下发（同 videoGen 那套），cli 注入 set_threed_gen。
（按引擎约定，各媒体模块自包含：_req/_err_msg/_volces_tasks_base 与 video.py 同源克隆、互不 import 私有件。）
"""

import base64
import io
import http.client
from pathlib import Path
import json
import os
import random
import time
import urllib.request
import urllib.error
import zipfile

from .media_poll import MediaPollWindow
from .net import build_opener, close_http_error, consuming_http_error, is_safe_url, safe_web_opener

# 3D 产物整段读进内存再 base64 回传——给"读多少字节"封顶，防超大/异常响应把内存撑爆。
# 3D 文件（尤其高精 / 高面数模型）比视频更可能偏大，给 800MB 上限（远超常规 glb，纯防失控膨胀，
# 绝不误拦正常产物；同视频 _VIDEO_MAX、抓网页 web_fetch 设上限那条规矩）。
_THREED_MAX = 800 * (1 << 20)

# 轮询进度时容忍"瞬时"波动，但连续这么多次都失败＝不再是瞬时了：当场如实报网络/权限问题，
# 绝不再把错误"悄悄咽下去"、空转到假超时（用户 2026-07-10 真机：平台其实约 8 分钟就出片，
# 我们却因轮询中途接连读不到、把 HTTPError 当没事 `continue`，一路空等 20 分钟报"失败"——根因就在此）。
_THREED_POLL_MAX_ERRS = 10

# 产物格式 → MIME / 下载扩展名。glb 是默认且最通用的三维格式（各查看器 / 引擎都认）。
# 认不出的格式一律回退 application/octet-stream（浏览器当二进制下载，绝不误当文本损坏）。
_THREED_MIME = {
    "glb": "model/gltf-binary",
    "gltf": "model/gltf+json",
    "obj": "model/obj",
    "stl": "model/stl",
    "fbx": "application/octet-stream",
    "usd": "model/vnd.usd",
    "usdz": "model/vnd.usdz+zip",
}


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
    """把火山方舟「接入地址」归一回基地址：用户照服务商 API 文档把**完整端点**
    .../contents/generations/tasks 整段填进「接入地址」时，削回基地址，避免下游拼成两遍
    .../contents/generations/tasks/contents/generations/tasks（建任务 404、出不了片）。
    与视频 video._volces_tasks_base 同一份容错逻辑（3D 与视频共用这条端点）；
    首尾空白 / 末尾斜杠也一并容错（真机粘贴常带）。"""
    b = (base_url or "").strip().rstrip("/")
    suffix = "/contents/generations/tasks"
    if b.endswith(suffix):
        b = b[: -len(suffix)]
    return b.rstrip("/")


def _norm_format(fileformat):
    """归一产物格式：小写、去点去空白；空 / 认不出一律回退 glb（默认且最通用）。"""
    f = (fileformat or "").strip().lower().lstrip(".")
    return f if f in _THREED_MIME else "glb"


def format_note(fileformat):
    """要的格式出不出得了（2026-09-26·自检 F-24）：认不出的格式按 glb 出——回一句说明写进回执（真调与试运行同一句，
    绝不悄悄换）；认得出 / 没指定 → 空串。与 _norm_format 同一把尺。"""
    raw = (fileformat or "").strip()
    if not raw or _norm_format(raw) != "glb" or raw.lower().lstrip(".") == "glb":
        return ""
    viewer = "Windows 的 3D 查看器、Blender " if os.name == "nt" else "Blender 等三维软件"
    return "要的「%s」格式这里出不了，按 glb 出（最通用的 3D 格式，%s都能打开）" % (raw[:20], viewer)


# 「3D 任务已完成」响应里取下载地址用的：先认已知字段名，取不到再按「地址形态」在整份响应里扫。
# 火山方舟 3D 复用视频那套 TaskContent，产物地址最可能仍在 content.video_url（Go 示例 getResp.Content.VideoURL）；
# 但字段名属平台实现细节、日后可能变，故不写死一个——按 URL 形态兜底识别，绝不因字段名对不上就误判「没出片」。
_THREED_URL_FIELDS = ("video_url", "model_url", "file_url", "url", "download_url", "output_url", "content_url")
# 常见三维模型 / 打包扩展名（签名参数在 ? 之后，判扩展名前先切掉 query 再看结尾）。
_THREED_URL_EXTS = (".glb", ".gltf", ".obj", ".stl", ".fbx", ".usd", ".usdz", ".usdc", ".zip")


def _looks_like_model_url(s):
    """字符串是不是一条可下载的三维模型地址：http(s) 开头、且路径（去掉 ? 后的签名参数）以已知 3D 扩展名结尾。"""
    if not isinstance(s, str):
        return False
    low = s.strip().lower()
    if not (low.startswith("http://") or low.startswith("https://")):
        return False
    return low.split("?", 1)[0].endswith(_THREED_URL_EXTS)


def _find_model_url(resp):
    """从火山方舟「3D 任务已完成」响应里找可下载的模型地址：
    ① 先认已知字段（content.video_url / model_url / file_url / url…，video_url 最常见）；
    ② 都没有，再在整份响应里递归扫任何"长得像 3D 产物"的 http(s) 地址（带 .glb/.obj/… 扩展名）；
    这样不论平台把地址放在哪个字段名下、日后字段名怎么变，只要返回的是一条 3D 文件地址就能取到。"""
    if not isinstance(resp, dict):
        return ""
    content_out = resp.get("content") if isinstance(resp.get("content"), dict) else {}
    for f in _THREED_URL_FIELDS:
        v = content_out.get(f) or resp.get(f)
        if isinstance(v, str) and v.strip().lower().startswith("http"):
            return v.strip()
    found = []

    def _walk(x):
        if isinstance(x, str):
            if _looks_like_model_url(x):
                found.append(x.strip())
        elif isinstance(x, dict):
            for vv in x.values():
                _walk(vv)
        elif isinstance(x, (list, tuple)):
            for vv in x:
                _walk(vv)

    _walk(resp)
    return found[0] if found else ""


# 装在压缩包里、且「只有它一个」时可安全解出来直接交付的自包含单文件三维格式（一个文件就能在查看器里打开）。
# .gltf 刻意不在此列——它要外挂 .bin/贴图，单独解出来会瘸腿；那种一律整包 .zip 交付让用户配套用。
_THREED_SELF_CONTAINED = ("glb", "stl", "usdz", "fbx", "usd", "usdc")


def _url_path_ext(url):
    """从下载地址里取真实扩展名：先切掉 ? 之后的签名参数，再看路径结尾，小写、无点；取不到回空串。"""
    if not isinstance(url, str):
        return ""
    path = url.split("?", 1)[0].rstrip("/")
    dot = path.rfind(".")
    slash = max(path.rfind("/"), path.rfind("\\"))
    if dot <= slash:
        return ""
    return path[dot + 1:].lower()


def _finalize_threed_payload(data, url, fmt):
    """按「下载到的真实字节」定产物的扩展名/MIME，别再一律硬当 .glb（用户 2026-07-10 真机根因②）：
      · 压缩包（zip）——Seed3D 2.0 出的就是它，里面才是带材质的模型：
          包里只此一个自包含模型文件（.glb 等）→ 解出来直接当它交付（用户下载即能打开）；
          多文件（模型+外挂材质/贴图）→ 整包 .zip 交付，让用户解压后配套用，绝不只挑一个致瘸腿。
      · 裸模型文件 → 按地址真实扩展名交付（.obj 就是 .obj），认不出才回退请求的 fileformat，绝不误标成 glb。"""
    raw = bytes(data)
    is_zip = raw[:4] == b"PK\x03\x04" or _url_path_ext(url) == "zip"
    if is_zip:
        try:
            zf = zipfile.ZipFile(io.BytesIO(raw))
            names = [n for n in zf.namelist() if not n.endswith("/")]
            singles = [n for n in names if n.rsplit(".", 1)[-1].lower() in _THREED_SELF_CONTAINED]
            if len(names) == 1 and singles and zf.getinfo(singles[0]).file_size <= _THREED_MAX:
                inner = zf.read(singles[0])
                iext = singles[0].rsplit(".", 1)[-1].lower()
                if inner:
                    return {
                        "b64": base64.b64encode(inner).decode("ascii"),
                        "mime": _THREED_MIME.get(iext, "application/octet-stream"),
                        "ext": iext,
                    }
        except Exception:
            pass  # 解包异常就退回整包交付，绝不因此丢产物
        return {"b64": base64.b64encode(raw).decode("ascii"), "mime": "application/zip", "ext": "zip"}
    ext = _url_path_ext(url)
    real = ext if ext in _THREED_MIME else _norm_format(fmt)
    return {
        "b64": base64.b64encode(raw).decode("ascii"),
        "mime": _THREED_MIME.get(real, "application/octet-stream"),
        "ext": real,
    }


_TRIPO_MODELS = ("tripo-3d-3.1", "tripo-3d-3.5", "tripo-3d-p1", "tripo-3d-p2")
_HY_MODELS = ("hy-3d-3.0", "hy-3d-3.1", "hy-3d-express")


def _uses_tokenhub_3d(model):
    return (model or "").strip().lower() in _HY_MODELS + _TRIPO_MODELS


def tokenhub_input_issue(model, has_image, fmt):
    """Tripo 的图片输入需要公开网址，不能私自上传本地图片。"""
    if (model or "").lower() in _TRIPO_MODELS:
        if has_image:
            return "Tripo 图片输入需要已托管的图片地址。请改用文字建模，或选择能直接接收本地图片的混元 3D。"
        if _norm_format(fmt) != "glb":
            return "Tripo 当前仅支持交付 GLB 模型，请更改格式。"
    return ""


def _submit_tokenhub_3d(base, key, model, prompt, image_b64, fmt, level):
    """TokenHub 3D 协议。只请求已选服务地址，不跨平台转发凭据或重复建任务。"""
    issue = tokenhub_input_issue(model, bool(image_b64), fmt)
    if issue:
        raise RuntimeError(issue)
    tripo = model.lower() in _TRIPO_MODELS
    label = "Tripo" if tripo else "混元 3D"
    body = {"model": model}
    if image_b64:
        if len(image_b64) > 8 * 1024 * 1024:
            raise RuntimeError("混元 3D 参考图片不能超过 6 MB。")
        body["image_base64"] = image_b64
    else:
        text = (prompt or "").strip()
        if not 1 <= len(text) <= 1024:
            raise RuntimeError(f"{label} 需要 1～1024 字的描述。")
        body["prompt"] = text
    if fmt in ("stl", "usdz", "fbx"):
        body["result_format"] = fmt.upper()
    elif fmt not in ("glb", "obj"):
        raise RuntimeError("混元 3D 支持 GLB、OBJ、STL、USDZ 和 FBX，请调整文件格式。")
    if level in ("low", "high") and not tripo and model.lower() != "hy-3d-express":
        body["face_count"] = 3000 if level == "low" else 1000000
    try:
        result = _req(base + "/api/3d/submit", key, body)
    except urllib.error.HTTPError as exc:
        close_http_error(exc)
        if exc.code in (404, 405, 410):
            raise RuntimeError(f"当前服务商没有提供可用的{label} 创建接口，请在模型配置中选择支持此接口的服务商。") from exc
        raise RuntimeError(f"{label} 接口返回 HTTP {exc.code}，请检查权限或输入。") from exc
    except (ValueError, OSError) as exc:
        raise RuntimeError(f"未能确认{label} 任务是否提交，请先在服务商处核对任务记录，避免重复生成。") from exc
    tid = str(result.get("id") or "") if isinstance(result, dict) else ""
    if not tid or result.get("status") == "failed":
        raise RuntimeError(f"{label} 未返回有效任务，请核对服务商的模型权限与任务记录。")
    return {"taskId": tid, "base": base, "model": model, "format": fmt}


def _query_tokenhub_3d(base, key, model, task_id, fmt):
    result = _req(base + "/api/3d/query", key, {"model": model, "id": task_id})
    state = result.get("status") if isinstance(result, dict) else None
    if state in ("in_progress", "queued"):
        return {"status": "queued" if state == "queued" else "running", "progress": result.get("progress")}
    if state != "completed":
        raise RuntimeError("三维模型生成失败或任务状态异常，请检查服务商任务记录。")
    if model.lower() in _TRIPO_MODELS:
        output = result.get("output")
        url = output.get("model_url") if isinstance(output, dict) else None
        if not isinstance(url, str) or not url:
            raise RuntimeError("Tripo 已完成，但未返回可下载的模型。")
        return {"status": "succeeded", "content": {"file_url": url}}
    files = result.get("data") or []
    url = next((f.get("url") for f in files if isinstance(f, dict)
                and str(f.get("type")).lower() == fmt.lower() and f.get("url")), None)
    if not isinstance(url, str):
        raise RuntimeError(f"混元 3D 已完成，但未提供 {fmt.upper()} 格式的模型文件。")
    return {"status": "succeeded", "content": {"file_url": url}}


def create_3d_task(
    base_url,
    api_key,
    model,
    prompt,
    image_b64=None,
    image_mime="image/jpeg",
    fileformat="glb",
    subdivisionlevel="medium",
):
    """只**建**一个 3D 异步任务、立即返回 {"taskId","base","model","format"}（不轮询、不下载）。
    供「后台生成、好了自动投递回对话窗口」用：建完就把任务 id 交给后端持久化，由后端扫描器隔间隔轮询取回，
    彻底摆脱「一次对话里同步死等十几分钟、任一层超时/网络抖动就报失败」的脆弱链路（用户 2026-07-10 要的能力）。
    建任务失败（429/5xx 退避重试后仍失败、或没返回 id）抛 RuntimeError（友好中文）。"""
    base = _volces_tasks_base(base_url)
    fmt = _norm_format(fileformat)
    level = (subdivisionlevel or "medium").strip().lower() or "medium"

    if _uses_tokenhub_3d(model):
        return _submit_tokenhub_3d(base, api_key, model, prompt, image_b64, fmt, level)
    # 参数经 --flags 放进 text content（官方说明书 canonical 例：--subdivisionlevel medium --fileformat glb）。
    text = f"{prompt} --subdivisionlevel {level} --fileformat {fmt}".strip()
    content = [{"type": "text", "text": text}]
    if image_b64:
        content.append({"type": "image_url", "image_url": {"url": f"data:{image_mime};base64,{image_b64}"}})

    # 建任务（429/5xx 退避重试，避开短时限流）
    created = None
    for attempt in range(4):
        try:
            created = _req(base + "/contents/generations/tasks", api_key, {"model": model, "content": content})
            break
        except urllib.error.HTTPError as e:
            if (e.code == 429 or 500 <= e.code < 600) and attempt < 3:
                close_http_error(e)
                time.sleep(min((2 ** attempt) + random.uniform(0, 1.0), 15))
                continue
            with consuming_http_error(e):
                raise RuntimeError(f"3D 接口 {e.code}：{(_err_msg(e) or e.reason)[:300]}（模型 {model}）") from e
    tid = (created or {}).get("id") or (created or {}).get("task_id") or ""
    if not tid:
        raise RuntimeError("3D 任务创建失败：接口没有返回任务 id。")
    return {"taskId": tid, "base": base, "model": model, "format": fmt}


def _copy_model(source, path, expected, on_bytes=None):
    if expected is not None and expected > _THREED_MAX:
        raise RuntimeError(f"生成的 3D 文件超过 {_THREED_MAX >> 20} MB 下载上限。")
    count = 0
    last = None
    # HTTPResponse.read1 每次最多做一次底层读取。慢连接不用凑满整块才上报进度。
    read = getattr(source, "read1", None) or source.read
    with path.open("xb") as out:
        while True:
            chunk = read(min(1 << 20, _THREED_MAX + 1 - count))
            if not chunk:
                break
            count += len(chunk)
            if count > _THREED_MAX:
                raise RuntimeError(f"生成的 3D 文件超过 {_THREED_MAX >> 20} MB 下载上限。")
            out.write(chunk)
            now = time.monotonic()
            if on_bytes and (last is None or now - last >= 10):
                on_bytes(count)
                last = now
    if not count or (expected is not None and expected != count):
        raise OSError("3D 文件下载不完整，稍后从原任务重新查询。")
    return count


def _stage_model(source, dest, url, fmt, on_bytes):
    """后台走专用临时文件。只向本机服务返回元数据，不用一个超长 JSON 传整个模型。"""
    path = Path(dest)
    length = (getattr(source, "headers", None) or {}).get("Content-Length")
    expected = int(length) if length is not None and str(length).isdigit() and len(str(length)) <= 18 else None
    try:
        size = _copy_model(source, path, expected, on_bytes)
    except http.client.IncompleteRead as exc:
        raise OSError("3D 文件传输中断，稍后从原任务重新查询。") from exc
    ext = _url_path_ext(url)
    with path.open("rb") as f:
        is_zip = f.read(4) == b"PK\x03\x04" or ext == "zip"
    if is_zip:
        # 只提取单个自包含模型。文件名和目录一律由本机决定，不使用压缩包内的路径。
        ext = "zip"
        candidate = None
        try:
            with zipfile.ZipFile(path) as zf:
                entries = [entry for entry in zf.infolist() if not entry.is_dir()]
                if len(entries) == 1:
                    entry = entries[0]
                    inner_ext = entry.filename.rsplit(".", 1)[-1].lower()
                    if inner_ext in _THREED_SELF_CONTAINED and 0 < entry.file_size <= _THREED_MAX:
                        inner = path.with_suffix(".unpacked")
                        with zf.open(entry) as source_file:
                            unpacked_bytes = _copy_model(source_file, inner, entry.file_size)
                        candidate = (inner, inner_ext, unpacked_bytes)
        except (OSError, EOFError, ValueError, RuntimeError, zipfile.BadZipFile, NotImplementedError):
            candidate = None  # 无法拆包时保留原包及配套资源。
        if candidate is not None:
            inner, ext, size = candidate
            inner.replace(path)
    elif ext not in _THREED_MIME:
        ext = _norm_format(fmt)
    mime = "application/zip" if ext == "zip" else _THREED_MIME.get(ext, "application/octet-stream")
    return {"bytes": size, "ext": ext, "mime": mime}


def poll_3d_task_once(base, api_key, task_id, fileformat="glb", model="", *, output_path=None, on_bytes=None):
    """查询**一次** 3D 任务状态（不循环、不 sleep——退避/间隔交给调用方）：
      · 还在跑（queued/running/其它非终态）→ {"status": <原状态或 "running">, "file": None}；
      · 成功 → {"status": "succeeded", "file": {"b64","mime","ext"}}（已下载 + 按真实字节定格式）；
      · 失败/取消/过期 → 抛 RuntimeError（友好中文·终态，调用方据此收尾并如实告知）。
    查询本身的网络错误（HTTPError/URLError/超时）直接向上抛，由调用方决定「容忍几次瞬时抖动」——
    同步 generate_3d 内联轮询计数容忍，后端扫描器按持久化的连续失败次数容忍。"""
    fmt = _norm_format(fileformat)
    st = (_query_tokenhub_3d(base, api_key, model, task_id, fmt) if _uses_tokenhub_3d(model)
          else _req(base + f"/contents/generations/tasks/{task_id}", api_key, None, method="GET"))
    status = st.get("status", "")
    if status == "succeeded":
        # 下载地址：先认已知字段（video_url 最常见），字段名对不上再按 URL 形态在整份响应里扫出来——
        # 不因平台字段名日后变动就误判"没出片"（详见 _find_model_url）。
        murl = _find_model_url(st)
        if not murl:
            raise RuntimeError("3D 模型已生成但接口未返回可下载地址。")
        # 下载三维模型字节（火山 TOS 临时 url，有效期 24 小时）。取片也走 SSRF 安全闸——生成接口万一返回
        # 内网/本机地址就当场拒、绝不闷头下载（与抓网页 / 视频 / 短视频共用 net.py 同一道闸）。
        if not is_safe_url(murl):
            raise RuntimeError("出于安全拒绝下载非公网 3D 地址（生成接口返回了内网/本机地址）。")
        opener = safe_web_opener(murl)
        with opener.open(urllib.request.Request(murl), timeout=300) as mr:
            if output_path:
                return {"status": "succeeded", "file": _stage_model(mr, output_path, murl, fmt, on_bytes)}
            data = mr.read(_THREED_MAX + 1)  # 有界读——多读 1 字节用来判超限，绝不把整条无界产物闷头吞进内存
        if len(data) > _THREED_MAX:
            raise RuntimeError("生成的 3D 文件过大（超出 %d MB 下载上限），已停止下载。" % (_THREED_MAX >> 20))
        if not data:
            raise RuntimeError("3D 文件下载为空，请稍后重试。")
        # 交付前按真实字节 / url 定格式：Seed3D 2.0 产物是「zip 打包」（内含 pbr/xxx.glb），
        # 绝不再一律硬贴 .glb（那样连自包含 zip 都打不开）——详见 _finalize_threed_payload。
        return {"status": "succeeded", "file": _finalize_threed_payload(data, murl, fmt)}
    if status in ("failed", "cancelled", "expired"):
        reason = (st.get("error") or {}).get("message") if isinstance(st.get("error"), dict) else st.get("error")
        label = {"failed": "失败", "cancelled": "被取消", "expired": "超时过期（平台侧）"}[status]
        raise RuntimeError(f"3D 生成{label}：{reason or status}")
    # 其它一律当"还在跑"（queued/running/未知非终态都继续等，绝不把没跑完误判成失败）。
    result = {"status": status or "running", "file": None}
    if st.get("progress") is not None:
        result["progress"] = st["progress"]
    return result


def generate_3d(
    base_url,
    api_key,
    model,
    prompt,
    image_b64=None,
    image_mime="image/jpeg",
    fileformat="glb",
    subdivisionlevel="medium",
    poll_timeout=1200,
    poll_interval=15,
    on_progress=None,
):
    """生成 3D 模型文件（**同步·内联轮询**，供不便后台投递的场景直接拿结果）：
    返回 {"b64": <文件 base64>, "mime": <按格式>, "ext": <glb/obj/...>}；失败抛 RuntimeError（友好中文）。
    给了 image_b64＝图生3D（该图作参照），否则文生3D（文生3D 支持 hyper3d-gen2 、混元和 Tripo——「要不要图」的友好
    校验放在工具层 tool_make_3d）。fileformat / subdivisionlevel 随火山方舟 --参数 下发。3D 耗时长，轮询窗口默认 20 分钟。
    （建任务 + 单次轮询已抽成 create_3d_task / poll_3d_task_once，本函数＝建任务 + 循环轮询，与后台扫描器复用同一套核心。）"""
    created = create_3d_task(base_url, api_key, model, prompt, image_b64, image_mime, fileformat, subdivisionlevel)
    base, tid, fmt = created["base"], created["taskId"], created["format"]

    # 轮询直到出模型（3D 通常数分钟到十数分钟；间隔放缓、窗口拉长，并按需向前端播报「还在生成」）
    window = MediaPollWindow(poll_timeout, time.monotonic)
    last_beat = 0.0
    poll_errs = 0  # 连续查询失败计数：一旦成功读到就清零；连续累计到上限＝不再是瞬时抖动，当场如实报错
    last_poll_err = ""
    while (remaining := window.remaining()) > 0:
        time.sleep(min(max(1, int(poll_interval or 15)), remaining))
        elapsed = time.monotonic() - window.started
        if callable(on_progress) and elapsed - last_beat >= 30:
            last_beat = elapsed
            try:
                on_progress(f"3D 生成中…已等待约 {int(elapsed)} 秒（分钟级任务，请稍候）")
            except Exception:
                pass
        try:
            r = poll_3d_task_once(base, api_key, tid, fmt, model)
        except urllib.error.HTTPError as e:
            # 轮询单次错误容忍瞬时抖动继续等；但连续累计到上限就绝不再"悄悄咽下去"空转到假超时——
            # 当场把真实的网络/代理/权限问题如实报出来（用户 2026-07-10 真机根因就在此）。
            poll_errs += 1
            with consuming_http_error(e):
                last_poll_err = _err_msg(e) or f"HTTP {e.code}"
            if poll_errs >= _THREED_POLL_MAX_ERRS:
                raise RuntimeError(
                    f"连续 {poll_errs} 次查询 3D 任务进度失败（{last_poll_err[:200]}），"
                    "疑似网络/代理不通或密钥没有 3D 权限——任务可能仍在后台跑，请检查网络后再试。"
                ) from e
            continue
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            poll_errs += 1
            last_poll_err = str(getattr(e, "reason", "") or e)
            if poll_errs >= _THREED_POLL_MAX_ERRS:
                raise RuntimeError(
                    f"连续 {poll_errs} 次连不上 3D 任务进度接口（{last_poll_err[:200]}），"
                    "疑似网络/代理不通——任务可能仍在后台跑，请检查网络后再试。"
                ) from e
            continue
        poll_errs = 0  # 读到了就清零：只有"连续"失败才算真问题
        window.observe(r.get("status"), r.get("progress"))
        if r.get("status") == "succeeded":
            return r["file"]
    # 走到这里＝在窗口内既没出片也没报终态：如实说明（任务多半仍在后台跑），绝不谎称"失败"或叫用户"重复提交"。
    raise RuntimeError(f"3D 任务 {tid} 长时间没有新进展，可能仍在后台运行，请先核对服务商记录，避免重复提交。")
