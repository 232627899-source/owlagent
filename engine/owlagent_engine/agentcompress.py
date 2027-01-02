# -*- coding: utf-8 -*-
"""
agentcompress —— 主循环·上下文压缩族（2026-08-25 从 agent.py 等价拆出·第五族；前四＝agentdraft/agentretry/agentcoding/agentthink）：
阈值常量与随模型窗口的现算（_CTX_SOFT_LIMIT/_CTX_KEEP_BUDGET/configure_limits——短任务远到不了、行为完全不变）、
裁掉记录忠实落盘（_spill_path/_spill_dropped/_SPILL_COUNT——中间旧记录续写受管根下 JSONL 存档·§5d 绝不丢产出·双路失败保留原文并明确报错）、
归档摘要回注（_archive_note——被裁的往返压成一条可读摘要 + 全文存档路径，模型知道「有这段、在哪儿、怎么回读」）、
两通道长度量与压缩（_content_len/_openai_msg_len/_compress_openai/_anthropic_msg_len/_compress_anthropic——
裁中间旧工具往返、留 system+最初任务+**当前正在做的那件事**+最近若干轮，步数再多也不撑爆）。
agent.py 顶部原样再导出（两个循环调用面与既有测试直读零改动）。

★ 铁律 0 三条口径（T113·2026-09-05）：
  ① **首尾都留**：最初任务（head）与最后一条真实用户消息（当前任务）一并钉住——绝不为了钉住新的而裁掉开头；
  ② **归档可回读**：被裁的往返全文一字不落落盘，上下文里回注**一条**常数级摘要（每次压缩先剔旧再重生成，绝不叠加）；
  ③ **阈值随窗口只涨不缩**：推断档与现状 80000/30000 取 max（绝不比现状更早压缩）；只有用户/部署显式配了窗口才照配
     （小窗模型上不早压＝直接吃接口上下文溢出、能力归零，照配才是保住能力那条路）。
"""
from .agentnotes import HandoffNote, InternalNote, WorkNote
import json
import os
import re
import tempfile
import time

from .prompt import VOLATILE_HEAD  # 易变段后置：认出「带本轮情境的那条用户消息」（首响提速·2026-09-21）


# 累计超过 _CTX_SOFT_LIMIT 就压缩，压到约保留最近 _CTX_KEEP_BUDGET 字符的往返。
# 短任务（几轮就完）远到不了阈值、行为完全不变；只有超长循环才会压缩。
# 两个值由 configure_limits(provider) 按本家模型的上下文窗口现算（见该函数 docstring）。
_CTX_SOFT_LIMIT = 80000
_CTX_KEEP_BUDGET = 30000

# 现状地板：推断档算出来的值绝不低于它（铁律 0·绝不比现状更早压缩）。
_CTX_SOFT_DEFAULT = 80000
_CTX_KEEP_DEFAULT = 30000

# 归档摘要的稳定标记：每次压缩**先剔除历史摘要、再按累计口径重生成一条**（覆盖式，绝不叠加成新的上下文炸弹）。
_ARCHIVE_MARK = "【已归档的工具往返】"
_ARCHIVE_NOTE_CAP = 4000  # 摘要总长上限；超出时把最老的若干条折成一句「另有 N 条更早的往返，全文见存档」
_ARCHIVED_ROUNDS = 0      # 本进程本作业累计已归档轮数（摘要里报「第 a~b 轮」用；跨轮由 tools.reset_round_state 归零）
CTX_ARCHIVE_FAILURE = "上下文归档失败：受管目录和临时目录都未能写入；原始内容已保留，未压缩、未重发。"

# 已知模型名 → 上下文窗口（token）。只收 ≥128k 的档位，配合 max() 地板天然不会让阈值倒退。
# 与「模型名子串匹配」的既有范式一致。表里认不出的见下面 _CTX_DEFAULT_WINDOW。
_CTX_WINDOW_TABLE = (
    ("gpt-4.1", 1000000), ("gpt-4o", 128000), ("gpt-5", 400000),
    ("glm-5", 1000000), ("glm-4", 128000), ("gemini", 1000000),
    ("claude", 200000), ("sonnet", 200000), ("opus", 200000), ("haiku", 200000),
    ("kimi", 256000), ("deepseek", 128000), ("qwen", 128000), ("doubao", 256000),
    ("o3", 200000), ("o4", 200000),
)

# 表里认不出的模型按多大算（用户 2026-09-20 定的口径：「现在的大模型都是百万上下文窗口了，是标配」）。
#   此前认不出一律回 0＝按现状保守值（80000/30000），于是他常用的几家（名字不在表里）整条链都吃不到大窗增益。
#   兜底三道：①用户在模型里显式填了窗口永远照填的算；②名字里自带「8k / 32k」这类小窗标记的不按百万算（回 0＝保守）；
#   ③真超了窗有 ctx_rescuer 在归档成功后就地压缩重发（见文件尾）。与后端 context/model-window.ts 同口径（有真跑对账闸）。
_CTX_DEFAULT_WINDOW = 1000000
_CTX_SMALL_MARK = re.compile(r"(?<![0-9a-z])(?:2|4|8|16|32|64)k(?![0-9a-z])")

# 准备裁掉的"中间旧记录"不丢——先续写到本次作业的存档文件（用户 2026-06-17：
# 「中间的旧记录可以保存到临时文件」，合§5d 绝不丢产出）。逐条 JSONL 忠实留存（中文可读），
# 完整归档成功才压缩；受管根失败先回落临时目录，双路失败则保留原文并明确报告，绝不静默裁掉唯一一份内容。
_SPILL_COUNT = 0
_LAST_SPILL = ""  # 最近一次**真正写成功**的存档路径（摘要只引用它，绝不引用一个没写成的路径）


def _env_int(name, default):
    """与 digest._env_int 同款：只认正整数，其余一律回默认（不 import digest，避免跨族耦合）。"""
    try:
        v = int(os.environ.get(name, "") or 0)
        return v if v > 0 else default
    except (TypeError, ValueError):
        return default


def _guess_window(model):
    """按模型名猜上下文窗口（token）：表里认得出按表；名字带小窗标记（8k/32k…）回 0（保守）；
    没有模型名回 0；其余按默认百万算（用户 2026-09-20 口径）。"""
    m = (model or "").lower() if isinstance(model, str) else ""
    if not m:
        return 0
    for key, win in _CTX_WINDOW_TABLE:
        if key in m:
            return win
    if _CTX_SMALL_MARK.search(m):
        return 0
    return _CTX_DEFAULT_WINDOW


# 本家模型窗口（token），configure_limits 现算：>0＝认得出；0＝不知道（没配过 / 没给模型名）；-1＝名字带小窗标记（8k/32k…）。
_CTX_WINDOW = 0
_PAGE_FLOOR = 12000  # 一页的保底字数＝此前工具出口的统一上限（绝不比它小）


def page_chars(designed):
    """一次工具回灌的「一整页」给多少字（2026-09-24 自检·读长内容被出口拦腰截断那一案）：
    按本家模型窗口现算——压缩后保留预算的一半，封顶各工具自己的设计页长 designed、保底 _PAGE_FLOOR；
    窗口不知道＝照设计页长（认不出名字的模型本就按百万窗算，见 _guess_window）；带小窗标记的＝保底页长。
    只决定「一次给多少」，给不完的照旧告诉模型下一段从哪接着读——任何内容都够得着，一个字不丢。"""
    if _CTX_WINDOW == 0:
        return designed
    if _CTX_WINDOW < 0:
        return min(designed, _PAGE_FLOOR)
    return max(min(designed, _PAGE_FLOOR), min(designed, _CTX_KEEP_BUDGET // 2))


def configure_limits(provider=None):
    """按当前 provider 的上下文窗口设本进程的压缩阈值，返回 (soft, keep)。

    两档规矩（铁律 0）：
      · **推断档**（内置模型名表命中 / 无字段回退）：与现状 80000/30000 取 max——绝不比现状更早压缩；
      · **显式档**（provider.contextWindow 由用户/部署填了）：照配、不设地板——小窗模型上若不早压就直接
        吃接口的上下文溢出（能力归零），照配才是「唯一能跑起来」那条路，属保能力而非削能力。
    字符≈token×2（中英混排实测口径）；soft＝窗口×2×60%、keep＝窗口×2×25%。
    OWL_CTX_SOFT_LIMIT / OWL_CTX_KEEP_BUDGET 环境变量永远最高优先级（部署方一票）。
    """
    global _CTX_SOFT_LIMIT, _CTX_KEEP_BUDGET, _CTX_WINDOW
    p = provider if isinstance(provider, dict) else {}
    try:
        explicit = int(p.get("contextWindow") or p.get("context_window") or 0)
    except (TypeError, ValueError):
        explicit = 0
    win = explicit if explicit > 0 else _guess_window(p.get("model"))
    _mname = p.get("model") if isinstance(p.get("model"), str) else ""
    _CTX_WINDOW = win if win > 0 else (-1 if _mname and _CTX_SMALL_MARK.search(_mname.lower()) else 0)
    if win > 0:
        soft, keep = int(win * 2 * 0.6), int(win * 2 * 0.25)
        if not explicit:  # 推断档才压地板（显式档照配）
            soft, keep = max(soft, _CTX_SOFT_DEFAULT), max(keep, _CTX_KEEP_DEFAULT)
    else:
        soft, keep = _CTX_SOFT_DEFAULT, _CTX_KEEP_DEFAULT
    _CTX_SOFT_LIMIT = _env_int("OWL_CTX_SOFT_LIMIT", soft)
    _CTX_KEEP_BUDGET = _env_int("OWL_CTX_KEEP_BUDGET", keep)
    return _CTX_SOFT_LIMIT, _CTX_KEEP_BUDGET


def _spill_seg():
    """本次作业的存档段名：job_id（有）否则进程号；只留 [A-Za-z0-9_-]、截 80 字（与后端工作区段名同一把尺）。"""
    jid = ""
    try:
        from . import tools as _t  # 运行期惰性 import：tools 早已加载，绝不造环形依赖

        jid = str(getattr(_t, "_JOB_ID", "") or "").strip()
    except Exception:  # noqa: BLE001
        jid = ""
    seg = re.sub(r"[^A-Za-z0-9_-]", "_", jid)[:80] if jid else ""
    return seg or ("pid%d" % os.getpid())


def _spill_path():
    """本次压缩的"上下文转存"文件路径——**每次现算、绝不缓存进程级变量**。

    落在受管根 <managed_root>/_context_archive/<job_id 或 pid>.jsonl：
      · 会话运行时受管根＝workspace/conv-<id>，随 chat/conversations.ts purgeWorkspaceOf 在删对话时一起清；
      · 无会话根的定时任务/通道 → <数据根>/workspace/_context_archive/<job_id>.jsonl；
      · **绝不按天 TTL 删除**（对话还在，30 天前的归档照样读得回来）。
    常驻 chat-serve 按用户复用进程、OWLAGENT_FS_ROOT 每轮才下发，所以路径必须现算——
    旧版进程级缓存会让一个用户的所有会话写进同一个文件（本轮修掉的正是它）。
    """
    from . import fsafety  # 惰性 import（fsafety 只依赖标准库，无环形风险）

    root = fsafety.managed_root() / "_context_archive"
    root.mkdir(parents=True, exist_ok=True)
    return str(root / (_spill_seg() + ".jsonl"))


def _spill_path_fallback():
    """受管根写不进（磁盘满/只读挂载/被杀软锁）时的兜底落点（系统临时目录）——
    受管根失败先回落一次；两条路都断了必须明确报告失败，由压缩调用方保留原文。"""
    return os.path.join(tempfile.gettempdir(), "owlagent_上下文转存_%s.jsonl" % _spill_seg())


# 压缩纪元：每批旧轮完整归档成功、可以裁出上下文后才 +1。「刚读过不再重贴」的登记带着它——
#   旧轮被裁掉后那份内容已不在模型手里，登记随之失效；归档失败保留原文时绝不推进。
COMPACT_EPOCH = 0


# 工具参数计量和 JSONL 归档共用相同的无状态编码器，避免逐条创建 JSONEncoder。
_encode_record = json.JSONEncoder(ensure_ascii=False).encode


def _spill_dropped(dropped):
    """把准备裁掉的中间旧记录续写到存档文件——每条 JSONL 忠实保存、带一行批次表头，纯 LF。
    受管根写失败 → 回落系统临时目录再写一次；完整写入并关闭文件后才推进纪元、计数和最近路径。
    返回**这一批真正写成功**的路径；没有记录 → 空串；两条路都失败 → None，调用方必须保留原文。"""
    if not dropped:
        return ""
    global _SPILL_COUNT, _LAST_SPILL, COMPACT_EPOCH
    total = _SPILL_COUNT + len(dropped)
    for _mk in (_spill_path, _spill_path_fallback):
        try:
            path = _mk()
            with open(path, "a", encoding="utf-8", newline="") as f:
                f.write(
                    "# 上下文压缩转存 | %s | 本批 %d 条 · 累计 %d 条\n"
                    % (time.strftime("%Y-%m-%d %H:%M:%S"), len(dropped), total)
                )
                for rec in dropped:
                    f.write(_encode_record(rec) + "\n")
            _SPILL_COUNT = total
            _LAST_SPILL = path
            COMPACT_EPOCH += 1
            return path
        except Exception:  # noqa: BLE001 换第二条归档路；两条都失败时由调用方保留原文
            continue
    return None


def _content_len(c):
    """粗估一条消息/项的字符数（content 可能是字符串或 vision 的数组）。"""
    if isinstance(c, str):
        return len(c)
    if isinstance(c, list):
        n = 0
        for part in c:
            if isinstance(part, dict):
                n += len(part.get("text") or "")
                u = part.get("image_url")
                if isinstance(u, dict):
                    n += min(len(u.get("url") or ""), 2000)  # openai /chat 内联图：{image_url:{url}}，计入但封顶
                elif isinstance(u, str):
                    n += min(len(u), 2000)                    # 字符串形态的内联图地址，同样计入封顶
        return n
    return 0


def _openai_msg_len(m):
    n = _content_len(m.get("content"))
    for tc in m.get("tool_calls") or []:
        fn = tc.get("function") or {}
        n += len(fn.get("name") or "") + len(fn.get("arguments") or "")
    return n


# ============== 归档摘要（被裁的往返压成一条可读摘要，全文落盘可回读）==============


class _ArchiveNote(InternalNote):
    """只在本轮消息列表里标识归档。JSON 仍是普通消息，不靠用户或工具能写出的前缀判别。"""
    requests = ()


def _is_archive_note(m):
    return isinstance(m, _ArchiveNote)


class HistoryMeter:
    """一个模型循环一份。循环只向尾部追加，整段替换和溢出救援时重新计量。"""
    def __init__(self):
        self.reset()

    def reset(self):
        self.items = self.last = self.measure = None
        self.count = self.total = 0
        self.epoch = COMPACT_EPOCH

    def size(self, items, measure):
        if (items is not self.items or self.measure is not measure or COMPACT_EPOCH != self.epoch
                or len(items) <= self.count or not self.count or items[self.count - 1] is not self.last):
            self.reset()
        for index in range(self.count, len(items)):
            msg = items[index]
            if not _is_archive_note(msg):
                self.total += measure(msg)
        self.items, self.measure = items, measure
        self.count = len(items)
        self.last = items[-1] if items else None
        return self.total


def _digest_text(v, cap):
    """把任意值压成一行不超过 cap 字的摘要（空白折成单空格；截断加省略号）。
    先按 cap 的四倍粗切再做空白归并——被裁的工具结果动辄几十万字，整段跑正则纯属白烧 CPU。"""
    s = v if isinstance(v, str) else _encode_record(v)
    long = len(s) > cap * 4
    s = re.sub(r"\s+", " ", s[: cap * 4]).strip()
    return s[:cap] + ("…" if (long or len(s) > cap) else "")


def _plain_text(rec):
    """取一条记录里的纯文字（字符串 content 直接用；块数组把各块的 text 串起来）。"""
    c = rec.get("content")
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        return " ".join(str(b.get("text") or "") for b in c if isinstance(b, dict))
    return ""


def _round_digest(rec):
    """把一条被裁的记录压成一行摘要：工具名 + 参数摘要≤120 字 + 结果前 200 字（各通道形态都认）。"""
    parts = []
    role = rec.get("role") or ""
    typ = rec.get("type") or ""
    if typ == "function_call":  # 输入项形态的工具调用记录
        parts.append("%s(%s)" % (rec.get("name") or "工具", _digest_text(rec.get("arguments") or "", 120)))
    elif typ == "function_call_output":
        parts.append("→ 结果：%s" % _digest_text(rec.get("output") or "", 200))
    for tc in rec.get("tool_calls") or []:  # openai 通道
        fn = tc.get("function") or {}
        parts.append("%s(%s)" % (fn.get("name") or "工具", _digest_text(fn.get("arguments") or "", 120)))
    if role == "tool":
        parts.append("→ 结果：%s" % _digest_text(rec.get("content") or "", 200))
    c = rec.get("content")
    if isinstance(c, list):  # anthropic 通道（块数组）
        for b in c:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "tool_use":
                parts.append("%s(%s)" % (b.get("name") or "工具", _digest_text(b.get("input") or {}, 120)))
            elif b.get("type") == "tool_result":
                # 只摘文字。禁止把内联图像的 base64 片段当结果回灌给模型。
                parts.append("→ 结果：%s" % _digest_text(_plain_text(b), 200))
    if not parts:  # 纯文字轮（模型的回复 / 用户的补充）也留一句，绝不出现空行
        txt = _digest_text(_plain_text(rec), 120)
        if txt:
            parts.append(("用户：" if role == "user" else "回复：") + txt)
    return " ".join(parts)


def _coding_working_set_lines():
    """长编程任务压缩时保留当前计划进度、已改文件与最近验证命令（非编程轮返回空列表）。"""
    out = []
    try:
        from . import tools as _t
        plan = getattr(_t, "_CODING_PLAN", None) or []
        if plan:
            steps = [
                "%s:%s" % (s.get("status") or "pending", _digest_text(s.get("text") or s.get("title") or "", 28))
                for s in plan[:10] if isinstance(s, dict)
            ]
            if steps:
                out.append("· 当前编程工作集·计划进度：" + " | ".join(steps))
        changed = getattr(_t, "_FILES_CHANGED_TURN", None) or []
        if changed:
            names = [
                "/".join([seg for seg in str(f.get("path") or "").replace("\\", "/").split("/") if seg][-2:])
                for f in changed[:12] if isinstance(f, dict) and f.get("path")
            ]
            if names:
                out.append("· 本轮已改文件：%s" % ("、".join(names)))
        last_cmd = getattr(_t, "_LAST_RAN_CMD", "") or ""
        if last_cmd:
            out.append("· 最近执行命令：%s" % _digest_text(last_cmd, 80))
    except Exception:  # noqa: BLE001
        return []
    return out


_REQUEST_COUNT = 8
# 仅影响历史摘录的位置，不改变当前消息、角色或工具权限。
_CHANGES = ("更正", "纠正", "修正为", "改为", "改成", "作废", "撤销", "不再使用", "为准",
            "correction", "actually", "replace with", "instead use", "corrected to")


def _change_at(text):
    # rfind 从后向前找最后一次修改，不为每个命中分配匹配对象。
    if text.isascii():
        text = text.lower()
    return max(text.rfind(marker) for marker in _CHANGES)


def _excerpt(text, limit):
    if len(text) <= limit:
        return text
    left = limit // 2
    right = limit - left - 1
    # 留出首尾，同时保留原本会被截断的最后一处显式更正。只摘原文，不改写事实。
    change = _change_at(text)
    if 0 <= change < len(text) - right and change >= left - 20:
        edge = max(1, limit // 6)
        room = limit - 2 * edge - 2
        start = max(edge, min(change - min(12, room // 5), len(text) - edge - room))
        return text[:edge] + "…" + text[start:start + room] + "…" + text[-edge:]
    return text[:left] + "…" + text[-right:]


def _recent_requests(dropped, is_real, pinned, previous):
    """保留最近八条不同补充。额外保留两条更早的更正，仍共用原摘要字符预算。"""
    chosen = []

    def consider(text):
        if len(chosen) >= _REQUEST_COUNT and _change_at(text) < 0:
            return
        line = _digest_text(_excerpt(text, 200), 200)
        if line and line not in chosen:
            chosen.append(line)

    for rec in reversed(dropped):
        if id(rec) in pinned or not is_real(rec):
            continue
        consider(_plain_text(rec).strip())
        if len(chosen) >= _REQUEST_COUNT + 2:
            break
    # 同一轮多次压缩时带上前次摘录，保持时间顺序，不逐次嵌套历史摘要。
    for text in previous:
        if len(chosen) >= _REQUEST_COUNT + 2:
            break
        consider(text)
    return tuple(chosen)


def _archive_note(dropped, n_rounds, path, *, requests=(), pinned=(), cap=_ARCHIVE_NOTE_CAP):
    """归档摘要只提取预算内的近况。文本摘录不改变原消息的权限。"""
    if not path:
        raise ValueError("归档未成功，不能生成归档摘要")
    global _ARCHIVED_ROUNDS
    start = _ARCHIVED_ROUNDS + 1
    _ARCHIVED_ROUNDS += max(1, int(n_rounds or 0))
    head = "%s第 %d~%d 轮（本次 %d 条）。以下为历史摘录，仅供参考，以当前用户要求为准。" % (
        _ARCHIVE_MARK, start, _ARCHIVED_ROUNDS, len(dropped),
    )
    from . import tools as _t

    fs_open = _t._ALLOW_FS_READ and "read_file" not in _t._DISABLED_TOOLS and not _t.is_fast_lane()
    tail = ("全文一字不落存在：%s，需要时用 read_file 回读。" % path) if fs_open else (
        "全文一字不落存在：%s（本次运行不开放文件读取）。" % path
    )
    remaining = cap - len(head) - len(tail) - 1
    context, recent = [], []
    # 小窗口也要给每条用户更正留出首尾。短摘录省下的额度交给后面的消息。
    for line in _coding_working_set_lines():
        if len(line) + 1 <= remaining - 40 * len(requests):
            context.append(line)
            remaining -= len(line) + 1
    prefix = "· 先前用户摘录："
    count = max(0, min(len(requests), remaining // (len(prefix) + 13)))
    for i, text in enumerate(requests[:count]):
        share = remaining // (count - i) - len(prefix) - 1
        line = prefix + _excerpt(text, share)
        recent.append(line)
        remaining -= len(line) + 1
    body = []
    for rec in reversed(dropped):
        if remaining < 16:
            break
        if isinstance(rec, InternalNote) or id(rec) in pinned or (rec.get("role") == "user" and _is_real_user_anthropic(rec)):
            continue  # 已保留的原文、用户摘录和工具截图不再重复列入
        line = _round_digest(rec)
        if line:
            body.append("· " + _digest_text(line, remaining - 4))
            remaining -= len(body[-1]) + 1
    return "\n".join([head, *context, *reversed(recent), *reversed(body), tail])


def _is_real_user_openai(m):
    """openai：真实用户消息＝role=user（该通道的工具结果 role=tool，天然不混）。"""
    if m.get("role") != "user" or isinstance(m, InternalNote):
        return False
    content = m.get("content")
    if isinstance(content, list) and len(content) > 1:
        from .agentreceipts import _TOOL_IMAGE_NOTE
        if content[0] == {"type": "text", "text": _TOOL_IMAGE_NOTE} and all(
                isinstance(b, dict) and b.get("type") == "image_url" for b in content[1:]):
            return False
    return True


def _is_real_user_anthropic(m):
    """anthropic：真实用户消息＝role=user 且 content 块里**没有** tool_result（含 tool_result 的是工具回灌，不算）。"""
    if m.get("role") != "user" or isinstance(m, InternalNote):
        return False
    c = m.get("content")
    if isinstance(c, list):
        return not any(isinstance(b, dict) and b.get("type") == "tool_result" for b in c)
    return True


def _pin_of(rest, is_real):
    """在 rest 里找**最后一条**真实用户消息（＝用户当前正在做的那件事）；没有则 None。"""
    for m in reversed(rest):
        if is_real(m):
            return m
    return None


def _is_volatile_carrier(m):
    """是不是「带着本轮情境（易变段后置·prompt.attach_volatile）的那条用户消息」——各通道形态都认
    （字符串 content 以 VOLATILE_HEAD 开头 / 块数组里第一块文字 text·input_text 以它开头）。"""
    if not isinstance(m, dict) or m.get("role") != "user":
        return False
    c = m.get("content")
    if isinstance(c, str):
        return c.startswith(VOLATILE_HEAD)
    if isinstance(c, list):
        for b in c:
            if isinstance(b, dict) and b.get("type") in ("text", "input_text"):
                return str(b.get("text") or "").startswith(VOLATILE_HEAD)
    return False


def _anthropic_msg_len(m):
    """粗估一条 Messages 消息的字符数（content 可为字符串或块数组；计入文字/工具入参/工具结果/内联图）。"""
    c = m.get("content")
    if isinstance(c, str):
        return len(c)
    if not isinstance(c, list):
        return 0
    n = 0
    for b in c:
        if not isinstance(b, dict):
            continue
        n += len(b.get("text") or "")
        if b.get("type") == "tool_use":
            n += len(_encode_record(b.get("input") or {}))
        elif b.get("type") == "tool_result":
            rc = b.get("content")
            if isinstance(rc, str):
                n += len(rc)
            elif isinstance(rc, list):  # 看屏幕：tool_result 内联了文字+image 块
                for ib in rc:
                    if not isinstance(ib, dict):
                        continue
                    n += len(ib.get("text") or "")
                    isrc = ib.get("source")
                    if isinstance(isrc, dict):
                        n += min(len(isrc.get("data") or isrc.get("url") or ""), 2000)
        src = b.get("source")
        if isinstance(src, dict):
            n += min(len(src.get("data") or src.get("url") or ""), 2000)
    return n


def _compress(messages, size_of, is_real, archive_errors, meter=None, force_level=None):
    """两协议共用截断点。一次倒序扫描确定连续后缀，只在 assistant 处切分整轮。"""
    if not messages or (is_real is _is_real_user_anthropic and messages[0].get("role") != "user"):
        return messages
    if meter is None:
        total = sum(size_of(m) for m in messages if not _is_archive_note(m))
    else:
        total = meter.size(messages, size_of)
    soft, keep = _CTX_SOFT_LIMIT, _CTX_KEEP_BUDGET
    if force_level is not None:
        target = total * 0.6 ** max(1, int(force_level or 1))
        soft, keep = max(1, min(soft, int(target))), max(1, min(keep, int(target / 2)))
    if total <= soft:
        return messages

    clean = [m for m in messages if not _is_archive_note(m)]
    head = 0
    while head < len(clean) and (clean[head].get("role") in ("system", "developer") or is_real(clean[head])):
        head += 1
    budget = max(keep - _ARCHIVE_NOTE_CAP, keep // 2)
    cut = None
    used = kept_size = 0
    for i in range(len(clean) - 1, head - 1, -1):
        used += size_of(clean[i])
        if cut is not None and used > budget:
            break
        if clean[i].get("role") == "assistant":
            cut, kept_size = i, used
    if cut is None or cut <= head:
        return messages

    dropped = clean[head:cut]
    pin = _pin_of(clean, is_real)
    # 续轮、换家会在末尾补一条工作记录。用户最近的真实要求与最新进展需要分别保留。
    progress = next((m for m in reversed(clean) if isinstance(m, WorkNote)), None)
    handoff = next((m for m in reversed(clean) if isinstance(m, HandoffNote)), None)
    pinned = [m for m in dropped
              if m is pin or m is progress or m is handoff or (_is_volatile_carrier(m) and is_real(m)) or m.get("role") in ("system", "developer")]
    if len(dropped) == len(pinned):
        return messages
    # 大体积固定前缀或最后一轮把阈值撑满时，裁掉几个短句反而会让归档说明更长。
    saved = total - kept_size - sum(size_of(m) for m in clean[:head]) - sum(size_of(m) for m in pinned)
    if saved < 512:
        return messages
    path = _spill_dropped(dropped)
    if not path:
        if archive_errors is not None:
            archive_errors.append(CTX_ARCHIVE_FAILURE)
        return messages
    rounds = sum(m.get("role") == "assistant" for m in dropped)
    # 摘录中可能有网页、用户及工具原文，不能提升为系统指令。
    previous = next((m.requests for m in messages if _is_archive_note(m)), ())
    pinned_ids = {id(m) for m in pinned}
    requests = _recent_requests(dropped, is_real, pinned_ids, previous)
    cap = min(_ARCHIVE_NOTE_CAP, max(512, keep // 2), saved - 1)
    note = _ArchiveNote(role="user", content=_archive_note(
        dropped, rounds, path, requests=requests, pinned=pinned_ids, cap=cap))
    note.requests = requests
    if meter is not None:
        meter.reset()
    front = clean[:head] + pinned
    # 最新补充早于一长串工具回执时也应排在旧摘录之后。再次压缩时它可能已经在 head 里。
    pin_at = next((i for i, m in enumerate(front) if m is pin), -1)
    if pin_at > 0 and any(is_real(m) for m in front[:pin_at]):
        front.insert(pin_at, note)
    else:
        front.append(note)
    return front + clean[cut:]


def _compress_openai(messages, archive_errors=None, meter=None):
    return _compress(messages, _openai_msg_len, _is_real_user_openai, archive_errors, meter)


def _compress_anthropic(messages, archive_errors=None, meter=None):
    return _compress(messages, _anthropic_msg_len, _is_real_user_anthropic, archive_errors, meter)


# —— 上下文超窗后的就地救援（2026-09-15 优化盘点）——
#   模型报「输入超出上下文窗口」时，平常的压缩阈值显然估松了（它只数对话，不数工具说明与系统提示）。
#   救法：同一家、同一轮，把阈值临时压到本轮现有体量的 60%（第二次 36%）强制压一次，归档成功后原样重发——
#   规矩与平常压缩一字不差（首尾钉住、被裁的过程明细原文落盘可回读），只是往前留的轮数更少；绝不换家、不重跑已做完的工具。
#   双路归档失败则保留原列表、把失败附到原 HTTPError，绝不替换成较短列表重发。
CTX_OVERFLOW_NUDGE = "内容超出了模型一次能读的上限，已自动压缩较早的过程明细（原文已存档、可回读）后接着做…"
CTX_OVERFLOW_RETRY_CAP = 2

_FORCE_COMPRESSORS = {
    "openai": (_openai_msg_len, _is_real_user_openai),
    "anthropic": (_anthropic_msg_len, _is_real_user_anthropic),
}


def force_compress(kind, items, level=1, archive_errors=None):
    """只缩本次调用的预算，不改进程级阈值。归档失败或没有可裁的旧轮时返回原对象。"""
    size_of, is_real = _FORCE_COMPRESSORS[kind]
    return _compress(items, size_of, is_real, archive_errors, force_level=level)


def ctx_rescuer(kind, items, cap=CTX_OVERFLOW_RETRY_CAP):
    """给 agentretry._call_with_reconnect 的 rescue 钩子（一次模型调用配一个）：模型报「上下文超窗」→ 把 items **就地**压缩
    （列表对象不换——调用方闭包里拿去重发的就是压缩后的内容）并回一句状态话术；不是超窗 / 已救满 cap 次 / 压不动 → 回 None（照旧上抛）。
    双路归档失败同样回 None，并把失败附加到原 HTTPError 的缓存正文；不替换 items、不发成功话术、不重发。"""
    tries = {"n": 0}

    def _rescue(err):
        from .agentretry import is_context_overflow, err_body  # 惰性：两个族互不在模块级 import
        if tries["n"] >= cap or not is_context_overflow(getattr(err, "code", 0), err_body(err)):
            return None
        tries["n"] += 1
        archive_errors = []
        shrunk = force_compress(kind, items, tries["n"], archive_errors)
        if shrunk is items:
            if archive_errors:
                body = err_body(err)
                suffix = "\n" + archive_errors[-1]
                if not body.endswith(suffix):
                    err._body_text = body + suffix
            return None
        items[:] = shrunk
        return CTX_OVERFLOW_NUDGE

    return _rescue
