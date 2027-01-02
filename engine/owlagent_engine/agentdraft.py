# -*- coding: utf-8 -*-
"""
agentdraft —— 主循环·草稿与兜底交付族（2026-08-25 从 agent.py 等价拆出·agent 首拆）：
文档意图/自称交付判定正则（_DOC_INTENT_RE/_CLAIM_RE/_FOLLOWUP_RE/_PPT_RE/_XLS_RE/_DESKTOP_RE/_MIN_DRAFT_BYTES/_STALE_WINDOW）、
用户文本小件（_last_user_text/_all_user_text/_norm_text）、文档请求判定（_user_doc_request/_doc_requested_earlier）、
草稿挑选与断点续写（_pick_draft/_repeat_hit 原地打转守卫/_autoresume_draft/_should_autocont_batch/_unfinished_plan_steps）、
兜底交付（_auto_deliver_doc/_final_text_as_draft/_maybe_autodeliver——模型嘴上说交付了却没真出文件时，拿工作区成稿替它真生成真发卡·绝不丢产出）。
自足零模块级环（tools/fsafety 皆函数内就地 import）；agent.py 顶部原样再导出（各个循环与 run_agent 调用、既有测试直引零改动）。
"""
from .agentnotes import InternalNote
import os
import re
import time

from . import fsafety


# 只把用户要求制作的成品算成交付请求。输入材料、文件名和 CSS 的 word-break 不算。
_FORMAT = r"(?<![a-z0-9_-])(?:word|docx?|pdf)(?![a-z0-9_-])"
_PRODUCT = rf"(?:{_FORMAT}|文档|(?<!演示)文稿|报告|材料|方案书|说明书|白皮书)"
_DOC_INTENT_RE = re.compile(
    rf"(?:制作|生成|导出|出个|出一份|写|做|起草|编制|拟一份|整理成|汇总成|另存为|转成|转换为|保存为|"
    rf"提供|输出|create|export|generate)[^，,。！？；\n]{{0,24}}?{_PRODUCT}"
    rf"|(?:给我|发我|我要|需要)\s*(?:一?[个份篇套])?\s*{_PRODUCT}"
    rf"|{_PRODUCT}\s*(?:发我|给我|供下载|下载|保存到|存到|格式交付)"
    rf"|^\s*{_FORMAT}\s*[。！!]?\s*$", re.I,
)
# 自动补交会读草稿、写文件。明确禁止这些动作时，历史、模型自述和偏好都不能恢复授权。
_NO_FILE_RE = re.compile(
    r"(?:不要|别|禁止|不得|无需|不用|不需要|不允许|不可|不准|不)"
    r"\s*(?:再|自动|给我|帮我)?\s*(?:(?:调用|使用|用)?(?:任何)?工具|"
    r"(?:生成|创建|制作|导出|输出|新建|读取?(?:[、或和及/]?写入?)?|写入?|保存|发送|附加|提供|出|做成|做)?"
    r"\s*(?:任何|新的?|额外的?|可下载的?)?\s*(?:文件|附件|文档|word(?![a-z_-])|docx|pdf)|落盘)"
    r"|(?:只要|仅需)(?:纯文本|文字|正文|代码|答案)"
    r"|(?:只|仅)(?:需|要)?(?:在(?:当前)?(?:对话|聊天)(?:中|里|窗口)?)?"
    r"(?:给我|给|返回|回复|输出|回答|发)(?:纯文本|正文|文字|文本|代码|答案|结果|即可|就行|[。，！]|$)"
    r"|(?:do not|don't|never|no)\s+(?:(?:create|write|save|use)\s+)?(?:any\s+)?(?:files?|tools?)\b"
    r"|(?:reply in chat|plain text) only", re.I,
)
_CHASE_RE = re.compile(
    r"下载|桌面|卡片|(?:文件|文档|word|docx|pdf)(?:呢|在哪|怎么|没|找不到|打不开|发我)"
    r"|(?:没有|没收到|找不到|重新发|再发|发一下|给我)(?:那份|这个|一下)?(?:文件|文档|word|docx|pdf)", re.I,
)
_DESKTOP_RE = re.compile(r"桌面|desktop", re.I)
_NO_DESKTOP_RE = re.compile(r"(?:不要|别|禁止|不用|无需|不)(?:保存|存|放)(?:在|到)?桌面|只给下载", re.I)
# 模型「自称已把文档交付了」的收尾话术（嘴上说了、却一次没真调出文档工具＝在欺骗，正是要兜的那种）。
# 含「把抓取/评论/线索结果汇总成文件」这类说法——抓取活的收尾常说「整理/汇总成 Word」，不能漏（用户 2026-06-18 亲问）。
_CLAIM_RE = re.compile(
    r"下载卡片"
    r"|(?:保存|存|放)到?桌面"
    r"|已经?(?:重新)?(?:生成|导出|做好|保存|完成)[^。\n]{0,16}(?:word|文档|docx|pdf|文件|卡片|桌面)"
    r"|(?:汇总|整理|导出|导|做)[^。\n]{0,8}成[^。\n]{0,8}(?:word|文档|docx|pdf)"  # 「整理/汇总/做成 Word/PDF」：抓取收尾话术
    r"|生成[^。\n]{0,8}(?:word|文档|docx)",
    re.I,
)
# 用户末句还在追这份文档（须明确点到 文档/下载/桌面/卡片/文件，避免把无关追问误判成"还要文档"）：
_FOLLOWUP_RE = re.compile(rf"下载|桌面|卡片|文档|文件|{_FORMAT}", re.I)
_PPT_RE = re.compile(r"ppt|幻灯|演示文稿|powerpoint|keynote|pptx", re.I)
_XLS_RE = re.compile(r"excel|表格|xls|电子表|spreadsheet|xlsx", re.I)
_MIN_DRAFT_BYTES = 2000  # 比这还小的不像「成稿」（约几百字以下），不兜，免得误拿残片/便签
# 交付偏好（T127）下的「成篇长产出」意图：用户没点名要 Word/PDF，但要的就是一份成篇长产出——
# **只在用户设过交付偏好时启用**。
_LONGFORM_INTENT_RE = re.compile(
    r"(做|写|出|生成|整理|梳理|拟|起草|编写|编|制定|规划|设计|搞)一?(份|套|篇|个|版|稿|张)?[^。！？\n]{0,10}"
    r"(报告|方案|规划|计划书|策划|定位|手册|白皮书|说明书|总结|纪要|复盘|调研|标书|简历|论文|教程|指南|大纲|预算|制度|流程|培训|课程|分析)"
)
_STALE_WINDOW = 7 * 24 * 3600.0  # 成稿新鲜窗口：7 天内的都认（用户常隔几轮/隔天才回来追，只认"本轮新写"会全漏）


def msg_text(m):
    """从一条消息里取纯文本（content 可为 str 或 [{type,text}...]，只取文字段）——agentdraft/expertthink 共用这一处（评审复用项归一）。"""
    if not isinstance(m, dict):
        return ""
    c = m.get("content")
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        return " ".join(str(p.get("text", "")) for p in c if isinstance(p, dict))
    return ""


def _user_texts(user_messages):
    """从新到旧读取用户原话，忽略工具、助手消息和空白。"""
    for msg in reversed(user_messages or []):
        if isinstance(msg, dict) and not isinstance(msg, InternalNote) and (msg.get("role") or "user") == "user":
            text = msg_text(msg)
            if text.strip():
                yield text


def _last_user_text(user_messages):
    return next(_user_texts(user_messages), "")


def _all_user_text(user_messages):
    return "\n".join(reversed(list(_user_texts(user_messages))))


def _delivery_turns(user_messages):
    """最近一次取消后的用户消息。禁止交付的轮次也不能作为后续取旧稿的依据。"""
    turns = []
    for text in _user_texts(user_messages):
        if _NO_FILE_RE.search(text):
            break
        turns.append(text)
    return turns


def _user_doc_request(user_messages, final_text=""):
    """文档补交仅使用用户授权的格式和位置。回复里的承诺不能单独触发文件写入。"""
    turns = _delivery_turns(user_messages)
    if not turns:
        return None
    last = turns[0]
    request = next((t for t in turns if _DOC_INTENT_RE.search(t)), None)
    from . import tools

    pref = tools.delivery_preference()
    if pref and pref.get("format") not in ("docx", "pdf"):
        pref = None
    if request:
        if request != last:
            # 历史请求只允许追问实际交付。不要把新话题中的“文件”当作催交。
            if not _CHASE_RE.search(last):
                return None
        elif not (_FOLLOWUP_RE.search(last) or _CLAIM_RE.search(final_text or "")):
            return None
        if (_PPT_RE.search(request) or _XLS_RE.search(request)) and not re.search(
            r"word|docx|pdf|文档|报告|方案|总结|材料|说明书|白皮书", request, re.I
        ):
            return None
        formats = {m.group().lower() for m in re.finditer(_FORMAT, request, re.I)}
        fmt = "pdf" if formats == {"pdf"} else "docx"
    elif pref and _LONGFORM_INTENT_RE.search(last):
        fmt = pref["format"]
    else:
        return None
    location = last if _DESKTOP_RE.search(last) or _NO_DESKTOP_RE.search(last) else request or last
    save = not _NO_DESKTOP_RE.search(location) and (
        _DESKTOP_RE.search(location) or (pref and pref["location"] in ("desktop", "folder"))
    )
    return {"fmt": fmt, "save_to": "桌面" if save else ""}


def _doc_requested_earlier(user_messages):
    """只有本对话此前确实要求过文档，且中途未取消，才允许查找旧稿。"""
    return any(_DOC_INTENT_RE.search(t) for t in _delivery_turns(user_messages)[1:])


def _pick_draft(turn_start, allow_stale=False):
    """挑一份用来兜底出文档的成稿（受管根顶层的 .md/.txt/.markdown，体量须≥下限），返回绝对路径字符串；没有→None。
    优先「本轮新写」的那份（mtime≥本轮起点）——一定是本对话刚写的，照常信任；
    本轮没新写时：只有 allow_stale（确属跨轮追问历史成稿，见 _doc_requested_earlier）才退而取「新鲜窗口（7天）内」最新一份；
    否则（本轮头一次要文档、却没写任何草稿）绝不退到旧稿——防止抓到别的对话留下的旧成稿错发出去（防串档）。
    只看受管根顶层（write_file 默认就落工作区根，那份十万字稿正是落在根）——又快又准，不深递归拖慢收尾。"""
    try:
        root = fsafety.managed_root()
    except Exception:  # noqa: BLE001
        return None
    now = time.time()
    fresh_cut = turn_start - 3.0  # 给文件系统 mtime 精度留点余量
    best_fresh, bf_m = None, -1.0  # 本轮新写的最新一份
    best_stale, bs_m = None, -1.0  # 新鲜窗口内的最新一份（仅 allow_stale 时启用）
    try:
        for p in root.glob("*"):
            if (not p.is_file()) or p.suffix.lower() not in (".md", ".txt", ".markdown"):
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            if st.st_size < _MIN_DRAFT_BYTES:
                continue
            if st.st_mtime >= fresh_cut and st.st_mtime > bf_m:
                best_fresh, bf_m = p, st.st_mtime
            if (now - st.st_mtime) <= _STALE_WINDOW and st.st_mtime > bs_m:
                best_stale, bs_m = p, st.st_mtime
    except Exception:  # noqa: BLE001
        return None
    chosen = best_fresh or (best_stale if allow_stale else None)
    return str(chosen) if chosen else None


_AUTO_RESUME_CAP = 3  # 长稿断点「自动接着写」最多重开次数：防坏掉的上游让它无限重开、空烧额度/算力


# ── 原地打转守卫（用户 2026-07-21 真机坑「抓取网页抓了两个小时还没好」）——
#   长任务经上下文压缩后，模型「忘了已经试过」、把同一段计划原文重写几十遍：每遍都吃步数、每遍都重来一遍同样的失败动作。
#   守卫：跟踪最近几条助手正文，新正文与窗口内某条逐字重复（够长才算）→ 先塞一句强提醒（停下重复、直接行动或如实说卡点）；
#   再犯 → 不给工具强制收尾（用已查到的信息给出结果），绝不让它原地重写一百遍。短句/正常叙述不误伤（≥80 字且逐字相同才认）。
_REPEAT_WINDOW = 6
_REPEAT_MIN_CHARS = 80


def _norm_text(t):
    return re.sub(r"\s+", "", (t or ""))[:400]


def _repeat_hit(recent, new_text):
    n = _norm_text(new_text)
    if len(n) < _REPEAT_MIN_CHARS:
        return False
    return any(_norm_text(x) == n for x in recent)


_REPEAT_NUDGE = (
    "你在**重复同一段话**（原地打转）：刚才那段计划你已经一字不差地说过一遍了。停止重复——"
    "要么立刻用手里已有的材料直接动手做出结果交付，要么如实说清楚卡在哪一步、缺什么，"
    "绝不要把同一句话再重写一遍。"
)

# 提醒后仍原文重复：还没放弃——换一种做法接着把任务做完（用户 2026-07-21「我要的是把任务做完呀，而不是强制结束就可以了」）。
_REPEAT_SWITCH = (
    "你又把同一段话重写了一遍——说明刚才那条路走不通。**换一种完全不同的方法**继续把任务做完："
    "换个入口 / 换个接口 / 换个关键词 / 换个抓取路径都行，目标不变（把用户要的结果做出来交付）。"
    "别再重复那句话；实在没有任何别的路可走，就如实说清楚卡在哪、已经试过哪些，"
    "并把手里已有的部分结果先交付给用户。"
)


def _autoresume_draft(turn_start, resumes, last_draft_size):
    """长稿断点「值守续写」的『该不该自动接着写』判定（纯逻辑，便于离线自验）。
    返回当前成稿字节数(供下次比对)＝「可以续」；返回 None ＝「别续、照旧报错收尾」。
    三道闸全过才续，故对非长稿一律 None、行为零变化：
      ①本轮真写出过像样成稿（_pick_draft 命中受管根顶层 ≥2000 字节的本轮新稿）——
        短任务/问答/出图/没写文件的对话都拿不到草稿 → None → 绝不自动重开（非回归的关键）；
      ②成稿比上次断点时更大（确有进展）——不长大说明上次续写没产出，别再空转；
      ③没超重开上限（_AUTO_RESUME_CAP）。
    续写本身不在这里做：调用方据此重跑 _run_one，靠 prompt 的「接力续写铁律」从草稿末尾 append 续，
    成稿只增不减（write_file 自带去重+缩水保护），故重开绝不会把已写的越写越短或重复覆盖。"""
    if resumes >= _AUTO_RESUME_CAP:
        return None
    draft = _pick_draft(turn_start)  # 默认 allow_stale=False：只认本轮新写，绝不串到旧对话的稿
    if not draft:
        return None
    try:
        sz = os.path.getsize(draft)
    except OSError:
        return None
    if sz <= last_draft_size:
        return None  # 没长大 → 上次续写没真产出，别再空转空烧
    return sz


# ── 批量出图「自动接着做完」（用户 2026-07-05 真机：让 AI 连续设计 95 张海报，做一两张就自停、要不断提醒） ──
# 病根：模型做几张图就自然收尾（不再调生图工具），过去只能靠用户手动打「继续」才接着做。现在：本轮若是**批量出图**
#   （brandstyle.batch_target 由 cli 据用户实质请求置位），模型停下时若还没做够，就往它的内部消息里塞一句「继续」再跑一段，
#   直到做够目标张数 / 模型确实做完（某段没再产新图）/ 触到防失控上限。塞进的「继续」只在**本次调用的内部消息列**里、
#   绝不落库、也不作为事件发前端（用户只看到图一张张冒出来，静默自动接上）；非批量出图（batch_target==0）一律不接续＝零回归。
_AUTO_BATCH_CAP = 200  # 最多自动接续多少段：防模型/上游抖动无限接续、空烧算力（95 张一批、每段几张，200 足够）。


def _auto_batch_cap() -> int:
    """自动接续段数上限（T122 改可配）：环境变量 OWLAGENT_BATCH_AUTOCONT_CAP **只上不下**——
    超大批次要更多段时能往上放，绝不允许往下调（调下去＝批量做不完＝弱化能力，铁律 0）。"""
    try:
        v = int((os.environ.get("OWLAGENT_BATCH_AUTOCONT_CAP") or "").strip() or 0)
    except Exception:  # noqa: BLE001
        v = 0
    return max(_AUTO_BATCH_CAP, v)
_BATCH_CONTINUE_NUDGE = (
    "继续，把剩下的接着一张一张设计出来发我；每一张的风格和内容都不要跟前面已经生成的重复；"
    "不用停下来问我、也不用等我确认，直接一张接一张做，全部做完为止。"
)


def _should_autocont_batch(batch_target, imgs_made, imgs_at_ckpt, autoconts) -> bool:
    """批量出图『该不该自动接着做下一段』（纯逻辑，便于门禁单测）。四道闸全过才接续：
      ① 确是批量出图请求（batch_target != 0；0＝非批量→绝不接续，这是零回归的关键闸）；
      ② 没超防失控上限（autoconts < _AUTO_BATCH_CAP）；
      ③ 比上个接续点又多产出了新图（imgs_made > imgs_at_ckpt）——有真进展才续，某段没再出图＝模型做完了/做不动，别空转；
      ④ 没达到目标张数（batch_target>0 且 imgs_made>=batch_target 就停；batch_target==-1＝没准数，靠③④之外的模型自然收尾+上限兜底）。
    batch_target：N(>=2)＝要 N 张；-1＝要一整批全做完但没给准数；0＝非批量出图。"""
    if not batch_target:
        return False
    if autoconts >= _auto_batch_cap():
        return False
    if imgs_made <= imgs_at_ckpt:
        return False
    if batch_target > 0 and imgs_made >= batch_target:
        return False
    return True


# ── 轮末对账（T122·真机：让模型出 10 张，它出 3 张就自然收尾、没人吭声，用户以为做完了）──
#   上面的进度闸③（这段没出新图就停）是给「模型确实做完/做不动」用的保守闸，但**给了准数且明显还差**时
#   它认输认得太早。现在：进度闸判「不续」之后再走一遍对账——还差就再催一段；连着 _CLOSEOUT_STALL_STOP 段
#   都没新图、且失败原因是同一个（同一句限流/报错文案）才认输，并**强制在正文末如实报缺口**（绝不假装做完）。
#   只对 batch_target > 0（给了准数）生效：-1（「全做完」没准数）与 0（非批量）**行为逐字节不变**——
#   -1 本来就靠「某段不再出图」自然收尾，给它加几段容忍等于每批白烧几个来回。
_CLOSEOUT_STALL_STOP = 3    # 连续几段没新图、且同一失败原因 → 认输并如实报缺口
_CLOSEOUT_STALL_HARD = 6    # 失败原因每段都不同（多半是各种瞬时错）时的硬上限，防无限催
_BATCH_CLOSEOUT_NUDGE = (
    "【系统对账】这个批量任务目标 %d 张，目前只出了 %d 张，还差 %d 张。"
    "请**立刻接着把剩下的 %d 张一张一张做出来**：不要总结、不要问我、不要说「已完成」；"
    "每一张的内容和风格都不得与前面重复；确实哪一张做不出来，就把**具体原因**写清楚再继续下一张。"
)


def _batch_gap_note(batch_target, imgs_made, stall_reasons) -> str:
    """收尾时如实报缺口的那句话（T122·绝不假装做完）。没准数 / 没缺口 → 空串。"""
    try:
        gap = int(batch_target or 0) - int(imgs_made or 0)
    except Exception:  # noqa: BLE001
        return ""
    if not batch_target or batch_target <= 0 or gap <= 0:
        return ""
    reason = ""
    for r in reversed(list(stall_reasons or [])):
        if r:
            reason = str(r).strip().replace("\n", " ")[:120]
            break
    return "\n\n（如实说明：本批目标 %d 张，实际做出 %d 张，还差 %d 张%s）" % (
        batch_target, imgs_made, gap, ("——原因：" + reason) if reason else "——模型连续几段没有再出新图")


def _batch_closeout(batch_target, imgs_made, stall_reasons):
    """轮末对账（纯逻辑，便于门禁单测）。stall_reasons＝历次对账时记下的「本段失败原因」（没失败记 ""）。
    返回 (要不要再催一段, 催词, 收尾时要在正文末补的缺口说明)：
      · batch_target <= 0            → (False, "", "")   ＝非批量/无准数批，逐字节零回归
      · imgs_made >= batch_target    → (False, "", "")   ＝做够了，照旧收尾（达标不超发）
      · 催过 < 3 段                  → (True, 催词, "")
      · 催满 3 段且最近 3 段原因**相同** → (False, "", 缺口说明)  ＝同一堵墙撞三次，认输并如实报
      · 原因各不相同（多半是各种瞬时错）→ 继续催到硬上限 6 段再报缺口"""
    if not batch_target or batch_target <= 0:
        return False, "", ""
    if imgs_made >= batch_target:
        return False, "", ""
    gap = batch_target - imgs_made
    stalls = list(stall_reasons or [])
    last = [(_norm_text(r) if r else "") for r in stalls[-_CLOSEOUT_STALL_STOP:]]
    same = len(set(last)) <= 1
    if len(stalls) < _CLOSEOUT_STALL_STOP or (not same and len(stalls) < _CLOSEOUT_STALL_HARD):
        return True, _BATCH_CLOSEOUT_NUDGE % (batch_target, imgs_made, gap, gap), ""
    return False, "", _batch_gap_note(batch_target, imgs_made, stalls)


def _batch_state(batch_target, imgs_made) -> dict:
    """每轮开工时建的批量对账状态（T122）：把「已出张数」同步给 make_image 的达标闸（agent 是唯一写方）、
    清掉上一轮遗留的出图失败原因，并开一本本轮的停滞原因册。非批量同样安全（闸只在 target>0 时生效）。"""
    _sync_batch_made(imgs_made)
    return {"stalls": []}


def _batch_on_image(state, imgs_made) -> None:
    """又出图了＝没卡死（T122）：对账停滞册清零 + 已出张数同步给达标闸 + 抹掉上次的失败原因。"""
    if isinstance(state, dict):
        state["stalls"] = []
    _sync_batch_made(imgs_made)


def _sync_batch_made(imgs_made) -> None:
    try:
        from . import brandstyle as _bs

        _bs.set_batch_made(imgs_made)
        _bs.set_last_image_error("")
    except Exception:  # noqa: BLE001 共享格同步失败绝不阻断出图（闸失效顶多回到旧行为）
        pass


def _batch_cont_step(state, batch_target, imgs_made, imgs_at_ckpt, autoconts):
    """模型自然收尾时问一句「还接着做吗」（T122·各条循环共用的单点判据）。
    返回 (要不要再跑一段, 追加给模型的话, 收尾缺口说明, 要播报的进度状态)：
      ① 先走既有进度闸 _should_autocont_batch（一字未动）——这段还在出新图就照旧静默续一段；
      ② 判不续时再走轮末对账 _batch_closeout——给了准数且还差就再催一段（催前把本段的失败原因记进停滞册）。
    非批量（batch_target=0）两道闸都判不续、也没有缺口说明 ＝ 逐字节零回归。"""
    if _should_autocont_batch(batch_target, imgs_made, imgs_at_ckpt, autoconts):
        return True, _BATCH_CONTINUE_NUDGE, "", ""
    stalls = state.get("stalls") if isinstance(state, dict) else []
    if not isinstance(stalls, list):
        stalls = []
    go, nudge, note = _batch_closeout(batch_target, imgs_made, stalls)
    if go and autoconts >= _auto_batch_cap():   # 防失控上限同样管着对账催单（催不动就如实报缺口，绝不无限催）
        return False, "", _batch_gap_note(batch_target, imgs_made, stalls), ""
    if not go:
        return False, "", note, ""
    try:
        from . import brandstyle as _bs

        stalls.append(_bs.last_image_error())   # 本段"为什么没出图"：同一堵墙撞三次才认输，认输时如实报给用户
    except Exception:  # noqa: BLE001
        stalls.append("")
    try:
        from . import brandstyle as _bs_src
        _src = _bs_src.batch_target_src()
    except Exception:  # noqa: BLE001
        _src = ""
    if _src:
        nudge += "（这个「%d 张」认自用户消息里的「%s」；若那句其实不是在要求批量出图，别为凑数硬生成，如实向用户说明。）" % (
            batch_target, _src)
    return True, nudge, "", "已出 %d/%d 张，还差 %d 张，正在继续…" % (
        imgs_made, batch_target, batch_target - imgs_made)


# ── 批量出图断点续做（2026-08-30 真机痛点：100 张做到 86 张被中断，重发后只能用户手打进度）──
#   中断后重开的引擎进程对「已做好多少张」一无所知（进程内计数从 0 起；助手图也不回灌模型、模型只看文字轨迹），
#   于是要么重头再做一遍（白花钱）、要么靠用户手打「已完成到第 86 张，继续从第 87 张补齐」。
#   现在由 brandstyle.batch_done_in_history 从对话历史里把张数找回来：agent 把它当「已产基线」、
#   并在开工前往模型上下文注入一条断点提示（模型从第 N+1 张接着做、绝不重做已完成的）。
def _batch_resume_state(user_messages, batch_target):
    """批量出图断点续做三件套（纯逻辑，便于门禁单测）。返回 (已产基线张数, 该不该注入续做提示, 提示文本)。
      非批量（target=0）/ 历史与台账都没已产图 → (0, False, "") ＝ 行为与旧版一字不差（零回归闸）；
      本批已做够（target>0 且 done>=target）→ (done, False, "") ＝ 不注入（用户「继续」＝开新批或别的意思，模型自己判断）；
      其余（还有缺口 / 无准数批）→ (done, True, 提示文本)。

    ★T122·杀后只补缺：基线取「对话历史」与「批次台账」的**大者**——无进展看门狗自动重开引擎时，后端
      原样重发**开工时的** payload，本轮刚出的那些图根本不在那份历史里（历史读回 0 → 从第 1 张重做 →
      把用户已经等到的成果扔了、还重复烧钱）。台账是那条路唯一的真源。"""
    done = 0
    titles = []
    if batch_target:
        try:
            from . import brandstyle as _bs
            done = _bs.batch_done_in_history(user_messages)
        except Exception:  # noqa: BLE001
            done = 0
        try:
            from . import batchledger as _bl
            from . import tools as _t
            _led = _bl.done_count(_t._JOB_ID)
            if _led > done:
                done = _led
            titles = _bl.done_titles(_t._JOB_ID)
        except Exception:  # noqa: BLE001 台账读不到绝不影响既有历史基线
            titles = []
    if not done:
        return 0, False, ""
    if batch_target > 0 and done >= batch_target:
        return done, False, ""
    total = "共 %d 张" % batch_target if batch_target > 0 else "要全部做完"
    nudge = (
        "【系统提示·断点续做】这个批量出图任务%s，此前已经生成了 %d 张（都在上面的对话记录里、已交付给用户）。"
        "现在请严格从第 %d 张接着做下去：**绝不重做、绝不重新生成已完成的 %d 张**（它们已经做好，重做纯属浪费）；"
        "接下来的每一张沿用前面的风格与已确认的设计约定，内容和风格都不得与已生成的重复，"
        "不用停下来问我、直接一张接一张做，直到把整个批量做完为止。"
        % (total, done, done + 1, done)
    )
    if titles:  # 台账里有各张主题 → 逐条列给模型（续做的内容才不会和已做的撞车）
        nudge += "\n【已经做过的（绝不重做、内容也别重复）】\n" + "\n".join(titles)
    return done, True, nudge


_PLAN_UNFINISHED_NUDGE = ("【系统提醒】你本轮的计划里还有没做完的步骤——请按计划把剩下的步骤做完再收尾"
                          "（办公类的「校验成果」步：用 read_file 把刚生成的成品文件读回、逐份亲眼核对内容完整无误后再标 done）。"
                          "绝不在计划没走完时提前收工。")


def _unfinished_plan_steps():
    # 计划卡上还有没有未完成步（pending/doing）——收尾前查一次；没有计划/全落定 → False（照常收尾）。
    # 只读、绝不改状态；任何异常都按 False 处理（绝不挡正常收尾）。
    try:
        from . import tools as _t
        plan = getattr(_t, "_CODING_PLAN", None) or []
        return any(str(s.get("status") or "") in ("pending", "doing") for s in plan if isinstance(s, dict))
    except Exception:  # noqa: BLE001
        return False


def _auto_deliver_doc(req, draft_path):
    """用草稿真生成文档：调 make_document(source_path=草稿)。返回 (文件事件列表, 给用户的中文一句话)；失败→(None, None)。
    超长稿会被 make_document 自动分卷成多份，逐份各发一张卡（一字不少）。"""
    try:
        from .tools import tool_make_document
        res = tool_make_document({
            "format": req["fmt"], "title": "",
            "source_path": draft_path, "save_to": req["save_to"],
        })
    except Exception:  # noqa: BLE001
        return None, None
    if not isinstance(res, dict):
        return None, None  # 工具返回字符串＝出错/拒绝：兜底放弃，绝不假装成功
    side = res.get("side") or {}
    if side.get("file"):
        evs = [side["file"]]
    elif side.get("files"):
        evs = list(side["files"])
    else:
        return None, None
    kind = "PDF" if req["fmt"] == "pdf" else "Word"
    # save_to 由后端收到事件后处理，此时只能确认文件已生成。
    volumes = f"，共{len(evs)}卷" if len(evs) > 1 else ""
    note = f"\n\n文档已生成（{kind}{volumes}），可从卡片下载。"
    statuses = {(ev.get("quality") or {}).get("status") for ev in evs}
    notices = []
    if "error" in statuses:
        notices.append("排版检查未完成")
    if "warn" in statuses:
        notices.append("排版有提示")
    if notices:
        note += "，".join(notices) + "，请打开文件核对。"
    return evs, note


# 长文兜底阈值：模型最终回复超过这个长度且含 markdown 结构（标题/列表），就视作「一份没做成文件的文档正文」。
# 用户 2026-08-14 真机坑：「今日AI新闻，整理成word文档发我」——模型把一整份新闻速览写成了对话回复
# （带标题分节、约 1500 字），既没调 make_document 也没落盘草稿，旧兜底找不到草稿就放弃了。此处把它兜住。
_AUTODELIVER_TEXT_MIN = 1200


def _final_text_as_draft(final_text):
    """模型本轮的最终回复若「长得像一份文档正文」（长 + 结构化），把它落盘成草稿文件、返回路径；否则 None。
    判定刻意从严（防把普通长回复误转成 Word）：长度达标 AND 含 markdown 结构（## 标题 / - 列表 / ** 加粗）。
    只认结构信号、不认内容——宁可漏兜、绝不错把一句长回答做成文档发出去。"""
    from .agentthink import _strip_think
    t = (_strip_think(final_text or "") or "").strip()  # 内联思考块不进交付物，也不拿它凑长度（2026-09-26）
    if len(t) < _AUTODELIVER_TEXT_MIN:
        return None
    if not re.search(r"^#{1,3}\s|^\s*[-*]\s|\*\*[^*]+\*\*", t, re.M):
        return None
    try:
        root = fsafety.managed_root()
    except Exception:  # noqa: BLE001
        return None
    try:  # 中间稿放系统记录夹（2026-09-27 云端自检：以前落在对话文件夹根目录，混进用户的文件列表）
        p = root / fsafety.SYSTEM_RECORD_DIR / "_autodeliver_reply.md"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(t, encoding="utf-8")
        return str(p)
    except Exception:  # noqa: BLE001
        return None


def _maybe_autodeliver(user_messages, delivered_file, turn_start, final_text=""):
    """本轮收尾兜底（生成器）：该出 Word/PDF、本轮却没真出过任何文件、且工作区有份像样成稿 → 替它把文档真生成出来、发卡片。
    产出 file 事件 + 一句中文确认；任一道闸不过就静默不产出（绝不重复发卡、绝不误拿残片、绝不假装成功）。
    2026-08-14 补强：工作区没草稿时，若模型本轮回复本身就是一大段结构化文档正文（写在了对话里没做成文件），
    直接把这段回复转成 Word 交付——专治「要 Word 却只回了文字」。"""
    if delivered_file:
        return  # 本轮已给过文件，绝不重复发卡
    from . import tools
    # 子任务只产中间稿。提示中的「不要声称已生成文档」也可能命中文档意图。
    # 统一由父任务出文件，避免多个子进程重复导出、覆盖同一份临时稿。
    if os.environ.get("OWLAGENT_SUBAGENT") == "1" or "make_document" in tools._DISABLED_TOOLS:
        return
    req = _user_doc_request(user_messages, final_text)
    if not req:
        return  # 本轮没有「该交付文档」之责
    # 旧稿退路只对"跨轮追问历史成稿"开放；本轮头一次要文档却没写草稿时不退旧稿（防串到别的对话的旧稿）。
    # 取稿/长文转稿/真出文档三处协作件经宿主模块调用期解析（与本文件 tools 就地 import 同款缝）——
    # 既有门禁 test_autodeliver 打桩 agent._pick_draft/_auto_deliver_doc/_final_text_as_draft 照旧穿透（拆出必保 patch 面）。
    from . import agent as _ag
    draft = _ag._pick_draft(turn_start, allow_stale=_doc_requested_earlier(user_messages))
    if not draft:
        # 没有落盘草稿 → 看模型本轮的最终回复本身是不是一份「写在对话里的文档正文」（长+结构化）→ 是则把它转成文档
        draft = _ag._final_text_as_draft(final_text)
        if not draft:
            return  # 工作区没有像样成稿、回复也不像文档正文，无从兜起
    evs, note = _ag._auto_deliver_doc(req, draft)
    if not evs:
        return
    yield {"type": "status", "text": "正在为你把文档生成出来…"}
    for ev in evs:
        yield {"type": "file", **ev}
    yield {"type": "text", "text": note}


# —— 无人值守耐心档（用户 2026-08-12「API 不稳定任务就失败」）——
# 网页对话（有人在等）连接重试 12 轮（≈3.6 分钟窗口）、就地重连 4 次，够了——人能看到状态、能手动重发。
# 无人值守（定时任务 / 外部通道，payload.unattended=true）没人在旁边重发，一次抖动就判死＝任务失败。
# 故无人值守把耐心拉长：连接重试 24 轮（≈11 分钟窗口）、就地重连 8 次——两层叠加单轮调用最多扛约 1.5 小时持续抖动。
# 与后端 15 分钟无进展看门狗兼容：退避每觉最长 30 秒，看门狗只认「零输出」——引擎退避睡觉期间虽不吐事件，
#   但单觉 30 秒远小于 15 分钟，绝不误杀。
