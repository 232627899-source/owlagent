"""图像生成：调用 OpenAI 兼容的 images 接口，返回 base64 图片。

净室原创实现：标准库 urllib 直接请求 /images/generations，零外部依赖。
gpt-image-1 默认返回 b64_json；dall-e 系列显式要 b64_json 以统一取图、
避免再去 blob 存储二次下载（那一步也得走代理，徒增失败点）。
"""

import base64
from contextlib import suppress
import http.client
import json
import random
import threading
import time
import urllib.request
import urllib.parse
import urllib.error
import uuid

from . import lingke as _lingke
from .net import build_opener
from . import media_budget

# —— 进程内生图请求错峰（治用户"单张能画、做PPT就限流"）——
# PPT 一次要生封面+多张配图，多线程并发齐发会撞火山方舟短时限流(429)。这里用一把锁把**请求起点**
# 至少间隔 _MIN_INTERVAL 秒：孤立的单张生图(距上次很久)零等待、不受影响；只有连发/并发时才自动错峰。
# 引擎是"每条消息一个进程"，模块级状态仅本次生成内共享(PPT 的线程池在同进程)，互不串。
_THROTTLE_LOCK = threading.Lock()
_LAST_CALL = [0.0]
_MIN_INTERVAL = 2.5


def _throttle() -> None:
    with _THROTTLE_LOCK:
        wait = _MIN_INTERVAL - (time.monotonic() - _LAST_CALL[0])
        if wait > 0:
            time.sleep(wait)
        _LAST_CALL[0] = time.monotonic()


def _sniff_mime(b64):
    """从图片字节头识别真实格式（火山方舟/各家可能返 png/jpeg/webp），避免一律标 png 导致下载文件名/类型错。"""
    try:
        head = base64.b64decode(b64[:24])
    except Exception:
        return "image/png"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if head[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    return "image/png"


def _volces_image_size(size):
    """火山方舟 seedream 要求图像面积 ≥ 3,686,400 像素（约 1920²），1024×1024 会被判 InvalidParameter。
    把请求尺寸按宽高比映射到合规的常用尺寸；已达标的原样保留。（2026-06-14 真机实测确认。）"""
    try:
        w, h = (int(x) for x in str(size).lower().replace(" ", "").split("x"))
        ratio = w / h if h else 1.0
    except Exception:
        return "2048x2048"
    if w * h >= 3686400:
        return f"{w}x{h}"
    # 常用合规尺寸（面积均≥3.68M）：1:1 / 4:3 / 3:4 / 16:9 / 9:16，按比例挑最接近的
    candidates = [(2048, 2048), (2304, 1728), (1728, 2304), (2560, 1440), (1440, 2560)]
    bw, bh = min(candidates, key=lambda c: abs((c[0] / c[1]) - ratio))
    return f"{bw}x{bh}"


def _net_reason(e):
    """把网络层异常转成一句可读的中文原因（不暴露调用栈，给上层/用户看）。
    URLError 真正的底层错误在 .reason（可能是连接重置/超时/拒绝连接等）；其余取异常文本。"""
    reason = getattr(e, "reason", None)
    txt = str(reason if reason is not None else e).strip()
    return (txt or e.__class__.__name__)[:200]


def _open_images_request(req, model, url, timeout):
    """发请求并取回 JSON（生图/改图共用）：错峰 + **瞬时失败退避重试** + 把接口错误正文提炼成中文 RuntimeError。
    瞬时失败含两类——
      ① HTTP 层：429 限流 / 5xx 服务端错误；
      ② 网络层：上游高峰期把连接掐断/重置(ConnectionReset/RemoteDisconnected)、拒绝连接、或响应慢到读超时。
    第②类不是 HTTPError，过去**完全没重试**就直接报错，正是用户反馈"生图老报服务器繁忙、时好时坏"的一大来源。
    成功返回解析后的 dict；重试用尽或非瞬时错误（如 4xx 参数错）抛 RuntimeError（上层如实转述）。"""
    opener = build_opener(url)
    local = urllib.parse.urlsplit(url).hostname in {"localhost", "127.0.0.1", "::1", "0.0.0.0"}
    lane = "local-image" if local else "remote-image"
    slots = (media_budget.limit("OWLAGENT_LOCAL_IMAGE_CONCURRENCY", 1, 8) if local else
             media_budget.limit("OWLAGENT_IMAGE_CONCURRENCY", min(6, max(1, media_budget.cores() // 2)), 16))
    for attempt in range(6):
        last = attempt == 5  # range(6) → 前 5 次失败都退避重试，第 6 次仍败才如实报错
        # 本地模型按实际占用串行，远端保留错峰。退避时让出名额。
        if not local:
            _throttle()
        try:
            with media_budget.slot(lane, slots), opener.open(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            # —— HTTP 层 —— 429 限流 / 5xx 瞬时错误：退避重试。做 PPT 时多张图并发最易触发火山方舟 429
            #  （用户实测"单张能画、做 PPT 就提示限流/额度不足"——根因是并发请求触发短时限流，并非真没额度）。
            transient = e.code == 429 or 500 <= e.code < 600
            if transient and not last:
                ra = e.headers.get("Retry-After") if e.headers else None
                # HTTPError 自己持有响应流，退避等待前先释放。
                with suppress(Exception):
                    e.close()
                wait = (
                    float(ra)
                    if (ra and str(ra).strip().replace(".", "", 1).isdigit())
                    else (2 ** attempt) + random.uniform(0, 1.5)
                )  # 指数退避 + 抖动，避免并发请求齐步重试又一起撞限流
                time.sleep(min(wait, 20))
                continue
            # 其它 HTTP 错误（4xx 参数错等）/重试用尽：把接口返回的错误正文带出来——否则只剩"400 Bad Request"，无从排查。
            detail = ""
            try:
                detail = e.read().decode("utf-8", "replace")
            except Exception:
                detail = ""
            finally:
                with suppress(Exception):
                    e.close()
            msg = detail
            try:  # 提炼 {error:{message}} / {message}（OpenAI / 火山方舟风格）
                j = json.loads(detail)
                msg = (j.get("error") or {}).get("message") or j.get("message") or detail
            except Exception:
                pass
            raise RuntimeError(
                f"图像接口 {e.code}：{(msg or e.reason)[:300]}（模型 {model}，地址 {url}）"
            ) from e
        except (urllib.error.URLError, http.client.HTTPException, OSError) as e:
            # —— 网络层 —— 连接被上游掐断/重置、拒绝连接、DNS 抖动、读超时等（高峰期"服务器繁忙"的真身）。
            # 一律按瞬时失败退避重试；只有重试用尽才如实报"连接失败"，绝不再静默直接失败。
            if not last:
                wait = (2 ** attempt) + random.uniform(0, 1.5)
                time.sleep(min(wait, 20))
                continue
            raise RuntimeError(
                f"图像接口连接失败：{_net_reason(e)}（模型 {model}，地址 {url}）"
                "——已自动重试多次仍未连通，多为上游高峰期临时过载，请稍后再试。"
            ) from e
    return None  # 循环要么 return 要么 raise，不会落到这里


def _extract_images(obj):
    """从接口返回里取出图片列表 [{b64,mime} | {url}]：按真实字节头定 mime（seedream 实为 jpeg）。"""
    images = []
    for item in (obj or {}).get("data") or []:
        b64 = item.get("b64_json")
        if b64:
            images.append({"b64": b64, "mime": _sniff_mime(b64)})
        elif item.get("url"):
            images.append({"url": item["url"]})
    return images


# —— MiniMax（海螺）生图：接口与 OpenAI 完全不是一套 —— #
# 端点 POST /v1/image_generation；返回结构 {data:{image_base64:[...] | image_urls:[...]}, base_resp:{status_code,status_msg}}；
# 关键坑：**HTTP 恒 200**，真正的成败在 base_resp.status_code（0=成功，非 0 才是鉴权/余额/参数错），不看它会把失败当成功。
_MINIMAX_RATIOS = [
    ("1:1", 1.0), ("16:9", 16 / 9), ("9:16", 9 / 16), ("4:3", 4 / 3),
    ("3:4", 3 / 4), ("3:2", 1.5), ("2:3", 2 / 3), ("21:9", 21 / 9),
]


def _is_minimax(base_url):
    host = (urllib.parse.urlsplit(base_url or "").hostname or "").lower()
    return any(host == root or host.endswith("." + root) for root in ("minimaxi.com", "minimax.io", "minimax.cn", "minimax.chat"))


# 这家收不收参考图 / 能不能按图改图——纯本地判断、零网络（2026-09-26·自检 F-24）：真调与试运行同一把尺，
#   真调当场抛这句，试运行照写成「真调会被拒」，绝不出现「试运行说能做、真调却被拒」。
def refs_refusal(base_url):
    """收不了参考图 → 拒绝原因与出路；收得了 → 空串。"""
    if _is_minimax(base_url):
        return ("MiniMax（海螺）生图暂不支持带参考图——要让产品照实拍的样子出图，请在『模型 → 生图』换一个支持参考图的"
                "生图模型（中转站的 tt-image / gpt-image / Nano Banana 系、火山方舟 seedream 都支持），或用改图按其中一张改。")
    return ""


def edit_refusal(base_url):
    """改不了图 → 拒绝原因与出路；能改 → 空串。"""
    if _is_minimax(_openai_images_base(base_url)):
        # MiniMax 改图属「图生图/主体参考」另一套协议（subject_reference），尚未接入。
        # 守铁律：改图失败如实报错，绝不退化成"凭空文生图"丢掉原图。
        return ("MiniMax（海螺）暂不支持按标注改这张图（图生图接入中）——"
                "请改用火山方舟或中转站的生图模型来改图。")
    return ""


def _minimax_image_url(base_url):
    """把用户填的接入地址（预设 .../v1、或手填到 .../v1/image_generation、或只到根域名）统一成正确的生图端点。"""
    b = (base_url or "").rstrip("/")
    for suf in ("/image_generation", "/images/generations"):
        if b.endswith(suf):
            b = b[: -len(suf)]
    b = b.rstrip("/")
    if b.endswith("/v1"):
        return b + "/image_generation"
    return b + "/v1/image_generation"


def _minimax_aspect(size):
    """把 OpenAI 风格的 '宽x高' 尺寸映射到 MiniMax 支持的画幅比例；解析不出就 1:1。"""
    try:
        w, h = (int(x) for x in str(size).lower().replace(" ", "").split("x"))
        ratio = w / h if h else 1.0
    except Exception:
        return "1:1"
    return min(_MINIMAX_RATIOS, key=lambda c: abs(c[1] - ratio))[0]


def _minimax_model(model):
    m = (model or "").strip()
    if not m or m.lower().startswith(("gpt-", "dall-e", "speech-", "music-")):
        raise RuntimeError("当前型号不能通过 MiniMax 生图，请在模型配置中重新选择生图模型。")
    return m


def _extract_minimax(obj):
    """解析 MiniMax 生图返回：先看 base_resp 判真成败（HTTP 200 也可能是失败），再取 image_base64 / image_urls。"""
    o = obj or {}
    br = o.get("base_resp") or {}
    code = br.get("status_code")
    if code not in (0, None):
        raise RuntimeError(f"MiniMax 图像接口错误 {code}：{(br.get('status_msg') or '未知错误')[:200]}")
    data = o.get("data") or {}
    images = []
    for b64 in data.get("image_base64") or []:
        if b64:
            images.append({"b64": b64, "mime": _sniff_mime(b64)})
    for u in data.get("image_urls") or []:
        if u:
            images.append({"url": u})
    return images


_MINIMAX_PROMPT_MAX = 1400  # MiniMax image-01 硬性要求 prompt < 1500 字符；留 100 字余量，防不同口径计数把边界卡死


def _minimax_clamp_prompt(prompt):
    """MiniMax（海螺）image-01 有个硬限制：prompt 必须 < 1500 字符，超了平台直接回 2013
    「invalid params, prompt length must be less than 1500」——根本不出图（用户真机踩坑：用它画品牌海报，
    海报提示词很长、一超 1500 就报错，换个短点的又能画，看着像"时好时坏地卡"，其实是长度命中了硬限制）。
    别家生图（gpt-image / gemini / 火山 seedream / 灵刻）都没有这条限制、给多长都行——所以**只在 MiniMax
    这条适配器里**收口：太长就在最近的自然断句处收进安全线内，让海报这类超长提示词也能出图，而不是随提示词
    长短忽好忽坏。常规短提示词一字不动（零回归）；MiniMax 本就开着 prompt_optimizer 会再润色扩写，收得
    精炼反而更稳。诚实边界：这是把超长提示词截短到 MiniMax 能收的长度，不是换成别的能力——极致细节的海报仍
    建议用没这条限制的 gpt-image-2 / gemini / 火山 seedream（能吃下完整提示词、细节更全）。"""
    p = (prompt or "").strip()
    if len(p) <= _MINIMAX_PROMPT_MAX:
        return p
    head = p[:_MINIMAX_PROMPT_MAX]
    cut = max((head.rfind(ch) for ch in "。！？!?.；;\n"), default=-1)
    if cut >= _MINIMAX_PROMPT_MAX - 200:  # 末段窗口内找得到断句就收在那，避免把句子劈一半
        head = head[: cut + 1]
    return head.rstrip()


def _minimax_generate_image(base_url, api_key, model, prompt, size="", timeout=180):
    """MiniMax（海螺）文生图：走 /v1/image_generation，请求/返回都按 MiniMax 自家协议。"""
    url = _minimax_image_url(base_url)
    body = {
        "model": _minimax_model(model),
        "prompt": _minimax_clamp_prompt(prompt),
        "response_format": "base64",  # 直接拿字节落盘、不依赖 24 小时过期的临时 url
        "n": 1,
        "prompt_optimizer": True,
        "aspect_ratio": _minimax_aspect(size),
    }
    payload = json.dumps(body).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
    obj = _open_images_request(req, body["model"], url, timeout)
    return _extract_minimax(obj)


def _openai_images_base(base_url):
    """把用户填的「接入地址」统一回 OpenAI 兼容基地址（如 .../v1），上层再安心拼 /images/generations 或 /images/edits。
    有人按预设只填基地址，也有人照服务商 API 文档把**完整端点**（如 .../v1/images/generations）整段贴进「接入地址」——
    两种都要能用；否则会拼成 .../v1/images/generations/images/generations 这种错地址，出图直接失败（用户真机踩坑）。
    这里把已带的生图端点后缀（含 /images/edits 改图端点）连同首尾空白削掉、回到基地址；没带后缀的原样返回。
    （火山方舟 /api/plan/v3、MiniMax /v1 等预设地址均不以这些后缀结尾，不受影响；MiniMax 另有自家归一，先它一步。）"""
    b = (base_url or "").strip().rstrip("/")
    for suf in ("/images/generations", "/images/edits"):
        if b.lower().endswith(suf):
            return b[: -len(suf)].rstrip("/")
    return b


def _resolve_size_hint(size):
    """★比例提示 → 通用像素尺寸（用户 2026-08-29：用户不指定尺寸时横版默认 16:9、竖版默认 9:16）。
    "16:9"/"9:16"/"1:1" 这类比例串各家 API 不直接认——统一换算成通用 WxH，下游各家的
    _volces_image_size/_minimax_aspect/_size_to_ratio 映射器自会就近换到自家支持的档位（绝不硬塞被拒）。
    普通 WxH 串原样返回（零回归）。"""
    s = (size or "").strip().lower().replace(" ", "")
    return {"16:9": "1792x1024", "9:16": "1024x1792", "1:1": "1024x1024"}.get(s, s)


def generate_image(base_url, api_key, model, prompt, size="", timeout=180, user_params=None, on_progress=None, background=None,
                   reference_images=None):
    """生成图片，返回 [{b64, mime} | {url}] 列表。size 留空＝让模型用原生默认尺寸（不限制、不降质）；
    也可传 "16:9"/"9:16"/"1:1" 比例提示（自动换算到各家支持的档位）。
    user_params＝用户在「参数配置」里为该灵刻模型选的参数（仅灵刻走统一媒体端点时用；其它家路径忽略）。
    on_progress(pct:int)＝灵刻异步生图的进度回调（其它家为一次性同步请求、无增量进度，忽略无妨——与视频/音乐同规矩）。
    background="transparent"＝要透明底（2026-09-19）：gpt-image 系列按官方参数直接出透明 PNG；灵刻照带、被拒就去掉重来；
    其余家没有这个参数、照常出图（调用方出图后核对真透明，没有再兜底）。
    reference_images＝参考图 data URL 列表（2026-09-23）：生图模型照着这几张画（产品实拍 / 风格参考）；没给＝请求一个字不变。
    哪家收不了参考图就如实报错，**绝不悄悄只按文字出图**（那样产品就是凭空想象的）。"""
    size = _resolve_size_hint(size)  # ★比例提示 → WxH（普通尺寸原样·零回归）
    refs = [r for r in (reference_images or []) if isinstance(r, str) and r.startswith("data:")]
    if refs and refs_refusal(base_url):
        raise RuntimeError(refs_refusal(base_url))
    if _is_minimax(base_url):
        return _minimax_generate_image(base_url, api_key, model, prompt, size, timeout)
    if _lingke.is_lingke(base_url):
        # 灵刻平台：生图统一走异步媒体端点（/media/generate）。它家新生图模型（Nano Banana 2 /
        # gemini-3.1-flash-image-preview 等）不在 OpenAI 兼容的 /images/generations 上——平台会直接 400
        # 让改用 /media/generate；老 gpt-image-2 也能从这里出（已真机实测）。故本平台生图一把走这里、零回归其它家。
        return _lingke.generate_image(base_url, api_key, model, prompt, size=size,
                                      poll_timeout=max(int(timeout or 0), 300),
                                      user_params=user_params, on_progress=on_progress, background=background,
                                      **({"reference_images": refs} if refs else {}))
    if refs and "volces.com" not in _openai_images_base(base_url):
        return _generate_with_refs(base_url, api_key, model, prompt, size, refs, timeout, background)
    url = _openai_images_base(base_url) + "/images/generations"
    is_volces = "volces.com" in url
    if is_volces:
        # 火山方舟 seedream（均经真机实测）：
        #  ① **不加水印**（用户：所有产出都不要水印）；② 用 b64_json 直接拿字节落盘、不怕 TOS 临时 url 过期；
        #  ③ 不接受 OpenAI 的 n；④ 用户的 agent plan key 只在 /api/plan/v3 有效（标准 /api/v3 会 401），故不改写地址；
        #  ⑤ **不限制大小/不降质**：指定了尺寸就用（太小才放大到合规、绝不缩小），没指定就**省略**让模型用原生高清默认(实测 2048²)。
        body = {"model": model, "prompt": prompt, "watermark": False, "response_format": "b64_json"}
        if size:
            body["size"] = _volces_image_size(size)
        if refs:
            body["image"] = refs if len(refs) > 1 else refs[0]  # seedream 图生图：参考图作 data URL（多张给数组）
    else:
        # ★gpt-image 系列只认 1536x1024/1024x1536/1024x1024（1792 系会被拒）——按模型就近换档；
        #   dall-e 及其它 OpenAI 兼容家用通用 1792 系（用户 2026-08-29：默认横 16:9 / 竖 9:16）。
        _sz = size or "1024x1024"
        if isinstance(model, str) and model.startswith("gpt-image"):
            _sz = {"1792x1024": "1536x1024", "1024x1792": "1024x1536"}.get(_sz, _sz)
        body = {"model": model, "prompt": prompt, "n": 1, "size": _sz}
        if background == "transparent" and isinstance(model, str) and model.startswith("gpt-image"):
            body["background"] = "transparent"  # 官方参数：直接出透明底（dall-e 没有这个参数，绝不带）
            body["output_format"] = "png"
        # dall-e 系列支持 response_format；gpt-image-1 默认即 b64，且不接受该参数。
        if model.startswith("dall-e"):
            body["response_format"] = "b64_json"
    payload = json.dumps(body).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
    obj = _open_images_request(req, model, url, timeout)
    return _extract_images(obj)


def _generate_with_refs(base_url, api_key, model, prompt, size, refs, timeout, background=None):
    """带参考图出图·OpenAI 兼容（2026-09-23）：走 `/images/edits` 多部件，参考图作 image[] 逐张上传（gpt-image 系一次最多 16 张）。
    这家接口收不了（400/404）→ 照原样抛错、由上层如实转述，绝不退回只按文字出图。"""
    url = _openai_images_base(base_url) + "/images/edits"
    sz = size or ""
    if isinstance(model, str) and model.startswith("gpt-image"):
        sz = {"1792x1024": "1536x1024", "1024x1792": "1024x1536"}.get(sz, sz)
    imgs = []
    for r in refs[:16]:
        head, _, b64 = r.partition(",")
        if b64:
            imgs.append((b64, head[5:].split(";", 1)[0] or "image/png"))
    boundary, payload = _multipart_image_edit(model, prompt, imgs[0][0], imgs[0][1], sz, background, extra_images=imgs[1:])
    headers = {"Content-Type": "multipart/form-data; boundary=" + boundary}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
    obj = _open_images_request(req, model, url, timeout)
    return _extract_images(obj)


def _multipart_image_edit(model, prompt, image_b64, image_mime, size="", background=None, extra_images=None):
    """构造 OpenAI `/images/edits` 的 multipart/form-data 请求体（纯标准库手写、不引依赖）。
    字段：model + prompt + image(二进制原图文件)；显式给了尺寸才带 size。gpt-image-1 默认即回 b64_json。
    要透明底（2026-09-20）：gpt-image 系列按官方参数带 background=transparent + output_format=png
    （dall-e 那代没有这两个参数，绝不带）；不要透明时请求一个字不变。
    extra_images＝更多参考图 [(b64, mime)]（出图带多张参考图用）：有它时每张都按 image[] 上传；没有＝与改动前逐字节一致。"""
    try:
        raw = base64.b64decode(image_b64)
    except Exception:
        raw = b""
    ext = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif"}.get(image_mime, "png")
    fname = "image[]" if extra_images else "image"
    boundary = "----owlagentedit" + uuid.uuid4().hex
    fields = [("model", model), ("prompt", prompt)]
    if size and size.lower() != "adaptive":
        fields.append(("size", size))
    if background == "transparent" and isinstance(model, str) and model.startswith("gpt-image"):
        fields.append(("background", "transparent"))
        fields.append(("output_format", "png"))
    parts = []
    for k, v in fields:
        parts.append("--" + boundary)
        parts.append('Content-Disposition: form-data; name="%s"' % k)
        parts.append("")
        parts.append(str(v))
    head = ("\r\n".join(parts) + "\r\n").encode("utf-8")
    file_head = (
        "--" + boundary + "\r\n"
        'Content-Disposition: form-data; name="' + fname + '"; filename="image.' + ext + '"\r\n'
        "Content-Type: " + image_mime + "\r\n\r\n"
    ).encode("utf-8")
    more = b""
    for k, (b64_k, mime_k) in enumerate(extra_images or [], start=2):
        try:
            raw_k = base64.b64decode(b64_k)
        except Exception:
            continue
        ext_k = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif"}.get(mime_k, "png")
        more += ("\r\n--" + boundary + "\r\n"
                 'Content-Disposition: form-data; name="image[]"; filename="image%d.' % k + ext_k + '"\r\n'
                 "Content-Type: " + mime_k + "\r\n\r\n").encode("utf-8") + raw_k
    tail = ("\r\n--" + boundary + "--\r\n").encode("utf-8")
    return boundary, head + file_head + raw + more + tail


def edit_image(base_url, api_key, model, prompt, image_b64, image_mime="image/png", size="", timeout=180, background=None, user_params=None):
    """按一张参考/标注图 + 文字指令**改图**，返回 [{b64,mime} | {url}] 列表。
    · 火山方舟（seededit / seedream 图生图）：走 `/images/generations` 带 `image` 字段（data URL）；
      改图默认让模型按原图尺寸自适应输出（不带 size），保持原始尺寸/比例，显式给了 size 才设。
    · 其余 OpenAI 兼容（gpt-image-1）：走 `/images/edits` 多部件，image 作二进制原图上传。
    铁律：改图失败一律抛错（上层如实转述），**绝不退化成"凭空文生图"**——那会丢掉原图、违背"按标注改这张图"的本意。"""
    base = _openai_images_base(base_url)
    if edit_refusal(base_url):
        raise RuntimeError(edit_refusal(base_url))
    if _lingke.is_lingke(base_url):
        return _lingke.generate_image(
            base_url, api_key, model, prompt, size=size, poll_timeout=timeout, background=background,
            user_params=user_params, reference_images=[f"data:{image_mime};base64,{image_b64}"])
    is_volces = "volces.com" in base
    if is_volces:
        url = base + "/images/generations"
        body = {
            "model": model,
            "prompt": prompt,
            "image": f"data:{image_mime};base64,{image_b64}",  # 火山方舟图生图/改图：原图作 data URL 传入
            "watermark": False,                                  # 所有产出都不要水印
            "response_format": "b64_json",                       # 直接拿字节落盘、不怕临时 url 过期
        }
        if size and size.lower() != "adaptive":
            body["size"] = _volces_image_size(size)              # 默认不带 size → seededit 自适应保持原图尺寸
        payload = json.dumps(body).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = "Bearer " + api_key
        req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
    else:
        url = base + "/images/edits"
        boundary, payload = _multipart_image_edit(model, prompt, image_b64, image_mime, size, background)
        headers = {"Content-Type": "multipart/form-data; boundary=" + boundary}
        if api_key:
            headers["Authorization"] = "Bearer " + api_key
        req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
    obj = _open_images_request(req, model, url, timeout)
    return _extract_images(obj)
