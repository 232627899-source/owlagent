# -*- coding: utf-8 -*-
"""品牌风格（模块 E·开发文档第七章）：把后端下发的 brandStyle 配置（payload.brandStyle）在
「出图/出稿入口」一处装配成设计令牌，供 make_document（Word/Excel/PPT/PDF）与 make_image/改图取用。

落点单一（§7.3）：品牌风格的“取 brandStyle 并装配”只在本模块发生，各生成器只**消费**装配好的令牌，
不各自重新解析配置——与 ppt_assets 由 cli 注入、被 pptxgen 消费的惯例一致。

任务判定（§7.4）：
  · 出稿（make_document）：文档天然是“出稿”任务，enabled 即套品牌色/字体/页眉 LOGO/页脚品牌线；
    由 make_document 在内部 `with doc_output():` 期间置位 _DOC_ACTIVE，故聊天存档等**其它**调用 markdown_to_docx
    的路径拿不到品牌令牌（doc_tokens() 返回 None），绝不误染——这正是“收口在出稿入口一处”。
  · 出图（make_image/改图）：只有“海报/主视觉/封面/宣传”等**设计类**提示词才套品牌（is_design_image），
    画一只猫之类普通出图绝不染品牌色——这正是 §7.4“判不准宁可不套、不破坏非设计任务”。

来源水印（§7.5）：作为品牌风格下的子结构 sourceWatermark，**独立开关、默认关闭**；与品牌主题相互独立，
注入点同一处（出图/出稿入口）。关闭时所有取值返回空/None，各生成器行为与现状逐字节一致（零回归）。

引擎是“每条消息一个进程”，模块级上下文安全（无并发）。
"""
from __future__ import annotations

import base64
import contextlib
import json
import re

# 后端下发并规范化过的品牌风格配置（memory.getBrandStyle）；None＝未注入。
# 注意：即便品牌主题开关关闭也会存下来——因为来源水印是独立子开关，需要能单独读到。
_CFG: dict | None = None
# 出稿入口标记：仅 make_document 在 `with doc_output():` 期间置 True，
# 让品牌令牌只在“出稿”那一处生效、不漏到其它调用文档生成器的地方（落点单一）。
_DOC_ACTIVE = False
# 品牌“标准 LOGO”原始字节（后端把 logos[0] 解析成 logoB64 下发，这里解码）；None＝没有标准 LOGO。
_LOGO_BYTES: bytes | None = None
# 本条消息里，既有 LOGO 通道(ppt_assets)的 LOGO 是否来自品牌标准 LOGO（cli 接线时置位）。
# 用于区分“用户本条消息上传的 LOGO（模型 logo=true 才用）”与“品牌标准 LOGO（设计类出稿/出图自动用）”。
_LOGO_IS_BRAND = False
# 本轮对话是不是一场“设计/海报会话”——由 cli 据**用户本轮的实质请求**（如「设计100张海报」）判定并置位（见 session_design_from_texts）。
# 为什么需要它（用户 2026-07-05 真机）：批量出图「设计100张…完全不同风格的海报」时，是对话模型给**每一张**各写一段 prompt，
#   其中偶尔有几张只描述画面（如「国潮插画，红金配色…」）而没带「海报/宣传/品牌」等设计词 → 单看那张 prompt 的 is_design_image=False →
#   那几张就漏套品牌、LOGO 中途没放上。病根＝“是不是设计任务”本是**整轮请求**的属性（用户明说了要设计海报），却被拿**模型给单张的转述**去判。
#   于是把设计意图从“单张转述”上抬到“本轮用户请求”这一层：整轮是海报会话，则每张出图都按设计类套品牌、稳定放 LOGO。
_SESSION_DESIGN = False
# 本轮「批量出图目标张数」——供 agent 在模型做几张就停时**自动接着做完**、不必用户反复催。
# 用户 2026-07-05 真机：让 AI 连续设计 95 张海报，做一两张或几张就自己停下、要不断提醒才继续。
# 取值：N(>=2)＝本轮要批量 N 张；-1＝要「一整批全做完」但没给准数（如「全部/一张一张/每一张」）；0＝不是批量出图（绝不自动接续＝零回归关键）。
# 只在设计/海报会话语境里认（is_design_image 命中）；非设计会话恒 0，行为与旧版逐字节一致。
_BATCH_TARGET = 0
_BATCH_TARGET_SRC = ""   # 目标「认自哪一句」（2026-09-30 F-10：催办附出处，模型可核对）


def _norm_hex(v) -> str | None:
    """把颜色值规范成 '#RRGGBB'（大写、带 #）；认不出回 None。接受 '#1E4A92' / '1e4a92'。"""
    if not isinstance(v, str):
        return None
    m = re.search(r"#?([0-9A-Fa-f]{6})\b", v.strip())
    if not m:
        return None
    return "#" + m.group(1).upper()


def set_brand_style(cfg) -> None:
    """注入品牌风格配置（后端按当前工作区键解析出的 brandStyle）。每条消息 cli 调一次。

    会解码品牌标准 LOGO（payload.brandStyle.logoB64，后端从 logos[0] 媒体引用读出字节后下发）。
    """
    global _CFG, _DOC_ACTIVE, _LOGO_BYTES, _LOGO_IS_BRAND, _SESSION_DESIGN, _BATCH_MADE, _LAST_IMG_ERR
    _DOC_ACTIVE = False
    _LOGO_IS_BRAND = False
    _SESSION_DESIGN = False  # 每条消息重置；由 cli 在 set_brand_style 之后据本轮用户请求显式置位（见 set_session_design）
    # T122：本批已出张数/上次出图失败原因同样每条消息重置——常驻工作进程里对话轮与 RPA 回放/创作台等命令
    #   共用一个进程，上一轮的「已出 10 张」若留着，会让下一条命令的画图被达标闸误拦（能力凭空少一块）。
    _BATCH_MADE = 0
    _LAST_IMG_ERR = ""
    if isinstance(cfg, dict):
        _CFG = cfg
        b64 = cfg.get("logoB64")
        _LOGO_BYTES = None
        if isinstance(b64, str) and b64.strip():
            try:
                data = base64.b64decode(b64)
                _LOGO_BYTES = data if (data and len(data) >= 64) else None
            except Exception:  # noqa: BLE001 LOGO 解码失败不影响其它品牌能力
                _LOGO_BYTES = None
    else:
        _CFG = None
        _LOGO_BYTES = None


# —— 主开关 ——

def enabled() -> bool:
    """品牌主题总开关（§7.2）：是否自动套用品牌色/字体/LOGO/调性。"""
    return bool(_CFG and _CFG.get("enabled"))


def watermark() -> dict | None:
    """来源水印（§7.5）：独立子开关、默认关闭。返回 {text, position, opacity} 或 None（关闭/无文字）。
    与品牌主题相互独立——主题关着也能单独开水印；主题开着也能不开水印。"""
    sw = (_CFG or {}).get("sourceWatermark") or {}
    if not sw.get("enabled"):
        return None
    text = (sw.get("text") or "").strip()
    if not text:
        return None
    pos = sw.get("position") or "br"
    if pos not in ("tl", "tr", "bl", "br", "center"):
        pos = "br"
    try:
        op = float(sw.get("opacity", 0.12))
    except (TypeError, ValueError):
        op = 0.12
    op = min(0.6, max(0.04, op))  # 浅色水印：太淡看不见、太浓喧宾夺主，收进合理区间
    return {"text": text[:60], "position": pos, "opacity": op}


# —— 设计令牌取值（安全访问，缺则回 None/空） ——

def _colors() -> dict:
    return (_CFG or {}).get("colors") or {}


def brand_hex() -> str | None:
    """品牌主色 '#RRGGBB'（主色优先，缺则取深色）。供 PPT 调色板种子 / 图片提示词 / 文档强调色。"""
    c = _colors()
    return _norm_hex(c.get("brand")) or _norm_hex(c.get("deep"))


def deep_hex() -> str | None:
    c = _colors()
    return _norm_hex(c.get("deep")) or _norm_hex(c.get("brand"))


def gold_hex() -> str | None:
    return _norm_hex(_colors().get("gold"))


def fonts() -> dict:
    """品牌中英文字体 {'zh':..,'en':..}；缺字段不返回该键。"""
    f = (_CFG or {}).get("fonts") or {}
    out = {}
    zh = (f.get("zh") or "").strip()
    en = (f.get("en") or "").strip()
    if zh:
        out["zh"] = zh
    if en:
        out["en"] = en
    return out


def tone() -> str:
    return ((_CFG or {}).get("tone") or "").strip()


def voice() -> str:
    return ((_CFG or {}).get("voice") or "").strip()


def shape() -> str:
    return ((_CFG or {}).get("shape") or "").strip()


def forbidden() -> list[str]:
    fb = (_CFG or {}).get("forbidden") or []
    return [str(x).strip() for x in fb if str(x).strip()]


def logo_bytes() -> bytes | None:
    """品牌标准 LOGO 原始字节（供 cli 接进既有 LOGO 通道、或文档页眉直接放置）。"""
    return _LOGO_BYTES


def has_logo() -> bool:
    return _LOGO_BYTES is not None


def mark_logo_pushed(on: bool) -> None:
    """cli 接线：把品牌标准 LOGO 接进 ppt_assets 既有 LOGO 通道后置位，
    使设计类出稿/出图能识别“当前 LOGO 是品牌标准 LOGO、可自动使用”。"""
    global _LOGO_IS_BRAND
    _LOGO_IS_BRAND = bool(on)


def logo_is_brand() -> bool:
    return _LOGO_IS_BRAND


# —— 出稿入口标记（落点单一：仅 make_document 内部置位） ——

@contextlib.contextmanager
def doc_output():
    """make_document 用：进入出稿装配区间，期间 doc_tokens() 才返回品牌令牌；退出即复位。"""
    global _DOC_ACTIVE
    prev = _DOC_ACTIVE
    _DOC_ACTIVE = True
    try:
        yield
    finally:
        _DOC_ACTIVE = prev


def doc_active() -> bool:
    return _DOC_ACTIVE


def doc_tokens() -> dict | None:
    """出稿令牌（仅 make_document 入口内、且品牌启用或水印开启时返回）：

    返回 {title_hex, accent_hex, font_zh, font_en, logo(bytes|None), footer_line(str|None), watermark(dict|None)}；
    其中颜色为不带 # 的 6 位大写（OOXML/Excel/PDF 直接用）。其它调用方（聊天存档等）拿不到（_DOC_ACTIVE=False）。
    品牌关 + 水印关 → None（生成器走原逻辑，逐字节零回归）。
    """
    if not _DOC_ACTIVE:
        return None
    on = enabled()
    wm = watermark()
    if not on and not wm:
        return None
    tok: dict = {"watermark": wm}
    if on:
        bh = brand_hex()
        dh = deep_hex()
        gh = gold_hex()
        tok["title_hex"] = (dh or bh or "").lstrip("#") or None
        tok["accent_hex"] = (bh or dh or "").lstrip("#") or None
        tok["gold_hex"] = (gh or "").lstrip("#") or None
        f = fonts()
        tok["font_zh"] = f.get("zh")
        tok["font_en"] = f.get("en")
        tok["logo"] = _LOGO_BYTES
        # 页脚品牌线：调性/口吻里挑一句短的当品牌署名行（没有就不放）。
        line = voice() or tone()
        tok["footer_line"] = line[:80] if line else None
    else:
        # 仅水印：不动颜色/字体/LOGO，只带水印（其余键为 None，生成器据 None 跳过）。
        tok.update({"title_hex": None, "accent_hex": None, "gold_hex": None,
                    "font_zh": None, "font_en": None, "logo": None, "footer_line": None})
    return tok


# —— 出图（make_image / 改图）：任务判定 + 提示词品牌子句 ——

# §7.4 轻量判定：海报/主视觉/封面/宣传/banner/VI 等设计类出图才套品牌（判不准宁可不套）。
_DESIGN_IMG_KWS = (
    "海报", "poster", "主视觉", "kv", "key visual", "keyvisual", "封面", "cover",
    "宣传", "banner", "横幅", "展架", "易拉宝", "x展架", "vi", "品牌", "logo",
    "名片", "传单", "折页", "首图", "朋友圈", "推广图", "活动图", "开屏", "详情页",
    "宣传册", "宣传单", "广告", "kv图", "视觉图", "门头", "招贴", "宣传图",
)


# 2026-09-27 自检深挖（会话日志：随手画只猫被套上品牌 LOGO）：说明书要求模型在用户没给 LOGO 时写「画面中不要出现任何文字、LOGO、二维码」，
#   原先按字面一扫，「不要…LOGO」也算设计词——几乎每张图都被当成设计图。「logo / 品牌 / vi / kv」前面同一句里有「不要 / 别 / 无 / 避免…」
#   就不算；英文词按整词认（service、visible、review 里的 vi 不算）。海报、封面这些照旧按字面（没人会说「不要海报」却要画海报）。
_NEG_SENSITIVE = ("logo", "品牌", "vi", "kv")
_NEG_BEFORE = re.compile(r"(?:不要|不用|别|勿|无需|不需要|不得|不能|不许|避免|禁止|去掉|不带|不含|不出现|不放|没有|(?<![a-z])(?:no|without|avoid|don't|do not)(?![a-z]))[^。；;！!？?\n]{0,16}$")


def _kw_hit(s, k):
    """关键词 k 在 s 里算不算命中：英文词按整词；logo / 品牌 / vi / kv 前面同一句里有否定词的那次不算。"""
    pat = re.escape(k)
    if re.fullmatch(r"[a-z][a-z ]*", k):
        pat = r"(?<![a-z])" + pat + r"(?![a-z])"
    for m in re.finditer(pat, s):
        if k in _NEG_SENSITIVE and _NEG_BEFORE.search(s[max(0, m.start() - 24):m.start()]):
            continue
        return True
    return False


def is_design_image(prompt) -> bool:
    """是否“设计/视觉类”出图任务（§7.4）。命中关键词才算；普通出图（画只猫）一律不套品牌。"""
    s = (prompt or "").lower()
    return any(_kw_hit(s, k) for k in _DESIGN_IMG_KWS)


# 批量出图时，用户常以「继续 / 接着画 / 下一批…」这类**承接口令**让模型接着上一条实质请求往下画。
# 这类口令本身不带「海报」等设计词，但设计意图应从上一条实质请求继承——否则续写批次会被判成“非设计”而漏掉 LOGO。
_CONTINUE_CUES = (
    "继续", "接着", "接着画", "接着做", "下一批", "下一组", "再来", "再画", "再出", "往下",
    "go on", "continue", "next", "keep going", "more",
)


def _is_continue_cue(text) -> bool:
    """这条用户消息是不是一句**纯承接口令**（「继续」「接着画」「下一批」…）——太长（含实质内容）就不算。"""
    s = (text or "").strip().lower()
    if not s or len(s) > 12:  # 超过 12 字基本是带实质内容的请求，不当作纯承接
        return False
    return any(c in s for c in _CONTINUE_CUES)


def session_design_from_texts(user_texts) -> bool:
    """据「本轮对话里用户消息文本（旧→新顺序）」判断这是不是一场**设计/海报会话**（§7.4 意图上抬到整轮请求）：
    从最新往旧找**第一条实质请求**（跳过「继续/接着…」这类纯承接口令），拿它判 is_design_image。
      · 「设计100张海报」→ 命中 → 设计会话（其后每张出图都稳定套品牌 / 放 LOGO）。
      · 「设计100张海报」→「继续」→「继续」→ 最新实质请求仍是「设计100张海报」→ 设计会话（续写批次不掉 LOGO）。
      · 「设计100张海报」→「继续」→「画只猫」→ 最新实质请求是「画只猫」→ 非设计会话（那只猫绝不硬套品牌，零回归）。
    纯函数、便于门禁单测；判不出（全是承接口令 / 无文本）→ False（保守，不误套）。"""
    for t in reversed(list(user_texts or [])):
        s = (t or "").strip() if isinstance(t, str) else ""
        if not s:
            continue
        if _is_continue_cue(s):
            continue  # 纯承接口令：跳过，继续往前找那条实质请求
        return is_design_image(s)
    return False


def set_session_design(on: bool) -> None:
    """cli 接线：据本轮用户实质请求置位“本轮是设计/海报会话”。须在 set_brand_style 之后调（后者会先重置为 False）。"""
    global _SESSION_DESIGN
    _SESSION_DESIGN = bool(on)


def session_design() -> bool:
    return _SESSION_DESIGN


# ── 本会话设计约定（2026-08-30 真机痛点：同一对话里「标题居中，别被LOGO盖住」连说 5 遍）──
# 用户在设计/海报会话里给过的**纠偏指令**（LOGO 避让/字色/底纹/位置…）应约束本会话**后续每一张**出图，
# 而不是只影响眼前那张。靠对话模型自己记住不可靠（上下文一长/一压缩就丢、弱模型 prompt 还有字数截断）——
# 引擎侧把纠偏显式攒起来、每张生图 prompt 统一带上，说一遍就管到底。
_DESIGN_NOTE_MAX = 8  # 最多攒几条（防无限增长；超出留最新的）
# 「像一条设计纠偏」＝短句（≤60字）且**同时**命中：设计元素词（在说什么）+ 纠偏动词（要求怎么改）。
# 只挑同时命中的：批量原始请求（「设计100张海报」无纠偏动词）、承接口令（「继续」两样都无）、长指令（>60字多半是
# 新的完整需求而非对某要素的纠偏）一律不进——宁可少攒、绝不把无关话硬塞给生图模型。
# 元素词分两层（2026-08-30 续·改主意治理）：**真元素**（在设计「什么东西」——覆盖判定用它，改主意按元素顶掉）；
# 方位/质量词（在说「摆哪/什么状态」——只参与「像不像设计话」的命中判定，绝不参与覆盖判定，否则
# 「标题居中→标题靠左」会因「居中」被当成要素而判成不同元素、改不了主意）。
_DESIGN_ELEM_CORE = ("logo", "标题", "文字", "底纹", "背景", "颜色", "字", "框", "边", "水印",
                     "图案", "字体", "标语", "口号", "留白")
#   （T122 补「拼/拼贴/多图」：真机里「别把几张拼在一张图上」这类纠偏抓不进约定，说了也白说。
#    只进**非 core** 那半——它们说的是「怎么摆」不是「什么东西」，绝不参与"同要素顶掉"判定。）
_DESIGN_ELEM_KWS = _DESIGN_ELEM_CORE + ("位置", "居中", "重叠", "盖住", "排版", "对齐", "拼", "拼贴", "多图")
_DESIGN_FIX_KWS = ("别", "不要", "去掉", "删掉", "改成", "换成", "居中", "避开", "重叠", "盖住",
                   "调整", "移到", "挪", "放大", "缩小", "加上", "补上",
                   # ★改主意动词（2026-08-30 续·「底纹加回来」曾被漏抓）：这些词出现＝对某要素的新要求，
                   #   必须能进约定、才能顶掉同一要素的旧约定（改主意若抓不进、旧约定就一直生效——那才难用）。
                   "加回", "恢复", "保留", "靠左", "靠右", "调", "换一")

# ★清空口令：用户明确宣布「之前的设计约定不算了」（整句、点名约定/要求 + 作废动词）→ 清空全部约定重新攒。
#   刻意从严（防误清）：必须点名「(之前的)约定/要求/规矩」且带作废词；「继续」「重新设计」这类绝不触发。
_DESIGN_RESET_RE = re.compile(
    r"(之前|刚才|前面)的?(设计)?(约定|要求|规矩|说法)[^。！？]{0,8}(作废|不算|取消|不要了|推翻|全部忘掉)"
    r"|(设计约定|之前的要求)(全部|全都|都|通通)?(作废|不算|取消|不要了|推翻)"
)


def _design_note_aspects(s) -> set:
    """一条约定命中的**真元素**集合（「同要素顶掉」的覆盖判定用它；方位/质量词不算——见上分层说明）。"""
    low = (s or "").lower()
    return {k for k in _DESIGN_ELEM_CORE if k in low}


def design_notes_from_texts(user_texts) -> list:
    """从会话用户消息里挑出「设计纠偏指令」（旧→新、至多 _DESIGN_NOTE_MAX 条）。纯函数、便于门禁单测。
    只挑短句且同时命中元素词与纠偏动词的；非设计会话自然挑不出（无元素词）＝空表＝零回归。

    ★改主意治理（2026-08-30 续·真机体验缺口收口）：约定**同要素只留最新**——用户对同一要素（底纹/标题/LOGO…）
    说了新要求，旧要求被顶掉（「底纹去掉」→「底纹加回来」只留后者，两条矛盾绝不同时带给生图模型）；
    命中清空口令（「之前的设计约定全部作废」）→ 此前全部清掉、只留之后新说的。"""
    out = []
    for t in (user_texts or []):
        s = (t or "").strip() if isinstance(t, str) else ""
        if not s or len(s) > 60:
            continue
        # ① 清空口令：此前的约定全部作废（从零重新攒）
        if _DESIGN_RESET_RE.search(s):
            out = []
            continue
        low = s.lower()
        if not (any(k in low for k in _DESIGN_ELEM_KWS) and any(k in s for k in _DESIGN_FIX_KWS)):
            continue
        # ② 同要素顶掉（**要素集完全相同**才顶）：用户对**同一批元素**说了新要求 → 旧的让位
        #   （「底纹去掉」→「底纹加回来」只留新的；「标题居中」→「标题靠左」只留新的）。
        #   其余一律共存——部分重叠（「标题居中，别被LOGO盖住」vs「LOGO放大」）不能把没改到的顶掉；
        #   更具体的（「底纹去掉」vs「白色底纹框删掉」）也不能把一般性要求顶掉：模型按列表里更新的那条理解重叠部分。
        asp = _design_note_aspects(low)
        if asp:
            out = [o for o in out if _design_note_aspects(o.lower()) != asp]
        out.append(s)
    return out[-_DESIGN_NOTE_MAX:]


_SESSION_DESIGN_NOTES: list = []


def set_design_notes(notes) -> None:
    """cli 接线：每轮据会话用户消息置位「本会话设计约定」（与 set_session_design 同时、显式置位，缺省空表）。"""
    global _SESSION_DESIGN_NOTES
    _SESSION_DESIGN_NOTES = [str(x) for x in (notes or []) if isinstance(x, str) and x.strip()][-_DESIGN_NOTE_MAX:]


def design_notes() -> list:
    return list(_SESSION_DESIGN_NOTES)


def design_notes_clause() -> str:
    """攒到的约定拼成给生图模型的硬性子句（每张都带·说一遍管到底）；空 → 空串（零回归）。"""
    ns = design_notes()
    if not ns:
        return ""
    lines = "\n".join("%d. %s" % (i + 1, n) for i, n in enumerate(ns))
    return ("\n\n【本会话设计约定（用户在本次对话里明确要求过，这一张和之后每一张都必须遵守）】\n" + lines)


# 用户/模型已写明风格或媒介（插画/卡通/3D/绘画系/摄影系/电影感/logo…）→ 尊重、不加实拍默认。
_EXPLICIT_STYLE = re.compile(
    r"插画|卡通|动漫|二次元|漫画|3D|三维|2\.5D|水彩|油画|国画|素描|线稿|版画|剪纸|扁平|等距|像素|"
    r"赛博|国潮|水墨|海报设计风|logo|图标|表情包|头像|徽章|"
    r"电影感|电影风|胶片|摄影风格|摄影风|写实风格|写实风|画意|油画感|"
    r"立绘|原画|游戏素材|角色设定|场景设定|"
    r"illustration|cartoon|anime|manga|3d render|3d model|painting|watercolor|oil painting|sketch|"
    r"line art|lineart|vector|pixel art|isometric|logo design|icon design|"
    r"cinematic|film look|film still|photography style|产品摄影|棚拍|纪实摄影|写实摄影|"
    r"\b(?:studio photo|product photo|photo(?:graph)? of|photorealistic|photorealism)\b|"
    r"sprite|concept art|character sheet|game asset",
    re.IGNORECASE,
)


def explicit_image_style(prompt: str) -> bool:
    return bool(_EXPLICIT_STYLE.search(prompt or ""))


_SHORT_CLIP_ID = re.compile(
    r"^(?:sdxs|sd[-_ ]?xl|(?:sd|stable[-_ ]diffusion)[-_ ](?:v?[12](?:[_.-]\d+)?|xl))(?=$|[-_. :])", re.I,
)


def short_clip_prompt(model) -> bool:
    """仅识别常见短上下文图像模型。只改变系统附加语，不裁剪用户的描述或参考图。"""
    name = str(model or "").strip().rsplit("/", 1)[-1]
    return bool(_SHORT_CLIP_ID.match(name))


def logo_safe_area_clause(prompt, model=None) -> str:
    if not is_design_context(prompt):
        return ""
    if short_clip_prompt(model):
        return ", unobstructed upper left, continuous background"
    return "\n\n左上角只保留与全图连续的背景，标题、文字、图标、装饰和主体都避开；不要画 LOGO 或 LOGO 框，真实 LOGO 由系统处理。"


def logo_style_reference_clause() -> str:
    return "\n\n随附的品牌 LOGO 仅作风格参考：未指定的视觉设计由你参考它自主规划，用户明确指定的风格优先。"


# ── 一图一稿（T122·真机：让模型出 10 张海报，它把 10 张拼成一张九宫格交差，10 张变 1 张）──
# 设计类出图逐张钉死「这一次只出一张完整独立的成品」。**用户自己要拼版就尊重**——九宫格/拼图/对比图/
# 图集/分镜都是正当需求，一刀切禁掉就是弱化能力（铁律 0）。所以命中下面这些词一律返回空串、不加任何约束。
_COLLAGE_WANTED_KWS = ("拼图", "拼版", "拼贴", "九宫格", "四宫格", "多格", "多图", "图集", "合集",
                       "对比图", "组图", "长图", "分镜", "四格", "六格", "contact sheet", "collage",
                       "grid", "moodboard", "情绪板")


def single_canvas_clause(prompt) -> str:
    """给每张设计类出图追加的「一图一稿」硬子句（纯函数）；用户点名要拼版/多格 → 空串（尊重原意、绝不禁掉）。"""
    p = (prompt or "").lower()
    if any(k in p for k in _COLLAGE_WANTED_KWS):
        return ""
    return ("\n\n【一图一稿·硬性】本次只出**一张完整独立**的成品稿：整幅画面就是这一个设计，"
            "**绝不拼贴、绝不多图合一、绝不做成九宫格/分格/对比排版/图集拼版**，"
            "画面里不出现分割线、不把几个方案并排塞进一张图。")


# 「一整批全做完」但没给准数的语言（做完为止、张数未知 → 哨兵 -1）。
_BATCH_ALL_CUES = (
    "全部", "所有", "每一张", "每张", "一张一张", "一张接一张", "逐张", "挨个", "一个一个",
    "都设计", "都做出来", "都画", "统统", "全设计", "全画", "全做",
)


# 并列版式词（T122·复合句求和的唯一开口，口子刻意开得极窄）：只有「N张<版式>N张<版式>」这种**同量词并列**
#   才求和（「100张横版100张竖版」＝200），其余一律照旧取最大（「做10个封面和5张海报」＝10，不是 15）。
_IMG_SPEC_KWS = ("横版", "竖版", "方版", "横图", "竖图", "方图", "竖屏", "横屏", "正方形", "方形", "长图")
_ORDINAL_RE = re.compile(r"第\s*\d{1,4}(?:\.\d+)?\s*[张個个幅款版帧组組套]")  # 「第 3 张」「第 2.5 版」是序号，不是数量（小数版本号 2026-09-30 F-10 曾被认成「要 5 张图」）
# 「个 / 组 / 套」是通用量词：后面紧跟图片类的东西才算张数（2026-09-27 本机自检 F-03：「写一句朋友圈文案，再列前 10 个名字」
#   被当成要出 10 张设计图，子代理没有出图工具还连着续写了 3 段）。张 / 幅 / 款 / 版 / 帧本来就是说图的，照旧。
_GENERIC_MEASURES = "個个组組套"
_IMG_NOUNS = ("图", "海报", "封面", "画", "主视觉", "banner", "头像", "logo", "插画", "配图", "设计", "物料", "素材", "版式", "视觉", "照片", "卡片", "贴纸", "表情")


_LONG_TEXT_FOR_COUNT = 400      # 超过这个长度的按「文档」防误判（2026-09-30 F-10：整份自检提示词 9000 字被误判成批量出图）
_SENT_SPLIT_RE = re.compile(r"[。！？!?；;\n]")


def _count_matches(s2: str):
    """数量短语候选（_parse_img_count 与出处摘句共用一把尺，防两口判断漂移）。
    长文闸：>400 字的文本里，数量短语前后 80 字内得有图片语境（_IMG_NOUNS）——
    说明书、提示词里孤零零的「N 版/N 张」不是批量请求；正常长度的请求逐字节走原判定（零回归）。"""
    ms = [m for m in re.finditer(r"(\d{1,4})\s*([张個个幅款版帧组組套])", s2)
          if m.group(2) not in _GENERIC_MEASURES or any(k in s2[m.end():m.end() + 6].lower() for k in _IMG_NOUNS)]
    if len(s2) > _LONG_TEXT_FOR_COUNT:
        ms = [m for m in ms
              if any(k in s2[max(0, m.start() - 80):m.end() + 80].lower() for k in _IMG_NOUNS)]
    return ms


def _sent_span(s, pos):
    """pos 所在那一句（。！？；；换行分隔）。"""
    prev = 0
    for m in _SENT_SPLIT_RE.finditer(s):
        if m.start() >= pos:
            return s[prev:m.start()]
        prev = m.end()
    return s[prev:]


def _count_src_sentence(s: str) -> str:
    """「目标认自哪一句」：胜出数量短语所在句（≤60 字，去换行）。催办时附给模型核对。"""
    try:
        s2 = _ORDINAL_RE.sub("", s or "")
        ms = _count_matches(s2)
        if not ms:
            return ""
        m = max(ms, key=lambda x: int(x.group(1)))
        return _sent_span(s2, m.start()).strip().replace("\n", " ")[:60]
    except Exception:  # noqa: BLE001 摘句绝不阻断判定
        return ""


def _parse_img_count(s: str) -> int:
    """从一句话里抽「N 张/个/幅/款/版/帧/组」的数量（阿拉伯数字，1~4 位）。抽不到 → 0。
    ① 先剥掉序号（T122：「把第 3 张海报重画」里的「第3张」绝不能被当成"要 3 张"——那会把批量目标
       重置成 3、达标闸反过来把这次重画整个拦死）；
    ② 同量词的**并列版式**（「100张横版100张竖版」）求和 → 200；
    ③ 其余照旧取最大：「把剩下的 95 张全部设计」→ 95；「做10个封面和5张海报」→ 10。
    中文数字不强求（够用即可、抽不到退 0）。"""
    try:
        s2 = _ORDINAL_RE.sub("", s or "")
        ms = _count_matches(s2)
        if not ms:
            return 0
        if len(ms) >= 2 and len({m.group(2) for m in ms}) == 1 \
                and all(any(k in s2[m.end():m.end() + 6] for k in _IMG_SPEC_KWS) for m in ms):
            return sum(int(m.group(1)) for m in ms)
        return max(int(m.group(1)) for m in ms)
    except Exception:  # noqa: BLE001 解析绝不阻断
        return 0


def _batch_design_scan(user_texts):
    """batch_design_target_from_texts 的同一套判定，顺带带回「目标认自哪一句」（F-10：催办附出处）。"""
    for t in reversed(list(user_texts or [])):
        s = (t or "").strip() if isinstance(t, str) else ""
        if not s:
            continue
        if _is_continue_cue(s):
            continue  # 纯承接口令（「继续」「接着画」…）：跳过，往前找那条实质请求
        if not is_design_image(s):
            return 0, ""  # 最新实质请求不是设计类 → 非批量出图（如「画只猫」），零回归
        n = _parse_img_count(s)
        if n >= 2:
            return n, _count_src_sentence(s)
        _cue = next((c for c in _BATCH_ALL_CUES if c in s), None)
        if _cue is not None:
            _i = s.index(_cue)
            _near = any(k in s[max(0, _i - 80):_i + 80].lower() for k in _IMG_NOUNS)
            if len(s) <= _LONG_TEXT_FOR_COUNT or _near:   # 长文防误判：暗语前后 80 字得有图片语境
                return -1, " ".join(s.split())[:60]
        return 0, ""  # 是设计类但只要一张 / 没批量语言（或长文里暗语离图片语境太远）→ 不自动接续
    return 0, ""


def batch_design_target_from_texts(user_texts) -> int:
    """据「本轮对话里用户消息文本（旧→新顺序）」解析**批量出图目标**（用户 2026-07-05 真机：连续设计 95 张老自停）。
    与 session_design_from_texts 同一套「找最新实质请求（跳过承接口令）」的口径（DRY），只额外解析张数：
      返回 N(>=2)  ＝这条实质请求明确要批量 N 张（如「设计 95 张海报」「把剩下的 100 张都做了」）；
      返回 -1      ＝要「一整批全做完」但没给准数（命中 _BATCH_ALL_CUES，如「把海报全部设计出来」「一张一张画」）；
      返回 0       ＝不是批量出图请求（单张 / 非设计 / 判不出）——**agent 绝不自动接续，行为零回归**。
    只在设计/海报语境认（is_design_image 命中）；非设计会话恒 0。纯函数、便于门禁单测。"""
    return _batch_design_scan(user_texts)[0]


# ── 「数量补充语」（T122）：用户不重述任务、只补一句数量 ──
#   · 增量式「再来 20 张 / 再加 5 张 / 追加 10 幅 / 补 3 张」→ 目标 = 原目标（或已产）+ N；
#   · 绝对式「一共 67 张图片 / 总共 200 张 / 共 30 张」→ 目标 = 67（把之前的准数覆盖掉）。
#   这类句子既不是「新的实质请求」（没设计词，is_design_image 判死→批量整个关掉），也接不住于「纯承接口令」
#   （「再来20张」含「再来」会被 _is_continue_cue 吞掉、数量丢了）——两条既有路都漏，故单开一条。
#   ★为什么必须做：配上「达标不超发」闸，用户加量却一张都出不来——那是把能做的事变成做不到（铁律 0）。
_COUNT_AMEND_INC_RE = re.compile(
    r"^(?:那|好|嗯|行|ok)?\s*(?:再|又|另外|额外|追加|补)\s*(?:来|上|加|画|做|出|设计|生成|整)?\s*"
    r"(\d{1,4})\s*[张個个幅款版帧组組套]")
_COUNT_AMEND_ABS_RE = re.compile(r"^(?:一共|总共|统共|共|总计|合计)\s*(\d{1,4})\s*[张個个幅款版帧组組套]")


def _count_amendment(text):
    """这条消息是不是一句**纯数量补充**？返回 ('inc'|'abs', N) 或 None。
    刻意从严（宁可漏认不可误认）：≤20 字（长句多半带实质内容、走原路），且必须以补充语开头。"""
    s = (text or "").strip() if isinstance(text, str) else ""
    if not s or len(s) > 20:
        return None
    m = _COUNT_AMEND_INC_RE.match(s)
    if m:
        return ("inc", int(m.group(1)))
    m = _COUNT_AMEND_ABS_RE.match(s)
    if m:
        return ("abs", int(m.group(1)))
    return None


def batch_target_from_messages(user_messages) -> int:
    """本轮批量出图目标（cli 接线口·T122）：在 batch_design_target_from_texts 之上补认「数量补充语」。
    没有补充语时结果与 batch_design_target_from_texts **逐字节相同**（零回归闸）。纯函数、便于门禁单测。"""
    return batch_target_with_source(user_messages)[0]


def batch_target_with_source(user_messages):
    """batch_target_from_messages 的同一套判定 + 出处句（cli 接线用：set_batch_target(n, src)）。"""
    msgs = [m for m in (user_messages or []) if isinstance(m, dict)]
    texts = [m.get("content") for m in msgs
             if (m.get("role") or "user") == "user" and isinstance(m.get("content"), str)]
    base, src = _batch_design_scan(texts)
    amend = None
    amend_sent = ""
    for t in reversed(texts):
        s = (t or "").strip()
        if not s:
            continue
        a = _count_amendment(s)          # ★必须在 _is_continue_cue 之前判（「再来20张」两边都命中，先判它数量才不丢）
        if a and amend is None:
            amend = a
            amend_sent = s[:60]
            continue
        if _is_continue_cue(s):
            continue
        break                            # 遇到实质请求即止（base 已由上面同口径算出）
    if amend is None:
        return base, src                 # ★零回归闸：没有补充语 → 与 batch_design_target_from_texts 逐字节同值
    # 算「原目标 / 是不是设计会话」时把补充语本身摘掉：否则「一共67张图片」「再加5张」自己会被当成最新实质请求
    #   判成非设计（→ 批量白关）或让原目标读回 0（→ 目标塌成 5、比已产还少、达标闸反把后续全拦死）。
    core = [t for t in texts if not _count_amendment(t)]
    base2, src2 = (base, src) if base else _batch_design_scan(core)
    if not base2 and not session_design_from_texts(core):
        return 0, ""                     # 非设计会话里的「再来 20 张」不认（零回归：画只猫绝不进批量）
    kind, n = amend
    if kind == "abs":
        return n, amend_sent             # 「一共 67 张」＝用户给了新的准数，直接覆盖
    if base2 < 0:
        return base2, amend_sent         # 原本就是「全部做完」的无准数批 → 保持无准数（绝不给它硬套上限）
    # 增量：在「原目标」与「历史已产」的大者上加 N。数已产时同样摘掉补充语消息（免得它把实质请求判歪）。
    msgs_core = [m for m in msgs
                 if (m.get("role") or "user") != "user" or not _count_amendment(m.get("content"))]
    return max(base2, batch_done_in_history(msgs_core), 0) + n, amend_sent or src2


def set_batch_target(n, src: str = "") -> None:
    """cli 接线：据本轮用户实质请求置位「批量出图目标张数」。与 set_session_design 一同、每轮显式置位（缺省 0＝不接续）。
    src＝「目标认自哪一句」（2026-09-30 F-10）：每轮随 n 一同置位，催办时附出处、模型可核对，认错不硬凑。"""
    global _BATCH_TARGET, _BATCH_TARGET_SRC
    try:
        _BATCH_TARGET = int(n or 0)
    except Exception:  # noqa: BLE001
        _BATCH_TARGET = 0
    _BATCH_TARGET_SRC = str(src or "").strip().replace("\n", " ")[:60]


def batch_target_src() -> str:
    """本轮批量目标「认自哪一句」（空＝没认到目标或调用方没给）。只读、给催办拼出处用。"""
    return _BATCH_TARGET_SRC


def batch_target() -> int:
    return _BATCH_TARGET


def batch_target_live() -> int:
    """主循环决定「要不要接着催出图」时读这个：这一轮手上没有出图工具（子代理、这一面关了生图或没配生图模型、快通道）→ 0
    （2026-09-27 本机自检 F-03：子代理没有出图工具，照样被催着续写了 3 段「出图结果 0/10」）。"""
    if _BATCH_TARGET and not _image_tool_exposed():
        return 0
    return _BATCH_TARGET


def _image_tool_exposed() -> bool:
    try:
        from . import tools as _tt

        t = _tt.TOOLS.get("make_image")
        return bool(t) and not _tt._FAST_LANE and bool(_tt._gate_ok(t)) and "make_image" not in (_tt._DISABLED_TOOLS or ())
    except Exception:  # noqa: BLE001 判不出就照旧（绝不因为这道核对把正常的批量出图关掉）
        return True


# ── 本批「已出张数」共享格（T122·达标不超发闸的读数）──
#   写方**永远只有 agent 各条循环**（它手里的 _imgs_made 才是权威计数：含断点基线、按 side.images 真数），
#   读方是 tool_make_image 的达标闸。刻意不让 make_image 自增——两处各记一份必漂。
_BATCH_MADE = 0
_LAST_IMG_ERR = ""


def set_batch_made(n) -> None:
    """置位本批已出张数（负数夹回 0，绝不把闸算成"已超发"）。每轮由 cli 复位、循环内每次出图后同步。"""
    global _BATCH_MADE
    try:
        _BATCH_MADE = max(0, int(n or 0))
    except Exception:  # noqa: BLE001
        _BATCH_MADE = 0


def batch_made() -> int:
    return _BATCH_MADE


def set_last_image_error(msg) -> None:
    """记下最近一次出图**没成**的中文回执（T122）：轮末对账认输时要把「为什么没做出来」如实报给用户。
    出图成功 / 每轮开工时置空——只保留"还没解决的那堵墙"。"""
    global _LAST_IMG_ERR
    _LAST_IMG_ERR = str(msg or "")[:200]


def last_image_error() -> str:
    return _LAST_IMG_ERR


def batch_done_in_history(user_messages) -> int:
    """★批量出图断点续做·历史已产张数（2026-08-30 真机痛点：100 张海报做到 86 张被中断，重发后只能靠
    用户手打「已完成到第 86 张，继续从第 87 张补齐」）。数出「本批量任务自发起那条实质请求起、助手已产出的图片张数」。

    扫描口径与 batch_design_target_from_texts **完全同一套**（倒序找最新实质请求、跳空消息与承接口令、
    遇第一条非设计实质请求即判非批量 → 0）：从该请求消息下标起，累加其后每条 assistant 消息 images 里的
    有效图片——用户上传的图不算（只认 AI 产出的）、发起请求之前的图不算（属更早的别的任务）。

    为什么必须数：引擎每条消息一个新进程、进程内 `_imgs_made` 从 0 计——中断（停止/断网/重启）后重开，
    进程不知道对话里已经做好 86 张。靠这个把「已完成张数」找回来，agent 据此从第 87 张续做、
    绝不重做已生成的（不重复花钱），自动接续闸（_should_autocont_batch）也据此算「还差多少张」。
    找不到实质请求 / 非批量语境 / 任何异常 → 0（零回归：非批量对话行为一字不变）。"""
    try:
        msgs = [m for m in (user_messages or []) if isinstance(m, dict)]
        req_idx = -1
        for i in range(len(msgs) - 1, -1, -1):
            m = msgs[i]
            if (m.get("role") or "user") != "user":
                continue
            c = m.get("content")
            s = c.strip() if isinstance(c, str) else ""
            if not s:
                continue
            if _is_continue_cue(s):
                continue  # 纯承接口令（「继续」「接着画」…）：跳过，往前找那条实质请求
            if not is_design_image(s):
                return 0  # 最新实质请求不是设计类 → 非批量出图，历史图与本次无关
            req_idx = i
            break
        if req_idx < 0:
            return 0
        n = 0
        for m in msgs[req_idx:]:
            if (m.get("role") or "") != "assistant":
                continue
            imgs = m.get("images")
            if isinstance(imgs, list):
                n += sum(1 for x in imgs if x)
        return n
    except Exception:  # noqa: BLE001 计数绝不阻断对话
        return 0


def is_design_context(prompt) -> bool:
    """出图该不该按“设计类”套品牌（模块 E·出图入口统一用这条，替代直接判单张 prompt）：
    本轮是设计/海报会话（session_design）**或** 这张自己的 prompt 命中设计词 —— 二者居其一即算设计类。
    这样批量海报里模型偶尔给某张写的 prompt 漏了「海报」字样，也靠会话级意图兜住，LOGO / 品牌规范不再中途掉；
    而非设计会话里（session_design=False）行为与旧版逐字节一致（仍只看单张 prompt）＝零回归。"""
    return session_design() or is_design_image(prompt)


def image_clause(tier: str = "weak") -> str:
    """把品牌 DNA（配色/造型语言/字体气质/调性/通用质量底线/禁用项）拼进给生图模型的描述，
    让**任何**对话模型写出的提示词都落在同一套品牌风格上——模型越弱、提示词越单薄，这段兜底越关键
    （用户：不论哪个大模型设计，都要遵循品牌风格页面的设定）。

    只给「品牌基因 + 通用质量底线」，**绝不规定版式骨架**：否则①改图会被带偏 ②会把强模型（gpt-image 那条，
    用户已很满意）的构图自由框死、导致千篇一律。构图/场景/内容仍由用户需求与对话模型自由发挥，只把
    「品牌怎么才算对、什么算高级、什么绝不能出现」钉死，从根上补齐弱模型缺的那部分。
    LOGO/二维码由调用方(make_image)生成后合成贴真图，这里明确要求模型别自己画（画了会变形/重复）。

    tier（用户 2026-07-02·按模型强弱分档）：
      · 'strong'（gpt-image/dall-e/gemini 等强模型）→ **只留品牌 DNA（配色/造型/字体/调性）＋硬性排除**，
        **不再叠那两段「统一设计系统」的重规范**——强模型本就自带这套审美，再叠反把它构图框死、千篇一律（正是要修的病）；
      · 'weak'（默认，minimax/海螺/豆包 seedream/万相 等弱模型）→ DNA ＋ 两段通用质量底线全给：弱模型全靠这段把水准拉到专业海报。
    品牌未启用 → 返回空串。"""
    if not enabled():
        return ""
    bits: list[str] = []
    # 配色：主色 + 强调色 + 深色底三色齐全，扩散模型才能稳定复刻「深底＋主色＋金强调」的高级质感。
    bh = brand_hex()
    gh = gold_hex()
    dh = deep_hex()
    col: list[str] = []
    if bh:
        col.append(f"品牌主色 {bh}")
    if gh and gh != bh:
        col.append(f"强调色 {gh}")
    if dh and dh != bh:
        col.append(f"深色 {dh}（作背景与暗部基调）")
    if col:
        # 用「贴合/统一」而非「只能用这几色」，既拉齐弱模型、又不硬顶改图时用户的明确改色要求。
        bits.append("配色统一、贴合品牌色系：" + "、".join(col))
    # 造型语言（此前一直没用上——圆角/留白/图标风格/高光的关键指引，正是弱模型最缺的那部分）。
    sp = shape()
    if sp:
        bits.append(f"造型语言：{sp}")
    # 字体气质（扩散模型不保证换字体，只作气质倾向；不强求，避免把字体名画进画面）。
    fz = fonts().get("zh")
    if fz:
        bits.append(f"中文字形气质贴近「{fz}」、字重清晰")
    # 视觉调性。
    t = tone()
    if t:
        bits.append(f"视觉调性：{t}")
    # 通用质量底线（两段重规范）：**只在弱档补**——强模型本会自带这套审美，再叠反把它构图框死、千篇一律
    #   （用户 2026-07-02·按强弱分档，正是这条要修的病）；弱模型全靠这两段把水准拉到「专业海报」而非「草图」。
    if tier != "strong":
        bits.append(
            "整体要专业高级、层次分明、主次清晰、构图饱满、背景丰富有层次；"
            "画面里凡出现的元素（光影、配色、字体、渐变、图标、下划线、分隔线、卡片、边框、装饰光效）"
            "都要统一在同一套设计语言里——同一主光源、同一材质质感、同一套图标与线条风格，彼此呼应、拼成一个整体，"
            "绝不各画各的、拼贴割裂（凡出现的元素都要被约束，绝不留给生图模型随意默认发挥）；"
            "所有中文与英文都要正确、笔画清晰工整、排版整齐对齐，"
            "绝不出现错字、乱码、变形文字或多余英文"
        )
        # 三条最常露怯的败笔单独钉死（用户实测点名）：背景别纯色、图标别过大、字体别用默认——
        # 这三条无论哪个（弱）对话模型写的提示词有多单薄，都随本段直达生图模型，是最后一道品质防线。
        bits.append(
            "整张画面是一个统一的设计系统、不是元素拼贴：同一套色彩系统、同一单一光源、同一空间透视，所有元素彼此呼应、有主从关系；"
            "背景本身要精心设计、从上到下（顶部/中部/底部）每一片区域都有呼应主题的元素、有层次纵深与氛围，绝不是一块纯色、纯色渐变或随手撒的星点就交差、更不留任何一片空旷死区或纯色／纯色渐变空白（四角边缘顶底也不行），也不杂乱堆砌、始终让主视觉最突出；"
            "只有一个视觉主体/焦点，绝不出现第二个抢眼焦点；装饰性图标/图形要小巧精致、承担功能、体量从属于文字，绝不过大喧宾夺主、绝不无意义漂浮；"
            "全局只用统一的一种字体，主标题的字体本身要有设计感（讲究的字形、字重与统一的质感处理），是精心设计排版过的视觉焦点，"
            "而不是随手套个默认字体；画面所有文字都是干净通顺的真实中文（及必要的准确英文），绝不出现无意义英文字母组合、生造词或乱码"
        )
    # 禁用项 + 硬性排除（LOGO/二维码是生成后合成的，模型别自己画；别家商标绝不出现）——**强弱两档都给**。
    ex = ("不要在画面里自行画任何 LOGO、商标、二维码、占位框或水印；"
          "绝不出现任何其它公司/品牌的商标或标志（如苹果、微软等），也不要用别家品牌名来形容质感")
    fb = forbidden()
    bits.append(("务必避免：" + "、".join(fb[:6]) + "；" + ex) if fb else ("务必避免：" + ex))
    return "\n\n【品牌规范】" + "；".join(bits) + "。"


def declaration() -> str:
    """注入即声明（§7.3）：产出时附一行，可见可关。"""
    return "已自动套用品牌风格（可在记忆·品牌风格中关闭）"


# ════════════════════════════════════════════════════════════════════════════
# AI 看 LOGO 自动生成品牌风格建议（PRD §4.3「上传 LOGO 后，系统调大模型据 LOGO 自动生成配色/字体/
#   设计守则/禁用项，生成后也可人工再编辑」）。下面是**纯解析**：把视觉模型返回的文本清洗+归一成一份建议
#   （colors/fonts/shape/tone/voice/forbidden），供前端填回编辑。只做解析与清洗，**绝不编造**——
#   解析不出任何有效字段时返回 None，由调用方如实告知「没识别出来，可手动填或重试」（铁律：不偷懒不假装）。
# ════════════════════════════════════════════════════════════════════════════

# 模型可能用的同义键 → 我们的规范键，尽量兜住不同模型/语言的措辞（大小写不敏感、中英文都认）。
_COLOR_ALIASES = {
    "brand": ("brand", "primary", "main", "主色", "品牌色", "品牌主色"),
    "gold": ("gold", "accent", "secondary", "highlight", "强调色", "点缀色", "辅助色"),
    "deep": ("deep", "dark", "neutral", "深色", "暗色", "中性色"),
}
_FONT_ALIASES = {
    "zh": ("zh", "chinese", "cn", "han", "中文", "中文字体"),
    "en": ("en", "english", "latin", "western", "英文", "英文字体"),
}
_SUG_MAX_FB = 40       # 禁用项最多条数（与后端 MAX_BRAND_FORBIDDEN 对齐，5e 串接不超上限）
_SUG_MAX_FB_LEN = 200  # 单条禁用项
_SUG_MAX_TEXT = 200    # shape/tone/voice 单字段
_SUG_MAX_FONT = 60     # 字体名


def _strip_json_fences(text: str) -> str:
    """去掉 ```json … ``` / ``` … ``` 围栏，取出最外层花括号包裹的 JSON 主体；取不出就返回去栏后的原串。"""
    s = (text or "").strip()
    s = re.sub(r"^```[a-zA-Z]*\s*", "", s)
    s = re.sub(r"\s*```$", "", s).strip()
    i = s.find("{")
    j = s.rfind("}")
    if i >= 0 and j > i:
        return s[i : j + 1]
    return s


def _pick_alias(d, aliases):
    """从字典里按同义键取第一个非空字符串值（先精确、后大小写不敏感）；取不到回 None。"""
    if not isinstance(d, dict):
        return None
    for k in aliases:
        v = d.get(k)
        if isinstance(v, str) and v.strip():
            return v
    low = {str(k).lower(): v for k, v in d.items()}
    for k in aliases:
        v = low.get(k.lower())
        if isinstance(v, str) and v.strip():
            return v
    return None


def parse_brand_suggestion(text):
    """把视觉模型返回的文本解析成品牌风格建议 dict：
        {colors:{brand,gold,deep}, fonts:{zh,en}, shape, tone, voice, forbidden:[...]}（仅含解析到的字段）。
    解析不出 JSON、或一个有效字段都没有 → 返回 None（绝不编造假配色/假字体）。纯函数，便于门禁单测。"""
    body = _strip_json_fences(text or "")
    if not body:
        return None
    try:
        obj = json.loads(body)
    except Exception:  # noqa: BLE001 不是合法 JSON → 解析失败，交由调用方如实告知
        return None
    if not isinstance(obj, dict):
        return None
    out: dict = {}
    # 配色：优先取嵌套的 colors{}，没有就退回顶层对象扫 brand/gold/deep；逐个归一成 #RRGGBB，认不出就丢（绝不塞假色）。
    raw_colors = obj.get("colors") if isinstance(obj.get("colors"), dict) else obj
    colors = {}
    for key, aliases in _COLOR_ALIASES.items():
        hexv = _norm_hex(_pick_alias(raw_colors, aliases))
        if hexv:
            colors[key] = hexv
    if colors:
        out["colors"] = colors
    # 字体
    raw_fonts = obj.get("fonts") if isinstance(obj.get("fonts"), dict) else {}
    fonts = {}
    for key, aliases in _FONT_ALIASES.items():
        v = _pick_alias(raw_fonts, aliases)
        if v:
            fonts[key] = v.strip()[:_SUG_MAX_FONT]
    if fonts:
        out["fonts"] = fonts
    # 设计守则：形状语言 / 视觉调性 / 口吻语气
    for key in ("shape", "tone", "voice"):
        v = obj.get(key)
        if isinstance(v, str) and v.strip():
            out[key] = v.strip()[:_SUG_MAX_TEXT]
    # 禁用项（可能是 list[str]，也可能模型写成一个分号/换行分隔的串——都兜住）
    fb = obj.get("forbidden")
    items: list[str] = []
    if isinstance(fb, list):
        for x in fb:
            if isinstance(x, str) and x.strip():
                items.append(x.strip()[:_SUG_MAX_FB_LEN])
            if len(items) >= _SUG_MAX_FB:
                break
    elif isinstance(fb, str) and fb.strip():
        for piece in re.split(r"[；;\n]+", fb):
            if piece.strip():
                items.append(piece.strip()[:_SUG_MAX_FB_LEN])
            if len(items) >= _SUG_MAX_FB:
                break
    if items:
        out["forbidden"] = items
    return out or None
