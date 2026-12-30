# -*- coding: utf-8 -*-
"""
studioprompt —— 录屏创作台·封面/海报/图生视频提示词族（2026-08-27 从 studio.py 等价拆出·第二族；第一族＝字幕 studiosub）：
封面提示词（build_cover_prompt·主题打磨+品牌色+真实摄影铁律）、封面简报用户侧（build_cover_brief_user）、
字幕配图提示词（build_illustrate_prompt·按句意生成画面）、图生视频提示词（build_image_to_video_prompt·画面+台词双输入）、
智能海报简报/提示词/简报解析/中央区干净检查（parse_poster_brief/build_poster_brief_user/build_poster_prompt/poster_center_clean_check）。
纯函数；共享品牌常量与画布/aspect 从 studio 运行期读（from . import studio as _S——底部 import 无环）。
"""
import re

from . import brandstyle
from . import studio as _S

def _aspect_word(aspect: str) -> str:
    # 两个既有预设原样（零回归）；其余（1:1 / 自定义）按真实比例给人话朝向词。
    if aspect == _S.ASPECT_PORTRAIT:
        return "竖屏 9:16"
    if aspect == _S.ASPECT_LANDSCAPE:
        return "横屏 16:9"
    w, h = _S.parse_aspect(aspect)
    if w == h:
        return "方形 %d:%d" % (w, h)
    return ("竖屏 " if h > w else "横屏 ") + "%d:%d" % (w, h)


def _vi_baseline() -> str:
    return (
        f"严格遵循 {_S.BRAND_NAME} 品牌视觉规范：主色深蓝 {_S.BRAND_DEEP_BLUE} 与 {_S.BRAND_BLUE}，"
        f"金色 {_S.BRAND_GOLD} 点缀（占比 <10%），中文标题采用专业清晰的黑体字形、字重工整，"
        f"可含品牌口号「{_S.BRAND_SLOGAN}」；不要在画面里自行画任何 LOGO、二维码、水印或占位框；"
        "绝不出现任何其它公司/品牌的商标或名称。"
    )


def _brand_clause() -> str:
    """品牌注入统一走 brandstyle.image_clause（模块 E 落点单一）；品牌未启用时补 OwlAgent 默认 VI 基线。"""
    clause = brandstyle.image_clause("strong")
    if clause:
        return clause
    return "\n\n【品牌规范】" + _vi_baseline()


# 写实摄影铁律（用户 2026-07-21「智能封面和智能海报生成的图片不要有AI感和动画感，要手机拍照的真实感和真实电影级的高级感」）：
#   封面/海报生图统一带这段（同一逻辑只留一处·别在两处各写一份漂移）——真实摄影导向 + 电影级高级感 + 明令排除 AI 感/动画感。
PHOTO_REAL_CLAUSE = (
    "写实摄影铁律：必须是一张**真实照片**的质感——像用手机随手拍下的真实场景、真实物件：真实材质与自然光线、"
    "真实的景深虚化、细腻胶片颗粒、电影级调色，光影有层次、色调沉稳大气，是真实电影大片的高级感；"
    "绝不要 AI 生成感（塑料质感、过度磨皮、油腻高光、虚假光效、假到发光的配色、过于完美对称的构图），"
    "绝不要动画感/卡通/漫画/插画/扁平矢量/3D 渲染/CG/游戏截图感。"
)


def build_cover_prompt(title: str, summary: str, frame_desc: str, aspect: str = _S.ASPECT_LANDSCAPE, extra: str = "",
                       account_ref: str = "") -> str:
    """C1 智能封面提示词（§9.1/§7.4）：画幅→安全构图，融合标题/摘要/代表帧，末尾拼品牌规范。
    account_ref＝结合本账号知识库/记忆/技能提炼的「画面创意方向」（剪辑器智能封面·用户 2026-07-20「再参考知识库/记忆」·空串零回归）。"""
    aw = _aspect_word(aspect)
    body = (
        f"为一段视频设计{aw}的封面主视觉。视频标题：「{title}」。内容摘要：{summary}。"
        f"代表画面：{frame_desc}。要求：主标题醒目、信息层级清晰、构图安全不越界，适合作为可点击的视频封面。"
    )
    if aspect == _S.ASPECT_PORTRAIT:
        body += "竖屏构图，主体居中偏上，为顶部标题与底部信息预留安全边距。"
    else:
        body += "横屏构图，主体位于视觉中心，四周预留安全边距。"
    if account_ref:
        body += f"画面创意方向（结合本账号的知识库/记忆提炼·贴合本账号气质）：{account_ref}。"
    body += PHOTO_REAL_CLAUSE
    if extra:
        body += extra
    return body + _brand_clause()


# —— 剪辑器「智能封面」参考知识库/记忆的创意提炼（用户 2026-07-20「再参考知识库/记忆，生成封面图」）——
#   与 C8 智能海报同一路：后端把本账号知识库/记忆/技能要点装配成 context 交上来，这里用当前对话模型
#   通读「轨道全部字幕/讲解转写」+ 这些要点，凝练主标题并提炼贴合本账号的画面创意方向；解析仍走 parse_poster_brief（同一两行协议）。
COVER_BRIEF_SYSTEM = (
    "你是资深品牌视觉总监，为一段视频设计**封面主视觉**的画面创意方向，并为它凝练一个主标题。"
    "封面是这条视频的门面（列表里吸引点击的那张图）——主体醒目、信息层级清晰、一眼看出这条视频讲什么。"
    "第一步·标题：通读给到的『内容摘要』（可能是整段讲解/全部字幕全文），凝练出一个能概括整条视频主旨、适合印在封面上的**主标题**。"
    "第二步·创意方向：结合给到的『该账号的知识库/记忆/技能等资料要点』，提炼出贴合这个账号定位、贴合这条视频主题的**画面创意方向**——"
    "主体意象、场景氛围、配色倾向、构图风格、点睛文案方向；"
    "整体必须走**真实摄影**路线——像手机实拍的真实场景/真实物件，真实材质与自然光、真实景深、电影级调色，"
    "是真实电影大片的高级感；绝不给 AI 生成感（塑料感/油腻高光/虚假光效）的方向，绝不给动画/卡通/漫画/插画/扁平矢量/3D 渲染/CG 的方向。"
    "请严格按如下两行输出，除这两行外不要任何多余内容：\n"
    "标题：（8～16 字、凝练全片主旨的中文标题）\n"
    "创意方向：（不超过 180 字的一段中文创意描述；不分点、不解释、不出现『好的』之类客套；不写具体尺寸/像素）\n"
    "绝不编造该账号资料里没有的事实（拿不准就只谈风格与氛围，绝不硬造）。"
)


def build_cover_brief_user(title: str, summary: str, frame_desc: str, context: str, aspect: str = _S.ASPECT_LANDSCAPE) -> str:
    """把「这条视频的信息（全部字幕/讲解转写）+ 该账号的知识库/记忆/技能要点」拼成让对话模型提炼封面创意方向的 user 消息
    （配合 COVER_BRIEF_SYSTEM·与 build_poster_brief_user 同一路数）。纯函数、只读入参：各字段为空自动略过。"""
    aw = _aspect_word(aspect)
    parts = [f"视频画幅：{aw}。", f"视频主题：「{(title or '').strip()}」。"]
    if (summary or "").strip():
        parts.append(f"内容摘要（这条视频轨道上的全部字幕/讲解转写·通读后凝练主旨）：{summary.strip()}。")
    if (frame_desc or "").strip():
        parts.append(f"代表画面语义：{frame_desc.strip()}。")
    c = (context or "").strip()
    if c:
        parts.append(f"该账号的知识库/记忆/技能等资料要点（据此让封面贴合这个账号）：\n{c}")
    parts.append("请据此给出这张封面主视觉的画面创意方向。")
    return "\n".join(parts)


def build_illustrate_prompt(text: str, aspect: str = _S.ASPECT_LANDSCAPE, extra: str = "", *, model=None) -> str:
    """字幕一键配图提示词：据这句台词/解说的意思，生成一张直观呈现其内容的配图，可当视频画面用。
    与封面/海报不同——这是「画面内容」而非品牌物料：画面里绝不出现文字/字幕（字幕由播放器另行叠加）、
    不强加品牌 VI 与 LOGO（否则每张配图都被染成品牌色/盖上角标）。"""
    if brandstyle.short_clip_prompt(model):
        # 画幅已由尺寸传递。字幕与补充要求始终在前，避免自动说明挤占短模型的输入。
        subject = text.strip() + (", " + str(extra) if extra else "")
        style = "" if brandstyle.explicit_image_style(subject) else ", natural light, realistic cinematic photo"
        return subject + style + ", centered, clean margins, text free"
    aw = _aspect_word(aspect)
    body = (
        # 短文本编码器可能只读前几十个词，先保留用户的主体和补充说明。
        f"{text.strip()}。{extra or ''}"
        f"为这句解说生成{aw}的视频配图。画面主体清晰，不要出现任何文字、字幕、水印、标注或商标。"
    )
    body += PHOTO_REAL_CLAUSE  # 写实摄影铁律（用户 2026-07-21「一键配图也要真实照片的质感」·与封面/海报同一段·同一逻辑只留一处）
    w, h = _S.parse_aspect(aspect)
    if aspect == _S.ASPECT_PORTRAIT or h > w:
        body += "竖屏构图，主体居中，四周留安全边距。"
    elif w == h:
        body += "方形构图，主体居中，四周留安全边距。"
    else:
        body += "横屏构图，主体位于视觉中心，四周留安全边距。"
    return body


def build_image_to_video_prompt(text: str = "") -> str:
    """字幕配图一键图生视频的提示词：把这张配图作首帧、生成一小段自然运动的短视频。
    text＝这张配图对应的那句字幕/解说——把它一并交给视频大模型（用户 2026-07-16 需求：图生视频时
    除了把图片给到视频大模型，也同步把配图对应的字幕文字给它），让运镜/画面动态贴合这句话在讲的内容。
    诚实：配图里本就没有文字（字幕由播放器另叠），提示词也要求视频里绝不冒出文字/水印。text 为空（如导入的图，
    没有对应字幕）时退回「只按图自然运动」的通用运镜，绝不编造无关剧情。"""
    motion = (
        "以这张图作为首帧，生成一段自然流畅、电影级运镜的短视频："
        "画面主体保持一致、不变形不闪烁，运动细腻真实；"
        "视频中不要出现任何文字、字幕、水印或标注。"
    )
    t = (text or "").strip()
    if t:
        return f"根据这句台词/解说「{t}」的意思，让画面自然地动起来、贴切呈现它在讲的内容。" + motion
    return motion


# —— C8 智能海报「像对话窗口一样参考本账号知识库/记忆/技能」的创意提炼（用户 2026-07-17）——
#   在对话窗口里让 AI 做海报时，模型能读到这个账号的知识库/记忆/技能，于是产出贴合这个账号的画面。智能海报按钮要"一样"：
#   后端把这三样的要点装配成 context 交上来，这里用当前对话模型把要点提炼成"贴合本账号、贴合本条视频主题"的**画面创意方向**，
#   再融进最终生图提示词。提炼只谈氛围/意象/配色/风格/点睛文案方向，绝不编造账号资料里没有的事实（拿不准就只谈风格）。
POSTER_BRIEF_SYSTEM = (
    "你是资深品牌视觉总监，为一段视频设计**背景海报**的画面创意方向，并为它凝练一个主标题。"
    "背景海报作为衬底，视频画面会覆盖在它的**中央**——所以中央必须简洁耐脏、创意与亮点集中在四周边缘与四角。"
    "第一步·标题：通读给到的『内容摘要』（可能是整段讲解全文），凝练出一个能概括整条视频主旨、适合印在海报上的**主标题**。"
    "第二步·创意方向：结合给到的『该账号的知识库/记忆/技能等资料要点』，提炼出贴合这个账号定位、贴合这条视频主题的**画面创意方向**——"
    "主题氛围、意象元素、配色倾向、装饰风格、点睛文案方向；"
    "整体必须走**真实摄影**路线——像手机实拍的真实场景/真实物件，真实材质与自然光、真实景深、电影级调色，"
    "是真实电影大片的高级感；绝不给 AI 生成感（塑料感/油腻高光/虚假光效）的方向，绝不给动画/卡通/漫画/插画/扁平矢量/3D 渲染/CG 的方向。"
    "若随附了这条视频的代表画面截图，请一并参考它的实际画面风格、色调与题材来定方向——"
    "但记住海报是背景衬底、中央要留白供视频覆盖，绝不把截图里的主体内容照搬到海报中央。"
    "请严格按如下两行输出，除这两行外不要任何多余内容：\n"
    "标题：（8～16 字、凝练全片主旨的中文标题）\n"
    "创意方向：（不超过 180 字的一段中文创意描述；不分点、不解释、不出现『好的』之类客套；不描述中央区域的具体内容；不写具体尺寸/像素）\n"
    "绝不编造该账号资料里没有的事实（拿不准就只谈风格与氛围，绝不硬造）。"
)


def parse_poster_brief(text: str) -> tuple:
    """把 POSTER_BRIEF_SYSTEM 的两行输出解析成 (主标题, 创意方向)。纯函数·全程容错·绝不抛错。
    - 认「标题/主标题/Title」「创意方向/创意/方向/Direction」多种前缀（含 ** 加粗、全/半角冒号）；
    - 标题去掉包裹引号/星号；超过 24 字视为模型没给规范标题→丢弃（调用方退回原标题）；
    - 没有『创意方向』标签时，把除标题行以外的正文当创意方向；
    - 同一行里「标题：X 创意方向：Y」也能切开分别归位；
    - 整体解析不出→('', 原文.strip())：标题退回原标题、创意方向仍拿到整段模型输出（与旧行为等价·零回归）。"""
    t = (text or "").strip()
    if not t:
        return "", ""
    title = ""
    direction = ""
    rest: list = []
    for raw in t.splitlines():
        ln = raw.strip()
        if not ln:
            continue
        mt = re.match(r"^[*＊\s]*(?:主标题|标题|title)[*＊\s]*[:：]\s*(.+)$", ln, re.IGNORECASE)
        if mt and not title:
            cap = mt.group(1).strip()
            # 同一行里若又跟了「创意方向：…」，切出来分别归位（防模型把两段挤成一行）。
            sp = re.split(r"[*＊\s]*(?:创意方向|创意|方向|direction)[*＊\s]*[:：]\s*", cap, maxsplit=1, flags=re.IGNORECASE)
            if len(sp) == 2:
                cap = sp[0]
                if not direction:
                    direction = sp[1].strip()
            title = cap.strip().strip("*＊ ").strip("「」『』\"'“”‘’ ").strip()
            continue
        md = re.match(r"^[*＊\s]*(?:创意方向|创意|方向|direction)[*＊\s]*[:：]\s*(.+)$", ln, re.IGNORECASE)
        if md and not direction:
            direction = md.group(1).strip()
            continue
        rest.append(ln)
    if not direction:
        direction = ("\n".join(rest)).strip() or t
    if len(title) > 24:  # 模型没按规范给短标题（把整段塞进标题行）→ 丢弃标题，退回原标题
        title = ""
    return title, direction


def build_poster_brief_user(
    title: str, summary: str, frame_desc: str, custom: str, context: str,
    aspect: str = _S.ASPECT_LANDSCAPE, has_frame_image: bool = False,
) -> str:
    """把「这条视频的信息 + 该账号的知识库/记忆/技能要点」拼成让对话模型提炼画面创意方向的 user 消息（配合 POSTER_BRIEF_SYSTEM）。
    纯函数、只读入参：各字段为空自动略过；context＝后端装配好的账号资料要点（可能较长，原样交给对话模型自行取舍）。
    has_frame_image＝本次是否随附了这条视频的代表画面截图（用户 2026-07-17「像在对话窗口发张截图那样」）：
      为 True 时明确告诉模型"见图、请参考它的实际画面风格"——图本身由 digest._vision_complete 走看图通道喂进去，这里只做文字提示。"""
    aw = _aspect_word(aspect)
    parts = [f"视频画幅：{aw}。", f"视频主题：「{(title or '').strip()}」。"]
    if (summary or "").strip():
        parts.append(f"内容摘要：{summary.strip()}。")
    if (frame_desc or "").strip():
        parts.append(f"代表画面语义：{frame_desc.strip()}。")
    if (custom or "").strip():
        parts.append(f"用户对海报的明确要求（最高优先，创意方向要服从它）：{custom.strip()}。")
    c = (context or "").strip()
    if c:
        parts.append(f"该账号的知识库/记忆/技能等资料要点（据此让海报贴合这个账号）：\n{c}")
    if has_frame_image:
        parts.append("（随附了这条视频的代表画面截图，见图——请结合它的实际画面风格、色调与题材来定创意方向。）")
    parts.append("请据此给出这张背景海报的画面创意方向。")
    return "\n".join(parts)


def build_poster_prompt(
    title: str,
    summary: str,
    frame_desc: str,
    aspect: str = _S.ASPECT_LANDSCAPE,
    extra: str = "",
    custom: str = "",
    account_ref: str = "",
) -> str:
    """C8 智能背景海报提示词（§9.8/§7.8）：中央耐脏低对比可被覆盖、边缘四角出彩；竖版主标题靠上（居中或居左）。
    custom＝用户在「智能海报」按钮下方自己填的提示词——用户明令「完全按照这个提示词来自定义背景海报」，
      故给它最高优先级：放在最前、明确要求优先且完整满足，其余规则在不违背它的前提下执行（但「中央供视频覆盖」是背景衬底的硬约束，始终保留）。
    account_ref＝「结合本账号资料的创意方向」（用户 2026-07-17「像对话窗口一样参考知识库/记忆/技能」）：
      优先是对话模型据账号资料提炼出的画面创意方向；拿不到对话模型/提炼失败时是账号资料要点本身（截断）。
      放在 custom 之后、构图铁律之前，明确要求"在不违背用户要求与构图铁律的前提下融入其主题/氛围/配色/风格"——绝不凌驾硬约束。"""
    aw = _aspect_word(aspect)
    # 摘要只把开头一小段放进生图提示词本身（用户 2026-07-17：前端把「所有字幕全文」当 summary 交上来让 AI 总结）——
    #   大段字幕全文直接塞进 t2i 提示词会臃肿/跑偏；「读完整段字幕再总结」是对话模型在 build_poster_brief_user 那步做的事（其精华已回到 account_ref），故这里生图提示词保持精简。
    summary_brief = (summary or "").strip()
    if len(summary_brief) > 200:
        summary_brief = summary_brief[:200]
    body = ""
    c = (custom or "").strip()
    if c:
        body += f"【用户明确要求·最高优先】{c}。请优先、完整地满足这条要求；下述构图规则在不违背它的前提下执行。\n"
    ar = (account_ref or "").strip()
    if ar:
        body += (
            f"【结合本账号资料的创意方向】{ar}。"
            "请在不违背上述用户要求与下述构图铁律的前提下，融入其主题、氛围、配色与风格。\n"
        )
    body += (
        f"为一段视频生成{aw}的品牌化背景海报，用作画面衬底（视频画面会覆盖在其中央）。"
        f"视频主题：「{title}」。摘要：{summary_brief}。代表画面语义：{frame_desc}。"
        "构图铁律：画面中央保持简洁、均匀、低对比、耐脏——该区域会被视频画面覆盖，绝不能有强主体或高频细节抢戏；"
        "科技装饰与亮点集中在四周边缘与四角，做到边缘出彩、中央干净留白。"
    )
    body += PHOTO_REAL_CLAUSE  # 写实摄影铁律（用户 2026-07-21「不要有AI感和动画感·要手机拍照的真实感」·与封面同一段·同一逻辑只留一处）
    if aspect == _S.ASPECT_PORTRAIT:
        body += (
            f"竖版把主标题「{title}」放在画面**靠上**位置（居中对齐或靠左对齐皆可），"
            "标题往下到画面中部保持简洁、供视频画面覆盖；顶部同时为 LOGO 与主口号预留安全区。"
        )
    else:
        body += "横版在一侧或四角安排标题、LOGO 与口号的安全区，中部横向留给视频画面。"
    if extra:
        body += extra
    return body + _brand_clause()


def poster_center_clean_check(luma_grid: list, var_threshold: float = 150.0, edge_ratio: float = 1.0 / 3) -> dict:
    """C8 海报"中央耐脏"校验（§11）：对中央覆盖区做方差/高频检测，方差过大（有强主体/高频细节）判不合格。
    luma_grid：二维亮度矩阵(0..255)。返回 {'ok','center_variance','center_highfreq','reason'}。"""
    rows = len(luma_grid or [])
    cols = len(luma_grid[0]) if rows else 0
    if rows == 0 or cols == 0:
        return {"ok": True, "center_variance": 0.0, "center_highfreq": 0.0, "reason": ""}
    r0 = int(rows * edge_ratio)
    r1 = max(r0 + 1, rows - r0)
    c0 = int(cols * edge_ratio)
    c1 = max(c0 + 1, cols - c0)
    vals: list[float] = []
    hf_sum = 0.0
    hf_n = 0
    for y in range(r0, r1):
        for x in range(c0, c1):
            v = float(luma_grid[y][x])
            vals.append(v)
            if x + 1 < c1:
                hf_sum += abs(float(luma_grid[y][x + 1]) - v)
                hf_n += 1
    mean = sum(vals) / len(vals)
    var = sum((v - mean) ** 2 for v in vals) / len(vals)
    hf = (hf_sum / hf_n) if hf_n else 0.0
    ok = var <= var_threshold
    reason = "" if ok else f"中央覆盖区对比过强（方差 {var:.0f}），疑有强主体或高频细节抢戏，判为不耐脏，建议重生成"
    return {"ok": ok, "center_variance": round(var, 3), "center_highfreq": round(hf, 3), "reason": reason}


# ════════════════════════════ C6 AI 解说逐句同步 ════════════════════════════
