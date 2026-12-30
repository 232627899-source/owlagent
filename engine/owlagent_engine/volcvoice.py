"""火山引擎豆包语音（openspeech）：语音合成(TTS) + 语音识别(ASR)，HTTP 接入。

净室原创实现：标准库 urllib，零外部依赖。结构与 lingke.py / tts.py 同构（同一套接线模式）。

火山方舟(ark)对话/生图/视频走 ark.cn-beijing.volces.com；但**语音**（seed-tts / seed-asr）在另一台主机
openspeech.bytedance.com 上，协议与 ark、MiniMax、灵刻都不是一套——故单独一个适配器接它：

  语音合成  POST https://openspeech.bytedance.com/api/v3/plan/tts/unidirectional （单向流式·HTTP·官方文档路径）
           （用户 2026-07-08 给的火山语音官方接入文档给的就是带 /plan/ 这条；旧的 /api/v3/tts/unidirectional 仅作 404 兜底）
    鉴权   X-Api-Key:<密钥>（新版单密钥，推荐）  或  X-Api-App-Id + X-Api-Access-Key（旧版一对）
           X-Api-Resource-Id 必须跟**音色所属版本**对上（_moon_/_mars_ 音色→seed-tts-1.0；_uranus_/saturn_→seed-tts-2.0；
           S_ 复刻音色→seed-icl-2.0），传错版本报 55000000: resource ID is mismatched（按音色名自动推，见 _tts_resource）
    请求   {user:{uid}, req_params:{text, speaker, audio_params:{format:"mp3", sample_rate:24000}}}
    返回   一行一个 JSON（NDJSON）：{code:0, data:"<base64 音频>"} 逐行 base64 解码拼接成整条 mp3；
           收到 {code:20000000, message:"ok"} 表示这次合成结束。

  语音识别  WSS  wss://openspeech.bytedance.com/api/v3/plan/sauc/bigmodel_nostream （方舟 Agent Plan 语音识别·
           流式发送音频、发完统一返回高精度结果·一问一答语义正合麦克风一句话转写；用户 2026-07-08 官方接入文档《火山方舟_接入语音模型》）
    鉴权   X-Api-Key:<方舟专属 API Key>（与对话/合成同一把！）+ X-Api-Resource-Id:volc.seedasr.sauc.duration
           + X-Api-Request-Id/X-Api-Connect-Id + X-Api-Sequence:"-1"
    协议   WebSocket 二进制帧内再套火山自有分帧：4 字节头(版本/消息类型/序列化/压缩) + seq(>i) + payload_size(>I)
           + gzip(JSON)。首发 CLIENT_FULL_REQUEST（audio 元信息 + request 配置），随后逐段 CLIENT_AUDIO_ONLY_REQUEST，
           最后一段 flags=NEG_WITH_SEQUENCE 且 seq 取负表示结束；服务器回 SERVER_FULL_RESPONSE(is_last)携识别结果。
           WebSocket 客户端为**净室自实现**（标准库 socket+ssl+hashlib 握手 + RFC6455 掩码分帧），零第三方库。
    返回   识别文字在 result.text（分句在 result.utterances[].text）；错误帧带 code。

诚实边界（绝不假装 · 铁律 honest_no_faking）：
  · **一把方舟 Agent Plan 专属 API Key 同时管对话/编程/生图/视频/语音（TTS+ASR）**——用户 2026-07-08 用真实密钥实测证实：
    该密钥对 openspeech 的 plan 语音识别 WebSocket 端点握手直接回 101 Switching Protocols（鉴权通过），语音合成也早已用同一把
    密钥在 /api/v3/plan/tts/unidirectional 正常出声。故语音**不需要**另配「语音技术控制台」的 App ID/Access Token。
    （早前 #557/#558 一度判成「语音要单独一把密钥」，其根因是本模块的语音识别错打了**非 plan** 的极速版 HTTP 端点
    /api/v3/auc/bigmodel/recognize/flash——那条极速版确实要单独开通/单独凭据、方舟 plan 密钥打它才 401；换成官方文档给的
    /api/v3/plan/sauc/bigmodel_nostream + volc.seedasr.sauc.duration 后，同一把方舟密钥即通。是端点用错、不是密钥不对。）
  · 少数用户若用的是**独立「语音技术」账号**（非方舟套餐），其凭据是 App ID+Access Token，按「App ID:Access Token」填进密钥框，
    _apply_creds 会拆成 X-Api-App-Id/App-Key + X-Api-Access-Key 一并下发；方舟套餐用户填单串专属 API Key 即可（走 X-Api-Key）。
  · 识别若不通（密钥非 plan 密钥、套餐未含语音、或网络出口受限），由上层（后端 /api/chat/asr）在「没配云端识别」时才退回本机免费
    识别（SenseVoice）；已明确选了云端识别的场景绝不偷偷唤醒本机（见后端接线·省本地资源）。
  · WebSocket 二进制往返较难离线全真跑：单元测试钉死分帧编码/响应解析/端点与鉴权头；真出字用真实密钥对活端点做过端到端往返验证。

通道与凭据由后端在 payload.speechGen（朗读/TTS）/ payload.asrGen（语音识别）下发，cli 注入。
"""

import base64
import gzip
import hashlib
import json
import os
import socket
import ssl
import struct
import urllib.request
import urllib.error
import uuid

from .net import _ssl_context, build_opener, consuming_http_error

_OPENSPEECH = "https://openspeech.bytedance.com"

# 合成音频整段读进内存再 base64 回传——给字节数封顶，防超大/异常响应把内存撑爆（同 tts.py / music.py 那条规矩）。
_SPEECH_MAX = 100 * (1 << 20)  # 100MB：一段朗读远远够用

_AUDIO_MIME = {"mp3": "audio/mpeg", "wav": "audio/wav", "ogg": "audio/ogg", "pcm": "audio/L16"}

# 方舟 Agent Plan 语音识别（doubao-seed-asr-2.0）的 Resource-Id 与 WebSocket 端点（官方文档《火山方舟_接入语音模型》）。
# 「bigmodel_nostream」＝流式发送音频、发完(或超 15s)统一返回高精度结果——一问一答语义，正合麦克风「一句话转写」。
_ASR_RESOURCE = "volc.seedasr.sauc.duration"
_ASR_WS_HOST = "openspeech.bytedance.com"
_ASR_WS_PORT = 443
_ASR_WS_PATH = "/api/v3/plan/sauc/bigmodel_nostream"

# 火山 ASR 自有二进制分帧（套在 WebSocket 二进制帧里）——常量取自官方接入文档示例。
_PROTO_V1 = 0b0001            # 协议版本
_MT_CLIENT_FULL = 0b0001     # 客户端首帧：完整请求（音频元信息 + 识别配置）
_MT_CLIENT_AUDIO = 0b0010    # 客户端音频帧：只带一段音频
_MT_SERVER_FULL = 0b1001     # 服务端完整响应（携识别结果）
_MT_SERVER_ERROR = 0b1111    # 服务端错误响应（带 code）
_FLAG_POS_SEQ = 0b0001       # 带正序列号
_FLAG_NEG_WITH_SEQ = 0b0011  # 末帧：带负序列号（表示结束）
_SER_JSON = 0b0001           # 负载序列化＝JSON
_COMP_GZIP = 0b0001          # 负载压缩＝gzip
_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"  # RFC6455 握手 magic（校验 Sec-WebSocket-Accept）

# 火山 bigtts 音色，按**版本家族**分两组——Resource-Id 必须跟音色版本对上，账号没开那一版就会 403（用户
# 2.0 账号用 1.0 的 moon 音色→资源 seed-tts-1.0→没开 1.0→403），版本对上但混着用又会 55000000。故：
#   · 1.0 家族＝_moon_/_mars_ 音色 → 资源 seed-tts-1.0（火山新建密钥默认开通的就是 1.0）；
#   · 2.0 家族＝_uranus_/saturn_ 音色 → 资源 seed-tts-2.0（doubao-seed-tts-2.0 账号开通的是这一版）。
# 下拉（list_voices）按**所配模型版本**只列同版本音色、默认音色（_default_speaker）也按模型版本挑，这样 2.0 账号
# 绝不会误发 1.0 音色。音色 ID 均取自火山官方音色列表（docs 6561/97465）与官方接入手册，离线常量、零请求；
# 下拉之外仍可透传任意 speaker id（前端有「自定义音色」逃生口，resource 会随音色版本自动对上）。
_DEFAULT_SPEAKER_10 = "zh_female_shuangkuaisisi_moon_bigtts"  # 1.0 家族默认：爽快思思（女）
_DEFAULT_SPEAKER_20 = "zh_female_vv_uranus_bigtts"           # 2.0 家族默认：薇薇 VV（女）
_DEFAULT_SPEAKER = _DEFAULT_SPEAKER_10  # 兜底（模型版本看不出时）＝沿用最老的爽快思思
# 1.0 家族（moon）——官方公开、稳定常用几款。首项标 default＝该版本不指定音色时的兜底。
VOLC_VOICES_10 = [
    {"id": "zh_female_shuangkuaisisi_moon_bigtts", "label": "爽快思思（女）", "default": True},
    {"id": "zh_male_wennuanahu_moon_bigtts", "label": "温暖阿虎（男）"},
    {"id": "zh_female_wanwanxiaohe_moon_bigtts", "label": "湾湾小何（女）"},
    {"id": "zh_male_shaonianzixin_moon_bigtts", "label": "少年梓辛（男）"},
    {"id": "zh_female_tianmeitaozi_moon_bigtts", "label": "甜美桃子（女）"},
    {"id": "zh_male_jieshuoxiaoming_moon_bigtts", "label": "解说小明（男）"},
]
# 2.0 家族（uranus）——doubao-seed-tts-2.0 账号用这组（ID 取自火山官方音色列表 / 官方接入手册，逐个核对）。
VOLC_VOICES_20 = [
    {"id": "zh_female_vv_uranus_bigtts", "label": "薇薇 VV（女）", "default": True},
    {"id": "zh_male_liufei_uranus_bigtts", "label": "刘飞（男）"},
    {"id": "zh_male_m191_uranus_bigtts", "label": "云舟（男）"},
    {"id": "zh_female_cancan_uranus_bigtts", "label": "灿灿（女）"},
]
# 向后兼容：老代码/测试引用的 VOLC_VOICES 仍指 1.0 组（list_voices 不带模型时的兜底也用它）。
VOLC_VOICES = VOLC_VOICES_10


def is_volces(base_url):
    """是否火山引擎地址（方舟 ark.*.volces.com / 语音 openspeech.bytedance.com）。
    语音统一改走 openspeech，故这里认出火山即接管，内部固定用 openspeech 主机（无视用户填的 ark 域名）。
    非火山地址分毫不进这里（MiniMax / 灵刻 / 真 OpenAI 各走各的老路，守零回归）。"""
    b = (base_url or "").lower()
    return ("volces.com" in b) or ("openspeech.bytedance.com" in b)


def _uuid():
    return uuid.uuid4().hex


def _split_creds(api_key):
    """把密钥拆成 (single, app, access)：
      · 形如 "AppID:AccessToken"（正好一个冒号、两段都非空、不是 http(s):// 那种）→ (None, AppID, AccessToken)；
      · 否则整串当新版单密钥 → (api_key, None, None)。
    火山方舟对话密钥通常是单串（无冒号），走单密钥 X-Api-Key；用户若把语音控制台的一对填成「App:Token」，则走旧版一对鉴权。"""
    k = (api_key or "").strip()
    if k.count(":") == 1 and "//" not in k:
        a, b = k.split(":", 1)
        a, b = a.strip(), b.strip()
        if a and b and a.lower() not in ("http", "https"):
            return (None, a, b)
    return (k, None, None)


def _tts_resource(speaker, model=""):
    """按**音色(speaker)**定语音合成的 X-Api-Resource-Id——火山铁律：Resource-Id 必须跟音色所属版本对上，
    否则报 55000000「resource ID is mismatched with speaker related resource」（用户 2026-07-08 真机踩到：
    配 doubao-seed-tts-2.0 却用 _moon_ 音色，旧逻辑按模型名发了 seed-tts-2.0，而 moon 音色是 1.0 家族→版本错配）。
    判定规则（火山官方文档 docs 6561/1598757 + 音色列表）：
      · 以 S_ 开头＝声音复刻音色              → seed-icl-2.0；
      · 含 _uranus_ 或以 saturn_ 开头＝2.0 音色 → seed-tts-2.0；
      · 其余（含 _moon_ / _mars_ 等）＝1.0 音色 → seed-tts-1.0。
    没给音色时才退回按模型名兜底（名字里带 1.0→seed-tts-1.0，否则 seed-tts-2.0）。"""
    s = (speaker or "").strip()
    if s.startswith("S_"):
        return "seed-icl-2.0"
    ls = s.lower()
    if "_uranus_" in ls or ls.startswith("saturn_"):
        return "seed-tts-2.0"
    if s:
        return "seed-tts-1.0"
    m = (model or "").lower()
    if "seed-tts-1" in m or "tts-1.0" in m:
        return "seed-tts-1.0"
    return "seed-tts-2.0"


def _model_is_20(model):
    """所配火山语音合成模型是否 2.0 家族（doubao-seed-tts-2.0）——决定默认音色/下拉音色用哪一版。
    2.0 家族用 _uranus_/saturn_ 音色（资源 seed-tts-2.0）；1.0 家族用 _moon_/_mars_（资源 seed-tts-1.0）。
    名字里带 2.0/tts-2 判 2.0；带 1.0/tts-1 判 1.0；都看不出时保守按 1.0（火山新建密钥默认开通的就是 1.0）。"""
    m = (model or "").lower()
    if "tts-2" in m or "2.0" in m:
        return True
    if "tts-1" in m or "1.0" in m:
        return False
    return False


def _default_speaker(model=""):
    """不指定音色时的默认音色——按**所配模型版本**挑，保证音色版本与账号已开通的资源版本对得上
    （用户 2026-07-08 真机根因：2.0 账号默认发 moon(1.0) 音色→资源 1.0→账号没开 1.0→403）。"""
    return _DEFAULT_SPEAKER_20 if _model_is_20(model) else _DEFAULT_SPEAKER_10


def _apply_creds(h, api_key):
    """把密钥按格式塞进鉴权头（TTS/ASR 共用，避免两处各写一份还写歪）：
      · 「App ID:Access Token」一对 → X-Api-App-Id + X-Api-App-Key（两个名都给同一个 App 值：openspeech 不同接口
        分别认这两个叫法之一，两个都给才稳）+ X-Api-Access-Key；
      · 单串 → X-Api-Key（须是 openspeech 语音侧的密钥；方舟对话密钥用在语音上会 401，见模块头诚实边界）。"""
    single, app, access = _split_creds(api_key)
    if app and access:
        h["X-Api-App-Id"] = app
        h["X-Api-App-Key"] = app
        h["X-Api-Access-Key"] = access
    elif single:
        h["X-Api-Key"] = single
    return h


def _tts_headers(api_key, resource):
    h = {"Content-Type": "application/json", "X-Api-Resource-Id": resource, "X-Api-Request-Id": _uuid()}
    return _apply_creds(h, api_key)


def _asr_ws_headers(api_key):
    """方舟 Agent Plan 语音识别 WebSocket 握手鉴权头（官方文档）：X-Api-Key=方舟专属密钥、
    Resource-Id=volc.seedasr.sauc.duration，另带 Request-Id/Connect-Id/Sequence:-1。
    单串密钥→X-Api-Key（方舟套餐用户）；「App:Token」一对→App-Id/App-Key+Access-Key（独立语音技术账号，见 _apply_creds）。"""
    rid = _uuid()
    h = {
        "X-Api-Resource-Id": _ASR_RESOURCE,
        "X-Api-Request-Id": rid,
        "X-Api-Connect-Id": rid,
        "X-Api-Sequence": "-1",
    }
    return _apply_creds(h, api_key)


def _http_err(e, what):
    """把 HTTPError 正文提炼成中文；鉴权类错误附上「可按 App ID:Access Token 填密钥」的可执行提示。"""
    try:
        detail = e.read().decode("utf-8", "replace")
    except Exception:
        detail = ""
    msg = ""
    try:
        j = json.loads(detail)
        msg = j.get("message") or (j.get("error") or {}).get("message") or ""
    except Exception:
        msg = detail
    hint = ""
    if e.code == 401:
        hint = "（火山没认这把密钥做语音鉴权。若你用的是**火山方舟 Agent Plan 专属 API Key**：同一把密钥本就能用于语音，请确认填的是套餐「专属 API Key」、且套餐已包含豆包语音；若你用的是**独立「语音技术」账号**：把该应用的 App ID 和 Access Token 按「App ID:Access Token」格式填进密钥框）"
    elif e.code == 403:
        if "合成" in (what or ""):
            hint = "（多半是「音色版本」和你火山账号已开通的资源对不上：doubao-seed-tts-2.0 账号要用 2.0 音色、doubao-seed-tts-1.0 账号要用 1.0 音色——默认音色已按你选的模型自动配对了，若你手动选了另一版本的音色请换回同版本；也可能是该版本语音资源没在火山语音控制台开通，或当前网络出口受限，可先改用本地语音兜底）"
        else:
            hint = "（多半是该项语音服务没在火山语音控制台开通，或当前网络出口受限；识别不通时系统会自动退回本机免费识别，麦克风不会哑）"
    return f"火山{what} {e.code}：{(msg or getattr(e, 'reason', '') or '')[:200]}{hint}"


def _conn_err(e):
    reason = getattr(e, "reason", None)
    return str(reason if reason is not None else e)[:200]


# ─── 语音合成（TTS）──────────────────────────────────────────────────────────
def _tts_stream(url, headers, body, timeout):
    """发一次单向流式合成，逐行读 NDJSON、把 code==0 的 base64 音频拼成字节。
    诚实红线：流结束时一段音频都没有 → 把**第一行无法解析的原始返回**一并抛出来（真实原因不外泄成笼统「空音频」）。"""
    opener = build_opener(url)
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    audio = bytearray()
    skipped_sample = ""  # 第一行无法解析的原始返回（排障用·只在空音频时报出来）
    with opener.open(req, timeout=timeout) as resp:
        for raw in resp:  # NDJSON：一行一个 JSON；urllib/http.client 响应按行迭代、天然处理 chunked
            line = raw.strip() if isinstance(raw, (bytes, bytearray)) else (raw or "").strip().encode("utf-8")
            if not line:
                continue
            try:
                obj = json.loads(line.decode("utf-8", "replace"))
            except Exception:
                if not skipped_sample:
                    skipped_sample = line.decode("utf-8", "replace")[:300]
                continue
            code = obj.get("code")
            if code == 20000000:  # 合成结束
                break
            if code not in (0, None):  # 55000000 资源不匹配 / 鉴权/参数错等——如实抛出
                raise RuntimeError(f"火山语音合成失败（code={code}）：{(obj.get('message') or '')[:200]}")
            data = obj.get("data")
            if data:
                try:
                    audio.extend(base64.b64decode(data))
                except Exception:
                    pass
                if len(audio) > _SPEECH_MAX:
                    raise RuntimeError("合成的音频过大（超出 %d MB 上限），已停止。" % (_SPEECH_MAX >> 20))
    if not audio and skipped_sample:
        raise RuntimeError(f"火山语音合成返回了无法解析的内容（未产出音频）：{skipped_sample}")
    return bytes(audio)


def _tts_segment(api_key, resource, speaker, text, fmt, timeout):
    """合成一段：优先打官方文档给的「计划(plan)」路径 /api/v3/plan/tts/unidirectional（用户 2026-07-08 给的
    火山语音官方接入文档就是这个路径）；万一某账号无此路径(404)，再退旧的 /api/v3/tts/unidirectional 兜底。"""
    body = json.dumps(
        {
            "user": {"uid": "owlagent"},
            "req_params": {
                "text": text,
                "speaker": speaker,
                "audio_params": {"format": fmt, "sample_rate": 24000},
            },
        }
    ).encode("utf-8")
    headers = _tts_headers(api_key, resource)
    paths = ("/api/v3/plan/tts/unidirectional", "/api/v3/tts/unidirectional")
    for i, p in enumerate(paths):
        try:
            return _tts_stream(_OPENSPEECH + p, headers, body, timeout)
        except urllib.error.HTTPError as e:
            with consuming_http_error(e):
                if e.code == 404 and i < len(paths) - 1:
                    continue  # 该路径不存在 → 换 plan 路径再试（鉴权/参数错不属于此列，直接如实抛）
                raise RuntimeError(_http_err(e, "语音合成")) from e
        except (urllib.error.URLError, OSError) as e:
            raise RuntimeError(f"连接火山语音合成失败：{_conn_err(e)}") from e
    raise RuntimeError("火山语音合成接口不可用（路径均 404）。")


def generate_speech(base_url, api_key, model, text, voice_id="", speed=1.0, fmt="mp3", timeout=120,
                    on_progress=None, user_params=None):
    """火山 openspeech 文字转语音 → {"b64","mime","ext"}。长文自动分段合成再拼成一整条（绝不截断丢字·铁律 5f）。
    base_url 只用来判「是火山」，实际固定打 openspeech.bytedance.com；resource-id 按**音色**推（见 _tts_resource），
    与音色版本对得上、绝不撞 55000000 版本不匹配。
    speed 暂不下发（火山 bigtts 的语速字段未离线证实，宁可不传也绝不用错参数名让整条请求失败）。"""
    t = (text or "").strip()
    if not t:
        raise RuntimeError("没有要合成的文字。")
    speaker = (voice_id or "").strip() or _default_speaker(model)
    resource = _tts_resource(speaker, model)
    fmt = (fmt or "mp3").lower()
    try:
        from .tts import _split_for_tts
        segments = _split_for_tts(t) or [t]
    except Exception:
        segments = [t]
    audio = bytearray()
    for i, seg in enumerate(segments):
        if callable(on_progress) and len(segments) > 1:
            try:
                on_progress(i + 1, len(segments))
            except Exception:
                pass
        part = _tts_segment(api_key, resource, speaker, seg, fmt, timeout)
        audio.extend(part)
        if len(audio) > _SPEECH_MAX:
            raise RuntimeError("合成的音频过大（超出 %d MB 上限），已停止。" % (_SPEECH_MAX >> 20))
    if not audio:
        raise RuntimeError("火山语音合成返回空音频（请确认密钥已开通语音合成、所选音色在该账号可用）。")
    return {
        "b64": base64.b64encode(bytes(audio)).decode("ascii"),
        "mime": _AUDIO_MIME.get(fmt, "audio/mpeg"),
        "ext": "mp3" if fmt == "mp3" else fmt,
    }


def list_voices(model=""):
    """火山语音合成可选音色（给「使用体验 → 朗读语音」下拉）——按**所配模型版本**只列同版本音色，
    绝不把 1.0 音色列给 2.0 账号（选了会 403：账号只开了 2.0 资源；反之亦然）。离线常量，零请求。"""
    group = VOLC_VOICES_20 if _model_is_20(model) else VOLC_VOICES_10
    return [dict(v) for v in group]


# ─── 语音识别（ASR）──────────────────────────────────────────────────────────
class _AsrWsError(RuntimeError):
    """WebSocket 握手 / 传输 / 服务端错误——带上尽量具体的原因，供上层（recognize）如实上浮成中文提示。"""


def _extract_asr_text(obj):
    """从火山极速识别响应里取识别文字：优先 result.text，其次拼 result.utterances[].text，再退顶层 text。取不到→None。"""
    if not isinstance(obj, dict):
        return None
    result = obj.get("result")
    if isinstance(result, dict):
        t = result.get("text")
        if isinstance(t, str):
            return t.strip()
        utts = result.get("utterances")
        if isinstance(utts, list):
            parts = [u.get("text", "") for u in utts if isinstance(u, dict) and isinstance(u.get("text"), str)]
            return "".join(parts).strip()
    if isinstance(result, str):
        return result.strip()
    t = obj.get("text")
    if isinstance(t, str):
        return t.strip()
    return None


def _utt_ms(u, keys):
    """从一条 utterance 里按 keys 顺序取第一个数值毫秒（int/float，排除 bool）；都取不到→None（不编造）。"""
    for k in keys:
        v = u.get(k)
        if isinstance(v, bool):
            continue
        if isinstance(v, (int, float)):
            return int(v)
    return None


def segments_from_asr_result(obj):
    """从火山极速识别响应里取【逐句时间轴】：result.utterances[].{start_time,end_time,text}（毫秒）→ [{start,end,text}]。
    火山首帧配置就带 show_utterances=True，每句本来就回 start_time/end_time——这份时间过去被 _extract_asr_text 丢了，
    这里把它捞回来供智能字幕排逐句时间轴。诚实底线：只输出【带真实时间】的句子——
    拿不到 start/end 数值、文字为空、或 end<start 的句子一律跳过（绝不补 0、绝不编造）；
    非 dict / result 非 dict / 没有 utterances 一律回 []（下游据此如实回退整段文字）。"""
    if not isinstance(obj, dict):
        return []
    result = obj.get("result")
    if not isinstance(result, dict):
        return []
    utts = result.get("utterances")
    if not isinstance(utts, list):
        return []
    out = []
    for u in utts:
        if not isinstance(u, dict):
            continue
        text = u.get("text")
        if not isinstance(text, str) or not text.strip():
            continue
        start = _utt_ms(u, ("start_time", "start"))
        end = _utt_ms(u, ("end_time", "end"))
        if start is None or end is None or end < start:
            continue
        out.append({"start": start, "end": end, "text": text.strip()})
    return out


def _extract_asr_err(obj):
    """从错误响应体里取一句人话原因（取不到就空串）。"""
    if isinstance(obj, dict):
        return str(obj.get("message") or obj.get("error") or "")[:200]
    return ""


# ─── 火山 ASR 自有二进制分帧（套在 WebSocket 二进制帧里）────────────────────────
def _wav_meta(data):
    """从 WAV(PCM) 头读 (rate,bits,channel)；不是合法 PCM WAV 就退默认 16k/16bit/单声道（仍按 wav 送、由服务端兜底）。"""
    try:
        if len(data) >= 44 and data[:4] == b"RIFF" and data[8:12] == b"WAVE":
            channel = struct.unpack("<H", data[22:24])[0] or 1
            rate = struct.unpack("<I", data[24:28])[0] or 16000
            bits = struct.unpack("<H", data[34:36])[0] or 16
            return {"rate": rate, "bits": bits, "channel": channel}
    except Exception:
        pass
    return {"rate": 16000, "bits": 16, "channel": 1}


def _asr_frame_header(message_type, flags):
    """火山自有分帧的 4 字节头：版本+头长 / 消息类型+flags / 序列化+压缩 / 保留。"""
    return bytes([
        (_PROTO_V1 << 4) | 1,
        (message_type << 4) | flags,
        (_SER_JSON << 4) | _COMP_GZIP,
        0x00,
    ])


def _asr_full_request(seq, meta):
    """首帧 CLIENT_FULL_REQUEST：带音频元信息与识别配置（gzip(JSON)）。"""
    payload = {
        "user": {"uid": "owlagent"},
        "audio": {"format": "wav", "codec": "raw", "rate": meta["rate"], "bits": meta["bits"], "channel": meta["channel"]},
        "request": {"model_name": "bigmodel", "enable_itn": True, "enable_punc": True,
                    "enable_ddc": True, "show_utterances": True, "enable_nonstream": False},
    }
    body = gzip.compress(json.dumps(payload).encode("utf-8"))
    return _asr_frame_header(_MT_CLIENT_FULL, _FLAG_POS_SEQ) + struct.pack(">i", seq) + struct.pack(">I", len(body)) + body


def _asr_audio_request(seq, segment, is_last):
    """音频帧 CLIENT_AUDIO_ONLY_REQUEST：末帧 flags=NEG_WITH_SEQUENCE 且 seq 取负表示结束。"""
    flags = _FLAG_NEG_WITH_SEQ if is_last else _FLAG_POS_SEQ
    s = -seq if is_last else seq
    body = gzip.compress(segment)
    return _asr_frame_header(_MT_CLIENT_AUDIO, flags) + struct.pack(">i", s) + struct.pack(">I", len(body)) + body


def _asr_parse_frame(msg):
    """解析火山 ASR 二进制响应 → (code, is_last, payload_obj)。code!=0＝服务端错误帧。"""
    if len(msg) < 4:
        return 0, False, None
    header_size = msg[0] & 0x0f
    message_type = msg[1] >> 4
    flags = msg[1] & 0x0f
    serialization = msg[2] >> 4
    compression = msg[2] & 0x0f
    payload = msg[header_size * 4:]
    code = 0
    is_last = False
    if flags & 0x01:  # 带序列号
        payload = payload[4:]
    if flags & 0x02:  # 末包
        is_last = True
    if flags & 0x04:  # 带 event
        payload = payload[4:]
    if message_type == _MT_SERVER_FULL:
        payload = payload[4:]  # payload_size(4)
    elif message_type == _MT_SERVER_ERROR:
        if len(payload) >= 4:
            code = struct.unpack(">i", payload[:4])[0]
        payload = payload[8:]  # code(4) + size(4)
    if not payload:
        return code, is_last, None
    if compression == _COMP_GZIP:
        try:
            payload = gzip.decompress(payload)
        except Exception:
            return code, is_last, None
    obj = None
    if serialization == _SER_JSON:
        try:
            obj = json.loads(payload.decode("utf-8", "replace"))
        except Exception:
            obj = None
    return code, is_last, obj


# ─── 极小 WebSocket 客户端（RFC6455，标准库 socket+ssl，仅够本用途·零第三方）────
def _ws_send(sock, data, opcode=0x2):
    """发一个 WebSocket 帧（客户端必须掩码；默认二进制帧 opcode=0x2）。"""
    header = bytearray([0x80 | opcode])  # FIN=1
    n = len(data)
    if n < 126:
        header.append(0x80 | n)
    elif n < 65536:
        header.append(0x80 | 126)
        header += struct.pack(">H", n)
    else:
        header.append(0x80 | 127)
        header += struct.pack(">Q", n)
    mask = os.urandom(4)
    header += mask
    sock.sendall(bytes(header) + bytes(b ^ mask[i & 3] for i, b in enumerate(data)))


class _WsReader:
    """从 socket 读 WebSocket 帧、重组成整条应用消息；顺手回 ping、遇 close 抛错。"""

    def __init__(self, sock, initial=b""):
        self._sock = sock
        self._buf = bytearray(initial)

    def _need(self, n):
        while len(self._buf) < n:
            chunk = self._sock.recv(4096)
            if not chunk:
                raise _AsrWsError("语音识别连接被对端关闭。")
            self._buf += chunk

    def _read_frame(self):
        self._need(2)
        b0, b1 = self._buf[0], self._buf[1]
        fin = b0 & 0x80
        opcode = b0 & 0x0f
        masked = b1 & 0x80
        length = b1 & 0x7f
        idx = 2
        if length == 126:
            self._need(4)
            length = struct.unpack(">H", bytes(self._buf[2:4]))[0]
            idx = 4
        elif length == 127:
            self._need(10)
            length = struct.unpack(">Q", bytes(self._buf[2:10]))[0]
            idx = 10
        mask = b""
        if masked:
            self._need(idx + 4)
            mask = bytes(self._buf[idx:idx + 4])
            idx += 4
        self._need(idx + length)
        payload = bytes(self._buf[idx:idx + length])
        del self._buf[:idx + length]
        if masked and mask:
            payload = bytes(c ^ mask[i & 3] for i, c in enumerate(payload))
        return fin, opcode, payload

    def recv_message(self):
        """读一条完整应用消息（自动拼接分片、回 ping、遇 close 抛错）。"""
        data = bytearray()
        while True:
            fin, opcode, payload = self._read_frame()
            if opcode == 0x8:  # close
                raise _AsrWsError("语音识别连接被关闭。")
            if opcode == 0x9:  # ping → 回 pong
                _ws_send(self._sock, payload, opcode=0xA)
                continue
            if opcode == 0xA:  # pong
                continue
            data += payload
            if fin:
                return bytes(data)


def _open_asr_ws(headers, timeout):
    """向火山 plan 语音识别端点发起 WSS 握手；成功回 (sock, reader)。非 101 或握手异常即抛 _AsrWsError（带原因）。
    openspeech 是国内直连域名（非 openai/anthropic 白名单）→ 走直连、不经代理（与 project_proxy_routing 一致）。"""
    ctx = _ssl_context()  # 与其余出站请求同一份随包证书库：宿主机根证书陈旧时，唯独这一路会握手失败
    raw = socket.create_connection((_ASR_WS_HOST, _ASR_WS_PORT), timeout=timeout)
    try:
        sock = ctx.wrap_socket(raw, server_hostname=_ASR_WS_HOST)
    except Exception:
        try:
            raw.close()
        except Exception:
            pass
        raise
    sock.settimeout(timeout)
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    lines = [
        f"GET {_ASR_WS_PATH} HTTP/1.1",
        f"Host: {_ASR_WS_HOST}",
        "Upgrade: websocket",
        "Connection: Upgrade",
        f"Sec-WebSocket-Key: {key}",
        "Sec-WebSocket-Version: 13",
    ]
    for k, v in headers.items():
        lines.append(f"{k}: {v}")
    sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("utf-8"))
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            break
        buf += chunk
        if len(buf) > 65536:
            break
    head = buf.partition(b"\r\n\r\n")[0]
    text = head.decode("latin-1", "replace")
    rest = buf.partition(b"\r\n\r\n")[2]
    status_line = text.split("\r\n", 1)[0]
    parts = status_line.split(" ")
    code = parts[1] if len(parts) > 1 else "?"
    if " 101 " not in status_line:
        # 鉴权/参数错在升级前就返回——把 X-Api-* / logid 尽量提炼出来
        detail = " ".join(ln for ln in text.split("\r\n")[1:]
                          if ln.lower().startswith("x-api-") or ln.lower().startswith("x-tt-logid"))
        try:
            sock.close()
        except Exception:
            pass
        hint = ""
        if code == "401":
            hint = "（火山没认这把密钥做语音识别。若用的是火山方舟 Agent Plan 专属 API Key：同一把密钥本就能识别，请确认套餐已含豆包语音；若用独立语音技术账号：按 App ID:Access Token 填密钥）"
        raise _AsrWsError(f"火山语音识别握手失败（HTTP {code}）：{status_line.strip()} {detail.strip()}{hint}")
    # 校验 Sec-WebSocket-Accept（对不上说明不是规范 WS 升级）
    accept = base64.b64encode(hashlib.sha1((key + _WS_GUID).encode("ascii")).digest()).decode("ascii")
    if accept.lower() not in text.lower():
        try:
            sock.close()
        except Exception:
            pass
        raise _AsrWsError("火山语音识别握手校验失败（Sec-WebSocket-Accept 不匹配）。")
    return sock, _WsReader(sock, rest)


def _split_audio(data, seg):
    if seg <= 0:
        seg = 6400
    return [data[i:i + seg] for i in range(0, len(data), seg)] or [data]


def _recognize_ws(api_key, audio, timeout):
    """走方舟 Agent Plan 语音识别 WebSocket 端点做一句话转写 → (识别文字(str), 逐句时间轴 segments)。
    先发配置帧(CLIENT_FULL)、再一路发完所有音频段（末段负序列号收尾），最后一路读服务端响应到末包为止、累积识别结果。
    刻意「发完再读」而非「发一段读一段」：nostream 语义是发完统一返回，先读会因服务端还没出结果而干等（避免假死）。
    segments＝末次带文字那帧的 result.utterances[] 逐句时间（火山没给逐句 utterances 时为 []）——与整段文字同源同帧、口径一致。"""
    meta = _wav_meta(audio)
    seg = max(1, meta["channel"] * ((meta["bits"] // 8) or 2) * meta["rate"] // 5)  # ~200ms/段
    headers = _asr_ws_headers(api_key)
    sock, reader = _open_asr_ws(headers, timeout)
    try:
        seq = 1
        _ws_send(sock, _asr_full_request(seq, meta))
        segments = _split_audio(audio, seg)
        for i, s in enumerate(segments):
            seq += 1
            _ws_send(sock, _asr_audio_request(seq, s, i == len(segments) - 1))
        # 发完再读：一路读到末包(is_last)为止，累积识别结果（末次带文字的为准）。
        text = None
        segments: list = []
        final_seen = False
        guard = 0
        while not final_seen and guard < 10000:
            guard += 1
            code, final_seen, obj = _asr_parse_frame(reader.recv_message())
            if code != 0:
                raise _AsrWsError(f"火山语音识别失败（code={code}）：{_extract_asr_err(obj)}")
            t = _extract_asr_text(obj)
            if t:
                text = t
                segments = segments_from_asr_result(obj)  # 与整段文字同源同帧，口径一致
        if text is None:
            # 正常收尾（读到 is_last、code 全 0）但整段没有可转写语音：多是静音/换气/停录尾段——
            # 这是合法的「空结果」而非失败，回空串即可（后端据此 200 回 {text:''}、前端当没听清不弹窗，
            # 用户 2026-07-08「关麦克风后没必要弹失败窗」）。只有没读到收尾包就没词（读满上限仍未 is_last，
            # 链路异常）才当错误抛——真掉线在上面 recv 时已抛 OSError，走不到这里。
            if not final_seen:
                raise _AsrWsError("火山语音识别没有返回文字。")
            return "", []
        return text, segments
    finally:
        try:
            sock.close()
        except Exception:
            pass


def _recognize_both(api_key, audio_b64, timeout):
    """解码音频 base64 → 走 WS 识别内核 → (识别文字(str), 逐句时间轴 segments)。识别失败按原语义抛 RuntimeError。
    recognize / recognize_with_timing 两口共用它，避免解码与错误话术漂移成两套（5g）。"""
    b64 = (audio_b64 or "").strip()
    if "," in b64 and b64.lower().startswith("data:"):
        b64 = b64[b64.index(",") + 1:]
    if not b64:
        raise RuntimeError("没有要识别的音频。")
    try:
        audio = base64.b64decode(b64)
    except Exception as e:
        raise RuntimeError("录音数据读不出来，请重新录一段再试。") from e
    if not audio:
        raise RuntimeError("没有要识别的音频。")
    try:
        return _recognize_ws(api_key, audio, timeout)
    except _AsrWsError as e:
        raise RuntimeError(str(e)) from e
    except (socket.timeout, ssl.SSLError, OSError) as e:
        raise RuntimeError(f"连接火山语音识别失败：{_conn_err(e)}") from e


def recognize(base_url, api_key, model, audio_b64, fmt="wav", timeout=60, user_params=None):
    """火山方舟 Agent Plan 语音识别（doubao-seed-asr-2.0）→ 识别文字(str)。一句话转写、发完统一返回。
    走官方文档给的 plan WebSocket 端点 /api/v3/plan/sauc/bigmodel_nostream——与对话/合成**同一把方舟专属 API Key**即可
    （用户 2026-07-08 真实密钥实测：该端点握手回 101、鉴权通过）。audio_b64＝WAV 录音的 base64（可含 data: 前缀，自动剥）。
    识别不通由上层（后端 /api/chat/asr）在「没配云端识别」时退回本机免费识别（已明确选云端的场景不偷偷唤醒本机）。
    合同：只回 str（cmd_asr 麦克风转文字口用它）；要逐句时间轴走 recognize_with_timing。"""
    return _recognize_both(api_key, audio_b64, timeout)[0]


def recognize_with_timing(base_url, api_key, model, audio_b64, fmt="wav", timeout=60, user_params=None):
    """同 recognize，但除整段文字外再返回逐句时间轴 → (识别文字(str), segments[{start,end,text} 毫秒])。
    专供智能字幕：拿到逐句时间就能排出带时间轴的字幕；火山没给逐句 utterances 时 segments 为 []，
    由上层如实回退整段文字（绝不编造时间）。"""
    return _recognize_both(api_key, audio_b64, timeout)
