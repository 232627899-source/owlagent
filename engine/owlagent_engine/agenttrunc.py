# -*- coding: utf-8 -*-
"""agenttrunc —— 主循环·「输出被截断」感知族（2026-09-05·T112·第七族）：

两条通道各自的「这次输出是被单次上限截掉的」信号
（openai 兼容 finish_reason='length' /
Anthropic message_delta.delta.stop_reason='max_tokens'）统一记进本次调用的 _state['truncated']，循环据此做三件事：

 · 正文被截、且这一轮没有工具调用 → 自动追加一句「从停下的地方接着写完」再跑一段，把长稿一段段续完——
   **绝不丢字**（用户「不限产出」：过去这里是静默收尾，用户拿到的就是半句话）；
 · 工具参数被截（那段 arguments 是半截 JSON）→ **只**把解析不出来的那几个调用挡下不执行、回灌一条诚实指引
   （改用 write_file 分段落盘 / 用 source_path 传路径），能解析的照常执行——绝不因为「这一轮被截断」就把
   整轮工具全废掉；
 · 本轮什么都没产出（无正文、无工具、无图、无文件）→ 由循环抛 _Recoverable，交回退链换模型 / 上层如实收尾，
   绝不再静默 done 成一个空气泡（用户真机「问了没反应，对着空气泡发呆」的一类病根）。

本族只出**判定与物料**，不碰各条循环的编排（各循环按自己协议形状 append 消息）。
"""
import json


def trunc_resume_cap():
    """「达到单次输出上限、自动接着写」的续写次数上限——与「网络断了续写」(_MIDSTREAM_RESUME_CAP=3) **刻意分开计数**：
    那条防的是网络抖动（3 次足够），本条撑的是「十万字长稿分段写完」，共用一个小额度会把长稿卡死在第 3 段
    ＝给「不限产出」凭空加了个新上限（铁律 0）。
    有人 40 段 / 无人值守 80 段（配合 can_resume 的进度闸，正常任务永远到不了；真到了也已写出几十万字）。"""
    from . import agent as _ag  # 调用期解析宿主面（与 agentretry._reconnect_cap 同款缝：tests 打桩 agent._UNATTENDED 照旧穿透）
    return 80 if _ag._UNATTENDED else 40


TRUNC_STATUS = "输出达到单次上限，正在接着写…"

TRUNC_CONTINUE_NUDGE = (
    "（上一条回复写到**单次输出上限**被截断了——不是你写完了。请从你刚才停下的地方**接着写完**："
    "不要重新开头、不要重复已写过的内容、不要道歉或解释，直接续写直到完整收尾。）"
)

# 空回复的收尾话术：措辞**刻意避开**前端 friendlyError 的触发词（网络/超时/限流/额度/密钥/引擎/地区…），
# 好让这句原样透给用户，不被泛化分支劫持成「被限流或额度不足」之类的错话
# （与「满负荷」「地区受限」两句同款做法·门禁钉死）。
EMPTY_REPLY_MSG = "这次模型一个字都没返回（空回复），已自动改用备用模型接着答。"

TRUNC_ARG_STATUS = "工具参数被输出上限截断，已让它改用分段落盘的做法重来…"

ARG_TRUNC_HEAD = "参数被输出上限截断，这次调用**没有执行**（残缺参数一律不执行，免得写出半截文件、做出半截动作）。"
ARG_TRUNC_GUIDE = (
    "请改用**分段落盘**重做：先用 write_file 写第一段，再用 write_file 的追加模式（mode='append'）逐段补齐；"
    "需要把长内容交给别的工具时，用 source_path 传文件路径，不要把全文塞进参数里。"
)


def mark_truncated(state):
    """把「这次输出是被单次上限截掉的」记进本次调用的 state；state 为 None（调用方没参与）＝静默不做事。"""
    if state is not None:
        state["truncated"] = True


def openai_finish_truncated(choice):
    """openai 兼容 SSE 的这一块 choice 是不是「因长度被截断」——认 length / max_tokens / max_output_tokens
    三种写法（各家措辞不一，只认 'length' 会漏掉一半国产/中转通道）。"""
    if not isinstance(choice, dict):
        return False
    fr = choice.get("finish_reason")
    return isinstance(fr, str) and fr.strip().lower() in ("length", "max_tokens", "max_output_tokens")


def anthropic_delta_truncated(obj):
    """Anthropic message_delta 的 stop_reason 是不是 max_tokens。"""
    return (((obj or {}).get("delta") or {}).get("stop_reason")) == "max_tokens"


def looks_truncated_json(raw):
    """这串 arguments 看着像不像「JSON 写到一半被截断」——以 { 开头、却没以 } 收尾。

    **一处真源**：循环侧（截断分拣）与 tools.run_tool（执行层兜底）共用同一把尺。
    刻意要求以 { 开头：某些弱模型直接把自然语言塞进 arguments（'查询北京天气'），那不是截断、
    照旧退回 {} 让工具自己报缺参——绝不把它误判成截断、给一段风马牛不相及的指引。"""
    s = (raw or "").strip() if isinstance(raw, str) else ""
    return s.startswith("{") and not s.endswith("}")


def split_truncated_calls(tool_calls, truncated):
    """本轮被截断时，把工具调用分成「参数完整、照常执行」与「参数是半截 JSON、不能执行」两拨，
    返回 (ok, broken)。broken 的每一项就地做两件事：把半截原文挪到 truncated_raw 备查，
    arguments 归一成 "{}"（回灌给模型时必须是合法 JSON，否则某些通道当场 400）。

    truncated 为假 → 原样返回 (tool_calls, [])：非截断路径逐字节零回归。

    ★ 铁律 0：绝不因为「这一轮被截断」就把整轮工具全废掉——一轮里往往只有**最后一个**调用是半截的，
      前面几个参数完整、该跑照跑（一刀切会把已经完整的调用一起废掉＝白丢一轮已完成的活）。"""
    if not truncated or not tool_calls:
        return tool_calls, []
    ok, broken = [], []
    for tc in tool_calls:
        raw = (tc.get("arguments") or "").strip()
        if not raw:
            ok.append(tc)  # 空参数是合法形态（无参工具），不算截断残缺
            continue
        try:
            v = json.loads(raw)
        except (ValueError, TypeError):
            v = None
        if isinstance(v, dict):
            ok.append(tc)
            continue
        tc["truncated_raw"] = raw
        tc["arguments"] = "{}"
        broken.append(tc)
    return ok, broken


def arg_truncated_result(tc):
    """给「参数被截断、没执行」的那次调用回灌的工具结果文本：说清没执行 + 给出不会再被截断的做法 +
    附上它写到哪儿的片段（诚实收口：绝不静默把参数吞成 {} 再拿空参去跑，那才是真机里「文件写了个空壳」的病根）。"""
    raw = (tc.get("truncated_raw") or tc.get("arguments") or "")[:400]
    return f"{ARG_TRUNC_HEAD}{ARG_TRUNC_GUIDE}\n（你这次写到的参数片段：{raw}…）"


def can_resume(text, resumes):
    """还能不能再「接着写」：这一段真续出了新内容（进度闸——一个字都没续出来就停，防上游抽风时空转），
    且没超上限。"""
    return bool((text or "").strip()) and resumes < trunc_resume_cap()


def should_resume(state, tool_calls, broken, text, resumes):
    """这一轮该不该「因达到输出上限而自动接着写」：被截断 + 这一轮没有工具调用 + 还续得动。"""
    return bool(state.get("truncated")) and not tool_calls and not broken and can_resume(text, resumes)


def watch_autodeliver(gen, flag):
    """转发「收尾兜底交付」的事件，顺手记下有没有真出文件（真出了＝本轮有产出，不能算空回复）。"""
    for ev in gen:
        if isinstance(ev, dict) and ev.get("type") == "file":
            flag["file"] = True
        yield ev


def is_empty_round(any_out, delivered_file, autodelivered, state):
    """本轮到底是不是「一个字都没返回」的空回合。四道豁免绝不误杀：
    正文/工具产出过、本轮真给过文件、兜底交付真出了文件、或本次调用置过 answered
    （「这一轮只出了图、没有正文」正是靠最后这条不被误判成空回复）。"""
    return not (any_out or delivered_file or bool(autodelivered.get("file")) or bool(state.get("answered")))


def clamp_max_output(v):
    """把用户配的「单次最大输出」规整成正整数；没配 / 非法 / ≤0 → None（＝这个参数一个字都不下发、行为零回归）。"""
    try:
        n = int(v)
    except (TypeError, ValueError):
        return None
    return n if n > 0 else None
