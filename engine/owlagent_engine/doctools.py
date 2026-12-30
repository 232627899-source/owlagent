# -*- coding: utf-8 -*-
"""文档工具族（2026-08-23 从 tools.py 等价拆出·方案 4.10/7.7 第七族）：
make_document（主力·markdown→docx/xlsx/pdf 分卷不丢内容）/organize_chat_records（微信记录整理）/
organize_materials（资料归集）/make_knowledge_base_doc（十万字知识库 Word）/split·merge·transform_document
（拆/合/批量转换，文件夹批量走同族 _batch_transform_folder）。
★ 状态口径：族内对 tools.py 可变全局/共享函数/登记表的读取一律经 `_t.`（from . import tools）运行期读取——
  上传登记表 _UPLOADED_FILES/_UPLOADED_PDFS、分卷上限 _VOL_LIMIT、任务状态/事件等 setter 全在 tools.py 一处，
  本模块永远读到最新值（测试 mock 钉 tools.X 的缝同样穿透）。tools.py 尾部原样再导出（注册表/调用面不变）。
"""
import base64
import json
import re

from . import fsafety  # noqa: F401  路径安全护栏（读文件夹/落盘走同一安全闸）
from . import tools as _t  # 运行期读 tools 的可变全局/共享函数（见模块 docstring）

# —— T144·成品正文回挂（外部通道「把刚才那份 Word 做成 PPT」用）——
# 外部通道/定时任务里 allow_fs_read 恒 false（安全红线不动），模型手上没有 read_file，看不见自己刚做的文件正文。
# 这里在**出文件的同一处**把已经在手里的成品正文（去 Markdown 记号）随文件事件带出去，后端落进通道记录、
# 下一轮回挂给模型。缺省**不设上限**（铁律 0：绝不给「不限产出」凭空加新上限）；
# 只有显式配了 OWLAGENT_PRODUCT_TEXT_PREVIEW>0 才封顶并标 text_truncated（后端据此改走读盘抽全文，拿到的更多）。
_PREVIEW_ENV = "OWLAGENT_PRODUCT_TEXT_PREVIEW"


def _preview_cap() -> int:
    """成品正文预览的字数上限：环境变量可配，缺省 0＝全文不设限。解析失败一律当 0（绝不因配歪了砍字）。"""
    import os as _os

    try:
        n = int((_os.environ.get(_PREVIEW_ENV) or "").strip() or "0")
    except ValueError:
        n = 0
    return n if n > 0 else 0


def _plain_preview(md: str) -> str:
    """Markdown 成品正文 → 去记号纯文本（给下一轮模型当「这份文件写了什么」看，不是排版）。绝不删实义字。"""
    t = (md or "").replace("\r\n", "\n").replace("\r", "\n")
    t = re.sub(r"^```.*$", "", t, flags=re.M)                       # 代码围栏行
    t = re.sub(r"^\s{0,3}#{1,6}\s*", "", t, flags=re.M)             # 标题记号
    t = re.sub(r"^\s{0,3}>\s?", "", t, flags=re.M)                  # 引用记号
    t = re.sub(r"^\s{0,3}([-*+]|\d+\.)\s+", "", t, flags=re.M)      # 列表记号
    t = re.sub(r"^\s*\|?[\s:|-]{3,}\|?\s*$", "", t, flags=re.M)     # 表格分隔行
    t = re.sub(r"^\s*\|\s*|\s*\|\s*$", "", t, flags=re.M)           # 表格首尾竖线
    t = t.replace("|", " ")                                          # 表格内竖线 → 空格（单元格文字全留）
    t = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", t)                       # 图片
    t = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", t)                   # 链接留文字
    t = re.sub(r"\*\*([^*]+)\*\*", r"\1", t)
    t = re.sub(r"~~([^~]+)~~", r"\1", t)
    t = re.sub(r"`([^`]+)`", r"\1", t)
    t = re.sub(r"(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)", r"\1", t)
    t = re.sub(r"\n{3,}", "\n\n", t)
    return t.strip()


def _attach_preview(ev: dict, body) -> dict:
    """给文件事件挂上成品正文（去记号）。body 为空＝不挂（老路逐字节不变）。

    字段名用 text_truncated 而非裸 truncated：文件事件在 agent 里是 `yield {"type": "file", **ev}` 整体摊平，
    裸 truncated 会与「本次输出被截断」那套状态撞名。后端 ChannelMessage 侧对应 extractedTruncated。
    """
    if not (body or "").strip():
        return ev
    txt = _plain_preview(body)
    if not txt:
        return ev
    cap = _preview_cap()
    if cap and len(txt) > cap:
        ev["text_preview"] = txt[:cap]
        ev["text_truncated"] = True     # 后端据此走「读盘抽全文」，绝不让用户少看一个字
    else:
        ev["text_preview"] = txt
    return ev


def _split_markdown_volumes(content: str, limit: int = _t._VOL_LIMIT) -> list:
    """把超长 Markdown 切成多卷，每卷不超过 limit 字。

    **只在行边界切，绝不切断一行、绝不丢一个字**（合"绝不丢字"铁律）；并尽量切在章节标题（# 开头）或空行处，
    让分卷落在自然段落边界上。极端无换行的超长单行也会硬切成不超限的块（仍不丢字）。不超长 → 原样单元素返回。
    """
    if len(content) <= limit:
        return [content]
    out: list = []
    cur: list = []
    cur_len = 0
    soft = int(limit * 0.7)  # 过了七成就允许在下一个标题/空行处自然收卷

    def _flush():
        nonlocal cur, cur_len
        if cur:
            t = "\n".join(cur).strip("\n")
            if t:
                out.append(t)
        cur = []
        cur_len = 0

    for ln in content.split("\n"):
        # 单行本身就超限（极少见的无换行大段）→ 先硬切成不超限的块，一个字都不丢
        while len(ln) + 1 > limit:
            _flush()
            out.append(ln[:limit])
            ln = ln[limit:]
        add = len(ln) + 1
        is_break = ln.lstrip().startswith("#") or ln.strip() == ""
        if cur and (cur_len + add > limit or (cur_len >= soft and is_break)):
            _flush()
        cur.append(ln)
        cur_len += add
    _flush()
    return out or [content]


def _int_arg(args, *names) -> int:
    """从参数里取一个非负整数（T125·驼峰/下划线都认，解析不了一律 0＝没给）。"""
    for k in names:
        v = (args or {}).get(k)
        if v in (None, ""):
            continue
        try:
            n = int(str(v).strip())
        except (TypeError, ValueError):
            continue
        if n > 0:
            return n
    return 0


def _save_draft_for_continue(name: str, content: str) -> str:
    """把当前成稿落到受管根，供下一轮 write_file(append=true) **接着往同一份里续写**（T125）。

    落盘失败一律返回 ""（只影响「能不能给出续写路径」，绝不因此拒绝交付已经做好的文件——铁律 0）。
    ★绝不丢字：同名文件已在、且它的内容**不在**这份新成稿里（＝不是上一轮那份的延续，是别人的文件）时，
      一律另起编号写旁边，绝不覆盖别人的东西。
    """
    try:
        safe = re.sub(r"[\\/:*?\"<>|\s]+", "_", (name or "成稿").strip())[:60] or "成稿"
        text = content or ""
        for i in range(1, 20):
            fname = "成稿-%s.md" % safe if i == 1 else "成稿-%s-%d.md" % (safe, i)
            p = fsafety.resolve_in_root(fname)
            if p.exists():
                try:
                    old = p.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    continue
                if old.strip() and old.strip() not in text:
                    continue  # 别人的文件（或已被改写过）→ 换个号写旁边，绝不覆盖
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text, encoding="utf-8")
            return p.name
        return ""
    except Exception:  # noqa: BLE001 落盘只为「能续写得更省事」加分，失败绝不挡出稿
        return ""


# 纯文本文件（2026-09-25·自检 F-18：给 AI 用的规格、配置、提示词都要纯文本交付；没开写文件的会话此前只能出 Office / PDF）
_TEXT_FMT_ALIAS = {"markdown": "md", "text": "txt", "纯文本": "txt", "yml": "yaml"}
_TEXT_KIND = {"md": "Markdown", "txt": "纯文本", "json": "JSON", "yaml": "YAML", "csv": "CSV"}
_TEXT_MIME = {"md": "text/markdown", "txt": "text/plain", "json": "application/json", "yaml": "application/x-yaml", "csv": "text/csv"}


def _unfence(s):
    """整段被包在一对 ``` 代码围栏里（模型常这么交 json / yaml）→ 只取围栏里的内容；别的原样。"""
    m = re.match(r"^\s*```[\w.+-]*[ \t]*\n(.*?)\n\s*```\s*$", s or "", re.S)
    return m.group(1) if m else s


def _text_format_error(fmt, body):
    """json 先核对格式：不合法就不出文件、如实说哪一行哪一列（交一份打不开的配置比不交更糟）。
    其余格式原样存、不核对（YAML 也不核：引擎依赖里没有它的解析库，为一次核对加新依赖不值）。"""
    if fmt == "json":
        try:
            json.loads(body)
        except ValueError as e:
            return ("content 不是合法的 JSON（第 %s 行第 %s 列：%s），这次没生成文件——修好后再调一次；只要普通文字就用 format=txt。"
                    % (getattr(e, "lineno", "?"), getattr(e, "colno", "?"), getattr(e, "msg", e)))
    return ""


_DRY_FMT_CN = {"docx": "Word 文档", "xlsx": "Excel 表格", "pptx": "PPT", "pdf": "PDF"}


def _make_document_dry_run(fmt, name, content, with_images, save_to, style):
    """出文件试运行（2026-09-28 本机自检 F-22：做 PPT 默认每页配一张生成背景图、按生图模型计费，事先却看不到要生成几张）：
    只核对做成什么、多少字；PPT 另按大纲数内容页、要配几张图、用哪个生图模型（与真做时 ppt_assets.generate_all 同一个数法：
    封面一张 + 每个不同标题的内容页一张、封顶 MAX_ILLUS）。不生成文件、不配图、不花钱。"""
    lines = ["【试运行·出文件】只核对了会做成什么样，没生成文件、没配图、一分钱没花。",
             "会做成：%s《%s》，正文约 %d 字" % (_DRY_FMT_CN.get(fmt, fmt), name, len(content))]
    if fmt == "pptx":
        from . import ppt_assets

        try:
            from .docgen import _title_and_body
            from .pptxlayout import _parse_outline

            _tt, _md = _title_and_body(name, content)
            titles = [str(pg.get("title") or "") for pg in _parse_outline(_tt, _md).get("pages", [])]
        except Exception:  # noqa: BLE001 数不出来就不报页数（真做照常）
            titles = None
        if titles is not None:
            lines.append("内容页约 %d 页（另加封面、目录、结尾；要点多的页真做时还会自动拆页）" % len(titles))
        if not with_images:
            lines.append("配图：关（with_images=false）——用纯排版背景，不花钱")
        elif not ppt_assets.available():
            lines.append("配图：现在没有可用的生图模型，真做时用纯排版背景，不花钱")
        else:
            n = (1 + min(len({t for t in titles if t.strip()}), ppt_assets.MAX_ILLUS)) if titles is not None else 0
            model = str((_t._IMAGE_GEN or {}).get("model") or "") or "（没记型号）"
            lines.append(("配图：开（默认）——真做时会生成约 %d 张背景图（封面一张、每个不同标题的内容页一张）" % n if n
                          else "配图：开（默认）——真做时封面一张、每个内容页一张背景图")
                         + "，用生图模型「%s」、按它的价格计费；不想花这份钱就带 with_images=false（纯排版背景）" % model)
        if style:
            lines.append("风格：" + style[:60])
    if save_to:
        lines.append("存到：%s（真做时由系统在本机落到这个位置；落不了就只给下载卡片）" % save_to)
    return "\n".join(lines)


def tool_make_document(args):
    """生成可下载文档（Word/.docx、Excel/.xlsx、PPT/.pptx、PDF/.pdf）：把 Markdown 成品内容转成真文件字节。

    返回 dict：{"text": 给模型的回执, "side": {"file": {...含 b64 的文件事件...}}}；
    run_tool 会把 side 透出，循环据此发 file 事件给后端落盘 + 前端出下载卡片（绝不把 b64 回灌给模型）。
    """
    fmt = (args.get("format") or "docx").lower()
    if fmt in ("excel", "xls", "spreadsheet", "表格"):
        fmt = "xlsx"
    if fmt in ("word", "doc"):
        fmt = "docx"
    if fmt in ("ppt", "powerpoint", "presentation", "幻灯片", "演示文稿"):
        fmt = "pptx"
    fmt = _TEXT_FMT_ALIAS.get(fmt, fmt)  # 纯文本类（md / txt / json / yaml / csv·2026-09-25 自检 F-18）
    # 用户当前明确要的格式最高优先（用户 2026-06-15 亲遇：做PPT的内容被交给做Word的工具→做成了Word）：
    # 模型若把格式选错（该 pptx 却给了 docx，或漏给 format 被默认成 docx），按用户原话强制纠正回来。
    #   2026-09-27 两份自检 F-01：回执原样引用命中的那句原话；被纠正过一次、又照原格式再调＝模型核对过那句不是在要这个格式
    #   （只是举例、说以前的事）→ 按它的来，不再叫它去问用户（原先「先跟用户确认」＝每次误判都多打断用户一次）。
    _fmt_forced = ""
    _hint = _t._USER_FORMAT_HINT
    _hn = getattr(_t, "_USER_FORMAT_HINT_NOTE", None) or {}
    _q = "「%s」" % _hn["quote"] if _hn.get("quote") else ""
    if _hint and _hint != fmt and fmt in (_hn.get("corrected_from") or ()):
        _fmt_forced = "（用户原话%s提到 %s，你核对后第二次仍给 %s——已按 %s 出）" % (_q, _hint, fmt, fmt)
    elif _hint and _hint != fmt:
        import sys as _sys

        print("[make_document] 模型选了 format=%s，但用户当前明确要 %s → 按用户要求强制纠正" % (fmt, _hint), file=_sys.stderr, flush=True)
        _fmt_forced = ("（注意：你给的 format=%s，但用户原话%s要的是 %s——已按用户要求强制纠正；若那句其实不是在要 %s"
                       "（只是举例、说以前的事），照原来的 format=%s 再调一次就按 %s 出，不用去问用户）" % (fmt, _q, _hint, _hint, fmt, fmt))
        try:
            if not _t.is_dry_run(args):  # 试运行不记这本账（2026-09-28）：不然下一次真调会被当成「核对过、第二次仍给」
                _hn.setdefault("corrected_from", set()).add(fmt)
        except Exception:  # noqa: BLE001 记不下只是少了「第二次照它的来」，纠正本身照做
            pass
        fmt = _hint
    # 表格类标题的格式哨兵（用户 2026-08-03「我没让做PPT呀」后续·双保险）：标题是登记/统计/清单/看板/台账
    #   这类**表格**，模型却给了 pptx（演示版式不是表格）且用户没明确要 PPT → 回执提醒该用 xlsx（软提醒不硬改）。
    _tabular_note = ""
    _forbid_note = ""    # T121·禁用表达读回核对（文档成稿同吃 prompt 那一份真源）
    _outline_note = ""   # T121·「整理成 Word」却给了目录/清单形态的软提醒
    _deliver_note = ""   # T127·交付偏好首次提示（只在后端说这是第一次时才附）
    title = (args.get("title") or "").strip()
    content = args.get("content") or args.get("markdown") or ""
    save_to = (args.get("save_to") or "").strip()  # 用户要求的保存位置（如"桌面"）；由后端在本机落地
    style = (args.get("style") or "").strip()  # 用户指定的整体风格（PPT 用）；空＝默认深蓝科技
    # 是否给 PPT 配生图背景：默认开；用户明确要"纯色/简洁/不配图/快一点"时模型置 false。
    with_images = args.get("with_images")
    if with_images is None:
        with_images = args.get("images")
    with_images = True if with_images is None else bool(with_images)
    use_logo = bool(args.get("logo"))  # 用户上传了 LOGO 且要"用我的品牌色/放LOGO"时，模型置 true
    # 超长成稿免回灌（用户"不限字数"铁律 + 篇㉖"N字成稿就分多次滚动写到够"）：
    # 模型用 write_file(append) 把十万/几十万字一段段滚到一个文件里，再用 source_path 指它来出文档——
    # 这样 content 留空、全文不必再经模型回传一遍（绝不缩水）。注意：source_path 必须指【你自己整理/写好的成稿文件】，
    # 不是直接指用户上传的原始附件（那会重蹈"原文照搬成流水账"的覆辙）。
    # ★T125 字数/页数目标（2026-09-05）：模型自己填的最权威；没填就取本轮从用户原话/交付口径记忆注进来的
    #   同源值（cli_chat.run_chat_payload 一处注入）。驼峰宽容与本文件 :461/:634 现有解析同款。
    target_words = _int_arg(args, "target_words", "targetWords") or _t.word_target()
    target_pages = _int_arg(args, "target_pages", "targetPages") or _t.page_target()
    source_path = (args.get("source_path") or args.get("from_file") or "").strip()
    if not (content or "").strip() and source_path:
        try:
            sf = fsafety.resolve_in_root(source_path)  # 硬护栏：越界 / 敏感 → 拒
        except fsafety.SafetyError as e:
            return str(e)
        if (not sf.exists()) or sf.is_dir():
            return f"source_path 指的文件不存在、或那是个文件夹：{source_path}"
        try:
            if sf.stat().st_size > 32 * 1024 * 1024:  # >32MB 不直接读进来撑内存；这么大务必走采集仓分卷 finalize（每卷≤100万字）出全
                return (
                    f"「{source_path}」太大（>32MB），一个 Word/PDF 装不稳、读进来也容易撑爆。"
                    "超长全量请走采集仓「分卷 finalize」一卷卷出全（每卷≤100万字、自动续编，绝不缩水），或先按章节拆成多个文件分别生成。"
                )
        except OSError:
            pass
        # make_document 的 source_path 只该指【你自己写好的纯文本/markdown 成稿】。若指到了 Office/PDF 二进制
        # （多半是把用户上传的原始附件直接塞了进来），绝不把 zip 字节当文本读——那会变「PK…」乱码灌进 Word
        # （与 transform_document 同类坑，用户 2026-06-28 真机）。从源头掐掉、并指对该走的工具：
        if sf.suffix.lower().lstrip(".") in ("docx", "pdf", "pptx", "xlsx", "doc", "ppt", "xls"):
            return (
                f"「{source_path}」是 Office/PDF 文档，不能直接当 make_document 的成稿原文（会被当成乱码）。"
                "要把它**逐字翻译 / 校对 / 润色**成 Word，请改用 transform_document（直接把这个文件名传给它的 source_path 即可，"
                "系统会自动抽出正文）；要做**归纳整理**的新文档，请自己把提炼好的正文写进 content 再调用本工具。"
            )
        try:
            raw = sf.read_bytes()
            try:
                content = raw.decode("utf-8")
            except UnicodeDecodeError:
                content = _t._decode_text(raw)  # 非 UTF-8（老 .txt 常是 GBK）也照样读得出
        except Exception as e:  # noqa: BLE001
            return f"读 source_path 失败：{source_path}（{e}）"
        # 超长不再拒发（旧版直接 return 报错→整篇产出丢光、用户骂"欺骗"）：交给下面 docx/pdf 的【自动分卷】，每卷各出一个文件。
    if not (content or "").strip():
        # 绝不用文档原文兜底（用户 2026-06-15：原文照搬→把文档目录/页码全塞进来、做成上百页流水账）。
        # content 为空就明确报错、引导模型自己把内容提炼成精炼成品重来——绝不把上传文档原文直接发给做文件工具。
        return (
            "content 为空，还没生成文件。content 必须是你【这次亲手写全的完整正文】——"
            "本工具看不到任何上传的附件，也读不到你之前说过/描述过/答应过的内容（聊天历史它都拿不到）。"
            "请**现在就把完整成品逐字写进 content 重新调用**：做 Word/PDF 就把正文写全；"
            "做 PPT（pptx）就每页 2~5 个要点、合理页数（用户说了要多少页就照用户的，没说一般 15~30 页），"
            "绝不照搬上传文档的目录/页码/「........」/原文整段，要抓重点归纳。"
        )
    # ★T121·禁用表达读回核对（文档路）：与对话作答同吃 prompt._FORBIDDEN 那一份真源。
    #   可安全就地删除的纯引导语（根据资料显示/从资料中看出/综上所述）直接清掉——**只删套话本身、实义内容一字不动**，
    #   文件照出（绝不因为命中套话就拒绝生成，那是把「本来能做到的事」换成「做不到＋一句提示」）；
    #   不能安全删的（整句旁白）与用户自己声明的禁用短语只在回执里如实报，交模型下一次改写。
    try:
        from . import prompt as _pm

        _plain = fmt in _TEXT_KIND  # 纯文本文件（给 AI 的规格 / 配置 / 提示词）原样存：一个字都不替它改，套话自查也不做
        _content_clean, _stripped = (content, []) if _plain else _pm.strip_forbidden(content)
        if _stripped:
            content = _content_clean
        _left = [] if _plain else _pm.scan_forbidden(content)
        if _stripped or _left:
            _forbid_note = "（成稿自查："
            if _stripped:
                _forbid_note += "已就地清掉 %s 等 %d 种套话，正文实义内容一字未删；" % ("、".join("「%s」" % p for p in _stripped[:3]), len(_stripped))
            if _left:
                _forbid_note += "仍有 %s 等 %d 处旁白式表达——请就地改写这几句后再出一次，**不要删内容、不要缩字数**；" % ("、".join("「%s」" % p for p in _left[:3]), len(_left))
            _forbid_note = _forbid_note.rstrip("；") + "）"
    except Exception:  # noqa: BLE001 自查只是加分项，绝不挡交付
        _forbid_note = ""
    # ★T121·「整理成 Word」却只给了目录/清单（≥80% 行是标题或编号项）→ 软提醒补正文再出一次（与 _fmt_forced 同款，**不拒绝**，文件照出）。
    #   只对 docx 且用户当轮点名要 Word 时生效：pptx 的正文天然全是要点行、xlsx 天然是表格行，对它们判「目录形态」是误伤；
    #   提醒文案自带出路（他本来就要大纲就忽略），绝不误导模型去二次交付。
    if fmt == "docx" and _t._USER_FORMAT_HINT == "docx":
        _lines_ne = [ln for ln in (content or "").split("\n") if ln.strip()]
        if len(_lines_ne) >= 5:
            _outline_n = sum(1 for ln in _lines_ne if re.match(r"^\s*(?:#{1,6}\s|[-*+]\s|\d+[.、)]\s*|[一二三四五六七八九十]+[、.)])", ln))
            if _outline_n >= int(len(_lines_ne) * 0.8):
                _outline_note = ("（内容形态提醒：用户要的是「整理成 Word」的成品，但你给的 content 有 %d/%d 行是标题或编号项、"
                                 "几乎没有正文段落——这更像一份目录/清单。文件已照你给的出了；若用户要的是能读的正文成品，"
                                 "请把每节的正文写出来后再调一次；若他本来就要大纲/目录，忽略本提醒。）" % (_outline_n, len(_lines_ne)))
    _DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    _XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    _PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    # 成稿名（文件名 / 分卷标题都用它）：没传 title 就取正文第一处「# 一级标题」，再兜底默认名。
    name = title
    if not name:
        m = re.search(r"^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*$", content, re.M)
        name = (m.group(1).strip() if m else "") or ("表格" if fmt == "xlsx" else "文档")
    if len(name) > len(fmt) + 1 and name.lower().endswith("." + fmt.lower()):
        name = name[: -(len(fmt) + 1)]  # 标题里自带了同一个扩展名就去掉：文件名别成「报告.txt.txt」（2026-09-27 本机自检 F-10）
    if fmt == "pptx" and _t._USER_FORMAT_HINT != "pptx" and re.search(
            r"登记表|统计表|清单|看板|记录表|跟进表|台账|交接单|评审表|选型表|确认表|回访表|分级表|背调表|初筛表|原因表|采集表|角色表|机会表|报价单|验收标准",
            name or ""):
        _tabular_note = ("（格式哨兵：《%s》是表格类内容——pptx 是演示版式、不是表格，这类该用 format=xlsx 出 Excel；"
                         "若确实要做演示版 PPT，请在回复用户时说明为什么是 PPT）" % name)
    if _t.is_dry_run(args):  # 试运行（2026-09-28 本机自检 F-22）：只核对会做成什么样——不生成文件、不配图、不花钱
        return _make_document_dry_run(fmt, name, content, with_images, save_to, style) + _fmt_forced + _tabular_note
    bg_note = ""
    file_evs = []  # 一份或多份（超长 Word/PDF 自动分卷，每卷各一份）
    vol_failed = []  # ★docs-ppt-09（2026-09-12）：分卷逐卷容错，失败卷记（卷号,总卷数,原因）——成功卷照发、绝不整批陪葬
    _ppt_layout_note = ''  # 出稿后写到回执里的版式统计（只有走内置课件生成程序时才有）
    _roles = []    # ★T125 逐页角色（每张幻灯片恰好一条）＝页数真源，绝不另写页数公式；非 pptx 路径保持空表

    def _ev(fname, data, ext, mime, body=None):
        ev = {"name": fname, "mime": mime, "ext": ext, "b64": base64.b64encode(data).decode("ascii")}
        if save_to:
            ev["save_to"] = save_to  # 后端据此尝试存到本机指定位置（桌面等），存不了则只给下载
        return _attach_preview(ev, body)  # T144：成品正文随事件带出（外部通道下一轮回挂用；分卷时各带各卷，口径不串）

    # 模块 E（开发文档 §7.3 落点单一）：品牌风格的「取 brandStyle 并装配」只在出稿入口这一处发生——
    # 进 doc_output() 区间取一次设计令牌 _brand_tok，各生成器只**消费**这份令牌（不各自重新解析配置）。
    # 品牌主题关 + 来源水印关 → doc_tokens() 返回 None → 各生成器走原逻辑、逐字节零回归。
    from . import brandstyle

    with brandstyle.doc_output():
        _brand_tok = brandstyle.doc_tokens()
    # #438 Part C·管理员出厂参数覆盖（用户 2026-07-05）：取一次 make_document 的安全覆盖（默认字体 / Word 标题配色）。
    #   管理员没调过 → 空 dict → 各生成器走原逻辑·逐字节零回归。优先级：用户此刻的品牌要求 ＞ 管理员覆盖 ＞ 出厂（在 docgen 里叠）。
    from . import tooloverrides

    _doc_ov = tooloverrides.doc_overrides()
    # 是否真有可见的品牌套用（颜色/字体/页眉LOGO/页脚品牌线 或 来源水印）→ 决定是否附「注入即声明」那一行（§7.3）。
    _brand_applied = bool(_brand_tok and (
        _brand_tok.get("watermark")
        or any(_brand_tok.get(k) for k in ("title_hex", "accent_hex", "font_zh", "font_en", "logo", "footer_line"))
    ))
    # PPT 取「品牌主色种子 + 中/西文字体令牌」下传（§7.3：PPT 优先取品牌风格 tokens 配主题）。
    # accent_hex 是不带 # 的品牌主色，pptxgen 期望 '#RRGGBB'，补回 #。
    _ppt_brand_hex = ("#" + _brand_tok["accent_hex"]) if (_brand_tok and _brand_tok.get("accent_hex")) else None
    # PPT 中文字体：品牌字体优先，其次管理员覆盖的默认字体（#438），都没有＝None＝pptxgen 用出厂「微软雅黑 Light」（零回归）。
    _ppt_font_zh = (_brand_tok.get("font_zh") if _brand_tok else None) or _doc_ov.get("font")
    _ppt_font_en = _brand_tok.get("font_en") if _brand_tok else None
    # 品牌标准 LOGO 自动上 PPT 封面（与 Word 自动放页眉 LOGO 一致）：cli 已把品牌标准 LOGO 推进 ppt_assets 并
    # 置位 logo_is_brand（仅当品牌启用、用户本条没自己传 LOGO、且有标准 LOGO 时）。用户本条手动要 LOGO（logo=true）
    # 永远优先。品牌关 → logo_is_brand 为假 → 沿用模型 logo 标记，逐字节零回归。
    _ppt_use_logo = use_logo or brandstyle.logo_is_brand()
    _ppt_cover_logo = False  # 浅色皮肤只放 LOGO、不翻深色（PPT 格式页签用；默认 False＝原行为）
    # 2026-10-22：「我的记忆 · PPT 格式」页签——两套风格 + 各自 LOGO。开启时：
    #   风格没点名深浅就按页签默认给「浅色/深色高级」；该风格的 LOGO 顶上（没有才回落品牌风格）；主色填了就压过品牌色。
    from . import pptformat as _pptf
    if _pptf.active():
        style = _pptf.style_for(style) or style
        _theme_logo = _pptf.logo_bytes()
        if _theme_logo:
            from . import ppt_assets as _ppt_assets  # 本函数里 ppt_assets 原本在 pptx 分支才导入，这里先按需取一份
            _ppt_assets.set_logo(_theme_logo)
            if _pptf.theme() == 'light':
                # 浅色皮肤：只把 LOGO 放到封面上，**不**启用「LOGO 品牌色」那条（那条会强制整套翻成深色）。
                _ppt_cover_logo = True
            else:
                _ppt_use_logo = True
        _pptf_primary = _pptf.primary_hex()
        if _pptf_primary:
            _ppt_brand_hex = _pptf_primary
        # 字体：页签里填了就压过品牌风格/出厂（文档格式页签同款手感）。
        if _pptf.font_zh():
            _ppt_font_zh = _pptf.font_zh()
        if _pptf.font_en():
            _ppt_font_en = _pptf.font_en()
        # 参考程序同款规则：默认思源黑体，本机没装就退微软雅黑 / 苹方，并在状态里如实说一句。
        from . import fontcheck as _fontcheck
        _zh_res, _zh_note = _fontcheck.resolve_font(_ppt_font_zh)
        if _zh_res:
            _ppt_font_zh = _zh_res
        _en_res, _en_note = _fontcheck.resolve_font(_ppt_font_en)
        if _en_res:
            _ppt_font_en = _en_res
        if _zh_note or _en_note:
            _t._task_status(_zh_note or _en_note)

    from .docgen import markdown_to_docx, markdown_to_xlsx  # 延迟导入（顶层不背·见文件头说明）
    from . import docimages  # T128·嵌图台账（跨分卷累加，回执里如实报「已嵌入 N 张 / K 张未能嵌入」）

    docimages.reset_ledger()  # 本次出稿的嵌图台账 + 取图缓存清零：上一条消息的图绝不漏进这一份
    _docx_quality: dict[str, dict] = {}

    def _make_docx(vtitle, body):
        data = markdown_to_docx(vtitle, body, brand=_brand_tok, overrides=_doc_ov)
        if target_pages > 0:
            from .officeinspect import inspect_office_bytes

            for attempt in range(3):
                report = inspect_office_bytes(data, "docx")
                if not report.get("ok") or int(report.get("pages") or 0) <= target_pages:
                    break
                if attempt == 2:
                    break
                _t._task_status(f"Word 实际 {report['pages']} 页，目标 {target_pages} 页；第 {attempt + 1}/2 轮只调整排版密度，不删正文")
                data = markdown_to_docx(vtitle, body, brand=_brand_tok, overrides=_doc_ov, compact=attempt + 1)
            _docx_quality[vtitle] = report
        return data

    try:
        if fmt == "docx":
            ext, mime, kind = "docx", _DOCX, "Word"
            vols = _t._split_markdown_volumes(content)
            if len(vols) == 1:
                file_evs.append(_ev(name, _make_docx(title, content), ext, mime, content))
            else:
                for i, vol in enumerate(vols, 1):
                    vtitle = "%s（卷%d·共%d）" % (name, i, len(vols))
                    try:
                        file_evs.append(_ev(vtitle, _make_docx(vtitle, vol), ext, mime, vol))
                    except docimages.MediaAccessDenied:
                        raise  # 属主拒绝整批中止，不能让其它卷照样回传
                    except Exception as _ve:  # noqa: BLE001 ★docs-ppt-09：某卷失败不连累整批——成功卷照发、失败卷点名
                        vol_failed.append((i, len(vols), str(_ve)[:120]))
        elif fmt == "xlsx":
            ext, mime, kind = "xlsx", _XLSX, "Excel"
            file_evs.append(_ev(name, markdown_to_xlsx(title, content, brand=_brand_tok, overrides=_doc_ov), ext, mime, content))
        elif fmt == "pptx":
            from .pptxgen import markdown_to_pptx
            from . import ppt_assets

            # ★T125 页数目标闭环：先用**不配图的探针渲染**数出真实页数（页数只由文字结构决定、与配图无关，
            #   探针也因此不生图、不花钱），少了就确定性拆节补页（只重排行 + 插续节标题，一个字都不增删），
            #   再走正式渲染。**只放宽不收窄**：页数多于目标一律不动（绝不删页＝绝不弄丢内容）。
            #   target_pages 为 0（用户没说）＝整段跳过＝逐字节零回归。
            if target_pages > 0:
                try:
                    _probe = []
                    markdown_to_pptx(title, content, style=style or None, with_images=False, role_sink=_probe)
                    if len(_probe) < target_pages:
                        _t._task_status("目标 %d 页、当前 %d 页，正在自动补 %d 页…"
                                        % (target_pages, len(_probe), target_pages - len(_probe)))
                        content = _t.split_sections_for_pages(content, target_pages - len(_probe))
                except docimages.MediaAccessDenied:
                    raise
                except Exception:  # noqa: BLE001 探针只为补页加分，失败绝不挡出稿
                    pass
            # 2026-10-22 用户：PPT 格式页签启用时，走**内置的《通用培训课件生成程序》**出稿（版式/图标/背景与它同源）。
            #   程序不可用 / 调失败 / 超时 → data 保持 None，下面照旧走旧渲染器（绝不因为新链路让 PPT 出不来）。
            data = None
            if _pptf.active():
                try:
                    from . import deckgen as _deckgen
                    _ok, _why = _deckgen.available()
                    if _ok:
                        # 对话里上传/生成的图（模型写的是 `![说明](图1)` 这套口径）→ 先落成图片文件，
                        #   再把引用改写成 `图片/pic-N.png`，这样内置程序也真能把它们排进页面。
                        _deck_md, _deck_imgs = content, {}
                        try:
                            import re as _re
                            from . import docimages as _docimages

                            def _deck_img(m):
                                _alt, _src = m.group(1), m.group(2).strip()
                                if _src.startswith('图片/') or _src.startswith('http'):
                                    return m.group(0)
                                _data, _ext = _docimages.resolve_image(_src)
                                if not _data:
                                    return m.group(0)  # 取不到就原样留着，由程序在检查报告里点名
                                _name = 'pic-%d.%s' % (len(_deck_imgs) + 1, 'jpg' if _ext in ('jpg', 'jpeg') else 'png')
                                _deck_imgs[_name] = _data
                                return '![%s](图片/%s)' % (_alt, _name)

                            _deck_md = _re.sub(r'!\[([^\]]*)\]\(([^)]+)\)', _deck_img, content)
                            # 仍取不到的图（不是 图片/ 也不是 http）→ 把整条引用删掉，绝不把「图1」这种占位符印到页面上。
                            _deck_md = _re.sub(r'!\[[^\]]*\]\((?!图片/|https?:)[^)]*\)', '', _deck_md)
                            _deck_md = _deckgen.sanitize_outline(_deck_md)
                            if target_pages > 0 and len(_probe) > target_pages + 2:
                                _deck_md = _deckgen.normalize_outline(_deck_md)
                            # 同一页既有表格又有图时，程序只排表格、把图丢掉（真机：现场图整张没进成稿）。
                            #   先把这些图从表格页挪出来，收口到最后一页多图页——宁可在最后集中放，也不悄悄丢。
                            _moved_imgs = []
                            try:
                                _chunks = _re.split(r'(?m)^(?=### )', _deck_md)
                                for _k, _ch in enumerate(_chunks):
                                    if not _ch.startswith('### '):
                                        continue
                                    _lines = _ch.splitlines()
                                    _has_tbl = any(_l.strip().startswith('|') for _l in _lines)
                                    _imgs = [_l for _l in _lines if '![' in _l]
                                    if _has_tbl and _imgs:
                                        _moved_imgs.extend(_imgs)
                                        _chunks[_k] = "\n".join(_l for _l in _lines if '![' not in _l)
                                if _moved_imgs:
                                    _deck_md = "".join(_chunks)
                            except Exception:  # noqa: BLE001 挪图失败不影响出稿
                                _moved_imgs = []
                            # 用户这轮上传的图，模型可能只用了一部分（真机：产品图用了、公司照片丢了）。
                            #   没用上的，收口到最后一页「更多现场与产品图 {多图}」——一张都不白传。
                            try:
                                import hashlib as _hashlib
                                from . import imageroles as _ir
                                _used = {_hashlib.sha256(v).hexdigest() for v in _deck_imgs.values()}
                                _extra = list(_moved_imgs)
                                for _r in _ir.uploaded_image_roles():
                                    _raw = _r.get("b64") or ""
                                    if not _raw:
                                        continue
                                    try:
                                        _buf = base64.b64decode(_raw)
                                    except Exception:  # noqa: BLE001
                                        continue
                                    if _hashlib.sha256(_buf).hexdigest() in _used:
                                        continue
                                    _nm = "upload-%d.%s" % (len(_extra) + 1, "png" if "png" in (_r.get("mime") or "") else "jpg")
                                    _deck_imgs[_nm] = _buf
                                    _extra.append("![%s](图片/%s)" % (_r.get("name") or "", _nm))
                                if _extra:
                                    _deck_md = _deck_md.rstrip() + "\n\n### 更多现场与产品图 {多图}\n\n" + "\n".join(_extra) + "\n"
                            except Exception:  # noqa: BLE001 补图失败不影响出稿
                                pass
                        except docimages.MediaAccessDenied:
                            raise
                        except Exception:  # noqa: BLE001 图片改写失败不影响出稿（只是少几张配图）
                            _deck_md, _deck_imgs = content, {}
                        # LOGO 只认「品牌风格 / 本页签为该风格上传的那份」——
                        #   绝不能用 ppt_assets 里的全局 LOGO：那可能是用户这轮上传的产品图（真机把产品图当成 LOGO 放封面了）。
                        _deck_logo = _theme_logo or None
                        if not _deck_logo:
                            try:
                                from . import brandstyle as _bs
                                if _bs.enabled() and _bs.has_logo():
                                    _deck_logo = _bs.logo_bytes()
                            except Exception:  # noqa: BLE001 没有品牌 LOGO 就按程序默认（用公司名代替）
                                _deck_logo = None
                        data = _deckgen.generate(
                            _deck_md, title=title,
                            style=('深色高级' if _pptf.theme() == 'dark' else '浅色科技'),
                            logo_bytes=_deck_logo,
                            primary=(_pptf.primary_hex() or '').lstrip('#'),
                            font=_ppt_font_zh or '',
                            images=_deck_imgs,
                            **_pptf.text_defaults(),
                        )
                        if data:
                            # 第一轮就把「必须回头重做」的硬伤挑出来（真机：22 页被撑成 47 页、占位符印上页）——
                            #   发现就自动并章重出一版，仍不行才如实提示，绝不把明显坏的当成品交出去。
                            _issues = _deckgen.validate_pptx(data)
                            if _issues:
                                _retry_md = _deckgen.normalize_outline(_deck_md, force_merge=True)
                                # LOGO 与首次同源（品牌风格/页签那份），绝不在重试时又回落到全局 LOGO（那可能是产品图）。
                                _retry_logo = _deck_logo
                                _data2 = _deckgen.generate(
                                    _retry_md, title=title,
                                    style=('深色高级' if _pptf.theme() == 'dark' else '浅色科技'),
                                    logo_bytes=_retry_logo,
                                    primary=(_pptf.primary_hex() or '').lstrip('#'),
                                    font=_ppt_font_zh or '',
                                    images=_deck_imgs,
                                    **_pptf.text_defaults(),
                                )
                                if _data2:
                                    data = _data2
                                    _issues = _deckgen.validate_pptx(data)
                            # 整份版式太少（≥8 页却只有 1~2 种）→ 换掉占多数的那种，重出一版；
                            #   真机反馈「版式太单一」，这一步不靠模型自觉，出稿前就把它掰开。
                            _rows = _deckgen.last_layouts()
                            if len(_rows) >= 8:
                                _counts: dict[str, int] = {}
                                for _r in _rows:
                                    _counts[_r[1]] = _counts.get(_r[1], 0) + 1
                                if len(_counts) <= 2:
                                    _dom = max(_counts, key=_counts.get)
                                    _data3 = _deckgen.generate(
                                        _deck_md, title=title,
                                        style=('深色高级' if _pptf.theme() == 'dark' else '浅色科技'),
                                        logo_bytes=_deck_logo,
                                        primary=(_pptf.primary_hex() or '').lstrip('#'),
                                        font=_ppt_font_zh or '',
                                        images=_deck_imgs,
                                        avoid_layouts=(_dom,),
                                        **_pptf.text_defaults(),
                                    )
                                    if _data3:
                                        data = _data3
                                        _issues = _deckgen.validate_pptx(data)
                            _names = sorted({x[1] for x in _deckgen.last_layouts()})
                            _pages = _deckgen.slide_count(data)
                            # 页数真源只认 _roles；内置程序出稿时它一直是空表 → 目标页数对账把 56 页报成「实际 0 页」
                            #   （真机：模型为这行 0 页来回折腾好几轮）。这里按成品真实页数补齐。
                            if _pages and len(_roles) != _pages:
                                _roles.clear()
                                _roles.extend({"role": "page", "index": _i} for _i in range(_pages))
                            _style_n = '深色高级' if _pptf.theme() == 'dark' else '浅色科技'
                            _layout_note = (('· %d 页 · %s · 版式 %d 种：%s' % (_pages, _style_n, len(_names), '、'.join(_names)))
                                            if _names else ('· %d 页 · %s' % (_pages, _style_n) if _pages else ''))
                            _ppt_layout_note = _layout_note
                            if _issues:
                                _t._task_status('PPT 自检提示：' + '；'.join(_issues[:2]) + (' ' + _layout_note if _layout_note else ''))
                            else:
                                _t._task_status('已用内置课件生成程序出稿（自检通过）' + (' ' + _layout_note if _layout_note else ''))
                    else:
                        _t._task_status('内置课件生成程序不可用（%s），改用系统渲染器' % _why)
                except docimages.MediaAccessDenied:
                    raise  # 属主拒绝不能借“回退旧渲染器”重新放行
                except Exception:  # noqa: BLE001 任何一步失手都回落到旧渲染器
                    data = None
            if data is None:
                try:
                    data = markdown_to_pptx(
                        title, content, style=style or None, with_images=with_images, cover_logo=_ppt_cover_logo,
                        use_logo=_ppt_use_logo and ppt_assets.has_logo(),
                        brand_hex=_ppt_brand_hex, brand_font_zh=_ppt_font_zh, brand_font_en=_ppt_font_en,
                        role_sink=_roles,
                    )
                except ImportError:
                    # 缺 PPT 装配组件（python-pptx）→ 优雅降级：明确告知，不崩，不影响 Word/Excel（篇22 §8/08#43）
                    return "当前环境还没装 PPT 生成组件（python-pptx），暂时生成不了 PPT；Word、Excel 都正常可用。"
            ext, mime, kind = "pptx", _PPTX, "PPT"
            # 如实说明配图情况（§2.4 不糊弄）：生图请求过但有未成功的 → 那些页用了纯色/渐变降级背景。
            st = ppt_assets.stats()
            if with_images and st.get("requested") and st.get("ok", 0) < st["requested"]:
                bg_note = "（部分背景图没生成成功，已自动用纯色/渐变背景兜底，版面不受影响）"
            elif with_images and not ppt_assets.available():
                bg_note = "（当前没有可用的生图模型，本套用的是纯排版背景）"
            if use_logo and ppt_assets.has_logo():
                bg_note += "（已套用你 LOGO 的品牌色、并在封面放上 LOGO）"
            elif use_logo and not ppt_assets.has_logo():
                bg_note += "（没收到 LOGO 图片，这次用的是默认配色）"
            _pev = _ev(name, data, ext, mime, content)
            # 随成品存一份「真·源大纲」旁车：在线编辑时优先读它（而非从 .pptx 反读——反读有损、重渲会漂移），
            # 让「编辑后重渲」与首次生成的原件**分毫不差**（根治用户「很多排版没按原本排版来」；后端据此写 <uuid>.pptx.source）。
            _pev["source"] = {
                "kind": "pptx",
                "title": title or name,
                "markdown": content,  # markdown_to_pptx 的**原始入参**（T125 补过页就是补页后那份），确定性重渲的唯一真源
                "style": style or "",
                "use_logo": bool(_ppt_use_logo and ppt_assets.has_logo()),
                "with_images": bool(with_images),
            }
            file_evs.append(_pev)
        elif fmt == "pdf":
            # 净室 PDF（用户 2026-06-13）：PIL 渲染页图 + stdlib 拼 PDF，中文用系统字体、绝不方框。随包自足、不依赖 LibreOffice。
            # layout=slides → **幻灯版 PDF**（16:9，把 PPT/演示内容做成幻灯页；用户"把PPT转成PDF"要的就是这个，且不许依赖 LibreOffice）。
            from .pdfgen import markdown_to_pdf, markdown_to_slides_pdf

            layout = (args.get("layout") or "").strip().lower()
            as_slides = layout in ("slides", "slide", "幻灯", "幻灯片", "ppt", "演示", "deck")
            ext, mime = "pdf", "application/pdf"
            try:
                if as_slides:
                    kind = "PDF（幻灯版）"
                    file_evs.append(_ev(name, markdown_to_slides_pdf(title, content), ext, mime, content))
                else:
                    kind = "PDF"
                    vols = _t._split_markdown_volumes(content)
                    if len(vols) == 1:
                        file_evs.append(_ev(name, markdown_to_pdf(title, content, brand=_brand_tok), ext, mime, content))
                    else:
                        for i, vol in enumerate(vols, 1):
                            vtitle = "%s（卷%d·共%d）" % (name, i, len(vols))
                            try:
                                file_evs.append(_ev(vtitle, markdown_to_pdf(vtitle, vol, brand=_brand_tok), ext, mime, vol))
                            except docimages.MediaAccessDenied:
                                raise
                            except Exception as _ve:  # noqa: BLE001 ★docs-ppt-09：某卷失败不连累整批
                                vol_failed.append((i, len(vols), str(_ve)[:120]))
            except docimages.MediaAccessDenied:
                raise
            except Exception as e:  # noqa: BLE001  缺 PIL/中文字体等 → 明确告知、不崩
                return f"当前环境暂时生成不了 PDF（{e}）；Word、Excel、PPT 都正常可用，可改成这些格式。"
        elif fmt in _TEXT_KIND:
            ext, mime, kind = fmt, _TEXT_MIME[fmt], _TEXT_KIND[fmt]
            body = content if fmt == "md" else _unfence(content)
            bad = _text_format_error(fmt, body)
            if bad:
                return bad
            file_evs.append(_ev(name, (("\ufeff" if fmt == "csv" else "") + body).encode("utf-8"), ext, mime, body))
        else:
            return f"目前支持 Word（docx）、Excel（xlsx）、PPT（pptx）、PDF（pdf），以及纯文本 md / txt / json / yaml / csv，暂不支持 {fmt}。"
    except Exception as e:  # noqa: BLE001
        return f"生成文件失败：{e}"
    # ★T126 交付对账（仅 xlsx）：模型说「来源 source_count 条」，就把**表里真出了多少数据行**摆出来核一遍。
    #   只报数、**永不拦交付**（文件永远照出——绝不把本来能做到的事换成「做不到 + 一句提示」）。
    #   不给 source_count → 整块不执行 → 回执逐字节零回归。
    _recon_note = ""
    try:
        _sc = int(args.get("source_count") or 0)
    except Exception:  # noqa: BLE001 填了非数字＝当没填，绝不因此让交付失败
        _sc = 0
    if fmt == "xlsx" and _sc > 0:
        try:
            from .docgen import _title_and_body, _parse_xlsx_sections  # 与 markdown_to_xlsx 同一把尺（它内部就调这两个）

            _t2, _b2 = _title_and_body(title, content)
            _rows = sum(len(s.get("rows") or []) for s in _parse_xlsx_sections(_t2, _b2))
            _gap = _sc - _rows
            if _rows < _sc:
                _recon_note = ("\n\n（交付对账：来源 %d 条 → 表内 %d 行·**差 %d 条**%s。请核对是不是有行没写进 content——"
                               "补齐后再出一次，**不要删内容、不要缩行数**；确认无误再告诉用户。）"
                               % (_sc, _rows, abs(_gap), ("；来源文件：%s" % source_path) if source_path else ""))
            elif abs(_gap) * 10 > _sc:
                # 比来源多出来的（2026-09-27 本机自检 F-20：「来源 16 条 → 表内 45 行·差 29 条…补齐后再出一次」——其实是一条拆成了几行）
                _recon_note = ("\n\n（交付对账：来源 %d 条 → 表内 %d 行·**多出 %d 行**%s。多半是一条来源拆成了几行（一对多展开）、"
                               "或表里另有汇总小表——没问题就不用管；若是同一条重复写了，去重后再出一次。）"
                               % (_sc, _rows, abs(_gap), ("；来源文件：%s" % source_path) if source_path else ""))
            else:
                _recon_note = "\n\n（交付对账：来源 %d 条 → 表内 %d 行，一条不差。）" % (_sc, _rows)
        except Exception:  # noqa: BLE001 对账只是加分项，绝不挡交付
            _recon_note = ""
    # 如实报出本次实际写进文档的字数（用户亲遇"要10万字只给1万字"的坑）：让用户一眼确认拿到的就是这么多、没缩水。
    # ★T125：改用**去记号计字**（不算 #、|、**、列表符与空白，≈Word 的「字符数(不计空格)」）——旧的 len(content)
    #   把 markdown 记号也算成字，十万字稿能虚报好几千字，与用户在 Word 里看到的数对不上。
    _n = _t.plain_len(content)
    size_note = ("（正文约 %.1f 万字·去记号计字）" % (_n / 10000)) if _n >= 10000 else ("（正文 %d 字·去记号计字）" % _n)
    if fmt in _TEXT_KIND:
        size_note = "（原样存成 .%s 文件·共 %d 个字符）" % (fmt, len(content))
    # ★T125 差额对账＝**闭环**：目标在、且没写够 92% → 文件**照出**（绝不因为没写够就不给，那是把能交的成品
    #   换成一句提示），回执如实列差额 + 把当前成稿落到受管根，让下一轮 append 续写并入**同一份**再重出一次
    #   （cli_chat 的自动补写块读 doc_gap 驱动，最多 2 轮；补不齐才停在如实报差额上）。
    _gap_note = ""
    if fmt in ("docx", "pdf") and target_words > 0 and _n < int(target_words * _t.SHORTFALL_RATIO):
        _need = target_words - _n
        _draft = _save_draft_for_continue(name, content)  # 落盘失败返回 ""，此时只报差额不给路径（绝不因此拒交付）
        _t.set_doc_gap({"kind": "words", "unit": "字", "target": target_words, "actual": _n,
                        "gap": _need, "name": name, "path": _draft, "fmt": fmt})
        _gap_note = ("\n\n（字数对账：目标 %d 字、实际 %d 字（去记号计字）、**差 %d 字**。文件已先交付；"
                     "当前成稿已存到「%s」——请用 write_file(append=true) 往它续写这 %d 字新内容，"
                     "再用 source_path 指它、带 target_words 重出一次。**绝不另起一份、绝不用复读或空话凑字**。）"
                     % (target_words, _n, _need, _draft or "（落盘失败·请把新内容接着写全后整份重出）", _need))
    elif fmt == "pptx" and target_pages > 0 and len(_roles) > target_pages + 2:
        # 超目标别再往上加（真机：40 页的目标一路做到 56 页）。只提示、不删内容。
        _gap_note = ("\n\n（页数对账：目标 %d 页、实际 %d 页，**已超 %d 页**。不要再加页，文件照此交付即可；"
                     "若用户嫌长，可把同类页合并后再出，绝不删内容凑数。）"
                     % (target_pages, len(_roles), len(_roles) - target_pages))
    elif fmt == "pptx" and target_pages > 0 and len(_roles) < target_pages - 1:
        _need = target_pages - len(_roles)
        _draft = _save_draft_for_continue(name, content)
        _t.set_doc_gap({"kind": "pages", "unit": "页", "target": target_pages, "actual": len(_roles),
                        "gap": _need, "name": name, "path": _draft, "fmt": "pptx"})
        # 每加一个 ## 小节，成品会多**两张**（一张过渡页 + 一张内容页）——按「页数」补小节会直接超目标，
        #   真机上模型据此反复加页（40 页的目标最终做出 56 页）。这里按「每节约 2 页」折算要补几节。
        _need_sec = max(1, -(-_need // 2))
        _gap_note = ("\n\n（页数对账：目标 %d 页、实际 %d 页、**差 %d 页**。文件已先交付；大纲已存到「%s」——"
                     "请补 **%d 个 ## 小节**（每加一节约多两张：一张过渡页 + 一张内容页；内容不得与已有页重复），"
                     "再用 source_path 指它、带 target_pages 重出一次。补够就停，别为凑页再加。）"
                     % (target_pages, len(_roles), _need, _draft or "（落盘失败·请补齐小节后整份重出）", _need_sec))
    # 注入即声明（§7.3）：本次真套了品牌风格/水印 → 提示模型在回复里附一行「已自动套用品牌风格（可在记忆·品牌风格中关闭）」。
    # 只在品牌风格真改了成品的格式才说「已套用」（2026-09-27 两份自检：txt / md 原样存、幻灯版 PDF 不吃品牌，回执却每份都要求转告这句）；
    # PPT 只认颜色 / 字体 / LOGO（只开了来源水印时 PPT 不带水印）。
    _brand_on = _brand_applied and fmt in ("docx", "xlsx", "pdf", "pptx") and kind != "PDF（幻灯版）" and (
        fmt != "pptx" or any(_brand_tok.get(k) for k in ("title_hex", "accent_hex", "font_zh", "font_en", "logo")))
    #   用户这轮给了回复写法（如「对话里只回三行」）时照用户的来，不硬加这句（2026-09-27 云端自检 F-04：规矩打架时用户当轮要求在前）。
    _decl = ("\n\n（本次已按你的品牌风格设置自动套用。用户这轮没限定回复写法时，在回复里附一句「" + brandstyle.declaration()
             + "」；限定了（如只回几行）就照用户的来。）") if _brand_on else ""
    # 交付偏好·首次提示（T127）：只有【后端说这是第一次】（记忆行带·首次）且【用户当轮没自己点格式】才附；
    #   之后由后端把 deliveryHintedAt 记下、这行标记消失 → 天然只提示一次（引擎不自己记状态，纯函数可离线测）。
    _dp = _t.delivery_preference()
    if _dp and _dp.get("first") and not _t._USER_FORMAT_HINT:
        _where = "并存到桌面" if _dp.get("location") == "desktop" else ""
        _deliver_note = ("\n\n（本次是按用户的**交付偏好**自动出的文件%s。请在回复里顺带说一句"
                         "「已按你的交付偏好自动生成%s%s；说『以后别自动出文件』即可取消」。）"
                         % (_where, kind, _where))
    # T128·嵌图台账：真嵌进去几张、哪几张没进去为什么，一并如实写进回执（**一张图都没牵扯到时是空串→普通出稿回执逐字不变**）。
    # 诚实收口红线：绝不默默出一份没图的成品还报「已完成」——模型看到原因就能自己换个位置重来。
    _img_note = docimages.ledger_note()
    # ★docs-ppt-09：分卷有失败的如实点名（哪卷、为什么、建议只重做那几卷）——绝不默默少发几卷。
    _vol_note = ""
    if vol_failed:
        _vol_note = ("\n\n⚠️ 分卷里有 %d 卷没生成成功（成功的卷已照常发卡片，一字没少）：%s——建议只重做这几卷。"
                     % (len(vol_failed), "；".join(f"卷{i}/{n}：{why}" for i, n, why in vol_failed)))
    _quality_notes: list[str] = []
    from .officeinspect import inspect_office_bytes, quality_note

    for qev in file_evs:
        if qev.get("ext") not in ("docx", "pptx"):
            continue
        report = _docx_quality.get(qev["name"])
        if report is None:
            report = inspect_office_bytes(base64.b64decode(qev["b64"]), qev["ext"])
        if not report:
            continue
        qev["quality"] = {key: report.get(key) for key in ("status", "pages", "issues", "unmeasured", "scope")}
        _quality_notes.append(quality_note(report))
        if fmt == "docx" and target_pages > 0 and report.get("ok"):
            actual = int(report.get("pages") or 0)
            if actual != target_pages:
                relation = "超出" if actual > target_pages else "少于"
                _gap_note += (f"（页数对账：目标 {target_pages} 页、实际 {actual} 页，{relation} {abs(actual - target_pages)} 页。"
                              "已最多做两轮排版密度调整，不删正文、不靠空白页凑数；请按实际页数继续处理。）")
    _quality_note = ("\n\n" + "\n".join(_quality_notes)) if _quality_notes else ""
    nvol = len(file_evs)
    if not file_evs and vol_failed:
        return ("生成文件失败：这次分 %d 卷、每卷都没出来（%s）。内容没丢——可把内容分段后重试，或改个格式再出。"
                % (len(vol_failed), "；".join(f"卷{i}：{why}" for i, _n, why in vol_failed)))
    if nvol > 1:
        # 超长成稿自动分卷：每卷各一张下载卡片，全文一字不少（绝不丢产出）。
        return {
            "text": (
                f"已生成 {kind} 文件《{name}》{bg_note}{size_note}。正文较长，为保证每个文件都能稳稳打开，"
                f"已【自动分成 {nvol} 卷】、各出一个文件，并已在对话里给用户 {nvol} 张下载卡片（卷1…卷{nvol}，全文一字不少）。"
                "无需再把内容重复贴出来，简短告诉用户文件已分卷生成、共几卷即可。" + _decl + _fmt_forced + _tabular_note + _forbid_note + _outline_note + _deliver_note + _recon_note + _img_note + _gap_note + _quality_note + _vol_note
            ),
            "side": {"files": file_evs},
        }
    return {
        "text": (
            f"已生成 {kind} 文件《{name}》{bg_note}{size_note}，并已在对话里给用户一张下载卡片。"
            "无需再把内容重复贴出来，简短告诉用户文件已生成即可。" + _ppt_layout_note + _decl + _fmt_forced + _tabular_note + _forbid_note + _outline_note + _deliver_note + _recon_note + _img_note + _gap_note + _quality_note + _vol_note
        ),
        "side": {"file": file_evs[0]},
    }


def tool_inspect_document(args):
    """Load the Office renderer only when the inspection tool is used.

    The delegated implementation accepts ``path`` and the compatibility alias
    ``source_path``. Keeping the alias here documents the lazy entry point for
    schema audits without importing the Office renderer during startup.
    """
    from .officeinspect import tool_inspect_document as _inspect

    return _inspect(args)


_CHATLOG_ALIAS = {
    "微信": "wechat", "个人微信": "wechat", "wechat": "wechat", "weixin": "wechat",
    "企业微信": "wecom", "wecom": "wecom",
    "钉钉": "dingtalk", "dingtalk": "dingtalk",
    "飞书": "feishu", "feishu": "feishu", "lark": "feishu",
}


def _ymd_to_unix(s, end_of_day=False):
    """'YYYY-MM-DD' → Unix 秒（本地日）；空/非法 → None。end_of_day=True 取当天 23:59:59（含整天）。"""
    s = (s or "").strip()
    if not s:
        return None
    m = re.match(r"^(\d{4})\D(\d{1,2})\D(\d{1,2})$", s)
    if not m:
        return None
    import datetime as _dt

    y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
    try:
        t = _dt.datetime(y, mo, d, 23, 59, 59) if end_of_day else _dt.datetime(y, mo, d, 0, 0, 0)
        return int(t.timestamp())
    except ValueError:
        return None


def tool_organize_chat_records(args):
    """整理聊天记录成可下载的 Word 原始档案（按平台 / 时间段 / 联系人或群筛），返回 {text, side:{files:[…]}}。

    需本机微信开着（现取解密钥匙）；解密明文用完即弃、绝不落盘。当前忠实产出「原始档案」分册 + 总目录、逐条不删减。
    """
    _DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    platform = (args.get("platform") or "wechat").strip().lower()
    platform = _CHATLOG_ALIAS.get(platform, platform)
    since = _ymd_to_unix(args.get("since"), end_of_day=False)
    until = _ymd_to_unix(args.get("until"), end_of_day=True)
    chat = (args.get("chat") or "").strip() or None
    sender = (args.get("sender") or "").strip() or None
    title = (args.get("title") or "").strip() or None
    save_to = (args.get("save_to") or "").strip()
    _tw = args.get("target_words", args.get("targetWords"))
    try:
        target_words = int(str(_tw).strip()) if _tw not in (None, "") else None
        if target_words is not None and target_words <= 0:
            target_words = None
    except (TypeError, ValueError):
        target_words = None

    # 成品精炼器：有对话模型回退链（cli.py 注入 set_chat_providers）才组装——把整理好的会话炼成「成品」
    #（全局速览 + 各会话分节 + 目录）。没注入（如网关无对话上下文）→ refine_fn=None → 出逐条「原始档案」。
    # 精炼内部任何失败由 export 自动回退原始档案，绝不假装成品、绝不空手。
    refine_fn = None
    if _t._CHAT_PROVIDERS:
        from . import digest as _digest

        def _chatlog_complete(system, user):
            return _digest._summarize(_t._CHAT_PROVIDERS, system, user) or ""

        def _chatlog_refine(convs, _title):
            from chatlog_organizer.chatlog_refine import refine_conversations
            return refine_conversations(
                convs, complete_fn=_chatlog_complete, target_words=target_words, base_title=_title,
                on_status=_t._task_status,  # 逐会话精炼几分钟别静默：把 refine 早有的进度接到对话进度通道
            )

        refine_fn = _chatlog_refine

    try:
        from chatlog_organizer.export import export_chatlog, PLATFORM_LABELS, WECHAT_KEY_HINT
    except Exception as e:  # noqa: BLE001
        return f"聊天记录整理组件没装好，暂时整理不了（{e}）。"
    label = PLATFORM_LABELS.get(platform, platform)
    # 取钥/解密→去重筛选→逐会话精炼成稿这一整趟要跑上几分钟，先前在对话里是**静默**的——面板路径早有进度、
    # 对话工具这条漏接（与 #453 make_knowledge_base_doc、#455 organize_materials 同类·一类毛病同类处一起修）。
    # export_chatlog / refine_conversations 本就自带 on_status 富进度（解密、整理、逐会话「第 k/共 n」、生成档案），
    # 只差把它接到对话进度通道：这里补上 on_status=_t._task_status，别让用户对着不动的界面干等几分钟。
    try:
        files, stats = export_chatlog(
            platform, since=since, until=until, chat=chat, sender=sender,
            target_words=target_words, base_title=title, refine_fn=refine_fn, wait_seconds=60.0,
            on_status=_t._task_status,
        )
    except RuntimeError as e:  # 友好业务原因（平台未接入 / 微信没开 / 取不到钥）
        return str(e)
    except Exception as e:  # noqa: BLE001
        return (
            f"整理{label}聊天记录没成功（{e}）。请确认{label}已登录并正在运行。"
            + (WECHAT_KEY_HINT if platform == "wechat" else "")
        )
    if not files:
        rng = "全部" if (since is None and until is None) else "所选时间段"
        extra = f"、联系人/群「{chat}」" if chat else ""
        return (
            f"没找到可整理的{label}聊天记录（{rng}{extra}）。可能是该范围内没有消息，或没取到聊天库的解密钥匙。"
            + (WECHAT_KEY_HINT if platform == "wechat" else "")
        )

    file_evs = []
    for fname, data in files:
        base = fname[:-5] if fname.lower().endswith(".docx") else fname  # ext 单独给，避免 .docx.docx
        ev = {"name": base, "mime": _DOCX, "ext": "docx", "b64": base64.b64encode(data).decode("ascii")}
        if save_to:
            ev["save_to"] = save_to  # 后端据此尝试存到本机指定位置（桌面等），存不了则只给下载
        file_evs.append(ev)

    span = f"，时间跨度 {stats.span_from}~{stats.span_to}" if stats.span_from else ""
    where = f"，并已尝试保存到{save_to}" if save_to else ""
    n = len(file_evs)
    if stats.refined:
        text = (
            f"已把{label}聊天记录精炼成「成品」Word（{stats.conversations} 个会话、{stats.after_filter} 条消息{span}）："
            "开篇是『全局要点速览』，后面按会话分节细说、自动带目录，点到要害、通俗易懂。"
            f"已在对话里给用户下载卡片{where}。简短告诉用户成品已生成、可下载查看即可，不必复述内容；"
            "（个别会话若没能自动精炼，文末会原样保留其原文，绝不丢内容。）"
            "用户若想要逐条原文，可告诉他能再让你导一份「原始档案」；满意的话可到「知识库 → 聊天记录整理」一键导入、长期检索。"
        )
    else:
        okmark = "（出档对账略有出入，建议抽看）" if stats.archived_ok is False else ""
        text = (
            f"已把{label}聊天记录整理成 {n} 份 Word 原始档案（{stats.conversations} 个会话、"
            f"{stats.after_filter} 条消息{span}），并已在对话里给用户 {n} 张下载卡片{where}{okmark}。"
            "末尾一份是「总目录」。简短告诉用户已整理好、可下载查看即可，不必复述内容；"
            "若用户看了满意，可提示他到「知识库 → 聊天记录整理」一键导入知识库、长期检索。"
        )
    return {"text": text, "side": {"files": file_evs}}


def tool_organize_materials(args):
    """微信资料整理（不靠密钥）：把硬盘上的明文资料（图片 / Word / PDF / PPT / Excel / 音视频原件）分类、去重，
    归集到一个「微信资料整理」文件夹，再把文档抽成可读文字稿（markdown）。给了原始文件夹 source_folder 就整理它；
    没给就自动找本机微信的明文附件。只读源、只拷出，绝不移动 / 删除任何原件；密钥 / 凭据等敏感文件一律不收。
    整理完如实报清单（绝不谎报），可接着让 make_knowledge_base_doc「整理成知识库 Word」。"""
    import os
    save_to = (args.get("save_to") or args.get("dest") or args.get("folder") or "").strip()
    src_folder = (args.get("source_folder") or args.get("source") or args.get("source_dir") or "").strip()
    if not save_to:
        return "请告诉我整理好的资料放到哪个文件夹（我会在那儿建一个「微信资料整理」文件夹分类放好）。"
    try:  # 目标文件夹也过写入安全闸（2026-09-26）：相对位置＝本对话工作区里（此前落到程序目录）；系统 / 密钥 / 本系统自身拒；没有那个盘按 C 盘同样位置办
        save_to = str(fsafety.resolve_in_root(save_to))
    except fsafety.SafetyError as e:
        return f"整理结果不能放到那里：{e}"
    if src_folder:  # 相对位置＝本对话工作区里的，与 save_to、别的工具一致（原先按程序目录找：工作区里明明有也说没找到，撞上同名的还会去整理程序目录）
        try:
            found = fsafety.resolve_for_read(src_folder)
        except fsafety.SafetyError as e:
            return f"不能整理这个文件夹：{e}"
        denied = fsafety.permission_note(found)
        if denied:
            return denied
        if not found.is_dir():
            return f"没找到要整理的原始文件夹：{src_folder}（按「{found}」找的）。请确认路径。"
        src_folder = str(found)
    try:
        from chatlog_organizer.wechat_materials import (
            harvest_materials, harvest_from_wechat, extract_to_markdown,
            harvest_progress_text, extract_progress_text,
        )
    except Exception as e:  # noqa: BLE001
        return f"微信资料整理组件没装好，暂时整理不了（{e}）。"
    # 归集→抽文字稿这一段先前在对话里是**静默**的（面板早有进度、对话工具这条漏了·正是 #453 在
    # make_knowledge_base_doc 修过的姊妹缺口·一类毛病同类处一起修）——资料一多也要跑上一阵，别让用户
    # 对着不动的界面干猜。经 _t._task_status 实时播报归集/抽取进度，文案取 wechat_materials 的单一真源
    # harvest_progress_text / extract_progress_text，与面板、make_knowledge_base_doc 完全同口径。
    def _fwd(fmt):
        def _cb(e):
            t = fmt(e)
            if t:
                _t._task_status(t)
        return _cb
    try:
        _t._task_status(
            "正在归集明文资料（图片 / 文档 / 音视频原件，不需要密钥）…" if src_folder
            else "正在查找本机微信的明文资料并归集（图片 / 文档 / 音视频原件，不需要密钥）…"
        )
        h = (harvest_materials([src_folder], save_to, on_event=_fwd(harvest_progress_text)) if src_folder
             else harvest_from_wechat(save_to, on_event=_fwd(harvest_progress_text)))
        if h.collected:
            _t._task_status(f"已归集 {h.collected} 份资料，正在抽成文字稿（markdown）…")
            m = extract_to_markdown(h.dest_dir, on_event=_fwd(extract_progress_text))
        else:
            m = None
    except Exception as e:  # noqa: BLE001
        return f"整理资料时出了点问题（{e}）。过会儿再试一次。"

    if not h.collected:
        note = "；".join(h.notes) if h.notes else ""
        tail = f"（{note}）" if note else ""
        if src_folder:
            return f"「{src_folder}」里没找到能整理的资料（图片 / 文档 / 音视频原件）{tail}。换个文件夹再试试。"
        return f"没找到本机微信的明文资料可整理{tail}。可以让我整理某个指定文件夹（告诉我路径），或确认微信装在本机。"

    cats = "、".join(f"{c} {n} 份" for c, n in h.by_category.items() if n)
    parts = [f"已把资料归集整理好，放在「{h.dest_dir}」。共收下 {h.collected} 份（{cats}）。"]
    extra = []
    if h.duplicates:
        extra.append(f"重复的 {h.duplicates} 份只留了一份")
    if h.skipped_sensitive:
        extra.append(f"涉及密钥 / 凭据的 {h.skipped_sensitive} 份没收（保护隐私）")
    if h.dat_images:
        extra.append(f"另有 {h.dat_images} 张微信特殊格式图片(.dat)待解码、这次没收")
    if extra:
        parts.append("；".join(extra) + "。")
    if m is not None:
        parts.append(f"其中文档已抽成文字稿 {m.md_written} 篇。")
        if m.media_pending:
            parts.append(f"另有 {m.media_pending} 个音 / 视频没转成文字（本机没装语音识别模型、跳过了，不影响其它资料）。")
    parts.append("接下来可以让我把这些资料「整理成一本知识库 Word」（销售 / 产品 / 服务 / 品牌…你说哪种就出哪种）。简短把上面的清单告诉用户即可。")
    return {"text": "".join(parts), "side": {"display": f"已整理 {h.collected} 份资料"}}


def tool_make_knowledge_base_doc(args):
    """把资料汇编成一本可下载的「知识库」Word 成品（销售 / 产品 / 服务 / 品牌…开放式·可指定篇幅）。

    两种用法：①已归集好的「微信资料整理」文件夹（其下含「提取文字/」的 markdown）→ 直接汇编；
    ②给一个**原始文件夹** source_folder（「批量整理知识库」对话版）→ 先把它下面的明文资料归集、抽 markdown，
    再汇编，一步成稿。靠注入的对话模型逐份提炼→规划章节→逐章扩写成书（十万字靠「多章×每章数千字」撑起）。
    没注入对话模型 / 没料时友好告知，绝不编造空知识库。只读源、只拷出，绝不移动 / 删除任何原件。
    """
    _DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    import os

    folder = (args.get("folder") or args.get("dir") or "").strip()
    kb_type = (args.get("kb_type") or args.get("type") or "销售").strip() or "销售"
    title = (args.get("title") or "").strip() or None
    save_to = (args.get("save_to") or "").strip()
    src_folder = (args.get("source_folder") or args.get("source") or args.get("source_dir") or "").strip()
    _tw = args.get("target_words", args.get("targetWords"))
    try:
        target_words = int(str(_tw).strip()) if _tw not in (None, "") else None
        if target_words is not None and target_words <= 0:
            target_words = None
    except (TypeError, ValueError):
        target_words = None

    if not folder and src_folder:
        folder = src_folder  # 给了原始夹却没给落脚处 → 就在原始夹里整理（其下建「微信资料整理」）
    if not folder:
        return "请告诉我已归集好的「微信资料整理」文件夹在哪（我要从里面『提取文字』的 markdown 来汇编知识库）。"
    if not os.path.isdir(folder):
        return f"没找到这个文件夹：{folder}。请确认路径，或先让我做一遍「微信资料整理」把资料归集出来。"

    # 一键成稿（「批量整理知识库」对话版）：给了原始夹 src_folder，就先把它下面的明文资料归集进 <folder>/微信资料整理/、
    # 抽成 markdown，再走下面那套汇编——与面板「整理成知识库 Word」那个按钮、引擎 CLI knowledge-base 的 harvest-first
    # 同口径。归集幂等（重跑即续传、已收的认出不翻倍），多调一次也安全：补收新增、绝不翻倍。
    if src_folder:
        if not os.path.isdir(src_folder):
            return f"没找到要整理的原始文件夹：{src_folder}。请确认路径。"
        try:
            from chatlog_organizer.wechat_materials import (
                harvest_materials, extract_to_markdown,
                harvest_progress_text, extract_progress_text,
            )
        except Exception as e:  # noqa: BLE001
            return f"微信资料整理组件没装好，没法先归集（{e}）。"
        # 归集→抽文字稿这一小段先前在对话里是**静默**的（面板那条早有进度、对话工具漏了）——虽比后面汇编快，
        # 也别让用户对着不动的界面猜。经 _t._task_status 实时播报归集/抽取进度（文案取 wechat_materials 单一真源、
        # 与面板同口径）。这两段刻意不进「已用时」长阶段名单：它们只是快前奏、显跳动的计数就够；真正动辄几分钟、
        # 该显示已用时心跳的是随后的「逐份提炼→规划章节→逐章扩写」（那段由 compile 的 on_status 播报、前端认作长阶段）。
        def _fwd(fmt):
            def _cb(e):
                t = fmt(e)
                if t:
                    _t._task_status(t)
            return _cb
        try:
            _t._task_status("正在归集明文资料（图片 / 文档 / 音视频原件，不需要密钥）…")
            h = harvest_materials([src_folder], folder, on_event=_fwd(harvest_progress_text))
            if not h.collected:
                return f"「{src_folder}」里没找到能整理成知识库的资料（图片 / 文档 / 音视频原件）。换个文件夹再试试。"
            _t._task_status(f"已归集 {h.collected} 份资料，正在抽成文字稿（markdown）…")
            extract_to_markdown(h.dest_dir, on_event=_fwd(extract_progress_text))
        except Exception as e:  # noqa: BLE001
            return f"先归集资料时出了点问题（{e}）。过会儿再试，或先单独做一遍「微信资料整理」。"

    # 资料目录：可能直接给到归集根（其下含「提取文字/」），也可能给了上一层（其下嵌「微信资料整理/提取文字/」）。
    # 文件夹名取自归集端的单一真源常量（wechat_materials），与写入端焊死，绝不两端各写各的字面量致静默断链。
    try:
        from chatlog_organizer.wechat_materials import BASE_FOLDER as _mat_base, MD_FOLDER as _mat_md
    except Exception:  # noqa: BLE001 — 取不到常量也不更脆：退回与归集端一致的字面量
        _mat_base, _mat_md = "微信资料整理", "提取文字"
    cand = [folder, os.path.join(folder, _mat_base)]
    materials_dir = next((d for d in cand if os.path.isdir(os.path.join(d, _mat_md))), None)
    if not materials_dir:
        return (
            f"这个文件夹里没找到『提取文字』那一层（{folder}）——汇编知识库要先有抽好的 markdown 资料。"
            "请先让我做一遍「微信资料整理」（把明文资料归集起来、抽成 markdown），再来汇编。"
        )

    # 汇编靠对话模型逐份提炼、逐章扩写（cli.py 注入 set_chat_providers）。没注入就成不了书——友好告知，绝不硬来。
    if not _t._CHAT_PROVIDERS:
        return "现在没有可用的对话模型，没法把资料汇编成知识库。请在「模型 → 对话」里配置好对话模型，再让我汇编。"
    from . import digest as _digest

    # ★ 彻底根治对话窗口长任务卡死（用户 2026-08-08 真机：汇总知识要点挂死近一小时、0 CPU 死等代理，点「继续」又从头重跑 55 分钟）：
    #   先前对话版这条**漏接了面板早有的断点续做机制**——既没传 checkpoint_dir/run_id（挂死重来只能从零重炼），
    #   单次调用越墙钟硬超时必须穿透为 FatalModelTimeout 并退 75；普通模型错误才允许走回退链。
    #   这里保留显式断点与续做接线，与面板（cli.py knowledge-base）同口径：
    #   ① 稳定断点目录：按 资料目录+类型+标题+篇幅 定 key → 同一份活儿重跑/重开引擎命中同一断点，接着炼、绝不从头；
    #   ② raise_fatal_timeout=True：单次调用越 300 秒墙钟 → 抛 FatalModelTimeout（现在 _safe 也放行它）→ 本工具接住、
    #      有界重开续做；③ 动模型前先 emit kb_resumable，让后端无进展看门狗认出「可自动续做」而非杀了报错让用户重发。
    def _complete(system, user):
        return _digest._summarize(_t._CHAT_PROVIDERS, system, user, status_cb=_t._task_status,
                                  raise_fatal_timeout=True) or ""

    try:
        from chatlog_organizer.knowledge_base import compile_knowledge_base
    except Exception as e:  # noqa: BLE001
        return f"知识库汇编组件没装好，暂时汇编不了（{e}）。"

    # 稳定断点目录（受管根下 _kb_chat_checkpoint/<key>）：key = sha1(资料目录 + 类型 + 标题 + 目标字数)——
    #   同一份活儿（同资料、同参数）无论重跑还是被看门狗重开引擎，都命中同一断点，已炼的 digest/大纲/每小节全量沿用、
    #   只补没炼完的（绝不从头重炼、绝不漏料）。取不到受管根就退化为无断点（行为等同改造前，仍靠下面有界重开兜底）。
    _ckpt_dir = None
    try:
        import hashlib as _hl
        _key = _hl.sha1(
            ("\x00".join([materials_dir, kb_type, title or "", str(target_words or "")])).encode("utf-8", "replace")
        ).hexdigest()[:24]
        _ckpt_dir = str(fsafety.managed_root() / "_kb_chat_checkpoint" / _key)
        os.makedirs(_ckpt_dir, exist_ok=True)
    except Exception:  # noqa: BLE001 断点目录不可用 → 退化为无断点（不影响汇编本身）
        _ckpt_dir = None

    # 动模型前先告知后端「这条对话作业是可断点续做的知识库任务」——无进展看门狗据此**自动有界续做**（重开引擎接着炼），
    #   而不是像普通对话作业那样杀了报错让用户重发。带上断点目录，供后端观测/兜底（后端不直接读，纯做标记）。
    if _ckpt_dir:
        _t._task_event({"type": "kb_resumable", "checkpoint": _ckpt_dir, "kb_type": kb_type})

    # 有界·工具内自愈重开（用户 2026-08-08「自动续做+兜底报错」）：单次模型调用越墙钟硬超时 → FatalModelTimeout →
    #   这里接住、从盘上断点接着炼（已完成的小节全量跳过、绝不从头）。有上限（_KB_MAX_RESUMES）防无限重开叠泄漏线程；
    #   试满仍不返回则交由后端无进展看门狗兜底（杀引擎 + 如实报错，已炼内容留在盘上、下次可继续）。
    _KB_MAX_RESUMES = 6
    files = None
    _resume = 0
    while True:
        try:
            # on_status=_t._task_status：逐份提炼→规划章节→逐章扩写这一段动辄几分钟、全靠模型跑，必须把进度实时播报出来，
            # 否则用户干瞪眼几分钟（用户最恨的「死等」）。与面板那条（cli.py 的 knowledge-base：on_status=_status）
            # 同一个 compile_knowledge_base、同一份进度——面板早接了、对话工具这条先前漏接，这里补齐（同逻辑只留一处口径）。
            files = compile_knowledge_base(
                materials_dir, complete_fn=_complete, kb_type=kb_type,
                target_words=target_words, title=title, on_status=_t._task_status,
                checkpoint_dir=_ckpt_dir,
            )
            break
        except _digest.FatalModelTimeout as e:
            # 单次调用越墙钟硬超时（服务端慢滴漏能绕过 socket 超时）→ urllib 线程可能仍卡在系统 I/O，
            #   但本工具不必退整个引擎进程（那是面板 CLI 单命令进程的做法）：断点已把已炼内容落盘，直接**有界重开续做**。
            _resume += 1
            if _resume > _KB_MAX_RESUMES or not _ckpt_dir:
                # 无断点 / 重开次数用满：交由后端无进展看门狗兜底，这里如实收口（已炼内容留在盘上、下次可继续）。
                return (
                    f"汇编「{kb_type}知识库」时模型调用多次超时未返回（已自动从断点续做 {_resume - 1} 次仍未过）。"
                    "已炼好的内容都保存在断点里，稍后网络/模型恢复后再让我「继续汇编」即可接着做完，绝不从头重来、绝不漏料。"
                )
            _t._task_status(f"这一步模型调用超时了，正在从已保存的断点接着汇编（第 {_resume} 次续做，已炼内容不重来）…")
            continue
        except Exception as e:  # noqa: BLE001
            return f"汇编「{kb_type}知识库」时出了点问题（{e}）。资料可能太少或格式特殊，过会儿再试一次。"

    if not files:
        return (
            f"这批资料里没提炼出能成「{kb_type}知识库」的内容，所以我没有编造一本空知识库。"
            "可能是『提取文字』里还没有有效资料，或资料与该知识库主题关系不大——"
            "换个知识库类型（销售 / 产品 / 服务 / 品牌…）、或先补充些资料，再让我汇编一次。"
        )

    file_evs = []
    for fname, data in files:
        base = fname[:-5] if fname.lower().endswith(".docx") else fname  # ext 单独给，避免 .docx.docx
        ev = {"name": base, "mime": _DOCX, "ext": "docx", "b64": base64.b64encode(data).decode("ascii")}
        if save_to:
            ev["save_to"] = save_to  # 后端据此尝试存到本机指定位置（桌面等），存不了则只给下载
        file_evs.append(ev)

    name0 = file_evs[0]["name"]
    where = f"，并已尝试保存到{save_to}" if save_to else ""
    aim = f"，按约 {target_words} 字的篇幅来写" if target_words else ""
    text = (
        f"已把这些资料汇编成《{name0}》Word 成品（按「{kb_type}」视角分章梳理{aim}），"
        f"并已在对话里给用户下载卡片{where}。简短告诉用户知识库已生成、可下载查看即可，不必复述内容。"
        "（个别资料若没料会自动跳过、绝不硬凑；这是真档案文件，不是文字罗列。）"
    )
    return {"text": text, "side": {"files": file_evs}}


_FALLBACK_LIST_CAP = 8  # 回执里最多逐条列这么多段，多的只报数（工具回灌有字数上限，防刷屏）


def _fallback_note(info):
    """把 fulldoc 的逐段记账写成人话回执。全都过了 → 空串；否则逐段列出到底是哪几段：
      · 退回原文的段 →「（其中 N 段保留了原文、绝不丢内容：第 3 段（约 6000 字）保留原文；…）」；
      · **重做一次后仍明显短于原文、但已采用的段** → 同样逐段列出请用户核对。

    命门＝绝不丢字、也绝不静默交缩水稿：宁可在回执里老老实实说「第 7、12 段没能补齐」，
    也绝不端出一份看着完整、其实某几段被偷偷压过的成稿——那种段落已采用（丢了它换回没处理的原文才是弱化能力），
    但必须在回执里点名，不能混过去。
    措辞两个都得保住：「保留了原文」（既有回归断言盯着）与「第 N 段（约 X 字）保留原文」（本轮验收盯着）。"""
    fb = (info or {}).get("fallbacks") or []
    sh = (info or {}).get("short") or []
    rt = (info or {}).get("retries") or 0
    if not fb and not sh:
        return ""
    segs = []
    if fb:
        shown = fb[:_FALLBACK_LIST_CAP]
        items = "；".join("第 %d 段（约 %d 字）保留原文" % (d["index"] + 1, d["chars"]) for d in shown)
        more = "；…另 %d 段同样保留原文" % (len(fb) - len(shown)) if len(fb) > len(shown) else ""
        segs.append("其中 %d 段保留了原文、绝不丢内容：%s%s" % (len(fb), items, more))
    if sh:
        shown = sh[:_FALLBACK_LIST_CAP]
        items = "；".join("第 %d 段（产出仅约原文 %d%%）" % (d["index"] + 1, round((d.get("ratio") or 0) * 100))
                          for d in shown)
        more = "；…另 %d 段同样偏短" % (len(sh) - len(shown)) if len(sh) > len(shown) else ""
        segs.append("另有 %d 段重做一次后仍明显短于原文、已采用但请用户核对：%s%s" % (len(sh), items, more))
    if rt:
        segs.append("另有 %d 段首次产出偏短、已自动重做一次" % rt)
    return "（%s）" % "；".join(segs)


def _batch_transform_folder(folder, args):
    """文件夹批量逐段转换（2026-08-14·办公批量处理）：把 folder 里每个支持的文档逐个走 tool_transform_document
    的单文件全链（抽正文→逐段转换→出 Word），逐份容错、逐份出下载卡片。

    铁律：① 只处理支持的扩展名（docx/pdf/pptx/xlsx/txt/md/csv），其余跳过并如实告知；
    ② 某份失败不连累整批（记进 fails、继续下一份）；③ 逐份串行处理（每份内部已 4 路并发，外层串行防模型限流叠加）；
    ④ 全部产出自同一轮 side.files 逐份发卡（绝不丢产出）。"""
    from pathlib import Path as _P
    op_arg = (args.get("op") or "").strip().lower()
    target = (args.get("target") or args.get("lang") or "").strip() or None
    instruction = (args.get("instruction") or args.get("task") or "").strip()
    save_to = (args.get("save_to") or "").strip()
    _SUPPORTED = (".docx", ".pdf", ".pptx", ".xlsx", ".txt", ".md", ".csv")
    try:
        entries = sorted(folder.iterdir())
    except Exception as e:  # noqa: BLE001
        return f"读文件夹失败：{folder}（{e}）"
    files = [f for f in entries if f.is_file() and f.suffix.lower() in _SUPPORTED and not f.name.startswith("~$")]
    skipped = [f.name for f in entries if f.is_file() and f.suffix.lower() not in _SUPPORTED and not f.name.startswith(("~$", "."))]
    if not files:
        return f"「{folder.name}」里没有可转换的文档（支持 Word/PDF/PPT/Excel/txt/md/csv）。"
    _t._task_status(f"开始批量转换「{folder.name}」：共 {len(files)} 份文档，逐份处理…")
    all_files, done_names, fails = [], [], []
    fb_all = []  # 逐份汇上来的「保留原文」段（带文件名），批量回执照实列——绝不整批一句「都没缩水」蒙混
    sh_all = []  # 同上：重做后仍明显短于原文、已采用但值得核对的段（点名，不许混在「都没缩水」里过去）
    for i, fp in enumerate(files, 1):
        _t._task_status(f"批量转换中… 第 {i}/{len(files)} 份「{fp.name}」")
        sub = {
            "source_path": str(fp),
            "op": op_arg, "target": target, "instruction": instruction,
            # 每份成品名＝原名去后缀 + 操作名（批量时绝不共用同一个 title，否则互相覆盖、用户分不清）
            "title": f"{fp.stem}·{_batch_op_label(op_arg, instruction, target)}",
        }
        if save_to:
            sub["save_to"] = save_to
        try:
            r = tool_transform_document(sub)
        except Exception as e:  # noqa: BLE001 单份异常不连累整批
            r = f"处理失败：{e}"
        if isinstance(r, dict) and isinstance(r.get("side"), dict):
            evs = r["side"].get("files") or ([r["side"]["file"]] if r["side"].get("file") else [])
            if evs:
                all_files.extend(evs)
                done_names.append(fp.name)
                _m = (r.get("meta") or {}).get("fulldoc") or {}
                fb_all.extend({"index": d["index"], "chars": d["chars"], "file": fp.name}
                              for d in (_m.get("fallbacks") or []))
                sh_all.extend({"index": d["index"], "ratio": d.get("ratio") or 0, "file": fp.name}
                              for d in (_m.get("short") or []))
                continue
        # 没产出文件＝这份失败（r 是 str 错误话术 / 空 side）
        fails.append(f"{fp.name}（{(r if isinstance(r, str) else '未产出').strip()[:60]}）")
    if not all_files:
        return f"批量转换没能产出任何成品（{len(files)} 份都失败了）。逐份原因：{'；'.join(fails[:6])}"
    _opdesc = _batch_op_label(op_arg, instruction, target)
    skip_note = f"；跳过 {len(skipped)} 个不支持的文件（{'、'.join(skipped[:5])}{'…' if len(skipped) > 5 else ''}）" if skipped else ""
    fail_note = f"；{len(fails)} 份失败（{'；'.join(fails[:4])}{'…' if len(fails) > 4 else ''}）" if fails else ""
    # 缩水口径按实报：只要有任何一份里有段落退回原文、或有段落重做后仍明显偏短，
    # 就绝不说「每份都一字不缩水」，逐条列出是哪份的第几段。
    _claims = []
    if fb_all:
        _claims.append("其中 %d 段保留了原文（%s%s）" % (
            len(fb_all),
            "、".join("「%s」第 %d 段（约 %d 字）保留原文" % (d["file"], d["index"] + 1, d["chars"])
                      for d in fb_all[:5]),
            "…" if len(fb_all) > 5 else ""))
    if sh_all:
        _claims.append("另有 %d 段重做后仍明显短于原文、已采用但请核对（%s%s）" % (
            len(sh_all),
            "、".join("「%s」第 %d 段（仅约原文 %d%%）" % (d["file"], d["index"] + 1, round(d["ratio"] * 100))
                      for d in sh_all[:5]),
            "…" if len(sh_all) > 5 else ""))
    shrink_claim = ("每份都整本逐段全文转换、未缩水（不是摘要）。" if not _claims else
                    "；".join(_claims) + "，其余各段已逐段全文转换——**绝不可宣称每份都没有缩水**，如实转告。")
    text = (
        f"已批量转换「{folder.name}」文件夹：{len(done_names)} 份文档全部逐段{_opdesc}、各出一个 Word 成品"
        f"（共 {len(all_files)} 个文件，逐份给了下载卡片）{skip_note}{fail_note}。"
        + shrink_claim + "简短告诉用户批量完成、成功几份即可，不必复述内容。"
    )
    return {"text": text, "side": {"files": all_files}}


def _batch_op_label(op, instruction, target):
    """批量转换的操作中文名（成品文件名+汇报用）。"""
    if op == "translate":
        return f"{target or '英文'}译文"
    if op in ("proofread", "polish", "verbatim"):
        return {"proofread": "校对稿", "polish": "润色稿", "verbatim": "整理稿"}[op]
    s = (instruction or "") + (target or "")
    if "翻" in s or "译" in s:
        return f"{target or '英文'}译文"
    if "校对" in s:
        return "校对稿"
    if "润色" in s:
        return "润色稿"
    return "整理稿"


# ── RPA 流程自动化·对话接面（第十一大类插件·用户 2026-08-16 模型优先原则）──
# 四件套之一：工具实现。与面板/CLI/后端共用同一 FlowStore（同一数据根）、同一回放引擎、同一运行历史。
# 安全：rpa_run_flow 执行的每个动作都走 run_tool 的既有权限闸（浏览器/桌面/命令/读写文件各自授权），
# 绝不旁路——未授权的动作那一步如实失败并写进回执，绝不假装成功。

















def tool_split_document(args):
    """把一份大文档**确定性拆分**成多份成品（不调模型、原样切分，绝不丢内容）。

    三种形态（按文件类型自动判）：
      · Excel：给 column（列名/列号）→ 按该列的值分组拆成几个 Excel（如按「地区」列拆）。
      · PDF：给 per_pages（每 N 页一份）或 ranges（页码段如「1-10,11-20」）→ 按页拆，原版式保留。
      · Word/文本：按一级标题（# / Heading 1）拆成几份 Word，每章一份。
    诚实：拆不出（没这列/没有章节标题/页码越界）如实报，绝不硬凑；空组/空段不落盘。"""
    from . import docsplit as _ds

    source_path = (args.get("source_path") or args.get("path") or args.get("file") or "").strip()
    if not source_path:
        return "请给要拆分的文档路径（source_path），如「资料.pdf」或「销售表.xlsx」。"
    try:
        sf = fsafety.resolve_in_root(source_path)
    except fsafety.SafetyError as e:
        return str(e)
    if not sf.exists() or sf.is_dir():
        return f"找不到这个文件：{source_path}"
    ext = sf.suffix.lower()
    title = (args.get("title") or "").strip() or sf.stem
    save_to = (args.get("save_to") or "").strip()

    def _ev(name, data, e, mime):
        ev = {"name": name, "mime": mime, "ext": e, "b64": base64.b64encode(data).decode("ascii")}
        if save_to:
            ev["save_to"] = save_to
        return ev

    if ext in (".xlsx", ".xlsm", ".csv"):
        column = (args.get("column") or args.get("by") or "").strip()
        if not column:
            return "拆分 Excel 请给 column 参数——按哪一列的值分组拆（列名如「地区」、或列号如 A / 1）。"
        _t._task_status(f"按「{column}」列拆分「{sf.name}」…")
        info = {}
        try:
            parts, skipped = _ds.split_excel_by_column(sf, column, title, info=info)
        except Exception as e:  # noqa: BLE001
            return f"拆分失败：{e}"
        hr, cols = info.get("header_row"), " / ".join(info.get("header") or [])
        if not parts:  # 没拆出来：说清表头在第几行、实际有哪些列（2026-09-27 云端自检 F-01）
            if hr is None:
                return f"「{sf.name}」里没读出表格内容（空表，或不是表格）。"
            if info.get("col") is None:
                return f"在「{sf.name}」里没找到「{column}」这一列。表头在第 {hr} 行，实际列名：{cols}。照列名或列号（A / B / C…）重试。"
            return f"「{sf.name}」表头（第 {hr} 行）下面没有数据行，或「{column}」这一列全是空的，没法按它分组。"
        mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        evs = [_ev(f"{title}-{name}", data, "xlsx", mime) for name, data in parts]
        skip_note = f"；{skipped} 行该列为空未归入任何分组（已如实跳过、没丢）" if skipped else ""
        cnt = info.get("counts") or []
        per = "、".join(f"{k} {n} 行" for k, n in cnt[:12]) + (f" 等 {len(cnt)} 组" if len(cnt) > 12 else "")
        ban = info.get("banner") or []
        head = (f"表头取自原表第 {hr} 行（{cols}），上面的「{ban[0][:30]}」是标题条、没当数据" if ban
                else f"表头取自第 {hr} 行（{cols}）")
        bad = info.get("mismatch") or []
        chk = (f"；⚠️ 读回核对有 {len(bad)} 份表头或行数对不上（{'、'.join(bad[:5])}），交付前请打开看一眼" if bad
               else "；逐份读回核对过：表头一致、每一格都对得上")
        oth = info.get("others") or []
        sheet_note = (f"（这本表有 {len(oth) + 1} 张工作表，拆的是当前那张「{info.get('sheet')}」；"
                      f"「{'」「'.join(oth[:5])}」没动——要拆它们请先在表格软件里切到那张再存一份）") if oth else ""
        text = (f"已按「{column}」列把「{sf.name}」拆成 {len(parts)} 个 Excel 表（每组一份，各给下载卡片）：{per}。"
                f"{head}，表头行本身不算一组{skip_note}{chk}。每份第 1 行是标题条、第 2 行是表头、下面是这一组的数据。"
                f"{sheet_note}简短告知拆分完成、共几份即可。")
        return {"text": text, "side": {"files": evs}}

    if ext == ".pdf":
        per_pages = int(args.get("per_pages") or args.get("per") or 0)
        ranges = (args.get("ranges") or args.get("pages") or "").strip()
        if not per_pages and not ranges:
            return "拆分 PDF 请给 per_pages（每几页拆一份，如 20）或 ranges（页码段如「1-10,11-20」）。"
        _t._task_status(f"按页拆分「{sf.name}」…")
        try:
            parts, total = _ds.split_pdf(sf, per_pages=per_pages, ranges=ranges)
        except Exception as e:  # noqa: BLE001
            return f"拆分失败：{e}"
        if not parts:
            return f"没拆出来——这份 PDF 共 {total} 页，请检查页码范围（per_pages 或 ranges）是否在 1~{total} 之间。"
        mime = "application/pdf"
        evs = [_ev(f"{title}-{name}", data, "pdf", mime) for name, data in parts]
        text = (f"已把「{sf.name}」（共 {total} 页）按页拆成 {len(parts)} 份 PDF（原版式保留，各给下载卡片）。"
                "简短告知拆分完成、共几份即可。")
        return {"text": text, "side": {"files": evs}}

    if ext in (".docx", ".txt", ".md"):
        _t._task_status(f"按章节拆分「{sf.name}」…")
        try:
            parts, _pre = _ds.split_word_by_heading(sf, title)
        except Exception as e:  # noqa: BLE001
            return f"拆分失败：{e}"
        if not parts:
            return f"「{sf.name}」里没有找到一级标题（# 或「标题 1」样式），没法按章节拆。请先在文档里用一级标题分好章，再来拆。"
        mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        evs = [_ev(f"{title}-{name}", data, "docx", mime) for name, data in parts]
        text = (f"已按一级标题把「{sf.name}」拆成 {len(parts)} 份 Word（每章一份、正文原样保留，各给下载卡片）。"
                "简短告知拆分完成、共几份即可。")
        return {"text": text, "side": {"files": evs}}

    return f"暂不支持拆分 {ext or '这种'} 文档。目前支持：Excel（xlsx / xlsm）/ CSV（按列分组拆）、PDF（按页拆）、Word/txt/md（按章节拆）。"


def tool_merge_documents(args):
    """把多份同类型文档**确定性合并**成一份成品（不调模型、原样拼接，绝不摘要/改写）。

    三种形态（按文件类型自动判）：
      · 多份 Excel/CSV → 一个 Excel：表头一致纵向合并（加「来源」列追溯）；表头不一致各占一个 sheet。
      · 多份 PDF → 一个 PDF：按顺序逐页拼接，原版式原样保留。
      · 多份 Word/txt/md → 一个 Word：按源文件分节（每份一个标题），正文原样拼接。
    逐份容错：某份读不了/损坏记进失败清单、继续下一份，绝不让一份坏档连累整批。
    输入：paths（多个路径数组）或 dir（一个文件夹，自动收里面支持的文档）。"""
    from . import docmerge as _dm

    paths = args.get("paths") or args.get("files") or []
    if isinstance(paths, str):
        paths = [paths]
    dir_arg = (args.get("dir") or args.get("folder") or args.get("path") or "").strip()
    title = (args.get("title") or "").strip()

    items = []  # [(来源名, Path)]
    if dir_arg:
        try:
            folder = fsafety.resolve_in_root(dir_arg)
        except fsafety.SafetyError as e:
            return str(e)
        if not folder.is_dir():
            return f"没找到这个文件夹：{dir_arg}"
        _SUP = _dm.EXCEL_EXTS + _dm.PDF_EXTS + _dm.WORD_EXTS
        try:
            cands = [f for f in sorted(folder.iterdir())
                     if f.is_file() and f.suffix.lower() in _SUP and not f.name.startswith(("~$", "."))]
        except Exception as e:  # noqa: BLE001
            return f"读文件夹失败：{dir_arg}（{e}）"
        items = [(f.name, f) for f in cands]
    else:
        for p in paths:
            ps = str(p).strip()
            if not ps:
                continue
            try:
                f = fsafety.resolve_in_root(ps)
            except fsafety.SafetyError as e:
                return str(e)
            if not f.exists() or f.is_dir():
                return f"找不到这个文件：{ps}"
            items.append((f.name, f))

    if len(items) < 2:
        return "合并至少需要 2 份文档。请用 paths 给多个文件路径，或用 dir 指到一个装有多份文档的文件夹。"

    mode = _dm.classify_merge_mode([f.suffix.lower() for _, f in items])
    if mode is None:
        kinds = sorted({f.suffix.lower() for _, f in items})
        return ("这些文档类型不一致（%s），没法合并成一份。请分开——同类型的放在一起合并："
                "Excel 跟 Excel、PDF 跟 PDF、Word/文本跟 Word/文本。" % "、".join(kinds))

    _t._task_status(f"开始合并 {len(items)} 份文档（{mode}）…")
    if mode == "excel":
        title = title or "合并表"
        data, note, fails = _dm.merge_excels(items, title)
        ext, mime = "xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        what = "一个 Excel 表"
    elif mode == "pdf":
        title = title or "合并文档"
        data, npages, fails = _dm.merge_pdfs(items, title)
        note = f"共 {npages} 页"
        ext, mime = "pdf", "application/pdf"
        what = "一个 PDF"
    else:
        title = title or "合并文档"
        data, cnt, fails = _dm.merge_words(items, title)
        note = f"含 {cnt} 份内容"
        ext, mime = "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        what = "一份 Word"

    if not data:
        reasons = "；".join(f"{n}（{r}）" for n, r in fails[:6])
        return f"没能合并出成品（{len(items)} 份都没能读入）。{('原因：' + reasons) if reasons else ''}"
    ev = {"name": title, "mime": mime, "ext": ext, "b64": base64.b64encode(data).decode("ascii")}
    if save_to := (args.get("save_to") or "").strip():
        ev["save_to"] = save_to
    fail_note = f"；{len(fails)} 份没能并入（{'、'.join(n for n, _ in fails[:5])}）" if fails else ""
    text = (
        f"已把 {len(items) - len(fails)} 份文档合并成{what}《{title}》（{note}），并给了下载卡片{fail_note}。"
        "合并是原样拼接（绝不摘要、不改写内容）。简短告诉用户已合并完成即可，不必复述内容。"
    )
    return {"text": text, "side": {"file": ev}}


def tool_transform_document(args):
    """把一份长文档**逐段全文转换**成可下载的 Word 成品：翻译 / 校对 / 润色 / 逐字规整——整本输出、一字不缩水。

    与 make_document 的分工：make_document 是"你把成品写进 content 再出文件"；本工具是"给一份**长原文**
    （source_path 指你写好的原文文件、或**用户刚上传的 Word/PDF/PPT/Excel 附件名**，或 content 直接给原文），
    系统按段切开、每段交对话模型**全文转换**、再按原序拼回整本出 Word"——产出 ≥ 原文，专治"逐字翻译 /
    校对 / 润色整本几万几十万字"这类绝不能压成纪要的活。要翻译/校对用户上传的 Word/PDF 等附件，**直接把附件
    文件名当 source_path 传**即可（系统会自动抽出其正文，绝不会把文档当乱码）；某段临时失败就退回该段原文
    （绝不丢内容），整本照出；超长自动分卷、每卷各一个文件。
    """
    _DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    from . import fulldoc as _fulldoc

    instruction = (args.get("instruction") or args.get("task") or "").strip()
    op_arg = (args.get("op") or "").strip().lower()
    target = (args.get("target") or args.get("lang") or "").strip() or None
    title = (args.get("title") or "").strip()
    save_to = (args.get("save_to") or "").strip()
    content = args.get("content") or args.get("text") or ""
    source_path = (args.get("source_path") or args.get("from_file") or "").strip()

    # —— 文件夹批量转换（2026-08-14·办公批量处理）：source_path 指向一个文件夹 → 逐个处理里面的支持文档，
    #   每份各出一个 Word 成品、逐份容错（某份失败不连累整批）。模型不用再「一份调一次、每份过一整轮对话循环」。
    if not (content or "").strip() and source_path:
        try:
            _bf = fsafety.resolve_in_root(source_path)
        except fsafety.SafetyError:
            _bf = None
        if _bf is not None and _bf.is_dir():
            return _batch_transform_folder(_bf, args)

    # 取原文：优先 source_path（你写好/落盘的原文文件，或用户上传的附件），否则 content。
    _sub_note = ""  # 按名兜到的是「别处的同名文件」时回执首行那句说明（见 _t._substitute_note）
    if not (content or "").strip() and source_path:
        try:
            sf = fsafety.resolve_in_root(source_path)  # 硬护栏：越界 / 敏感 → 拒
            _resolve_err = None
        except fsafety.SafetyError as e:
            sf, _resolve_err = None, str(e)
        # 字面路径找不到：模型多半照"附件显示名"给了裸名（如「汪总文档.docx」），真身落在
        # _pending_uploads/汪总文档_<指纹>.docx——按名兜回本轮上传清单（与 read_file 同一兜底；改一处先摸全链），
        # 免得明明上传了却报"文件不存在"（用户 2026-06-28 真机：上传 docx 让翻译、先报找不到、又把外文当乱码）。
        if sf is None or (not sf.exists()) or sf.is_dir():
            rec = _t._match_uploaded_file_by_name(source_path)
            alt = None
            if rec:
                try:
                    alt = fsafety.resolve_in_root(rec.get("path") or "")
                except fsafety.SafetyError:
                    alt = None
            if alt and alt.exists() and not alt.is_dir():
                sf = alt
                _sub_note = _t._substitute_note(source_path, alt, rec.get("name"))  # 用了别处的同名文件：首行明说（F-08）
            elif _resolve_err:
                return _resolve_err
            else:
                return f"source_path 指的文件不存在、或那是个文件夹：{source_path}"
        try:
            if sf.stat().st_size > 64 * 1024 * 1024:  # >64MB 整本读进内存吃不消；超大先拆章或走采集仓分卷
                return (
                    f"「{source_path}」太大（>64MB），整本读进来内存吃不消。"
                    "请先按章节拆成几个文件分别逐段转换，或走采集仓分卷处理（绝不缩水）。"
                )
        except OSError:
            pass
        # 按扩展名取正文：Office/PDF 必须**抽正文**（与 read_file 同口径），绝不把 zip/二进制当文本读——
        # 否则模型只看到「PK…」二进制，会把整篇外文判成"原文为乱码、无法翻译"（用户 2026-06-28 真机：
        # 上传蒙古文 docx 要翻成中文、结果整本输出全是"原文为乱码"）。txt/md/csv/代码等纯文本照旧按字节解码。
        _sext = sf.suffix.lower().lstrip(".")
        if _sext in ("docx", "pdf", "pptx", "xlsx", "doc", "ppt", "xls"):
            extracted = _t._extract_office_text(sf, _sext)
            if extracted is None:  # 老 .ppt/.xls 二进制 或 加密/损坏文档（与 read_file 同口径）
                if _sext in ("ppt", "xls"):
                    return f"「{source_path}」是老版 {_sext} 二进制格式（本版只直读老 .doc），请在 Office 里另存为 .{_sext}x 再发我，就能逐段翻译/转换了。"
                return f"「{source_path}」没能读出文字（可能是加密、损坏或异常的 {_sext} 文档），请在 Office 里另存为 .docx 再发我。"
            if "没能解析出文字：" in extracted:  # _t._extract_office_text 解析异常返回的说明串：如实回报，绝不拿它当"原文"去翻译
                return f"「{source_path}」没能读出文字：{extracted}建议在 Office 里另存为 .docx 再发我。"
            if not extracted.strip():  # 扫描件/纯图/空文档
                return f"「{source_path}」没解析出文字（可能是扫描件/纯图/空文档）——扫描件请先 OCR 成文字、或改用「保留版式翻译」再来逐段转换。"
            content = extracted
        else:
            try:
                raw = sf.read_bytes()
                try:
                    content = raw.decode("utf-8")
                except UnicodeDecodeError:
                    content = _t._decode_text(raw)  # 非 UTF-8（老 .txt 常是 GBK）也照样读得出
            except Exception as e:  # noqa: BLE001
                return f"读 source_path 失败：{source_path}（{e}）"
    if not (content or "").strip():
        return (
            "没拿到要转换的原文。请把**要逐字翻译 / 校对 / 润色 / 规整的完整原文**放进 content，"
            "或先用 write_file 把原文写进一个文件、再用 source_path 指它（适合几万 / 几十万字超长原文）。"
            "（用户上传的 Word/PDF/PPT/Excel 附件，直接把它的文件名当 source_path 传进来即可——"
            "本工具会自动找到那份上传文件并抽出正文，不用你先复述原文。）"
        )

    # 判操作类型：显式 op 最优先；否则从这句指令 / 标题里判（拿不准归 verbatim 逐字规整、最忠实）。
    if op_arg in ("translate", "proofread", "polish", "verbatim"):
        op = op_arg
        if op == "translate" and not target:
            _, target = _fulldoc.classify_op(instruction or "翻译")
    else:
        op, target = _fulldoc.classify_op(instruction or title)
    if op == "translate" and not target:
        target = "英文"

    # 逐段全文转换全靠注入的对话模型（cli.py set_chat_providers）。没注入就成不了——友好告知，绝不硬来。
    if not _t._CHAT_PROVIDERS:
        return "现在没有可用的对话模型，没法逐段转换全文。请在「模型 → 对话」里配置好对话模型再来。"
    from . import digest as _digest

    def _complete(system, user):
        # 限流退避（_summarize 内部会守着等配额、绝不换家计费）那几分钟必须有声——否则界面上就是几分钟死等。
        # 播报里必须带「逐段」二字：前端 isTimedStatus 靠它认长阶段，不带就每退避一次「已用时」归零（timedStatus 的老坑）。
        def _st(m):
            cur, tot = _fulldoc.current_segment()
            _t._task_status(f"逐段处理中… 第 {cur}/共 {tot} 段等配额重试中：{m}" if cur else f"逐段处理中… {m}")

        return _digest._summarize(_t._CHAT_PROVIDERS, system, user, status_cb=_st) or ""

    try:
        out, total, fails, info = _fulldoc.transform_fulltext(
            _complete, content, op, target=target, status_cb=_t._task_status,
        )
    except Exception as e:  # noqa: BLE001
        return f"逐段转换时出了点问题（{e}）。过会儿再试，或先把原文拆短一点。"
    if not (out or "").strip():
        return "逐段转换没产出内容（原文可能是空的）。"

    # 成稿名：没传 title 就按操作类型起个默认名。
    _opname = {"translate": f"{target or '英文'}译文", "proofread": "校对稿", "polish": "润色稿", "verbatim": "整理稿"}
    name = title or _opname.get(op, "整理稿")

    # 整本出 Word，超长自动分卷（每卷各一个文件，全文一字不少；只在行边界切、绝不丢字）。
    file_evs = []

    def _ev(fname, data, body=None):
        ev = {"name": fname, "mime": _DOCX, "ext": "docx", "b64": base64.b64encode(data).decode("ascii")}
        if save_to:
            ev["save_to"] = save_to  # 后端据此尝试存到本机指定位置（桌面等），存不了则只给下载
        return _attach_preview(ev, body)  # T144：整理稿正文随事件带出（分卷各带各卷）

    from .docgen import markdown_to_docx  # 延迟导入（顶层不背·见文件头说明）

    try:
        vols = _t._split_markdown_volumes(out)
        if len(vols) == 1:
            file_evs.append(_ev(name, markdown_to_docx(name, out), out))
        else:
            for i, vol in enumerate(vols, 1):
                vtitle = "%s（卷%d·共%d）" % (name, i, len(vols))
                file_evs.append(_ev(vtitle, markdown_to_docx(vtitle, vol), vol))
    except Exception as e:  # noqa: BLE001
        return f"生成 Word 文件失败：{e}"

    _opdesc = {"translate": f"翻译成{target or '英文'}", "proofread": "校对", "polish": "润色", "verbatim": "逐字规整"}.get(op, "整理")
    # ★T125：与 make_document 同一把尺（去记号计字·≈Word 的「字符数(不计空格)」）
    _n = _t.plain_len(out)
    size_note = ("（约 %.1f 万字·去记号计字）" % (_n / 10000)) if _n >= 10000 else ("（%d 字·去记号计字）" % _n)
    # 目标字数在这条链路上**只用于如实对账**：逐段全文转换的产出跟着原文走，绝不据此截断（那是丢内容）、
    # 也绝不写差额账去逼模型给译文注水（那是把「写够」变成「看起来写够」）。
    _tw = _int_arg(args, "target_words", "targetWords")
    if _tw > 0 and _n < int(_tw * _t.SHORTFALL_RATIO):
        size_note += ("（对账：目标 %d 字、实际 %d 字——本工具是逐段全文转换，产出长度跟着原文走，"
                      "没有注水也没有截断；要更长的成品请改用 make_document 自己写）" % (_tw, _n))
    # 逐段记账按实报：哪几段没能补齐、哪几段重做后仍偏短，都逐段列出来（绝不静默交缩水稿）；
    # **只有一段都没退回、也一段都不偏短时**才敢说「未缩水」。
    fail_note = _fallback_note(info)
    if not fail_note:
        shrink_claim = "整本逐段全文转换，未缩水（不是摘要）。"
    elif fails:
        shrink_claim = ("上面列出的段落保留了原文，其余各段已逐段全文转换；"
                        "**绝不可对用户宣称整本没有缩水**，务必如实把保留原文的段落转告用户。")
    else:
        shrink_claim = ("各段都已逐段全文转换、一段都没退回原文，但上面列出的段落重做后产出仍明显短于原文；"
                        "**绝不可对用户宣称整本没有缩水**，请如实提醒用户核对那几段。")
    nvol = len(file_evs)
    where = f"，并已尝试保存到{save_to}" if save_to else ""
    if nvol > 1:
        text = (
            f"已把全文逐段{_opdesc}、按原序拼成《{name}》Word 成品{size_note}{fail_note}。正文较长，"
            f"已【自动分成 {nvol} 卷】各出一个文件，并已在对话里给用户 {nvol} 张下载卡片（卷1…卷{nvol}，全文一字不少）{where}。"
            + shrink_claim + "简短告诉用户文件已分卷生成、共几卷即可，不必复述内容。"
        )
        return _t._lead_note({"text": text, "side": {"files": file_evs}, "meta": {"fulldoc": info}}, _sub_note)
    text = (
        f"已把全文逐段{_opdesc}、按原序拼成《{name}》Word 成品{size_note}{fail_note}，"
        f"并已在对话里给用户一张下载卡片{where}。"
        + shrink_claim + "简短告诉用户文件已生成、可下载查看即可，不必复述内容。"
    )
    return _t._lead_note({"text": text, "side": {"file": file_evs[0]}, "meta": {"fulldoc": info}}, _sub_note)
