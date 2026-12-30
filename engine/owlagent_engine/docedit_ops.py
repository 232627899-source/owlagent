# -*- coding: utf-8 -*-
"""surgical 就地编辑：按格式把 replace_text/insert/delete/move 落到各自 DOM 原语，**保留原样式**
（用户 2026-08-12「大文件文档编辑·小改就地保样式」）。

统一约定：
  · 每个 edit_XXX(raw/text, operations) 返回 {ok, out(bytes|str), applied:[...], failed:[...]}。
  · **绝不整单失败**：某条 op 失败只逐条记 failed、成功的照打（与 tools.edit_file 批量同铁律）。
  · 文本定位遵循「唯一命中」铁律：find 在全文出现 0 次或多次都拒（避免改错地方），让调用方多带上下文。

许可栈与引擎一致：docx=python-docx、xlsx=openpyxl、pptx=python-pptx（复用 pptwrite）、pdf=pdftranslate（pdfminer+reportlab+pypdf，绝不碰 fitz）。
纯函数、不联网、不碰模型（pdf 的改写批函数由调用方注入）→ 可离线单测。
"""
from __future__ import annotations

import io
import re


def _op_kind(e: dict) -> str:
    return (e.get("op") or "").strip().lower()


# 各格式能用的改法（报「不支持 / 没写 op」时一并列出，AI 照着改一次就对）
_OPS_BY_FORMAT = {
    "text": "replace_text / insert / delete",
    "docx": "replace_text / insert / delete / move",
    "xlsx": "set_cell / replace_text / insert_row / delete_row / insert_col / delete_col",
    "pptx": "replace_text / replace_frame / delete_slide / insert_slide",
    "pdf": "replace_text / delete_page / insert_page",
}


# 各格式每条改动认得的参数（2026-09-28 本机自检 F-09：PPT 带 page 被悄悄忽略、照样报「命中 2 个文本框」；认不出的写明已忽略）
_OP_BASE_KEYS = {"op", "type", "action", "kind", "delete"}
_KEYS_BY_FORMAT = {
    "text": {"find", "text", "after", "before", "at"},
    "docx": {"find", "text", "after", "before", "style", "occurrence"},
    "xlsx": {"sheet", "cell", "value", "values", "find", "text", "at", "as_text", "start_row"},
    "pptx": {"find", "text", "page", "after", "layout"},
    "pdf": {"find", "text", "page", "after"},
}


def _unknown_keys_note(ops, fmt: str) -> str:
    """这批改动里认不出的参数（没用上、被忽略了）：写明是第几条的哪几个、这种文件能用哪些。"""
    ok = _KEYS_BY_FORMAT.get(fmt)
    if not ok:
        return ""
    bad = [(i, [k for k in e if k not in ok and k not in _OP_BASE_KEYS]) for i, e in enumerate(ops or [], 1) if isinstance(e, dict)]
    bad = [(i, ks) for i, ks in bad if ks]
    if not bad:
        return ""
    tip = ("（Word 没有固定的页——页码随排版变；多处对上时用 occurrence 指第几处）"
           if fmt == "docx" and any(k == "page" for _i, ks in bad for k in ks) else "")
    return "不认识的参数已忽略：%s——这种文件每条改动能用的是 %s%s。" % (
        "；".join("第 %d 条的 %s" % (i, "、".join(ks)) for i, ks in bad), " / ".join(sorted(ok)), tip)


def _occurrence(e):
    """第几处（1 起）；没给 / 不是正整数 → None。"""
    try:
        n = int(e.get("occurrence"))
    except (TypeError, ValueError):
        return None
    return n if n >= 1 else None


def _unsupported(kind: str, fmt: str) -> str:
    ok = _OPS_BY_FORMAT.get(fmt, "")
    if not kind:
        return f"这条改动没写 op（要做哪种改动）——这种文件能用：{ok}"
    hint = "（表格里要删一整行用 delete_row，清空某格用 set_cell 写空值）" if fmt == "xlsx" and kind == "delete" else ""
    return f"不支持的 op：{kind}{hint}——这种文件能用：{ok}"


def _normalize_op(e):
    """认出 AI 写改动时的几种常见变体（2026-09-26·会话日志里真出现过：漏写 op、把动作名当键）：
    op 写成 type / action / kind；{"delete": "要删的那段"}；只给 {find, text}（就是替换）；只给 {cell, value}（就是改一格）。
    只认意图明确的写法；猜不准的（比如只有 find——是删还是改？）原样交回，由各编辑器如实报「没写 op」、一个字不动。"""
    if not isinstance(e, dict) or _op_kind(e):
        return e
    for k in ("type", "action", "kind"):
        v = e.get(k)
        if isinstance(v, str) and v.strip():
            return {**e, "op": v.strip()}
    v = e.get("delete")
    if isinstance(v, str) and v and "find" not in e:
        return {**{k: x for k, x in e.items() if k != "delete"}, "op": "delete", "find": v}
    if "find" in e and "text" in e and not any(k in e for k in ("after", "before", "at")):
        return {**e, "op": "replace_text"}
    if "cell" in e and "value" in e:
        return {**e, "op": "set_cell"}
    return e


def _row_at(v) -> int:
    """第几行：整数、数字字符串（"5"）、单元格坐标（"A5" 取 5）都认；认不出抛带人话的 ValueError。"""
    s = "" if v is None else str(v).strip()
    if isinstance(v, bool):
        n = -1
    elif isinstance(v, int):
        n = v
    elif isinstance(v, float) and v.is_integer():
        n = int(v)
    elif s.isdigit():
        n = int(s)
    else:
        m = re.fullmatch(r"\$?[A-Za-z]{1,3}\$?(\d+)", s)
        if not m:
            raise ValueError(f"at 要写第几行（数字，如 5），收到的是「{s[:20]}」")
        n = int(m.group(1))
    if not 1 <= n <= 1048576:
        raise ValueError(f"行号要在 1～1048576 之间，收到的是 {s[:20] or n}")
    return n


def _col_at(v) -> int:
    """第几列：整数、数字字符串（"2"）、列字母（"B"，大小写都行）、单元格坐标（"B2" 取 B 列）都认。"""
    from openpyxl.utils import column_index_from_string
    s = "" if v is None else str(v).strip()
    if isinstance(v, bool):
        n = -1
    elif isinstance(v, int):
        n = v
    elif isinstance(v, float) and v.is_integer():
        n = int(v)
    elif s.isdigit():
        n = int(s)
    else:
        m = re.fullmatch(r"\$?([A-Za-z]{1,3})(?:\$?\d+)?", s)
        if not m:
            raise ValueError(f"at 要写第几列（数字如 2，或列字母如 B），收到的是「{s[:20]}」")
        n = column_index_from_string(m.group(1).upper())
    if not 1 <= n <= 16384:
        raise ValueError(f"列要在 A～XFD（第 1～16384 列）之间，收到的是 {s[:20] or n}")
    return n


# ————————————————————— md / txt（纯文本·无样式，最简单）—————————————————————
def edit_text(text: str, operations: list) -> dict:
    """md/txt 就地编辑：在整份文本上做 replace_text / insert / delete。
    op:
      replace_text {find, text}   —— find 须唯一命中，换成 text
      delete       {find}         —— 删掉 find（须唯一命中）
      insert       {after|before, text}  —— 在锚点文本前/后插入；或 {at:'start'|'end', text}
    """
    applied, failed = [], []
    for e in (operations or []):
        if not isinstance(e, dict):
            failed.append("非法 op（不是对象）")
            continue
        kind = _op_kind(e)
        if kind == "replace_text":
            find, repl = str(e.get("find") or ""), str(e.get("text") or "")
            if not find:
                failed.append("replace_text 缺 find"); continue
            if "text" not in e:
                failed.append("replace_text 缺 text（要换成什么没给——绝不当删除处理·防误删内容）"); continue
            n = text.count(find)
            if n != 1:
                failed.append(f"replace_text 的 find 命中 {n} 次（须唯一）：{find[:30]}" + (_nearest_hint(text.splitlines(), find, "行") if n == 0 else "")); continue
            text = text.replace(find, repl, 1); applied.append("replace_text")
        elif kind == "delete":
            find = str(e.get("find") or "")
            n = text.count(find) if find else 0
            if n != 1:
                failed.append(f"delete 的 find 命中 {n} 次（须唯一）：{find[:30]}"); continue
            text = text.replace(find, "", 1); applied.append("delete")
        elif kind == "insert":
            ins = str(e.get("text") or "")
            at = (e.get("at") or "").strip().lower()
            if at == "start":
                text = ins + ("\n" if not ins.endswith("\n") else "") + text; applied.append("insert@start")
            elif at == "end":
                text = text + ("\n" if not text.endswith("\n") else "") + ins; applied.append("insert@end")
            else:
                anchor = str(e.get("after") or e.get("before") or "")
                if not anchor or text.count(anchor) != 1:
                    failed.append(f"insert 锚点命中不唯一或缺失：{anchor[:30]}"); continue
                if e.get("after") is not None:
                    text = text.replace(anchor, anchor + "\n" + ins, 1)
                else:
                    text = text.replace(anchor, ins + "\n" + anchor, 1)
                applied.append("insert")
        else:
            failed.append(_unsupported(kind, "text"))
    return {"ok": bool(applied) and not failed, "out": text, "applied": applied, "failed": failed}


def _para_replace_keep_format(p, find: str, repl: str) -> bool:
    """在一个段落内把 find 换成 repl，跨 run 也行、保留首个受影响 run 的字符格式。命中并改了返回 True。"""
    runs = p.runs
    if not runs:
        return False
    full = "".join(r.text for r in runs)
    idx = full.find(find)
    if idx < 0:
        return False
    end = idx + len(find)
    # 定位 find 覆盖的 run 区间 [rs, re]，及在首/尾 run 内的偏移
    pos = 0
    spans = []  # (run_index, start_in_run, end_in_run)
    for ri, r in enumerate(runs):
        rlen = len(r.text)
        rstart, rend = pos, pos + rlen
        lo = max(idx, rstart); hi = min(end, rend)
        if lo < hi:
            spans.append((ri, lo - rstart, hi - rstart))
        pos = rend
    if not spans:
        return False
    first_ri = spans[0][0]
    # 首 run：前缀 + repl + （首 run 内 find 之后的残留由后续 run 清理时不含，故此处只接首 run 自身尾部）
    fr = runs[first_ri]
    fs, fe = spans[0][1], spans[0][2]
    if len(spans) == 1:
        fr.text = fr.text[:fs] + repl + fr.text[fe:]
    else:
        # 首 run：保留前缀 + repl；中间 run 清空；尾 run 保留其后缀
        fr.text = fr.text[:fs] + repl
        for (ri, s, e) in spans[1:-1]:
            runs[ri].text = ""
        lri, ls, le = spans[-1]
        runs[lri].text = runs[lri].text[le:]
    return True


def _row_parts(s: str) -> list:
    """读回的表格一整行「苹果 | 3」→ ['苹果', '3']；不是这种样子（少于两格 / 有空格子）→ []。"""
    s = str(s or "").strip().strip("|｜").strip()
    if "|" not in s and "｜" not in s:
        return []
    parts = [re.sub(r"\s+", " ", x).strip() for x in re.split(r"[|｜]", s)]
    return parts if len(parts) >= 2 and all(parts) else []


def edit_docx(raw: bytes, operations: list) -> dict:
    """docx 就地编辑（保样式）：
      replace_text {find, text[, occurrence]} —— 段内文本替换（全文须唯一命中，或用 occurrence 指第几处），跨 run 保格式；
                                    正文段落里没有就到表格格子里找；find 是读回的整行「苹果 | 3」时 text 也给同样几格 → 逐格改
      delete       {find[, occurrence]} —— find==整段文字→删该段；否则段内删子串（须唯一）；find 写全表格一整行 → 删掉这一行
      insert       {after|before, text[, style]} —— 在锚点段前/后插入新段（可指定 style 如 'Heading 2'）
      move         {find, after|before} —— 把 find 所在段移到锚点段前/后
    锚点/find 以「段落文本」唯一定位。"""
    import docx
    from copy import deepcopy

    d = docx.Document(io.BytesIO(raw))
    applied, failed = [], []

    def _paras():
        return list(d.paragraphs)

    def _locate_fail(what: str, key: str, cnt: int, where=(), occ=None) -> str:
        """定位失败的一句（2026-09-27 自检深挖·会话日志：一处都没找到也报「定位不唯一(0)」，模型只好整篇重写）：
        0 处＝没找到 + 最像的一段 + 跨段的写法点明；多处＝多给几个字让它只对上一处（2026-09-28 F-09：写明在第几段、可用 occurrence 挑）。"""
        if occ and cnt:
            return f"{what}只对上 {cnt} 处，没有第 {occ} 处：{key[:30]}" + (f"——在第 {'、'.join(map(str, where))} 段" if where else "")
        if cnt:
            return (f"{what}对上了 {cnt} 段（须唯一——多带几个字，或加 occurrence 指第几处）：{key[:30]}"
                    + (f"——在第 {'、'.join(map(str, list(where)[:8]))} 段" if where else ""))
        if _row_parts(key):
            return (f"{what}没找到：{key[:30]}（find 里的 | 多半是读回时隔开表格各格的记号——"
                    f"表格里的字请逐格 find，如「{_row_parts(key)[0]}」）")
        texts = [p.text for p in _paras()]
        split = _cross_split(texts, key)
        if split:
            return f"{what}没找到：{key[:30]}{split}"
        cross = "（它跨了段落：一次只能对一段里的字，分成几次、每次一段）" if "\n" in key.strip() else ""
        return f"{what}没找到：{key[:30]}{cross}" + _nearest_hint(texts, key.strip().split("\n")[0])

    def _find_para(text_key: str):
        """返回唯一「文本恰等于或包含」text_key 的段落；命中数≠1 返回 (None, count)。优先精确等，其次包含。"""
        exact = [p for p in _paras() if p.text.strip() == text_key.strip()]
        if len(exact) == 1:
            return exact[0], 1
        contains = [p for p in _paras() if text_key in p.text]
        if len(contains) == 1:
            return contains[0], 1
        return None, len(exact) or len(contains)

    def _cell_paras():
        """表格里的段落（嵌套表算在外层那一格上）→ [(段落, 第几张表, 第几行, 第几列)]，从 1 数；合并格只算一次（与读回同一口径）。"""
        out = []

        def walk(tables, top=None):
            for ti, tb in enumerate(tables, 1):
                for ri, row in enumerate(tb.rows, 1):
                    prev, ci = None, 0
                    for c in row.cells:
                        if c._tc is prev:
                            continue
                        prev, ci = c._tc, ci + 1
                        out.extend((p, top or ti, ri, ci) for p in c.paragraphs)
                        walk(c.tables, top or ti)

        walk(d.tables)
        return out

    def _where(t, r, c=None):
        return ("表格" if len(d.tables) == 1 else "第 %d 张表" % t) + "第 %d 行" % r + ("第 %d 列" % c if c else "")

    def _in_table(find, repl):
        """正文段落里一处都没有时到表格格子里找（2026-09-28 本机自检 F-10）：→ (成没成, 回执那句)；表格里也没有 → None。"""
        cells = [x for x in _cell_paras() if find in x[0].text]
        if len(cells) == 1:
            p, t, r, c = cells[0]
            if _para_replace_keep_format(p, find, "" if repl is None else repl):
                return True, "%s（%s）" % ("replace_text" if repl is not None else "delete(子串)", _where(t, r, c))
            return False, f"表格格内替换失败：{find[:30]}"
        if cells:
            return False, "find 在表格里对上了 %d 格（须唯一——多带几个字）：%s——在%s" % (
                len(cells), find[:30], "、".join(_where(t, r, c) for _p, t, r, c in cells[:4]))
        return _row_edit(find, repl)

    def _row_edit(find, repl):
        """读回的整行「苹果 | 3」当 find：text 也给同样几格 → 逐格改；删（repl=None）且写全了整行 → 删掉这一行。"""
        parts = _row_parts(find)
        if not parts:
            return None
        found = []
        for ti, tb in enumerate(d.tables, 1):
            for ri, row in enumerate(tb.rows, 1):
                cells, prev = [], None
                for c in row.cells:
                    if c._tc is not prev:
                        cells.append(c)
                    prev = c._tc
                texts = [re.sub(r"\s+", " ", "\n".join(p.text for p in c.paragraphs)).strip() for c in cells]
                for s in range(len(texts) - len(parts) + 1):
                    if texts[s:s + len(parts)] == parts:
                        found.append((ti, ri, row, cells[s:s + len(parts)], len(parts) == len(texts)))
                        break
        if not found:
            return None
        if len(found) > 1:
            return False, "表格里有 %d 行都是「%s」（须唯一——多带一格）" % (len(found), find[:30])
        t, r, row, run, whole = found[0]
        if repl is None:
            if not whole:
                return False, f"「{find[:30]}」只是{_where(t, r)}的一部分格子；要删整行，find 写全这一行的各格（用 | 隔开）"
            row._tr.getparent().remove(row._tr)
            return True, "delete（%s整行）" % _where(t, r)
        new = _row_parts(repl)
        if len(new) != len(parts):
            return False, (f"「{find[:30]}」是{_where(t, r)}（读回时用 | 隔开各格）：要逐格改，text 也写成同样 {len(parts)} 格、用 | 隔开；"
                           f"或分别 find「{parts[0]}」这样一格一格改")
        todo = [(c, nw) for c, old, nw in zip(run, parts, new) if old != nw]
        paras = [[p for p in c.paragraphs if p.text.strip()] for c, _nw in todo]
        if any(len(ps) != 1 for ps in paras):
            return False, f"{_where(t, r)}里有的格子是好几段，逐格整格替换不稳——请分别 find 那一格里的字来改"
        for ps, (_c, nw) in zip(paras, todo):
            _para_replace_keep_format(ps[0], ps[0].text, nw)
        return True, "replace_text（%s·逐格改了 %d 格）" % (_where(t, r), len(todo))

    for e in (operations or []):
        if not isinstance(e, dict):
            failed.append("非法 op"); continue
        kind = _op_kind(e)
        if kind == "replace_text":
            find, repl = str(e.get("find") or ""), str(e.get("text") or "")
            if not find:
                failed.append("replace_text 缺 find"); continue
            if "text" not in e:
                failed.append("replace_text 缺 text（要换成什么没给——绝不当删除处理·防误删内容）"); continue
            _ps = _paras()
            hits = [p for p in _ps if find in p.text]
            occ = _occurrence(e)
            if not hits:
                tb = _in_table(find, repl)
                if tb is not None:
                    (applied if tb[0] else failed).append(tb[1] if tb[0] else "replace_text 的 " + tb[1]); continue
            if occ and len(hits) >= occ:
                hits = [hits[occ - 1]]  # 多处对上时按第几处挑（2026-09-28 本机自检 F-09）
            if len(hits) != 1:  # 没找到 / 对上好几段：与删除、插入同一句（跨段拆法、最像的一段都在里面·2026-09-27 本机自检 F-06）
                failed.append(_locate_fail("replace_text 的 find ", find, len(hits),
                                           [i + 1 for i, q in enumerate(_ps) if find in q.text], occ)); continue
            if _para_replace_keep_format(hits[0], find, repl):
                # 回执写明改在第几段（2026-09-27 本机自检 F-13：只说「已生效：replace_text」，模型还得再读一遍才知道改在哪）
                applied.append("replace_text（第 %d 段%s）" % (next(i for i, q in enumerate(_ps) if q is hits[0]) + 1, "·第 %d 处" % occ if occ else ""))
            else:
                failed.append(f"replace_text 段内替换失败：{find[:30]}")
        elif kind == "delete":
            find = str(e.get("find") or "")
            occ = _occurrence(e)
            if occ:
                _ps = _paras()
                _hits = [p for p in _ps if find and find in p.text]
                p, cnt = (_hits[occ - 1], 1) if len(_hits) >= occ else (None, len(_hits))
            else:
                p, cnt = _find_para(find)
            if not p and not cnt and find:
                tb = _in_table(find, None)
                if tb is not None:
                    (applied if tb[0] else failed).append(tb[1] if tb[0] else "delete 的 " + tb[1]); continue
            if not p:
                failed.append(_locate_fail("delete 的 find ", find, cnt,
                                           [i + 1 for i, q in enumerate(_paras()) if find and find in q.text], occ)); continue
            if p.text.strip() == find.strip():
                p._p.getparent().remove(p._p); applied.append("delete(段)")
            else:
                if _para_replace_keep_format(p, find, ""):
                    applied.append("delete(子串)")
                else:
                    failed.append(f"delete 段内删除失败：{find[:30]}")
        elif kind == "insert":
            ins = str(e.get("text") or ""); style = e.get("style")
            anchor = str(e.get("after") or e.get("before") or "")
            p, cnt = _find_para(anchor)
            if not p:
                failed.append(_locate_fail("insert 的锚点 ", anchor, cnt)); continue
            new_p = d.add_paragraph(ins, style=style) if style else d.add_paragraph(ins)
            d.element.body.remove(new_p._p)  # add_paragraph 追加到末尾，先摘下再插到锚点旁
            if e.get("after") is not None:
                p._p.addnext(new_p._p)
            else:
                p._p.addprevious(new_p._p)
            applied.append("insert")
        elif kind == "move":
            find = str(e.get("find") or ""); anchor = str(e.get("after") or e.get("before") or "")
            src, c1 = _find_para(find)
            dst, c2 = _find_para(anchor)
            if not src:
                failed.append(_locate_fail("move 的 find ", find, c1)); continue
            if not dst:
                failed.append(_locate_fail("move 的锚点 ", anchor, c2)); continue
            src._p.getparent().remove(src._p)
            if e.get("after") is not None:
                dst._p.addnext(src._p)
            else:
                dst._p.addprevious(src._p)
            applied.append("move")
        else:
            failed.append(_unsupported(kind, "docx"))

    buf = io.BytesIO(); d.save(buf)
    return {"ok": bool(applied) and not failed, "out": buf.getvalue(), "applied": applied, "failed": failed}


def _numeric_keep(old, new_text: str):
    """数值格保型：原值是数字的格，替换结果**只要还是数字形态就写回数字**（保住可求和与原数字格式），
    解析不出数字才留文本——绝不把数值列悄悄变成文本、让求和/排序/透视全废。
    尺子与 Excel 生成侧同一把（docgen_xlsx._num_form）：前导零 "007"、正号 "+5"、歪千分位、
    有效数字超 15 位一律不认（留文本·绝不损数据），规范千分位 "1,234" 认成 1234。
    返回 (要写入的值, 是否保住了数值类型)。"""
    if isinstance(old, bool) or not isinstance(old, (int, float)):
        return new_text, False      # 原本就是文本/日期等 → 原样留文本，零回归
    from .docgen import _num_form   # 运行期 + 走 docgen 再导出：docgen_xlsx 模块级反过来 import docgen，
                                    # 直接 import 子族会撞半初始化的环（必须让 docgen 先装起来）
    f = _num_form(new_text)
    if f is None:
        return new_text, False
    canon, kind = f
    if kind == "pct":
        return float(canon) / 100.0, True
    return (float(canon) if "." in canon else int(canon)), True


def _cell_value_for_write(val, as_text: bool):
    """set_cell 的写入值决策：
      · as_text=True                 → 一律文本（模型/用户显式要文本时的正门）
      · "'12345"（撇号 + 数字形态）  → 吃掉撇号写文本（Excel 老规矩；只在去撇号后是数字形态时才吃，
                                       免得把真想写的 "'abc" 改坏）
      · 纯数字形态字符串             → 写数值（求和能用、不挂绿三角）
      · **≥11 位纯数字**（手机号/卡号/身份证）→ 仍写文本（防科学计数与标识语义丢失）；
        真要写成数值直接传 JSON 数字即可——两个方向都留着路，一条能力都不少。
    返回 (值, 说明词)。"""
    if not isinstance(val, str):
        return val, ""                  # 传的本来就是 JSON 数字/布尔 → 原样，模型说了算
    if as_text:
        return val, "文本"
    from .docgen import _num_form, _LONG_ID_RE  # 同上：经 docgen 再导出取，避开半初始化的模块环
    if val.startswith("'"):
        return (val[1:], "文本") if _num_form(val[1:]) is not None else (val, "")
    if _LONG_ID_RE.match(val.strip()):
        return val, "文本(长号)"
    f = _num_form(val)
    if f is None:
        return val, ("文本·保留开头的 0" if val.strip()[:1] == "0" and val.strip()[1:2].isdigit() else "")
    canon, kind = f
    if kind == "pct":
        return float(canon) / 100.0, "数值"
    return (float(canon) if "." in canon else int(canon)), "数值"


# ————————————————————— xlsx 含图表时的「底层 zip 手术」（保住图表/绘图/透视表）—————————————————————
def _xlsx_has_assets(raw: bytes) -> dict:
    """探这份 xlsx 里有没有「整表重存就会丢」的东西（图表/绘图/透视表）。只读 zip 成员名、不解压内容。"""
    res = {"charts": 0, "drawings": 0, "pivots": 0, "images": 0}
    try:
        import zipfile
        with zipfile.ZipFile(io.BytesIO(raw)) as zf:
            names = zf.namelist()
        res["charts"] = sum(1 for n in names if n.startswith("xl/charts/chart") and n.endswith(".xml"))
        res["drawings"] = sum(1 for n in names if n.startswith("xl/drawings/drawing") and n.endswith(".xml"))
        res["pivots"] = sum(1 for n in names if n.startswith("xl/pivotTables/pivotTable") and n.endswith(".xml"))
        res["images"] = sum(1 for n in names if n.startswith("xl/media/"))
    except Exception:  # noqa: BLE001 探不出来就当没有：照旧走 openpyxl，一条能力都不少
        pass
    return res


def _xlsx_assets_label(assets: dict) -> str:
    """把探到的资产说成人话（图表的锚点绘图不单独报数，免得「1 个图表 + 1 处绘图」把人绕晕）。"""
    parts = [x for x in (
        f"{assets.get('charts') or 0} 个图表" if assets.get("charts") else "",
        f"{assets.get('pivots') or 0} 个透视表" if assets.get("pivots") else "",
        f"{assets.get('images') or 0} 张嵌入图片" if assets.get("images") else "") if x]
    return "、".join(parts) if parts else "绘图对象"


def _xl_esc(s: str) -> str:
    """写进 xlsx XML 的文本转义（只这三个字符是 XML 里必须转的）。"""
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _xlsx_sheet_parts(zin):
    """sheet 名 → zip 内 xl/worksheets/sheetN.xml 路径（workbook.xml + workbook.xml.rels 两跳）。
    任何一跳解不出来返回 None——宁可退回重存，也绝不猜路径写坏包。"""
    import re as _re
    from xml.sax.saxutils import unescape as _unesc
    _ENT = {"&quot;": '"', "&apos;": "'", "&#39;": "'"}
    names = set(zin.namelist())
    if "xl/workbook.xml" not in names or "xl/_rels/workbook.xml.rels" not in names:
        return None
    wbx = zin.read("xl/workbook.xml").decode("utf-8", "replace")
    rlx = zin.read("xl/_rels/workbook.xml.rels").decode("utf-8", "replace")
    rel = {}
    for m in _re.finditer(r"<Relationship\b[^>]*?/?>", rlx):
        tag = m.group(0)
        rid = _re.search(r'\bId="([^"]*)"', tag)
        tgt = _re.search(r'\bTarget="([^"]*)"', tag)
        if not rid or not tgt:
            continue
        t = _unesc(tgt.group(1), _ENT)
        t = t.lstrip("/") if t.startswith("/") else ("xl/" + t)
        while "/../" in t:                      # 规范化 ../（少见但合法）
            t = _re.sub(r"[^/]+/\.\./", "", t, count=1)
        rel[rid.group(1)] = t
    out = {}
    for m in _re.finditer(r"<sheet\b[^>]*?/?>", wbx):
        tag = m.group(0)
        nm = _re.search(r'\bname="([^"]*)"', tag)
        ri = _re.search(r'\b[A-Za-z0-9]+:id="([^"]*)"', tag)
        if not nm or not ri:
            return None
        p = rel.get(ri.group(1))
        if not p or p not in names:
            return None
        out[_unesc(nm.group(1), _ENT)] = p
    return out or None


def _xlsx_find_cell(xml: str, ref: str):
    """在 sheet xml 里定位 <c r="B2">…</c>（含自闭合 <c r="B2"/>）。返回 (起, 止) 或 None。"""
    import re as _re
    m = _re.search(r'<c\b[^>]*?\br="' + _re.escape(ref) + r'"[^>]*?(?:/>|>.*?</c>)', xml, _re.S)
    return (m.start(), m.end()) if m else None


def _xlsx_new_cell(old: str, ref: str, num_text=None, sst_index=None, inline_text=None) -> str:
    """按写入值重建 <c>：**原样留住 s=（样式/数字格式等一切别的属性）**。
    · 数值 → 写 <v> 且不带 t=（**绝不写 inlineStr**，对齐数值格保型口径：还能求和/排序/进透视）
    · 文本 → 表里有共享串表就走 t="s"；没有（表格库自己生成的表就没有）走 t="inlineStr"，
      那正是这类表自己的原生写法——不为「缺共享串表」白白把图表赔掉。"""
    import re as _re
    m = _re.match(r"<c\b([^>]*?)/?>", old)
    attrs = m.group(1) if m else ""
    attrs = _re.sub(r'\s+t="[^"]*"', "", attrs)
    attrs = _re.sub(r'\s+r="[^"]*"', "", attrs).strip()
    keep = (" " + attrs) if attrs else ""
    if inline_text is not None:
        return '<c r="%s"%s t="inlineStr"><is><t xml:space="preserve">%s</t></is></c>' % (
            ref, keep, _xl_esc(inline_text))
    if sst_index is not None:
        return '<c r="%s"%s t="s"><v>%d</v></c>' % (ref, keep, sst_index)
    return '<c r="%s"%s><v>%s</v></c>' % (ref, keep, num_text)


def _sst_append(sst_xml: str, text: str):
    """往 sharedStrings.xml 末尾追加一个 <si>，并把根标签的 count/uniqueCount 各 +1。
    返回 (新 xml, 新串索引)；形态不对返回 None。"""
    import re as _re
    if "</sst>" not in sst_xml:
        return None
    idx = len(_re.findall(r"<si\b", sst_xml))
    si = '<si><t xml:space="preserve">%s</t></si>' % _xl_esc(text)
    sst_xml = sst_xml.replace("</sst>", si + "</sst>", 1)
    hm = _re.search(r"<sst\b[^>]*>", sst_xml)
    if hm:
        head = _re.sub(r'\b(count|uniqueCount)="(\d+)"',
                       lambda g: '%s="%d"' % (g.group(1), int(g.group(2)) + 1), hm.group(0))
        sst_xml = sst_xml[:hm.start()] + head + sst_xml[hm.end():]
    return sst_xml, idx


_RE_ROWNUM = re.compile(r"\$?[A-Za-z]{1,3}\$?(\d+)")
# 前缀一律写成「可有可无」：真 Excel 存出来是 <c:f>、<xdr:…>，表格库存出来却用**默认命名空间**（<f>）。
# 写死 c: 的话，表格库生成的那半类文件一条引用都扫不到——扫不到就等于「以为没人引用」而下刀，那才是坏包。
_NSP = r"(?:[A-Za-z0-9_.\-]+:)?"


def _refs_max_row(text: str) -> int:
    """一段引用文本里出现过的**最大行号**（`Sheet1!$B$2:$B$9` → 9）。认不出就返回 0。"""
    return max((int(m.group(1)) for m in _RE_ROWNUM.finditer(text or "")), default=0)


def _mentions_sheet(text: str, stitle: str) -> bool:
    """这段引用是不是**可能**说的是这个 sheet：带 `!` 限定时看名字对不对得上，不带 `!` 就当是本表。
    宁可判「可能是」也不判「肯定不是」——判错方向就是写坏包（拿不准一律退回，这条护栏只准更严）。"""
    if "!" not in (text or ""):
        return True
    t = (text or "").replace("'", "")
    return stitle in t


def _xlsx_refs_cross_row(zin, names, sheet_path: str, stitle: str, row: int) -> bool:
    """这个 sheet 上有没有任何引用**够到或越过**第 row 行——有就别做行手术。

    方案里把「尾部增删」说成「零风险、不存在任何前向引用位移」，那是**错的**：
    图表的 `<c:f>Sheet1!$B$2:$B$9</c:f>` 通常正好盖到最后一行数据，尾部删除会让图表数据段被打洞。
    所以档一也照做前置引用扫描：图表 c:f、透视表 worksheetSource、workbook 的 definedName、
    表对象 table ref，以及本 sheet 的 mergeCell / autoFilter / dataValidation / conditionalFormatting / hyperlink。
    **任何一条够到改动行就 return True，由调用方退回整表重存**（"任何拿不准的形态一律 return None" 原样适用）。
    """
    import re as _re
    try:
        sx = zin.read(sheet_path).decode("utf-8", "replace")
    except Exception:  # noqa: BLE001 读不出来＝拿不准 → 当作有跨越，退回
        return True
    # 本 sheet 内的区域属性（不能拿整份 sheet xml 去扫——里面每个 <c r="B9"> 都会被当成引用）
    for pat in ("<" + _NSP + r'mergeCell\b[^>]*\bref="([^"]*)"',
                "<" + _NSP + r'autoFilter\b[^>]*\bref="([^"]*)"',
                "<" + _NSP + r'dataValidation\b[^>]*\bsqref="([^"]*)"',
                "<" + _NSP + r'conditionalFormatting\b[^>]*\bsqref="([^"]*)"',
                "<" + _NSP + r'hyperlink\b[^>]*\bref="([^"]*)"'):
        for m in _re.finditer(pat, sx):
            if _refs_max_row(m.group(1)) >= row:
                return True
    if "<tableParts" in sx:      # 表对象（ListObject）的范围另存在 xl/tables/*.xml，一律从严
        for n in names:
            if n.startswith("xl/tables/") and n.endswith(".xml"):
                try:
                    tx = zin.read(n).decode("utf-8", "replace")
                except Exception:  # noqa: BLE001
                    return True
                for m in _re.finditer("<" + _NSP + r'table\b[^>]*\bref="([^"]*)"', tx):
                    if _refs_max_row(m.group(1)) >= row:
                        return True
    for n in names:
        if n.startswith("xl/charts/chart") and n.endswith(".xml"):
            try:
                cx = zin.read(n).decode("utf-8", "replace")
            except Exception:  # noqa: BLE001
                return True
            for m in _re.finditer("<" + _NSP + r"f>(.*?)</" + _NSP + r"f>", cx, _re.S):
                t = m.group(1)
                if _mentions_sheet(t, stitle) and _refs_max_row(t) >= row:
                    return True
        elif n.startswith("xl/pivotCache/pivotCacheDefinition") and n.endswith(".xml"):
            try:
                px = zin.read(n).decode("utf-8", "replace")
            except Exception:  # noqa: BLE001
                return True
            for m in _re.finditer("<" + _NSP + r"worksheetSource\b[^>]*?/?>", px):
                tag = m.group(0)
                sm = _re.search(r'\bsheet="([^"]*)"', tag)
                rm = _re.search(r'\bref="([^"]*)"', tag)
                if rm and (sm is None or sm.group(1) == stitle) and _refs_max_row(rm.group(1)) >= row:
                    return True
    if "xl/workbook.xml" in names:
        try:
            wx = zin.read("xl/workbook.xml").decode("utf-8", "replace")
        except Exception:  # noqa: BLE001
            return True
        for m in _re.finditer("<" + _NSP + r"definedName\b[^>]*>(.*?)</" + _NSP + r"definedName>", wx, _re.S):
            t = m.group(1)
            if _mentions_sheet(t, stitle) and _refs_max_row(t) >= row:
                return True
    return False


def _xlsx_append_row(xml: str, at: int, values: list, sst, sst_name: str, names, zin):
    """在 sheetData 末尾追加第 at 行。返回 (新 xml, 新的 sharedStrings 文本或 None)；拿不准返回 None。

    值的写法与整表重存那条路**同一把尺**：数字写 <v>（求和/排序/进透视都还能用），
    文本走共享串表、没有共享串表就走 inlineStr（表格库自己生成的表就没有 sst，
    不为「缺共享串表」白白把图表赔掉）。布尔/日期这些少见类型一律退回，绝不猜。"""
    import re as _re
    from openpyxl.utils import get_column_letter

    cells = []
    for j, v in enumerate(values or [], 1):
        if v is None or v == "":
            continue
        ref = "%s%d" % (get_column_letter(j), at)
        if isinstance(v, bool) or not isinstance(v, (int, float, str)):
            return None
        if isinstance(v, (int, float)):
            cells.append('<c r="%s"><v>%s</v></c>' % (ref, str(v) if isinstance(v, int) else repr(float(v))))
            continue
        if sst is None and sst_name in names:
            sst = zin.read(sst_name).decode("utf-8", "replace")
        if sst is not None:
            r2 = _sst_append(sst, v)
            if r2 is None:
                return None
            sst, idx = r2
            cells.append('<c r="%s" t="s"><v>%d</v></c>' % (ref, idx))
        else:
            cells.append('<c r="%s" t="inlineStr"><is><t xml:space="preserve">%s</t></is></c>'
                         % (ref, _xl_esc(v)))
    row_xml = '<row r="%d">%s</row>' % (at, "".join(cells))
    mc = _re.search("</" + _NSP + r"sheetData>", xml)
    if mc is not None:
        xml = xml[:mc.start()] + row_xml + xml[mc.start():]
    else:
        m = _re.search("<" + _NSP + r"sheetData\b[^>]*/>", xml)
        if m is None:
            return None                   # sheetData 形态认不出 → 退回，绝不猜着插
        xml = xml[:m.start()] + "<sheetData>" + row_xml + "</sheetData>" + xml[m.end():]
    return _xlsx_set_dimension(xml, at), sst


def _xlsx_set_dimension(xml: str, last_row: int) -> str:
    """把 `<dimension ref="A1:C9"/>` 的末行改成 last_row。形态认不出就原样返回——
    dimension 只是给阅读器的提示，改不动它不会坏包（Excel 打开时会自己重算）。"""
    import re as _re
    m = _re.search("<" + _NSP + r'dimension\b[^>]*\bref="([^"]*)"', xml)
    if m is None or ":" not in m.group(1):
        return xml
    a, b = m.group(1).split(":", 1)
    mb = _re.match(r"^(\$?[A-Za-z]{1,3}\$?)(\d+)$", b)
    if mb is None:
        return xml
    nb = "%s%d" % (mb.group(1), max(1, int(last_row)))
    s, e = m.span(1)
    return xml[:s] + a + ":" + nb + xml[e:]


def _xlsx_zip_surgery(raw: bytes, operations: list, notes=None):
    """含图表的 xlsx 走底层手术：只改目标 sheetN.xml 的 <c> 与 sharedStrings.xml，
    其余成员**逐字节复制**（套路同 docedit.replace_docx_image）——图表/绘图/透视表分毫不动。
    接 set_cell / replace_text，外加**尾部**的 insert_row / delete_row（C1-D 档一）：
    尾部增删不必重编任何行号，只要前置引用扫描确认没有引用够到那一行，图表/透视表就能 100% 原样保住。
    列的增删本轮不做——那要动每一行的 <c>，收益低风险高，如实写进候选池。
    op 的语义（唯一命中、数值格保型）借 openpyxl 只读跑一遍定位，与整表重存那条路**用同一把尺**，绝不另立标准。
    **铁律护栏：任何拿不准的形态一律 return None**，由调用方整拨退回 openpyxl——
    宁可丢图表，也绝不把「本来改得成的格」变成改不成，更不许产出表格软件打不开的坏包。
    返回 (out_bytes, applied, failed)；返回 None ＝ 请调用方退回。"""
    import re as _re
    import zipfile
    try:
        import openpyxl
        # ① 只读定位：把每条 op 归一成「(sheet 名, 单元格, 要写的值, 回执措辞)」
        writes, failed, rowops = [], [], []
        wb = openpyxl.load_workbook(io.BytesIO(raw))   # 与重存路同样的载入方式：命中判定一模一样
        try:
            def _ws(name):
                return _pick_ws(wb, name, notes if notes is not None else set())

            for e in (operations or []):
                if not isinstance(e, dict):
                    failed.append("非法 op"); continue
                kind = _op_kind(e)
                if kind == "set_cell":
                    ws = _ws(e.get("sheet"))
                    if ws is None:
                        failed.append(_sheet_miss("set_cell", e.get("sheet"), wb.sheetnames)); continue
                    ref = str(e.get("cell") or "").strip().upper().replace("$", "")
                    if not _re.match(r"^[A-Z]{1,3}[1-9][0-9]*$", ref):
                        failed.append(f"set_cell 单元格写法不对：{e.get('cell')}"); continue
                    v, how = _cell_value_for_write(e.get("value"), bool(e.get("as_text")))
                    if isinstance(v, str):  # F-02：一格收进「一整行」内容 → 提醒拆开写（照写不拦，不加打断）
                        segs = [x for x in _re.split(r"[，,、｜|;；]", v) if x.strip()]
                        if len(segs) >= 3 and len(segs) == ws.max_column:
                            if notes is not None:
                                notes.add(f"set_cell {ref} 的值像是一整行内容（拆出 {len(segs)} 段＝表头 {ws.max_column} 列）——按行写用 insert_row、逐格用 set_cell（这次照写了）")
                    writes.append((ws.title, ref, v, _set_cell_label(ws.title, ref, v, how, ws[ref].number_format)))
                elif kind == "replace_text":
                    find, repl = str(e.get("find") or ""), e.get("text")
                    if "text" not in e:
                        failed.append("replace_text 缺 text（要换成什么没给——绝不当删除处理·防误删内容）"); continue
                    targets = [wb[e["sheet"]]] if e.get("sheet") in wb.sheetnames else wb.worksheets
                    hits = []
                    for ws in targets:
                        for row in ws.iter_rows():
                            for c in row:
                                if c.value is not None and find and find in str(c.value):
                                    hits.append((ws.title, c.coordinate, c.value))
                    if len(hits) != 1:   # 用户输入问题（≠手术不支持）：如实记 failed，与重存路同款措辞
                        failed.append(f"replace_text 命中 {len(hits)} 格（须唯一）：{find[:30]}"); continue
                    stitle, coord, oldv = hits[0]
                    if isinstance(oldv, str) and oldv.startswith("="):
                        return None       # 公式格：改法语义复杂（<f> 去留、calcChain 怎么办）→ 退回
                    new_text = str(oldv).replace(find, "" if repl is None else str(repl))
                    v, kept = _numeric_keep(oldv, new_text)
                    writes.append((stitle, coord, v,
                                   f"替换 1 格（{coord}{'·保持数值类型' if kept else ''}）"))
                elif kind in ("insert_row", "delete_row"):
                    ws = _ws(e.get("sheet"))
                    if ws is None:
                        return None       # sheet 找不到：交给重存路照它自己的口径报错
                    try:
                        at = _row_at(e.get("at"))
                    except Exception:  # noqa: BLE001 at 写法不对 → 退回，由重存路逐条如实报
                        return None
                    rowops.append((ws.title, kind, at, list(e.get("values") or []), int(ws.max_row or 0)))
                else:
                    return None           # 别的 op（含列的增删）一律退回
        finally:
            wb.close()
        if len(rowops) > 1:
            return None                   # 一拨里多于一条行操作：彼此位移，拿不准 → 退回
        if rowops and rowops[0][1] == "delete_row" and writes:
            return None                   # 尾部删行又同时改格：删掉的可能正是要改的那行 → 退回
        if not writes and not rowops:
            # 一条也没落地（全是 failed）：原字节原样带回——图表分毫不动，比重存更保内容
            return (raw, [], failed)
        # ② 手术：只动目标 <c> 与共享串表，其余成员一个字节不碰
        with zipfile.ZipFile(io.BytesIO(raw)) as zin:
            parts = _xlsx_sheet_parts(zin)
            if not parts:
                return None
            names = set(zin.namelist())
            sst_name = "xl/sharedStrings.xml"
            sheets, sst = {}, None
            for stitle, ref, v, _desc in writes:
                path = parts.get(stitle)
                if not path:
                    return None
                if path not in sheets:
                    sheets[path] = zin.read(path).decode("utf-8", "replace")
                xml = sheets[path]
                span = _xlsx_find_cell(xml, ref)
                if span is None:
                    return None           # 目标格在 XML 里根本不存在（空白格）：按行序/列序插新格排错就是坏包 → 退回
                old = xml[span[0]:span[1]]
                if "<f" in old:
                    return None           # 公式格 → 退回
                if isinstance(v, bool) or not isinstance(v, (int, float, str)):
                    return None           # 布尔（t="b"）/日期等少见类型交给重存路原样处理 → 退回
                if isinstance(v, (int, float)):
                    new = _xlsx_new_cell(old, ref, num_text=(str(v) if isinstance(v, int) else repr(float(v))))
                else:
                    txt = v
                    if sst is None and sst_name in names:
                        sst = zin.read(sst_name).decode("utf-8", "replace")
                    if sst is not None:
                        r2 = _sst_append(sst, txt)
                        if r2 is None:
                            return None
                        sst, idx = r2
                        new = _xlsx_new_cell(old, ref, sst_index=idx)
                    else:
                        new = _xlsx_new_cell(old, ref, inline_text=txt)
                sheets[path] = xml[:span[0]] + new + xml[span[1]:]
            # ②' 尾部行手术（C1-D 档一）：先做前置引用扫描，任何引用够到改动行就整拨退回
            row_applied = []
            if rowops:
                stitle, kind, at, values, maxrow = rowops[0]
                path = parts.get(stitle)
                if not path:
                    return None
                if kind == "insert_row" and at <= maxrow:
                    return None           # 不是尾部追加（要在中间插就得重编行号）→ 退回
                if kind == "delete_row" and at != maxrow:
                    return None           # 不是尾部删除 → 退回
                if _xlsx_refs_cross_row(zin, names, path, stitle, at):
                    return None           # 图表/透视表/定义名称/合并区够到了这一行 → 退回（绝不打洞）
                if path not in sheets:
                    sheets[path] = zin.read(path).decode("utf-8", "replace")
                xml = sheets[path]
                if kind == "insert_row":
                    r2 = _xlsx_append_row(xml, at, values, sst, sst_name, names, zin)
                    if r2 is None:
                        return None
                    xml, sst = r2
                    row_applied.append("insert_row@%d（尾部追加·底层手术）" % at)
                else:
                    m = _re.search("<" + _NSP + r'row\b[^>]*?\br="%d"[^>]*?(?:/>|>.*?</' % at
                                   + _NSP + r"row>)", xml, _re.S)
                    if m is None:
                        return None       # 这一行在 XML 里根本没有 → 退回
                    xml = xml[:m.start()] + xml[m.end():]
                    xml = _xlsx_set_dimension(xml, max(1, at - 1))
                    row_applied.append("delete_row@%d（尾部删除·底层手术）" % at)
                sheets[path] = xml
            # 只改了普通格、没动任何公式 → calcChain.xml 依然有效，原样留着（删它还要连带改
            # [Content_Types].xml 与 rels，是坏包的常见来源）；只把 <calcPr> 标成「打开时重算」，
            # 让依赖这些格的公式与图表立刻刷新（与整表重存那条路同款做法）。
            wbx = zin.read("xl/workbook.xml").decode("utf-8", "replace") if "xl/workbook.xml" in names else ""
            wbx_new = None
            hm = _re.search(r"<calcPr\b[^>]*?/?>", wbx)
            if hm and "fullCalcOnLoad" not in hm.group(0):
                tag = hm.group(0)
                tag = (tag[:-2] + ' fullCalcOnLoad="1"/>') if tag.endswith("/>") else (tag[:-1] + ' fullCalcOnLoad="1">')
                wbx_new = wbx[:hm.start()] + tag + wbx[hm.end():]
            # ③ 重建 zip：只有被改的成员换新字节，其余（图表/绘图/透视表/样式/主题…）逐字节原样搬
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zout:
                for item in zin.infolist():
                    if item.filename in sheets:
                        data = sheets[item.filename].encode("utf-8")
                    elif sst is not None and item.filename == sst_name:
                        data = sst.encode("utf-8")
                    elif wbx_new is not None and item.filename == "xl/workbook.xml":
                        data = wbx_new.encode("utf-8")
                    else:
                        data = zin.read(item.filename)
                    zout.writestr(item, data)
        return (buf.getvalue(), [w[3] for w in writes] + row_applied, failed)
    except Exception:  # noqa: BLE001 手术出任何岔子一律退回重存——绝不产出可能坏的包
        return None


_DEFAULT_SHEET = re.compile(r"^\s*(?:sheet|工作表|表)\s*1?\s*$", re.I)


def _pick_ws(wb, name, notes):
    """按名字找工作表：没给＝当前表；给的是「Sheet1 / 工作表1 / 表1」这类默认名（模型猜的样子）、整本又只有一张表——
    就用那张、回执写明（2026-09-27 第三份本机自检 F-08：读回只见「# 表名」，模型猜 Sheet1 白失败一次）。
    给的是具体别的名字（可能拿错了文件）、或有好几张表：照旧拒、点名现有工作表——绝不改到别的表上去。"""
    if not name:
        return wb.active
    if name in wb.sheetnames:
        return wb[name]
    if len(wb.sheetnames) == 1 and _DEFAULT_SHEET.match(str(name)):
        notes.add(f"只有一张表「{wb.sheetnames[0]}」，你给的「{name}」对不上，已按它改")
        return wb[wb.sheetnames[0]]
    return None


def _sheet_note(notes) -> str:
    return ("（" + "；".join(sorted(notes)) + "）") if notes else ""


def _sheet_miss(kind, name, names) -> str:
    """找不到工作表：点名现有工作表（两条路同一句话·2026-09-26 自检 F-22）。"""
    return f"{kind} 找不到工作表「{name}」（现有工作表：{'、'.join(names)}）"


def _nearest_hint(texts, find, unit="段"):
    """find 一处都没对上时，给最像的那一两处（第几段 / 行 / 格 + 原文片段 + 相似度），照着改一次就对（2026-09-27 云端自检 F-14：
    只回「命中 0 段」，模型只能反复试）。先在每一处找与 find 重合最长的地方、再只拿那附近一小段算相似度——长段落里零散的常用字
    凑不出虚高的分；全文都对不上（相似度 < 60%）就如实不给。"""
    import difflib

    probe = (find or "").strip()[:80]
    if len(probe) < 2:
        return ""
    best = []
    for i, t in enumerate(list(texts)[:4000]):
        s = str(t or "").strip()
        if not s:
            continue
        lm = difflib.SequenceMatcher(None, probe, s, autojunk=False).find_longest_match(0, len(probe), 0, len(s))
        if lm.size < max(2, len(probe) // 4):
            continue
        start = max(0, lm.b - lm.a - 2)
        win = s[start:start + len(probe) + 4]
        r = difflib.SequenceMatcher(None, probe, win, autojunk=False).ratio()
        if r >= 0.6:
            best.append((r, i + 1, win))
    if not best:  # 2026-09-27 本机自检 F-06：原先一个字都不给，模型拿不到下一步
        return f"——全文没有相近的{unit}：先 read_file 读原文，照原文一字不差复制成 find 再改"
    best.sort(key=lambda x: (-x[0], x[1]))
    tips = "；".join(f"第 {n} {unit}「{seg}」（相似 {r:.0%}）" for r, n, seg in best[:2])
    sure = len(best) < 2 or best[0][0] - best[1][0] >= 0.1  # 两处分数相近：不替模型拍板是哪一处
    return f"——最像的是：{tips}；" + ("多半就是它，照原文一字不差改 find 再试" if sure else "先看清是哪一处，照原文一字不差改 find 再试")


def _cross_split(texts, find, unit="段"):
    """find 一处都没对上、却能拆成「第 i 段结尾 + 第 i+1 段开头」（或中间再夹一整段）时，直接写怎么拆（2026-09-27 本机自检 F-06：
    从读回里复制两段拼成一个 find 是常见写法，不带换行时原先判不出、还指着其中一段说「多半就是它」）。拆不出＝空串。"""
    f = "".join(x.strip() for x in (find or "").strip().split("\n"))
    if len(f) < 4 or len(f) > 400:
        return ""
    ts = [str(t or "").strip() for t in list(texts)[:4000]]
    for i in range(len(ts) - 1):
        a = ts[i]
        if not a:
            continue
        for pos in range(max(0, len(a) - len(f) + 1), len(a)):  # a 的某个后缀＝f 的开头
            if a[pos] != f[0]:
                continue
            head = a[pos:]
            if not f.startswith(head):
                continue
            rest, b = f[len(head):], ts[i + 1]
            if b and b.startswith(rest):
                return f"——它跨了第 {i + 1}、{i + 2} {unit}：拆成两条——第 {i + 1} {unit} find=「{head[-30:]}」、第 {i + 2} {unit} find=「{rest[:30]}」"
            if b and i + 2 < len(ts) and rest.startswith(b) and len(rest) > len(b) and ts[i + 2].startswith(rest[len(b):]):
                return (f"——它跨了第 {i + 1}~{i + 3} {unit}：拆成三条——第 {i + 1} {unit} find=「{head[-30:]}」、"
                        f"第 {i + 2} {unit}整段、第 {i + 3} {unit} find=「{rest[len(b):][:30]}」")
    return ""


def _set_cell_label(title, ref, v, how, fmt=None) -> str:
    """set_cell 的回执：写明改在哪个工作表哪一格、写进去的是什么（2026-09-26 云端自检 F-12：成功时不说改在哪，模型只能猜）；
    写的样子与读回同一把尺（2026-09-27 本机自检：百分比格回执写 0.7、读回却是 70%，两边对不上）。"""
    from .attachops import _xlsx_display

    shown = "" if v is None else _xlsx_display(v, fmt)
    return f"set_cell {title}!{ref}←「{shown[:20]}{'…' if len(shown) > 20 else ''}」" + (f"（写成{how}）" if how else "")


def _xlsx_line_preview(cells) -> str:
    """一行 / 一列的前几格（删之前说清删掉的是什么）；写法与读回同一把尺（百分比格写成 70%）。"""
    from .attachops import _xlsx_display

    vals = [_xlsx_display(c.value, c.number_format).strip() for c in cells if c.value not in (None, "")]
    vals = [v for v in vals if v]
    return "，".join(x[:20] for x in vals[:5]) + ("…" if len(vals) > 5 else "")


def _xlsx_last_row(ws) -> int:
    """最后一行有内容的行号（表格软件常把格式刷到很下面，max_row 会偏大；整张表空就回 0）。"""
    for r in range(ws.max_row or 0, 0, -1):
        if any(c.value not in (None, "") for c in ws[r]):
            return r
    return 0


def _xlsx_banner_rows(ws) -> int:
    """表头之上有几行「合并标题条」（make_document 出的表：第 1 行标题条、可能还有一行副标题，都是从 A 列起跨好几列合并的一整行）。"""
    rows = {r.min_row for r in ws.merged_cells.ranges if r.min_row == r.max_row and r.min_col == 1 and r.max_col >= 2}
    n = 0
    while (n + 1) in rows:
        n += 1
    return n


def _xlsx_col_start(ws, start_row, vals=()):
    """insert_col 的 values 从哪一行起填：给了 start_row 就照办；没给时表头之上有合并标题条、且下面一行有内容 → 从表头行起填
    （2026-09-26 本机自检 F-02：按读回内容把表头当第 1 行填，结果「负责人」进了标题条、整列错一行）；否则照旧第 1 行。
    ★按给了几项对齐（2026-09-27 本机自检 F-01）：项数正好＝整张表的行数、且头几项（标题条那几行）是空的——这是连标题条也占了位、
    一行一个；照「从表头起填」会整列往下错一行、最后一项溢出到表外，所以从第 1 行一一对齐（标题条那格是合并格，照旧不写）。
    返回 (起始行, 回执说明)。"""
    if start_row not in (None, ""):
        return max(1, _row_at(start_row)), ""
    b = _xlsx_banner_rows(ws)
    if b and any(c.value not in (None, "") for c in ws[b + 1]):
        last = _xlsx_last_row(ws)
        if len(vals) == last and all(v in (None, "") for v in list(vals)[:b]):
            return 1, f"；给了 {last} 项＝整张表 {last} 行（头 {b} 项是标题条的空位），按第 1～{last} 行一一对齐"
        return b + 1, f"；第 1{'～%d' % b if b > 1 else ''} 行是合并标题条，已从第 {b + 1} 行（表头）起填——要从别的行起填就给 start_row"
    return 1, ""


def _xlsx_col_check(ws, col, start, n, last) -> str:
    """insert_col 填完的对账（2026-09-27 本机自检 F-01：错一行也回「成功」）：给的项数与表里的行数对不上就说清多了 / 少了几项、
    落在哪；再附前几行的对齐预览（哪一格对上了哪一行），一眼看得出对没对齐。只说明、不拦（照写不误）。"""
    from openpyxl.utils import get_column_letter

    L, note = get_column_letter(col), ""
    span = last - start + 1 if last >= start else 0
    if span and n > span:
        note = f"；表里第 {start}～{last} 行共 {span} 行，给了 {n} 项：多出的 {n - span} 项写到了表格下面（第 {last + 1} 行起）——不对就改 values 或给 start_row"
    elif span and 0 < n < span:
        note = f"；表里第 {start}～{last} 行共 {span} 行，只给了 {n} 项：第 {start + n}～{last} 行这一列空着"
    rows = list(range(start, start + min(n, 3)))
    if n > 3 and (start + n - 1) not in rows:  # 长表：前 2 行 + 尾行（尾部对没对齐一眼看出·F-03）
        rows = rows[:2] + [start + n - 1]
    pairs = []
    for r in rows:
        v = ws.cell(row=r, column=col).value
        if v in (None, ""):
            continue
        label = next((str(c.value).strip()[:10] for c in ws[r] if c.column != col and c.value not in (None, "")), "")
        pairs.append(f"{L}{r}{f'（{label}）' if label else ''}＝{str(v)[:12]}")
    return note + (f"；对齐预览（这列共写 {n} 行）：{'，'.join(pairs)}" if pairs else "")


def _xlsx_fill(ws, cells):
    """逐格写值；落在合并格里的不硬写（写了也看不见），如实说。返回 (写进去的格数, 回执说明)。"""
    from openpyxl.cell.cell import MergedCell

    put, skipped = 0, []
    for r, c, v in cells:
        cell = ws.cell(row=r, column=c)
        if isinstance(cell, MergedCell):
            skipped.append(cell.coordinate)
            continue
        cell.value = v
        put += 1
    return put, (f"；{'、'.join(skipped[:5])} 在合并格里，没单独写" if skipped else "")


def _xlsx_regrid(ws, axis, at, delta, do):
    """插 / 删行列时让合并区跟着挪（openpyxl 自己不挪：插列后标题条还停在原宽度、删行后跨过它的合并错位·2026-09-26）：
    先记下全部合并区并拆开，做完插删再按新位置合回去——插入点之后的整体挪、跨过插入点的撑宽、删到的缩窄，缩到只剩一格就不再合并。"""
    boxes = [(r.min_row, r.min_col, r.max_row, r.max_col) for r in ws.merged_cells.ranges]
    for r1, c1, r2, c2 in boxes:
        ws.unmerge_cells(start_row=r1, start_column=c1, end_row=r2, end_column=c2)
    do()
    for r1, c1, r2, c2 in boxes:
        lo, hi = (c1, c2) if axis == "col" else (r1, r2)
        if delta > 0:
            if lo >= at:
                lo, hi = lo + delta, hi + delta
            elif hi >= at:
                hi += delta
        elif lo > at:
            lo, hi = lo - 1, hi - 1
        elif hi >= at:
            hi -= 1
        if hi < lo:
            continue
        box = (r1, lo, r2, hi) if axis == "col" else (lo, c1, hi, c2)
        if (box[0], box[1]) != (box[2], box[3]):
            ws.merge_cells(start_row=box[0], start_column=box[1], end_row=box[2], end_column=box[3])


def edit_xlsx(raw: bytes, operations: list) -> dict:
    """xlsx 就地编辑（保其余单元格/样式）：
      set_cell     {sheet, cell:'B2', value}          —— 改一个单元格值
      replace_text {sheet?, find, text}               —— 把匹配单元格的文本换掉（全表须唯一命中；不给 sheet 则全簿搜）
      insert_row   {sheet, at:int(1基), values?:[...]} —— 在第 at 行前插入一行
      delete_row   {sheet, at:int}                    —— 删第 at 行
      insert_col   {sheet, at, values?:[...], start_row?} —— 在第 at 列前插入一列（at 写数字或列字母如 'B'；values 从 start_row 往下填，
                                                     没给时跳过表头之上的合并标题条、从表头行起填）
      delete_col   {sheet, at}                         —— 删第 at 列（同上）
    行号 at 也认数字字符串与坐标（"5" / "A5"）。
    """
    import openpyxl
    from openpyxl.utils import column_index_from_string, get_column_letter
    from openpyxl.utils.cell import coordinate_from_string

    # —— 含图表/绘图/透视表的表：只改格时先走底层 zip 手术，把它们原样保住
    #    （整表重存不保图表——悄悄丢了还报「已完成」不诚实；退回重存时也必须如实报）——
    assets = _xlsx_has_assets(raw)
    _chartish = assets["charts"] + assets["drawings"] + assets["pivots"]
    sheet_notes = set()  # 只有一张表、sheet 名对不上时按它改的说明（F-08）
    if _chartish:
        _all = [e for e in (operations or [])]
        # C1-D：可走手术的 op 从两种扩到四种——尾部 insert_row / delete_row 也进来。
        # 「尾部」与「有没有引用够到那一行」由 _xlsx_zip_surgery 自己判，判不下来它就 return None 退回，
        # 这里只负责别把它够不着的 op（列的增删等）交过去。
        _ok_kinds = ("set_cell", "replace_text", "insert_row", "delete_row")
        _cellish = [e for e in _all if isinstance(e, dict) and _op_kind(e) in _ok_kinds]
        if _cellish and len(_cellish) == len(_all):
            _r = _xlsx_zip_surgery(raw, _cellish, sheet_notes)
            if _r is not None:
                _out, _ap, _fa = _r
                _rowish = any(_op_kind(e) in ("insert_row", "delete_row") for e in _cellish)
                _note = f"（这份表含 {_xlsx_assets_label(assets)}——已走底层手术，它们原样保住）"
                if _rowish:
                    _note += ("（行的增删也走了底层手术；注意**新增的行不会自动进图表/透视表的数据范围**——"
                              "要把它算进去，请在表格软件里把图表的数据区往下拉一行）")
                return {"ok": bool(_ap) and not _fa, "out": _out, "applied": _ap, "failed": _fa,
                        "note": _note + _sheet_note(sheet_notes)}
            # 手术遇到拿不准的形态 → 整拨退回下面的 openpyxl 照做（op 绝不因此失败）

    wb = openpyxl.load_workbook(io.BytesIO(raw))  # 不 read_only：要写回
    applied, failed = [], []

    def _ws(name):
        return _pick_ws(wb, name, sheet_notes)

    for e in (operations or []):
        if not isinstance(e, dict):
            failed.append("非法 op"); continue
        kind = _op_kind(e)
        try:
            if kind == "set_cell":
                ws = _ws(e.get("sheet"))
                if ws is None:
                    failed.append(_sheet_miss("set_cell", e.get("sheet"), wb.sheetnames)); continue
                v, how = _cell_value_for_write(e.get("value"), bool(e.get("as_text")))
                ws[e.get("cell")] = v
                applied.append(_set_cell_label(ws.title, str(e.get("cell") or "").strip().upper(), v, how, ws[e.get("cell")].number_format))
            elif kind == "replace_text":
                find, repl = str(e.get("find") or ""), e.get("text")
                if "text" not in e:
                    failed.append("replace_text 缺 text（要换成什么没给——绝不当删除处理·防误删内容）"); continue
                targets = [wb[e["sheet"]]] if e.get("sheet") in wb.sheetnames else wb.worksheets
                hits = []
                for ws in targets:
                    for row in ws.iter_rows():
                        for c in row:
                            if c.value is not None and find and find in str(c.value):
                                hits.append(c)
                if len(hits) != 1:
                    _row_like = "｜" in find or "\t" in find
                    failed.append(f"replace_text 命中 {len(hits)} 格（须唯一）：{find[:30]}" + (
                        "（find 只在单个格子里找：读回里一整行「R 行号｜…｜…」的样子不能整段当 find——这一行要改就按格逐个 replace_text，或用 set_cell 按格子位置改）"
                        if (not hits and _row_like) else
                        _nearest_hint([str(c.value) for ws in targets for row in ws.iter_rows() for c in row if c.value is not None], find, "格") if not hits else ""))
                    continue
                c = hits[0]
                new_text = str(c.value).replace(find, "" if repl is None else str(repl))
                v, kept = _numeric_keep(c.value, new_text)
                c.value = v  # 数字格式（#,##0 等）是样式属性，赋值不动它——原格式一并保住
                applied.append(f"替换 1 格（{c.parent.title}!{c.coordinate}{'·保持数值类型' if kept else ''}）")
            elif kind in ("insert_row", "delete_row", "insert_col", "delete_col"):
                ws = _ws(e.get("sheet"))
                if ws is None:
                    failed.append(_sheet_miss(kind, e.get("sheet"), wb.sheetnames)); continue
                at = _col_at(e.get("at")) if kind in ("insert_col", "delete_col") else _row_at(e.get("at"))
                where = f"工作表「{ws.title}」"
                if kind == "insert_row":
                    _xlsx_regrid(ws, "row", at, 1, lambda: ws.insert_rows(at))  # 合并区跟着挪（openpyxl 自己不挪）
                    vals = e.get("values") or []
                    put, skipped = _xlsx_fill(ws, [(at, j, v) for j, v in enumerate(vals, 1)])
                    applied.append(f"insert_row@{at}（{where}" + (f"，填了 {put} 格：A{at}:{get_column_letter(len(vals))}{at}" if put else "，空行") + skipped + "）")
                elif kind == "delete_row":
                    gone = _xlsx_line_preview(ws[at]) if at <= (ws.max_row or 0) else ""
                    _xlsx_regrid(ws, "row", at, -1, lambda: ws.delete_rows(at))
                    applied.append(f"delete_row@{at}（{where}，删掉的这一行是：{gone or '空行'}）")
                elif kind == "insert_col":
                    vals = e.get("values") or []
                    start, why = _xlsx_col_start(ws, e.get("start_row"), vals)  # 表头之上的合并标题条不填（先认，再插列）
                    last = _xlsx_last_row(ws)
                    _xlsx_regrid(ws, "col", at, 1, lambda: ws.insert_cols(at))
                    put, skipped = _xlsx_fill(ws, [(start + i, at, v) for i, v in enumerate(vals)])
                    L = get_column_letter(at)
                    check = _xlsx_col_check(ws, at, start, len(vals), last) if vals else ""
                    applied.append(f"insert_col@{L}（{where}" + (f"，填了 {put} 格：{L}{start}:{L}{start + len(vals) - 1}" if vals else "，空列") + why + skipped + check + "）")
                else:
                    head = _xlsx_col_start(ws, None)[0]
                    gone = ws.cell(row=head, column=at).value if head <= (ws.max_row or 0) else None
                    _xlsx_regrid(ws, "col", at, -1, lambda: ws.delete_cols(at))
                    applied.append(f"delete_col@{get_column_letter(at)}（{where}" + (f"，删掉的这一列表头是：{str(gone)[:30]}" if gone not in (None, "") else "") + "）")
            else:
                failed.append(_unsupported(kind, "xlsx"))
        except Exception as ex:  # noqa: BLE001 单条 op 失败只记、不连累其余
            failed.append(f"{kind} 出错：{ex}")

    buf = io.BytesIO(); wb.save(buf); wb.close()
    out = {"ok": bool(applied) and not failed, "out": buf.getvalue(), "applied": applied, "failed": failed}
    if _chartish:
        # 走到这里＝这一单必须整表重存（有插入/删除行列，或手术拿不准退了回来）。
        # **不凭「表格库一般不保图表」这种想当然下结论**：拿产出的字节重新盘一次点，
        # 真丢了才说丢、还在就说还在——两个方向都不许说谎，并且都给出保得住的替代路径。
        _after = _xlsx_has_assets(out["out"])
        _gone = {k: assets.get(k, 0) - _after.get(k, 0)
                 for k in ("charts", "pivots", "images") if assets.get(k, 0) - _after.get(k, 0) > 0}
        _alt = ("既要改内容又要原样保住它们，请只用 set_cell / replace_text（这条路走底层 zip 手术、"
                "图表分毫不动），插入/删除行列则在表格软件里手工做；原件可从「版本备份」子夹回退。")
        if _gone:
            out["note"] = ("如实说明：本次为把改动写进去走了整表重存，" + _xlsx_assets_label(_gone) +
                           "已随之丢失。" + _alt)
        else:
            out["note"] = (f"如实说明：这份表含 {_xlsx_assets_label(assets)}，本次走的是整表重存——"
                           f"重存后已复核：它们都还在，但图表的部分高级格式/设置可能被简化。" + _alt)
    if sheet_notes:
        out["note"] = (out.get("note") or "") + _sheet_note(sheet_notes)
    return out


def _pptx_shape_label(sh, k: int) -> str:
    """回执里说是哪个框：标题占位框说「的标题」，其余说这一页的第几个文本框。"""
    try:
        if sh.is_placeholder and int(sh.placeholder_format.type) in (1, 3):  # 标题 / 居中标题
            return "的标题"
    except Exception:  # noqa: BLE001 认不出就按序号说
        pass
    return "第 %d 个文本框" % k


def edit_pptx(raw: bytes, operations: list) -> dict:
    """pptx 就地编辑（保样式·复用 pptwrite 的逐段保格式写回）：
      replace_text {find, text[, page]} —— docs-ppt-16 起为**框内子串**替换（find 定位框、只换命中的子串，该段首 run 样式保留、其余段不动）；
                                    page＝只在第几页找（好几页都有同一句时用，如目录页和正文页的同一个标题）
      replace_frame {find, text}  —— 整框文字换成 text（docs-ppt-16 前 replace_text 的旧行为，显式保留、能力不减）
      delete_slide {page:int(1基)} —— 删掉第 page 页
      insert_slide {after:int(1基, 0=开头), layout?:int} —— 在某页后插入一张空白页"""
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE
    from .pptwrite import _replace_text_frame_keep_format, _replace_substring_in_frame, _iter_shapes

    prs = Presentation(io.BytesIO(raw))
    slides = list(prs.slides)
    applied, failed = [], []

    for e in (operations or []):
        if not isinstance(e, dict):
            failed.append("非法 op"); continue
        kind = _op_kind(e)
        if kind in ("replace_text", "replace_frame"):
            find, repl = str(e.get("find") or ""), str(e.get("text") or "")
            if not find:
                failed.append("replace_text 缺 find"); continue
            if "text" not in e:
                failed.append("replace_text 缺 text（要换成什么没给——绝不当删除处理·防误删内容）"); continue
            pg = e.get("page")
            if pg is not None and str(pg).strip() != "":
                try:
                    pg = int(pg)
                except (TypeError, ValueError):
                    failed.append(f"replace_text 的 page 不是页码：{pg}"); continue
                if not 1 <= pg <= len(slides):
                    failed.append(f"replace_text 的 page 越界：{pg}（共 {len(slides)} 页）"); continue
            else:
                pg = None
            every = []  # 全篇命中的 (框, 第几页, 哪个框)——多处对上时写明在哪（2026-09-28 本机自检 F-09）
            for _pi, sl in enumerate(slides, 1):
                _k = 0
                for sh in _iter_shapes(sl.shapes):
                    if getattr(sh, "has_text_frame", False) and sh.has_text_frame:
                        _k += 1
                        if find in sh.text_frame.text:
                            every.append((sh, _pi, _pptx_shape_label(sh, _k)))
            picked = [x for x in every if pg is None or x[1] == pg]
            hits, pages = [x[0] for x in picked], [x[1] for x in picked]
            if len(hits) != 1:
                _cross = "（find 里有换行、跨了文本框或段：拆成几条、每条只改一处）" if (not hits and "\n" in find.strip()) else ""
                _at = "、".join("第 %d 页%s" % (p, lab) for _s, p, lab in (picked or every)[:6])
                if pg is not None and not hits and every:
                    failed.append(f"replace_text：第 {pg} 页没有「{find[:30]}」——在{_at}"); continue
                _more = ""
                if len(hits) > 1:
                    _more = "——在" + _at + ("；加 page（页码）只改其中一页" if len(set(pages)) > 1 else "；同一页里好几个框都有，多带几个字")
                failed.append(f"replace_text 命中 {len(hits)} 个文本框（须唯一）：{find[:30]}{_cross}{_more}" + (_nearest_hint([sh.text_frame.text for sl in slides for sh in _iter_shapes(sl.shapes) if getattr(sh, "has_text_frame", False) and sh.has_text_frame], find.strip().split("\n")[0], "个文本框") if not hits else "")); continue
            try:
                if kind == "replace_frame":
                    # 整框替换（docs-ppt-16：原 replace_text 的行为保留为这个显式别名——能力不减）
                    _replace_text_frame_keep_format(hits[0].text_frame, repl)
                    applied.append("replace_frame（第 %d 页）" % pages[0])
                else:
                    # ★docs-ppt-16：子串替换——「2024 年计划\n第二段」find=2024 → 只换 2024，其余段不动、首 run 样式保留
                    _replace_substring_in_frame(hits[0].text_frame, find, repl)
                    applied.append("replace_text（第 %d 页）" % pages[0])  # 写明改在第几页（本机自检 F-13）
            except Exception as ex:  # noqa: BLE001
                failed.append(f"replace_text 写回失败：{ex}")
        elif kind == "delete_slide":
            try:
                pg = int(e.get("page")) - 1
            except Exception:  # noqa: BLE001
                failed.append("delete_slide 的 page 非数字"); continue
            if pg < 0 or pg >= len(slides):
                failed.append(f"delete_slide 页越界：{e.get('page')}"); continue
            sldIdLst = prs.slides._sldIdLst
            id_elems = list(sldIdLst)
            target_el = id_elems[pg]
            rId = getattr(target_el, "rId", None) or target_el.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id")
            sldIdLst.remove(target_el)
            if rId:
                try:
                    prs.part.drop_rel(rId)
                except Exception:  # noqa: BLE001
                    pass
            applied.append(f"delete_slide@{pg + 1}")
            slides = list(prs.slides)  # 刷新
        elif kind == "insert_slide":
            try:
                after = int(e.get("after", len(slides)))
            except Exception:  # noqa: BLE001
                after = len(slides)
            layout_idx = int(e.get("layout", 6)) if str(e.get("layout", "")).strip() != "" else 6
            layout_idx = max(0, min(layout_idx, len(prs.slide_layouts) - 1))
            prs.slides.add_slide(prs.slide_layouts[layout_idx])  # 追加到末尾
            # 移到 after 位置之后
            sldIdLst = prs.slides._sldIdLst
            ids = list(sldIdLst)
            new_id = ids[-1]
            sldIdLst.remove(new_id)
            insert_pos = min(max(after, 0), len(list(sldIdLst)))
            sldIdLst.insert(insert_pos, new_id)
            applied.append(f"insert_slide@{after}")
            slides = list(prs.slides)
        else:
            failed.append(_unsupported(kind, "pptx"))

    buf = io.BytesIO(); prs.save(buf)
    return {"ok": bool(applied) and not failed, "out": buf.getvalue(), "applied": applied, "failed": failed}


def edit_pdf(raw: bytes, operations: list) -> dict:
    """pdf 就地编辑（保版面·复用 pdftranslate 的净室管线：抽 span→抹文字层→reportlab 写回，绝不碰 fitz）：
      replace_text {find, text}  —— 把 PDF 文字里的 find 换成 text（span 级·可多处一起改）
      delete_page  {page:int(1基)} / insert_page {after:int(1基,0=开头)}  —— 增删页（pypdf）
    改文字的实现：把所有 replace_text 汇成一张替换表，注入 translate_pdf_inplace 的 translate_batch——
    命中就替换、没命中原样返回（绝不丢字）。扫描页/无文字层：如实标记、不假装改。"""
    from .pdftranslate import translate_pdf_inplace

    repl_map = {}
    page_ops = []
    applied, failed = [], []
    for e in (operations or []):
        if not isinstance(e, dict):
            failed.append("非法 op"); continue
        kind = _op_kind(e)
        if kind == "replace_text":
            find = str(e.get("find") or "")
            if not find:
                failed.append("replace_text 缺 find"); continue
            if "text" not in e:
                failed.append("replace_text 缺 text（要换成什么没给——绝不当删除处理·防误删内容）"); continue
            repl_map[find] = str(e.get("text") or "")
        elif kind in ("delete_page", "insert_page"):
            page_ops.append(e)
        else:
            failed.append(_unsupported(kind, "pdf"))

    out = raw
    # ① 文字替换：走 translate_pdf_inplace，注入「查表替换」批函数
    if repl_map:
        def _batch(texts):
            res = []
            for t in texts:
                nt = t
                for k, v in repl_map.items():
                    if k in nt:
                        nt = nt.replace(k, v)
                res.append(nt if nt != t else "")  # 返回空＝该 span 不变（保留原文，绝不丢字）
            return res
        try:
            out, stats = translate_pdf_inplace(out, _batch)
            if stats.get("translated", 0) > 0:
                applied.append(f"replace_text（改了 {stats['translated']} 处）")
            else:
                failed.append("replace_text 未命中任何文字（可能是扫描件/无文字层，或 find 不在正文）")
        except Exception as ex:  # noqa: BLE001
            failed.append(f"replace_text 失败：{ex}")

    # ② 增删页：pypdf
    if page_ops:
        try:
            from pypdf import PdfReader, PdfWriter
            reader = PdfReader(io.BytesIO(out)); writer = PdfWriter()
            n = len(reader.pages)
            drop = set()
            inserts = []  # (after_index, blank_page)
            for e in page_ops:
                if _op_kind(e) == "delete_page":
                    pg = int(e.get("page")) - 1
                    if 0 <= pg < n:
                        drop.add(pg)
                        applied.append(f"delete_page@{pg + 1}")
                    else:
                        failed.append(f"delete_page 越界：{e.get('page')}")
                else:  # insert_page：插入一张与首页同尺寸的空白页
                    after = int(e.get("after", n))
                    inserts.append(after)
            for i in range(n):
                if i not in drop:
                    writer.add_page(reader.pages[i])
            # ★docs-ppt-15（2026-09-12 审查发现）：原先 add_blank_page 永远追加到末尾、after 被忽略——
            #   改按升序 insert_blank_page 到目标位（after 是 1 基「在第几页之后」，0=开头；升序插入让前面的落位不被后面的挤偏）。
            for after in sorted(inserts):
                w = float(reader.pages[0].mediabox.width) if n else 595
                h = float(reader.pages[0].mediabox.height) if n else 842
                idx = max(0, min(after, len(writer.pages)))  # 钳到 [0,当前页数]（越界不炸、钳到末尾/开头）
                writer.insert_blank_page(width=w, height=h, index=idx)
                applied.append(f"insert_page@{after}")
            b = io.BytesIO(); writer.write(b); out = b.getvalue()
        except Exception as ex:  # noqa: BLE001
            failed.append(f"增删页失败：{ex}")

    return {"ok": bool(applied) and not failed, "out": out, "applied": applied, "failed": failed}


# ————————————————————— 分发 —————————————————————
_BIN_EDITORS = {"docx": edit_docx, "xlsx": edit_xlsx, "pptx": edit_pptx, "pdf": edit_pdf}


def apply_surgical(raw_or_text, ext: str, operations: list) -> dict:
    """按扩展名分发到对应就地编辑器。docx/xlsx/pptx/pdf 收/回 bytes；md/txt 收/回 str。
    不支持的扩展返回 ok=False + 说明（由调用方友好告知）。"""
    ext = (ext or "").lower().lstrip(".")
    operations = [_normalize_op(e) for e in (operations or [])]  # AI 的常见写法先认出来（意图明确的才认）
    if ext in ("md", "markdown", "txt", "text"):
        res = edit_text(raw_or_text if isinstance(raw_or_text, str) else raw_or_text.decode("utf-8", "replace"), operations)
        keys = _unknown_keys_note(operations, "text")
    else:
        fn = _BIN_EDITORS.get(ext)
        if not fn:
            return {"ok": False, "out": raw_or_text, "applied": [], "failed": [f"就地编辑不支持这种格式：{ext}"]}
        res = fn(raw_or_text, operations)
        keys = _unknown_keys_note(operations, ext)
    if keys:
        res["keys_note"] = keys  # 认不出的参数：成没成都说（没生效时往往正是它被忽略了）
    return res
