# -*- coding: utf-8 -*-
"""线索抓取族（2026-08-23 从 tools.py 等价拆出·方案 4.10/7.7 第十五族）：
harvest（网页/线索抓取·整理成表格）+ video_comments（视频评论抓取）+ 手机号优先清单装配
（_leads_text_to_md_table：11 位 1[3-9] 手机号第一优先单独成列·座机/400/邮箱次要——用户定的口径）。
★ 状态口径：读文件开关 _ALLOW_FS_READ、行手机号判定 _row_mobile、任务状态 _JOB_HANDLE 等
  留 tools.py 一处（setter 与测试钉 tools.X 不变），族内经 `_t.`（from . import tools）运行期读写
  （global 声明按定型方法消灭：写＝_t.X 模块属性赋值·等效）。tools.py 尾部原样再导出。
"""
import os
import re

from . import tools as _t  # 运行期读 tools 的可变全局/共享函数（见模块 docstring）
from .net import close_http_error
from .procutil import internal_secret  # 系统内部令牌：引擎启动后只留在内存里（见 procutil.seal_internal_secrets）

# —— 固定表头（T124d）：线索表导出**每次列名/列序都一样**，销售打开 Excel 第一列永远是手机号。——
#    做法＝**只归一列名 + 只重排列序**，识别不出的原列一列不丢地跟在后面、相对顺序原样保留。
#    ★绝不按固定 6 列裁表：那会把用户/AI 现场加的联系人、职务、行业、规模、地址、备注等整列丢掉＝丢数据（铁律 0）。
#    别名表按「同义列归到同一个标准名」列；含糊的列名（「电话」「联系电话」——里头可能是手机也可能是座机）
#    **故意不收进来**：与其误标成「座机」，不如原名原样留着，反正干净的 11 位手机号已单独成列。
_LEAD_COL_ALIASES = {
    "手机": "手机", "手机号": "手机", "手机号码": "手机", "移动电话": "手机", "mobile": "手机",
    "公司": "公司", "公司名": "公司", "公司名称": "公司", "企业": "公司", "企业名称": "公司",
    "单位": "公司", "单位名称": "公司", "company": "公司",
    "座机": "座机", "固话": "座机", "固定电话": "座机", "总机": "座机", "landline": "座机",
    "邮箱": "邮箱", "电子邮箱": "邮箱", "email": "邮箱", "e-mail": "邮箱", "mail": "邮箱",
    "来源": "来源", "出处": "来源", "数据来源": "来源", "source": "来源",
    "时间": "时间", "日期": "时间", "查询时间": "时间", "更新时间": "时间", "date": "时间",
}
_LEAD_COL_ORDER = ["手机", "公司", "座机", "邮箱", "来源", "时间"]


def _fix_lead_columns(header, data_rows):
    """列序归一：识别得出的线索列按 _LEAD_COL_ORDER 前置（手机永远第 1 列），未识别的原列原样跟在其后、顺序不变。
    **只重排 + 只改列名，绝不增删任何一格**——行数、列数、每格内容一字不动。
    同一标准名只认第一格（第二个「手机号」列保持原名原位参与"其余列"，免两列挤成一列覆盖掉数据）。"""
    canon, taken = [], set()
    for h in header:
        c = _LEAD_COL_ALIASES.get(str(h or "").strip().lower())
        if c and c not in taken:
            taken.add(c)
            canon.append(c)
        else:
            canon.append(None)
    order = [canon.index(c) for c in _LEAD_COL_ORDER if c in taken]
    rest = [i for i in range(len(header)) if i not in set(order)]
    idx = order + rest
    return [canon[i] or header[i] for i in idx], [[r[i] for i in idx] for r in data_rows]


def _leads_text_to_md_table(text: str, header_line: str = "") -> str:
    """采集仓里「每行一条线索·字段用 ｜ / | / Tab 分隔」的文本 → Markdown 表格串（喂给 markdown_to_xlsx 出真 Excel 表）。
    规则：第一行当表头；字段里若混了半角竖线 | 先替成「/」免得撑坏表格；空行跳过；只有一列也能成表（退化单列）。
    header_line：**分卷补表头用**——表头行只落在第 1 卷开头，第 2 卷起 finalize 拿到的 text 里**没有表头**；
      这时把第 1 卷那行表头经 header_line 传进来补到最前，否则本卷第一条**真线索**会被当成表头（列名变成一条真数据、
      那条还漏掉手机列、也不参与手机优先排序）。为空＝单卷 / 第 1 卷，照旧拿 text 第一行当表头；已在最前则不重复补（幂等）。
    纯函数、便于离线自验。"""
    lines = [ln.strip() for ln in (text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n") if ln.strip()]
    hl = (header_line or "").strip()
    if hl and (not lines or lines[0] != hl):
        lines = [hl] + lines
    if not lines:
        return ""
    # 选分隔符：优先全角 ｜，再 Tab，再半角 |（半角要够普遍才认，免把正文里偶发的 | 当成字段分隔）。
    if any("｜" in ln for ln in lines):
        delim = "｜"
    elif any("\t" in ln for ln in lines):
        delim = "\t"
    elif sum(1 for ln in lines if "|" in ln) >= max(1, len(lines) // 2):
        delim = "|"
    else:
        delim = None

    def _row_cells(ln):
        if not delim:
            return [ln.strip().replace("|", "/")]
        s = ln
        # 去掉整行首 / 尾的「边框」分隔符（markdown 风格 ｜…｜ / |…| 整行）——否则会切出首尾两个空格子、
        # 在 Excel 里凭空多出一个空白首列 / 尾列、还把每列数据整体错位一列（与 _split_table_row 去边框同口径）。
        if s.startswith(delim):
            s = s[len(delim):]
        if s.endswith(delim):
            s = s[: -len(delim)]
        return [c.strip().replace("|", "/") for c in s.split(delim)]

    rows = [_row_cells(ln) for ln in lines]
    ncol = max(len(r) for r in rows)
    rows = [r + [""] * (ncol - len(r)) for r in rows]
    # 手机优先（承㉞·用户定的线索第一优先）：先逐行抽出手机号，再做两件事——
    #  ① 含手机号的行稳定排到最前（销售打开 Excel 最上面就是能直接外呼/加微信的号；座机/总机/400/邮箱行按原序排其后）；
    #  ② **手机号单独成列**（用户明确要求）：只要有线索行带手机号，就在最前面加一列「手机」、把号抽出来单独放，
    #     销售可一键按这列筛选/外呼，不用从"联系方式"大白文字里抠。原有各列原样保留、一个字不动、一行都不丢；表头不参与排序。
    header, data_rows = rows[0], rows[1:]
    mobiles = [_t._row_mobile(r) for r in data_rows]
    paired = sorted(zip(data_rows, mobiles), key=lambda dm: 0 if dm[1] else 1)  # 稳定：组内原顺序不乱
    data_rows = [d for d, _ in paired]
    mobiles = [m for _, m in paired]
    if any(mobiles) and "手机" not in header:  # 已有「手机」列就不重复加；非线索表（无任何手机号）保持原结构
        header = ["手机"] + header
        data_rows = [[m] + d for d, m in zip(data_rows, mobiles)]
        ncol += 1
    # 固定表头（T124d）：同义列名归一 + 已识别列按固定序前置，其余原列一列不丢地跟在后面（详见 _fix_lead_columns）。
    _h2, _r2 = _fix_lead_columns(header, data_rows)
    if len(_h2) == ncol:  # 归一只重排不增删——列数万一对不上就原样不动：宁可这次不归一，绝不丢掉任何一列
        header, data_rows = _h2, _r2
    sep = "| " + " | ".join(["---"] * ncol) + " |"
    body = ["| " + " | ".join(r) + " |" for r in data_rows]
    return "\n".join(["| " + " | ".join(header) + " |", sep] + body)


# ── T126 浏览器取数「自动进采集仓」──
# 病根（用户 8 月 4 日真机）：browser collect/eval 抓回 200 条，模型只把其中十几条写进最后的表，中间那批**没进仓**，
# 断了 / 换回合就找不回来了。现在：只要当前有活动采集任务，取到的**列表型结果**先原样去重落仓（复用 HarvestStore.append），
# 再把「存了多少」写进回执尾。模型自己的 harvest append 那条路**一个字没动**（本函数只是多加一条保险）。
_AUTO_MIN_LINES_DEFAULT = 5          # 少于这么多非空行不入仓（一两行多半是导航 / 提示，不是列表数据）
_AUTO_MAX_LINE_CHARS_DEFAULT = 500   # 非空行**中位长度**超过它＝整块 JSON / 长正文，不是行式列表：
#   直接入仓会让 finalize 出的 Word/Excel 变成 JSON 垃圾（成品质量倒退）。这类交模型解析成行后自己 append——
#   **手动 append 那条路一个字没动、能力不减**；两个门槛都可用环境变量往上调（只上不下、绝不夹死）。


def _env_int(name, default):
    """读一个正整数环境变量；没填 / 填了垃圾 / 填了非正数一律退默认（绝不因为一个环境变量把能力夹没）。"""
    try:
        v = int((os.environ.get(name) or "").strip() or 0)
    except Exception:  # noqa: BLE001
        v = 0
    return v if v > 0 else default


def _auto_append_eligible(text):
    """这批文字该不该自动入仓（纯函数·便于离线钉死）。返回 True/False。"""
    if (os.environ.get("OWLAGENT_HARVEST_AUTOAPPEND") or "").strip() == "0":
        return False  # 总闸（默认开）：真机遇到不想自动入仓的场景可一键关，绝不需要改代码
    lines = [ln.strip() for ln in str(text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n") if ln.strip()]
    if len(lines) < _env_int("OWLAGENT_HARVEST_AUTOAPPEND_MIN_LINES", _AUTO_MIN_LINES_DEFAULT):
        return False
    lens = sorted(len(x) for x in lines)
    med = lens[len(lens) // 2]  # 中位长度：几行长正文混在一堆短行里不影响判定
    return med <= _env_int("OWLAGENT_HARVEST_AUTOAPPEND_MAX_LINE_CHARS", _AUTO_MAX_LINE_CHARS_DEFAULT)


def harvest_auto_append(text, post):
    """把浏览器取到的**全量**文字自动存进当前活动采集仓；返回追加到回执尾的一句话（不入仓＝空串）。

    post：调用方（browser.tool_browser）的 `_call("POST", "/harvest/append", payload)`——
      复用它已建好的内部令牌 + 直连 opener，**绝不在这里另起一套 HTTP**（一处真源）。
    失败一律吞成空串：自动入仓是加分项，绝不让它挡住本次取数结果（诚实收口：没存成就不说存了）。
    """
    task = (_t._HARVEST_ACTIVE.get("task") or "").strip()
    if not task or not _auto_append_eligible(text):
        return ""
    try:
        r = post({"task": task, "text": str(text or "")})
    except Exception as e:  # noqa: BLE001
        close_http_error(e)
        return ""
    if not isinstance(r, dict):
        return ""
    added = int(r.get("added") or 0)
    tl, tc = r.get("totalLines"), r.get("totalChars")
    if isinstance(tl, int):
        _t._HARVEST_ACTIVE["lines"] = tl
    if isinstance(tc, int):
        _t._HARVEST_ACTIVE["chars"] = tc
    if added > 0:
        _t._HARVEST_ACTIVE["auto_since_manual"] = int(_t._HARVEST_ACTIVE.get("auto_since_manual") or 0) + added
        return ("\n\n（已自动存入采集仓「%s」：本次 +%d 条，累计 %s 条 / 约 %s 字，已落盘不会丢。"
                "**这一批不用再手动 harvest append 一遍**，直接抓下一批即可。）" % (task, added, tl, tc))
    return ("\n\n（已自动核对采集仓「%s」：这批内容仓里都已有、未新增；累计 %s 条 / 约 %s 字。）" % (task, tl, tc))


def _md_data_rows(md):
    """Markdown 表的**数据行数**（去掉表头行与 --- 分隔行）；不是表就回 0。交付对账用同一把尺。"""
    lines = [ln for ln in str(md or "").split("\n") if ln.strip()]
    return max(0, len(lines) - 2) if len(lines) >= 2 else 0


def _finalize_recon(call, quote, task, text, md, curp, total, header_line):
    """finalize(format=excel) 的交付对账串（差多少如实报，**绝不拦交付**）。

    N（抓到）＝ 单卷时取采集仓 status 的 totalLines **扣掉表头那一行**（表头本身也是仓里存的一行·同一把尺）；
              分卷 / status 取不到 → 退回「本卷参与制表的数据行数」，另注仓内累计，绝不拿全仓数去和单卷比而虚报差额。
    M（表内）＝ _md_data_rows(md)。
    标注条件：M < N，或 |N-M| 超过 N 的 10%。标注时附临时工作台路径（每批原文都在，可逐批比对）。
    """
    src = [ln for ln in str(text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n") if ln.strip()]
    own_header = not (header_line or "").strip()  # 本卷自带表头（第 1 卷 / 单卷）→ 首行是表头，不算数据
    src_rows = max(0, len(src) - (1 if own_header else 0))
    m = _md_data_rows(md)
    store_lines, folder = 0, ""
    try:
        st = call("GET", "/status?task=" + quote(task))
        store_lines = int(st.get("totalLines") or 0)
        folder = str(st.get("folder") or "").strip()
    except Exception as e:  # noqa: BLE001 对账拿不到仓况就退回本卷口径——绝不因此让 finalize 失败
        close_http_error(e)
        store_lines, folder = 0, ""
    if total <= 1 and store_lines > 0:
        n = max(0, store_lines - (1 if own_header else 0))
        scope = ""
    else:
        n = src_rows
        scope = "（本卷第 %d/共 %d 卷%s）" % (curp, total, ("·仓内累计 %d 条" % store_lines) if store_lines else "")
    gap = n - m
    if m < n or abs(gap) * 10 > max(n, 1):
        tail = ("；临时工作台：%s（每抓一批的原文都在，可逐批比对差在哪）" % folder) if folder else ""
        return ("\n对账：抓到 %d 条 → 表内 %d 行%s·**差 %d 条**%s。请核对是不是有内容没进表，"
                "确认后再告诉用户。" % (n, m, scope, abs(gap), tail))
    return "\n对账：抓到 %d 条 → 表内 %d 行%s，一条不差。" % (n, m, scope)


# 采集仓「空批连击」计数（task → 连续 append 到 0 条新内容的次数）：治评论 / 长列表这条路的「原地打转」——
# 页面翻到底 / 卡住不再加载新内容时，AI 会一直往下滚、一直 append 0 条停不下来。按 task 记连续空批数：
# 第一次空批就给收尾指引、连着两批更笃定催 finalize；一有新内容进账立即清零。进程级（每轮对话重置）足够——
# 真正紧凑的空转就发生在同一轮内的连续 append；跨轮重置最多让措辞从「第一次空批」重新起，仍是正确的停车信号。


def tool_harvest(args):
    """篇18§6 长任务「采集仓」：抓评论 / 长列表这类**可能跑很久、上千万字**的活，把抓到的内容增量去重存到服务器
    （崩了 / 重启 / 断网都不丢）、记进度（断点续抓），最后**分卷汇总成 Word**（默认每卷≤100 万字）。按 task 分仓、同名续抓且自动去重。"""
    import os
    import json as _j
    import urllib.request as _u
    import urllib.error as _ue
    import base64 as _b64
    from urllib.parse import quote as _q
    action = (args.get("action") or "status").strip().lower()
    task = (args.get("task") or "").strip()
    if not task:
        return "请给这次采集起个任务名 task（如「抖音评论-某博主-某视频」），同名可续抓、自动去重。"
    if action in ("append", "status", "checkpoint"):
        # T126：记下「当前在抓哪个仓」——browser 的 collect/eval/capture_read 据它自动落仓（一处真源·就地改键）。
        if _t._HARVEST_ACTIVE.get("task") != task:
            _t._HARVEST_ACTIVE.update({"task": task, "auto_since_manual": 0, "lines": 0, "chars": 0, "note": ""})
    token = internal_secret()
    if not token:
        return "采集仓后端未就绪（缺内部令牌）。"
    base = "http://127.0.0.1:%s/api/browser/harvest" % os.environ.get("OWLAGENT_PORT", "8787")

    def _call(method, pathq, payload=None):
        data = _j.dumps(payload).encode("utf-8") if payload is not None else None
        req = _u.Request(base + pathq, data=data, method=method)
        req.add_header("X-OwlAgent-Internal", token)
        req.add_header("X-OwlAgent-Job", _t._JOB_ID or "")  # T105：这轮作业号——后端据它反查采集仓/浏览器归谁（公开模式按账号隔离）；本地模式后端不看
        if data is not None:
            req.add_header("Content-Type", "application/json")
        opener = _t.direct_opener()  # 同机直连、绕过代理（收口到 net.direct_opener·单一真源）
        with opener.open(req, timeout=120) as resp:
            return _j.loads(resp.read().decode("utf-8", "replace") or "{}")

    try:
        if action == "append":
            text = args.get("text") or ""
            if not str(text).strip():
                return "没有要存的内容（text 为空）。"
            r = _call("POST", "/append", {"task": task, "text": text})
            added = int(r.get("added") or 0)
            tl, tc = r.get("totalLines"), r.get("totalChars")
            # 评论 / 长列表这条路「原地打转」的下车道（用户 2026-07-15）：采集仓本就不会重复存同一条，但当**这一批一条新的都没有**
            #   （added==0：页面多半翻到底 / 卡住不再加载新评论）时，旧话术仍是「继续抓下一批」，会把 AI 一直推着往下滚、
            #   一直 append 0 条停不下来。现改成明确的收尾指引；连着两批都 0 条更笃定到底了、催它立刻 finalize。
            #   added>0（哪怕只 1 条新）＝仍有真进展，一字不改照旧鼓励继续、并清零空批连击（对既有 added>0 断言零回归）。
            if added > 0:
                _t._HARVEST_ACTIVE["auto_since_manual"] = 0
                _t._HARVEST_EMPTY_STREAK.pop(task, None)
                full = "已存入采集仓「%s」：本次新增 %s 条，累计 %s 条 / 约 %s 字（已落盘、断了也不丢）。继续抓下一批再 append 即可。" % (
                    task, added, tl, tc)
                chip = "已存 %s 条，累计 %s 条 / 约 %s 字" % (added, tl, tc)
            elif int(_t._HARVEST_ACTIVE.get("auto_since_manual") or 0) > 0:
                # T126：这批**刚被系统自动入仓收过**（所以现在一条新的都没有）——不是「页面抓到底了」，
                # 绝不能触发上面那条空批下车道去催 finalize（那会把 200 篇列表的长任务当场腰斩）。空批连击一并不计。
                # 判据说明：真的「页面翻到底」时自动入仓这条路同样一条新的都收不到 → auto_since_manual == 0 →
                # 既有下车道原样触发，**零回归**；极端情况最多把下车道推迟一批，下一批空批照旧命中。
                _auto_n = int(_t._HARVEST_ACTIVE.get("auto_since_manual") or 0)
                _t._HARVEST_ACTIVE["auto_since_manual"] = 0
                _t._HARVEST_EMPTY_STREAK.pop(task, None)
                full = ("这一批系统**已经自动存进采集仓**了（自动入仓新增 %d 条，累计 %s 条 / 约 %s 字，已落盘不会丢），"
                        "所以这次手动 append 显示 0 条新内容——**不是抓到底了**。继续抓下一批即可。" % (_auto_n, tl, tc))
                chip = "已自动存 %d 条，累计 %s 条 / 约 %s 字" % (_auto_n, tl, tc)
            else:
                streak = _t._HARVEST_EMPTY_STREAK.get(task, 0) + 1
                _t._HARVEST_EMPTY_STREAK[task] = streak
                if streak >= 2:
                    full = ("这一批仍是 0 条新内容（已**连续 %d 批**一条新的都没有），累计 %s 条 / 约 %s 字。基本可以确定这个视频 / 页面的"
                            "评论已经**抓到底了**、或页面不再加载新内容——请**立刻停止往下滚**，用 action=finalize 把采集仓汇总成 Word（或表格）"
                            "收尾，别再对着同一批重复抓了。" % (streak, tl, tc))
                else:
                    full = ("这一批 append 的内容**之前全都收过了**（新增 0 条，累计 %s 条 / 约 %s 字）——多半是页面已经翻到底、"
                            "或没再加载出新内容。别再对着同一批重复抓：可再滚一次确认下方是否还有没加载出来的；若仍是 0 条新内容，"
                            "就用 action=finalize 汇总收尾，或换个入口 / 换个视频找新内容。" % (tl, tc))
                # 气泡也如实反映「这批没新的」，别让用户看着「已存 0 条」以为卡住了。
                chip = "这批没有新内容（累计 %s 条 / 约 %s 字）" % (tl, tc)
            return {"text": full, "side": {"display": chip}}
        if action == "status":
            r = _call("GET", "/status?task=" + _q(task))
            # T126：同步进度快照给「回合到顶自动续轮」的 recap 用（新一回合一眼看到仓里已有多少、断点记到哪）
            _t._HARVEST_ACTIVE.update({"lines": r.get("totalLines") or 0, "chars": r.get("totalChars") or 0,
                                       "note": (r.get("checkpoint") or "")})
            cp = r.get("checkpoint") or "（无）"
            folder = (r.get("folder") or "").strip()
            msg = "采集仓「%s」：累计 %s 条 / 约 %s 字；上次记录的进度：%s。续抓时把没抓过的接着 append（已存的会自动去重、不重复）。" % (
                task, r.get("totalLines"), r.get("totalChars"), cp)
            if folder:
                msg += "\n临时工作台：%s（每抓一批新内容存成「批次-序号.md」、另有「进度.md」实时记录；finalize 汇总成 Word 收尾后会自动清空、释放磁盘）。" % folder
            return msg
        if action == "checkpoint":
            note = (args.get("note") or "").strip()
            _call("POST", "/checkpoint", {"task": task, "note": note})
            _t._HARVEST_ACTIVE["note"] = note  # T126：回合到顶的 recap 要摆这句进度
            return "已记录进度：%s" % (note or "(空)")
        if action == "finalize":
            try:
                part = int(args.get("part", 1))
            except Exception:
                part = 1
            try:
                maxc = int(args.get("max_chars", 1000000))
            except Exception:
                maxc = 1000000
            if maxc <= 0:
                maxc = 1000000
            r = _call("GET", "/chunk?task=%s&part=%d&max=%d" % (_q(task), part, maxc))
            text = r.get("text") or ""
            total = int(r.get("totalParts") or 1)
            curp = int(r.get("part") or 1)
            if not str(text).strip():
                return "采集仓「%s」还没有内容可汇总（先用 append 存一些）。" % task
            fname = (args.get("filename") or task).strip() or task
            title = fname if total <= 1 else ("%s（第%d卷·共%d卷）" % (fname, curp, total))
            fmt = (args.get("format") or "").strip().lower()
            want_excel = fmt in ("excel", "xlsx", "表", "表格", "spreadsheet", "sheet")
            if want_excel:
                # 线索类采集（每行一条·字段用 ｜ 分隔）→ 出真 Excel 表，销售可直接按列筛选 / 外呼，不用从大白文字里抠。
                from .docgen import markdown_to_xlsx
                # 分卷时表头只落在第 1 卷开头——第 2 卷起先把第 1 卷那行表头取回来补上，否则本卷第一条真线索会被
                # 当成表头（列名变成一条真数据、还漏掉它的手机列）。取不到就退回原样（至多该卷表头不准，绝不因此让汇总失败）。
                header_line = ""
                if curp > 1:
                    try:
                        _h = _call("GET", "/chunk?task=%s&part=1&max=%d" % (_q(task), maxc))
                        header_line = next((ln for ln in str(_h.get("text") or "").split("\n") if ln.strip()), "")
                    except Exception as e:
                        close_http_error(e)
                        header_line = ""
                md = _t._leads_text_to_md_table(text, header_line)
                data = markdown_to_xlsx(title, md)
                # T126 交付对账：「仓里抓到多少」与「表里真出多少行」摆在一起，差多少如实报——
                # **只报数、永不拦交付**（文件永远照出：绝不把本来能做到的事换成「做不到 + 一句提示」）。
                recon = _finalize_recon(_call, _q, task, text, md, curp, total, header_line)
                _XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                file_ev = {"name": title, "mime": _XLSX, "ext": "xlsx", "b64": _b64.b64encode(data).decode("ascii")}
            else:
                recon = ""  # Word 卷不做行数对账（评论 / 长文本没有「表内几行」这把尺）——回执逐字节零回归
                from .docgen import markdown_to_docx
                # 采集仓里是抓来的评论 / 长列表「大白文字」——按纯文本原样落段、不解析 Markdown，
                # 免得评论里的 * # | ` > - 等被误当排版语法（轻则吃掉字符、重则整行被劫持成标题/表格），整份 Word 走形。
                data = markdown_to_docx(title, text, plain=True)
                _DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                file_ev = {"name": title, "mime": _DOCX, "ext": "docx", "b64": _b64.b64encode(data).decode("ascii")}
            if total > curp:
                tip = "已生成第 %d 卷（共 %d 卷、每卷≤%d字）。**还有 %d 卷**——请把 part 设为 %d 再调一次 finalize 出下一卷，直到全部出完。" % (
                    curp, total, maxc, total - curp, curp + 1)
            else:
                tip = "已生成第 %d 卷（共 %d 卷）——全部汇总完毕。" % (curp, total)
                # 收尾（最后一卷已出成 Word）：删掉这个任务的临时工作台文件夹、释放磁盘（用户 2026-07-15）。
                # 下载卡片此时已备好，raw 抓取件是可丢的中间产物；清理走 best-effort，删不掉绝不影响这份 Word 的下载。
                try:
                    cr = _call("POST", "/cleanup", {"task": task})
                    if cr.get("removed"):
                        tip += "（这次抓取的临时文件夹已自动清空、释放磁盘。）"
                except Exception as e:
                    close_http_error(e)
                _t._HARVEST_EMPTY_STREAK.pop(task, None)  # 收尾即清掉这个任务的空批连击计数
                if _t._HARVEST_ACTIVE.get("task") == task:  # T126：末卷出完＝这个仓收工，别再往它自动落仓
                    _t._HARVEST_ACTIVE.update({"task": "", "auto_since_manual": 0, "lines": 0, "chars": 0, "note": ""})
            # 气泡只摆干净的卷次进度（tip），"已给下载卡片、别重复贴"那句只喂模型、不摆给用户。
            # 对账行属于「给模型核对」的信息（一串数字对用户没意义）→ 只并进 text，**不并进 display**。
            return {"text": tip + recon + "（已给用户下载卡片，无需把内容重复贴出来。）", "side": {"file": file_ev, "display": tip}}
        return "不支持的动作「%s」。可用：append（存内容）/ status（看进度）/ checkpoint（记进度）/ finalize（汇总成 Word，一次一卷）。" % action
    except _ue.HTTPError as e:
        close_http_error(e)
        return "采集仓操作失败（HTTP %s）。" % e.code
    except Exception as e:
        return "采集仓操作失败：%s" % e


def tool_video_comments(args):
    """抖音博主「全部视频的全部评论」确定性抓取（用户 2026-07-21：旧的逐屏驱动又慢又漏又重——
    「先让浏览器把所有要抓取的视频和评论的接口拿到，然后像批量整理知识库一样，
      把每个视频下面的评论保存为 markdown 文件，最后再把所有视频评论的 markdown 文档整理在一起」）。
    本工具只做**编排与汇总成 Word**：抓取本体在后端确定性抓取器（抓包摸清接口 → 页面同源 fetch 按游标翻完
    全部视频→逐视频全部评论含二级回复 → 按评论 id 去重 → 逐视频落 markdown → 汇总 md），经 /api/browser/dycrawl
    NDJSON 逐行播报；这里收齐后把「全部评论汇总.md」转成 Word 存进目标目录、并给用户下载卡片。
    入参：home_url（博主主页链接·必需）、dest_dir（保存目录·必需·本机任意位置）、max_videos（可选·只抓前 N 个）。
    断点续抓：已落过的视频自动跳过（重复跑绝不重复抓）；失败段不连累整条（如实报哪些视频没抓成）。"""
    import os
    import json as _j
    import urllib.request as _u
    import base64 as _b64

    home_url = (args.get("home_url") or args.get("url") or "").strip()
    dest_dir = (args.get("dest_dir") or args.get("dir") or args.get("save_dir") or "").strip()
    if not home_url:
        return "请给博主主页链接 home_url（如 https://www.douyin.com/user/xxxxx）。"
    if not re.match(r"^https?://", home_url, re.I):
        home_url = "https://" + home_url
    if not dest_dir:
        return "请给保存目录 dest_dir（评论 md 与汇总 Word 都落在那里）。"
    try:
        max_videos = int(args.get("max_videos") or 0)
    except Exception:
        max_videos = 0
    want_replies = args.get("replies") is True or str(args.get("replies") or "").strip().lower() in ("1", "true", "yes", "是")
    token = internal_secret()
    if not token:
        return "内置浏览器后端未就绪（缺内部令牌），暂时无法抓取；请提示用户改用右侧人工面板。"
    base = "http://127.0.0.1:%s/api/browser/dycrawl" % os.environ.get("OWLAGENT_PORT", "8787")
    payload = {"homeUrl": home_url, "destDir": dest_dir, "includeReplies": want_replies}
    if max_videos > 0:
        payload["maxVideos"] = max_videos
    req = _u.Request(base, data=_j.dumps(payload).encode("utf-8"), method="POST")
    req.add_header("X-OwlAgent-Internal", token)
    req.add_header("X-OwlAgent-Job", _t._JOB_ID or "")  # T105：这轮作业号——后端据它反查采集仓/浏览器归谁（公开模式按账号隔离）；本地模式后端不看
    req.add_header("Content-Type", "application/json")
    summary = None
    err = None
    last_stage = ""
    try:
        opener = _t.direct_opener()  # 同机直连、绕过代理（收口到 net.direct_opener·单一真源）
        with opener.open(req, timeout=3600) as resp:  # 大博主（几百视频）逐视频翻评论可能较久·给足一小时
            buf = b""
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        ev = _j.loads(line.decode("utf-8", "replace"))
                    except Exception:
                        continue
                    t = ev.get("type")
                    if t == "progress":
                        last_stage = str(ev.get("stage") or last_stage)
                        if last_stage:
                            _t._task_status(last_stage)  # 抓取进度实时滚进对话状态（大博主跑一阵·看得见它在动·绝不干等）
                    elif t == "done":
                        summary = ev.get("summary") or {}
                    elif t == "error":
                        err = str(ev.get("error") or "抓取失败")
    except Exception as e:
        close_http_error(e)
        if summary is None and err is None:  # 已经收到「完成」或「失败」再断线，以收到的为准
            return ("抓取中途连接中断：%s。**已抓到的不丢**——每个视频的评论都已即时落盘在「%s」里（断点续抓："
                "再调一次本工具会自动跳过已抓过的视频、只补没抓的）。" % (e, dest_dir))
    if err:
        return ("抓取没有完成：%s。%s" % (err, ("（已落盘的评论文件仍在「%s」·可再调一次续抓）" % dest_dir) if last_stage else ""))
    if not summary or not summary.get("ok"):
        return "抓取结束但没拿到结果——请再调一次本工具（断点续抓，已抓过的不重复）。"
    # 汇总成 Word：读「全部评论汇总.md」→ markdown_to_docx（plain=True·评论里可能有 Markdown 符号·按纯文本原样落段防走形）→ 存进目标目录 + 下载卡片
    merged = summary.get("mergedFile") or ""
    try:
        with open(merged, "r", encoding="utf-8") as f:
            md_text = f.read()
    except Exception as e:
        return {"text": "评论已逐视频落盘在「%s」，但读汇总 md 失败（%s）。文件都在，可直接查看。" % (summary.get("dir"), e), "side": {"display": "已落盘"}}
    from .docgen import markdown_to_docx
    blogger = summary.get("blogger") or "抖音博主"
    title = "%s-全部视频评论汇总" % blogger
    data = markdown_to_docx(title, md_text, plain=True)
    word_path = ""
    try:
        word_path = os.path.join(dest_dir, title + ".docx")
        with open(word_path, "wb") as f:
            f.write(data)
    except Exception:
        word_path = ""
    _DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    file_ev = {"name": title, "mime": _DOCX, "ext": "docx", "b64": _b64.b64encode(data).decode("ascii")}
    skipped = summary.get("videosSkipped") or []
    base_txt = ("博主「%s」共 %d 个视频，成功抓取 %d 个（%s），一级+二级评论共约 %d 条（全部按评论 id 去重）。"
                "每个视频的评论已分别存成 markdown（目录「%s/评论-md」），并已汇总成 Word「%s.docx」%s。" % (
                    blogger, summary.get("videosTotal") or 0, summary.get("videosDone") or 0,
                    ("其中 %d 个没抓成已如实跳过：%s" % (len(skipped), "、".join(skipped[:5]) + ("等" if len(skipped) > 5 else ""))) if skipped else "无一遗漏",
                    summary.get("commentsTotal") or 0, summary.get("dir") or dest_dir, title,
                    ("，存在「%s」" % word_path) if word_path else ""))
    if want_replies:
        txt = "二级回复已补全：" + base_txt + "简短告诉用户「二级评论已补全、Word 已更新」即可。"
        chip = "二级已补全 · %d 个视频 · %d 条评论" % (summary.get("videosDone") or 0, summary.get("commentsTotal") or 0)
    else:
        txt = ("一级评论已抓完：" + base_txt +
               "（已给用户下载卡片，无需把内容重复贴出来。）**然后请你问用户一句**：一级评论已全部抓完，"
               "二级评论需要逐条展开（比一级慢一些、个别可能失败）——要不要接着抓二级评论？"
               "用户说要，就用 replies=true 再调一次本工具（同一目录：一级状态都在·绝不重抓一级、只补二级，重复内容仍按评论 id 去重）。")
        chip = "一级已抓 %d/%d 个视频 · %d 条评论" % (summary.get("videosDone") or 0, summary.get("videosTotal") or 0, summary.get("commentsTotal") or 0)
    return {"text": txt, "side": {"file": file_ev, "display": chip}}
