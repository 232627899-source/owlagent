# -*- coding: utf-8 -*-
"""记忆三b·会话后台自动提取——纯提取原语（模型调用经回调注入，离线可测）。

需求/开发文档第三章「记忆·自动提取」：一次对话里，除了模型顺手 `remember` 下来的，
还常有它没记、但确实值得长期记住的稳定事实/偏好。本模块在**后台异步**回顾近段对话、
用轻量模型抽出这些「漏网」的记忆候选，交回后端过 `filterUncovered` 去重后再 `add`——
让「记忆」真正不漏、又绝不重复记、绝不打断对话（提取失败对用户完全无感）。

铁律（与 `remember` 工具 / `tools.memory_event` **完全对齐**，绝不另立一套形状）：
  · 只抽**稳定、跨会话有用**的事实/偏好；一次性任务细节绝不抽（否则记忆越滚越脏）。
  · 候选形状＝ `memory_event` 的输出：{kind, text, important[, category, rationale, appliesWhen]}，
    kind∈{fact,preference}、category∈{feedback,project,reference}，字段长度上限一致（text≤300 等）。
  · 模型没返回 / 返回不是 JSON 数组 / 空 → 返回 []（绝不编造、绝不抛、绝不连累对话）。
  · 纯函数：模型补全经 `complete_fn(system, user) -> str | None` 注入，全程离线可测、无网络无子进程。
"""

import re
import json

from .agentthink import _strip_think  # 助手话里的思考过程不进回顾（与交付物各出口同一口径）

# 与 tools.memory_event 一致的长度上限（一处口径，改这里就全改）。
_TEXT_CAP = 300
_RATIONALE_CAP = 200
_APPLIES_CAP = 200
# 回顾对话的字符上限：只喂最近这么多字（从末尾往回攒），既聚焦近段、又给轻量模型一个有界输入。
_TRANSCRIPT_CAP = 12000
# 一轮最多抽多少条候选，防模型一次吐一大串把记忆冲脏（后端还会再去重）。
_MAX_CANDIDATES = 8
# 「已经记住的」清单塞进提示的上限：最多列这么多条、累计这么多字（防长期积累后把提示撑爆，也给轻量模型有界输入）。
# 由上游按「时近优先」排序后传入，超上限即止＝留下的是最该拿来比对的近期记忆。
_KNOWN_MAX = 150
_KNOWN_CAP = 8000

_VALID_KINDS = ("fact", "preference")
_VALID_CATEGORIES = ("feedback", "project", "reference")
# 时效 / 情境（2026-09-21）：与 memevents.memory_event 同一套口径（validity 三档·topic≤60·validUntil≤40）。
_VALID_VALIDITIES = ("durable", "situational", "temporal")
_TOPIC_CAP = 60
_UNTIL_CAP = 40


def _strip_to_array(text):
    """去掉 ```json … ``` / ``` … ``` 围栏，取出最外层方括号包裹的 JSON 数组主体；取不出就返回去栏后的原串。

    与 brandstyle._strip_json_fences 同法，但这里要的是**数组** [...]（候选是一串），故定位方括号而非花括号。
    """
    s = (text or "").strip()
    s = re.sub(r"^```[a-zA-Z]*\s*", "", s)
    s = re.sub(r"\s*```$", "", s).strip()
    i = s.find("[")
    j = s.rfind("]")
    if i >= 0 and j > i:
        return s[i : j + 1]
    return s


def build_transcript(messages, max_chars=_TRANSCRIPT_CAP):
    """把最近的对话消息拼成「用户：… / 助手：…」的可读记录，从末尾往回攒到约 max_chars（聚焦近段、有界）。

    只认 role∈{user,assistant} 且 content 为非空字符串的消息（system/工具事件不进回顾）。
    返回按时间正序的记录串；没有可用内容 → 空串。
    """
    if not isinstance(messages, list):
        return ""
    rows = []
    for m in messages:
        if not isinstance(m, dict):
            continue
        role = m.get("role")
        if role not in ("user", "assistant"):
            continue
        content = m.get("content")
        if role == "assistant" and isinstance(content, str):
            content = _strip_think(content)  # 2026-09-26 云端自检：思考过程被当成对话抽进长期记忆、还挤占回顾篇幅
        if not isinstance(content, str) or not content.strip():
            continue
        who = "用户" if role == "user" else "助手"
        rows.append(f"{who}：{content.strip()}")
    # 从最后一条往回攒，够 max_chars 就停（保留最近的上下文），再翻回正序。
    picked, total = [], 0
    for row in reversed(rows):
        if picked and total + len(row) > max_chars:
            break
        picked.append(row)
        total += len(row) + 1
    picked.reverse()
    return "\n".join(picked)


def _format_known(existing):
    """把「已经记住的」记忆正文列成一段带**语义去重强指令**的提示块；existing 空/无有效条目 → 空串。

    为什么要这段：后端 filterUncovered 只能按字面 token 覆盖去重，拦得住「一字不差」的重复，却拦不住
    「换个说法的同一件事」（如「百财菜卖有机白菜」vs「百财菜是做有机白菜的品牌」——用词不同、覆盖率不够）。
    语义等价只有模型判得准，所以把已记内容**明列**给它，命令它「意思相同的哪怕换了说法也绝不再抽」。
    existing 为空时返回 ""——此时提示里根本不出现该段（向后兼容·零回归），绝不留悬空引用。

    有界：最多 _KNOWN_MAX 条、累计 _KNOWN_CAP 字（超出即止，靠上游按时近排序保证留下的是最该比对的近期记忆）；
    逐条去空白、按归一文本去重，绝不把巨串塞进轻量模型。
    """
    if not isinstance(existing, (list, tuple)):
        return ""
    seen, lines, total = set(), [], 0
    for item in existing:
        if not isinstance(item, str):
            continue
        t = item.strip()
        if not t:
            continue
        key = re.sub(r"\s+", "", t).lower()
        if key in seen:
            continue
        row = "- " + t
        if lines and total + len(row) > _KNOWN_CAP:
            break
        seen.add(key)
        lines.append(row)
        total += len(row) + 1
        if len(lines) >= _KNOWN_MAX:
            break
    if not lines:
        return ""
    return (
        "【已经记住的（下面这些都已在长期记忆里·意思相同的绝不要再抽）】\n"
        + "\n".join(lines)
        + "\n凡是与上面任何一条**意思相同**的——哪怕换了说法、换了角度、只是措辞或详略不同、"
        "或只是同一件事的另一个侧面——都**绝不要再抽**（同一件事只记一次，重复记只会越记越乱）。"
        "只抽上面清单里**确实没有、且值得长期记住**的新增稳定信息；拿不准算不算重复就当重复、宁可不抽。\n\n"
    )


def _build_prompts(transcript, existing=None):
    """产出 (system, user) 两段提取提示——把「抽什么/绝不抽什么/输出什么形状」讲死，逼模型只吐 JSON 数组。

    existing：已经记住的记忆正文列表（可空，由后端按时近排序、有界后传入）。非空时把它们**明列**进提示，
    并强命令模型「凡与其中任何一条意思相同的——哪怕换了说法/角度/详略——都绝不再抽」，从源头掐掉**语义近重复**
    （后端 filterUncovered 只按字面 token 覆盖去重、拦不住换个说法的同一件事，语义等价只有模型判得准）。
    existing 为空 → 不注入该段，提示与升级前逐字节一致（向后兼容·零回归）。
    """
    known_block = _format_known(existing)
    system = (
        "你是一个严谨、克制的对话记忆提取器。任务：从给定的用户与助手对话里，"
        "找出**值得长期记住、跨会话仍然有用**的稳定事实或用户偏好，供日后自动调用。"
        "严格只输出一个 JSON 数组，不要任何解释文字、不要 markdown 代码块。宁可少抽、绝不编造。"
    )
    if known_block:
        system += (
            "另外：下面会给出「已经记住的」清单，凡与其中任何一条**意思相同**的——哪怕换了说法、"
            "换了角度、只是措辞或详略不同——都绝不要再抽（同一件事只记一次，别把已记的换个说法又记一遍）。"
        )
    user = (
        "【对话记录】\n"
        f"{transcript}\n\n"
        + known_block
        + "【只抽这两类·且必须稳定长期有用】\n"
        "- 客观事实(fact)：如 老板姓王、公司主营某业务、报价单模板放在哪、团队规模、常用账号口径等；\n"
        "- 用户偏好(preference)：如 汇报要 Word 不要 PPT、称呼习惯、语气/排版偏好、固定工作流等。\n\n"
        "【绝不抽（抽了算错·即「不该存清单」）】\n"
        "- 一次性任务细节（这次要改的某个标题、这次要查的某个数、临时的这一步）；\n"
        "- 只在本轮有意义、下次无关的临时会话状态/临时信息；\n"
        "- 当前对话/附件/知识库里就能直接查到的内容（存了只会重复又过期，要用时现查即可）；\n"
        "- 已经反复出现、明显重复的信息（要用时现查即可，不必再抽一遍）；\n"
        "- 你不确定是否稳定、是否真实的——宁可不抽；\n"
        "- 与这个用户无关的通用常识/百科知识。\n\n"
        "【输出格式】只输出一个 JSON 数组，每个元素形如：\n"
        "{\n"
        '  "kind": "fact" 或 "preference",\n'
        '  "text": "一句话写清要记住的内容（第三人称陈述，如「用户的老板姓王」）",\n'
        '  "important": true 或 false（用户明确说「记住」或反复强调才 true，否则 false）,\n'
        '  "category": 可选，"feedback"（反馈/纠偏）/"project"（项目背景）/"reference"（参考资料指引）,\n'
        '  "rationale": 可选，为什么这么做（反馈/项目类建议填）,\n'
        '  "appliesWhen": 可选，什么时候适用（如「日常业务汇报」「客户要报价」）,\n'
        '  "validity": "durable"（长期：身份/公司/长期习惯，跨所有对话都成立）或 "situational"（一事一议：只对某个客户/项目/这一单成立）或 "temporal"（有时限）,\n'
        '  "topic": validity=situational 时必填，那件事的短名（如「张总报价单」）,\n'
        '  "validUntil": validity=temporal 时必填，到期日 2026-09-26 或原话「本周内」「下周五前」「月底」\n'
        "}\n"
        "分不清长期还是一事一议的，一律填 situational（宁可以后用户提到那件事时再想起，也绝不套到别的事上）。\n"
        "没有任何值得长期记住的内容 → 输出空数组 []。只输出 JSON 数组本身。"
    )
    return system, user


def _normalize_candidate(obj):
    """把模型给的一个候选对象规整成与 tools.memory_event 完全一致的形状；不合格 → None（绝不塞脏数据）。

    kind 归一到 fact/preference（非法即 fact，与 memory_event 同规则）；text 必填非空、截断到 300；
    important 转 bool；category 仅收合法枚举；rationale/appliesWhen 截断到 200（兼容 applies_when 蛇形键）。
    """
    if not isinstance(obj, dict):
        return None
    text = obj.get("text")
    if not isinstance(text, str) or not text.strip():
        return None
    kind = "preference" if obj.get("kind") == "preference" else "fact"
    cand = {"kind": kind, "text": text.strip()[:_TEXT_CAP], "important": bool(obj.get("important"))}
    cat = obj.get("category")
    if cat in _VALID_CATEGORIES:
        cand["category"] = cat
    rationale = obj.get("rationale")
    if isinstance(rationale, str) and rationale.strip():
        cand["rationale"] = rationale.strip()[:_RATIONALE_CAP]
    # 模型被要求用 appliesWhen（驼峰），但偶尔沿用蛇形 applies_when；两键都认，归一到 appliesWhen。
    applies = obj.get("appliesWhen")
    if not (isinstance(applies, str) and applies.strip()):
        applies = obj.get("applies_when")
    if isinstance(applies, str) and applies.strip():
        cand["appliesWhen"] = applies.strip()[:_APPLIES_CAP]
    # 时效 / 情境（2026-09-21）：validity 只认三档；topic / validUntil（兼容蛇形 valid_until）只在给了时带上——缺省形状与从前逐字节一致。
    validity = obj.get("validity")
    if validity in _VALID_VALIDITIES:
        cand["validity"] = validity
    topic = obj.get("topic")
    if isinstance(topic, str) and topic.strip():
        cand["topic"] = topic.strip()[:_TOPIC_CAP]
    until = obj.get("validUntil")
    if not (isinstance(until, str) and until.strip()):
        until = obj.get("valid_until")
    if isinstance(until, str) and until.strip():
        cand["validUntil"] = until.strip()[:_UNTIL_CAP]
    return cand


def parse_candidates(text, max_candidates=_MAX_CANDIDATES):
    """把模型返回的文本解析成规整候选列表（纯函数·门禁友好）：去围栏→取数组→逐个规整→批内按文本去重→限量。

    不是合法 JSON 数组、或一个有效候选都没有 → 返回 []（绝不编造、绝不抛）。
    """
    body = _strip_to_array(text or "")
    if not body:
        return []
    try:
        arr = json.loads(body)
    except Exception:  # noqa: BLE001 不是合法 JSON → 当作没抽到，交由上层如实处理（绝不编造）
        return []
    if not isinstance(arr, list):
        return []
    out, seen = [], set()
    for item in arr:
        cand = _normalize_candidate(item)
        if not cand:
            continue
        key = re.sub(r"\s+", "", cand["text"]).lower()  # 批内去重：忽略空白/大小写，同一句只留一条
        if key in seen:
            continue
        seen.add(key)
        out.append(cand)
        if len(out) >= max_candidates:
            break
    return out


def extract_candidates(messages, complete_fn, max_candidates=_MAX_CANDIDATES, existing=None):
    """从近段对话里抽取「值得长期记住」的记忆候选（纯函数：模型补全经 complete_fn 注入，离线可测）。

    complete_fn(system, user) -> str | None：一次模型补全（返回文本或 None）。
    existing：已经记住的记忆正文列表（可空）。非空时明列进提示、命令模型「意思相同的换个说法也别再抽」，
      从源头掐掉语义近重复（后端 filterUncovered 只按字面覆盖去重、拦不住换个说法的同一件事）；空则退回升级前行为。
    返回候选列表 [{kind, text, important[, category, rationale, appliesWhen]}, …]，形状与 tools.memory_event 一致。
    对话为空 / 无可用模型（complete_fn 返回 None）/ 解析不出 → 返回 []（绝不编造、绝不抛、绝不连累对话）。
    """
    transcript = build_transcript(messages)
    if not transcript.strip():
        return []
    system, user = _build_prompts(transcript, existing=existing)
    try:
        out = complete_fn(system, user)
    except Exception:  # noqa: BLE001 模型通道异常 → 当作没抽到（后台任务，绝不抛给对话）
        return []
    if not out:
        return []
    return parse_candidates(out, max_candidates=max_candidates)
