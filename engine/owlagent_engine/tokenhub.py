"""TokenHub 兼容接口。只在已选择的接入地址和支持的精确型号上启用。"""
import json
import re
import urllib.parse
import urllib.request
from .net import build_opener, close_http_error


def is_gateway(base_url):
    host = (urllib.parse.urlsplit(base_url or "").hostname or "").lower()
    return host == "zzq.si" or host.endswith(".zzq.si") or host == "tokenhub.tencentmaas.com"


def supports(base_url, model, role):
    if not model or not is_gateway(base_url):
        return False
    name = model.lower()
    if role == "voice":
        return bool(re.fullmatch(r"minimax-speech-(?:02|2\.[68])-(?:hd|turbo)", name))
    if role == "asr":
        return name == "wand-asr-v1"
    return role == "music" and name in ("minimax-music-v2.6", "minimax-music-v3.0", "mureka-music-v9", "mureka-music-v9.5")


def recognize(base_url, key, model, audio_b64, fmt="wav"):
    if not supports(base_url, model, "asr"):
        raise ValueError("没有可用的云端转写接口。")
    audio = audio_b64.split(",", 1)[-1].strip()
    if not audio or len(audio) > 100 * 1024 * 1024:
        raise ValueError("音频为空或超过 75 MB，请分段识别。")
    url = base_url.rstrip("/") + "/wand/asrproxy/sync_transcribe"
    body = {"model": model, "data": audio, "voice_encode_format": fmt}
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "Authorization": "Bearer " + (key or "")})
    try:
        with build_opener(url).open(req, timeout=90) as resp:
            payload = json.loads(resp.read(4 * 1024 * 1024))
    except (OSError, ValueError) as exc:
        close_http_error(exc)
        raise RuntimeError("语音识别服务未返回有效结果，请检查连接与转写权限。") from exc
    output = payload.get("output") if isinstance(payload, dict) else None
    if not isinstance(output, dict) or not isinstance(output.get("text"), str) or not output["text"].strip():
        raise RuntimeError("语音识别结果中缺少文字。")
    return output["text"].strip()
