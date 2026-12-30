# -*- coding: utf-8 -*-
"""媒体生成工具族（2026-08-22 从 tools.py 等价拆出·方案 4.10/7.7）：
make_image/make_video/make_3d/make_music/make_speech + propose_plans + 素材台账/精灵图/水印LOGO二维码合成等 26 块整块平移。
另有本地音视频源文件 tool_probe_media/tool_trim_video：真实 FFprobe 读取、FFmpeg 裁剪与成品读回验证。
★ 状态口径：族内对 tools.py 可变全局/共享函数的读取一律经 `_t.`（from . import tools）运行期读取——
  setter 仍写 tools.py 一处，本模块永远读到最新值（绝不 import 时绑定快照）。
  tools.py 在**文件尾部** from .mediatools import ... 原样再导出（尾部导入避开环形：本模块顶层 import tools 时 tools 已在 sys.modules，
  所有 _t.X 都在调用时才读，彼时 tools 已初始化完毕）。
"""
import base64
import json
import errno
import os
import re
import shutil
import socket
import ssl
import threading
import time
import urllib.parse
import urllib.request

from .mediaassets import (  # noqa: F401  原样再导出（保持 mediatools/tools.XXX 访问面不变·2026-08-27 拆出）——
    _project_root, _split_multi_sprite, _maybe_cutout_sprite,          # 必须在 from . import tools **之前**（tools 加载时就要
    _assets_manifest, _asset_ledger_record, _asset_ledger_map,          # from mediatools 拿这些名字；mediaassets 对 tools 是**函数内惰性**依赖（顶层引入会成环·直 import 本模块必炸）
    _asset_class_subdir, _auto_save_assets_to_project, _ASSET_SEQ,
    alpha_used, image_has_alpha,                                        # 透明背景出图（2026-09-19）：核对真透明 / 合成时保住透明
)

from . import fsafety  # noqa: F401  （族内已改 _t. 前缀的名字除外·这两个模块级引用保持直读：纯函数模块无状态）
from . import brandstyle  # noqa: F401


def _coding_assets_turn():
    """这一轮是不是在给编程项目做素材（编程计划还没做完）：素材不套品牌风格、不加 LOGO、不叠默认画风。
    只认编程计划——办公计划（写方案、做 PPT 顺带出图）里做海报照样套品牌（2026-09-27 自检深挖·会话日志：计划 08-14 起不止编程在用，
    办公计划一挂，品牌海报就丢了品牌规范和 LOGO）。"""
    return bool(_t._CODING_PLAN) and _t._PLAN_KIND == "coding" and any(s.get("status") in ("doing", "pending") for s in _t._CODING_PLAN)


def _friendly_image_error(e):
    """把生图接口的技术报错翻成给人看的中文+可行动指引（铁律：输出给人看，不甩英文/状态码）。"""
    s = str(e)
    low = s.lower()
    # 成品已生成但下载失败（2026-08-31 云端真机）：消息本身已带人话+成品地址，原样转述（别走兜底截断把地址截丢）。
    try:
        from .lingke import MediaDownloadError as _MDE
        if isinstance(e, _MDE):
            return "图片其实已经生成好了，只是下载回来时网络一直不通（已自动重试多次，绝不是重复生成）。\n" + s
    except ImportError:  # 兜底按类型名认
        if type(e).__name__ == "MediaDownloadError":
            return "图片其实已经生成好了，只是下载回来时网络一直不通（已自动重试多次，绝不是重复生成）。\n" + s
    # 被内容审核拦下（2026-09-27 自检深挖·会话日志：「请求被安全系统拦截，内容违反安全策略」却回「稍后重试 / 检查配置」——原样重试照样被拦）
    if any(k in s for k in ("安全系统", "安全策略", "内容违反", "内容安全", "违规", "敏感内容", "审核未通过")) or any(
        k in low for k in ("content policy", "content_policy", "moderation", "safety system", "safety_violation", "inappropriate", "flagged")
    ):
        return ("这次没画成：描述被生图服务的内容审核拦下了（不是网络或配置问题，原样重试也会被拦）。"
                "把可能被判违规的说法换一换再生成——人物外貌与着装、真实品牌与名人、血腥暴力这类词最常见；需要时告诉用户换了哪些词。")
    if "401" in s or "ak/sk" in low or ("key" in low and ("invalid" in low or "missing" in low)):
        return "这次没画成：生图模型的密钥无效或没有生图权限。请到「模型 → 生图」里检查 / 重新配置生图模型的 Key 再试。"
    if (
        "quota" in low or "额度" in s or "exceeded" in low or "insufficient" in low
        or "too many request" in low or ("rate" in low and "limit" in low)
        or "usage_limit" in low or "usage limit" in low or "429" in s  # 上游 "usage limit reached"（额度用尽）· 429 限流
        or ("out of" in low and ("message" in low or "credit" in low or "token" in low))  # 上游 "out of ... messages/credits"
        or "用尽" in s or "用完" in s or "余额" in s
    ):
        return "这次没画成：生图额度用完了或被限流。过一会儿再试，或在「模型 → 生图」里换一个生图模型。"
    if "timeout" in low or "超时" in s or "timed out" in low:
        return "这次画图等太久超时了。请再画一次（网络慢或模型繁忙时偶发）。"
    if "size" in low or "pixel" in low or "尺寸" in s:
        return "这次没画成：所选尺寸不被生图模型支持。换个尺寸、或留空用默认高清再试。"
    if "404" in s or "not found" in low:
        return "这次没画成：生图接口地址不对（可能模型或服务商配置有误）。请到「模型 → 生图」里检查一下。"
    # 兜底：仍给人话前缀 + 截断的技术细节（供进阶排查）
    return "这次没画成（生图服务出错）。请稍后重试；若一直不行，到「模型 → 生图」检查配置。详情：" + s[:160]


def _gen_with_transient_retry(make_call, on_status=None, _sleep=None):
    """生图调用的**瞬时网络错误外层重试**外壳（共 3 次尝试 = 1 首发 + 2 重试，每次间指数退避）。

    用户 2026-07-25 真机（工业温度计「再设计10张海报」只出 1 张就停）：gpt-image-2 上游
    『Remote end closed connection without response』瞬时抖动，内层 _run_image_gen/_open_images_request
    各自已有 4-6 次内部重试，但偶发整段服务端持续断连、内层用尽仍败——外层再退避几秒重连一次，多数能 ride out。

    make_call()：实际的生图调用（无参、返图列表或抛错）。
    on_status(text)：可选的进度回调（重试时发"正在重试..."进度让用户不干等）。
    _sleep：单测注入用（生产用 time.sleep）。

    返回：make_call() 的返回值（images 列表 / None）。
    抛出：非瞬时错（密钥/额度/参数错）→ 第一次就抛、绝不重试；瞬时错重试用尽 → 抛最后一次的异常
         （上层走 _friendly_image_error 翻友好中文，绝不甩英文）。

    纯逻辑（仅依赖 _is_transient_image_error），便于门禁单测：sleep 可注入、make_call 可序列化预设。"""
    _TRANSIENT_RETRIES = 2  # 首发 + 2 次 = 总共 3 次外层尝试（叠加内层 4-6 次共 12-18 次，最坏等 ~30s）
    _TRANSIENT_BACKOFF = (2.0, 5.0)  # 第 1/2 次重试前等几秒（给服务端恢复时间）
    sleep = _sleep if _sleep is not None else time.sleep
    last_err: Exception | None = None
    for attempt in range(_TRANSIENT_RETRIES + 1):
        try:
            return make_call()
        except Exception as e:  # noqa: BLE001
            last_err = e
            is_last = attempt >= _TRANSIENT_RETRIES
            if not _is_transient_image_error(e):
                raise  # 非瞬时错（密钥/额度/参数）→ 一次就抛，重试无意义
            if is_last:
                raise  # 瞬时错重试用尽 → 抛出（上层走 _friendly_image_error）
            if on_status:
                try:
                    on_status(f"生图服务瞬时不稳（{type(e).__name__}），正在自动重试第 {attempt + 1}/{_TRANSIENT_RETRIES} 次…")
                except Exception:  # noqa: BLE001 进度回调失败绝不影响重试
                    pass
            sleep(_TRANSIENT_BACKOFF[attempt])
    raise last_err  # 不会到这（循环内必 return 或 raise）；保险兜底


# 网络层的错误码：同一种错在各系统上号码不同（连接被重置：Linux 104、macOS 54、Windows 10054），
# 所以既按名字取当前系统的，也保留原先写死的那几个（错误可能是别处转述过来的）。
_NET_ERRNOS = {104, 110, 113, 10051, 10053, 10054, 10060, 10061, 10065} | {
    getattr(errno, name) for name in ("ECONNRESET", "ECONNABORTED", "ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "EHOSTDOWN", "EPIPE")
    if hasattr(errno, name)}


def _is_transient_image_error(e) -> bool:
    """识别生图服务的**瞬时网络错误**——这类错重试就有可能救回，tool_make_image 应自动重试而不是一次就告诉用户失败。

    命中（任一即 True，按"是网络抖动、不是配置/额度/参数错"取）：
      · 异常类型是 ConnectionError / ConnectionResetError / ConnectionAbortedError / ConnectionRefusedError /
        TimeoutError / ssl.SSLError / socket.timeout；
      · OSError 且 errno 属网络层（ECONNRESET=104 / ECONNABORTED=10053 / ECONNREFUSED=10061 /
        ETIMEDOUT=110 / EHOSTUNREACH=113）—— 纯文件 IO 错（ENOENT 等）不命中；
      · 错误文本含『Remote end closed』『connection reset』『connection aborted』『connection refused』
        『broken pipe』『timed out』『timeout』『urlopen error』『ssl: 』『incomplete chunked transfer』等关键词；
      · urllib HTTPError 且 5xx（502/503/504）—— 服务器临时不可用。

    刻意**不命中**（重试也救不回来，应直接走 _friendly_image_error）：
      · 401/403/404（鉴权/不存在）—— 业务错
      · 429/quota/limit/exceeded/insufficient —— 限流（重试更糟）
      · size/pixel/尺寸 —— 参数错
      · invalid key —— 密钥无效

    纯函数、便于门禁单测（test_image_transient_retry）。
    """
    # 0) 成品已生成、只是下载失败（用户 2026-08-31 云端真机：中转站图已做好却被当生成失败重复生图）——
    #    下载层 _download_with_retry 已自带重试；到这里**绝不重新发起生成**（不重复花钱、不白做工）。
    try:
        from .lingke import MediaDownloadError as _MDE
        if isinstance(e, _MDE):
            return False
    except ImportError:  # 理论不到（lingke 是引擎自带模块）；兜底按类型名认
        if type(e).__name__ == "MediaDownloadError":
            return False
    # 1) 异常类型层（最准）
    if isinstance(e, (ConnectionError, ConnectionResetError, ConnectionAbortedError,
                      ConnectionRefusedError, TimeoutError, ssl.SSLError, socket.timeout)):
        return True
    # OSError 含 errno：仅认网络层 errno（不把"文件不存在"等错当瞬时网络错）
    if isinstance(e, OSError) and not isinstance(e, urllib.error.HTTPError):
        if getattr(e, "errno", None) in _NET_ERRNOS:
            return True
    # 2) HTTPError 5xx（服务器临时不可用，重试可能救回）
    if isinstance(e, urllib.error.HTTPError) and 500 <= getattr(e, "code", 0) < 600:
        return True
    # 3) 错误文本层（异常被翻译/上游重抛成 string 后仍可识别）
    s = str(e).lower()
    if any(p in s for p in (
        "remote end closed", "connection reset", "connection aborted",
        "connection refused", "broken pipe", "timed out", "timeout",
        "urlopen error", "ssl: ", "sslerror", "incomplete chunked transfer",
        "errno 104", "errno 110", "errno 113", "no route to host", "network is unreachable", "host is down",
    )):
        return True
    return False


def _encode_composited(img):
    """合成完出图（贴 LOGO / 二维码 / 水印三处共用）：原图带透明底就存 PNG、保住透明（2026-09-19 透明背景出图）；
    不带透明的照旧 JPEG（与原来同一条路、一个字节不差）。"""
    import io as _io

    out = _io.BytesIO()
    if alpha_used(img):
        img.save(out, "PNG")
    else:
        img.convert("RGB").save(out, "JPEG", quality=92)
    return base64.b64encode(out.getvalue()).decode("ascii")


def _composite_logo_b64(image_b64, logo_bytes):
    """把用户上传的真 LOGO **等比缩放后合成贴到图左上角**（绝不拉伸变形）——用户 2026-06-15：
    海报里的 LOGO 不该让生图模型现画（会变形），而应把真 LOGO 原图贴上，跟 PPT 封面放 LOGO 一个道理，
    这样无论用哪个生图模型（火山方舟/中转站…）LOGO 都不变形。缺 PIL / 解码失败 / 合成失败 → 返回原图 b64，绝不丢图。"""
    try:
        if not (image_b64 and logo_bytes):
            return image_b64
        import io as _io

        from PIL import Image

        base = Image.open(_io.BytesIO(base64.b64decode(image_b64))).convert("RGBA")
        logo = Image.open(_io.BytesIO(logo_bytes))
        logo = logo.convert("RGBA") if logo.mode != "RGBA" else logo
        W, H = base.size
        tw = max(1, int(W * 0.18))                      # LOGO 宽约占图宽 18%
        scale = tw / logo.width
        th = max(1, int(logo.height * scale))
        mh = max(1, int(H * 0.12))                      # 高度上限，竖版/横版都兜住
        if th > mh:
            scale = mh / logo.height
            tw, th = max(1, int(logo.width * scale)), mh
        logo = logo.resize((tw, th), Image.LANCZOS)     # 等比缩放，绝不变形
        base.alpha_composite(logo, (max(1, int(W * 0.045)), max(1, int(H * 0.03))))  # 贴左上角（距边约 4.5%/3%），像品牌标识、不占大片空白
        return _encode_composited(base)
    except Exception:  # noqa: BLE001 合成失败绝不丢图
        return image_b64


def _composite_watermark_b64(image_b64, wm):
    """来源水印（模块 E·§7.5）：把一行浅色半透明文字叠到图上指定角（出图时作半透明文字层）。
    与品牌主题相互独立、默认关；wm＝{text,position,opacity}（brandstyle.watermark 已规整过）。
    为兼容深/浅底图，白字配一圈淡描边、整体按 opacity 半透明；复用既有 CJK 字体解析(pdfgen._find_font)避免中文方框。
    缺 PIL / 解码失败 / 合成失败 → 返回原图 b64，绝不丢图（与 LOGO/二维码合成同一兜底原则）。"""
    try:
        if not (image_b64 and isinstance(wm, dict)):
            return image_b64
        text = (wm.get("text") or "").strip()
        if not text:
            return image_b64
        import io as _io

        from PIL import Image, ImageDraw, ImageFont

        base = Image.open(_io.BytesIO(base64.b64decode(image_b64))).convert("RGBA")
        W, H = base.size
        fs = max(14, min(64, int(min(W, H) * 0.035)))   # 字号随图自适应，夹在合理区间
        try:
            from .pdfgen import _find_font

            fp = _find_font(False)
            font = ImageFont.truetype(fp, fs) if fp else ImageFont.load_default()
        except Exception:  # noqa: BLE001 取字体失败退默认字体（西文/数字至少不缺）
            font = ImageFont.load_default()
        try:
            op = float(wm.get("opacity") or 0.12)
        except (TypeError, ValueError):
            op = 0.12
        op = min(0.6, max(0.04, op))
        a = int(round(op * 255))
        sw = max(1, fs // 24)                            # 淡描边宽度
        layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        try:
            bb = d.textbbox((0, 0), text, font=font, stroke_width=sw)
            tw, th = bb[2] - bb[0], bb[3] - bb[1]
            ox, oy = bb[0], bb[1]                        # textbbox 可能带负起点偏移，摆放时扣掉
        except Exception:  # noqa: BLE001 老版 PIL 无 textbbox 时退估算
            tw, th, ox, oy = int(d.textlength(text, font=font)), fs, 0, 0
        m = max(6, int(min(W, H) * 0.025))              # 距边距
        pos = wm.get("position") or "br"
        if pos == "tl":
            x, y = m, m
        elif pos == "tr":
            x, y = W - tw - m, m
        elif pos == "bl":
            x, y = m, H - th - m
        elif pos == "center":
            x, y = (W - tw) // 2, (H - th) // 2
        else:                                           # br（默认）
            x, y = W - tw - m, H - th - m
        d.text((x - ox, y - oy), text, font=font, fill=(255, 255, 255, a),
               stroke_width=sw, stroke_fill=(0, 0, 0, max(40, a // 2)))
        merged = Image.alpha_composite(base, layer)
        return _encode_composited(merged)
    except Exception:  # noqa: BLE001 合成失败绝不丢图
        return image_b64


def _make_qr_png_bytes(data):
    """把用户给的**链接／公众号／微信号／收款链接／任意文本**生成一张**真·可扫**二维码 PNG 字节
    （用户 2026-06-22：用户给了二维码信息就得设计进去——多数人手里是个链接而不是现成二维码图）。
    用 qrcode 库（与 PIL 一样按环境可选依赖，缺了就优雅降级）；中等容错，海报印刷/屏摄都稳。
    缺 qrcode/PIL 或生成失败 → 返回 None（**绝不假装、绝不返回假图**，由调用方如实告知用户）。"""
    try:
        data = (data or "").strip()
        if not data:
            return None
        import io as _io

        import qrcode

        q = qrcode.QRCode(
            error_correction=qrcode.constants.ERROR_CORRECT_M,  # 中等容错（约 15%），海报够稳又不太密
            border=2,        # 自带最少安全边；合成时白卡还会再加一圈
            box_size=10,     # 源分辨率给足，缩放后清晰
        )
        q.add_data(data)
        q.make(fit=True)
        img = q.make_image(fill_color="black", back_color="white").convert("RGB")
        out = _io.BytesIO()
        img.save(out, "PNG")
        return out.getvalue()
    except Exception:  # noqa: BLE001 缺库/编码失败都不崩，交回 None 让上层如实说明
        return None


def _qr_placement(W, H, qr_w, qr_h):
    """算二维码白卡在**底部居中**的摆放，**铁律：整张白卡必须完全落在画面内、绝不被裁**（裁掉一点就扫不出来）——
    所以对任何长宽比（竖版海报／方图／又宽又矮的横幅）都要兜住：卡太高就整体等比缩小，仍越界就强行夹回画面内。
    纯函数（不碰 PIL），便于直接把各种尺寸都测一遍。返回 (qw, qh, pad, cx, cy, card_w, card_h)。"""
    W = max(1, int(W)); H = max(1, int(H))
    qr_w = max(1, int(qr_w)); qr_h = max(1, int(qr_h))
    qw = max(1, int(W * 0.22))                          # 目标宽约占图宽 22%（够大、扫得清）
    qh = max(1, int(qr_h * (qw / qr_w)))                # 等比，绝不变形
    pad = max(6, int(qw * 0.10))                        # 白色安全边（quiet zone）
    margin = max(6, int(H * 0.045))                     # 距底边约 4.5%
    # 卡高不得超过画面高的 ~33%（否则又宽又矮的图会把二维码顶出画外）——超了整体等比缩小
    card_h = qh + pad * 2
    max_card_h = max(1, int(H * 0.33))
    if card_h > max_card_h:
        sh = max_card_h / card_h
        qw = max(1, int(qw * sh)); qh = max(1, int(qh * sh)); pad = max(3, int(pad * sh))
        card_h = qh + pad * 2
    card_w = qw + pad * 2
    if card_w > W:                                      # 极窄图：再按宽度收一次
        sw = W / card_w
        qw = max(1, int(qw * sw)); qh = max(1, int(qh * sw)); pad = max(2, int(pad * sw))
        card_w = qw + pad * 2; card_h = qh + pad * 2
    cx = max(0, (W - card_w) // 2)                      # 水平居中
    cy = max(0, H - card_h - margin)                   # 贴底部
    # 最终硬夹：整张卡**绝不超出画布**（连 degenerate 极小图也兜住——此时白边会被迫压窄甚至到 0，
    # 但绝不越界、绝不丢图；任何能真正放下二维码的正常海报，白边都还在）。
    card_w = min(card_w, W); card_h = min(card_h, H)
    pad = max(0, min(pad, (card_w - 1) // 2, (card_h - 1) // 2))
    qw = max(1, card_w - pad * 2); qh = max(1, card_h - pad * 2)
    card_w = qw + pad * 2; card_h = qh + pad * 2
    cx = max(0, min(cx, W - card_w))
    cy = max(0, min(cy, H - card_h))
    return qw, qh, pad, cx, cy, card_w, card_h


def _composite_qr_b64(image_b64, qr_bytes):
    """把用户上传的**真二维码**等比贴到图**底部居中**（用户 2026-06-22：用户给了二维码就得设计进去）——
    跟 LOGO 一个道理：生图模型画的二维码是假花纹、根本扫不出来，必须把用户的真二维码原图贴上才能扫。
    关键：二维码**必须垫一块白色安全边（quiet zone）**才扫得出，所以贴前先铺一张白色圆角卡片打底；
    且整张卡**保证落在画面内、绝不被裁**（裁了就扫不出，摆放交给 `_qr_placement` 兜各种长宽比）。
    缺 PIL / 解码失败 / 合成失败 → 返回原图 b64，绝不丢图。"""
    try:
        if not (image_b64 and qr_bytes):
            return image_b64
        import io as _io

        from PIL import Image, ImageDraw

        base = Image.open(_io.BytesIO(base64.b64decode(image_b64))).convert("RGBA")
        qr = Image.open(_io.BytesIO(qr_bytes))
        qr = qr.convert("RGBA") if qr.mode != "RGBA" else qr
        W, H = base.size
        qw, qh, pad, cx, cy, card_w, card_h = _qr_placement(W, H, qr.width, qr.height)
        qr = qr.resize((qw, qh), Image.LANCZOS)         # 等比缩放，绝不变形
        card = Image.new("RGBA", (card_w, card_h), (255, 255, 255, 255))
        try:                                            # 圆角白卡打底（失败就用直角，绝不因此丢图）
            mask = Image.new("L", (card_w, card_h), 0)
            ImageDraw.Draw(mask).rounded_rectangle(
                [0, 0, card_w - 1, card_h - 1], radius=max(4, int(pad * 0.8)), fill=255
            )
            base.paste(card, (cx, cy), mask)
        except Exception:  # noqa: BLE001
            base.alpha_composite(card, (cx, cy))
        base.alpha_composite(qr, (cx + pad, cy + pad))  # 真二维码贴到白卡中央
        return _encode_composited(base)
    except Exception:  # noqa: BLE001 合成失败绝不丢图
        return image_b64


# —— ★生图默认规范（用户 2026-08-29）：用户不指定尺寸 → 横版默认 16:9、竖版默认 9:16；
#     不指定风格 → 苹果手机实拍质感 + 有人物默认中国人面孔（与 PPT 背景同一套真源 ppt_assets）——

# 竖版信号（画面内容天然竖着：海报/竖屏/手机侧/门头/名片/全身…）→ 9:16；没有竖版信号默认横版 16:9。
_PORTRAIT_HINT = re.compile(
    r"海报|竖屏|竖版|竖图|竖幅|竖式|手机壁纸|手机海报|小红书|抖音|快手|视频号|朋友圈|易拉宝|展架|门头|"
    r"名片|全身照|竖拍|portrait|vertical|poster|9:16|9x16|9：16",
    re.IGNORECASE,
)
# 方图信号（头像/图标/LOGO/表情包这类天然方形的内容）→ 1:1（既不是横版也不是竖版，按内容定）。
_SQUARE_HINT = re.compile(r"头像|图标|icon|logo|徽章|徽标|表情包|正方形|方图|方形的|avatar|square|1:1|1x1", re.IGNORECASE)
_FIDELITY_KEYWORDS = ("产品", "商品", "包装", "实物", "瓶子", "罐子", "盒子", "设备", "机器", "样机",
                      "原型", "招牌", "门头", "名片", "吊牌", "标签", "礼盒", "手机壳", "首饰", "手表")


def image_fidelity_clause(prompt: str) -> str:
    """生图保真硬子句（T24·2026-09-03）：点名产品/实物/招牌类主体时返回保真要求，否则空串（零影响）。"""
    if not prompt or not any(k in prompt for k in _FIDELITY_KEYWORDS):
        return ""
    return ("\n\n【保真硬要求】严格按提示词原样呈现：产品的轮廓、结构、比例必须准确，不变形、不扭曲、"
            "不凭空增删部件；画面里需要出现的文字与提示词逐字一致、笔画正确清晰；主体颜色如实还原不偏色。")


_PROMPT_RATIO = re.compile(r"(?<!\d)(16\s*[:：x×]\s*9|9\s*[:：x×]\s*16|1\s*[:：x×]\s*1)(?!\d)", re.I)
_NO_SQUARE_OBJECT = re.compile(
    r"(?:不要|不得|禁止|不含|不带|不要出现|不能有|去掉|无|不加|不需要|without(?:\s+(?:a|any))?|no)\s*"
    r"(?:任何|添加|显示|出现|品牌|公司|企业|的|\s)*(?:logos?|icons?|徽标|徽章|图标|头像|标志)", re.I,
)


def _default_image_ratio(prompt: str) -> str:
    """提示中指定的比例优先。排除「无 logo」一类要求，再推断用途。"""
    p = prompt or ""
    exact = _PROMPT_RATIO.search(p)
    if exact:
        return re.sub(r"\s*[:：x×]\s*", ":", exact.group(), flags=re.I)
    if re.search(r"横版|横屏|横幅|横图|横向海报|landscape format|widescreen", p, re.I):
        return "16:9"
    if _SQUARE_HINT.search(_NO_SQUARE_OBJECT.sub("", p)):
        return "1:1"
    return "9:16" if _PORTRAIT_HINT.search(p) else "16:9"


def _default_image_style_clauses(prompt: str, admin_suffix: str) -> str:
    """用户没写风格要求 → 追加「苹果手机实拍质感 + 有人物默认中国人」子句（用户 2026-08-29）。
    prompt 已写风格/媒介词、或管理员配了全局图片风格后缀 → 尊重、返回空串（绝不硬加打架）。
    人物子句与 PPT 背景**同一真源**（ppt_assets._people_clause——含"用户点名外国模特则尊重"的完整关键词表）。
    2026-09-01 起强弱档同一句完整版（随 1000 字压缩闸一并撤销弱档 50 字精简版——用户明令，本机与打包版一致）。纯函数。"""
    if admin_suffix and admin_suffix.strip():
        return ""
    if brandstyle.explicit_image_style(prompt):
        return ""
    from . import ppt_assets
    photo = ppt_assets._IMG_STYLES["photo"]["illus"]  # 苹果手机实拍质感（与 PPT 默认风格同一句）
    people = ppt_assets._people_clause(prompt)         # 有人物默认中国人（含尊重用户点名外国面孔）
    return f"\n\n【画面质感要求】{photo}；{people.rstrip(', ')}。"


def _batch_ledger_ok(images, prompt, args) -> None:
    """出图成功后的批次台账登记（T122·杀后只补缺）：只在批量出图（batch_target 非 0）时记；
    jobId 为空（RPA 回放 / 创作台 / 独立跑）→ path_for 返回 "" 自动跳过。任何异常都吞（台账绝不阻断交付）。"""
    try:
        from . import brandstyle as _bs
        if not _bs.batch_target():
            return
        from . import batchledger as _bl

        _ri = str((args or {}).get("replace_index") or "").strip()
        _base = int(_ri) if _ri.isdigit() and int(_ri) > 0 else _bs.batch_made() + 1
        _note = str((args or {}).get("batch_note") or "")
        for _k in range(len(images or [])):
            _bl.append(_t._JOB_ID, _base + _k, prompt=prompt, note=_note, status="ok")
    except Exception:  # noqa: BLE001 台账绝不阻断交付
        pass


def _batch_image_failed(msg, prompt="", args=None):
    """出图没成时的批量对账登记（T122）：记下这句中文原因（轮末对账认输时要如实报给用户）+ 台账记一条 fail。
    只做记录，**原样返回那句回执、一个字不改**。任何异常都吞。"""
    try:
        from . import brandstyle as _bs

        _bs.set_last_image_error(msg)
        if _bs.batch_target():
            from . import batchledger as _bl

            _bl.append(_t._JOB_ID, _bs.batch_made() + 1, prompt=prompt,
                       note=str((args or {}).get("batch_note") or ""), status="fail", reason=str(msg))
    except Exception:  # noqa: BLE001 对账登记绝不影响回执
        pass
    return msg


_REF_MAX = 16  # 一次最多带几张参考图（中转站媒体协议、gpt-image 改图接口都是最多 16 张）
_REF_BYTES_MAX = 28 * 1024 * 1024  # 参考图原始字节合计上限（中转站：单次请求 base64 解码后合计 ≤30MB，留点余量）
_REF_ROLE_LABEL = {"product": "产品实拍", "reference": "风格参考", "edit_target": "原图", "logo": "LOGO", "qr": "二维码"}


def _parse_ref_numbers(raw):
    """参考图号：[1, 2, 3] / "1,3" / "图1、图3" / 2 → [1, 2, 3]（1 起的正整数、去重保序；认不出的忽略）。"""
    if raw is None or raw == "" or raw == [] or raw == {}:
        return []
    items = raw if isinstance(raw, (list, tuple)) else re.findall(r"\d+", str(raw))
    out = []
    for x in items:
        m = re.search(r"-?\d+", str(x))  # 带负号的（-1）一律不认，别被读成 1
        n = int(m.group(0)) if m else 0
        if n >= 1 and n not in out:
            out.append(n)
    return out


def _resolve_reference_images(args):
    """make_image 的参考图（2026-09-23·用户：3 张产品实拍 + 2 张风格参考做电商主图，生图模型却只拿到文字）。
    图号与正文里的【图N】/ image_roles 同一套：本条消息上传的第 N 张；本条没带图时指**最近一次带图的那条用户消息**里的第 N 张
    （「用刚才那几张再出一版」）。返回 (data URL 列表, 用上的图号, [(没带上的图号, 原因)], 是否取自上一条带图的消息)。"""
    nums = _parse_ref_numbers(args.get("reference_images"))
    if not nums:
        return [], [], [], False
    pool = [{"b64": it.get("b64"), "mime": it.get("mime"), "role": it.get("role")} for it in (_t.uploaded_image_roles() or [])]
    from_hist = False
    if not any(it.get("b64") for it in pool):
        conv = [im for im in (_t._CONV_IMAGES or []) if isinstance(im, dict) and im.get("from") != "ai" and im.get("b64")]
        if conv:
            last = conv[-1].get("msg")
            pool = [im for im in conv if im.get("msg") == last] if last is not None else conv
            from_hist = True
    refs, used, skipped, total = [], [], [], 0
    for n in nums:
        it = pool[n - 1] if 0 < n <= len(pool) else None
        b64 = (it or {}).get("b64")
        if not b64:
            skipped.append((n, "没有这张（图号从 1 数）" if it is None else "这张拿不到原图"))
            continue
        if len(refs) >= _REF_MAX:
            skipped.append((n, "超过一次 %d 张的上限" % _REF_MAX))
            continue
        size = len(b64) * 3 // 4
        if total + size > _REF_BYTES_MAX:
            skipped.append((n, "几张图合计太大（一次合计不超过约 28MB）"))
            continue
        total += size
        refs.append("data:%s;base64,%s" % ((it.get("mime") or "image/png"), b64))
        used.append(n)
    return refs, used, skipped, from_hist


def _ref_order_clause(ref_used, roles_ov):
    """写给生图模型的参考图顺序说明：随请求附的第几张＝用户的图几、系统判出的是产品还是风格参考。"""
    pool = _t.uploaded_image_roles() or []
    ov = {str(k).strip(): str(v or "").strip().lower() for k, v in (roles_ov or {}).items()} if isinstance(roles_ov, dict) else {}
    tags = []
    for n in ref_used:
        role = ov.get(str(n)) or (pool[n - 1].get("role") if 0 < n <= len(pool) else "") or ""
        lab = _REF_ROLE_LABEL.get(role, "")
        tags.append("图%d%s" % (n, "（%s）" % lab if lab else ""))
    return ("\n\n【参考图】本次随附 %d 张参考图，依次是用户的%s：产品实拍的外形、结构、比例、颜色、材质与上面的文字都以参考图为准、"
            "不要改动产品本身；风格参考只借鉴版式、配色与氛围，不照搬其中的内容。" % (len(ref_used), "、".join(tags)))


def _batch_full_msg(args):
    """批量出图达标不超发（T122）：本批给了准数、已出张数 ≥ 目标、又不是重画 / 确要更多 → 回拦下的说明；否则空串。
    真调与试运行同一把尺（2026-09-26·自检 F-24：试运行原先不知道这道闸，会说「都核过了」而真调被拦）。"""
    from . import brandstyle as _bs0

    _bt_now = _bs0.batch_target()
    if _bt_now > 0 and _bs0.batch_made() >= _bt_now \
            and str(args.get("replace_index") or "").strip() in ("", "0") and not args.get("beyond_target"):
        return ("本批目标 %d 张已经全部出完（当前已出 %d 张），按约定收尾交付、不再多出。\n"
                "· 要**重画**其中某一张：带上 `replace_index=<第几张>` 再调一次（替换那张、总数不变）。\n"
                "· 用户**确实还要更多**：带上 `beyond_target=true` 再调一次（并在回复里说清这是原定 %d 张之外多做的）。"
                % (_bt_now, _bs0.batch_made(), _bt_now))
    return ""


def tool_make_image(args):
    """画图/生成真实图片：用后端注入的生图模型(imageGen)调 images 接口出图，返回 {text, side:{images:[...]}}。
    要点：任何聊天模型（含本身不带生图能力的 Qwen/DeepSeek 等）都能调它出**真图**，杜绝用 ASCII/文字/emoji 拼图糊弄。"""
    from . import ppt_assets

    prompt = (args.get("prompt") or "").strip()
    if not prompt:
        return "没有收到要画的内容，请告诉我画什么。"
    cfg = _t._IMAGE_GEN
    if not cfg:
        return "当前没有配置可用的生图模型，暂时画不了图（可在『模型设置』里配一个图像模型）。"
    # ★达标不超发（T122·真机：要 10 张出了 13 张，多出来的既花用户的钱、也不是人家要的）——
    #   只在「给了准数的批量出图」且「已出张数 ≥ 目标」时拦（-1＝没准数的批次、0＝非批量一律不拦）。
    #   ⚠️绝不是「到数就硬砍」：**两条放行路都明写在 schema 里**（模型唯一看得见的规则书），能力一分不减——
    #     · `replace_index`：重画第几张（替换、不加总）——用户说「第 3 张重画」照做，做满了也能重画；
    #     · `beyond_target`：用户确实还要更多（「再来 20 张」这类）——模型带上它就照出。
    #   拦下时**不调用生图接口＝不计费**，回执把两条放行路原样告诉模型（它知道怎么继续，绝不是死路一条）。
    _full = _batch_full_msg(args)
    if _full:
        return _full
    # ★参考图（2026-09-23）：模型点名了图号就把那几张原图一并交给生图模型照着画（产品外形颜色才对得上）；
    #   一张都没找到＝不出图、不花钱，如实说（绝不悄悄改成只按文字出图——那样产品就是凭空想象的）。
    ref_urls, ref_used, ref_skip, ref_hist = _resolve_reference_images(args)
    if _parse_ref_numbers(args.get("reference_images")) and not ref_urls:
        _n_up = sum(1 for it in (_t.uploaded_image_roles() or []) if it.get("b64"))
        return ("要带的参考图一张都没找到（" + "；".join("图%d：%s" % (n, why) for n, why in ref_skip) + "）——"
                + ("本条消息一共 %d 张图、图号从 1 数" % _n_up if _n_up else "本条消息没带图，对话里也没找到用户发过的图")
                + "。这次没出图、没花钱：改正图号再调一次；要纯按文字出图就去掉 reference_images。")
    from . import brandstyle
    _coding_active = _coding_assets_turn()
    _direct_design = brandstyle.is_design_context(prompt) and not _coding_active
    size = (args.get("size") or "").strip()
    # ★透明背景（用户 2026-09-19：「用户要设计透明背景的图片，就不要自动抠图了，生图大模型本身就可以生成透明背景的图片」）：
    #   要透明底就在生图请求里直接要（gpt-image / 灵刻都带上）；出图后核对真有透明，没有才在这一步用本机抠图兜底并如实说。
    transparent = str(args.get("background") or "").strip().lower() == "transparent"
    # ★尺寸默认（用户 2026-08-29）：模型/用户没给尺寸 → 按画面内容自动定横竖——方图内容 1:1、竖版内容 9:16、
    #   其余默认横版 16:9。给的是比例提示串，image.generate_image 自会按各家 API 支持的档位就近落实。
    if not size:
        size = _default_image_ratio(prompt)
    # —— LOGO 与二维码：都不让生图模型自己画（它画的 LOGO 会变形、画的二维码扫不出来），出图后贴真图 ——
    # 三种来源：① 上传图当 LOGO（左上角）② 上传图当二维码（底部）③ 给链接/微信号等文本→现生成真二维码（底部，不占上传槽）。
    # 上传图只一张：当 LOGO 还是当二维码二选一；而「文本生成的二维码」不占这张图，可与 LOGO **同时**贴（这就解决了「LOGO＋二维码」组合）。
    # ★多图角色（T123-c）：用户一次传了多张图时，按角色各取各的——真 LOGO 那张贴左上、真二维码那张贴底部。
    #   过去上传图只认「最后一条用户消息的第一张」，传「背景图＋LOGO」会把背景图当 LOGO 贴上；且 logo 与 qr
    #   只能二选一。角色判出来后这两条限制一并解除；判不出/没多图时下面全部回落今天的取图方式，逐字节零回归。
    _roles_ov = args.get("image_roles") if isinstance(args.get("image_roles"), dict) else None
    _role_logo = _t.role_image_bytes("logo", _roles_ov)
    _role_qr = _t.role_image_bytes("qr", _roles_ov)
    has_asset = bool(_role_logo) or bool(_role_qr) or ppt_assets.has_logo()
    qr_data = (args.get("qr_data") or "").strip()
    qr_png_gen = _t._make_qr_png_bytes(qr_data) if qr_data else None  # 提前生成；失败时改走「不预留空位」的成品策略
    use_qr_gen = qr_png_gen is not None
    # 「上传图当二维码」的真身：角色判出的二维码图优先；**没有任何角色信息时**才回落今天的「唯一上传图」（逐字节零回归）。
    #   角色已经判出那张是 LOGO 时绝不拿它当二维码贴（贴上去是个扫不出来的标志，比不贴还糟）。
    _qr_img_src = _role_qr or (ppt_assets.logo_bytes() if not _role_logo else None)
    use_qr_img = (not use_qr_gen) and bool(args.get("qr")) and bool(_qr_img_src)  # 文本二维码优先于「上传图当二维码」
    qr_active = use_qr_gen or use_qr_img
    # 模型要贴二维码、却压根没有可贴的二维码图（多图里只认出了 LOGO 等）——**如实说**，绝不闷声不贴、也绝不留空位。
    qr_img_missing = bool(args.get("qr")) and not qr_active and bool(_t.uploaded_image_roles())
    # 角色明确时 LOGO 与二维码各有各的那张图，不再互斥（「一张 LOGO 图 + 一张二维码图」两张都能贴上）。
    use_logo = bool(args.get("logo")) and has_asset and (bool(_role_logo) or not use_qr_img)
    # 品牌开关开启且是标准 LOGO 时：原图先交生图模型作风格参考，出图后再合成正式 LOGO（无需模型显式 logo=true）。
    #   用户本条上传的 LOGO（logo_is_brand=False）仍只由模型 logo=true 控制，不擅作风格参考，互不干扰。
    _brand_logo_auto = brandstyle.enabled() and brandstyle.is_design_context(prompt) and brandstyle.logo_is_brand() and has_asset and not _coding_active and not use_qr_img
    _logo_style_ref = False
    if _brand_logo_auto:
        use_logo = True
        if len(ref_urls) >= _REF_MAX:
            return "这次参考图已达 16 张，无法再带上品牌 LOGO 作风格参考；请减少一张其它参考图，这次没有出图、没有花钱。"
        _logo_raw = ppt_assets.logo_bytes()
        if _logo_raw:
            from .image import _sniff_mime
            _logo_b64 = base64.b64encode(_logo_raw).decode("ascii")
            ref_urls.append("data:%s;base64,%s" % (_sniff_mime(_logo_b64), _logo_b64))
            _logo_style_ref = True
    qr_gen_failed = bool(qr_data) and not qr_active
    gen_prompt = prompt
    _notes_clause = "" if _direct_design else (brandstyle.design_notes_clause() if (brandstyle.is_design_context(prompt) and not _coding_active) else "")
    if _notes_clause:
        gen_prompt += _notes_clause
    from . import tooloverrides

    _img_suffix = "" if _direct_design else tooloverrides.image_style_suffix()
    if _img_suffix:
        gen_prompt += "\n\n" + _img_suffix
    _def_style = "" if _coding_active or _direct_design else _default_image_style_clauses(prompt, _img_suffix)
    if _def_style:
        gen_prompt += _def_style
    _sprite_hint_gen = any(k in (prompt or "").lower() for k in ("立绘", "精灵", "角色", "道具", "战机", "飞机", "sprite", "character"))
    if _sprite_hint_gen and _coding_active and not any(k in prompt for k in ("一组", "系列", "多架", "多个", "几只", "图集", "拼版", "合集")):
        gen_prompt += ("\n\n【硬性要求】画面里严格只有一个主体（一架/一只/一个），居中、完整、占画面主体位置；"
                       "绝不是两个或多个、不是排列组合、不是图集拼版，画面任何角落都不要再出现第二个主体。")
    _fid = "" if _direct_design else image_fidelity_clause(prompt)
    if _fid:
        gen_prompt += _fid
    if ref_used:
        gen_prompt += _ref_order_clause(ref_used, _roles_ov)
    if _logo_style_ref:
        gen_prompt += brandstyle.logo_style_reference_clause()
    _single = "" if _direct_design else (brandstyle.single_canvas_clause(prompt) if (brandstyle.is_design_context(prompt) and not _coding_active) else "")
    if _single:
        gen_prompt += _single
    _logo_safe = "" if _coding_active else brandstyle.logo_safe_area_clause(prompt, cfg.get("model"))
    if _logo_safe:
        gen_prompt += _logo_safe
    # 生图常要十几秒到一分钟（尤其灵刻异步生图、gpt-image）——先亮个状态、别让人对着空白干等；
    # 灵刻异步生图还能回报百分比，就实时刷进度（与视频/音乐同规矩；其它家一次性同步请求无增量进度，忽略无妨）。
    def _ip(pct):
        _t._task_status(f"图片生成中… {pct}%" if pct else "图片生成中…")

    _t._task_status("正在生成图片，请稍候…")
    # 瞬时网络错误（远端断连/超时/SSL/5xx）→ 外层兜底再重试（详见 _gen_with_transient_retry 文档）。
    def _make_call():
        _bg = {"background": "transparent"} if transparent else {}  # 只在要透明底时才带（不要时请求一个字不变）
        _ref = {"reference_images": ref_urls} if ref_urls else {}  # 只在点名了参考图时才带（不带时请求一个字不变）
        from .image import generate_image as _gen_std
        model = cfg.get("model")
        out = _gen_std(cfg.get("baseURL"), cfg.get("apiKey"), model, gen_prompt, size,
                       user_params=cfg.get("userParams"), on_progress=_ip, **_bg, **_ref)
        # gpt-image 需组织验证，常见派生 key 无权限 → 自动回退 dall-e-3（与 cmd_image 同策略）；
        #   带了参考图就不退：dall-e-3 收不了参考图，退过去等于悄悄丢掉参考图、产品凭空想象。
        if not out and not ref_urls and isinstance(model, str) and model.startswith("gpt-image"):
            out = _gen_std(cfg.get("baseURL"), cfg.get("apiKey"), "dall-e-3", gen_prompt, size, on_progress=_ip)
        return out

    try:
        images = _gen_with_transient_retry(_make_call, on_status=_t._task_status)
    except Exception as e:  # noqa: BLE001 生图失败不崩，回友好中文让模型如实转述
        return _batch_image_failed(_friendly_image_error(e), prompt, args)  # 回执一字不改，只顺手记进批量对账
    if not images:
        return _batch_image_failed("画图没成功（没拿到图片），稍后再试一次。", prompt, args)
    # 要透明底：核对生图模型真给了透明——给了原样用；没给（这家不支持 / 参数被忽略）才在这一步用本机抠图兜底，回执如实说
    tp_native, tp_cut, tp_fail = _ensure_transparent(images) if transparent else (0, 0, 0)
    # 出图后把真 LOGO（左上）和真二维码（底部）贴上去；二者可同时贴（LOGO 来自上传图、二维码来自文本生成）。
    # 二维码来源：文本现生成 > 角色判出的「二维码图」 > 今天的「唯一上传图当二维码」（回落顺序，绝不比现状差）
    qr_src = qr_png_gen if use_qr_gen else (_qr_img_src if use_qr_img else None)
    _wm = brandstyle.watermark()   # 来源水印（§7.5）：独立开关、默认关；开了就给所有出图叠一行浅色水印（与品牌主题无关）
    logo_done = qr_done = wm_done = 0
    for im in images:
        if not (isinstance(im, dict) and im.get("b64")):
            continue
        b = im["b64"]
        if use_logo:
            # 角色判出的「LOGO 那张」优先；判不出就回落今天的上传图/品牌标准 LOGO（绝不变成没 LOGO）
            nb = _composite_logo_b64(b, _role_logo or ppt_assets.logo_bytes())
            if nb and nb != b:
                b = nb
                logo_done += 1
        if qr_src:
            nb = _composite_qr_b64(b, qr_src)
            if nb and nb != b:
                b = nb
                qr_done += 1
        if _wm:
            nb = _composite_watermark_b64(b, _wm)
            if nb and nb != b:
                b = nb
                wm_done += 1
        if b != im["b64"]:
            from .image import _sniff_mime

            im["b64"], im["mime"] = b, _sniff_mime(b)  # 带透明底的合成完是 PNG，其余照旧 JPEG
    parts = []
    if ref_used:
        parts.append("已把" + "、".join("图%d" % n for n in ref_used) + "当参考图交给生图模型照着画"
                     + ("（本条没带图，用的是上一条带图的消息里的图）" if ref_hist else ""))
    if ref_skip:
        parts.append("没带上的：" + "；".join("图%d（%s）" % (n, why) for n, why in ref_skip))
    if logo_done:
        parts.append("已套用品牌标准 LOGO、不会变形" if _brand_logo_auto else "已把你的真 LOGO 原图合成到图上、不会变形")
        # 角色是系统自己按文件名/透明底猜的（非模型显式指定、非品牌标准 LOGO）→ 把这份"猜"如实摊开、让用户能一句话纠正
        if _role_logo and not _brand_logo_auto and not _roles_ov:
            parts.append("我按「LOGO／参考图」理解了你传的几张图，如有误请告诉我（说一句「第几张才是 LOGO」即可）")
    if qr_done:
        parts.append("已把" + ("用你给的链接/信息现生成的真二维码" if use_qr_gen else "你的真二维码") + "贴到图底部、带白边保证能扫")
    if qr_img_missing:
        parts.append("但二维码没贴上——你传的图里我没认出哪张是二维码（只认出了 LOGO 等）；"
                     "把二维码那张单独发我、或把二维码内容用链接形式发我，我就能贴上")
    if qr_gen_failed:
        parts.append("但二维码这次没能生成（可能当前环境缺少二维码组件、或内容无法编码）；你可以直接上传一张二维码图片，我来帮你贴上")
    if wm_done:
        parts.append("已加上来源水印")
    if tp_cut:
        parts.append("这个生图模型没直接出透明底，已在本机抠成透明背景 PNG（边缘不理想可以说一声，我换个描述重画）")
    elif tp_native:
        parts.append("透明背景 PNG，下载即用")
    if tp_fail:
        parts.append("但没能做成透明底：生图模型没给透明底、本机抠图也没抠成——可以把主体描述得更清楚、背景说成纯色再试")
    note = ("（" + "；".join(parts) + "）") if parts else ""
    # 注入即声明（§7.3）：参考并合成品牌标准 LOGO 后，附一行可见可关的说明。
    decl = ("\n\n" + brandstyle.declaration()) if (_direct_design and _brand_logo_auto) else ""
    _t._note_media_made("image", f"{len(images)} 张图片")
    # ★ 编程任务中→素材自动落进项目 assets（用户 2026-08-01 明令·结构性、不再指望模型记得传 save_to）
    # 立绘判定（提示词带立绘/精灵/角色/道具/战机等词才抠图——背景图永远不抠·用户 2026-08-01 明令）
    _sprite_hint = any(k in (prompt or "").lower() for k in ("立绘", "精灵", "角色", "道具", "战机", "飞机", "sprite", "character"))
    saved = _auto_save_assets_to_project(images, "image", sprite_hint=_sprite_hint, prompt=prompt)
    cut_n = sum(1 for it in images if isinstance(it, dict) and it.get("_cutout"))
    cut_note = f"（{cut_n} 张已自动抠成透明背景、当精灵图直接用）" if cut_n else ""
    _sp = max([it.get("_split") or 0 for it in images if isinstance(it, dict)] or [0])
    split_note = f"（检测到多主体拼图，已自动切成 {_sp} 张单主体立绘——各架分别接入，别再把整图当一架）" if _sp else ""
    save_note = ("\n\n已自动存进项目素材夹：" + "、".join(rel for _fp, rel in saved) + cut_note + split_note +
                 "——代码里用这些相对路径引用（战机/角色立绘当精灵图 <img> 或 canvas drawImage 用，**绝不能把立绘当整页背景图铺**；背景请另生成大场景图），别再引用媒体库地址。") if saved else ""
    _batch_ledger_ok(images, prompt, args)  # 批次台账（T122）：本批出到第几张落盘，看门狗杀后重开照它只补缺
    doc_note = _doc_image_note(images)  # T128：登记成文档可引用的名字，并告诉模型怎么把它放进文档
    _register_fresh_images(images)
    return {"text": "图片已生成。" + note + decl + save_note + doc_note, "side": {"images": images}}


def _register_fresh_images(images):
    """刚出的图登记进本轮的图片池（2026-09-19 真机：刚画好的图，同一轮里抠图工具找不到、反过来让用户上传）：
    抠图 / 改图（source=刚生成的）/ 图生视频 / 图生 3D 默认用的「最近一张」就是它。标 from=ai，与后端注入的历史 AI 图同口径。"""
    fresh = [{"b64": it["b64"], "mime": it.get("mime") or "image/png", "from": "ai"}
             for it in (images or []) if isinstance(it, dict) and it.get("b64")]
    if fresh:
        _t.set_conv_images(list(_t._CONV_IMAGES or []) + fresh)
        _t.set_video_sources(fresh[::-1] + list(_t._VIDEO_SOURCES or []))


def _doc_image_note(images):
    """T128·把刚生成/刚改好的图登记成**文档里能直接引用的名字**，并回一句告诉模型怎么用。

    命门：没有这一步，模型手里根本没有任何可以写进 `![](…)` 的东西——回执只说了句「图片已生成」，
    它既拿不到媒体库地址（那是后端落盘后才生成、只发给前端），也不知道图存哪儿了。
    于是「四格式嵌图」这条能力对模型等于不存在（model-first：模型不知道的能力＝没有这个能力）。
    登记后同一轮里写 `![说明](生成图1)` 就能把这张图放进 make_document 生成的文档
    （主名刻意不叫「图1」——那套编号已经归**本轮上传图**用了，见 imageroles，两套绝不抢同一个号、绝不指错张）。
    **如实说清有效范围**：这是本轮进程内的别名，跨轮次要用就按图片文件的路径/同源地址写。"""
    try:
        from . import docimages
    except Exception:  # noqa: BLE001 登记失败绝不连累出图本身
        return ""
    names = []
    for it in (images or []):
        if isinstance(it, dict) and it.get("b64"):
            nm = docimages.register_generated(it.get("b64"), it.get("mime"))
            if nm:
                names.append(nm)
    if not names:
        return ""
    return ("\n\n要把" + ("它" if len(names) == 1 else "它们") + "放进这次要生成的文档，就在 make_document 的 content 里写一行 "
            + "、".join("`![说明](%s)`" % n for n in names)
            + "（Word/PPT/PDF/Excel 都会真嵌图；这个名字**在本轮对话内有效**，隔轮再要用就按图片文件路径或同源地址写）。")


# 本机图片交给改图 / 抠图 / 图生视频（2026-09-27 第三份本机自检 F-12：原先只认对话里上传或生成的图，「把桌面那张图抠一下」
#   「把某个文件夹里的 a.png 做成视频」只能让用户重传一遍）。image_path 给绝对路径或本对话工作区里的相对位置，与 read_file 同一套
#   防护（密钥 / 凭据 / 系统要害拒读、能力层授予根）；这一面没开读本机文件的权限（外部通道 / 定时任务）就不读。
#   只作本次调用的源图，不塞进对话图片池——不改「最近一张」指的是哪张。要交给生图 / 视频模型的，超过 20 MB 先请用户压小（抠图在本机算，不设这道）。
_IMAGE_PATH_MIME = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "webp": "image/webp", "gif": "image/gif", "bmp": "image/bmp"}
_IMAGE_PATH_MAX = 20 * 1024 * 1024


def _image_at(path, max_bytes=_IMAGE_PATH_MAX, load=True):
    """image_path → ({b64, mime, from: "file", name, path}, None)；不行 → (None, 人话原因)。load=False 只核对、不读字节（试运行用）。"""
    p = str(path or "").strip().strip('"').strip("'")
    if not _t._ALLOW_FS_READ:
        return None, "这里读不了本机文件，用不了 image_path——请把图直接发进对话。"
    try:
        full = fsafety.resolve_for_read(p)
    except fsafety.SafetyError as e:
        return None, str(e)
    if not full.is_file():
        return None, "没找到这张图：%s" % p
    mime = _IMAGE_PATH_MIME.get(full.suffix.lower().lstrip("."))
    if not mime:
        return None, "「%s」不是图片（支持 png / jpg / webp / gif / bmp）。" % full.name
    size = full.stat().st_size
    if max_bytes and size > max_bytes:
        return None, "「%s」有 %.1f MB，超过 %d MB 交不给模型——先压小一点（或另存成 jpg）再用。" % (full.name, size / 1048576, max_bytes // 1048576)
    img = {"mime": mime, "from": "file", "name": full.name, "path": str(full)}
    if load:
        img["b64"] = base64.b64encode(full.read_bytes()).decode("ascii")
    return img, None


def _video_local_image(args, load=True):
    """make_video 的 image_path：(本机图 or None, 错误 or None)。真调与试运行同一处取。"""
    ip = str(args.get("image_path") or "").strip()
    return _image_at(ip, load=load) if ip else (None, None)


def _video_with_local(local, ref_imgs, wants_ref):
    """本机图放哪（真调与试运行同一处）：还要参考素材 → 排参考图第一张（首帧与参考互斥·官方约束）；否则当首帧。
    返回 (参考图列表, 首帧图 or None)。"""
    if not local:
        return ref_imgs, None
    if wants_ref:
        return [local] + list(ref_imgs)[:8], None
    return ref_imgs, local


def _resolve_edit_source(args):
    """改图源图（本对话图片池 _CONV_IMAGES，按时间顺序最新在末尾）：
    source 含「刚生成/ai」→ 优先 AI 生成图；含数字 N → 倒数第 N 张（1=最近）；
    默认＝最近一张用户上传图，**没有用户上传图时回退最近一张 AI 生成图**（2026-09-01·「改刚生成的那张」——
    后端已把最近一张 AI 产出图注入 assistant 消息，回退让它「开箱即改」）。"""
    imgs = [im for im in (_t._CONV_IMAGES or []) if isinstance(im, dict) and im.get("b64")]
    if not imgs:
        return None
    which = str(args.get("source") or "").strip().lower()
    ai_imgs = [im for im in imgs if im.get("from") == "ai"]
    user_imgs = [im for im in imgs if im.get("from") != "ai"]
    if which in ("ai", "last_ai", "generated", "刚生成的", "生成的"):
        pool = ai_imgs or imgs
    else:
        pool = user_imgs or ai_imgs or imgs
    idx = 1
    m = re.search(r"(\d+)", which)
    if m:
        idx = max(1, int(m.group(1)))
    return pool[-idx] if idx <= len(pool) else pool[-1]


def _ensure_transparent(images):
    """要透明底时的收口（出图 / 改图同一处真源·2026-09-20）：生图模型真给了透明就原样用（标 PNG）；
    没给（这家不支持 / 参数被忽略）才在**这一步**用本机抠图兜底，回执照实说是本机抠的。
    返回 (原生透明张数, 本机抠成张数, 没做成张数)。"""
    native = cut = fail = 0
    for im in images or []:
        if not (isinstance(im, dict) and im.get("b64")):
            continue
        if image_has_alpha(im["b64"]):
            im["mime"] = "image/png"
            native += 1
            continue
        nb, did = _maybe_cutout_sprite(im["b64"], "image", force=True)
        if did and image_has_alpha(nb):
            im["b64"], im["mime"] = nb, "image/png"
            cut += 1
        else:
            fail += 1
    return native, cut, fail


def _transparent_note(native, cut, fail):
    """透明底的回执话术（出图 / 改图共用）：模型自己给的、本机兜底抠的、没做成，三种各说各的实话。"""
    if cut:
        return "这个生图模型没直接出透明底，已在本机抠成透明背景 PNG（边缘不理想可以说一声，我换个描述重画）"
    if fail:
        return "但没能做成透明底：生图模型没给透明底、本机抠图也没抠成——可以把主体描述得更清楚、背景说成纯色再试"
    if native:
        return "透明背景 PNG，下载即用"
    return ""


def tool_edit_image(args):
    """改图：按文字指令修改**本对话里已有的图片**（换背景/改局部/改文字/加元素），用户点名保持不变的部分不重绘。
    铁律（用户·画布改图同口径）：改图失败如实报错指路，**绝不退化成凭空文生图**（那会丢掉原图、违背「按这张图改」的本意）。"""
    from . import image as _img_mod
    from . import brandstyle
    prompt = (args.get("prompt") or "").strip()
    if not prompt:
        return "没有收到要怎么改——请告诉我改哪里、改成什么样（比如「产品主体一点不变，背景换成柔和科技风」）。"
    cfg = _t._IMAGE_GEN
    if not cfg:
        return "当前没有配置可用的生图模型，暂时改不了图（可在『模型设置』里配一个图像模型）。"
    if str(args.get("image_path") or "").strip():  # 本机上的图（F-12）：给了就用它，不看 source
        src, _why = _image_at(args.get("image_path"))
        if not src:
            return _why
    else:
        src = _resolve_edit_source(args)
    if not src:
        return ("这条对话里还没有可改的图片——请先把要改的那张图发给我（或先画一张），再说怎么改。")
    _coding_active = _coding_assets_turn()
    _direct_design = brandstyle.is_design_context(prompt) and not _coding_active
    _notes_clause = "" if _direct_design else (brandstyle.design_notes_clause() if (brandstyle.is_design_context(prompt) and not _coding_active) else "")
    gen_prompt = prompt + _notes_clause + ("" if _coding_active else brandstyle.logo_safe_area_clause(prompt, cfg.get("model")))
    size = (args.get("size") or "").strip()
    # 要透明底（用户 2026-09-20 明令：「设计为透明背景应该用生图大模型直接设计透明背景的图片，而不是抠图，
    #   只有用户明确说抠图两个字的时候，再调用抠图工具」）——把透明底的要求交给生图模型，别绕去抠图工具。
    transparent = str(args.get("background") or "").strip().lower() == "transparent"
    _bg = {"background": "transparent"} if transparent else {}  # 不要透明时请求一个字不变
    _t._task_status("正在按您的要求改图，请稍候…")
    try:
        # OpenAI 兼容/火山方舟/灵刻统一走 image.edit_image（与 cmd_image-edit / tool_make_image 同口径）。
        images = _img_mod.edit_image(cfg.get("baseURL"), cfg.get("apiKey"), cfg.get("model"),
                                     gen_prompt, src["b64"], src.get("mime") or "image/png", size, timeout=300, **_bg,
                                     **({"user_params": cfg["userParams"]} if cfg.get("userParams") else {}))
    except Exception as e:  # noqa: BLE001 铁律：如实转述真实原因（含各通道的替代指路），绝不退化成凭空文生图
        return "这次没能按原图改好：" + str(e)[:400]
    if not images:
        return "这次没能按原图改好（没拿到图片），请稍后再试一次。"
    tp_note = _transparent_note(*_ensure_transparent(images)) if transparent else ""
    _t._note_media_made("image", f"{len(images)} 张图片")
    saved = _auto_save_assets_to_project(images, "image", sprite_hint=False, prompt=prompt)
    save_note = ("\n\n已自动存进项目素材夹：" + "、".join(rel for _fp, rel in saved) +
                 "——代码里用这些相对路径引用，别再引用媒体库地址。") if saved else ""
    _register_fresh_images(images)  # 改好的图同样登记进本轮图片池（改完接着做视频 / 再改一版，默认用的就是它）
    _which = "「%s」" % src["name"] if src.get("from") == "file" else "原图"
    head = f"已按{_which}改好（您要求不变的部分没有重绘）。" if not transparent else f"已按{_which}改好（{tp_note}）。"
    return {"text": head + save_note + _doc_image_note(images), "side": {"images": images}}


def _friendly_video_error(e):
    """把视频生成的技术报错翻成中文人话（输出都是给人看的）。"""
    from .tokenhub_video import VideoRequestError
    if isinstance(e, VideoRequestError):
        return str(e)
    msg = str(e)
    low = msg.lower()
    if ("429" in msg or "频繁" in msg or "too frequent" in low or "rate limit" in low
            or "quota" in low or "额度" in msg or "余额" in msg or "insufficient" in low):
        # 余额/insufficient 与音乐·语音两路对齐：余额不足的视频报错也给干净人话，别掉到兜底泄原始英文/状态码。
        return "视频模型暂时被限流，或额度 / 余额不足——过一会儿再试，或在『模型 → 视频』里换一个 / 检查账户。"
    if "超时" in msg or "timeout" in low:
        return "视频生成等太久了（可能在排队），稍后再试一次。"
    if "unsupportedmodel" in low or "not support" in low:
        return "此视频型号暂不可用，请确认账号有权限，或在「模型配置 → 视频」中换一个型号。"
    # 只有确带"key/密钥"语境的 invalid 才算密钥问题；裸 invalid（时长/尺寸/提示词等参数非法）绝不冤枉成"密钥无效"，
    # 免得把用户支去白重扫密钥（同 _friendly_image_error 的写法）。
    if ("401" in msg or "403" in msg or "无权限" in msg or "鉴权" in msg
            or "api key" in low or "apikey" in low or "ak/sk" in low
            or "unauthor" in low or "authenticat" in low or "credential" in low
            or ("key" in low and ("invalid" in low or "missing" in low))):
        return "视频模型的密钥无效或没有视频权限，去『模型 → 视频』检查一下。"
    return f"视频生成失败：{msg[:150]}"


def _video_ref_images(n_refs):
    """reference_last_images＝从对话最近的图里取几张作参考（新→旧；那张「最近图」也在池首；1~9 张）。没要 → 空列表。
    真调与试运行同一处取图（2026-09-26·自检 F-24）。"""
    if not n_refs:
        return []
    try:
        n = max(1, min(int(n_refs), 9))
    except (TypeError, ValueError):
        n = 1
    pool = list(_t._VIDEO_SOURCES)
    if not pool:
        # 后端没带 sourceImages（如外部通道）时退用本对话消息里的图（_CONV_IMAGES 新在后 → 倒序成新→旧）。
        pool = [x for x in reversed(_t._CONV_IMAGES or []) if isinstance(x, dict) and x.get("b64")]
    return pool[:n]


def tool_make_video(args):
    """做视频/生成真实视频：使用已选视频模型提交异步任务，返回 {text, side:{video:{b64,mime}}}。
    支持文生视频(只给 prompt)、图生视频首帧(animate_last_image=true，用对话里最近一张图作首帧)、
    以及 Seedance 2.0/2.5 的「多模态参考生视频」：多张参考图(reference_last_images)+参考视频(reference_video_url)+
    参考音频(reference_audio_url)+自动配音(generate_audio)+指定比例(ratio)/时长(seconds，2.5 最长 30 秒)。"""
    cfg = _t._VIDEO_GEN
    if not cfg:
        return "当前没有配置可用的视频模型，暂时做不了视频（可在『模型 → 视频』里指定一个，如火山方舟 doubao-seedance-2-5）。"
    prompt = (args.get("prompt") or "").strip() or "natural smooth cinematic motion"
    from .videoformat import video_format_enabled, format_video_b64
    _vf = _t._VIDEO_FORMAT if video_format_enabled(_t._VIDEO_FORMAT) else None
    seconds = args.get("seconds")
    if seconds is None:
        seconds = (_vf or {}).get("secondsPerImage") or 5
    animate = bool(args.get("animate_last_image"))
    # —— 参数（官方推荐 request body 直传·强校验；提示词保持干净）——
    ratio = (args.get("ratio") or (_vf or {}).get("aspect") or "adaptive").strip() or "adaptive"
    if ratio == "custom":
        ratio = "adaptive"
    resolution = (args.get("resolution") or "").strip()
    if not resolution:
        short_side = min(int((_vf or {}).get("width") or 1280), int((_vf or {}).get("height") or 720)) if _vf else 720
        resolution = "720p" if short_side <= 720 else "1080p" if short_side <= 1080 else "2k" if short_side <= 1440 else "4k"
    gen_audio = args.get("generate_audio")
    gen_audio = None if gen_audio is None else bool(gen_audio)
    ref_video_url = (args.get("reference_video_url") or "").strip()
    ref_audio_url = (args.get("reference_audio_url") or "").strip()
    # 多张参考图：reference_last_images＝从对话最近的图里取几张作参考（新→旧；那张「最近图」也在池首）。
    n_refs = args.get("reference_last_images")
    ref_imgs = _video_ref_images(n_refs)
    _local, _why = _video_local_image(args)  # 本机上的图（F-12）
    if _why:
        return _why
    ref_imgs, _local_first = _video_with_local(_local, ref_imgs, bool(n_refs or ref_video_url or ref_audio_url))
    if n_refs:
        if not ref_imgs:
            return ("我没找到可以作参考素材的图片——请先生成或发几张图（比如先说「画一张…」/直接发图），"
                    "再说「用这几张图做视频」，我就拿它们当参考素材来做。")
    ref_videos = [ref_video_url] if ref_video_url else []
    ref_audios = [{"url": ref_audio_url}] if ref_audio_url else []
    has_ref = bool(ref_imgs or ref_videos or ref_audios)
    # 首帧模式：与参考模式互斥（官方约束）。给了参考素材就走参考模式——那张最近图已在参考池首位，
    # 模型可在提示词里写「以第一张参考图为首帧」实现等效效果（官方文档明示此路可行）。
    src = _local_first
    if animate and not has_ref and not src:
        src = _t._VIDEO_SOURCE
        if not src:
            # 用户明确要把"上面那张图"做成视频，但当前对话里**没有可用的图**作首帧——
            # 不偷偷退化成"凭描述瞎生成一段无关视频"（那等于糊弄），如实告诉用户先给一张图（守"不假装成功"）。
            return "我没找到可以做成视频的图片——请先生成或发一张图（比如先说「画一只猫」），再说「把它做成视频」，我就用那张图来做。"
    # 参考素材和配音的限制与试运行使用同一套说明。
    from .video import input_issues as _vissues

    from . import video_framing
    try:
        full_shot = video_framing.requested(args)
    except ValueError as exc:
        return str(exc)
    _, _vnotes = _vissues(cfg.get("baseURL"), cfg.get("model"), n_images=len(ref_imgs), video_urls=ref_videos,
                          n_audios=len(ref_audios), first_frame=bool(src), seconds=seconds, generate_audio=gen_audio, resolution=resolution)
    try:
        from .video import generate_video as _gen

        def _vp(pct):  # 视频常要一两分钟——把进度实时播报出来，别让人黑屏干等（灵刻适配器会回调；火山路径忽略无妨）
            _t._task_status(f"视频生成中… {pct}%" if pct else "视频生成中…")

        vid = _gen(
            cfg.get("baseURL"), cfg.get("apiKey"), cfg.get("model"),
            video_framing.compose(prompt, bool(src)) if full_shot else prompt,
            image_b64=(src or {}).get("b64") if src else None,
            image_mime=(src or {}).get("mime", "image/jpeg") if src else "image/jpeg",
            seconds=seconds, resolution=resolution, ratio=ratio,
            reference_images=ref_imgs or None,
            reference_video_urls=ref_videos or None,
            reference_audios=ref_audios or None,
            generate_audio=gen_audio,
            on_progress=_vp, user_params=cfg.get("userParams"),
        )
    except Exception as e:  # noqa: BLE001  视频失败不崩，回友好中文让模型如实转述
        return _friendly_video_error(e)
    if not vid or not vid.get("b64"):
        return "视频没生成出来，稍后再试一次。"
    framing_note = ""
    if full_shot:
        vid, framing_note = video_framing.finish(vid, seconds, _t._task_status, keep_first=bool(src))
    format_note = ""
    if _vf:
        try:
            vid = format_video_b64(vid, _vf, _vf.get("logoB64"), apply_dimensions=not bool(args.get("ratio")))
        except Exception as e:  # noqa: BLE001 格式后处理失败必须明说，不能冒充已按默认格式输出
            format_note = "（模型已出片，但按默认视频格式处理失败，已保留模型原片：%s）\n" % str(e)[:240]
    _t._note_media_made("video", "视频")
    saved = _auto_save_assets_to_project([vid] if isinstance(vid, dict) else [], "video", prompt=prompt)
    save_note = ("\n\n已自动存进项目素材夹：" + saved[0][1] + "——代码里用这个相对路径引用（如 <video src=\"" + saved[0][1] + "\">）。") if saved else ""
    head = "".join("（%s。）\n" % n for n in _vnotes) + format_note
    _made = "视频已生成（%s「%s」）。" % ("首帧用的是" if _local_first else "第一张参考图是", _local["name"]) if _local else "视频已生成。"
    return {"text": head + _made + framing_note + save_note, "side": {"video": vid}}


_MEDIA_FORMATS = {
    "mp4": {"mov", "mp4", "m4a", "3gp", "3g2", "mj2"},
    "mov": {"mov", "mp4", "m4a", "3gp", "3g2", "mj2"},
    "m4v": {"mov", "mp4", "m4a", "3gp", "3g2", "mj2"},
    "m4a": {"mov", "mp4", "m4a", "3gp", "3g2", "mj2"},
    "webm": {"matroska", "webm"}, "mkv": {"matroska", "webm"},
    "avi": {"avi"}, "mpg": {"mpeg"}, "mpeg": {"mpeg"}, "wmv": {"asf"}, "ts": {"mpegts"},
    "mp3": {"mp3"}, "wav": {"wav"}, "aac": {"aac"}, "ogg": {"ogg"}, "oga": {"ogg"},
    "opus": {"ogg"}, "flac": {"flac"}, "wma": {"asf"},
}
_MEDIA_MIME = {
    "mp4": "video/mp4", "mov": "video/quicktime", "m4v": "video/x-m4v", "webm": "video/webm",
    "mkv": "video/x-matroska", "avi": "video/x-msvideo", "mpg": "video/mpeg", "mpeg": "video/mpeg",
    "wmv": "video/x-ms-wmv", "ts": "video/mp2t", "mp3": "audio/mpeg", "wav": "audio/wav",
    "m4a": "audio/mp4", "aac": "audio/aac", "ogg": "audio/ogg", "oga": "audio/ogg",
    "opus": "audio/opus", "flac": "audio/flac", "wma": "audio/x-ms-wma",
}
_MEDIA_VIDEO_ENCODERS = {
    "mp4": ("libx264", "aac"), "mov": ("libx264", "aac"), "m4v": ("libx264", "aac"),
    "mkv": ("libx264", "aac"), "avi": ("libx264", "aac"), "ts": ("libx264", "aac"),
    "webm": ("libvpx-vp9", "libopus"), "mpg": ("mpeg2video", "mp2"),
    "mpeg": ("mpeg2video", "mp2"), "wmv": ("wmv2", "wmav2"),
}
_MEDIA_AUDIO_ENCODERS = {
    "mp3": "libmp3lame", "wav": "pcm_s16le", "m4a": "aac", "aac": "aac",
    "ogg": "libopus", "oga": "libopus", "opus": "libopus", "flac": "flac", "wma": "wmav2",
}


class _MediaInputError(Exception):
    pass


def _media_arg(args, names, default=None):
    for key in names:
        if key in args and args[key] is not None:
            return args[key]
    return default


def _media_source(args, allowed=None):
    from pathlib import Path

    raw = str(_media_arg(args, ("source_path", "src_path", "path", "filename", "file"), "") or "").strip()
    raw = raw.strip('"').strip("'")
    if not raw:
        raise _MediaInputError("没给要读取的媒体源文件（source_path）。可填工作区文件名或经授权的本机路径。")
    if not _t._ALLOW_FS_READ:
        raise _MediaInputError("这里还没有读取本机文件的权限，不能读取媒体源文件；请先授权文件读取。")
    normalized = raw.replace("\\", "/")
    absolute = Path(raw).is_absolute() or bool(re.match(r"^[A-Za-z]:[\\/]|^\\\\", raw))
    if not absolute:
        if ".." in normalized.split("/"):
            raise _MediaInputError("媒体源路径含目录穿越（..），已拒绝。")
        if not os.environ.get("OWLAGENT_FS_ROOT", "").strip():
            raise _MediaInputError("这一轮没有对话工作区，按文件名找不到媒体源；请给经授权的本机绝对路径。")
    try:
        full = fsafety.resolve_for_read(raw)
    except fsafety.SafetyError as exc:
        raise _MediaInputError("媒体源路径未通过安全读取检查（可能越界、敏感或未经授权）。") from exc
    if not absolute:
        root = fsafety.managed_root().resolve()
        try:
            full.relative_to(root)
        except ValueError as exc:
            raise _MediaInputError("媒体源路径逃出对话工作区，已拒绝。") from exc
        if not full.is_file() and "/" not in normalized.strip("/"):
            hit = _t._find_stashed_upload_on_disk(raw)
            if hit:
                try:
                    full = fsafety.resolve_for_read(hit)
                except fsafety.SafetyError as exc:
                    raise _MediaInputError("按名找到的媒体源未通过安全读取检查。") from exc
                try:
                    full.relative_to(root)
                except ValueError as exc:
                    raise _MediaInputError("按名找到的媒体源逃出对话工作区，已拒绝。") from exc
    if not full.is_file():
        raise _MediaInputError("没找到这个媒体源文件；请按清单中的显示名或真实路径重试。")
    try:
        if full.stat().st_size <= 0:
            raise _MediaInputError("媒体源文件是空文件（0 字节），不能探测或裁剪：%s" % full.name)
    except OSError as exc:
        raise _MediaInputError("读不到媒体源文件的大小：%s" % full.name) from exc
    if full.suffix.lower().lstrip(".") not in (allowed or _MEDIA_FORMATS):
        raise _MediaInputError("媒体源扩展名不受支持或无法确认：%s" % full.name)
    return full


def _media_duration(probe):
    from .videoqa import _number

    fmt = probe.get("format") or {}
    value = _number(fmt.get("duration_s"))
    if value is not None and value > 0:
        return value
    candidates = []
    for kind in ("video", "audio"):
        stream = probe.get(kind) or {}
        item = _number(stream.get("duration_s"))
        if item is not None and item > 0:
            candidates.append(item)
    return max(candidates) if candidates else None


def _media_probe_path(path, *, metadata_only=False):
    from . import screencut, videoqa

    ffprobe = videoqa._ffprobe_bin(screencut._ffmpeg_bin())
    # 剪辑前只读取元数据。成片仍做全量解码，独立探测工具仍逐帧计数。
    probe = videoqa.probe_media(ffprobe, str(path), require_video=False, count_frames=not metadata_only)
    ext = path.suffix.lower().lstrip(".")
    expected = _MEDIA_FORMATS.get(ext)
    if not expected:
        raise _MediaInputError("媒体源扩展名不受支持：%s" % path.name)
    actual = str((probe.get("format") or {}).get("format_name") or "")
    if not actual or not expected.intersection(actual.split(",")):
        raise _MediaInputError("扩展名 .%s 与真实容器格式%s不符，已拒绝。" % (ext, actual or "（未识别）"))
    from .convmirror import _MIRROR_VIDEO_EXTS

    if ext in _MIRROR_VIDEO_EXTS and not probe.get("video"):
        raise _MediaInputError("扩展名 .%s 是视频格式，但文件里没有视频流。" % ext)
    if ext not in _MIRROR_VIDEO_EXTS and not probe.get("audio"):
        raise _MediaInputError("扩展名 .%s 是音频格式，但文件里没有音频流。" % ext)
    return probe


def _media_probe_error(exc, action="探测"):
    code = getattr(exc, "code", "")
    if code in ("ffprobe_exception", "ffprobe_failed", "ffprobe_json_error", "ffprobe_schema_error", "no_media_stream"):
        return "媒体%s失败：FFprobe 无法识别真实文件内容，文件可能损坏，或扩展名与内容不符。" % action
    return "媒体%s未完成：%s。" % (action, getattr(exc, "message", "读取失败"))


def _media_seconds(value, label):
    import math

    if isinstance(value, bool) or value is None:
        raise _MediaInputError("%s 必须是秒数或 HH:MM:SS 时间。" % label)
    try:
        if isinstance(value, str) and ":" in value:
            parts = value.strip().split(":")
            if len(parts) not in (2, 3):
                raise ValueError
            numbers = [float(part) for part in parts]
            if any(part < 0 for part in numbers) or numbers[-1] >= 60 or (len(numbers) == 3 and numbers[-2] >= 60):
                raise ValueError
            seconds = numbers[-1] + numbers[-2] * 60 + (numbers[-3] * 3600 if len(numbers) == 3 else 0)
        else:
            seconds = float(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise _MediaInputError("%s 不是合法时间；请用非负秒数或 HH:MM:SS。" % label) from exc
    if not math.isfinite(seconds) or seconds < 0:
        raise _MediaInputError("%s 不能是负数、NaN 或无穷大。" % label)
    return seconds


def _media_trim_bounds(args, source_duration):
    if source_duration is None or source_duration <= 0:
        raise _MediaInputError("FFprobe 没读到有效的源时长，不能安全裁剪。")
    start = _media_seconds(_media_arg(args, ("start", "start_s", "start_seconds"), 0), "start")
    seconds_raw = _media_arg(args, ("seconds", "duration", "duration_s"))
    end_raw = _media_arg(args, ("end", "end_s", "end_seconds"))
    if seconds_raw is not None and end_raw is not None:
        raise _MediaInputError("seconds 与 end 只能给一个，避免裁剪长度互相矛盾。")
    if seconds_raw is None and end_raw is None:
        raise _MediaInputError("要给裁剪长度 seconds（如 5 或 4.75），或给结束时间 end。")
    if seconds_raw is not None:
        length = _media_seconds(seconds_raw, "seconds")
        if length <= 0:
            raise _MediaInputError("seconds 必须大于 0。")
        end = start + length
    else:
        end = _media_seconds(end_raw, "end")
        length = end - start
        if length <= 0:
            raise _MediaInputError("end 必须晚于 start，不能零长或倒序裁剪。")
    if start >= source_duration:
        raise _MediaInputError("start %.6f 秒超出源时长 %.6f 秒。" % (start, source_duration))
    if end > source_duration + 0.001:
        raise _MediaInputError("裁剪终点 %.6f 秒超出源时长 %.6f 秒；不会静默截短或假装成功。" % (end, source_duration))
    return start, end, length


def _media_output_target(source, length, extension=None):
    import uuid
    from pathlib import Path

    if not os.environ.get("OWLAGENT_FS_ROOT", "").strip():
        raise _MediaInputError("这一轮没有对话工作区，裁剪结果没有安全落点；原片未改动。")
    root = fsafety.managed_root().resolve()
    label = ("%.6f" % length).rstrip("0").rstrip(".").replace(".", "_")
    stem = source.stem[:80] or "media"
    base = "%s_trim_%ss" % (stem, label)
    suffix_ext = str(extension or source.suffix).lower()
    if not suffix_ext.startswith("."):
        suffix_ext = "." + suffix_ext
    for index in range(1, 1000):
        suffix = "" if index == 1 else "_%d" % index
        candidate = root / (base + suffix + suffix_ext)
        if candidate.exists() or candidate.is_symlink():
            continue
        target = Path(fsafety.resolve_in_root(str(candidate)))
        try:
            target.relative_to(root)
        except ValueError as exc:
            raise _MediaInputError("裁剪落点逃出对话工作区，已拒绝。") from exc
        token = ".%s.%s.tmp%s" % (target.stem, uuid.uuid4().hex, target.suffix)
        return target, root / token
    raise _MediaInputError("同名裁剪结果太多，无法安全分配一个不覆盖旧文件的新名字。")


def _media_ffmpeg_args(ext, probe):
    args = []
    if ext in _MEDIA_VIDEO_ENCODERS:
        video_codec, audio_codec = _MEDIA_VIDEO_ENCODERS[ext]
        args += ["-map", "0:v:0", "-map", "0:a:0?", "-c:v", video_codec]
        if video_codec == "libx264":
            args += ["-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"]
        elif video_codec == "libvpx-vp9":
            args += ["-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1", "-pix_fmt", "yuv420p"]
        if probe.get("audio"):
            args += ["-c:a", audio_codec]
    else:
        args += ["-map", "0:a:0", "-vn", "-c:a", _MEDIA_AUDIO_ENCODERS[ext]]
    if ext in ("mp4", "mov", "m4v", "m4a"):
        args += ["-movflags", "+faststart"]
    return args


def _media_number_text(value):
    return ("%.6f" % value).rstrip("0").rstrip(".")


def tool_probe_media(args):
    """tool_probe_media(args: dict)：读取真实 FFprobe 流信息，成功返回 {text, side.media_probe}。"""
    if not isinstance(args, dict):
        return "probe_media 的参数必须是对象。"
    try:
        source = _media_source(args)
        probe = _media_probe_path(source)
        report = dict(probe)
        report.update({
            "ok": True, "name": source.name, "path": str(source), "src_path": str(source),
            "duration_s": _media_duration(probe), "scope": "ffprobe_metadata_not_content_review",
        })
        text = "真实 FFprobe 媒体信息（不代表内容或审美验收）：\n" + json.dumps(report, ensure_ascii=False, allow_nan=False)
        return {"text": text, "side": {"media_probe": report}}
    except _MediaInputError as exc:
        return str(exc)
    except Exception as exc:  # noqa: BLE001 子进程 stderr / 环境配置不回灌，避免泄密
        from .videoqa import QaError

        if isinstance(exc, QaError):
            return _media_probe_error(exc)
        return "媒体探测未完成（%s）；没有把未读取的文件当成成功。" % type(exc).__name__


def _publish_trim(temp_path, target):
    """只发布同目录中已验证的文件，竞态时绝不覆盖别人的产物。"""
    if os.name == "nt":
        # Windows 的 rename 在目标已存在时会失败，且无需文件系统支持硬链接。
        os.rename(temp_path, target)
    else:
        # POSIX rename 会覆盖目标，继续用原子 link；临时名统一在 finally 清理。
        try:
            os.link(temp_path, target)
        except FileExistsError:
            raise
        except OSError:
            # U 盘的 exFAT、部分网络盘不支持硬链接：独占新建目标再复制，同名文件已存在时照样失败，绝不覆盖。
            with open(temp_path, "rb") as source, open(target, "xb") as out:
                try:
                    shutil.copyfileobj(source, out, 1 << 20)
                except BaseException:
                    os.unlink(target)  # 只写了一半（多半是盘满了），不能留下一个打不开的成品
                    raise


def tool_rig_vehicle(args):
    """只读现有 GLB，通过普通文件通道返回新副本，不使用任何服务商连接。"""
    from . import wheel_rig, vehicle_film

    try:
        source = _media_source(args, {"glb"})
        if source.stat().st_size > 64 * 1024**2:
            return "车轮处理支持 64 MB 以内的 GLB，原件未改动。"
        data = source.read_bytes()
    except (_MediaInputError, OSError) as exc:
        return str(exc) if isinstance(exc, _MediaInputError) else "读取模型失败，原件未改动。"
    count = args.get("wheel_count")
    if count is not None and (type(count) is not int or not 2<=count<=16):
        return "请省略轮数自动识别，或填写 2 到 16 的整数。"
    if args.get("output", "glb") != "glb":
        from . import videoqa
        import subprocess

        try:
            music = None
            if args.get("music_path") and vehicle_film._layout(args)[0] > 1:
                music = _media_source({"source_path": args["music_path"]}, {"mp3", "wav", "aac", "m4a", "ogg", "flac"})
            return vehicle_film.product(args, data, count, music, _t._task_status)
        except (_MediaInputError, ValueError) as exc:
            return str(exc)
        except (OSError, RuntimeError, subprocess.SubprocessError, videoqa.QaError):
            return "本地渲染未完成，请检查三维动画和音视频处理组件及素材。原件未改动，无需重新申请建模。"
    try:
        result, wheels = vehicle_film.prepare(data,count,_t._task_status,args,args.get("seconds"))
    except ValueError as exc:
        return str(exc)
    doc,_ = wheel_rig._unpack(result)
    e = doc["nodes"][0]["extras"]
    if e.get("driveVersion"):
        from . import vehicle_assembly
        note = f"已装配 {wheels} 个独立滚动的车轮，含{vehicle_assembly.receipt(doc)}演示。"
        note += vehicle_assembly.changes(e) + "仅供展示。"
    else:
        note = wheel_rig.receipt("converted" if e.get("sourceWheels")!=wheels else "six" if wheels==6 else "fitted")
    return {"text": note + "原件未改动。",
            "side": {"file": {"name": source.stem[:72] + "-车轮动画", "ext": "glb",
                               "mime": "model/gltf-binary", "b64": base64.b64encode(result).decode("ascii")}}}


def _layout_sources(source, probe):
    """逐个按同一规则检查工作区或已授权路径，同一文件只探测一次。"""
    checked = {source: probe}

    def resolve(ref):
        path = source if ref is None else _media_source({"source_path": ref})
        if path not in checked:
            checked[path] = _media_probe_path(path, metadata_only=True)
        report = checked[path]
        track = report.get("video")
        if not track:
            raise _MediaInputError("剪辑镜头必须有视频轨。")
        return path, track.get("duration_s") or _media_duration(report), bool(report.get("audio"))

    return resolve


def _add_music(ff, source, target, seconds, keep_source, original=None):
    import tempfile
    from pathlib import Path
    from . import project_audio

    with tempfile.TemporaryDirectory(prefix=".owl-score-", dir=target.parent) as tmp:
        try:
            score, duration = project_audio.prepare_music(ff, source, Path(tmp), seconds, _t._task_status)
            project_audio.mix(ff, score, target, [], seconds, (0., duration), keep_source=keep_source,
                              status=_t._task_status, video_source=original)
        except ValueError as exc:
            raise _MediaInputError(f"配乐未完成，原片保留。{exc}") from exc


def tool_trim_video(args):
    """tool_trim_video(args: dict)：真实 FFmpeg 裁剪并读回验证，成功只交付一个新音视频文件。"""
    if not isinstance(args, dict):
        return "trim_video 的参数必须是对象。"
    from . import media_budget
    temp_path = None
    created = None
    try:
        from . import procutil, screencut, videoqa

        layout = args.get("layout")
        timeline = None
        sequence = isinstance(layout, dict) and layout.get("mode") == "sequence"
        # 未单列主片时，顺序剪辑允许以第一镜作为画幅参考。
        if sequence and _media_arg(args, ("source_path", "src_path", "path", "filename", "file")) is None:
            panels = layout.get("panels")
            if isinstance(panels, list) and panels and isinstance(panels[0], dict):
                args = {**args, "source_path": panels[0].get("source_path")}
        source = _media_source(args)
        source_probe = _media_probe_path(source, metadata_only=True)
        source_duration = _media_duration(source_probe)
        track = source_probe.get("video")
        if layout is not None and not track:
            raise _MediaInputError("音频不能使用视频画面版式。")
        finish = args.get("finish")
        expected_audio = bool(source_probe.get("audio"))
        music = None
        music_mode = args.get("music_mode", "mix")
        if args.get("music_path") is not None or "music_mode" in args:
            if finish or not track or not args.get("music_path") or music_mode not in ("mix", "replace"):
                raise _MediaInputError("给视频配乐请提供 music_path，选择 mix 混入原声或 replace 替换原声，不与 finish 混用。")
            music = _media_source({"source_path": args["music_path"]}, {"mp3", "wav", "aac", "m4a", "ogg", "flac"})
            _media_probe_path(music, metadata_only=True)
        bounds = ("start", "end", "start_s", "end_s", "start_seconds", "end_seconds")
        duration = _media_arg(args, ("seconds", "duration", "duration_s"))
        resolve = _layout_sources(source, source_probe)
        full_length = False
        if finish:
            if layout is not None or _media_arg(args, bounds) is not None:
                raise _MediaInputError("音视频优化请单独使用，不要同时指定起止时间或版式。")
            if finish not in ("music", "full_shot") or not source_duration:
                raise _MediaInputError("请核对素材时长和处理方式。")
            start, end = 0, source_duration
            length = _media_seconds(end if duration is None else duration, "seconds")
            if finish == "music":
                if track or not expected_audio or not 1 <= length <= 600:
                    raise _MediaInputError("请提供纯音乐文件和 1 到 600 秒的目标时长。")
            elif not track or abs(end - length) > .26:
                raise _MediaInputError("完整构图只用于视频，输出长度应与原片一致。")
        elif sequence:
            from . import video_layout

            if _media_arg(args, bounds) is not None:
                raise _MediaInputError("顺序剪辑请在每个镜头内指定起点和时长，无需设置整片起止时间。")
            try:
                timeline = video_layout.sequence(layout, track, resolve)
            except (ValueError, TypeError, OverflowError) as exc:
                raise _MediaInputError(f"请检查剪辑时间线。{exc}") from exc
            fps = timeline[0][2]
            start, end = 0, timeline[2] / fps
            length = end
            if duration is not None and abs(_media_seconds(duration, "seconds") - length) > .5 / fps + 1.e-9:
                raise _MediaInputError(f"含转场的成片应为 {length:.4f} 秒，请调整镜头或省略总时长。")
            expected_audio = any(shot["audio"] for shot in timeline[1])
        elif (music or layout is not None) and _media_arg(args, bounds) is None and duration is None:
            length = track.get("duration_s") or source_duration
            if not length:
                raise _MediaInputError("无法读到有效的视频时长，请先检查原片。")
            start, end = 0, length
            full_length = True
        else:
            start, end, length = _media_trim_bounds(args, source_duration)
        if music and not .25 <= length <= 600:
            raise _MediaInputError("合入配乐支持 0.25 到 600 秒的成片。")
        profile = _t._VIDEO_FORMAT if track else None
        container = (profile or {}).get("container") or ("mp4" if layout is not None or music else None)
        if container is not None and container not in {"mp4", "mov"}:
            container = "mp4"
        if finish:
            container = "mp3" if finish == "music" else container or "mp4"
        target, temp_path = _media_output_target(source, length, container)
        ffmpeg = screencut._ffmpeg_bin()
        geometry = None
        music_added = False
        if finish == "music":
            from . import music_timing
            if source.stat().st_size > 64 * 1024 * 1024:
                raise _MediaInputError("本地配乐调整支持 64 MB 以内的文件。")
            original = {"b64": base64.b64encode(source.read_bytes()).decode("ascii")}
            result, note = music_timing.finish(original, round(length, 3), True, _t._task_status)
            if result is original:
                return note
            temp_path.write_bytes(base64.b64decode(result["b64"]))
        elif finish == "full_shot":
            from . import video_framing
            changed, note = video_framing.protect(ffmpeg, source, temp_path, length, _t._task_status)
            if not changed:
                return note
        elif layout is not None:
            from . import video_layout

            try:
                if timeline:
                    geometry = video_layout.render_sequence(ffmpeg, timeline, temp_path,
                                                            mute=bool(music and music_mode == "replace"),
                                                            status=_t._task_status)
                else:
                    geometry = video_layout.render(ffmpeg, source, source_probe, start, length, layout, temp_path,
                                                   lambda ref: resolve(ref)[:2], status=_t._task_status)
            except (TypeError, ValueError, OverflowError) as exc:
                raise _MediaInputError(f"请检查视频版式与镜头时间。{exc}") from exc
        elif (music and full_length and not profile and source.suffix.lower() in (".mov", ".mp4")
              and track.get("codec") in ("h264", "hevc", "av1")):
            # 只加配乐，直接沿用视频压缩流。
            _add_music(ffmpeg, music, temp_path, length, expected_audio and music_mode == "mix", source)
            music_added = True
        else:
            cmd = [
                ffmpeg, "-n", "-hide_banner", "-nostats", "-i", str(source),
                "-ss", _media_number_text(start), "-t", _media_number_text(length),
                "-map_metadata", "-1", "-map_chapters", "-1",
            ] + _media_ffmpeg_args(target.suffix.lower().lstrip("."), source_probe) + [str(temp_path)]
            lane = "video" if source_probe.get("video") else "audio-fit"
            jobs = media_budget.video_jobs()
            with media_budget.slot(lane, jobs if lane == "video" else min(2, jobs), _t._task_status):
                proc = procutil.run(media_budget.ffmpeg_cmd(cmd), capture_output=True, bind_lifetime=True, timeout=3600)
            if proc.returncode != 0:
                raise _MediaInputError("FFmpeg 裁剪进程失败（退出码 %s）；未交付半成品，原片保留。" % proc.returncode)
        if not temp_path.is_file() or temp_path.stat().st_size <= 0:
            raise _MediaInputError("FFmpeg 没有产出非空文件；未报完成，原片保留。")
        if profile:
            import tempfile
            from .videoformat import VideoFormatError, apply_video_format

            with tempfile.TemporaryDirectory(prefix=".trim-video-format-", dir=temp_path.parent) as folder:
                formatted = os.path.join(folder, "formatted" + target.suffix)
                try:
                    if geometry:
                        profile = {**profile, "fps": geometry[2]}
                    apply_video_format(str(temp_path), formatted, profile, profile.get("logoB64"), apply_dimensions=not geometry)
                except (VideoFormatError, ValueError, TypeError, OSError) as exc:
                    raise _MediaInputError("裁剪成功，但默认视频格式处理失败；未交付未处理文件。%s" % exc) from exc
                os.replace(formatted, temp_path)
        if music and not music_added:
            film_track = _media_probe_path(temp_path, metadata_only=True).get("video") or {}
            _add_music(ffmpeg, music, temp_path, film_track.get("duration_s") or length, expected_audio and music_mode == "mix")
        output_probe = _media_probe_path(temp_path, metadata_only=True)
        if geometry:
            track = output_probe.get("video") or {}
            if geometry[:2] != (track.get("width"), track.get("height")) or abs((track.get("fps") or 0) - geometry[2]) > .05:
                raise _MediaInputError("成片尺寸或帧率与要求不符，未交付。")
            if track.get("frame_count") != (timeline[2] if timeline else round(length * geometry[2])):
                raise _MediaInputError("成片帧数与镜头时间线不符，原片保留。")
        actual_duration = _media_duration(output_probe)
        if actual_duration is None or abs(actual_duration - length) > 0.25:
            raise _MediaInputError(
                "裁剪结果读回时长%s 秒，与请求的 %.6f 秒不符；未交付。" % (
                    "未知" if actual_duration is None else "%.6f" % actual_duration, length,
                )
            )
        if (expected_audio or bool(music)) != bool(output_probe.get("audio")):
            raise _MediaInputError("裁剪结果读回时音轨丢失或异常新增；未交付。")
        videoqa.decode_media(ffmpeg, str(temp_path))
        _publish_trim(temp_path, target)
        created = target
        size = target.stat().st_size
        if size <= 0:
            raise _MediaInputError("最终交付文件为空；未交付。")
        _t._note_file_state(target)
        ext = target.suffix.lower().lstrip(".")
        event = {
            "name": target.stem, "mime": _MEDIA_MIME.get(ext, "application/octet-stream"), "ext": ext,
            "saved_path": str(target), "src_path": str(target), "duration_s": actual_duration,
        }
        if size > _t._CMD_CARD_MAX_BYTES:
            event["source_path"] = str(target)
        else:
            event["b64"] = base64.b64encode(target.read_bytes()).decode("ascii")
        cloud = os.environ.get("OWLAGENT_PUBLIC_MODE") == "1"
        display = target.name if cloud else target
        text = (
            "已完成真实 FFmpeg 裁剪并读回验证（时长、流信息与全量解码；不代表内容或审美验收）。\n"
            "输出：%s\n实际时长：%.6f 秒；请求区间：%.6f–%.6f 秒。\n原片保留：%s"
            % (display, actual_duration, start, end, source.name if cloud else source)
        )
        from .convmirror import _MIRROR_VIDEO_EXTS

        if finish:
            text = f"{note}\n输出文件「{display}」。原件已保留。"
        if timeline:
            text = (f"已完成 {len(timeline[1])} 个镜头的剪辑与解码检查，共 {timeline[2]} 帧，时长 {length:.4f} 秒。"
                    f"\n输出文件「{display}」。原件已保留。")
        if geometry:
            text += "\n已按指定版式输出 %d×%d，%d fps。" % geometry
            if expected_audio and not (music and music_mode == "replace"):
                text += "原声随镜头切换。" if timeline else "声音来自主片，分镜静音。"
        elif profile:
            text += "\n已按当前角色的默认视频格式输出画幅、帧率、封装与 LOGO；未启用时保持原裁剪逻辑。"
        if music:
            text += "\n配乐已按成片时长对齐。" + ("保留原声，配乐随原声压低。" if expected_audio and music_mode == "mix" else "成片仅保留配乐。")
        result = {"text": text, "side": {"video": event} if ext in _MIRROR_VIDEO_EXTS else {"file": event}}
        created = None  # 成功交付的文件不能走异常清理
        return result
    except _MediaInputError as exc:
        return str(exc)
    except Exception as exc:  # noqa: BLE001 不把 ffmpeg stderr、环境或配置原文回灌给模型
        from .videoqa import QaError

        if isinstance(exc, media_budget.QueueTimeout):
            return "本机视频处理排队超时，原片已保留。请稍后继续处理原文件，无需重新生成。"
        if isinstance(exc, QaError):
            return _media_probe_error(exc, "裁剪后验证")
        return "媒体裁剪未完成（%s）；未交付未验证文件，原片保留。" % type(exc).__name__
    finally:
        if created is not None:
            try:
                created.unlink()
            except OSError:
                pass
        if temp_path is not None:
            try:
                temp_path.unlink()
            except OSError:
                pass


def tool_propose_plans(args):
    """复杂任务·需求不明确时的「方案选择向导」（用户 2026-08-15 目标·08-17 升级多步向导）：
    支持两种入参形态——
      · 单步（向后兼容）：question + plans[2~3 个 {title,detail}] + recommended
      · 多步向导：steps[1~4 个 {question, options[2~4 个 {title,detail}], recommended?}]——任务有多个决策点时逐步确认。
    返回 {text, side:{plans}}——agent 循环转成 {type:'plans'} 事件给前端渲染向导卡：
    编号选项可点、可自定义填写、可跳过某步、可上一步/下一步；30 秒不选系统自动按推荐执行。"""
    def _norm_step(q, opts, rec):
        items = []
        if isinstance(opts, list):
            for p in opts[:4]:
                if isinstance(p, dict):
                    t = str(p.get("title") or "").strip()
                    d = str(p.get("detail") or "").strip()
                    if t:
                        items.append({"title": t[:80], "detail": d[:400]})
        try:
            r = int(rec or 0)
        except (TypeError, ValueError):
            r = 0
        if not (0 <= r < len(items)):
            r = 0
        return {"question": str(q or "")[:300], "items": items, "recommended": r}

    steps = []
    raw_steps = args.get("steps")
    if isinstance(raw_steps, list):
        for s in raw_steps[:4]:
            if isinstance(s, dict):
                st = _norm_step(s.get("question"), s.get("options") or s.get("plans"), s.get("recommended"))
                if st["items"]:
                    steps.append(st)
    if not steps:
        # 单步形态（向后兼容）
        st = _norm_step(args.get("question"), args.get("plans"), args.get("recommended"))
        if st["items"]:
            steps.append(st)
    if not steps or len(steps[0]["items"]) < 2:
        return ("方案卡没生成出来：至少要给两个（建议三个）各有标题的选项。"
                "请把方案想清楚（各自怎么做、产出什么、大概多久），再调一次本工具。"
                "任务有多个决策点时用 steps 多步形态（每步一个问题+各自选项）。")
    first = steps[0]
    n_opts = len(first["items"])
    rec = first["recommended"]
    # 无人值守（定时任务/外部通道·2026-08-17 三面共用对齐）：没有前端界面，卡片出不去、30 秒自动选也没人触发——
    # 退回「编号文字列表」：把方案原文渲染成编号文本交给模型原样发，用户回「数字」即选（下一轮回进来模型自然接上）。
    lines = []  # 方案原文渲染成编号文字（无人值守发给用户 / 试运行给模型看，同一处）
    multi = len(steps) > 1
    for si, st in enumerate(steps):
        if multi:
            lines.append(f"【第{si + 1} 步·{st['question'] or '请选择'}】")
        elif st["question"]:
            lines.append(st["question"])
        for j, it in enumerate(st["items"]):
            rec_mark = "（推荐）" if j == st["recommended"] else ""
            detail = f"——{it['detail']}" if it.get("detail") else ""
            lines.append(f"{j + 1}. {it['title']}{rec_mark}{detail}")
    body = "\n".join(lines)
    if _t.is_dry_run(args):  # 试运行（2026-09-27）：核对与真发卡同一处，卡片不发出去、不会倒计时自动开工
        return ("【试运行·方案卡】只核对了，卡片没发出去，也不会倒计时自动按推荐开工。\n"
                f"真做时卡片共 {len(steps)} 步，内容如下：\n" + body + "\n去掉 dry_run 再调一次就是真发卡。")
    if _t._UNATTENDED:
        return ("现在是无人值守场景（外部通道/定时任务），出不了方案卡片。"
                "请把下面的方案**原样**发给用户，请他直接回复数字或文字来选（多步就逐步问或请他按「1-2、2-1」这样一次回全）；"
                "他回复后**直接按选择执行、不再反问**。方案如下：\n" + body)
    side = {
        # 多步向导主形态
        "steps": steps,
        # 单步兼容字段（老前端/老链路读这三个）
        "question": first["question"], "items": first["items"], "recommended": rec,
    }
    label = "一二三" [rec] if rec < 3 else str(rec + 1)
    text = (f"方案选择卡已发给用户（共 {len(steps)} 步·首步 {n_opts} 个选项·推荐方案{label}已标出）——"
            "等用户点选即可，选完结果会作为下一条指令进来，届时直接执行、不再反问。")
    return {"text": text, "side": {"plans": side}}


def _friendly_threed_error(e):
    """把 3D 生成的技术报错翻成中文人话——一律中文、绝不把接口的英文原文 / 代码抛给用户
    （用户 2026-07-10「make_3d 工具运行提示都用中文，不要有英文和代码」）。"""
    if isinstance(e, RuntimeError) and str(e).startswith(("混元 3D", "Tripo", "三维模型生成失败", "当前服务商没有提供可用的", "未能确认混元 3D", "未能确认Tripo")):
        return str(e)
    msg = str(e)
    low = msg.lower()
    if ("429" in msg or "频繁" in msg or "too frequent" in low or "rate limit" in low
            or "quota" in low or "额度" in msg or "余额" in msg or "insufficient" in low):
        return "3D 模型暂时被限流，或额度 / 余额不足——过一会儿再试，或到『模型 → 生图 → 3D图』检查账户。"
    if "超时" in msg or "timeout" in low or "timed out" in low:
        return "3D 生成等太久了（3D 任务通常要几分钟到十几分钟，可能在排队），稍后再试一次。"
    # 模型不存在 / 没访问权限（火山方舟 404 原文：the model or endpoint ... does not exist, or you
    #   do not have access to it）——真机最常见的一条，本质是「这把密钥还没开通 3D / 套餐里不含 3D」。
    #   给可照做的中文指引，绝不把那句英文原文抛出去。放在鉴权分支之前拦（它自带 access/exist 字样）。
    if ("does not exist" in low or "not exist" in low or "no access" in low
            or "do not have access" in low or "not found" in low or "无权访问" in msg
            or "unsupportedmodel" in low or "not support" in low or "unsupported" in low
            or (" 404" in msg or "：404" in msg or "接口 404" in msg)):
        return ("这个 3D 模型现在用不了：多半是你的火山方舟账号还没开通 3D 生成（豆包 Seed3D），"
                "或当前这把密钥的套餐里不含 3D。请到火山方舟控制台确认「豆包 Seed3D」已开通、"
                "且这把密钥有权调用它，再回来重试。")
    # 裸 invalid（格式/精度等参数非法）绝不冤枉成"密钥无效"——只有确带 key 语境的 invalid 才算（同 _friendly_video_error）。
    if ("401" in msg or "403" in msg or "无权限" in msg or "鉴权" in msg
            or "api key" in low or "apikey" in low or "ak/sk" in low
            or "unauthor" in low or "authenticat" in low or "credential" in low
            or ("key" in low and ("invalid" in low or "missing" in low))):
        return "3D 模型的密钥无效或没有 3D 生成权限，去『模型 → 生图 → 3D图』检查一下。"
    # 兜底：未知错也给中文人话，不把英文原文 / 堆栈整段抛出去（用户要「都用中文，不要有英文和代码」）。
    return "3D 没生成出来，请稍后再试一次；若一直不行，到『模型 → 生图 → 3D图』检查 3D 模型与账户是否正常。"


# hyper3d 系支持「文生3D」（没图也能凭描述建模）；doubao-seed3d / hitem3d 仅「图生3D」（必须有图）。
_THREED_TEXT_CAPABLE_RE = re.compile(r"hyper3d|^hy-3d-(?:3\.[01]|express)$|^tripo-3d-(?:3\.[15]|p[12])$", re.I)


def tool_make_3d(args):
    """做 3D 模型 / 生成三维模型：用后端注入的 3D 模型(threedGen)调火山方舟 3D 异步任务接口，
    返回 {text, side:{file:{name,mime,ext,b64}}}（一张 .glb 下载卡片，复用通用文件通道）。
    图生3D（默认，用对话里最近一张图作参照）与文生3D（支持 hyper3d 和混元 3.0/3.1，凭描述建模）都支持——
    三维文件不能像视频那样内联播放，故走「下载卡片」交付，让用户下载后用 3D 查看器 / Blender 打开。"""
    cfg = _t._THREED_GEN
    if not cfg:
        return "当前没有配置可用的 3D 模型，暂时做不了 3D（可到『模型配置 → 生图与三维』分配一个）。"
    prompt = (args.get("prompt") or "").strip()
    title = (args.get("title") or "").strip()
    fileformat = (args.get("fileformat") or "glb").strip()
    model = cfg.get("model") or ""
    text_capable = bool(_THREED_TEXT_CAPABLE_RE.search(model))
    from . import wheel_rig
    try:
        rig = wheel_rig.requested(args)
    except ValueError as exc:
        return str(exc)

    # 图生3D 源图：会话里最近一张图（与图生视频共用 _VIDEO_SOURCE）。默认「有图就用图」（3D 三家里两家只支持图生3D）；
    # 用户明确说「不看图，凭描述做」（use_last_image=false）时才纯文生3D。
    use_image = args.get("use_last_image")
    src = _t._VIDEO_SOURCE
    image_b64 = None
    image_mime = "image/jpeg"
    if str(args.get("image_path") or "").strip():  # 本机上的一张图（2026-09-28 本机自检 F-19：改图、图生视频、抠图都能给本机图，唯独 3D 要先把图发进对话）
        loc, why = _image_at(args.get("image_path"))
        if why:
            return why
        image_b64, image_mime = loc["b64"], loc["mime"]
    elif src and src.get("b64") and use_image is not False:
        image_b64 = src.get("b64")
        image_mime = src.get("mime", "image/jpeg")

    if not image_b64 and not text_capable:
        # 该模型只支持图生3D，但对话里没有可用的图——不偷偷退化 / 不假装，如实让用户先给一张图（守"不假装成功"）。
        return "这个 3D 模型只支持「图生3D」——请先生成或发一张图（比如先说「画一把木椅」），再说「把它做成 3D 模型」，我就据这张图建模。"
    if not image_b64 and not prompt:
        return "没收到要做什么样的 3D 模型——用一句话描述（如「一把北欧风实木椅」），或先给我一张图我据图建模。"

    safe_title = "".join(c for c in (title or prompt) if c not in '\\/:*?"<>|').strip()[:40] or "3D模型"
    from .threed import format_note as _fmt_note

    _fnote = _fmt_note(fileformat)  # 要的格式出不了就按 glb 出——回执写明（与试运行同一句·绝不悄悄换）
    _fhead = ("（%s。）\n" % _fnote) if _fnote else ""

    # 后台异步投递（用户 2026-07-10）：3D 动辄几分钟到十几分钟，一次对话里同步死等既脆弱（任一层超时/网络抖动
    #   就报失败）又逼用户干等。后端在「对话窗口」这一路会把 threedGen.asyncDeliver 置真——此时只**建任务**、
    #   立刻把任务 id 交给后端持久化，由后端扫描器隔间隔轮询、好了自动把模型投回这条对话（用户不用守着等）。
    #   其它调用路径（外部通道 / 定时任务 / 接口服务）不设此旗，仍走下面同步路径拿内联文件·零回归。
    if cfg.get("asyncDeliver"):
        if cfg.get("queueFull"):
            return "后台三维任务已排满，本次未向服务商提交。请稍后再试，已有任务会继续处理。"
        try:
            from .threed import create_3d_task as _create

            created = _create(
                cfg.get("baseURL"), cfg.get("apiKey"), model, prompt or "3d model",
                image_b64=image_b64, image_mime=image_mime, fileformat=fileformat,
            )
        except Exception as e:  # noqa: BLE001  建任务失败不崩，回友好中文让模型如实转述
            return _friendly_threed_error(e)
        return {
            "text": _fhead + ("3D 模型已经在后台开始生成了（3D 通常要几分钟到十几分钟）。你不用守着等——"
                              "生成好后我会自动把可下载的模型发到这个对话窗口。"),
            "side": {"pending3d": {
                "taskId": created.get("taskId", ""),
                "model": created.get("model", model),
                "format": created.get("format", "glb"),
                "title": safe_title,
                "hasImage": bool(image_b64),
                **({"wheelRig": True, "wheelCount": wheel_rig.wheel_count(args)} if rig else {}),
            }},
        }

    try:
        from .threed import generate_3d as _gen

        def _tp(m):  # 3D 常要几分钟到十几分钟——把「还在生成」实时播报出来，别让人黑屏干等
            _t._task_status(m or "3D 生成中…")

        res = _gen(
            cfg.get("baseURL"), cfg.get("apiKey"), model, prompt or "3d model",
            image_b64=image_b64, image_mime=image_mime, fileformat=fileformat, on_progress=_tp,
        )
    except Exception as e:  # noqa: BLE001  3D 失败不崩，回友好中文让模型如实转述
        return _friendly_threed_error(e)
    if not res or not res.get("b64"):
        return "3D 模型没生成出来，稍后再试一次。"
    detail = ""
    if rig:
        res = wheel_rig.finish(res, _t._task_status, wheel_rig.wheel_count(args))
        detail = wheel_rig.receipt(res["wheelResult"])
    ev = {
        "name": safe_title,
        "mime": res.get("mime", "model/gltf-binary"),
        "ext": res.get("ext", "glb"),
        "b64": res["b64"],
    }
    return {
        "text": _fhead + "3D 模型已生成。" + detail + "可在 Blender 等三维软件中打开。",
        "side": {"file": ev},
    }


def _friendly_music_error(e):
    """把音乐生成的技术报错翻成中文人话（输出都是给人看的）。"""
    msg = str(e)
    if isinstance(e, RuntimeError) and msg.startswith(("Mureka 未返回", "MiniMax 已停止提供", "无法确认音乐任务的提交结果", "需要可以从文字生成音乐")):
        return msg
    low = msg.lower()
    if "429" in msg or "频繁" in msg or "too frequent" in low or "rate limit" in low or "quota" in low or "额度" in msg or "余额" in msg or "insufficient" in low:
        return "音乐模型暂时被限流或额度 / 余额不足——过一会儿再试，或在『模型 → 声音 → 音乐生成』里检查账户。"
    if "超时" in msg or "timeout" in low or "timed out" in low:
        return "音乐生成等太久超时了（出曲通常要几十秒到一两分钟），稍后再试一次。"
    # 裸 invalid（歌词过长/参数非法）不冤枉成"密钥无效"——只有确带 key 语境的 invalid 才算（同 _friendly_image_error）。
    if ("401" in msg or "403" in msg or "无权限" in msg or "鉴权" in msg
            or "api key" in low or "apikey" in low or "ak/sk" in low
            or "unauthor" in low or "authenticat" in low or "credential" in low
            or ("key" in low and ("invalid" in low or "missing" in low))):
        return "音乐模型的密钥无效或没有音乐生成权限，去『模型 → 声音 → 音乐生成』检查 / 重新配置一下。"
    if "lyrics" in low or "歌词" in msg or "too long" in low or "length" in low or "过长" in msg or "字数" in msg:
        return ("这次没出曲：歌词不符合要求——太短（一般需 10 字以上）或太长（MiniMax 单曲歌词上限约 3000 字，"
                "一首歌也唱不下太多词）。把歌词补到合适长度、过长的话精简或拆成多首、或让我先帮你写好歌词再生成。")
    return f"音乐生成失败：{msg[:150]}"


def tool_make_music(args):
    """做音乐 / 写歌：使用已选音乐模型出曲，
    返回 {text, side:{file:{name,mime,ext,b64}}}（一张 mp3 下载卡片，复用通用文件通道，全通道可下载播放）。
    要点：任何聊天模型都能调它出**真歌曲 / 真音乐**，杜绝只回一份文字方案糊弄用户。"""
    cfg = _t._MUSIC_GEN
    if not cfg:
        return "当前没有配置可用的音乐模型，暂时做不了音乐（可在『模型配置 → 语音与音乐』里指定一个，请确认账号有该模型的使用权限）。"
    prompt = (args.get("prompt") or "").strip()
    lyrics = (args.get("lyrics") or "").strip()
    instrumental = args.get("instrumental", False)
    if not isinstance(instrumental, bool):
        return "纯音乐选项请使用布尔值。未提交生成。"
    title = (args.get("title") or "").strip()
    if not prompt and not lyrics and not instrumental:
        return "没收到要做什么样的音乐——请告诉我曲风 / 情绪 / 场景（如「温暖的流行抒情」），有歌词的话也一并给我。"
    from . import music_timing
    try:
        seconds = music_timing.target(args)
    except ValueError as exc:
        return str(exc)
    try:
        from .music import generate_music as _gen

        def _mp(pct):  # 出曲常要一两分钟——实时播报进度（灵刻适配器会回调；MiniMax 路径忽略无妨）
            _t._task_status(f"音乐生成中… {pct}%" if pct else "音乐生成中…")

        res = _gen(
            cfg.get("baseURL"), cfg.get("apiKey"), cfg.get("model"),
            music_timing.timed_prompt(prompt, seconds), lyrics=lyrics, instrumental=instrumental, on_progress=_mp,
            user_params=cfg.get("userParams"),
        )
    except Exception as e:  # noqa: BLE001  出曲失败不崩，回友好中文让模型如实转述
        return _friendly_music_error(e)
    if not res or not res.get("b64"):
        return "音乐没生成出来，稍后再试一次。"
    if cfg.get("model") == "suno-v6":
        instrumental = instrumental or (cfg.get("userParams") or {}).get("make_instrumental") == "instrumental"
    kind = "纯音乐" if instrumental or (not lyrics and cfg.get("model") != "suno-v6") else "歌曲"
    res, timing_note = music_timing.finish(res, seconds, kind == "纯音乐", _t._task_status)
    safe_title = "".join(c for c in title if c not in '\\/:*?"<>|').strip()[:40] or kind
    ev = {
        "name": safe_title,
        "mime": res.get("mime", "audio/mpeg"),
        "ext": res.get("ext", "mp3"),
        "b64": res["b64"],
    }
    _t._note_media_made("audio", kind)
    saved = _auto_save_assets_to_project([ev], "audio", prompt=(title or prompt or lyrics))
    save_note = ("\n\n已自动存进项目素材夹：" + saved[0][1] + "——代码里用这个相对路径引用（如 <audio src=\"" + saved[0][1] + "\">）。") if saved else ""
    return {"text": f"{kind}已生成。" + timing_note + save_note, "side": {"file": ev}}


def _friendly_speech_error(e):
    """把语音合成的技术报错翻成中文人话（输出都是给人看的）。"""
    msg = str(e)
    low = msg.lower()
    if "429" in msg or "频繁" in msg or "too frequent" in low or "rate limit" in low or "quota" in low or "额度" in msg or "余额" in msg or "insufficient" in low:
        return "语音模型暂时被限流或额度 / 余额不足——过一会儿再试，或在『模型 → 声音 → 语音合成』里检查账户。"
    if "超时" in msg or "timeout" in low or "timed out" in low:
        return "语音合成等太久超时了，稍后再试一次（文字过长时可以分几段念）。"
    # 裸 invalid（音色 voice_id 非法等）不冤枉成"密钥无效"——只有确带 key 语境的 invalid 才算，让音色/克隆分支能接住（同 _friendly_image_error）。
    if ("401" in msg or "403" in msg or "无权限" in msg or "鉴权" in msg
            or "api key" in low or "apikey" in low or "ak/sk" in low
            or "unauthor" in low or "authenticat" in low or "credential" in low
            or "groupid" in low or "group id" in low
            or ("key" in low and ("invalid" in low or "missing" in low))):
        return "语音模型的密钥无效、没有语音合成权限、或缺 GroupId——去『模型 → 声音 → 语音合成』检查 / 重新配置一下。"
    if "克隆音色" in msg or "克隆" in msg or "clone" in low:
        return ("这个语音模型（如灵刻的 speech-2.8）是『声音克隆』类，得先在服务商后台建好克隆音色才能用，不适合直接把文字念出来。"
                "想直接朗读文字的话，在『模型 → 声音 → 语音合成』里换用免克隆的 TTS 模型——如灵刻的 doubao-tts-2.0 / gemini-3.1-flash-tts-preview，或 MiniMax 的 speech-2.6-hd——再试。")
    if "voice" in low or "voice_id" in low or "音色" in msg or "嗓音" in msg:
        return "这次没出声：选的音色（voice_id）不被支持。换一个常见音色再试，或不指定让我用默认音色。"
    return f"语音合成失败：{msg[:150]}"


def tool_make_speech(args):
    """文字转语音 / 朗读：用后端注入的语音模型(speechGen)调 MiniMax t2a_v2 接口出声，
    返回 {text, side:{file:{name,mime,ext,b64}}}（一张 mp3 下载卡片，复用通用文件通道，全通道可下载播放）。
    要点：任何聊天模型都能调它出**真人声朗读音频**，杜绝只回一份文字糊弄用户。"""
    cfg = _t._SPEECH_GEN
    if not cfg:
        return "当前没有配置可用的语音模型，暂时做不了语音合成（可在『模型 → 声音 → 语音合成』里指定一个，如 MiniMax speech-2.6-hd）。"
    raw = (args.get("text") or "").strip()
    title = (args.get("title") or "").strip()
    voice_id = (args.get("voice_id") or args.get("voice") or cfg.get("voiceId") or "").strip()
    # 跨家音色兜底：模型按老提示词挑了别家的音色 ID（火山账号收到 MiniMax 的 female-tianmei）时按语义换成本家的，
    # 认不出的自定义/克隆音色一律原样透传（逃生口不收窄）。换了就在回执里明说，绝不闷声替人做主。
    voice_id, voice_note = _remap_voice_for_provider(voice_id, cfg)
    try:
        speed = float(args.get("speed")) if args.get("speed") is not None else 1.0
    except (TypeError, ValueError):
        speed = 1.0
    if not raw:
        return "没收到要念的文字——把要转成语音的内容发给我（也可以让我先写好文案再朗读）。"
    try:
        from .tts import generate_speech as _gen, clean_for_speech as _clean

        # 朗读前把 Markdown/思考过程清成大白话：否则 **粗体**、# 标题、[文字](网址)、列表符、<think> 会被原样念出来。
        text = _clean(raw)
        if not text:
            return "这段内容看起来只有排版记号 / 代码，没有可朗读的文字——把要念的正文发给我。"

        # 长文分段合成时实时播报"第 N/M 段"——别让人黑屏干等（与逐段全文转换同款进度通道）。
        def _seg_progress(done, total):
            if total > 1:
                _t._task_status(f"正在合成语音… 第 {done}/{total} 段")

        res = _gen(
            cfg.get("baseURL"), cfg.get("apiKey"), cfg.get("model"),
            text, voice_id=voice_id, speed=speed, group_id=(cfg.get("groupId") or ""),
            on_progress=_seg_progress, user_params=cfg.get("userParams"),
        )
    except Exception as e:  # noqa: BLE001  出声失败不崩，回友好中文让模型如实转述
        return _friendly_speech_error(e)
    if not res or not res.get("b64"):
        return "语音没生成出来，稍后再试一次。"
    safe_title = "".join(c for c in title if c not in '\\/:*?"<>|').strip()[:40] or "语音"
    ev = {
        "name": safe_title,
        "mime": res.get("mime", "audio/mpeg"),
        "ext": res.get("ext", "mp3"),
        "b64": res["b64"],
    }
    saved = _auto_save_assets_to_project([ev], "audio", prompt=(title or raw[:60]))
    save_note = ("\n\n已自动存进项目素材夹：" + saved[0][1] + "——代码里用这个相对路径引用（如 <audio src=\"" + saved[0][1] + "\">）。") if saved else ""
    return {"text": "语音已生成。" + voice_note + save_note, "side": {"file": ev}}


def tool_fetch_media_task(args):
    """按任务号取回**已经生成好、只是没下载回来**的媒体成品（用户 2026-09-05）。
    成品在生成方服务器上还在，这里只是重新下载一次——**绝不重新生成、绝不重复花钱**。"""
    task_id = (args.get("task_id") or args.get("id") or "").strip()
    if not task_id:
        return "要取回成品得给我任务号——上一条媒体报错里「任务号 xxx」那串原样发给我就行。"
    kind = (args.get("kind") or "").strip().lower()
    kind = _FETCH_KIND_ALIAS.get(kind, kind)
    cfgs = [("image", _t._IMAGE_GEN), ("video", _t._VIDEO_GEN), ("speech", _t._SPEECH_GEN), ("music", _t._MUSIC_GEN)]
    if not any(c for _k, c in cfgs):
        return "现在一个媒体模型都没配，没法按任务号去取成品（可在『模型』页配好生图/视频/语音/音乐任一路再试）。"
    from .lingke import is_lingke, fetch_result_by_task
    # 取回只要一份**同平台**的接入地址与密钥：优先用这一类自己的配置，没配就借同平台任一路的（任务号在平台上是通用的）。
    cfg = next((c for k, c in cfgs if k == kind and c and is_lingke((c or {}).get("baseURL"))), None)
    if not cfg:
        cfg = next((c for _k, c in cfgs if c and is_lingke((c or {}).get("baseURL"))), None)
    if not cfg:
        return ("当前配置的这几家服务商没有『凭任务号取回成品』的通道——任务号只能拿去它自己的后台自查。"
                "之前的报错里若给过下载地址，可以直接点开它取；要我重做也行，但那会重新计费。")
    try:
        res = fetch_result_by_task(cfg.get("baseURL"), cfg.get("apiKey"), task_id, kind=(kind or ""))
    except Exception as e:  # noqa: BLE001  取不回不崩，回中文人话让模型如实转述
        # 取回这条路自己的报错（查不到任务号 / 还在生成 / 生成方那边失败 / 查询失败 / 连不上）本身就是人话、说的就是取回这件事——
        #   原样转述；别套「这次没画成、去检查生图配置」这类生成口径（2026-09-25 自检 F-05：编造的任务号被说成接口地址不对）
        if isinstance(e, RuntimeError) and "任务" in str(e):
            return "没取回：" + str(e)
        return _friendly_speech_error(e) if kind in ("speech", "music") else _friendly_image_error(e)
    if not res or not res.get("b64"):
        return "这个任务号没取回成品，稍后再说一次「取回」试试。"
    mime = res.get("mime") or "application/octet-stream"
    ext = res.get("ext") or "bin"
    is_img = mime.startswith("image/")
    ev = {"name": "取回的成品", "mime": mime, "ext": ext, "b64": res["b64"]}
    asset_kind = "image" if is_img else ("video" if mime.startswith("video/") else "audio")
    _t._note_media_made(asset_kind, "取回的成品")
    saved = _auto_save_assets_to_project([ev], asset_kind, prompt="按任务号取回：" + task_id)
    save_note = ("\n\n已自动存进项目素材夹：" + saved[0][1]) if saved else ""
    text = "成品已取回（是之前那次生成的原件，没有重新生成、不多花一分钱）。" + save_note
    if is_img:
        return {"text": text, "side": {"images": [{"b64": res["b64"], "mime": mime}]}}
    return {"text": text, "side": {"file": ev}}


# 取回工具收到的 kind 归一（模型可能填中文，也可能填 tts/audio 这类同义词）。
_FETCH_KIND_ALIAS = {
    "tts": "speech", "audio": "speech", "语音": "speech", "音频": "speech",
    "图": "image", "图片": "image", "picture": "image", "photo": "image",
    "视频": "video", "音乐": "music", "song": "music", "歌": "music",
}


# ── 音色清单动态化（用户 2026-09-05：火山账号却被喂 MiniMax 音色 ID，一念就 403）──────────────
# make_speech 的 voice_id 描述改成**按当前语音服务商现算**：列谁家的号就只列谁家的。
# 铁律 0 两条守住：①MiniMax 一路**原样返回今天这段静态文案**（15 个 ID + 「温柔女声→选哪个」的映射范例
#   一个字不少，零回归）；②清单列不出来时给**中性文案**，绝不回落成别家的 ID（那正是本条要修的病）。
_MAKE_SPEECH_VOICE_DESC_STATIC = (
    "音色 ID（可选）。按用户对嗓音的描述从下面常用音色里挑一个；不确定就留空用默认音色。"
    "男声：male-qn-qingse（青涩青年）/ male-qn-jingying（精英青年）/ male-qn-badao（霸道青年）/ male-qn-daxuesheng（青年大学生）。"
    "女声：female-shaonv（少女）/ female-yujie（御姐）/ female-chengshu（成熟知性）/ female-tianmei（甜美）。"
    "主持/旁白：presenter_male（男主持）/ presenter_female（女主持）/ audiobook_male_1（男有声书）/ audiobook_female_1（女有声书）。"
    "童声：clever_boy（聪明男童）/ cute_boy（可爱男童）/ lovely_girl（萌萌女童）。"
    "例：用户说「温柔女声」→ female-tianmei；「沉稳男声/正式」→ presenter_male 或 male-qn-jingying；「讲故事/旁白」→ audiobook_*；「童声」→ 对应童声。"
)
_VOICE_DESC_NEUTRAL = (
    "音色 ID（可选）。当前语音服务商的音色清单这边暂时列不出来——留空即用它的默认音色；"
    "也可以直接填你在服务商后台看到的音色 ID，会原样透传（自定义/克隆音色同样填这里）。"
)
# 灵刻的音色清单要真发一次 HTTP 才拿得到 → 只在这里缓存，**绝不在 set_speech_gen 里同步去取**
# （那是每轮开头都调的，加一次网络往返＝每轮首响被拖慢）。后台线程取回后下一轮就用上真 ID。
# ★ 与 _ASSET_SEQ 同族的别名铁规矩：只就地改，绝不整体重新赋值。
_VOICE_LIST_CACHE = {}
_VOICE_FETCHING = set()


def _norm_voice_list(voices):
    """把各家的音色清单归一成 [{"id","label"}]（丢掉认不出的条目，绝不编造）。"""
    out = []
    for v in (voices or []):
        if not isinstance(v, dict):
            continue
        vid = v.get("id") or v.get("voice_id") or v.get("value")
        if not vid:
            continue
        out.append({"id": str(vid), "label": str(v.get("label") or v.get("name") or vid)})
    return out


def _fetch_lingke_voices(cfg, key):
    """真去问一次灵刻的音色清单并写进缓存；取不到就留空（下次再试）。"""
    try:
        from . import tts as _tts
        got = _tts.list_speech_voices(cfg.get("baseURL"), cfg.get("apiKey"), cfg.get("model"))
        vs = _norm_voice_list((got or {}).get("voices") if isinstance(got, dict) else got)
        if vs:
            _VOICE_LIST_CACHE[key] = vs  # 就地写
        return vs
    except Exception:  # noqa: BLE001 列不出来不算错，退中性文案即可
        return []


def _start_voice_fetch(cfg, key):
    """后台把灵刻音色清单取回来填缓存（daemon 线程·异常全吞）：首轮用中性文案、第二轮起给真 ID，首响一毫秒不多花。"""
    if key in _VOICE_FETCHING:
        return
    _VOICE_FETCHING.add(key)

    def _run():
        try:
            if _fetch_lingke_voices(cfg, key):
                _refresh_speech_voice_schema()  # 取回来了就顺手把 schema 刷上（不必等下一轮）
        finally:
            _VOICE_FETCHING.discard(key)

    try:
        threading.Thread(target=_run, daemon=True).start()
    except Exception:  # noqa: BLE001 起不了线程就算了，照旧用中性文案
        _VOICE_FETCHING.discard(key)


def _provider_voice_list(base_url, model):
    """当前语音服务商**本家**的音色清单（火山/MiniMax 是离线常量零请求；灵刻只读缓存、绝不在这里联网）。
    列不出来 → []（如实留空，绝不拿别家的顶上）。"""
    base = base_url or ""
    if not base:
        return []
    try:
        from . import tts as _tts
        if _tts._is_minimax(base) or _tts.tokenhub.supports(base, model, "voice"):
            return _norm_voice_list(_tts.MINIMAX_VOICES)
    except Exception:  # noqa: BLE001
        pass
    try:
        from . import volcvoice as _vv
        if _vv.is_volces(base):
            return _norm_voice_list(_vv.list_voices(model or ""))
    except Exception:  # noqa: BLE001
        pass
    try:
        from .lingke import is_lingke
        if is_lingke(base):
            return list(_VOICE_LIST_CACHE.get((base, model or ""), []))
    except Exception:  # noqa: BLE001
        pass
    return []


def _voice_desc_from_list(voices):
    """把本家音色清单拼成给模型看的 voice_id 描述：现列真实 ID + 中文标签（**有几个列几个，不设上限**），
    并保留「用户说温柔女声→挑哪个」的挑法范例，末尾必带「清单之外的 ID 也能原样透传」这条逃生口。"""
    items = "；".join("%s（%s）" % (v["id"], v["label"]) for v in voices)
    return (
        "音色 ID（可选）。下面是**当前语音服务商**可用的音色，按用户对嗓音的描述挑一个；不确定就留空用默认音色。"
        + items + "。"
        "挑法：用户说「温柔/甜美女声」→ 挑标注（女）或名字偏柔的那个；「沉稳男声/正式」→ 挑标注（男）且偏稳重的；"
        "「讲故事/旁白/解说」→ 挑解说或有声书类；「童声」→ 挑童声类。"
        "清单之外的音色 ID 也可以直接填（比如你在服务商后台自建的克隆音色），会原样透传。"
    )


def _speech_voice_desc(cfg):
    """按当前语音模型配置现算 make_speech 的 voice_id 描述。分档见上方注释。"""
    if not isinstance(cfg, dict):
        return _MAKE_SPEECH_VOICE_DESC_STATIC
    base = (cfg.get("baseURL") or "").strip()
    model = (cfg.get("model") or "").strip()
    if not base:
        return _MAKE_SPEECH_VOICE_DESC_STATIC
    try:
        from . import tts as _tts
        if _tts._is_minimax(base) or _tts.tokenhub.supports(base, model, "voice"):
            return _MAKE_SPEECH_VOICE_DESC_STATIC  # 这段静态文案本来就是 MiniMax 的：原样返回、零回归
    except Exception:  # noqa: BLE001
        pass
    try:
        from .lingke import is_lingke
        if is_lingke(base):
            key = (base, model)
            got = _VOICE_LIST_CACHE.get(key)
            if not got and os.environ.get("OWLAGENT_TTS_VOICES_SYNC"):
                got = _fetch_lingke_voices(cfg, key)  # 测试用：同步取，结果确定
            if got:
                return _voice_desc_from_list(got)
            _start_voice_fetch(cfg, key)  # 首轮不等它，后台取回来下轮就有真 ID
            return _VOICE_DESC_NEUTRAL
    except Exception:  # noqa: BLE001
        pass
    mine = _provider_voice_list(base, model)
    return _voice_desc_from_list(mine) if mine else _VOICE_DESC_NEUTRAL


def _refresh_speech_voice_schema():
    """把 make_speech 的 voice_id 描述就地刷成「当前语音服务商」的清单。
    ★ 每轮**无条件**重写（含没配语音模型时写回静态文案）：chat-serve 是按用户复用的常驻进程，
      只在「有 cfg 时才改」会把 A 用户（火山）的音色清单漏给 B 用户（MiniMax）的 schema。
    tool_specs_openai / anthropic_chat.tools_anthropic 都按引用取 t["parameters"]，改这一处两条协议同时生效。"""
    try:
        spec = _t.TOOLS.get("make_speech")
        if not spec:
            return
        spec["parameters"]["properties"]["voice_id"]["description"] = _speech_voice_desc(_t._SPEECH_GEN)
    except Exception:  # noqa: BLE001 刷描述失败绝不影响朗读本身
        pass


def _voice_semantic(vid, label):
    """从（ID + 中文标签）里提炼语义：(性别, 角色)。认不出的那一维给 ""。
    注意先判 female 再判 male——"female" 里就含 "male"，顺序反了女声会全被认成男声。"""
    s = "%s %s" % (vid or "", label or "")
    low = s.lower()
    gender = ""
    if "female" in low or "女" in s:
        gender = "女"
    elif "male" in low or "男" in s:
        gender = "男"
    role = ""
    if "童" in s or "boy" in low or "girl" in low:
        role = "童声"
        if not gender:
            gender = "女" if "girl" in low else ("男" if "boy" in low else "")
    elif "主持" in s or "presenter" in low:
        role = "主持"
    elif "有声书" in s or "audiobook" in low or "解说" in s:
        role = "有声书"
    return gender, role


def _pick_by_semantic(voices, gender, role):
    """在本家清单里按语义挑一个：先「性别+角色」都合的，再只合性别的，再退清单里标了 default 的 / 第一个。"""
    scored = []
    for v in voices:
        g, r = _voice_semantic(v["id"], v["label"])
        if gender and g != gender:
            continue
        scored.append((2 if (role and r == role) else (0 if role and r else 1), v))
    if scored:
        scored.sort(key=lambda p: -p[0])
        return scored[0][1]
    return None


def _known_other_voices():
    """所有**已知的**预置音色（MiniMax + 火山 1.0/2.0）——用来判断「这个 ID 是别家的」。
    不在这张表里的一律当自定义 ID，原样透传（逃生口绝不收窄）。"""
    out = []
    try:
        from . import tts as _tts
        out += _norm_voice_list(_tts.MINIMAX_VOICES)
    except Exception:  # noqa: BLE001
        pass
    try:
        from . import volcvoice as _vv
        out += _norm_voice_list(_vv.VOLC_VOICES_10) + _norm_voice_list(_vv.VOLC_VOICES_20)
    except Exception:  # noqa: BLE001
        pass
    return out


def _remap_voice_for_provider(voice_id, cfg):
    """跨家音色兜底（用户 2026-09-05 真机病根：火山账号收到 MiniMax 的 female-tianmei，
    资源版本对不上 → 403/55000000，一句「没出声」了事）。返回 (实际用的音色, 回执附注)。

    判定顺序即安全：
      ① 空 → 空（用服务商默认）；② 本家清单里有 → 原样；③ S_ 开头 → 原样（火山自建复刻音色，
      资源会自动配 seed-icl）；④ 认得出是别家预置音色、且本家清单列得出来 → 按语义换成本家的；
      ⑤ **谁都不认识 → 原样透传**（自定义音色逃生口，绝不能因为"不认识"就给人换掉）。"""
    vid = (voice_id or "").strip()
    if not vid:
        return "", ""
    cfg = cfg if isinstance(cfg, dict) else {}
    base = (cfg.get("baseURL") or "").strip()
    model = (cfg.get("model") or "").strip()
    mine = _provider_voice_list(base, model)
    if any(v["id"] == vid for v in mine):
        return vid, ""
    if vid.startswith("S_"):
        return vid, ""  # 火山自定义复刻音色（_tts_resource 会自动配 seed-icl 资源）
    hit = next((v for v in _known_other_voices() if v["id"] == vid), None)
    if not hit:
        return vid, ""  # 不认识＝当自定义音色原样透传（逃生口）
    if not mine:
        return vid, ""  # 本家清单列不出来 → 宁可原样透传，也绝不瞎换
    gender, role = _voice_semantic(hit["id"], hit["label"])
    pick = _pick_by_semantic(mine, gender, role)
    if pick:
        return pick["id"], "（原音色 %s 是别家服务商的，已按「%s」换成本服务商的 %s。）" % (
            vid, (gender + role) or hit["label"], pick["label"])
    fallback = (cfg.get("voiceId") or "").strip()
    if fallback and fallback != vid and any(v["id"] == fallback for v in mine):
        return fallback, "（原音色 %s 是别家服务商的，已改用你配置里的默认音色。）" % vid
    return "", "（原音色 %s 是别家服务商的，本服务商没有对应的，已改用它的默认音色。）" % vid


# ── 计费工具的试运行（2026-09-23·自检方案 COST-01）──
#   dry_run=true：只核对参数、说清真调时用哪个模型 / 查几家，**不调用任何计费接口、不花钱**。
#   用处：用户说「先看看会怎么做」、系统自检、回归测试。不带 dry_run 的调用走原路、一个字节不变。
PAID_DRY_RUN_TOOLS = ("make_image", "edit_image", "make_video", "make_3d", "make_music", "make_speech", "find_kp_contacts")
_KP_PRICE_YUAN = 0.22  # 精准线索按家计价的约数（kpleads 文档口径），以对方账单为准
DRY_RUN_PARAM = {"type": "boolean", "description": "可选。true＝只核对参数和要用的模型，不调用、不花钱（用户要先看看或做自检时用；平常别带）"}


# 媒体工具 → 它用的那一路连接（回执写模型名 / 回落说明用）
_MEDIA_CFG_OF = {"make_image": "_IMAGE_GEN", "edit_image": "_IMAGE_GEN", "make_video": "_VIDEO_GEN",
                 "make_3d": "_THREED_GEN", "make_music": "_MUSIC_GEN", "make_speech": "_SPEECH_GEN"}


def _model_label(cfg):
    """「服务商显示名 · 型号（协议）」（2026-09-25 自检 F-23：只写协议类型分不清走的是哪家）；后端没带显示名就只写型号（协议）。"""
    cfg = cfg if isinstance(cfg, dict) else {}
    m = str(cfg.get("model") or "").strip() or "（没写型号）"
    kind = str(cfg.get("type") or "").strip()
    who = str(cfg.get("providerName") or "").strip()
    key = str(cfg.get("apiKey") or "")
    endpoint = _check_endpoint(cfg.get("baseURL")) if who else None
    if "://" in who or (key and key in who) or (endpoint and who.lower().split("/", 1)[0] == endpoint[1]):
        who = ""  # 自定义显示名有时误贴了地址或密钥，不进入试运行回执。
    s = ("%s · %s" % (who, m)) if who else m
    return "%s（%s）" % (s, kind) if kind else s


def _fallback_of(cfg):
    return str(cfg.get("fallback") or "").strip() if isinstance(cfg, dict) else ""


def fallback_note(name):
    """真调用回执的第一行（2026-09-25 自检 F-01）：这一路用的是**回落**的模型（用户指定的那个用不上 / 没指定、系统自动挑的）
    就明说用的是谁、为什么——绝不悄悄换；没回落 → 空串（回执逐字节不变）。
    2026-09-27：这一次工具调用里写文字的那一路（整篇重写、提炼、整理）换了备用模型，同样写在第一行（digest.take_fallback_note）。"""
    attr = _MEDIA_CFG_OF.get(name)
    cfg = getattr(_t, attr, None) if attr else None
    fb = _fallback_of(cfg)
    from . import digest as _dg

    dn = _dg.take_fallback_note()
    return (("（这次用的是回落的模型 %s——%s；要用别的，到「模型」页给这一路指定。）\n" % (_model_label(cfg), fb)) if fb else "") + (("（%s。）\n" % dn) if dn else "")


# ── 方案卡倒计时到点、系统按推荐自动补齐的一轮：要花钱的先问（2026-09-25·自检 F-21）──
#   向导卡 30 秒没选完会按推荐自动补齐、照常开工——不花钱的照做没问题；但推荐方案里要调生图 / 视频 / 3D / 音乐 / 配音 / 精准线索
#   这类计费能力时，用户其实一次都没点过——「涉及钱的先问」。不靠模型记得给方案打标（会漏），这里按那句开头确定性地认出这一轮。
AUTO_PLAN_MARK = "（超时未选完，系统已按推荐补齐）"  # 前端 finishWizard 自动补齐时发出的那句开头（真源在前端，这里只认）
_AUTO_PLAN = {"on": False}


def set_auto_plan_turn(messages):
    """每轮无条件重设：本轮最后一条用户话带着「自动补齐」那句 → 这一轮不是用户亲手选的方案。
    按「带着」认、不按「开头」认：后端会把本轮手动选用的技能块拼到这条话前面（chat/routes.ts 手动技能注入位），
    按开头认就会被那一截挡住、这道闸静静失效；那句是系统生成的固定话术，误认的代价也只是多问一句。"""
    last = next((m for m in reversed(messages or []) if isinstance(m, dict) and m.get("role") == "user"), None)
    c = (last or {}).get("content")
    if isinstance(c, list):
        c = "".join(str(p.get("text") or "") for p in c if isinstance(p, dict))
    _AUTO_PLAN["on"] = isinstance(c, str) and AUTO_PLAN_MARK in c


def auto_plan_hold(name):
    """这一轮是自动补齐的方案、又要做花钱的事 → 回一句先问（不执行、不花钱）；否则 None。试运行不经过这里（它本来就不花钱）。"""
    if not _AUTO_PLAN["on"] or name not in PAID_DRY_RUN_TOOLS:
        return None
    attr = _MEDIA_CFG_OF.get(name)
    if (attr and not getattr(_t, attr, None)) or (name == "find_kp_contacts" and not _t._BIGDATA_CTX):
        return None  # 这一路压根没配：真调时当场如实说「没配」、一分钱不花——不必先问
    return ("这一轮是方案卡倒计时到点、系统按推荐自动补齐的（用户没有亲手点选），而「%s」要花钱——本轮先没做。"
            "请告诉用户推荐方案里哪一步要花钱、用的是哪个模型（可以先带 dry_run 试运行看清楚），问一句「确认就开始」；"
            "不花钱的部分照常做完。用户回复确认后再真调。" % name)


def threed_desc_note():
    """make_3d 说明末尾按当前 3D 模型补一句（2026-09-25·自检 F-24）：配的是只认图的款 → 事先说清「没图做不了」，
    免得模型先交一次文生 3D 被拒才知道；支持文字生成 / 没配 → 空串（说明逐字节不变）。与执行期、试运行同一把尺。"""
    cfg = _t._THREED_GEN
    m = str(cfg.get("model") or "") if isinstance(cfg, dict) else ""
    if not m or _THREED_TEXT_CAPABLE_RE.search(m):
        return ""
    return "**当前配的 3D 模型只支持拿图做 3D**：对话里没图时先让用户发一张，或先画一张再做；只给文字会被当场拒。"


# 最近一轮密钥巡检（向后端现取·一轮里 60 秒内复用；换了检索票＝新一轮，不复用）
_KEY_CHECK_CACHE = {"at": 0.0, "grant": "", "rows": None}
_KEY_CHECK_TTL = 60


def _latest_key_checks():
    """向后端现取本人最近一轮密钥巡检的结论（2026-09-27 本机自检 F-03：长任务起跑时带进来的是那一刻的快照，
    早于开机后的首轮巡检时 4 家全是「还没巡检过」，失效的那家照样算成能答）。只读已有结论、不触发巡检；
    拿不到（没有检索票 / 后端没回）→ None，调用方退回快照。"""
    from . import kbsearch as _kb

    c = _KEY_CHECK_CACHE
    now = time.time()
    grant = _kb._KB_GRANT
    if c["grant"] == grant and now - c["at"] < _KEY_CHECK_TTL:
        return c["rows"]
    out, err = _kb._call("/key-check", {}, timeout=5)
    rows = out.get("checks") if not err and isinstance(out, dict) and isinstance(out.get("checks"), list) else None
    if grant != _kb._KB_GRANT:
        return None  # 等待回包期间已换轮，不能把上一张票的结果记在新票下。
    c.update(at=now, grant=grant, rows=rows)
    return rows


def _check_endpoint(value):
    """与后端公开地址一致，只比较协议、主机、有效端口与路径。路径保留大小写。"""
    from urllib.parse import urlsplit

    try:
        u = urlsplit(str(value or "").strip())
        if u.scheme in ("https", "http") and u.hostname and u.username is None and not u.query:
            port = u.port if u.port is not None else (443 if u.scheme == "https" else 80)
            return u.scheme, u.hostname, port, u.path.rstrip("/")
    except ValueError:
        pass
    return None


def _fresh_key_check(cfg):
    """这家最新的巡检结论：先按服务商号认（媒体连接带着），没带服务商号再按接口地址认（对话链条目不带；同一地址几家说法不一就不认）；
    认不出、或现取不到 → 起跑时带进来的快照。"""
    snap = cfg.get("keyCheck") if isinstance(cfg, dict) else None
    rows = _latest_key_checks() if isinstance(cfg, dict) else None
    if not rows:
        return snap
    pid = str(cfg.get("providerId") or "")
    base = _check_endpoint(cfg.get("baseURL"))
    if pid:
        # 兼容没有地址的旧快照。同 ID 换过接入地址时，不把新接口的结论贴给旧任务。
        hit = [r for r in rows if isinstance(r, dict) and r.get("providerId") == pid and (
            not cfg.get("baseURL") or not r.get("baseURL") or (base and _check_endpoint(r["baseURL"]) == base))]
    else:
        hit = [r for r in rows if isinstance(r, dict) and base and _check_endpoint(r.get("baseURL")) == base]
    if not hit or len({(bool(r.get("ok")), bool(r.get("keyInvalid"))) for r in hit}) > 1:
        return snap
    r = max(hit, key=lambda x: float(x.get("at") or 0))
    if isinstance(snap, dict) and float(snap.get("at") or 0) > float(r.get("at") or 0):
        return snap
    return {"ok": bool(r.get("ok")), "keyInvalid": bool(r.get("keyInvalid")), "at": r.get("at")}


def _key_check_line(cfg):
    """最近一次密钥巡检的结论（后端每 6 小时真查一次服务商的模型列表·2026-09-25 自检 F-12 / F-26）：试运行本身照旧不联网，
    只如实转述「多久前的巡检通没通」。只报三种结论、不转原始报错（里面可能带接口地址）；没巡检过 → 空串。
    结论向后端现取（F-03·取不到才用起跑时带进来的快照）。"""
    kc = _fresh_key_check(cfg)
    if not isinstance(kc, dict):
        return ""
    try:
        mins = max(0, int((time.time() * 1000 - float(kc.get("at"))) // 60000))
    except (TypeError, ValueError):
        return ""
    ago = ("%d 分钟前" % mins) if mins < 90 else ("约 %d 小时前" % round(mins / 60))
    if kc.get("ok"):
        return "密钥：%s的巡检能连通" % ago
    if kc.get("keyInvalid"):
        return "密钥：%s的巡检被对方拒了。请在「模型」页核对密钥和模型列表访问权限。实际调用能否成功还要单独确认" % ago
    return "密钥：%s的巡检未能确认连接。请检查网络、接入地址和服务状态" % ago


def paid_dry_run(name, args):
    """试运行回执（纯本地核对·零网络零计费）。模型名只报型号与厂商类型，绝不带密钥与接口地址。
    分两级（2026-09-23 自检 A5：原先只看参数，「只支持拿图做 3D 的模型 + 没图」也回「参数齐了」，给了假放心）：
      ① 参数齐不齐；② 能力——真调时本机就会当场拒掉的情形（没配模型 / 模型只支持图生3D却没图 / 没有可改的图 /
      要参考图却没图 / 线索模块没启用），与各工具真调时的判断同一套条件。
    联网与密钥不在试运行里验（零网络是它的本分），回执如实说「要真调时才知道」。"""
    args = args if isinstance(args, dict) else {}

    def _s(k):
        return str(args.get(k) or "").strip()

    def _model(cfg):
        fb = _fallback_of(cfg)
        return _model_label(cfg) + ("——回落：%s，这次按「默认服务商 → 其余服务商」自动选了它（模型页可指定）" % fb if fb else "")

    lines, missing, blockers = [], [], []
    # 真调时本机就会当场拒掉的情形，一律用真调那一处的判断（2026-09-26·自检 F-24：原先有几道闸只在真调里，
    #   试运行说「都核过了」、真调却被拒）——服务商接不接得住参考图 / 改图 / 音乐 / 语音、视频参考素材约束、批量已达标。
    from . import image as _img, music as _mus, tts as _tts, video as _vid, threed as _3d

    def _base(cfg):
        return str(cfg.get("baseURL") or "") if isinstance(cfg, dict) else ""

    if name in ("make_image", "edit_image"):
        lines.append("生图模型：" + _model(_t._IMAGE_GEN))
        if not _t._IMAGE_GEN:
            blockers.append("还没配生图模型（到『模型设置』里配一个图像模型）")
        if not _s("prompt"):
            missing.append("prompt（要画什么 / 改成什么）")
        if name == "make_image":
            lines.append("尺寸：" + (_s("size") or "没给，按画面内容自动定横竖"))
            if _parse_ref_numbers(args.get("reference_images")):
                _ru, _rused, _rskip, _rh = _resolve_reference_images(args)
                lines.append("参考图：" + ("、".join("图%d" % n for n in _rused) if _rused else "一张都没找到")
                             + ("（取自上一条带图的消息）" if _rh else ""))
                if not _ru:
                    blockers.append("要带的参考图一张都没找到（图号从 1 数，指本条消息上传的图）")
                elif _t._IMAGE_GEN and _img.refs_refusal(_base(_t._IMAGE_GEN)):
                    blockers.append(_img.refs_refusal(_base(_t._IMAGE_GEN)))
            if _batch_full_msg(args):
                blockers.append("本批目标张数已经出完、真调会先拦下（要重画某一张带 replace_index，用户确实还要更多带 beyond_target）")
        else:
            if _s("image_path"):  # 本机上的图（F-12）：与真调同一处核对
                _li, _lwhy = _image_at(_s("image_path"), load=False)
                lines.append("改哪张：" + (_li["path"] if _li else _s("image_path")))
                if not _li:
                    blockers.append(_lwhy)
            else:
                lines.append("改哪张：" + (_s("source") or "本对话最近一张图"))
                if not _resolve_edit_source(args):
                    blockers.append("这条对话里还没有可改的图（先把图发过来，或先画一张）")
            if _t._IMAGE_GEN and _img.edit_refusal(_base(_t._IMAGE_GEN)):
                blockers.append(_img.edit_refusal(_base(_t._IMAGE_GEN)))
        if _s("background").lower() == "transparent":
            lines.append("背景：透明")
    elif name == "make_video":
        lines.append("视频模型：" + _model(_t._VIDEO_GEN))
        from . import video_framing
        try:
            if video_framing.requested(args):
                lines.append("完整构图，检查首尾贴边。仅对可确定的无声运动镜头自动重剪。")
        except ValueError as exc:
            blockers.append(str(exc))
        if not _t._VIDEO_GEN:
            blockers.append("还没配视频模型（到『模型 → 视频』里指定一个）")
        lines.append("时长 %s · 画幅 %s · 清晰度 %s" % (_s("seconds") or "默认", _s("ratio") or "自适应", _s("resolution") or "720p"))
        _vimgs = _video_ref_images(args.get("reference_last_images"))  # 与真调同一处取图
        _vvids = [_s("reference_video_url")] if _s("reference_video_url") else []
        _vauds = 1 if _s("reference_audio_url") else 0
        _vlocal, _vlwhy = _video_local_image(args, load=False)
        if _vlwhy:
            blockers.append(_vlwhy)
        _vimgs, _vlfirst = _video_with_local(_vlocal, _vimgs, bool(args.get("reference_last_images") or _vvids or _vauds))
        _vfirst = False
        if _vlocal or _vlwhy:  # 给了本机图：它当首帧或排第一张参考图，不再看「最近的图」
            if _vlocal:
                lines.append(("方式：让「%s」动起来（当首帧）" if _vlfirst else "方式：「%s」排第一张参考图") % _vlocal["path"])
                _vfirst = bool(_vlfirst)
        elif args.get("reference_last_images"):
            lines.append("方式：拿本对话最近的图当参考素材")
            if not _vimgs:
                blockers.append("要拿图当参考素材，但对话里还没有图（先发图或先画几张）")
        elif args.get("animate_last_image"):
            lines.append("方式：让本对话最近一张图动起来")
            _vfirst = bool(_t._VIDEO_SOURCE) and not (_vvids or _vauds)
            if not _t._VIDEO_SOURCE and not (_s("reference_video_url") or _s("reference_audio_url")):
                blockers.append("要让图动起来，但对话里还没有图（先发一张或先画一张）")
        if _t._VIDEO_GEN:
            _ga = args.get("generate_audio")
            _vref, _vnote = _vid.input_issues(_base(_t._VIDEO_GEN), _t._VIDEO_GEN.get("model"), n_images=len(_vimgs),
                                              video_urls=_vvids, n_audios=_vauds, first_frame=_vfirst,
                                              seconds=args.get("seconds", 5), generate_audio=None if _ga is None else bool(_ga),
                                              resolution=args.get("resolution", "720p"))
            blockers.extend(_vref)
            lines.extend("真调时：%s" % n for n in _vnote)
        if 0 < len(_s("prompt")) < 6:
            lines.append("提醒：描述只有 %d 个字，出来的画面会比较随机；想要特定效果就写具体些" % len(_s("prompt")))
    elif name == "make_3d":
        lines.append("3D 模型：" + _model(_t._THREED_GEN))
        from . import wheel_rig
        try:
            if wheel_rig.requested(args):
                lines.append("检测四轮或六轮位置，匹配时重建行走机构和直行演示，无法确认时保留原模型")
        except ValueError as exc:
            blockers.append(str(exc))
        src3 = _t._VIDEO_SOURCE
        _li3, _why3 = _image_at(_s("image_path"), load=False) if _s("image_path") else (None, None)  # 本机上的图（F-19）：与真调同一处核对
        has_img = bool(_li3) or (not _s("image_path") and bool(src3 and src3.get("b64")) and args.get("use_last_image") is not False)
        lines.append("方式：" + (("用本机这张图做 3D：" + _li3["path"]) if _li3 else "用本对话最近一张图做 3D" if has_img else "凭文字描述做 3D"))
        if _why3:
            blockers.append(_why3)
        if not _t._THREED_GEN:
            blockers.append("还没配 3D 模型（到『模型 → 生图 → 3D图』里指定一个）")
        elif not has_img and not _THREED_TEXT_CAPABLE_RE.search(str(_t._THREED_GEN.get("model") or "")):
            blockers.append("这个 3D 模型只支持拿图片做 3D、不能凭文字做——先发一张图（或先画一张）再做；"
                            "要凭文字做，就到『模型 → 生图 → 3D图』换成支持文字生成 3D 的模型（如 hyper3d 系列或混元 3.0/3.1）")
        if not has_img and not _s("prompt"):
            missing.append("prompt（要做什么东西）")
        if _t._THREED_GEN:
            issue = _3d.tokenhub_input_issue(_t._THREED_GEN.get("model"), has_img, _s("fileformat"))
            if issue:
                missing.append(issue)
        if _3d.format_note(_s("fileformat")):
            lines.append("真调时：" + _3d.format_note(_s("fileformat")))
    elif name == "make_music":
        lines.append("音乐模型：" + _model(_t._MUSIC_GEN))
        if not _t._MUSIC_GEN:
            blockers.append("还没配音乐模型（到『模型 → 声音 → 音乐生成』里指定一个）")
        elif _mus.provider_refusal(_base(_t._MUSIC_GEN), _t._MUSIC_GEN.get("model")):
            blockers.append(_mus.provider_refusal(_base(_t._MUSIC_GEN), _t._MUSIC_GEN.get("model")))
        cfg = _t._MUSIC_GEN or {}
        from . import music_timing
        try:
            seconds = music_timing.target(args)
            if seconds:
                lines.append(f"成品目标 {seconds:g} 秒，生成后按实际音频校验")
        except ValueError as exc:
            blockers.append(str(exc))
        words, pure = _s("lyrics"), args.get("instrumental")
        automatic = cfg.get("model") == "suno-v6"
        if automatic:
            from .lingke import suno_inputs
            try:
                _, words, pure = suno_inputs(_s("prompt"), words, pure, cfg.get("userParams"))
            except ValueError as e:
                blockers.append(str(e))
        if pure or (not words and not automatic):
            lines.append("纯音乐")
        elif words:
            lines.append("带歌词（%d 字）" % len(words))
        elif not blockers:
            lines.append("歌词由模型现写")
        if not pure and _s("lyrics") and _mus._is_minimax(_base(_t._MUSIC_GEN)) and not 10 <= len(_s("lyrics")) <= 3000:
            lines.append("提醒：MiniMax 单曲歌词一般要 10～3000 字，这次 %d 字，真调多半会被退回（太长就精简或拆成几首）" % len(_s("lyrics")))
        if not automatic and not _s("prompt") and not _s("lyrics") and not args.get("instrumental"):
            missing.append("prompt（曲风 / 情绪 / 场景）")
    elif name == "make_speech":
        lines.append("语音模型：" + _model(_t._SPEECH_GEN))
        if not _t._SPEECH_GEN:
            blockers.append("还没配语音模型（到『模型 → 声音 → 语音合成』里指定一个）")
        elif _tts.provider_refusal(_base(_t._SPEECH_GEN), _t._SPEECH_GEN.get("model")):
            blockers.append(_tts.provider_refusal(_base(_t._SPEECH_GEN), _t._SPEECH_GEN.get("model")))
        _v0 = _s("voice_id") or _s("voice")
        if _v0 and _t._SPEECH_GEN:  # 音色：与真调同一套判断（本家清单 / 换成本家的 / 原样透传·2026-09-26 自检 F-21）
            _nv, _vn = _remap_voice_for_provider(_v0, _t._SPEECH_GEN)
            _hit = next((v for v in _provider_voice_list(_base(_t._SPEECH_GEN), _t._SPEECH_GEN.get("model")) if v["id"] == _nv), None)
            if _vn:
                lines.append("真调时：" + _vn.strip("（）。"))
            elif _hit:
                lines.append("音色：%s（%s）" % (_hit["label"], _nv))
            elif not _nv.startswith("S_"):
                lines.append("音色：%s 不在这家列得出的清单里，真调会原样透传（自建克隆音色可忽略这句）" % _v0)
        t = _s("text")
        if t:
            lines.append("要念 %d 字" % len(t))
            if not _tts.clean_for_speech(t):  # 真调前同一处清理：只剩排版记号 / 代码就没东西可念
                blockers.append("这段内容只有排版记号 / 代码，清理后没有可朗读的文字——换成要念的正文")
        else:
            missing.append("text（要念的文字）")
    elif name == "find_kp_contacts":
        from . import kpleads as _kp

        names = [str(c).strip() for c in (args.get("companies") or []) if isinstance(c, str) and str(c).strip()]
        if not _t._BIGDATA_CTX:
            blockers.append("精准线索还没配置或没启用（到「AI大数据」里配置并启用）")
        if not names and _s("company"):
            names = [_s("company")]
        if not names:
            missing.append("company 或 companies（要查的公司名）")
        else:
            per = _kp._kp_batch_max()
            lines.append("要查 %d 家%s" % (len(names), ("（一次调用最多查 %d 家，其余再调一次接着查）" % per) if len(names) > per else ""))
            # 缓存口径照实写（2026-09-24 自检 T01）：查到过的结果一直留在本机缓存；「没查到」的只记 24 小时（之后会再真查一次）
            lines.append("费用：以前查到过的公司走缓存、不计费（查到的结果一直留在本机）；24 小时内查过但没查到的也不重复查；其余每家约 %.2f 元，全部真查最多约 %.2f 元（以对方账单为准）"
                         % (_KP_PRICE_YUAN, _KP_PRICE_YUAN * len(names)))
    else:
        return "「%s」不是计费工具，没有试运行这一说——直接调用即可。" % name
    _cfg = getattr(_t, _MEDIA_CFG_OF[name], None) if name in _MEDIA_CFG_OF else None
    _kl = _key_check_line(_cfg) if name in _MEDIA_CFG_OF else ""
    if _kl:
        lines.append(_kl)
    head = "【试运行·%s】只在本机核对了参数和模型能力，没有调用任何计费接口、没花钱。" % name
    tails = []
    # 各条自己带的句号先去掉再拼（2026-09-27 本机自检 F-17：改图试运行回执结尾出现「。。」）
    if missing:
        tails.append("缺：%s——真调前要补上。" % "、".join(m.rstrip("。") for m in missing))
    if blockers:
        tails.append("按现在的配置真调会被当场拒掉：%s。" % "；".join(b.rstrip("。") for b in blockers))
    _kc = _fresh_key_check(_cfg) if isinstance(_cfg, dict) else None
    if not tails and _kl and isinstance(_kc, dict) and _kc.get("keyInvalid") and not _kc.get("ok"):
        # 列表被拒不能推断计费接口的调用结果。保留实际操作前的提醒。
        tails.append("参数和能力在本机都齐了。最近一次巡检只检查了模型列表。真调可能产生费用，请先确认调用权限和计费，再决定是否去掉 dry_run。")
    if not tails:
        tails.append("参数和能力都核过了：去掉 dry_run 再调一次就是真做（按服务商计价扣费）。"
                     + ("试运行不联网——眼下连不连得通、余额够不够，要真调时才知道（上面是最近一次巡检的结论）。" if _kl
                        else "试运行不联网——密钥是否有效、余额够不够，要真调时才知道。"))
    return "\n".join([head] + ["· " + ln for ln in lines] + tails)


# _t 挪到底部引入（2026-08-27 评审修复）：顶部引入会让「直 import mediatools → tools → tools 尾部回拉 mediatools」成环炸掉；
# 放底部则任何加载序都成立（tools 回拉时本模块全部名字已定义毕；本模块函数体运行期才用 _t）。
from . import tools as _t  # 运行期读 tools 的可变全局/共享函数（见模块 docstring）
