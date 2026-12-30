# -*- coding: utf-8 -*-
"""PPT 子命令族（2026-08-23 从 cli.py 等价拆出·方案 4.10 延续）：
pptx2pdf（离线渲染成 PDF）/ ppt_source（出 PPT 源码）/ ppt_edit（就地精修）/ ppt_write（按框保格式写）/
ppt_redraw_inplace（画布标注重绘回填）/ ppt_render（渲染成图/视频）。
build_parser 分发表与既有测试（直引 cli.cmd_ppt_*）全部零改动——cli.py 在文件头部原样再导出。
"""
import argparse  # noqa: F401
import base64
import json
import os
import sys

from .cli_studio import _emit  # 事件输出同一处（cli_studio 与 cli 共享·测试直引面不变）


def cmd_pptx2pdf(_args: argparse.Namespace) -> None:
    """把**已有 .pptx 文件本体**真转成幻灯版 PDF：从 stdin 读 {pptx_b64, name?}，输出 {type:file, b64} 后 done。
    随包自足（PIL + stdlib zip/xml，抽每页文字再幻灯版渲染），**不依赖 LibreOffice**——契合"打包给同事零安装"。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    try:
        from .pdfgen import pptx_to_slides_pdf

        pptx = base64.b64decode(req.get("pptx_b64") or "")
        if not pptx:
            _emit({"type": "error", "error": "没收到 PPT 文件内容"})
            return
        data = pptx_to_slides_pdf(pptx)
        _emit(
            {
                "type": "file",
                "name": req.get("name") or "演示文稿",
                "mime": "application/pdf",
                "ext": "pdf",
                "b64": base64.b64encode(data).decode("ascii"),
            }
        )
        _emit({"type": "done"})
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": str(e)})


def cmd_ppt_source(_args: argparse.Namespace) -> None:
    """取「PPT 可编辑源」（右击下载卡·在线编辑·§六）：从 stdin 读 {pptx_b64 | path, name?}，
    把一份**已有 .pptx** 尽力还原成可编辑大纲（老 PPT 没有可编辑存档时的兜底），
    输出一条 {type:result, title, subtitle, markdown, pages, derived:true} 后 done。
    诚实边界：还原「文字 + 结构」，背景图 / 定位 / 装饰等视觉样式不保证（derived=true）。缺 python-pptx 优雅报错。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    # —— 优先「真·源大纲」旁车（生成 / 上次编辑这份 PPT 时随成品存下的**原始大纲**，后端从 <uuid>.pptx.source 读出转发）——
    #    有它就直接用真源、**不反读**：编辑后重渲与原件分毫不差（derived=false）。这是「排版没按原本来」「版式按钮像改了所有页」
    #    的根治——反读大纲有损（页数都能对不上），改用真源后重渲＝首次生成的确定性同一条 markdown_to_pptx，逐页一模一样。
    #    旁车缺失（老 PPT）或异常 → 自动回落下方「从 .pptx 反读」的诚实兜底（derived=true），绝不因此打不开编辑。
    _src = req.get("source")
    if isinstance(_src, dict) and (_src.get("markdown") or "").strip():
        try:
            from .pptxgen import _parse_outline, annotate_pages_layout, ppt_layout_catalog, ppt_style_catalog
            from .ppt_icons import ppt_icon_catalog

            _md = _src["markdown"]
            _deck_title = (_src.get("title") or "").strip() or (req.get("name") or "").strip() or "演示文稿"
            try:
                _parsed = _parse_outline(_deck_title, _md)
                _pages_out = annotate_pages_layout(_deck_title, _parsed.get("pages") or [])
                _subtitle = (_src.get("subtitle") or "").strip() or (_parsed.get("subtitle") or "")
            except Exception:  # noqa: BLE001 派生失败不连累真源：pages 退空、subtitle 退旁车值（前端仍可改大纲重渲）
                _pages_out = []
                _subtitle = (_src.get("subtitle") or "")
            _emit(
                {
                    "type": "result",
                    "title": _deck_title,
                    "subtitle": _subtitle,
                    "markdown": _md,
                    "pages": _pages_out,
                    "catalog": ppt_layout_catalog(),
                    "styles": ppt_style_catalog(),  # 前端「风格」下拉的全部内置主题目录
                    "icons": ppt_icon_catalog(),  # 前端「给要点配图标」选择器的全部语义图标目录（名字＋中文标签＋分组＋内联 SVG）
                    "derived": False,  # 真源、非反读：编辑后重渲与原件一模一样
                    # 把首次生成的整份选项一并回给面板，令重渲的风格 / 配图 / LOGO 也与原件同口径（不只文字结构保真）
                    "style": (_src.get("style") or ""),
                    "use_logo": bool(_src.get("use_logo")),
                    "with_images": bool(_src.get("with_images", True)),
                }
            )
            _emit({"type": "done"})
            return
        except ImportError:
            _emit({"type": "error", "error": "当前环境还没装 PPT 组件（python-pptx），暂时无法编辑这份 PPT。"})
            return
        except Exception:  # noqa: BLE001 旁车整体异常 → 回落反读兜底（绝不因旁车问题打不开编辑）
            pass
    path = (req.get("path") or "").strip()
    pptx_b64 = req.get("pptx_b64") or ""
    if not path and not pptx_b64:
        _emit({"type": "error", "error": "没收到要还原的 PPT（缺 path 或 pptx_b64）"})
        return
    tmp_path = None
    try:
        from .pptxgen import (
            extract_pptx_outline,
            pages_to_markdown,
            _parse_outline,
            annotate_pages_layout,
            coalesce_reparsed_sections,
            ppt_layout_catalog,
            ppt_style_catalog,
        )
        from .ppt_icons import ppt_icon_catalog

        if not path:
            import tempfile

            data = base64.b64decode(pptx_b64)
            if not data:
                _emit({"type": "error", "error": "PPT 文件内容为空"})
                return
            fd, tmp_path = tempfile.mkstemp(suffix=".pptx")
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            path = tmp_path
        outline = extract_pptx_outline(path)
        markdown = pages_to_markdown(outline.get("pages") or [], subtitle=outline.get("subtitle"))
        deck_title = (outline.get("title") or "").strip() or (req.get("name") or "").strip() or "演示文稿"
        # 逐页标注「真实会用的版式」供在线可视化编辑：**重解析** markdown 再加注——因为 extract_pptx_outline 还原出的
        # bullets 只有 {text,level}、没有 _parse_outline 据要点文字派生的数字卡/条形位，直接对它加注会把数字页误判成
        # 竖卡。故先 pages_to_markdown→_parse_outline 走一遍对称往返拿到带派生位的 pages，再 annotate（复用 _decide_layout
        # 唯一真源），保证面板显示的版式与真正重渲**同源一致**。任何异常都回落到还原出的原始 pages（绝不因加注失败破坏往返）。
        # ⚠️ #609 右侧表单"差一页/错位"根治：_parse_outline 会把「本已是一张幻灯片」的内容**二次拆页**（按竖卡高度），
        #    致可编辑页数 > 成品内容幻灯片数，而缩略图↔表单的回指(infer_preview_roles.section)是**按内容幻灯片逐张计**——
        #    两者页数一对不上就整体错位。故重解析后**按 section_idx 合并回 1:1**，再 annotate；合并后页数必须与 extract 的
        #    内容页数**严格相等**（infer_preview_roles 也正是按 extract 口径计），万一漂移（罕见）宁可退回直接给 extract 页
        #    做加注（页数对齐压过"派生位更准"，绝不让表单错位）。
        try:
            _reparsed = _parse_outline(deck_title, markdown).get("pages") or []
            _coalesced = coalesce_reparsed_sections(_reparsed)
            _extract_pages = outline.get("pages") or []
            if _coalesced and len(_coalesced) == len(_extract_pages):
                pages_out = annotate_pages_layout(deck_title, _coalesced)
            else:
                pages_out = annotate_pages_layout(deck_title, _extract_pages)
        except Exception:  # noqa: BLE001
            pages_out = outline.get("pages") or []
        _emit(
            {
                "type": "result",
                "title": deck_title,
                "subtitle": outline.get("subtitle") or "",
                "markdown": markdown,
                "pages": pages_out,
                "catalog": ppt_layout_catalog(),  # 前端「选版式」下拉的分组目录
                "styles": ppt_style_catalog(),  # 前端「风格」下拉的全部内置主题目录
                "icons": ppt_icon_catalog(),  # 前端「给要点配图标」选择器的全部语义图标目录（名字＋中文标签＋分组＋内联 SVG）
                "derived": bool(outline.get("derived", True)),
            }
        )
        _emit({"type": "done"})
    except ImportError:
        # 缺 PPT 组件（python-pptx）→ 优雅降级：明确告知，不崩（篇22 §8）。
        _emit({"type": "error", "error": "当前环境还没装 PPT 组件（python-pptx），暂时无法还原老 PPT 的可编辑大纲。"})
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": f"还原 PPT 大纲失败：{e}"})
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def _decode_base_pptx(req: dict) -> "bytes | None":
    """取「base 成品 PPT」的字节——「PPT 在线编辑·在成品基础上改」用（首屏直读真成品 / 编辑后复用其整套背景）。
    来源 {base_pptx_b64 | base_path}（后端把在线编辑的那份下载卡解析成本机路径或字节转发过来）。缺／解码失败 → None
    （自动回落原有纯排版预览，逐字节零回归）。"""
    b64 = req.get("base_pptx_b64") or ""
    if b64:
        try:
            data = base64.b64decode(b64)
            return data or None
        except Exception:  # noqa: BLE001
            return None
    p = (req.get("base_path") or "").strip()
    if p:
        try:
            if os.path.isfile(p):
                with open(p, "rb") as f:
                    return f.read() or None
        except OSError:
            return None
    return None


def _assemble_render_pptx(req: dict, title: str, md: str, *, with_images: bool, progress=None, role_sink: "list | None" = None, reuse_images: "dict | None" = None) -> bytes:
    """把「PPT 在线编辑/预览」的整份选项装配成与首次生成**完全同口径**的入参，调用 markdown_to_pptx 产出 .pptx 字节。
    ppt-edit（正式导出，带配图）与 ppt-render（实时预览，不带配图）共用这一处装配——确保**预览的几何/配色与最终导出同源一致**
    （所见即所得的根：预览只比导出少了 AI 配图，版式、坐标、色彩、字号分毫不差）。
    reuse_images：{"cover", "illus":{页标题:字节}}——「在成品基础上改」时把**原成品 PPT 已生成好的整套背景图**复用进来
    （背景分毫不变、不再调用 generate_all 花钱生图）；None ＝ 走原有生图/纯排版路径。缺 python-pptx 抛 ImportError 由调用方降级。"""
    from .pptxgen import markdown_to_pptx
    from . import ppt_assets, brandstyle, tooloverrides

    # 生图上下文（背景图）：与 cmd_chat 同口径注入；缺则自动降级纯排版（§六「复用生成路径、绝不另写渲染器」）。
    ppt_assets.set_context(req.get("imageGen"))
    ppt_assets.set_progress(progress or (lambda done, total: None))

    # 用户 LOGO（{b64,mime}）：与 cmd_chat 同口径注入 ppt_assets（解码失败不影响其余功能）。
    _logo = req.get("logo")
    if isinstance(_logo, dict) and _logo.get("b64"):
        try:
            ppt_assets.set_logo(base64.b64decode(_logo["b64"]))
        except Exception:  # noqa: BLE001 LOGO 解码失败不影响其余功能
            pass

    # 品牌风格：与 cmd_chat / tool_make_document 完全同口径装配设计令牌；缺省 / 关闭 → None → 逐字节零回归。
    brandstyle.set_brand_style(req.get("brandStyle"))
    if brandstyle.enabled() and not ppt_assets.has_logo() and brandstyle.has_logo():
        _blogo = brandstyle.logo_bytes()
        if _blogo:
            ppt_assets.set_logo(_blogo)
            brandstyle.mark_logo_pushed(True)
    with brandstyle.doc_output():
        _brand_tok = brandstyle.doc_tokens()
    _doc_ov = tooloverrides.doc_overrides()
    _brand_hex = ("#" + _brand_tok["accent_hex"]) if (_brand_tok and _brand_tok.get("accent_hex")) else None
    _font_zh = (_brand_tok.get("font_zh") if _brand_tok else None) or _doc_ov.get("font")
    _font_en = _brand_tok.get("font_en") if _brand_tok else None
    _use_logo = (bool(req.get("use_logo")) or brandstyle.logo_is_brand()) and ppt_assets.has_logo()
    return markdown_to_pptx(
        title, md, style=(req.get("style") or "").strip() or None, with_images=with_images,
        use_logo=_use_logo, brand_hex=_brand_hex, brand_font_zh=_font_zh, brand_font_en=_font_en,
        role_sink=role_sink, reuse_images=reuse_images,
        # 「重绘这一页背景」：只把被点这一页现场重生一张新背景、其余整套复用不动（用户 2026-07-09）。缺省空＝逐字节零回归。
        # regen_indices＝要重绘的内容节序号（主·页级精确·同标题两页各占一号绝不串）；regen_titles＝按标题（兼容）；regen_cover＝封面。
        regen_indices=req.get("regen_indices"),
        regen_titles=req.get("regen_titles"), regen_cover=bool(req.get("regen_cover")),
        # 在线编辑「删除目录页」：这份不排目录页（用户 2026-07-12）。缺省 False＝维持自动生成、逐字节零回归。
        skip_toc=bool(req.get("skip_toc")),
        # 在线编辑「封面排版三选：靠左/居中/靠右」（用户 2026-07-12）。缺省 "auto"＝维持自动判断、逐字节零回归。
        cover_align=str(req.get("cover_align") or "auto"),
    )


def cmd_ppt_edit(_args: argparse.Namespace) -> None:
    """重渲染回填「PPT 在线编辑」（右击下载卡·在线编辑·§六）：从 stdin 读编辑后的大纲 + 整份选项，
    走**与首次生成完全同一套** markdown_to_pptx 整份重渲染，输出一条 {type:file, ...pptx...} 后 done。
    入参：{title, markdown | pages, subtitle?, style?, with_images?, use_logo?, imageGen?, logo?, brandStyle?, mediaAccess?, name?, save_to?}。
    铁律：markdown / pages 都为空 → 只发 error、**绝不产空文件**（编辑失败绝不弄丢原 PPT、绝不假装成功）。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    from . import docimages as _di
    _di.set_media_access(req.get("mediaAccess"))
    title = (req.get("title") or "").strip()
    md = req.get("markdown") or req.get("content") or ""
    # 结构化大纲（表单）→ 大纲 Markdown：与「直接改大纲」殊途同归、统一收敛成一段大纲 markdown 走 markdown_to_pptx。
    if not (md or "").strip() and isinstance(req.get("pages"), list) and req["pages"]:
        try:
            from .pptxgen import pages_to_markdown

            md = pages_to_markdown(req["pages"], subtitle=req.get("subtitle"))
        except Exception as e:  # noqa: BLE001
            _emit({"type": "error", "error": f"大纲解析失败：{e}"})
            return
    # 失败诚实（用户铁律）：内容为空绝不产空文件、绝不假装成功——这里是编辑「绝不弄丢原 PPT」的第一道闸。
    if not (md or "").strip():
        _emit({"type": "error", "error": "编辑后的内容为空（既没有大纲 markdown 也没有 pages），没有可重渲染的内容。"})
        return
    style = (req.get("style") or "").strip()
    with_images = req.get("with_images")
    if with_images is None:
        with_images = req.get("images")
    with_images = True if with_images is None else bool(with_images)
    use_logo = bool(req.get("use_logo"))  # 是否在封面放 LOGO（布尔旗标，与 make_document 同义）
    name = (req.get("name") or title or "").strip() or "演示文稿"
    save_to = (req.get("save_to") or "").strip()
    _ = style  # style 已在 _assemble_render_pptx 内按同口径取用（此处仅保留读取以示语义）

    def _ppt_progress(done: int, total: int) -> None:
        if done <= 0:
            _emit({"type": "status", "text": f"正在为 PPT 生成配图（共 {total} 张）…"})
        elif done >= total:
            _emit({"type": "status", "text": "配图完成，正在排版生成文件…"})
        else:
            _emit({"type": "status", "text": f"正在生成配图 第 {done}/共 {total} 张…"})

    # 「在线编辑＝在成品上改」：有 base 成品就**复用它那整套背景图**——导出的成品＝所见的预览＝原成品的背景（背景纹丝不动、
    # 不再花钱重生图，彻底消除「预览有背景、下载却换了图/没图」的所见≠所得）。缺 base / 抽不到背景 → reuse_images 为空，
    # 自动回落原有「按需生图 / 纯排版」路径（逐字节零回归）；与 ppt-render 的复用口径完全一致（同一处 extract_pptx_backgrounds）。
    reuse_images = None
    _base_bytes = _decode_base_pptx(req)
    if _base_bytes:
        try:
            from .pptxgen import extract_pptx_backgrounds

            reuse_images = extract_pptx_backgrounds(_base_bytes)
        except Exception:  # noqa: BLE001
            reuse_images = None  # 抽背景失败不影响导出：退回原有生图/纯排版（绝不因此报错、绝不弄丢这次编辑）

    try:
        data = _assemble_render_pptx(req, title, md, with_images=with_images, progress=_ppt_progress, reuse_images=reuse_images)
    except ImportError:
        # 缺 PPT 装配组件（python-pptx）→ 优雅降级：明确告知，不崩（篇22 §8）。
        _emit({"type": "error", "error": "当前环境还没装 PPT 生成组件（python-pptx），暂时生成不了 PPT。"})
        return
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": f"重新生成 PPT 失败：{e}"})
        return

    ev = {
        "type": "file",
        "name": name,
        "mime": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "ext": "pptx",
        "b64": base64.b64encode(data).decode("ascii"),
    }
    if save_to:
        ev["save_to"] = save_to  # 后端据此尝试存到本机指定位置（桌面等），存不了则只给下载
    # 随「编辑后重渲的成品」存一份「真·源大纲」旁车（与 make_document 同口径）：下次再打开在线编辑仍读旁车、仍分毫不差，
    # 不因反读丢真源（后端据此写 <uuid>.pptx.source）。md 是本次 markdown_to_pptx 的**原始入参**，确定性重渲的唯一真源。
    ev["source"] = {
        "kind": "pptx",
        "title": title or name,
        "subtitle": (req.get("subtitle") or ""),
        "markdown": md,
        "style": style or "",
        "use_logo": bool(use_logo),
        "with_images": bool(with_images),
    }
    _emit(ev)
    _emit({"type": "done"})


def cmd_ppt_write(_args: argparse.Namespace) -> None:
    """按框直接写回真 pptx「PPT 在线编辑·外部/老 PPT 就地改字」（用户 2026-07-10：所有编辑都直接在预览上改、且分毫不差）：
    从 stdin 读 {base_pptx_b64 | base_path, edits:[{page,sid,text}], name?, save_to?}，把这批文本编辑
    **原样打进那份真 pptx**——按 (页序, shape_id) 精确定位到被点名的那**一个**文字框，只换它的文字、**保留原有全部样式**
    （字体/字号/颜色/加粗/对齐/段落），其余版式/背景/图片/表格/别的框分毫不动，输出一条 {type:file, ...pptx...} 后 done。
    与 ppt-edit（重渲染回填·引擎自造的 PPT 走大纲）殊途：本命令**不重渲、不套模板**，就在原件上改字——外部/老 PPT 预览与原件分毫不差。
    铁律：缺 base 或全部编辑未通过保存后回读 → 只发 error、绝不产空文件；
    每个原始下标都在 applied/failed 有终态，失败项不写入，其余已验证项照写（§5d）。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return

    base_bytes = _decode_base_pptx(req)
    if not base_bytes:
        # 失败诚实：没有原件就没法「在原件上改字」——绝不凭空造一份（那会丢版式/背景/图片，正是要根治的漂移）。
        _emit({"type": "error", "error": "缺少要写回的原 PPT（没有 base_pptx_b64/base_path），无法就地写回编辑。"})
        return

    edits = req.get("edits")
    if not isinstance(edits, list):
        edits = [] if edits is None else [edits]
    name = (req.get("name") or "").strip() or "演示文稿"
    save_to = (req.get("save_to") or "").strip()

    try:
        from .pptwrite import apply_text_edits_detailed

        data, applied, failed = apply_text_edits_detailed(base_bytes, edits)
    except ImportError:
        _emit({"type": "error", "error": "当前环境还没装 PPT 组件（python-pptx），暂时写不回编辑。"})
        return
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": f"写回编辑失败：{e}"})
        return
    if data is None:
        _emit({
            "type": "error", "code": "PPT_EDITS_NOT_APPLIED",
            "error": "没有一处编辑经保存并重开读回验证成功，未生成新文件。",
            "applied": applied, "failed": failed,
        })
        return

    ev = {
        "type": "file",
        "name": name,
        "mime": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "ext": "pptx",
        "b64": base64.b64encode(data).decode("ascii"),
        "applied": applied,
        "failed": failed,
        "ok": not failed,
        "partial": bool(failed),
    }
    if save_to:
        ev["save_to"] = save_to  # 后端据此尝试存到本机指定位置（桌面等），存不了则只给下载
    # 刻意**不写 source 旁车**：外部/老 PPT 本就没有「真源大纲」，改后仍是一份直读件——下次再打开在线编辑照样直读原件、
    # 按 shape 句柄重新可点着改（分毫不差）。硬造一段大纲旁车只会让它下次被当「引擎件」走重渲、又漂移（正是要根治的病）。
    _emit(ev)
    _emit({"type": "done"})


def cmd_ppt_redraw_inplace(_args: argparse.Namespace) -> None:
    """「重绘背景·就地换」（用户 2026-07-10：重绘背景也改成直接在成品上换、不再重渲草稿）：从 stdin 读
    {base_pptx_b64 | base_path, edits?:[{page,sid,text}], regen_cover?, regen_indices?, regen_titles?, style?, imageGen?, name?, save_to?}，
    在**成品 .pptx 上就地**给被点的页换一张现生成的新背景图（换图不换框）——只重画满幅背景、其余所有形状逐字节不动，
    输出一条 {type:file, ...pptx...} 后 done。与 ppt-edit（重渲染草稿·会重排全页）殊途：本命令不重渲、不套模板，
    故预览与成品分毫不差、页内直接编辑记的每处改动（按 shape_id）换背景后依旧句句有效。
    先把待写回的文本编辑(edits)原样打进原件（与 ppt-write 同口径·逐段保样式），再就地换背景——「换背景 + 已改的字」一次落地、所见即所得。
    文本逐项回 applied/failed；全部未通过回读时不重绘、不产文件，混合结果明确 partial。缺 base / 没配生图模型 /
    一页都没换成功同样只发 error（绝不弄丢原件、绝不假装成功）。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return

    base_bytes = _decode_base_pptx(req)
    if not base_bytes:
        # 失败诚实：没有原件就没法「在原件上换背景」——绝不凭空造一份（那会丢版式/文字/图片，正是要根治的漂移）。
        _emit({"type": "error", "error": "缺少要重绘背景的原 PPT（没有 base_pptx_b64/base_path），无法就地换背景。"})
        return
    name = (req.get("name") or "").strip() or "演示文稿"
    save_to = (req.get("save_to") or "").strip()
    style = (req.get("style") or "").strip() or None

    # 生图上下文：重绘背景**必须**有生图模型；没配 / 不可用 → 诚实报错（页内已改的字仍在前端保留、绝不因此弄丢）。
    from . import ppt_assets

    def _ppt_progress(done: int, total: int) -> None:
        if done <= 0:
            _emit({"type": "status", "text": f"正在重绘背景（共 {total} 张）…"})
        elif done >= total:
            _emit({"type": "status", "text": "背景重绘完成，正在写回文件…"})
        else:
            _emit({"type": "status", "text": f"正在重绘背景 第 {done}/共 {total} 张…"})

    ppt_assets.set_context(req.get("imageGen"))
    ppt_assets.set_progress(_ppt_progress)
    if not ppt_assets.available():
        _emit({"type": "error", "error": "还没配置能生成图片的大模型，暂时没法重绘背景。到「模型配置」里配一个能生图的模型再试。"})
        return

    # ① 先把待写回的文本编辑打进原件（与 ppt-write 同口径·逐段保样式）——让「换背景 + 已改的字」一次落地、所见即所得。
    edits = req.get("edits")
    if not isinstance(edits, list):
        edits = [] if edits is None else [edits]
    applied: list = []
    failed: list = []
    if edits:
        try:
            from .pptwrite import apply_text_edits_detailed

            edited_bytes, applied, failed = apply_text_edits_detailed(base_bytes, edits)
        except ImportError:
            _emit({"type": "error", "error": "当前环境还没装 PPT 组件（python-pptx），暂时改不了 PPT。"})
            return
        except Exception as e:  # noqa: BLE001
            _emit({"type": "error", "error": f"写回已改文字失败：{e}"})
            return
        if edited_bytes is None:
            _emit({
                "type": "error", "code": "PPT_EDITS_NOT_APPLIED",
                "error": "没有一处编辑经保存并重开读回验证成功，未重绘背景或生成新文件。",
                "applied": applied, "failed": failed,
            })
            return
        base_bytes = edited_bytes

    # ② 逐页生成新背景并就地换：按**原件**推断角色/标题（与前端首屏 ppt-render direct 同一处 infer_preview_roles，
    #    故 regen_indices 的内容节序号与前端所见一一对齐），命中被点页各生一张新背景——cover 家族（封面/目录/结尾）共用一张封面图、
    #    内容页按该页标题定制——再就地换进那一个满幅背景框（换图不换框），其余所有形状逐字节不动。
    try:
        from .pptxgen import infer_preview_roles, _slide_stats, _as_presentation
        from .pptbg import swap_backgrounds_inplace
    except ImportError:
        _emit({"type": "error", "error": "当前环境还没装 PPT 组件（python-pptx），暂时重绘不了背景。"})
        return
    try:
        _roles = infer_preview_roles(base_bytes)
        _slides = list(_as_presentation(base_bytes).slides)
        _titles = []
        for _sl in _slides:
            try:
                _titles.append((_slide_stats(_sl)[0] or "").strip())
            except Exception:  # noqa: BLE001
                _titles.append("")
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": f"读取原 PPT 结构失败：{e}"})
        return

    _regen_idx: set = set()
    for _v in (req.get("regen_indices") or []):
        try:
            _regen_idx.add(int(_v))
        except (TypeError, ValueError):
            continue
    _regen_t = set(t for t in (req.get("regen_titles") or []) if (t or "").strip())
    _regen_cover = bool(req.get("regen_cover"))

    _deck_title = _titles[0] if _titles and _roles and (_roles[0] or {}).get("role") == "cover" else ""
    _deck_theme = ppt_assets.cover_theme(_deck_title, _titles)
    swaps: list = []
    _cover_img = None
    if _regen_cover:
        _cover_img = ppt_assets.background("cover", style, theme=_deck_theme)
    for _i, _role in enumerate(_roles):
        _r = (_role or {}).get("role")
        if _r in ("cover", "toc", "closing"):
            if _regen_cover and _cover_img:
                swaps.append({"page": _i, "image": _cover_img})  # 封面/目录/结尾共用同一张新封面背景（与首次生成同口径）
        elif _r == "content":
            _sec = (_role or {}).get("section")
            _title = _titles[_i] if _i < len(_titles) else ""
            if (_sec in _regen_idx) or (_title and _title in _regen_t):
                _theme = ppt_assets.slide_theme(_deck_title, _title) if _title else _deck_theme
                _zone = "right" if (_sec if isinstance(_sec, int) else 0) % 2 == 0 else "left"
                _img = ppt_assets.illustration(_theme, style, zone=_zone)
                if _img:
                    swaps.append({"page": _i, "image": _img})

    if not swaps:
        # 没选到页、或选中的页没有可替换的满幅背景图 / 生图未成功——如实告知、原件未改动（绝不产空文件、绝不假装成功）。
        _emit({"type": "error", "error": "没有可重绘的背景（没选到页，或选中的页没有可替换的背景图 / 生图未成功）。原 PPT 未改动。"})
        return

    try:
        data, done = swap_backgrounds_inplace(base_bytes, swaps)
    except ImportError:
        _emit({"type": "error", "error": "当前环境还没装 PPT 组件（python-pptx），暂时重绘不了背景。"})
        return
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": f"重绘背景失败：{e}"})
        return
    if not done:
        _emit({"type": "error", "error": "选中的页没有可替换的满幅背景图，背景没有改动。原 PPT 未改动。"})
        return

    ev = {
        "type": "file",
        "name": name,
        "mime": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "ext": "pptx",
        "b64": base64.b64encode(data).decode("ascii"),
        "applied": applied,
        "failed": failed,
        "ok": not failed,
        "partial": bool(failed),
    }
    if save_to:
        ev["save_to"] = save_to  # 后端据此尝试存到本机指定位置（桌面等），存不了则只给下载
    # 与 ppt-write 同：**不写 source 旁车**——这仍是一份直读件（换了背景、也许改了字，但每个文字框仍带稳定 shape 句柄），
    # 下次打开在线编辑照样直读、按框可点着改、分毫不差。硬造大纲旁车只会让它下次被当「引擎件」重渲、又漂移（正是要根治的病）。
    _emit(ev)
    _emit({"type": "done"})


def _layout_has_editable_src(layout: object) -> bool:
    """反读出来的版面清单里，有没有**可页内直接编辑**的文字框（带引擎盖的出身记号 src）。
    与前端 pptEditTargetOfSrc / 引擎 pptlayout._src_of 严格对齐——src 只认
    'title'/'takeaway'/'cover_title'/'cover_subtitle'/'bullet:{纯数字}'（其余当没盖，不算可编辑）。
    用途（§7e 从根上治）：首屏「直读真成品」若一个可编辑记号都没有（多半是**盖章功能上线前**导出的老 PPT），
    就别把这份「点了没反应」的死版面原样回前端——落到下方「复用背景重渲」把记号盖上，让老 PPT 也能像新的一样点着改。"""
    if not isinstance(layout, dict):
        return False
    for pg in (layout.get("pages") or []):
        if not isinstance(pg, dict):
            continue
        for it in (pg.get("shapes") or []):
            if not isinstance(it, dict) or it.get("kind") != "text":
                continue
            src = it.get("src")
            if src in ("title", "takeaway", "cover_title", "cover_subtitle"):
                return True
            if isinstance(src, str) and src.startswith("bullet:") and src[7:].isdigit():
                return True
            # 'shape:{id}'＝外部/老 PPT 每个文字框的稳定句柄（pptlayout._text_handle 盖）——有它就说明这份「直读真成品」
            # 已经**每个字都能点着改**（在预览上直接编辑、按 id 写回真 pptx），不必再「复用背景重渲」把它换成引擎模板版
            # （那正是「预览和原件不一样」的根）。故认它为可编辑，让首屏直读的**原件本身**原样回前端、分毫不差、零漂移。
            if isinstance(src, str) and src.startswith("shape:") and src[6:].isdigit():
                return True
    return False


def cmd_ppt_render(_args: argparse.Namespace) -> None:
    """取「PPT 版面清单」供三栏在线编辑做**所见即所得**实时预览与缩略图（右击下载卡·在线编辑·§六）：
    从 stdin 读与 ppt-edit **完全同一套**大纲 + 选项，走**同一条** markdown_to_pptx 真渲染（预览默认不配图·又快又不花钱），
    再把成品 .pptx 反读成版面清单（每页背景 + 元素几何/颜色/字号/图片），输出一条 {type:result, layout:{w,h,pages}, roles:[…]} 后 done。
    roles 与 layout.pages 逐页对齐（cover/toc/content+section/closing），供三栏在线编辑把左侧缩略图精确对应到可编辑的源大纲页。
    入参：{title, markdown | pages, subtitle?, style?, with_images?(默认 false), use_logo?, logo?, brandStyle?, imageGen?}。
    诚实边界：预览默认不含 AI 配图（配图慢且花钱）——版式/坐标/配色/字号与最终导出**分毫不差**，只差那几张背景大图（导出时才生成）。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    # —— 「数字卡/对比条」实时回填：对收到的这份**源大纲**逐页跑引擎权威判定(page_bullet_formats)，回一份与
    #    pages 逐页逐条对齐的 bullet_fmts（'stat'/'bar'/''）。让在线编辑的灰标签与「能否配图标」随手打字实时准——
    #    单一真源在引擎一处（复用真正的 _fold_subbullets 折叠规则），绝不让前端另写启发式而与渲染漂移。
    #    逐页整体判定（而非逐条独立）才忠实：二级要点会被并进上一条一级要点，被并走的子条不独立成卡。
    #    无 pages（纯 markdown 模式）→ None，不回该字段。
    bullet_fmts = None
    _pin = req.get("pages")
    if isinstance(_pin, list):
        try:
            from .pptxgen import page_bullet_formats

            bullet_fmts = [
                page_bullet_formats(pg.get("bullets") or []) if isinstance(pg, dict) else []
                for pg in _pin
            ]
        except Exception:  # noqa: BLE001
            bullet_fmts = None  # 判定异常绝不连累预览：不回该字段、前端沿用旧标记即可
    # —— 「PPT 在线编辑·在成品基础上改」：base 成品 PPT（{base_pptx_b64 | base_path}，后端把在线编辑那份下载卡转发过来）——
    #    · direct=true（首屏）：**直读**真成品 → 版面清单（含满幅背景图·与原 PPT 分毫不差）+ 推断逐页角色，**不重渲、不漂移、不掉背景**
    #      （用户明令：编辑时要和原来的 PPT 一模一样、含背景图；净室自读、不依赖 LibreOffice，云端/无装环境同样成立）；
    #    · 否则（编辑后重渲）：下方**复用**真成品的整套背景图（背景纹丝不动、不再花钱生图），其余排版随编辑后的大纲重算。
    #    缺 base → 走原有纯排版预览（逐字节零回归）。
    base_bytes = _decode_base_pptx(req)
    if base_bytes and bool(req.get("direct")):
        try:
            from .pptlayout import layout_from_pptx_bytes
            from .pptxgen import infer_preview_roles

            layout = layout_from_pptx_bytes(base_bytes)
            roles = infer_preview_roles(base_bytes)
        except ImportError:
            _emit({"type": "error", "error": "当前环境还没装 PPT 组件（python-pptx），暂时生成不了实时预览。"})
            return
        except Exception as e:  # noqa: BLE001
            _emit({"type": "error", "error": f"读取成品 PPT 版面失败：{e}"})
            return
        # 直读的版面里若一个「可页内编辑」的出身记号都没有（多半是**盖章功能上线前**导出的老 PPT），
        # 而这次前端又带了源大纲（pages/markdown）——就别把这份「点了没反应」的死版面原样回给前端，
        # 落到下方「复用真成品背景 + 按大纲重渲」把出身记号盖上（会盖章），让老 PPT 也能像新的一样点着改
        # （§7e 从根上治，不是让用户重生成）。带记号（新 PPT）则保持逐字节直读、背景与原 PPT 分毫不差、零回归。
        _has_outline = bool((req.get("markdown") or req.get("content") or "").strip()) or bool(
            isinstance(req.get("pages"), list) and req.get("pages")
        )
        if _layout_has_editable_src(layout) or not _has_outline:
            if len(roles) != len(layout.get("pages") or []):
                roles = []  # 条数对不上宁可不给 roles、也绝不给错位映射误导前端（前端按确定性序列自兜底）
            _res = {"type": "result", "layout": layout, "roles": roles}
            if bullet_fmts is not None:
                _res["bullet_fmts"] = bullet_fmts  # 数字卡/对比条实时回填（与源 pages 逐条对齐）
            _emit(_res)
            _emit({"type": "done"})
            return
        # 否则：老 PPT（无记号）+ 有大纲 → 不 return，落到下方「复用背景重渲（会盖章）」这条路，产出可点着改的版面。

    title = (req.get("title") or "").strip()
    md = req.get("markdown") or req.get("content") or ""
    # 结构化大纲（表单）→ 大纲 Markdown：与 ppt-edit 同一收敛口径，保证预览与导出走的是同一段大纲。
    if not (md or "").strip() and isinstance(req.get("pages"), list) and req["pages"]:
        try:
            from .pptxgen import pages_to_markdown

            md = pages_to_markdown(req["pages"], subtitle=req.get("subtitle"))
        except Exception as e:  # noqa: BLE001
            _emit({"type": "error", "error": f"大纲解析失败：{e}"})
            return
    if not (md or "").strip():
        _emit({"type": "error", "error": "没有可预览的内容（既没有大纲 markdown 也没有 pages）。"})
        return
    # 预览默认不配图（快 + 不花钱）；「在成品基础上改」时则复用真成品的整套背景图（背景不变、不再生图、确定性）。
    with_images = bool(req.get("with_images"))
    reuse_images = None
    if base_bytes:
        try:
            from .pptxgen import extract_pptx_backgrounds

            reuse_images = extract_pptx_backgrounds(base_bytes)
        except Exception:  # noqa: BLE001
            reuse_images = None  # 抽背景失败不影响预览：退回纯排版重渲（绝不因此报错、绝不弄丢编辑）
    roles: list = []  # 逐页角色（与 layout.pages 一一对齐）：供三栏编辑把「左侧缩略图↔可编辑源页」精确对号
    try:
        data = _assemble_render_pptx(req, title, md, with_images=with_images, progress=None, role_sink=roles, reuse_images=reuse_images)
    except ImportError:
        _emit({"type": "error", "error": "当前环境还没装 PPT 组件（python-pptx），暂时生成不了实时预览。"})
        return
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": f"生成 PPT 预览失败：{e}"})
        return
    try:
        from .pptlayout import layout_from_pptx_bytes

        layout = layout_from_pptx_bytes(data)
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": f"解析 PPT 版面失败：{e}"})
        return
    # roles 与 layout.pages 应逐页对齐（同一次真实渲染的两种读法）；万一条数对不上（防御），宁可不给 roles、
    # 也绝不给一份错位的映射误导前端——前端拿不到 roles 时按「封面 + 内容 + 结尾」的确定性序列自行兜底。
    if len(roles) != len(layout.get("pages") or []):
        roles = []
    _res = {"type": "result", "layout": layout, "roles": roles}
    if bullet_fmts is not None:
        _res["bullet_fmts"] = bullet_fmts  # 数字卡/对比条实时回填（与源 pages 逐条对齐）
    _emit(_res)
    _emit({"type": "done"})
