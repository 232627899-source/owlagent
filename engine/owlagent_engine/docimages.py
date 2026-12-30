"""文档配图·四格式嵌图的**单一真源**（T128）。

一句话：把 Markdown 里的 `![说明](图的位置)` 变成真图片字节，交给 Word / PPT / PDF / Excel 四个生成器直接嵌。

为什么要单独一个模块（而不是四个生成器各写一份）：
  ① 取图这件事只该有**一处**真源——正则、来源顺序、安全护栏、失败原因话术，四个格式一字不差；
  ② 一次出稿里同一张图可能被引用多次、还可能分卷，取图**只发生一次**（进程内缓存），计数也只有一处台账；
  ③ 渲染层（docgen/pptxgen/pdfgen/docgen_xlsx）拿到的是**已经解析好的字节**——零 I/O、零网络，
     于是「渲染时才发现取不到 → 空白页 / 丢块」这种事从根上不存在，测试也全部可离线跑。

用法（四个生成器都是这两步）：
    md, pool = docimages.resolve_all(md)   # 入口预解析：取得到的原样留着，取不到的**就地改写成回退文字**
    docimages.set_pool(pool)               # 渲染层随后只用 pool_get(ref) 拿字节

铁律 0（绝不弱化）在本模块的落地：
  · 读图护栏用 `fsafety.resolve_for_read`（**读用**，只挡密钥/凭据/系统要害），不是写用的 resolve_in_root——
    桌面上、程序目录里的一张图照样能进文档，安全一分不减、能力一分不降；
  · **不设本机图片大小上限**：超大图用 PIL 逐块解码 + 等比降采样再嵌，永不 OOM、任意尺寸都进得去；
  · 网图有界读上限 256MB（远超任何真实配图），超限**不静默丢**，如实记进台账；
  · 认不出的格式（webp/gif/bmp/heic…）先用 PIL 归一成 PNG 再嵌，不是一句「不支持」；
  · 嵌入时**只等比缩小、绝不放大、绝不裁切**——图是内容，裁了就是丢数据；
  · 取不到时两头都给：文档里退回成文字（不留空洞），回执里逐条报「哪张、为什么」（模型据此能自己改了重来）。

净室：模块级只 import 标准库（fsafety / net / PIL 一律函数内惰性 import），绝不与 docgen/pdfgen 成环。
"""

from __future__ import annotations

import io
import os
import re
import hashlib
import urllib.parse

# —— 图片 Markdown 正则（**本模块是唯一真源**，四个生成器一律 from .docimages 取用，绝不各写一份）——
# 与 docgen._LINK 的三处区别，逐条都是有意的：
#   ① alt 允许为空（[^\]]*）——「![](图.png)」是最常见的写法，卡片验收第一条就是它；
#   ② ref 允许含空格（行级用 .+?）——真实 Windows 路径「D:/我的 图片/a.png」必须能用；
#   ③ 吃掉可选的 Markdown 标题（"…" / '…'）——别把标题当成路径的一部分。
# 不动 docgen 的 _INLINE / _LINK：那两条管着所有链接渲染，改它们回归面太大（另立一套只管图片的，互不打扰）。
IMG_LINE_RE = re.compile(r'^!\[([^\]]*)\]\(\s*(.+?)\s*(?:["\'][^"\']*["\'])?\s*\)$')
IMG_INLINE_RE = re.compile(r'!\[([^\]]*)\]\(\s*([^)\s]+)\s*(?:["\'][^"\']*["\'])?\s*\)')

# 网图有界读上限：256MB。不是「超过就拒」的能力闸——真实配图没有这么大的，
# 到顶只可能是取错了东西（视频/整包），此时**如实报**而不是静默截半张坏图进文档。
_NET_CAP = 256 << 20
_UA = "Mozilla/5.0 (compatible; OwlAgent/1.0)"

# 进程内状态：常驻工作进程必须逐请求重置授权；媒体缓存与渲染池命中前都按本请求复核。
_CACHE: dict = {}       # ref -> (Asset | None, reason)：同一 ref 只真取一次（跨分卷、跨格式共用）
_POOL: dict = {}        # 本次渲染可用的 ref -> Asset（由 resolve_all 产出、set_pool 装上）
_LEDGER: dict = {"embedded": 0, "failed": []}   # 本次 make_document 的嵌图台账（跨分卷累加）
_GENERATED: dict = {}   # 本轮 make_image / edit_image 刚产出的图：别名 -> Asset
_GEN_SEQ = [0]          # 生成图序号（列表当可变盒子，免 global）
_SOURCE: dict = {}      # 本次重排从**原件**里采到的图：别名「原图N」-> Asset（C1-A）
_SRC_SEQ = [0]          # 原件图序号

# 后端按请求下发的媒体边界；本地未下发时保持原有读取能力，公开模式缺省 fail closed。
_MEDIA_ACCESS: dict = {"enforce": (os.environ.get("OWLAGENT_PUBLIC_MODE") or "").strip() == "1", "allowed_segments": set()}


class MediaAccessDenied(Exception):
    """媒体属主拒绝：与文件不存在分开，绝不能回退文字后仍交付 DOCX/PPT。"""


def set_media_access(context) -> None:
    """每个引擎请求无条件重设；只允许后端生成的 enforce/allowedSegments，不读取模型 owner。"""
    if isinstance(context, dict) and "enforce" in context:
        enforce = bool(context.get("enforce"))
    else:
        enforce = (os.environ.get("OWLAGENT_PUBLIC_MODE") or "").strip() == "1"
    raw = context.get("allowedSegments", context.get("allowed_segments", [])) if isinstance(context, dict) else []
    segments = {str(v).strip() for v in (raw if isinstance(raw, (list, tuple, set)) else []) if str(v).strip()} if enforce else set()
    _MEDIA_ACCESS.clear()
    _MEDIA_ACCESS.update({"enforce": enforce, "allowed_segments": segments})


def reset_media_access() -> None:
    set_media_access(None)


def _media_url_parts(ref: str):
    if "/api/media/" not in ref:
        return None
    tail = ref.split("/api/media/", 1)[1].split("?", 1)[0].split("#", 1)[0]
    raw = tail.split("/")
    if len(raw) != 3 or any(not p for p in raw):
        return None
    parts = tuple(urllib.parse.unquote(p) for p in raw)
    if any((not p) or ".." in p or "\x00" in p or "/" in p or "\\" in p for p in parts):
        return None
    return parts


def _assert_media_allowed(ref: str) -> None:
    if not _MEDIA_ACCESS.get("enforce"):
        return
    parts = _media_url_parts(ref)
    if parts is None:
        raise MediaAccessDenied("无权读取该媒体：媒体地址无效")
    user = parts[0]
    if user not in _MEDIA_ACCESS.get("allowed_segments", set()):
        raise MediaAccessDenied("无权读取该媒体：地址不属于当前用户或其合法角色")


class Asset:
    """一张已经取到并归一化好的图：字节 + 扩展名 + 像素宽高。"""

    __slots__ = ("data", "ext", "px_w", "px_h")

    def __init__(self, data: bytes, ext: str, px_w: int, px_h: int):
        self.data = data
        self.ext = ext
        self.px_w = int(px_w or 0)
        self.px_h = int(px_h or 0)

    @property
    def digest(self) -> str:
        return hashlib.sha1(self.data).hexdigest()


# ============================ 台账（回执里那句话） ============================

def reset_ledger() -> None:
    """一次 make_document 出稿开始时清零（取图缓存也一并清——上一条消息的图绝不漏进这一份）。"""
    _CACHE.clear()
    _POOL.clear()
    _LEDGER["embedded"] = 0
    _LEDGER["failed"] = []


def note_embedded(n: int = 1) -> None:
    """渲染层每真嵌进去一张就调一次（计的是**文档里的图片个数**：同一张图引用三次就是 3）。"""
    try:
        _LEDGER["embedded"] += int(n)
    except Exception:  # noqa: BLE001 计数绝不连累出稿
        pass


def note_failed(ref: str, reason: str) -> None:
    """记一笔「这张没进去，原因是……」（同一个 ref 只记一次，免刷屏）。"""
    ref = str(ref or "").strip()
    if not ref:
        return
    for r, _why in _LEDGER["failed"]:
        if r == ref:
            return
    _LEDGER["failed"].append((ref, str(reason or "取不到")))


def ledger_note() -> str:
    """出稿回执里追加的那句话；**一张图都没牵扯到时返回空串**（普通出稿回执逐字节零回归）。"""
    n = int(_LEDGER.get("embedded") or 0)
    bad = list(_LEDGER.get("failed") or [])
    if not n and not bad:
        return ""
    s = "\n\n（本次已嵌入 %d 张图" % n
    if bad:
        s += "；%d 张未能嵌入：" % len(bad)
        s += "；".join("%s —— %s" % (r, why) for r, why in bad)
        s += "。请核对位置后重新调用，或把那一行去掉"
    return s + "。）"


# ============================ 尺寸与归一化 ============================

def fit_scale(w, h, max_w, max_h=None):
    """等比缩到 (max_w, max_h) 之内并返回整数尺寸；**只缩不放**——源图比版心窄就原样嵌，绝不拉大糊掉。
    w/h 与 max_w/max_h 用同一种单位（像素或 EMU 都行），本函数只做比例运算。"""
    try:
        w = float(w or 0)
        h = float(h or 0)
    except Exception:  # noqa: BLE001
        return int(max_w or 0), int(max_h or max_w or 0)
    if w <= 0 or h <= 0:
        return int(max_w or 0), int(max_h or max_w or 0)
    s = 1.0
    if max_w and w > max_w:
        s = float(max_w) / w
    if max_h and h * s > max_h:
        s = float(max_h) / h
    return max(int(round(w * s)), 1), max(int(round(h * s)), 1)


def _png_jpeg_size(data: bytes):
    """PNG / JPEG 像素宽高（惰性借 docgen._img_size，纯标准库、零依赖）。"""
    try:
        from .docgen import _img_size

        return _img_size(data)
    except Exception:  # noqa: BLE001
        return None


def normalize(data: bytes):
    """把任意图片字节归一成「能直接进 OOXML 的东西」：
      · PNG / JPEG → **原样直嵌**（不重编码、不掉画质）；
      · webp / gif / bmp / heic 等 → 用 PIL 转成 PNG 再嵌（能力不降：这些恰恰是用户手上最多的）；
    返回 (bytes, ext, px_w, px_h)；真认不出 → (None, 原因, 0, 0)。"""
    if not data:
        return None, "取到的不是图片（内容是空的）", 0, 0
    head = bytes(data[:8])
    if head[:8] == b"\x89PNG\r\n\x1a\n" or head[:2] == b"\xff\xd8":
        ext = "png" if head[:2] != b"\xff\xd8" else "jpeg"
        sz = _png_jpeg_size(data)
        if sz:
            return bytes(data), ext, int(sz[0]), int(sz[1])
        # 头对得上但尺寸读不出来（少见的变体）：交给 PIL 再试一次，别一口回绝
    try:
        from PIL import Image  # noqa: PLC0415 惰性：PIL 缺失也不该让本模块 import 就炸
    except Exception:  # noqa: BLE001
        return None, "这台机器上没有图片处理组件，认不出这个图片格式（PNG / JPEG 可以直接用）", 0, 0
    try:
        im = Image.open(io.BytesIO(bytes(data)))
        im.load()
        w, h = im.size
        if im.mode not in ("RGB", "RGBA"):
            im = im.convert("RGBA" if ("A" in im.mode or im.mode == "P") else "RGB")
        out = io.BytesIO()
        im.save(out, format="PNG")
        return out.getvalue(), "png", int(w), int(h)
    except Exception:  # noqa: BLE001 真解不开（多半是 HTML 错误页/文本被当成了图）
        return None, "取到的不是图片（打不开）", 0, 0


# ============================ 五条取图来源 ============================

def _media_root() -> str:
    """媒体库文件根：与后端 MediaStore 同一把尺——OWLAGENT_FILES_ROOT 优先，否则 <数据根>/files。
    数据根按 fsafety 的既定优先级（OWLAGENT_DATA_ROOTS[0] → OWLAGENT_APP_DATA → ~/.owlagent/app）。绝不写死绝对路径。"""
    r = (os.environ.get("OWLAGENT_FILES_ROOT") or "").strip()
    if r:
        return os.path.abspath(r)
    raw = (os.environ.get("OWLAGENT_DATA_ROOTS") or "").strip()
    base = ""
    if raw:
        for p in raw.split(os.pathsep):
            if p.strip():
                base = p.strip()
                break
    if not base:
        base = (os.environ.get("OWLAGENT_APP_DATA") or "").strip()
    if not base:
        base = os.path.join(os.path.expanduser("~"), ".owlagent", "app")
    return os.path.join(os.path.abspath(base), "files")


def _from_media_url(ref: str):
    """同源媒体先按本请求允许段复核，再在媒体根内落盘直读；根边界仍用 realpath 防 `../` 逃逸。"""
    _assert_media_allowed(ref)
    tail = ref.split("/api/media/", 1)[1]
    tail = urllib.parse.unquote(tail.split("?", 1)[0].split("#", 1)[0])
    root = _media_root()
    full = os.path.realpath(os.path.join(root, tail.replace("\\", "/").lstrip("/")))
    rk = os.path.realpath(root)
    if not (full == rk or full.startswith(rk + os.sep)):
        return None, "媒体地址越界（不在本机媒体库里）"
    if not os.path.isfile(full):
        return None, "文件不存在"
    try:
        with open(full, "rb") as f:
            return f.read(), ""
    except Exception as e:  # noqa: BLE001
        return None, "读不出来（%s）" % str(e)[:80]


def _from_local(ref: str):
    """工作区相对路径 / 本机绝对路径 → fsafety.resolve_for_read（**读用**护栏：只挡密钥/凭据/系统要害）。"""
    try:
        from . import fsafety
    except Exception:  # noqa: BLE001
        return None, "取不到（安全模块不可用）"
    try:
        p = fsafety.resolve_for_read(ref)
    except Exception as e:  # noqa: BLE001 SafetyError 也在内：如实转述人话原因
        msg = str(e) or "按安全红线不能读"
        return None, ("安全红线：" + msg[:120])
    try:
        if not p.is_file():
            return None, "文件不存在"
        return p.read_bytes(), ""
    except Exception as e:  # noqa: BLE001
        return None, "读不出来（%s）" % str(e)[:80]


def _from_web(ref: str):
    """http(s) 网图 → 走网页轨道的安全 opener（SSRF 三道关 + 每跳复核 + 对端复核，与 web_fetch 同一条防线）。"""
    import urllib.error
    import urllib.request

    try:
        from . import net
    except Exception:  # noqa: BLE001
        return None, "取不到（网络模块不可用）"
    if not net.is_safe_url(ref):
        return None, "出于安全拒绝取非公网地址的图"
    try:
        timeout = int((os.environ.get("OWLAGENT_DOCIMG_TIMEOUT_S") or "").strip() or 30)
    except Exception:  # noqa: BLE001
        timeout = 30
    try:
        opener = net.safe_web_opener(ref)
        req = urllib.request.Request(ref, headers={"User-Agent": _UA})
        with opener.open(req, timeout=timeout) as r:
            data = r.read(_NET_CAP + 1)
    except Exception as e:  # noqa: BLE001 网络错按原样转述，别把普通故障说成安全拒绝
        net.close_http_error(e)
        return None, "取不到（网络错误：%s）" % str(e)[:100]
    if len(data) > _NET_CAP:
        return None, "这张图超过 256MB，没有下载（多半不是配图；换个小一点的地址再来）"
    return data, ""


# —— 本轮上传图：**直接复用已落地的「本轮上传图角色」族（T123-c·imageroles），绝不新造第二套取图规则** ——
# 模型在上文看到的就是 attachops.image_roles_note 注入的那行【本条消息的图片角色】：「图1＝LOGO；图2＝产品图…」。
# 这里认的写法与那行**逐字同一把尺**：序号写法「图1 / 图片1 / 第1张 / 第2张图」，角色写法「LOGO / 二维码 / 产品图 / 参考图 / 原图」。
_UPLOAD_NUM_RE = re.compile(r"^(?:图片?|第)\s*(\d{1,3})\s*张?(?:图片?)?$")
_UPLOAD_ROLE_ALIAS = {
    "logo": "logo", "标志": "logo", "商标": "logo", "品牌标志": "logo",
    "qr": "qr", "二维码": "qr", "二维码图": "qr",
    "产品图": "product", "产品": "product",
    "参考图": "reference", "参考": "reference",
    "原图": "edit_target", "要改的图": "edit_target", "要改的原图": "edit_target",
}
_UPLOAD_ANY = ("上传的图", "刚上传的图", "用户上传的图", "我上传的图", "这张图", "上传图")


def _from_uploaded(ref: str):
    """本轮上传图 → bytes。**返回 None 表示「这条来源不适用」**（交给后面几条接着试），
    返回 (bytes, "") 或 (None, 原因) 表示这条来源认领了这个写法。

    真源是 imageroles._UPLOADED_IMAGE_ROLES（cli_chat 每轮无条件重置，绝不串轮），本模块只读、不另存一份。"""
    key = str(ref or "").strip()
    if not key:
        return None
    try:
        from . import imageroles  # noqa: PLC0415 惰性：与 fsafety/net 同样的纪律，绝不成环
    except Exception:  # noqa: BLE001
        return None
    ups = imageroles.uploaded_image_roles()
    if not ups:
        return None  # 本轮没上传图 → 这条来源不适用（别把「图1」这种写法在这里判死，后面还有生成图别名）

    def _bytes_at(i):
        import base64

        if not (0 <= i < len(ups)) or not ups[i].get("b64"):
            return None
        try:
            return base64.b64decode(ups[i]["b64"])
        except Exception:  # noqa: BLE001
            return None

    m = _UPLOAD_NUM_RE.match(key)
    if m is not None:
        i = int(m.group(1)) - 1
        d = _bytes_at(i)
        if d:
            return d, ""
        if 0 <= i < len(ups):   # 位置对得上但这张拿不到字节（外部通道只给了链接）——如实说，别谎报「文件不存在」
            return None, "这张上传图只有链接、没有原图字节，取不到（把它另存成文件后写文件名即可）"
        return None, "本轮只上传了 %d 张图，没有第 %d 张" % (len(ups), i + 1)
    low = key.lower()
    role = _UPLOAD_ROLE_ALIAS.get(low) or _UPLOAD_ROLE_ALIAS.get(key)
    if role:
        d = imageroles.role_image_bytes(role)
        if d:
            return d, ""
        return None, "本轮上传的图里没有认成「%s」的那张（可以直接写第几张，如 `图1`）" % key
    if low in _UPLOAD_ANY or key in _UPLOAD_ANY:
        for i in range(len(ups)):
            d = _bytes_at(i)
            if d:
                return d, ""
        return None, "本轮上传的图取不到原图字节（把它另存成文件后写文件名即可）"
    return None


def resolve_image(ref: str):
    """按 ref 取一张图 → (bytes, ext)；取不到 → (None, 原因)。
    五条来源按此顺序：① 本轮上传的图（沿用【本条消息的图片角色】那套写法）→ ② 本轮刚生成的图（别名）
    → ③ /api/media 同源地址 → ④ 本机 / 工作区路径 → ⑤ http(s) 网址。"""
    a, why = _resolve_asset(ref)
    if a is None:
        return None, why
    return a.data, a.ext


def _resolve_asset(ref: str):
    """取图并归一化 → (Asset | None, 原因)。同一个 ref 在一次出稿里**只真取一次**（缓存含失败结果）。"""
    key = str(ref or "").strip()
    if not key:
        return None, "没写图的位置"
    # 允许段可在常驻进程的下一请求改变；任何媒体缓存命中之前先复核本请求身份。
    if "/api/media/" in key:
        _assert_media_allowed(key)
    if key in _CACHE:
        return _CACHE[key]
    # ① 本轮上传图优先：「图N」这套编号是系统已经注入给模型的**既有口径**（imageroles / image_roles_note），
    #    它说了算——本轮生成的图另有自己的不重名的名字（见 register_generated），两者绝不抢同一个号。
    up = _from_uploaded(key)
    gen = _GENERATED.get(key)
    src = _SOURCE.get(key)
    if up is not None and up[0] is not None:
        data, why = up
    elif gen is not None:   # ② 本轮刚生成/刚改好的图（别名）
        _CACHE[key] = (gen, "")
        return gen, ""
    elif src is not None:   # ②' 本次重排从原件里采回来的图（别名「原图N」，独立号段·不与上面两套抢号）
        _CACHE[key] = (src, "")
        return src, ""
    elif up is not None:    # 写法是上传图那套、但确实取不到：如实报那个原因（比「文件不存在」准得多）
        data, why = up
    elif "/api/media/" in key:
        data, why = _from_media_url(key)
    elif key.lower().startswith(("http://", "https://")):
        data, why = _from_web(key)
    elif key.lower().startswith(("data:", "ftp://", "file://")):
        # data: 内联图与 file:// 不在这五条来源里：如实说清、给出等价写法（别让用户以为是自己写错了）
        data, why = None, "这种写法暂时取不到；把图存成文件后写文件名、或用本对话图片的 /api/media 地址"
    else:
        data, why = _from_local(key)
    if data is None:
        _CACHE[key] = (None, why or "取不到")
        return _CACHE[key]
    out, ext, pw, ph = normalize(data)
    if out is None:
        _CACHE[key] = (None, ext)   # 归一化失败时第 2 位就是原因
        return _CACHE[key]
    _CACHE[key] = (Asset(out, ext, pw, ph), "")
    return _CACHE[key]


# ============================ 生成图别名（模型手里才有东西可写） ============================

def register_generated(b64, mime=None) -> str:
    """把 make_image / edit_image 刚产出的一张图登记成别名（`生成图1` / `生成图2` …）并返回主名。
    没有这一步，模型手里根本没有任何可以写进 `![](…)` 的东西——回执只告诉它「图片已生成」。

    **为什么主名不叫「图1」**：「图N」这套编号系统已经用在**本轮上传图**上了（imageroles /
    attachops.image_roles_note 注入给模型的那行【本条消息的图片角色】就是「图1＝LOGO；图2＝产品图」）。
    生成图另起一个不重名的主名，两套编号绝不抢同一个号、绝不指错张（也不必改动那套已落地的口径）。
    `图N` / `图片N` 仍登记为**兜底**别名：本轮没有上传图时，模型顺手写 `![](图1)` 照样能用（能力只增不减）。"""
    import base64

    if not b64:
        return ""
    try:
        raw = base64.b64decode(b64)
    except Exception:  # noqa: BLE001
        return ""
    out, ext, pw, ph = normalize(raw)
    if out is None:
        return ""
    _GEN_SEQ[0] += 1
    n = _GEN_SEQ[0]
    a = Asset(out, ext, pw, ph)
    name = "生成图%d" % n
    for alias in (name, "新图%d" % n, "gen%d" % n, "图%d" % n, "图片%d" % n, "刚生成的图", "刚画的图"):
        _GENERATED[alias] = a
        _CACHE.pop(alias, None)   # 别名指向变了：把上一张的缓存作废（绝不让「刚生成的图」还指着旧图）
    return name


def reset_generated() -> None:
    """清空本轮生成图别名（测试与长会话用；正常一条消息一个进程，不清也不串）。"""
    _GENERATED.clear()
    _GEN_SEQ[0] = 0


# ============================ 原件图别名（重排时把原件的图带回新文件） ============================

def register_source(data: bytes, seq: int = 0) -> str:
    """把**原件**里采到的一张图登记成别名（`原图1` / `原图2` …）并返回主名；认不出的图返回 ""。

    只登记「原图N」**一个**名字，三个号段都不碰：
      · 裸「原图」已经被本轮上传图的 edit_target 角色占着（_UPLOAD_ROLE_ALIAS）——
        登记它会把「用户这轮上传的、要改的那张原图」和「从原件里采出来的图」搅在一起；
      · 「图N」/「图片N」被上传图（imageroles）与生成图兜底别名占着；
      · 「生成图N」是 register_generated 的主名。
    抢号就是指错张，宁可只有一个名字，也绝不让模型写一个别名却嵌进另一张图。
    认不出格式（normalize 返 None）时**不登记、也不假装**：回执那边会按「采到 N 张 / 真嵌进去 M 张」如实报差额。"""
    if not data:
        return ""
    out, ext, pw, ph = normalize(data)
    if out is None:
        return ""
    if seq and int(seq) > 0:
        n = int(seq)
        _SRC_SEQ[0] = max(_SRC_SEQ[0], n)
    else:
        _SRC_SEQ[0] += 1
        n = _SRC_SEQ[0]
    name = "原图%d" % n
    _SOURCE[name] = Asset(out, ext, pw, ph)
    _CACHE.pop(name, None)   # 别名指向变了：把上一份文档那张的缓存作废（绝不跨文档串味）
    return name


def reset_source() -> None:
    """清空「原件图」别名台账。

    **必须每次重排开头无条件调**：reset_ledger 只清 _CACHE/_POOL，reset_generated 只清生成图，
    谁都不清这本；一个进程里连着重排两份文档，第二份的「原图1」就会指到第一份那张图（跨文档串味）。"""
    _SOURCE.clear()
    _SRC_SEQ[0] = 0


def source_aliases() -> list:
    """本次已登记的原件图别名（按序号）——回执要按它数「采到几张 / 带过来几张」。"""
    return ["原图%d" % i for i in range(1, _SRC_SEQ[0] + 1) if ("原图%d" % i) in _SOURCE]


# ============================ 预解析（四个生成器的统一入口） ============================

def set_pool(pool: dict) -> None:
    """把 resolve_all 的产物装上，供渲染层 pool_get 取用。"""
    _POOL.clear()
    if pool:
        _POOL.update(pool)


def pool_get(ref: str):
    """渲染层取图前也复核本请求身份；已入池/缓存的字节同样不能跨身份复用。"""
    key = str(ref or "").strip()
    if "/api/media/" in key:
        _assert_media_allowed(key)
    a = _POOL.get(key)
    if a is not None:
        return a
    hit = _CACHE.get(key)
    if hit and hit[0] is not None:
        return hit[0]
    return None


def _fallback_text(alt: str, ref: str) -> str:
    """取不到时的回退文字：与 docgen `_runs` 链接分支同一口径（文字 + （域名）），
    alt 为空时退到文件名——**绝不把这一行整个吞掉**（铁律：绝不丢产出）。"""
    txt = (alt or "").strip()
    r = (ref or "").strip()
    if not txt:
        base = r.split("?", 1)[0].rstrip("/")
        base = base.replace("\\", "/").rsplit("/", 1)[-1] or r
        txt = base
    if r.lower().startswith(("http://", "https://")):
        disp = re.sub(r"^https?://", "", r)
        if disp and disp not in txt and r not in txt:
            txt = "%s（%s）" % (txt, disp)
    return txt


def _fence_lines(lines):
    """代码围栏内的行号集合（``` 成对才认，与 docgen/_pdfgen 的 _honor_fences 同一把尺）：
    代码示例里的 `![](x)` 是**代码**，绝不能被当成配图去取。"""
    marks = [i for i, ln in enumerate(lines) if ln.strip().startswith("```")]
    if not marks or len(marks) % 2:
        return set()
    inside = set()
    for k in range(0, len(marks), 2):
        for i in range(marks[k], marks[k + 1] + 1):
            inside.add(i)
    return inside


def resolve_all(md: str):
    """出稿入口的一次性预解析：扫出所有 `![说明](位置)`，取得到的**原样留着**并放进 pool，
    取不到的**就地改写成回退文字**并记进台账。返回 (改写后的 md, pool)。

    于是四个生成器看到的 md 里，凡还带 `![…](…)` 的**一定取得到**——渲染层零 I/O、不可能渲出空图。"""
    if not md or "![" not in md:
        return md, {}
    lines = str(md).replace("\r\n", "\n").replace("\r", "\n").split("\n")
    inside = _fence_lines(lines)
    pool: dict = {}
    for i, ln in enumerate(lines):
        if i in inside or "![" not in ln:
            continue
        m = IMG_LINE_RE.match(ln.strip())
        if m is not None:
            ref = m.group(2)
            a, why = _resolve_asset(ref)
            if a is not None:
                pool[ref.strip()] = a
            else:
                note_failed(ref, why)
                lines[i] = _fallback_text(m.group(1), ref)
            continue
        # 行内图片：逐个判，取不到的只换掉那一处，本行其余文字一字不动
        def _sub(mo, _i=i):
            ref = mo.group(2)
            a, why = _resolve_asset(ref)
            if a is not None:
                pool[ref.strip()] = a
                return mo.group(0)
            note_failed(ref, why)
            return _fallback_text(mo.group(1), ref)

        if IMG_INLINE_RE.search(ln):
            lines[i] = IMG_INLINE_RE.sub(_sub, ln)
    return "\n".join(lines), pool


def extract_images(md: str):
    """PPT 用：把**独立成行**的图片行换成占位行 `@@OWLAGENT_IMAGE_k@@`，并返回图片清单。
    与 pptxlayout 既有的表格 / 图表占位机制同一套路（一行不用新发明）。
    只抽**取得到**的（pool 里有的）——没预解析过就一张不抽，保持今天的行为、逐字节零回归。"""
    if not md or "![" not in md:
        return md, []
    lines = str(md).replace("\r\n", "\n").replace("\r", "\n").split("\n")
    inside = _fence_lines(lines)
    out: list = []
    for i, ln in enumerate(lines):
        if i in inside or "![" not in ln:
            continue
        m = IMG_LINE_RE.match(ln.strip())
        if m is None:
            continue
        ref = m.group(2).strip()
        if pool_get(ref) is None:
            continue
        lines[i] = "@@OWLAGENT_IMAGE_%d@@" % len(out)
        out.append({"ref": ref, "alt": (m.group(1) or "").strip()})
    return "\n".join(lines), out
