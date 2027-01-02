# -*- coding: utf-8 -*-
"""文件写/编/删族（2026-08-23 从 tools.py 等价拆出·方案 4.10/7.7 第十一族）：
write_file（新建/覆盖·原字节备份·外部改动闸·编码保真）/ edit_file（唯一命中铁律·old-new/at_lines 双形态·行编辑）/
edit_document（docx/xlsx/pptx/pdf/md/txt 六格式就地精修·小改保样式大改重生成·缺 text 守卫防误删）/
copy_file / delete_file（删前进回收站·覆盖前备份）。★ 状态口径：本轮改动台账 _FILES_CHANGED_TURN、
编程计划 _CODING_PLAN、备份路径/轮转/外部改动闸（coding_workbench）与文件状态登记等可变全局/跨族缝
全留 tools.py 一处，族内经 `_t.`（from . import tools）运行期读写（测试 mock 钉 tools.X 同样穿透）。
tools.py 尾部原样再导出（注册表面不变）。
"""
import bisect
import functools
import json
import os
import re
import time
from pathlib import Path

from . import cmdrules  # 要害目录判定（与命令那道闸同一把尺）
from . import fsafety  # noqa: F401  路径安全护栏（受管根锚定/三类红线/灾难识别——写侧同一安全闸）
from .pathfold import fold, inside, same_place  # 路径是不是同一个地方（不受大小写、怪字符影响）
from . import tools as _t  # 运行期读 tools 的可变全局/共享函数（见模块 docstring）


def _leads_same_name(verb):
    """写 / 改文件与改文档的外壳（2026-09-28 云端自检 F-001）：只写了文件名、工作区里却不止一份同名文件时，回执第一行写明
    这次动的是哪一份、另外还有哪几份（说明本身在 fileread._same_name_note，读文件同一处）。成败都说——改错了份往往正是失败的原因。
    改的时候根目录没有这个文件、工作区里恰好一份同名且是本对话产出登记在案的（save_to 存进了子文件夹）→ 直接改那份、第一行写明
    （2026-09-28 本机自检 F-03：出成品后按名字接着改是最常见的连招，原先每次多一轮）。写是新建语义：照旧建在给的位置、说清另有同名的在哪。
    functools.wraps 留着原函数，说明书口径审计照旧看得到函数里读的每个参数。"""
    def deco(fn):
        @functools.wraps(fn)
        def run(args):
            p = str(args.get("path") or "").strip() if isinstance(args, dict) else ""
            existed, alt = None, ""
            if p:
                try:
                    existed = (fsafety.managed_root() / p).exists()
                    alt = _t._same_name_saved_output(p) if (verb == "改" and not existed) else ""
                except Exception:  # noqa: BLE001 查不动就照原样走
                    existed, alt = None, ""
            if alt:
                out = fn(dict(args, path=alt))
                return _t._lead_note(out, "（根目录没有「%s」，按名字找到了本对话产出的「%s」——%s的就是它。）" % (p, alt, verb))
            out = fn(args)
            if not p or isinstance(out, (fsafety.FileRefusal, fsafety.FileFailure)):
                return out
            try:
                note = _t._same_name_note(p, fsafety.managed_root() / p, verb, created=(verb == "写" and existed is False))
            except Exception:  # noqa: BLE001 说明失败绝不影响写改本身
                note = ""
            return _t._lead_note(out, note)

        return run

    return deco


@_leads_same_name("写")
def tool_write_file(args):
    """在本机写文本文件（新建或覆盖）。**路径可绝对可相对**：绝对路径＝存到本机任意位置（桌面、任意盘、任意文件夹都行），相对路径＝落在受管工作目录。**硬护栏（fsafety）永远只拦这三类**：密钥/凭据等敏感资料、系统目录与程序安装目录、产品自身代码——绝写不到那儿。
    风险分级交模型判断（用户定调"AI 识别风险、没风险就自动执行"）：工作目录里新建/整理这类无风险的直接写；
    **你自己生成/整理的产出文件（成稿、草稿、刚做好的整理稿、刚生成的文档等）随时任意改/覆盖/重做、不用先问**——那是你自己的产出、不是用户的原件；
    只有会覆盖用户的重要原件、或拿不准影响大的，才先征得用户同意再写。返回里会注明是"新建"还是"覆盖"，便于复核。"""
    path = (args.get("path") or "").strip()
    content = args.get("content")
    content = "" if content is None else (content if isinstance(content, str) else str(content))
    append = bool(args.get("append"))  # 续写模式：超长文/成稿一段段滚动追加到末尾，之前写过的不用再重发（不限字数的关键）
    try:
        full = fsafety.resolve_in_root(path)  # 硬护栏：越界 / 敏感 → 直接拒（人话）
    except fsafety.SafetyError as e:
        return fsafety.FileRefusal(str(e))
    if full.exists() and full.is_dir():
        return fsafety.FileRefusal(f"这是个文件夹、不能当文件写：{path}")
    # ③ 外部改动防误盖（用户 2026-07-30）：这文件 AI 上次读过之后被外部（用户手动/别的程序）改过 →
    #    先拦下让重读，绝不悄悄盖掉别人的新改动；重读会刷新状态、之后再写自然放行。续写(append)不覆盖原文、不拦。
    if not append and _t._file_touched_externally(full):
        return fsafety.FileRefusal(
            f"先别写：「{full.name}」在你上次读过之后被外部改动过（修改时间/大小变了）——为避免把你或别的程序刚改的内容"
            "覆盖掉，请先用 read_file 重读一遍它（看过最新内容后再写就放行）；若确认要覆盖，重读后照写即可。"
        )
    # 解析后的**绝对路径**：写完回执里给出它——相对路径会落进受管工作目录（网页对话是会话私有目录、藏在应用数据区），
    # 只回「整理稿.md」用户根本找不到；给绝对路径，用户能直接定位、模型也能据此做后续操作（看得见 AI 把文件落到了哪）。
    loc = str(full)
    existed = full.exists()
    old_text = None
    if existed and not append:  # 覆盖前先把原文留一眼，防"用更短的新内容把已有成稿冲短了"（绝不丢产出）
        try:
            if full.stat().st_size <= 50 * 1024 * 1024:
                old_text = full.read_text(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            old_text = None
    # 三十一轮·防「整体重写丢内容」闸（用户 2026-08-03 继续优化）：编程任务里用 write_file 整体覆盖
    #   ≥8KB 的已有文件、且新内容不到原文 60%——十有八九是「改局部却整体重写」，写着写着把半个项目写没了
    #   （有备份能还原，但防在源头）。拦下指路 edit_file 精准补丁；确属有意整体重做 → allow_rewrite=true 显式放行。
    if (existed and not append and old_text and len(old_text) >= 8192
            and len(content) < len(old_text) * 0.6 and not args.get("allow_rewrite")
            and _t._CODING_PLAN and any(s["status"] in ("doing", "pending") for s in _t._CODING_PLAN)):
        return fsafety.FileRefusal(
            f"先别整体重写：「{full.name}」原文约 {len(old_text)} 字，你给的新内容只有 {len(content)} 字"
            f"（{int(len(content) * 100 / max(1, len(old_text)))}%）——改局部却整体重写极易把没抄到的部分写丢。"
            "若是改局部：请用 edit_file（at_lines=行号段 / symbol=函数名 / edits 批量一次多处）精准打补丁；"
            "若确属有意整体重做（重新设计），把 allow_rewrite=true 带上再写（原文仍会留「版本备份」可还原）。"
        )
    # 覆盖前必留「.覆盖前备份」（用户 2026-07-30「编程改错了能一键撤销」）：原本只在 shrink（变短≥20%）时留——
    #   绝大多数改动不留、改错没法还原。改成覆盖前必留（不分大小、与 edit_file 同一铁律），备份失败不阻断但如实告知。
    bak = _t._backup_path(full) if (existed and not append) else None
    if bak is not None:
        try:
            bak.parent.mkdir(parents=True, exist_ok=True)  # 「版本备份」子夹 lazy 建
            _t._rotate_backup(bak)  # 三代备份链：旧备份先往下挪一代（.1/.2），最老丢弃
            raw_old = full.read_bytes()
            with open(bak, "wb") as bf:
                bf.write(raw_old)  # 原始字节原样备份（保留原编码·GBK 文件也不被 UTF-8 重写毁）
        except Exception:  # noqa: BLE001
            bak = None  # 备份失败不阻断（但如实告知用户没备份可还原）
    # 续写防重（断点续做的护栏）：重试/接力时模型常把「已经写过的」整段又发一遍——别傻傻再追加一遍，
    # 那会把成稿撑出重复段、字数虚高（露馅、灌垃圾、犯红线）。只认「一字不差」的精确重叠，绝不误伤正常续写。
    eff = content        # 实际落盘要追加的内容（默认就是 content 本身）
    prev = None          # 续写前的成稿原文（用于精确去重；正常路径只在这读一次）
    dedup_note = ""
    if append and existed and content and len(content.strip()) >= 40:
        try:
            if full.stat().st_size <= 50 * 1024 * 1024:
                prev = full.read_text(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            prev = None
        if prev:
            if prev.endswith(content):        # 这段正好是成稿末尾那一段、被原样重发 → 整段跳过、不重复追加
                eff = ""
                dedup_note = "（这段和成稿末尾一字不差、之前已写进去了，已自动跳过、没有重复追加）"
            elif content.startswith(prev):     # 重发了「整份已有成稿＋一小截新增」→ 只接上真正新增的那一截
                eff = content[len(prev):]
                dedup_note = f"（已认出你把前面写好的 {len(prev)} 字又重发了一遍，自动只接上后面新增的 {len(eff)} 字、没有重复）"
    try:
        full.parent.mkdir(parents=True, exist_ok=True)
        if append:
            # 末尾追加：newline="" 保证只写你给的字、不在 Windows 上把 \n 变 \r\n（§9 纯 LF）；文件不存在会自动新建。
            with open(full, "a", encoding="utf-8", newline="") as f:
                f.write(eff)
        else:
            # 覆盖前备份已在上面写完（覆盖前必留·与 edit_file 同一铁律）——不再按 shrink 判断。
            # newline="" 写"恰好你给的字"：绝不在 Windows 上把 \n 偷偷翻成 \r\n（§9 纯 LF），也免内容里已有的 \r\n 被二次翻成 \r\r\n；
            # 与上面 append 分支同口径——否则"覆盖出 CRLF、续写出 LF"自相矛盾，会把同一份文件写成混合行尾。(#257)
            with open(full, "w", encoding="utf-8", newline="") as f:
                f.write(content)
    except Exception as e:  # noqa: BLE001
        return fsafety.FileFailure(f"写入失败：{path}（{e}）")
    _t._note_file_state(full)  # ③ 写完即刷新基准：下一次再写与自己这次落盘比对，绝不误拦自己
    if append:
        total_chars = None
        try:
            if full.stat().st_size <= 50 * 1024 * 1024:  # 有界读：成稿一般几十万字(~MB级)，超大才退回按字节报
                total_chars = len(full.read_text(encoding="utf-8", errors="replace"))
        except Exception:  # noqa: BLE001
            total_chars = None
        head = "已新建并续写" if not existed else "已在末尾续写"
        if total_chars is not None:
            grew = f"成稿已累计约 {total_chars} 字"
        else:
            try:
                grew = f"文件现约 {full.stat().st_size} 字节"
            except OSError:
                grew = "文件已写入"
        return (
            f"{head}「{loc}」：本段追加 {len(eff)} 字{dedup_note}（之前写过的内容**无需再重发**，接着往下写即可）；"
            f"{grew}，UTF-8。"
        )
    if existed and not append:
        # 覆盖前已留备份（与 edit_file 同一铁律）——返回值里如实告知用户有可还原的备份。
        bak_note = f"（原内容已留一份到「{bak.parent.name}/{bak.name}」、改错可一键还原）" if bak else "（备份失败、这次没留备份）"
        shrink_warn = ""
        if old_text is not None and len(old_text) >= 2000 and len(content) < len(old_text) * 0.8 and args.get("allow_rewrite"):
            # 明说了是有意整体重写（allow_rewrite=true）：不再劝改用追加，只交代原文在哪（2026-09-27 本机自检 F-18：照样警告＝噪声）
            shrink_warn = f"已按你的意思整体重写（原文件 {len(old_text)} 字、这次写了 {len(content)} 字），原文留在上面那份版本备份里。"
        elif old_text is not None and len(old_text) >= 2000 and len(content) < len(old_text) * 0.8:
            shrink_warn = (
                f"注意：原文件有 {len(old_text)} 字、这次只写了 {len(content)} 字——把它覆盖短了。"
                "如果你是想把陆续整理的内容拼成一份越来越长的成稿（比如把整个文件夹分批整理成 10 万字长文），"
                "请别每次覆盖、改用 append=true 接着往末尾续写：覆盖会把前面写好的整段冲掉、字数自然越写越少、永远涨不上去。"
            )
        missing = _t._missing_refs_any(full, content)
        miss_note = (
            " ⚠️ 引用体检：这个网页引用了 **不存在** 的本地文件：" + _t._miss_with_hints(missing) +
            "——用户打开会裂图/404。请把这些素材补齐（生成/复制到对应位置），或改成真实存在的路径。"
            + _t._assets_manifest()  # 把现有素材清单一起给（照着真实文件名改引用，别再编造·用户 2026-08-02）
        ) if missing else ""
        syn = _t._syntax_check_note(full)  # 写入即验：JS/PY 语法错当场报（别等收尾验证才发现）
        manifest = _t._assets_manifest() if loc.lower().endswith((".html", ".htm", ".js", ".ts", ".css", ".vue", ".jsx", ".tsx")) else ""
        return f"已覆盖写入「{loc}」（{len(content)} 字，UTF-8）{bak_note}{shrink_warn}{miss_note}{syn}{manifest}"
    miss2 = _t._missing_refs_any(full, content)
    miss_note2 = (
        " ⚠️ 引用体检：这个网页引用了 **不存在** 的本地文件：" + _t._miss_with_hints(miss2) +
        "——用户打开会裂图/404。请把素材补齐或改路径。"
    ) if miss2 else ""
    syn2 = _t._syntax_check_note(full)
    manifest2 = _t._assets_manifest() if loc.lower().endswith((".html", ".htm", ".js", ".ts", ".css", ".vue", ".jsx", ".tsx")) else ""
    return f"已新建并写入「{loc}」（{len(content)} 字，UTF-8）。{miss_note2}{syn2}{manifest2}"


def _detect_eol(text: str) -> str:
    return "\r\n" if "\r\n" in text else "\n"


def _match_eol(s: str, eol: str) -> str:
    norm = s.replace("\r\n", "\n")
    return norm.replace("\n", "\r\n") if eol == "\r\n" else norm


def _fuzzy_replace_once(text, old, new):
    """old 空白与缩进容错匹配：
    1) 精确匹配；
    2) CRLF/LF 行尾转换唯一匹配；
    3) 逐行去行尾空白唯一匹配（保留原文件未动行的原始换行符）；
    4) 多行代码块统一前导空格偏移唯一匹配（自动按原文件基准缩进调整 new）。
    返回 (替换后全文, 命中方式 'exact'|'crlf'|'rstrip'|'indent'|'')。"""
    if text.count(old) == 1:
        return text.replace(old, new, 1), "exact"
    eol = _detect_eol(text)
    if "\r\n" in text and "\n" in old and "\r\n" not in old:
        o2 = old.replace("\n", "\r\n")
        if text.count(o2) == 1:
            return text.replace(o2, _match_eol(new, "\r\n"), 1), "crlf"

    o_lf = old.replace("\r\n", "\n").replace("\r", "\n")
    n_lf = new.replace("\r\n", "\n").replace("\r", "\n")
    if o_lf.endswith("\n") and n_lf.endswith("\n") and len(o_lf) > 1:
        o_lf = o_lf[:-1]
        n_lf = n_lf[:-1]
    o_lines = o_lf.split("\n")
    raw_lines = text.splitlines(keepends=True)
    if not raw_lines or not o_lines or len(raw_lines) < len(o_lines):
        return text, ""
    stripped_raw = [ln.rstrip("\r\n") for ln in raw_lines]

    # 档位 3：逐行 rstrip 唯一匹配（修复 CRLF 文件混入 LF 行尾的问题）
    o_rstrip = [ln.rstrip() for ln in o_lines]
    if any(o_rstrip):
        r_hits = [
            i for i in range(len(stripped_raw) - len(o_rstrip) + 1)
            if [x.rstrip() for x in stripped_raw[i : i + len(o_rstrip)]] == o_rstrip
        ]
        if len(r_hits) == 1:
            idx = r_hits[0]
            end_idx = idx + len(o_rstrip)
            last_had_nl = raw_lines[end_idx - 1].endswith(("\n", "\r"))
            rep = _match_eol(n_lf, eol) + (eol if last_had_nl else "")
            return "".join(raw_lines[:idx]) + rep + "".join(raw_lines[end_idx:]), "rstrip"

    # 档位 4：多行代码块统一空格缩进偏移唯一匹配（至少 2 行且有效字符 ≥12，相对缩进结构须 100% 一致）
    non_blank_o = [ln for ln in o_lines if ln.strip()]
    if len(o_lines) >= 2 and len(non_blank_o) >= 1 and sum(len(ln.strip()) for ln in non_blank_o) >= 12:
        if not any(ln.startswith("\t") for ln in non_blank_o):
            o_min = min(len(ln) - len(ln.lstrip(" ")) for ln in non_blank_o)
            o_sig = [
                (len(ln) - len(ln.lstrip(" ")) - o_min, ln.strip()) if ln.strip() else (-1, "")
                for ln in o_lines
            ]
            ind_hits = []
            for i in range(len(stripped_raw) - len(o_lines) + 1):
                win = stripped_raw[i : i + len(o_lines)]
                win_nb = [w for w in win if w.strip()]
                if len(win_nb) != len(non_blank_o) or any(w.startswith("\t") for w in win_nb):
                    continue
                t_min = min(len(w) - len(w.lstrip(" ")) for w in win_nb)
                w_sig = [
                    (len(w) - len(w.lstrip(" ")) - t_min, w.strip()) if w.strip() else (-1, "")
                    for w in win
                ]
                if w_sig == o_sig:
                    ind_hits.append((i, t_min - o_min))
            if len(ind_hits) == 1:
                idx, delta = ind_hits[0]
                end_idx = idx + len(o_lines)
                last_had_nl = raw_lines[end_idx - 1].endswith(("\n", "\r"))
                shifted = []
                for nl in n_lf.split("\n"):
                    if not nl.strip():
                        shifted.append("")
                    else:
                        cur_sp = len(nl) - len(nl.lstrip(" "))
                        shifted.append(" " * max(0, cur_sp + delta) + nl.lstrip(" "))
                rep = _match_eol("\n".join(shifted), eol) + (eol if last_had_nl else "")
                return "".join(raw_lines[:idx]) + rep + "".join(raw_lines[end_idx:]), "indent"
    return text, ""


def _js_skip_atom(text: str, i: int) -> int:
    """若 i 落在字符串或注释起点，返回跳过后的下标；否则返回 i。"""
    n = len(text)
    ch = text[i]
    if ch == "/" and i + 1 < n:
        nxt = text[i + 1]
        if nxt == "/":
            j = text.find("\n", i + 2)
            return n if j < 0 else j + 1
        if nxt == "*":
            j = text.find("*/", i + 2)
            return n if j < 0 else j + 2
    if ch in ("'", '"', "`"):
        q = ch
        j = i + 1
        while j < n:
            c = text[j]
            if c == "\\":
                j += 2
                continue
            if c == q:
                return j + 1
            j += 1
        return n
    return i


def _js_scan_balanced(text: str, open_pos: int, open_ch: str, close_ch: str) -> int:
    """从 open_pos（指向 open_ch）起配平括号，跳过字符串与注释，返回闭合字符之后的下标；失配返回 -1。"""
    if open_pos < 0 or open_pos >= len(text) or text[open_pos] != open_ch:
        return -1
    depth = 0
    i = open_pos
    n = len(text)
    while i < n:
        ni = _js_skip_atom(text, i)
        if ni > i:
            i = ni
            continue
        ch = text[i]
        if ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    return -1


def _js_skip_ws_comments(text: str, i: int) -> int:
    n = len(text)
    while i < n:
        if text[i].isspace():
            i += 1
            continue
        if text[i] == "/" and i + 1 < n and text[i + 1] in ("/", "*"):
            i = _js_skip_atom(text, i)
            continue
        break
    return i


def _js_find_body_brace(text: str, after_sig_pos: int, has_open_paren: bool) -> int:
    """定位 JS/TS 函数、箭头函数或类的真正函数体 '{' 下标（跳过参数解构、TS 参数类型与返回类型对象字面量）。"""
    n = len(text)
    i = after_sig_pos
    if has_open_paren:
        end_paren = _js_scan_balanced(text, i, "(", ")")
        if end_paren < 0:
            return -1
        i = _js_skip_ws_comments(text, end_paren)
        if i < n and text[i : i + 2] == "=>":
            i = _js_skip_ws_comments(text, i + 2)
            return i if (i < n and text[i] == "{") else -1
        if i < n and text[i] == "{":
            return i
        if i < n and text[i] == ":":
            # 跳过 TypeScript 返回类型注解（含泛型 <...>、元组 [...]、函数类型 (...) 与内联对象类型 { ... }）
            i += 1
            angle = 0
            prev_tok = ":"
            while i < n:
                i = _js_skip_ws_comments(text, i)
                if i >= n:
                    return -1
                if angle == 0 and text[i : i + 2] == "=>":
                    if prev_tok in (")", ">", "]"):
                        # 函数返回类型 `(): () => void {` 中的 `=>`，继续扫返回值
                        i += 2
                        prev_tok = "=>"
                        continue
                    i = _js_skip_ws_comments(text, i + 2)
                    return i if (i < n and text[i] == "{") else -1
                ch = text[i]
                if ch in ("'", '"', "`"):
                    i = _js_skip_atom(text, i)
                    prev_tok = "lit"
                    continue
                if ch == "<":
                    angle += 1
                    i += 1
                    prev_tok = "<"
                    continue
                if ch == ">" and angle > 0:
                    angle -= 1
                    i += 1
                    prev_tok = ">"
                    continue
                if ch == "(":
                    ep = _js_scan_balanced(text, i, "(", ")")
                    if ep < 0:
                        return -1
                    i = ep
                    prev_tok = ")"
                    continue
                if ch == "[":
                    eb = _js_scan_balanced(text, i, "[", "]")
                    if eb < 0:
                        return -1
                    i = eb
                    prev_tok = "]"
                    continue
                if ch == "{":
                    if angle > 0 or prev_tok in (":", "|", "&", "?", ",", "=", "=>", "extends"):
                        ebrc = _js_scan_balanced(text, i, "{", "}")
                        if ebrc < 0:
                            return -1
                        i = ebrc
                        prev_tok = "}"
                        continue
                    return i
                if ch == ";":
                    return -1
                if ch.isalnum() or ch in ("_", "$"):
                    j = i + 1
                    while j < n and (text[j].isalnum() or text[j] in ("_", "$")):
                        j += 1
                    word = text[i:j]
                    prev_tok = "extends" if word in ("extends", "infer", "keyof", "typeof", "readonly", "is", "asserts") else "id"
                    i = j
                    continue
                prev_tok = ch
                i += 1
            return -1
        return -1

    # class / interface / 无括号单参数箭头函数
    angle = 0
    while i < n:
        ni = _js_skip_atom(text, i)
        if ni > i:
            i = ni
            continue
        ch = text[i]
        if ch == "<":
            angle += 1
        elif ch == ">" and angle > 0:
            angle -= 1
        elif ch == "{" and angle == 0:
            return i
        elif ch == ";" and angle == 0:
            return -1
        i += 1
    return -1


def _py_ast_symbol_extent(text: str, symbol: str):
    """用 Python AST 定位函数/类（含装饰器、支持 ClassName.method），重名多处命中返回 ambiguous。"""
    import ast as _ast

    lf_text = text.replace("\r\n", "\n")
    try:
        tree = _ast.parse(lf_text)
    except SyntaxError:
        return None
    want_cls, want_name = symbol.split(".", 1) if "." in symbol else (None, symbol)
    hits = []

    def _span(node):
        decs = getattr(node, "decorator_list", None) or []
        s_ln = min([node.lineno] + [d.lineno for d in decs if getattr(d, "lineno", None)])
        e_ln = getattr(node, "end_lineno", None) or node.lineno
        return s_ln, e_ln

    for node in tree.body:
        if isinstance(node, (_ast.FunctionDef, _ast.AsyncFunctionDef, _ast.ClassDef)):
            if want_cls is None and node.name == want_name:
                hits.append((node.name, *_span(node)))
        if isinstance(node, _ast.ClassDef) and (want_cls is None or node.name == want_cls):
            for sub in node.body:
                if isinstance(sub, (_ast.FunctionDef, _ast.AsyncFunctionDef, _ast.ClassDef)) and sub.name == want_name:
                    hits.append((f"{node.name}.{sub.name}", *_span(sub)))
    if not hits:
        return 0, -1, ""
    if len(hits) > 1:
        desc = "、".join(f"{q}（第 {s}-{e} 行）" for q, s, e in hits[:5])
        return 0, -1, f"ambiguous:{desc}"
    _, s_ln, e_ln = hits[0]
    raw_lines = text.splitlines(keepends=True)
    start_off = sum(len(x) for x in raw_lines[: s_ln - 1])
    end_off = sum(len(x) for x in raw_lines[:e_ln])
    while end_off > start_off and text[end_off - 1] in ("\r", "\n"):
        end_off -= 1
    return start_off, end_off, "ast"


def _symbol_extent_ex(text: str, symbol: str):
    """统一定位函数/类的起止偏移：(start, end, info)。
    info 为 ''（未找到）、'ambiguous:...'（同名多处）或命中说明。"""
    import re as _re

    cls_filter, sym_name = symbol.split(".", 1) if "." in symbol else (None, symbol)
    esc = _re.escape(sym_name)
    js_Control = {"if", "for", "while", "switch", "catch", "return", "with"}

    # 1. JS / TS 函数、箭头函数、类与类方法
    js_candidates = []
    if cls_filter is None:
        for m in _re.finditer(r"(?m)^([ \t]*)(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+" + esc + r"\s*(?:<[^>\n]*>)?\s*\(", text):
            js_candidates.append((m.start(), m.end() - 1, True))
        for m in _re.finditer(r"(?m)^([ \t]*)(?:export\s+)?(?:const|let|var)\s+" + esc + r"(?:\s*:[^=\n]+)?\s*=\s*(?:async\s*)?(?:function\s*\*?\s*(?:<[^>\n]*>)?\s*\(|\(|[A-Za-z_$][\w$]*\s*=>)", text):
            has_p = text[m.end() - 1] == "("
            js_candidates.append((m.start(), m.end() - 1 if has_p else m.end(), has_p))
        for m in _re.finditer(r"(?m)^([ \t]*)(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+" + esc + r"\b", text):
            js_candidates.append((m.start(), m.end(), False))
    if not js_candidates and sym_name not in js_Control:
        search_base = 0
        search_end = len(text)
        if cls_filter:
            cm = _re.search(r"(?m)^([ \t]*)(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+" + _re.escape(cls_filter) + r"\b", text)
            if cm:
                cb = _js_find_body_brace(text, cm.end(), False)
                ce = _js_scan_balanced(text, cb, "{", "}") if cb >= 0 else -1
                if cb >= 0 and ce > cb:
                    search_base, search_end = cb + 1, ce - 1
                else:
                    search_end = 0
            else:
                search_end = 0
        if search_end > search_base:
            sub_txt = text[search_base:search_end]
            for m in _re.finditer(
                r"(?m)^([ \t]+)(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*"
                + esc + r"\s*(?:<[^>\n]*>)?\s*\(",
                sub_txt,
            ):
                js_candidates.append((search_base + m.start(), search_base + m.end() - 1, True))

    if js_candidates:
        resolved = []
        for s_pos, sig_pos, has_p in js_candidates:
            b_pos = _js_find_body_brace(text, sig_pos, has_p)
            e_pos = _js_scan_balanced(text, b_pos, "{", "}") if b_pos >= 0 else -1
            if b_pos >= 0 and e_pos > s_pos:
                resolved.append((s_pos, e_pos))
        if len(resolved) > 1:
            lns = "、".join(f"第 {text[:s].count(chr(10)) + 1} 行" for s, _ in resolved[:5])
            return 0, -1, f"ambiguous:{lns}"
        if len(resolved) == 1:
            return resolved[0][0], resolved[0][1], "brace"

    # 2. Python AST 精准定位（支持装饰器与 ClassName.method）
    ast_res = _py_ast_symbol_extent(text, symbol)
    if ast_res is not None:
        s_off, e_off, tag = ast_res
        if tag.startswith("ambiguous:") or e_off > 0:
            return s_off, e_off, tag

    # 3. Python 语法未编过时的缩进兜底（跳过三引号多行字符串）
    if cls_filter is None:
        py_matches = list(_re.finditer(r"(?m)^([ \t]*)(?:async\s+)?(?:def|class)\s+" + esc + r"\s*[\(:]", text))
        if len(py_matches) > 1:
            lns = "、".join(f"第 {text[:m.start()].count(chr(10)) + 1} 行" for m in py_matches[:5])
            return 0, -1, f"ambiguous:{lns}"
        if len(py_matches) == 1:
            m = py_matches[0]
            indent = len(m.group(1))
            raw_lines = text.splitlines(keepends=True)
            start_line = text[: m.start()].count("\n")
            end_line = len(raw_lines)
            in_triple = None
            for j in range(start_line, len(raw_lines)):
                ln = raw_lines[j]
                k = 0
                while k < len(ln):
                    if in_triple:
                        idx_q = ln.find(in_triple, k)
                        if idx_q < 0:
                            break
                        in_triple = None
                        k = idx_q + 3
                    else:
                        if ln[k] == "#":
                            break
                        if ln[k : k + 3] in ('"""', "'''"):
                            in_triple = ln[k : k + 3]
                            k += 3
                        else:
                            k += 1
                if j > start_line and in_triple is None:
                    stripped = ln.strip()
                    if stripped and (len(ln) - len(ln.lstrip(" \t"))) <= indent and not stripped.startswith(("#", "@")):
                        end_line = j
                        break
            start_off = sum(len(x) for x in raw_lines[:start_line])
            end_off = sum(len(x) for x in raw_lines[:end_line])
            while end_off > start_off and text[end_off - 1] in ("\r", "\n"):
                end_off -= 1
            return start_off, end_off, "indent"
    return 0, -1, ""


def _symbol_extent(text, symbol):
    """定位函数/类的完整范围：返回 (起点, 终点)；找不到或重名不唯一 → (0, -1)。"""
    s, e, tag = _symbol_extent_ex(text, symbol)
    if tag.startswith("ambiguous:") or e <= 0:
        return 0, -1
    return s, e


def _replace_symbol(text, symbol, new_body):
    """按符号整体替换函数或类，自动保持原文件 CRLF/LF 行尾，重名多处命中时返回明确行号提示。"""
    s, e, tag = _symbol_extent_ex(text, symbol)
    if tag.startswith("ambiguous:"):
        return text, tag
    if e <= 0:
        return text, ""
    eol = _detect_eol(text)
    nb = _match_eol(new_body.rstrip("\r\n"), eol)
    mode_desc = "花括号与类型配对定位整个函数体" if tag == "brace" else "语法树与缩进块定位整个函数体"
    return text[:s] + nb + text[e:], f"已按符号「{symbol}」整体替换（{mode_desc}）"


def _insert_after_symbol(text, symbol, new):
    """把 new 插入到符号(symbol 函数/类)后面（不替换原符号），保持原文件换行符。"""
    start, end, tag = _symbol_extent_ex(text, symbol)
    if tag.startswith("ambiguous:"):
        return text, tag
    if end <= 0:
        return text, ""
    eol = _detect_eol(text)
    nb = _match_eol(new, eol)
    ins = (eol + eol + nb) if not nb.startswith(("\r", "\n")) else nb
    return text[:end] + ins + text[end:], f"已在「{symbol}」后面插入新内容（原函数分毫未动）"


# ————————————— 大文件就地改：流式改写族（用户铁律 0·2026-09-05 T130）—————————————
# 病根：edit_file 原先 >16MB 一句「太大（>16MB），不适合改这么大的文件」直接把活推回去——
#   典型的「把本来能做到的事换成做不到 + 一句提示」。但直接删掉这道闸让 read_bytes() 去吃 GB 级文件
#   ＝换个姿势弱化（OOM 崩）。两全解＝**分档**：≤_EDIT_INMEM_MAX 照旧整份进内存（逐字节零回归·
#   引用体检/语法体检/唯一命中/行尾保型全保住），超过它走下面这套**流式**（内存与文件大小无关，照样能改）。
_EDIT_INMEM_MAX = 16 * 1024 * 1024   # 走「整份读进内存」快路的分档线——**不是能力上限**（超过它照样改得了，只是换条路）
_EDIT_STREAM_CHUNK = 8 * 1024 * 1024  # 流式滑窗块（字符）：块与块之间重叠 len(old)-1，骑在块边界上的原文照样命中、不漏不重


def _stream_head_enc(full):
    """流式改写前的一次性头部嗅探（只读前 64KB，绝不整份读）：返回 (编码, 失败原因)。
    失败原因非空＝这文件不该改（读不了 / 二进制），调用方原样回给用户。"""
    try:
        with open(full, "rb") as _hf:
            head = _hf.read(65536)
    except Exception as e:  # noqa: BLE001
        return "", "read:" + str(e)
    if _t._looks_binary(head):
        return "", "binary"
    return _t._sniff_encoding(head), ""


def _stream_elems(fh):
    """把文本流按 chr(10) 切成「元素」逐个吐出——与内存版 text.split(chr(10)) **逐字等价**
    （末尾若以换行收尾，最后补一个空元素；空文件也给一个空元素）。按行号改大文件时内存里只留一行。"""
    last_nl = True
    for line in fh:
        if line.endswith(chr(10)):
            last_nl = True
            yield line[:-1]
        else:
            last_nl = False
            yield line
    if last_nl:
        yield ""


def _stream_count_old(full, enc, old):
    """流式数 old 在文件里出现几次（唯一命中校验是防改错地方的既有护栏，大文件路径一样不能少）。
    块间保留 len(old)-1 个字符的重叠：跨块边界的原文照样数得到，也绝不重复计。"""
    cnt, carry, keep = 0, "", len(old) - 1
    with open(full, "r", encoding=enc, errors="replace", newline="") as rf:
        while True:
            chunk = rf.read(_EDIT_STREAM_CHUNK)
            if not chunk:
                break
            buf = carry + chunk
            i = 0
            while True:
                j = buf.find(old, i)
                if j < 0:
                    break
                cnt += 1
                i = j + len(old)
            carry = buf[max(i, len(buf) - keep):] if keep > 0 else ""
    return cnt


def _stream_replace_old(full, enc, old, new, tmp):
    """流式把**唯一**那一处 old 换成 new（调用方已用 _stream_count_old 校验过命中恰好 1 处）。
    写去同目录 .tmp，源文件全程一字未动；返回是否真替换到。"""
    carry, done, keep = "", False, len(old) - 1
    with open(full, "r", encoding=enc, errors="replace", newline="") as rf, \
            open(tmp, "w", encoding="utf-8", newline="") as wf:
        while True:
            chunk = rf.read(_EDIT_STREAM_CHUNK)
            if not chunk:
                break
            buf, carry = carry + chunk, ""
            if done:
                wf.write(buf)
                continue
            j = buf.find(old)
            if j >= 0:
                wf.write(buf[:j])          # 分三笔写：不再拼一个整块大字符串，内存峰值再降一档
                wf.write(new)
                wf.write(buf[j + len(old):])
                done = True
            elif keep > 0 and len(buf) > keep:
                wf.write(buf[:-keep])
                carry = buf[-keep:]        # 尾巴留住：原文可能骑在下一块的边界上
            elif keep > 0:
                carry = buf
            else:
                wf.write(buf)
        if carry:
            wf.write(carry)
    return done


def _stream_edit_at_lines(full, enc, lo, hi, new, tmp):
    """按行号整体替换·流式（内存里只留一行）：逐元素读源 → 写同目录 .tmp，第 lo~hi 个元素丢弃、lo 处写入 new 的各行。
    返回 (是否成功, 总行数, 原段首行片段, 原段行数)；行号越界时返回 False，调用方清掉 .tmp——源文件一字未动。"""
    total, old_first, old_count = 0, "", 0
    state = {"first": True}
    with open(full, "r", encoding=enc, errors="replace", newline=chr(10)) as rf, \
            open(tmp, "w", encoding="utf-8", newline="") as wf:
        def _emit(elem):
            if not state["first"]:
                wf.write(chr(10))  # 元素之间补分隔符＝与内存版 chr(10).join(...) 逐字等价（行尾保型同口径）
            wf.write(elem)
            state["first"] = False
        for elem in _stream_elems(rf):
            total += 1
            if lo <= total <= hi:
                if old_count == 0:
                    old_first = elem[:50]
                    for _e in (new.split(chr(10)) if new else []):
                        _emit(_e)
                old_count += 1
                continue
            _emit(elem)
    if lo < 1 or hi < lo or hi > total:
        return False, total, "", 0
    return True, total, old_first, old_count


def _regex_needs_whole_text(rx):
    """这条正则是不是**必须**拿整份文本才对（含跨行元素：模式里带换行、或开了 DOTALL / MULTILINE）。
    流式是逐行套用的，这类正则硬上会静默变味——如实挡下、指路 at_lines，绝不悄悄给个不一样的结果。"""
    import re as _rex

    if rx.flags & (_rex.S | _rex.M):
        return True
    return chr(10) in rx.pattern or "\\n" in rx.pattern or "\\r" in rx.pattern


def _stream_regex_sub(full, enc, rx, new, tmp):
    """正则替换·流式（逐元素套用·内存 O(1)）：返回替换处数。跨行正则由调用方先挡下（re 没有流式 API）。"""
    cnt = 0
    state = {"first": True}
    with open(full, "r", encoding=enc, errors="replace", newline=chr(10)) as rf, \
            open(tmp, "w", encoding="utf-8", newline="") as wf:
        for elem in _stream_elems(rf):
            s, k = rx.subn(new, elem)
            cnt += k
            if not state["first"]:
                wf.write(chr(10))
            wf.write(s)
            state["first"] = False
    return cnt


def _stream_apply_one(full, path, enc, kind, key, new, tmp):
    """把**一条**补丁流式打进 tmp（源文件全程不动）。kind：at_lines / old / regex。
    返回 (是否打上, 说明)——没打上时说明就是如实的原因（照小文件路径同一套话术）。"""
    if kind == "at_lines":
        import re as _rel

        m = _rel.match(r"^\s*(\d+)\s*[-~:,]\s*(\d+)\s*$", key)
        if not m:
            return False, "at_lines 行号写法不对——照「812-830」这样给（起止行、从 1 数起）。"
        lo, hi = int(m.group(1)), int(m.group(2))
        ok, total, first_line, cnt = _stream_edit_at_lines(full, enc, lo, hi, new, tmp)
        if not ok:
            return False, (f"行号超出范围：「{path}」共 {total} 行，你要替换第 {lo}-{hi} 行，没改动。"
                           "请按真实行数给（可用 read_file 的 lines 参数先看那段确认行号）。")
        return True, ("（按行号替换第 %d-%d 行：原 %d 行 → 新 %d 行；原段首行是「%s」）"
                      % (lo, hi, cnt, len(new.split(chr(10))) if new else 0, first_line))
    if kind == "regex":
        import re as _re5

        try:
            rx = _re5.compile(key)
        except _re5.error as e:
            return False, f"正则表达式写错了：{e}。请检查 old 的写法（regex=true 时 old 当正则解析）。"
        if _regex_needs_whole_text(rx):
            return False, (f"这条正则要跨行整份匹配，而「{path}」是大文件、只能逐行流式套用——"
                           "请把正则收成单行形态，或改用 at_lines 按行号整体替换（read_file 的 lines 参数可先看行号）。")
        cnt = _stream_regex_sub(full, enc, rx, new, tmp)
        if not cnt:
            return False, f"正则没有在「{path}」里命中任何内容，没改动。请检查表达式（可以用简单片段先试命中）。"
        return True, f"（正则替换 {cnt} 处·大文件按行流式套用，跨行匹配不参与）"
    n = _stream_count_old(full, enc, key)  # 唯一命中铁律：大文件路径同样先数清楚再动手
    if n == 0:
        return False, (f"在「{path}」里没找到要替换的原文（old），没改动。请确认原文一字不差（含空格 / 换行）。"
                       "（这个文件较大、走的是流式精确匹配，不做空白容错——按行号改更稳，可用 at_lines。）")
    if n > 1:
        return False, f"要替换的原文在「{path}」里出现了 {n} 处、不唯一——为避免改错地方，请把 old 多带几行上下文、让它唯一定位后再试。"
    if not _stream_replace_old(full, enc, key, new, tmp):
        return False, f"「{path}」流式替换时没能落位（文件可能正在被别的程序改），没改动。"
    return True, ""


def _stream_backup(full):
    """大文件覆盖前备份：copyfile 零内存拷一份（与小文件路径 bf.write(raw) 同一条铁律·三代备份链照旧轮转）。
    备份失败绝不阻断（如实告知没备份可还原）——与小文件路径同口径。"""
    import shutil as _sh

    bak = _t._backup_path(full)
    try:
        bak.parent.mkdir(parents=True, exist_ok=True)
        _t._rotate_backup(bak)
        _sh.copyfile(str(full), str(bak))
        return bak
    except Exception:  # noqa: BLE001
        return None


def _stream_commit(full, tmp):
    """.tmp 原子换位到目标（同目录落点：跨盘 os.replace 会 OSError）。返回错误说明或 ''。"""
    import os as _os

    try:
        if full.exists():
            _os.chmod(tmp, full.stat().st_mode)
        _os.replace(str(tmp), str(full))
        return ""
    except Exception as e:  # noqa: BLE001
        return str(e)


def _stream_tmp_path(full, suffix=".owlagent-edit.tmp"):
    """同目录唯一临时文件，避免独立写进程共用一个 .tmp 互相覆盖或抢走。"""
    import os
    import tempfile

    fd, name = tempfile.mkstemp(prefix=f".{fsafety.fit_name(full.name, '..12345678' + suffix)}.", suffix=suffix, dir=str(full.parent))
    os.close(fd)
    try:
        if full.exists():
            os.chmod(name, full.stat().st_mode)
    except Exception:
        try:
            os.unlink(name)
        except OSError:
            pass
        raise
    return full.with_name(os.path.basename(name))


def _write_back(full, updated, raw, was_utf8):
    """编辑写回（chat-core-21/22·2026-09-12 审查发现）：
    ① 原子写：同目录 .tmp + os.replace——崩溃留半截文件的风险归零（chat-core-22）；
    ② 非 UTF-8 原文件按嗅探到的原编码**无损**写回（GBK 老文件改一行仍是 GBK，绝不被顺带转码）；有损才转 UTF-8（chat-core-21）。
    返回 (是否转了 UTF-8, 错误说明或 '')。"""
    if was_utf8:
        data, converted = updated.encode("utf-8"), False
    else:
        enc = _t._sniff_encoding(raw[:65536])
        try:
            data, converted = updated.encode(enc), False
        except (UnicodeEncodeError, LookupError):
            data, converted = updated.encode("utf-8"), True
    tmp = None
    try:
        tmp = _stream_tmp_path(full)
        tmp.write_bytes(data)
        err = _stream_commit(full, tmp)
        if err:
            raise OSError(err)
    except Exception as e:  # noqa: BLE001
        if tmp is not None:
            try:
                tmp.unlink()
            except Exception:  # noqa: BLE001
                pass
        return converted, str(e)
    return converted, ""


def _stream_cleanup(tmp):
    try:
        if tmp.exists():
            tmp.unlink()
    except OSError:
        pass


def _edit_file_big(full, path, size, old, new, use_lines, at_lines, use_regex, use_symbol, symbol, use_insert, after_symbol):
    """大文件（>_EDIT_INMEM_MAX）就地打补丁：流式读 → 同目录 .tmp 写 → os.replace 原子换位，内存与文件大小无关。
    既有护栏一条不减：覆盖前备份（copyfile 零内存·三代链照转）、唯一命中铁律、二进制不碰、行尾保型、写完刷新基准。
    按符号改与跨行正则确实要整份解析——如实说清并**给出等价路径**（at_lines 按行号改，效果一样、不受大小限制），
    这是诚实收口，不是"做不到 + 一句提示"。引用体检 / 语法自检同样要整份解析，跳过并在回执里如实注明。"""
    enc, why = _stream_head_enc(full)
    if why == "binary":
        return f"「{path}」看起来是二进制文件，edit_file 只用来改文本（配置 / 代码 / txt 等）。"
    if why:
        return f"读文件失败：{path}（{why[5:]}）"
    if use_symbol or use_insert:
        _act = "按符号整体替换" if use_symbol else "在符号后面插入"
        _name = symbol or after_symbol
        return (f"「{path}」约 {_t._fmt_size(size)}：{_act}要把整份文本解析出函数/类的完整边界，这个尺寸不宜整份进内存。"
                f"请改用**按行号替换**——先 read_file 带 lines 参数（或 symbol 参数）看清「{_name}」的起止行，"
                "再 edit_file 传 at_lines=\"起-止\"：效果完全一样，且不受文件大小限制。")
    kind, key = ("at_lines", at_lines) if use_lines else (("regex", old) if use_regex else ("old", old))
    tmp = _stream_tmp_path(full)
    bak = None
    try:
        try:
            ok, note = _stream_apply_one(full, path, enc, kind, key, new, tmp)
        except Exception as e:  # noqa: BLE001
            return f"改写失败：{path}（{e}）——源文件一字未动（改动只在临时文件里，没换位就中止了）。"
        if not ok:
            return note
        bak = _stream_backup(full)          # 换位前才备份：前面任何一步失败都不白转一代备份链
        err = _stream_commit(full, tmp)
        if err:
            return f"写回失败：{path}（{err}）"
    finally:
        _stream_cleanup(tmp)                # 中止时清掉残留 .tmp（成功换位后它已不在，这里是空操作）
    _t._note_file_state(full)               # 写完即刷新基准（与小文件路径同）
    try:
        newsize = full.stat().st_size
    except OSError:
        newsize = size
    enc_note = "" if enc in ("utf-8", "utf-8-sig") else f"（原文件是 {enc} 编码、已顺带转存为 UTF-8）"
    bak_note = f"（已留「{bak.parent.name}/{bak.name}」可随时还原）" if bak else "（备份失败、这次没留备份）"
    desc = note or f"替换 1 处（原 {len(old)} 字 → 新 {len(new)} 字）"
    return (f"已给「{full}」打补丁：{desc}（大文件流式改写·文件现 {_t._fmt_size(newsize)}，UTF-8）{enc_note}{bak_note}"
            "。文件较大，本次没做引用体检与语法自检（这两项要整份解析）——要的话改完单独跑一次检查。")


def _edit_file_big_batch(full, fp, pairs):
    """批量补丁里的大文件分支（与单条同一套流式路径·同一逻辑只留一处）：逐条打，每条一次流式回写；
    第一条真打上之前留一次覆盖前备份。返回 (给 results 的一行, 备份文件名或 None)。"""
    enc, why = _stream_head_enc(full)
    if why == "binary":
        return f"「{fp}」跳过：二进制文件只改文本", None
    if why:
        return f"「{fp}」读失败：{why[5:]}", None
    applied, failed, bak = 0, [], None
    tmp = _stream_tmp_path(full)
    try:
        for kind, key, n in pairs:
            if kind in ("symbol", "after_symbol"):
                failed.append(f"「{key}」按符号改要整份解析、这文件太大——改用 at_lines 按行号替换")
                continue
            try:
                ok, note = _stream_apply_one(full, fp, enc, "at_lines" if kind == "at_lines" else "old", key, n, tmp)
            except Exception as e:  # noqa: BLE001
                _stream_cleanup(tmp)
                failed.append(f"流式改写出错：{e}")
                continue
            if not ok:
                _stream_cleanup(tmp)
                failed.append(note.split("。")[0][:80])
                continue
            if bak is None:
                bak = _stream_backup(full)
            err = _stream_commit(full, tmp)
            _stream_cleanup(tmp)
            if err:
                failed.append(f"写回失败：{err}")
                continue
            enc = "utf-8"  # _stream_apply_one 已按 UTF-8 输出；后续轮必须按 UTF-8 读，否则 GBK 原文件第 2 处会乱码
            applied += 1
    finally:
        _stream_cleanup(tmp)
    if not applied:
        return f"「{fp}」一条没打上：" + "；".join(failed[:4]), None
    _t._note_file_state(full)
    return (f"「{fp}」打上 {applied}/{len(pairs)} 处（大文件流式逐条改写）"
            + (f"（未打上：{'；'.join(failed[:3])}）" if failed else "")
            + "（文件较大，跳过引用 / 语法体检）"), (bak.name if bak else None)


@_leads_same_name("改")
def tool_edit_file(args):
    """篇18 §4.3「按差异打补丁」：把本机某文本文件里**一段精确匹配的原文**换成新内容（不整体重写、改动最小、最安全）。path 可绝对（改本机任意位置的文件）可相对（受管工作目录）。
    硬护栏（fsafety）同写文件：只拦密钥凭据 / 系统目录 / 产品自身这三类。要求 old **在文件里唯一出现**——找不到或出现多处都拒
    （避免改错地方，让模型多带几行上下文精确定位）。比 write_file 安全：只动那一段、其余原样。"""
    path = (args.get("path") or "").strip()
    # ② 一次多处补丁（用户 2026-07-31「继续优化」）：edits=[{old,new},…] 一次调用改多处、只读写一次文件——
    #   专治「同一文件连打几十次 edit_file」的空转（真机 44 次）。每条仍须唯一命中（与单条同铁律），
    #   失败的条逐条如实报、成功的照常打（不整单失败）。
    edits = args.get("edits")
    if isinstance(edits, list) and edits:
        # ② 一次多处补丁（用户 2026-07-31）：edits=[{old,new},…] 同文件多处一次打；每项还可带 path →
        #   **跨文件批量补丁**（edits=[{path,old,new},…]，一次调用改多个文件·各留各的备份）。
        #   三十轮·批量全模式（用户 2026-08-03 继续优化）：每条除 old/new 外还可给 symbol=函数名整体替换、
        #   at_lines="812-830" 按行号替换、after_symbol=函数名在后插入——接线一批素材引用一次调用全打上，
        #   不用逐条抄原文。（同文件混用时按给定顺序逐条应用；多条 at_lines 请按行号从大到小给，防行号位移。）
        grouped = {}
        for e in edits[:30]:
            if not isinstance(e, dict):
                continue
            fp = (e.get("path") or path or "").strip()
            if not fp:
                continue
            o = "" if e.get("old") is None else str(e.get("old"))
            n = "" if e.get("new") is None else str(e.get("new"))
            sym = (e.get("symbol") or "").strip()
            atl = (e.get("at_lines") or "").strip()
            afs = (e.get("after_symbol") or "").strip()
            if o:
                grouped.setdefault(fp, []).append(("old", o, n))
            elif sym:
                grouped.setdefault(fp, []).append(("symbol", sym, n))
            elif atl:
                grouped.setdefault(fp, []).append(("at_lines", atl, n))
            elif afs:
                grouped.setdefault(fp, []).append(("after_symbol", afs, n))
        if not grouped:
            return "edits 里没有可用的补丁（每条要有 old / symbol / at_lines / after_symbol 之一，跨文件时还要带 path）。"
        atomic = bool(args.get("atomic"))
        results, baks, staged_writes = [], [], []
        atomic_errors = []
        for fp, pairs in grouped.items():
            try:
                full = fsafety.resolve_in_root(fp)
            except fsafety.SafetyError as e:
                msg = f"「{fp}」跳过：{e}"
                results.append(msg)
                atomic_errors.append(msg)
                continue
            if not full.exists() or full.is_dir():
                msg = f"「{fp}」跳过：文件不存在或是文件夹"
                results.append(msg)
                atomic_errors.append(msg)
                continue
            try:
                _bsz = full.stat().st_size
            except OSError:
                _bsz = 0
            if _t._file_touched_externally(full):
                msg = f"「{fp}」跳过：它在你上次读过之后被外部改动过——请先 read_file 重读再改"
                results.append(msg)
                atomic_errors.append(msg)
                continue
            if _bsz > _EDIT_INMEM_MAX:
                if atomic:
                    atomic_errors.append(f"「{fp}」文件超过 16MB，不支持 atomic=true 内存事务模式")
                    continue
                # ★铁律 0 分档（T130）：原先这里一句「跳过：>16MB 不适合 edit_file」＝把能干的活推回去；改走同一套流式路径。
                _line, _bakname = _edit_file_big_batch(full, fp, pairs)
                results.append(_line)
                if _bakname:
                    baks.append(_bakname)
                continue
            try:
                raw = full.read_bytes()
            except Exception as e:  # noqa: BLE001
                msg = f"「{fp}」读失败：{e}"
                results.append(msg)
                atomic_errors.append(msg)
                continue
            if _t._looks_binary(raw):
                msg = f"「{fp}」跳过：二进制文件只改文本"
                results.append(msg)
                atomic_errors.append(msg)
                continue
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError:
                text = _t._decode_text(raw)
            eol4 = _detect_eol(text)
            applied, failed = [], []
            # 同文件多处纯 at_lines：校验重叠并自动按起始行从大到小排序，消除行号位移
            indexed_pairs = list(enumerate(pairs, 1))
            if len(pairs) > 1 and all(kd == "at_lines" for kd, _, _ in pairs):
                import re as _re_atl
                parsed_ranges = []
                bad_atl = False
                for idx_k, (kd, ky, nv) in indexed_pairs:
                    mm = _re_atl.match(r"^\s*(\d+)\s*[-~:,]\s*(\d+)\s*$", ky)
                    if not mm:
                        bad_atl = True
                        break
                    parsed_ranges.append((int(mm.group(1)), int(mm.group(2)), idx_k, (kd, ky, nv)))
                if not bad_atl:
                    by_asc = sorted(parsed_ranges, key=lambda r: (r[0], r[1]))
                    overlap = None
                    for ri in range(len(by_asc) - 1):
                        if by_asc[ri][1] >= by_asc[ri + 1][0]:
                            overlap = f"{by_asc[ri][0]}-{by_asc[ri][1]} 与 {by_asc[ri + 1][0]}-{by_asc[ri + 1][1]}"
                            break
                    if overlap:
                        msg = f"「{fp}」一条没打上：多处 at_lines 行号区间重叠（{overlap}），没改动"
                        results.append(msg)
                        atomic_errors.append(msg)
                        continue
                    indexed_pairs = [(r[2], r[3]) for r in sorted(parsed_ranges, key=lambda r: r[0], reverse=True)]
            for _k, (kind, key, n) in indexed_pairs:
                _no = f"第 {_k} 条" if len(pairs) > 1 else ""  # 一次给了好几条：没打上的写明是第几条（F-23）
                if kind == "symbol":
                    text2, note = _replace_symbol(text, key, n)
                    if note and not note.startswith("ambiguous:"):
                        text = text2
                        applied.append((key, n))
                    elif note.startswith("ambiguous:"):
                        failed.append(f"{_no}符号「{key}」在文件里有多处同名定义（{note[10:]}），请用 类名.方法名 或 old/new 指定")
                    else:
                        failed.append(f"{_no}没找到符号「{key}」")
                    continue
                if kind == "after_symbol":
                    text2, note = _insert_after_symbol(text, key, n)
                    if note and not note.startswith("ambiguous:"):
                        text = text2
                        applied.append((key, n))
                    elif note.startswith("ambiguous:"):
                        failed.append(f"{_no}符号「{key}」有多处同名定义（{note[10:]}）")
                    else:
                        failed.append(f"{_no}没能定位「{key}」的结尾")
                    continue
                if kind == "at_lines":
                    import re as _re4

                    _m4 = _re4.match(r"^\s*(\d+)\s*[-~:,]\s*(\d+)\s*$", key)
                    if not _m4:
                        failed.append(f"{_no}at_lines 写法不对「{key}」（照「812-830」给）")
                        continue
                    _lo4, _hi4 = int(_m4.group(1)), int(_m4.group(2))
                    _ls4 = text.replace("\r\n", "\n").split("\n")
                    if _lo4 < 1 or _hi4 < _lo4 or _hi4 > len(_ls4):
                        failed.append(f"{_no}行号越界「{key}」（共 {len(_ls4)} 行）")
                        continue
                    _ls4[_lo4 - 1 : _hi4] = n.replace("\r\n", "\n").split("\n") if n else []
                    text = eol4.join(_ls4)
                    applied.append((key, n))
                    continue
                o = key
                c = text.count(o)
                if c == 1:
                    text = text.replace(o, _match_eol(n, eol4) if "\n" in o else n, 1)
                    applied.append((o, n))
                elif c == 0:
                    text2, via = _fuzzy_replace_once(text, o, n)
                    if via:
                        text = text2
                        applied.append((o, n))
                    else:
                        failed.append(f"{_no}没找到原文{_t._nearest_lines_hint(text, o)}")
                else:
                    failed.append(f"{_no}原文出现 {c} 处不唯一")
            if failed:
                atomic_errors.extend(f"「{fp}」{f}" for f in failed)
            if not applied:
                results.append(f"「{fp}」一条没打上：" + "；".join(failed[:4]))
                continue
            if atomic:
                staged_writes.append((full, fp, text, raw, applied, pairs, failed))
                continue
            bak = _t._backup_path(full)
            try:
                bak.parent.mkdir(parents=True, exist_ok=True)
                _t._rotate_backup(bak)
                with open(bak, "wb") as bf:
                    bf.write(raw)
                baks.append(bak.name)
            except Exception:  # noqa: BLE001
                bak = None
            try:
                _was_utf8 = True
                try:
                    raw.decode("utf-8")
                except UnicodeDecodeError:
                    _was_utf8 = False
                _conv2, _werr2 = _write_back(full, text, raw, _was_utf8)
                if _werr2:
                    results.append(f"「{fp}」写回失败：{_werr2}")
                    continue
            except Exception as e:  # noqa: BLE001
                results.append(f"「{fp}」写回失败：{e}")
                continue
            _t._note_file_state(full)
            miss = _t._missing_refs_any(full, text)
            syn = _t._syntax_check_note(full)
            extra = ("；⚠️ 引用体检：" + _t._miss_with_hints(miss)) if miss else ""
            results.append(f"「{fp}」打上 {len(applied)}/{len(pairs)} 处" + (f"（未打上：{'；'.join(failed[:3])}）" if failed else "") + extra + (syn or ""))
        if atomic:
            if atomic_errors:
                return "已开启事务模式（atomic=true），因存在未命中或跳过项，全部改动已回滚、磁盘未写入任何修改：\n" + "\n".join(atomic_errors[:8])
            for full, fp, text, raw, applied, pairs, failed in staged_writes:
                bak = _t._backup_path(full)
                try:
                    bak.parent.mkdir(parents=True, exist_ok=True)
                    _t._rotate_backup(bak)
                    with open(bak, "wb") as bf:
                        bf.write(raw)
                    baks.append(bak.name)
                except Exception:  # noqa: BLE001
                    bak = None
                _was_utf8 = True
                try:
                    raw.decode("utf-8")
                except UnicodeDecodeError:
                    _was_utf8 = False
                _conv2, _werr2 = _write_back(full, text, raw, _was_utf8)
                if _werr2:
                    results.append(f"「{fp}」写回失败：{_werr2}")
                    continue
                _t._note_file_state(full)
                miss = _t._missing_refs_any(full, text)
                syn = _t._syntax_check_note(full)
                extra = ("；⚠️ 引用体检：" + _t._miss_with_hints(miss)) if miss else ""
                results.append(f"「{fp}」打上 {len(applied)}/{len(pairs)} 处" + extra + (syn or ""))
        files_changed_note = "、".join(baks[:4]) if baks else "无"
        manifest4 = _t._assets_manifest()
        return "批量补丁结果：\n" + "\n".join(results) + f"\n（各文件改动前已各留备份到「版本备份」子夹：{files_changed_note}）" + manifest4
    old = args.get("old")
    new = args.get("new")
    old = "" if old is None else (old if isinstance(old, str) else str(old))
    new = "" if new is None else (new if isinstance(new, str) else str(new))
    symbol = (args.get("symbol") or "").strip()
    use_symbol = bool(symbol) and not old  # symbol 模式：按函数/类名整体替换（不用抄整段原文）
    # ② 插入模式（用户 2026-08-01）：after_symbol=某函数名 → 在它**后面**插入 new 成新函数/新段落（不替换它）；
    #   没给 after_symbol 且 new 以空白行起头也视作纯插入（new 为整段新内容、old 为空时）。
    after_symbol = (args.get("after_symbol") or "").strip()
    use_insert = bool(after_symbol) and not old
    # ① 正则替换模式（用户 2026-08-01）：regex=true 时 old 当正则表达式、new 支持 \1 组引用——
    #   统一改版本号/统一改前缀这类批量替换一次搞定（全部命中处一次替换，并如实报替了几处）。
    use_regex = bool(args.get("regex"))
    # 二十七轮·按行号整体替换（与 read_file 的 lines 读段配套）：at_lines="812-830" → 把第 812~830 行换成 new——
    #   不用从大文件抄原文当 old（抄错一字就改不进，真机「接不进去」的隐性摩擦）。
    _atl = (args.get("at_lines") or "").strip()
    if not _atl and args.get("line_start"):
        _atl = "%s-%s" % (args.get("line_start"), args.get("line_end") or args.get("line_start"))
    use_lines = bool(_atl) and not old
    if not old and not use_symbol and not use_insert and not use_lines:
        return "没给要替换的原文（old）——或者给 symbol=函数/类名 整体替换、after_symbol=函数名 在它后面插入、at_lines=起止行号 按行替换。"
    if old and old == new:
        return "新旧内容一样，无需替换。"
    try:
        full = fsafety.resolve_in_root(path)  # 硬护栏：越界 / 敏感 → 拒
    except fsafety.SafetyError as e:
        return str(e)
    if not full.exists():
        return f"文件不存在，没法打补丁（要新建请用 write_file）：{path}"
    if full.is_dir():
        return f"这是个文件夹、不是文件：{path}"
    # ③ 外部改动防误盖（与 write_file 同一铁律）：上次读过之后被外部改过 → 先拦下（拦＋递最新内容＋刷新基准，
    #    模型下一发直接改，不用再往返一轮 read_file——2026-08-18 真机 docx 被拦 ×3 空耗的根治）。
    if _t._file_touched_externally(full):
        return _t._externally_changed_receipt(full, old or None)
    try:
        _fsz = full.stat().st_size
    except OSError:
        _fsz = 0
    if _fsz > _EDIT_INMEM_MAX:
        # ★铁律 0 分档（T130·2026-09-05）：这里原先一句「太大（>16MB），不适合改这么大的文件」把活推回去——
        #   把本来能干的事换成了做不到。改走流式改写：内存与文件大小无关，照样改得了、护栏一条不减。
        return _edit_file_big(full, path, _fsz, old, new, use_lines, _atl, use_regex,
                              use_symbol, symbol, use_insert, after_symbol)
    try:
        raw = full.read_bytes()  # ≤_EDIT_INMEM_MAX 的走内存快路：下面这一整段逐字节零回归
    except Exception as e:  # noqa: BLE001
        return f"读文件失败：{path}（{e}）"
    if _t._looks_binary(raw):
        return f"「{path}」看起来是二进制文件，edit_file 只用来改文本（配置 / 代码 / txt 等）。"
    was_utf8 = True
    try:
        text = raw.decode("utf-8")  # 标准 UTF-8 优先：行为与原来一致
    except UnicodeDecodeError:
        text = _t._decode_text(raw)  # 非 UTF-8（中文老 .txt 常是 GBK）→ 智能解码后照样能改，存回时统一转 UTF-8
        was_utf8 = False
    n = text.count(old)
    if use_lines:
        import re as _re3

        _m3 = _re3.match(r"^\s*(\d+)\s*[-~:,]\s*(\d+)\s*$", _atl)
        if not _m3:
            return "at_lines 行号写法不对——照「812-830」这样给（起止行、从 1 数起）。"
        _lo3, _hi3 = int(_m3.group(1)), int(_m3.group(2))
        _eol3 = _detect_eol(text)
        _ls3 = text.replace("\r\n", "\n").split("\n")
        if _lo3 < 1 or _hi3 < _lo3 or _hi3 > len(_ls3):
            return (f"行号超出范围：「{path}」共 {len(_ls3)} 行，你要替换第 {_lo3}-{_hi3} 行，没改动。"
                    "请按真实行数给（可用 read_file 的 lines 参数先看那段确认行号）。")
        _old_seg = _ls3[_lo3 - 1:_hi3]
        _new_seg = new.replace("\r\n", "\n").split("\n") if new else []
        _ls3[_lo3 - 1:_hi3] = _new_seg
        updated = _eol3.join(_ls3)
        fuzzy_note = ("（按行号替换第 %d-%d 行：原 %d 行 → 新 %d 行；原段首行是「%s」）"
                      % (_lo3, _hi3, len(_old_seg), len(_new_seg), (_old_seg[0][:50] if _old_seg else "")))
    elif use_regex:
        # 正则替换：全部命中处一次替换（new 里 \N 引用第 N 组）；正则非法/零命中都如实报
        import re as _re2
        try:
            rx = _re2.compile(old)
        except _re2.error as e:
            return f"正则表达式写错了：{e}。请检查 old 的写法（regex=true 时 old 当正则解析）。"
        hits = rx.findall(text)
        if not hits:
            return f"正则没有在「{path}」里命中任何内容，没改动。请检查表达式（可以用简单片段先试命中）。"
        updated, cnt = rx.subn(new, text)
        fuzzy_note = f"（正则替换 {cnt} 处）"
    elif use_insert:
        # 插入模式：after_symbol 定位那个函数的结尾，把 new 插到它后面（函数还在、后头多一段）
        updated, fuzzy_note = _insert_after_symbol(text, after_symbol, new)
        if fuzzy_note.startswith("ambiguous:"):
            return f"「{path}」里符号「{after_symbol}」有多处同名定义（{fuzzy_note[10:]}），没改动。请用 类名.方法名 或 old/new 精确定位。"
        if not fuzzy_note:
            return (f"在「{path}」里没能定位「{after_symbol}」的结尾，插入没做。请确认函数名。"
                    + _t._symbol_miss_hint(full))
        _t._symbol_hit_reset(full)
        fuzzy_note = "（" + fuzzy_note + "）"
    elif use_symbol:
        # 按符号整体替换（用户 2026-08-01）：给函数/类名，定位完整函数体替换——改大文件不用抄整段原文
        updated, fuzzy_note = _replace_symbol(text, symbol, new)
        if fuzzy_note.startswith("ambiguous:"):
            return f"「{path}」里符号「{symbol}」有多处同名定义（{fuzzy_note[10:]}），没改动。请用 类名.方法名 或 old/new 精确定位。"
        if not fuzzy_note:
            return (f"在「{path}」里没找到符号「{symbol}」（函数/类名），没改动。"
                    "请确认名字拼写（可用 read_file 先看符号大纲），或改用 old/new 精确补丁。"
                    + _t._symbol_miss_hint(full))
        _t._symbol_hit_reset(full)
        fuzzy_note = "（" + fuzzy_note + "）"
    elif n == 0:
        updated, via = _fuzzy_replace_once(text, old, new)
        if not via:
            return f"在「{path}」里没找到要替换的原文（old），没改动。请确认原文一字不差（含空格 / 换行）。{_t._nearest_lines_hint(text, old)}"
        fuzzy_note = (
            "（按相对缩进容错匹配：old 与原文件存在统一缩进偏移，已自动按文件基准缩进对齐替换）"
            if via == "indent"
            else "（按空白容错匹配上的：你给的 old 行尾空白与文件略有差异，已按文件里的真实行精确替换）"
        )
    elif n > 1:
        return f"要替换的原文在「{path}」里出现了 {n} 处、不唯一——为避免改错地方，请把 old 多带几行上下文、让它唯一定位后再试。"
    else:
        updated = text.replace(old, new, 1)
        fuzzy_note = ""
    # 覆盖前必留「.覆盖前备份」（用户 2026-07-30「编程改错了能一键撤销」）：edit_file 与 write_file 同一铁律——
    #   不留备份就改＝改错没法还原。备份名带「覆盖前备份」一眼认出，绝不悄悄冲掉原文。
    bak = _t._backup_path(full)
    try:
        bak.parent.mkdir(parents=True, exist_ok=True)  # 「版本备份」子夹 lazy 建
        _t._rotate_backup(bak)  # 三代备份链：旧备份先往下挪一代（与 write_file 同一铁律）
        with open(bak, "wb") as bf:
            bf.write(raw)  # 原始字节原样备份（保留原编码·GBK 文件也不被 UTF-8 重写毁）
    except Exception as e:  # noqa: BLE001 备份失败不阻断（但如实告知用户没备份可还原）
        bak = None
    # newline="" 写回**恰好这些字节**：read_bytes+decode 已原样保住文件原有行尾（LF 还是 LF、CRLF 还是 CRLF），
    # 绝不能再用 write_text(默认 newline=None) 在 Windows 上把每个 \n 翻成 \r\n——那会让"改一行"变成"整份行尾全翻成 CRLF"
    # （§54 明令禁止的"全库回归"），CRLF 文件还会被翻成 \r\r\n。改成 newline="" 后＝原有行尾分毫不动、只换那一段。(#257)
    # chat-core-21/22（2026-09-12）：原子写（.tmp+replace 不留半截）+ 非 UTF-8 原文件无损按原编码写回（GBK 不再被顺带转码）。
    _conv, _werr = _write_back(full, updated, raw, was_utf8)
    if _werr:
        return f"写回失败：{path}（{_werr}）"
    _t._note_file_state(full)  # ③ 写完即刷新基准（与 write_file 同）
    enc_note = "" if was_utf8 else ("（原文件非 UTF-8、已顺带转存为 UTF-8）" if _conv else "（原文件非 UTF-8，已按原编码无损写回）")
    bak_note = f"（已留「{bak.parent.name}/{bak.name}」可随时还原）" if bak else "（备份失败、这次没留备份）"
    # 网页引用体检（用户 2026-07-31）：改完顺手查引用的素材是否真存在，裂图/404 当场点名
    miss = _t._missing_refs_any(full, updated)
    miss_note = (
        " ⚠️ 引用体检：这个网页引用了 **不存在** 的本地文件：" + _t._miss_with_hints(miss) + "——请补齐素材或改路径。"
    ) if miss else ""
    # 回执给**解析后的绝对落点**（不是入参的相对名）：相对路径会落进受管工作目录（网页对话是会话私有目录、藏在应用数据区），
    # 只回「草稿.md」用户根本看不出改的是哪一份；给绝对路径，看得见 AI 把补丁打到了哪、模型也好据此接着操作（与 write_file 一致）。
    loc = str(full)
    syn3 = _t._syntax_check_note(full)
    patch_desc = (f"正则替换（{fuzzy_note.strip('（）')}）" if use_regex
                  else (f"已在「{after_symbol}」后插入新内容" if use_insert
                  else (f"符号「{symbol}」整体替换" if use_symbol else f"替换 1 处（原 {len(old)} 字 → 新 {len(new)} 字）")))
    return f"已给「{loc}」打补丁：{patch_desc}（文件现 {len(updated)} 字，UTF-8）{fuzzy_note}{enc_note}{bak_note}{miss_note}{syn3}。"


# ————————————————————— edit_document：大文件文档编辑（docx/xlsx/pptx/pdf/md/txt）—————————————————————
_DOC_MIME = {
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "pdf": "application/pdf",
    "md": "text/markdown", "txt": "text/plain",
}
# 重排/重构类意图关键词（mode=auto 判定用）：命中→倾向 regenerate（抽取→重写→重生成）。
_REORG_HINTS = ("重排", "重新排版", "重新梳理", "重构", "重组", "梳理逻辑", "整体重写", "重新组织", "调整结构", "restructure", "reorganize", "rewrite", "reflow")
_EDIT_DOCUMENT_FULLTEXT_THRESHOLD = 24000  # 超过此长度改走逐段全文管线，避免一次摘要截断/缩水
# 重排会丢的非文字资产 → 回执用的中文量词（0 的项天然不进 lost、不列）。
_LOST_LABEL = (("images", "张图"), ("hyperlinks", "条超链接"),
               ("charts", "个图表"), ("shapes", "个图表或图形（艺术字/矢量形状/水印这类）"),
               ("pivots", "个透视表"), ("formulas", "个公式"), ("backgrounds", "处背景"))
# 文本框**不在**上面这串里：2026-09-06 起框里的文字会被并进正文一并重排，丢的只是「框这个壳」。
# 继续跟着说「未能保留」会让用户以为字没了、白白放弃这条本来走得通的路——与「明明还在却说丢了」同一类假话。

# —— 公式没能随重排搬过去时，回执里**逐类**说清卡在哪一条判据（分类码 → 那句人话）——
# 分类码由 _apply_formula_backfill（判据①②③⑥）与 _shift_formula_rows（判据④⑤）发，口径见各自注释。
# 为什么非逐类说不可：这五种原因对用户的下一步完全不同——「引用形态不认得」改不了、
# 「被引用的行内容变了」换个重排要求就能带回来、「目标列会变成文本」把那格「暂无」清掉就行。
# 糊成一句「有 N 个公式未能保留」等于什么都没说，用户判断不了要不要改走就地精修。
# **新增分类码必须同时在这里补一句**：下面的兜底只保证数目不丢、说不出原因
# （engine/tests/test_edit_document.py 有一条用例把两处钉在一起，漏补就当场红）。
_FORMULA_BAD_LABEL = (
    ("cross", "其中 %d 个是**跨表引用**的公式（如 =SUM(其它表!A1:A9)），已按计算结果值写入——跨表引用在安全白名单之外。"),
    ("func", "另有 %d 个公式含安全白名单外的函数（间接寻址/外部取数这类），已按计算结果值写入以免引入风险；"
             "要原样保住请改走小改就地精修。"),
    ("ref", "另有 %d 个公式的引用形态认不出来（整行区间 2:2、命名区域、裸标识符这类），已按计算结果值写入——"
            "产出表里根本没有等价的那个东西，猜一个就会指错格。要原样保住请改走小改就地精修。"),
    ("col", "另有 %d 个公式引用到的列在产出里会被写成文本列（表格上方多了报表大标题、或那一列里混着「暂无」这类字），"
            "已按计算结果值写入——真填公式反而恒等于 0，比显示计算结果更差。要原样保住请改走小改就地精修。"),
    ("rowtext", "另有 %d 个公式，被它引用的那几行内容在重排里变了（顺序调换或文字改写），已按计算结果值写入——"
                "公式照搬过去会指到别人身上、算出个错数。要原样保住请改走小改就地精修。"),
    ("drop", "还有 %d 个公式没法把行号搬到产出表里对得上的那一格（重排后表格上方多了标题条，原件里的空行也被并掉了），"
             "已按计算结果值写入——硬搬过去会指到错的行、算出错数。要原样保住请改走小改就地精修。"),
    ("bounds", "另有 %d 个公式搬过去会越过这张表在产出里的数据边界，已按计算结果值写入——"
               "落到标题条或表外的空白都不是原件那一格。要原样保住请改走小改就地精修。"),
    ("self", "另有 %d 个公式搬过去会把公式自己那一格圈进区间（循环引用），已按计算结果值写入——"
             "真填进去，原件里那个对的数就没了。要原样保住请改走小改就地精修。"),
    # blankrow 这一句写的是**格**不是行：危险的从来是「读不到值的那一格」，那一行有没有被并掉都一样
    # （行里只要还有别的东西撑着就不会被并掉，可那一格照旧是空的）。
    ("blankrow", "另有 %d 个公式引用到的那一段里，**原件里有一格只放了公式、又没存下算好的结果**——"
                 "抽取时那一格读回来是空的（有时整行也跟着被并掉），搬过去会少算它，所以已按计算结果值写入。"
                 "把原件在表格软件里打开、另存一次再重排，那一格的值就能一起带上；"
                 "或者改走小改就地精修，公式连同结果原样保住。"),
    ("gonerow", "还有 %d 个公式**自己就在那样一行上**（整行只有这个公式、又没存下算好的结果）——"
                "抽取时整行读回来是空、被并掉了，产出表里没有对应的那一行，这几条既没搬过去、"
                "也没有算好的值可落。要原样保住请改走小改就地精修。"),
)
_FORMULA_BAD_CODES = frozenset(c for c, _s in _FORMULA_BAD_LABEL) | {"__shape__"}  # __shape__ 另有专门一句

# —— C1-A·喂模型前把图片行换成「不含任何切句符」的记号 ——
# 为什么不能直接把 `![](原图3)` 交给模型：
#   ① digest._chunk 的切句正则是 (?<=[。！？!?\n])，**半角 `!` 就是句末符** —— `![](原图3)` 会被切成
#      "!" 和 "[](原图3)" 两个片段，贪心攒段的边界一旦落在两者之间，图片记号就被拦腰截断（真实可复现）；
#   ② 模型爱把 markdown 图片语法「翻译」或改写；③ 也常顺手删掉一行「看不懂的语法」。
# 换成 @@OWLAGENT_SRCIMG_N@@ 三件事一次躲开（与 docimages.extract_images 的 @@OWLAGENT_IMAGE_k@@ 同族写法），
# 模型回来后再换回去。**绝不去改 digest._chunk**：那是 map-reduce 共用件，改它＝弱化别人。
_SRC_IMG_MARK_RE = re.compile(r"@@OWLAGENT_SRCIMG_(\d{1,5})(?:_A(\d{1,5}))?@@")
_SRC_IMG_MD_RE = re.compile(r"!\[([^\]]*)\]\(\s*原图(\d{1,5})\s*\)")
_SRC_IMG_SYS_HINT = ("④ 原文里形如 @@OWLAGENT_SRCIMG_3@@ 的记号是原件里的图片占位，"
                     "**必须原样保留、不得改写/翻译/删除**，位置可以随重排移动。")


def _mask_source_images(md: str):
    """`![说明](原图N)` → `@@OWLAGENT_SRCIMG_N@@`（喂模型前）→ 返回 (遮罩后的 md, 说明文字表)。

    **alt（方括号里的说明文字）也是内容，一个字都不许吞**：四个抽取器自己发的都是空 alt，
    但 md/txt 源文件是把用户原文**原样**当 src_md 的，用户自己写的 `![公司LOGO说明](原图1)`
    从前会在 mask→unmask 一个来回后变成 `![](原图1)`，说明文字凭空消失（顶到「绝不丢字」）。
    空 alt 走 `@@OWLAGENT_SRCIMG_N@@`（与改前逐字一致·零回归），非空 alt 才加 `_A<槽位>` 后缀
    把说明文字寄存在返回的表里 —— 记号里照旧一个切句符都没有（见上方注释里的三条理由）。"""
    if not md or "原图" not in md:
        return md, {}
    alts: dict = {}

    def _sub(m):
        alt, n = m.group(1), m.group(2)
        if not alt:
            return "@@OWLAGENT_SRCIMG_%s@@" % n
        k = len(alts) + 1
        alts[k] = alt
        return "@@OWLAGENT_SRCIMG_%s_A%d@@" % (n, k)

    return _SRC_IMG_MD_RE.sub(_sub, md), alts


def _unmask_source_images(md: str, alts: dict = None) -> str:
    """`@@OWLAGENT_SRCIMG_N@@` → `![](原图N)`（模型回来后）；带 `_A<槽位>` 的把说明文字原样还回去。
    alts 缺省＝没有说明文字要还（模型凭空造出来的槽位号同理，按空 alt 还原、绝不抛）。"""
    if not md or "@@OWLAGENT_SRCIMG_" not in md:
        return md
    tab = alts or {}

    def _sub(m):
        alt = ""
        if m.group(2):
            try:
                alt = tab.get(int(m.group(2))) or ""
            except (TypeError, ValueError):  # 记号被模型改花了：退回空 alt，图本身照旧带回来
                alt = ""
        return "![%s](原图%s)" % (alt, m.group(1))

    return _SRC_IMG_MARK_RE.sub(_sub, md)


def _md_row_cell_spans(line: str) -> list:
    """一行 markdown 表格行 → 每个单元格内容在**原行**里的 (起, 止) 下标；不是表格行就返回 []。

    **转义感知**：抽取器（docextract._md_escape_cell）会把格里的 `|` 写成 `\\|`（内容不丢、只为不破坏表结构），
    所以切行时 `\\|` 是格**里面**的一个真竖线、不是列分隔符——这与 docgen._split_table_row 是同一把尺。
    裸 `split("|")` 会把「合计|小计」这一格切成两半、整行列数凭空多出来、后面的格集体错位：
    2026-09-06 真机实测，回填一次公式就把「备注|说明」整格吃掉、`合计|小计` 打散成 `合计\\` + `小计`、
    公式还落到了错的列（顶到「绝不丢字/绝不丢数据」）。
    返回**下标**而不是切好的字符串：回填时只换目标那一段、绝不重拼整行——重拼就是把转义再拆一遍。"""
    s = line.strip()
    if len(s) < 2 or not (s.startswith("|") and s.endswith("|")):
        return []
    off = len(line) - len(line.lstrip())      # strip 掉的前导空白：下标要补回去才对得上原行
    spans, start, i, n = [], 1, 1, len(s)
    while i < n:
        c = s[i]
        if c == "\\":
            i += 2                            # 反斜杠转义：连它后面那个字符一起跳过（`\|` 是内容）
            continue
        if c == "|":
            spans.append((start, i))
            start = i + 1
        i += 1
    if start < n:                             # 收尾竖线被转义了（行本身不规整）：剩下的整段当最后一格，绝不丢
        spans.append((start, n))
    return [(a + off, b + off) for a, b in spans]


def _md_tables(md: str) -> list:
    """把一份 markdown 里的表格块按出现顺序切出来：[{"rows": [行号…], "cells": [[格…]…], "spans": [[(起,止)…]…]}]。
    只认「整行以 | 开头并以 | 结尾」的连续块，第 2 行是 --- 分隔行（xlsx 抽取器发的就是这个形状）。
    公式回填要拿它比「重排前后表格形状一不一样」，形状不一样就一个公式都不回填；
    spans 让回填能**只动目标那一格**（见 _md_row_cell_spans 的注释）。"""
    lines = str(md or "").split("\n")
    tables: list = []
    i, n = 0, len(lines)
    while i < n:
        s = lines[i].strip()
        if s.startswith("|") and s.endswith("|") and i + 1 < n and set(lines[i + 1].strip()) <= set("|- :"):
            rows, cells, spans = [], [], []
            j = i
            while j < n:
                sp = _md_row_cell_spans(lines[j])
                if not sp:
                    break
                if j != i + 1:      # 跳过 --- 分隔行
                    rows.append(j)
                    cells.append([lines[j][a:b].strip() for a, b in sp])
                    spans.append(sp)
                j += 1
            tables.append({"rows": rows, "cells": cells, "spans": spans})
            i = j
            continue
        i += 1
    return tables


def _same_table_shape(a: list, b: list) -> bool:
    """两份 markdown 的表格形状是否完全一致（张数、每张的行数与列数都相等）。"""
    if len(a) != len(b) or not a:
        return False
    for x, y in zip(a, b):
        if len(x["cells"]) != len(y["cells"]):
            return False
        for rx, ry in zip(x["cells"], y["cells"]):
            if len(rx) != len(ry):
                return False
    return True


# A1 式单元格引用：前后都不许贴字母/数字/点（免得把 `LOG10(` 的 10 当行号），后面也不许是左括号（那是函数名）。
_A1_REF_RE = re.compile(r"(?<![A-Za-z0-9_.$])(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![A-Za-z0-9_(])")


def _a1_col_num(letters: str) -> int:
    """A1 式列字母 → 列序号（1 基）：A=1、Z=26、AA=27。只给「公式圈没圈住自己那一格」的自检用。"""
    n = 0
    for ch in str(letters).upper():
        n = n * 26 + (ord(ch) - 64)
    return n


def _pair_range_refs(seg: str, ms: list) -> list:
    """一段公式本体里，哪些 A1 引用其实是**区间的两个端点**（`B2:B4`）→ 每个引用一条口径。

    返回与 ms 等长的列表：`"cell"` ＝ 独立的单格引用，`"lo"` / `"hi"` ＝ 某个区间的下 / 上端点
    （按**原件行号**判谁下谁上，`B4:B2` 这种反着写的也照样认对）。

    为什么非分不可：单格引用与区间端点的「搬不动时怎么办」根本不同——
    区间端点落在被丢掉的空行上可以往区间**里面**钳（空行对 SUM 贡献 0，钳完算出的数与原件逐字一致），
    单格引用落在空行上则**没有等价落点**（钳到哪一行都会凭空多算一个数），只能判搬不了、退回按值落。
    相邻两个引用之间只隔一个 `:`（允许两侧有空白，Excel 认 `B2 : B4`）才算一对；
    `MAX(A1,B2)` 中间隔的是逗号，不成对。"""
    kinds = ["cell"] * len(ms)
    j = 0
    while j + 1 < len(ms):
        if seg[ms[j].end():ms[j + 1].start()].strip() == ":":
            a, b = int(ms[j].group(4)), int(ms[j + 1].group(4))
            kinds[j], kinds[j + 1] = ("lo", "hi") if a <= b else ("hi", "lo")
            j += 2                       # 端点已配对：`A1:A2:A3` 这种畸形写法里第三个当独立引用，不再往前串
            continue
        j += 1
    return kinds


# —— 判据①：公式本体必须**整条都解析得出**认得的引用，否则一律判搬不了（2026-09-06 第四轮收口）——
# 为什么收窄到「可证明安全的子集」：markdown 往返本身有损，「猜」出来的落点已实测产出过
# 循环引用、数字翻倍、#NAME?、以及恒等于 0。而退回按值落是**基线本来就有的正确行为**
# （原先根本没有公式回填），所以收窄边界不是弱化能力——是把「可能给出错数」换成
# 「给出对的数 + 回执说清公式没搬过来」。一个指错格的公式比没有公式糟得多。
#
# 整列引用（`B:B` / `$A:$B`）：Excel 里就是「这一列从头到尾」。产出表在数据上方多出的标题条、
# 副标题、表头都是文字，SUM/AVERAGE 这族一概不计——原件与产出**值等价**，显式放行。
_WHOLE_COL_RE = re.compile(r"(?<![A-Za-z0-9_.$])\$?([A-Za-z]{1,3})\s*:\s*\$?([A-Za-z]{1,3})(?![A-Za-z0-9_(])")
# 整行引用（`2:2` / `$2:$2`）：只有数字、没有列字母。产出里行号整体挪了位，「原件的第 2 整行」
# 在产出里根本不是同一行；整行区间还会把公式自己那一格所在的整行圈进来。没有等价落点 → 判搬不了。
_WHOLE_ROW_RE = re.compile(r"(?<![A-Za-z0-9_.$])\$?\d{1,7}\s*:\s*\$?\d{1,7}(?![A-Za-z0-9_.])")
# 数字字面量（含小数/科学计数/百分号）：`1.5E3` 里的 E3 不是引用，`B2*2` 里的 2 不是行号。
_NUM_LIT_RE = re.compile(r"\d+(\.\d+)?([Ee][+-]?\d+)?%?")
# 函数调用名（口径与 docgen_xlsx._safe_formula 里那句 findall 一致，别各写一份）
_FN_CALL_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_.]*)\s*\(")
# 上面几类都抹掉之后，公式本体里**还允许剩下**的字符：运算符、括号、分隔符、区间冒号、
# 绝对引用的 $、空白。剩下任何字母/下划线/汉字都是**裸标识符**——命名区域（`=SUM(金额区)`）、
# TRUE/FALSE、表名之类，产出表里根本没有那个东西，猜不出来也不许猜。
_FORMULA_LEFTOVER_OK = set("+-*/^&<>=(),;:%.$ \t")


def _blank(m) -> str:
    """把匹配到的一段换成等长空白——只为「抹掉已认出的成分、看还剩什么」，下标一格不挪。"""
    return " " * len(m.group(0))


def _formula_refs_all_recognized(body: str) -> bool:
    """判据①：公式本体是不是**整条**都解析得出认得的引用形态。

    认：函数调用名、A1 单格/区间引用、整列引用（`B:B` / `A:B`·值等价，显式放行）、数字字面量、运算符。
    不认（一律判搬不了、退回按值落）：整行区间（`2:2`）、命名区域（`=SUM(金额区)`）、跨表引用、
    以及任何**非函数名的裸标识符**。引号不成对也归这一类——分不清哪段是字符串就不猜。"""
    segs = str(body).split('"')
    if len(segs) % 2 == 0:
        return False
    for i in range(0, len(segs), 2):        # 偶数段＝引号外的公式本体；引号里是文字，一个字都不当引用
        seg = segs[i]
        if _WHOLE_ROW_RE.search(seg):
            return False
        rest = _FN_CALL_RE.sub(_blank, seg)          # 函数名连同左括号一起抹掉（右括号留给下面那道字符闸）
        rest = _WHOLE_COL_RE.sub(_blank, rest)       # 整列引用：放行
        rest = _A1_REF_RE.sub(_blank, rest)          # A1 单格/区间端点
        rest = _NUM_LIT_RE.sub(_blank, rest)         # 数字字面量（排在引用之后，免得先把 B2 的 2 吃掉）
        if any(ch not in _FORMULA_LEFTOVER_OK for ch in rest):
            return False
    return True


def _formula_ref_rows(body: str):
    """公式引用到了**哪几行** → (区间列表 [(下, 上)…], 单格行号列表, 是否含整列引用)。
    判据③（被引用的行内容必须逐字一致）拿它框定「要比哪几行」——只比被引用到的行、不比整表：
    别的行怎么重排都不影响这条公式，一律拿整表去比就是白丢一堆本来能带回的公式（铁律 0）。"""
    spans, lone, whole = [], [], False
    segs = str(body).split('"')
    for i in range(0, len(segs), 2):
        seg = segs[i]
        if _WHOLE_COL_RE.search(seg):
            whole = True                     # 整列＝这张表的每一行都被引用到
        ms = list(_A1_REF_RE.finditer(seg))
        kinds = _pair_range_refs(seg, ms)
        k = 0
        while k < len(ms):
            if kinds[k] in ("lo", "hi") and k + 1 < len(ms):
                a, b = int(ms[k].group(4)), int(ms[k + 1].group(4))
                spans.append((min(a, b), max(a, b)))
                k += 2
                continue
            lone.append(int(ms[k].group(4)))
            k += 1
    return spans, lone, whole


def _formula_ref_cols(body: str) -> set:
    """公式引用到了**哪几列**（0 基）——判据②要逐列去问「产出里这一列会不会被写成文本」。
    区间跨列时把中间的列全算上（`A2:C4` ＝ A/B/C 三列）；整列引用 `A:B` 同理。"""
    cols: set = set()
    segs = str(body).split('"')
    for i in range(0, len(segs), 2):
        seg = segs[i]
        for m in _WHOLE_COL_RE.finditer(seg):
            a, b = _a1_col_num(m.group(1)), _a1_col_num(m.group(2))
            cols.update(range(min(a, b) - 1, max(a, b)))
        ms = list(_A1_REF_RE.finditer(seg))
        kinds = _pair_range_refs(seg, ms)
        k = 0
        while k < len(ms):
            if kinds[k] in ("lo", "hi") and k + 1 < len(ms):
                a, b = _a1_col_num(ms[k].group(2)), _a1_col_num(ms[k + 1].group(2))
                cols.update(range(min(a, b) - 1, max(a, b)))
                k += 2
                continue
            cols.add(_a1_col_num(ms[k].group(2)) - 1)
            k += 1
    return cols


_ROW_INF = 1 << 30      # 整列引用（`B:B`）的行上界：这一列从第 1 行到表尾，没有上限


def _formula_ref_boxes(body: str) -> list:
    """公式引用到的**格子**，按矩形块给：[(行下, 行上, 列下 0 基, 列上 0 基)…]，行列都是闭区间。

    为什么不拿 `_formula_ref_rows` × `_formula_ref_cols` 叉乘：叉乘会把根本没被引用的格子也算进来
    （`=A2+B3` 叉乘出 A2/A3/B2/B3 四格，实际只引了两格），禁区按叉乘去判就会白拒一批
    压根碰不到禁区那一格的公式（铁律 0）。整列引用的行上界记 _ROW_INF。"""
    boxes: list = []
    segs = str(body).split('"')
    for i in range(0, len(segs), 2):        # 偶数段＝引号外的公式本体；引号里是文字，一个字都不当引用
        seg = segs[i]
        for m in _WHOLE_COL_RE.finditer(seg):
            a, b = _a1_col_num(m.group(1)), _a1_col_num(m.group(2))
            boxes.append((1, _ROW_INF, min(a, b) - 1, max(a, b) - 1))
        ms = list(_A1_REF_RE.finditer(seg))
        kinds = _pair_range_refs(seg, ms)
        k = 0
        while k < len(ms):
            if kinds[k] in ("lo", "hi") and k + 1 < len(ms):
                r1, r2 = int(ms[k].group(4)), int(ms[k + 1].group(4))
                c1, c2 = _a1_col_num(ms[k].group(2)), _a1_col_num(ms[k + 1].group(2))
                boxes.append((min(r1, r2), max(r1, r2), min(c1, c2) - 1, max(c1, c2) - 1))
                k += 2
                continue
            r, c = int(ms[k].group(4)), _a1_col_num(ms[k].group(2))
            boxes.append((r, r, c - 1, c - 1))
            k += 1
    return boxes


def _covers_blocked_formula_cell(body: str, blocked, rows_sorted=None) -> bool:
    """判据⑥：这条公式的引用，圈到「产出里注定是空的、可原件里其实有值」的格子了吗。

    `blocked`＝{原件行号(1 基): 列号集合(0 基)}；列号给 `None` 表示**整行每一列**（拿不到列坐标时的更严档）。
    危险的实体是**格**不是行——2026-09-06 第六轮返工的根因就在这：从前只把「整行被并掉」的行划进禁区，
    可「我们读不到值」与「那一行有没有被并掉」根本是两件事。装进 blocked 的是下面这两类格子——
    **前提是抽取器给得出公式格坐标**（formula_cells / formula_live_cells）；给不出时两半都只剩
    「=…」原文表那点覆盖面，没有原文的形态（数组公式）就漏在外面。别把这份清单读成「全集」：

      · 整行被并掉的（抽取器 formula_dropped_rows / formula_dropped_cells）：那一行读回全是 None，
        _row_has_content 判它为空行、整行并掉，可它在表格软件里其实有值；
      · **行还在、只有这一格是空的**：公式格没存过缓存值（data_only 读回 None），而它自己那条公式
        又被判据①②③④⑤ 任一条拒了、没能回填进产出——那一格在产出里就是**空**。
        只要那一行还有别的东西撑着（一个文字标签、一个 0、同行另一个有缓存值的公式、图的锚点记号…），
        整行就留下来、压根不会进「被丢掉的行」那份名单。

    为什么按「覆盖到就拒」而不是按排布分档：**少算与端点钳没钳无关**。2026-09-06 实测：`=SUM(B2:B4)`，
    B3 是这样一格（值 20），两个端点都精确落在留存行上、根本没走钳位，搬过去照旧算出 40（原件 60）；
    换 AVERAGE 20→15、MAX 30→20、COUNT 3→2，空格在区间头 / 中间 / 尾三种排布全中。

    这里**在原件坐标系里**问覆盖（blocked 的行号就是原件行号），钳位只会把产出区间缩得更小，
    所以「原件区间覆盖到」是「产出会少算」的超集，宁可少搬也绝不给错数。
    整列引用（`B:B`）＝这一列每一行都被圈进去，禁区里这一列上有一格就必然覆盖到。

    rows_sorted：可选，blocked 的行号**已排好序**的那份。调用方在不动点循环里一轮算一次传进来，
    这里就只用二分找落在引用行区间里的那几行——满盘公式的大表上，这一条把每次判断从
    「扫一遍整个禁区」降成「二分 + 命中的那几行」（实测 2000 级深的链 89 秒 → 6 秒）。"""
    if not blocked:
        return False
    boxes = _formula_ref_boxes(body)
    if not boxes:
        return False
    rows = rows_sorted if rows_sorted is not None else sorted(int(r) for r in blocked)
    for lo, hi, c0, c1 in boxes:
        j = bisect.bisect_left(rows, lo)
        while j < len(rows) and rows[j] <= hi:
            cols = blocked[rows[j]]
            if cols is None or any(c0 <= int(c) <= c1 for c in cols):
                return True
            j += 1
    return False


def _clamp_allowed(body: str) -> bool:
    """判据④分档：这条公式的区间端点，允许往区间**里面**钳一格吗。

    分档表在 docgen_xlsx._CLAMP_SAFE_FUNCS（**故意与安全白名单挨着放**，防两处漂开）。
    公式里出现的函数全都在那张表里才准钳（SUM/AVERAGE/MAX/MIN/COUNT/PRODUCT/MEDIAN/LARGE/SMALL
    这批忽略空格，钳完算出的数与原件逐字一致）；只要出现一个结果依赖**区间长度或位次**的
    （COUNTBLANK 数的就是空格、COUNTA/SUBTOTAL 随长度变、INDEX/MATCH 看位次），
    两个端点就必须精确落在留存行上、**且区间里一行都不许被丢掉**，否则判搬不了、退回按值落。"""
    from .docgen import _CLAMP_SAFE_FUNCS   # 经 docgen 转口：docgen_xlsx 反向 import docgen，冷进程直引会炸

    return all(fn.upper() in _CLAMP_SAFE_FUNCS for fn in _FN_CALL_RE.findall(str(body)))


def _shift_formula_rows(body: str, shift, self_cell=None, bounds=None, clamp=True, why=None):
    """把公式里的 A1 式引用搬到它在产出表里的新行号；搬不安全就返回 None（调用方退回按值落，绝不硬填一个错公式）。

    shift 可以是**整数**（所有引用一律平移这么多行）或**行号映射函数**
    （`f(原件行号, 口径)` → 产出行号 1 基，返回 None ＝ 这一条搬不了；口径见 _pair_range_refs）。
    self_cell=(列序号 1 基, 产出行号) ＝ 公式自己那一格在产出里的落点；bounds=(首行, 末行) ＝ 产出表的真实数据边界。
    这两个给了就开**与排布无关的两条不变量自检**（回填前最后一道闸，见下）。

    为什么非搬不可：重排是**重新生成**一张表，产出里表格上方会多出标题条/副标题行，
    原件的 `=SUM(B2:B3)` 落到新表时那两行数据已经往下挪了——照抄就指到表头/标题行、算出个错数。
    为什么还要能**逐条**搬（而不是一个 delta 走天下）：原表里整行全空的行在抽成 markdown 时
    会被过滤掉，「表头 / 数据 / 空行 / 合计」这种常见排布里，合计行自己的位移与它引用的数据行
    根本不一样——统一平移就会把 `=SUM(B3:B4)` 搬成指向表头、甚至指到公式自己那一格（循环引用）。
    原件里本来是**对的计算结果值**，换成一个错公式是能力倒退（铁律 0），所以要么搬对、要么老实退回值。
    双引号里的字符串一概不碰：`TEXT(A1,"Q1")` 里的 Q1 是文字不是引用，跟着平移就把用户的字改了。

    **两条不变量**（2026-09-06 第三轮：靠穷举排布堵不住，改成钉不变量）：
      ① 产出的公式绝不许把**自己那一格**圈进去——循环引用一出现，原件里那个对的数就没了；
      ② 每个引用都不许越过**这张表在产出里的真实数据边界**——越过去要么落到标题条、要么落到表外的空白，
         都不是原件那一格。真凶正是从前的「等距外推」：`=SUM(B2:B4)`（B4 是空行）被外推成 `=SUM(B3:B5)`，
         B5 恰是合计行自己；`=SUM(B2:B10)`（留余量写法）更是外推到 B11、直接冲出表外。
    这两条与具体排布、具体样本无关——但它们**只管自己那两件事**（不圈自己、不越界）。
    别把它读成「有了不变量就不必再管排布了」：本函数之外的那些缝（读不到值的公式格、
    目标列会变成文本、被引用行内容变了）由判据②③⑥各自负责，跟这两条不变量无关。

    clamp=False（判据④的另一档）：**不许**把端点往区间里钳——两个端点都得精确落在留存行上，
    **且区间长度必须原样保住**（＝lo..hi 之间一行都没被丢掉）。结果依赖区间长度或位次的函数
    （COUNTBLANK/COUNTA/SUBTOTAL/INDEX/MATCH…）走这一档，分档由调用方按 _clamp_allowed 判
    （表在 docgen_xlsx._CLAMP_SAFE_FUNCS）。只管端点是不够的：空行落在**区间中间**时两端都还精确，
    区间却短了一行——实测 `=COUNTBLANK(B2:B4)` 算出 0（原件 1）、`=INDEX(B2:B4,3)` 直接 #REF!。
    why：可选出参，搬不动时往里追加**一个分类码**，回执照它逐类说清到底卡在哪一条判据——
    `ref`＝引用形态不认得 / `drop`＝端点落在被抽取器丢掉的行上 / `bounds`＝越过这张表的边界 /
    `self`＝圈住了公式自己那一格。只报「搬不了」而不说是哪一类，用户没法判断要不要改走就地精修。"""
    def _note(code: str):
        if isinstance(why, list):
            why.append(code)
        return None

    if isinstance(shift, int) and not shift and self_cell is None and bounds is None:
        return body                      # 老口径：一格都不挪且没开自检 → 逐字不动（零回归）
    segs = str(body).split('"')
    if len(segs) % 2 == 0:      # 引号不成对：分不清哪段是字符串 → 不猜，退回按值落
        return _note("ref")
    self_col = int(self_cell[0]) if self_cell else None
    self_row = int(self_cell[1]) if self_cell else None
    bad = False

    def _map(m, kind):
        src = int(m.group(4))
        if not clamp and kind in ("lo", "hi"):
            kind = "cell"            # 判据④：位次/长度敏感的函数不许钳，端点必须精确落在留存行上
        row = (src + shift) if isinstance(shift, int) else shift(src, kind)
        if row is None:
            _note("drop")            # 这一行在产出里没有等价落点（原件里它整行全空、被抽取器并掉了）
            return None
        if row < 1 or row > 1048576:
            _note("bounds")
            return None
        if bounds is not None and not (bounds[0] <= row <= bounds[1]):
            return _note("bounds")   # 不变量②：越过这张表的真实数据边界＝指到别的东西了
        return row

    # 不变量①对**整列引用**同样成立：`=SUM(B:B)` 写在 B 列就是循环引用（整列必然圈住自己那一格）。
    # 整列引用没有行号、不参与上面的行号平移，所以在这里单独过一遍这条闸。
    if self_col is not None:
        for i in range(0, len(segs), 2):
            for m in _WHOLE_COL_RE.finditer(segs[i]):
                a, b = _a1_col_num(m.group(1)), _a1_col_num(m.group(2))
                if min(a, b) <= self_col <= max(a, b):
                    return _note("self")

    def _covers_self(cols, rows) -> bool:
        """不变量①：产出的这个引用/区间把公式自己那一格圈进去了吗（行、列都落在里面才算）。
        只看行不看列会把 `B5 = A5*2` 这种同一行、不同列的正常写法误杀＝白丢一条能带回的公式。"""
        if self_col is None:
            return False
        return min(cols) <= self_col <= max(cols) and min(rows) <= self_row <= max(rows)

    for i in range(0, len(segs), 2):   # 偶数段＝引号外的公式本体，奇数段＝字符串字面量
        seg = segs[i]
        ms = list(_A1_REF_RE.finditer(seg))
        if not ms:
            continue
        kinds = _pair_range_refs(seg, ms)
        rows: list = []
        for m, kind in zip(ms, kinds):
            row = _map(m, kind)
            if row is None:
                bad = True
                break
            rows.append(row)
        if bad:
            break
        k = 0
        while k < len(ms):
            if kinds[k] in ("lo", "hi") and k + 1 < len(ms):
                lo, hi = (rows[k], rows[k + 1]) if kinds[k] == "lo" else (rows[k + 1], rows[k])
                if lo > hi:
                    # 钳完上下端点交叉了＝原件这个区间里一条留下来的行都没有（整段全是被丢掉的空行）。
                    # 产出里没有与之等价的一段，别硬凑一个——退回按值落。
                    _note("drop")
                    bad = True
                    break
                if not clamp:
                    # 判据④的另一半：位次/长度敏感的那批，**区间里被丢掉的行同样要命**——
                    # 光要求两个端点精确落在留存行上还不够，中间少一行照样改结果。实测（2026-09-06）：
                    # `=COUNTBLANK(B2:B4)`（B3 是空行）两端都在留存行上，搬成 `=COUNTBLANK(B3:B4)`
                    # 算出 0，而原件是 1；`=INDEX(B2:B4,3)` 搬成 `=INDEX(B3:B4,3)` 直接 #REF!，原件是 20。
                    # 所以这一档改判**区间长度必须原样保住**（等价于「lo..hi 之间一行都没被丢掉」，
                    # 因为留存行是按序一一映射的），否则判搬不了、退回按值落。
                    # SUM/AVERAGE 那一档不受影响：空行本来就不参与运算，少几行值等价（能力不减）。
                    s_a, s_b = int(ms[k].group(4)), int(ms[k + 1].group(4))
                    if hi - lo != abs(s_b - s_a):
                        _note("drop")
                        bad = True
                        break
                cols = (_a1_col_num(ms[k].group(2)), _a1_col_num(ms[k + 1].group(2)))
                if _covers_self(cols, (lo, hi)):
                    _note("self")
                    bad = True
                    break
                k += 2
                continue
            if _covers_self((_a1_col_num(ms[k].group(2)),), (rows[k],)):
                _note("self")
                bad = True
                break
            k += 1
        if bad:
            break
        out, last = [], 0
        for m, row in zip(ms, rows):
            out.append(seg[last:m.start()])
            out.append("%s%s%s%d" % (m.group(1), m.group(2), m.group(3), row))
            last = m.end()
        out.append(seg[last:])
        segs[i] = "".join(out)
    return None if bad else '"'.join(segs)


def _dest_row_lookup(src_rows: list, header_dest: int):
    """造一把「原件行号(1 基) → 产出行号(1 基)」的查表器给 _shift_formula_rows 用。

    src_rows[k] ＝ markdown 表第 k 行（k=0 是表头）在**原件**里的行号；产出里这一行落到 header_dest+k。
    原件里被过滤掉的行、以及这张表范围之外的行不在表里，`_lookup(r, kind)` 按口径分开处理：

      · kind="lo" / "hi"（**区间端点**）：钳到区间**里面**最近一条留下来的行。
        抽取器过滤掉的是「data_only 读回整行全是 None」的行（docextract._row_has_content 是唯一真源）。
        走到这一支的行都是**真空行**：表格软件里也没有值，对 SUM 贡献 0，表外与尾部同样是空行，
        所以钳进来算出的数与原件逐字一致——`=SUM(B2:B4)`（B4 空行）钳成 `=SUM(B3:B4)` 还是 30。
        不能一刀切成「端点落空行就整条不填」：`=SUM(B2:B100)` 这种「留余量」写法极常见，
        一刀切就是白白丢掉一条本来能带回来的公式＝弱化能力。钳一格安不安全按函数分档
        （_clamp_allowed / docgen_xlsx._CLAMP_SAFE_FUNCS），位次与长度敏感的那批本来就走不到这一支。
        **另一种「读回全 None」的格不许走到这里**：第三方库产出、从没在表格软件里打开保存过的 xlsx
        公式格没有缓存值，data_only 读回也是 None——它在表格软件里其实是有值的，我们只是读不到。
        这种格一进区间就会少算，**且与钳位无关**：它落在区间正中间、两个端点都精确落在留存行上时
        照样少算（实测 SUM 60→40、AVERAGE 20→15、MAX 30→20、COUNT 3→2）。所以它不在这里分档，
        而是在上游被判据⑥（_covers_blocked_formula_cell）按「引用只要圈到那一格就整条不填」拦掉。
        判据⑥按**格**划禁区，所以走到本函数钳位这一支的、被引用列上的那一格，是「原件里确实空着」
        的格：整行被并掉的行读回全是 None，其中是公式格的那些已被判据⑥ 拦下，剩下的就是真的没值。
        前提是采集器给得出公式格坐标（formula_cells）。**给不出时这句话不成立**：抽取侧那时退回的是
        「=…」原文表，数组公式一类没有原文、根本不在里面，那一格既不进禁区也拦不住——
        只写事实，不写「另一档同样拦得住」这种没验过的话（2026-09-06 实测打穿过一次）。
      · kind="cell"（**单格引用**）：只有原件那一行真进了产出表才有落点，否则返回 None。
        单格引用指向空行时**没有等价落点**：`=B3+B4`（B3 是空行、原值 20）钳成 `=B3+B4` 得 30、
        外推成 `=B4+B4` 得 40，怎么挪都在凭空多算一个数——只能判搬不了、退回按值落并如实说。

    从前这里是「按最近一条映射等距外推」，外推出来的行号会落到公式自己那一行甚至更下面
    （2026-09-06 复核实测三例：循环引用两例、数字翻倍一例），已换成上面这套。"""
    import bisect

    dst = [header_dest + k for k in range(len(src_rows))]
    exact = dict(zip(src_rows, dst))

    def _lookup(r: int, kind: str = "cell"):
        v = exact.get(r)
        if v is not None:
            return v
        if not src_rows:
            return None
        if kind == "lo":                                   # 区间下端点：往下钳到第一条 ≥ r 的留存行
            j = bisect.bisect_left(src_rows, r)
            return dst[j] if j < len(src_rows) else None
        if kind == "hi":                                   # 区间上端点：往上钳到最后一条 ≤ r 的留存行
            j = bisect.bisect_right(src_rows, r) - 1
            return dst[j] if j >= 0 else None
        return None                                        # 单格引用落在被丢掉的行上：没有等价落点

    return _lookup


def _dest_sections(new_md: str, doc_title: str) -> list:
    """重排稿在产出工作簿里会被切成哪几段（第 i 段＝第 i 张 markdown 表）→ [section…]；算不出就返回 []。

    拿到 section 之后，**两件事都从生成器自己那一处真源问**、绝不在这边另算一遍：
      · 表头落在第几行 → docgen_xlsx.section_header_row；
      · 哪几列会被写成数值列 → docgen_xlsx.section_numeric_cols（判据②）。"""
    try:
        from .docgen import _parse_xlsx_sections, _title_and_body
        # 与 markdown_to_xlsx 入口同一道预处理（同样的 doc_title、同样先过 _title_and_body）——
        # 少走一步就可能少/多算一行标题条，公式就整体差一行。只跳过 docimages.resolve_all：
        # 它是取图的 I/O，xlsx 的图都嵌在表格**格子里**、动不了段落结构（跳过它才不会白取一遍图）。
        t, md = _title_and_body(doc_title, new_md)
        return _parse_xlsx_sections(t, md)
    except Exception:  # noqa: BLE001 算不出就当算不出（调用方按「不回填」处理），绝不连累主功能
        return []


def _dest_col_roles(sec: dict):
    """产出里这一段的列角色 → (数值列集合, 「整列一格数都没有」的列集合, 表头那一行的格, 列数)。

    判据②要问的其实是两件事：
      ① 这一列会不会被写成**数值列**——不会，`=SUM(B2:B9)` 落进去就恒等于 0（真凶：表格上方多一行
         报表大标题、金额列里混一格「暂无」，整列都会掉成文本）；
      ② 若不是数值列，**这一列本来就一格数都没有**吗——是的话原件与产出都贡献 0，值等价，
         照旧放行（`=SUM(A2:B4)` 圈进「项目」这种纯文字列是极常见的写法，一刀切掉就是白丢能力）。
    「一格数都没有」用的是 docgen_xlsx.cell_looks_numeric——与列级判定里那一句同一把尺。
    表头那一行单独带出来：表头格恒按**文本**写（_build_sheet 用 _cell 而不是 _data_cell），
    原件首行若是数字（无表头的表），产出里它就不参与计算了——这一格必须一并挡住。"""
    from .docgen import section_layout, cell_looks_numeric

    header, rows, ncols, _pics, _cw, _left, _right, numeric = section_layout(sec)
    plain = {c for c in range(ncols)
             if not any(cell_looks_numeric(r[c]) for r in rows if c < len(r))}
    return numeric, plain, list(header or []), ncols


def _count_docx_external_links(blob: bytes, links: dict) -> int:
    """数产出的 docx 里**真建成了外部关系**的超链接用了几处（只认原件带过来的那些网址）。

    为什么不数重排稿 markdown 里还剩几个 `](网址)`：那只证明「文字里还写着这串网址」，
    证明不了 docgen 真把它渲成了 `w:hyperlink` —— 网址里带空格的那种会被行内记号正则拒掉、
    整串 `[文字](网址)` 当正文印出来，照 markdown 数就会把「其实只剩一行字」说成
    「已随重排原样带过来」（反方向的假话·2026-09-06 复核实测）。
    这里读产出文件本身，是唯一改不了口的真源；读不出来就返回 0（宁可少报也绝不多报）。"""
    if not links:
        return 0
    try:
        import io as _io
        import zipfile as _zip
        want = {str(u) for u in links.values() if u}
        with _zip.ZipFile(_io.BytesIO(blob)) as z:
            rels = z.read("word/_rels/document.xml.rels").decode("utf-8", "replace")
            doc = z.read("word/document.xml").decode("utf-8", "replace")
    except Exception:  # noqa: BLE001 读不出产出（理论上不该发生）→ 一条都不认，只会少报
        return 0
    rids = []
    for m in re.finditer(r"<Relationship\b[^>]*?/?>", rels):
        tag = m.group(0)
        if 'TargetMode="External"' not in tag:
            continue
        rid = re.search(r'\bId="([^"]+)"', tag)
        tgt = re.search(r'\bTarget="([^"]*)"', tag)
        if not rid or not tgt:
            continue
        url = (tgt.group(1).replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
               .replace("&quot;", '"').replace("&apos;", "'"))
        if url in want:
            rids.append(rid.group(1))
    # 关系是按地址去重的（同一地址只落一个 rId），但盘点数的是**用了几处**——按用处数才对得上。
    return sum(doc.count('<w:hyperlink r:id="%s"' % r) for r in rids)


def _referenced_rows_verbatim(body: str, srcs: list, src_cells: list, new_cells: list, skip: dict, ti: int) -> bool:
    """判据③：**被这条公式引用到的那些行**，其非公式格的文本与原件逐字一致吗。

    只比被引用到的行、不比整表——别的行怎么重排都不影响这条公式，拿整表去比就是白丢能力（铁律 0）。
    公式格自己不比：原件那一格给的是缓存的计算结果值，产出那一格待会儿要换成公式原文，本来就不同。
    为什么非比不可：模型按「金额从大到小」把两行对调、形状一字不差，`=B2*2` 搬过去照旧是 `B2*2`，
    可 B2 已经换成别人的数了——实测算出 40，而原件是 20（2026-09-06 第四轮围攻）。"""
    spans, lone, whole = _formula_ref_rows(body)
    if whole:
        want = set(range(len(srcs)))          # 整列引用＝这张表每一行都被引用到
    else:
        want = {k for k, r in enumerate(srcs)
                if r in lone or any(lo <= r <= hi for lo, hi in spans)}
    for k in want:
        if k >= len(src_cells) or k >= len(new_cells):
            return False
        cols = skip.get((ti, k)) or ()
        for c, (a, b) in enumerate(zip(src_cells[k], new_cells[k])):
            if c not in cols and a != b:
                return False
    return True


def _sections_with_backfill(secs: list, cands: list, live: list) -> list:
    """把候选公式**按落地后的样子**填进各段的副本里（绝不改调用方的 secs）。

    判据②必须拿**回填之后**的内容去问数值列，不能拿模型给的计算结果值去问：公式原文比结果值长得多，
    长到能把整列撑过左对齐阈值，那一列就会从数值列掉回文本列——那时 `=SUM(B2:B9)` 恒等于 0。"""
    out = [{"title": s.get("title"), "subtitle": s.get("subtitle"),
            "header": list(s.get("header") or []),
            "rows": [list(r) for r in (s.get("rows") or [])]} for s in secs]
    for i in live:
        c = cands[i]
        sec = out[c["ti"]]
        if c["k"] == 0:
            if c["ci"] < len(sec["header"]):
                sec["header"][c["ci"]] = c["out"]
        elif c["k"] - 1 < len(sec["rows"]) and c["ci"] < len(sec["rows"][c["k"] - 1]):
            sec["rows"][c["k"] - 1][c["ci"]] = c["out"]
    return out


def _blank_src_formula_cells(src_t: list, keys) -> int:
    """这些公式格在**原件**抽出来时就是空的吗 → 计数（回执要拿它收回一句过头话）。

    抽取器按 data_only 读的是**缓存的计算结果值**；第三方工具生成、从没在表格软件里打开保存过的
    文件公式格没有缓存值，读回就是 None ＝ 空。这种格子「退回按值落」落下去的是**空**，
    不是那个算好的数——回执若还笼统说「已按计算结果值写入」，对它们就是假话
    （「明明没有却说有」与「明明还在却说丢了」是同一类，两个方向都不许）。
    位置对不上就不计（宁可少报也绝不多报）。"""
    n = 0
    for (ti, ri, ci) in keys:
        k = 0 if ri < 0 else ri + 1
        try:
            if not str(src_t[ti]["cells"][k][ci]).strip():
                n += 1
        except (IndexError, KeyError, TypeError):
            pass
    return n


def _apply_formula_backfill(src_md: str, new_md: str, pos: dict, doc_title: str = "", src_rows: dict = None,
                            drop_rows: dict = None, dropped: list = None, drop_cells: dict = None,
                            live_cells: dict = None):
    """把原件的公式原文写回重排后的 markdown 表格里 → (新 md, 回填数, 降级清单)。

    src_rows＝抽取器出的「第 ti 张表第 k 行来自原件第几行」（docextract 的 formula_src_rows 出参）。
    drop_rows / drop_cells＝「被丢掉的行里哪几行、哪几格原本是公式格」（formula_dropped_rows /
    formula_dropped_cells 出参，判据⑥禁区里**静态**的那一半）；drop_cells 给得出列坐标就按格划，
    给不出就退回按整行划（更严，会多拒一些引用别的列的公式）。**别把它读成「不会漏」**：
    它只在「drop_cells 这个参数整份缺席」时成立；真正会发生的那种缺席是上游 formula_cells 没了，
    那时抽取侧压根不往 drop_rows/drop_cells 里放东西，这一档也就无从更严（实测会漏）。
    dropped＝那些**根本没进 pos** 的公式原文（formula_dropped 出参）——它们没有产出落点，
    直接按 `gonerow` 记进降级清单，好让回执按原件真实公式条数对得上账。

    **只搬「可证明安全」的那一子集，其余一律退回按值落并在回执里说清是哪一类**（2026-09-06 收口）。
    退回按值落是基线本来就有的正确行为，一个指错格的公式比没有公式糟得多。逐条判据：

      ⓪ 重排后表格形状与原件完全一致（张数/行数/列数全等）——`=SUM(B2:B9)` 是按位置说话的，
         模型一旦增删行列就一个都不填；安全白名单外的（含跨表 `Sheet2!A1`）同样不填，
         填进去只会变成一格纯文本 "=SUM(...)"，比显示计算结果更差。
      ① 公式本体整条都解析得出认得的引用（_formula_refs_all_recognized）。
      ② 引用涉及的每一列在产出里都真被写成数值列（判定复用 docgen_xlsx 那把尺，见 _dest_col_roles）。
      ③ 被引用到的那些行，非公式格的文本与原件逐字一致（_referenced_rows_verbatim）。
      ④ 端点落在被抽取器丢掉的行上时按函数分档（_clamp_allowed + _dest_row_lookup）。
      ⑤ 与排布无关的两条不变量：不许圈住自己那一格、不许越过这张表的真实数据边界（_shift_formula_rows）。
      ⑥ 引用**一格都不许圈到**「产出里注定是空的、可原件里其实有值」的公式格
         （_covers_blocked_formula_cell）——那一格的值我们根本读不到，圈进去就会少算它。

    判据⑥为什么是「圈到就拒」而不是又一档分类：少算那一格与端点钳没钳、与函数吃不吃空格全都无关
    （实测见 _covers_blocked_formula_cell 的注释）。**危险的实体是「格」不是「行」**——
    这是 2026-09-06 第六轮返工的根因：从前禁区只装「整行被并掉」的行，可一行里只要还有别的东西
    撑着（文字标签 / 一个 0 / 同行另一个有缓存值的公式 / 图的锚点记号…），整行就留下来、不进禁区，
    而那一格自己那条公式若被①②③④⑤ 任一条拒掉，产出里它就是空的，覆盖它的 `=SUM(B2:B4)`
    照旧一路绿灯搬过去、算出 40 而原件是 60（复核方 12 种排布真机复现，含一种只用安全白名单函数的）。
    所以判据⑥ 的禁区按「没有缓存值、且这条公式没能回填进产出」的**格**划，
    「整行被并掉」从此只是它的一个特例。

    判据⑥ 与判据② 折在**同一个不动点循环**里（下方那个 `for _round`）：撤回一条公式会让它那一格
    在产出里变空、从而把更多公式推进禁区，单遍不收敛（实测两级链 B4=SUM(B2:B3)、B5=SUM(B2:B4)
    要跑两轮才停）。每轮只减不增，最多 len(cands) 轮必然收敛。
    这里不写「所以覆盖了全集」——只写已知会出事的这两类格子和它们的判法；
    真正的兜底是回执按**盘点数**对账做减法（见 test_receipt_reconciles_against_the_inventory_count），
    那一句不依赖「把公式出问题的路径枚举全」。

    返回 (新 md, 回填数, 降级清单, **没存过计算结果的格数**)。降级清单 (分类码, 公式原文) 与回填数
    **应当加起来等于原件的公式条数**（＝盘点数 inventory_assets["formulas"]，不是 len(pos)）；
    「应当」不是「恒」——有形态（如落在存活行里的数组公式）根本进不了降级清单，那时两者对不上。
    真正兜住这件事的是回执按盘点数做减法、把差额如实报出来，不是这一句：
    落在被丢掉行里的公式压根没进 pos，只按 len(pos) 记账就会漏掉它们、回执里没有一句交代它们的去向。
    所以 dropped 里那些也逐条按 `gonerow` 记进清单（下方逐条 append、用例里另有断言钉住）。
    第四个数专供回执**收回一句过头话**：退回按值落时落下去的是原件那一格
    抽出来的内容，上面那种没有缓存值的文件里它是**空的**——回执若还说「已按计算结果值写入」就是假话。"""
    # 没进 pos 的那些公式（整行被并掉、或整张表都没落进 markdown）：没有产出落点，一条都搬不了，
    # 但**必须记在账上**——回执按原件真实公式条数对账，少记一条就是黑洞。
    gone_bad: list = []
    gone_bad.extend(("gonerow", str(t)) for t in (dropped or []))
    if not pos:
        return new_md, 0, gone_bad, 0
    # 经 docgen 取 docgen_xlsx 的那几件（docgen.py 底部已原样再导出）：**绝不**直接
    # `from .docgen_xlsx import` —— docgen_xlsx 模块级反过来 import docgen，一个**刚起的进程**里
    # 谁先进来谁生死。实测（2026-09-06）：冷进程第一件事就重排一份带公式的 Excel → ImportError
    # 抛穿 tool_edit_document，用户拿到的是崩溃而不是文件；此前的用例只是被同模块里别的用例
    # 先行 import 兜住了（顺序依赖的假绿）。docedit_ops.py 里早写过同一条规矩。
    # **这一句必须留在本函数最前面的位置**：下面 _dest_sections 也会 import docgen，
    # 排在它后面就等于永远被它先兜一手——冷进程用例就再也验不到这条了（同一个坑第二遍）。
    from .docgen import _safe_formula, section_header_row, cell_looks_numeric
    src_t, new_t = _md_tables(src_md), _md_tables(new_md)
    if not _same_table_shape(src_t, new_t):
        return new_md, 0, gone_bad + [("__shape__", t) for t in pos.values()], _blank_src_formula_cells(src_t, pos)
    # 每张表在产出里落成哪一段。算不出/对不上就一个都不填：
    # 填一个指错格的公式比留着今天正确的计算结果值更糟。
    secs = _dest_sections(new_md, doc_title)
    if len(secs) != len(new_t):
        return new_md, 0, gone_bad + [("__shape__", t) for t in pos.values()], _blank_src_formula_cells(src_t, pos)
    dest = [section_header_row(s) for s in secs]
    # 判据③比对时要跳过的公式格：(表序号, markdown 行号) → 该行里哪几列是公式格
    skip: dict = {}
    for (ti, ri, ci) in pos:
        skip.setdefault((ti, 0 if ri < 0 else ri + 1), set()).add(ci)

    bad: list = list(gone_bad)           # 没进 pos 的那些先记上，别等到最后再找补
    cands: list = []
    looks, srcs_of = {}, {}

    def _srcs(ti: int) -> list:
        """第 ti 张表的第 k 行来自原件第几行（1 基）。拿不到出参时退回「原表没有空行、
        表头就在第 1 行」的老口径——与从前逐字节等价，只在这个前提真成立时才对。"""
        s = srcs_of.get(ti)
        if s is None:
            s = list(((src_rows or {}).get(ti)) or ())
            n = len(new_t[ti]["cells"]) if ti < len(new_t) else 0
            if len(s) != n:
                s = [i + 1 for i in range(n)]
            srcs_of[ti] = s
        return s

    # —— 判据⑥的禁区·**静态**的那一半：整行被并掉的行里，哪几格原本是公式格 ——
    # {ti: {原件行号 1 基: 列号集合 0 基 或 None(整行)}}。drop_cells 给得出列坐标就按格划
    # （引用别的列、根本碰不到那一格的公式照旧能带回来）；给不出就整行划，更严——
    # 但仅限「这个参数缺席」这一种；上游 formula_cells 缺席时这一档拿不到任何行，见上方文档串。
    blocked0: dict = {}
    for _k, _v in (drop_rows or {}).items():
        blocked0.setdefault(int(_k), {}).update({int(_r): None for _r in (_v or ())})
    for _k, _v in (drop_cells or {}).items():
        _d = blocked0.setdefault(int(_k), {})
        for _r, _cs in (_v or {}).items():
            if _cs:                          # 空集合＝这一行没报出列坐标 → 保留整行那一档，绝不放宽
                _d[int(_r)] = {int(_c) for _c in _cs}
    # —— 判据⑥的禁区·**动态**的那一半：原件里读回就是空的公式格（没存过缓存值）——
    # 它自己那条公式若没能回填进产出，产出里这一格就是空的，覆盖它的公式一律搬不了。
    # 与那一行有没有被并掉**无关**：行里还有别的东西撑着时整行照样留下来。
    blank_at: dict = {}                      # (ti, markdown 行号, 列 0 基) → (原件行号 1 基, 列 0 基)
    # 候选格＝抽取器给的**公式格坐标**（live_cells，按 data_type=='f' 收，数组/共享公式都在内）
    # ∪ 原文表里的那些（兜底：采集器没给 live_cells 时至少还有「=…」这批，与改前逐字等价）。
    # **别只用原文表**：数组公式读回是对象不是字符串、压根没有原文，只按原文表建禁区就等于
    # 给这一形态留了条缝——同行有个标签/一个 0/一张图的锚点把整行撑住，它就两半都够不着。
    _cands_cell = {(ti, (0 if ri < 0 else ri + 1), ci) for (ti, ri, ci) in pos}
    for _ti, _cs in (live_cells or {}).items():
        for (_k, _ci) in (_cs or ()):
            _cands_cell.add((int(_ti), int(_k), int(_ci)))
    for (ti, k, ci) in _cands_cell:
        try:
            if str(src_t[ti]["cells"][k][ci]).strip():
                continue                     # 原件里读得到值 → 退回按值落也落得下去，不是禁区
        except (IndexError, KeyError, TypeError):
            continue                         # 位置对不上就不划禁区（宁可少划也绝不乱划）
        s = _srcs(ti)
        if k < len(s):
            blank_at[(ti, k, ci)] = (int(s[k]), int(ci))

    for (ti, ri, ci), text in sorted(pos.items()):
        k = 0 if ri < 0 else ri + 1          # -1 ＝ 表头行，其余是第 ri 条数据行
        if ti >= len(new_t) or k >= len(new_t[ti]["cells"]) or ci >= len(new_t[ti]["cells"][k]):
            bad.append(("__shape__", text))  # 这一格在产出里没了：归「结构对不上」，绝不静默吞掉
            continue
        cells = new_t[ti]["cells"]
        body = _safe_formula(text)
        if body is None:
            bad.append(("cross" if "!" in text else "func", text))
            continue
        if k == 0:
            # 表头那一行恒按**文本**写（_build_sheet 用 _cell 而不是 _data_cell）——把公式填进去，
            # 用户看到的是一串字面量 "=SUM(B2:B3)"，比今天显示计算结果值更糟。归「会被写成文本」这一类。
            bad.append(("col", text))
            continue
        if not _formula_refs_all_recognized(body):
            bad.append(("ref", text))        # 判据①：引用形态不认得（整行区间/命名区域/裸标识符…）
            continue
        if _covers_blocked_formula_cell(body, blocked0.get(ti)):
            # 判据⑥·静态那一半：引用圈到了整行被并掉的那种行里的公式格——那一格的值读不到、
            # 整行都没了，搬过去必然少算它（与端点钳没钳、函数吃不吃空格全无关）。
            # 动态那一半（行还在、只有那一格是空的）在下面的不动点循环里判：撤回一条会牵出更多。
            bad.append(("blankrow", text))
            continue
        srcs = _srcs(ti)
        if not _referenced_rows_verbatim(body, srcs, src_t[ti]["cells"], cells, skip, ti):
            bad.append(("rowtext", text))    # 判据③：被引用的行内容变了，搬过去就指到别人身上
            continue
        lk = looks.get(ti)
        if lk is None:
            lk = looks[ti] = _dest_row_lookup(srcs, dest[ti])
        # 回填前最后一道闸的两条**与排布无关**的不变量（见 _shift_formula_rows 的注释）：
        #   self_cell ＝ 公式自己那一格在产出里的落点（列序号 1 基＝markdown 列下标 +1，
        #               产出表恒从 A 列起排，见 docgen_xlsx._build_sheet 的 _col_letter(c)）；
        #   bounds    ＝ 这张表在产出里的真实数据边界（表头行 … 最后一条数据行）。
        bounds = (dest[ti], dest[ti] + len(cells) - 1)
        why: list = []
        shifted = _shift_formula_rows(body, lk, self_cell=(ci + 1, dest[ti] + k), bounds=bounds,
                                      clamp=_clamp_allowed(body), why=why)
        if shifted is None:
            bad.append((why[0] if why else "drop", text))   # 判据④⑤：分类码见 _shift_formula_rows
            continue
        # 一格都没挪时逐字节沿用原文（零回归）——连空白都不动
        out = ("=" + shifted) if shifted != body else str(text)
        _spans, _lone, _whole = _formula_ref_rows(shifted)
        cands.append({"ti": ti, "k": k, "ci": ci, "text": text, "out": out,
                      "body": body,              # 判据⑥ 在不动点循环里还要拿它按**原件坐标**问覆盖
                      "cols": _formula_ref_cols(body),
                      # 引用圈到产出的表头那一行了吗——表头格恒按文本写，圈到了就得看那一格是不是数字
                      "hdr": _whole or dest[ti] in _lone
                      or any(lo <= dest[ti] <= hi for lo, hi in _spans)})

    # —— 判据②与判据⑥ 一起迭代到不动点（两条都会「撤回一条 → 牵出更多」，单遍判一定漏）——
    #   · 判据②：引用涉及的每一列，在产出里都得真被写成数值列（否则 SUM 恒等于 0）。
    #     撤回一条公式会让那一列变窄、别的列可能又变回数值列。
    #   · 判据⑥·动态那一半：撤回一条公式 → 它那一格在产出里变空（原件里本就没缓存值）→
    #     圈到它的公式也得跟着撤 → 又可能让更多格变空（实测两级链要跑两轮）。
    # 两条都**只减不增**，所以整体单调收敛：内外两层各自最多 len(cands) 轮，跳出条件是「两条都不再发话」。
    live = list(range(len(cands)))

    def _fence_round() -> list:
        """判据⑥ 的一轮：算出这一轮的禁区，返回该撤的候选下标。
        禁区＝静态那一半 ∪「没能进 live 的无缓存值公式格」，**每轮重算**：live 一变它就变。"""
        alive_at = {(cands[i]["ti"], cands[i]["k"], cands[i]["ci"]) for i in live}
        blocked = {ti: dict(rc) for ti, rc in blocked0.items()}
        for key, (srow, scol) in blank_at.items():
            if key in alive_at:
                continue                     # 这条公式搬过去了 → 产出里那一格不是空的
            d = blocked.setdefault(key[0], {})
            if d.get(srow, ()) is None:
                continue                     # 这一行已经整行划禁区了（更严的那一档），不必再细分到列
            d.setdefault(srow, set()).add(scol)
        order = {ti: sorted(rc) for ti, rc in blocked.items()}   # 一轮排一次，别每条公式都重排一遍
        return [i for i in live
                if _covers_blocked_formula_cell(cands[i]["body"], blocked.get(cands[i]["ti"]),
                                                order.get(cands[i]["ti"]))]

    # 两层套着跑，**不是**把两条判据塞进同一轮：判据⑥ 只看 live（便宜），判据② 每轮都要按假设
    # 重排一遍产出段再逐列量宽度（贵，见 _sections_with_backfill/_dest_col_roles）。
    # 混在一轮里的话，一条 N 级深的公式链会让那份贵活白跑 N 遍——实测 600 级深 11.3 秒，
    # 其中 6.1 秒耗在反复重排产出段上。先把便宜那条跑到收敛，贵的这条通常一两轮就停。
    for _outer in range(len(cands) + 1):
        for _inner in range(len(cands) + 1):     # 判据⑥ 内层不动点：撤一条 → 又一格变空 → 再撤
            gone6 = _fence_round()
            if not gone6:
                break
            live = [i for i in live if i not in set(gone6)]
            bad.extend(("blankrow", cands[i]["text"]) for i in gone6)
        # —— 判据②：引用涉及的每一列，在产出里都得真被写成数值列（否则 SUM 恒等于 0）——
        # 撤回一条公式会让那一列变窄、别的列可能又变回数值列，所以也要迭代；撤回只减不增，必然收敛。
        hyp = _sections_with_backfill(secs, cands, live)
        roles: dict = {}
        drop = []
        for i in live:
            c = cands[i]
            r = roles.get(c["ti"])
            if r is None:
                r = roles[c["ti"]] = _dest_col_roles(hyp[c["ti"]])
            numeric, plain, hdr_cells, ncols = r
            ok = True
            for col in c["cols"]:
                if col >= ncols:
                    continue                 # 表外的空列：原件与产出都贡献 0，值等价
                if col not in numeric and col not in plain:
                    ok = False               # 这一列会被写成文本，里头却确实有数 → SUM 会少算
                    break
                if c["hdr"] and col < len(hdr_cells) and cell_looks_numeric(hdr_cells[col]):
                    ok = False               # 圈到了表头那一行，而表头格恒按文本写 → 那个数不参与计算
                    break
            if not ok:
                drop.append(i)
        if not drop:
            break                            # 两条判据都不再发话＝到不动点了
        live = [i for i in live if i not in set(drop)]
        bad.extend(("col", cands[i]["text"]) for i in drop)

    lines = new_md.split("\n")
    edits: dict = {}                         # 行号 → [(起, 止, 新文本)]：同一行可能回填好几个格
    for i in live:
        c = cands[i]
        a, b = new_t[c["ti"]]["spans"][c["k"]][c["ci"]]
        # 只换目标那一格的那一段，行里其余字节原样不动（`|` 照 docgen._split_table_row 的口径转义）。
        edits.setdefault(new_t[c["ti"]]["rows"][c["k"]], []).append((a, b, c["out"].replace("|", "\\|")))
    for ln, reps in edits.items():
        s = lines[ln]
        for a, b, txt in sorted(reps, reverse=True):   # 从右往左换：左边的下标才不会被前一次替换顶偏
            s = s[:a] + " " + txt + " " + s[b:]
        lines[ln] = s
    # 没搬成的那些格里，有几格在原件里根本没存过计算结果（退回按值落落下去的是空）——回执要单说一句
    done_at = {(cands[i]["ti"], cands[i]["k"], cands[i]["ci"]) for i in live}
    blank = _blank_src_formula_cells(
        src_t, [(ti, ri, ci) for (ti, ri, ci) in pos
                if (ti, 0 if ri < 0 else ri + 1, ci) not in done_at])
    return "\n".join(lines), len(live), bad, blank


def _edit_document_regenerate(full, ext, instruction):
    """重排重生成：抽原文件→带层级 markdown → LLM 按 instruction 重写/重排/增删 → 重新生成同格式文件字节。
    返回 (out_bytes, assets, info) 三元组；出错仍返回错误说明**字符串**（调用方按 isinstance(rr, str) 分流）。
    assets＝重排会丢掉的非文字资产盘点（图片/文本框/超链接/图表/透视表/公式/背景），供回执逐项如实报；
    info＝逐段管线的记账（fallbacks/retries/short/total），哪几段模型没给出内容、已原样保留原文，回执逐段列出。
    PDF 无法忠实就地重排→这里重生成一份新版式 PDF（已与用户确认）。"""
    from . import docextract as _dx
    from . import docassets as _da
    from . import docimages as _di
    assets = _dx.inventory_assets(str(full), ext)  # 只读盘点：重排会丢哪些非文字资产（绝不抛·失败返全 0+unknown）
    # 台账**无条件清零**：一个进程里连着重排两份文档时，reset_source 不清就会让第二份的「原图1」
    # 指到第一份那张图；reset_ledger 这条路以前压根没清过（只有 make_document 清），嵌图计数本来就是脏的。
    _di.reset_source()
    _di.reset_ledger()
    info = {"fallbacks": [], "retries": 0, "short": [], "total": 1}  # 短文一次性重排也给同形状记账（调用方一把尺读）
    if not _t._CHAT_PROVIDERS:   # 没模型就别白采一遍资产（也别在台账里留下没人用的「原图N」）
        return "重排重生成需要用到对话模型，但当前没有可用模型。请在「模型设置」里配置后再试。"
    collected = _da.register(_da.collect(str(full), ext))  # 采集原件的图/网址/公式并登记成「原图N」（绝不抛）
    if collected.get("skipped"):
        # 图片总字节到了采集预算的顶（见 docassets._Budget）：**采到几张带回几张**，
        # 没带回来的这几张要在回执里逐项说清是为什么——静默少带回几张就是假装完成。
        assets["_skipped_big"] = int(collected["skipped"])
    collected["formula_pos"] = {}   # 出参：xlsx 抽取器把公式按 markdown 表格位置写进来（见 _apply_formula_backfill）
    collected["formula_src_rows"] = {}  # 出参之二：每张表每行来自原件第几行——空行被过滤掉后，行号平移量逐行不同
    collected["formula_dropped_rows"] = {}  # 出参之三：被丢掉的行里哪几行原本含公式格（判据⑥的禁区）
    collected["formula_dropped"] = []       # 出参之四：根本没进 formula_pos 的公式原文（回执要按原件条数对账）
    collected["formula_dropped_cells"] = {}  # 出参之五：同上，但**精确到列**——禁区按格划，别误伤引用别的列的公式
    collected["formula_live_cells"] = {}     # 出参之六：**行还留着**的公式格坐标（判据⑥禁区里动态的那一半按它认格）
    kept = {}                       # 真带回新文件的资产（回执按它从 lost 里减，绝不把保住的说成丢了）
    from . import digest as _digest

    def _complete(system, user):
        # 限流退避那几分钟必须有声（否则界面死等）。逐段管线里带上段号；短文一次性重排就报「正在重排文档…」。
        def _st(m):
            cur, tot = 0, 0
            try:
                from . import fulldoc as _fd
                cur, tot = _fd.current_segment()
            except Exception:  # noqa: BLE001 拿不到段号不影响正事
                pass
            _t._task_status(f"逐段处理中… 第 {cur}/共 {tot} 段等配额重试中：{m}" if cur else f"正在重排文档… {m}")

        return _digest._summarize(_t._CHAT_PROVIDERS, system, user, status_cb=_st) or ""

    # ① 抽成带层级 markdown（keep_assets=True：图片就地发 `![](原图N)`、超链接写成 `[文字](网址)`）
    try:
        src_md = _dx.to_markdown(str(full), ext, keep_assets=True, assets=collected)
    except Exception as e:  # noqa: BLE001
        return f"读取/解析「{full.name}」失败，无法重排：{e}"
    if not src_md.strip():
        return f"「{full.name}」没抽出可编辑的文字内容（可能是扫描件/纯图/空文档），无法重排重生成。"
    # 图片行换成 @@…@@ 记号再交给模型（见上方注释里的三条理由）；alt 说明文字寄存在 _img_alts 里等着还原
    src_md_marked, _img_alts = _mask_source_images(src_md)

    # ② LLM 按要求重写（**只输出重排后的 markdown 正文**）。短文一次性重排；
    #    长文必须走 fulldoc 的逐段全文管线：每段独立处理、按原序回填、失败段退回原文，绝不被摘要式调用截断或缩水。
    sys = ("你是专业文档编辑。下面是一份用 markdown 表示的文档（# 标题层级、- 列表、| 表格都在）。"
           "请**严格按用户要求**重新梳理逻辑、重新排版、增删或替换内容，输出**重排后的完整 markdown 正文**。"
           "要求：①保留应保留的信息、绝不无故删内容；②只输出 markdown 正文本身，不要任何解释/客套/代码围栏；"
           "③标题用 #/##/###，列表用 -，表格用 | 语法。")
    if "@@OWLAGENT_SRCIMG_" in src_md_marked:
        sys += _SRC_IMG_SYS_HINT   # 有图才加这句：没图时提示词逐字不变（零回归）
    try:
        if len(src_md_marked) > _EDIT_DOCUMENT_FULLTEXT_THRESHOLD:
            from . import fulldoc as _fulldoc
            full_sys = sys + " 每次只处理输入的这一段，完整输出这一段，不得概括、省略或添加说明。"

            def _complete_full(_segment_sys, segment):
                # fulldoc 在「疑似缩水」的第二次调用里会往它自己的 system 追加硬提示，而这里用的是自己的 full_sys——
                # 靠 retry_hint() 把那句硬提示补回来，否则重试等于原样再问一遍、白花一次调用。
                return _complete(full_sys + _fulldoc.retry_hint(),
                                 f"【用户要求】\n{instruction}\n\n【原文档 markdown 片段】\n{segment}")

            # 这条路**不开长度缩水闸**：重排/重构的 instruction 本来就可能是「精简成一页 / 删掉第三章 / 合并重复段」，
            # 用户要删、系统判缩水再退回原段＝当面拒绝执行用户的要求（铁律 0）。空产出 / 抛错仍照旧退回原段，
            # 行为与改动前逐字一致、零回归；info 照样拿到，供回执逐段列出哪几段没能补齐。
            new_md, _segments, _fails, info = _fulldoc.transform_fulltext(
                _complete_full, src_md_marked, "verbatim", status_cb=_t._task_status,
                shrink_ratio=0.0, summary_guard=False,
            )
        else:
            user = f"【用户要求】\n{instruction}\n\n【原文档 markdown】\n{src_md_marked}"
            new_md = _complete(sys, user) or ""
        new_md = new_md.strip()
    except Exception as e:  # noqa: BLE001
        return f"重排时调用模型失败：{e}"
    if not new_md:
        return "模型没有返回重排后的内容，未改动原文件。"
    # 去掉模型可能误加的 ``` 代码围栏
    if new_md.startswith("```"):
        new_md = new_md.split("\n", 1)[-1]
        if new_md.rstrip().endswith("```"):
            new_md = new_md.rstrip()[:-3]
    new_md = new_md.strip()

    # ②' 记号换回图片行；随后按**真活下来的别名**记账——模型把哪个记号删了，那张图就是真没带过来，
    #     回执只认这个数，绝不按「本来采到几张」自吹。
    new_md = _unmask_source_images(new_md, _img_alts)
    # 数的是**引用次数**而不是「几张不同的图」——盘点那边数的就是 document.xml 里的图片引用条数，
    # 同一张图引用两次就是 2；两边不同口径会算出「保住 1、丢了 1」这种并不存在的差额。
    src_aliases = _di.source_aliases()
    if src_aliases:
        n = sum(new_md.count("](%s)" % a) for a in src_aliases)
        if n:
            kept["images"] = min(n, int(assets.get("images") or 0) or n)
    # 超链接的 kept **不在这里算**：数「重排稿里还剩几个 `](网址)`」只证明「文字里还写着这串网址」，
    # 证明不了 docgen 真把它渲成了 w:hyperlink。改成生成之后读产出文件里的真关系（见 ③ 的 docx 分支）。
    # 「一条都没进 formula_pos」不等于「没有公式」——整行只放公式、又没存下算好的结果时，
    # 那一行整行被并掉，公式一条都进不了 pos。这时照样要进来把它们逐条记上账（否则回执一字不提）。
    if ext == "xlsx" and (collected.get("formula_pos") or collected.get("formula_dropped")):
        new_md, _fdone, _fbad, _fblank = _apply_formula_backfill(
            src_md, new_md, collected["formula_pos"], full.stem, collected.get("formula_src_rows"),
            collected.get("formula_dropped_rows"), collected.get("formula_dropped"),
            drop_cells=collected.get("formula_dropped_cells"),
            live_cells=collected.get("formula_live_cells"))
        if _fdone:
            kept["formulas"] = _fdone
        kept["_formula_bad"] = _fbad
        kept["_formula_blank"] = _fblank   # 没搬成、且原件那一格本来就没存过计算结果的格数（回执要收回过头话）
    elif ext == "xlsx" and int((assets or {}).get("formulas") or 0):
        # 盘点数出原件确实有公式、抽取这一步却一条都没对上（采集读不出公式时会这样）：
        # 也得让回执走到「按盘点数对账」那一段，否则这几条连一句「说不出去向」都没有。
        kept["_formula_bad"] = []

    # ③ 重新生成同格式文件字节（复用 docgen/pdfgen/pptxgen 的成熟管线）
    assets["_kept"] = kept
    title = full.stem
    try:
        if ext in ("md", "markdown", "txt", "text"):
            return (new_md.encode("utf-8"), assets, info)
        if ext == "docx":
            from .docgen import markdown_to_docx
            out = markdown_to_docx(title, new_md)
            n = _count_docx_external_links(out, collected.get("links") or {})
            if n:
                kept["hyperlinks"] = min(n, int(assets.get("hyperlinks") or 0) or n)
            return (out, assets, info)
        if ext == "xlsx":
            from .docgen import markdown_to_xlsx
            return (markdown_to_xlsx(title, new_md), assets, info)
        if ext == "pdf":
            from .pdfgen import markdown_to_pdf
            return (markdown_to_pdf(title, new_md), assets, info)
        if ext == "pptx":
            from .pptxgen import markdown_to_pptx
            return (markdown_to_pptx(title, new_md, with_images=False), assets, info)  # 重排是文字重构：不触发耗时/可能失败的配图，稳定快速
    except Exception as e:  # noqa: BLE001
        return f"按新内容重新生成 {ext} 失败：{e}"
    return f"不支持重排重生成这种格式：{ext}"


@_leads_same_name("改")
def tool_edit_document(args):
    """编辑本机已有文档（docx/xlsx/pptx/pdf/md/txt）：增/删/替换内容、重新梳理逻辑与排版。两种模式按需自动选：
      · surgical 就地精修——小改（替换某段/行、增删段落/行/页），**100% 保留原文件样式版式**；
      · regenerate 重排重生成——大改（重新梳理逻辑、重新排版、重构）：抽成带层级内容→按你的要求重写→重新生成（换成系统模板样式）。
    参数：path（必填·目标文件绝对/相对路径）；mode（auto默认/surgical/regenerate）；
      operations（就地精修用·[{op,...}]：replace_text{find,text} / insert{after|before|at,text[,style]} / delete{find} /
                  move{find,after|before} / 表格页专用 set_cell/insert_row/delete_row/insert_col/delete_col/delete_slide/insert_slide/delete_page/insert_page）；
      instruction（重排重生成用·自然语言说清要怎么重新梳理/排版/增删）。
    绝不丢原件：覆盖前必留「版本备份」（保原编码）；就地失败逐条如实报、不整单失败；PDF 忠实就地重排做不到→大改自动走重生成。"""
    import base64 as _b64
    path = (args.get("path") or "").strip()
    if not path:
        return "没给要编辑的文件路径（path）。"
    mode = (args.get("mode") or "auto").strip().lower()
    operations = args.get("operations") if isinstance(args.get("operations"), list) else []
    instruction = (args.get("instruction") or "").strip()
    try:
        full = fsafety.resolve_in_root(path)  # 硬护栏：越界/敏感/系统目录/产品自身 → 直接拒
    except fsafety.SafetyError as e:
        return str(e)
    if not full.exists() or full.is_dir():
        return f"找不到这个文件（或它是文件夹）：{path}"
    if _t._file_touched_externally(full):
        # 拦＋递最新内容＋刷新基准（2026-08-18 真机：docx 被拦 ×3、被迫复读再试的空耗根治）
        return _t._externally_changed_receipt(full)
    ext = full.suffix.lower().lstrip(".")
    if ext in ("doc", "ppt", "xls"):
        return (f"「{full.name}」是老版二进制 {ext} 格式，" + ("能读、" if ext in ("doc", "xls") else "") +
                f"不能就地编辑；请在 Office 里另存为 .{ext}x 后再来。")
    if ext not in _DOC_MIME:
        return f"edit_document 暂不支持这种格式：{ext}（支持 docx/xlsx/pptx/pdf/md/txt）。"

    # —— mode=auto 判定：有明确 operations 且无重排意图 → surgical；有重排/重构类意图或只给了 instruction → regenerate ——
    reorg_intent = any(h in instruction for h in _REORG_HINTS)
    if mode == "auto":
        if operations and not reorg_intent:
            mode = "surgical"
        elif instruction:
            mode = "regenerate"
        elif operations:
            mode = "surgical"
        else:
            return "请说清要怎么改：给 operations（就地增删替换）或 instruction（重新梳理/排版的要求）。"
    # PDF 无法忠实就地重排：regenerate 的 PDF 走"抽内容→重生成新 PDF"（已与用户确认）。surgical 的 PDF 仅文字替换/增删页。
    if mode == "surgical" and not operations:
        return "surgical 模式需要 operations（要改哪些内容）。若是重新梳理/排版这类大改，请用 mode=regenerate + instruction。"
    if mode == "regenerate" and not instruction:
        return "regenerate 模式需要 instruction（说清要怎么重新梳理逻辑/排版/增删）。"

    is_text = ext in ("md", "markdown", "txt", "text")
    # 读原内容（文本读 str、二进制读 bytes）
    try:
        if is_text:
            raw = full.read_bytes()
            try:
                src = raw.decode("utf-8-sig")
            except UnicodeDecodeError:
                try:
                    src = raw.decode("gb18030")
                except Exception:  # noqa: BLE001
                    src = raw.decode("utf-8", errors="replace")
        else:
            src = full.read_bytes()
    except Exception as e:  # noqa: BLE001
        return f"读文件失败：{path}（{e}）"

    # —— 执行 ——
    if mode == "surgical":
        from . import docedit_ops as _ops
        res = _ops.apply_surgical(src, ext, operations)
        out = res["out"]
        out_bytes = out.encode("utf-8") if isinstance(out, str) else out
        if not res["applied"]:
            return "没有任何改动生效。失败原因：\n- " + "\n- ".join(res["failed"] or ["未知"]) + (("\n" + res["keys_note"]) if res.get("keys_note") else "")
        note_fail = ("\n注意：以下 op 未生效（其余已改）：\n- " + "\n- ".join(res["failed"])) if res["failed"] else ""
        if res.get("keys_note"):
            note_fail += "\n" + res["keys_note"]
        applied_list = res["applied"]
        assets = None            # 就地精修 100% 保原版式，没有会丢的资产
        if res.get("note"):
            note_fail += "\n" + res["note"]   # 含图表的表：走底层手术保住图表 / 退回重存丢了图表——都如实报
    else:  # regenerate
        rr = _edit_document_regenerate(full, ext, instruction)
        if isinstance(rr, str):
            return rr  # 出错说明
        out_bytes, assets, regen_info = rr
        # 逐段管线里模型没给出内容的段：已原样保留原文（绝不丢内容），**回执逐段列出来**——
        # 宁可老实说「第 2、7 段没能补齐」，也绝不静默交一份缺斤少两的重排稿。
        _fb = (regen_info or {}).get("fallbacks") or []
        note_fail = ("\n注意：重排时有 %d 段模型没给出内容，已原样保留原文（绝不丢内容）：%s%s。"
                     % (len(_fb),
                        "、".join("第 %d 段（约 %d 字）保留原文" % (d["index"] + 1, d["chars"]) for d in _fb[:8]),
                        "…等" if len(_fb) > 8 else "")) if _fb else ""
        applied_list = []

    # —— 去向判定（诚实收口）：重排会丢非文字资产时**默认另存新文件、原件一个字节不动**；
    #    没有资产可丢时**照旧就地写回**（绝不砍掉「原地重排这份文档」这条本来能走通的路）；
    #    调用方显式给 overwrite 时以它为准（true＝一定就地覆盖，false＝一定另存）——选择权始终在用户/模型手里。
    # 下划线开头的是**内部记账**（_kept / _skipped_big），不是盘点项：不许混进 inv 当资产数
    inv = {k: v for k, v in (assets or {}).items()
           if k != "unknown" and not k.startswith("_") and isinstance(v, int) and v > 0}
    kept = ((assets or {}).get("_kept") or {}) if isinstance(assets, dict) else {}
    # 采集预算没装下的那几张图，下面已经**单独有一句「另外 N 张图太大」**如实交代过了；
    # 这里必须从 lost 里扣掉，否则同一批图报两遍——用户把回执里的各段加起来会比原件还多几张
    # （3 张图、预算只够 2 张时实测报出「带过来 2」+「太大 1」+「未能保留 1」＝4·2026-09-06）。
    _skipped_big = int((assets or {}).get("_skipped_big") or 0) if isinstance(assets, dict) else 0
    # lost ＝ 盘点数减去**真带回新文件的**（图片/超链接/公式回填成功的不许再列进「未能保留」）；
    # 但**去向判定另用一把尺（inv）**：只要原件带过非文字资产就默认另存新文件、原件一字不动。
    # 若跟着 lost 走，图片一旦回填成功 lost 就空了，「另存」会翻回「就地覆盖原件」——对用户是行为倒退。
    lost = {}
    for k, v in inv.items():
        left = v - int(kept.get(k) or 0) - (_skipped_big if k == "images" else 0)
        if left > 0:
            lost[k] = left
    ow = args.get("overwrite")
    if isinstance(ow, str):
        ow = ow.strip().lower() in ("1", "true", "yes", "是")
    if mode == "regenerate" and (ow is False or (ow is None and inv)):
        target = full.with_name(f"{full.stem}（重排）{full.suffix}")
        n = 2
        while target.exists():          # 重名加序号：绝不覆盖任何既有文件
            target = full.with_name(f"{full.stem}（重排）-{n}{full.suffix}")
            n += 1
    else:
        target = full

    # —— 写回（覆盖前必留版本备份·保原编码；写回后刷新外部改动基准；登记本轮改动）——
    if target == full:
        bak = _t._backup_path(full)
        try:
            bak.parent.mkdir(parents=True, exist_ok=True)
            _t._rotate_backup(bak)
            with open(bak, "wb") as bf:
                bf.write(full.read_bytes())
            bak_note = f"（原件已备份到「{_t._BACKUP_DIR_NAME}」子夹，可还原）"
        except Exception:  # noqa: BLE001
            bak_note = "（备份失败·未留原件副本）"
    else:
        bak_note = "（原件一字未动，无需备份）"   # 另存新文件：没覆盖任何东西，自然无需备份
    # 先整份写进同目录临时文件、成了再一次性顶替——**写盘半路失败时原件一个字节都不会动**
    # （直接 open(target,"wb") 是开文件那一刻就把原件截断，写失败就把用户的文档写残了）。
    import os as _os
    _tmp = None
    try:
        _tmp = _stream_tmp_path(target, ".owl-part")
        with open(_tmp, "wb") as f:
            f.write(out_bytes)
            f.flush()
            try:
                _os.fsync(f.fileno())
            except Exception:  # noqa: BLE001 某些盘/网络盘不支持 fsync，不影响正确性
                pass
        err = _stream_commit(target, _tmp)
        if err:
            raise OSError(err)
    except Exception as e:  # noqa: BLE001
        try:
            if _tmp is not None and _tmp.exists():
                _tmp.unlink()              # 半成品绝不留在用户目录里
        except Exception:  # noqa: BLE001
            pass
        return f"写回失败：{target}（{e}）——原文件保持原样、一个字节未改"
    _t._note_file_state(target)
    try:  # 登记本轮改动（与 write/edit 同口径·完成总结卡/引用体检一并覆盖）
        import time as _tt
        _t.record_changed_file(str(target)[:300], "edit_document", _tt.time())
    except Exception:  # noqa: BLE001
        pass
    # 回传下载卡片：让用户在对话里直接拿到改好的文件（同时已落盘到 target——就地写回原路径或另存的新文件）
    #   src_path＝它本来就在的位置（2026-09-27 云端自检 F-03：改的是对话工作区子文件夹里的那份，镜像又在根目录放了一份同名的）
    ev = {"name": target.stem, "mime": _DOC_MIME[ext], "ext": ext, "b64": _b64.b64encode(out_bytes).decode("ascii"), "src_path": str(target)}
    # 就地精修如实报**每条改动的落点**（数值格保型这类「看不见的对错」必须在回执上看得见）；
    # 条目多时只列前 8 条 + 总数，免刷屏。
    done_note = ""
    if applied_list:
        head = "、".join(str(x) for x in applied_list[:8])
        done_note = f"已生效：{head}" + (f" 等 {len(applied_list)} 项" if len(applied_list) > 8 else "") + "。"
    # 非文字资产**两个方向都逐项如实报**：
    #   · 真带回新文件的（图片/超链接/能安全带回的公式）——说成「未能保留」是反方向的假话，
    #     用户会以为内容没了而白白放弃这条本来走得通的路；
    #   · 真带不走的（图表/透视表/背景/跨表或白名单外的公式/文本框的壳）——默默丢了还说「已完成」也是不诚实。
    # 0 的项不列；盘点读不出来＝unknown 时按 0 处理、绝不瞎报。
    lost_note = ""
    if kept:
        # 真带回来的先说——「原件的图/超链接/公式还在」是用户最想知道的那句，别埋在「未能保留」后面。
        got = [f"{kept[k]} {lab}" for k, lab in _LOST_LABEL if kept.get(k)]
        if got:
            lost_note += "\n" + "原件里的 " + "、".join(got) + "，**已随重排原样带过来**。"
        _fbad = kept.get("_formula_bad") or []
        if _fbad and any(w == "__shape__" for w, _f in _fbad):
            lost_note += ("\n重排改了表格结构（行列数与原件不一致），公式按**计算结果值**写入——"
                          "位置一变，原来的 `=SUM(B2:B9)` 就会指到不相干的格。要原样保住公式请改走小改就地精修。")
        # 没搬成的**逐类**说清卡在哪一条判据（表在 _FORMULA_BAD_LABEL）：绝不能跟着上面那句
        # 「已随重排原样带过来」一起说，那是把没搬成的说成搬成了（反方向的假话）。
        for _code, _tpl in _FORMULA_BAD_LABEL:
            _n = sum(1 for w, _f in _fbad if w == _code)
            if _n:
                lost_note += "\n" + (_tpl % _n)
        # 兜底：分类码是新加的、上表还没补人话时，**至少不许把这几条从账上抹掉**
        # （「搬没搬成都没说」的黑洞比说不出原因更糟）。正常情况下这一支恒为 0。
        _other = sum(1 for w, _f in _fbad if w not in _FORMULA_BAD_CODES)
        if _other:
            lost_note += (f"\n另有 {_other} 个公式这次没能安全搬到产出表里，已按计算结果值写入"
                          "（原件那个算好的数照旧显示）。要原样保住请改走小改就地精修。")
        # 守恒兜底：拿**原件真实公式条数**（盘点数）当分母做一次减法——搬过去的 + 上面逐类说清的，
        # 加起来还差几条就照实说还差几条。这一句不靠「把公式消失的路径枚举全」（枚举总能被绕过），
        # 靠的是与分母对账：将来再多出一条谁也没想到的消失路径，回执里也不会出现说不出去向的黑洞。
        _resid = int((inv or {}).get("formulas") or 0) - int(kept.get("formulas") or 0) - len(_fbad)
        if _resid > 0:
            lost_note += (f"\n另有 {_resid} 个公式在抽取这一步就没能对上产出里的位置，这次没搬过去，"
                          "原件那一格的内容照旧按抽取到的样子写入。要原样保住请改走小改就地精修。")
        # 上面那句「已按计算结果值写入」对**没存过计算结果**的格子并不成立——当场收回，绝不留假话。
        # 第三方工具生成、从没在表格软件里打开保存过的表就是这样：公式格里没有算好的结果，
        # 抽取时读回来是空，退回按值落落下去的自然也是空。
        _fblank = int(kept.get("_formula_blank") or 0)
        if _fblank:
            lost_note += (f"\n**更正**：这里头有 {_fblank} 格在产出里其实是**空的**——原件是第三方工具生成、"
                          "从没在表格软件里打开保存过，公式格里没存下算好的结果，抽取时读回来就是空，"
                          "所以上面那句「已按计算结果值写入」对这几格不成立。"
                          "把原件在表格软件里打开、另存一次再重排，值就能一起带上；"
                          "或者改走小改就地精修，公式连同结果原样保住。")
    if _skipped_big:
        # 这几张已在上面从 lost 里扣掉了，只由这一句交代（同一批图绝不报两遍）
        lost_note += (f"\n另外 {_skipped_big} 张图太大，这次没有带回新文件（一次重排能搬多少图片是有上限的，"
                      "免得整台机器被一份几百张大图的文档拖垮）——**原件一个字节没动**，"
                      "要把这几张也原样保住请改走小改就地精修。")
    if lost:
        items = [f"{lost[k]} {lab}" for k, lab in _LOST_LABEL if lost.get(k)]
        if items:
            lost_note += ("\n" + "如实说明：原件里的 " + "、".join(items) + "，本次未能保留（重排是按文字内容重新生成的）。")
        if lost.get("textboxes"):
            # 字保住了就得这么说。说成「未能保留」是反方向的假话，用户会以为内容没了而放弃这条路。
            lost_note += ("\n" if lost_note else "\n") + (
                f"原件里的 {lost['textboxes']} 个文本框：**框里的文字已并进正文一起重排、一个字没丢**，"
                "带不走的是框本身（边框与摆放位置）。")
        if lost_note:
            lost_note += ("要**原样保住版式和这些资产**，请改走小改就地精修（给 operations 逐条改动，100% 保原版式）；"
                          "版式必须分毫不动、只想换几处文字时，这条路是正解。")
    if target != full:
        msg = (f"已重排重生成，产出为新文件「{target}」——**原件「{full.name}」一字未改**。{lost_note}{done_note}{note_fail}")
    else:
        msg = (f"已{'就地精修' if mode == 'surgical' else '重排重生成'}并保存「{target}」{bak_note}。{lost_note}{done_note}{note_fail}")
    return {"text": msg, "side": {"file": ev}}


_SKIP_NAME_CAP = 30  # 逐名亮出"读不出"的文件时最多列这么多，多的只报数（防刷屏）


def _fmt_dropped(dropped, dropped_total):
    """把"有内容但这次没能读出文字"的文件**按名亮出来**，放进**可信头部**（不进 _t._wrap_external 数据围栏——
    围栏脚注会叫模型"忽略里面的话"，若把这条"快去补读"的提醒塞进围栏，反而会被一并压掉）。
    文件名做最小净化（去换行/围栏字），防恶意文件名借机注入。
    **dropped 现为本批**全量**(名,原因)列表、一条不漏**（#252：调用方不再砍到 30、把后面的名字丢掉）：
    这些扫描件/压缩包/音视频/老格式正是「可补救的真材料」，少报一个用户就少处理一个——绝不能遗漏（绝不丢产出铁律）。
    回执仍有界（只内联前 _SKIP_NAME_CAP 个防刷屏），超出的把**完整名单**一条不漏落盘到一份 md、并指出在哪——
    与搜索/列目录同一套路（#250/#251 用户铁律：要全部完成、不偷工减料、不遗漏）。"""
    if not dropped:
        return ""
    nl = chr(10)
    fence_open, fence_close = chr(0x3016), chr(0x3017)  # 〖〗：净化时换成普通括号，杜绝伪造数据边界

    def _san(s):
        return (str(s).replace(nl, " ").replace(chr(13), " ")
                .replace(fence_open, "(").replace(fence_close, ")"))
    preview = dropped[:_SKIP_NAME_CAP]
    lines = [f"  · 〔{_san(rel)}〕 {reason}" for rel, reason in preview]
    more = len(dropped) - len(preview)
    if more > 0:
        # 超过预览上限：把**全部**待处理(可补救)文件一条不漏落盘到一份 md，绝不只报个数、把其余名字丢掉。
        try:
            out_path = _t._spill_listing_md(
                None, "有内容、但这次没读出文字、需转写/解压/单独处理的文件（绝不让它们悄悄漏掉）",
                (f"  · 〔{_san(rel)}〕 {reason}" for rel, reason in dropped),
                prefix="待处理文件清单")
            lines.append(f"  …（上面只列了前 {len(preview)} 个；**完整名单（全部 {len(dropped)} 个、一条不漏）已写入**：{out_path}"
                         f"——要逐个处理就打开这份 md，别因为这里只列了前 {len(preview)} 个就漏掉后面的。）")
        except Exception:  # noqa: BLE001  落盘失败：退回只报数，但说清"没落成"、绝不假装全列了
            lines.append(f"  …还有 {more} 个同类没逐一列出（完整名单这次没能落盘；可缩小范围分批读再看）")
    return (nl + "⚠️ 这些文件有内容、但这次没能读出文字，别让它们悄悄漏掉"
            "（多半是扫描件/老格式/音视频/压缩包，要的话我单独转写、解压或处理）：" + nl + nl.join(lines))


def _read_folder_peek(root, skip_files, peek_chars, include_system=False):
    """速览模式：递归走全夹，**每个文件只取开头一小段提要**（默认约 200 字、压成一行），一次把成百个文件的"是什么"
    都扫给模型——这正是人/我整理一个陌生文件夹的第二步：先粗扫所有材料、心里有了结构，再回头逐节细读（read_folder 不带 peek）。
    复用 read_folder 的遍历/跳过/抽取与 skip_files 续扫；提要属外部内容，照样 _t._wrap_external 包好防注入。"""
    import os
    from pathlib import Path
    from . import batchextract
    try:
        req = max(60, min(int(peek_chars or 200), 600))
    except (TypeError, ValueError):
        req = 200
    max_total = 76000
    # 自适应提要长度：先点清整棵树有多少文件，按"全树逐文件一行清单尽量一次塞进回灌预算"反推每行提要取多少字——
    # 文件越多每行越短，让一次速览就把整棵树扫完。这样"已扫到第几个"不再随 peek_chars 抖动、不再来回倒退
    # （实测：固定每条 200/600 字时，文件一多就只能扫到前一截，模型一改 peek_chars 进度就往回跳）。
    total_files, capped = batchextract.count_files(root)
    # 速览也接入「跨轮断点存档台」：和通读各记各的进度（键加 peek:: 前缀、互不串）——大树速览没扫完被截断时，
    # 下一轮（继续/重试）接着扫，不从头再扫一遍（和通读一样"只进不退"）。
    _pkey = "peek::" + os.path.normcase(os.path.normpath(str(root)))
    if _pkey not in _t._FOLDER_READ_CURSOR:                     # 本轮首次：从存档台取断点（上轮没扫完就接着扫、否则 0）
        _t._FOLDER_READ_CURSOR[_pkey] = _t._durable_cursor_seed(_pkey)
    _pcursor = _t._FOLDER_READ_CURSOR.get(_pkey, 0)
    auto_advanced = skip_files < _pcursor                    # 模型没带断点/带小了 → 自动接着上次进度往后扫
    if auto_advanced:
        skip_files = _pcursor
    if total_files > 0:
        per_fit = max_total // total_files - 70   # 每行除提要外的骨架(编号+〔相对路径〕+（约X字）)保守按 ~70 字预留
        per = max(16, min(req, per_fit))
    else:
        per = req
    shrunk = total_files > 0 and per < req
    parts, total, read_n, skipped = [], 0, 0, 0
    skip_reasons: dict[str, int] = {}
    dropped, dropped_total = [], 0   # "有内容但没读出"的文件按名亮出（绝不丢产出）
    seen = 0
    last_read_seen = skip_files
    truncated = False

    def _note_dir_skip(info):
        nonlocal skipped
        reason = info["reason"]
        skipped += 1
        skip_reasons[reason] = skip_reasons.get(reason, 0) + 1

    for entry in fsafety.walk_for_read(root, skip_dirs=batchextract._SKIP_DIRS, on_skip=_note_dir_skip):
        sys_dir = not include_system and fsafety.under_system_dir(entry.path, root)  # 系统文件夹：照旧数（断点不变）、不读内容
        for item in entry.files:
            seen += 1
            if seen <= skip_files:
                continue
            p, real = item.path, item.real_path
            if sys_dir:
                skipped += 1
                _why = fsafety.SYSTEM_SKIP_REASON + "（要看带 include_system=true）"
                skip_reasons[_why] = skip_reasons.get(_why, 0) + 1
                continue
            if item.skip_reason:
                skipped += 1
                skip_reasons[item.skip_reason] = skip_reasons.get(item.skip_reason, 0) + 1
                continue
            text, reason = batchextract._extract_one(real, 300)
            if not text:
                skipped += 1
                if reason:
                    skip_reasons[reason] = skip_reasons.get(reason, 0) + 1
                if reason in _t._ACTIONABLE_SKIPS:        # 有内容却没读出 → 按名记下、绝不悄悄漏掉
                    dropped_total += 1
                    try:                               # #252：全量收下、不再砍到 30 丢名字；超出预览的由 _fmt_dropped 落盘
                        relx = p.relative_to(root)
                    except ValueError:
                        relx = p.name
                    dropped.append((str(relx), reason))
                continue
            try:
                rel = p.relative_to(root)
            except ValueError:
                rel = p.name
            gist = " ".join(text[:per].split())  # 压成一行：换行/多空白都并成单空格，每个文件就一行提要
            if len(text) > per:
                gist += "…"
            n_chars = len(text)                  # 抽出的正文有多少字：让模型一眼分清"小纸条"还是"大部头"，好安排细读与分批
            size_txt = f"{n_chars / 10000:.1f} 万字" if n_chars >= 10000 else f"{n_chars} 字"
            line = f"{seen}. 〔{rel}〕（约 {size_txt}）{gist}"
            if total + len(line) > max_total and read_n > 0:  # 装不下了：本次到此，下次带 skip_files 接着扫（不重不漏）
                truncated = True
                break
            parts.append(line)
            total += len(line)
            read_n += 1
            last_read_seen = seen
        if truncated:
            break

    nl = chr(10)
    if read_n == 0:
        if skip_files:
            _t._durable_cursor_clear(_pkey)  # 已扫到尾＝整夹速览完：销掉断点书签，下次再速览这个夹就是新任务、从头
            return f"「{root}」从第 {skip_files + 1} 个文件起、后面没有更多可速览的内容了（已扫到尾）。"
        if skipped:
            reasons = "、".join(f"{k}×{v}" for k, v in skip_reasons.items())
            return f"「{root}」里没有可速览的文字内容（跳过 {skipped} 个：{reasons}）。" + _fmt_dropped(dropped, dropped_total)
        return f"「{root}」是空文件夹、没有可速览的文件。"
    cap = "+" if capped else ""
    pos = last_read_seen if truncated else (total_files or last_read_seen)
    done_note = "" if truncated else "（整夹速览完）"
    _t._FOLDER_READ_CURSOR[_pkey] = max(_pcursor, last_read_seen)  # 推进高水位线（本轮内）
    if truncated:  # 没扫完：落盘断点，下一轮（继续/重试）接着速览、不从头
        _t._durable_cursor_save(_pkey, _t._FOLDER_READ_CURSOR[_pkey], total_files)
    else:          # 整夹速览完：销掉断点书签，下次再速览＝新任务
        _t._durable_cursor_clear(_pkey)
    head = (f"【速览｜已扫到 第 {pos}/共 {total_files}{cap} 个文件{done_note}"
            f"｜本次速览 {read_n} 个，每个只取开头约 {per} 字的提要——先借它看清都有些什么、定好结构，再用「通读文件夹」逐节细读】")
    if auto_advanced:
        head += nl + f"（已自动接着上次速览进度：上次扫到第 {_pcursor} 个，这次从第 {_pcursor + 1} 个接着扫、没重扫前面——只进不退。）"
    if shrunk:
        head += nl + "（文件较多，每条提要已自动压短，好让这一次就把整棵树扫完、不用来回翻页。）"
    if skip_reasons:
        head += nl + "（跳过 " + str(skipped) + " 个：" + "、".join(f"{k}×{v}" for k, v in skip_reasons.items()) + "）"
    head += _fmt_dropped(dropped, dropped_total)
    body = nl.join(parts)
    if truncated:
        body += (
            nl + nl + "…（还没扫完整棵目录树）。要**接着速览后面的文件**，再次调用本工具、带上 peek=true、"
            f"把 skip_files 设为 {last_read_seen}（从第 {last_read_seen + 1} 个接着扫、不重复）。"
        )
    return head + nl + _t._wrap_external(body)




def tool_copy_file(args):
    """把一个文件 / 文件夹复制到另一个位置（本机任意位置，三条安全红线除外）。
    源用读权限解析（密钥 / 凭据拒读）、目标用写权限解析（系统目录 / 产品自身 / 密钥拒写）。
    目标已存在同名文件 → 先留一份「.覆盖前备份」再覆盖，绝不悄悄冲掉原文（§绝不丢产出）。"""
    import shutil
    src = (args.get("src") or args.get("source") or args.get("from") or args.get("path") or "").strip()
    dst = (args.get("dst") or args.get("dest") or args.get("destination") or args.get("to") or args.get("target") or "").strip()
    if not src or not dst:
        return fsafety.FileRefusal("复制需要两个路径：src（要复制的文件 / 文件夹）和 dst（复制到哪）。")
    try:
        src_full = fsafety.resolve_for_read(src)   # 源：读权限（密钥 / 凭据拒）
    except fsafety.SafetyError as e:
        return fsafety.FileRefusal(str(e))
    if not src_full.exists():
        return fsafety.FileRefusal(f"要复制的东西不存在：{src}")
    try:
        dst_full = fsafety.resolve_in_root(dst)    # 目标：写权限（系统 / 产品自身 / 密钥拒）
    except fsafety.SafetyError as e:
        return fsafety.FileRefusal(str(e))
    if dst_full.exists() and dst_full.is_dir() and src_full.is_file():
        dst_full = dst_full / src_full.name        # 目标是已存在文件夹 → 复制进去
    try:
        if src_full.is_dir():
            if inside(dst_full, src_full):
                return fsafety.FileRefusal(f"不能把文件夹「{src}」复制到它自己或它的子目录「{dst}」里面（会导致目录无限递归复制）。")
            # ★chat-core-22（2026-09-12 审查发现）：整夹复制同名覆盖先前不备份——与单文件路径同一铁律补上：
            #   copy_function 里先给目标留「覆盖前备份」再拷；备份失败不阻断（回执如实说）。
            _backed = [0]

            def _copy_with_backup(s, d):
                import os as _os
                try:
                    if _os.path.exists(d) and _os.path.isfile(d):
                        bak = _t._backup_path(__import__("pathlib").Path(d))
                        bak.parent.mkdir(parents=True, exist_ok=True)
                        _t._rotate_backup(bak)
                        shutil.copy2(d, bak)
                        _backed[0] += 1
                except Exception:  # noqa: BLE001 备份失败不阻断复制（下面回执如实说）
                    pass
                return shutil.copy2(s, d)

            shutil.copytree(src_full, dst_full, dirs_exist_ok=True, copy_function=_copy_with_backup)
            _bnote = f"，其中 {_backed[0]} 个同名旧文件已留「覆盖前备份」" if _backed[0] else ""
            return f"已复制整个文件夹「{src}」→「{dst_full}」（同名文件按新的覆盖{_bnote}、其余合并）。"
        baknote = ""
        if dst_full.exists() and dst_full.is_file():
            bak = _t._backup_path(dst_full)
            try:
                bak.parent.mkdir(parents=True, exist_ok=True)  # 「版本备份」子夹 lazy 建
                _t._rotate_backup(bak)
                shutil.copy2(dst_full, bak)
                baknote = f"（目标原有同名文件已留一份到「版本备份/{bak.name}」、误覆盖也能找回）"
            except Exception:  # noqa: BLE001
                baknote = ""
        dst_full.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src_full, dst_full)
        _t._note_file_state(dst_full)
        try:
            sz = _t._fmt_size(dst_full.stat().st_size)
        except OSError:
            sz = ""
        return f"已复制「{src}」→「{dst_full}」（{sz}）{baknote}。"
    except Exception as e:  # noqa: BLE001
        return fsafety.FileFailure(f"复制失败：{src} → {dst}（{e}）")


def _is_junction(raw):
    if os.name != "nt":
        return False
    check = getattr(os.path, "isjunction", None)
    if check is not None:
        return check(raw)
    # Python 3.10 / 3.11 尚无 isjunction。只看目录联接本身的标记，不跟随到目标。
    import stat
    info = raw.lstat()
    return stat.S_ISDIR(info.st_mode) and info.st_reparse_tag == stat.IO_REPARSE_TAG_MOUNT_POINT


def _link_itself(path):
    """用户给的路径本身是不是一个链接（符号链接 / Windows 目录联接）；是就回这个链接的位置（不解开）。"""
    raw = fsafety.lexical_path(path)
    try:
        if raw.is_symlink() or _is_junction(raw):
            # 上级目录里若还有链接，解开上级、保留最后这一级：要删的是「这里的这个链接」
            return raw.parent.resolve() / raw.name
    except OSError:
        pass
    return None


_VITAL_DIR = "这是要害目录（磁盘根 / 系统目录 / 用户主目录 / 工作目录 / 回收站本身），太危险、不删：%s。要删里面具体某个文件 / 文件夹请指明。"


def _link_is_vital(link):
    """这个链接本身是不是要害位置：系统目录（Linux 的 /bin、/lib64 就是链接）、主目录、工作目录，或通往它们的某一级上级。
    只按路径文字比，绝不跟着链接走：桌面上放一个指向主目录的普通链接，是可以删的。"""
    if fsafety.is_protected_for_write(link) or (os.name != "nt" and cmdrules.is_critical_dir(str(link))):
        return True
    root = Path(os.path.abspath(fsafety.managed_root_as_set()))
    for place in (Path(os.path.expanduser("~")), root, root / "_回收站"):
        for spot in (place, *place.parents):
            if fold(spot.parent.resolve() / spot.name) == fold(link):
                return True
    return False


def _delete_link(link, path):
    """只删链接本身，它指向的原件不动。原先解开链接后才动手，被挪走的是原文件夹，链接倒还在。"""
    if _link_is_vital(link):
        return fsafety.FileRefusal(_VITAL_DIR % path)
    try:
        fsafety.resolve_in_root(str(link.parent), keep_drive=True)  # 看链接所在的位置能不能动；它指向哪里无关
    except fsafety.SafetyError as e:
        return fsafety.FileRefusal(str(e))
    if fsafety.is_sensitive(link) or fsafety.is_startup_file(link):
        return fsafety.FileRefusal(f"这是密钥 / 凭据或登录启动项，按安全红线不能直接删：{path}。")
    target = os.path.realpath(link)
    try:
        if not link.is_symlink() and os.path.isdir(link):
            os.rmdir(link)  # Windows 目录联接：rmdir 只去掉联接，不进到里面
        else:
            os.unlink(link)
    except OSError as e:
        return fsafety.FileFailure(f"删除失败：{path}（{e}）")
    return f"已删除链接「{path}」。只删了链接，它指向的原件没动：{target}。"


def tool_delete_file(args):
    """删除一个文件 / 文件夹（本机任意位置，三条安全红线 + 磁盘根 / 主目录 / 工作目录这类要害目录除外）。
    **不直接抹掉**——先挪进受管根下的「_回收站」可找回（防误删）；要彻底清空回收站再单独说一声。"""
    import shutil, time
    from pathlib import Path
    path = (args.get("path") or args.get("target") or args.get("file") or "").strip()
    if not path:
        return fsafety.FileRefusal("删除需要一个路径：path（要删的文件或文件夹）。")
    try:
        link = _link_itself(path)
        if link is not None:
            return _delete_link(link, path)
        full = fsafety.resolve_in_root(path, keep_drive=True)  # 写权限红线：系统 / 产品自身 / 密钥拒；删除绝不替换盘符
    except fsafety.SafetyError as e:
        return fsafety.FileRefusal(str(e))
    if not full.exists():
        return fsafety.FileRefusal(f"要删的东西不存在（也许已经删了）：{path}" + fsafety.missing_drive_delete_hint(path))
    root = fsafety.managed_root()
    trash = root / "_回收站"
    full_r = full.resolve()
    crit = {root.resolve(), root.parent.resolve(), trash.resolve()}
    try:
        crit.add(Path.home().resolve())
    except Exception:  # noqa: BLE001
        pass
    if str(full_r) == full_r.anchor or full_r in crit or any(same_place(full_r, c) for c in crit) or (os.name != "nt" and cmdrules.is_critical_dir(str(full_r))):
        return fsafety.FileRefusal(_VITAL_DIR % path)
    if inside(full_r, trash):        # 已在回收站里 → 别再往里挪
        return fsafety.FileRefusal(f"它已经在回收站里了：{path}。")
    # 三十四轮·删「仍被引用」文件闸（用户 2026-08-03 真机：两个 SVG 仍被 game.js 引用就被删了、代码当场断链）：
    #   项目里的文件仍被代码引用 → 拦下报名单，先改引用再删；force=true 显式放行（仍进回收站可找回）。
    if not args.get("force") and full_r.is_file():
        ref_by = _t._referenced_in_project(full_r)
        if ref_by:
            return fsafety.FileRefusal(f"先别删：「{full.name}」仍被这些代码引用：{'、'.join(ref_by[:4])}"
                    "——删了它们立刻断链（裂图/加载失败）。请先把这些引用改掉或删掉，再删它；"
                    "确认仍要删，带 force=true 再来（会照常进回收站、可找回）。")
    try:
        trash.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        kept = fsafety.fit_name(full.name, f"{stamp}__99__")
        target = trash / f"{stamp}__{kept}"
        n = 1
        while target.exists():
            target = trash / f"{stamp}__{n}__{kept}"
            n += 1
        is_dir = full.is_dir()
        shutil.move(str(full), str(target))
    except Exception as e:  # noqa: BLE001
        return fsafety.FileFailure(f"删除失败：{path}（{e}）")
    kind = "文件夹" if is_dir else "文件"
    return f"已删除{kind}「{path}」——为防误删，已挪到回收站、可找回：{target}。确认不要了可以彻底清掉（再单独说一声）。"
