"""音乐 / 歌曲生成：MiniMax（海螺）music_generation 接口。

净室原创实现：标准库 urllib，零外部依赖。

MiniMax 音乐接口与 OpenAI **完全不是一套**：
  端点  POST /v1/music_generation
  请求  {model:"music-3.0", prompt:<风格/情绪/场景描述>, lyrics:<歌词，1~3500 字>,
         audio_setting:{sample_rate,bitrate,format}, output_format:"hex"}
  返回  {data:{audio:<十六进制编码的 mp3 字符串>}, base_resp:{status_code,status_msg}}
  关键坑：HTTP 200 也可能是业务错误，真正的成败在 base_resp.status_code（0=成功，非 0 才是鉴权/余额/参数错）；
         音频不是 base64 而是 **hex 串**（bytes.fromhex() 还原成 mp3 字节）。

调用通道与凭据由后端在 payload.musicGen 下发（同 imageGen / videoGen 那套），cli 注入 set_music_gen。
"""

import base64
import json
import random
import time
import urllib.parse
from . import tokenhub
import urllib.request
import urllib.error

from .net import build_opener, close_http_error, consuming_http_error, is_safe_url, safe_web_opener

# 生成的音频整段读进内存再 base64 回传——给"读多少字节"封顶，防超大/异常响应把内存撑爆。
# 100MB 对几分钟的歌曲远远够用（绝不误拦正常出曲），纯防失控膨胀（同视频/抓网页设上限那条规矩）。
_MUSIC_MAX = 100 * (1 << 20)


def _is_minimax(base_url):
    host = (urllib.parse.urlsplit(base_url or "").hostname or "").lower()
    return any(host == root or host.endswith("." + root) for root in ("minimaxi.com", "minimax.io", "minimax.cn"))


def _minimax_music_url(base_url):
    """把用户填的接入地址（预设 .../v1、或手填到 .../v1/music_generation、或只到根域名）统一成正确的音乐端点。"""
    b = (base_url or "").rstrip("/")
    if b.endswith("/music_generation"):
        b = b[: -len("/music_generation")]
    b = b.rstrip("/")
    if b.endswith("/v1"):
        return b + "/music_generation"
    return b + "/v1/music_generation"


def _minimax_model(model):
    """不把错误配置偷偷改成另一个付费型号。"""
    m = (model or "").strip()
    if m.lower() == "music-1.5":
        raise RuntimeError("MiniMax 已停止提供此音乐版本，请在「模型配置 → 声音 → 音乐」中重新选择。")
    if not m.lower().startswith("music-") or m.lower() == "music-cover":
        raise RuntimeError("需要可以从文字生成音乐的 MiniMax 型号，请在模型配置中重新选择。")
    return m


def _err_msg(e):
    """提炼接口错误正文里的 message。"""
    try:
        detail = e.read().decode("utf-8", "replace")
    except Exception:
        detail = ""
    try:
        j = json.loads(detail)
        return (j.get("error") or {}).get("message") or j.get("message") or detail
    except Exception:
        return detail


def _post_json(url, api_key, body, timeout):
    """发 POST 取回 JSON：限流时退避，提交结果不确定时不重复生成，把接口错误正文提炼成中文 RuntimeError。"""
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
            if e.code == 429 and not last:
                close_http_error(e)
                time.sleep(min((2 ** attempt) + random.uniform(0, 1.5), 20))
                continue
            with consuming_http_error(e):
                if e.code == 410:
                    raise RuntimeError("MiniMax 已停止提供此音乐版本，请在模型配置中重新选择。") from e
                raise RuntimeError(f"音乐接口 {e.code}：{(_err_msg(e) or e.reason)[:300]}") from e
        except (OSError, ValueError) as e:
            raise RuntimeError("无法确认音乐任务的提交结果，请先查看服务商记录，避免重复生成。") from e
    return None


def _extract_minimax_audio(obj):
    """解析 MiniMax 音乐返回：先看 base_resp 判真成败（HTTP 200 也可能是失败），再取 data.audio（hex 串）→ mp3 字节。"""
    o = obj or {}
    br = o.get("base_resp") or {}
    code = br.get("status_code")
    if code not in (0, None):
        raise RuntimeError(f"MiniMax 音乐接口错误 {code}：{(br.get('status_msg') or '未知错误')[:200]}")
    data = o.get("data") or {}
    audio = data.get("audio")
    if not audio:
        # 有的返回把音频放到顶层 url（output_format=url 时）
        url = data.get("audio_url") or o.get("audio_url")
        if url:
            return {"url": url}
        raise RuntimeError("音乐已请求成功但接口未返回音频数据，请稍后重试。")
    # data.audio 是十六进制编码的 mp3 字符串
    try:
        raw = bytes.fromhex(audio)
    except ValueError:
        # 万一某些版本回的是 base64（而非 hex），兜底按 base64 解
        try:
            raw = base64.b64decode(audio)
        except Exception as ex:
            raise RuntimeError("音乐数据解码失败（既不是 hex 也不是 base64）。") from ex
    if not raw:
        raise RuntimeError("音乐生成为空，请稍后重试。")
    if len(raw) > _MUSIC_MAX:
        raise RuntimeError("生成的音频过大（超出 %d MB 上限），已停止。" % (_MUSIC_MAX >> 20))
    return {"b64": base64.b64encode(raw).decode("ascii"), "mime": "audio/mpeg", "ext": "mp3"}


def _minimax_generate_music(base_url, api_key, model, prompt, lyrics="", instrumental=False, timeout=300):
    """MiniMax（海螺）音乐 / 歌曲生成：走 /v1/music_generation，请求/返回都按 MiniMax 自家协议。
    lyrics 给了＝带词唱的歌曲；instrumental=True 或没词＝纯音乐（伴奏）。返回 {b64,mime,ext} 或 {url}。"""
    gateway = tokenhub.supports(base_url, model, "music")
    url = base_url.rstrip("/") + "/wand/minimax-music/generation" if gateway else _minimax_music_url(base_url)
    body = {
        "model": model if gateway else _minimax_model(model),
        "prompt": (prompt or "").strip() or "温暖、流行、抒情",
        "audio_setting": {"sample_rate": 44100, "bitrate": 256000, "format": "mp3"},
        "output_format": "hex",  # 直接拿字节落盘，不依赖会过期的临时 url
    }
    lyr = (lyrics or "").strip()
    if instrumental or not lyr:
        body["is_instrumental"] = True       # 纯音乐 / 伴奏（无词）
    else:
        body["lyrics"] = lyr
    obj = _post_json(url, api_key, body, timeout)
    res = _extract_minimax_audio(obj)
    # 若接口返回的是临时 url（output_format 被服务端改判时），趁早下载字节落盘，避免过期丢曲。
    # 2026-09-01：下载独立重试（与灵刻同族）——网络抖动不该让已生成的曲子作废；重试用尽抛 MediaDownloadError（绝不重新生成）。
    if "url" in res and "b64" not in res:
        u = res["url"]
        from .lingke import _download_with_retry
        data = _download_with_retry(u, _MUSIC_MAX, "音频")
        return {"b64": base64.b64encode(data).decode("ascii"), "mime": "audio/mpeg", "ext": "mp3"}
    return res


def generate_music(base_url, api_key, model, prompt, lyrics="", instrumental=False, timeout=300, on_progress=None, user_params=None):
    """生成音乐 / 歌曲，返回 {"b64": <mp3 base64>, "mime": "audio/mpeg", "ext": "mp3"}（或 {"url"}）。
    目前接入 MiniMax（海螺）与灵刻（lk888/lk666）；其它厂商各有自家协议，待逐家接入——不认的地址如实抛错，绝不假装。
    user_params＝用户在「参数配置」里为该灵刻模型选的参数（仅灵刻走统一端点时用；MiniMax 路径忽略）。"""
    # 灵刻（lk888/lk666）统一媒体端点出曲——只在这家的接入地址改走 lingke 适配器（守零回归：非灵刻地址行为不变）。
    from . import lingke as _lingke
    if _lingke.is_lingke(base_url):
        return _lingke.generate_music(base_url, api_key, model, prompt, lyrics=lyrics, instrumental=instrumental, on_progress=on_progress, user_params=user_params)
    if tokenhub.supports(base_url, model, "music") and model.lower().startswith("mureka-"):
        from .lingke import _download_with_retry
        action = "instrumental-generation" if instrumental or not lyrics.strip() else "generation"
        body = {"model": model, "prompt": prompt.strip(), "n": 1}
        if action == "generation":
            body["lyrics"] = lyrics.strip()
        if len(body["prompt"]) > 1024 or len(body.get("lyrics", "")) > 5000:
            raise ValueError("Mureka 提示词不能超过 1024 字，歌词不能超过 5000 字。")
        result = _post_json(base_url.rstrip("/") + "/wand/mureka-music/" + action, api_key, body, timeout)
        choices = result.get("choices") or []
        if result.get("status") != "succeeded" or not choices or not choices[0].get("url"):
            raise RuntimeError("Mureka 未返回可下载的音乐，请先查看任务记录，避免重复生成。")
        raw = _download_with_retry(choices[0]["url"], _MUSIC_MAX, "音频")
        return {"b64": base64.b64encode(raw).decode("ascii"), "mime": "audio/mpeg", "ext": "mp3"}
    if _is_minimax(base_url) or tokenhub.supports(base_url, model, "music"):
        return _minimax_generate_music(base_url, api_key, model, prompt, lyrics, instrumental, timeout)
    raise RuntimeError(provider_refusal(base_url, model))


def provider_refusal(base_url, model=None):
    """这家的音乐接口接没接通——纯本地判断、零网络（2026-09-26·自检 F-24）：没接通 → 原因与出路；接通了 → 空串。
    真调与试运行同一把尺（试运行照写成「真调会被拒」，绝不出现试运行说能做、真调却被拒）。"""
    from . import lingke as _lingke
    if _lingke.is_lingke(base_url) or _is_minimax(base_url) or tokenhub.supports(base_url, model, "music"):
        return ""
    return ("当前音乐生成只接通了 MiniMax（海螺）与灵刻（lk888/lk666）。你配置的这个服务商的音乐接口还没接入——"
            "请在「模型 → 声音 → 音乐生成」里改用 MiniMax 音乐模型（如 music-3.0）、或灵刻的音乐模型（如 suno-v4.5 / music-2.5+）再试。")
