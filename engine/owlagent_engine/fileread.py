# -*- coding: utf-8 -*-
"""文件读取族（2026-08-23 从 tools.py 等价拆出·方案 4.10/7.7 第十族）：
list_dir（目录清单·深读上限·外溢落盘 md）/ read_file（文本·图片识图·音视频转写·office 抽取·外部改动闸·游标续读）/
search_files（内容搜索·符号级命中提示·已读去重）/ read_folder（整夹归集·可执行件清单·游标推进）。
★ 状态口径：已读登记表 _READ_SERVED/_SEARCH_SERVED、夹读游标 _FOLDER_READ_CURSOR、各读上限常量等可变全局
  全留 tools.py 一处（测试重置钉 tools.X），族内经 `_t.`（from . import tools）运行期读写；
  识图 OCR 后端/上传按名兜回/文件状态登记等跨族缝同样 `_t.` 穿透（mock 合同一字不变）。
  tools.py 尾部原样再导出（注册表与写/编族的跨族调用面不变）。
"""
import atexit
import functools
import re
import threading
import time

from . import fsafety  # noqa: F401  路径安全护栏（受管根锚定/敏感黑名单——读侧同一安全闸）
from . import doctextcache as _dtc  # 文档抽字结果的磁盘缓存（进程换了、隔天再搜直接命中；纯派生数据、可随时删了重建）
from .procutil import decode_output as _decode_output  # 子进程输出解码唯一真源（控制台代码页的中文不再成乱码）
from . import tools as _t  # 运行期读 tools 的可变全局/共享函数（见模块 docstring）


def tool_list_dir(args):
    """列出某目录的内容（子目录 / 文件 + 大小）。读用——本机任意目录都能列（resolve_for_read：只挡敏感）。
    deep=true 时改出**整棵目录树的家底清单**（递归点名、按类型归类、报总数，噪声目录折叠）——整理整夹前先看全貌用。"""
    path = (args.get("path") or ".").strip() or "."
    try:
        full = fsafety.resolve_for_read(path)
    except fsafety.SafetyError as e:
        return fsafety.FileRefusal(str(e))
    denied = fsafety.permission_note(full)
    if denied:
        return denied
    if not full.exists():
        return f"没找到这个目录：{path}{_missing_level_hint(full / '_')}"
    if not full.is_dir():
        return f"这是个文件、不是目录：{path}（想看内容请用「读文件」）。"
    if args.get("deep") or args.get("recursive"):  # 整夹规划：先要一份递归家底清单（看全貌、定结构）
        _dkey = _t._read_served_key(full, "dir-deep", "")
        _prev = _t._READ_SERVED.get(_dkey)
        if _prev:  # 这棵目录刚才已出过家底清单、目录没变 → 短提示带上清单首行，不再整棵重列（同 read_file 一个道理）
            _t._explore_no_yield()  # 零收获：复列短路——清单已在它手里
            return ("（这个目录的家底清单你前面已经列过、目录没变，就不重复整棵再列了：" + str(_prev)
                    + "  请照已知清单往下做；真要再核对某个子目录就单列那个子目录，别整棵重列、白白空转。）")
        _out = _t._list_dir_deep(full, include_system=fsafety.wants_system(args))
        _t._READ_SERVED[_dkey] = _out.split(chr(10), 1)[0]  # 记下家底清单首行（共几个文件/多大）作复读提示
        return _out
    try:
        entries = sorted(full.iterdir(), key=lambda p: (p.is_file(), p.name.lower()))
    except Exception as e:  # noqa: BLE001
        return f"列不了这个目录：{path}（{e}）"
    hidden_sys = []
    if not fsafety.wants_system(args):  # 系统文件夹默认不列（2026-09-23·WS-01）：回执末尾如实点名，要看带 include_system=true
        hidden_sys = sorted(p.name for p in entries if p.name in fsafety.SYSTEM_DIRS and p.is_dir())
        entries = [p for p in entries if not (p.name in fsafety.SYSTEM_DIRS and p.is_dir())]
    _sort = str(args.get("sort") or "").strip().lower()
    _by_time = _sort in ("mtime", "time", "modified")
    if _by_time or _sort == "size":  # 按改动时间（新的在前）/ 大小（大的在前）排（2026-09-26 自检 F-24：以前只按名字、找最近的只能另想办法）
        def _sk(p):
            try:
                st = p.stat()
                return st.st_mtime if _by_time else (st.st_size if p.is_file() else -1)
            except OSError:
                return 0
        entries = sorted(entries, key=_sk, reverse=True)
    _all_n = len(entries)
    try:
        _lim = max(0, int(args.get("limit") or 0))
    except (TypeError, ValueError):
        _lim = 0
    if _lim and _lim < _all_n:
        entries = entries[:_lim]
    if not entries:
        if hidden_sys:
            return (f"目录「{full.name or full}」里只有系统文件夹：{'、'.join(hidden_sys)}（改前留底 / 删掉的旧文件 / 搜索结果 / 任务记录）；"
                    "要看里面带 include_system=true。")
        return f"目录「{full.name or full}」是空的。"

    _secret = fsafety.sensitive_marker(full)

    def _fmt_entry(p):
        try:
            if _secret(p):  # 凭据 / 密钥（2026-09-23 自检 B5）：名字照列（让你知道它在），标明受保护——读也读不到，别白试
                return f"  🔒 {p.name}{'/' if p.is_dir() else ''}  （凭据 / 密钥·受保护，不读不改）"
            _when = (" · " + time.strftime("%m-%d %H:%M", time.localtime(p.stat().st_mtime))) if _by_time else ""
            if p.is_dir():
                return f"  📁 {p.name}/" + (f"  （{_when[3:]}）" if _when else "")
            return f"  📄 {p.name}  （{_t._fmt_size(p.stat().st_size)}{_when}）"
        except Exception:  # noqa: BLE001
            return f"  · {p.name}"

    PREVIEW = 500   # 内联预览上限：≤这个数全列在回执里（行为不变）；超过的不再悄悄丢、改为完整落盘
    lines = [f"【目录：{full}｜共 {_all_n} 项" + (f"·按{'改动时间' if _by_time else '大小' if _sort == 'size' else '名字'}只列了前 {len(entries)} 项（要看全就去掉 limit）" if len(entries) < _all_n else "")
             + ("·新改的在前" if _by_time else "·大的在前" if _sort == "size" else "") + "】"]
    lines.extend(_fmt_entry(p) for p in entries[:PREVIEW])
    if len(entries) > PREVIEW:
        # 项数超过预览上限：把**整目录全部项**一条不漏写进受管根一份 md（用户铁律 #250：不封顶丢结果、不遗漏）。
        # 回执只给前 PREVIEW 项预览 + 落盘路径；用户随时打开那份 md 看全名单，模型也不会被刷屏挤爆。
        try:
            out_path = _t._spill_listing_md(full.name or str(full), str(full),
                                         (_fmt_entry(p) for p in entries))
            lines.append(
                f"  …（上面只预览了前 {PREVIEW} 项；**完整名单（全部 {len(entries)} 项、一条不漏）已写入**：{out_path}"
                f"——要逐项核对就打开这份 md，别因为这里只列了前 {PREVIEW} 项就当成只有这些。）")
        except Exception as e:  # noqa: BLE001  落盘失败也别让列目录整个崩：把预览给出去、如实说没落成
            lines.append(f"  …（还有 {len(entries) - PREVIEW} 项未列出；完整名单这次没能落盘：{e}）")
    if hidden_sys:
        lines.append(f"  （另有系统文件夹没列：{'、'.join(hidden_sys)}——改前留底 / 删掉的旧文件 / 搜索结果 / 任务记录；要看带 include_system=true）")
    return "\n".join(lines)


def _code_outline(full, text):
    """代码大文件的「符号大纲」（用户 2026-08-01 继续优化）：读 .js/.ts/.py 且 >8KB 时，回执头部附
    函数/类/导出符号清单（带行号）——模型据此**精准读段**（offset 直达），不用全文来回翻（治真机「读 134 次」空转）。
    纯文本解析（JS/TS 认 function/class/const=>/export def；PY 认 def/class），最多列 40 个符号。"""
    low = str(full).lower()
    if not low.endswith((".js", ".ts", ".mjs", ".cjs", ".py")) or len(text) < 8192:
        return ""
    pats = []
    if low.endswith(".py"):
        pats = [re.compile(r"^\s*(?:async\s+def|def|class)\s+([\w一-龥]+)")]
    else:
        pats = [
            re.compile(r"^\s*(?:export\s+)?(?:async\s+)?function\s+([\w$]+)\s*\("),
            re.compile(r"^\s*(?:export\s+)?class\s+([\w$]+)"),
            re.compile(r"^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\(|function)"),
        ]
    out, seen = [], 0
    for i, line in enumerate(text.splitlines(), 1):
        for p in pats:
            m = p.match(line)
            if m:
                kind = "类" if "class" in line else "函数"
                out.append(f"  第{i}行 {kind} {m.group(1)}")
                seen += 1
                break
        if seen >= 40:
            break
    if not out:
        return ""
    return ("\n【符号大纲（函数/类清单·按 offset 直达对应行段，不必全文翻）】\n" + "\n".join(out) + "\n")


import contextvars as _contextvars

# 这一次 read_file 只要多少字（length 参数·2026-09-27 本机自检 F-12：想看某处附近一小段也被整页灌进来，一次白花两万多 token）；
#   0＝照常一页。按线程各自挂（读文件会并行跑），只在这一次调用里有效，读完就撤。
_READ_LEN = _contextvars.ContextVar("owl_read_len", default=0)


def _page():
    """read_file 一页给多少字（2026-09-24 自检）：随本家模型窗口现算、封顶 _FS_READ_MAX（20 万）、保底 12000。
    此前一页按 20 万字切、工具出口却统一截到 12000——模型只拿到开头一截，「下一段从第几字接着读」的提示和资料结束标记
    恰好在被截掉的尾巴里，已读登记还记成「整段给过」：模型以为读完了，其实只看到一成多。现在一页多长就真给多长，一个字不丢。
    给了 length 就按它（不超过一页）；后面的内容照样有「下一段从第几字接着读」，一个字不丢。"""
    from . import agentcompress as _ac

    pg = _ac.page_chars(_t._FS_READ_MAX)
    n = _READ_LEN.get()
    return min(pg, n) if n > 0 else pg


def _read_symbol_section(full, symbol):
    """read_file 的 symbol 模式（用户 2026-08-01 与按符号改配套）：只读某个函数/类的完整段落
    （前后各留 5 行上下文）——读 55KB 大文件只要一个函数，不用分段翻。返回 (段落, 起止行号)；找不到 → ("", (0, 0))。"""
    try:
        with open(full, "rb") as _sf:
            _shead = _sf.read(65536)  # 只为嗅探编码（编码收口到 _t._sniff_encoding 单一真源）——
        # 写死 utf-8 会让 GBK 源码整段乱码（中文注释全成问号）＝按符号读等于白读，故与按行读段同一把尺。
        text = full.read_text(encoding=_t._sniff_encoding(_shead), errors="replace")
    except Exception:  # noqa: BLE001
        return "", (0, 0)
    start, end = _t._symbol_extent(text, symbol)
    if end <= 0:
        return "", (0, 0)
    lines = text.split(chr(10))
    start_line = text[:start].count(chr(10))
    end_line = text[:end].count(chr(10))
    lo = max(0, start_line - 5)
    hi = min(len(lines), end_line + 6)
    seg = chr(10).join(lines[lo:hi])
    return seg, (lo + 1, hi)


def _symbol_miss_hint(full):
    """二十四轮·符号连 miss 熔断（用户 2026-08-02 真机：连猜 selectShip/shoot 等符号名十几次全落空、
    就是不带 symbol 读全文）：同文件连续猜错计数；≥2 次 → 回执附该文件**真实符号清单**（照单选名，别再猜）。
    清单出不来（小文件/解析失败）→ 明令不带 symbol 直接读全文。"""
    import os as _os

    key = _os.path.normcase(_os.path.normpath(str(full)))
    _t._SYMBOL_MISS[key] = _t._SYMBOL_MISS.get(key, 0) + 1
    if _t._SYMBOL_MISS[key] < 2:
        return ""
    try:
        with open(full, "rb") as _hf2:
            _hhead = _hf2.read(65536)  # 同上：符号清单也按嗅探到的编码解码，GBK 源码的中文符号名才不糊
        # 2026-10-18 审查 P1-19：原先这里把整份文件读两遍（先 read_text 喂 _code_outline、_code_outline 内部又读一次）——
        # 大文件白占一倍内存。现在只读一次、显式传进去。
        _htext = full.read_text(encoding=_t._sniff_encoding(_hhead), errors="replace")
        ol = _code_outline(full, _htext)
    except Exception:  # noqa: BLE001
        ol = ""
    if ol:
        return ("\n\n⚠️ 这已经是在这个文件里第 %d 次猜错符号名——**别再猜了**。这个文件真实存在的符号清单在此"
                "（照单选名字；要改哪个也可用 edit_file 的 symbol 参数按单上的真名整体替换）：\n%s"
                % (_t._SYMBOL_MISS[key], ol[:1800]))
    return ("\n\n⚠️ 这已经是在这个文件里第 %d 次猜错符号名——**别再猜了**。请不带 symbol 直接读全文，"
            "从全文里找真实名字。" % _t._SYMBOL_MISS[key])


def _symbol_hit_reset(full):
    """符号读/改命中 → 该文件的连 miss 计数清零（猜错—猜中—再猜错不算「连」错）。"""
    import os as _os

    _t._SYMBOL_MISS.pop(_os.path.normcase(_os.path.normpath(str(full))), None)


def _ocr_pdf_pages(full, pnos):
    """把这几页（0 起的页号）整页渲染（pypdfium2·Chrome 同款 PDFium·随包内置）后交识图后端转录 → {页号: 文字}。
    后端＝`_ocr_backend()`（就地翻译 / 知识库整理同一条）：纯文本模型 → None（调用方如实说没法识图）；单页失败跳过、不连累别的页。"""
    if _t._ocr_backend() == "none" or not _t._CHAT_PROVIDERS:
        return None
    import io as _io

    import pypdfium2 as _pdfium

    from . import pdfops as _pdfops

    ocr_fn = _pdfops._pdf_ocr_fn(backend=None)
    pdf = _pdfium.PdfDocument(str(full))
    out = {}
    for pno in pnos:
        try:
            pil_img = pdf[pno].render(scale=2.0).to_pil().convert("RGB")
            iw, ih = pil_img.size
            buf = _io.BytesIO()
            pil_img.save(buf, "PNG")
            regions = ocr_fn(buf.getvalue(), iw, ih, iw, ih) or []
        except Exception as exc:  # noqa: BLE001 单页渲染/识别失败跳过（不连累整本）
            if getattr(exc, "process_restart_required", False):
                raise
            continue
        lines = [(r.get("text") or "").strip() for r in regions if isinstance(r, dict)]
        lines = [t for t in lines if t]
        if lines:
            out[pno] = "\n".join(lines)
    return out


def _pdf_scanned_ocr_text(full, disp, max_pages=40):
    """扫描件/图片型 PDF 的 OCR 兜底（2026-09-01 用户云端真机「云端无法识别 PDF、本机可以」）：

    pdfminer 抽空时调用——整页渲染喂识图后端逐页转录（见 _ocr_pdf_pages）：
      · 纯文本模型（如 DeepSeek 文本系）→ 返回 None（调用方走如实文案「扫描件需识图模型」）；
      · 逐页转录、页数有界（≤40 页）、单页失败跳过不连累整本；一页都没识别出 → None（如实兜底、绝不编造）。
    """
    try:
        from pypdf import PdfReader as _PdfReader

        n_pages = len(_PdfReader(str(full)).pages)
        got = _ocr_pdf_pages(full, range(min(n_pages, max_pages)))
        if not got:
            return None
        parts = ["—— 第 %d 页 ——\n%s" % (pno + 1, got[pno]) for pno in sorted(got)]
        more = "" if n_pages <= max_pages else ("\n\n（本文件共 %d 页，本次识别前 %d 页；要更后面的请说一声。）" % (n_pages, max_pages))
        return ("【文件：%s｜扫描件/图片型 PDF·已逐页识图转录（不是精确排版，是按页识别的全部文字）】\n\n%s%s"
                % (disp, "\n\n".join(parts), more))
    except Exception as exc:  # noqa: BLE001 任何一步异常 → None（调用方走如实文案，绝不崩读文件主链）
        if getattr(exc, "process_restart_required", False):
            raise
        return None


def _pdf_fill_image_pages(full, text, max_pages=40):
    """整份抽出了字、但有几页是图片为主——这一页抽出的字不到 30 个（页眉、页码那几个字）、图又占了四成以上版面：
    这几页交识图转录、按页插回原位置；识图用不了就在那一页写明没读出来（2026-09-27 第三份本机自检 F-03：
    识图原先只在整份一个字都抽不出时才走，带页眉页码的图片页里的字被静默丢掉、回执也不提）。
    纯文字页一字不变；没有这种页＝原样返回（字多的 PDF 不多花一次版面分析）；任何一步出岔子也原样返回。"""
    try:
        pages = text.split("\f")
        from pypdf import PdfReader as _PdfReader

        n = min(len(_PdfReader(str(full)).pages), len(pages))
        cands = [i for i in range(n) if len("".join(pages[i].split())) < 30]
        if not cands:
            return text
        from pdfminer.high_level import extract_pages

        from .pdflayout import page_layout_info

        imgs = []
        for pno, mp in zip(cands, extract_pages(str(full), page_numbers=set(cands))):
            area = float(mp.width) * float(mp.height) or 1.0
            share = page_layout_info(mp, area)[0]
            # 图占四成以上；或这页一个字都没抽出、却有图（截图 / 签章 / 二维码页·2026-09-28 本机自检 F-08：图只占两成就被静默跳过）
            if share >= 0.4 or (share > 0 and not "".join(pages[pno].split())):
                imgs.append(pno)
        if not imgs:
            return text
        todo, later = imgs[:max_pages], imgs[max_pages:]
        got = _ocr_pdf_pages(full, todo)
        for pno in todo:
            if got is None:
                note = "〔第 %d 页主要是图片：当前模型不能识图，这页图里的字没读出来——切到能识图的模型再读一次〕" % (pno + 1)
            elif got.get(pno):
                note = "〔第 %d 页主要是图片，已识图转录（按页识别的文字，不是精确排版）〕\n%s" % (pno + 1, got[pno])
            else:
                note = "〔第 %d 页主要是图片，识图没认出字〕" % (pno + 1)
            pages[pno] = pages[pno].rstrip("\n") + ("\n" if pages[pno].strip() else "") + note + "\n"
        if later:
            pages[later[0]] += "〔后面还有 %d 页图片为主的页这次没识（每次最多 %d 页）；要的话说一声〕\n" % (len(later), max_pages)
        return "\f".join(pages)
    except Exception as exc:  # noqa: BLE001 补识图是加分项，绝不连累读文件
        if getattr(exc, "process_restart_required", False):
            raise
        return text


_GEN_TMP = {}  # 生成图别名 -> 临时文件（同一张图同一进程里只写一次；进程退出时清掉）


def _generated_image_file(name):
    """本轮生成图的名字（生成图1 / 刚生成的图…·2026-09-19 真机：任务计划「用 read_file 读回成品逐份核对」这一步，
    生成的图只在对话里、磁盘上没有文件，于是注定做不成、步骤卡红一片）→ 把登记时的原字节写进**系统临时目录**、交给下面的识图，
    模型真能亲眼核对。绝不往用户的工作目录里写任何东西；不是生成图的名字一律回 None（照旧报「没找到」）。"""
    try:
        from . import docimages

        a = docimages._GENERATED.get((name or "").strip())
        if a is None or not getattr(a, "data", None):
            return None
        key = (name.strip(), a.digest)
        if key in _GEN_TMP and _GEN_TMP[key].exists():
            return _GEN_TMP[key]
        import os
        import tempfile
        from pathlib import Path

        fd, p = tempfile.mkstemp(prefix="owl-genimg-", suffix="." + (a.ext or "png"))
        with os.fdopen(fd, "wb") as f:
            f.write(a.data)
        _GEN_TMP[key] = Path(p)
        return _GEN_TMP[key]
    except Exception:  # noqa: BLE001 取不到就当不是生成图（照旧报「没找到」）
        return None


def drop_generated_tmp():
    """逐轮清（roundreset 登记）：上一轮为「读回生成图」写的临时文件删掉、表清空——常驻进程一轮接一轮，不清会越攒越多。"""
    for q in list(_GEN_TMP.values()):
        try:
            q.unlink(missing_ok=True)
        except Exception:  # noqa: BLE001 删不掉（被占用）就留给进程退出时再清
            pass
    _GEN_TMP.clear()


atexit.register(drop_generated_tmp)  # 进程退出时把没清的也删掉（只登记这一次）


def _office_lines(disp, text, lo, hi, tail):
    """Office / PDF 抽出的文字按行切段（行号按抽出的文字计；表格每行另带真实行号 R 几）——与文本文件按行读同一副回执。"""
    rows = text.split(chr(10))
    n = len(rows)
    if tail:
        lo, hi = max(1, n - tail[0] + 1), max(0, n - tail[1] + 1)
    if lo > n or hi < lo:
        return f"行号超出范围：「{disp}」抽出的文字共 {n} 行，你要读的那段不在里面。"
    hi = min(hi, n)
    pg, seg, chars, cut = _page(), [], 0, 0
    for i in range(lo, hi + 1):
        ln = "%d: %s" % (i, rows[i - 1])
        if seg and chars + len(ln) + 1 > pg:
            cut = i - 1
            break
        seg.append(ln[:pg])
        chars += len(ln) + 1
    note = f"这段字数超过一次能给的 {pg} 字，本次给到第 {cut} 行；接着读用 lines=\"{cut + 1}-{hi}\"；" if cut else ""
    return (f"【文件：{disp}｜第 {lo}-{cut or hi} 行（共 {n} 行·行号按抽出的文字计）】" + chr(10) + _t._wrap_external(chr(10).join(seg))
            + chr(10) + "（" + note + "这是从文档里抽出的文字；要改这份文档用 edit_document。）")


def _lock_file_note(full, disp):
    """~$ 开头的小文件＝Office 打开文档时生成的临时锁文件（记着谁正在编辑），不是正文；点出真文件多半是哪个。"""
    tail, suf = full.name[2:], full.suffix.lower()
    try:
        cands = [p.name for p in full.parent.iterdir()
                 if p.is_file() and not p.name.startswith("~$") and p.suffix.lower() == suf and p.name.endswith(tail)][:3]
    except OSError:
        cands = []
    guess = "；真文件多半是同一文件夹里的「%s」" % "」「".join(cands) if cands else ""
    return f"「{disp}」是 Office 打开文档时自动生成的临时锁文件（记着谁正在编辑），不是正文{guess}。"


def _zip_listing(full, disp, limit=200):
    """压缩包：列出里面的文件与大小（前 limit 个）；Windows 压的中文名按国标码还原，免得一串乱码。"""
    import zipfile

    try:
        with zipfile.ZipFile(str(full)) as z:
            infos = [i for i in z.infolist() if not i.is_dir()]
    except Exception:  # noqa: BLE001
        return fsafety.FileRefusal(f"「{disp}」是个压缩包，但打不开（可能已损坏、没下载完，或加了密码）。")

    def _nm(i):
        if i.flag_bits & 0x800:
            return i.filename
        try:
            return i.filename.encode("cp437").decode("gbk")
        except (UnicodeEncodeError, UnicodeDecodeError):
            return i.filename

    rows = [f"{_nm(i)}（{_t._fmt_size(i.file_size)}）" for i in infos[:limit]]
    more = chr(10) + f"…还有 {len(infos) - limit} 个没列" if len(infos) > limit else ""
    return (f"【压缩包：{disp}｜共 {len(infos)} 个文件】" + chr(10) + _t._wrap_external(chr(10).join(rows) + more)
            + chr(10) + "（压缩包本身读不出文字；要看里面某个文件，先把它解压出来再读。）")


def _near_names_hint(full, limit=3, scan_cap=20000):
    """读文件找不到时，就近给出名字最像的几个（2026-09-26·会话日志：AI 按名字读自己前面做的「……项目策划.txt」，
    真身是同名的 .pptx）。看这份文件本该在的文件夹（不在就看受管根）连同往下两层：主名一样、只差扩展名的排最前，
    其次按名字相似度；只列 read_file 读得了的（密钥 / 系统要害文件一律不列）。只是线索，绝不替它改读别的文件。"""
    import difflib
    import os
    from pathlib import Path

    try:
        base = full.parent if full.parent.is_dir() else fsafety.managed_root()
        want_stem, want = full.stem.lower(), full.name.lower()
        cands, n = [], 0
        for dp, dns, fns in os.walk(base):
            if len(Path(dp).relative_to(base).parts) >= 2:
                dns[:] = []
            dns[:] = [d for d in dns if not d.startswith(".") and d not in ("node_modules", "__pycache__", "版本备份")]
            for fn in fns:
                n += 1
                low = fn.lower()
                score = 2.0 if Path(low).stem == want_stem else difflib.SequenceMatcher(None, want, low).ratio()
                if score >= 0.6:
                    cands.append((score, str(Path(dp) / fn)))
            if n >= scan_cap:
                break
        cands.sort(key=lambda x: -x[0])
        picked = []
        for _s, cp in cands:
            try:
                fsafety.resolve_for_read(cp)
            except fsafety.SafetyError:
                continue
            picked.append(cp)
            if len(picked) >= limit:
                break
        if not picked:
            return ""
        return "。名字最像的有：" + "、".join(f"「{x}」" for x in picked) + "（要读哪个，就用那个路径再读一次）"
    except Exception:  # noqa: BLE001 给线索失败绝不影响「没找到」这句如实回执
        return ""


def _missing_level_hint(full, limit=10):
    """路径不存在时说清是哪一级没有（2026-09-27 本机自检 F-17）：往上找到第一个在的文件夹——「X」这个文件夹就不存在；
    「Y」里有：…（文件夹在前，最多 limit 项；密钥类、点开头的不列）。文件所在的文件夹在（只是文件没有）→ 空串。"""
    import itertools
    import os
    from pathlib import Path

    try:
        par = Path(full).parent
        if par.is_dir():
            return ""
        missing, up = par, par.parent
        while not up.is_dir():
            if up.parent == up:
                return f"。「{missing}」这个位置不存在（这台电脑上连它所在的盘都没有）"
            missing, up = up, up.parent
        ents = []
        with os.scandir(up) as it:
            for e in itertools.islice(it, 2000):
                if e.name.startswith(".") or fsafety.is_sensitive(Path(e.path)):
                    continue
                try:
                    ents.append((not e.is_dir(), e.name.lower(), e.name + ("\\" if e.is_dir() else "")))
                except OSError:
                    continue
        ents.sort()
        names = [x for _d, _l, x in ents[:limit]]
        tail = ("、…共 %d 项" % len(ents)) if len(ents) > limit else ""
        return (f"。「{missing}」这个文件夹就不存在；往上第一个在的是「{up}」"
                + (f"，里面有：{'、'.join(names)}{tail}" if names else "（里面是空的）"))
    except Exception:  # noqa: BLE001 给线索失败绝不影响「没找到」这句如实回执
        return ""


def _same_name_note(asked, full, verb="用", created=False):
    """只写了文件名、工作区里却有别处的同名文件时，回执第一行那句（2026-09-28 云端自检 F-001：根目录一份、「自检临时」里一份，
    AI 以为动的是子文件夹那份，其实动的是根目录这份——回执只有文件名，它分不出来）。读 / 写 / 改文件与改文档共用这一处。
    分三种说（2026-09-28 本机自检 F-03：根目录其实没有这份，却说「这次改的是根目录这份」再报找不到）：
    根目录这份在 → 这次用的是它、另外还有哪几份；根目录没有 → 同名的在哪、要哪份就把路径写全；这次在根目录新建（created）→ 另有同名的在哪。
    只有一份、给的路径带了目录、不在受管根里、密钥类文件一律回空串。只是说明，绝不替它换文件（换文件只在 _same_name_saved_output 那一条窄路）。"""
    scan = _same_name_scan(asked, full)
    if not scan or not scan[2]:
        return ""
    me, rel_me, others = scan
    where = "工作区根目录" if len(rel_me.parts) == 1 else "「%s」" % rel_me.parent.as_posix()
    lst = "、".join("「%s」" % x for x in others[:3]) + (("等 %d 份" % len(others)) if len(others) > 3 else "")
    if not me.exists():
        return "（注意：%s没有「%s」；同名的%s——要%s，就把路径写全再调一次。）" % (
            where, me.name, ("在" + lst) if len(others) == 1 else ("有" + lst), (verb + "它") if len(others) == 1 else (verb + "哪一份"))
    if created:
        return "（注意：%s原来没有「%s」，这次新建在%s；同名的另有%s——要写进那份，就把路径写全再调一次。）" % (where, me.name, where, lst)
    return ("（注意：工作区里不止一份「%s」——这次%s的是%s这份；另外还有%s。要用别的那份，就把路径写全再调一次。）"
            % (me.name, verb, where, lst))


def _same_name_saved_output(asked):
    """改文件 / 改文档只写了文件名、根目录没有这个文件时（2026-09-28 本机自检 F-03：make_document 带 save_to 存进子文件夹，
    下一步按名字接着改）：工作区里同名的**恰好一份**、且正是本对话产出登记在案的那份 → 它在工作区里的相对位置；
    否则空串（两份以上、或不是本对话的产出，一律不替它选——只在回执里列出来让它自己挑）。"""
    from pathlib import Path

    scan = _same_name_scan(asked, fsafety.managed_root() / str(asked or "").strip())
    if not scan or scan[0].exists() or len(scan[2]) != 1:
        return ""
    try:
        from .convmirror import saved_in_workspace

        hit = saved_in_workspace(scan[0].name)
        if hit is None or Path(hit).resolve().relative_to(fsafety.managed_root().resolve()).as_posix() != scan[2][0]:
            return ""
    except Exception:  # noqa: BLE001 登记读不到：不替它选
        return ""
    return scan[2][0]


def _same_name_scan(asked, full, depth=3, scan_cap=5000, budget=0.3):
    """只写了文件名时：→ (受管根下这个名字的那份, 它相对受管根的位置, 工作区里别处同名文件的相对路径——浅的在前)；
    给的路径带了目录、不在受管根里、密钥类文件 → None。只看受管根往下三层（跳过点开头、下划线开头的系统夹与依赖、缓存、版本备份夹）。"""
    import os
    from pathlib import Path

    a = str(asked or "").strip().replace("\\", "/")
    while a.startswith("./"):
        a = a[2:]
    if not a or "/" in a.rstrip("/") or re.match(r"^[A-Za-z]:", a):
        return None
    try:
        root = fsafety.managed_root().resolve()
        me = Path(full).resolve()
        rel_me = me.relative_to(root)
        if fsafety.is_sensitive(me):
            return None
    except Exception:  # noqa: BLE001 不在受管根里 / 算不出位置：不说
        return None
    want, others, n, t0 = me.name.lower(), [], 0, time.monotonic()
    try:
        for dp, dns, fns in os.walk(root):
            if len(Path(dp).relative_to(root).parts) >= depth:
                dns[:] = []
            dns[:] = [d for d in dns if not d.startswith((".", "_")) and d not in ("node_modules", "__pycache__", "版本备份")]
            for fn in fns:
                n += 1
                if fn.lower() == want:
                    p = Path(dp) / fn
                    if p.resolve() != me and not fsafety.is_sensitive(p):
                        others.append(p.relative_to(root).as_posix())
            if n >= scan_cap or time.monotonic() - t0 > budget:
                break
    except Exception:  # noqa: BLE001 扫不动就不说（绝不影响读写本身）
        return None
    others.sort(key=lambda x: (x.count("/"), x))
    return me, rel_me, others


_SUBST = threading.local()  # 本次 read_file 按名兜到「别处的同名文件」时那句首行说明（按线程存：并行的几路工具互不串）


def _leads_substitute_note(fn):
    """read_file 的外壳（2026-09-27 云端自检 F-08）：路径不存在、按名兜到别处的同名文件时，把那句说明贴到回执最前面。
    每次开头清空、结尾取走——按行读抽不出字会回落再读一次整篇，里面那一层贴了、取走了，外层就不再重复贴；
    中途出错留下的说明也串不到下一次读。functools.wraps 留着原函数，说明书口径审计照旧看得到函数里读的每个参数。"""
    @functools.wraps(fn)
    def run(args):
        _SUBST.note = ""
        out = fn(args)
        note, _SUBST.note = _SUBST.note, ""
        return _t._lead_note(out, note)

    return run


@_leads_substitute_note
def tool_read_file(args):
    """读一个文件的文字内容——支持 txt/md/html/csv/代码 等文本，以及 **Word/Excel/PPT/PDF**（自动抽正文）。
    读用：本机任意路径都能读（resolve_for_read：只挡密钥/凭据/系统）。音视频提示用转写。超大文件建议分批。
    length＝这一次只要多少字（可选）：只在这一次调用里生效，读完就撤。"""
    try:
        n = max(0, int(args.get("length") or 0))
    except (TypeError, ValueError):
        n = 0
    tok = _READ_LEN.set(n)
    try:
        return _read_file_body(args)
    finally:
        _READ_LEN.reset(tok)


def _read_file_body(args):
    path = (args.get("path") or "").strip()
    _nudge = _t._browse_tick()  # 节奏护栏：超阈值时在复读/复搜短路提示里点名「直接动手改」
    try:
        full = fsafety.resolve_for_read(path)
    except fsafety.PathUnusable as e:  # 带上「没拿到」信号：只回文字的话，流程回放会把这句说明当成读到的内容、判成成功
        return {"text": str(e), "side": {"error": True}}
    except fsafety.SafetyError as e:
        return fsafety.FileRefusal(str(e))
    denied = fsafety.permission_note(full)
    if denied:
        _t._explore_no_yield()
        return {"text": denied, "side": {"error": True}}
    disp_name = None  # 走"上传清单兜底"时用原显示名做回执抬头（而不是落盘的指纹名）
    if not full.exists():
        # 字面路径找不到：模型多半照"附件显示名"给了裸名（如「汪总文档.docx」），真身落在
        # _pending_uploads/汪总文档_<指纹>.docx——按名兜回本轮上传清单，免得明明上传了却报"没找到"
        # （用户 2026-06-28 真机：上传 docx 让翻译、AI 却说找不到，正是这个坑）。
        rec = _t._match_uploaded_file_by_name(path)
        alt = None
        _gen = None if rec else _generated_image_file(path)
        if _gen is not None:  # 本轮生成图的名字（生成图1 / 刚生成的图…）：见 _generated_image_file
            full, disp_name = _gen, path
        elif rec:
            try:
                alt = fsafety.resolve_for_read(rec.get("path") or "")
            except fsafety.SafetyError:
                alt = None
        if _gen is not None:
            pass  # 生成图已就位（full / disp_name 上面已设好）
        elif alt and alt.exists() and not alt.is_dir():
            full = alt
            disp_name = rec.get("name") or None
            _SUBST.note = _t._substitute_note(path, alt, disp_name)  # 给的路径带目录 / 扩展名对不上：首行明说「替代结果」（F-08）
        else:
            _t._explore_no_yield()  # 零收获：文件不存在——目的这条路上拿不到信息
            # side.error＝结构化「没拿到」信号（对话模型只看文本零影响；RPA 回放据它判失败，
            # 绝不让「没找到这个文件」这种非空错误文本被 not_empty 误判成成功——2026-08-16 真机教训）。
            return {"text": f"没找到这个文件：{path}{_missing_level_hint(full)}{_near_names_hint(full)}", "side": {"error": True}}
    if full.is_dir():
        _t._explore_no_yield()
        return {"text": f"这是个文件夹、不是文件：{path}（想看里面有什么请用「列目录」）。", "side": {"error": True}}
    if not _SUBST.note:  # 只写了文件名、工作区里却不止一份同名的：首行写明这次读的是哪一份（2026-09-28 云端自检 F-001）
        _SUBST.note = _same_name_note(path, full, "读")
    disp = disp_name or full.name  # 回执里展示的文件名（上传兜底时用原名、否则用真实文件名）
    ext = full.suffix.lower().lstrip(".")
    # ① 按符号读段（用户 2026-08-01）：symbol=函数/类名 → 只读那一段（前后各 5 行），不翻全文件
    _sym = (args.get("symbol") or "").strip()
    if _sym and ext in ("js", "ts", "mjs", "cjs", "py", "jsx", "tsx"):
        seg, (lo, hi) = _read_symbol_section(full, _sym)
        if not seg:
            _t._explore_no_yield()  # 零收获：符号猜错——没带来任何内容
            return (f"在「{disp}」里没找到符号「{_sym}」（函数/类名）。可用 read_file 不带 symbol 先看全文大纲。"
                    + _symbol_miss_hint(full))
        _symbol_hit_reset(full)
        _pg, _snote = _page(), ""
        if len(seg) > _pg:  # 一个符号段超过一页（几千行的大函数）：按行切到一页以内，写明后面怎么接着读
            _cutp = seg.rfind(chr(10), 0, _pg)
            seg = seg[:_cutp] if _cutp > 0 else seg[:_pg]
            _k = lo + seg.count(chr(10))
            _snote = f"这个符号段超过一次能给的 {_pg} 字，本次给到第 {_k} 行；后面用 lines=\"{_k + 1}-{hi}\" 接着读。"
            hi = _k
        return (f"【文件：{disp}｜符号「{_sym}」·第 {lo}-{hi} 行】" + chr(10)
                + _t._wrap_external(seg) + chr(10)
                + (f"（{_snote}）" if _snote else "（只给了这个符号的段落与前后 5 行；要全文就去掉 symbol 参数"
                   + _edit_hint_once("symbol", "、要改它可用 edit_file 的 symbol 参数整体替换") + "。）"))
    # 二十七轮·按行号读段（与大纲/符号段的行号配套：知道「812-830 行」就直接读那段，不用翻全文）；
    #   行号带回，改这段可用 edit_file 的 at_lines 按行号整体替换（不用抄原文当 old，抄错一字就改不进）。
    _lreq = (args.get("lines") or "").strip()
    if _lreq:
        import re as _rel

        _lm = _rel.match(r"^\s*(\d+)\s*[-~:,]\s*(\d+)\s*$", _lreq)
        _tm = None if _lm else _rel.match(r"^\s*-\s*(\d+)\s*(?:[-~:,]\s*-\s*(\d+))?\s*$", _lreq)  # 倒数：「-200」＝最后 200 行
        if not _lm and not _tm:
            return fsafety.FileRefusal("lines 行号写法不对——照「812-830」这样给（起止行、从 1 数起）；看最后几行给「-200」。")
        if _tm:
            _ta, _tb = int(_tm.group(1)), int(_tm.group(2) or 1)
            if _tb < 1 or _ta < _tb:
                return fsafety.FileRefusal("lines 倒数写法不对——「-200」＝最后 200 行；「-5000--4201」＝倒数第 5000 到第 4201 行（前一个数大）。")
            lo, hi = 1, 1  # 倒数读段不用正数起止（下面嗅探完编码就转去 _read_tail）
        else:
            lo, hi = int(_lm.group(1)), int(_lm.group(2))
        if lo < 1 or hi < lo:
            return fsafety.FileRefusal("lines 行号写法不对——起止行从 1 数起、且起 ≤ 止（照「812-830」这样给）。")
        _xo = full.suffix.lower().lstrip(".")
        if _xo in ("docx", "pdf", "pptx", "xlsx", "doc", "ppt", "xls"):
            # Office / PDF：先抽出文字再按行切（2026-09-26 自检 F-12：以前按字节判成「二进制」拒掉）；行号按抽出的文字计
            _otxt = _t._extract_office_text(full, _xo, rownums=_xo in ("xlsx", "xls"))
            if not _otxt or not _otxt.strip() or (_otxt.lstrip().startswith("（这个 ") and "没能解析出文字" in _otxt):
                return tool_read_file({**args, "lines": ""})  # 抽不出文字：走整篇读那条路，给同样的如实说明（扫描件识图 / 老格式 / 锁文件 / 损坏）
            _t._note_file_state(full)
            _t._note_output_check(full)  # 办公计划验证证据：读回本计划期间产出的成品 → 校验步可标 done
            return _office_lines(disp, _otxt, lo, hi, (_ta, _tb) if _tm else None)
        # 流式逐行读段（用户 2026-08-12·铁律0「不弱化能力」）：早先整份 read_bytes() 会 OOM，后加「64MB 硬上限」防了 OOM
        #   却让 64MB 之后的行**够不着**＝弱化了能力。改为**流式逐行**：只在内存里留 [lo,hi] 那几行、读到 hi 即停——
        #   既永不 OOM（内存只占所需的几行，与文件大小无关），又能读到**任意行号**（哪怕几百 MB 文件的第 200 万行）。能力不降反升。
        try:
            with open(full, "rb") as _hf:
                _head = _hf.read(65536)  # 仅用于嗅探编码 / 判二进制，绝不整份读
        except Exception as e:  # noqa: BLE001
            return fsafety.FileFailure(f"读文件失败：{path}（{e}）")
        if _t._looks_binary(_head):
            return fsafety.FileRefusal(f"「{disp}」看起来是二进制文件（非文本），不便按行读取。")
        _enc = _t._sniff_encoding(_head)  # 编码收口到 _t._sniff_encoding（与 _scan_text_hits 同一真源）
        # 是否续数到 EOF 求「真实总行数」：普通大小的文件（旧实现本就整份读、总能报总行数）继续数到底、保持信息不弱化；
        #   只有**超大文件**（>_t._LINES_COUNT_TOTAL_CAP）才在读到 hi 后即停、不再为数总行数而扫完整份（那会拖慢/无谓 IO）——
        #   这类改报「文件更长」。旧实现遇超大文件是直接 OOM 崩溃、连行段都给不了，故这里对它反而是净增强、不算弱化。
        try:
            _fsize = full.stat().st_size
        except OSError:
            _fsize = 0
        if _tm:
            return _read_tail(full, disp, _ta, _tb, _enc, _fsize)
        _count_total = _fsize <= _t._LINES_COUNT_TOTAL_CAP
        _seg_lines: list[str] = []  # 收集的 [lo,hi] 行（带行号前缀）
        _total = 0                  # 已数到的行号（读到 EOF 时即真实总行数）
        _more = False               # hi 之后是否还有更多行（仅超大文件才用；普通文件一律数到 EOF）
        _pg, _seg_chars, _cut = _page(), 0, 0  # 一页字数；已收字数；字数到顶时实际给到的末行（0＝没到顶）
        try:
            # newline=""：按通用换行（\n / \r\n / \r 都算断行、更稳），保留原终止符再自行 rstrip；errors=replace 不因个别坏字节整份读失败。
            with open(full, "r", encoding=_enc, errors="replace", newline="") as _tf:
                for _i, _line in enumerate(_tf, 1):
                    _total = _i
                    if lo <= _i <= hi and not _cut:
                        _ln = "%d: %s" % (_i, _line.rstrip("\r\n"))
                        if len(_ln) > _pg:  # 单行就超一页（压缩过的 JS 之类）：只给前一页的字，写明截在这一行
                            _ln = _ln[:_pg] + "…（这一行超长，只给了前 %d 字）" % _pg
                        if _seg_lines and _seg_chars + len(_ln) + 1 > _pg:
                            _cut = _i - 1  # 字数到顶：本次给到上一行，后面照样读得到（回执写明接着读的行号）
                        else:
                            _seg_lines.append(_ln)  # 目标段：缓存（内存只占这几行，且不超过一页）
                            _seg_chars += len(_ln) + 1
                            continue
                    if _i > hi or _cut:
                        if not _count_total:
                            _more = True  # 超大文件：已越过目标段末行 → 停（不为数总行数扫完整份）
                            break
                        # 普通文件：继续数到 EOF 以得真实总行数（不缓存范围外行，内存仍有界）
        except Exception as e:  # noqa: BLE001
            return fsafety.FileFailure(f"读文件失败：{path}（{e}）")
        if not _seg_lines:
            # 起始行已超过文件末尾（普通文件此时已数到 EOF、_total 即真实总行数；超大文件亦已读过 hi 仍无行→lo 超末尾）——如实告知，绝不假装读到。
            return fsafety.FileRefusal(f"行号超出范围：「{disp}」共 {_total} 行，你要读第 {lo}-{hi} 行。")
        _t._note_file_state(full)  # 记下读取时状态（之后 edit_file 改它过外部改动闸）
        _t._note_output_check(full)  # 办公计划验证证据：读回本计划期间产出的成品 → 校验步可标 done
        _end = _cut or hi
        if _more:
            _hdr = f"第 {lo}-{_end} 行（文件很大，本次只返回所需行段）"
        else:
            _hdr = f"第 {lo}-{min(_end, _total)} 行（共 {_total} 行）"  # 已数到 EOF：给到实际末行、如实报总行数
        _cnote = (f"这段字数超过一次能给的 {_pg} 字，本次给到第 {_cut} 行；接着读用 lines=\"{_cut + 1}-{hi}\"；" if _cut else "")
        return (f"【文件：{disp}｜{_hdr}】" + chr(10)
                + _t._wrap_external(chr(10).join(_seg_lines)) + chr(10)
                + "（" + _cnote + "行号已带上" + _edit_hint_once("lines", "；要改这段可用 edit_file 的 at_lines 参数按行号整体替换") + "。）")
    ext = full.suffix.lower().lstrip(".")
    _real = _sniff_real_ext(full, ext)  # 扩展名与文件头对不上 → 按真实类型读、回执注明（F-09）；对得上一字不变
    _ext_note = ""
    if _real:
        _ext_note = "（扩展名是 .%s，按文件头看其实是%s，已按%s读）" % (ext or "（无）", _REAL_KIND_CN[_real], _REAL_KIND_CN[_real])
        ext = _real
    _stat = full.stat()
    size = _stat.st_size
    _t._note_file_state(full)  # ③ 外部改动防误盖：记下本次读取时的文件状态（之后 write/edit 前比对，被外部动过先拦）
    _t._note_output_check(full)  # 办公计划验证证据：读回本计划期间产出的成品 → 校验步可标 done

    try:
        offset = int(args.get("offset") or args.get("start") or args.get("skip_chars") or 0)  # 续读断点：从第几字往后读（默认 0＝从头）
    except (TypeError, ValueError):
        offset = 0
    if offset < 0:
        offset = 0
    _nl = chr(10)
    _seg_key = _t._read_served_key(full, "file", offset)  # 只读读取指纹：同文件、同段位、同改动时间＝完全相同的读
    _reread = str(args.get("reread") or "").strip().lower() in ("1", "true", "yes", "是")
    # 文件流程每步需要正文。耗时的 PDF、音视频识读只在本流程内按已授权路径和文件指纹复用。
    _replaying = _t._RPA_REPLAY["on"]

    def _recognized(read):
        if not _replaying or _reread or _seg_key[3] < 0:
            return read()
        from .rpa.readcache import reuse
        return reuse((_seg_key, _stat.st_ino, size, disp, ext, _page()), read)

    if not _replaying and _seg_key in _t._READ_SERVED and not _reread:
        if ext in _t._ATTACH_IMG_EXTS:
            # 图片复读＝识读结果就在缓存里、重灌零成本：**直接再给一份**（带「复用」标记），绝不拒给——
            # 拒给只会逼模型绕路（真机 2026-08-18：复读被拒 3 次 → 干脆复制成 5-副本.jpg 再读一遍识图）。
            _cvu = []
            _cdesc, _cseg = _t._vision_read_image(full, disp, size, used=_cvu)  # 同图（路径＋改动时间没变）→ 缓存命中、不烧识图
            if _cdesc is not None:
                return {"text": ("【文件：%s｜图片·已识图读取%s%s（同一张图刚才已识读过，这是同一份识读结果的复用，没有重复烧识图）】"
                                 % (disp, _cseg, _t._vision_used_label(_cvu))) + _nl + _t._wrap_external(_cdesc, "图片"),
                        "side": {"display": "已复用刚才对图片「%s」的识读结果" % disp}}
        _t._explore_no_yield()  # 零收获：复读短路——内容已在它手里
        return (f"【文件：{disp}｜{_t._fmt_size(size)}】" + _nl
                + "（这个文件你前面刚完整读过、内容没变，就不再整段重贴了——直接用已读到/已整理进草稿的内容接着做即可。"
                + "确需再看后面某一段，把 offset 设到那段的字数起点；手里确实已经没有这段内容了（比如中途压缩过），"
                + "带上 reread:true 再读一次就照常整段给你。别从头重读同一段、白白空转。）"
                + _nudge)

    def _ret_seg(seg, complete=True, total_chars=None, outline=""):
        """回执组装（整篇在手的整块读 与 大文件流式读段 共用的**唯一出口**·同一逻辑只留一处）：
        seg＝已按 offset 切好的这一段正文；complete＝这一段之后确实没有更多内容了（读到 EOF）；
        total_chars＝整篇字数（知道才给，不知道就传 None——绝不编一个数出来）。"""
        if not _replaying:
            _t._READ_SERVED[_seg_key] = True  # 记下这一段已完整回灌过：本进程内再来完全相同的读就走上面的短提示
        if offset and not seg:  # 带了 offset 接着读、但起点已越过正文末尾
            n = total_chars if total_chars is not None else offset
            if complete:
                return f"【文件：{disp}｜{_t._fmt_size(size)}】" + _nl + f"（本文件约 {n} 字、已整段读完；从第 {offset + 1} 字起没有更多内容了。）"
            # 流式读段之后「够不着后面」已不存在（任意 offset 都读得到）——如实报读到哪、怎么接着读，绝不再拿一句"超出范围"打发模型。
            return (f"【文件：{disp}｜{_t._fmt_size(size)}】" + _nl
                    + f"（本文件到第 {n} 字为止；第 {offset + 1} 字起这一段没取到内容——把 offset 设为 {n} 就接着往后读。）")
        pg = _page()
        pg = max(pg // 2, pg - len(outline))  # 首读带符号大纲时，大纲与正文合起来仍在一页以内
        truncated = len(seg) > pg
        body = seg[:pg] if truncated else seg
        if truncated:  # 后面还有：把"下一段从第几字起"明确告诉模型，带 offset 接着读、不重不漏、不丢字
            nxt = offset + pg
            tail = _nl + f"…（本文件较长：本次返回第 {offset + 1} 到 {nxt} 字。后面还有——再次调用本工具、把 offset 设为 {nxt} 接着读下一段，不重复、不丢字。）"
        elif not complete:  # 纯文本超大、本次只读到内存上限那一截：提示还可往后读
            nxt = offset + len(body)
            tail = _nl + f"…（本文件很大：已读到第 {nxt} 字；要接着读把 offset 设为 {nxt}，或走「批量整理成知识库」长任务。）"
        else:
            tail = ""
        seg_note = f"（第 {offset + 1} 到 {offset + len(body)} 字）" if offset else ""
        return f"【文件：{disp}｜{_t._fmt_size(size)}{seg_note}】{_ext_note}" + _nl + outline + _t._wrap_external(f"{body}{tail}")

    def _ret(body_text, complete=True):
        """整篇正文已在手（Office/PDF 抽文/扫描件转录/≤内存上限的纯文本）：按 offset 切段后交 _ret_seg。
        代码大文件先给符号大纲（用户 2026-08-01）：首读(非 offset)时头部附函数/类清单，模型按行号精准读段、不全文翻。"""
        outline = _code_outline(full, body_text) if not offset else ""
        return _ret_seg(body_text[offset:] if offset else body_text, complete,
                        total_chars=len(body_text), outline=outline)

    def _office_text():
        if full.name.startswith("~$") and size <= 4096:  # Office 打开文档时生成的临时锁文件（2026-09-26 自检 F-13）
            return fsafety.FileRefusal(_lock_file_note(full, disp))
        if size > 300 * 1024 * 1024:  # 超大(>300MB)：建议分批，不硬啃
            return fsafety.FileRefusal(f"「{disp}」约 {_t._fmt_size(size)}、偏大，建议分批或指定部分再读。")
        text = _t._extract_office_text(full, ext, rownums=ext in ("xlsx", "xls"))  # 表格每行带真实行号（改表按它定行·2026-09-26）
        if text is None:
            # 老 .doc 现已能读（含伪装成 .doc 的 RTF/网页/纯文本）；走到这多是老 .ppt/.xls 二进制 或 加密/损坏文档。
            if ext == "ppt":  # 老 .doc、.xls 能直读（2026-09-28 本机自检 F-23：这里原先说 xls 也读不了，其实读得了）
                return fsafety.FileRefusal(f"「{disp}」是老版 ppt 二进制格式（老 .doc、.xls 能直读，老 .ppt 读不了），请在 Office 里另存为 .pptx 再发我。")
            if ext == "xls":
                return fsafety.FileRefusal(f"「{disp}」没能读出内容（多半是加密或损坏的老版 .xls），请在 Office 里另存为 .xlsx 再发我。")
            return fsafety.FileRefusal(f"「{disp}」没能读出文字（可能是加密、损坏或异常的 {ext} 文档），请在 Office 里另存为 .docx 再发我。")
        if not text.strip():
            # ★扫描件兜底（2026-09-01 用户云端真机「云端无法识别 PDF、本机可以」）：pdfminer 抽空的多半是
            #   扫描件/图片型 PDF——当前对话模型能识图就整页渲染喂识图 OCR 逐页转录（与就地翻译/知识库整理
            #   同一条 _ocr_backend 后端）；不能识图才走下面的如实文案（扫描件 + 纯文本模型＝如实指路换模型）。
            if ext == "pdf":
                _ocr_text = _pdf_scanned_ocr_text(full, disp)
                if _ocr_text is not None:
                    return _ret(_ocr_text, complete=True)  # 扫描件转录也按整篇（offset 可翻页）
            return fsafety.FileRefusal(f"「{disp}」没解析出文字（可能是扫描件/纯图/空文档）。")
        if ext == "pdf":
            text = _pdf_fill_image_pages(full, text)  # 图片为主的页：识图转录插回原位置 / 识不了写明（F-03）
        return _ret(text, complete=True)  # Office 正文已整篇抽出：offset 可在全文范围内翻页，整段都读得到

    if ext in ("docx", "pdf", "pptx", "xlsx", "doc", "ppt", "xls"):  # Word/Excel/PPT/PDF：抽文字
        return _recognized(_office_text) if ext == "pdf" else _office_text()

    if ext in _t._AV_EXTS:  # 音视频：本地 ASR 逐字转写（语音内容）——与对话上传兜底共用 _t._av_transcript_block（同一逻辑只留一处）
        _avout = _recognized(lambda: _t._av_transcript_block(full, disp, spill_name=disp, inline_max=_page()))
        if not _replaying and not isinstance(_avout, fsafety.FileRefusal):
            _t._READ_SERVED[_seg_key] = True
        return _avout

    if ext in _t._ATTACH_IMG_EXTS:  # 图片（jpg/png/webp/gif/bmp）：直接交识图模型读内容（用户 2026-08-18 真机：
        # 客户分析任务里 1.jpg 被「二进制文件」拒之门外，模型只好自己写脚本压缩/合 PDF/切图、再开浏览器 file://
        # 截图认字——绕一大圈还 84 次死循环。正路＝read_file 就地识图，与浏览器「看画面」同一条链、一步到位）。
        _vu = []  # 看图的是哪个模型（回执写明·2026-09-25 自检 F-25）
        _desc, _r = _t._vision_read_image(full, disp, size, used=_vu)
        if _desc is None:
            if _r == "novision":
                return fsafety.FileRefusal(f"「{disp}」是一张图片（{ext}），当前对话模型不识图、读不出图片里的内容。"
                        "请在「模型设置」切换到有识图能力的模型后再读这张图；或让用户把要的信息用文字发来。绝不要自己绕路"
                        "（压缩/转 PDF/切图/开浏览器截图都大可不必——切到识图模型后直接 read_file 这张图即可）。")
            if _r == "toolarge":
                return fsafety.FileRefusal(f"「{disp}」约 {_t._fmt_size(size)}、图片过大，识图模型读不动；请先压缩到 25MB 以内再读。")
            if _r == "empty":
                return fsafety.FileRefusal(f"「{disp}」识图模型没返回内容；可稍后再读一次。")
            if _r.startswith("visionerr:"):
                return fsafety.FileRefusal(f"「{disp}」识图失败：{_r[len('visionerr:'):]}。可稍后再读一次；若反复失败请在「模型设置」换识图模型。")
            return fsafety.FileFailure(f"读不了这个文件：{path}（{_r[len('readerr:'):] if _r.startswith('readerr:') else _r}）")
        if not _replaying:
            _t._READ_SERVED[_seg_key] = True  # 本轮已识读过：同图复读走上面的短提示，绝不重复烧一次识图
        return {"text": ("【文件：%s｜图片·已识图读取%s%s】" % (disp, _r, _t._vision_used_label(_vu))) + _ext_note + _nl + _t._wrap_external(_desc, "图片"),
                "side": {"display": "已读取图片「%s」的内容（识图%s）" % (disp, "·长图已分段" if _r else "")}}

    # ★铁律 0 同款清扫（用户 2026-08-12 判例·2026-09-05 补到 offset 这条路）：offset 续读原先按
    #   「多读些字节 + min(64MB, …) 硬上限」整块读——防住了 OOM，却让 **64MB 之后的字一个都够不着**
    #   （与判例里被否掉的写法一模一样），而且 64MB 以内的大文件还要吃 64MB 字节 + 6 千多万字 str ≈130MB 内存。
    #   终局＝**流式增量解码**（照 lines 分支同一范式）：按 1MB 块喂 codecs 增量解码器，offset 之前的字符
    #   只计数、当场丢弃，收满这一段即停——内存 O(1)（与文件大小无关），**任意 offset 都读得到**，能力不降反升。
    #   offset==0 仍走原整块路径（首读要靠完整正文出符号大纲，那条绝不能砍）。
    if ext == "zip":  # 压缩包：列出里面有什么（2026-09-26 自检 F-13：以前只回「二进制、不便读取」）
        return _t._lead_note(_zip_listing(full, disp), _ext_note)
    if offset > 0:
        try:
            with open(full, "rb") as _hrf:
                _rhead = _hrf.read(65536)  # 仅嗅探编码 / 判二进制，绝不整份读
        except Exception as e:  # noqa: BLE001
            return fsafety.FileFailure(f"读不了这个文件：{path}（{e}）")
        if _t._looks_binary(_rhead):
            return fsafety.FileRefusal(f"「{disp}」看起来是二进制文件（非文本/非 Office），不便读取文字。")
        import codecs as _codecs

        _enc2 = _t._sniff_encoding(_rhead)  # 编码收口到单一真源（与按行读段 / 全文搜索同一把尺）
        _dec = _codecs.getincrementaldecoder(_enc2)(errors="replace")
        _skipped = 0            # offset 之前已丢弃的字符数（只计数，绝不留在内存里）
        _parts, _got = [], 0    # 目标段：收满 _FS_READ_MAX+1 字即停（多收一个字，正好用来判「后面还有」）
        _want = _page() + 1
        _eof = True
        try:
            with open(full, "rb") as _rf:
                while True:
                    _chunk = _rf.read(1024 * 1024)
                    _piece = _dec.decode(_chunk, final=not _chunk)
                    if _piece and _skipped < offset:  # 还没走到 offset：跨块边界处切一刀，前半只计数、不留
                        _need = offset - _skipped
                        if len(_piece) <= _need:
                            _skipped += len(_piece)
                            _piece = ""
                        else:
                            _skipped = offset
                            _piece = _piece[_need:]
                    if _piece:
                        _parts.append(_piece)
                        _got += len(_piece)
                        if _got >= _want:
                            _eof = False  # 还没读到文件末尾就收够了＝后面确实还有
                            break
                    if not _chunk:
                        break
        except Exception as e:  # noqa: BLE001
            return fsafety.FileFailure(f"读不了这个文件：{path}（{e}）")
        _seg2 = "".join(_parts)[:_want]
        return _ret_seg(_seg2, complete=_eof, total_chars=(_skipped + len(_seg2)) if _eof else None)
    read_cap = _t._FS_READ_BYTES_CAP
    try:
        with open(full, "rb") as _rf:
            data = _rf.read(read_cap)  # 只读到覆盖本段所需的前若干字节：超大文件不整个塞内存（防 OOM）
    except Exception as e:  # noqa: BLE001
        return fsafety.FileFailure(f"读不了这个文件：{path}（{e}）")
    if _t._looks_binary(data):
        return fsafety.FileRefusal(f"「{disp}」看起来是二进制文件（非文本/非 Office），不便读取文字。")
    return _ret(_t._decode_text(data), complete=(len(data) < read_cap))  # 没读满上限＝已到文件末尾（可判"读完"）


# 文件头认真实类型（2026-09-27 本机自检 F-09：PNG 改名 .txt 回「二进制、不便读取」，Word 改名 .pdf 回一句英文原始报错——
#   微信转发、下载器改名很常见）。只认几种确定的文件头；与扩展名是同一家（jpg/jpeg、Office 带宏的变体、.zip 装的 Office）不算对不上。
_REAL_KIND_CN = {"pdf": "PDF", "docx": "Word 文档", "xlsx": "Excel 表格", "pptx": "PPT", "zip": "压缩包",
                 "png": "PNG 图片", "jpg": "JPG 图片", "gif": "GIF 图片", "webp": "WEBP 图片", "tiff": "TIFF 图片", "txt": "文本"}
_IMAGE_NAME_EXTS = frozenset({"png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff"})
_OFFICE_FAMILY = {"docx": ("docx", "docm", "dotx", "dotm"), "xlsx": ("xlsx", "xlsm", "xltx", "xltm"), "pptx": ("pptx", "pptm", "potx", "ppsx")}


# 只在「常见的文字 / 文档 / 图片 / 压缩包扩展名」之间纠正；.bin、.dat 这类本就说不清是什么的扩展名照旧按原路径（不擅自改判）。
_SNIFF_EXTS = frozenset({"", "txt", "md", "markdown", "csv", "tsv", "json", "log", "xml", "html", "htm", "yaml", "yml", "ini", "cfg", "rtf",
                         "doc", "docx", "xls", "xlsx", "ppt", "pptx", "pdf", "png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "zip"})


tool_read_file._body = _read_file_body  # 本体在这（查「参数别名还读不读」这类按源码的核对要看本体）


def _text_head(full, n=4096):
    """文件开头这一段是不是文字：不含 NUL、不是成片控制字符，且 UTF-8 / GB18030 解得通（截在半个字上往回让几个字节）。"""
    try:
        with open(full, "rb") as f:
            b = f.read(n)
    except OSError:
        return False
    if not b or b"\x00" in b or _t._looks_binary(b):
        return False
    for enc in ("utf-8", "gb18030"):
        for cut in range(4):
            try:
                b[:len(b) - cut].decode(enc)
                return True
            except UnicodeDecodeError:
                continue
    return False


def _sniff_real_ext(full, ext):
    """按文件头认出的真实扩展名；与扩展名对得上 / 认不出 / 读不了一律回 None（按原路径照旧读）。"""
    if ext not in _SNIFF_EXTS:
        return None
    try:
        with open(full, "rb") as f:
            head = f.read(16)
    except OSError:
        return None
    real = None
    if head.startswith(b"%PDF"):
        real = "pdf"
    elif head.startswith(b"\x89PNG\r\n\x1a\n"):
        real = "png"
    elif head.startswith(b"\xff\xd8\xff"):
        real = "jpg"
    elif head.startswith((b"GIF87a", b"GIF89a")):
        real = "gif"
    elif head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        real = "webp"
    elif head.startswith(b"II\x2a\x00") or head.startswith(b"MM\x00\x2a"):  # TIFF（小端/大端魔数·F-01）
        real = "tiff"
    elif head.startswith(b"PK\x03\x04"):
        real = "zip"
        try:
            import zipfile

            with zipfile.ZipFile(full) as z:
                names = z.namelist()[:5000]
        except Exception:  # noqa: BLE001 坏压缩包交给原路径（按扩展名的报错照旧说清）
            return None
        for k, prefix in (("docx", "word/"), ("pptx", "ppt/"), ("xlsx", "xl/")):
            if any(n.startswith(prefix) for n in names):
                real = k
                break
    if real is None:
        # 扩展名是图片、文件头不是任何图片格式、内容却是一段文字（2026-09-28 本机自检 F-11：存成 .jpg 的纯文本交给识图，
        #   回「识图模型没返回内容，可稍后再读一次」——重试也不会好；下载失败存成 .jpg 的网页也是这样）→ 按文本读
        return "txt" if ext in _IMAGE_NAME_EXTS and _text_head(full) else None
    if ext == real or (real == "jpg" and ext in ("jpeg", "jpe")) or ext in _OFFICE_FAMILY.get(real, ()):
        return None
    if real in _OFFICE_FAMILY and ext == "zip":
        return None  # 用户自己把 Office 文件当压缩包看：照旧列压缩包里有什么
    if real == "zip" and ext not in ("", "txt", "md", "csv", "json", "pdf", "png", "jpg", "jpeg", "gif", "webp", "bmp", "doc", "xls", "ppt"):
        return None  # 别的 zip 家族格式（epub、jar…）不硬改
    return real


_FS_SKIP_DIRS = {".git", "node_modules", "__pycache__", "dist", "build", ".venv", "venv",
                 # 2026-09-26 云端自检 F-07（一次搜 342 秒、大多耗在运行环境里）：运行环境 / 依赖包 / 缓存，不放用户资料
                 "site-packages", "prebuilt-venv", ".tox", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".cache",
                 "bower_components", ".gradle", ".next", ".nuxt", "compile-cache", "browser-profile",
                 "$Recycle.Bin", "System Volume Information",
                 ".Trashes", ".Spotlight-V100", ".fseventsd", ".DocumentRevisions-V100", ".TemporaryItems", "__MACOSX", "lost+found"}
_SYS_SKIP = fsafety.SYSTEM_SKIP_REASON + "（要看带 include_system=true）"  # 整夹读 / 速览回执里的略过原因
_INLINE_MAX_HITS, _INLINE_MAX_CHARS = 50, 6000  # 搜索结果「不多」的界：命中 ≤50 处且命中行合计 ≤6000 字 → 直接回在回执里
_INLINE_MARK = "INLINE::"  # 复搜短路记账里「上次是直接给在回执里的」标记
# 「可以用 edit_file 按行号 / 按符号改」这句提示每轮只提一次（2026-09-23 自检 D1：长任务里每读一段都重复一遍）——
#   第一次告诉了就够了；roundreset 每轮复位。
_EDIT_HINT_SHOWN = {"lines": False, "symbol": False}


def _edit_hint_once(kind, text):
    """本轮第一次出现时给提示原文，之后给空串。"""
    if _EDIT_HINT_SHOWN.get(kind):
        return ""
    _EDIT_HINT_SHOWN[kind] = True
    return text


def _fit_line(label, line, pg):
    """按行读段的一行：「行号: 文本」，单行就超一页（压缩过的 JS 之类）只给前一页的字并写明（与正数行段同一口径）。"""
    ln = "%s: %s" % (label, line.rstrip("\r\n"))
    if len(ln) > pg:
        ln = ln[:pg] + "…（这一行超长，只给了前 %d 字）" % pg
    return ln


def _tail_forward(full, enc, a, b, pg):
    """倒数第 a..b 行（a ≥ b ≥ 1）正向流式读：第一遍数总行数，第二遍只收窗口里的行、读到窗口末行即停；
    窗口超一页时只留最靠近末尾、合起来不超过一页的那几行（内存只占一页，与文件大小无关）。
    第二遍只读到第一遍数到的行数——边读边有人往后追加（日志）也拿到的是同一份快照，不会串位。
    返回 (总行数, [(行号, 已排版的行)…], 窗口首行, 窗口末行)。"""
    from collections import deque

    with open(full, "r", encoding=enc, errors="replace", newline="") as tf:
        total = sum(1 for _ in tf)
    hi = total - b + 1
    lo = max(1, total - a + 1)
    kept, chars = deque(), 0
    if hi >= 1:
        with open(full, "r", encoding=enc, errors="replace", newline="") as tf:
            for i, line in enumerate(tf, 1):
                if i > hi:
                    break
                if i < lo:
                    continue
                ln = _fit_line(str(i), line, pg)
                kept.append((i, ln))
                chars += len(ln) + 1
                while chars > pg and len(kept) > 1:  # 超一页：丢最早的，留最靠近末尾的
                    chars -= len(kept.popleft()[1]) + 1
    return total, list(kept), lo, hi


def _tail_backward(full, enc, a, b, pg, size):
    r"""超大文件读尾巴：从文件尾按块倒着找行首，不从头扫整份（几个 GB 的日志也是一眨眼）。
    只用于 utf-8 / gb18030 这类「行尾字节不会混进多字节字符」的编码；换行按 \r\n / \r / \n 通用口径
    （块边界上的 \r\n 看后一块的首字节认成一对）。返回 ([(倒数第几行, 已排版的行)…] 从早到晚, 找到的行数, 是否已到文件头)。"""
    starts = []  # 倒数第 1、2… 行的起始字节
    pos, nxt, ch = size, b"", 1 << 16
    with open(full, "rb") as fb:
        while pos > 0 and len(starts) < a:
            rd = min(ch, pos)
            pos -= rd
            fb.seek(pos)
            blk = fb.read(rd)
            j = len(blk)
            while len(starts) < a:
                i = max(blk.rfind(b"\n", 0, j), blk.rfind(b"\r", 0, j))
                if i < 0:
                    break
                j = i
                if blk[i] == 0x0D and (blk[i + 1:i + 2] or nxt) == b"\n":
                    continue  # \r\n 里的 \r：这一对在 \n 处已经算过
                if pos + i + 1 < size:  # 文件末尾那个行尾不开新行
                    starts.append(pos + i + 1)
            nxt = blk[:1]
        bof = pos == 0 and len(starts) < a
        if bof and size > 0:
            starts.append(0)  # 到了文件头：文件第一行
        kept, chars, cap = [], 0, pg * 4 + 8
        for k in range(b, min(a, len(starts)) + 1):
            s0 = starts[k - 1]
            e0 = size if k == 1 else starts[k - 2]
            fb.seek(s0)
            raw = fb.read(min(e0 - s0, cap))
            ln = _fit_line("倒数%d" % k, raw.decode(enc, errors="replace"), pg)  # 读了 4 倍页长的字节：解出来必超一页、必被截并写明
            if kept and chars + len(ln) + 1 > pg:
                break
            kept.append((k, ln))
            chars += len(ln) + 1
    kept.reverse()
    return kept, len(starts), bof


def _read_tail(full, disp, a, b, enc, size):
    """lines="-200"（最后 200 行）/ lines="-5000--4201"（倒数第 5000 到 4201 行）的读段（2026-09-24 自检 T03·看日志最新内容）。
    普通大小的文件照正数行段同一口径给真行号与总行数（能接 edit_file 的 at_lines）；超大文件从尾巴倒着读、行号写倒数第几行。
    超过一页时先给最靠近末尾的一页，并写明更早的那段怎么接着读——一行也不会够不着。"""
    pg = _page()
    if size <= _t._LINES_COUNT_TOTAL_CAP or enc.startswith("utf-16"):
        try:
            total, kept, lo, hi = _tail_forward(full, enc, a, b, pg)
        except Exception as e:  # noqa: BLE001
            return f"读文件失败：{disp}（{e}）"
        if total == 0:
            return f"「{disp}」是空文件，没有内容。"
        if hi < 1:
            return f"行号超出范围：「{disp}」共 {total} 行，你要读倒数第 {a}-{b} 行。"
        if not kept:
            return f"读文件失败：{disp}（读的时候文件变短了，请再读一次）"
        _t._note_file_state(full)
        _t._note_output_check(full)
        first, last = kept[0][0], kept[-1][0]
        _cnote = (f"这段字数超过一次能给的 {pg} 字，本次先给最靠近末尾的第 {first}-{last} 行；更早的接着读用 lines=\"{lo}-{first - 1}\"；"
                  if first > lo else "")
        _where = "末尾这段" if b == 1 else f"倒数第 {a}-{b} 行"
        return (f"【文件：{disp}｜第 {first}-{last} 行（共 {total} 行·{_where}）】" + chr(10)
                + _t._wrap_external(chr(10).join(ln for _i, ln in kept)) + chr(10)
                + "（" + _cnote + "行号已带上" + _edit_hint_once("lines", "；要改这段可用 edit_file 的 at_lines 参数按行号整体替换") + "。）")
    try:
        kept, found, bof = _tail_backward(full, enc, a, b, pg, size)
    except Exception as e:  # noqa: BLE001
        return f"读文件失败：{disp}（{e}）"
    if not kept:
        return f"行号超出范围：「{disp}」只有 {found} 行，你要读倒数第 {a}-{b} 行。"
    _t._note_file_state(full)
    _t._note_output_check(full)
    kmax, kmin = kept[0][0], kept[-1][0]
    want = min(a, found)
    _cnote = (f"这段字数超过一次能给的 {pg} 字，本次先给最靠近末尾的倒数第 {kmax}-{kmin} 行；更早的接着读用 lines=\"-{want}--{kmax + 1}\"；"
              if kmax < want else "")
    _whole = f"全文共 {found} 行" if bof else "文件很大，没从头数总行数"
    return (f"【文件：{disp}｜倒数第 {kmax}-{kmin} 行（{_whole}；行号写的是倒数第几行）】" + chr(10)
            + _t._wrap_external(chr(10).join(ln for _k, ln in kept)) + chr(10)
            + "（" + _cnote + "要看文件里其他位置，用 offset 按字数接着读。）")


def _regex_risky(pattern):
    r"""粗查会让匹配「回溯爆炸」卡住的正则写法（2026-09-24 自检 T02）：不封顶（或上限很大）的重复里又套着重复、或套着「|」多选一——
    如 (a+)+、(\w+\s?)*、(ab|cd)+。命中返回 True。按正则的语法树判，不靠字面猜；解析不了的交给 re.compile 去报错。"""
    try:
        from re import _constants as sc  # 3.11+
        from re import _parser as sp
    except ImportError:  # pragma: no cover  3.10
        import sre_constants as sc
        import sre_parse as sp
    try:
        tree = sp.parse(pattern)
    except Exception:  # noqa: BLE001
        return False
    reps = {sc.MAX_REPEAT, sc.MIN_REPEAT} | ({sc.POSSESSIVE_REPEAT} if hasattr(sc, "POSSESSIVE_REPEAT") else set())

    def kids(av):
        if isinstance(av, sp.SubPattern):
            return [av]
        out = []
        for x in (av if isinstance(av, (tuple, list)) else ()):
            if isinstance(x, sp.SubPattern):
                out.append(x)
            elif isinstance(x, list):
                out.extend(y for y in x if isinstance(y, sp.SubPattern))
        return out

    def ambiguous(sub):  # 里面有「能重复多次」的东西或多选一
        for op, av in sub:
            if op in reps and av[1] > 1:
                return True
            if op == sc.BRANCH:
                return True
            if any(ambiguous(k) for k in (kids(av[2]) if op in reps else kids(av))):
                return True
        return False

    def walk(sub):
        for op, av in sub:
            if op in reps:
                if (av[1] == sc.MAXREPEAT or av[1] >= 10) and ambiguous(av[2]):
                    return True
                if walk(av[2]):
                    return True
            elif any(walk(k) for k in kids(av)):
                return True
        return False

    return walk(tree)


def _search_matcher(args, query):
    """regex=true：把 query 当正则（不分大小写）。返回 (编译好的正则 or None, 报错文字 or "")。"""
    v = args.get("regex")
    if not (v is True or str(v).strip().lower() in ("1", "true", "yes", "on")):
        return None, ""
    if _regex_risky(query):
        return None, (f"这个正则「{query}」可能让匹配卡住（不封顶的重复里又套着重复或「|」多选一，比如 (a+)+）——"
                      "换个写法：外层的 + 或 * 改成有上限的次数（如 {1,5}），或者去掉外层重复；"
                      "只想找几个词里任意一个，直接写 A|B（外面不要再套 + 或 *）。")
    try:
        return re.compile(query, re.IGNORECASE), ""
    except re.error as e:
        return None, f"正则写法有误：「{query}」（{e}）——改好再搜；只想按普通文字搜就去掉 regex。"


_WHEN_UNITS = {**dict.fromkeys(("分钟", "m", "min", "mins", "minute", "minutes"), 60),
               **dict.fromkeys(("小时", "h", "hr", "hrs", "hour", "hours"), 3600),
               **dict.fromkeys(("天", "日", "d", "day", "days"), 86400),
               **dict.fromkeys(("星期", "周", "w", "week", "weeks"), 604800)}


def _parse_when(v, now, end_of_day):
    """「24h」「7天」「30分钟」这类相对时长（往前推）或「2026-09-20」「2026-09-20 08:00」这类日期（按这台电脑的时钟）。
    end_of_day＝只给日期时取当天最后一刻（until 用：「到 20 号」含 20 号当天）。返回 (时间戳 or None, 报错 or "")。"""
    s = str(v or "").strip()
    if not s:
        return None, ""
    m = re.fullmatch(r"(?:最近|近|过去)?\s*(\d+(?:\.\d+)?)\s*(?:个)?\s*([a-zA-Z]+|分钟|小时|天|日|星期|周)\s*(?:内|以内|之内|前|以前)?", s)
    if m and m.group(2).lower() in _WHEN_UNITS:
        return now - float(m.group(1)) * _WHEN_UNITS[m.group(2).lower()], ""
    for fmt, day in (("%Y-%m-%d %H:%M:%S", False), ("%Y-%m-%d %H:%M", False), ("%Y-%m-%dT%H:%M:%S", False), ("%Y-%m-%dT%H:%M", False),
                     ("%Y-%m-%d", True), ("%Y/%m/%d %H:%M", False), ("%Y/%m/%d", True)):
        try:
            ts = time.mktime(time.strptime(s, fmt))
        except ValueError:
            continue
        except (OverflowError, OSError):  # 1970 年以前 / 太远的年份：这台电脑的时钟算不了（2026-09-28 本机自检 F-18：程序原文漏给了模型）
            ts = -1
        if ts < 0:
            return None, f"日期超出范围：「{s}」——得是 1970 年以后的日期，写成「2026-09-20」这样。"
        return (ts + 86399 if (day and end_of_day) else ts), ""
    return None, (f"时间写法认不出：「{s}」——写「24h」「7天」「30分钟」这类相对时长（往前推），"
                  "或「2026-09-20」「2026-09-20 08:00」这类日期（按这台电脑的时钟）。")


def _search_time_window(args):
    """since / until：只搜这段时间里改过的文件（按文件的最后修改时间）。返回 (since, until, 报错)。"""
    now = time.time()
    since, e1 = _parse_when(args.get("since"), now, False)
    until, e2 = _parse_when(args.get("until"), now, True)
    if e1 or e2:
        return None, None, e1 or e2
    if since is not None and until is not None and since > until:
        return None, None, "since 比 until 还晚，这段时间是空的——对调一下再搜。"
    return since, until, ""


def _time_window_desc(since, until):
    f = "%Y-%m-%d %H:%M"
    if since is not None and until is not None:
        return "%s 到 %s 之间" % (time.strftime(f, time.localtime(since)), time.strftime(f, time.localtime(until)))
    if since is not None:
        return "%s 之后" % time.strftime(f, time.localtime(since))
    return "%s 之前" % time.strftime(f, time.localtime(until))


def _scan_text_hits(f, q, head, rx=None):
    """流式扫一个文本文件、收齐它**全部**命中行（内存有界、绝不整文件塞进内存→大文件也不丢、不 OOM）；
    返回 [(行号, 行文本), ...]、一条不漏。head＝调用方已读的前 8KB，用来定编码、免得再读一遍（与 _t._decode_text 同口径）。
    rx＝编译好的正则（search_files 的 regex=true）：按它匹配整行；不给＝照旧按关键词不分大小写包含。"""
    enc = _t._sniff_encoding(head)  # 编码嗅探收口到 _t._sniff_encoding（单一真源·与流式读段共用）
    hits = []
    try:
        with open(f, "r", encoding=enc, errors="replace") as tf:
            for i, line in enumerate(tf, 1):
                if (rx.search(line) is not None) if rx else (q in line.lower()):
                    hits.append((i, line.strip()))
    except Exception:  # noqa: BLE001  编码猜错/读取异常：退回「读前段 _t._decode_text」，至少别让这个文件整份漏掉
        try:
            with open(f, "rb") as sf:
                data = sf.read(_t._FS_READ_BYTES_CAP)
            for i, line in enumerate(_t._decode_text(data).splitlines(), 1):
                if (rx.search(line) is not None) if rx else (q in line.lower()):
                    hits.append((i, line.strip()))
        except Exception:  # noqa: BLE001
            pass
    return hits


# 搜内容也搜 Word / Excel / PPT / PDF（2026-09-27 云端自检 F-04：原先只扫纯文本、这几类一律当二进制跳过——docx 正文里明明有
#   「水产料」也搜不到，回执还说「跳过 31 个二进制文件」像是它们无关；读文件早就会抽它们的字，是两套能力没接上）。
#   抽字与 read_file 同一处（_extract_office_text）；太大的与 read_file 同一把尺（300MB）不硬啃、回执点名。
_DOC_SEARCH_EXTS = frozenset({"docx", "xlsx", "pptx", "pdf", "doc", "xls", "ppt"})
_DOC_SEARCH_MAX = 300 * 1024 * 1024


# 反复搜同一个文件夹（换着关键词搜好几遍、隔几轮又搜很常见），Word / Excel / PPT / PDF 每次都重新抽字——PDF 抽字慢，
#   一个项目文件夹搜一遍要两分多钟（2026-09-27 自检深挖·会话日志实测）。抽出来的字按「路径 + 大小 + 修改时间」记在内存里，
#   再搜直接用；文件改过就对不上、照常重抽。**跨轮保留**（2026-09-27 本机自检 F-05：代码仓库搜一次 294 秒，下一轮再搜又从头抽——
#   对话引擎是常驻工位，同一段时间里再搜就不用再等）；总量封顶，超了先丢最久没用的（只是缓存上限、不限制读：丢了照常现抽）。
#   跨账号不串：每次搜都先过读权限与敏感闸才轮到取缓存，缓存只省「抽字」这一步。
import collections as _collections

_DOC_TEXT_CACHE = _collections.OrderedDict()
_DOC_TEXT_CACHE_CHARS = {"n": 0}
_DOC_TEXT_CACHE_MAX = 16_000_000  # 缓存里最多放这么多字（约几十 MB 内存）


def _cached_office_text(f, ext, rownums, st=None):
    import os as _os

    try:
        st = st or _os.stat(f)
    except OSError:
        return _t._extract_office_text(f, ext, rownums=rownums)
    key = (_os.path.normcase(str(f)), st.st_size, st.st_mtime_ns, ext, bool(rownums))
    if key in _DOC_TEXT_CACHE:
        _DOC_TEXT_CACHE.move_to_end(key)
        return _DOC_TEXT_CACHE[key]
    _disk = _dtc.disk_get(key)  # 磁盘层：进程换了也命中（文件没动过就用上次抽好的字），命中顺手回填内存
    if _disk is not None:
        if len(_disk) <= _DOC_TEXT_CACHE_MAX:
            _DOC_TEXT_CACHE[key] = _disk
            _DOC_TEXT_CACHE_CHARS["n"] += len(_disk)
            while _DOC_TEXT_CACHE_CHARS["n"] > _DOC_TEXT_CACHE_MAX and _DOC_TEXT_CACHE:
                _k, _v = _DOC_TEXT_CACHE.popitem(last=False)  # 最久没用的先丢
                _DOC_TEXT_CACHE_CHARS["n"] -= len(_v)
        return _disk
    text = _t._extract_office_text(f, ext, rownums=rownums)
    if isinstance(text, str) and len(text) <= _DOC_TEXT_CACHE_MAX:
        _DOC_TEXT_CACHE[key] = text
        _DOC_TEXT_CACHE_CHARS["n"] += len(text)
        while _DOC_TEXT_CACHE_CHARS["n"] > _DOC_TEXT_CACHE_MAX and _DOC_TEXT_CACHE:
            _k, _v = _DOC_TEXT_CACHE.popitem(last=False)  # 最久没用的先丢
            _DOC_TEXT_CACHE_CHARS["n"] -= len(_v)
        _dtc.disk_put(key, text)
    return text


def _doc_text_hits(text, ext, q, rx=None):
    """在抽出来的文档文字里找命中，每条带「在哪」：PDF / PPT 第几页、表格「哪张表」第几行（就是读回里 R 几的那个数）、
    Word 第几段。返回 [(位置, 这一行)]、一条不漏。"""
    def _hit(s):
        return (rx.search(s) is not None) if rx else (q in s.lower())

    hits = []
    if ext == "pdf":
        for pno, ptxt in enumerate(text.split("\f"), 1):  # 抽出的 PDF 文字每页末尾一个分页符
            hits.extend(("第 %d 页" % pno, ln.strip()) for ln in ptxt.split("\n") if ln.strip() and _hit(ln))
        return hits
    page, notes, sheet, para = 0, False, "", 0
    for ln in text.split("\n"):
        s = ln.strip()
        if not s:
            continue
        m = re.fullmatch(r"〔第 (\d+) 页〕", s) if ext == "pptx" else None
        if m or (ext == "pptx" and s == "【演讲者备注】"):
            page, notes = (int(m.group(1)), False) if m else (page, True)
            continue
        r = re.match(r"R(\d+)｜", s) if ext in ("xlsx", "xls") else None
        if r:
            s, where = s[r.end():], ("「%s」第 %s 行" % (sheet, r.group(1)) if sheet else "第 %s 行" % r.group(1))
        elif ext in ("xlsx", "xls") and s.startswith("# "):
            _sm = re.match(r"# 工作表「(.+)」（第 \d+ 张，共 \d+ 张）$", s)
            sheet, where = (_sm.group(1) if _sm else s[2:].strip()), "工作表名"
        elif ext in ("xlsx", "xls") and s.startswith("（每行开头的 R 几"):
            continue  # 行号说明，不是表里的字
        elif ext == "pptx":
            where = "第 %d 页%s" % (page, "备注" if notes else "")
        else:
            para += 1
            where = "第 %d 段" % para
        if _hit(s):
            hits.append((where, s))
    return hits


def _hit_windows(f, head, linenos, n):
    """命中行前后各 n 行（search_files 的 context·2026-09-26）：只对有命中的文件再流式读一遍、读到最后一个要的行就停，
    返回 {行号: 行文本}（不含命中行本身）。读不出来就给空的——这个文件照样列命中行，只是没有前后行。"""
    want = set()
    for i in linenos:
        want.update(range(max(1, i - n), i + n + 1))
    want -= set(linenos)
    got = {}
    if not want:
        return got
    last = max(want)
    try:
        with open(f, "r", encoding=_t._sniff_encoding(head), errors="replace") as tf:
            for i, line in enumerate(tf, 1):
                if i in want:
                    got[i] = line.rstrip("\r\n")
                if i >= last:
                    break
    except Exception:  # noqa: BLE001
        return {}
    return got


def _hit_lines(hits, near, width=None, locate=None):
    """一个文件的命中排成给模型看的几行。没有前后行＝与原先逐字一样（「    行号: 原文」）；
    有前后行：命中行「行号: 原文」、前后行「行号- 原文」，隔开的几段之间一行「…」（与常见的 grep -C 同一种写法）。
    locate（找这一行里命中在第几个字）：预览截断的长行里命中落在行首那截之外时，改给命中处前后各 80 字
    （2026-09-27 第三份本机自检 F-14：一行上万字的日志、命中词在中段，预览只见行首、看不到命中）；落在行首那截里照旧。"""
    def cut(s):
        if not width or len(s) <= width:
            return s
        i = locate(s) if locate else -1
        if i is None or i < 0 or i + 20 <= width:
            return s[:width]
        a, b = max(0, i - 80), min(len(s), i + 80)
        return "…" + s[a:b] + ("…" if b < len(s) else "")
    if not near:
        return ["    %s: %s" % (i, cut(ln)) for i, ln in hits]
    hit = dict(hits)
    out, prev = [], None
    for i in sorted(set(hit) | set(near)):
        if prev is not None and i > prev + 1:
            out.append("    …")
        out.append("    %d%s %s" % (i, ":" if i in hit else "-", cut(hit[i] if i in hit else near[i])))
        prev = i
    return out


_SHAPE_SUBS = (
    (re.compile(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?"), "<时间>"),
    (re.compile(r"\b[0-9a-f]{8,}\b", re.I), "<号>"),
    (re.compile(r'"[^"\n]{0,300}"'), '"…"'),
    (re.compile(r"\d+(?:\.\d+)?"), "#"),
)
_SHAPE_MAX = 5000  # 归类最多记这么多种句式（再多的并进「其它」——内存有界）


def _hit_shape(ln):
    """一行命中的「句式」：去掉时间、编号、引号里的内容、数字，只留骨架（命中很多时按它归类计数·F-14）。"""
    s = ln
    for rx, rep in _SHAPE_SUBS:
        s = rx.sub(rep, s)
    return " ".join(s.split())[:100]


def _search_context(args):
    """context / context_lines：每处命中前后各带几行（0~10；不给 / 给错＝0，与原先一样只给命中行）。"""
    try:
        raw = args.get("context") if args.get("context") is not None else args.get("context_lines")
        return max(0, min(10, int(raw or 0)))
    except (TypeError, ValueError):
        return 0


def _expand_file_patterns(raw_pat: str) -> list[str]:
    """展开顶层逗号分隔与花括号通配（如 '*.{ts,vue}, *.py' → ['*.ts', '*.vue', '*.py']）。"""
    s = str(raw_pat or "").replace("\\", "/")
    chunks: list[str] = []
    depth = 0
    cur: list[str] = []
    for ch in s:
        if ch == "{":
            depth += 1
        elif ch == "}" and depth > 0:
            depth -= 1
        if ch == "," and depth == 0:
            chunks.append("".join(cur))
            cur = []
        else:
            cur.append(ch)
    if cur:
        chunks.append("".join(cur))

    out: list[str] = []
    for part in chunks:
        p = part.strip()
        if not p:
            continue
        m = re.search(r"\{([^{}]+)\}", p)
        if m:
            pre, post = p[: m.start()], p[m.end() :]
            sep = "|" if "|" in m.group(1) and "," not in m.group(1) else ","
            for opt in m.group(1).split(sep):
                if opt.strip():
                    out.extend(_expand_file_patterns(pre + opt.strip() + post))
        else:
            out.append(p)
    return out


def _match_search_file_pattern(rel_posix: str, filename: str, patterns: list[str]) -> bool:
    import fnmatch

    if not patterns:
        return True
    rp = rel_posix.lower().lstrip("./")
    fn = filename.lower()
    for pat in patterns:
        pl = pat.lower().lstrip("./")
        if "/" in pl:
            if fnmatch.fnmatchcase(rp, pl):
                return True
            if pl.startswith("**/") and fnmatch.fnmatchcase(rp, pl[3:]):
                return True
        else:
            if fnmatch.fnmatchcase(fn, pl):
                return True
    return False


def _linked_worktree(dirpath):
    """这个子目录是不是 git 的「工作副本」（同一个项目另开的一份拷贝：目录里的 .git 是个文件、指向 …/worktrees/…）。
    子模块（.git 文件指向 …/modules/…）是别的项目，不算。"""
    import os

    p = os.path.join(dirpath, ".git")
    try:
        p = fsafety.resolve_for_read(p)
        if not p.is_file():
            return False
        with open(p, "r", encoding="utf-8", errors="replace") as f:
            head = f.read(600)
    except (OSError, fsafety.SafetyError):
        return False
    return head.startswith("gitdir:") and "/worktrees/" in head.replace(chr(92), "/")


def tool_search_files(args):
    """在受管根内按内容搜索文本文件与 Word/Excel/PPT/PDF（后者先抽字，命中写明第几页 / 哪张表第几行 / 第几段）。**不限量、不漏（用户铁律：要全部完成、不偷工减料、不遗漏）**：命中再多也全部搜到——
    每个命中文件、每条命中行都**边搜边流式写进一份 md 落盘成品**（绝不封顶丢结果），完整清单永远在那份 md 里、用户随时打开看全；
    回给模型的只是「总命中数 + 落盘路径 + 前若干条预览」的有界摘要，既不挤爆上下文/不卡死、又一条都不丢
    （principle_huge_data_engineering「边写边追加落盘·map-reduce 汇成一份成品·回执报实际字数」）。
    受 fsafety 护栏：限受管根、敏感文件整体跳过（绝不泄密 #241）、二进制整体跳过（不糊乱码 #242、那不算漏内容）。"""
    import os
    import time
    from pathlib import Path
    query = (args.get("query") or "").strip()
    if not query:
        return "没给要搜的关键词。"
    path = (args.get("path") or ".").strip() or "."
    try:
        base = fsafety.resolve_for_read(path)
    except fsafety.SafetyError as e:
        return str(e)
    denied = fsafety.permission_note(base)
    if denied:
        return denied
    if not base.exists():
        return f"没找到这个目录：{path}{_missing_level_hint(base / '_')}"
    q = query.lower()
    # 按正则 / 按改动时间（2026-09-24 自检 T02·看日志）：都不带＝与原先逐字节同样的搜法、同一把复搜短路钥匙。
    _rx, _err = _search_matcher(args, query)
    _since, _until, _err2 = _search_time_window(args)
    if _err or _err2:
        return _err or _err2
    _qhdr = ("正则「%s」" % query) if _rx else ("「%s」" % query)
    _ctx = _search_context(args)  # 每处命中前后各带几行（0＝与原先一样）
    _raw_file_pat = str(args.get("file_pattern") or args.get("glob") or "").strip()
    _file_patterns = _expand_file_patterns(_raw_file_pat) if _raw_file_pat else []
    _ctx_note = ("（每处命中前后各带 %d 行：行号后是「:」的是命中行，「-」的是前后行）\n" % _ctx) if _ctx else ""
    try:
        if int(args.get("context") or 0) > 10:  # 超上限不再悄悄截：写明按几行给的（2026-09-27 本机自检 F-07）
            _ctx_note = _ctx_note.replace("行）", "行——最多带 10 行，你要的 %s 行已按 10 行给）" % int(args.get("context")), 1)
    except (TypeError, ValueError):
        pass
    _nudge = _t._browse_tick()  # 节奏护栏（同上）
    # 系统文件夹默认略过（2026-09-23·WS-01）：版本备份 / 回收站 / 以前的搜索结果——旧版本和副本混进命中只会误导；
    #   路径直接指到这些文件夹里面时照搜（那是用户明说要看），include_system=true 也照搜。
    _incl_sys = fsafety.wants_system(args)
    _incl_all = str(args.get("include_all") or "").strip().lower() in ("1", "true", "yes", "是")  # 连运行环境 / 依赖 / 缓存一起搜
    _skip_dirs = (set() if _incl_all else _FS_SKIP_DIRS) | (set() if _incl_sys else fsafety.SYSTEM_DIRS)
    _sys_skipped = set()
    _heavy_skipped = {}  # 略过的运行环境 / 依赖 / 缓存目录：名字 → 个数（回执点名，模型知道结果不含它们）
    _copies_skipped = []  # 略过的 git 工作副本（回执点名）

    def _skip_file(fn):
        return (not _incl_sys) and bool(fsafety.OLD_SEARCH_RESULT_RE.match(fn))

    _outside_skipped = 0

    def _note_outside(info):
        nonlocal _outside_skipped
        if info["reason"] == fsafety.OUTSIDE_ROOT_SKIP_REASON:
            _outside_skipped += 1

    def _walk_search_tree(d, report=False, on_skip=None):
        for entry in fsafety.walk_for_read(d, on_skip=on_skip):
            git_entry = next((f for f in entry.files if f.name == ".git"), None)
            if (not _incl_all and entry.path != base and git_entry is not None
                    and not git_entry.skip_reason and _linked_worktree(entry.real_path)):
                entry.dirnames[:] = []
                if report:
                    _copies_skipped.append(os.path.basename(entry.path))
                continue
            if report:
                _sys_skipped.update(d for d in entry.dirnames if d in fsafety.SYSTEM_DIRS and d in _skip_dirs
                                    and d != fsafety.SEARCH_RESULTS_DIR)
                for name in entry.dirnames:
                    if name in _FS_SKIP_DIRS and name in _skip_dirs:
                        _heavy_skipped[name] = _heavy_skipped.get(name, 0) + 1
            entry.dirnames[:] = [name for name in entry.dirnames if name not in _skip_dirs]
            entry.files = [item for item in entry.files if not _skip_file(item.name)]
            yield entry

    # 复搜指纹与主扫描共用同一棵安全树：文件序、根外链接、工作副本与噪声目录剪枝完全一致。
    def _dir_fingerprint(d):
        cnt, newest = 0, 0
        try:
            for entry in _walk_search_tree(d):
                cnt += len(entry.files)
                for item in entry.files:
                    if item.skip_reason:
                        continue
                    try:
                        newest = max(newest, os.path.getmtime(item.real_path))
                    except OSError:
                        pass
        except Exception:  # noqa: BLE001
            return -1
        return (cnt, int(newest))

    _mode = (
        q if (_rx is None and _since is None and _until is None and not _ctx and not _file_patterns)
        else (q, bool(_rx), _since, _until, _ctx, tuple(_file_patterns))
    )
    _pkey = (os.path.normcase(os.path.normpath(str(base))), _mode)
    # 只有以前同样搜过，才值得走一遍核对「目录变没变」（2026-09-27 自检深挖：桌面几十万个文件，第一次搜也先白走一整遍、干等一分半）；
    #   第一次搜的指纹在搜索那一遍里顺手算出来（同一套略过、同样的计数与最新改动时间），记账时用。
    skey = (_pkey + (_dir_fingerprint(base),)) if any(k[:2] == _pkey for k in _t._SEARCH_SERVED) else None
    _fp = {"cnt": 0, "newest": 0.0}
    if skey is not None and skey in _t._SEARCH_SERVED:
        prev = _t._SEARCH_SERVED[skey]
        _t._explore_no_yield()  # 零收获：复搜短路——结果已在它手里
        if prev == "NONE":
            return ("这个关键词刚在这个目录搜过、没搜到（目录没变）——结论同前，别重复搜同一个词；"
                    "要搜别的关键词/目录照常。" + _nudge)
        if prev.startswith(_INLINE_MARK):  # 上次结果不多、整行给在回执里了（没另存文件）→ 原样再给一次
            return ("这个关键词刚在这个目录完整搜过一遍、目录没变，结果同前（上次结果不多、没另存文件），这里原样再给一次——"
                    "直接用它接着做，别重复搜同一个词：\n" + prev[len(_INLINE_MARK):] + _nudge)
        return (f"这个关键词刚在这个目录完整搜过一遍、目录没变，结果同前（完整清单在那份文件里：{prev}）——"
                "直接用已有结果接着做，别重复搜同一个词；要搜别的关键词/目录照常。" + _nudge)

    # 全量结果流式落盘：命中边搜边追加写进受管根下一份 md，量再大也不丢。文件名带时间戳+随机串、不互相覆盖。
    slug = re.sub(r"[^\w一-鿿.-]+", "_", query)[:40].strip("_") or "search"
    stamp = time.strftime("%Y%m%d_%H%M%S") + "_%04x" % int.from_bytes(os.urandom(2), "big")
    out_path = fsafety.managed_root() / fsafety.SEARCH_RESULTS_DIR / ("搜索结果_%s_%s.md" % (slug, stamp))  # 收进子夹（不再堆在工作区根）
    out_norm = os.path.normcase(os.path.normpath(str(out_path)))

    PREVIEW_FILES, PREVIEW_HITS = 30, 5   # 只回给模型的预览上界（落盘那份永不截断）
    preview, matched_files, total_hits, scanned, skipped_bin = [], 0, 0, 0, 0
    _docs = {"seen": 0, "ok": 0, "blank": 0, "fail": 0, "big": []}  # Word / Excel / PPT / PDF：抽过几个、没字 / 打不开 / 太大的
    _shapes = {}  # 命中行的句式 → 次数（命中很多时报前 20 类·F-14）
    _locate = ((lambda s: (lambda m: m.start() if m else -1)(_rx.search(s))) if _rx
               else (lambda s: s.lower().find(q)))  # 预览里对准命中处（F-14）
    # 结果不多（2026-09-23 自检 B4：搜两次就多两份结果文件）→ 命中行整行原样直接回在回执里、不另存文件；
    #   超过这个量才照旧全量落盘（一条不漏的承诺由「整行全给」或「完整文件」二者之一兑现，绝不两头都没有）。
    inline = {"ok": True, "chars": 0, "rows": []}
    out_f = None
    try:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_f = open(out_path, "w", encoding="utf-8")
        out_f.write("# 搜索结果：%s\n\n搜索范围：%s%s\n\n"
                    "> 本文件由 AI 全量搜索生成：命中再多也不截断、一个文件不漏、每条命中行都在。\n\n---\n\n"
                    % (_qhdr, base, ("（只看 %s改过的文件）" % _time_window_desc(_since, _until))
                                    if (_since is not None or _until is not None) else ""))

        def _scan_one(f, st=None, real=None):
            nonlocal matched_files, total_hits, scanned, skipped_bin
            real = real or f
            _scan_one._visited += 1
            if time.monotonic() - _prog["t"] >= 1.5:
                _prog["t"] = time.monotonic()
                _t._task_status(f"正在搜索文件…已检查 {_scan_one._visited} 个文件（命中 {matched_files} 个）")
            try:
                st = st or os.stat(real)
            except OSError:
                return
            import stat as _stat

            if not _stat.S_ISREG(st.st_mode):
                return
            if (os.path.normcase(os.path.normpath(str(f))) == out_norm
                    or os.path.normcase(os.path.normpath(str(real))) == out_norm):
                return
            if fsafety.is_sensitive(f) or fsafety.is_sensitive(real):
                return
            if _since is not None or _until is not None:
                _mt = st.st_mtime
                if (_since is not None and _mt < _since) or (_until is not None and _mt > _until):
                    _scan_one._time_skipped += 1
                    return
            _ext = real.suffix.lower().lstrip(".")
            if _ext in _DOC_SEARCH_EXTS and not real.name.startswith("~$"):
                _scan_doc(real, _ext, st, f)
                return
            try:
                with open(real, "rb") as sf:
                    head = sf.read(8192)
            except Exception:  # noqa: BLE001
                return
            if _t._looks_binary(head):
                skipped_bin += 1
                return
            scanned += 1
            hits = _scan_text_hits(real, q, head, _rx)
            if hits:
                _record(f, hits, _hit_windows(real, head, [i for i, _ln in hits], _ctx) if _ctx else {})

        def _scan_doc(f, ext, st, display=None):
            """Office 从真实路径抽字；结果展示仍使用起始根内的原始别名。"""
            display = display or f
            if st.st_size > _DOC_SEARCH_MAX:
                _docs["big"].append(display.name)
                return
            _docs["seen"] += 1
            if time.monotonic() - _prog["d"] >= 1.5:
                _prog["d"] = time.monotonic()
                _t._task_status(f"正在搜索文件…已抽读 {_docs['seen']} 个 Word/Excel/PPT/PDF 文档（命中 {matched_files} 个文件）")
            try:
                text = _cached_office_text(f, ext, ext in ("xlsx", "xls"), st)
            except Exception:  # noqa: BLE001 单个文档抽不了不连累整次搜索
                text = None
            if text is None or (text.lstrip().startswith("（这个 ") and "没能解析出文字" in text):
                _docs["fail"] += 1
                return
            if not text.strip():
                _docs["blank"] += 1
                return
            _docs["ok"] += 1
            hits = _doc_text_hits(text, ext, q, _rx)
            if hits:
                _record(display, hits, {})

        def _record(f, hits, near):
            """一个文件的全部命中：记数、写进完整结果文件、收进预览（文本文件与文档同一个出口）。"""
            nonlocal matched_files, total_hits
            try:
                rel = f.relative_to(base if base.is_dir() else base.parent)
            except ValueError:
                rel = f.name
            matched_files += 1
            total_hits += len(hits)
            if inline["ok"]:
                inline["chars"] += sum(len(ln) + 12 for _i, ln in hits) + sum(len(x) + 12 for x in near.values())
                if total_hits > _INLINE_MAX_HITS or inline["chars"] > _INLINE_MAX_CHARS:
                    inline["ok"], inline["rows"] = False, []
                else:
                    inline["rows"].append((rel, hits, near))
            out_f.write("## 📄 %s（%d 处命中）\n\n" % (rel, len(hits)))
            _hit_set = {i for i, _ln in hits}
            for i, ln in (sorted({**near, **dict(hits)}.items()) if near else hits):
                # 落盘 md 是「完整结果」成品：命中行**整行原样写、绝不截**（哪怕是压成一行的超长行）——
                # 「一条不漏、一字不漏」正是这份文件对用户的承诺；只有回给模型的预览(下面 ln[:120])才有界。(#256)
                out_f.write(((("- 第 %d 行：%s\n" if isinstance(i, int) else "- %s：%s\n")) if i in _hit_set
                             else "  - 第 %d 行（前后）：%s\n") % (i, ln))
            out_f.write("\n")
            for _i, _ln in hits:  # 按句式计数（命中很多时回执报前 20 类·F-14）
                _k = _hit_shape(_ln)
                if _k in _shapes or len(_shapes) < _SHAPE_MAX:
                    _shapes[_k] = _shapes.get(_k, 0) + 1
                else:
                    _shapes["（其它句式）"] = _shapes.get("（其它句式）", 0) + 1
            if len(preview) < PREVIEW_FILES:
                _pv = hits[:PREVIEW_HITS]
                _pn = {k: v for k, v in near.items() if any(abs(k - i) <= _ctx for i, _ln in _pv)}
                body = "\n".join(_hit_lines(_pv, _pn, 120, _locate))
                more = "" if len(hits) <= PREVIEW_HITS else \
                    "\n    …（该文件共 %d 处命中，全部已写进落盘文件）" % len(hits)
                preview.append("📄 %s\n%s%s" % (rel, body, more))

        def _docs_part():
            return ("、%d 个 Word/Excel/PPT/PDF 文档" % _docs["ok"]) if _docs["ok"] else ""

        _prog = {"t": time.monotonic(), "d": time.monotonic()}  # 进度播报时刻（按时间节流）
        _scan_one._visited = 0  # 大目录慢扫进度计数（见函数内 _t._task_status 节流播报）
        _scan_one._time_skipped = 0  # 不在时间段里、没搜的文件数
        if base.is_file():
            _scan_one(base)
        else:
            for entry in _walk_search_tree(base, report=True, on_skip=_note_outside):
                for item in entry.files:
                    _fp["cnt"] += 1
                    if item.skip_reason:
                        if item.skip_reason == fsafety.OUTSIDE_ROOT_SKIP_REASON:
                            _outside_skipped += 1
                        continue
                    if _file_patterns:
                        try:
                            _rel_p = os.path.relpath(str(item.path), str(base)).replace("\\", "/")
                        except ValueError:
                            _rel_p = item.name
                        if not _match_search_file_pattern(_rel_p, item.name, _file_patterns):
                            continue
                    try:
                        _st = os.stat(item.real_path)
                    except OSError:
                        continue
                    _fp["newest"] = max(_fp["newest"], _st.st_mtime)
                    _scan_one(item.path, _st, item.real_path)
        out_f.write("\n---\n\n共命中 %d 个文件、%d 处；扫了 %d 个文本文件%s%s。\n"
                    % (matched_files, total_hits, scanned, _docs_part(),
                       ("；跳过 %d 个二进制文件" % skipped_bin) if skipped_bin else ""))
        _agg = _shape_summary(_shapes, total_hits)
        if _agg:
            out_f.write("\n" + _agg + "\n")
    finally:
        if out_f is not None:
            try:
                out_f.close()
            except Exception:  # noqa: BLE001
                pass

    _sys_note = ("\n（已略过系统文件夹：%s——改前留底 / 删掉的旧文件 / 以前的搜索结果 / 任务记录；要连它们一起搜就带 include_system=true）"
                 % "、".join(sorted(_sys_skipped))) if _sys_skipped else ""
    if _outside_skipped:
        _sys_note += f"\n（已略过 {_outside_skipped} 个指向起始根外的链接；根内链接仍按真实路径读取，本次树不越界。）"
    if _copies_skipped:
        _sys_note += ("\n（已略过 %d 份代码工作副本：%s——那是同一个项目另开的拷贝，搜出来都是重复；要连它们一起搜就带 include_all=true）"
                      % (len(_copies_skipped), "、".join(sorted(_copies_skipped)[:8]) + ("…" if len(_copies_skipped) > 8 else "")))
    if _heavy_skipped:
        _sys_note += ("\n（已略过运行环境 / 依赖包 / 缓存目录：%s——这类目录不放用户资料、一扫就是成千上万个文件；要连它们一起搜就带 include_all=true）"
                      % "、".join(f"{k}×{v}" if v > 1 else k for k, v in sorted(_heavy_skipped.items())))
    if _docs["blank"] or _docs["fail"] or _docs["big"]:
        _sys_note += "\n（Word/Excel/PPT/PDF：" + "；".join(x for x in (
            ("%d 个没抽出文字（多是扫描件或空文档，要看里面的字用 read_file 读，会识图）" % _docs["blank"]) if _docs["blank"] else "",
            ("%d 个打不开（加密、损坏或老版 .ppt）" % _docs["fail"]) if _docs["fail"] else "",
            ("%d 个超过 300MB 没抽：%s——要看就用 read_file 分段读" % (len(_docs["big"]), "、".join(_docs["big"][:5])))
            if _docs["big"] else "") if x) + "）"
    if _ctx and _docs["ok"]:
        _sys_note += "\n（Word/Excel/PPT/PDF 的命中只给命中那一行、写明在第几页 / 哪张表第几行 / 第几段，没带前后行）"
    if _since is not None or _until is not None:
        _sys_note += ("\n（只看 %s改过的文件；按改动时间没搜的有 %d 个）"
                      % (_time_window_desc(_since, _until), _scan_one._time_skipped))
    if skey is None:  # 第一次这样搜：用搜索那一遍顺手算出的指纹记账（单个文件照旧整份算）
        skey = _pkey + ((_fp["cnt"], int(_fp["newest"])) if base.is_dir() else _dir_fingerprint(base),)
    if matched_files == 0:
        try:
            out_path.unlink()   # 没命中就别留个空壳 md
        except Exception:  # noqa: BLE001
            pass
        _t._SEARCH_SERVED[skey] = "NONE"  # 没搜到也记账（目录没变前同词复搜直接短路）
        tail = ("；跳过 %d 个二进制文件" % skipped_bin) if skipped_bin else ""
        _kind = "文件" if _docs["ok"] else "文本文件"
        return f"在受管目录里没搜到{'匹配' if _rx else '含'}{_qhdr}的{_kind}（扫了 {scanned} 个文本文件{_docs_part()}{tail}）。" + _sys_note

    if inline["ok"]:
        try:
            out_path.unlink()  # 结果不多：全部整行给在回执里，不另存文件
        except Exception:  # noqa: BLE001
            pass
        body = _t._wrap_external("\n".join(
            "📄 %s\n%s" % (rel, "\n".join(_hit_lines(hits, near))) for rel, hits, near in inline["rows"]))
        _t._SEARCH_SERVED[skey] = _INLINE_MARK + body
        binline0 = ("，另跳过 %d 个二进制文件" % skipped_bin) if skipped_bin else ""
        return ("【搜%s｜共命中 %d 个文件、%d 处（扫了 %d 个文本文件%s%s）——结果不多，全部命中行整行原样在下面，没另存文件】\n\n"
                % (_qhdr, matched_files, total_hits, scanned, _docs_part(), binline0)) + _ctx_note + body + _sys_note

    _t._SEARCH_SERVED[skey] = str(out_path)  # 记账：同目录同词且目录没变 → 复搜短路指向这份完整结果
    from .cmdtools import _prune_spill_dir  # 搜索结果只留最近 20 份（2026-09-24 自检 v2·B4·同跑命令输出一套清理）

    _prune_spill_dir(str(out_path.parent), str(out_path), keep=_t._CMD_SPILL_KEEP, suffix=".md", prefix="搜索结果_")

    binline = ("，另跳过 %d 个二进制文件" % skipped_bin) if skipped_bin else ""
    morefiles = matched_files - len(preview)
    note = "" if morefiles <= 0 else \
        ("\n\n（上面预览只列了前 %d 个命中文件；其余 %d 个命中文件、以及每个文件的全部命中行，"
         "都已一条不漏写进上面那份 md。）" % (len(preview), morefiles))
    _agg = _shape_summary(_shapes, total_hits)
    return (
        "【搜%s｜共命中 %d 个文件、%d 处（扫了 %d 个文本文件%s%s）】\n"
        "完整结果已全部写入（一条不漏）：%s\n\n" % (_qhdr, matched_files, total_hits, scanned, _docs_part(), binline, out_path)
        + (_agg + "\n\n" if _agg else "")
        + _ctx_note + _t._wrap_external("\n".join(preview)) + note + _sys_note
    )


def _shape_summary(shapes, total_hits, over=2000, top=20):
    """命中超过 over 处时：按句式归类、报最多的 top 类（完整明细照旧在结果文件里一条不少）；不够就空串。"""
    if total_hits <= over or not shapes:
        return ""
    rows = sorted(shapes.items(), key=lambda kv: -kv[1])[:top]
    return ("【命中很多（%d 处），按句式归了类（时间、编号、数字已抹去），最多的 %d 类】\n" % (total_hits, len(rows))
            + "\n".join("%d 处 · %s" % (n, k) for k, n in rows))


def _html_missing_refs(full, content):
    """网页引用体检（用户 2026-07-31「素材没接进项目/裂图」真机）：写/改 .html 时扫内容里的
    本地相对引用（src/href 的相对路径、CSS url(...)——跳过 http(s)/data:/#// 外链与锚点），
    核对文件**真实存在**，返回缺失清单（最多 6 条）。存在性按「HTML 所在目录」解析。"""
    if not str(full).lower().endswith((".html", ".htm")):
        return []
    try:
        refs = set()
        for m in re.finditer(r"""(?:src|href)\s*=\s*["']([^"']+)["']""", content or "", re.I):
            refs.add(m.group(1).strip())
        for m in re.finditer(r"""url\(\s*['"]?([^'")]+)['"]?\s*\)""", content or "", re.I):
            refs.add(m.group(1).strip())
        missing = []
        for r in sorted(refs):
            if not r or r.startswith(("http://", "https://", "data:", "#", "//", "javascript:", "mailto:", "tel:")):
                continue
            p = (full.parent / r.split("#")[0].split("?")[0]).resolve()
            try:
                if not p.is_file():
                    missing.append(r)
            except Exception:  # noqa: BLE001
                pass
            if len(missing) >= 6:
                break
        return missing
    except Exception:  # noqa: BLE001 体检失败绝不挡写入
        return []


def _js_missing_refs(full, content):
    """JS/TS 引用体检（三十五轮·用户断引用修复真机：断引用全在 game.js 的字符串里——'assets/立绘/sprite-01.png'
    这类 JS 字符串字面量，HTML 体检压根看不见、会误报「体检通过」）：扫代码里 quoted 的本地素材路径
    （assets/ ./ ../ img/ images/ media/ 开头、带媒体扩展名），跳过 http(s)/data://// 与模板占位 ${}；
    核对文件真实存在（按 JS 所在目录解析），返回缺失清单（≤6）。"""
    if not str(full).lower().endswith((".js", ".ts", ".mjs", ".cjs", ".jsx", ".tsx")):
        return []
    try:
        missing, seen = [], set()
        for m in re.finditer(
                r"""['"`]((?:\.{1,2}/|assets/|img/|images/|media/)[^'"`\s]{1,200}?\.(?:png|jpe?g|webp|svg|gif|mp3|wav|m4a|ogg|mp4|webm|mov|glb|gltf))['"`]""",
                content or "", re.I):
            r = m.group(1).strip()
            if not r or "${" in r or r in seen or r.startswith(("http://", "https://", "data:", "//")):
                continue
            seen.add(r)
            p = (full.parent / r.split("#")[0].split("?")[0]).resolve()
            try:
                if not p.is_file():
                    missing.append(r)
            except Exception:  # noqa: BLE001
                pass
            if len(missing) >= 6:
                break
        return missing
    except Exception:  # noqa: BLE001 体检失败绝不挡写入
        return []


def _css_missing_refs(full, content):
    """CSS 引用体检（三十六轮·全类型收口：style.css 里的 url(assets/…) 一样会断——真机项目 style.css
    就引着两张不存在的背景图，HTML/JS 体检都够不着）：扫 url(...) 与 quoted 素材路径（含字体扩展名），
    跳过 http(s)/data:/#//，按 CSS 所在目录核存在，返回缺失清单（≤6）。"""
    if not str(full).lower().endswith((".css", ".scss", ".less")):
        return []
    try:
        refs = set()
        for m in re.finditer(r"""url\(\s*['"]?([^'")]+)['"]?\s*\)""", content or "", re.I):
            refs.add(m.group(1).strip())
        for m in re.finditer(
                r"""['"]((?:\.{1,2}/|assets/|img/|images/|media/|fonts?/)[^'"\s]{1,200}?\.(?:png|jpe?g|webp|svg|gif|mp3|wav|m4a|ogg|mp4|webm|mov|glb|gltf|woff2?|ttf|otf))['"]""",
                content or "", re.I):
            refs.add(m.group(1).strip())
        missing = []
        for r in sorted(refs):
            if not r or r.startswith(("http://", "https://", "data:", "#", "//")):
                continue
            p = (full.parent / r.split("#")[0].split("?")[0]).resolve()
            try:
                if not p.is_file():
                    missing.append(r)
            except Exception:  # noqa: BLE001
                pass
            if len(missing) >= 6:
                break
        return missing
    except Exception:  # noqa: BLE001 体检失败绝不挡写入
        return []


def _missing_refs_any(full, content):
    """引用体检统一入口（三十五轮·同一逻辑只留一处；三十六轮全类型收口）：
    HTML 走 src/href/url() 扫描；JS/TS 走素材字符串字面量扫描；CSS 走 url() 与素材字符串扫描。"""
    low = str(full).lower()
    if low.endswith((".html", ".htm")):
        return _html_missing_refs(full, content)
    if low.endswith((".js", ".ts", ".mjs", ".cjs", ".jsx", ".tsx")):
        return _js_missing_refs(full, content)
    if low.endswith((".css", ".scss", ".less")):
        return _css_missing_refs(full, content)
    return []


def _nearest_asset_hint(ref):
    """缺失引用给「最接近的真实文件」建议（三十七轮·用户断引用修复：sprite-01.png 没了 → 直接告诉它
    试试 assets/立绘/sprite-01-1.png）：按 basename 相似度在项目 assets 里找最接近的现存素材（≥0.45 才给，
    没有相近的绝不瞎指）。"""
    try:
        import difflib
        import os as _os

        root = _t._project_root()
        if not root:
            return ""
        adir = _os.path.join(root, "assets")
        if not _os.path.isdir(adir):
            return ""
        base = _os.path.basename((ref or "").split("?")[0].split("#")[0]).lower()
        if not base:
            return ""
        best, best_r = "", 0.0
        for dirpath, dirs, files in _os.walk(adir):
            dirs[:] = [d for d in dirs if not d.startswith(".") and d not in fsafety.SYSTEM_DIRS]  # 旧版本 / 删掉的素材不拿来当提示
            for fn in files:
                if not fn.lower().endswith(_t._MEDIA_EXTS):
                    continue
                r = difflib.SequenceMatcher(None, base, fn.lower()).ratio()
                if r > best_r:
                    best_r, best = r, _os.path.relpath(_os.path.join(dirpath, fn), adir).replace(_os.sep, "/")
        return ("assets/" + best) if (best and best_r >= 0.45) else ""
    except Exception:  # noqa: BLE001
        return ""


def _miss_with_hints(missing):
    """缺失清单渲染（三十七轮）：每条断引用带上「→试试 assets/…（最接近的真实文件）」，修复一步到位。"""
    out = []
    for m in list(missing)[:4]:
        hint = _nearest_asset_hint(m)
        out.append(m + (f"（→试试 {hint}）" if hint else ""))
    return "、".join(out)


def _syntax_check_note(full):
    """写完代码**当场**语法自检（用户 2026-07-31 继续优化「写入即验」）：
    .js/.ts/.mjs/.cjs → node --check（纯解析不执行）；.py → python -m py_compile——
    有错返回一行「⚠️ 语法自检：文件:行:列 错误摘要」让模型**当场就改**（不等收尾验证才发现、白跑一大段）；
    没装对应运行时/文件类型不涉及/检查通过 → ""（绝不挡写入、绝不啰嗦）。"""
    import shutil as _sh
    import subprocess as _sp

    ext = str(full).lower().rsplit(".", 1)[-1] if "." in str(full) else ""
    try:
        if ext in ("js", "mjs", "cjs", "ts"):
            exe = _sh.which("node")
            if not exe:
                return ""
            p = _t._procutil_run([exe, "--check", str(full)], capture_output=True, timeout=30)
            if p.returncode == 0:
                return ""
            err = _decode_output((p.stderr or b"") + (p.stdout or b"")).strip()
            head = err.splitlines()[0] if err else "语法错误"
            return f" ⚠️ 语法自检没通过：{head[:200]}——请当场修好这一处再继续（别等收尾验证才发现）。"
        if ext == "py":
            raw_py = full.read_bytes()
            try:
                compile(raw_py, str(full), "exec")
                return ""
            except SyntaxError as se:
                loc = f"{full.name}:{se.lineno}" if se.lineno else full.name
                return f" ⚠️ 语法自检没通过：{loc}: SyntaxError: {str(se.msg or '语法错误')[:160]}——请当场修好这一处再继续。"
            except ValueError as ve:
                return f" ⚠️ 语法自检没通过：{full.name}: {str(ve)[:160]}——请当场修好这一处再继续。"
    except Exception:  # noqa: BLE001 自检失败绝不挡写入（顶多没提示）
        return ""
    return ""


def tool_read_folder(args):
    """递归读取一个文件夹（含**所有子目录**）里**各类文件**的正文，一次取来供整理/总结/做文档。
    读用：本机任意文件夹都能读（resolve_for_read：只挡密钥/凭据/系统）。复用 batchextract 已验的
    遍历/跳过规则/各格式抽取（Word/Excel/PPT/PDF/文本）。敏感/二进制/音视频/噪声目录自动跳过；
    **图片（jpg/png 等）自动识读**：交识图模型逐字转录（长图自动分段），单次封顶 8 张、超出指 read_file 逐张读。
    内容很大时只返回前若干字并提示，并给出 skip_files 断点供**接着读后面的文件**（不重复读、不丢字）；
    超大文件夹（上万文件/几百 G）要完整入库，走「批量整理成知识库」长任务更稳妥。"""
    import os
    from pathlib import Path
    from . import batchextract  # 延迟导入：复用已验逻辑，且避开与 batchextract 的模块级循环导入

    path = (args.get("path") or "").strip()
    if not path:
        return "没给要读取的文件夹路径。"
    try:
        root = fsafety.resolve_for_read(path)
    except fsafety.SafetyError as e:
        return str(e)
    if not root.exists():
        return f"没找到这个文件夹：{path}{_missing_level_hint(root / '_')}"
    if not root.is_dir():
        return f"这是个文件、不是文件夹：{path}（读单个文件请用「读文件」）。"
    try:
        max_total = int(args.get("max_chars") or 76000)
    except (TypeError, ValueError):
        max_total = 76000
    max_total = max(20000, min(max_total, 76000))  # 整流：略低于 run_tool 给本工具的回灌预算(8万)，留足头部/边界/提示余量
    try:
        skip_files = max(0, int(args.get("skip_files") or 0))  # 续读断点：跳过开头已读过的前 N 个文件、接着往后读（不重复读、不丢字）
    except (TypeError, ValueError):
        skip_files = 0
    if args.get("peek") or args.get("survey") or args.get("速览"):  # 速览：每个文件只取开头一小段提要、一次扫遍全夹，供先定结构再细读
        return _t._read_folder_peek(root, skip_files, args.get("peek_chars"), include_system=fsafety.wants_system(args))

    cur_key = os.path.normcase(os.path.normpath(str(root)))  # 规范化路径作键：大小写/斜杠差异都归一，同一文件夹认作同一个
    if cur_key not in _t._FOLDER_READ_CURSOR:                   # 本轮首次碰这个夹：先去"跨轮存档台"取断点（上一轮没读完就接着读、否则 0）
        _t._FOLDER_READ_CURSOR[cur_key] = _durable_cursor_seed(cur_key)
    cursor_at = _t._FOLDER_READ_CURSOR.get(cur_key, 0)          # 已读到第几个文件（本轮内的高水位／跨轮存档台续来的断点）
    auto_advanced = skip_files < cursor_at                   # 模型没带断点/带小了 → 自动接着上次进度往后读，绝不重读同一批
    if auto_advanced:
        skip_files = cursor_at

    parts, total, read_n, skipped = [], 0, 0, 0
    skip_reasons: dict[str, int] = {}
    dropped, dropped_total = [], 0  # "有内容但没读出"的文件按名亮出（绝不丢产出）
    truncated = False
    seen = 0                       # 遍历序里走过的文件总数（含跳过的）——续读断点按它算
    last_read_seen = skip_files    # 本次实际读到的最后一个文件的遍历序位置
    img_files = []                 # 图片单收（用户 2026-08-18「整理整个文件夹」：截图也是要整理的内容，不再被当匿名「二进制」丢掉）
    incl_sys = fsafety.wants_system(args)

    def _note_dir_skip(info):
        nonlocal skipped
        reason = info["reason"]
        skipped += 1
        skip_reasons[reason] = skip_reasons.get(reason, 0) + 1

    for entry in fsafety.walk_for_read(root, skip_dirs=batchextract._SKIP_DIRS, on_skip=_note_dir_skip):
        sys_dir = not incl_sys and fsafety.under_system_dir(entry.path, root)  # 系统文件夹：照旧数（断点不变）、不读内容
        for item in entry.files:
            seen += 1
            if seen <= skip_files:
                continue           # 续读：开头已读过的只数不抽（几乎不读内容），快速跳到断点
            p, real = item.path, item.real_path
            if sys_dir:
                skipped += 1
                skip_reasons[_SYS_SKIP] = skip_reasons.get(_SYS_SKIP, 0) + 1
                continue
            if item.skip_reason:
                skipped += 1
                skip_reasons[item.skip_reason] = skip_reasons.get(item.skip_reason, 0) + 1
                continue
            if real.suffix.lower().lstrip(".") in _t._ATTACH_IMG_EXTS:
                img_files.append((p, real))  # 展示保留别名，识图只拿校验后的真实路径
                continue
            text, reason = batchextract._extract_one(real, 300)
            if not text:
                skipped += 1
                if reason:
                    skip_reasons[reason] = skip_reasons.get(reason, 0) + 1
                if reason in _t._ACTIONABLE_SKIPS:        # 有内容却没读出 → 按名记下、绝不悄悄漏掉
                    dropped_total += 1
                    try:                               # #252：全量收下、不再砍到 30 丢名字；超出预览的由 _t._fmt_dropped 落盘
                        relx = p.relative_to(root)
                    except ValueError:
                        relx = p.name
                    dropped.append((str(relx), reason))
                continue
            try:
                rel = p.relative_to(root)
            except ValueError:
                rel = p.name
            piece = f"〔文件：{rel}〕\n{text}"
            if total + len(piece) > max_total:
                if read_n == 0:        # 头一个文件本身就超本次预算：快速读只能截看一段，断点移到它之后（要完整请走知识库长任务）
                    avail = max_total - total
                    if avail > 200:
                        parts.append(piece[:avail] + " …（此文件太大、本次只截看一段；要完整请走「批量整理成知识库」长任务）")
                        total += avail
                        read_n += 1
                        last_read_seen = seen
                # 已读到 ≥1 个文件、再加这个会超预算：本次到此为止，下次从这个文件接着读（不截断它、不丢字）
                truncated = True
                break
            parts.append(piece)
            total += len(piece)
            read_n += 1
            last_read_seen = seen      # 读成功一个，断点前移到它
        if truncated:
            break

    # 图片统一识读（用户 2026-08-18）：有识图模型 → 逐张交识图（走 _t._vision_read_image，与 read_file 同一处、
    # 同图本轮走缓存绝不重复烧），单次封顶 8 张、超出按数如实说明并指 read_file 逐张读；没识图模型 → 如实计入
    # 跳过原因（绝不冒充读过）。识读正文按〔图片：…〕并入 parts（预算满就留到下次/read_file，绝不挤出已读文本）。
    img_more = 0
    if img_files:
        if _t._ocr_backend() == "none" or not _t._CHAT_PROVIDERS:
            skipped += len(img_files)
            skip_reasons["图片(需识图模型)"] = skip_reasons.get("图片(需识图模型)", 0) + len(img_files)
        else:
            _ir = 0
            for ip, real_ip in img_files:
                if _ir >= 8:
                    img_more += 1
                    continue
                try:
                    _idesc, _iseg = _t._vision_read_image(real_ip, ip.name)
                except Exception:  # noqa: BLE001
                    _idesc, _iseg = None, "visionerr:异常"
                if _idesc is None:
                    skipped += 1
                    skip_reasons["图片识图失败"] = skip_reasons.get("图片识图失败", 0) + 1
                    continue
                try:
                    irel = ip.relative_to(root)
                except ValueError:
                    irel = ip.name
                piece = f"〔图片：{irel}｜识图读取{_iseg}〕\n{_idesc[:3000]}"
                if total + len(piece) > max_total:  # 本次字数预算已满：图片留到 read_file 逐张读，绝不挤掉已读文本
                    img_more += 1
                    continue
                parts.append(piece)
                total += len(piece)
                read_n += 1
                _ir += 1

    nl = chr(10)
    if read_n == 0:
        if skipped:
            reasons = "、".join(f"{k}×{v}" for k, v in skip_reasons.items())
            return f"「{root}」里没读到可整理的文字内容（跳过 {skipped} 个：{reasons}）。" + _t._fmt_dropped(dropped, dropped_total)
        if skip_files:
            _durable_cursor_clear(cur_key)  # 已读到尾＝整夹读完：销掉断点书签，下次再读这个夹就是新任务、干净从头
            return f"「{root}」从第 {skip_files + 1} 个文件起、后面没有更多可读内容了（已读到尾、整夹读完）。"
        return f"「{root}」是空文件夹、没有可读文件。"
    next_skip = last_read_seen
    _t._FOLDER_READ_CURSOR[cur_key] = max(cursor_at, last_read_seen)  # 推进高水位线：下次重复调用就从这里接着往后读，不重读
    total_files, capped = batchextract.count_files(root)  # 名字级快速点数（不读内容），给出"共几个文件"的分母
    if truncated:  # 没读完：把断点落盘——下一轮（继续／超时重试）跨轮也能接着读、不从头扫
        _durable_cursor_save(cur_key, _t._FOLDER_READ_CURSOR[cur_key], total_files)
    else:          # 整夹读完：销掉断点书签，下次再读同一夹＝新任务、干净从头
        _durable_cursor_clear(cur_key)
    cap = "+" if capped else ""
    pos = last_read_seen if truncated else (total_files or last_read_seen)  # 整到第几个：没读完=断点处，读完整夹=全部
    done_note = "" if truncated else "（整夹读完）"
    head = (f"【通读｜已整理到 第 {pos}/共 {total_files}{cap} 个文件{done_note}"
            f"｜本次读取 {read_n} 个、约 {total} 字（含所有子目录）】")
    if auto_advanced:
        head += nl + f"（已自动接着上次进度：上次读到第 {cursor_at} 个，这次从第 {cursor_at + 1} 个接着往后读、没重读前面——读文件夹只进不退。）"
    if skip_reasons:
        head += nl + "（跳过 " + str(skipped) + " 个：" + "、".join(f"{k}×{v}" for k, v in skip_reasons.items()) + "）"
    head += _t._fmt_dropped(dropped, dropped_total)
    if img_more:
        head += nl + (f"（另有 {img_more} 张图片本次没识读：超出单次 8 张上限或本次字数预算已满——"
                      "可用 read_file 逐张识读，一张一份识图回执、长图会自动分段。）")
    body = (nl + nl).join(parts)
    if truncated:
        body += (
            nl + nl + f"…（本次读到约 {total} 字、还没读完整棵目录树）。"
            f"要**接着读后面的文件**，请再次调用本工具、把 skip_files 设为 {next_skip}（从第 {next_skip + 1} 个文件接着读、不会重复）；"
            "（带上 skip_files 最明确；就算你忘了带，引擎也会自动接着上次进度往后读、绝不重读同一批——所以放心一路往下读、别再回头反复「重新组织」。）"
            "若要把整个文件夹**完整**整理成知识库（自动分批、可跑较久、可看进度），走「批量整理成知识库」长任务更稳妥。"
        )
    return head + nl + _t._wrap_external(body)


_KB_CONTENT_MAX = 1950000  # 入库正文上限（后端 200 万 MAX_CONTENT，留余量；与后端三条整理链 KB_MAX=1950000 同口径——
# 2026-08-23 评审修复：旧值 19 万按已作废的「后端 20 万」定，对话入库被悄悄截到 19 万而面板/整理链可存 200 万，口径不一；超长截断、如实告知）


# 同一轮对话内"每个文件夹已读到第几个文件"的高水位线（按规范化绝对路径记）。一轮一清、不跨轮残留
# （状态本体在 tools.py，此处仅历史残留的同名影子；真正的清由 tools.reset_round_state() 做·T114）。
# 作用：把易错的"断点接力"从模型手里接管过来——模型若没带 skip_files、或把它带小了（实测会反复以
# skip_files=0 重读同一批、做无用功，真实日志里一轮 read_folder 调了 48 次都在重读开头那 16 个文件），
# 引擎自动接着上次进度往后读，保证"读文件夹"这件事只进不退、绝不重读同一批，也就不会再卡在原地空转。
_FOLDER_READ_CURSOR = {}

# 跨轮"断点存档台"：内存里的 _FOLDER_READ_CURSOR 一轮一清（常驻进程由 reset_round_state() 清）、只护住同一轮内的接力；
# 这里再补一层落盘的"断点书签"，让"读文件夹"跨轮也能接着读（用户隔一会儿说「继续」、或上一轮超时重试时），
# 而不是从头再扫一遍（正是用户说的"扫描进度倒退／又从头开始"）。规矩：
#   · 一夹没读完(本次被预算截断) → 存书签 {hwm 高水位, total 共几个, ts 时间戳}；
#   · 整夹读完 → 删书签（下次再读同一夹＝新任务，干净从头来，不会卡在"已读到尾"）；
#   · 书签过期(超 _CURSOR_TTL) → 当作没有（防止隔好多天再碰这个夹时误接旧进度、把前面跳过去）。
# 存档失败一律静默吞掉、绝不影响真正的读：最坏退回老的"一轮一清"行为，不会更差。
_CURSOR_TTL = 6 * 3600  # 书签保鲜 6 小时：够覆盖一次长任务的接力／重试；隔太久再碰同一夹就当新任务、从头读


def _cursor_store_path():
    import os
    base = (os.environ.get("OWLAGENT_APP_DATA") or "").strip() or os.path.join(os.path.expanduser("~"), ".owlagent", "app")
    return os.path.join(base, "state", "folder_read.json")


def _cursor_store_load():
    import json
    try:
        with open(_cursor_store_path(), encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:  # noqa: BLE001
        return {}


def _cursor_store_save_map(m):
    import os
    import json
    import tempfile
    try:
        p = _cursor_store_path()
        d = os.path.dirname(p)
        os.makedirs(d, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=d, suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(m, f, ensure_ascii=False)
        os.replace(tmp, p)  # 原子替换：中途崩溃也不会写出半个坏文件
    except Exception:  # noqa: BLE001
        pass  # 存档失败不影响真正的读：顶多退回"一轮一清"的老行为


def _durable_cursor_seed(cur_key):
    """跨轮取断点：上一轮没读完、且没过期 → 返回该接着读的高水位；否则 0（从头）。"""
    import time
    rec = _cursor_store_load().get(cur_key)
    if not isinstance(rec, dict):
        return 0
    try:
        if time.time() - float(rec.get("ts") or 0) > _CURSOR_TTL:
            return 0
        return max(0, int(rec.get("hwm") or 0))
    except Exception:  # noqa: BLE001
        return 0


def _durable_cursor_save(cur_key, hwm, total):
    import time
    try:
        m = _cursor_store_load()
        m[cur_key] = {"hwm": int(hwm), "total": int(total or 0), "ts": time.time()}
        _cursor_store_save_map(m)
    except Exception:  # noqa: BLE001
        pass


def _durable_cursor_clear(cur_key):
    try:
        m = _cursor_store_load()
        if cur_key in m:
            del m[cur_key]
            _cursor_store_save_map(m)
    except Exception:  # noqa: BLE001
        pass
