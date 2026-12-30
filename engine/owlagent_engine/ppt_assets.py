"""PPT 生图素材（篇22 P2）：按页型生成背景图，注入设计令牌色 + 负面约束（图内绝不出现文字），
空图门槛 + 退避重试 + 失败优雅降级（交回 None，由排版层退回纯色/渐变，绝不交白卷）。

排版层（pptxgen）只管"要哪一档背景、拿到 bytes 怎么铺"；本模块只管"按规则把图生出来或老实说没生出来"。
生图通道与凭据由后端在每条消息的 payload.imageGen 里下发，cli 在跑智能体前 set_context 注入；
引擎是"每条消息一个进程"，所以这里用模块级上下文是安全的（无并发）。
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import stat
import struct
import threading
import time

# 生图上下文：{type, baseURL, apiKey, model} 或 None（无生图模型 → 全程降级纯排版）
_CTX: dict | None = None
# 本次生成统计（供调用方如实告知降级情况，§2.4 不糊弄）
_STATS = {"requested": 0, "ok": 0}
# 进度回调：cli 注入一个把"第几/共几张"写到 stdout 的函数，供生成时实时显示进度（用户要求"进度看得见"）。
_PROGRESS = None


def set_context(ctx) -> None:
    """注入生图上下文（后端按当前用户默认服务商解析出的图像模型）。缺关键字段则视为不可用。"""
    global _CTX
    if ctx and ctx.get("baseURL") and ctx.get("model"):
        _CTX = dict(ctx)
    else:
        _CTX = None
    reset_stats()


def set_progress(fn) -> None:
    """注入进度回调 fn(done:int, total:int)；由 cli 提供（写 status 事件到 stdout）。"""
    global _PROGRESS
    _PROGRESS = fn


# —— LOGO 与品牌色（篇22 §四）：上传 LOGO → 取品牌主色 → 整套色板用品牌色；生图也朝品牌色靠拢、避免与卡片冲突 ——
_LOGO = None         # 上传的 LOGO 原始字节（用于封面放置）
_BRAND = None        # 从 LOGO 提取的品牌主色 (r,g,b)
_BRAND_ACTIVE = False  # 是否启用品牌色（仅当用户要求"用我的LOGO/品牌色"时由排版层置 True）


def set_logo(data) -> None:
    """注入上传的 LOGO 字节，并提取品牌主色（供后续派生色板/放置）。data 为 None 则清空。"""
    global _LOGO, _BRAND
    _LOGO = data if (data and len(data) >= 64) else None
    _BRAND = dominant_color(_LOGO) if _LOGO else None


def activate_brand(on: bool) -> None:
    """启用/停用品牌色（影响生图提示词是否朝品牌色靠拢）。排版层在'用户要用LOGO'时置 True。"""
    global _BRAND_ACTIVE
    _BRAND_ACTIVE = bool(on) and _BRAND is not None


_LIGHT_THEME = False  # 是否浅色专业主题（排版层在浅色主题时置 True，让配图走浅色蓝调、与浅底蓝调 UI 同色系）


def set_light(on: bool) -> None:
    """设置浅/深主题（影响配图提示词调色板：浅色→蓝+冷淡浅调；深色→深蓝+鎏金）。排版层在生图前置位。"""
    global _LIGHT_THEME
    _LIGHT_THEME = bool(on)


def has_logo() -> bool:
    return _LOGO is not None


def logo_bytes():
    return _LOGO


def brand_rgb():
    return _BRAND


def _brand_hex():
    if not _BRAND:
        return None
    return "%02X%02X%02X" % (_BRAND[0], _BRAND[1], _BRAND[2])


def _report(done: int, total: int) -> None:
    if _PROGRESS:
        try:
            _PROGRESS(done, total)
        except Exception:  # noqa: BLE001 进度只是锦上添花，绝不能因它影响生成
            pass


def available() -> bool:
    return _CTX is not None


def reset_stats() -> None:
    _STATS["requested"] = 0
    _STATS["ok"] = 0


def stats() -> dict:
    return dict(_STATS)


def _size_for(model: str) -> str:
    """选最接近 16:9 的受支持横版尺寸：dall-e-3→1792×1024；gpt-image-1/其它→1536×1024。"""
    m = (model or "").lower()
    if m.startswith("dall-e"):
        return "1792x1024"
    return "1536x1024"


def img_size(data: bytes, fallback=(1536, 1024)):
    """读出位图宽高（PNG/JPEG）；认不出就用 fallback。用于背景"等比裁切铺满"不变形（质检⑤）。"""
    try:
        if data[:8] == b"\x89PNG\r\n\x1a\n":  # PNG：IHDR 里取 宽高
            w, h = struct.unpack(">II", data[16:24])
            if w and h:
                return w, h
        if data[:2] == b"\xff\xd8":  # JPEG：扫描 SOF 段取 宽高
            i, n = 2, len(data)
            while i + 9 < n:
                if data[i] != 0xFF:
                    i += 1
                    continue
                marker = data[i + 1]
                if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                    h, w = struct.unpack(">HH", data[i + 5 : i + 9])
                    if w and h:
                        return w, h
                if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
                    i += 2
                    continue
                seglen = struct.unpack(">H", data[i + 2 : i + 4])[0]
                i += 2 + seglen
    except Exception:  # noqa: BLE001
        pass
    return fallback


def _decode_first(images) -> bytes | None:
    """从生图返回里取第一张可用图的 bytes；空图门槛：< 8KB 视为坏图/空图弃用（篇22 §2.4 最小字节门槛）。"""
    for it in images or []:
        b64 = it.get("b64") if isinstance(it, dict) else None
        if not b64:
            continue
        try:
            data = base64.b64decode(b64)
        except Exception:  # noqa: BLE001
            continue
        if len(data) >= 8192:
            return data
    return None



# ══════════════════════════ 逐张落盘缓存（2026-08-27·用户真机痛点）══════════════════════════
# 做页数多的大 PPT，背景图逐页生成要一两个小时；中途被打断（停止/断网/崩溃），已生成的图全在内存、
# 没嵌进 PPT、没单独存盘——重做从头再来，这一两小时白费。这里在 _generate 汇点前后挂一层**内容寻址磁盘缓存**：
#   键＝sha256(最终 prompt + model)——prompt 完全确定性（同输入→同 prompt，隐含品牌色/深浅等模块态也确定性置位），
#       所以键天然完整：换模型/换风格/改了页内容自然不命中旧缓存，绝不误复用。
#   路径＝fsafety.managed_root()/"PPT生图缓存"——自动落 OWLAGENT_FS_ROOT（后端已给每个对话设好），
#       跨进程/跨重启有效（引擎每消息一进程，落盘才能续用）。
#   线程安全：generate_all 远程 2 线程并发——不同 key 不同文件无竞争；写用 .tmp→os.replace 原子落位，同 key 覆盖永无半份。
#   清理：generate_all 开头主线程 sweep 一次——TTL 24h（覆盖次日重做）+ 总量上限 512MB 按 mtime 旧→新淘汰。
#   零回归：没配生图模型(_CTX=None)行为不变；磁盘满/权限/坏文件全吞（缓存绝不影响生图）。

_CACHE_TTL_S = 24 * 3600          # 缓存有效期（秒）——24 小时（比 fetchledger 12h 宽一倍，覆盖次日重做）
_CACHE_MAX_BYTES = 512 * 1024 * 1024  # 磁盘总量上限——超出按最旧淘汰（不无限膨胀）
_CACHE_MIN_BYTES = 8192            # 缓存文件最低字节（与空图门槛一致——坏文件/空文件视为 miss）
_cache_swept = threading.Event()   # 每次引擎进程只 sweep 一次（generate_all 开头主线程调）


def _cache_dir() -> str:
    """缓存目录：managed_root 下「PPT生图缓存」。目录不存在/不可建 → 返回空串（调用方视为不可用）。"""
    try:
        from . import fsafety
        d = os.path.join(str(fsafety.managed_root()), "PPT生图缓存")
        os.makedirs(d, exist_ok=True)
        return d
    except Exception:  # noqa: BLE001 受管根缺失/权限——缓存不可用，绝不影响生图
        return ""


def _cache_key(prompt: str, model: str | None, channel: str | None = None) -> str:
    """按账户、服务和生成参数隔离，凭据不进入缓存键或文件名。"""
    ctx = _CTX or {}
    key = json.dumps([prompt, model, channel, ctx.get("cacheScope"), ctx.get("baseURL"),
                      ctx.get("userParams")], sort_keys=True, default=str)
    return hashlib.sha256(key.encode("utf-8", "replace")).hexdigest()[:24]


def _cache_read(key: str) -> bytes | None:
    """读缓存：命中且 ≥门槛字节返回 bytes；坏文件/太小/不存在 → None（视为 miss，绝不炸）。"""
    d = _cache_dir()
    if not d or not key:
        return None
    for ext in (".png", ".jpg"):
        fp = os.path.join(d, key + ext)
        try:
            if not os.path.isfile(fp):
                continue
            with open(fp, "rb") as f:
                data = f.read()
            if len(data) >= _CACHE_MIN_BYTES:
                return data
        except Exception:  # noqa: BLE001 读失败当 miss（可能正被另一线程原子覆盖的极短窗口）
            continue
    return None


def _cache_write(key: str, data: bytes) -> None:
    """写缓存：.tmp（含 pid+tid 防撞）→ os.replace 原子落位。失败全吞（磁盘满/权限→照常返回图，绝不因缓存影响生图）。"""
    d = _cache_dir()
    if not d or not key or not data or len(data) < _CACHE_MIN_BYTES:
        return
    ext = ".png" if data[:8] == b"\x89PNG\r\n\x1a\n" else ".jpg"
    tmp = os.path.join(d, f".tmp-{os.getpid()}-{threading.get_ident()}-{key}")
    try:
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, os.path.join(d, key + ext))  # 原子：要么完整旧文件、要么完整新文件，永无半份
    except Exception:  # noqa: BLE001 写失败不影响返回
        try:
            os.unlink(tmp)
        except Exception:  # noqa: BLE001
            pass


def _cache_sweep() -> None:
    """清理（generate_all 开头主线程调一次）：先 TTL 24h 到期删，再总量超上限按 mtime 旧→新淘汰。异常全吞。"""
    if _cache_swept.is_set():
        return
    _cache_swept.set()
    try:
        d = _cache_dir()
        if not d:
            return
        now = time.time()
        entries: list[tuple[float, int, str]] = []  # (mtime, size, path)
        for fn in os.listdir(d):
            fp = os.path.join(d, fn)
            try:
                st = os.stat(fp)
                if not stat.S_ISREG(st.st_mode):
                    continue
                if now - st.st_mtime > _CACHE_TTL_S:
                    os.unlink(fp)  # TTL 到期直接删
                    continue
                entries.append((st.st_mtime, st.st_size, fp))
            except Exception:  # noqa: BLE101 单文件失败不连累整轮
                continue
        total = sum(sz for _, sz, _ in entries)
        if total <= _CACHE_MAX_BYTES:
            return
        entries.sort(key=lambda e: e[0])  # 旧→新
        for _, sz, fp in entries:
            if total <= _CACHE_MAX_BYTES:
                break
            try:
                os.unlink(fp)
                total -= sz
            except Exception:  # noqa: BLE101
                continue
    except Exception:  # noqa: BLE101 清理失败不影响生图
        pass


def _generate(prompt: str, timeout: int = 180) -> bytes | None:
    """按上下文通道生一张图，返回 PNG/JPEG bytes 或 None。退避重试在调用方做（按页型整档重试）。
    前后挂逐张落盘缓存（2026-08-27）：先查缓存命中直接返回（不调模型、不花钱），生图成功后写缓存供中断续用。"""
    ctx = _CTX
    if not ctx:
        return None
    _key = _cache_key(prompt, ctx.get("model"), str(ctx.get("type") or ""))
    _hit = _cache_read(_key)
    if _hit is not None:
        return _hit  # 命中：上次已生成过的背景图，秒回
    try:
        from .image import generate_image as _gen_std

        extra = {"user_params": ctx["userParams"]} if ctx.get("userParams") else {}
        images = _gen_std(
            ctx["baseURL"], ctx.get("apiKey"), ctx["model"], prompt,
            size=_size_for(ctx.get("model")), timeout=timeout, **extra,
        )
    except Exception:  # noqa: BLE101  网络/鉴权/超时等一律按"这张没生出来"处理，交回 None 让排版降级
        return None
    _data = _decode_first(images)
    if _data:
        _cache_write(_key, _data)  # 逐张落盘：中断后重做已生成的图不重新花时间
    return _data


# —— 背景提示词（占位由设计令牌注入；强制"无文字"负面约束，文字一律由排版层放真实可编辑文本）——
_NO_TEXT = (
    "absolutely no text, no letters, no words, no numbers, no captions, "
    "no watermark, no logo, no signature, no UI"
)


def _brand_clause():
    """启用品牌色时，给生图提示词加一句"以品牌色 #RRGGBB 为主色调"，让背景图与品牌色卡片同色系、不冲突。"""
    if _BRAND_ACTIVE and _BRAND:
        return f"use brand color #{_brand_hex()} as the dominant color theme throughout, "
    return ""


# —— 画面人物默认中国人（用户 2026-07-01）：做 PPT 时用户**没主动指定**人物国别/族裔，则背景图/配图里
#    **凡出现人物一律中国人**（东亚面孔），绝不默认冒出外国人；用户在 style 里**主动写了**外国/某国籍/某族裔
#    （下列关键词命中）→ 尊重他、不强制。为免误伤"日式/北欧/美式"等纯**风格**词，中文侧只认带"人/面孔/模特"
#    的**人物**词（及"外国/老外/洋人/混血/多种族"等本就指人的词），英文侧同理不收 japanese/european 等裸词。
_FOREIGN_PEOPLE_KWS = (
    # 中文：明确点名"非中国人/外国人/特定国籍族裔"的信号
    "外国", "外籍", "老外", "洋人", "外模",
    "欧美人", "欧美面孔", "欧美模特", "欧美男", "欧美女", "西方人", "西方面孔",
    "白人", "黑人", "白种人", "黑种人", "非裔", "非洲人", "欧洲人",
    "美国人", "英国人", "法国人", "德国人", "意大利人", "俄罗斯人", "俄国人",
    "印度人", "日本人", "韩国人", "泰国人", "越南人", "东南亚人",
    "中东人", "阿拉伯人", "犹太人", "拉美人", "拉丁裔", "西班牙人", "墨西哥人", "巴西人",
    "国际化面孔", "国际面孔", "多国面孔", "各国人", "多种族", "多元种族",
    "不同国籍", "不同种族", "不同肤色", "异域面孔", "混血",
    # 英文：清楚指向外国"人"的表述（不含 japanese/european 等易与风格混淆的裸词）
    "foreign", "foreigner", "westerner", "western people", "western man", "western woman", "western face",
    "caucasian", "african people", "black people", "white people", "european people", "american people",
    "japanese people", "korean people", "indian people", "latino", "hispanic", "middle eastern",
)


def _people_clause(style_hint: str | None) -> str:
    """画面若出现人物默认中国人（东亚面孔）。用户在 style 里**主动**指定了国别/族裔（_FOREIGN_PEOPLE_KWS 命中）→
    返回 ""（尊重用户、不强制）。与 _brand_clause 同款：非空时结尾自带 ", "，可直接拼进提示词末段。"""
    s = (style_hint or "").strip().lower()
    if any(k in s for k in ("不要人", "无人物", "空无一人", "不出现人", "no people", "without people")):
        return "unoccupied space, no people, "
    if s and any(k in s for k in _FOREIGN_PEOPLE_KWS):
        return ""
    return ("any people shown are Chinese with authentic East Asian features, hair and clothing; "
            "do not depict foreigners or non-Chinese ethnicities, ")


# 画面"精致度"增强（用户 2026-06-15：配图/背景要像专门画的那张图一样精致、别太简单）：
# 景深、粒子、超精细 3D 渲染、材质、大师级品质——主题无关的高级质感词；**光线另由 _cine_light 按深浅主题/版面专门给**。
_CINE_QUALITY = (
    "rich depth of field, fine atmospheric particles, ultra-detailed high-end 3D render, "
    "refined glossy and matte materials, premium polished masterpiece quality"
)


def _cine_light(strong: bool = True) -> str:
    """电影感光线（用户 2026-06-19：背景与配图加"电影感光线"）。**刻意按版面/主题分档**，避免一刀切打光毁了可读性或浅色专业感：
    · strong=False（内容页背景）：版心必须干净，只在一侧给一缕克制方向光晕，中央保持均匀照明、无重阴影 → 文字永远压得住；
    · 浅色专业主题：柔和明亮的电影光（顺光＋通透体积光晕＋淡光束），干净清新、**绝不发暗发闷**（守住浅底蓝调专业感）；
    · 深色鎏金主题：戏剧化电影光（强方向主光＋深暗部明暗对比＋穿透薄雾的体积光束/丁达尔＋主体轮廓辉光＋镜头微光晕与电影调色）。"""
    if not strong:
        return ("gentle cinematic directional light: a soft luminous glow easing in from one edge, "
                "the center kept calm and evenly lit so overlaid text stays perfectly readable, no harsh shadows")
    if _LIGHT_THEME:
        return ("soft cinematic lighting: bright directional daylight, luminous volumetric glow and delicate light rays, "
                "gentle rim light, an airy clean filmic atmosphere — bright and fresh, never dark or muddy")
    return ("dramatic cinematic lighting: a strong directional key light carving deep moody shadows (chiaroscuro), "
            "volumetric god rays piercing faint atmospheric haze, glowing rim light tracing the subject's edges, "
            "subtle lens bloom and rich filmic color grading")


# —— 背景图/配图的「视觉风格」四选一（用户 2026-06-26；2026-07-02 起「极简/简约」风格彻底移除·就当不存在）：
#    用户没特殊要求＝默认①苹果手机实拍真人；用户点了某种风格就按他的来。四种：①苹果手机实拍真人 ②电影感光线 ③插画 ④黑白线稿。
#    style 里没有这四类关键词、但写了别的风格(如「中式雅致」「科技未来」)＝custom，原样走旧逻辑出丰富真实场景（零回归）。
#    「极简/简约/留白/性冷淡」等词：用户明令背景绝不能太简单，一律剔除当没写、按默认出丰富背景（见 _strip_minimal / _image_style_key）。
_IMG_STYLE_KEYS = [
    # 顺序＝优先级：线稿/插画/电影是更明确的「媒介」，排在「实拍」修饰词之前；组合词时取更具体那个。
    ("lineart", ("线稿", "线描", "白描", "钢笔画", "单线", "黑白线", "线条画", "line art", "lineart", "line-art", "line drawing", "sketch", "ink line")),
    ("illustration", ("插画", "插图", "手绘", "卡通", "漫画", "矢量", "二次元", "illustration", "illustrated", "cartoon", "vector art")),
    ("cinematic", ("电影", "影视", "胶片", "电影感", "光影", "cinematic", "filmic", "film look", "movie still")),
    ("photo", ("真人", "实拍", "写实", "纪实", "照片", "摄影", "苹果", "iphone", "photo", "photograph", "photorealistic", "realistic", "real person", "real people")),
]

# 用户 2026-07-02：「极简/简约」风格已删除、就当不存在。这些词若出现在用户风格描述里一律剔除，绝不让它把背景变简单/留白。
_MINIMAL_WORDS = ("极简高级", "极简", "简约", "留白", "性冷淡", "minimalist", "minimal")


def _strip_minimal(style_hint: str | None) -> str:
    """从用户风格描述里剔除「极简/简约/留白/性冷淡」等词（用户明令这类风格不存在），其余风格词照留、首尾标点清掉。"""
    s = style_hint or ""
    for w in _MINIMAL_WORDS:
        for variant in (w, w.upper(), w.capitalize()):
            s = s.replace(variant, "")
    return s.strip(" ，,、;；/·。").strip()

# 五种风格各自的「画面基调(背景/配图) / 默认配色 / 精致度词」。lineart 恒黑白(mono=True)。
_IMG_STYLES = {
    "photo": {
        # 只描述「拍摄媒介与质感」，**绝不再写死"办公室里几个人"这类主体**——画面主体一律由**该页主题**
        # （_scene_motif(topic) + topic_clause）决定，让每页背景各按自己的文字/排版内容定制、绝不千篇一律
        # （用户 2026-07-02：背景图要根据该页 PPT 的排版/文字内容去匹配，不能每页都是"办公室几个人"）。
        "bg": "a photorealistic photograph as if shot on a modern iPhone, true-to-life and authentic with a natural candid documentary feel, natural realistic colors and textures, natural lighting, shallow depth of field with natural bokeh, crisp high-resolution mobile photography",
        "illus": "a photorealistic photograph as if shot on a modern iPhone, true-to-life and authentic, a candid natural moment, realistic lifelike textures and true-to-life color, shallow depth of field with natural bokeh, crisp high-resolution mobile photography",
        "palette": "natural true-to-life colors and realistic tones",
        "quality": "ultra-realistic photographic detail, lifelike textures, true-to-life lighting and color, sharp focus with soft natural background blur",
        "mono": False,
    },
    "cinematic": {
        "bg": "a cinematic film-still key visual, semi-realistic and atmospheric with the look of a high-end movie frame, anamorphic depth and moody ambience",
        "illus": "a cinematic film-still scene, semi-realistic and atmospheric with the color grading and mood of a high-end movie frame",
        "palette": "rich cinematic color grading with deep contrast and refined tones",
        "quality": "rich depth of field, fine atmospheric particles, volumetric light, refined filmic color grading, premium polished masterpiece quality",
        "mono": False,
    },
    "illustration": {
        "bg": "a premium hand-crafted editorial illustration, tasteful illustrated artwork with clear elegant shapes and sophisticated stylization",
        "illus": "a premium editorial illustration, tasteful hand-crafted illustrated artwork built around a clear central metaphor, elegant stylization with refined shading",
        "palette": "a harmonious refined illustrated color palette",
        "quality": "clean refined illustration, elegant shading and tasteful detail, cohesive editorial art style, premium polished quality",
        "mono": False,
    },
    "lineart": {
        "bg": "an elegant black-and-white line-art drawing, fine clean monochrome ink linework on a pure white background, minimal continuous-line illustration",
        "illus": "an elegant black-and-white line-art illustration of the concept, fine clean monochrome ink linework with a continuous single-line aesthetic on a pure white background",
        "palette": "strictly black-and-white monochrome — fine black ink lines on clean white, no color fills",
        "quality": "crisp precise even-weight linework, clean uncluttered composition, refined minimal hand-drawn quality",
        "mono": True,
    },
}


def _image_style_key(style_hint: str | None) -> str:
    """把用户的风格说明归到四种视觉风格之一；空＝默认 photo（苹果实拍真人）；写了别的非四类风格＝custom（原样尊重）。
    「极简/简约/留白/性冷淡」等词已剔除（用户明令不存在）：只写了这类词＝当没写、回默认 photo 出丰富背景。"""
    s = (style_hint or "").strip().lower()
    if not s:
        return "photo"  # 用户 2026-06-26：用户没特殊要求，默认苹果手机实拍真人
    for key, kws in _IMG_STYLE_KEYS:
        if any(k in s for k in kws):
            return key
    # 用户 2026-07-02：剔除极简类词后若什么风格词都不剩，说明用户只写了「极简/简约」→ 当没写、回默认 photo（丰富背景，绝不留白）
    if not _strip_minimal(s):
        return "photo"
    return "custom"  # 用户写了自己的风格但不在四类里 → 原样尊重旧逻辑


def _style_light(key: str, strong: bool = True) -> str:
    """各风格打光：实拍＝自然真实光(不上戏剧布光)；电影＝戏剧布光(内容页仍留干净中心)；线稿＝平光白底；
    插画＝柔和体积光。custom 走老的 _cine_light（零回归）。"""
    if key == "custom":
        return _cine_light(strong=strong)
    if key == "photo":
        return ("natural bright daylight and soft realistic lighting, true-to-life exposure" if _LIGHT_THEME
                else "natural realistic lighting with gentle directional sunlight and soft true-to-life shadows")
    if key == "cinematic":
        if not strong:
            return ("gentle cinematic directional light easing in from one edge, the center kept calm and evenly lit "
                    "so overlaid text stays readable")
        return ("dramatic cinematic lighting: a strong directional key light, deep moody chiaroscuro shadows, "
                "volumetric god rays through faint haze, glowing rim light, filmic color grading")
    if key == "lineart":
        return "flat even lighting, no dramatic shadows, pure clean white background"
    # illustration
    return ("soft even illustrative lighting, calm clean center for readability" if not strong
            else "soft volumetric illustrative lighting with gentle depth")


# —— 精细真实场景 + 贴题 + 为排版让位（用户 2026-06-26 明令：背景图**永远删除**"尽量简单/抽象/边角淡纹理/中间大片留空"
#    那套老规矩、绝不再出现；一律换成精细设计的真实场景图，与该页文字内容契合，并与版式像一次成型融合、但文字仍是真文本框）——
_RICH_SCENE = (
    "a richly detailed, finely designed real scene that fills the whole frame edge to edge as one cohesive "
    "composition with genuine depth and dimension"
)
_NO_FLAT = (
    "never a flat color block, never a plain solid fill or simple gradient, never an empty minimalist void, "
    "never sparse abstract shapes floating in emptiness — it is a fully designed, layered, believable scene"
)

# 内容类型 → 具体真实场景主体（与 _illus_kind 的抽象信息图不同，这些能落到真实画面里；照片/电影/插画都适用）。
# 命中按主题哈希稳定取一条；多类型按列表先后；都不命中回 None（调用方回落"通用高级商务场景"）。
_SCENE_KINDS = [
    (("搬车机器人", "停车库", "车位", "泊车", "停车场", "parking garage", "car park"),
     ["modern indoor parking garage, painted parking bays on clean concrete, structural columns, parked sedans, open central lane"]),
    (("仓储", "仓库", "物流中心", "配送中心", "warehouse"),
     ["industrial warehouse interior, pallet racks, material handling equipment, clear aisles"]),
    (("机械臂", "工业机器人", "robotic arm"),
     ["industrial robotic arm on a manufacturing line, precision machinery"]),
    (("生产线", "工厂", "车间", "制造业", "assembly line"),
     ["factory floor, industrial machinery, organized production line"]),
    (("品牌", "视觉", "logo", "标志", "标识", "色彩", "配色", "字体", "字形", "规范", "设计", "图形", "调性", "识别", "手册"),
     ["a real creative design studio scene: an elegant brand-identity craft moment with refined materials, a designer's "
      "workspace and tasteful forms, a sophisticated visual-identity atmosphere",
      "an authentic branding atelier: premium design materials thoughtfully arranged in a refined creative environment, "
      "conveying visual-identity craftsmanship"]),
    (("数据", "指标", "规模", "增长", "占比", "份额", "营收", "业绩", "趋势", "统计", "排名", "倍", "百分", "同比", "环比"),
     ["a real scene conveying growth and measurable results: a confident professional reviewing rising performance on a "
      "large display, dynamic upward momentum",
      "an authentic analytics moment: people engaging with clear rising metrics in a modern workspace, a sense of progress"]),
    (("流程", "步骤", "阶段", "路径", "路线", "步走", "实施", "落地", "推进", "演进", "里程碑", "进度", "环节", "链路", "闭环"),
     ["a real scene conveying a clear step-by-step journey forward: connected stages and a path leading onward, a strong "
      "sense of guided progression",
      "an authentic scene of a process unfolding stage by stage, an orderly forward-moving sequence with momentum"]),
    (("对比", "对照", "优劣", "差异", "两种", "二者", "权衡", "取舍", "博弈"),
     ["a real scene conveying a thoughtful comparison between two paths, balanced and considered"]),
    (("观点", "理念", "愿景", "使命", "主张", "洞察", "本质", "信念", "价值观"),
     ["a contemplative real scene conveying vision and insight, one strong focal subject bathed in light, quietly powerful"]),
    (("风险", "安全", "合规", "风控", "防护", "保障", "稳定", "审计", "可靠", "信任"),
     ["a real scene conveying safety, protection and reliability — solid, reassuring, well-guarded and dependable"]),
    (("架构", "系统", "平台", "体系", "框架", "底座", "技术栈", "引擎", "基础设施", "模板", "模块"),
     ["a real scene conveying a well-built system and solid structure: organized depth, clean modern engineering, the "
      "feel of a dependable platform"]),
    # —— 2026-06-26 扩充（#322 续·用户"继续优化"）：覆盖更多常见页型，让"每页贴该页内容"落到更多具体真实场景，不再轻易掉进通用兜底 ——
    (("产品", "功能", "特性", "卖点", "性能", "型号", "参数", "配置", "套餐", "版本"),
     ["a real scene showcasing a refined premium product thoughtfully presented, tangible craftsmanship and elegant "
      "detail, the product naturally at the heart of a real setting",
      "an authentic product moment: a well-made premium product in real use, a clean modern context highlighting its quality"]),
    (("智能", "ai", "智慧", "数字化", "数智", "自动化", "算法", "智造", "大模型"),
     ["a real scene conveying intelligent technology quietly at work in the real world — sleek modern devices and "
      "interfaces seamlessly assisting people, a sense of effortless smart automation",
      "an authentic scene of digital intelligence in everyday operation: people and smart systems working in graceful concert"]),
    (("痛点", "问题", "挑战", "难题", "困境", "瓶颈", "短板", "堵点"),
     ["a real scene conveying a genuine challenge being confronted with focus and resolve — real difficulty met head-on, "
      "a quiet tension that invites a solution"]),
    (("方案", "解决", "对策", "举措", "办法", "破解", "打法", "策略"),
     ["a real scene conveying a problem being solved — people collaborating purposefully toward a clear resolution, a "
      "satisfying sense of things coming together and working well"]),
    (("能力", "优势", "特色", "亮点", "长板", "实力", "优点", "强项", "核心竞争"),
     ["a real scene conveying evident strength and capability — skilled, confident people performing with mastery in a "
      "real professional setting, a sense of being genuinely excellent at this"]),
    (("战略", "规划", "布局", "蓝图", "顶层", "谋划", "格局", "全局"),
     ["a real scene conveying strategic vision and forward planning — a considered overview and a deliberate course "
      "being charted, a sense of the bigger picture and long-range intent"]),
    (("生态", "共赢", "伙伴", "联盟", "协同", "共建", "开放", "赋能", "连接", "整合"),
     ["a real scene conveying partnership and a thriving ecosystem — diverse people and elements connecting and working "
      "together toward shared, mutual success"]),
    (("人才", "培训", "教育", "学习", "课程", "成长", "招聘", "培养", "团队建设"),
     ["a real scene conveying learning, growth and people development — focused mentoring and study in a warm, real "
      "environment, a sense of capability being built"]),
    (("营销", "推广", "传播", "获客", "曝光", "拓客", "引流", "会销", "活动"),
     ["a real scene conveying outreach and engagement — a vibrant moment of connecting with an audience or market, a "
      "sense of energy, reach and momentum"]),
    (("荣誉", "资质", "认证", "获奖", "奖项", "成就", "权威", "认可", "口碑"),
     ["a real scene conveying recognition and well-earned achievement — a dignified moment of accolade, awards and "
      "credentials presented with quiet pride"]),
    (("质量", "品质", "工艺", "精工", "匠心", "严选", "耐用", "精密"),
     ["a real scene conveying meticulous quality and craftsmanship — careful hands and exacting attention to fine "
      "detail, premium materials and superb workmanship"]),
    (("绿色", "环保", "可持续", "低碳", "碳中和", "新能源", "节能", "生态环境", "减排"),
     ["a real scene conveying sustainability and a green future — clean natural light and living greenery woven into "
      "modern, responsible operations"]),
    (("全球", "国际", "出海", "海外", "全球化", "跨境", "全国布局"),
     ["a real scene conveying broad reach and scale — an international, wide-spanning sense of connection across "
      "regions and markets"]),
    (("金融", "投资", "融资", "资本", "财务", "成本", "预算", "资金", "估值"),
     ["a real scene conveying financial substance and considered capital — a composed, trustworthy financial "
      "environment with a sense of value and stability"]),
    (("场景", "应用", "案例", "实践", "行业", "领域", "客户", "市场", "服务", "团队", "合作"),
     ["an authentic real-world scene where this subject naturally comes to life, people and environment telling the story",
      "a genuine, candid real-world moment that embodies this subject, rich with authentic context and lived-in detail",
      "an evocative true-to-life scene built around this subject, the real setting and natural atmosphere carrying the meaning",
      "a vivid real-world situation that brings this subject to life, grounded, specific and believable in every detail",
      "an authentic professional scene centered on this subject, a real environment with depth, texture and quiet narrative"]),
]


def _scene_kind(topic: str):
    """按页主题的内容类型挑一个**具体真实场景主体**；命中按主题哈希稳定取一条，未命中回 None。"""
    t = (topic or "").lower()
    for keys, scenes in _SCENE_KINDS:
        if any(k in t for k in keys):
            i = int(hashlib.md5((topic or "").encode("utf-8")).hexdigest(), 16) % len(scenes)
            return scenes[i]
    return None


def _scene_motif(topic: str) -> str:
    return _scene_kind(topic) or "a premium, authentic, finely-detailed professional business scene"


def _calm_clause(zone: str | None) -> str:
    """让画面"为排版让位"、与版式一次成型融合：指定那一侧/区域做成画面里更安静、对比更低、景深更柔的**真实**区域
    （仍是场景的一部分、绝不空、绝不平涂），叠加的标题/正文/卡片落在那里依然清晰可读；画面另一侧承载视觉重点。"""
    side = {
        "left": "the LEFT side", "right": "the RIGHT side",
        "bottom": "the LOWER area", "center": "a calm band through the middle",
    }.get(zone or "", "one side")
    return (
        f"compose it for slide text overlay: keep {side} visually calmer and lower-contrast — soft focus, gentle depth, "
        f"a quietly designed real part of the scene (never an empty flat panel) — so overlaid title and body text stay "
        f"perfectly readable there, while the opposite area carries the richer focal detail; an intentional elegant "
        f"asymmetry purpose-built to fuse with the slide layout"
    )


def _scene_clauses(topic: str | None, zone: str | None, full_rich: bool, basis: str, palette: str, *, custom: bool = False) -> str:
    """贴题 + 版面留位 公共子句。full_rich（照片/电影/插画/custom）：精细全幅真实场景 + 贴题具体主体 + 安静区 + 禁平涂；
    非 full_rich（仅线稿，用户主动点名的媒介）：尊重其白底线描美学，只做"贴题 + 给文字留一侧干净"。"""
    # 短文本编码器只读取开头，先交代每页主题，避免所有页面只读到同一段风格说明。
    subject = (topic or "").strip()
    motif = _scene_motif(subject) if full_rich else None
    theme = f"Scene about {subject}" if subject else ""
    # 自定义风格始终排第一。默认风格先给场景和本页主题，再补充通用要求。
    parts = (basis, theme, motif) if custom else (motif, theme, basis)
    lead = ", ".join(part for part in (*parts, palette) if part)
    if full_rich:
        return f"{lead}, {_RICH_SCENE}, {_calm_clause(zone)}, {_NO_FLAT}"
    side = {"left": "the LEFT side", "right": "the RIGHT side", "bottom": "the LOWER area",
            "center": "the middle"}.get(zone or "", "one side")
    keep = f"leave {side} clean and uncluttered for overlaid text"
    return f"{lead}, {keep}"


def _bg_prompt(kind: str, style_hint: str | None, theme: str | None = None, zone: str | None = None) -> str:
    """整页背景图提示词。theme: 这一页/这份 PPT 的主题，背景据此**贴题**；zone: 文字将落在哪侧(left/right/bottom/center)，
    画面据此在那侧留"安静但仍精细"的真实区域、与版式一次成型融合（用户 2026-06-26）。
    视觉风格四选一：空＝苹果实拍真人(默认)、电影/插画/线稿按关键词、其余自定义风格(custom)。
    **永不再出现"简单/抽象/边角纹理/中间留空"那套老规矩**——一律精细真实场景（线稿是用户主动点名的媒介，尊重其本身美学）。"""
    key = _image_style_key(style_hint)
    full_rich = key != "lineart"
    if key == "custom":  # 用户写了自己的风格（非四类）：以其风格词为基底（已剔除极简类词），同样走精细真实场景（不再有抽象/留空老规矩）
        sh = _strip_minimal(style_hint)
        if _BRAND_ACTIVE and _BRAND:
            basis = (sh + ", " if sh else "") + "modern premium corporate real scene, cinematic, sophisticated art direction"
            palette = f"brand color #{_brand_hex()} as the main palette with tasteful neutral accents"
        else:
            basis = (sh + ", " if sh else "") + "premium, sophisticated, cinematic, finely detailed real scene"
            palette = "harmonious refined colors that match this style"
        quality = _CINE_QUALITY
    else:  # 五种视觉风格之一
        st = _IMG_STYLES[key]
        basis = st["bg"]
        if _BRAND_ACTIVE and _BRAND and not st["mono"]:  # 品牌色：换配色不换媒介（线稿恒黑白除外）
            palette = f"brand color #{_brand_hex()} as the dominant color theme with tasteful neutral accents"
        else:
            palette = st["palette"]
        quality = st["quality"]
    return (
        f"{_scene_clauses(theme, zone, full_rich, basis, palette, custom=key == 'custom')}, {_style_light(key, strong=True)}, {quality}, "
        f"{_people_clause(style_hint)}professional presentation background, 16:9 widescreen, {_NO_TEXT}"
    )


def background(kind: str, style_hint: str | None = None, tries: int = 2, theme: str | None = None,
               zone: str | None = None) -> bytes | None:
    """生成某一"档"背景图（cover/content），整档重试 tries 次；成功返回 bytes，失败返回 None（降级）。
    theme：封面用——这份 PPT 的主题（取各节标题），让封面背景按主题打磨、体现"讲什么"。
    zone：文字将落在哪侧(left/right/bottom/center)，画面据此留"安静但仍精细"的真实区域、与版式一次成型融合。
    调用方应对每"档"只调一次并复用，保证同类页背景一致（§2.4 一致性）+ 控制生图张数。"""
    if not _CTX:
        return None
    _STATS["requested"] += 1
    prompt = _bg_prompt(kind, style_hint, theme, zone)
    for _ in range(max(1, tries)):
        data = _generate(prompt)
        if data:
            _STATS["ok"] += 1
            return data
    return None


def _illus_prompt(topic: str, style_hint: str | None, zone: str | None = None) -> str:
    """按页主题生成整页"配图/背景图"提示词。视觉风格四选一（用户 2026-06-26）：空＝苹果实拍真人(默认)、电影/插画/线稿按关键词、
    其余自定义风格走老逻辑(_illus_prompt_custom，零回归)。强制无文字（§2.4 插图类）。
    用户 2026-06-26 明令：**永不再出现"简单/抽象/边角纹理/中间大片留空"那套老规矩**——一律精细真实场景、与该页内容契合，
    并按 zone 在那一侧留"安静但仍精细"的真实区域，与版式像一次成型融合（线稿是用户主动点名的媒介，尊重其本身留白美学）。"""
    key = _image_style_key(style_hint)
    if key == "custom":  # 用户写了自己的风格（非四类）：原样走旧逻辑（含品牌/浅色/自定义分支 + 贴题构图），零回归
        return _illus_prompt_custom(topic, style_hint, zone)
    full_rich = key != "lineart"  # 线稿保其留白美学；其余走精细全幅真实场景
    st = _IMG_STYLES[key]
    basis = st["illus"]
    if _BRAND_ACTIVE and _BRAND and not st["mono"]:  # 品牌色：换配色不换媒介
        palette = f"brand color #{_brand_hex()} as the main palette, tasteful and consistent"
    elif _LIGHT_THEME and not st["mono"]:  # 浅色主题：配图走通透明亮（配图是前景图、无遮罩，须直接贴浅底 UI 同色系）
        palette = "bright, airy, light and clean tones (never washed out, never dark), " + st["palette"]
    else:
        palette = st["palette"]
    return (
        f"{_scene_clauses(topic, zone, full_rich, basis, palette)}, "
        f"cohesive premium visual style, {_style_light(key, strong=True)}, {st['quality']}, "
        f"{_people_clause(style_hint)}{_NO_TEXT}"
    )


def _illus_prompt_custom(topic: str, style_hint: str | None, zone: str | None = None) -> str:
    """用户写了自己的非五类风格时走这里：以其风格词为基底，同样走**精细真实场景** + 贴该页内容 + 按 zone 与版式让位融合 + 强制无文字
    （用户 2026-06-26 明令：不再有"抽象/概念隐喻/大片留空"那套老规矩，custom 也一律精细真实场景）。"""
    if _BRAND_ACTIVE and _BRAND:  # 有品牌色：以品牌色为主调
        basis = "a modern premium corporate real scene, cinematic, sophisticated art direction"
        palette = f"brand color #{_brand_hex()} as the main palette, tasteful and consistent"
    elif _LIGHT_THEME:  # 浅色专业主题：通透明亮蓝调，与浅底蓝调 UI 同色系（不再金蓝打架），清爽不 washed-out
        basis = "a clean modern premium real scene, light, airy, professional corporate"
        palette = ("professional blue (#2E6FB7) and deep blue (#1F4E79) with cool light-grey neutrals, bright and clean, "
                   "light-to-medium tones with clear form and gentle depth (NOT washed out, NOT dark)")
    elif _strip_minimal(style_hint):  # 剔除极简类词后仍有风格词：以其为基底（用户明令极简类词不入画）
        basis = _strip_minimal(style_hint) + ", a premium cinematic, sophisticated, finely detailed real scene"
        palette = "harmonious colors matching this style"
    else:
        basis = "a premium cinematic real scene, tech business, dramatic and sophisticated"
        palette = "deep navy blue (#0F2B46) and refined gold (#B89A5E) palette, rich and controlled"
    return (
        f"{_scene_clauses(topic, zone, True, basis, palette, custom=True)}, "
        f"consistent premium art style, {_cine_light(strong=True)}, {_CINE_QUALITY}, "
        f"{_people_clause(style_hint)}{_NO_TEXT}"
    )


def illustration(topic: str, style_hint: str | None = None, tries: int = 2, zone: str | None = None) -> bytes | None:
    """生成贴合某页主题的整页配图/背景图；失败回 None，由排版层退化为"满幅卡片无配图"。
    zone：这一页文字将落在哪侧(left/right/bottom/center)，画面据此在那侧留"安静但仍精细"的真实区域、与版式一次成型融合。"""
    if not _CTX or not (topic or "").strip():
        return None
    _STATS["requested"] += 1
    prompt = _illus_prompt(topic.strip(), style_hint, zone)
    for _ in range(max(1, tries)):
        data = _generate(prompt)
        if data:
            _STATS["ok"] += 1
            return data
    return None


def dominant_color(data: bytes):
    """取一张图的"主色调"(r,g,b)：缩图 + 中切量化，挑**彩度够高**、不过暗过亮、占比高的代表色——
    强烈偏好有彩色（跳过近灰/天空灰），避免从雾蒙图里挑出灰色当主色。用于各图层与背景同色系。取不到回 None。"""
    try:
        import io as _io
        import colorsys
        from PIL import Image

        im = Image.open(_io.BytesIO(data)).convert("RGB").resize((96, 96))
        q = im.quantize(colors=10).convert("RGB")
        best, best_score = None, -1.0
        # getcolors() 专为"按颜色计频"而生、稳定面向未来（getdata() 在 Pillow 14 会移除）；
        # q 已量化到 ≤10 色，maxcolors 给足必返完整列表。返回 (频次, (r,g,b))，与原 Counter 顺序相反。
        for freq, (r, g, b) in (q.getcolors(maxcolors=65536) or []):
            _, s, v = colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)
            if v < 0.12 or v > 0.96 or s < 0.14:  # 跳过近黑/近白/近灰
                continue
            score = freq * (s ** 1.6)  # 彩度强加权：宁取占比小但有彩的，不取占比大的灰
            if score > best_score:
                best, best_score = (r, g, b), score
        return best  # 全是灰则回 None（让上层用默认深蓝）
    except Exception:  # noqa: BLE001
        return None


def aggregate_color(images):
    """整套图取一个"代表色"：各图主色的彩度加权平均（在 HSV 上算，避免 RGB 平均发灰）。
    用于**全套统一**派生底色/面板色（一套一个色系，不再每页一个色、也不再绿底蓝卡）。取不到回 None。"""
    try:
        import colorsys

        cols = [c for c in (dominant_color(im) for im in images if im) if c]
        if not cols:
            return None
        sx = sy = wsum = 0.0
        vlist = []
        for r, g, b in cols:
            h, s, v = colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)
            w = max(0.05, s)  # 越鲜明权重越大
            ang = h * 2 * 3.141592653589793
            import math

            sx += math.cos(ang) * w
            sy += math.sin(ang) * w
            wsum += w
            vlist.append(v)
        import math

        h = (math.atan2(sy, sx) / (2 * math.pi)) % 1.0  # 色相圆均值
        s = min(0.7, max(0.3, wsum / max(1, len(cols))))
        v = sum(vlist) / len(vlist)
        rr, gg, bb = colorsys.hsv_to_rgb(h, s, v)
        return (int(rr * 255), int(gg * 255), int(bb * 255))
    except Exception:  # noqa: BLE001
        return None


def _is_local() -> bool:
    b = ((_CTX or {}).get("baseURL") or "").lower()
    return any(h in b for h in ("localhost", "127.0.0.1", "0.0.0.0", "[::1]"))


MAX_ILLUS = 60  # 单套 PPT 配图张数上限（一节一图、要多图就给多图）——只是个防失控的高位兜底，正常用根本到不了


def cover_theme(deck_title, titles):
    """封面以文稿主标题为主，章节名只作补充，避免目录里的通用标题盖过整份内容。"""
    parts = dict.fromkeys(t.strip() for t in [deck_title, *titles] if t and t.strip())
    return "、".join(list(parts)[:5])[:80]


def slide_theme(deck_title, topic):
    title = (deck_title or "").strip()
    if not topic:
        return title
    return f"{topic}（{title}）" if title and title not in topic else topic


def generate_all(style_hint, page_topics, zones=None, page_themes=None, *, deck_title=""):
    """一次把整套素材（封面背景 + **逐页**背景图/配图）生出来：远程模型**并发**(默认 2 路)大幅缩短等待，
    本地模型按 08#42 **串行**避免爆显存。**配图张数封顶 MAX_ILLUS**（页太多则复用，控时长不卡死）。
    page_topics：逐页主题（用每页标题，作 illus_map 的**键**·与排版层 illus_for 对齐·用户 2026-06-26）；
    page_themes：与 page_topics 等长、每页**更完整的画面主题文本**（标题＋该页要点关键词）——真正喂进生图提示词，
      让背景图按该页真实文字/排版内容**逐页定制**、绝不千篇一律（用户 2026-07-02）；缺省则回退用标题本身。
    zones：与 page_topics 等长、每页文字将落在哪侧(left/right/bottom/center)，让画面在那侧留"安静但仍精细"的真实区域、与版式融合。
    返回 (cover_bg_bytes|None, {page_topic: illus_bytes|None})。"""
    if not _CTX:
        return None, {}
    _cache_sweep()  # 逐张缓存清理（TTL+上限·每次引擎进程只跑一次·主线程·异常全吞）
    import concurrent.futures as _cf

    zones = list(zones or [])
    themes = list(page_themes or [])
    # 逐页去重（同名页只生一张复用）：保留**首次出现**那页的 zone 提示 + 画面主题文本
    topic_zone = {}
    topic_theme = {}
    for i, t in enumerate(page_topics):
        if (t or "").strip() and t not in topic_zone:
            topic_zone[t] = zones[i] if i < len(zones) else None
            topic_theme[t] = themes[i] if (i < len(themes) and (themes[i] or "").strip()) else t
    titles = list(topic_zone.keys())
    gen_titles = titles[:MAX_ILLUS]  # 实际生图的页（封顶）
    _theme = cover_theme(deck_title, titles)
    result = {"cover": None, "illus": {}}

    def _do_cover():
        result["cover"] = background("cover", style_hint, theme=_theme)

    def _do_illus(t):
        # 键仍是标题 t（与 illus_for 对齐）；喂给生图的是**更完整的该页主题文本**（标题＋要点关键词）→ 逐页定制背景
        result["illus"][t] = illustration(slide_theme(deck_title, topic_theme.get(t, t)), style_hint, zone=topic_zone.get(t))

    jobs = [_do_cover] + [(lambda t=t: _do_illus(t)) for t in gen_titles]
    total = len(jobs)
    _report(0, total)  # 起步：告知"开始配图，共 N 张"
    # 远程模型并发数：本地串行(防爆显存)；远程并发但**别太猛**——火山方舟 agent plan 等有短时限流，
    #  4 路齐发易触发 429(用户实测"单张能画、做PPT就限流")。降到 2 路 + image.py 的 429 退避重试，既快又稳。
    workers = 1 if _is_local() else 2
    if workers <= 1:
        for k, j in enumerate(jobs, 1):
            j()
            _report(k, total)
    else:
        # 用 submit + as_completed：每张完成就在**主线程**报一次进度（stdout 写入单线程、不串行打架）。
        # **等全部图生成完，不设总量上限、不丢图**（用户 2026-06-11：一张图慢点没事、只要别卡死，
        #  绝不靠砍量/丢图来"确保跑通"）。底气来自每张图都有"墙钟兜底+读超时+重试"(见 image.generate_image)：
        #  慢图照等到出、真·无限挂起才会在很宽的阈值后失败转重试——所以这里安心等到全套出齐，绝不无限卡死。
        with _cf.ThreadPoolExecutor(max_workers=workers) as ex:
            futs = [ex.submit(j) for j in jobs]
            done = 0
            for _f in _cf.as_completed(futs):
                done += 1
                _report(done, total)
    # 超出封顶的章节：循环复用已生成的配图（同色系一致、不再多花时间生图）
    pool = [t for t in gen_titles if result["illus"].get(t)]
    if pool:
        for j, t in enumerate(titles):
            if not result["illus"].get(t):
                result["illus"][t] = result["illus"][pool[j % len(pool)]]
    return result["cover"], result["illus"]
