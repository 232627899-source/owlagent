"""灵刻 / lingke 聚合平台（api.lk888.ai 主域名 / api.lk666.ai 备用域名，同一平台）统一媒体协议。

净室原创实现：标准库 urllib，零外部依赖。

这家把「生图 / 视频 / 语音(TTS) / 音乐」**统一到一个异步端点**，跟 OpenAI / 火山方舟 / MiniMax 都不是一套：
  建任务  POST /v1/media/generate   {model, prompt, params:{...模型专属参数...}}
          → {code:200, data:{task_id, ...}, msg}   （HTTP 恒 200，真正成败看 code；code!=200 时 data.详情/msg 是原因）
  查结果  GET  /v1/media/status?task_id=<id>
          → {state, is_final, progress, result_type, result_url, error, ...}
          state=success / is_final=true 时 result_url 给出成品(png/mp4/mp3)的公网地址 → 下载字节回传。
  参数    每个模型的 params 改由**静态目录 lingke_catalog（照《大模型调用平台开放API文档整理》离线填死）**给出、
          不再实时向平台取（用户 2026-07-04：平台 /v1/skills/models/{name} 要登录后台才看得到参数，导致「全部功能
          与参数配置」面板一直填不上；改为照他给的 API 文档离线填死、后续新文档手动发来更新）。文档原词
          enum/bool/string/number/textarea/upload 由 _norm_type 归到引擎内部词（enum→select、bool→switch、string→textarea…）。
          新版图片和音频支持内联 data URL，参考视频使用公网 URL。

生图 / 视频 / 语音 / 音乐四路都接它：
  · 生图统一走 /media/generate——它家新生图模型（如 Nano Banana 2 / gemini-3.1-flash-image-preview）**不在**
    OpenAI 兼容的 /v1/images/generations 上（平台会直接 400「请改用 POST /v1/media/generate」）；老的 gpt-image-2
    也能从这个统一端点出图（已真机实测）。故本平台生图一把走这里、覆盖所有灵刻生图模型；
  · 视频 / 语音 / 音乐同理。
非灵刻地址分毫不进这里（火山方舟 / MiniMax / 真 OpenAI 各走各的老路，守零回归）。
生图由 image.generate_image 按接入地址分流进来；视频/语音/音乐的通道与凭据由后端在 payload.videoGen / speechGen /
musicGen 下发、cli 注入 set_video_gen / set_speech_gen / set_music_gen。
"""

import base64
import copy
import json
import os
import random
import re
import time
import urllib.parse
import urllib.request
import urllib.error

from .net import build_opener, close_http_error, consuming_http_error, is_direct, is_safe_url, safe_web_opener

# 成品整段读进内存再 base64 回传——给"读多少字节"封顶，防超大/异常响应把内存撑爆（同 video.py / music.py 那条规矩）。
_VIDEO_MAX = 500 * (1 << 20)   # 视频 500MB：5~15 秒短片远远够用
_AUDIO_MAX = 100 * (1 << 20)   # 音频 100MB：几分钟歌 / 长语音都够
_IMAGE_MAX = 64 * (1 << 20)    # 单张图 64MB：4K / 超清 PNG 都够

# 轮询连续失败持续多久算「不是瞬时抖动了」——与 video.py 的 _VIDEO_POLL_MAX_ERRS 同族口径（那边数次数、这边看时长）。
# 只在「连续失败 ≥ 这个时长」**且**「已用掉 ≥60% 的 poll_timeout」时才放弃网络类失败：
# 断网五分半后恢复的任务照旧能出片（放弃早了＝把本来能等到的成品丢掉）。
_POLL_FAIL_SECONDS = float(os.environ.get("OWLAGENT_LINGKE_POLL_FAIL_MIN") or 5) * 60.0
_POLL_FAIL_ELAPSED_RATIO = 0.6   # 网络类失败最早也要等到超时预算的六成才允许放弃
_POLL_TERMINAL_CODES = (400, 401, 403)  # 参数错/鉴权错：永远不会自愈，连着两次就早说早好
_POLL_TERMINAL_MAX = 2
# 404「查不到这个任务号」单独一档：**它是能自愈的**——刚建完任务、平台那边还没把号登记进查询库的头几秒
# 就会回 404。跟鉴权错一样两次就放弃，等于把一个本来能出片的任务白丢掉（铁律 0）。
# 所以要「连着三次」**且**「开跑满 30 秒」才认账：真不存在的号最多白等半分钟（相对 600 秒预算可忽略），
# 而慢半拍才登记的任务照旧能等到成品。
_POLL_NOTFOUND_CODE = 404
_POLL_NOTFOUND_MAX = 3
_POLL_NOTFOUND_GRACE = 30.0

_MIME = {
    "mp4": "video/mp4", "mov": "video/quicktime", "webm": "video/webm",
    "mp3": "audio/mpeg", "wav": "audio/wav", "ogg": "audio/ogg", "m4a": "audio/mp4",
    "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "webp": "image/webp", "gif": "image/gif",
}


def is_lingke(base_url):
    """是否灵刻平台（主/备两域名同一家；顺带认 lingkeai 以防日后 API 迁到品牌域名）。"""
    b = (base_url or "").lower()
    return ("lk888.ai" in b) or ("lk666.ai" in b) or ("lingkeai" in b)


def _media_root(base_url):
    """把用户填的接入地址统一回 `.../v1` 根：完整端点削回、只到域名则补 /v1、末尾 /api 去掉。"""
    b = (base_url or "").strip().rstrip("/")
    for suf in ("/media/generate", "/media/status", "/images/generations", "/images/edits", "/chat/completions"):
        if b.lower().endswith(suf):
            b = b[: -len(suf)].rstrip("/")
    low = b.lower()
    if low.endswith("/v1"):
        return b
    if low.endswith("/api"):
        b = b[: -len("/api")].rstrip("/")
    return b + "/v1"


def _err_msg(e):
    """提炼 HTTPError 正文里的 message。"""
    try:
        detail = e.read().decode("utf-8", "replace")
    except Exception:
        detail = ""
    try:
        j = json.loads(detail)
        return (j.get("error") or {}).get("message") or j.get("message") or detail
    except Exception:
        return detail


def _post(url, api_key, body, timeout):
    """发 POST 取 JSON：429/5xx/网络抖动退避重试，接口错误正文提炼成中文 RuntimeError。"""
    payload = json.dumps(body).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    opener = build_opener(url)
    for attempt in range(5):
        last = attempt == 4
        req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
        try:
            with opener.open(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            if (e.code == 429 or 500 <= e.code < 600) and not last:
                close_http_error(e)
                time.sleep(min((2 ** attempt) + random.uniform(0, 1.5), 20))
                continue
            with consuming_http_error(e):
                raise RuntimeError(f"媒体接口 {e.code}：{(_err_msg(e) or e.reason)[:300]}") from e
        except (urllib.error.URLError, OSError) as e:
            if not last:
                time.sleep(min((2 ** attempt) + random.uniform(0, 1.5), 20))
                continue
            reason = getattr(e, "reason", None)
            raise RuntimeError(
                f"媒体接口连接失败：{str(reason if reason is not None else e)[:200]}——已自动重试多次仍未连通，请稍后再试。"
            ) from e
    return None


def _get(url, api_key, timeout):
    headers = {}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    opener = build_opener(url)
    req = urllib.request.Request(url, headers=headers, method="GET")
    with opener.open(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", "replace"))


def _catalog_entry(model):
    """新文档优先，已下架或改名的历史型号继续读旧目录。"""
    from . import lingke_catalog, lingke_catalog_extra
    from .lingke_current import CURRENT_CATALOG
    return CURRENT_CATALOG.get(model) or lingke_catalog.schema_for(model) or lingke_catalog_extra.schema_for(model)


def _fetch_schema(root, api_key, model):
    """面板与生成请求共用离线参数，不访问需要站点登录的模型详情接口。"""
    return copy.deepcopy((_catalog_entry(model) or {}).get("params"))


def fetch_media_schema(base_url, api_key, model):
    return copy.deepcopy(_catalog_entry(model)) if is_lingke(base_url) else None


def _fetch_voices(root, api_key, model):
    """取该 TTS 模型的音色清单（/v1/skills/voices?model=）。doubao-tts-2.0 等的音色只在这里、
    不在参数 schema 里。返回原始 voice 列表（每条含 voice_id / name / gender / description ...）；取不到 → []。"""
    try:
        url = root + "/skills/voices?model=" + urllib.parse.quote(model or "", safe="")
        obj = _get(url, api_key, 20) or {}
        if isinstance(obj.get("data"), dict):
            obj = obj["data"]
        vs = obj.get("voices")
        return vs if isinstance(vs, list) else []
    except Exception as e:
        close_http_error(e)
        return []


def _voice_label(v):
    """把一条音色拼成人话展示名：名字 · 性别 · 描述（缺哪段跳过哪段），全空则退回 voice_id。"""
    name = str(v.get("name") or v.get("voice_id") or "").strip()
    parts = [name] if name else []
    g = str(v.get("gender") or "").strip()
    vid = str(v.get("voice_id") or v.get("id") or "").lower()
    by_id = "女" if "female" in vid else ("男" if re.search(r"(?:^|_)male(?:_|$)", vid) else "")
    if by_id and (not g or (g[:1] in ("男", "女") and g[:1] != by_id)):
        g = by_id  # 服务商目录偶有男女标反（zh_male_… 标成「女」·2026-09-26 自检 F-21）：以音色编号自带的男女为准
    if g and g not in parts:
        parts.append(g)
    d = str(v.get("description") or "").strip()
    if d and d not in parts:
        parts.append(d)
    return " · ".join(parts) if parts else str(v.get("voice_id") or "")


def _opt_values(param):
    """取一个 select/radio 参数的候选值列表与默认值。"""
    out, default = [], None
    for o in (param.get("options") or []):
        v = o.get("value")
        if v is None:
            continue
        out.append(str(v))
        if o.get("is_default"):
            default = str(v)
    return out, default


def _match_ci(options, wanted):
    w = str(wanted).strip().lower()
    for v in options:
        if str(v).strip().lower() == w:
            return v
    return None


def _closest_duration(options, seconds):
    """时长选项里挑数值上最接近 seconds 的（选项可能含 auto/字符串）。"""
    if str(seconds) == "-1" and "auto" in options:
        return "auto"
    nums = []
    for v in options:
        try:
            nums.append((abs(int(float(v)) - int(seconds)), v))
        except Exception:
            pass
    if nums:
        nums.sort()
        return nums[0][1]
    return None


def _video_secs(seconds):
    """历史型号没有时长选项时，以 1 到 15 秒兜底。"""
    try:
        return max(1, min(int(seconds or 5), 15))
    except Exception:  # noqa: BLE001
        return 5


def video_duration_note(model, seconds):
    """要的秒数这款模型做不了 → 真调会按哪一档做的一句实话（试运行与真调回执共用·2026-09-26 自检 F-09：试运行说 30 秒、真做静默变 12 秒）；
    做得了 → ""。"""
    try:
        want = int(float(seconds))
    except (TypeError, ValueError):
        return ""
    if model == "vidu-jieshuoman":
        return ""  # 预估成片时长按本次设置传递，无固定时长档位。
    got, opts = _video_secs(want), []
    for param in _fetch_schema("", "", model) or []:
        if str(param.get("name") or "").lower() in ("duration", "seconds") and param.get("options"):
            opts, _ = _opt_values(param)
            got = _closest_duration(opts, want)
            break
    try:
        got = int(float(got))
    except (TypeError, ValueError):
        return ""
    if got == want:
        return ""
    have = ("只支持 %s 秒" % "/".join(str(o) for o in opts)) if opts else "最长 15 秒"
    return "这款视频模型%s，会按 %d 秒做（你要的是%s）" % (have, got, "智能时长" if want == -1 else " %d 秒" % want)


def _speed_select_value(param, mult):
    """select 型语速档位：把倍率 mult（如 1.5）映射到 options 里 label 形如 'Nx'（0.5x/1.0x/2.0x）
    最接近的一档，返回该档 value（如 doubao-tts-2.0 的 speech_rate：0.5x→-50 … 2.0x→100）。
    label 不是 'Nx' 形式（语义不明）→ None，绝不瞎猜。"""
    try:
        target = float(mult)
    except (TypeError, ValueError):
        return None
    best = None
    for o in (param.get("options") or []):
        v = o.get("value")
        if v is None:
            continue
        m = re.match(r"^\s*([0-9]*\.?[0-9]+)\s*x\s*$", str(o.get("label") or "").lower())
        if not m:
            continue
        try:
            spd = float(m.group(1))
        except ValueError:
            continue
        d = abs(spd - target)
        if best is None or d < best[0]:
            best = (d, str(v))
    return best[1] if best else None


def _has_required_upload(schema):
    if not schema:
        return False
    for p in schema:
        if (p.get("type") or "").lower() == "upload" and p.get("required"):
            return True
    return False


#: 各家 schema 里「音色」参数的常见命名（小写比对）。TTS 的音色选择靠它认出来（选不中/没有就用平台默认）。
_VOICE_PARAM_NAMES = ("voice", "voice_id", "voice_type", "timbre", "speaker", "vocal", "tone")

#: 文档原词 → 引擎内部词。静态目录 lingke_catalog 沿用《API 文档》原词（enum/bool/string/number/textarea/upload），
#: 而生成侧一直按内部词（select/radio/number/switch/textarea/upload）分支——用本表在引擎边界统一归一（同一逻辑只留一处）。
#: 与前端 ModelManager 保持一致：enum→当下拉、bool→开关、string→文本域、integer/float→数字。历史内部词原样透传（守零回归）。
_TYPE_ALIASES = {
    "enum": "select", "select": "select", "radio": "radio",
    "bool": "switch", "boolean": "switch", "switch": "switch",
    "string": "textarea", "text": "textarea", "textarea": "textarea",
    "integer": "number", "int": "number", "float": "number", "number": "number",
    "upload": "upload", "file": "upload", "image": "upload",
}


def _norm_type(param_or_type):
    """把一个参数（或类型字符串）的类型归一到引擎内部词。未知类型原样小写透传。"""
    t = param_or_type if isinstance(param_or_type, str) else (param_or_type.get("type") if isinstance(param_or_type, dict) else "")
    t = (t or "").strip().lower()
    return _TYPE_ALIASES.get(t, t)


def _coerce_user_value(param, raw):
    """把用户在「参数配置」里填的一个值，按该参数类型规整成可安全下发的值；
    不合法（select 选项外 / 非数字 / 空 …）→ None（丢弃，绝不硬塞让平台 400）。
    ★「有 options 即当下拉」优先（与前端 isSelectParam 同一规则）：bool 型也常带 false/true 两个 options，
    此时按选项精确匹配、回传选项原值；只有**没有 options** 的 bool 才走真开关（→ Python True/False）。"""
    if param.get("allow_custom") and isinstance(raw, str):
        return raw.strip() or None
    if param.get("options"):
        opts, _ = _opt_values(param)
        return _match_ci(opts, raw) if opts else None
    ptype = _norm_type(param)
    if ptype == "number":
        try:
            v = float(raw)
        except (TypeError, ValueError):
            return None
        mn, mx = param.get("min"), param.get("max")
        try:
            if mn is not None:
                v = max(float(mn), v)
            if mx is not None:
                v = min(float(mx), v)
        except (TypeError, ValueError):
            pass
        return int(v) if float(v).is_integer() else v
    if ptype == "switch":
        if isinstance(raw, bool):
            return raw
        s = str(raw).strip().lower()
        if s in ("1", "true", "yes", "on"):
            return True
        if s in ("0", "false", "no", "off", ""):
            return False
        return None
    if ptype == "textarea":
        s = str(raw)
        return s if s.strip() != "" else None
    # upload 等类型不在参数配置表单里设（本地素材传不过去），交由上层场景处理
    return None


def _apply_user_params(out, schema, user_params):
    """把用户在「参数配置」里选的值覆盖进 out（用户 2026-07-03「把多模态大模型的所有功能都配置进去」）。
    只认 schema 里**真有**的参数名、且值经 _coerce_user_value 规整**合法**者（select 必须是选项之一、
    number 夹进 min/max）；off-schema 的键、非法的值一律丢弃——绝不硬塞让平台 400
    （守「宁可退平台默认，绝不发一个会被拒的参数」）。用户显式配了的参数覆盖自动推断，其余仍走自动推断/默认。"""
    if not isinstance(user_params, dict) or not schema:
        return
    by_name = {str(p.get("name")): p for p in schema if isinstance(p, dict) and p.get("name")}
    for k, raw in user_params.items():
        param = by_name.get(str(k))
        if not param:
            continue
        name = param.get("name")
        # prompt 单独走正文；upload 素材由本次任务提供；下划线开头＝内部/不可配项（与前端 isConfigurableParam 同口径）。
        if not name or name == "prompt" or str(name).startswith("_") or _norm_type(param) == "upload":
            continue
        val = _coerce_user_value(param, raw)
        if val is not None:
            out[str(name)] = val


def _build_params(schema, *, kind, seconds=5, resolution="720p", ratio="adaptive",
                  instrumental=False, lyrics="", fmt="mp3", voice="", speed=None, user_params=None):
    """按模型 schema 把「必填 + 已知意图」参数填进 params（有 options 的只能从 options 里选，不自拟）。
    schema 来自静态目录 lingke_catalog（照《API 文档》离线填死）；取不到时退到最小集、靠平台默认。
    ★「有 options 即当下拉」优先（与前端 isSelectParam / _coerce_user_value 同一规则）：enum 与「带 false/true
    选项的 bool」都走这条选项匹配分支。没有 options 的布尔值使用平台默认值，无默认值的必填开关
    以关闭为起点，可选开关留空，用户显式设置优先。
    voice＝用户选的音色（用户 2026-07-03「使用体验里可选大模型朗读音色」）：只在真有音色类选项参数且能对上
    选项时才填（选项外的值绝不硬塞——平台会 400）；speed＝语速倍率，只填给 number 型 speed/speech_rate 参数并夹进
    其 min/max（select 型语速档位各家取值含义不一，猜映射容易适得其反，不猜）。"""
    if not schema:
        p = {}
        if kind == "video":
            p["duration"] = str(int(seconds))
        if kind == "music" and lyrics:
            p["lyrics"] = lyrics
        return p
    out = {}
    for param in schema:
        name = param.get("name")
        ptype = _norm_type(param)
        required = bool(param.get("required"))
        if not name or name == "prompt":
            continue
        if ptype == "upload":
            continue  # 素材由调用方逐次传入
        low = name.lower()
        val = None
        if param.get("options"):  # 有 options 即当下拉：enum + 带 false/true 的 bool
            opts, default = _opt_values(param)
            if not opts:
                continue
            if low in ("duration", "seconds"):
                val = _closest_duration(opts, seconds)
            elif low == "size" and any(":" in x for x in opts):
                val = _match_ci(opts, ratio) or default or (opts[0] if required else None)
            elif low in ("resolution", "size", "quality", "imagesize"):
                val = _match_ci(opts, resolution) or default or (opts[0] if required else None)
            elif low in ("aspect_ratio", "aspectratio", "ratio"):
                if ratio and ratio != "adaptive":
                    val = _match_ci(opts, ratio)
                if val is None:
                    val = (_match_ci(opts, "adaptive") or _match_ci(opts, "auto")
                           or _match_ci(opts, "1:1" if kind == "image" else "16:9") or default or (opts[0] if required else None))
            elif low == "orientation":
                want = "portrait" if str(ratio).startswith("9:") else "landscape"
                val = _match_ci(opts, want) or default or (opts[0] if required else None)
            elif low in ("is_instrumental", "make_instrumental"):
                want = "instrumental" if instrumental else "song"
                val = _match_ci(opts, want) or default or (opts[0] if required else None)
            elif low == "format" or (kind == "tts" and low == "output_format"):
                val = _match_ci(opts, fmt) or default or (opts[0] if required else None)
            elif low in ("speech_rate", "speed"):
                # 语速档位是 select（如 doubao：0.5x~2.0x）：按倍率就近映射；没给/映射不出就退平台默认，
                # 绝不硬塞（speech_rate 非必填，用户没调语速时不发＝用默认 1.0x）。
                val = _speed_select_value(param, speed) if speed is not None else None
                if val is None:
                    val = default
            elif low in _VOICE_PARAM_NAMES:
                # 用户选了音色→只认选项里真有的（大小写不敏感）；没选/对不上→平台默认，绝不硬塞选项外的值
                val = (_match_ci(opts, voice) if voice else None) or default or (opts[0] if required else None)
            else:
                val = default or (opts[0] if required else None)
        elif ptype == "number":
            if low == "duration" and required:
                val = seconds
            elif low in ("speed", "speech_rate") and speed is not None:
                # 语速只填 number 型参数，并夹进 schema 的 min/max（越界值平台会拒）
                try:
                    v = float(speed)
                    mn, mx = param.get("min"), param.get("max")
                    if mn is not None:
                        v = max(float(mn), v)
                    if mx is not None:
                        v = min(float(mx), v)
                    val = v
                except (TypeError, ValueError):
                    val = param.get("default")
            elif param.get("default") is not None:
                val = param.get("default")
        elif ptype == "switch":
            val = param.get("default")
            if val is None and required:
                val = False
        elif ptype == "textarea":
            if low == "lyrics" and lyrics:
                val = lyrics
        if val is not None:
            out[name] = val
    # 用户在「参数配置」里显式选的值覆盖自动推断（只认 schema 真有的参数与合法值，见 _apply_user_params）。
    _apply_user_params(out, schema, user_params)
    if kind == "music" and lyrics and "lyrics" not in out:
        out["lyrics"] = lyrics
    return out


def _create_task(root, api_key, model, prompt, params, timeout=90):
    """建媒体任务，返回 task_id；code!=200/0 时把 data.详情/msg 提炼成中文 RuntimeError。"""
    body = {"model": model, "prompt": prompt}
    if params:
        body["params"] = params
    obj = _post(root + "/media/generate", api_key, body, timeout) or {}
    code = obj.get("code")
    if code not in (0, 200, None):
        data = obj.get("data")
        detail = ""
        if isinstance(data, dict):
            # 不同错误把原因放在不同键：详情/detail/错误（如「本地图片传不过去、只收公网 URL」就落在 data.错误）——都捞出来如实转述。
            detail = data.get("详情") or data.get("detail") or data.get("错误") or data.get("error") or ""
            if isinstance(detail, (list, dict)):
                detail = json.dumps(detail, ensure_ascii=False)[:200]
        msg = obj.get("msg") or "请求被拒绝"
        raise RuntimeError((f"{msg}：{detail}" if detail else str(msg))[:300])
    data = obj.get("data") or {}
    tid = data.get("task_id")
    if not tid:
        ids = data.get("task_ids") or data.get("任务ids") or []
        tid = ids[0] if ids else None
    if not tid:
        raise RuntimeError("媒体任务创建失败：接口没有返回 task_id。" + (f"（{str(obj.get('msg'))[:120]}）" if obj.get("msg") else ""))
    return tid


def _retake_hint(task_id):
    """任务号还在手上时的续取话术——放弃轮询 ≠ 丢成品，凭任务号还能把已生成的成品取回来。"""
    tid = str(task_id or "").strip()
    return ("（任务号 %s）稍后说「取回 %s」，我可以直接把成品取回来，不必重做。" % (tid, tid)) if tid else ""


def _poll_give_up_if_stuck(fail_since, t0, poll_timeout, last_err, task_id, cause=None):
    """网络类取状态失败的放弃判定：连续失败满 _POLL_FAIL_SECONDS **且** 已用掉六成超时预算才抛。
    两个条件缺一不可——只看时长会把「刚开始就抖 5 分钟、后面 10 分钟本来能成」的任务白丢掉。"""
    now = time.time()
    if not fail_since:
        return
    if (now - fail_since) < _POLL_FAIL_SECONDS:
        return
    if (now - t0) < (poll_timeout * _POLL_FAIL_ELAPSED_RATIO):
        return
    raise RuntimeError(
        "查询媒体任务状态连续失败超过 %d 分钟（%s），先不再空等。%s"
        % (int(_POLL_FAIL_SECONDS // 60) or 1, last_err or "网络不通",
           _retake_hint(task_id) or "任务可能仍在后台跑，请稍后再试一次。")
    ) from cause


def _poll(root, api_key, task_id, poll_timeout=600, interval=4, on_progress=None, require_final=False):
    """轮询任务状态直到完成，返回最终状态对象（含 result_url）；失败/超时抛中文 RuntimeError。

    轮询期的取状态失败分两档记账（用户 2026-09-05）：
    - **终态类**（HTTP 400/401/403）：参数错/鉴权错，等一万年也不会好，连着两次就抛；
    - **404 查不到号**：这一档**能自愈**（刚建完任务、平台还没登记进查询库），连着三次且开跑满 30 秒才抛；
    - **网络类**（连不上/超时/5xx）：只有「连续失败满 _POLL_FAIL_SECONDS」**且**「已用掉六成超时预算」才放弃——
      断网几分钟后恢复的任务照旧能等到成品（早放弃＝把本来能拿到的片子丢掉）。
    读到一次状态即把失败记账清零。任何一档抛错都带任务号与续取话术，成品不会因为不再轮询就没了。"""
    url = root + "/media/status?task_id=" + urllib.parse.quote(str(task_id), safe="")
    t0 = time.time()
    last_pct = -1
    last_err = ""            # 最近一次取状态失败的人话原因（HTTP 码 / 连接原因）
    fail_since = 0.0         # 连续失败的起点时刻；读到一次就清零
    terminal_hits = 0        # 连续命中终态 HTTP 码的次数
    while time.time() - t0 < poll_timeout:
        time.sleep(interval)
        try:
            st = _get(url, api_key, 30)
        except urllib.error.HTTPError as e:
            now = time.time()
            code = getattr(e, "code", 0)
            close_http_error(e)
            last_err = "HTTP %s" % (code or "?")
            if not fail_since:
                fail_since = now
            if code == _POLL_NOTFOUND_CODE:
                # 404 单独一档：刚建完任务、平台还没把号登记进查询库时也会 404（这一档能自愈），
                # 所以连着三次**且**开跑满 30 秒才认账——绝不因为「头几秒还查不到」把本来能出片的任务白丢掉。
                terminal_hits += 1
                if terminal_hits >= _POLL_NOTFOUND_MAX and (now - t0) >= _POLL_NOTFOUND_GRACE:
                    raise RuntimeError(
                        "查询媒体任务状态一直说查不到这个任务号（%s）。%s"
                        % (last_err, _retake_hint(task_id) or "请确认任务号后重试。")) from e
                continue
            if code in _POLL_TERMINAL_CODES:
                terminal_hits += 1
                if terminal_hits >= _POLL_TERMINAL_MAX:
                    raise RuntimeError(
                        "查询媒体任务状态一直被拒（%s），这类错误不会自行恢复。%s"
                        % (last_err, _retake_hint(task_id) or "请检查接入地址与密钥后重试。")) from e
                continue
            terminal_hits = 0
            _poll_give_up_if_stuck(fail_since, t0, poll_timeout, last_err, task_id, e)
            continue  # 网络类瞬时错误照旧忽略，继续等
        except (urllib.error.URLError, OSError) as e:
            now = time.time()
            reason = getattr(e, "reason", None)
            last_err = str(reason if reason is not None else e)[:160] or e.__class__.__name__
            if not fail_since:
                fail_since = now
            terminal_hits = 0
            _poll_give_up_if_stuck(fail_since, t0, poll_timeout, last_err, task_id, e)
            continue  # 轮询的瞬时错误忽略，继续等
        last_err = ""
        fail_since = 0.0
        terminal_hits = 0
        if not isinstance(st, dict):
            continue
        if isinstance(st.get("data"), dict) and "state" not in st and "is_final" not in st:
            st = st["data"]  # 防某些版本把状态裹在 data 里
        if callable(on_progress):
            try:
                pct = int(str(st.get("progress") or "0").strip().rstrip("%") or "0")
            except Exception:
                pct = last_pct
            if pct != last_pct:
                last_pct = pct
                try:
                    on_progress(pct)
                except Exception:
                    pass
        state = st.get("state")
        # 明确的非终态优先于临时 URL 和 state，兼容旧接口省略 is_final 的响应。
        if (require_final or "is_final" in st) and st.get("is_final") is not True:
            continue
        if require_final and state not in ("success", "failed"):
            raise RuntimeError("灵刻返回了未知的任务终态。")
        if state in ("success", "succeeded") or (not state and st.get("is_final") and st.get("result_url")):
            if not st.get("result_url"):
                raise RuntimeError("任务已完成但接口未返回可下载地址。")
            return st
        if state in ("failed", "error", "cancelled") or st.get("is_final"):
            err = st.get("error") or st.get("status") or state or "未知错误"
            raise RuntimeError(f"媒体生成失败：{str(err)[:200]}")
    raise RuntimeError(
        "媒体生成超时（任务可能仍在后台跑）。%s"
        % (_retake_hint(task_id) or "请稍后再试一次。"))


def _download(url, cap):
    """SSRF 安全下载成品字节（只允许公网地址；有界读防超大）。"""
    if not is_safe_url(url):
        raise RuntimeError("出于安全拒绝下载非公网媒体地址（生成接口返回了内网/本机地址）。")
    opener = safe_web_opener(url)
    with opener.open(urllib.request.Request(url), timeout=300) as r:
        data = r.read(cap + 1)
    if len(data) > cap:
        raise RuntimeError("生成的媒体过大（超出 %d MB 下载上限），已停止下载。" % (cap >> 20))
    if not data:
        raise RuntimeError("媒体下载为空，请稍后重试。")
    return data


class MediaDownloadError(RuntimeError):
    """成品**已生成**、但下载回本地失败——与「生成失败」严格区分（用户 2026-08-31 云端真机：
    中转站那边图其实做好了好几张，但下载环节 SSL/网络失败被当成生成失败去重复生图，白花钱还报失败）。
    上层瞬时重试外壳认得这个类型：绝不因它重新发起生成，只如实告诉用户。"""


_DOWNLOAD_BACKOFF = (3.0, 8.0, 20.0)  # 首发失败后再试 3 次（等待秒数）——下载方网络/CDN 抖动多半能骑过去


def _download_with_retry(url, cap, kind="媒体", task_id="", retrievable=False):
    """成品下载（与「生成」解耦）：拿到结果地址后，下载失败**只重试下载、绝不重新生成**（生成方那边成品已经在了）。
    网络类错误（断连/超时/SSL/空响应/5xx）重试；安全拒绝/超大这类确定性错误一次即抛、不重试。
    重试用尽抛 MediaDownloadError（带成品地址，文件仍在生成方服务器上、可直接点开下载）。

    task_id：有任务号就带上，排障与后台自查都用得着（火山视频那路的号只能在它自己后台查）。
    retrievable：只有**本产品真能凭这个号把成品取回来**的路子（灵刻四路 + 灵刻改图）才置 True，
    才会输出「说『取回 xxx』」的话术——对没有取回通道的服务商说这句＝教用户去做一件必然失败的事（假承诺）。"""
    last = None
    for i in range(1 + len(_DOWNLOAD_BACKOFF)):
        try:
            return _download(url, cap)
        except Exception as e:  # noqa: BLE001
            s = str(e)
            if "出于安全拒绝" in s or ("超出" in s and "上限" in s):
                raise  # 确定性错误（SSRF 拒绝/超大）：重试无意义，原样抛（不包成下载错）
            close_http_error(e)
            last = e
            if i < len(_DOWNLOAD_BACKOFF):
                time.sleep(_DOWNLOAD_BACKOFF[i])
    _proxy = (os.environ.get("OWLAGENT_PROXY") or "").strip()
    _track = "直连" if (not _proxy or is_direct(url)) else ("经代理 " + _proxy)
    tid = str(task_id or "").strip()
    tail = ""
    if tid:
        tail = "（任务号 %s）" % tid
        if retrievable:
            tail += "稍后说「取回 %s」，我可以直接把成品取回来，不必重做。" % tid
    raise MediaDownloadError(
        "%s已生成，但下载回本地多次重试仍失败（%s）。文件仍在生成方服务器上，可先直接点开下载：%s（下载轨道：%s）%s"
        % (kind, last, url, _track, tail))


def _ext_from_url(url, default):
    try:
        path = urllib.parse.urlparse(url).path
        ext = os.path.splitext(path)[1].lstrip(".").lower()
        return ext if ext in _MIME else default
    except Exception:
        return default


# 生图画幅比候选（含 Nano Banana 2 的 1:4/4:1/1:8/8:1 超宽比）——把 "宽x高" 尺寸就近映射成
# aspect_ratio 选项能匹配上的字符串。
_IMG_RATIOS = [
    ("1:1", 1.0), ("16:9", 16 / 9), ("9:16", 9 / 16), ("4:3", 4 / 3), ("3:4", 3 / 4),
    ("3:2", 1.5), ("2:3", 2 / 3), ("21:9", 21 / 9), ("2:1", 2.0), ("1:2", 0.5),
    ("4:1", 4.0), ("1:4", 0.25), ("8:1", 8.0), ("1:8", 0.125),
]


def _size_to_ratio(size, schema=None):
    """把 '宽x高' 尺寸换成最接近的画幅比字符串（给 aspect_ratio 选项匹配用）；空 / 解析不出 → 'adaptive'。"""
    try:
        w, h = (int(x) for x in str(size).lower().replace(" ", "").replace(":", "x").split("x"))
        if w <= 0 or h <= 0:
            return "adaptive"
    except Exception:
        return "adaptive"
    for spec in schema or []:
        if spec.get("name") in ("aspectRatio", "aspect_ratio", "size", "ratio"):
            ratios = [v for v in _opt_values(spec)[0] if re.fullmatch(r"[1-9]\d*:[1-9]\d*", v)]
            if ratios:
                return min(ratios, key=lambda v: abs(int(v.split(":")[0]) / int(v.split(":")[1]) - w / h))
    return min(_IMG_RATIOS, key=lambda c: abs(c[1] - (w / h)))[0]


def _img_mime_from_bytes(data, url="", default="image/png"):
    """按图片字节头识别真实格式（各家可能返 png/jpeg/webp/gif）；认不出退到 URL 后缀、再退默认 png。"""
    head = data[:16] if data else b""
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if head[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if head[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    return _MIME.get(_ext_from_url(url, ""), default)


_VIDEO_FIELDS = {
    "参考图": ("images", "image_url", "image", "reference_urls", "img_url"),
    "参考视频": ("video_url", "video", "reference_video", "clips"),
    "参考音频": ("audio_url", "sound_file"),
}


def video_inputs(model, n_images, n_videos, n_audios, first_frame, generate_audio, mode=None):
    """试运行和真调共用的素材映射。保留未更新型号原先的提示行为。"""
    from .lingke_current import VIDEO_MODELS
    schema = (_catalog_entry(model) or {}).get("params", [])
    fields = {p["name"]: p for p in schema}
    uploads = {k: p for k, p in fields.items() if p["type"] == "upload"}
    # 旧目录里 Grok 1.5 必须带且只能带一张首帧。不要对其他旧接口擅自启用内联素材。
    grok_first_frame = model == "grok-imagine-video-1.5-preview"
    if grok_first_frame and "images" in uploads:
        uploads["images"] = {**uploads["images"], "max": 1}
    supported = model in VIDEO_MODELS or grok_first_frame
    slots, errors, notes, dropped = {}, [], [], []
    if not supported and first_frame:
        errors.append("该型号未声明支持内联首帧图，请改用支持参考图的模型或公网图片地址。")
    counts = (n_images + int(bool(first_frame)), n_videos, n_audios)
    for (kind, names), count in zip(_VIDEO_FIELDS.items(), counts):
        if not count:
            continue
        if kind == "参考图" and "image_url" in uploads and "images" in uploads:
            names = ("images",) if first_frame or mode == "shouweizhen" else ("image_url",)
        spec = next((uploads[k] for k in names if k in uploads), None)
        if not supported:
            dropped.append(kind)
        elif not spec:
            errors.append(f"{model} 不接受{kind}，请更换模型或移除此项。")
        elif spec.get("max") and count > spec["max"]:
            errors.append(f"{model} 最多接受 {spec['max']} 份{kind}，已收到 {count} 份。")
        else:
            slots[kind] = spec
    if model != "seedance-2.5-flash" and generate_audio is not None and not any(k in fields for k in ("generate_audio", "audio")):
        dropped.append("自动配音开关")
    if dropped:
        suffix = "将使用平台默认设置" if supported else "这次只按文字描述生成"
        notes.append("这家服务商（灵刻）的视频接口还没接%s——%s" % ("、".join(dropped), suffix))
    for spec in uploads.values():
        if spec.get("required") and spec not in slots.values():
            purpose = " 图生视频" if grok_first_frame else ""
            errors.append(f"{model}{purpose} 需要上传{spec['label']}。")
    return slots, errors, notes


def _media_ref(value, default_mime):
    if isinstance(value, dict):
        if value.get("url"):
            return value["url"]
        if value.get("b64"):
            return "data:%s;base64,%s" % (value.get("mime") or default_mime, value["b64"])
        raise RuntimeError("缺少参考素材内容。")
    return value


def generate_video(base_url, api_key, model, prompt, image_b64=None, image_mime="image/jpeg",
                   seconds=5, resolution="720p", ratio="adaptive", poll_timeout=600, on_progress=None,
                   user_params=None, reference_images=None, reference_video_urls=None, reference_audios=None,
                   generate_audio=None):
    root = _media_root(base_url)
    schema = _fetch_schema(root, api_key, model)
    slots, errors, _ = video_inputs(model, len(reference_images or []), len(reference_video_urls or []),
                                   len(reference_audios or []), bool(image_b64), generate_audio,
                                   (user_params or {}).get("mode"))
    if errors:
        raise RuntimeError(errors[0])
    if _has_required_upload(schema) and not slots:
        raise RuntimeError(f"你选的模型（{model}）用于图生视频，需要提供参考素材。")
    try:
        requested = int(seconds)
    except (ValueError, TypeError):
        requested = 5
    secs = requested if any(p.get("name") == "duration" and p.get("options") for p in schema or []) else _video_secs(seconds)
    params = _build_params(schema, kind="video", seconds=secs, resolution=resolution, ratio=ratio,
                           user_params=user_params)
    if model == "vidu-jieshuoman":
        script = (params.get("script_content") or prompt or "").strip()
        if not 50 <= len(script) <= 1000:
            raise RuntimeError("解说漫需要 50～1000 字剧本。请提供完整剧本或在参数中填写剧本内容。")
        title = (params.get("script_name") or script.splitlines()[0][:20]).strip()
        if not title or len(title) > 20:
            raise RuntimeError("解说漫的剧集名称需为 1～20 字。")
        estimate = params["duration"] if "duration" in (user_params or {}) else requested
        if not isinstance(estimate, int) or estimate <= 0:
            raise RuntimeError("请用正整数填写预估成片秒数。")
        params.update(script_name=title, script_content=script, duration=estimate)
    images = [_media_ref(v, "image/jpeg") for v in reference_images or []]
    if image_b64:
        images.insert(0, f"data:{image_mime};base64,{image_b64}")
    audio = [_media_ref(v, "audio/wav") for v in reference_audios or []]
    _checked_refs(images + audio, None)
    for label, values in (("参考图", images), ("参考视频", list(reference_video_urls or [])), ("参考音频", audio)):
        if label in slots:
            spec = slots[label]
            name = spec["name"]
            params[name] = values[0] if spec.get("max") == 1 and name != "images" else values
    for p in schema or []:
        if generate_audio is not None and p["name"] in ("audio", "generate_audio"):
            params[p["name"]] = bool(generate_audio)
        if p["name"] == "mode" and "mode" not in params and slots:
            options, _ = _opt_values(p)
            preferred = "shouweizhen" if image_b64 or "images" in params and "image_url" not in params else "cankaosheng"
            if preferred in options:
                params["mode"] = preferred
    for p in schema or []:
        if p.get("required") and p["name"] != "prompt" and p["name"] not in params:
            raise RuntimeError(f"{model} 还需填写{p.get('label') or p['name']}。")
    tid = _create_task(root, api_key, model, (prompt or "").strip() or "natural smooth cinematic motion", params)
    st = _poll(root, api_key, tid, poll_timeout=poll_timeout, on_progress=on_progress)
    url = st.get("result_url")
    data = _download_with_retry(url, _VIDEO_MAX, "视频", task_id=tid, retrievable=True)
    ext = _ext_from_url(url, "mp4")
    return {"b64": base64.b64encode(data).decode("ascii"), "mime": _MIME.get(ext, "video/mp4"), "ext": ext}


def generate_speech(base_url, api_key, model, text, voice_id="", speed=1.0, fmt="mp3",
                    poll_timeout=300, on_progress=None, user_params=None):
    """灵刻语音合成（TTS）：返回 {"b64","mime","ext"}。
    注意：克隆音色类模型（如 speech-2.8）会要求先建克隆音色，接口会明确报「请先选择一个克隆音色」——
    此时如实把该原因抛出（上层 _friendly_speech_error 会引导改用 doubao-tts-2.0 / gemini TTS 等免克隆模型）。"""
    t = (text or "").strip()
    if not t:
        raise RuntimeError("没有要合成的文字。")
    root = _media_root(base_url)
    schema = _fetch_schema(root, api_key, model)
    try:
        spd = float(speed) if speed else None
        if spd is not None and (spd <= 0 or spd == 1.0):
            spd = None  # 非法不传；1.0＝默认语速，不必显式覆盖 schema 默认
    except (TypeError, ValueError):
        spd = None
    params = _build_params(schema, kind="tts", fmt=fmt, voice=(voice_id or "").strip(), speed=spd,
                           user_params=user_params)
    vid = (voice_id or "").strip()
    if _has_required_upload(schema):
        raise RuntimeError(f"{model} 需要提供原始音视频素材，普通文字朗读请选用文字转语音模型。")
    if model == "gem-3.8-tts":
        params["voice_id"] = vid or params.get("voice_id") or "Zephyr"
    elif vid and any(p.get("name") == "voice_id" and not p.get("options") for p in schema or []):
        params["voice_id"] = vid
    elif vid and not model.startswith("doubao-seed-audio-") and not any(k in params for k in _VOICE_PARAM_NAMES):
        # doubao-tts-2.0 等把音色放在独立的 /v1/skills/voices、参数 schema 里没有音色项——
        # 平台统一用 params.speaker 接收音色（已真机实测：换错键会静默用默认嗓音、传错音色值才会
        # 报「资源ID与发言者相关资源不匹配」，故这里认准 speaker）。_build_params 已按 schema 填过
        # 音色类参数时（个别模型把音色写在 schema 里）不覆盖。
        params["speaker"] = vid
    tid = _create_task(root, api_key, model, t, params)
    st = _poll(root, api_key, tid, poll_timeout=poll_timeout, on_progress=on_progress,
               **({"require_final": True} if model == "gem-3.8-tts" else {}))
    url = st.get("result_url")
    data = _download_with_retry(url, _AUDIO_MAX, "音频", task_id=tid, retrievable=True)
    ext = "wav" if model == "gem-3.8-tts" or data.startswith(b"RIFF") else _ext_from_url(url, "mp3")
    return {"b64": base64.b64encode(data).decode("ascii"), "mime": _MIME.get(ext, "audio/mpeg"), "ext": ext}


def list_speech_voices(base_url, api_key, model):
    """列出该灵刻 TTS 模型可选的音色，给「使用体验 → 朗读语音」的音色下拉用。返回 [{"id","label","default"}...]。
    优先查 /v1/skills/voices?model=（doubao-tts-2.0 等的音色**只在这里**、不在参数 schema 里，共 36 个）——
    映射成 id=voice_id、label=名字·性别·描述、首个标默认；该接口空/取不到时，退回扫参数 schema 里的音色类
    select 参数（个别模型把音色写在 schema 里）。都没有 → 空列表（如实说列不出，绝不编造选项）。"""
    root = _media_root(base_url)
    # GEM 3.8 合成用新版 ID，预置音色目录仍在 2.5 名下。
    voices = _fetch_voices(root, api_key, "gem-2.5-tts" if model == "gem-3.8-tts" else model)
    if not voices and model == "gem-3.8-tts":
        voices = _fetch_voices(root, api_key, model)
    if voices:
        out = []
        for v in voices:
            if not isinstance(v, dict):
                continue
            vid = v.get("voice_id") or v.get("id") or v.get("value")
            if not vid:
                continue
            out.append({"id": str(vid), "label": _voice_label(v), "default": (len(out) == 0)})
        if out:
            return out
    schema = _fetch_schema(root, api_key, model)
    if not schema:
        return []
    for param in schema:
        name = (param.get("name") or "").strip().lower()
        if name in _VOICE_PARAM_NAMES and param.get("options"):  # 有 options 即可列（enum/select 一视同仁）
            out = []
            for o in (param.get("options") or []):
                v = o.get("value")
                if v is None:
                    continue
                label = str(o.get("label") or o.get("name") or o.get("title") or v)
                out.append({"id": str(v), "label": label, "default": bool(o.get("is_default"))})
            return out
    return []


def suno_inputs(prompt, lyrics, instrumental, user_params):
    """计费前与试运行共用。显式纯音乐优先，配置中已有的歌词也要校验。"""
    params = user_params or {}
    pure = bool(instrumental or params.get("make_instrumental") == "instrumental")
    words = "" if pure else (lyrics or "").strip() or str(params.get("lyrics") or "").strip()
    style = (prompt or "").strip()
    if not style and not words:
        raise ValueError("Suno 6 需要曲风描述或歌词，纯音乐需要曲风描述。")
    if len(style) > 1000 or len(words) > 5000:
        raise ValueError("Suno 6 的曲风描述最多 1000 字，歌词最多 5000 字。")
    return style, words, pure


def generate_music(base_url, api_key, model, prompt, lyrics="", instrumental=False,
                   poll_timeout=600, on_progress=None, user_params=None):
    """Suno 6 可根据曲风自动作词，其他历史型号保留无歌词时生成纯音乐的行为。"""
    root = _media_root(base_url)
    schema = _fetch_schema(root, api_key, model)
    lyr = (lyrics or "").strip()
    automatic = model == "suno-v6"
    params = _build_params(schema, kind="music", instrumental=(instrumental or (not automatic and not lyr)), lyrics=lyr,
                           user_params=user_params)
    the_prompt = (prompt or "").strip() or (lyr[:60] if lyr else "温暖、流行、抒情")
    if automatic:
        try:
            the_prompt, words, pure = suno_inputs(prompt, lyr, instrumental, user_params)
        except ValueError as e:
            raise RuntimeError(str(e)) from e
        params["make_instrumental"] = "instrumental" if pure else "song"
        params.pop("lyrics", None)
        if words:
            params["lyrics"] = words
    tid = _create_task(root, api_key, model, the_prompt, params)
    st = _poll(root, api_key, tid, poll_timeout=poll_timeout, on_progress=on_progress)
    url = st.get("result_url")
    data = _download_with_retry(url, _AUDIO_MAX, "音频", task_id=tid, retrievable=True)
    ext = _ext_from_url(url, "mp3")
    return {"b64": base64.b64encode(data).decode("ascii"), "mime": _MIME.get(ext, "audio/mpeg"), "ext": ext}


def _checked_refs(values, limit):
    if limit and len(values) > limit:
        raise RuntimeError(f"该模型此项最多支持 {limit} 份参考素材，已收到 {len(values)} 份。")
    total = 0
    for item in values:
        if not isinstance(item, str) or not item:
            raise RuntimeError("参考素材为空或格式不正确。")
        if item.startswith("data:"):
            payload = item.partition(",")[2].strip()
            size = len(payload.rstrip("=")) * 3 // 4
            total += size
            if size > 10 * 1024**2 or total > 30 * 1024**2:
                raise RuntimeError("灵刻内联素材单份上限 10 MB，合计上限 30 MB。")
    return values


def _tt26_params(params):
    fmt = params.get("output_format", "png")
    if fmt not in ("webp", "jpeg"):
        params.pop("output_compression", None)
    if fmt != "gif":
        params.pop("frame_count", None)
        params.pop("frame_duration_ms", None)
    else:
        params.pop("size", None)
    if params.get("size"):
        match = re.fullmatch(r"(\d{1,4})[xX×](\d{1,4})", params["size"].strip())
        w, h = map(int, match.groups()) if match else (0, 0)
        if w % 16 or h % 16 or not 655360 <= w * h <= 8294400 or max(w, h) > min(w, h) * 3:
            raise RuntimeError("TT Image 2.6 的宽高须为 16 的倍数，像素总数 655360–8294400，长宽比不超过 3 倍。")
        params["size"] = f"{w}x{h}"
    if fmt == "gif" or params.get("size"):
        params.pop("aspect_ratio", None)
        params.pop("resolution", None)


def generate_image(base_url, api_key, model, prompt, size="", poll_timeout=300, on_progress=None,
                   user_params=None, background=None, reference_images=None):
    """灵刻文生图：POST /media/generate 建任务 → 轮询 → 下载成品图。
    返回与 image._extract_images 同形的 [{b64, mime}] 列表，让上层 image.generate_image 零改直接返回。

    为什么生图也走这里：灵刻的新生图模型（如 Nano Banana 2 / gemini-3.1-flash-image-preview）**不在** OpenAI
    兼容的 /v1/images/generations 上——平台会直接 400「请改用 POST /v1/media/generate」；老 gpt-image-2 也能从
    这个统一端点出图（已真机实测）。故本平台生图一把走这里、覆盖所有灵刻生图模型；非灵刻地址分毫不进这里（守零回归）。"""
    p = (prompt or "").strip()
    if not p:
        raise RuntimeError("没有要画的内容（prompt 为空）。")
    root = _media_root(base_url)
    schema = _fetch_schema(root, api_key, model)
    if isinstance(schema, dict):
        schema = schema.get("params", [])
    sz = (size or "").strip()
    ratio = _size_to_ratio(sz, schema) if sz else "adaptive"
    # 生图按 schema 自动填参：aspect_ratio 就近匹配；size/resolution 若有精确选项也匹配（sz 为空则退平台默认）。
    params = _build_params(schema, kind="image", ratio=ratio, resolution=sz, user_params=user_params)
    if reference_images:
        up = next((q for q in schema or [] if _norm_type(q) == "upload"), {})
        params[up.get("name", "images")] = _checked_refs(reference_images, up.get("max", 16))
    if (model or "").startswith("tt-image-2.6"):
        _tt26_params(params)
    if background == "transparent" and "background" not in params:
        spec = next((q for q in schema or [] if q.get("name") == "background"), {})
        transparent = _match_ci(_opt_values(spec)[0], "transparent")
        requested = {"background": transparent} if transparent else {"background": "transparent", "output_format": "png"}
        try:
            tid = _create_task(root, api_key, model, p, {**params, **requested})
        except RuntimeError as exc:
            # 渠道不可用或创建结果未知时不能重复下单。
            if not re.search("background|output_format|不支持透明|参数错误", str(exc), re.I):
                raise
            tid = _create_task(root, api_key, model, p, params)
    else:
        tid = _create_task(root, api_key, model, p, params)
    st = _poll(root, api_key, tid, poll_timeout=poll_timeout, on_progress=on_progress)
    url = st.get("result_url")
    data = _download_with_retry(url, _IMAGE_MAX, "图片", task_id=tid, retrievable=True)
    return [{"b64": base64.b64encode(data).decode("ascii"), "mime": _img_mime_from_bytes(data, url)}]


# 取回时按类别选下载上限与默认后缀；中英两种写法都认（模型可能填 image，也可能顺口填「图片」）。
_FETCH_KINDS = {
    "video": (_VIDEO_MAX, "视频", "mp4", "video/mp4"),
    "视频": (_VIDEO_MAX, "视频", "mp4", "video/mp4"),
    "speech": (_AUDIO_MAX, "语音", "mp3", "audio/mpeg"),
    "tts": (_AUDIO_MAX, "语音", "mp3", "audio/mpeg"),
    "audio": (_AUDIO_MAX, "音频", "mp3", "audio/mpeg"),
    "语音": (_AUDIO_MAX, "语音", "mp3", "audio/mpeg"),
    "音频": (_AUDIO_MAX, "音频", "mp3", "audio/mpeg"),
    "music": (_AUDIO_MAX, "音乐", "mp3", "audio/mpeg"),
    "音乐": (_AUDIO_MAX, "音乐", "mp3", "audio/mpeg"),
    "image": (_IMAGE_MAX, "图片", "png", "image/png"),
    "图片": (_IMAGE_MAX, "图片", "png", "image/png"),
    "图": (_IMAGE_MAX, "图片", "png", "image/png"),
}
_VIDEO_EXTS = ("mp4", "mov", "webm")
_AUDIO_EXTS = ("mp3", "wav", "ogg", "m4a")


def _fetch_kind_of(kind, url):
    """定下取回时用的（下载上限, 中文类别, 默认后缀, 默认 mime）。
    kind 认不出就**按成品地址的后缀反推**；再认不出退到最宽的视频上限——
    宁可上限给宽也绝不因为「不知道是什么」把一份大成品截断（能取回的东西必须能完整取回）。"""
    k = (kind or "").strip().lower()
    if k in _FETCH_KINDS:
        return _FETCH_KINDS[k]
    ext = _ext_from_url(url, "")
    if ext in _VIDEO_EXTS:
        return _FETCH_KINDS["video"]
    if ext in _AUDIO_EXTS:
        return _FETCH_KINDS["audio"]
    if ext:
        return _FETCH_KINDS["image"]
    return (_VIDEO_MAX, "成品", "bin", "application/octet-stream")


def fetch_result_by_task(base_url, api_key, task_id, kind="媒体"):
    """凭任务号把**已经生成好、只是没下载回来**的成品取回来：查一次 /media/status 拿 result_url → 下载。
    **绝不重新发起生成**（成品在生成方那边已经做好了，重做＝重复花钱），也**不轮询**——
    「取回」就是查一次，没好就如实说还没好，让用户过会儿再取。

    返回 {"b64","mime","ext"}（与 generate_speech 同形）。任务还在跑 / 已失败 / 号查不到 → 抛中文 RuntimeError 如实说。
    安全：task_id 进 URL 前已 quote，result_url 仍要过 _download 的 is_safe_url（SSRF 闸），两道闸都不绕。"""
    tid = str(task_id or "").strip()
    if not tid:
        raise RuntimeError("没有给任务号，取不回成品。")
    root = _media_root(base_url)
    url = root + "/media/status?task_id=" + urllib.parse.quote(tid, safe="")
    try:
        st = _get(url, api_key, 30)
    except urllib.error.HTTPError as e:
        with consuming_http_error(e):
            raise RuntimeError(
                "按任务号查成品失败（HTTP %s）：%s" % (getattr(e, "code", "?"), (_err_msg(e) or str(e))[:200])) from e
    except (urllib.error.URLError, OSError) as e:
        reason = getattr(e, "reason", None)
        raise RuntimeError("按任务号查成品时连不上服务：%s" % str(reason if reason is not None else e)[:200]) from e
    if not isinstance(st, dict):
        raise RuntimeError("按任务号查成品：接口返回的内容看不懂，没法取回。")
    if isinstance(st.get("data"), dict) and "state" not in st and "is_final" not in st:
        st = st["data"]  # 防某些版本把状态裹在 data 里（与 _poll 同一把尺）
    result_url = st.get("result_url")
    state = str(st.get("state") or "").strip()
    if not result_url:
        if state in ("failed", "error", "cancelled"):
            err = st.get("error") or st.get("status") or state
            raise RuntimeError("这个任务在生成方那边是失败的（%s），没有成品可取。" % str(err)[:200])
        if state or st.get("is_final") is not None or st.get("progress") is not None:
            raise RuntimeError("这个任务还在生成中（当前状态：%s），成品还没出来，过一会儿再说一次「取回」。"
                               % (state or "进行中"))
        raise RuntimeError("查不到任务号 %s——可能号抄错了，或者它属于别的服务商 / 别的账号。" % tid)
    cap, label, def_ext, def_mime = _fetch_kind_of(kind, result_url)
    data = _download_with_retry(result_url, cap, label, task_id=tid, retrievable=True)
    ext = _ext_from_url(result_url, def_ext)
    mime = _img_mime_from_bytes(data, result_url) if label == "图片" else _MIME.get(ext, def_mime)
    return {"b64": base64.b64encode(data).decode("ascii"), "mime": mime, "ext": ext}
