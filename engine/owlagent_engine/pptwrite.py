"""PPT 在线编辑「按框直接写回真 pptx」（用户 2026-07-10：所有编辑都直接在预览上改，且预览与原件分毫不差）。

与 pptlayout._text_handle 严格配对：预览里每个文字框都带一个稳定句柄 src——
  · owl 记号（引擎自己生成的 PPT，映射到源大纲字段，走大纲重渲）；
  · 'shape:{shape_id}'（外部/老 PPT，走**这里**：按 (页序, shape_id) 精确定位到**这一个**文字框，
    只换它的文字、**保留原有全部样式**（字体/字号/颜色/加粗/对齐/段落/行距），其余版式/背景/图片/表格/别的框分毫不动）。

铁律（§5g 从根上治 · §5d 绝不因一处异常丢整页）：
  · 只改被点名的那一个框，按 shape_id 精确匹配——绝不误改同页别的框；
  · 保留原样式：克隆原框首个 run 的 rPr（连中/西/复杂文种字体一起），换文字不换脸；
  · 找不到的编辑（页越界/无此 shape_id/该 shape 无文字框）→ 跳过，绝不报错、绝不动别处；
  · 任一框写回抛错 → 只跳过这一个，其余照写（一处坏不连累整份）。
纯 python-pptx + lxml，全程离线、无模型、无网络，确定性，可单测。
"""
from __future__ import annotations

import io
from copy import deepcopy

_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_XML = "http://www.w3.org/XML/1998/namespace"


def _qn(tag: str) -> str:
    pfx, _, local = tag.partition(":")
    ns = {"a": _A, "xml": _XML}.get(pfx, _A)
    return "{%s}%s" % (ns, local)


def _iter_shapes(shapes):
    """逐个 yield（含组合内的子 shape）——组合里的文字框也要能按 shape_id 找到写回。"""
    for sh in shapes:
        yield sh
        try:
            if getattr(sh, "shape_type", None) is not None and int(sh.shape_type) == 6:  # GROUP
                yield from _iter_shapes(sh.shapes)
        except Exception:  # noqa: BLE001
            pass


def _normalize_lines(text) -> list:
    """把 contenteditable 读到的原始文本切成「段落行」：\r\n / \r → \n，再按 \n 切；空串＝一个空段（清空该框）。"""
    s = "" if text is None else str(text)
    s = s.replace("\r\n", "\n").replace("\r", "\n")
    return s.split("\n")


def _replace_substring_in_frame(tf, find, repl) -> bool:
    """★docs-ppt-16（2026-09-12）：框内**子串**替换——命中段落合并该段 run 文本、replace、按该段首 run 的 rPr 与 pPr
    克隆重建该段，其余段一个标点不动（与 _replace_text_frame_keep_format 同一手法、同一口径）。
    原先 replace_text 换的是整框文字（find 只用来定位框），用户改「2024→2025」会把整框冲掉。返回是否有命中。"""
    import lxml.etree as etree

    hit = False
    txBody = tf._txBody
    for p in txBody.findall(_qn("a:p")):
        runs = p.findall(_qn("a:r"))
        parts = []
        for ch in p:
            if ch.tag == _qn("a:r"):
                parts.append(ch.findtext(_qn("a:t")) or "")
            elif ch.tag == _qn("a:br"):
                parts.append("\n")
        joined = "".join(parts)
        if find not in joined:
            continue
        merged = joined.replace(find, repl)
        # 该段重建：pPr 与首 run 的 rPr 克隆保留（没有 run 退 endParaRPr，与整框版同一回落）
        r0 = runs[0] if runs else None
        rPr = r0.find(_qn("a:rPr")) if r0 is not None else None
        end_rpr = p.find(_qn("a:endParaRPr"))
        if rPr is None:
            rPr = end_rpr
        tmpl_rPr = deepcopy(rPr) if rPr is not None else None
        for ch in list(p):
            if ch.tag in (_qn("a:r"), _qn("a:br")):
                p.remove(ch)
        r = etree.Element(_qn("a:r"))
        if tmpl_rPr is not None:
            new_rpr = deepcopy(tmpl_rPr)
            new_rpr.tag = _qn("a:rPr")  # 若模板来自 endParaRPr，改回 rPr 标签
            r.append(new_rpr)
        t = etree.SubElement(r, _qn("a:t"))
        t.set(_qn("xml:space"), "preserve")
        t.text = merged
        # OOXML CT_TextParagraph 顺序要求 a:r 必须在 a:endParaRPr 之前，否则 PowerPoint 2021 弹窗报修复提示
        if end_rpr is not None and end_rpr.getparent() is p:
            p.insert(list(p).index(end_rpr), r)
        else:
            p.append(r)
        hit = True
    return hit


def _replace_text_frame_keep_format(tf, new_text) -> None:
    """替换 text_frame 的文字为 new_text（多行→多段），逐段保留原格式（首 run 的 rPr + 该段 pPr）。"""
    import lxml.etree as etree

    txBody = tf._txBody
    old_ps = txBody.findall(_qn("a:p"))
    lines = _normalize_lines(new_text)
    if not lines:
        lines = [""]

    # 逐段留样式模板：(pPr 克隆, 首 run 的 rPr 克隆)。没有 run 时退 endParaRPr；都没有则 None（回落默认样式）。
    templates = []
    for p in old_ps:
        pPr = p.find(_qn("a:pPr"))
        r = p.find(_qn("a:r"))
        rPr = r.find(_qn("a:rPr")) if r is not None else None
        if rPr is None:
            rPr = p.find(_qn("a:endParaRPr"))
        templates.append((
            deepcopy(pPr) if pPr is not None else None,
            deepcopy(rPr) if rPr is not None else None,
        ))
    if not templates:
        templates = [(None, None)]

    # 抹掉原有所有段落，按新行重建（模板不足时沿用最后一段的样式）
    for p in old_ps:
        txBody.remove(p)
    for i, line in enumerate(lines):
        tmpl_pPr, tmpl_rPr = templates[i] if i < len(templates) else templates[-1]
        p = etree.SubElement(txBody, _qn("a:p"))
        if tmpl_pPr is not None:
            p.append(deepcopy(tmpl_pPr))  # pPr 必须排在 run 之前
        r = etree.SubElement(p, _qn("a:r"))
        if tmpl_rPr is not None:
            new_rpr = deepcopy(tmpl_rPr)
            new_rpr.tag = _qn("a:rPr")  # 若模板来自 endParaRPr，改回 rPr 标签
            r.append(new_rpr)
        t = etree.SubElement(r, _qn("a:t"))
        t.set(_qn("xml:space"), "preserve")  # 保留首尾/连续空格，不被 XML 折叠
        t.text = line


def _as_int(value):
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        import math

        return int(value) if math.isfinite(value) and value.is_integer() else None
    if isinstance(value, str):
        try:
            return int(value.strip(), 10) if value.strip() else None
        except ValueError:
            return None
    return None


def _json_value(value):
    if isinstance(value, float):
        import math

        return value if math.isfinite(value) else str(value)
    if value is None or isinstance(value, (str, int, bool)):
        return value
    return str(value)


def _item(index: int, edit) -> dict:
    raw = edit if isinstance(edit, dict) else {}
    cell = "row" in raw or "col" in raw
    return {
        "index": index,
        "raw": edit,
        "page": raw.get("page"),
        "sid": raw.get("sid"),
        "row": raw.get("row") if cell else None,
        "col": raw.get("col") if cell else None,
        "cell": cell,
    }


def _public_item(item: dict) -> dict:
    out = {
        "index": item["index"],
        "page": _json_value(item.get("page")),
        "sid": _json_value(item.get("sid")),
    }
    if item.get("cell"):
        out["row"] = _json_value(item.get("row"))
        out["col"] = _json_value(item.get("col"))
    return out


def _failure(item: dict, stage: str, code: str, error: str) -> dict:
    return {**_public_item(item), "stage": stage, "code": code, "error": error}


def _shape_by_sid(slide, sid: int):
    for sh in _iter_shapes(slide.shapes):
        try:
            if int(sh.shape_id) == sid:
                return sh
        except Exception:  # noqa: BLE001
            continue
    return None


def _readback_text(shape, row=None, col=None) -> str:
    if row is not None and col is not None:
        return shape.table.cell(row, col).text_frame.text
    return shape.text_frame.text


def _expected_text(value) -> str:
    return "\n".join(_normalize_lines(value))


def apply_text_edits_detailed(pptx_bytes: bytes, edits):
    """返回 ``(候选字节 | None, applied, failed)``；三组下标始终对应原始 edits。

    只有最终候选保存后重新打开、逐项读回文字一致的请求才进 applied。写入异常或读回
    不一致时，从原件重放其余项，相当于撤回异常项；没有已验证修改时不形成可发布产物。
    """
    from pptx import Presentation

    source_edits = list(edits or [])
    if not source_edits:
        return pptx_bytes, [], []

    original = Presentation(io.BytesIO(pptx_bytes))
    original_slides = list(original.slides)
    failed: list[dict] = []
    valid: list[dict] = []

    for index, edit in enumerate(source_edits):
        item = _item(index, edit)
        if not isinstance(edit, dict) or "text" not in edit:
            failed.append(_failure(item, "validate", "invalid_edit", "编辑项必须是含 page、sid、text 的对象。"))
            continue
        pg, sid = _as_int(edit.get("page")), _as_int(edit.get("sid"))
        if pg is None or sid is None or sid < 0 or isinstance(edit.get("text"), (dict, list)):
            failed.append(_failure(item, "validate", "invalid_edit", "page/sid 必须为整数，且必须提供标量 text。"))
            continue
        item["page"], item["sid"] = pg, sid
        item["text"] = edit.get("text")
        if pg < 0 or pg >= len(original_slides):
            failed.append(_failure(item, "validate", "page_out_of_range", f"页序 {pg} 越界（共 {len(original_slides)} 页，使用 0 基页序）。"))
            continue
        if item["cell"]:
            ri, ci = _as_int(edit.get("row")), _as_int(edit.get("col"))
            if ri is None or ci is None:
                failed.append(_failure(item, "validate", "invalid_edit", "表格单元格编辑必须同时提供整数 row 和 col。"))
                continue
            item["row"], item["col"] = ri, ci
            if ri < 0 or ci < 0:
                failed.append(_failure(item, "validate", "cell_out_of_range", f"单元格 ({ri}, {ci}) 越界：行列下标不能为负数。"))
                continue
        shape = _shape_by_sid(original_slides[pg], sid)
        if shape is None:
            failed.append(_failure(item, "validate", "shape_not_found", f"第 {pg + 1} 页没有 shape_id={sid}。"))
            continue
        if item["cell"]:
            if not getattr(shape, "has_table", False):
                failed.append(_failure(item, "validate", "not_table", f"第 {pg + 1} 页 shape_id={sid} 不是表格。"))
                continue
            try:
                table = shape.table
                nrows, ncols = len(table.rows), len(table.columns)
            except Exception as e:  # noqa: BLE001
                failed.append(_failure(item, "validate", "invalid_target", f"读取目标表格失败：{e}"))
                continue
            if item["row"] >= nrows or item["col"] >= ncols:
                failed.append(_failure(item, "validate", "cell_out_of_range", f"单元格 ({item['row']}, {item['col']}) 越界（表格为 {nrows} 行 × {ncols} 列）。"))
                continue
        elif not getattr(shape, "has_text_frame", False):
            failed.append(_failure(item, "validate", "not_text_frame", f"第 {pg + 1} 页 shape_id={sid} 不是文字框。"))
            continue
        valid.append(item)

    last_at: dict[tuple, int] = {}
    for pos, item in enumerate(valid):
        key = (item["page"], item["sid"], item["row"], item["col"]) if item["cell"] else (item["page"], item["sid"])
        last_at[key] = pos
    pending: list[dict] = []
    for pos, item in enumerate(valid):
        key = (item["page"], item["sid"], item["row"], item["col"]) if item["cell"] else (item["page"], item["sid"])
        if last_at[key] != pos:
            failed.append(_failure(item, "validate", "superseded", "同一目标已有后续编辑；本项被 last-write-wins 覆盖，未计入产物。"))
        else:
            pending.append(item)

    while pending:
        # 每轮都从原件重放。某一项写异常时丢弃整份内存候选并剔除该项，既回滚其
        # 副作用，也不会连带丢弃其他仍可验证的修改。
        prs = Presentation(io.BytesIO(pptx_bytes))
        slides = list(prs.slides)
        write_failed = False
        for item in pending:
            try:
                shape = _shape_by_sid(slides[item["page"]], item["sid"])
                if shape is None:
                    raise ValueError("写入时目标 shape 消失")
                tf = shape.table.cell(item["row"], item["col"]).text_frame if item["cell"] else shape.text_frame
                _replace_text_frame_keep_format(tf, item["text"])
            except Exception as e:  # noqa: BLE001
                failed.append(_failure(item, "write", "write_error", f"写入目标文字失败：{e}"))
                pending = [other for other in pending if other is not item]
                write_failed = True
                break
        if write_failed:
            continue

        try:
            buf = io.BytesIO()
            prs.save(buf)
            candidate = buf.getvalue()
        except Exception as e:  # noqa: BLE001
            failed.extend(_failure(item, "save", "save_error", f"保存候选 PPT 失败：{e}") for item in pending)
            return None, [], sorted(failed, key=lambda x: x["index"])

        try:
            reopened = Presentation(io.BytesIO(candidate))
            reopened_slides = list(reopened.slides)
        except Exception as e:  # noqa: BLE001
            failed.extend(_failure(item, "readback", "readback_error", f"重开候选 PPT 失败：{e}") for item in pending)
            return None, [], sorted(failed, key=lambda x: x["index"])

        mismatched: list[dict] = []
        for item in pending:
            try:
                shape = _shape_by_sid(reopened_slides[item["page"]], item["sid"])
                if shape is None:
                    raise ValueError("读回时目标 shape 不存在")
                actual = _readback_text(shape, item["row"], item["col"]) if item["cell"] else _readback_text(shape)
                if _expected_text(actual) != _expected_text(item["text"]):
                    mismatched.append(item)
            except Exception:  # noqa: BLE001
                mismatched.append(item)
        if not mismatched:
            applied = [_public_item(item) for item in pending]
            return candidate, applied, sorted(failed, key=lambda x: x["index"])

        # 不一致项绝不能计入 applied；撤下后再从原件生成并重开核对，直到最终候选
        # 中剩下的每一项都在该最终字节上亲自通过读回。
        mismatch_ids = {id(item) for item in mismatched}
        failed.extend(_failure(item, "readback", "readback_mismatch", "保存并重开候选后读回文字与请求不一致，已撤回该项。") for item in mismatched)
        pending = [item for item in pending if id(item) not in mismatch_ids]

    return None, [], sorted(failed, key=lambda x: x["index"])


def apply_text_edits(pptx_bytes: bytes, edits) -> bytes:
    """兼容旧调用：只返回字节；新发布链必须使用 apply_text_edits_detailed 获取逐项终态。"""
    data, _applied, _failed = apply_text_edits_detailed(pptx_bytes, edits)
    return data if data is not None else pptx_bytes
