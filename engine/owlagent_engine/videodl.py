"""
videodl —— 短视频**无水印**解析（抖音 + 快手）。纯标准库 urllib，只**解析出无水印直链** + 标题/作者，
视频字节由后端流式下载（不把上百 MB 塞进引擎 stdout）。

无水印原理（逆向自分享页 window._ROUTER_DATA，2026-06 真机复核仍有效）：
  跟分享短链跳转拿 video_id → 取移动端分享页 https://www.iesdouyin.com/share/video/<id>
  → 解析 _ROUTER_DATA.loaderData['…/page'].videoInfoRes.item_list[0].video.play_addr.url_list[0]
  → 把其中的 `playwm`（带水印）替换为 `play` 即无水印直链。
移动端 UA 必带（否则返回非分享页）。
"""

import gzip
import json
import re
import urllib.error
import urllib.request
import zlib

from .net import close_http_error, is_safe_url, safe_web_opener

_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) EdgiOS/121.0.2277.107 Version/17.0 Mobile/15E148 Safari/604.1"
)

# #305：分享页 / 接口 JSON 都不大（抖音 _ROUTER_DATA、B 站 view JSON 撑死也就一两 MB），
# 给"读多少"封顶——压缩流与解压后各自最多 _PAGE_MAX，防被诱导抓超大响应 / gzip 炸弹撑爆内存
# （同抓网页 web_fetch 的 2MB 上限那条规矩；这里给 8MB 留足余量、正常页面远小于此、绝不误截）。
_PAGE_MAX = 8_000_000


def _gunzip_bounded(data: bytes, limit: int) -> bytes:
    """有界 gunzip：最多解出 limit 字节就停（zlib 增量解压、丢弃 unconsumed_tail）。
    防 gzip 炸弹——几十 KB 压缩流可膨胀成几 GB 撑爆内存；正常分享页解出来远小于 limit、完整无损。"""
    d = zlib.decompressobj(16 + zlib.MAX_WBITS)  # 16+MAX_WBITS：识别 gzip 头
    return d.decompress(data, limit)


def _get(url: str, timeout: int = 15):
    # #303：分享链接 / 解析过程里的每一跳都先过 SSRF 安全闸——别被伪装成"视频链接"的内网 / 本机地址
    # 诱导去打内网（与抓网页 web_fetch 同一处规矩）。不安全 → 抛错，由各 parse_* 的 try/except 兜成"解析失败"。
    if not is_safe_url(url):
        raise urllib.error.URLError("出于安全拒绝抓取非公网地址（仅允许公网视频链接）：%s" % url)
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": _UA,
            "Accept-Language": "zh-CN,zh;q=0.9",
            "Accept-Encoding": "gzip",
        },
    )
    # 走 net.safe_web_opener：抖音/快手已在 DIRECT_DOMAINS 里 → 强制直连、屏蔽任何环境代理，
    # 与引擎其它网络调用一致；并复核每一跳跳转目标、绝不闷头 302 到内网（血泪第 1 条 + #303 SSRF）。
    r = safe_web_opener(url).open(req, timeout=timeout)
    data = r.read(_PAGE_MAX)  # #305：有界读，分享页/接口响应最多取 _PAGE_MAX，防超大响应撑爆内存
    if r.headers.get("Content-Encoding") == "gzip":
        data = _gunzip_bounded(data, _PAGE_MAX)  # #305：有界解压，防 gzip 炸弹（小压缩流膨胀成 GB）
    return r.geturl(), data.decode("utf-8", "ignore")


def _first_url(text: str) -> str:
    t = text or ""
    m = re.search(r"https?://[^\s]+", t)
    if m:
        url = m.group(0)
    else:
        # 分享文案有时省略 https://（如直接给 v.douyin.com/xxx）→ 认出已知短链域名再补全协议。
        m2 = re.search(
            r"(?:v\.douyin\.com|www\.iesdouyin\.com|www\.douyin\.com|v\.kuaishou\.com|"
            r"v\.m\.chenzhongtech\.com|b23\.tv)/\S+",
            t,
            re.I,
        )
        if not m2:
            return ""
        url = "https://" + m2.group(0)
    # 抖音分享文案常把链接和中文/标点黏在一起（没空格隔开）→ 去掉 URL 尾部的中文及常见标点，
    # 否则带着"。"、"，"、中文字去请求会失败。只削尾部、不动 URL 本体。
    url = re.sub(r"[一-鿿，。、！？；：（）【】《》“”‘’…\s]+$", "", url)
    return url.rstrip(",.;:!?)]}'\"")


def _safe_title(s: str, fallback: str) -> str:
    t = re.sub(r"[\\/:*?\"<>|\n\r\t]+", " ", s or "").strip()
    return t[:80] if t else fallback


def _unescape(s: str) -> str:
    """轻量反转义 JSON 字符串里的常见转义（绝不用 unicode_escape——那会毁掉 UTF-8 中文）。"""
    return (
        (s or "")
        .replace("\\u002F", "/")
        .replace("\\u002f", "/")
        .replace("\\/", "/")
        .replace('\\"', '"')
        .replace("\\n", " ")
        .replace("\\r", " ")
        .replace("\\t", " ")
        .strip()
    )


def parse_douyin(share_text: str, timeout: int = 15) -> dict:
    """解析抖音分享文案/链接 → {ok, platform, video_id, title, author, url(无水印), likes, comments} 或 {ok:False, error}。"""
    share = _first_url(share_text)
    if not share:
        return {"ok": False, "error": "没找到链接"}
    try:
        final, _ = _get(share, timeout)
        vid = final.split("?")[0].strip("/").split("/")[-1]
        if not vid.isdigit():
            return {"ok": False, "error": "没解析出视频 id（链接可能无效/已失效）"}
        _, html = _get("https://www.iesdouyin.com/share/video/%s" % vid, timeout)
        m = re.search(r"window\._ROUTER_DATA\s*=\s*(.*?)</script>", html, re.DOTALL)
        if not m or not m.group(1):
            return {"ok": False, "error": "解析失败：没找到 _ROUTER_DATA（抖音页面结构可能变了）"}
        d = json.loads(m.group(1).strip())
        ld = d.get("loaderData", {}) or {}
        pks = [k for k in ld if str(k).endswith("/page") and isinstance(ld.get(k), dict) and "videoInfoRes" in ld[k]]
        if not pks:
            return {"ok": False, "error": "解析失败：没有视频信息"}
        items = (ld[pks[0]].get("videoInfoRes") or {}).get("item_list") or []
        if not items:
            return {"ok": False, "error": "解析失败：没拿到视频（可能是图文/已删除/需登录）"}
        item = items[0]
        play = ((item.get("video") or {}).get("play_addr") or {}).get("url_list") or []
        if not play:
            return {"ok": False, "error": "解析失败：没有播放地址"}
        url = play[0].replace("playwm", "play")
        title = _safe_title(item.get("desc") or "", "douyin_%s" % vid)
        author = ((item.get("author") or {}).get("nickname")) or ""
        st = item.get("statistics") or {}
        return {
            "ok": True,
            "platform": "douyin",
            "video_id": vid,
            "title": title,
            "author": author,
            "url": url,
            "likes": st.get("digg_count", 0),
            "comments": st.get("comment_count", 0),
        }
    except Exception as e:  # noqa: BLE001
        close_http_error(e)
        return {"ok": False, "error": "解析异常：%s" % e}


def parse_kuaishou(share_text: str, timeout: int = 15) -> dict:
    """解析快手分享文案/链接 → {ok, platform, video_id, title, author, url(无水印), likes, comments} 或 {ok:False, error}。

    无水印原理（逆向自分享页 window.INIT_STATE，2026-06 真机复核）：跟分享短链(v.kuaishou.com/xxx)跳转到
    移动端分享页(v.m.chenzhongtech.com/fw/photo/<id>) → 页面内 photo 数据的 "mainMvUrls"[0].url 即**原始无水印直链**
    （快手水印是 App 内叠加层、并未烧录进源 mp4）。"caption" 为标题、photoId 为视频 id。移动端 UA 必带。
    """
    share = _first_url(share_text)
    if not share:
        return {"ok": False, "error": "没找到链接"}
    try:
        final, html = _get(share, timeout)
        # 无水印直链：mainMvUrls[0].url（cdn 多备份，取第一个）
        m = re.search(r'"mainMvUrls"\s*:\s*\[\s*\{[^}]*?"url"\s*:\s*"([^"]+)"', html)
        if not m or not m.group(1):
            return {"ok": False, "error": "解析失败：没拿到视频地址（可能是图集/已删除/需登录，或快手页面结构变了）"}
        url = _unescape(m.group(1))
        # 视频 id：优先最终 URL 的 photoId，其次路径段
        vm = re.search(r"[?&]photoId=([^&]+)", final) or re.search(
            r"/(?:long-video|short-video|photo|fw/photo)/([^/?#]+)", final
        )
        vid = vm.group(1) if vm else ""
        # 标题（caption，HTML 内为原始 UTF-8；只反转义常见记号、不碰中文）
        cm = re.search(r'"caption"\s*:\s*"((?:[^"\\]|\\.)*?)"', html)
        title = _safe_title(_unescape(cm.group(1)) if cm else "", "kuaishou_%s" % (vid or "video"))
        # 作者（userName / user.name 尽力取）
        am = re.search(r'"userName"\s*:\s*"((?:[^"\\]|\\.)*?)"', html) or re.search(
            r'"user"\s*:\s*\{[^}]*?"name"\s*:\s*"((?:[^"\\]|\\.)*?)"', html
        )
        author = _unescape(am.group(1)) if am else ""
        lk = re.search(r'"likeCount"\s*:\s*"?(\d+)', html)
        cmt = re.search(r'"commentCount"\s*:\s*"?(\d+)', html)
        return {
            "ok": True,
            "platform": "kuaishou",
            "video_id": vid,
            "title": title,
            "author": author,
            "url": url,
            "likes": int(lk.group(1)) if lk else 0,
            "comments": int(cmt.group(1)) if cmt else 0,
        }
    except Exception as e:  # noqa: BLE001
        close_http_error(e)
        return {"ok": False, "error": "解析异常：%s" % e}


def parse_bilibili(share_text: str, timeout: int = 15) -> dict:
    """解析 B 站分享链接 → {ok, platform, video_id, title(标题+简介), author, url} 或 {ok:False, error}。

    用 B 站**公开** view 接口（api.bilibili.com/x/web-interface/view?bvid=…）取标题/简介/UP主——无需登录、稳定，
    比抓动态页可靠。b23.tv 短链先跟跳转拿到 BV 号；标题里附上视频简介，供模型更好地分析内容。
    """
    url = _first_url(share_text)
    if not url:
        return {"ok": False, "error": "没找到链接"}
    try:
        m = re.search(r"(BV[0-9A-Za-z]{10})", url)
        if not m and "b23.tv" in url.lower():
            final, _ = _get(url, timeout)  # 短链跟跳转，从最终 URL 取 BV
            m = re.search(r"(BV[0-9A-Za-z]{10})", final)
        if not m:
            return {"ok": False, "error": "没解析出 B 站视频号（BV 号）"}
        bvid = m.group(1)
        _, body = _get("https://api.bilibili.com/x/web-interface/view?bvid=" + bvid, timeout)
        d = json.loads(body)
        if d.get("code") != 0:
            return {"ok": False, "error": "B 站接口返回 code=%s（视频可能不存在/已删/需登录）" % d.get("code")}
        data = d.get("data") or {}
        btitle = (data.get("title") or "").strip()
        desc = (data.get("desc") or "").strip()
        author = ((data.get("owner") or {}).get("name") or "").strip()
        if not btitle and not desc:
            return {"ok": False, "error": "没拿到视频标题/简介"}
        title = (btitle + "  简介：" + desc) if (btitle and desc and desc != "-") else (btitle or desc)
        st = data.get("stat") or {}
        return {
            "ok": True,
            "platform": "bilibili",
            "video_id": bvid,
            "title": _safe_title(title, "bilibili_%s" % bvid),
            "author": author,
            "url": "https://www.bilibili.com/video/" + bvid,
            "likes": st.get("like", 0),
            "comments": st.get("reply", 0),
        }
    except Exception as e:  # noqa: BLE001
        close_http_error(e)
        return {"ok": False, "error": "解析异常：%s" % e}


def _info_from_share_text(text: str) -> dict:
    """链接无法解析时的兜底：抖音/快手把**作者 + 视频文案**都写进了分享文案里
    （如「…看看【作者（语境）的作品】<视频文案> 口令尾巴」），直接从文案里抽出来，让模型据此分析——
    远胜于只回一句"没找到链接"。抖音「口令分享」（没有 v.douyin.com 链接、只有暗号）正是靠这条兜住。
    只对"看起来像短视频分享文案"的文本生效，避免误伤普通对话。返回 {ok:True,...} 或 {ok:False}。"""
    t = (text or "").strip()
    if not t:
        return {"ok": False}
    # 必须有"分享"的确切信号才提取，避免把"抖音是什么公司"这类普通问话误当成视频文案。
    looks_share = ("的作品" in t) or bool(
        re.search(r"复制打开(?:抖音|快手)|打开(?:抖音|快手)|v\.douyin\.com|v\.kuaishou\.com|douyin\.com|kuaishou\.com", t, re.I)
    )
    if not looks_share:
        return {"ok": False}
    # 作者 + 括注语境：【小虫博士（6月20日济南恒隆广场开业）的作品】→ 作者「小虫博士」、语境「6月20日…开业」
    author, ctx = "", ""
    am = re.search(r"【(.+?)的作品】", t)
    if am:
        inner = am.group(1).strip()
        nm = re.match(r"^([^（(]+?)\s*[（(](.+?)[)）]\s*$", inner)
        if nm:
            author, ctx = nm.group(1).strip(), nm.group(2).strip()
        else:
            author = inner
    # 视频文案：取【…的作品】之后那段；砍掉抖音/快手的口令、时间戳、@、URL 等尾巴。
    body = t[am.end():] if am else t
    body = re.split(
        r"https?://|[A-Za-z0-9]{2,6}:/|[A-Za-z0-9]+@[A-Za-z0-9.]+|复制此?链接|长按复制|打开抖音|打开快手",
        body,
    )[0]
    body = body.strip(" 　,.，。、！!？?；;：:…\t\r\n")
    caption = "；".join([p for p in (ctx, body) if p]).strip("；")
    if not author and not caption:
        return {"ok": False}
    platform = "douyin" if re.search(r"抖音|douyin", t, re.I) else (
        "kuaishou" if re.search(r"快手|kuaishou", t, re.I) else "share")
    return {
        "ok": True,
        "platform": platform,
        "video_id": "",
        "title": _safe_title(caption, "（分享文案未含完整标题）"),
        "author": author,
        "url": "",
        "from_text": True,
        "likes": 0,
        "comments": 0,
    }


def parse_share(share_text: str, timeout: int = 15) -> dict:
    """按链接域名分流到对应平台解析器（抖音/快手/B站）；链接缺失或解析失败时，
    退而从分享文案本身提取作者+文案（抖音口令分享没有真链接，正靠这条兜住）。"""
    url = _first_url(share_text)
    low = url.lower()
    result = None
    if "douyin" in low or "iesdouyin" in low:
        result = parse_douyin(share_text, timeout)
    elif "kuaishou" in low or "kwai" in low or "chenzhongtech" in low:
        result = parse_kuaishou(share_text, timeout)
    elif "bilibili" in low or "b23.tv" in low:
        result = parse_bilibili(share_text, timeout)
    elif url:
        result = parse_douyin(share_text, timeout)  # 未知平台：先按抖音试（很多短链跳转后才暴露域名）
    if result and result.get("ok"):
        return result
    # 链接缺失/失效/解析不到 → 从分享文案本身提取（抖音/快手把作者+文案都写在口令文案里）
    from_text = _info_from_share_text(share_text)
    if from_text.get("ok"):
        return from_text
    return result or {"ok": False, "error": "没找到链接"}
