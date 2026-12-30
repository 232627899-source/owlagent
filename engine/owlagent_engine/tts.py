"""语音合成（文字转语音 / TTS）：MiniMax（海螺）T2A v2 接口。

净室原创实现：标准库 urllib，零外部依赖。结构与 music.py 完全同构（同一套接线模式）。

MiniMax 语音接口与 OpenAI **完全不是一套**：
  端点  POST /v1/t2a_v2
  请求  {model:"speech-2.6-hd", text:<要念的文字>,
         voice_setting:{voice_id,speed,vol,pitch}, audio_setting:{sample_rate,bitrate,format,channel},
         output_format:"hex", stream:false}
  返回  {data:{audio:<十六进制编码的 mp3 字符串>}, base_resp:{status_code,status_msg}}
  关键坑①：**HTTP 恒 200**，真正的成败在 base_resp.status_code（0=成功，非 0 才是鉴权/余额/参数错）；
         音频不是 base64 而是 **hex 串**（bytes.fromhex() 还原成 mp3 字节）——与 music 同。
  关键坑②：T2A v2 历史上**可能要求 GroupId 作为 query 参数**（音乐接口只要 Bearer 就行）。
         无法拿到用户真实密钥来证实——故：默认只发 Bearer（与 music 一致），
         若环境变量 OWLAGENT_MINIMAX_GROUP_ID 或配置里带了 group_id，则补到 query 上（有就用、没有也不挡）。

调用通道与凭据由后端在 payload.speechGen 下发（同 imageGen / videoGen / musicGen 那套），cli 注入 set_speech_gen。
"""

import base64
import json
import os
import random
import re

from .agentthink import _THINK_BLOCK_RE, _THINK_OPEN_TAIL_RE, _THINK_CLOSE_RE
import socket
import time
import urllib.parse
from . import tokenhub
import urllib.request
import urllib.error

from .net import build_opener, close_http_error, consuming_http_error, is_safe_url, safe_web_opener

# 合成的音频整段读进内存再 base64 回传——给"读多少字节"封顶，防超大/异常响应把内存撑爆。
# 100MB 对一段朗读远远够用（绝不误拦正常出声），纯防失控膨胀（同音乐/视频/抓网页设上限那条规矩）。
_SPEECH_MAX = 100 * (1 << 20)

# 单段合成文字上限：MiniMax T2A v2 单请求约 5000 字，取保守 1500 字一段更稳更可靠。
# **超长绝不截断丢字**（铁律 5f「不丢产出」）——而是按句末标点切成多段、逐段合成、把 mp3 字节拼成一整条。
_SEG_LIMIT = 1500

#: MiniMax（海螺）T2A 官方文档公开的**系统音色**（voice_id → 中文名）。MiniMax 没有标准的「列音色」接口，
#: 这份榜单取自其官方文档、离线可用（用户 2026-07-03「使用体验里可选大模型朗读音色」）。
#: 首项 male-qn-qingse 与 generate_speech 不传音色时的兜底一致（标 default）。克隆音色是用户自建的、
#: 这里列不出来——但下拉之外仍可透传任意 voice_id（后端/引擎不锁死取值）。
MINIMAX_VOICES = [
    {"id": "male-qn-qingse", "label": "青涩青年（男）", "default": True},
    {"id": "male-qn-jingying", "label": "精英青年（男）"},
    {"id": "male-qn-badao", "label": "霸道青年（男）"},
    {"id": "male-qn-daxuesheng", "label": "青年大学生（男）"},
    {"id": "female-shaonv", "label": "少女"},
    {"id": "female-yujie", "label": "御姐"},
    {"id": "female-chengshu", "label": "成熟女性"},
    {"id": "female-tianmei", "label": "甜美女性"},
    {"id": "presenter_male", "label": "男主持人"},
    {"id": "presenter_female", "label": "女主持人"},
    {"id": "audiobook_male_1", "label": "有声书·男声一"},
    {"id": "audiobook_male_2", "label": "有声书·男声二"},
    {"id": "audiobook_female_1", "label": "有声书·女声一"},
    {"id": "audiobook_female_2", "label": "有声书·女声二"},
    {"id": "clever_boy", "label": "聪明男童"},
    {"id": "cute_boy", "label": "可爱男童"},
    {"id": "lovely_girl", "label": "萌萌女童"},
    {"id": "junlang_nanyou", "label": "俊朗男友"},
    {"id": "chunzhen_xuedi", "label": "纯真学弟"},
    {"id": "lengdan_xiongzhang", "label": "冷淡学长"},
    {"id": "badao_shaoye", "label": "霸道少爷"},
    {"id": "tianxin_xiaoling", "label": "甜心小玲"},
    {"id": "qiaopi_mengmei", "label": "俏皮萌妹"},
    {"id": "wumei_yujie", "label": "妩媚御姐"},
    {"id": "diadia_xuemei", "label": "嗲嗲学妹"},
    {"id": "danya_xuejie", "label": "淡雅学姐"},
]


def _is_minimax(base_url):
    host = (urllib.parse.urlsplit(base_url or "").hostname or "").lower()
    return any(host == root or host.endswith("." + root) for root in ("minimaxi.com", "minimax.io", "minimax.cn", "minimax.chat"))


def provider_refusal(base_url, model=None):
    """这家的语音接口接没接通——纯本地判断、零网络（2026-09-26·自检 F-24）：没接通 → 原因与出路；接通了 → 空串。
    真调与试运行同一把尺（试运行照写成「真调会被拒」，绝不出现试运行说能做、真调却被拒）。"""
    from . import lingke as _lingke
    from . import volcvoice as _volc
    if _lingke.is_lingke(base_url) or _volc.is_volces(base_url) or _is_minimax(base_url) or tokenhub.supports(base_url, model, "voice"):
        return ""
    return ("当前语音合成接通了 MiniMax（海螺）、灵刻（lk888/lk666）与火山方舟豆包（seed-tts-2.0）。你配置的这个服务商的语音接口还没接入——"
            "请在「模型 → 声音 → 语音合成」里改用其中一家的语音模型（如 MiniMax speech-2.6-hd / 灵刻 doubao-tts-2.0 / 火山方舟 doubao-seed-tts-2.0）再试。")


def _minimax_t2a_url(base_url):
    """把用户填的接入地址（预设 .../v1、或手填到 .../v1/t2a_v2、或只到根域名）统一成正确的语音端点。"""
    b = (base_url or "").rstrip("/")
    if b.endswith("/t2a_v2"):
        b = b[: -len("/t2a_v2")]
    b = b.rstrip("/")
    if b.endswith("/v1"):
        return b + "/t2a_v2"
    return b + "/v1/t2a_v2"


def _minimax_voice_model(model):
    m = (model or "").strip()
    if not m or m.lower().startswith(("gpt-", "dall-e", "image-", "music-")):
        raise RuntimeError("当前型号不能通过 MiniMax 合成语音，请在模型配置中重新选择语音合成模型。")
    return m


def _group_id(cfg_group=None):
    """取 GroupId（部分 MiniMax 账户的 T2A 需要）：优先配置里显式传的，其次环境变量；都没有返回空串（只发 Bearer）。"""
    g = (cfg_group or "").strip()
    if g:
        return g
    return (os.environ.get("OWLAGENT_MINIMAX_GROUP_ID") or "").strip()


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


#: MiniMax 的两个官方 API 域名（国内主站与历史官方域名），同一把 key 都认、接口完全一致。
#: 真机实测（2026-07-03 用户「试听没声音」排查）：本机到 api.minimaxi.com 的 TLS 握手常要 12~16 秒甚至超时
#: （多为加速器/VPN 分流或运营商链路问题），而 api.minimax.chat 同期可用——所以连不上时**自动换道接力**，
#: 绝不让用户对着"没声音"干等。非 MiniMax 地址（含测试 mock 服务器）不接力，零回归。
_MM_HOST_PAIR = ("api.minimaxi.com", "api.minimax.chat")


def _alt_minimax_url(url):
    """同一请求的备用官方域名 URL（api.minimaxi.com ⇄ api.minimax.chat）；不是这对域名 → None（不接力）。"""
    try:
        host = urllib.parse.urlsplit(url or "").hostname or ""
    except ValueError:
        return None
    if host == _MM_HOST_PAIR[0]:
        return url.replace("//" + _MM_HOST_PAIR[0], "//" + _MM_HOST_PAIR[1], 1)
    if host == _MM_HOST_PAIR[1]:
        return url.replace("//" + _MM_HOST_PAIR[1], "//" + _MM_HOST_PAIR[0], 1)
    return None


def _probe_tcp(host, port, timeout=5.0):
    """纯 TCP 连通性探针（不发任何数据就关掉）：几十毫秒判断"这条路当下通不通"。
    只用于双域名择路，探不通也不拦请求（最终还是靠真请求说话）。"""
    try:
        s = socket.create_connection((host, port), timeout=timeout)
        s.close()
        return True
    except OSError:
        return False


def _order_urls(url, alt_url):
    """定发送顺序：主地址 TCP 能通 → [主, 备]；主不通而备通 → [备, 主]；都探不出 → 保持 [主, 备]。
    没有备用地址（非 MiniMax / 测试服务器）→ 只回 [主]，行为与从前完全一致。
    这样能把"主域名连接黑洞导致一次尝试干等到超时"变成"几秒内换道"，且绝不缩短正常请求的读超时
    （长段合成服务端本就可能算几十秒，盲目缩超时会误杀健康请求、白白重复计费）。"""
    if not alt_url:
        return [url]
    def _hp(u):
        sp = urllib.parse.urlsplit(u)
        return sp.hostname or "", sp.port or (443 if sp.scheme == "https" else 80)
    try:
        h, p = _hp(url)
        if _probe_tcp(h, p):
            return [url, alt_url]
        ah, ap = _hp(alt_url)
        if _probe_tcp(ah, ap):
            return [alt_url, url]
    except ValueError:
        pass
    return [url, alt_url]


def _post_bytes(url, api_key, payload, content_type, timeout, alt_url=None):
    """发 POST（任意字节正文）取回 JSON：429/5xx/网络抖动退避重试；有备用域名时失败自动换道接力。
    第一次失败切换到另一域名时**立即重发不睡**（另一条路是独立链路，没必要陪跑退避）。"""
    headers = {"Content-Type": content_type}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    urls = _order_urls(url, alt_url)
    for attempt in range(5):
        last = attempt == 4
        u = urls[attempt % len(urls)]
        req = urllib.request.Request(u, data=payload, headers=headers, method="POST")
        try:
            with build_opener(u).open(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            if (e.code == 429 or 500 <= e.code < 600) and not last:
                close_http_error(e)
                time.sleep(min((2 ** attempt) + random.uniform(0, 1.5), 20))
                continue
            with consuming_http_error(e):
                raise RuntimeError(f"语音接口 {e.code}：{(_err_msg(e) or e.reason)[:300]}") from e
        except (urllib.error.URLError, OSError) as e:
            if not last:
                if not (len(urls) > 1 and attempt == 0):
                    time.sleep(min((2 ** attempt) + random.uniform(0, 1.5), 20))
                continue
            reason = getattr(e, "reason", None)
            raise RuntimeError(
                f"语音接口连接失败：{str(reason if reason is not None else e)[:200]}——已自动重试多次仍未连通，请稍后再试。"
            ) from e
    return None


def _post_json(url, api_key, body, timeout, alt_url=None):
    """发 POST（JSON 正文）取回 JSON——_post_bytes 的 JSON 包装（同一套重试/换道逻辑只留一处）。"""
    return _post_bytes(url, api_key, json.dumps(body).encode("utf-8"), "application/json", timeout, alt_url=alt_url)


def _check_base_resp(obj, what="语音接口"):
    """MiniMax 家规：HTTP 恒 200，真成败在 base_resp.status_code（0=成功）——统一在这里判，非 0 提炼成中文错误。"""
    br = (obj or {}).get("base_resp") or {}
    code = br.get("status_code")
    if code not in (0, None):
        raise RuntimeError(f"MiniMax {what}错误 {code}：{(br.get('status_msg') or '未知错误')[:200]}")


def _extract_minimax_audio(obj):
    """解析 MiniMax 语音返回：先看 base_resp 判真成败（HTTP 200 也可能是失败），再取 data.audio（hex 串）→ mp3 字节。"""
    o = obj or {}
    _check_base_resp(o, "语音接口")
    data = o.get("data") or {}
    audio = data.get("audio")
    if not audio:
        url = data.get("audio_url") or o.get("audio_url")
        if url:
            return {"url": url}
        raise RuntimeError("语音已请求成功但接口未返回音频数据，请稍后重试。")
    # data.audio 是十六进制编码的 mp3 字符串
    try:
        raw = bytes.fromhex(audio)
    except ValueError:
        # 万一某些版本回的是 base64（而非 hex），兜底按 base64 解
        try:
            raw = base64.b64decode(audio)
        except Exception as ex:
            raise RuntimeError("语音数据解码失败（既不是 hex 也不是 base64）。") from ex
    if not raw:
        raise RuntimeError("语音合成为空，请稍后重试。")
    if len(raw) > _SPEECH_MAX:
        raise RuntimeError("生成的音频过大（超出 %d MB 上限），已停止。" % (_SPEECH_MAX >> 20))
    return {"b64": base64.b64encode(raw).decode("ascii"), "mime": "audio/mpeg", "ext": "mp3"}


def _minimax_generate_speech(
    base_url, api_key, model, text,
    voice_id="", speed=1.0, vol=1.0, pitch=0, fmt="mp3", group_id="", timeout=120,
):
    """MiniMax（海螺）语音合成：走 /v1/t2a_v2，请求/返回都按 MiniMax 自家协议。返回 {b64,mime,ext} 或 {url}。"""
    gateway = tokenhub.supports(base_url, model, "voice")
    url = base_url.rstrip("/") + "/wand/minimax-tts/sync_tts" if gateway else _minimax_t2a_url(base_url)
    gid = None if gateway else _group_id(group_id)
    if gid:
        # 部分账户 T2A 需要 GroupId 作 query 参数；有就带上、没有就只发 Bearer。
        sep = "&" if ("?" in url) else "?"
        url = url + sep + urllib.parse.urlencode({"GroupId": gid})
    body = {
        "model": _minimax_voice_model(model),
        "text": text,
        "voice_setting": {
            "voice_id": (voice_id or "").strip() or "male-qn-qingse",
            "speed": float(speed) if speed else 1.0,
            "vol": float(vol) if vol else 1.0,
            "pitch": int(pitch) if pitch else 0,
        },
        "audio_setting": {"sample_rate": 32000, "bitrate": 128000, "format": fmt or "mp3", "channel": 1},
        "output_format": "hex",  # 直接拿字节落盘，不依赖会过期的临时 url
        "stream": False,
    }
    obj = _post_json(url, api_key, body, timeout, alt_url=_alt_minimax_url(url))
    res = _extract_minimax_audio(obj)
    # 若接口返回的是临时 url（output_format 被服务端改判时），趁早下载字节落盘，避免过期丢音。
    # 2026-09-01：下载独立重试（与灵刻同族）——网络抖动不该让已合成的音频作废；重试用尽抛 MediaDownloadError（绝不重新合成）。
    if "url" in res and "b64" not in res:
        u = res["url"]
        from .lingke import _download_with_retry
        data = _download_with_retry(u, _SPEECH_MAX, "音频")
        return {"b64": base64.b64encode(data).decode("ascii"), "mime": "audio/mpeg", "ext": "mp3"}
    return res


def clean_for_speech(text):
    """把 Markdown / 思考过程清成「适合朗读的大白话」——别让语音把记号念出来。

    朗读是一种**呈现**（同前端 TTS 朗读前也会剥 Markdown），不是内容删改：
    不清理的话，模型回答里常见的 **粗体**、`# 标题`、`[文字](http 链接)`、列表项 `- `、`<think>` 思考块，
    会被原样念成「星号星号」「井号」、整串读出一长串网址、把思考过程也念出来——体验崩坏。
    原则：只去**排版记号**、保留**全部可读文字**（链接留显示文字去掉 URL，行内代码留内容去掉反引号），
    唯独 ```代码块``` 与 <think> 思考块整段不读（念代码逐字毫无意义、思考过程不该外放）。
    """
    s = (text or "")
    if not s.strip():
        return ""
    s = s.replace("\r\n", "\n").replace("\r", "\n")
    # ① 思考过程整段去掉——与后端 text-clean.ts stripThink / 前端 markdown.ts stripThink / 流式朗读断句器
    #   speakfeed.ts **同一套口径**（四处「隐藏内部思考」的实现必须齐步走，此前 2affd2f 已同步过 (?:ing)? 变体）。
    #   两种标签名都认（(?:ing)? 变体），否则推理模型写成 <thinking> 时，嗓音会把内部思考连标签一起念出来（思考绝不外放给真人）。
    #   三步缺一不可（次序照后端 stripThink 逐字同构：先清成对块、再吃未闭合、最后扫落单标签）：
    s = _THINK_BLOCK_RE.sub("", s)  # ①a 成对闭合块（跨行·正则与 agentthink 同一处·评审复用项归一）
    #   ①b 未闭合：开标签到结尾整段删。生成被中途打断（用户点停止 / 断线）时思考块常没等来收尾的 </think>，
    #      若只靠 ①c 抹掉那个孤立开标签，标签**后面那半截内部推理**会原样留下、被念给真人——正是「思考绝不外放」
    #      要堵的漏。故补上这一步（与后端 stripThink 第②步 [\s\S]* 逐字同构＝贪心吃到结尾）。放在 ①a 之后才安全：
    #      成对块已清光，此刻仍留着的 <think…> 必是真未闭合，吃到结尾不会误伤正文。
    s = _THINK_OPEN_TAIL_RE.sub("", s)                                                   # ①b 未闭合开标签到结尾（同常量）
    s = _THINK_CLOSE_RE.sub("", s)                                                       # ①c 落单的开/闭标签（同常量）
    # ② 围栏代码块整段不读（念代码逐字无意义）
    s = re.sub(r"```.*?```", " ", s, flags=re.S)
    s = re.sub(r"~~~.*?~~~", " ", s, flags=re.S)
    # ③ 图片 ![alt](url) → 留 alt（没 alt 就丢）；链接 [文字](url) → 只留文字、去掉网址
    s = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", s)
    s = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", s)
    # ④ 行内代码 `x` → 留 x、去反引号
    s = re.sub(r"`([^`]+)`", r"\1", s)
    # ④' 裸链接（没有 [显示文字] 包着的 https://… / www.…）→ 念成「链接」二字。
    #     ③ 已把 [文字](url) 留了显示文字、去掉网址；但模型答复里常直接甩一条裸网址
    #     （如指路 platform.minimaxi.com 领 Key / 实名认证），不治的话嗓音会把
    #     h-t-t-p-s-冒号-斜杠… 一长串逐字念出来——正是本函数开头写明要避免的「整串读出一长串网址」。
    #     只认 http(s):// 或 www. 起头的**明确**网址，绝不误伤「3.14」「v2.0」「index.js」这类带点普通词。
    #     网址正文只吃 ASCII 网址合法字符（RFC 3986：字母数字与 -._~:/?#[]@!$&'()*+,;=%）——
    #     汉字/假名等非 ASCII 永不属于网址，故遇到它们（以及空白）就天然收口。这一点很关键：中文常
    #     把网址直接贴着后文写、不留空格（「访问https://x.com完成注册」），若按"停在标点"的黑名单写法，
    #     后面的中文没有标点隔开就会被一并吞掉、把正文念丢——所以这里用 ASCII 白名单，让非 ASCII 自动断开。
    s = re.sub(r"(?i)(?:https?://|www\.)[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+", "链接", s)
    # ⑤ 逐行去掉行首排版记号：标题 #、引用 >、列表 - * +、有序列表 1. 、表格竖线、分隔线
    out_lines = []
    for line in s.split("\n"):
        ln = line
        if re.match(r"^\s*([-*_=])\1{2,}\s*$", ln):  # 分隔线 --- *** ___ ＋ setext 标题下划线 ===== 整行丢
            continue
        # 表格分隔行 |---|---| / | :--- | ---: | / |:---:| 整行丢：只由 竖线/短横/冒号/空白 组成、且含短横——
        #   念出来只会是「杠杠杠」噪声（正是本函数要消除的排版记号）。放在 |→空格 之前拦掉；
        #   含实字的表头/数据行（有汉字/字母/数字）永不匹配、绝不误删。前端流式断句器同样丢这类行，两端一致。
        if "|" in ln and "-" in ln and re.match(r"^[\s|:\-]+$", ln):
            continue
        ln = re.sub(r"^\s{0,3}#{1,6}\s+", "", ln)        # 标题井号
        ln = re.sub(r"^\s*>+\s?", "", ln)                # 引用尖括号
        ln = re.sub(r"^\s*[-*+]\s+", "", ln)             # 无序列表符
        # 有序列表号：1. / 2) / 3、 起头。中文常写「1.内容」不留空格（markdown-it 因缺空格不当它是列表、
        #   原样留下），若不剥，嗓音会把行首「1.」念成「一点」（「1.内容」→念成「一点内容」）。故这里空格可有可无。
        #   (?!\d) 是安全命门：只剥「点/顿号后不是数字」的真列表号，绝不误伤小数/版本号
        #   （3.14、2.0 的点后是数字，必须原样留）。\d{1,3} 限定序号 1~3 位，避免把长串数字误当序号。
        ln = re.sub(r"^\s*\d{1,3}[.)、](?!\d)\s*", "", ln)
        ln = ln.replace("|", " ")                          # 表格竖线读成停顿
        out_lines.append(ln)
    s = "\n".join(out_lines)
    # ⑥ 去掉强调记号 ** * __ _ ~~（保留被它们包住的文字）
    s = re.sub(r"\*\*([^*]+)\*\*", r"\1", s)
    s = re.sub(r"\*([^*]+)\*", r"\1", s)
    s = re.sub(r"__([^_]+)__", r"\1", s)
    # 单下划线斜体 _斜体_：中文答复里也常见，不去的话嗓音会把下划线念出来（同前端 stripMarkdownToText 一套口径）。
    #   只在**词边界**处理（前后是非字母数字或首尾）——护住蛇形命名 user_id_field / a_b_c 里夹在字母数字之间的 _ 绝不误删。
    s = re.sub(r"(^|[^A-Za-z0-9])_([^_\n]+?)_(?=[^A-Za-z0-9]|$)", r"\1\2", s)
    s = re.sub(r"~~([^~]+)~~", r"\1", s)
    # ⑦ 收掉多余空行（三个以上换行压成两个）
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip()


def _split_for_tts(text, limit=_SEG_LIMIT):
    """把长文切成 ≤limit 的小段，**绝不丢字**（铁律 5f）：优先在句末标点/换行断句，
    单句仍超长再按逗号/顿号/空格切，仍超长才硬切。返回非空段列表（保序、可拼回原文）。"""
    t = (text or "").strip()
    if not t:
        return []
    if len(t) <= limit:
        return [t]

    def _hard(s):
        return [s[i:i + limit] for i in range(0, len(s), limit)]

    def _pack(parts):
        """把若干小片按 limit 贪心打包成段；遇到超长单片先按更细粒度切，再硬切。"""
        out, buf = [], ""
        for p in parts:
            if not p:
                continue
            if len(buf) + len(p) <= limit:
                buf += p
            else:
                if buf:
                    out.append(buf)
                    buf = ""
                if len(p) <= limit:
                    buf = p
                else:
                    out.extend(_hard(p))
        if buf:
            out.append(buf)
        return out

    # ① 先按句末标点/换行切自然句
    sentences = re.split(r"(?<=[。！？!?\n；;])", t)
    segs = []
    for s in sentences:
        if not s:
            continue
        if len(s) <= limit:
            segs.append(s)
        else:
            # 单句超长：按逗号/顿号/空格再切，打包后并入
            segs.extend(_pack(re.split(r"(?<=[，,、 ])", s)))
    # ② 把相邻短句再贪心合并到接近 limit，减少请求次数（更快更省）
    segs = _pack(segs)
    return [s for s in segs if s.strip()]


def generate_speech(
    base_url, api_key, model, text,
    voice_id="", speed=1.0, vol=1.0, pitch=0, fmt="mp3", group_id="", timeout=120,
    on_progress=None, user_params=None,
):
    """文字转语音，返回 {"b64": <mp3 base64>, "mime": "audio/mpeg", "ext": "mp3"}。
    **长文自动分段合成再拼成一整条**——绝不因超长而截断丢字（铁律 5f）。
    目前接入 MiniMax（海螺）；其它厂商各有自家协议，待逐家接入——非 MiniMax 地址如实抛错，绝不假装。
    user_params＝用户在「参数配置」里为该灵刻 TTS 模型选的参数（情感/情绪强度/格式等；仅灵刻用，MiniMax 路径忽略）。"""
    t = (text or "").strip()
    if not t:
        raise RuntimeError("没有要合成的文字。")
    # 灵刻（lk888/lk666）统一媒体端点做 TTS——只在这家的接入地址改走 lingke 适配器（守零回归：非灵刻地址行为不变）。
    from . import lingke as _lingke
    if _lingke.is_lingke(base_url):
        return _lingke.generate_speech(base_url, api_key, model, t, voice_id=voice_id, speed=speed, fmt=fmt, user_params=user_params)
    # 火山方舟豆包语音（openspeech.bytedance.com 的 seed-tts-2.0）——只在火山地址改走 volcvoice（守零回归：非火山地址行为不变）。
    from . import volcvoice as _volc
    if _volc.is_volces(base_url):
        return _volc.generate_speech(
            base_url, api_key, model, t,
            voice_id=voice_id, speed=speed, fmt=fmt, timeout=timeout,
            on_progress=on_progress, user_params=user_params,
        )
    _why = provider_refusal(base_url, model)
    if _why:
        raise RuntimeError(_why)
    segments = _split_for_tts(t)
    # 单段：直接合成（含可能的临时 url 落盘路径），与原行为一致。
    if len(segments) <= 1:
        return _minimax_generate_speech(
            base_url, api_key, model, segments[0] if segments else t,
            voice_id=voice_id, speed=speed, vol=vol, pitch=pitch, fmt=fmt,
            group_id=group_id, timeout=timeout,
        )
    # 多段：逐段合成 → 解出 mp3 字节 → 顺序拼接成一整条（mp3 帧式编码，直接首尾相接即可连续播放）。
    # 并行（2026-08-14·办公提速）：各段无依赖 → 有界并发合成（3 路：TTS 接口限流比对话模型敏感，路数保守些），
    #   总耗时从「段数 × 单段耗时」塌缩到「≈最慢几段」。原序拼接、单段为空即如实报错的行为与串行版完全一致。
    nseg = len(segments)
    chunks: list = [None] * nseg
    import threading as _th
    _plock = _th.Lock()
    _done = [0]

    def _synth(i, seg):
        res = _minimax_generate_speech(
            base_url, api_key, model, seg,
            voice_id=voice_id, speed=speed, vol=vol, pitch=pitch, fmt=fmt,
            group_id=group_id, timeout=timeout,
        )
        if not res or not res.get("b64"):
            raise RuntimeError(f"第 {i + 1}/{nseg} 段语音合成为空，请稍后重试。")
        raw = base64.b64decode(res["b64"])
        with _plock:
            _done[0] += 1
            d = _done[0]
        if callable(on_progress):
            try:
                on_progress(d, nseg)
            except Exception:
                pass
        return i, raw

    total = 0
    if nseg <= 3:
        # 段数太少（≤3）：并发收益不抵开销，直接串行（行为与旧版逐字节一致）
        for i, seg in enumerate(segments):
            _, raw = _synth(i, seg)
            total += len(raw)
            if total > _SPEECH_MAX:
                raise RuntimeError("合成的音频过大（超出 %d MB 上限），已停止。" % (_SPEECH_MAX >> 20))
            chunks[i] = raw
    else:
        import concurrent.futures as _cf
        with _cf.ThreadPoolExecutor(max_workers=3) as ex:
            futs = [ex.submit(_synth, i, seg) for i, seg in enumerate(segments)]
            for fut in _cf.as_completed(futs):
                i, raw = fut.result()
                total += len(raw)
                if total > _SPEECH_MAX:
                    for f in futs:
                        f.cancel()
                    raise RuntimeError("合成的音频过大（超出 %d MB 上限），已停止。" % (_SPEECH_MAX >> 20))
                chunks[i] = raw
    merged = b"".join(chunks)
    return {"b64": base64.b64encode(merged).decode("ascii"), "mime": "audio/mpeg", "ext": "mp3"}


def list_speech_voices(base_url, api_key, model):
    """列出当前语音合成大模型可选的朗读音色（给「使用体验 → 朗读语音」的音色下拉）。
    返回 {"source": "lingke"|"minimax"|"none", "voices": [{"id","label","default"?}...]}：
      · 灵刻 → 问平台 schema（/v1/skills/models/{model} 的音色类 select 选项），取不到/没有 → 空列表如实说；
      · MiniMax → 官方文档公开的系统音色榜单（离线、零请求）；
      · 其它厂商 → 空列表（generate_speech 本就只接通了这两家，别家音色列了也念不了——如实留空）。"""
    from . import lingke as _lingke
    if _lingke.is_lingke(base_url):
        try:
            return {"source": "lingke", "voices": _lingke.list_speech_voices(base_url, api_key, model)}
        except Exception:  # noqa: BLE001 列表是锦上添花，取失败绝不挡朗读——回空列表，前端如实显示"列不出"
            return {"source": "lingke", "voices": []}
    from . import volcvoice as _volc
    if _volc.is_volces(base_url):
        return {"source": "volc", "voices": _volc.list_voices(model)}
    if _is_minimax(base_url) or tokenhub.supports(base_url, model, "voice"):
        return {"source": "minimax", "voices": [dict(v) for v in MINIMAX_VOICES]}
    return {"source": "none", "voices": []}


# ─── 声音克隆（用户自己的嗓音 → 专属朗读音色）────────────────────────────────
# MiniMax 平台硬约束（官方文档，如实执行绝不掩饰）：
#   · 源音频 10 秒 ~ 5 分钟、小于 20MB（mp3/m4a/wav）；不足 10 秒平台必拒——上传前就拦下、把话说清；
#   · 克隆这一步免费；**克隆出的音色第一次用于合成时平台收一次性使用费（约 ¥9.9）**——前端如实告知；
#   · 流程：POST /v1/files/upload（purpose=voice_clone，multipart）拿 file_id → POST /v1/voice_clone 绑定 voice_id。

_CLONE_MIN_SECONDS = 10.0
_CLONE_MAX_SECONDS = 300.0
_CLONE_MAX_BYTES = 20 * (1 << 20)


def _wav_duration_seconds(data):
    """从 WAV（RIFF）字节算时长（秒）：走 chunk 表拿 fmt.byte_rate 与 data 大小相除。
    解析不了（非 WAV / 结构怪）→ None：**时长校验只在算得出时做**，绝不因解析失败误拦正常音频。"""
    try:
        if len(data) < 44 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
            return None
        pos = 12
        byte_rate = None
        data_size = None
        while pos + 8 <= len(data):
            cid = data[pos:pos + 4]
            size = int.from_bytes(data[pos + 4:pos + 8], "little")
            if cid == b"fmt " and pos + 20 <= len(data):
                byte_rate = int.from_bytes(data[pos + 16:pos + 20], "little")
            elif cid == b"data":
                # 文件被截断时按实际可用字节算，别按声称的 size 虚报时长
                data_size = min(size, max(0, len(data) - pos - 8))
            pos += 8 + size + (size & 1)  # chunk 按 2 字节对齐
        if byte_rate and data_size:
            return data_size / float(byte_rate)
    except Exception:
        pass
    return None


def _mm_api_url(base_url, path):
    """从用户填的接入地址（…/v1、…/v1/t2a_v2 或只到根域名）推出 MiniMax 其它接口的完整 URL。"""
    b = (base_url or "").rstrip("/")
    if b.endswith("/t2a_v2"):
        b = b[: -len("/t2a_v2")].rstrip("/")
    if b.endswith("/v1"):
        b = b[: -len("/v1")].rstrip("/")
    return b + path


def _with_group(url, group_id):
    """有 GroupId 就补到 query（部分账户要求），没有就原样返回——同 t2a 那条家规。"""
    gid = _group_id(group_id)
    if not gid:
        return url
    sep = "&" if ("?" in url) else "?"
    return url + sep + urllib.parse.urlencode({"GroupId": gid})


def _multipart(fields, filename, file_bytes, file_content_type="audio/wav"):
    """纯标准库拼 multipart/form-data（净室零依赖）。返回 (body_bytes, content_type)。"""
    boundary = "owlagent" + os.urandom(12).hex()
    parts = []
    for k, v in (fields or {}).items():
        parts.append(
            ('--%s\r\nContent-Disposition: form-data; name="%s"\r\n\r\n%s\r\n' % (boundary, k, v)).encode("utf-8")
        )
    parts.append(
        (
            '--%s\r\nContent-Disposition: form-data; name="file"; filename="%s"\r\n'
            "Content-Type: %s\r\n\r\n" % (boundary, filename, file_content_type)
        ).encode("utf-8")
    )
    parts.append(bytes(file_bytes))
    parts.append(("\r\n--%s--\r\n" % boundary).encode("utf-8"))
    return b"".join(parts), "multipart/form-data; boundary=" + boundary


def clone_voice(base_url, api_key, audio_bytes, voice_id="", group_id="", filename="voice.wav", timeout=180, on_progress=None):
    """用一段用户录音克隆出专属音色。成功返回 {"voice_id": <克隆音色 id>}。

    只接通 MiniMax（灵刻等平台没有在线克隆接口——如实报错指路，绝不假装）；
    体积/时长在**上传前**就按平台硬约束把关，错了把话说清（几秒、差多少），绝不白传一趟。"""
    if not _is_minimax(base_url):
        raise RuntimeError(
            "在线声音克隆目前只支持 MiniMax（海螺）平台。你当前配置的语音合成服务商没有克隆接口——"
            "请在「模型 → 声音 → 语音合成」里改配 MiniMax 语音模型（如 speech-2.6-turbo）后再来克隆。"
        )
    raw = bytes(audio_bytes or b"")
    if not raw:
        raise RuntimeError("没有收到录音数据，请重新录制。")
    if len(raw) > _CLONE_MAX_BYTES:
        raise RuntimeError("录音超过 20MB（平台上限），请缩短录音后重试。")
    dur = _wav_duration_seconds(raw)
    if dur is not None:
        if dur < _CLONE_MIN_SECONDS:
            raise RuntimeError(
                "录音只有 %.1f 秒——MiniMax 平台要求克隆源音频至少 10 秒（平台硬下限），请再多念几句、录满 10 秒。" % dur
            )
        if dur > _CLONE_MAX_SECONDS:
            raise RuntimeError("录音超过 5 分钟（平台上限），请控制在 5 分钟以内。")

    def _tick(stage):
        if callable(on_progress):
            try:
                on_progress(stage)
            except Exception:
                pass

    vid = (voice_id or "").strip() or ("OwlVoice" + time.strftime("%Y%m%d%H%M%S"))
    # ① 上传录音（purpose=voice_clone）拿 file_id
    _tick("upload")
    up_url = _with_group(_mm_api_url(base_url, "/v1/files/upload"), group_id)
    body, ctype = _multipart({"purpose": "voice_clone"}, filename or "voice.wav", raw)
    obj = _post_bytes(up_url, api_key, body, ctype, timeout, alt_url=_alt_minimax_url(up_url))
    _check_base_resp(obj, "录音上传")
    file_id = ((obj or {}).get("file") or {}).get("file_id")
    if not file_id:
        raise RuntimeError("录音上传成功但平台没返回 file_id，无法继续克隆，请稍后重试。")
    # ② 用 file_id 绑定克隆音色
    _tick("clone")
    cl_url = _with_group(_mm_api_url(base_url, "/v1/voice_clone"), group_id)
    obj2 = _post_json(cl_url, api_key, {"file_id": file_id, "voice_id": vid}, timeout, alt_url=_alt_minimax_url(cl_url))
    try:
        _check_base_resp(obj2, "声音克隆")
    except RuntimeError as e:
        # 2038＝平台账号还没开通克隆权限（真机实测 2026-07-03：voice clone user forbidden）。
        # 这不是录音或软件的问题——如实翻成人话并告诉用户去哪解锁，绝不留一句英文错误码让人干瞪眼。
        if "2038" in str(e):
            raise RuntimeError(
                "MiniMax 平台拒绝了声音克隆（错误 2038：账号未开通克隆权限）。这不是录音或软件的问题——"
                "平台为防滥用，要求先在 MiniMax 开放平台（platform.minimaxi.com）的控制台完成实名认证，"
                "认证通过后声音克隆才对账号开放。完成后不用改任何配置，回来再点一次「克隆我的声音」即可。"
            )
        raise
    if (obj2 or {}).get("input_sensitive"):
        raise RuntimeError("平台检测到录音内容涉敏，已拒绝克隆——请换一段日常内容重新录制。")
    return {"voice_id": vid}
