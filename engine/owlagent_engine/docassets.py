# -*- coding: utf-8 -*-
"""原件资产采集（C1-A / C1-C）：把一份 docx / xlsx / pptx / pdf 里的**图片字节、超链接网址、公式原文**
原样取出来，让「重排重生成」这条路把它们真带回新文件——而不是只在回执里承认丢了。

与 docextract 的分工（为什么单开一个模块）：
  · docextract —— **读字**：把文档抽成带层级 markdown；
  · 本模块     —— **读非文字资产**：图片字节 / 网址 / 公式原文，外加把它们登记成模型写得出的别名。
  两件事职责不同，且 pptx 侧的采集要惰性用 python-pptx，塞进 pptxgen 会顶到那份文件的行数封顶。

净室与铁律：
  · 模块级只 import 标准库，zipfile / python-docx / python-pptx / pypdf / openpyxl 一律函数内惰性导入，
    绝不与 docgen / pdfgen / pptxgen 成环；
  · **绝不抛**：collect 整个外层吞异常返回空字典 —— 采集失败只会退回「今天的行为」（照旧盘点、照旧如实报丢），
    绝不因为采集出岔子把一次本来能成的重排变成报错（铁律 0）；
  · 认不出的图**不登记、也不假装保留**，由回执逐项说清楚。
"""

from __future__ import annotations

import os
import re


# ============================ 采集字节预算（防 OOM，且不弱化能力） ============================
# 一次重排最多把这么多字节的原图拉进内存。为什么必须有：这是一条**新加的重路径**——
# 一份 300 张 4MB 照片的 docx、或几百页的扫描 PDF，逐张 read 全塞进 list 会一次性吃掉上 GB，
# 而 docimages.normalize 对 webp/heic 还要再解一遍（同模块的 _collect_xlsx_formulas 早就写了
# read_only 流式「绝不引入新的 OOM 风险」，docextract.inventory_assets 也按字节计数，只有采集这条漏了）。
# 为什么这**不是**弱化能力（铁律 0）：改动之前这条路根本不存在，图一张都带不回来；
# 到顶之后也不是静默丢——采到几张带回几张，没带回的照旧进盘点差额、由回执逐项如实报数，
# 并且「改走小改就地精修 100% 保原件」这条更强的替代路径一直在。
_COLLECT_BYTES_BUDGET = 256 * 1024 * 1024


class _Budget:
    """采集字节预算：到顶就不再往内存里塞，**跳过几张如实记着**（回执按它说实话，绝不假装带回来了）。"""

    __slots__ = ("left", "skipped")

    def __init__(self, cap: int = 0):
        self.left = int(cap or _COLLECT_BYTES_BUDGET)
        self.skipped = 0

    def take(self, n: int) -> bool:
        """要 n 个字节：给得起返回 True 并扣账；给不起返回 False 并记一笔「这张没带回来」。"""
        try:
            n = int(n)
        except (TypeError, ValueError):
            n = 0
        if n > self.left:
            self.skipped += 1
            return False
        self.left -= n
        return True


# ============================ 对外：采集 ============================

def collect(path: str, ext: str = "") -> dict:
    """采集一份原件里的非文字资产。**绝不抛**，任何岔子都返回 {}。

    返回（字段按格式给，用不到的键不出现）：
      images       —— [{"data": bytes, "where": (...)}]，按阅读顺序；where 说明这张图挂在哪：
                       docx ("rid", rId) / xlsx ("cell", sheet名, 行0基, 列0基)
                       / pptx ("shape", 第几张) / pdf ("page", 页码1基)
      links        —— {rId: 外部网址}（docx）
      formulas     —— {sheet名: {(行1基, 列1基): "=SUM(...)"}}（xlsx）
      formula_cells—— {sheet名: {(行1基, 列1基), …}}（xlsx）：**任何形态**的公式格坐标（数组公式也算），
                       按 data_type 判、不看值长什么样；抽取器拿它划「这一行读不到值」的禁区
      skipped      —— 因为超出字节预算而**没有**采回来的图片张数（>0 才出现；回执按它如实说）
    """
    try:
        ext = (ext or os.path.splitext(str(path))[1].lstrip(".")).lower()
        bud = _Budget()
        if ext == "docx":
            return _collect_docx(str(path), bud)
        if ext == "xlsx":
            return _collect_xlsx(str(path), bud)
        if ext == "pptx":
            return _collect_pptx(str(path), bud)
        if ext == "pdf":
            return _collect_pdf(str(path), bud)
    except Exception:  # noqa: BLE001 采集失败绝不连累主功能：退回「今天的行为」，一条能力都不减
        return {}
    return {}


def register(collected: dict) -> dict:
    """把采到的图逐张登记成别名 `原图N`，并按格式建好「抽取器照着发标记」的索引。

    就地写进 collected 并返回它（抽取器只认这几个索引键）：
      img_by_rid   —— {rId: 别名}（docx）
      xlsx_images  —— {sheet名: {(行0基, 列0基): 别名}}
      pptx_images  —— [别名, …]，与 docextract.iter_pptx_shapes 的遍历序**逐位对齐**
                      （认不出的那张占一个空串，绝不让后面的图整体错位指错张）
      pdf_images   —— {页码1基: [别名, …]}
    另外返回 collected["registered"]＝真登记成功的张数（回执按它报「采到 N 张」）。
    """
    if not isinstance(collected, dict) or not collected.get("images"):
        return collected if isinstance(collected, dict) else {}
    from . import docimages

    by_rid: dict = {}
    xl: dict = {}
    ppt: list = []
    pdf: dict = {}
    n = 0
    for item in collected.get("images") or []:
        where = item.get("where") or ()
        alias = ""
        try:
            alias = docimages.register_source(item.get("data") or b"")
        except Exception:  # noqa: BLE001 单张认不出不连累其余（也不假装它保住了）
            alias = ""
        if alias:
            n += 1
        item["alias"] = alias
        kind = where[0] if where else ""
        if kind == "rid" and alias:
            by_rid[where[1]] = alias
        elif kind == "cell" and alias:
            xl.setdefault(where[1], {})[(int(where[2]), int(where[3]))] = alias
        elif kind == "shape":
            ppt.append(alias)          # 认不出的也占位：位次一错，第 3 张图就会指到第 2 张的字节
        elif kind == "page" and alias:
            pdf.setdefault(int(where[1]), []).append(alias)
    if by_rid:
        collected["img_by_rid"] = by_rid
    if xl:
        collected["xlsx_images"] = xl
    if ppt:
        collected["pptx_images"] = ppt
    if pdf:
        collected["pdf_images"] = pdf
    collected["registered"] = n
    return collected


# ============================ docx ============================

# 与 docextract._RE_BLIP / _RE_IMAGEDATA 同一把尺（那边数个数、这边取 Id），前缀都不写死。
_RE_BLIP_ID = re.compile(rb'<(?:[A-Za-z0-9_.\-]+:)?blip\b[^>]*?\br:embed="([^"]+)"')
_RE_IMAGEDATA_ID = re.compile(rb'<(?:[A-Za-z0-9_.\-]+:)?imagedata\b[^>]*?\br:id="([^"]+)"')
_RE_REL = re.compile(rb"<Relationship\b[^>]*?/?>")


def _attr(tag: bytes, name: bytes) -> str:
    m = re.search(rb"\b" + name + rb'="([^"]*)"', tag)
    return m.group(1).decode("utf-8", "replace") if m else ""


def _unesc_xml(s: str) -> str:
    return (s.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
             .replace("&quot;", '"').replace("&apos;", "'").replace("&#39;", "'"))


def _collect_docx(path: str, bud: "_Budget" = None) -> dict:
    """docx：word/document.xml 里按出现顺序取图片关系 Id → rels → word/media/* 字节；
    外部超链接的 rId → 网址一并带出来（正文里哪个 rId 出现在哪，由 docextract 按元素位置定，这里只备料）。"""
    import zipfile

    bud = bud or _Budget()
    images: list = []
    links: dict = {}
    with zipfile.ZipFile(path) as zf:
        names = set(zf.namelist())
        if "word/document.xml" not in names:
            return {}
        doc = zf.read("word/document.xml")
        rels_name = "word/_rels/document.xml.rels"
        media: dict = {}
        for tag in _RE_REL.finditer(zf.read(rels_name)) if rels_name in names else ():
            t = tag.group(0)
            rid = _attr(t, b"Id")
            typ = _attr(t, b"Type")
            tgt = _unesc_xml(_attr(t, b"Target"))
            if not rid or not tgt:
                continue
            if typ.endswith("/relationships/hyperlink"):
                if b'TargetMode="External"' in t:
                    links[rid] = tgt
                continue
            if typ.endswith("/relationships/image"):
                p = tgt.lstrip("/") if tgt.startswith("/") else ("word/" + tgt)
                while "/../" in p:
                    p = re.sub(r"[^/]+/\.\./", "", p, count=1)
                if p in names:
                    media[rid] = p
        if not media:
            return {"links": links} if links else {}
        # 出现顺序 = 阅读顺序；mc:Fallback 里那份是同一张图的备份，跳过（否则同一张会登记两个别名）
        from . import docextract as _dx
        spans = _dx._mc_fallback_spans(doc)

        def _in_fallback(a: int) -> bool:
            return any(s <= a < e for s, e in spans)

        seen: set = set()
        hits = [(m.start(), m.group(1).decode("ascii", "replace")) for m in _RE_BLIP_ID.finditer(doc)]
        hits += [(m.start(), m.group(1).decode("ascii", "replace")) for m in _RE_IMAGEDATA_ID.finditer(doc)]
        for pos, rid in sorted(hits):
            if rid in seen or _in_fallback(pos) or rid not in media:
                continue
            seen.add(rid)
            try:
                # 先看压缩包记的原始大小再决定读不读：预算到顶就**根本不往内存里塞**（见 _Budget 的注释）
                if not bud.take(zf.getinfo(media[rid]).file_size):
                    continue
                images.append({"data": zf.read(media[rid]), "where": ("rid", rid)})
            except Exception:  # noqa: BLE001 单张读不出不连累其余
                continue
    out: dict = {}
    if images:
        out["images"] = images
    if links:
        out["links"] = links
    if bud.skipped:
        out["skipped"] = bud.skipped
    return out


# ============================ xlsx ============================

# 前缀一律写成「可有可无」：真 Excel 存出来是 <xdr:oneCellAnchor>，而表格库存出来用的是**默认命名空间**
# （<oneCellAnchor>，一个前缀都没有）。写死 xdr: 的话，表格库生成的那半类文件一张图都采不到。
_P = rb"(?:[A-Za-z0-9_.\-]+:)?"
_RE_ANCHOR = re.compile(
    rb"<" + _P + rb"(twoCellAnchor|oneCellAnchor|absoluteAnchor)\b.*?</" + _P + rb"\1>", re.S)
_RE_FROM = re.compile(
    rb"<" + _P + rb"from>\s*<" + _P + rb"col>(\d+)</" + _P + rb"col>.*?<" + _P + rb"row>(\d+)</", re.S)


def _collect_xlsx(path: str, bud: "_Budget" = None) -> dict:
    """xlsx：① 每个 sheet 的绘图部件里逐个锚点取「(行,列) + 图片字节」（图落回原来那一格）；
    ② 每个公式格的原文（**只带出来备用，markdown 里照旧只落算好的值**）。"""
    import zipfile

    bud = bud or _Budget()
    images: list = []
    with zipfile.ZipFile(path) as zf:
        names = set(zf.namelist())
        try:
            from . import docedit_ops as _ops
            parts = _ops._xlsx_sheet_parts(zf)   # workbook.xml + rels 两跳，已有真源，绝不另写一份
        except Exception:  # noqa: BLE001
            parts = None
        for stitle, spath in (parts or {}).items():
            rels = spath.rsplit("/", 1)[0] + "/_rels/" + spath.rsplit("/", 1)[-1] + ".rels"
            if rels not in names:
                continue
            draw = ""
            for tag in _RE_REL.finditer(zf.read(rels)):
                t = tag.group(0)
                if _attr(t, b"Type").endswith("/relationships/drawing"):
                    p = _unesc_xml(_attr(t, b"Target"))
                    p = p.lstrip("/") if p.startswith("/") else (spath.rsplit("/", 1)[0] + "/" + p)
                    while "/../" in p:
                        p = re.sub(r"[^/]+/\.\./", "", p, count=1)
                    draw = p
                    break
            if not draw or draw not in names:
                continue
            drels = draw.rsplit("/", 1)[0] + "/_rels/" + draw.rsplit("/", 1)[-1] + ".rels"
            media: dict = {}
            for tag in _RE_REL.finditer(zf.read(drels)) if drels in names else ():
                t = tag.group(0)
                if not _attr(t, b"Type").endswith("/relationships/image"):
                    continue
                p = _unesc_xml(_attr(t, b"Target"))
                p = p.lstrip("/") if p.startswith("/") else (draw.rsplit("/", 1)[0] + "/" + p)
                while "/../" in p:
                    p = re.sub(r"[^/]+/\.\./", "", p, count=1)
                if p in names:
                    media[_attr(t, b"Id")] = p
            if not media:
                continue
            dxml = zf.read(draw)
            for am in _RE_ANCHOR.finditer(dxml):
                blob = am.group(0)
                bm = _RE_BLIP_ID.search(blob)
                if bm is None:
                    continue
                p = media.get(bm.group(1).decode("ascii", "replace"))
                if not p:
                    continue
                fm = _RE_FROM.search(blob)
                col, row = (int(fm.group(1)), int(fm.group(2))) if fm else (0, 0)
                try:
                    if not bud.take(zf.getinfo(p).file_size):   # 预算到顶：不读、不塞内存（见 _Budget）
                        continue
                    images.append({"data": zf.read(p), "where": ("cell", stitle, row, col)})
                except Exception:  # noqa: BLE001
                    continue
    fcells: dict = {}
    formulas = _collect_xlsx_formulas(path, fcells)
    out: dict = {}
    if images:
        out["images"] = images
    if formulas:
        out["formulas"] = formulas
    if fcells:
        out["formula_cells"] = fcells   # 任何形态的公式格坐标（含数组公式）——判据⑥的禁区按它划
    if bud.skipped:
        out["skipped"] = bud.skipped
    return out


def _collect_xlsx_formulas(path: str, cells_out: dict = None) -> dict:
    """每个公式格的原文 → {sheet名: {(行1基, 列1基): "=SUM(...)"}}。
    **read_only 流式**：大表也不整本载进内存，和 inventory_assets 里那本同一口径，绝不引入新的 OOM 风险。

    cells_out：可选出参——{sheet名: {(行1基, 列1基), …}}，装的是**任何形态的公式格**（按 data_type=='f' 判，
    不看值长什么样）。为什么要单出这一份：数组公式 `<f t="array">` 在这里读回来是个 ArrayFormula 对象、
    不是 "=…" 字符串，上面那份原文表根本收不到它；而下游要回答的是「这一行在表格软件里是不是可能有值、
    只是我们读不到」——那个问题必须按「是不是公式格」问，按「公式长什么样」问就总能被换个写法绕过
    （filewrite 判据⑥的禁区取的就是这一份）。"""
    import openpyxl

    out: dict = {}
    wb = None
    try:
        wb = openpyxl.load_workbook(str(path), read_only=True, data_only=False)
        for ws in wb.worksheets:
            got: dict = {}
            seen: set = set()
            for row in ws.iter_rows():
                for c in row:
                    v = c.value
                    is_f = getattr(c, "data_type", "") == "f"
                    if not is_f and not (isinstance(v, str) and v.startswith("=")):
                        continue
                    # read_only 流式补位的空格（EmptyCell）**连 .row 这个属性都没有**，直接取会抛 ——
                    # 而本函数一抛就整份退成「没有公式」。所以先按上面那句筛掉空格，再用 getattr 兜一手。
                    r0, c0 = getattr(c, "row", None), getattr(c, "column", None)
                    if not (r0 and c0):
                        continue
                    seen.add((int(r0), int(c0)))
                    if isinstance(v, str) and v.startswith("="):
                        got[(int(r0), int(c0))] = v
            if got:
                out[ws.title] = got
            if seen and cells_out is not None:
                cells_out[ws.title] = seen
    except Exception:  # noqa: BLE001 读不出公式就当没有：markdown 照旧落值，行为与今天一致
        return out
    finally:
        if wb is not None:
            try:
                wb.close()
            except Exception:  # noqa: BLE001
                pass
    return out


# ============================ pptx ============================

def _collect_pptx(path: str, bud: "_Budget" = None) -> dict:
    """pptx：按 docextract.iter_pptx_shapes 的**同一条遍历**逐张取图片字节。
    遍历必须同源——抽文字那边发第 k 个 `![](原图N)`，这边就得是第 k 张图，否则整体错位指错张。"""
    from pptx import Presentation
    from . import docextract as _dx

    bud = bud or _Budget()
    prs = Presentation(str(path))
    images: list = []
    k = 0
    for slide in prs.slides:
        for sh in _dx.iter_pptx_shapes(slide.shapes):
            if _dx._pptx_shape_kind(sh) != "picture":
                continue
            try:
                blob = sh.image.blob
            except Exception:  # noqa: BLE001 取不到字节的图：占一个位（保住位次），但不假装采到了
                blob = b""
            if blob and not bud.take(len(blob)):
                blob = b""          # 预算到顶：这张不带回来（位次照旧占着，后面的图才不会指错张）
            images.append({"data": blob, "where": ("shape", k)})
            k += 1
    out: dict = {"images": images} if images else {}
    if bud.skipped:
        out["skipped"] = bud.skipped
    return out


# ============================ pdf ============================

def _collect_pdf(path: str, bud: "_Budget" = None) -> dict:
    """pdf：逐页取内嵌图。**只收 docimages.normalize 认得出的字节**——
    PDF 里的图是按 /Filter + /ColorSpace + /BitsPerComponent 存的原始采样，不是所有形态都能原样还原成
    一张 PNG/JPEG；认不出的一律不登记、也不假装保留，由回执逐项说清「这几张是 PDF 内部编码形式、带不走」。"""
    from pypdf import PdfReader

    bud = bud or _Budget()
    reader = PdfReader(str(path))
    images: list = []
    for pno, pg in enumerate(reader.pages, 1):
        try:
            for im in pg.images:
                data = getattr(im, "data", None)
                if data and bud.take(len(data)):   # 预算到顶：这张不留（pypdf 已解出来的那份随即被回收）
                    images.append({"data": bytes(data), "where": ("page", pno)})
        except Exception:  # noqa: BLE001 某页取不出图就跳过这页，绝不连累整份
            continue
    out: dict = {"images": images} if images else {}
    if bud.skipped:
        out["skipped"] = bud.skipped
    return out
