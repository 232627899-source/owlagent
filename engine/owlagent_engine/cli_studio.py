# -*- coding: utf-8 -*-
"""视频创作台（Studio）命令族——2026-08-22 从 cli.py 等价拆出（升级方案 4.10 热点下降第三块）：
cmd_studio_* 命令处理器 + 配套辅助（_emit/_studio_* /_ai_edl_decide/_build_subtitle_correct_fn/_to_float/_EMIT_LOCK）
整块平移、逐字节未动。cli.py 顶层 from .cli_studio import ... 原样再导出：build_parser 分发表与既有测试零改动。
AST 依赖闭包已核实：本族只依赖标准库与族内成员（_emit 随族迁来·不回头依赖 cli.py，无环形导入）。
"""
import argparse
import atexit
import base64
import json
import os
import re
import shutil
import sys
from typing import Callable
import threading
import urllib.error


def generate_image(*args, **kwargs):
    """生图经 cli 运行期转调（绝不在本模块顶层绑定）：保持「测试/上层猴子补丁 cli.generate_image」的既有契约——
    补丁在调用时才被读取，与搬动前的行为逐字节一致。"""
    from . import cli as _cli

    return _cli.generate_image(*args, **kwargs)


from .cli import _EMIT_LOCK, _emit  # noqa: F401  共享原子 JSON 行输出（cli 懒加载本模块时 _emit 已就位，零环险）


def _studio_make_image(req: dict, gen_prompt: str, size: str, *, brand_logo: bool = True, brand_watermark: bool = True):
    """Studio 封面/海报共用：装配品牌 → 生图 → 按需合成标准 LOGO(左上)/来源水印。返回 (images, err)。
    与 cmd_image 同口径：走 generate_image。
    brand_logo＝出图后是否把标准 LOGO 烧进图里（封面=True·LOGO 是封面设计的一部分；智能海报=False——LOGO 改由前端当**可移动可缩放的画中画**单独叠上，绝不烧进背景图·用户 2026-07-17 明令；字幕配图=False 是画面内容不盖角标）。
    brand_watermark＝出图后是否贴来源水印（与 LOGO 相互独立：海报不烧 LOGO 但仍按合规贴水印；字幕配图两者都不贴）。"""
    from . import brandstyle as _bs
    from . import media_budget
    from . import tools as _t

    base_url = req.get("baseURL")
    model = req.get("model")
    api_key = req.get("apiKey")
    _uparams = req.get("userParams") if isinstance(req.get("userParams"), dict) else None
    try:
        with media_budget.report_queue(lambda msg: _emit({"type": "status", "text": msg})):
            images = generate_image(base_url, api_key, model, gen_prompt, size, user_params=_uparams)
    except urllib.error.HTTPError as e:
        from .net import consuming_http_error
        with consuming_http_error(e):
            body = e.read().decode("utf-8", "replace")
        # 把上游 HTTP 报错（如 429 额度用尽甩回来的一坨英文 JSON）翻成人话——与网页对话生图同一口径，绝不把冷冰冰的状态码/英文丢给用户。
        return None, _t._friendly_image_error(f"HTTP {e.code}: {body[:300]}")
    except Exception as e:  # noqa: BLE001 生图失败如实回报，绝不假装成功
        return None, _t._friendly_image_error(e)
    if not images:
        return None, "未生成任何图片"
    # 出图后处理：按需贴标准 LOGO（左上、不变形）与来源水印——两者相互独立（智能海报只贴水印、不烧 LOGO，LOGO 由前端另作画中画）。
    #   字幕配图是「画面内容」不是品牌物料（两者皆 False）→ 绝不盖 LOGO/水印，原图直接返回。
    _do_logo = brand_logo and _bs.enabled() and _bs.has_logo()
    _wm = _bs.watermark() if brand_watermark else None
    if _do_logo or _wm:
        for im in images:
            if not (isinstance(im, dict) and im.get("b64")):
                continue
            b = im["b64"]
            if _do_logo:
                nb = _t._composite_logo_b64(b, _bs.logo_bytes())
                if nb and nb != b:
                    b = nb
            if _wm:
                nb = _t._composite_watermark_b64(b, _wm)
                if nb and nb != b:
                    b = nb
            if b != im["b64"]:
                im["b64"], im["mime"] = b, "image/jpeg"
    return images, None


def _studio_aspect(req: dict) -> str:
    from . import studio

    aspect = req.get("aspect")
    return aspect if aspect in (studio.ASPECT_LANDSCAPE, studio.ASPECT_PORTRAIT) else studio.ASPECT_LANDSCAPE


def _studio_aspect_free(req: dict) -> str:
    """字幕配图专用：接受任意合法「宽:高」画面比例（含 1:1 与自定义 W:H）；非法 / 缺省 → 横屏 16:9。
    与 _studio_aspect（封面/海报只认 16:9 / 9:16 两档·防 COVER_SIZE/POSTER_SIZE 取键崩）分开，互不影响：
    配图尺寸由 studio.size_for_aspect 按比例现算、不受两档字典限制，故这里可放开到任意比例。"""
    from . import studio

    a = str(req.get("aspect") or "").strip()
    if re.match(r"^\d{1,5}:\d{1,5}$", a):
        w, h = studio.parse_aspect(a)
        if w > 0 and h > 0:
            return "%d:%d" % (w, h)
    return studio.ASPECT_LANDSCAPE


def _studio_video_ratio(req: dict) -> str:
    """图生视频目标比例：用户在按钮旁选了比例（合法「宽:高」）就作为目标比例下发给视频大模型；
    没选 / 非法 → "adaptive"（跟随首帧图的画幅·零回归）。只放行合法「宽:高」，绝不把脏值塞给平台。"""
    from . import studio

    a = str(req.get("aspect") or "").strip()
    if re.match(r"^\d{1,5}:\d{1,5}$", a):
        w, h = studio.parse_aspect(a)
        if w > 0 and h > 0:
            return "%d:%d" % (w, h)
    return "adaptive"


def cmd_studio_cover(_args: argparse.Namespace) -> None:
    """C1 智能封面：从 stdin 读 {baseURL,model,apiKey?,type?,userParams?,brandStyle?, title,summary?,frameDesc?,aspect?}，
    融合标题/摘要/代表帧 + 品牌规范生成封面主视觉，输出一条 image 事件 + done。缺 model/title 友好 error。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import studio, brandstyle as _bs

    base_url = req.get("baseURL")
    model = req.get("model")
    title = (req.get("title") or "").strip()
    if not base_url or not model:
        _emit({"type": "error", "error": "缺少 baseURL / model（未配置生图模型）"})
        return
    if not title:
        _emit({"type": "error", "error": "缺少视频标题（title），无法设计封面"})
        return
    _bs.set_brand_style(req.get("brandStyle"))  # 品牌注入落点单一：build_cover_prompt 会据此拼品牌规范
    aspect = _studio_aspect(req)
    summary = req.get("summary") or ""
    # 剪辑器「智能封面」参考知识库/记忆（用户 2026-07-20）：与智能海报同一路——后端装配本账号知识库/记忆/技能要点
    #   context + 当前对话模型 chatProvider 交上来，这里先用对话模型「通读全部字幕/讲解」凝练主标题 + 提炼贴合本账号的
    #   画面创意方向，再融进生图提示词；拿不到对话模型/提炼失败/为空时退回直接截取账号要点本身（≤600 字），绝不因这一步挡住出图。
    ctx = (req.get("context") or "").strip()
    cover_title = title  # 印到封面上的主标题：默认前端传来的（字幕/讲解开头一小段）；拿到对话模型「通读全片后凝练的标题」就用它覆盖
    account_ref = ""
    if ctx or summary:
        chat_provider = req.get("chatProvider")
        if isinstance(chat_provider, dict) and chat_provider.get("model"):
            try:
                from . import digest
                brief_user = studio.build_cover_brief_user(title, summary, req.get("frameDesc") or "", ctx, aspect)
                brief = digest._complete(chat_provider, studio.COVER_BRIEF_SYSTEM, brief_user, timeout=60)
                brief_title, direction = studio.parse_poster_brief(brief or "")  # 与海报同一两行协议（标题+创意方向）
                account_ref = direction.strip()
                if brief_title.strip():
                    cover_title = brief_title.strip()  # 对话模型通读全部字幕/讲解后凝练的主标题
            except Exception:
                account_ref = ""
        if not account_ref:
            account_ref = ctx[:600]  # 没对话模型/提炼失败：退回截账号要点
    gen_prompt = studio.build_cover_prompt(
        cover_title, summary[:300], req.get("frameDesc") or "", aspect, req.get("extra") or "", account_ref
        # summary 可能是全部字幕全文（可能很长）——完整版只喂给上面提炼那步；生图提示词只带开头一小段·防臃肿（与海报同口径）
    )
    images, err = _studio_make_image(req, gen_prompt, studio.COVER_SIZE[aspect])
    if not images:
        _emit({"type": "error", "error": err or "生图失败"})
        return
    _emit({"type": "image", "images": images, "title": cover_title})  # 把真正印到封面上的主标题一并带回（与海报同口径）
    _emit({"type": "done"})


def cmd_studio_poster(_args: argparse.Namespace) -> None:
    """C8 智能背景海报：同封面入参 + 可选 custom（用户在按钮下方自填的提示词·最高优先），
    生成「中央耐脏低对比、供视频覆盖、边缘出彩」的品牌化衬底；竖版主标题靠上（居中或居左）。
    如实吐一条设计说明 status（这是设计意图，非像素校验结论——绝不谎称已做耐脏检测）。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import studio, brandstyle as _bs

    base_url = req.get("baseURL")
    model = req.get("model")
    title = (req.get("title") or "").strip()
    if not base_url or not model:
        _emit({"type": "error", "error": "缺少 baseURL / model（未配置生图模型）"})
        return
    if not title:
        _emit({"type": "error", "error": "缺少视频标题（title），无法设计海报"})
        return
    _bs.set_brand_style(req.get("brandStyle"))
    aspect = _studio_aspect(req)
    summary = req.get("summary") or ""
    frame_desc = req.get("frameDesc") or ""
    custom = req.get("custom") or ""  # 用户在按钮下方自填的提示词（用户：完全按它自定义背景海报）——最高优先，build_poster_prompt 放最前
    # C8「像对话窗口一样参考本账号知识库/记忆/技能 + 预览截图 + 全部字幕」（用户 2026-07-17）：后端把该账号知识库/记忆/技能要点装配成 context、
    #   并把当前对话模型 chatProvider 一并交上来；前端还带上这条视频的**代表画面截图** frameImage（data URL）与**全部字幕** summary。这里优先用对话模型
    #   据这些要点、**看着这张截图**、并**读完整段字幕**（就像在对话窗口里发一张截图 + 一段文字让 AI 做海报那样），提炼出「贴合本账号、贴合本条视频」的
    #   **画面创意方向**，再融进生图提示词；拿不到对话模型/提炼失败/为空时退回直接截取账号要点本身（≤600 字），绝不因这一步挡住出图。
    #   截图只影响创意方向（风格/色调/题材），绝不照搬进海报中央——中央始终留白供视频覆盖（POSTER_BRIEF_SYSTEM 已钉死这条）。
    ctx = (req.get("context") or "").strip()
    frame_image = req.get("frameImage")
    has_frame = isinstance(frame_image, str) and frame_image.startswith("data:")
    account_ref = ""
    poster_title = title  # 印到海报上的主标题：默认前端传来的（字幕/讲解开头一小段）；拿到对话模型「通读全片后凝练的标题」就用它覆盖（用户 2026-07-17：标题要总结全片、不再截前 24 字）
    # 有账号要点 / 有画面截图 / 有字幕（三者任一）就走对话模型这步——「把所有字幕总结成主标题 + 创意方向」正是在这里发生（build_poster_brief_user 带上完整 summary·模型读完再提炼）。
    if ctx or has_frame or summary:
        chat_provider = req.get("chatProvider")
        if isinstance(chat_provider, dict) and chat_provider.get("model"):
            try:
                from . import digest
                brief_user = studio.build_poster_brief_user(
                    title, summary, frame_desc, custom, ctx, aspect, has_frame_image=has_frame,
                )
                if has_frame:  # 有截图：走看图通道，让对话模型真"看着这张截图"定主标题与创意方向（像对话窗口发截图那样）
                    brief = digest._vision_complete(
                        chat_provider, studio.POSTER_BRIEF_SYSTEM, brief_user, [frame_image], timeout=60,
                    )
                else:  # 只有账号要点/字幕、没截图：纯文字提炼
                    brief = digest._complete(chat_provider, studio.POSTER_BRIEF_SYSTEM, brief_user, timeout=60)
                # 解析两行输出：主标题 + 创意方向。解析不出标题→退回原标题；解析不出方向→整段输出当方向（与旧行为等价·零回归）。
                brief_title, direction = studio.parse_poster_brief(brief or "")
                account_ref = direction.strip()
                if brief_title.strip():
                    poster_title = brief_title.strip()  # 对话模型通读全部字幕/讲解后凝练的主标题（不再是开头一小段）
            except Exception:
                account_ref = ""
        if not account_ref:
            account_ref = ctx[:600]  # 没对话模型/提炼失败：退回截账号要点（只有截图没要点时为空——t2i 模型无从参考截图，诚实不硬凑）
    gen_prompt = studio.build_poster_prompt(
        poster_title,  # ← 用对话模型通读全片后凝练的主标题（拿不到对话模型/解析失败则退回前端传来的开头一小段·零回归）
        summary,
        frame_desc,
        aspect,
        req.get("extra") or "",
        custom,
        account_ref,  # 结合本账号知识库/记忆/技能提炼的创意方向（像对话窗口那样贴合账号）——放 custom 之后、构图铁律之前
    )
    # 智能海报：LOGO 绝不烧进背景图（brand_logo=False）——改由前端把 LOGO 当**可移动可缩放的画中画**单独叠上（用户明令）；来源水印仍照常贴（合规角标，与 LOGO 无关）。
    images, err = _studio_make_image(req, gen_prompt, studio.POSTER_SIZE[aspect], brand_logo=False)
    if not images:
        _emit({"type": "error", "error": err or "生图失败"})
        return
    _emit({"type": "status", "text": "海报中央区已按『低对比·耐脏』设计，供视频画面覆盖其中央；亮点集中在四周边缘与四角。"})
    # 把「真正印到海报上的主标题」随 image 事件一并带回（用户 2026-07-17：标题由 AI 通读全片总结）——
    #   拿到对话模型凝练的标题就是它、否则是前端传来的开头一小段。海报图由生图大模型直接画出带标题的背景，
    #   前端据此把这个干净的标题文字明确显给用户看（生图模型画中文字偶尔会糊，用户光看海报图未必认得清 AI 到底总结出了什么），绝不影响出图本身。
    _emit({"type": "image", "images": images, "title": poster_title})
    _emit({"type": "done"})


def cmd_studio_illustrate(_args: argparse.Namespace) -> None:
    """字幕一键配图：从 stdin 读 {baseURL,model,apiKey?,type?,userParams?, text, aspect?}，
    据这句字幕的意思生成一张可当视频画面用的配图（画面内不出现文字/字幕），输出一条 image 事件 + done。
    与封面/海报不同——配图是画面内容不是品牌物料：不强加品牌 VI、出图后不贴 LOGO/水印。缺 model/text 友好 error。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import studio

    base_url = req.get("baseURL")
    model = req.get("model")
    text = (req.get("text") or "").strip()
    if not base_url or not model:
        _emit({"type": "error", "error": "缺少 baseURL / model（未配置生图模型）"})
        return
    if not text:
        _emit({"type": "error", "error": "缺少字幕文本（text），无法配图"})
        return
    aspect = _studio_aspect_free(req)  # 配图放开到任意比例（含 1:1 / 自定义）——尺寸按比例现算、不受封面两档字典限制
    gen_prompt = studio.build_illustrate_prompt(text, aspect, req.get("extra") or "", model=model)
    # 配图＝画面内容：走生图但不贴 LOGO/水印（brand_logo=False）；尺寸据所选比例现算（16:9→1280x720、9:16→720x1280 与封面档一致·1:1/自定义按比例）。
    images, err = _studio_make_image(req, gen_prompt, studio.size_for_aspect(aspect), brand_logo=False)
    if not images:
        _emit({"type": "error", "error": err or "生图失败"})
        return
    _emit({"type": "image", "images": images})
    _emit({"type": "done"})


def cmd_studio_image_to_video(_args: argparse.Namespace) -> None:
    """字幕配图一键图生视频（用户 2026-07-16 需求）：从 stdin 读
    {baseURL,model,apiKey?,userParams?, imageB64, imageMime?, text?, seconds?}，把这张配图作首帧、
    连同它对应的那句字幕文字（text）一起交给视频大模型生成一小段视频，输出一条 result 事件（{b64,mime,seconds}）+ done。
    缺 model/imageB64 友好 error；生成失败给中文人话（复用视频错误翻译，绝不把英文/状态码抛给用户）；
    视频常要一两分钟——用 status 事件把进度实时播报出去，别让人黑屏干等。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import studio

    base_url = req.get("baseURL")
    model = req.get("model")
    image_b64 = (req.get("imageB64") or "").strip()
    image_mime = req.get("imageMime") or "image/png"
    text = (req.get("text") or "").strip()
    if not base_url or not model:
        _emit({"type": "error", "error": "缺少 baseURL / model（未配置视频模型）"})
        return
    if not image_b64:
        _emit({"type": "error", "error": "缺少配图字节（imageB64），无法图生视频"})
        return
    try:
        seconds = int(req.get("seconds") or 5)
    except (TypeError, ValueError):
        seconds = 5
    ratio = _studio_video_ratio(req)  # 用户在按钮旁选的目标比例（没选＝adaptive 跟随首帧图·零回归）
    from . import video_framing
    prompt = studio.build_image_to_video_prompt(text)
    full_shot = video_framing.requested({"prompt": text})
    if full_shot:
        prompt = video_framing.compose(prompt, first_frame=True)

    def _vp(pct):  # 视频常要一两分钟——把进度实时播报出去（灵刻适配器会回调；火山路径忽略无妨）
        _emit({"type": "status", "text": (f"视频生成中… {pct}%" if pct else "视频生成中…")})

    try:
        from .video import generate_video as _gen

        vid = _gen(
            base_url, req.get("apiKey"), model, prompt,
            image_b64=image_b64, image_mime=image_mime,
            seconds=seconds, ratio=ratio, poll_timeout=480, on_progress=_vp,
            user_params=req.get("userParams"),
        )
    except Exception as e:  # noqa: BLE001  视频失败不崩，回中文人话（复用视频错误翻译）
        from . import tools as _t

        _emit({"type": "error", "error": _t._friendly_video_error(e)})
        return
    if not vid or not vid.get("b64"):
        _emit({"type": "error", "error": "视频没生成出来，稍后再试一次。"})
        return
    if full_shot:
        vid, note = video_framing.finish(vid, seconds, keep_first=True)
        if note:
            _emit({"type": "status", "text": note})
    _emit({"type": "result", "data": {"b64": vid.get("b64"), "mime": vid.get("mime", "video/mp4"), "seconds": seconds}})
    _emit({"type": "done"})


def _emit_studio_cues(req: dict, segs: list, aspect: str, transcript: str = "") -> None:
    """把带时间的分段 segs（[{start,end,text}] 毫秒）走同一条排版管道 → cues + SRT + VTT + 诚实时间轴说明，并流式 done。
    「录音识别出的逐句时间」与「客户端直接给的 segments」共用它，绝不各排一套（口径一致）。transcript 非空时一并回整段文字供复制。"""
    from . import studio

    cues = studio.cues_from_asr_segments(segs)
    # 建可编辑字幕轨：保持**整句一条**（不在这里切成多条一行）——每句到底切几段一行，交给预览/导出时按**当时的画布**（横/竖版）现算，
    #   这样用户中途切换横竖版，字幕会自动重新分段、始终「一行放得下」（所见即所得·用户 2026-07-18）。
    cues = studio.layout_subtitles(
        cues,
        min_dwell_ms=int(req.get("minDwellMs") or studio.DEFAULT_MIN_DWELL_MS),
        aspect=aspect,
    )
    data = {
        "cues": cues,
        "srt": studio.cues_to_srt(cues),
        "vtt": studio.cues_to_vtt(cues),
        "timing_note": studio.SUBTITLE_TIMING_NOTE,
    }
    if transcript:
        data["transcript"] = transcript
    _emit({"type": "result", "data": data})
    _emit({"type": "done"})


def _build_subtitle_correct_fn(req: dict):
    """2.8 视觉纠错（§7.3.3 Z3）：据 req 里的画面帧描述 frames（[{t,desc}]）+ 对话模型 providers，
    造一个 correct_fn(cues) -> (cues, changed)——用画面里的屏幕文字 / 专有名词，纠正语音识别的同音词 / 术语错别字。
    缺画面 / 缺模型 → 返回 None（调用方跳过纠错、只走语音识别半边，§9.1 降级）；
    逐行对应、行数对不上或模型失败一律退回原字幕（绝不错位、绝不瞎改、绝不连累出片）。"""
    from . import studio

    frames = req.get("frames") if isinstance(req.get("frames"), list) else []
    providers = [p for p in (req.get("providers") or []) if p.get("baseURL") and p.get("model")]
    frame_texts = studio.frame_reference_texts(frames)
    if not frame_texts or not providers:
        return None

    from . import digest

    system = studio.build_subtitle_correction_system(frame_texts)

    def _correct(cues: list):
        texts = [c.get("text", "") for c in (cues or [])]
        if not texts:
            return cues, 0
        payload = studio.subtitle_lines_payload(texts)
        try:
            out = digest._summarize(providers, system, payload)
        except Exception:  # noqa: BLE001 纠错模型失败 → 退回原字幕（调用方仍照常出片）
            return cues, 0
        parsed = studio.parse_subtitle_corrections(out or "", len(texts))
        if not parsed:
            return cues, 0
        return studio.apply_subtitle_corrections(cues, parsed)

    return _correct


def cmd_studio_subtitle(_args: argparse.Namespace) -> None:
    """C2 智能字幕：从 stdin 读 {segments?:[{start,end,text}], audioB64?, asrGen?, format?, aspect?, maxCpl?, maxLines?, minDwellMs?}。
    给带时间的 segments → 断行/排版/派生逐句时间 → 输出 cues + SRT + VTT + 诚实时间轴说明；
    只给录音 → 火山识别时把每句的 start_time/end_time（show_utterances）一并捞回来：有逐句时间就走同一排版管道出带时间轴的字幕、
    整段文字一并回供复制；火山没给逐句时间才退回**整段文字**、如实说明无逐句时间轴、cues 留空（绝不编造时间）。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return

    aspect = _studio_aspect(req)
    segments = req.get("segments")
    if isinstance(segments, list) and segments:
        _emit_studio_cues(req, segments, aspect)
        return
    # 只给录音：识别整段文字，并尽量捞回火山逐句时间轴（拿不到才如实回退整段文字，绝不编造）。
    audio_b64 = (req.get("audioB64") or "").strip()
    cfg = req.get("asrGen") if isinstance(req.get("asrGen"), dict) else {}
    base_url = (cfg or {}).get("baseURL")
    model = (cfg or {}).get("model")
    if not audio_b64 or not base_url or not model:
        _emit({"type": "error", "error": "缺少字幕来源：请提供带时间的分段 segments，或提供录音 audioB64 + asrGen"})
        return
    from . import volcvoice as _volc

    if not _volc.is_volces(base_url):
        _emit({"type": "error", "error": "该服务商的语音识别还没接入（目前只接火山方舟豆包）；或直接提供带时间的分段 segments"})
        return
    fmt = (req.get("format") or "wav").strip() or "wav"
    try:
        text, asr_segments = _volc.recognize_with_timing(base_url, cfg.get("apiKey"), model, audio_b64, fmt=fmt)
    except Exception as e:  # noqa: BLE001 识别失败如实回 error，绝不假装
        _emit({"type": "error", "error": str(e)[:300]})
        return
    if asr_segments:
        # 火山给了逐句时间：走和「带时间 segments」完全相同的排版管道，出带时间轴的字幕 + 整段文字。
        _emit_studio_cues(req, asr_segments, aspect, transcript=text or "")
        return
    _emit({"type": "result", "data": {
        "transcript": text or "",
        "cues": [],
        "srt": "",
        "vtt": "",
        "note": "只识别出整段文字，没有逐句时间轴（这段录音火山没有回逐句时间）；"
                "如需带时间的字幕，请提供分段 segments（每段含 start/end/text），或用客户端抽帧+ASR 自建时间轴。",
    }})
    _emit({"type": "done"})


def cmd_studio_analyze(_args: argparse.Namespace) -> None:
    """C3 前置 · 多模态对齐：三种入参各司其职——
      · 只给 durationMs → 引擎不解码视频，回一份**抽帧计划**（时间点列表）让客户端去抽帧（诚实边界）；
      · 给 frames(:[{t,dataUrl}]) → 逐帧识图（复用 digest._vision_describe，守在所选模型上限流重试）+ 语音对齐成多模态对齐表；
      · 只给 asrSentences → 降级只按语音时间轴对齐并如实注明。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import studio

    frames = req.get("frames")
    asr_sentences = req.get("asrSentences") or []
    subtitles = req.get("subtitles") or []

    if isinstance(frames, list) and frames:
        providers = req.get("providers") or []
        usable = [p for p in providers if p.get("baseURL") and p.get("model")]
        frame_descs: list[dict] = []
        note = ""
        if usable:
            from . import digest

            system = ("你是视频画面理解助手。用一句中文客观描述这一帧画面的主要内容"
                      "（界面/操作/文字要点），只描述看得见的，不臆测、不加入画面里没有的信息。")

            def _st(msg: str) -> None:
                _emit({"type": "status", "text": msg})

            total = len(frames)
            for i, fr in enumerate(frames):
                du = (fr or {}).get("dataUrl") or (fr or {}).get("data_url")
                if not du:
                    continue
                _emit({"type": "status", "text": f"正在识别画面帧 第 {i + 1}/{total} 帧…"})
                try:
                    desc = digest._vision_describe(usable, system, "描述这一帧画面。", [du], status_cb=_st)
                except Exception:  # noqa: BLE001 单帧识图异常不连累整条，跳过即可
                    desc = None
                if desc:
                    frame_descs.append({"t": int((fr or {}).get("t", 0)), "desc": desc})
            if not frame_descs:
                note = "识图模型未能描述任何帧（可能不支持看图或额度不可用），已仅按语音时间轴对齐。"
        else:
            note = "未配置识图模型，已仅按语音时间轴对齐（未识别画面）。"
        alignment = studio.build_alignment(asr_sentences, frame_descs, subtitles)
        _emit({"type": "result", "data": {"mode": "analyze", "frames": frame_descs, "alignment": alignment, "note": note}})
        _emit({"type": "done"})
        return

    duration_ms = req.get("durationMs")
    if duration_ms is not None:
        try:
            duration_ms = int(duration_ms)
        except (TypeError, ValueError):
            duration_ms = 0
        plan = studio.plan_frame_sampling(
            duration_ms,
            interval_s=int(req.get("intervalS") or studio.DEFAULT_FRAME_INTERVAL_S),
            max_frames=int(req.get("maxFrames") or studio.DEFAULT_MAX_FRAMES),
        )
        _emit({"type": "result", "data": {
            "mode": "plan",
            "frame_plan": plan,
            "note": "引擎侧不解码视频；请客户端在这些时间点（毫秒）各抽一帧、连同 dataUrl 回传，再调 studio-analyze 做识图与对齐。",
        }})
        _emit({"type": "done"})
        return

    if asr_sentences:
        alignment = studio.build_alignment(asr_sentences, [], subtitles)
        _emit({"type": "result", "data": {
            "mode": "analyze", "frames": [], "alignment": alignment,
            "note": "只提供了语音句、没有画面帧，已仅按语音时间轴对齐。",
        }})
        _emit({"type": "done"})
        return

    _emit({"type": "error", "error": "缺少分析素材：请提供 durationMs（取抽帧计划）、或 frames（逐帧识图）、或 asrSentences（仅语音对齐）"})


def _ai_edl_decide(usable, total_ms, max_cut_ratio, locked, context, alignment, status_cb) -> dict:
    """把对齐上下文 + EDL Schema 喂对话模型（复用 digest._summarize 值守重试链）→ parse_edl 解析 →
    validate_edl 安全校验，产出一份「已校验的剪辑决策」。任一环失败（模型抛错 / 解析不出 / 未过安全校验）
    → {'ok': False, 'error': 人话原因}，交由调用方走确定性降级，绝不在此假装剪过。
    成功 → {'ok': True, 'segments': 校验规整后的段, 'validation': {ok,errors,cut_ratio}}。
    单一真相源：C3 智能剪辑与 4.1 一键成片的 AI 剪辑决策都走这里，绝不各写一套。"""
    from . import studio
    from . import digest

    schema = json.dumps(studio.EDL_SCHEMA, ensure_ascii=False)
    ctx = (context or "").strip()
    align_lines = []
    for r in (alignment or [])[:400]:
        if not isinstance(r, dict):
            continue
        align_lines.append(f"- {r.get('t')}ms [{r.get('kind')}] {r.get('text') or r.get('desc') or ''}")
    align_text = "\n".join(align_lines)
    locked_pairs = [(int(x[0]), int(x[1])) for x in (locked or []) if isinstance(x, (list, tuple)) and len(x) >= 2]
    locked_text = "；".join(f"[{a},{b}]" for a, b in locked_pairs) if locked_pairs else "无"
    system = ("你是专业的视频剪辑助手。基于给定的多模态时间轴，产出一份剪辑决策清单（EDL），"
              "保留精华、剪掉冗余与长时间无操作，绝不越界、绝不删除受保护片段。"
              "严格只输出一个符合给定 Schema 的 JSON 对象，不要任何解释文字、不要 markdown 代码块。")
    user = (
        f"视频总时长：{total_ms} 毫秒。删除总比例不得超过 {max_cut_ratio:.0%}。受保护(不可删)时间段：{locked_text}。\n"
        + (f"内容概述：{ctx}\n" if ctx else "")
        + (f"多模态时间轴：\n{align_text}\n" if align_text else "")
        + f"请只输出符合以下 JSON Schema 的 EDL 对象（时间单位毫秒，action ∈ keep/cut/speed/highlight/chapter；"
          f"变速需给正数 factor）：\n{schema}\n只输出 JSON 本身。"
    )
    try:
        out = digest._summarize(usable, system, user, status_cb)
    except Exception as e:  # noqa: BLE001 AI 失败 → 交调用方走降级链（空闲段／剪停顿）
        return {"ok": False, "error": f"AI 生成剪辑清单失败（{str(e)[:120]}）"}
    parsed = studio.parse_edl(out or "")
    if parsed.get("error") or not parsed.get("segments"):
        return {"ok": False, "error": "AI 未产出可用的剪辑清单" + (f"（{parsed.get('error')}）" if parsed.get("error") else "")}
    v = studio.validate_edl(parsed["segments"], total_ms, max_cut_ratio=max_cut_ratio, locked_ranges=locked)
    if not v["ok"]:
        return {"ok": False, "error": "AI 产出的剪辑清单未通过安全校验（" + "；".join(v["errors"][:3]) + "）"}
    return {"ok": True, "segments": v["segments"],
            "validation": {"ok": v["ok"], "errors": v["errors"], "cut_ratio": v["cut_ratio"]}}


def cmd_studio_edit(_args: argparse.Namespace) -> None:
    """C3 智能剪辑：把对齐上下文 + EDL JSON Schema 喂对话模型（复用 digest._summarize 值守重试链）→
    parse_edl 解析 → validate_edl 安全校验。模型没配 / 产出不合法 → 走降级链（§9.2）：
    ①有光标遥测就『光标空闲段自动剪辑』(idle_auto_edl)；②否则凭语音时间轴『剪停顿』(silence_auto_edl)；
    ③两样都没有则如实告知、绝不编造剪辑清单。输出 {source, edl:{segments}, validation, note?}。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import studio

    try:
        total_ms = int(req.get("totalMs"))
    except (TypeError, ValueError):
        total_ms = 0
    if total_ms <= 0:
        _emit({"type": "error", "error": "缺少或非法的视频总时长 totalMs"})
        return
    try:
        max_cut_ratio = float(req.get("maxCutRatio")) if req.get("maxCutRatio") is not None else studio.DEFAULT_MAX_CUT_RATIO
    except (TypeError, ValueError):
        max_cut_ratio = studio.DEFAULT_MAX_CUT_RATIO
    locked = req.get("lockedRanges") or []
    telemetry = req.get("cursorTelemetry") or []
    usable = [p for p in (req.get("providers") or []) if p.get("baseURL") and p.get("model")]

    alignment = req.get("alignment") or []

    def _deterministic_fallback(reason: str) -> None:
        """降级链（§9.2）：AI 不可用或产出多次不合法 → ①有光标遥测就『光标空闲段自动剪辑』；
        ②否则凭语音时间轴『剪停顿』；③两样都没有 → 如实告知、绝不编造剪辑清单。"""
        idle_segs = studio.idle_auto_edl(telemetry, total_ms)["segments"] if telemetry else []
        if idle_segs:
            segs, source, how = idle_segs, "idle-fallback", "『光标空闲段自动剪辑』（无 AI 决策，仅剪掉长时间无操作）"
        else:
            sil_segs = studio.silence_auto_edl(alignment, total_ms)["segments"]
            if sil_segs:
                segs, source, how = (
                    sil_segs,
                    "silence-fallback",
                    "『剪停顿』（无 AI 决策，仅剪掉两句旁白之间的长间隔，按语音时间轴估算，请务必预览确认）",
                )
            else:
                has_asr = any(isinstance(r, dict) and r.get("kind") == "asr" for r in alignment)
                if not telemetry and not has_asr:
                    _emit({"type": "error", "error": reason + "；且没有光标遥测、也没有语音时间轴可供自动剪辑，无法生成剪辑清单（绝不编造）"})
                    return
                segs = []
                source = "idle-fallback" if telemetry else "silence-fallback"
                how = "确定性兜底（光标空闲段／剪停顿）都没发现明显可剪的废段（这段已经比较紧凑了）"
        v = studio.validate_edl(segs, total_ms, max_cut_ratio=max_cut_ratio, locked_ranges=locked)
        _emit({"type": "result", "data": {
            "source": source,
            "edl": {"segments": v["segments"]},
            "validation": {"ok": v["ok"], "errors": v["errors"], "cut_ratio": v["cut_ratio"]},
            "note": reason + "，已降级为" + how + "。",
        }})
        _emit({"type": "done"})

    if not usable:
        _deterministic_fallback("未配置对话模型")
        return

    def _status(t: str) -> None:
        _emit({"type": "status", "text": t})

    decided = _ai_edl_decide(usable, total_ms, max_cut_ratio, locked,
                             req.get("context"), req.get("alignment"), _status)
    if not decided.get("ok"):
        _deterministic_fallback(decided["error"])
        return
    _emit({"type": "result", "data": {
        "source": "ai",
        "edl": {"segments": decided["segments"]},
        "validation": decided["validation"],
    }})
    _emit({"type": "done"})


def cmd_studio_autocut(_args: argparse.Namespace) -> None:
    """录屏自动剪辑执行层：读 {srcPath,outPath,minIdleMs?,maxCutRatio?,noiseDb?,freezeDb?,padMs?}，
    调 screencut.autocut_video 真跑 ffmpeg，把「静音且静止」的停顿废片剪掉、拼成更紧凑的成片（全在系统内做）。
    没找到废片 → 如实回 {cut:false} 让上层原样返回；ffmpeg 缺失/读不出/拼接失败 → 各自诚实原因，绝不假装剪过。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import screencut

    src = str(req.get("srcPath") or "").strip()
    out = str(req.get("outPath") or "").strip()
    if not src:
        _emit({"type": "error", "error": "缺少要剪辑的视频路径 srcPath"})
        return
    if not out:
        _emit({"type": "error", "error": "缺少输出路径 outPath"})
        return

    kwargs: dict = {}
    for key, cast, dst in (
        ("minIdleMs", int, "min_idle_ms"),
        ("maxCutRatio", float, "max_cut_ratio"),
        ("noiseDb", float, "noise_db"),
        ("freezeDb", float, "freeze_db"),
        ("padMs", int, "pad_ms"),
    ):
        if req.get(key) is not None:
            try:
                kwargs[dst] = cast(req.get(key))
            except (TypeError, ValueError):
                pass

    def _status(t: str) -> None:
        _emit({"type": "status", "text": t})

    res = screencut.autocut_video(src, out, on_status=_status, **kwargs)
    if not res.get("ok"):
        _emit({"type": "error", "error": res.get("message") or "自动剪辑失败", "reason": res.get("reason")})
        return
    _emit({"type": "result", "data": {
        "cut": bool(res.get("cut")),
        "outPath": res.get("outPath"),
        "report": res.get("report"),
        "message": res.get("message"),
    }})
    _emit({"type": "done"})


def cmd_studio_qa(_args: argparse.Namespace) -> None:
    """显式视频成片验收：stdin 请求原样交 videoqa；默认只回 JSONL，不写仓库报告。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    if not isinstance(req, dict):
        _emit({"type": "error", "error": "请求必须是 JSON 对象"})
        return
    from . import videoqa

    report = videoqa.run_qa(req)
    if not report.get("technical_pass"):
        errors = [x for x in report.get("findings") or [] if x.get("severity") == "error"]
        first = errors[0] if errors else {}
        message = str(first.get("message") or "视频技术验收未通过")
        _emit({
            "type": "error", "error": message,
            "reason": first.get("code") or "qa_failed", "report": report,
        })
        return
    _emit({"type": "result", "data": report})
    _emit({"type": "done"})


def cmd_studio_timeline_export(_args: argparse.Namespace) -> None:
    """录屏创作「按时间线导出成片」执行层 v1：读 {srcPath,outPath,segments,cues?,cueStyle?}，调 screencut.export_segments 真跑 ffmpeg
    把视频轨各片段的素材区间逐段 trim+concat 拼成成片。segments＝[[start,end],…]（秒·源内时间，按时间线从左到右）。
    cues＝可编辑字幕轨（前端已按导出压缩时间重映射为秒·[{start,end,text}]），有则拼好后二次 ffmpeg 把字幕硬烧进画面。
    cueStyle＝字幕颜色/位置样式 {color,position}（白/黄/黑·底/顶），无则默认白字底部（零回归）。
    outputEffects＝整片输出效果清单（beautify 美化衬底 / progress 加进度条），有则拼好后、烧字幕前对整片整体套一遍（固定先衬底后进度条），无则不套（零回归）。
    deblack＝去黑边布尔（true＝导出前自动探测源四周纯黑边、在装画布之前裁掉；源本身没黑边则照常导出、report.deblack.applied=False 如实标注），缺省/false＝不去（零回归）。
    诚实边界 v1：只单轨顺拼——空档不产黑场、多轨叠加/画面变换不纳入；没有可导出的段/ffmpeg 缺失/拼接或烧字幕/套整片效果失败 → 各自诚实原因，绝不假装导出过。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import screencut

    src = str(req.get("srcPath") or "").strip()
    out = str(req.get("outPath") or "").strip()
    if not src:
        _emit({"type": "error", "error": "缺少要导出的视频路径 srcPath"})
        return
    if not out:
        _emit({"type": "error", "error": "缺少输出路径 outPath"})
        return
    segments = req.get("segments")
    if not isinstance(segments, list) or not segments:
        _emit({"type": "error", "error": "缺少要导出的时间线片段 segments"})
        return

    def _status(t: str) -> None:
        _emit({"type": "status", "text": t})

    canvas = screencut.normalize_export_canvas(req.get("canvas"))  # 竖/横/方画布，缺省 None＝按素材原尺寸
    cues = req.get("cues")  # 可编辑字幕轨（前端已按导出压缩时间重映射为秒·[{start,end,text}]），无则不烧
    cue_style = req.get("cueStyle")  # 字幕颜色/位置样式 {color,position}，无则引擎默认白字底部（零回归）
    output_effects = req.get("outputEffects")  # 整片输出效果清单（beautify 美化衬底/progress 加进度条），拼好后整片整体套一遍，无则不套（零回归）
    deblack = bool(req.get("deblack"))  # 去黑边：导出前自动探测源四周黑边并在装画布之前裁掉，没黑边则照常导出并如实标注（零回归）
    res = screencut.export_segments(src, out, segments, canvas=canvas, cues=cues,
                                    cue_style=cue_style, output_effects=output_effects,
                                    deblack=deblack, on_status=_status)
    if not res.get("ok"):
        _emit({"type": "error", "error": res.get("message") or "按时间线导出失败", "reason": res.get("reason")})
        return
    _emit({"type": "result", "data": {
        "outPath": res.get("outPath"),
        "report": res.get("report"),
    }})
    _emit({"type": "done"})


def cmd_studio_timeline_export_multi(_args: argparse.Namespace) -> None:
    """录屏创作「按时间线导出成片·多素材版」执行层：读 {srcPaths:[…], outPath, segments:[[source,start,end(,effects)],…], canvas, cues?, cueStyle?, outputEffects?}，
    调 screencut.export_segments_multi 真跑 ffmpeg 把取自**多个不同素材**的片段逐段归一到同一画布后按时间线顺序拼成成片
    （再共用与单素材同一条收尾：套整片效果 + 逐句烧字幕，绝不各写一套）。
    segments 每段 source＝取自 srcPaths 里第几个素材（0 基）·start/end 是**该素材内**的秒；canvas 必填（各素材尺寸各异·逐段归一）。
    诚实边界：多素材版只做顺序拼接（画中画/多轨叠放是后续 overlay 合成，不在此列）；去黑边逐素材各异故多素材版不做（不糊一刀错的）。
    没素材/素材文件缺失/缺画布/读不出时长/没有可导出的段/拼接或烧字幕/套整片效果失败 → 各自诚实原因，绝不假装导出过。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import screencut

    srcs = req.get("srcPaths")
    out = str(req.get("outPath") or "").strip()
    if not isinstance(srcs, list) or not srcs:
        _emit({"type": "error", "error": "缺少要拼接的素材清单 srcPaths"})
        return
    srcs = [str(s or "").strip() for s in srcs]
    if any(not s for s in srcs):
        _emit({"type": "error", "error": "素材清单里有空的素材路径"})
        return
    if not out:
        _emit({"type": "error", "error": "缺少输出路径 outPath"})
        return
    segments = req.get("segments")
    if not isinstance(segments, list) or not segments:
        _emit({"type": "error", "error": "缺少要导出的时间线片段 segments"})
        return

    def _status(t: str) -> None:
        _emit({"type": "status", "text": t})

    canvas = screencut.normalize_export_canvas(req.get("canvas"))  # 多素材必填画布；脏/缺→None，export_segments_multi 会如实报 no_canvas
    cues = req.get("cues")  # 可编辑字幕轨（前端已按导出压缩时间重映射为秒），无则不烧
    cue_style = req.get("cueStyle")  # 字幕颜色/位置样式，无则引擎默认白字底部（零回归）
    output_effects = req.get("outputEffects")  # 整片输出效果清单，拼好后整片整体套一遍，无则不套（零回归）
    res = screencut.export_segments_multi(srcs, out, segments, canvas=canvas, cues=cues,
                                          cue_style=cue_style, output_effects=output_effects,
                                          on_status=_status)
    if not res.get("ok"):
        _emit({"type": "error", "error": res.get("message") or "多素材拼接导出失败", "reason": res.get("reason")})
        return
    _emit({"type": "result", "data": {
        "outPath": res.get("outPath"),
        "report": res.get("report"),
    }})
    _emit({"type": "done"})


def cmd_studio_timeline_export_composite(_args: argparse.Namespace) -> None:
    """录屏创作「按时间线导出成片·画中画合成版」执行层：读 {srcPaths:[…], outPath, segments:[[source,start,end(,effects)],…],
    overlays:[{source,s,e,t,x,y,w,h},…], audios:[{source,s,e,t},…], imageSources:[素材下标…], posterSource?:智能海报背景素材下标, canvas, cues?, cueStyle?, outputEffects?}，调 screencut.export_composite
    真跑 ffmpeg：底轨 segments 取自多个素材逐段归一到同一画布顺拼成底面，overlays 各叠加层（画中画）按成片时间轴定时叠到底面上，
    再共用与多素材版同一条收尾（套整片效果 + 逐句烧字幕，绝不各写一套）。
    overlays 每项 source＝取自 srcPaths 第几个素材（0 基）·s/e＝该素材内秒·t＝出现在成片的秒·x/y/w/h＝画布归一框（左上原点·占画布宽/高的比例）。
    audios 每项 source＝取自 srcPaths 第几个素材（纯音频·配音/配乐）·s/e＝该音频内秒·t＝在成片时间轴出现的秒（字幕配音对齐它那句字幕的出现时刻）。
    声音：底轨声音打底 + 带声叠加层各自延迟到出现时刻后混入（画中画里的人声/讲解不会被丢）+ 纯音频轨（配音/配乐）各自延迟到出现时刻后混入；底轨无声而只有叠加层/配音有声时垫等长静音床再混。
    没素材/素材文件缺失/缺画布/读不出时长/底轨没有可导出的段/合成或烧字幕/套整片效果失败 → 各自诚实原因，绝不假装导出过。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import screencut

    srcs = req.get("srcPaths")
    out = str(req.get("outPath") or "").strip()
    if not isinstance(srcs, list) or not srcs:
        _emit({"type": "error", "error": "缺少要合成的素材清单 srcPaths"})
        return
    srcs = [str(s or "").strip() for s in srcs]
    if any(not s for s in srcs):
        _emit({"type": "error", "error": "素材清单里有空的素材路径"})
        return
    if not out:
        _emit({"type": "error", "error": "缺少输出路径 outPath"})
        return
    segments = req.get("segments")
    if not isinstance(segments, list) or not segments:
        _emit({"type": "error", "error": "缺少底轨要导出的时间线片段 segments"})
        return
    overlays = req.get("overlays")
    if overlays is None:
        overlays = []
    if not isinstance(overlays, list):
        _emit({"type": "error", "error": "画中画叠加层 overlays 必须是列表"})
        return
    audios = req.get("audios")  # 纯音频轨（配音/配乐·{source,s,e,t}·无画面只混声）·无则不混（零回归）
    if audios is None:
        audios = []
    if not isinstance(audios, list):
        _emit({"type": "error", "error": "纯音频轨 audios 必须是列表"})
        return
    image_sources = req.get("imageSources")  # srcPaths 里哪些下标是静态图（字幕一键配图等）·不走探测、-loop 1 -t 循环成视频流·无则全按视频（零回归）
    if image_sources is None:
        image_sources = []
    if not isinstance(image_sources, list):
        _emit({"type": "error", "error": "静态图素材下标 imageSources 必须是列表"})
        return
    poster_source = req.get("posterSource")  # srcPaths 里哪个下标是智能海报背景（草稿参数一键生成·非画中画）·仅 contain 装框时垫到底面黑边处·非整数/缺省则无海报（零回归·export_composite 再复核越界与 fit）
    if isinstance(poster_source, bool) or not isinstance(poster_source, (int, float)):
        poster_source = None
    else:
        poster_source = int(poster_source)

    def _status(t: str) -> None:
        _emit({"type": "status", "text": t})

    canvas = screencut.normalize_export_canvas(req.get("canvas"))  # 合成必填画布；脏/缺→None，export_composite 会如实报 no_canvas
    cues = req.get("cues")  # 可编辑字幕轨（前端已按导出压缩时间重映射为秒），无则不烧
    cue_style = req.get("cueStyle")  # 字幕颜色/位置样式，无则引擎默认白字底部（零回归）
    output_effects = req.get("outputEffects")  # 整片输出效果清单，合好后整片整体套一遍，无则不套（零回归）
    # 底轨开头空档秒数（智能封面全轨后移·用户 2026-07-22「LOGO 前面留了 1 秒空白导出却没留」）：引擎在底轨最前面补一段等长黑场
    lead_gap = req.get("leadGapS")
    if isinstance(lead_gap, bool) or not isinstance(lead_gap, (int, float)) or not (lead_gap == lead_gap):  # 非数/NaN→无空档
        lead_gap = 0.0
    res = screencut.export_composite(srcs, out, segments, overlays, canvas=canvas, audio_tracks=audios,
                                     image_sources=image_sources, poster_source=poster_source,
                                     cues=cues, cue_style=cue_style, output_effects=output_effects,
                                     lead_gap_s=float(lead_gap),
                                     on_status=_status)
    if not res.get("ok"):
        _emit({"type": "error", "error": res.get("message") or "画中画合成导出失败", "reason": res.get("reason")})
        return
    _emit({"type": "result", "data": {
        "outPath": res.get("outPath"),
        "report": res.get("report"),
    }})
    _emit({"type": "done"})


def cmd_studio_oneclick(_args: argparse.Namespace) -> None:
    """4.1 一键成片编排：按固定顺序 剪辑→字幕→解说→配乐→封面海报→画中画 驱动各步、步间把产出并入同一份
    工程（即 export_composite 合成入参），逐步回报、单步失败降级重试后诚实跳过、绝不阻塞整条流水线。
    降级红线（§9.4）：哪怕一个模型都没配，也用『原片直通 / 光标空闲段·剪停顿 确定性剪辑』装配出一版
    可导出的基础草稿——基础导出始终可用、绝不空转；缺哪路模型就诚实跳过那一步、绝不编造。
    读 {srcPaths:[…], durations:[每素材秒], canvas?, outPath?, capabilities?{dialogue,vision,asr,voice,image,music},
        providers?, totalMs?, maxCutRatio?, lockedRanges?, cursorTelemetry?, alignment?, context?}。
    本增量把『无模型也可自证』的部分接真：智能剪辑走确定性兜底 / 原片直通；智能字幕不额外调模型，直接复用已随
    录屏流入的语音转写、并随剪辑把字幕对齐到成片时间；其余联模型各步（解说/配乐/封面海报/画中画）分期接入、
    当前缺模型即诚实跳过；配了对话模型则智能剪辑走 AI（复用 _ai_edl_decide·单一真相源）。
    给 outPath 则顺带真跑 export_composite 端到端出成片并回 exportReport；不给则只回工程与逐步报告（预览计划）。
    事件流：status（逐步进度）→ report（逐步 {step,label,status,reason}）→ result{project,report,outPath?,exportReport?} / error。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import studio
    from . import screencut

    srcs = req.get("srcPaths")
    if not isinstance(srcs, list) or not srcs:
        _emit({"type": "error", "error": "缺少要成片的素材清单 srcPaths"})
        return
    srcs = [str(s or "").strip() for s in srcs]
    if any(not s for s in srcs):
        _emit({"type": "error", "error": "素材清单里有空的素材路径"})
        return

    durations = req.get("durations") or []
    canvas = req.get("canvas")
    out = str(req.get("outPath") or "").strip()
    caps = req.get("capabilities") if isinstance(req.get("capabilities"), dict) else {}
    telemetry = req.get("cursorTelemetry") or []
    alignment = req.get("alignment") or []
    locked = req.get("lockedRanges") or []
    usable = [p for p in (req.get("providers") or []) if p.get("baseURL") and p.get("model")]
    try:
        max_cut_ratio = float(req.get("maxCutRatio")) if req.get("maxCutRatio") is not None else studio.DEFAULT_MAX_CUT_RATIO
    except (TypeError, ValueError):
        max_cut_ratio = studio.DEFAULT_MAX_CUT_RATIO
    # 底轨主素材(source 0)总时长(ms)：优先显式 totalMs，其次首素材时长秒→毫秒
    try:
        total_ms = int(req.get("totalMs"))
    except (TypeError, ValueError):
        total_ms = 0
    if total_ms <= 0:
        try:
            total_ms = int(round(float(durations[0]) * 1000)) if durations else 0
        except (TypeError, ValueError, IndexError):
            total_ms = 0

    def _status(t: str) -> None:
        _emit({"type": "status", "text": t})

    # —— 智能剪辑执行器：配了对话模型走 AI（复用单一真相源 _ai_edl_decide），否则确定性兜底（光标空闲段/剪停顿）——
    #    剪辑决策折算成合成底轨片段；没有明显可剪的废段 → 空贡献（保留初始化好的原片直通），诚实不谎报剪过。
    def _edit_runner(project, spec, ctx):
        if total_ms <= 0:
            return {"note": "读不到主素材时长，保留原片直通"}
        cut_segments = None
        used = ""
        if ctx.get("action") == "run" and usable:
            decided = _ai_edl_decide(usable, total_ms, max_cut_ratio, locked,
                                     req.get("context"), alignment, _status)
            if decided.get("ok"):
                cut_segments, used = decided["segments"], "AI 智能剪辑"
            # AI 不可用 / 未过校验 → 落到下面确定性兜底，绝不硬失败
        if cut_segments is None:
            raw_cuts: list = []
            if telemetry:
                raw_cuts, used = studio.idle_auto_edl(telemetry, total_ms)["segments"], "光标空闲段自动剪辑"
            if not raw_cuts and alignment:
                sil = studio.silence_auto_edl(alignment, total_ms)["segments"]
                if sil:
                    raw_cuts, used = sil, "剪停顿（按语音时间轴估算，请预览确认）"
            if not raw_cuts:
                return {"note": "未发现明显可剪的废段（画面一直在动或讲解连贯），保留原片直通"}
            v = studio.validate_edl(raw_cuts, total_ms, max_cut_ratio=max_cut_ratio, locked_ranges=locked)
            if not v["ok"]:
                return {"note": "自动剪辑幅度过大未通过安全校验（" + "；".join(v["errors"][:2]) + "），保留原片直通"}
            cut_segments = v["segments"]
        base = studio.edl_to_base_segments(cut_segments, total_ms, source=0)
        full_s = round(total_ms / 1000.0, 3)
        # 补集==整段（AI 判定全保留）→ 与直通无异，诚实回空贡献、不谎报剪过
        if not base or (len(base) == 1 and base[0][1] <= 0.001 and abs(base[0][2] - full_s) <= 0.001):
            return {"note": f"『{used or '智能剪辑'}』判定无明显废段，保留原片直通"}
        return {"segments": base, "note": f"『{used}』保留 {len(base)} 段精华、剪掉其余废段"}

    # —— 智能字幕执行器：不额外调模型，直接复用已随录屏流入的语音转写（alignment 里 kind==asr 的逐句时间轴）拼字幕，
    #    再按底轨保留段把「源时间」重映射到「成片压缩后时间」——上一步剪辑剪掉哪段，字幕就跟着对齐、绝不错位。
    #    没有转写文本（没配 / 没跑过语音识别）→ 诚实空贡献、绝不臆造字幕；「现场录音再转写」属联模型路径，留待接语音识别后再开。
    def _subtitle_runner(project, spec, ctx):
        asr_segs: list = []
        for r in (alignment or []):
            if not isinstance(r, dict) or r.get("kind") != "asr":
                continue
            try:
                st = int(r.get("t", 0))
                en = int(r.get("end", st))
            except (TypeError, ValueError):
                continue
            text = (r.get("text") or "").strip()
            if text and en > st:
                asr_segs.append({"start": st, "end": en, "text": text})
        if not asr_segs:
            return {"note": "暂无可用的语音转写文本，智能字幕本步跳过（绝不臆造字幕）"}
        src_cues = studio.cues_from_asr_segments(asr_segs)  # 源时间·毫秒
        mapped = studio.remap_cues_to_output(src_cues, project.get("segments") or [])  # 成片压缩后时间·毫秒
        if not mapped:
            return {"note": "字幕都落在被剪掉的片段里，本步无字幕可上（保留成片其余部分）"}
        cues_s = [{"start": round(c["start"] / 1000.0, 3), "end": round(c["end"] / 1000.0, 3), "text": c["text"]}
                  for c in mapped]
        return {"cues": cues_s, "note": f"按语音转写生成 {len(cues_s)} 句字幕、已随剪辑对齐到成片时间"}

    # —— 联模型执行器（用户 2026-07-19 起分期接入）：解说/配乐/封面海报/画中画。
    #    各自只在自己的模型配置（voiceGen/musicGen/imageGen）就绪时才真跑，没配就诚实跳过（plan 已按 capabilities 门控）；
    #    生成的新媒体落成文件进临时目录、以路径引用并入工程（下标登记由编排层 _one_click_add_source 统一做）。
    import tempfile
    gen_tmp = tempfile.mkdtemp(prefix="owl-oneclick-gen-")
    # ★2026-09-12 审查发现：生成资产生命周期＝这条命令内（合成完成片后无人再读）——引擎进程退出即清，
    #   原先全程无 rmtree，每跑一次一键成片留一目录逐镜图+配音（磁盘只增不减）。
    atexit.register(lambda: shutil.rmtree(gen_tmp, ignore_errors=True))
    from . import digest as _digest
    from . import tts as _tts
    from . import music as _music

    def _gen_cfg(key: str) -> dict:
        c = req.get(key)
        return c if isinstance(c, dict) and c.get("baseURL") and c.get("model") else {}

    def _save_b64(b64: str, ext: str, name: str) -> str:
        path = os.path.join(gen_tmp, f"{name}.{ext or 'bin'}")
        with open(path, "wb") as f:
            f.write(base64.b64decode(b64))
        return path

    def _aspect_of() -> str:
        c = canvas or {}
        try:
            return "9:16" if int(c.get("height", 0)) > int(c.get("width", 0)) else "16:9"
        except (TypeError, ValueError):
            return "16:9"

    # 解说：对话模型按字幕/主题拟稿 → 语音合成整段解说音 → 落成纯音频轨（t=0 铺满全片）
    def _narration_runner(project, spec, ctx):
        voice = _gen_cfg("voiceGen")
        if not usable or not voice:
            return {"note": "未配置对话或语音合成模型，解说本步跳过"}
        src_text = "。".join(str(c.get("text") or "") for c in (project.get("cues") or []))[:1800] or str(req.get("context") or "")
        if not src_text.strip():
            return {"note": "没有字幕/主题可拟解说稿，本步跳过（诚实不编造）"}
        draft = _digest._summarize(
            usable,
            "你是讲解视频解说词拟稿助手：按给定的字幕内容写一段口语化解说词，忠实原意、通顺自然、不超过 300 字，只输出解说词本身。",
            src_text, _status)
        draft = (draft or "").strip()
        if not draft:
            return {"note": "解说拟稿为空，本步跳过（诚实不编造）"}
        audio = _tts.generate_speech(voice["baseURL"], voice.get("apiKey"), voice["model"], draft, on_progress=_status)
        if not audio or not audio.get("b64"):
            return {"note": "解说语音合成无产出，本步跳过"}
        path = _save_b64(audio["b64"], audio.get("ext") or "mp3", "narration")
        return {"audios": [{"path": path, "s": 0, "e": None, "t": 0}], "note": f"已按内容拟稿并合成解说（约 {len(draft)} 字）"}

    # 配乐：音乐模型生成纯音乐背景（无人声）→ 落成纯音频轨（t=0 铺满全片）
    def _bgm_runner(project, spec, ctx):
        music = _gen_cfg("musicGen")
        if not music:
            return {"note": "未配置音乐模型，配乐本步跳过"}
        theme = (str(req.get("context") or "") or "产品讲解")[:200]
        from . import music_timing
        duration = round(sum(max(0.0, end - start) for _, start, end in project.get("segments", [])), 3)
        seconds = duration if 1 <= duration <= 600 else None
        prompt = f"为「{theme}」讲解视频配的背景音乐，纯音乐、无人声、轻快专业、不喧宾夺主"
        track = _music.generate_music(music["baseURL"], music.get("apiKey"), music["model"],
                                      music_timing.timed_prompt(prompt, seconds), instrumental=True,
                                      user_params=music.get("userParams"), on_progress=_status)
        track, timing = music_timing.finish(track, seconds, True, _status)
        b64 = (track or {}).get("b64") if isinstance(track, dict) else ""
        if not b64:
            return {"note": "配乐生成无产出，本步跳过"}
        path = _save_b64(b64, (track.get("ext") or "mp3") if isinstance(track, dict) else "mp3", "bgm")
        return {"audios": [{"path": path, "s": 0, "e": None, "t": 0}], "note": "已生成纯音乐背景配乐。" + timing}

    # 封面海报：生图模型按标题/字幕要点出一张品牌化衬底 → posterSource（垫在整片最底层）
    def _cover_runner(project, spec, ctx):
        img = _gen_cfg("imageGen")
        if not img:
            return {"note": "未配置生图模型，封面海报本步跳过"}
        cues_txt = [str(c.get("text") or "") for c in (project.get("cues") or [])]
        title = str(req.get("title") or "").strip() or (cues_txt[0][:24] if cues_txt else "视频封面")
        summary = "；".join(cues_txt[:6])[:300]
        aspect = _aspect_of()
        prompt = studio.build_cover_prompt(title, summary, "", aspect, "")
        images, err = _studio_make_image({**img}, prompt, studio.COVER_SIZE.get(aspect, "1280x720"))
        if not images:
            return {"note": f"封面海报生成失败（{err or '无产出'}），本步跳过"}
        first = images[0] if isinstance(images[0], dict) else {}
        b64 = first.get("b64") or ""
        if not b64:
            return {"note": "封面海报生成无产出，本步跳过"}
        ext = (first.get("mime") or "image/png").split("/")[-1] or "png"
        path = _save_b64(b64, ext, "poster")
        return {"poster": {"path": path}, "note": f"已生成封面海报衬底「{title}」"}

    # 画中画：挑一句重点字幕→按它生图→以画中画叠在那句出现的时刻（内容取自那句字幕·关联性强）
    def _pip_runner(project, spec, ctx):
        img = _gen_cfg("imageGen")
        if not img:
            return {"note": "未配置生图模型，画中画本步跳过"}
        cues = [c for c in (project.get("cues") or []) if str(c.get("text") or "").strip()]
        if not cues:
            return {"note": "没有字幕内容可配画面，画中画本步跳过"}
        pick_idx = 0
        if usable:  # 有对话模型就让它挑最值得配画面的一句；挑不出就用第一句兜底
            try:
                out = _digest._summarize(usable, studio.PICK_HIGHLIGHTS_SYS,
                                         studio.build_pick_highlights_user(cues, 1, 0), _status)
                picks = studio.parse_pick_highlights(out or "", len(cues), 1, 0)
                if picks and picks["images"]:
                    pick_idx = picks["images"][0]
            except Exception:  # noqa: BLE001 挑选失败退回第一句·不阻断本步
                pick_idx = 0
        cue = cues[min(pick_idx, len(cues) - 1)]
        text = str(cue.get("text") or "").strip()
        aspect = _aspect_of()
        prompt = studio.build_illustrate_prompt(text, aspect, "", model=img.get("model"))
        images, err = _studio_make_image({**img}, prompt, studio.COVER_SIZE.get(aspect, "1280x720"))
        if not images:
            return {"note": f"画中画配图生成失败（{err or '无产出'}），本步跳过"}
        first = images[0] if isinstance(images[0], dict) else {}
        b64 = first.get("b64") or ""
        if not b64:
            return {"note": "画中画配图生成无产出，本步跳过"}
        ext = (first.get("mime") or "image/png").split("/")[-1] or "png"
        path = _save_b64(b64, ext, "pip")
        t0 = float(cue.get("start", 0) or 0)
        dur = max(0.5, float(cue.get("end", 0) or 0) - t0)
        return {"overlays": [{"path": path, "s": 0, "e": dur, "t": t0,
                              "x": 0.62, "y": 0.05, "w": 0.34, "h": 0.34, "isImage": True}],
                "note": f"已为重点句「{text[:16]}」生成配图、以画中画叠在它出现的时刻"}

    runners = {"edit": _edit_runner, "subtitle": _subtitle_runner,
               "narration": _narration_runner, "bgm": _bgm_runner, "cover": _cover_runner, "pip": _pip_runner}

    spec = {"srcPaths": srcs, "durations": durations, "canvas": canvas}
    res = studio.run_one_click(spec, caps, runners, on_status=_status,
                               telemetry=telemetry, alignment=alignment)
    project, report = res["project"], res["report"]
    _emit({"type": "report", "report": report})

    if not out:
        _emit({"type": "result", "data": {"project": project, "report": report}})
        _emit({"type": "done"})
        return

    # 给了 outPath：顺带真跑合成导出、端到端出一版成片（降级红线：直通/自动剪辑草稿也要能导出）
    if not project.get("segments"):
        _emit({"type": "error", "error": "没有可导出的底轨片段（缺主素材时长），无法出片", "report": report})
        return
    norm_canvas = screencut.normalize_export_canvas(project.get("canvas"))
    # 降级红线：调用方没给画布也要能出片——从底轨主素材(source 0)的真实画面尺寸推一张画布，
    # 绝不因「没显式给画布」就硬失败（一键成片场景下前端未必带画布，基础导出必须始终可用）。
    if not norm_canvas:
        w0, h0 = screencut._probe_dims(screencut._ffmpeg_bin(), project["srcPaths"][0])
        if w0 > 0 and h0 > 0:
            norm_canvas = {"width": int(w0), "height": int(h0), "fit": "contain"}
    exp = screencut.export_composite(
        project["srcPaths"], out, project["segments"], project.get("overlays") or [],
        canvas=norm_canvas, audio_tracks=project.get("audios") or [],
        image_sources=project.get("imageSources") or [], poster_source=project.get("posterSource"),
        cues=project.get("cues") or None, cue_style=project.get("cueStyle"),
        output_effects=project.get("outputEffects") or None, on_status=_status)
    if not exp.get("ok"):
        _emit({"type": "error", "error": exp.get("message") or "一键成片导出失败",
               "reason": exp.get("reason"), "report": report})
        return
    _emit({"type": "result", "data": {
        "project": project, "report": report,
        "outPath": exp.get("outPath"), "exportReport": exp.get("report"),
    }})
    _emit({"type": "done"})


def _run_quick_op(op_name: str, verb: str, fail_msg: str, kwargs_from: "Callable | None" = None, extra_path: str = "", extra_path_msg: str = "") -> None:
    """录屏快捷加工共享骨架（2026-08-25 十六处理器归一·话术逐字保留）：stdin 读 {srcPath,outPath[,srtPath]} →
    校验（缺路径给中文人话）→ 调 screencut.<op_name>(src, out, **kwargs_from(req), on_status=) 边跑边报状态 →
    成功 result{outPath,report}+done / 失败 error{message,reason} 绝不产半截假文件。
    kwargs_from＝额外参数提取器（裁剪 headSec/tailSec、变速 speed、截帧 atSec；None＝无额外参数）。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import screencut

    src = str(req.get("srcPath") or "").strip()
    out = str(req.get("outPath") or "").strip()
    if not src:
        _emit({"type": "error", "error": f"缺少要{verb}的视频路径 srcPath"})
        return
    if not out:
        _emit({"type": "error", "error": "缺少输出路径 outPath"})
        return
    extra_path_val = ""
    if extra_path:
        extra_path_val = str(req.get(extra_path) or "").strip()
        if not extra_path_val:
            _emit({"type": "error", "error": extra_path_msg})
            return
    extra = dict(kwargs_from(req)) if kwargs_from else {}
    args = [src, out, extra_path_val] if extra_path else [src, out]

    def _status(t: str) -> None:
        _emit({"type": "status", "text": t})

    res = getattr(screencut, op_name)(*args, **extra, on_status=_status)
    if not res.get("ok"):
        _emit({"type": "error", "error": res.get("message") or fail_msg, "reason": res.get("reason")})
        return
    _emit({"type": "result", "data": {
        "outPath": res.get("outPath"),
        "report": res.get("report"),
    }})
    _emit({"type": "done"})



def cmd_studio_transcode(_args: argparse.Namespace) -> None:
    """录屏「转成 MP4」执行层：读 {srcPath,outPath}，调 screencut.transcode_to_mp4 真跑 ffmpeg
    把浏览器录出的 WebM 原样重编码成通吃各端的 MP4（不剪辑、不改内容），解决「PPT 插不进、发微信打不开」。
    ffmpeg 缺失/读不出/转换失败 → 各自诚实原因，绝不产半截假文件、绝不假装转过。"""
    _run_quick_op("transcode_to_mp4", "转换", "转换 MP4 失败")



def cmd_studio_gif(_args: argparse.Namespace) -> None:
    """录屏「转成 GIF」执行层：读 {srcPath,outPath}，调 screencut.video_to_gif 真跑 ffmpeg
    把短录屏降帧+缩宽+自适应调色板转成到处能自动循环播放的 GIF（贴进聊天/文档/工单即播、不用播放器）。
    ffmpeg 缺失/读不出/转换失败 → 各自诚实原因，绝不产半截假文件、绝不假装转过。"""
    _run_quick_op("video_to_gif", "转换", "转换 GIF 失败")



def _to_float(v, default: float = 0.0) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def cmd_studio_trim(_args: argparse.Namespace) -> None:
    """录屏「裁掉片头片尾」执行层：读 {srcPath,outPath,headSec,tailSec}，调 screencut.trim_head_tail
    真跑 ffmpeg 掐掉开头/结尾的秒数（帧级精确切、重编码成通吃各端的 MP4，不改画面内容）。
    ffmpeg 缺失/读不出/没什么可裁/裁完没画面/裁剪失败 → 各自诚实原因，绝不产空片、绝不假装裁过。"""
    _run_quick_op("trim_head_tail", "裁剪", "裁剪失败",
                  kwargs_from=lambda req: {"head_s": _to_float(req.get("headSec")), "tail_s": _to_float(req.get("tailSec"))})



def cmd_studio_speed(_args: argparse.Namespace) -> None:
    """录屏「变速快进/慢放」执行层：读 {srcPath,outPath,speed}，调 screencut.change_speed
    真跑 ffmpeg 按倍率变速（2×/4× 快进长教程、0.5× 慢放看细节；音频 atempo 同步变速且保持音调）。
    ffmpeg 缺失/读不出/倍率非法（≤0、=1 原速、超范围）/变速失败 → 各自诚实原因，绝不产原样没变的假成片。"""
    _run_quick_op("change_speed", "变速", "变速失败",
                  kwargs_from=lambda req: {"speed": _to_float(req.get("speed"), 1.0)})



def cmd_studio_frame(_args: argparse.Namespace) -> None:
    """录屏「截取封面图」执行层：读 {srcPath,outPath,atSec}，调 screencut.grab_frame
    真跑 ffmpeg 在指定秒处截一张静帧 PNG（原生分辨率无损、用作封面/缩略图/文档配图）。
    ffmpeg 缺失/读不出/时间点非法（负数、远超片长）/截取失败 → 各自诚实原因，绝不产空图、绝不假装截过。"""
    _run_quick_op("grab_frame", "截图", "截取封面图失败",
                  kwargs_from=lambda req: {"at_s": _to_float(req.get("atSec"), 0.0)})



def cmd_studio_compress(_args: argparse.Namespace) -> None:
    """录屏「压缩变小·方便分享」执行层：读 {srcPath,outPath}，调 screencut.compress_for_share
    真跑 ffmpeg 缩到 ≤1280 宽 + 提高压缩率重编码成小得多的 MP4（专治屏幕录像太大发不出去；和「转成 MP4」两回事）。
    ffmpeg 缺失/读不出/压缩失败 → 各自诚实原因，绝不产半截假文件、绝不假装压过。零配置、一键。"""
    _run_quick_op("compress_for_share", "压缩", "压缩视频失败")



def cmd_studio_storyboard(_args: argparse.Namespace) -> None:
    """录屏「视频概览图」执行层：读 {srcPath,outPath}，调 screencut.make_storyboard
    真跑 ffmpeg 把整段录像等距抽 9 帧（3×3）拼成一张缩略图墙 PNG（贴进文档/工单一眼看懂全片；和「截取封面图」两回事）。
    ffmpeg 缺失/读不出/拼图失败 → 各自诚实原因，绝不产半张空图、绝不假装拼过。零配置、一键。"""
    _run_quick_op("make_storyboard", "生成概览图", "生成概览图失败")



def cmd_studio_fade(_args: argparse.Namespace) -> None:
    """录屏「首尾淡入淡出」执行层：读 {srcPath,outPath}，调 screencut.fade_edges
    真跑 ffmpeg 给片头从黑场淡入、片尾淡出到黑场（有声音则声音一起淡入淡出）——分享录屏时别硬切、加一点淡化更像成片。
    片子太短放不下两段淡化就自动缩短淡化时长并如实报 fade_s（绝不硬叠成全黑、绝不谎报）。ffmpeg 缺失/读不出/重编码失败 → 各自诚实原因。零配置、一键。"""
    _run_quick_op("fade_edges", "加淡入淡出", "加淡入淡出失败")



def cmd_studio_autocrop(_args: argparse.Namespace) -> None:
    """录屏「去黑边」执行层：读 {srcPath,outPath}，调 screencut.autocrop_video
    真跑 ffmpeg cropdetect 自动认出四周均匀黑边（录竖屏手机源摊在横屏画布上 / 某个窗口带黑底 / 录制区域含黑填充时最常见），
    把黑边裁掉、只留有画面的那块重新导出。声音原样保留。诚实红线：① 压根没黑边就没什么可裁、如实报 no_bars 错误
    （不重编码一份和原片几乎一样的文件假装裁过）；② 只裁四周均匀黑边、绝不裁进画面内容。
    ffmpeg 缺失/读不出/检测不到/编码失败 → 各自诚实原因。零配置、一键。"""
    _run_quick_op("autocrop_video", "去黑边", "去黑边失败")



def cmd_studio_vertical(_args: argparse.Namespace) -> None:
    """录屏「转竖屏」执行层：读 {srcPath,outPath}，调 screencut.make_vertical_video
    把横屏录像一键转成 9:16 手机竖屏（发抖音/视频号/小红书竖屏短视频专用）：画面居中按宽铺满、上下留白处拿同一画面放大模糊铺底，
    不留黑边、不变形、不裁掉内容。声音原样保留。诚实红线：① 源本就是竖屏（高 > 宽）就无需再转、如实报 already_vertical 错误
    （不重编码一份几乎一样的文件假装转过）；② 只按 9:16 重排、前景等比缩放绝不拉伸变形。ffmpeg 缺失/读不出/编码失败 → 各自诚实原因。零配置、一键。"""
    _run_quick_op("make_vertical_video", "转竖屏", "转竖屏失败")



def cmd_studio_progress(_args: argparse.Namespace) -> None:
    """录屏「加进度条」执行层：读 {srcPath,outPath}，调 screencut.make_progress_video
    给一段录像在最底部压一条随播放从左往右填满的细进度条（录教程/演示时观众一眼知道还剩多少、不至于半路弃看）：
    品牌蓝进度 + 半透明底轨，drawbox 逐帧按 t/总时长长条。画面尺寸、内容、声音一律不动。零配置、一键。
    诚实红线：ffmpeg 缺失/读不出时长或尺寸/编码失败 → 各自诚实原因，绝不产一个没有进度条的假成品。"""
    _run_quick_op("make_progress_video", "加进度条", "加进度条失败")



def cmd_studio_beautify(_args: argparse.Namespace) -> None:
    """录屏「美化衬底」执行层：读 {srcPath,outPath}，调 screencut.make_beautify_video
    把一段生录像裱进柔和深色衬底、四周留出边距，像张演示卡一样精致（发朋友圈/贴进 PPT 更好看）：
    内容按原比例缩进居中、四周补一圈柔和深色衬底。成片尺寸不变、内容不裁切、不变形。零配置、一键。
    诚实红线：ffmpeg 缺失/读不出时长或尺寸/编码失败 → 各自诚实原因，绝不产一个没美化过的假成品。"""
    _run_quick_op("make_beautify_video", "美化", "美化失败")



def cmd_studio_freeze(_args: argparse.Namespace) -> None:
    """录屏「定格结尾」执行层：读 {srcPath,outPath}，调 screencut.make_freeze_video
    在片尾把最后一帧克隆着多停几秒，让观众把最终结果看清、来得及截图（录教程/演示的收尾标配）。
    只在片尾加时长，画面尺寸、内容、前面每一帧一律不动；有声音就补等长静音免得音画错位。零配置、一键。
    诚实红线：ffmpeg 缺失/读不出时长或尺寸/编码失败 → 各自诚实原因，绝不产一个没定格过的假成品。"""
    _run_quick_op("make_freeze_video", "定格结尾", "定格结尾失败")



def cmd_studio_boomerang(_args: argparse.Namespace) -> None:
    """录屏「来回循环」执行层：读 {srcPath,outPath}，调 screencut.make_boomerang_video
    把录像正放一遍、再倒放一遍拼成来回循环短片（像 boomerang），网页/朋友圈自动循环播放时不会有硬跳接缝。
    成片一律无声（倒放的声音没意义）、尺寸不变、时长≈2×源。倒放要缓存整段进内存，故只对短录像开放（超上限如实拒）。零配置、一键。
    诚实红线：ffmpeg 缺失/读不出时长或尺寸/太长/编码失败 → 各自诚实原因，绝不产一个没循环过的假成品。"""
    _run_quick_op("make_boomerang_video", "做来回循环", "来回循环失败")



def cmd_studio_sharpen(_args: argparse.Namespace) -> None:
    """录屏「锐化增清」执行层：读 {srcPath,outPath}，调 screencut.make_sharpen_video
    给偏软/被压过的录像做适度锐化（unsharp），让文字、边缘更清晰（教程、演示的可读性利器）。
    逐帧滤镜、不缓存整段，任意时长都能做（没有「太长」这道闸）。画面尺寸不变、声音原样保留。零配置、一键。
    诚实红线：ffmpeg 缺失/读不出尺寸/编码失败 → 各自诚实原因，绝不产一个没锐化过的假成品。"""
    _run_quick_op("make_sharpen_video", "锐化增清", "锐化增清失败")



def cmd_studio_burn(_args: argparse.Namespace) -> None:
    """录屏「把字幕烧进视频」执行层：读 {srcPath,outPath,srtPath}，调 screencut.burn_subtitles
    真跑 ffmpeg 的 subtitles(libass) 滤镜，把 SRT 逐句硬烧进画面，出一份带永久字幕的成片
    （分享到没字幕支持的平台、转发给别人也一直带字，录完屏一键成带硬字幕的成品）。
    诚实红线：ffmpeg 缺失/字幕为空/读不出时长尺寸/编码失败 → 各自诚实原因，绝不产一个没烧上字幕的假成品。"""
    _run_quick_op("burn_subtitles", "烧字幕", "把字幕烧进视频失败",
                  extra_path="srtPath", extra_path_msg="缺少字幕文件路径 srtPath")



def cmd_studio_autosub(_args: argparse.Namespace) -> None:
    """录屏一键字幕（自动转字幕 → 在时间线上生成可编辑的字幕轨）执行层：读 {srcPath,asrGen:{baseURL,apiKey,model},format?}。
    抽音频 → 火山逐句识别（recognize_with_timing）→ 排版成**带时间轴的逐句字幕（cues）**，回给剪辑台在视频轨下方生成
    可逐句编辑的字幕轨（用户可改字 / 改样式 / 拖动 / 导出时再随片一起烧）。单次上传、服务端一条龙，绝不让用户二次选文件。
    诚实红线：没配可出逐句时间轴的识别（目前只火山方舟豆包）→ 如实报错；只识别出整段文字但没有逐句时间轴 →
      绝不瞎编时间轴，把识别到的整段文字（transcript）如实带回，让用户手动切分后再用。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    src = str(req.get("srcPath") or "").strip()
    if not src:
        _emit({"type": "error", "error": "缺少要生成字幕的视频路径 srcPath"})
        return
    # 额外视频（用户没在轨道上选中某段时，前端把时间线上其余视频——含画中画——一并传来）：
    #   与主视频一起抽音**混合**成一路交识别，讲解声一定在里头。只收非空字符串路径，缺省空表＝只识别主视频。
    extra_srcs = [str(p).strip() for p in (req.get("extraPaths") or []) if str(p or "").strip()]
    cfg = req.get("asrGen") if isinstance(req.get("asrGen"), dict) else {}
    base_url = (cfg or {}).get("baseURL")
    model = (cfg or {}).get("model")
    if not base_url or not model:
        _emit({"type": "error", "error": "当前没有配置语音识别模型（如火山方舟豆包），无法把这段录像自动转成字幕"})
        return
    from . import screencut
    from . import volcvoice as _volc

    if not _volc.is_volces(base_url):
        _emit({"type": "error", "error": "该服务商的语音识别还没接入（目前只接火山方舟豆包）；无法自动生成带时间轴的字幕"})
        return
    fmt = str(req.get("format") or "wav").strip() or "wav"

    def _transcribe(wav_path: str):
        with open(wav_path, "rb") as f:
            audio_b64 = base64.b64encode(f.read()).decode("ascii")
        return _volc.recognize_with_timing(base_url, cfg.get("apiKey"), model, audio_b64, fmt=fmt)

    def _status(t: str) -> None:
        _emit({"type": "status", "text": t})

    # 2.8 视觉纠错（§7.3.3 Z3）：给了画面帧描述 frames + 对话模型 providers，就用画面里的屏幕文字 / 专有名词
    #   纠正语音识别的同音词 / 术语；逐行对应、对不上退原文、绝不错位。没画面 / 没模型 → correct_fn=None，只走语音识别半边（§9.1）。
    correct_fn = _build_subtitle_correct_fn(req)

    res = screencut.autosub_cues(src, transcribe_fn=_transcribe, correct_fn=correct_fn, on_status=_status, extra_srcs=extra_srcs,
                                 mix_spec=req.get("mixSpec") or None)
    if not res.get("ok"):
        payload = {"type": "error", "error": res.get("message") or "自动生成字幕失败", "reason": res.get("reason")}
        if res.get("transcript"):
            payload["transcript"] = res["transcript"]  # 只识别出整段文字没时间轴时，把文字如实带回让用户手动切分后再用
        _emit(payload)
        return
    # 只把剪辑台建字幕轨用得上的字段（起止毫秒 + 文字 + 已排版的分行）带回，绝不夹带内部排版细节
    cues_out = []
    for c in (res.get("cues") or []):
        item = {"start": int(c.get("start") or 0), "end": int(c.get("end") or 0), "text": str(c.get("text") or "")}
        if isinstance(c.get("lines"), list):
            item["lines"] = [str(x) for x in c["lines"]]
        cues_out.append(item)
    data = {"cues": cues_out, "transcript": res.get("transcript") or ""}
    if res.get("corrected"):
        data["corrected"] = int(res["corrected"])
    # 口头禅/语气词剪切段（用户 2026-07-19：一键智能剪辑自动去口头禅）——与字幕同一次识别顺带产出，
    # 整句都是「嗯嗯啊啊/那个」这类语气词的识别段折成 cut 决策（毫秒·源时间），前端并入剪辑清单一并应用。
    from . import studio as _st_filler
    total_hint = max((c["end"] for c in cues_out), default=0)
    data["filler_cuts"] = _st_filler.filler_auto_edl(cues_out, total_hint).get("segments", [])
    _emit({"type": "result", "data": data})
    _emit({"type": "done"})


def cmd_studio_textvideo(_args: argparse.Namespace) -> None:
    """4.2 图文成片：读 {text, imageGen?, voiceGen?, canvas?, outPath?, title?}。
    文章 → 分镜（纯核 plan_text_video_scenes·每镜从标点收尾绝不以标点开头）→ 逐镜配图（imageGen·可缺）/
    逐镜配音（voiceGen·可缺）→ text_video_project 装配 → 给 outPath 则真跑 export_composite 出片。
    单镜配图/配音失败只少那一镜的媒体（字幕照在、如实记 report），绝不连累整片；一张图都产不出 → 诚实报错不产假片。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import studio
    from . import screencut
    from . import tts as _tts
    import tempfile

    text = str(req.get("text") or "").strip()
    if not text:
        _emit({"type": "error", "error": "没有要成片的文字（text 为空）"})
        return
    scenes = studio.plan_text_video_scenes(text)
    if not scenes:
        _emit({"type": "error", "error": "没能从这段文字里断出分镜，请检查内容后重试"})
        return

    image = req.get("imageGen") if isinstance(req.get("imageGen"), dict) and req["imageGen"].get("baseURL") and req["imageGen"].get("model") else {}
    voice = req.get("voiceGen") if isinstance(req.get("voiceGen"), dict) and req["voiceGen"].get("baseURL") and req["voiceGen"].get("model") else {}
    canvas = req.get("canvas") if isinstance(req.get("canvas"), dict) else {"width": 1280, "height": 720, "fit": "contain"}
    try:
        aspect = "9:16" if int(canvas.get("height", 0)) > int(canvas.get("width", 0)) else "16:9"
    except (TypeError, ValueError):
        aspect = "16:9"
    out = str(req.get("outPath") or "").strip()

    def _status(t: str) -> None:
        _emit({"type": "status", "text": t})

    gen_tmp = tempfile.mkdtemp(prefix="owl-textvideo-")
    atexit.register(lambda: shutil.rmtree(gen_tmp, ignore_errors=True))  # ★同上：进程退出即清临时目录，不再只增不减
    report: list = []

    def _save(b64: str, ext: str, name: str) -> str:
        path = os.path.join(gen_tmp, f"{name}.{ext or 'bin'}")
        with open(path, "wb") as f:
            f.write(base64.b64decode(b64))
        return path

    for i, sc in enumerate(scenes):
        stext = sc["text"]
        if image:
            _status(f"正在为第 {i + 1}/{len(scenes)} 镜配图…")
            try:
                images, err = _studio_make_image({**image}, studio.build_illustrate_prompt(stext, aspect, "", model=image.get("model")),
                                                 studio.COVER_SIZE.get(aspect, "1280x720"),
                                                 brand_logo=False, brand_watermark=False)
                first = images[0] if images else {}
                b64 = first.get("b64") if isinstance(first, dict) else ""
                if b64:
                    ext = (first.get("mime") or "image/png").split("/")[-1] or "png"
                    sc["image"] = _save(b64, ext, f"scene{i}")
                    report.append({"scene": i, "ok": True, "kind": "image", "note": "配图完成"})
                else:
                    report.append({"scene": i, "ok": False, "kind": "image", "note": f"配图失败（{err or '无产出'}）·此镜只有字幕"})
            except Exception as e:  # noqa: BLE001 单镜失败不连累整片
                report.append({"scene": i, "ok": False, "kind": "image", "note": f"配图出错（{str(e)[:80]}）·此镜只有字幕"})
        if voice:
            _status(f"正在为第 {i + 1}/{len(scenes)} 镜配音…")
            try:
                audio = _tts.generate_speech(voice["baseURL"], voice.get("apiKey"), voice["model"], stext)
                if audio and audio.get("b64"):
                    sc["voice"] = _save(audio["b64"], audio.get("ext") or "mp3", f"voice{i}")
                    report.append({"scene": i, "ok": True, "kind": "voice", "note": "配音完成"})
                else:
                    report.append({"scene": i, "ok": False, "kind": "voice", "note": "配音无产出·此镜静默"})
            except Exception as e:  # noqa: BLE001
                report.append({"scene": i, "ok": False, "kind": "voice", "note": f"配音出错（{str(e)[:80]}）·此镜静默"})

    project = studio.text_video_project(scenes)
    if not project["segments"]:
        _emit({"type": "error", "error": "一张配图都没生成（未配置生图模型或全部失败），无法出片——可先在「模型 → 生图」里配好再试", "report": report})
        return
    data: dict = {"project": project, "report": report}
    if out:
        _status("正在合成成片…")
        exp = screencut.export_composite(
            project["srcPaths"], out, project["segments"], project.get("overlays") or [],
            canvas=screencut.normalize_export_canvas(canvas) or {"width": 1280, "height": 720, "fit": "contain"},
            audio_tracks=project.get("audios") or [],
            image_sources=project.get("imageSources") or [],
            cues=project.get("cues") or None, cue_style=project.get("cueStyle"),
            on_status=_status)
        if not exp.get("ok"):
            _emit({"type": "error", "error": exp.get("message") or "图文成片导出失败", "reason": exp.get("reason"), "report": report})
            return
        data["outPath"] = exp.get("outPath")
        data["exportReport"] = exp.get("report")
    _emit({"type": "result", "data": data})
    _emit({"type": "done"})


def cmd_studio_pick_highlights(_args: argparse.Namespace) -> None:
    """重点句挑选（用户 2026-07-19：重要的内容自动配图、关键内容自动生成视频作画中画）：
    读 {cues:[{start,end,text}], wantImages?, wantVideos?, providers} → 对话模型挑出最值得配画面的字幕句编号。
    没配对话模型 / 模型失败 / 解析不出 → 诚实 error（前端跳过这一步、绝不编造挑选结果）。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import digest
    from . import studio

    cues = [c for c in (req.get("cues") or []) if isinstance(c, dict) and str(c.get("text") or "").strip()]
    if not cues:
        _emit({"type": "error", "error": "没有可挑选的字幕句（cues 为空）"})
        return
    try:
        want_images = max(0, int(req.get("wantImages", 3)))
        want_videos = max(0, int(req.get("wantVideos", 1)))
    except (TypeError, ValueError):
        want_images, want_videos = 3, 1
    usable = [p for p in (req.get("providers") or []) if p.get("baseURL") and p.get("model")]
    if not usable:
        _emit({"type": "error", "error": "挑选重点句需要配置对话大模型——请到「模型」里配一个"})
        return

    def _status(t: str) -> None:
        _emit({"type": "status", "text": t})

    user = studio.build_pick_highlights_user(cues, want_images, want_videos)
    try:
        out = digest._summarize(usable, studio.PICK_HIGHLIGHTS_SYS, user, _status)
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": f"挑选重点句失败（{str(e)[:120]}）"})
        return
    picks = studio.parse_pick_highlights(out or "", len(cues), want_images, want_videos)
    if picks is None:
        _emit({"type": "error", "error": "模型没给出合法的挑选结果，已跳过自动配图/配视频（字幕与剪辑不受影响）"})
        return
    _emit({"type": "result", "data": picks})
    _emit({"type": "done"})

# ── 猴子补丁契约调度（2026-08-22 拆分收口）：本族的生图/成图接缝，测试与上层一贯在 cli.* 上打补丁——
#   搬动后若按模块全局直绑，补丁会失效（打在了 cli 上、本模块看不到）。以下同名调度器在**调用时**经 cli 读取，
#   未打补丁时回落本模块真身——与搬动前行为逐字节一致。 ──
_studio_make_image_impl = _studio_make_image  # 真身留档（本名下方被调度器接管）


def _studio_make_image(*args, **kwargs):  # noqa: F811
    from . import cli as _cli

    fn = getattr(_cli, "_studio_make_image", None)
    if fn is not None and fn is not _studio_make_image and fn is not _studio_make_image_impl:
        return fn(*args, **kwargs)  # 打了补丁 → 走补丁（参数原样透传·绝不自作主张补默认）
    return _studio_make_image_impl(*args, **kwargs)
