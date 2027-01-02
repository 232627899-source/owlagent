# -*- coding: utf-8 -*-
"""上传落盘与 PDF 就地翻译族（2026-08-23 从 tools.py 等价拆出·方案 4.10/7.7 第九族）：
上传附件原始字节落盘登记（_stash_attachment_bytes/_stash_pdf_bytes + 登记/按名兜回/镜像到工作区根）+
PDF 就地翻译保版式（tool_translate_pdf_keep_layout·抹旧字回填·扫描页 OCR 叠红字·批量页并行 _pdf_translate_batch）。
★ 状态口径：上传登记表 _UPLOADED_FILES/_UPLOADED_PDFS 与任务状态等可变全局经 `_t.`（from . import tools）运行期
  读取——setter 与登记表全在 tools.py 一处，测试 mock 钉 tools.X 的缝同样穿透（族内互调也走 _t.）。
  tools.py 尾部原样再导出（enrich 登记点/注册表/其他工具的调用面不变）。
"""
import base64
import os
import re

from . import fsafety  # noqa: F401  路径安全护栏（落盘走同一安全闸）
from . import tools as _t  # 运行期读 tools 的可变全局/共享函数（见模块 docstring）


def _stash_attachment_bytes(name, mime, data_url, force_ext=None):
    """把对话里上传的**任意**附件原始字节完整落盘到受管根下待处理区，返回绝对路径字符串（失败 None，绝不抛）。

    确定性命名（源名 + 内容指纹）→ 同一份文件重复上传不堆副本（幂等）；内容不同则路径不同（互不覆盖）。
    扩展名取 force_ext ＞ 据名/MIME 推断（认不出就不带后缀）。供 read_file 等按落盘路径读回真身。
    **唯一一处落盘实现**：PDF 的 `_t._stash_pdf_bytes` 也委托到这里（同一逻辑只留一处、别再各写一份各漏一截）。"""
    raw = _t._attachment_bytes(data_url)
    if not raw:
        return None
    try:
        import hashlib

        ext = (force_ext or _t._attachment_ext(name, mime) or "").lower().lstrip(".")
        d = fsafety.managed_root() / "_pending_uploads"
        d.mkdir(parents=True, exist_ok=True)
        safe = re.sub(r"[^\w一-鿿.\-]+", "_", str(name or "上传")).strip("_") or "上传"
        if ext and safe.lower().endswith("." + ext):  # 去掉与目标扩展名重复的尾巴：避免 1.pdf_<指纹>.pdf
            safe = safe[: -(len(ext) + 1)]
        sig = hashlib.sha1(raw).hexdigest()[:12]
        suffix = ("." + ext) if ext else ""
        p = d / f"{(safe[:60] or '上传')}_{sig}{suffix}"
        if not p.exists():
            p.write_bytes(raw)
        return str(p)
    except Exception:  # noqa: BLE001 落盘失败（磁盘满/权限）→ None，工具会友好提示重传
        return None


def _stash_pdf_bytes(name, data_url):
    """把对话里上传的 PDF 原始字节落盘待处理区、返回绝对路径（失败 None，绝不抛）。

    供「保留版式翻译 PDF」工具经路径读回原始字节、在原版式上就地替换文字。
    委托到 `_t._stash_attachment_bytes`（强制 .pdf 后缀）——落盘逻辑只此一处。"""
    return _t._stash_attachment_bytes(name, "application/pdf", data_url, force_ext="pdf")


def _register_uploaded_file(name, path):
    """把一份落盘的上传附件登记进本轮**通用**上传清单（最近的在最后）。同路径不重复登记。"""
    if not path:
        return
    for r in _t._UPLOADED_FILES:
        if r.get("path") == path:
            return
    import os as _os

    ext = _os.path.splitext(str(path))[1].lower().lstrip(".")
    _t._UPLOADED_FILES.append({"name": name or "", "path": path, "ext": ext})


def _mirror_upload_to_workspace_root(name, src_path):
    """把一份**上传的附件**在对话工作区根再留一份「干净原名」的副本，让 run_command 里的脚本能直接
    `open("原名.ext")` 读到它——否则脚本在 cwd（受管根）里按原名找不到（真身在 _pending_uploads/主名_指纹.ext），
    "读附件做处理"首轮就拿到 0 条（用户 2026-07-13 真机坑：合并 6 张上传的 Excel，脚本读不到只能从头做）。

    与 `_mirror_output_docs_to_workspace`（生成成品的镜像）同一套路、同样铁律：
      · 只在分配了对话工作区（OWLAGENT_FS_ROOT）时才镜像——每个对话各有独立目录、按名互不串；无工作区
        （单测 / 共享 workspace）不镜像，免不同会话按名相互覆盖、污染；
      · 落盘名 = 用户看到的**原始显示名**（干净、无指纹），正是脚本会去 open 的那个名字；
      · 敏感名（.env / *.key 等）经 resolve_in_root 焊死拒绝，绝不镜像到脚本可读处；
      · 同名以最新为准（同一对话里重传覆盖）；全程异常吞掉，绝不因镜像失败拖累读附件正经流程。"""
    import os as _os

    if not (_os.environ.get("OWLAGENT_FS_ROOT") or "").strip():
        return
    try:
        base = _os.path.basename(str(name or "").replace("\\", "/")).strip()
        if not base or not _os.path.isfile(src_path):
            return
        dest = fsafety.resolve_in_root(base)  # 干净原名 → 落进当前 conv 工作区根（脚本 cwd）；敏感/系统/越界 → 拒
        with open(src_path, "rb") as _rf:
            raw = _rf.read()
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(raw)
    except fsafety.SafetyError:
        pass  # 敏感 / 系统名：本就不该镜像到脚本可读处，静默跳过
    except Exception:  # noqa: BLE001 镜像"锦上添花"，失败绝不拖累读附件正经流程
        pass


def _find_stashed_upload_on_disk(name):
    """按"显示名"去当前对话工作区里兜回一份**跨轮还在的文件**，返回绝对路径 str 或 None。

    为什么要它：引擎每轮是全新子进程，内存上传清单每轮清空、只认**本轮**消息里带 dataUrl 的上传；可
    ①上一轮**上传**的文件字节前端不会再随消息重发（刻意不存 dataUrl）、②AI 上一轮**生成**的文档只发了下载卡片——
    这两类「上一轮的文件、这一轮想按名接着用」原先都落空。但它们其实都**还稳稳躺在对话工作区磁盘上**
    （conv-<id> 跨轮稳定）。这里两处一起找（改一处先摸全链）：
      ① 工作区根：AI 本对话**生成并镜像**下来的文档成品——落盘名 = 下载卡片名（干净名，可带可不带扩展名）；
         按**主名**精确匹配（这样按下载卡片名「今日新闻简报（2026年7月2日）」不带扩展名也能命中 .docx）。
      ② 工作区 _pending_uploads/：**历史轮次上传**的文件——落盘名 = 主名_12位内容指纹.ext（严格认这套命名）。
    给了扩展名就要求一致（要 .docx 不给 .pdf）；命中多个取**最近改动**的那份；都找不到 → None（绝不乱抓不沾边的文件）。"""
    if not name:
        return None
    import os as _os

    try:
        root = fsafety.managed_root()
    except Exception:  # noqa: BLE001
        return None
    base = _os.path.basename(str(name).replace("\\", "/")).strip()
    if not base:
        return None
    stem, dot_ext = _os.path.splitext(base)
    want_ext = dot_ext.lower().lstrip(".")
    best, best_mtime = None, -1.0

    def _consider(p):
        nonlocal best, best_mtime
        try:
            mt = p.stat().st_mtime
        except OSError:
            return
        if mt > best_mtime:
            best, best_mtime = p, mt

    # ① 工作区根：本对话生成并镜像下来的成品（干净名）。按主名精确匹配（带不带扩展名都认）。
    try:
        for p in root.iterdir():
            if not p.is_file():
                continue
            pstem, psuf = _os.path.splitext(p.name)
            if pstem != stem:
                continue
            if want_ext and psuf.lower().lstrip(".") != want_ext:
                continue  # 指定了扩展名就要求一致
            _consider(p)
    except Exception:  # noqa: BLE001
        pass
    # ② _pending_uploads：历史轮次上传（主名_12位指纹.ext）。用与 _t._stash_attachment_bytes 相同的 safe 规整取主名。
    safe_stem = (re.sub(r"[^\w一-鿿.\-]+", "_", stem).strip("_") or stem)[:60]
    if safe_stem:
        try:
            d = root / "_pending_uploads"
            if d.is_dir():
                for p in d.iterdir():
                    if not p.is_file():
                        continue
                    pstem = _os.path.splitext(p.name)[0]
                    if not pstem.startswith(safe_stem + "_"):
                        continue
                    if not re.fullmatch(r"[0-9a-f]{12}", pstem[len(safe_stem) + 1:]):
                        continue  # 只认「主名_12位内容指纹」这套落盘命名，不误伤别的文件
                    if want_ext and p.suffix.lower().lstrip(".") != want_ext:
                        continue
                    _consider(p)
        except Exception:  # noqa: BLE001
            pass
    # ③ save_to 存进对话工作区子文件夹的成品（2026-09-27 F-06：根目录不再另留一份，按登记找）
    try:
        from .convmirror import saved_in_workspace

        _hit = saved_in_workspace(base)
        if _hit is not None:
            _consider(_hit)
    except Exception:  # noqa: BLE001
        pass
    return str(best) if best else None


def _match_uploaded_file_by_name(name):
    """按"显示名"在本轮**通用**上传清单里兜回真身（{name,path,ext}），找不到 None（最近上传优先）。

    为什么要它：模型看到附件显示名「汪总文档.docx」，很自然会直接 read_file「汪总文档.docx」；但落盘真身在
    `_pending_uploads/汪总文档_<内容指纹>.docx`，字面路径对不上 → 报"没找到这个文件"（用户 2026-06-28 真机坑）。
    先按**整名**（含扩展名）精确兜、再退一步只比**主名**（带不带扩展名都认），让善意猜测也能命中那份上传文件。
    本轮清单里没有（多半是**上一轮**上传、字节这轮没再随消息重发），再去磁盘 `_pending_uploads/` 兜一把——
    那份文件跨轮还在，别让「上一轮传的、这一轮读」白报找不到（用户 2026-07-02 真机坑）。"""
    if not name:
        return None
    import os as _os

    key = _os.path.basename(str(name).replace("\\", "/")).strip().lower()
    if not key:
        return None
    stem = _os.path.splitext(key)[0]
    for want_exact in (True, False):  # 先精确同名、再退一步只比主名（最近上传优先）
        for rec in reversed(_t._UPLOADED_FILES):
            nm = str(rec.get("name") or "").strip().lower()
            if not nm:
                continue
            base = _os.path.basename(nm.replace("\\", "/"))
            if (base == key) if want_exact else (_os.path.splitext(base)[0] == stem):
                return rec
    # 本轮内存清单没有 → 去磁盘按显示名兜历史轮次的落盘上传（跨轮文件发现）。
    disk = _t._find_stashed_upload_on_disk(name)
    if disk:
        return {
            "name": _os.path.basename(str(name).replace("\\", "/")).strip() or (name or ""),
            "path": disk,
            "ext": _os.path.splitext(disk)[1].lower().lstrip("."),
        }
    return None


def _substitute_note(asked, real, shown=None):
    """按名兜底用上了「别处的同名文件」时，回执最前面那句醒目说明；不必说就回空串（2026-09-27 云端自检 F-08）。

    兜底本身照留（模型照附件显示名给裸名「汪总文档.docx」、真身在 _pending_uploads/汪总文档_<指纹>.docx——正是它的本意，
    不打扰）。要明说的只有两种「用上的未必是要的那份」：① 给的路径带了目录（「自检临时\\表.xlsx」其实不存在、用的是工作区
    根那份）；② 给了扩展名、却只按主名对上（要「报告.pdf」，用的是「报告.docx」）。"""
    import os as _os

    a = str(asked or "").strip().replace("\\", "/")
    while a.startswith("./"):
        a = a[2:]
    base = _os.path.basename(a.rstrip("/"))
    if not base or not real:
        return ""
    a_ext = _os.path.splitext(base)[1].lower()
    ext_off = bool(a_ext) and _os.path.splitext(str(real))[1].lower() != a_ext
    if not ("/" in a.rstrip("/") or re.match(r"^[A-Za-z]:", a) or ext_off):
        return ""
    try:
        rel = _os.path.relpath(_os.path.abspath(str(real)), _os.path.abspath(str(fsafety.managed_root())))
    except Exception:  # noqa: BLE001 跨盘等算不出相对位置：给绝对路径
        rel = ".."
    parts = rel.replace("\\", "/").split("/")
    if rel.startswith(".."):
        where = str(real)
    elif parts[0] == "_pending_uploads":
        where = "本对话上传的附件"
    elif len(parts) == 1:
        where = "工作区根目录"
    else:
        where = "工作区里的「%s」" % "/".join(parts[:-1])
    kind = "主名相同、扩展名不同的文件" if ext_off else "同名文件"
    return ("⚠️ 这是替代结果：你给的「%s」不存在，下面用的是%s「%s」（实际位置：%s）。"
            "先确认是不是要的那份、别把它当成原路径的内容；回复用户时也说一声。"
            % (asked, kind, shown or _os.path.basename(str(real)), where))


def _lead_note(out, note):
    """把一句说明贴到工具回执最前面（字符串 / 带 text 的回执都认；别的形态原样返回）。"""
    if not note:
        return out
    if isinstance(out, (fsafety.FileRefusal, fsafety.FileFailure)):
        # 对话要知道读的是替代文件。保留失败信号，回放也不附加其他路径。
        return out if _t._RPA_REPLAY["on"] else type(out)(note + "\n" + out)
    if isinstance(out, str):
        return note + "\n" + out
    if isinstance(out, dict) and isinstance(out.get("text"), str):
        return {**out, "text": note + "\n" + out["text"]}
    return out


def _register_uploaded_pdf(name, path):
    """把一份落盘的上传 PDF 登记进本轮上传清单（最近的在最后）。同路径不重复登记。"""
    if not path:
        return
    for r in _t._UPLOADED_PDFS:
        if r.get("path") == path:
            return
    _t._UPLOADED_PDFS.append({"name": name or "", "path": path})


def _most_recent_uploaded_pdf():
    """取用户本轮最近上传的 PDF（{name,path}），没有则 None。"""
    return _t._UPLOADED_PDFS[-1] if _t._UPLOADED_PDFS else None


def _match_uploaded_pdf_by_name(name):
    """按文件名在本轮上传 PDF 清单里找登记项，找不到 None（最近上传的优先）。

    为什么要它：模型看到附件显示名「1.pdf」，很自然会把 source_path 填成「1.pdf」；但落盘真身在
    `_pending_uploads/1_<内容指纹>.pdf`，字面路径对不上。这里按**原文件名**兜一把（带不带 .pdf 都认），
    让模型的善意猜测也能命中那份上传 PDF，而不是白报「文件不存在」。"""
    if not name:
        return None
    import os as _os

    key = _os.path.basename(str(name).replace("\\", "/")).strip().lower()
    if not key:
        return None
    cands = {key, (key[:-4] if key.endswith(".pdf") else key + ".pdf")}
    for rec in reversed(_t._UPLOADED_PDFS):  # 最近上传的优先
        nm = str(rec.get("name") or "").strip().lower()
        if nm and (nm in cands or _os.path.basename(nm.replace("\\", "/")) in cands):
            return rec
    # 本轮内存清单没有 → 去磁盘按显示名兜历史轮次落盘的 PDF（跨轮文件发现，同 _t._match_uploaded_file_by_name）。
    want = key if key.endswith(".pdf") else (key + ".pdf")
    disk = _t._find_stashed_upload_on_disk(want)
    if disk:
        return {"name": _os.path.basename(str(name).replace("\\", "/")).strip() or (name or ""), "path": disk}
    return None


def _pdf_translate_batch(target):
    """造一个「整批翻译」回调：把一批 PDF 文字 span 交对话模型译成 target，逐行对应取回。

    协议：每条原文一行发过去，要求模型**逐行对应**输出同样行数的译文（顺序一致、不并不拆不加序号解释）。
    行数对不上 → 返回原文列表（让 _batched_translate 整批保留原文，绝不错位）；某行译文为空 → 那行退回原文。
    翻译全靠注入的对话模型（cli.py set_chat_providers）——本模块绝不直接连模型，可全离线单测。"""
    from . import digest as _digest

    sys_prompt = (
        "你是专业翻译引擎。把用户给的每一行文本翻译成%s。"
        "严格逐行对应：输入有几行就输出几行译文，顺序完全一致；"
        "不要合并或拆分行、不要加行号/项目符号/引号、不要任何解释或前后缀。"
        "已经是目标语言、或纯数字/符号/网址等无需翻译的，原样输出该行。" % target
    )

    def _batch(group):
        # 一个 span 是一行内的文字、本不含换行；保险起见把换行/回车压成空格，护住逐行协议。
        lines = [(s or "").replace("\r", " ").replace("\n", " ") for s in group]
        try:
            resp = _digest._summarize(_t._CHAT_PROVIDERS, sys_prompt, "\n".join(lines)) or ""
        except Exception:  # noqa: BLE001 整批失败 → 原文（_batched_translate 整批保留原文）
            return list(group)
        out = resp.split("\n")
        # 只去尾部空行（模型几乎总以 \n 收尾，会多出尾空串）；**不去首部空行**——首条译文本就可能为空，
        # 去了会让行数错位、整批退回原文。首/中段为空的那条由下面"空→退原文"逐条兜住（绝不留空洞）。
        while out and not out[-1].strip():
            out.pop()
        if len(out) != len(group):
            return list(group)  # 行数对不上 → 整批退回原文（绝不错位）
        return [(o if o.strip() else group[i]) for i, o in enumerate(out)]

    return _batch


def _ocr_backend():
    """扫描件 OCR 用哪条后端，两层优先级（用户 2026-06-26：本地视觉模型 Qwen-VL 已移除——识图统一用你在
    「模型设置」里配置的对话/识图模型，可以是在线视觉模型，也可以是本地 Ollama 视觉模型）：
      "chat" —— 当前对话模型支持识图（绝大多数视觉模型，含本地 Ollama 视觉款）→ 直接用它（走 digest._vision_describe）；
      "none" —— 当前模型确定是纯文本（model_lacks_vision 命中 deepseek 文本系）→ 由调用方如实提示用户切换识图模型。
    保守：主模型拿不准一律当能识图（"chat"），绝不误伤用户当前已切换的识图模型。"""
    from . import imagedesc as _imagedesc

    prim = (_t._CHAT_PROVIDERS[0].get("model") if _t._CHAT_PROVIDERS else "") or ""
    if _t._CHAT_PROVIDERS and not _imagedesc.model_lacks_vision(prim):
        return "chat"
    # 链头是纯文本款、但备用链里有能看图的（与对话里来图「借模型转描述」同一把尺）→ 照样能认：看图调用会把能看图的那条排到前面
    #   （digest._vision_order）。2026-09-25 自检 F-25：原先这里只看链头、直接回「不识图」，读图 / 扫描件认字白白做不了。
    try:
        from . import visiondesc as _vd

        if _vd.pick_vision_providers(_t._CHAT_PROVIDERS):
            return "chat"
    except Exception:  # noqa: BLE001 判不出就按原口径
        pass
    return "none"


def _pdf_ocr_fn(status_cb=None, backend=None):
    """造一个「整页 OCR」回调给 pdfocr.overlay_translate_scanned_pdf：把一页图纸位图交给识图后端
    （两层：当前对话/识图模型 > 都没有），要它把图里所有文字连同像素框逐个抠出来——
    **原样转录、绝不翻译、绝不漏数字编号、绝不编造看不清的内容**——解析成 [{"text","bbox":(x1,y1,x2,y2)}]。

    没后端 / 识别失败 / 解析不出 → 返回 []（那页只保留原图、不叠字，绝不编造框）。
    走 digest._vision_describe（限流值守重试、绝不偷偷换别家）；识图模型可以是在线视觉模型，
    也可以是用户在「模型设置」里配置的本地 Ollama 视觉模型——对本函数透明、都当 "chat" 后端。"""
    from . import digest as _digest
    from . import pdfocr as _pdfocr

    if backend is None:
        backend = _ocr_backend()
    sys_prompt = (
        "你是工程图纸 / 扫描件的文字识别(OCR)引擎，只负责**识别、定位**，绝不翻译、绝不解释、绝不编造。"
    )

    def _ocr(png_bytes, page_w_pt, page_h_pt, img_w_px, img_h_px):
        if not png_bytes or backend == "none":
            return []
        user_prompt = (
            "这是一张工程图纸 / 扫描件的整页位图，宽 %d 像素、高 %d 像素。"
            "请把图里**所有**可见文字识别出来（俄文、乌克兰文、英文、数字、尺寸、编号、符号都要），"
            "**原样逐字转录、绝不翻译、绝不漏掉任何编号和尺寸数字、绝不编造看不清的内容**（看不清就不要写）。"
            "只输出一个 JSON 数组，每个元素形如 "
            '{"text": "识别到的原文", "bbox_2d": [x1, y1, x2, y2]}，'
            "其中 bbox_2d 是该文字在这张图里的**像素坐标**（左上角 x1,y1 到右下角 x2,y2，整数，"
            "x 取值 0..%d、y 取值 0..%d）。不要输出 JSON 以外的任何说明文字。"
            % (img_w_px, img_h_px, img_w_px, img_h_px)
        )
        try:
            # "chat"：当前对话/识图模型（在线视觉模型 或 用户配置的本地 Ollama 视觉模型）自带识图。
            if not _t._CHAT_PROVIDERS:
                return []
            data_url = "data:image/png;base64," + base64.b64encode(png_bytes).decode("ascii")
            resp = _digest._vision_describe(
                _t._CHAT_PROVIDERS, sys_prompt, user_prompt, [data_url], status_cb=status_cb
            )
        except Exception as exc:  # noqa: BLE001 识别整页失败 → 这页只留原图（绝不崩、绝不编造）
            if getattr(exc, "process_restart_required", False):
                raise
            return []
        return _pdfocr.parse_ocr_grounding(resp or "", img_w_px, img_h_px)

    return _ocr


def _pdf_max_mb() -> float:
    """单份 PDF 的处理上限（MB，默认与 read_file 那条 300MB 同口径）。

    2026-10-18 审查 P2-6：保留版式翻译要把整份 PDF 读进内存再交给 pypdf；几百 MB 的件硬啃会把这轮对话一起 OOM。
    这里与 read_file 用同一把尺，并留 OWLAGENT_PDF_MAX_MB 这个明确的抬升口——超限如实说清怎么继续，绝不假装能翻。"""
    try:
        v = float(os.environ.get("OWLAGENT_PDF_MAX_MB", "300"))
        return v if v > 0 else 300.0
    except Exception:  # noqa: BLE001
        return 300.0


def _pdf_size_guard(path) -> str:
    """放行返回空串；超限返回一句人话（含两条等价路子：拆页翻 / 抬上限重试）。"""
    limit = _pdf_max_mb()
    try:
        size = path.stat().st_size
    except Exception:  # noqa: BLE001 拿不到大小就不拦（读的时候自然报错）
        return ""
    if size <= limit * 1024 * 1024:
        return ""
    return (
        f"这份 PDF 有 {size / 1024 / 1024:.0f}MB，超过单次处理上限 {limit:.0f}MB"
        "（保留版式翻译要把整份读进内存再解析，硬啃会把这轮对话一起拖死）。两条等价路子："
        "①先用 PDF 工具按页拆成几份、逐份翻译（版式照样保留）；"
        "②确实要整份处理，把环境变量 OWLAGENT_PDF_MAX_MB 调大再重试。"
    )

def tool_translate_pdf_keep_layout(args):
    """把用户**刚上传的 PDF**「原地翻译、保留版式」后仍以 PDF 发回：图片/图表/排版分毫不动、只把文字换成译文。

    与 transform_document（整本译成**新 Word**）、make_document（自己写新成品）划清：本工具产出的是**同一份 PDF**、
    同样的版式、图片原封不动、只有文字变成了译文——专治「把这个 PDF 翻译成中文、版式别变、还以 PDF 发我」。
    看不到附件正文，但能拿到用户**落盘后的上传 PDF**（enrich 已登记）——source_path 可省略，默认取最近上传的 PDF。
    扫描件/纯图片 PDF（无文字层）会如实告知没法就地换字（绝不假装翻译）；某条译不出一律写回原文（绝不留空洞）。"""
    from . import pdftranslate as _pdft

    target = (args.get("target") or args.get("lang") or "").strip() or "中文"
    save_to = (args.get("save_to") or "").strip()
    source_path = (args.get("source_path") or args.get("from_file") or "").strip()

    # 取 PDF 字节：优先显式 source_path；否则取用户最近上传的 PDF（enrich 落盘登记）。
    pdf_bytes = None
    used_name = ""
    rec = None
    _sub_note = ""  # 按名兜到的是「别处的同名文件」时回执首行那句说明（见 _substitute_note）
    if source_path:
        # 先按字面路径找；命中存在的文件就直接用。
        try:
            sf = fsafety.resolve_for_read(source_path)
        except fsafety.SafetyError as e:
            return str(e)
        if sf.exists() and not sf.is_dir():
            _too_big = _pdf_size_guard(sf)
            if _too_big:
                return _too_big
            try:
                pdf_bytes, used_name = sf.read_bytes(), sf.name
            except Exception as e:  # noqa: BLE001
                return f"读 PDF 失败：{source_path}（{e}）"
        else:
            # 字面路径不存在：模型多半照附件显示名给了裸名（如「1.pdf」），按名兜本轮上传清单。
            rec = _t._match_uploaded_pdf_by_name(source_path)
            if not rec:
                return f"source_path 指的文件不存在、或那是个文件夹：{source_path}"
    else:
        rec = _t._most_recent_uploaded_pdf()
        if not rec:
            return (
                "没找到要翻译的 PDF。请把 PDF 作为附件上传后再说「把它保留原版式翻译成…、还以 PDF 发我」，"
                "或先把 PDF 写到一个文件、用 source_path 指它。"
            )
    if pdf_bytes is None:  # 走上传清单（最近上传 或 按名兜中）：读回落盘真身的字节。
        try:
            sf = fsafety.resolve_for_read(rec["path"])
            _too_big = _pdf_size_guard(sf)
            if _too_big:
                return _too_big
            pdf_bytes = sf.read_bytes()
            used_name = rec.get("name") or sf.name
        except Exception as e:  # noqa: BLE001
            return f"读取你上传的 PDF 失败（{e}）。请重新上传后再试。"
        if source_path:  # 给了路径却不存在、按名兜到了别处那份：回执首行明说（2026-09-27 云端自检 F-08）
            _sub_note = _substitute_note(source_path, sf, used_name)

    if not pdf_bytes:
        return "这份 PDF 是空的，没东西可翻译。"

    # 翻译靠注入的对话模型（cli.py set_chat_providers）。没注入就成不了——友好告知，绝不硬来。
    if not _t._CHAT_PROVIDERS:
        return "现在没有可用的对话模型，没法翻译 PDF 文字。请在「模型 → 对话」里配置好对话模型再来。"

    tb = _t._pdf_translate_batch(target)
    try:
        out_bytes, stats = _pdft.translate_pdf_inplace(pdf_bytes, tb, status_cb=_t._task_status)
    except RuntimeError as e:  # 没中文字体等：友好告知（绝不写一堆方框冒充译文）
        return str(e)
    except ValueError as e:
        return f"这份 PDF 读不出来（{e}）。请确认文件没损坏后重新上传。"
    except Exception as e:  # noqa: BLE001
        return f"翻译 PDF 时出了点问题（{e}）。过会儿再试，或确认这是一份带文字层的 PDF。"

    if stats.get("is_scanned"):
        # 扫描件 / 图片型 PDF：文字长在图片像素里、没有可替换文字层。按用户要求接 OCR：
        # 用识图能力把图里文字识别出来 → 翻译 → 在原图上用**醒目色 + 浅底**叠加译文
        # （原图分毫不抹除、原文与译文靠颜色区分，绝不糊在一起）。识别不出再退回如实告知。
        # —— OCR 后端两层（用户 2026-06-26：本地 Qwen-VL 已移除，识图统一用你配置的对话/识图模型）：
        # 当前对话/识图模型(chat) > 都没有(none)。backend=="none" 才直接如实点破「当前模型不具备识图能力」，
        # 请他切到能识图的模型（在线视觉模型，或本地 Ollama 识图模型）——绝不把锅甩给「图纸太密集」
        # 误导用户去重扫图纸 / 换专业 OCR（白费功夫）。
        backend = _ocr_backend()
        if backend == "none":
            return (
                f"这份 PDF「{used_name or '上传文件'}」是**扫描件 / 图纸**（文字长在图片像素里、没有可替换的文字层），"
                "得先用**识图**把图里的文字认出来才能翻译。但你当前切换的对话模型**不具备识图能力**（看不了图片），"
                "所以这一步走不通——**这不是图纸的问题、也不是没翻译**。"
                "请到「模型 → 对话」里**切换**到一个支持识图 / 视觉的模型（如 GPT-4o / Claude / GLM-4V 等在线视觉模型，"
                "或在「模型设置」里配置一个本地 Ollama 识图模型），再把这份 PDF 发我，"
                "我就能把图里的文字识别出来、翻成中文、用醒目色叠加回原图。"
                "请把这个真实原因和「切换到能识图的模型后再试」如实告诉用户，"
                "别把责任算到图纸或清晰度上、更别假装已经翻好。"
            )
        from . import pdfocr as _pdfocr

        ocr_fn = _pdf_ocr_fn(status_cb=_t._task_status, backend=backend)
        ov_bytes, ov_stats = None, {}
        try:
            # 走到这里＝translate_pdf_inplace 判定 text_spans==0（整份没有任何可替换文字层）→ 不存在会被
            # 糊标注的真文字层，故 only_scanned=False：每页都试 OCR（含留白边的内嵌扫描，img_frac 未必≥80%
            # 也照样识别），最大化覆盖；识别不到的页自然不叠（绝不糊空标注）。
            ov_bytes, ov_stats = _pdfocr.overlay_translate_scanned_pdf(
                pdf_bytes, ocr_fn, tb, status_cb=_t._task_status, only_scanned=False
            )
        except RuntimeError as e:  # 没中文字体等：友好告知（绝不写一堆方框冒充译文）
            return str(e)
        except Exception:  # noqa: BLE001 OCR 叠加整体异常：退回如实告知（绝不假装翻好）
            ov_bytes, ov_stats = None, {}
        if ov_bytes and ov_stats.get("overlaid_pages"):
            base = used_name[:-4] if used_name.lower().endswith(".pdf") else (used_name or "译文")
            name = f"{base}_译文叠加({target})"
            ev = {
                "name": name,
                "mime": "application/pdf",
                "ext": "pdf",
                "b64": base64.b64encode(ov_bytes).decode("ascii"),
            }
            if save_to:
                ev["save_to"] = save_to
            where = f"，并已尝试保存到{save_to}" if save_to else ""
            sc = ov_stats.get("scanned_pages", 0)
            op = ov_stats.get("overlaid_pages", 0)
            rg = ov_stats.get("ocr_regions", 0)
            tnn = ov_stats.get("translated", 0)
            noo = ov_stats.get("no_ocr_pages", 0)
            miss_note = f"（另有 {noo} 页没识别出可翻译文字、只保留了原图）" if noo else ""
            text = (
                f"《{used_name or '上传 PDF'}》是**扫描件 / 图纸**（文字长在图片像素里、没有可替换的文字层），"
                f"我按你说的接了 OCR：用识图模型把图里的文字识别出来、翻成{target}，再**用醒目红色 + 浅底叠加到原图对应位置**"
                f"——原图分毫未动、原文与译文靠颜色清晰区分、绝不糊在一起。"
                f"共 {sc} 个扫描页、叠了 {op} 页、{rg} 处文字（其中译出 {tnn} 处）{miss_note}。"
                f"已在对话里给用户一张叠加译文的 PDF 下载卡片{where}。"
                "请如实告诉用户：这是扫描图纸、靠机器 OCR 识别后把译文用醒目色叠加在原图上（原图保留、可对照查看），"
                "机器识别密集图纸可能有漏字 / 位置略偏，重要编号尺寸请对照原图核对——别夸大成完美翻译。"
            )
            return _lead_note({"text": text, "side": {"file": ev}}, _sub_note)
        # OCR 也没识别出可翻译文字：退回如实告知（绝不假装翻好、绝不糊乱码上去）。
        # 话术里把「当前对话模型识图能力有限」也列为可能原因之一——不在 model_lacks_vision 保守白名单里的
        # 纯文本模型（非 deepseek 系）会走到这里，这时一味说「图纸太密集」对它同样误导（用户原话）。
        return (
            f"这份 PDF「{used_name or '上传文件'}」是**扫描件 / 图片型**（整页几乎就是一张扫描图、文字长在图片像素里、"
            "没有可替换的文字层）。我已尝试用识图（OCR）把图里的文字认出来，但这一份没能识别出可翻译的文字"
            "（可能图纸过于密集 / 清晰度不足 / 主要是线条与符号，**也可能是当前对话模型识图能力有限**）。"
            "可行的办法：①换一个更强的**支持识图**的模型（如 GPT-4o / Claude / GLM-4V 等在线视觉模型，"
            "或在「模型设置」里配置本地 Ollama 识图模型）再发我试试；"
            "②把它换成更清晰的扫描、或先用专业 OCR 转成带文字层的 PDF 再发我，我就能保留版式就地换字；"
            "③或者我把图里能认出的内容整理成一份新的中文文档（Word/PDF）发你（会重新排版、不是原图）。"
            "请把这几种办法告诉用户、问他要哪一种，别一口咬定是图纸的问题、更别假装已经翻译好了。"
        )

    # 混排 PDF：大部分是文字层页（上面已就地翻译）、夹着几页扫描图 / 图片型页面（文字长在像素里、就地换不动）。
    # 按用户「把图纸里的文字识别出来再翻」的本意，对这几页扫描页也接 OCR、把译文用醒目色叠加上去——
    # 混排文档不再「文字页翻了、图纸页还是原文」的半成品。only_scanned=True：文字页此刻已有译文文字层、
    # page_scanned_like 凭几何判定 txt_frac 高 → 绝不误叠；满版图纸页仍 img_frac 高 → 才叠。
    # OCR 后端两层：当前对话/识图模型 > 都没有。没有识图后端(backend=="none")时那几页
    # 只能原样保留、如实说明（文字页的译文照常交付，绝不丢）；有识图后端就把图纸页也接 OCR 叠上去。
    mixed_ocr, mixed_textonly = 0, False
    mixed_seen = stats.get("scanned_pages", 0)
    if mixed_seen:
        from . import pdfocr as _pdfocr

        backend = _ocr_backend()
        if backend == "none":
            mixed_textonly = True                     # 没有任何识图后端 → 图纸页原样保留、如实说明
        else:
            try:
                _ov, _ovs = _pdfocr.overlay_translate_scanned_pdf(
                    out_bytes, _pdf_ocr_fn(status_cb=_t._task_status, backend=backend), tb,
                    status_cb=_t._task_status, only_scanned=True,
                )
            except Exception:  # noqa: BLE001 叠加那几页整体失败：保留只翻了文字页的版本（绝不丢已翻好的）
                _ov, _ovs = None, {}
            if _ov and _ovs.get("overlaid_pages"):
                out_bytes = _ov                       # 换成「文字页译文 + 图纸页叠加译文」的合并版
                mixed_ocr = _ovs.get("overlaid_pages", 0)

    base = used_name[:-4] if used_name.lower().endswith(".pdf") else (used_name or "译文")
    name = f"{base}_译文({target})"
    ev = {
        "name": name,
        "mime": "application/pdf",
        "ext": "pdf",
        "b64": base64.b64encode(out_bytes).decode("ascii"),
    }
    if save_to:
        ev["save_to"] = save_to  # 后端据此尝试存到本机指定位置（桌面等），存不了则只给下载
    where = f"，并已尝试保存到{save_to}" if save_to else ""
    tn, kn = stats.get("translated", 0), stats.get("kept_original", 0)
    keep_note = f"（其中 {kn} 处因临时波动保留了原文、绝不留空洞）" if kn else ""
    still = mixed_seen - mixed_ocr  # 仍未翻的扫描页（OCR 没认出 / 当前模型不识图）
    ocr_note = (
        f"其中 {mixed_ocr} 页扫描图 / 图片型页面已按你说的接 OCR：用识图模型认出文字、把译文用醒目红色叠加到"
        f"原图对应位置（原图保留、可对照核对，机器识别密集图纸可能漏字 / 位置略偏）；"
        if mixed_ocr else ""
    )
    why = "——要翻它们得**切换**到一个支持识图的模型（在线视觉模型，或配置本地 Ollama 识图模型）" if (still and mixed_textonly) else ""
    still_note = (
        f"另有 {still} 页是扫描图 / 图片型页面（文字长在图片像素里、就地换不动）{why}，已原样保留、未动；"
        if still else ""
    )
    text = (
        f"已把《{used_name or '上传 PDF'}》**原地翻译成{target}、保留原版式**：图片/图表/排版分毫未动、"
        f"只把文字换成了译文（共 {stats.get('pages', 0)} 页、译好 {tn} 处文字{keep_note}）。"
        f"{ocr_note}{still_note}"
        f"已在对话里给用户一张 PDF 下载卡片{where}。"
        "简短如实告诉用户译文 PDF 已生成、版式保留、可下载查看"
        + ("，其中扫描图纸页已用识图 OCR 把译文醒目叠加在原图上、可对照核对" if mixed_ocr else "")
        + ("，并说明扫描 / 图片型页面要切换到支持识图的模型（在线视觉模型，或配置本地 Ollama 识图模型）才能翻、当前那几页原样保留" if (still and mixed_textonly) else "")
        + ("，并说明扫描 / 图片型页面文字在图里、没法就地替换、已原样保留" if (still and not mixed_textonly) else "")
        + "即可，不必复述内容。"
    )
    return _lead_note({"text": text, "side": {"file": ev}}, _sub_note)













































# hyper3d 系支持「文生3D」（没图也能凭描述建模）；doubao-seed3d / hitem3d 仅「图生3D」（必须有图）。
