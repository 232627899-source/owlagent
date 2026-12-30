# -*- coding: utf-8 -*-
"""
visioncheck —— 看图自检：这条模型线路发过去的图，模型到底收不收得到（2026-09-23）。

病根（用户云端真机：五张图明明发了，AI 两次都说「没看到图片，请补传」）：
  有些线路收到图不报任何错、HTTP 200 照常回话，图却在半路被丢掉了——多见于中转站把某个模型当纯文字模型转发。
  本机实测同一家中转站 17 款模型：glm-5.3 回「看不到图片」、提示词计数里压根没算图；其余都读得出。
  系统原先只认得「按型号名判定的纯文字模型」和「当场 400 拒收图片」两种，这种悄悄丢图的线路一概当成能看图，
  于是模型只能对用户说「没收到图、请重新上传」——用户明明传了，越传越糊涂。

做法：某条线路（服务地址 + 模型名）第一次要带图时，先发一张写着随机三位数的小图，请它只回这个数：
  · 念对了 → 记「看得到」，7 天内不再问（之后照今天的样子直接发图，一个字节都不变）；
  · 明确说看不到 / 两次都念错 → 记「收不到图」，1 天后再复查（中转站随时会改）；
  · 超时 / 出错 / 答非所问 → 拿不准：**照今天的样子直接发图**，绝不因为自检失败就把能力砍掉（铁律 0）。
  记「收不到图」的线路：调用方借链里能看图的模型先把图转成文字，链里没有就如实说明、请用户换模型——
  绝不再让模型叫用户「重新上传」。

Anthropic 官方通道原生识图，不花额度去自检。结论落盘在应用数据根（只记「地址#模型」，不含密钥），
常驻进程重拉也不用再问一遍。自检图是现画的数字，不含任何用户内容。
"""
import base64
import io
import json
import os
import random
import re
import threading
import time

PROBE_WAIT_S = 25          # 调用方最多等多久（到点没结论＝拿不准，照今天的样子发图；自检在后台继续跑、结论照样记下）
_PROBE_HTTP_TIMEOUT_S = 60
_TTL_OK = 7 * 86400
_TTL_BLIND = 86400
_TTL_UNKNOWN = 3600        # 拿不准（答非所问 / 超时出错）只记在内存里 1 小时：别每一轮都白等一次自检，也不落盘
_FILE_NAME = "vision-lines.json"
_SKIP_TYPES = ("anthropic",)
_MEM: dict = {}
_PENDING: dict = {}
_LOCK = threading.Lock()

_SYS = "你是看图测试助手，只按要求作答。"
_USER = ("这张图片里有一个三位数。请只回复这个三位数，不要任何别的字。"
         "如果你没有收到任何图片，只回复：看不到图片")

_FULLWIDTH = str.maketrans("０１２３４５６７８９", "0123456789")
_BLIND_RE = re.compile(
    r"(看不到|看不见|没有看到|没看到|未看到|无法看到|无法查看|不能查看|无法读取|无法识别|没有收到|没收到|未收到|"
    r"没有附|未附|无法打开|没有提供|未提供)[^。！？!?\n]{0,8}(图|照片|附件|image|picture)"
    r"|没有图片|无图片|不支持(图片|识图|视觉|看图)|(纯文本|文字)模型"
    r"|(can(?:no|')t|unable to|not able to|don't|do not|didn't|did not)\s+(see|view|access|receive|open)[^.\n]{0,20}(image|picture|attachment)"
    r"|no (image|picture|attachment)s?\b",
    re.I,
)


def line_key(provider) -> str:
    """线路键＝服务地址#模型名（与 agent 的识图拒收缓存同一口径；不含密钥）。"""
    p = provider if isinstance(provider, dict) else {}
    return f"{(p.get('baseURL') or '').rstrip('/')}#{(p.get('model') or '')}"


def _state_file() -> str:
    """结论落盘位置：应用数据根（与 docimages._media_root 同一优先级：OWLAGENT_DATA_ROOTS 第一个 → OWLAGENT_APP_DATA → ~/.owlagent/app）。"""
    base = ""
    raw = (os.environ.get("OWLAGENT_DATA_ROOTS") or "").strip()
    if raw:
        base = next((p.strip() for p in raw.split(os.pathsep) if p.strip()), "")
    if not base:
        base = (os.environ.get("OWLAGENT_APP_DATA") or "").strip()
    if not base:
        base = os.path.join(os.path.expanduser("~"), ".owlagent", "app")
    return os.path.join(os.path.abspath(base), _FILE_NAME)


def _load_file() -> dict:
    try:
        with open(_state_file(), encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:  # noqa: BLE001 没有 / 坏了＝当作没记过（最坏再问一次）
        return {}


def _fresh(rec, now) -> bool:
    if not isinstance(rec, dict) or rec.get("v") not in ("ok", "blind", "unknown"):
        return False
    ttl = {"ok": _TTL_OK, "blind": _TTL_BLIND}.get(rec["v"], _TTL_UNKNOWN)
    try:
        return now - float(rec.get("at") or 0) < ttl
    except (TypeError, ValueError):
        return False


def cached(provider):
    """已有且没过期的结论："ok" / "blind" / "unknown"（拿不准·只在内存）；没记过或过期 → None。先看内存、再看盘。"""
    key = line_key(provider)
    now = time.time()
    rec = _MEM.get(key)
    if _fresh(rec, now):
        return rec["v"]
    rec = _load_file().get(key)
    if _fresh(rec, now) and rec.get("v") in ("ok", "blind"):
        _MEM[key] = rec
        return rec["v"]
    return None


def remember(provider, verdict) -> None:
    """记下结论：ok / blind 内存一份、盘上合并写一份（原子替换·写不进去也不影响本次）；拿不准只记内存。"""
    if verdict not in ("ok", "blind", "unknown"):
        return
    key = line_key(provider)
    rec = {"v": verdict, "at": time.time()}
    _MEM[key] = rec
    if verdict == "unknown":
        return
    path = _state_file()
    try:
        with _LOCK:
            d = _load_file()
            d[key] = rec
            os.makedirs(os.path.dirname(path), exist_ok=True)
            tmp = "%s.tmp-%d-%d" % (path, os.getpid(), int(time.time() * 1000))
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(d, f, ensure_ascii=False, indent=1)
            os.replace(tmp, path)
    except Exception:  # noqa: BLE001 落盘失败只是下次再问一遍
        pass


def forget(provider=None) -> None:
    """清掉内存里的结论（provider=None 全清）——测试 / 换线后重验用；盘上的按过期规则自然失效。"""
    if provider is None:
        _MEM.clear()
    else:
        _MEM.pop(line_key(provider), None)


def looks_blind_reply(text, short_only=False) -> bool:
    """这段回复是不是在说「我没收到 / 看不到图」。short_only：只认短回复（借来的图片描述动辄几百字，
    里头偶尔出现「没有提供图例」这类正常说法，长文一律不当成「看不到」，免得误伤一段好好的描述）。"""
    t = re.sub(r"<think>[\s\S]*?</think>", "", str(text or ""), flags=re.I).strip()
    if short_only and len(t) > 120:
        return False
    return bool(_BLIND_RE.search(t))


def classify(reply, number) -> str:
    """判一次自检回复：念对了 ok；明说看不到 blind；念成别的三位数 wrong；其余 unknown（拿不准）。"""
    t = re.sub(r"<think>[\s\S]*?(</think>|$)", "", str(reply or ""), flags=re.I).translate(_FULLWIDTH)
    if not t.strip():
        return "unknown"
    compact = re.sub(r"[\s,，、]", "", t)
    if str(number) in compact:
        return "ok"
    if looks_blind_reply(t):
        return "blind"
    if any(len(n) == 3 and n != str(number) for n in re.findall(r"\d+", t)):
        return "wrong"
    return "unknown"


def probe_image(number) -> str:
    """现画一张写着三位数的小图（白底黑字、字够大），返回 PNG data URL。"""
    from PIL import Image, ImageDraw, ImageFont

    im = Image.new("RGB", (320, 160), (255, 255, 255))
    d = ImageDraw.Draw(im)
    try:
        font = ImageFont.load_default(size=104)
        d.text((160, 80), str(number), fill=(0, 0, 0), font=font, anchor="mm")
    except Exception:  # noqa: BLE001 没有矢量字体（极老的 Pillow）→ 退回七段数码管笔画，照样一眼认得出
        _seven_seg(d, str(number))
    d.rectangle([2, 2, 317, 157], outline=(0, 0, 0), width=3)
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


_SEGS = {"0": "abcdef", "1": "bc", "2": "abged", "3": "abgcd", "4": "fgbc", "5": "afgcd",
         "6": "afgedc", "7": "abc", "8": "abcdefg", "9": "abcdfg"}


def _seven_seg(d, s) -> None:
    w, h, th, gap, x0, y0 = 56, 104, 12, 30, 40, 28
    for k, ch in enumerate(s):
        x = x0 + k * (w + gap)
        box = {"a": (x, y0, x + w, y0 + th), "b": (x + w - th, y0, x + w, y0 + h // 2),
               "c": (x + w - th, y0 + h // 2, x + w, y0 + h), "d": (x, y0 + h - th, x + w, y0 + h),
               "e": (x, y0 + h // 2, x + th, y0 + h), "f": (x, y0, x + th, y0 + h // 2),
               "g": (x, y0 + h // 2 - th // 2, x + w, y0 + h // 2 + th // 2)}
        for seg in _SEGS.get(ch, ""):
            d.rectangle(box[seg], fill=(0, 0, 0))


def _ask(provider, number) -> str:
    """真问一次（沿用 digest 的看图调用：各条协议都认、带墙钟硬超时）。HTTP 当场拒收图片也算「收不到图」。"""
    from . import digest

    try:
        out = digest._vision_complete(provider, _SYS, _USER, [probe_image(number)], _PROBE_HTTP_TIMEOUT_S)
    except Exception as e:  # noqa: BLE001
        from .net import consuming_http_error
        with consuming_http_error(e):
            body = getattr(e, "_body_text", None)
            if not isinstance(body, str):
                try:
                    body = e.read().decode("utf-8", "replace") if hasattr(e, "read") else ""
                except Exception:  # noqa: BLE001
                    body = ""
        try:
            from .agentshape import _is_vision_reject
            if getattr(e, "code", 0) == 400 and _is_vision_reject(body):
                return "blind"
        except Exception:  # noqa: BLE001
            pass
        return "unknown"
    return classify(out, number)


def probe(provider) -> str:
    """跑一次自检并记下结论。念错一次再换个数问一遍：两次都错＝收不到图（看得到图的模型不会把大字念错两次）。"""
    n1 = random.randint(100, 999)
    v = _ask(provider, n1)
    if v == "wrong":
        n2 = random.choice([n for n in range(100, 1000) if n != n1])
        v2 = _ask(provider, n2)
        v = "blind" if v2 == "wrong" else v2
    remember(provider, v)
    return v


def needs_check(provider) -> bool:
    """这条线路要不要自检：有地址有模型、不是 Anthropic 官方通道；OWLAGENT_VISION_CHECK=0 整体关掉（引擎单测套件默认关——
    单测里的线路都是假的，绝不让套件真往外发自检请求；专门测自检的用例自己打开）。"""
    if (os.environ.get("OWLAGENT_VISION_CHECK") or "").strip() == "0":
        return False
    p = provider if isinstance(provider, dict) else {}
    return bool(p.get("baseURL") and p.get("model")) and (p.get("type") or "") not in _SKIP_TYPES


def check(provider, allow_probe=True, wait_s=None, status_cb=None) -> str:
    """这条线路看不看得到图："ok" / "blind" / "unknown"（拿不准＝照今天的样子发图）。

    有结论直接用；没有且 allow_probe → 后台起一次自检、最多等 wait_s 秒（同一条线路同时只问一次）；
    等不到就先回 "unknown"——自检在后台继续跑，结论记下来给下一轮用。"""
    if not needs_check(provider):
        return "ok"
    v = cached(provider)
    if v:
        return v  # 含内存里的「拿不准」（1 小时内不再白等一次自检）
    if not allow_probe:
        return "unknown"
    key = line_key(provider)
    with _LOCK:
        ev = _PENDING.get(key)
        started = ev is None
        if started:
            ev = threading.Event()
            _PENDING[key] = ev
    if started:
        if status_cb:
            try:
                status_cb("先确认「%s」这条线路能不能收到图片（每条线路只查一次，几秒钟）…" % (provider.get("model") or "当前模型"))
            except Exception:  # noqa: BLE001
                pass

        def _run():
            try:
                probe(provider)
            except Exception:  # noqa: BLE001 自检自身出错＝拿不准，照今天的样子发图
                pass
            finally:
                with _LOCK:
                    _PENDING.pop(key, None)
                ev.set()

        threading.Thread(target=_run, name="visioncheck", daemon=True).start()
    ev.wait(PROBE_WAIT_S if wait_s is None else max(0.0, float(wait_s)))
    return cached(provider) or "unknown"


def is_blind(provider, allow_probe=True, status_cb=None) -> bool:
    """确认过「这条线路收不到图」才回 True；拿不准一律 False（照今天的样子发图）。"""
    try:
        return check(provider, allow_probe=allow_probe, status_cb=status_cb) == "blind"
    except Exception:  # noqa: BLE001
        return False
