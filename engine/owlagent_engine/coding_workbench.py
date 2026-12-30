# -*- coding: utf-8 -*-
"""编程工作台函数族（2026-08-23 从 tools.py 等价拆出·方案 4.10）：
任务计划卡（挂出/更新/事件）· 文件状态跟踪（外部改动/三代备份还原）· 媒体台账· 项目素材清单· 编程收口核检。
★ 状态口径：全部可变全局留在 tools.py（不搬），本模块经 `_tools.X` 运行期读写
  （写用 `_tools.X = value` 设模块属性＝与 global 等效；读调用时才取·永远最新值）。
  `global` 声明已全部移除——模块属性赋值天然覆盖。
"""
import json
import os
import re
import time

from . import tools as _tools  # 运行期读 tools 的全局与函数（绝不绑定快照·别名避开局部 _t 遮蔽）
from . import fsafety, platforminfo


def _is_subagent():
    # 子代理进程（delegate 打的标记）：不读不写主对话的计划存档——计划只在它自己的进程里用（2026-09-26 自检）
    return os.environ.get("OWLAGENT_SUBAGENT") == "1"


def _plan_store_path():
    if _is_subagent():
        return None
    try:
        return fsafety.managed_root() / fsafety.SYSTEM_RECORD_DIR / "coding_plan.json"
    except Exception:  # noqa: BLE001
        return None


def _legacy_plan_store_path():
    """旧版存档位置（直接放在受管根里）——2026-09-23 之前挂的计划还在那儿：读的时候照认，认到就原样搬进系统记录夹。"""
    if _is_subagent():
        return None
    try:
        return fsafety.managed_root() / "coding_plan.json"
    except Exception:  # noqa: BLE001
        return None


def _plan_save() -> None:
    p = _tools._plan_store_path()  # 经 tools 动态读（补丁契约：测试在 tools.X 上打补丁）
    if not p:
        return
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps({"steps": _tools._CODING_PLAN, "set_at": _tools._PLAN_SET_AT, "kind": _tools._PLAN_KIND, "media": list(_tools._MEDIA_MADE_TURN), "files": [dict(f) for f in _tools._FILES_CHANGED_TURN]}, ensure_ascii=False), encoding="utf-8")
    except Exception:  # noqa: BLE001 落盘失败不影响计划本身（顶多下轮重挂）
        pass


def _plan_load_once() -> None:
    """本进程首次用 coding_plan 时把工作区里存着的计划读回来（没有/坏了就当全新）。"""

    if _tools._PLAN_LOADED:
        return
    _tools._PLAN_LOADED = True
    if _tools._CODING_PLAN:
        return
    p = _plan_store_path()
    if not p:
        return
    if not p.exists():
        legacy = _legacy_plan_store_path()
        if not (legacy and legacy.exists()):
            return
        try:  # 旧位置的存档原样搬进系统记录夹（内容一个字不改）；搬不动就原地读，照样续得上
            p.parent.mkdir(parents=True, exist_ok=True)
            os.replace(legacy, p)
        except OSError:
            p = legacy
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        steps = data.get("steps")
        if isinstance(steps, list) and all(isinstance(s, dict) and "text" in s and "status" in s for s in steps):
            _tools._CODING_PLAN = steps
            _tools._PLAN_SET_AT = float(data.get("set_at") or 0.0)
            # 旧档无 kind 或 kind 非法 → 按内容推断（与 set 同一真源 _infer_plan_kind）：旧调研计划续做不再被编程动手闸拦
            #   （2026-09-01 用户云端真机「升级后仍被拦」的另一半——升级前挂的调研计划没打过标）。
            _kind = data.get("kind")
            _tools._PLAN_KIND = _kind if _kind in ("coding", "office") else _infer_plan_kind([s.get("text", "") for s in steps])
            # ② 素材账一并恢复（断点续做后总结卡「生成素材 N 个」不丢）
            _tools._MEDIA_MADE_TURN.clear()
            for m in (data.get("media") or []):
                if isinstance(m, dict):
                    _tools._MEDIA_MADE_TURN.append(m)
            # ① 改动清单一并恢复（断点续做后总结卡「改动 X 个文件」不丢）
            _tools._FILES_CHANGED_TURN.clear()
            for f in (data.get("files") or []):
                if isinstance(f, dict) and f.get("path"):
                    record_changed_file(f["path"], f.get("op", "edit"), f.get("at"))
    except Exception:  # noqa: BLE001 存档坏了就当没有（绝不让坏档挡住新计划）
        pass


def _note_output_check(full) -> None:
    """办公计划验证证据（任务计划卡·办公档）：用 read_file 读回文件就记下这次真核对（证据＝"计划挂出后真读了"）。

    2026-08-24 修复（用户真机「读回核对失败·已经发生好几次」）：原先还要求**文件 mtime 必须晚于计划挂出时刻**
    才算证据（防拿计划前的老文件充数）——但只要计划被重挂（action=set 新计划），早先生成的文件 mtime 就比新计划早，
    证据被判「旧文件充数」拦掉，读回核对必然失败。改为：证据只认「本计划挂出后真调用了 read_file」——
    模型读的是不是本计划生成的成品由校验步话术（"把你本计划期间生成的成品读回来"）约束，不靠 mtime 硬卡；
    读旧文件虽可混入，但模型没有理由刻意拿错文件凑数（校验话术明确指向本计划成品）。"""
    if not _tools._PLAN_SET_AT:
        return
    try:
        import time
        now = time.time()
        _tools._LAST_OUTPUT_CHECK["at"] = now
        # 读过哪几份也记下（2026-09-24 自检 U01）：校验步标完成时，步骤卡写明「读回核对了哪几份」——
        #   而不是计划刚走第 1 步、读了份原始资料就亮「已读回成品逐份核对（通过）」。同一份只记最近一次、最多记 50 份。
        reads = _tools._LAST_OUTPUT_CHECK.setdefault("reads", [])
        p = str(full)
        reads[:] = [r for r in reads if r[0] != p][-49:]
        reads.append((p, now))
    except Exception:  # noqa: BLE001 读状态失败不影响正常读取
        pass


def _plan_made_products() -> bool:
    """本计划挂出之后真产出过成品没有（2026-09-25·自检 F-03）：生成过图片等媒体、写改过文件、或对话工作区里出了新文稿。
    认不出（没分配对话工作区）→ 按「有」处理：校验闸照旧严，绝不因判不出而放松。"""
    if _tools._MEDIA_MADE_TURN or _tools._FILES_CHANGED_TURN:
        return True
    from .convmirror import docs_changed_since

    got = docs_changed_since(_tools._PLAN_SET_AT)
    return True if got is None else bool(got)


def _verify_step_done() -> bool:
    """计划里的「验证/校验」类步骤（与标 done 要证据的那道闸同一份严集）有没有真标完成。"""
    return any(s.get("status") == "done" and any(kw in (s.get("text") or "").lower() for kw in _tools._VERIFY_BLOCK_KWS)
               for s in _tools._CODING_PLAN)


def _verify_like_cmd(cmd) -> bool:
    """这条命令本身像不像验证（测试/构建/类型检查/静态检查）——计划走到半路时，只有这类命令的成败才配叫「验证」。"""
    c = str(cmd or "").lower()
    return any(k in c for k in _tools._VERIFY_KWS) or any(k in c for k in ("tsc", "lint", "ruff", "mypy", "jest"))


def _checked_label() -> str:
    """办公计划验证条的文字：写明读回核对了哪几份（优先列本计划期间产出/改过的文件；认不出就列实际读回的）。"""
    import os as _os
    paths = list(_tools._LAST_OUTPUT_CHECK.get("checked") or [])
    fresh = []
    for p in paths:
        try:
            if _os.path.getmtime(p) >= _tools._PLAN_SET_AT:
                fresh.append(p)
        except OSError:
            pass
    names = list(dict.fromkeys(_os.path.basename(p) for p in (fresh or paths)))
    if not names:
        return "已读回成品文件逐份核对"
    return "已读回成品文件逐份核对·%d 份：%s%s" % (len(names), "、".join(names[:3]), "等" if len(names) > 3 else "")


def _media_by_kind():
    """素材分类计数（{image: n, audio: n, video: n}·只带非零项）——总结行「素材：图 2 · 音 1」用。"""
    out = {}
    for m in _tools._MEDIA_MADE_TURN:
        k = (m.get("kind") or "").strip()
        if k:
            out[k] = out.get(k, 0) + 1
    return out


def _note_media_made(kind, name=""):
    """媒体生成成功记一笔（make_image/video/music/speech/3d 调用），供完成总结卡显示素材数。"""
    try:
        _tools._MEDIA_MADE_TURN.append({"kind": kind, "name": (name or "")[:80]})
    except Exception:  # noqa: BLE001
        pass


def _note_file_state(p) -> None:
    """记下本次读/写后文件的真实状态（外部改动检测的基准）；文件没了就清掉记录。"""
    try:
        st = p.stat()
        _tools._FILE_STATE[str(p)] = (st.st_mtime_ns, st.st_size)
    except OSError:
        _tools._FILE_STATE.pop(str(p), None)


def _file_touched_externally(p) -> bool:
    """这文件在 AI 上次读/写之后被外部动过吗（时间或大小变了）？没读过/文件不在 → False（新建写入不受影响）。"""
    key = str(p)
    if key not in _tools._FILE_STATE or not p.exists():
        return False
    try:
        st = p.stat()
    except OSError:
        return False
    return (st.st_mtime_ns, st.st_size) != _tools._FILE_STATE[key]


def _externally_changed_receipt(full, focus=None):
    """外部改动闸拦下后的「拦＋递」回执（用户 2026-08-18 真机：docx 被拦 ×3、被迫整篇复读再试，空耗往返）：
    不只拦，还把**当前最新内容**直接读进回执递到手上、并顺手刷新基准（等于替模型完成那次重读）——
    模型基于这份最新内容，下一发编辑直接过、不用再单独 read_file 一遍。文本/Office 都给（有界 ~6000 字，
    更长的仍可 read_file 翻页）；读不出（二进制读失败/超大）→ 退回纯拦截话术（与旧行为一致，绝不硬塞乱码）。
    focus＝这次要改的原文（edit_file 的 old）：新内容里找得到就给**它所在的那一带**（2026-09-27 本机自检 F-23：
    要改的行在第 389 行、摘录只给开头 6000 字，模型只好再读一遍）；找不到照旧给开头。"""
    snippet, more = None, False
    try:
        ext = full.suffix.lower().lstrip(".")
        if full.stat().st_size <= 8 * 1024 * 1024:
            if ext in ("docx", "pdf", "pptx", "xlsx", "doc", "ppt", "xls"):
                _t = (_tools._extract_office_text(full, ext) or "").strip()
                snippet, more = _focus_window(_t, focus)
            else:
                raw = full.read_bytes()
                if not _tools._looks_binary(raw):
                    _t = _tools._decode_text(raw)
                    snippet, more = _focus_window(_t, focus)
    except Exception:  # noqa: BLE001
        snippet, more = None, False
    head = (f"先别改：「{full.name}」在你上次读过之后被外部改动过（修改时间/大小变了）——为避免把你或别的程序"
            "刚改的内容覆盖掉，已拦下本次修改。")
    if not snippet:
        return head + "请先用 read_file 重读一遍它（看过最新内容后再改就放行）；若确认要覆盖，重读后照改即可。"
    _note_file_state(full)  # 最新内容已替模型读出并展示 → 刷新基准：下一发编辑直接过（这就是那次「重读」）
    return (head + "**已帮你把当前最新内容重读如下（基准已刷新）**——基于这份最新内容直接发起编辑即可，"
            "不用再单独 read_file 一遍：\n〖最新内容〗\n" + snippet
            + (("\n…（" + more + "）") if isinstance(more, str) else
               ("\n…（内容较长只摘了开头 6000 字，完整内容仍可用 read_file 翻页读）" if more else "")))


def _focus_window(text, focus=None, width=6000):
    """拦下时递哪一段：要改的原文（focus）在新内容里找得到 → 给它前后那一带（按整行切，写明第几行起）；
    找不到 / 没给 → 照旧给开头 width 字。返回 (摘录 or None, 说明)：说明是 True（开头之后还有）/ 一句话（给的是中间一带）/ False。"""
    if not text:
        return None, False
    i = text.find(focus) if focus else -1
    if i < 0 and focus and "\n" in focus and "\r\n" in text:
        i = text.find(focus.replace("\n", "\r\n"))  # 文件是 CRLF 行尾、原文按 LF 写（Windows 上脚本写出来的常见）
    if i < 0 or len(text) <= width:
        return text[:width], len(text) > width
    lo = text.rfind("\n", 0, max(0, i - width // 3)) + 1
    hi = text.find("\n", min(len(text), i + len(focus) + width // 2))
    hi = len(text) if hi < 0 else hi
    ln = text.count("\n", 0, lo) + 1
    return (text[lo:hi], "上面是你要改的原文所在的那一带（从第 %d 行起）；全文 %d 字，别处仍可用 read_file 翻页读" % (ln, len(text)))


def _backup_path(full):
    """某文件的「覆盖前备份」放哪：统一收进同目录下「版本备份」子夹（用户 2026-07-31 明令：
    根目录只保留当前最新版本的文件，旧版本与备份统一放一个文件夹——起 git 的版本管理作用、又不依赖装 git）。
    子夹不存在由写入方 mkdir 建（lazy）。"""
    tail = ".覆盖前备份" + full.suffix
    return full.parent / _tools._BACKUP_DIR_NAME / (fsafety.fit_name(full.stem, tail + ".2") + tail)


def _legacy_backup_path(full):
    """旧版扁平位置（同目录散放）——只用于**探测兼容**：老备份仍可被找到/还原，绝不因换位置把既有备份弄丢。"""
    return full.parent / (full.stem + ".覆盖前备份" + full.suffix)


def _rotate_backup(bak) -> None:
    """三代备份链（用户 2026-07-31：改两次后第一代备份就被冲掉、回不到最初）：新备份落盘前把旧的往下挪一代——
    .覆盖前备份 → .覆盖前备份.1 → .覆盖前备份.2（最多留 3 代、最老的丢弃）。挪不动不阻断主流程。"""
    try:
        b1 = bak.with_name(bak.name + ".1")
        b2 = bak.with_name(bak.name + ".2")
        if b1.exists():
            if b2.exists():
                b2.unlink()
            b1.replace(b2)
        if bak.exists():
            bak.replace(b1)
    except Exception:  # noqa: BLE001
        pass


def _nearest_lines_hint(text, old, max_lines=None):
    """edit_file 找不到原文时全文件检索最接近的代码块或行（行号+片段+相似度），模型照着真实行号和缩进改。"""
    import difflib

    old_lines = [ln for ln in old.splitlines() if ln.strip()]
    if not old_lines:
        return ""
    probe = old_lines[0].strip()[:100]
    t_lines = text.splitlines()
    if max_lines:
        t_lines = t_lines[:max_lines]
    best = []
    # 多行目标优先按首行高相似锚点评分整段重合度
    win = min(len(old.splitlines()), 12)
    old_norm = "\n".join(ln.strip() for ln in old.splitlines()[:win])
    for i, ln in enumerate(t_lines):
        s = ln.strip()
        if not s:
            continue
        r = difflib.SequenceMatcher(None, probe, s[: len(probe) + 24]).ratio()
        if r >= 0.52:
            if win >= 2 and i + 1 < len(t_lines):
                cand_norm = "\n".join(x.strip() for x in t_lines[i : i + win])
                r_blk = difflib.SequenceMatcher(None, old_norm[:400], cand_norm[:440]).ratio()
                r = max(r, r_blk)
            best.append((r, i + 1, ln[:72]))
    best.sort(reverse=True)
    if not best or best[0][0] < 0.55:
        return ""
    top_r, top_ln, _ = best[0]
    lo = max(1, top_ln - 1)
    hi = min(len(t_lines), top_ln + min(max(win, 2), 4))
    ctx = " / ".join(f"{k}: {t_lines[k - 1][:68]}" for k in range(lo, hi + 1))
    tips = "；".join(f"第 {n} 行附近「{seg.strip()[:56]}」（相似 {r:.0%}）" for r, n, seg in best[:2])
    return f" 线索：{tips}（原文第 {lo}-{hi} 行：{ctx}）——请照原文真实空格/缩进/换行给 old。"


def _infer_plan_kind(steps):
    """按计划内容推断 kind（2026-09-01）：模型没打 kind 标时——步骤含编程味关键词 → coding（受动手闸管）；
    否则 → office（调研/资料/评估类，不受编程动手闸管，2026-09-01 云端真机「调研任务被编程闸误拦」根治的另一半）。
    关键词刻意收紧（「实现/开发」这类调研也常用的词不收），宁把边缘编程计划当 office，也不把调研误判 coding。"""
    kws = ("代码", "脚本", "网页", "网站", "游戏", "小程序", "调试", "函数", "接口", "编译",
           "bug", "code", "coding", "api", "插件", "脚本", "编程")
    text = " ".join(steps).lower()
    return "coding" if any(k in text for k in kws) else "office"


def tool_coding_plan(args):
    """任务计划工具（编程/办公通用）：set 挂出整份计划（steps 数组，kind=coding/office）；doing/done/failed/skip 更新某一步状态（index 从 1 起）。"""

    _plan_load_once()  # 跨作业续做：先把工作区里存的计划读回来（有旧计划→接着做，不是从头重挂）
    action = (args.get("action") or "").strip().lower()
    if action == "set":
        steps = args.get("steps") or []
        steps = [str(s).strip() for s in steps if str(s).strip()]
        if len(steps) < 2:
            return "错误：计划至少 2 步（小改动不必用本工具，直接动手即可）。"
        if len(steps) > 12:
            return "错误：计划最多 12 步——步子太大请合并，太碎请删减，保持一眼能看完。"
        # ★ kind 缺省按内容推断（2026-09-01 用户云端真机「升级后仍被编程动手闸拦」）：闸修复靠模型自觉打
        #   kind="office" 标签，但**中转站模型建计划经常不打标**——不打标就默认 coding、闸照样拦。改为看内容：
        #   步骤里没有编程味关键词（代码/脚本/网页/游戏/调试/接口/函数/编译/bug）的计划一律按调研/办公处理（不受闸管）。
        kind = (args.get("kind") or "").strip().lower()
        if kind not in ("coding", "office"):
            kind = _infer_plan_kind(steps)
        # ★ 防「重挂回第一步」死循环（用户 2026-07-31 真机：升级飞机大战时模型 11 次重挂计划、
        #   做 2~3 步又回到第 1 步）：已有**未完成**的计划时禁止重挂——想调整就先标 skip/做完再 set。
        if _tools._CODING_PLAN and any(s["status"] in ("doing", "pending") for s in _tools._CODING_PLAN):
            cur = next((i + 1 for i, s in enumerate(_tools._CODING_PLAN) if s["status"] == "doing"), None)
            return (
                f"已有进行中的计划（共 {len(_tools._CODING_PLAN)} 步" + (f"，正做到第 {cur} 步" if cur else "") +
                "）——**不要重挂**：请用 doing/done/failed/skip 更新现有计划的步骤状态，把它做完；"
                "确要换方案，先把剩余步骤标 skip 或做完，再 set 新计划。"
            )
        # ★ 强制收尾「验证」（用户 2026-07-30「别让用户当测试员」）：AI 自己列的**最后一步**不是验证类收尾时，
        #   自动追加一步——编程任务改完没跑验证就不算完成；办公任务做完没读回成品核对也不算完成。
        #   最后一步已含验证词（验证/测试/真跑/build/校验/核对/读回…）→ 不重复追加（防 AI 已经列了又叠一句）。
        #   2026-09-26（自检 F-03 收尾）：原先看的是「任何一步」——中间一步「实测：真跑一遍」「核对数据」就让整份计划
        #   没有收尾核对（中间那步在还没成品时又不拦），成品质量的最后一道闸就没了；只认最后一步。
        has_verify_step = any(kw in steps[-1].lower() for kw in _tools._VERIFY_KWS)
        _given = len(steps)  # 你列了几步（回执里写明哪一步是系统追加的·2026-09-27 本机自检 F-20：「挂出 3 步」而模型只给了 2 步）
        if not has_verify_step:
            if kind == "office":
                steps = steps + ["校验成果：用 read_file 读回刚生成的成品文件（生成的图用它的名字读，如「生成图1」），逐份亲眼核对内容完整正确才算完"]
            else:
                steps = steps + ["跑验证：真跑一遍相关的测试/构建/类型检查，亲眼看到对的结果才算完"]
        import time

        _tools._PLAN_SET_AT = time.time()  # 验证证据只认「计划挂出之后」真跑的命令（拿计划前的老命令充数不算）
        _tools._PLAN_KIND = kind
        _tools._LAST_OUTPUT_CHECK.update(at=0.0, reads=[], checked=[])  # 办公验证证据清零：只认本计划挂出之后的读回核对
        _tools._FILES_CHANGED_TURN.clear()  # 新一轮编程：总结卡的改动清单从零攒起
        _tools._MEDIA_MADE_TURN.clear()  # 素材账也清零（总结卡「生成素材 N 个」）
        _tools._CODING_PLAN = [
            {"text": s, "status": ("doing" if i == 0 else "pending"), "note": "",
             **({"doing_since": _tools._PLAN_SET_AT} if i == 0 else {})}
            for i, s in enumerate(steps)
        ]
        _plan_save()  # 跨作业续做：挂出即落盘
        _tools._progress_flush()  # 二十五轮：计划挂出 → 进展档案同步（根目录「项目进展.md」）
        _added = ("你列了 %d 步，系统在最后追加了一步「%s」——做完读回核对 / 跑验证才算完。" % (_given, steps[-1][:40])) if len(steps) > _given else ""
        return ("计划已挂出（%d 步，用户已能在步骤卡上看到）。%s按真实进展用 coding_plan 更新每一步的状态。" % (len(steps), _added))
    if action in ("doing", "done", "failed", "skip"):
        if not _tools._CODING_PLAN:
            return "还没有计划——先用 action=set 挂出整份计划。"
        try:
            idx = int(args.get("index") or 0)
        except (TypeError, ValueError):
            return "错误：index 必须是数字（第几步，从 1 起）。"
        if idx < 1 or idx > len(_tools._CODING_PLAN):
            return "错误：index 超出范围（当前计划共 %d 步）。" % len(_tools._CODING_PLAN)
        note = str(args.get("note") or "").strip()
        step = _tools._CODING_PLAN[idx - 1]
        # ② 验证证据钉死：把「验证/校验」类步骤标 done 前，必须在本计划挂出之后**真验过**——
        #    编程计划＝真跑过一条命令（或浏览器真开过本地网页）；办公计划＝用 read_file 读回过本计划期间产出的成品文件。
        #    证据会同步显示在步骤卡上（用户看得见），空口标完成直接拦回。
        _kw = next((kw for kw in _tools._VERIFY_BLOCK_KWS if kw in step["text"].lower()), "")
        if action == "done" and _kw:
            if _tools._PLAN_KIND == "office":
                # 读回证据只在本会话「能读文件」时强制（网页对话有 fs_read 权限）；定时任务/外部通道没授读文件权限——
                #   那边模型**没法**读回（read_file 不可用），强卡证据＝把计划卡死，故那边不强制（步骤本身仍要真做）。
                # 2026-09-25 自检 F-03：中间步骤字面带「真跑一遍 / 核对」这类词、本计划却还一件成品都没产出（如「实测：某工具真跑一遍」）
                #   → 读回成品无从谈起、是干活步骤，不拦；最后一步（收尾校验）与已有成品之后的步骤照旧要读回证据。
                _need = idx == len(_tools._CODING_PLAN) or _plan_made_products()
                if _tools._ALLOW_FS_READ and _need and float(_tools._LAST_OUTPUT_CHECK.get("at") or 0) < _tools._PLAN_SET_AT:
                    return (
                        f"这一步（写着「{_kw}」）是「校验成果」——还没看到你真核对过成品。请用 read_file 把你本计划期间生成的成品文件"
                        "（Word/PPT/Excel/PDF/markdown 等；生成的图用它的名字读，如「生成图1」）读回来逐份亲眼核对——确认内容完整、没有漏段错字，再标完成；"
                        "核对证据会显示在用户的步骤卡上，绝不空口标完成。"
                    )
                # 认下这一步里读回的那几份（这一步开始之后读的；直接从未开始标完成的，认计划挂出后读过的）——步骤卡照实写出核对了哪几份
                _since = float(step.get("doing_since") or 0) or _tools._PLAN_SET_AT
                _reads = list(_tools._LAST_OUTPUT_CHECK.get("reads") or [])
                _tools._LAST_OUTPUT_CHECK["checked"] = ([p for p, t in _reads if t >= _since]
                                                        or [p for p, t in _reads if t >= _tools._PLAN_SET_AT])
            else:
                ev = _tools._LAST_RAN_CMD
                ran_ok = bool(ev) and float(ev.get("at") or 0) >= _tools._PLAN_SET_AT
                # 二十八轮：用内置浏览器真打开本地网页（file:/// / 回环地址）也算验证证据——HTML 项目的「真跑一遍」
                #   本来就是拿浏览器真开亲眼看效果，不为跑命令而跑命令。
                bw_ok = float(_tools._LAST_BROWSER_VERIFY.get("at") or 0) >= _tools._PLAN_SET_AT > 0
                # 本会话既不能跑命令、也不能开浏览器（定时任务 / 外部通道）→ 拿不出验证证据，强卡＝计划永远卡死（与办公档
                #   「不能读文件就不强制读回」同一个理）：不拦，步骤本身仍要真做（2026-09-26·自检 F-03 收尾）。
                if (_tools._ALLOW_SHELL or _tools._ALLOW_BROWSER) and not ran_ok and not bw_ok:
                    return (
                        "这一步是「跑验证」——还没看到你真跑过验证。请用 run_command 把相关的测试/构建/类型检查"
                        "真跑一遍（如 npm test / pytest / npm run build / vue-tsc），或用内置浏览器 action=open 真打开"
                        "做出来的网页（本地 file:/// 地址也行）亲眼看到对的效果，再标完成；"
                        "命令/打开的地址与结果会显示在用户的步骤卡上，绝不空口标完成。"
                    )
        # ② 乱序打卡规整（用户 2026-08-01 真机「三个步骤同时转圈圈」）：前面还有步骤 doing 就点亮后面 →
        #    允许但如实提示先把前步收口（不硬改状态、防误伤正在并行推进的真实场景）。
        import time as _t2
        order_note = ""
        if action == "doing":
            earlier = [j + 1 for j, st in enumerate(_tools._CODING_PLAN[:idx - 1]) if st["status"] == "doing"]
            if earlier:
                # 写明各步现在的状态与下一步怎么调（2026-09-28 云端自检 F-003：只说「建议先标 done」，还得自己琢磨该怎么补）
                _cn = {"doing": "进行中", "pending": "待办", "done": "完成", "failed": "失败", "skip": "跳过"}
                _snap = "、".join("%d %s" % (j + 1, "进行中" if j + 1 == idx else _cn.get(st["status"], st["status"]))
                                  for j, st in enumerate(_tools._CODING_PLAN))
                _e = "、".join(map(str, earlier))
                order_note = (f"（注意：第 {_e} 步还在 doing——建议先把它标 done/failed 再往下推：已经做完就调 coding_plan(action=done, index={earlier[-1]})"
                              f"（或等第 {idx} 步标完成时，前面没收口的会一并标完成）；还没做完就先回去做完它。现在各步：{_snap}。）")
            step["doing_since"] = _t2.time()
        elif action in ("done", "failed", "skip"):
            step.pop("doing_since", None)
        step["status"] = action
        if note:
            step["note"] = note[:120]
        if action == "done":
            # 顺序计划里第 N 步标完成，前面未完成的步骤必然已完成——自动收口（用户 2026-08-14 真机坑：
            #   计划标到第 3 步完成、前两步却还在 doing 转圈，进度卡显示 1/3 步「假未完成」）。
            #   把 idx 之前的 doing/pending 一并标 done，绝不留下永远转圈的死步骤。
            closed = []
            for _j, s in enumerate(_tools._CODING_PLAN[:idx - 1]):
                if s["status"] in ("doing", "pending"):
                    closed.append((_j + 1, s["status"]))
                    s["status"] = "done"
                    s.pop("doing_since", None)
            if closed:  # 顺带收口的是哪几步写明（2026-09-28 本机自检 F-07：只回「第 12 步已标记为 done」，没做的步骤在步骤卡上显示完成）
                order_note = "（第 %s 步原来是%s，已一并标完成；哪步其实没做完，就调 coding_plan(action=doing, index=那一步，如 %d) 改回来。）" % (
                    "、".join(str(n) for n, _st in closed), " / ".join(dict.fromkeys({"doing": "进行中", "pending": "待办"}[st] for _n, st in closed)),
                    closed[0][0])
            for s in _tools._CODING_PLAN[idx:]:
                if s["status"] == "pending":
                    s["status"] = "doing"
                    s["doing_since"] = _t2.time()
                    break
        _plan_save()  # 跨作业续做：每次状态变更落盘
        _tools._progress_flush()  # 二十五轮：步骤变状态 → 进展档案同步
        # ★ 收口闸·漏接素材当场拦在模型眼前（用户 2026-08-02「没接入的素材都接进去，试了很多次一直接不上」）：
        #    计划全部收口（没有 doing/pending）这一刻扫项目 assets/——接入类任务（计划里带 素材/接入 等词）做
        #    **全量存量**扫描（上几轮生成、超 30 分钟的旧素材也点名），普通任务只看本轮新生成的；有漏接就在
        #    回执里点名，模型看得见、当场补接（原先只在总结卡里给用户看，模型自己不知道、标完完成就走了）。
        close_note = ""
        if action == "done" and not any(s["status"] in ("doing", "pending") for s in _tools._CODING_PLAN):
            try:
                root = _tools._project_root()
                if root:
                    wiring = any(
                        any(k in (s.get("text") or "").lower() for k in ("素材", "接入", "接进", "接线", "引用", "asset"))
                        for s in _tools._CODING_PLAN
                    )
                    orphans = _unreferenced_project_assets(root, fresh_only=not wiring)
                    if orphans:
                        close_note = (
                            "\n\n⚠️ 收口体检：项目素材夹里还有 %d 个素材没被任何现行代码引用：%s"
                            "——若它们本应接进项目，请现在就接（HTML/JS 里用这些真实文件名引用、并真跑验收），"
                            "接完再向用户宣布完成；确属备用/废弃素材，请在汇报里如实向用户说明哪些没接、为什么。"
                            % (len(orphans), "、".join("assets/" + f for f in orphans[:6]))
                        )
            except Exception:  # noqa: BLE001 收口体检失败不连累打卡
                pass
        return "第 %d 步已标记为 %s。%s%s" % (idx, action, order_note, close_note)
    return "错误：action 必须是 set（挂出计划）或 doing/done/failed/skip（更新某一步）。"


def coding_plan_event(name, arguments):
    """若是 coding_plan 调用且动作合法，返回当前计划快照（供循环发 coding_plan 事件给前端渲染步骤卡）。"""
    if name != "coding_plan":
        return None
    if isinstance(arguments, str):
        try:
            arguments = json.loads(arguments or "{}")
        except json.JSONDecodeError:
            return None
    if not isinstance(arguments, dict):
        return None
    action = (arguments.get("action") or "").strip().lower()
    if action not in ("set", "doing", "done", "failed", "skip"):
        return None
    _plan_load_once()  # 跨作业续做：事件也先把存档读回来（避免新进程首回合发空快照盖住旧计划）
    if not _tools._CODING_PLAN:
        return None
    # set_at 随快照带出（黑盒 OA-20260819-01）：运行收尾时后端补落 ended_at，前端用「set_at→ended_at」
    #   把计划总耗时**冻结**显示——两端都是持久化终态，刷新/切换会话后不回退、不再计时。
    ev = {"steps": [dict(s) for s in _tools._CODING_PLAN], "kind": _tools._PLAN_KIND}  # kind 给前端：办公计划卡不触发「中途补充」等编程专属交互
    if _tools._PLAN_SET_AT:
        ev["set_at"] = _tools._PLAN_SET_AT
    # 验证条只说真话（2026-09-24 自检 U01：计划才走到第 1 步、读了份原始资料，步骤卡就亮「已读回成品逐份核对（通过）」）：
    #   办公计划＝校验步真标完成（那道闸已认过读回证据）才出，并写明核对了哪几份；
    #   编程计划＝只认计划挂出之后跑的命令，且要么校验步已标完成、要么这条命令本身就是测试/构建/类型检查——
    #   不再把计划挂出前的老命令、或半路的 git status 之类挂成「验证：…（通过）」。浏览器验收同样只认计划挂出之后。
    _vdone = _verify_step_done()
    _cmd = _tools._LAST_RAN_CMD
    if _tools._PLAN_KIND == "office":
        if _vdone and float(_tools._LAST_OUTPUT_CHECK.get("at") or 0) >= _tools._PLAN_SET_AT > 0:  # 办公验证证据：读回过本计划期间的成品
            ev["verify"] = {"cmd": _checked_label(), "ok": True}
    elif _cmd and float(_cmd.get("at") or 0) >= _tools._PLAN_SET_AT and (_vdone or _verify_like_cmd(_cmd.get("cmd"))):
        ev["verify"] = {"cmd": _cmd.get("cmd", ""), "ok": _cmd.get("code") == 0}  # 前端在步骤卡上显示「验证：xxx 命令（通过/失败）」
    elif float(_tools._LAST_BROWSER_VERIFY.get("at") or 0) >= _tools._PLAN_SET_AT > 0:  # 二十八轮：浏览器验收证据（HTML 项目真开网页验收）也带出
        ev["verify"] = {"cmd": "浏览器打开 " + (_tools._LAST_BROWSER_VERIFY.get("url") or ""), "ok": True}
    # ① 完成总结卡（用户 2026-07-31）：全部步骤有终态（done/failed/skip）且有真完成的 → 带总结快照，
    #    前端在计划卡底部出一行收口「✅ 完成 N/M 步 · 改动 X 个文件 · 验证：通过/未跑」——不用翻卡片找结论。
    if _tools._CODING_PLAN and all(s["status"] in ("done", "failed", "skip") for s in _tools._CODING_PLAN):
        done_ct = sum(1 for s in _tools._CODING_PLAN if s["status"] == "done")
        if done_ct:
            ev["summary"] = {
                "total": len(_tools._CODING_PLAN),
                "done": done_ct,
                "failed": sum(1 for s in _tools._CODING_PLAN if s["status"] == "failed"),
                "files": [dict(f) for f in _tools._FILES_CHANGED_TURN],
                "media": len(_tools._MEDIA_MADE_TURN),  # ③ 本轮真生成的媒体素材数（总结卡显示「生成素材 N 个」）
                "mediaByKind": _media_by_kind(),  # ② 分类计数（总结卡显示「素材：图 2 · 音 1」）
                "checkup": _coding_checkup(),  # ② 完成体检报告（本轮改过的 JS/PY/HTML 统一过一遍语法+引用）
            }
    return ev


# 扫代码认素材引用时不下钻的目录（2026-09-23）：依赖 / 构建产物 / 缓存——node_modules 里上万个 js 全读进来又慢又吃内存
#   （测试里量到过 9GB），那里的代码也不是「现在接着」的项目代码；加上系统文件夹与点开头的目录。
_CODE_SCAN_SKIP_DIRS = frozenset({"node_modules", "bower_components", "dist", "build", "__pycache__", "venv",
                                  "AppData", "$Recycle.Bin", "System Volume Information"})
_CODE_SCAN_MAX_FILES = 20000  # 素材点名是提醒：代码文件多到这个数还没核完就不点名（宁可不催，不误报）


def _code_scan_skip(d):
    return d.startswith(".") or d in fsafety.SYSTEM_DIRS or d in _CODE_SCAN_SKIP_DIRS


def _unreferenced_project_assets(root, fresh_only=True):
    """项目 assets/ 里「没被任何现行代码引用」的素材文件名（按名排序）。
    两道防线细节（用户 2026-08-02）：①扫代码时跳过「版本备份」——旧版本引过 ≠ 现在接着，
    被备份掩盖会漏报孤儿；②素材只认媒体扩展名。
    fresh_only=True 只看近 30 分钟生成的（常规收口：本轮该接的）；False 全量存量扫描
    （接入类任务收口：上几轮生成、一直没接进去的存量素材也点名）。逐项容错、失败返回 []。"""
    out = []
    try:
        import os as _os
        import time as _t5

        adir = _os.path.join(root, "assets")
        if not _os.path.isdir(adir):
            return out
        # 三十二轮·分类落盘（立绘/背景/音频 子夹）：递归收编素材；引用判定认三种写法——
        #   basename（sprite-01.png）、子路径（立绘/sprite-01.png）、全引用（assets/立绘/sprite-01.png）。
        #   2026-09-23：先列素材（小），再逐个代码文件核对、全部找到就收工——此前把整个项目的代码全文攒进内存再比。
        for dirpath, dirs, files in _os.walk(adir):
            # 素材夹里的「版本备份」是换掉的旧素材，不是等着接线的新素材（2026-09-23：重新生成一张就会被催着把备份接进代码）
            dirs[:] = [d for d in dirs if not d.startswith(".") and d not in fsafety.SYSTEM_DIRS]
            for fn in sorted(files):
                fp = _os.path.join(dirpath, fn)
                try:
                    if not _os.path.isfile(fp):
                        continue
                    if fresh_only and _t5.time() - _os.path.getmtime(fp) > 1800:
                        continue
                except OSError:
                    continue
                if not fn.lower().endswith(_tools._MEDIA_EXTS):
                    continue
                rel = _os.path.relpath(fp, adir).replace(_os.sep, "/")
                out.append(rel)
        if not out:
            return out
        pending = {rel: (rel.rsplit("/", 1)[-1], rel, "assets/" + rel) for rel in out}
        scanned = 0
        for dirpath, dirs, files in _os.walk(root):
            # 旧版本 / 删掉的代码 / 任务记录里的计划存档都不算「现在接着」（计划存档是 .json、里面常写着素材名）；依赖与构建目录不下钻
            dirs[:] = [d for d in dirs if not _code_scan_skip(d)]
            for fn in files:
                if not fn.lower().endswith(_tools._CODE_REF_EXTS):
                    continue
                scanned += 1
                if scanned > _CODE_SCAN_MAX_FILES:
                    return []  # 项目太大、核不完：不点名（这是提醒，宁可不催也不误报）
                try:
                    with open(_os.path.join(dirpath, fn), "r", encoding="utf-8", errors="replace") as fh:
                        text = fh.read()
                except Exception:  # noqa: BLE001
                    continue
                for rel in [r for r, keys in pending.items() if any(k in text for k in keys)]:
                    del pending[rel]
                if not pending:
                    return []
        out = list(pending)
    except Exception:  # noqa: BLE001
        pass
    return sorted(out)


def _referenced_in_project(full_r, max_hits=8):
    """三十四轮·删「仍被引用」文件闸的探针（用户 2026-08-03 真机：两个 SVG 仍被 game.js 引用就被删了、
    代码当场断链）：该文件是否仍被项目现行代码引用（按 basename 子串匹配，跳过 版本备份/回收站、
    它自己不算）——返回引用它的文件相对路径列表；项目根未知/不在项目里/无引用 → []（不拦）。只读、逐项容错。"""
    hits = []
    try:
        import os as _os

        root = _tools._project_root()
        if not root:
            return hits
        # 两侧都 realpath 归一再比（2026-09-14·远端 runner 实证）：Windows 的 8.3 短名别名
        #   （runneradmin→RUNNER~1）会让「项目根是调用方给的短名、目标文件是 resolve 出来的长名」
        #   startswith 永不命中——引用闸被短名路径**无声绕过**（真删了仍被引用的文件）。
        fr = _os.path.normcase(_os.path.realpath(str(full_r)))
        rt = _os.path.normcase(_os.path.realpath(root))
        try:
            if _os.path.commonpath([fr, rt]) != rt:
                return hits  # 不在项目目录里（避免 app 与 app_backup 前缀误命中）
        except ValueError:
            return hits  # 跨盘符 → 不在项目里
        base = _os.path.basename(str(full_r))
        for dirpath, dirs, files in _os.walk(root):
            dirs[:] = [d for d in dirs if not _code_scan_skip(d)]  # 版本备份 / 回收站 / 依赖与构建目录都不算现行代码
            for fn in files:
                if not fn.lower().endswith(_tools._CODE_REF_EXTS):
                    continue
                fp = _os.path.join(dirpath, fn)
                if _os.path.normcase(_os.path.normpath(fp)) == fr:
                    continue
                try:
                    with open(fp, "r", encoding="utf-8", errors="replace") as fh:
                        if base in fh.read():
                            hits.append(_os.path.relpath(fp, root))
                except Exception:  # noqa: BLE001
                    pass
            if len(hits) >= max_hits:
                break
    except Exception:  # noqa: BLE001
        pass
    return hits


def _coding_checkup():
    """完成体检报告（用户 2026-07-31 继续优化「写入即验」家族②）：计划收工时把本轮改过的
    .js/.ts/.py/.html 统一过一遍——JS/TS/PY 走语法自检、HTML 走引用体检，返回
    {ok, issues:[{file, problem}≤6]}；没有问题 → {ok: True, issues: []}。逐项容错（单项失败不连累整份）。"""
    issues = []
    for f in _tools._FILES_CHANGED_TURN:
        path = (f.get("path") or "").strip()
        if not path:
            continue
        try:
            full = fsafety.resolve_in_root(path)
            if not full.is_file():
                continue
            low = str(full).lower()
            if low.endswith((".js", ".ts", ".mjs", ".cjs", ".jsx", ".tsx", ".py")):
                note = _tools._syntax_check_note(full)
                if note:
                    issues.append({"file": path[:160], "problem": note.strip()[:200]})
                if not low.endswith(".py"):
                    # 三十五轮·JS 引用体检（断引用全在 game.js 字符串里·HTML 体检看不见）：语法+引用双查
                    miss = _tools._js_missing_refs(full, full.read_text(encoding="utf-8", errors="replace"))
                    if miss:
                        issues.append({"file": path[:160], "problem": "引用了不存在的本地文件：" + _tools._miss_with_hints(miss[:3])})
            elif low.endswith((".html", ".htm")):
                miss = _tools._html_missing_refs(full, full.read_text(encoding="utf-8", errors="replace"))
                if miss:
                    issues.append({"file": path[:160], "problem": "引用了不存在的本地文件：" + _tools._miss_with_hints(miss[:3])})
            elif low.endswith((".css", ".scss", ".less")):
                # 三十六轮·CSS 引用体检（style.css 的 url(assets/…) 一样会断，全类型收口）
                miss = _tools._css_missing_refs(full, full.read_text(encoding="utf-8", errors="replace"))
                if miss:
                    issues.append({"file": path[:160], "problem": "引用了不存在的本地文件：" + _tools._miss_with_hints(miss[:3])})
        except Exception:  # noqa: BLE001 单项体检失败不连累整份报告
            continue
        if len(issues) >= 6:
            break
    # ★ 孤儿素材检查（用户 2026-08-01 真机「素材生成了却没接进游戏」）：项目 assets/ 里近 30 分钟生成的
    #   素材，若没被任何代码引用 → 点名「生成了没接进项目」（与裂图不同：这是「为做而做」没接线）。
    try:
        root = _tools._project_root()
        if root:
            for fn in _unreferenced_project_assets(root, fresh_only=True):
                issues.append({"file": "assets/" + fn, "problem": "孤儿素材：生成了却没被任何代码引用（请把它接进项目——HTML/JS 里引用并真跑验收）"})
                if len(issues) >= 6:
                    break
    except Exception:  # noqa: BLE001 检查失败不连累报告
        pass
    return {"ok": not issues, "issues": issues}


def record_changed_file(path, op, at=None):
    """同路径保留首次登记顺序和时间、最后一次操作。不要按大小写折叠 Linux 路径。"""
    for item in _tools._FILES_CHANGED_TURN:
        if item["path"] == path:
            item["op"] = op
            if at is not None:
                item.setdefault("at", at)
            return
    item = {"path": path, "op": op}
    if at is not None:
        item["at"] = at
    _tools._FILES_CHANGED_TURN.append(item)


def files_changed_event(name, arguments):
    """改/写/复制/删除文件的调用 → {path, op, backup?}（编程模式可见化：改了哪些文件用户看得见·有备份可一键还原）。"""
    _OPS = {
        "write_file": "write", "edit_file": "edit", "copy_file": "copy",
        "delete_file": "delete", "send_file": "send",
        "edit_document": "edit",  # 改 Word / Excel / PPT 也进改动卡（有备份就能一键还原·2026-09-27 本机自检 F-10）
    }
    op = _OPS.get(name)
    if not op:
        return None
    if isinstance(arguments, str):
        try:
            arguments = json.loads(arguments or "{}")
        except json.JSONDecodeError:
            arguments = {}
    if not isinstance(arguments, dict):
        return None
    path = (arguments.get("path") or arguments.get("dst") or arguments.get("dest") or arguments.get("target") or "").strip()
    if not path:
        return None
    import time as _tf

    out = {"path": path[:300], "op": op, "at": _tf.time()}  # 改动时间线（用户 2026-08-01）：总览按时间排
    # 覆盖类操作（write/edit/copy 覆盖了已存在文件）→ 探测同目录的「.覆盖前备份」是否在（edit_file/write_file/copy_file
    #   都按这条铁律自动留了）。在 → 给前端 backup 字段（用户点「还原」可调后端把备份恢复回去）。
    #   files_changed_event 在工具执行**之后**被调（agent.py 在 run_tool 完成后 emit），故此刻备份已写盘、能探到。
    if op in ("write", "edit", "copy"):
        try:
            full = fsafety.resolve_in_root(path)
            # 备份统一在「版本备份」子夹（2026-07-31 起）；旧扁平位置（同目录散放）兜底兼容——老备份也找得到、可还原
            bak = _backup_path(full)
            if not bak.exists():
                bak = _legacy_backup_path(full)
            if bak.exists():
                out["backup"] = str(bak)[:300]
                # 三代备份链（用户 2026-07-31）：更早一代在 → 一并带出（总览里可「还原到更早一版」）
                bak1 = bak.with_name(bak.name + ".1")
                if bak1.exists():
                    out["backup2"] = str(bak1)[:300]
        except Exception:  # noqa: BLE001 探测失败不影响事件本身（顶多没 backup 字段）
            pass
    record_changed_file(out["path"], op, out["at"])
    _tools._progress_flush()  # 二十五轮：改动落账 → 进展档案同步更新（根目录「项目进展.md」永远是最新的）
    return out


def tool_parse_video_link(args):
    """分析短视频内容：有真链接(v.douyin.com 等)且本地转写引擎在跑时，**下载视频→本地逐字转写**拿到真内容；
    否则退回平台直出标题/文案 + 如实说明（口令无链接→引导复制链接；引擎没起→提示启动）。全通道一致；只读。
    绝不让模型卡住或用网页搜索冒充视频内容。"""
    link = (args.get("link") or args.get("url") or args.get("text") or "").strip()
    if not link:
        return "错误：没给链接。请把用户消息里的视频分享文案/链接原样放进 link 再调用。"
    try:
        from . import videotranscribe

        vt = videotranscribe.transcribe_link(link)
    except Exception as e:  # noqa: BLE001 —— 任何异常都兜住，转 web_search 兜底
        return ("解析/转写视频链接时出错：%s。改用 web_search 搜该视频的标题/关键词来分析，"
                "并诚实告知用户这是基于公开资料、非逐字字幕。" % e)
    title = (vt.get("title") or "").strip()
    author = (vt.get("author") or "").strip()
    head = []
    if author:
        head.append("作者：%s" % author)
    if title:
        head.append("视频标题/文案：%s" % title)
    cap = "\n".join(head) if head else "（未取到文案）"

    if vt.get("ok"):
        # 真·逐字转写成功（下载视频 → 本地 ASR）——这才是视频真内容，全通道一致拿到。
        return ("已**逐字转写**该视频的真实内容（下载视频 → 本地转写，是逐字稿、不是猜的）：\n"
                + ((cap + "\n\n") if (author or title) else "")
                + "【视频逐字内容】\n" + vt.get("transcript", "")
                + "\n\n请据此分析/总结视频真正讲了什么；用户要做成 Word/PPT/总结等就按要求生成。"
                "（注：逐字内容来自语音识别，可能有个别同音字、或英文术语被听成相近词的误差"
                "——理解和整理时请结合视频标题/上下文与常识**自行校正**，别把明显的错字原样照搬给用户。）")

    reason = vt.get("reason")
    if reason == "no_link":
        # 口令分享：没链接、下载不到视频 → 如实引导用「复制链接」，绝不拿网页搜索冒充。
        return ("这是抖音/快手的「口令」式分享——含「复制打开抖音/快手」+一串暗号，但**没有 v.douyin.com / v.kuaishou.com 链接**，"
                "下载不到视频、没法逐字转写。从分享文案里只能看到这点（可能被平台截断）：\n" + cap +
                "\n\n⚠️ 请**如实、简短**告诉用户：这条是口令分享、没带链接，没法真正提取完整视频内容；"
                "要真正逐字提取，请在抖音/快手点【分享 → 复制链接】，把 https://v.douyin.com/… 开头的链接发我。"
                "**绝对不要**用 web_search 的网页报道冒充视频内容、也不要凭标题编造视频细节。")
    if reason == "resolve_failed":
        # 用户给了链接、但解析不出可下载视频（删了/限区/需登录/平台改版）——别误说成"口令没带链接"。
        return ("这个视频链接没能解析出可下载的视频（视频可能已删除、设了区域/登录限制，或平台改版了）。目前只能看到这点信息：\n" + cap +
                "\n\n⚠️ 请**如实**告诉用户：这条链接打不开/解析不了，没法逐字提取——可让用户确认链接是否有效、或换一条重发；"
                "需要的话用 web_search 按「作者＋关键词」补充背景。**不要凭标题编造视频里的内容。**")
    if reason == "asr_down":
        # 解析到真链接、但本地转写引擎没运行。
        return ("已解析到视频真链接，但**本地转写引擎(本地多模态)没在运行**，没法把视频逐字转写出来。已知信息：\n" + cap +
                "\n\n⚠️ 请如实告诉用户：视频找到了，但本地转写引擎没启动、暂时只能看到标题；"
                + platforminfo.pick("请启动本地多模态引擎（双击「本地多模态\\一键启动多模态引擎.cmd」，或重启主程序——已设为开机自动拉起）后再发一次。",
                                    "请确认听写这个可选组件已经装好、本地多模态引擎正在运行，再发一次。") +
                "**不要**用 web_search 网页报道冒充视频内容。")
    # download_fail / ffmpeg_fail / empty / exception → 退回平台直出标题/文案。
    return ("没能下载并逐字转写该视频（%s）。以下是平台直出的**标题/文案摘要**（不是逐字稿）：\n" % (vt.get("error") or "未知原因")
            + cap +
            "\n\n请据此分析；可再 web_search 同主题资料补充，并诚实标注这是基于视频文案与公开资料、非逐字稿。")


def set_user_format_hint(fmt, quote="") -> None:
    """注入用户当前明确要的文件格式（由 cli 从最新用户消息识别）；非法/空＝用户没明确指定、不强制。
    quote＝命中的那句原话（强制纠正时回执原样引用，模型当场核对得了）；每轮重设，上一轮「模型坚持过的格式」一并清掉。"""

    _tools._USER_FORMAT_HINT = fmt if fmt in ("pptx", "docx", "xlsx", "pdf") else None
    _tools._USER_FORMAT_HINT_NOTE = {"quote": str(quote or "") if _tools._USER_FORMAT_HINT else "", "corrected_from": set()}


def set_delivery_preference(pref) -> None:
    """注入本轮生效的「交付偏好」（T127·由 cli_chat 从 payload.memory 的【交付偏好】行解析，见 prompt.parse_delivery_preference）。

    pref＝{"format": "docx|pdf|pptx|xlsx", "location": "desktop|folder|download", "first": bool} 或 None（没偏好＝零回归）。
    只作**默认值**：用户当轮明说的格式（_USER_FORMAT_HINT）永远压过它。脏值/缺格式一律归 None（绝不落半截偏好）。
    """

    _tools._DELIVERY_PREF = pref if isinstance(pref, dict) and pref.get("format") in ("docx", "pdf", "pptx", "xlsx") else None


def delivery_preference():
    """读本轮交付偏好（None＝没有）。doctools / agentdraft 经此一处读，绝不各存一份。"""

    return _tools._DELIVERY_PREF


# 只认真在「要」的说法（2026-09-27 云端 + 本机两份自检 F-01：自检提示词第三节一句「出 PDF 时标题尾部的格式词被去掉」
#   被认成「用户要 PDF」，Word / Excel / PPT / md 全被强改成了 PDF，子代理没传交付格式也按 PDF 出了成品）：
#   · 长消息（规程、清单、贴进来的材料）只看开头和结尾各 _FMT_EDGE 字——要什么格式几乎都写在这两处，中间多是说明和材料；
#   · 前面紧挨着否定、举例、「没」的不算（「别做成 PDF」「比如做成 PPT 那种」「还没出 PDF」）；
#   · 引号、书名号里的不算（「导出 PDF」按钮、“做成 PPT”这句话——说的是这几个字，不是要这个格式）。
_FMT_LONG_MSG = 1200
_FMT_EDGE = 500
_FMT_NOT_BEFORE = re.compile(r"(?:不|别|没|勿|莫|无需|避免|禁止|比如|例如|譬如|如|像)\s*(?:再|要|用|必|需要?|是|能|会)?\s*$")
_FMT_QUOTE_PAIRS = (("「", "」"), ("『", "』"), ("“", "”"), ("《", "》"), ('"', '"'), ("`", "`"))


def _fmt_quoted(seg, pos):
    """pos 是否落在一对引号 / 书名号里（后面还有对应的收尾符才算）。"""
    for op, cl in _FMT_QUOTE_PAIRS:
        if op == cl:
            if seg.count(op, 0, pos) % 2 == 1 and cl in seg[pos:]:
                return True
            continue
        o = seg.rfind(op, 0, pos)
        if o != -1 and seg.find(cl, o + 1, pos) == -1 and cl in seg[pos:]:
            return True
    return False


def detect_user_format_hint(text):
    """同 detect_user_format_hint_ex，只回格式（None＝不强制）。"""
    return detect_user_format_hint_ex(text)[0]


def detect_user_format_hint_ex(text):
    """从用户原话识别「明确要的文件格式」——**单一格式才作权威；混合批量/没明确 → None 不强制**。
    回 (格式或 None, 命中的那句原话)；原话给强制纠正的回执引用。
    只认**指令性说法**（做成/转成/导出/生成/出/要/做/整理成 + 格式名），**不认内容条目里出现的格式名**——
    用户 2026-08-03 真机坑：「每一个表格做成excel，不是表格的做成word文档」的任务清单里有
    「参观接待PPT」一项，旧逻辑全文搜到 ppt 就把 34 个文件全强制成 pptx（表格全做成了 PPT）。
    同一消息里要多种格式（excel+word 混合批量）→ None：由模型逐件选，绝不按一种格式强压全部。"""
    import re as _re

    if not text:
        return None, ""
    verb = r"(?:做成|转成|转为|导出|生成|整理成|出|要|做)"
    pats = [
        ("pdf", verb + r"\s*(?:个|一份|一套|些|本|张|几)?\s*pdf|幻灯版\s*pdf"),
        ("pptx", verb + r"\s*(?:个|一份|一套|些|本|张|几)?\s*(?:ppt|pptx|演示文稿|幻灯片)"),
        ("xlsx", verb + r"\s*(?:个|一份|一套|些|本|张|几)?\s*(?:excel|xlsx|电子表格)"),
        ("docx", verb + r"\s*(?:个|一份|一套|些|本|张|几)?\s*(?:word|docx|文档)"),
    ]
    # 纯文本类（md / txt / json / yaml / csv·2026-09-25 自检 F-18）：**只用来撤销强制、自己从不强制**——
    #   「整理成文档，用 md 格式」这种说法里「文档」会被认成 Word，并出 md 之后就不再把模型选的 md 强改成 Word；
    #   单说「要 json」也不强制（写代码时常这么说，强制了反而会把别的文件改坏）。
    tverb = r"(?:做成|转成|转为|导出|生成|整理成|出|要|做|存成|存为|保存为|保存成|另存为|用|格式为|格式是|格式)"
    pats += [
        ("text", tverb + r"\s*(?:个|一份|一套|些|本|张|几)?\s*(?:md|markdown|txt|纯文本|json|yaml|yml|csv)(?![a-z])"),
    ]
    segs = [text] if len(text) <= _FMT_LONG_MSG else [text[:_FMT_EDGE], text[-_FMT_EDGE:]]
    found = {}
    for fmt, pat in pats:
        for seg in segs:
            for m in _re.finditer(pat, seg, _re.I):
                if _FMT_NOT_BEFORE.search(seg[max(0, m.start() - 6):m.start()]) or _fmt_quoted(seg, m.start()):
                    continue
                found[fmt] = _re.sub(r"\s+", " ", seg[max(0, m.start() - 10):m.end() + 10]).strip()
                break
            if fmt in found:
                break
    fmts = list(found)
    if len(fmts) == 1 and fmts[0] != "text":
        return fmts[0], found[fmts[0]]
    return None, ""
