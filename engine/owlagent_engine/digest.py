"""超长/多文件转写的"分段归纳"（map-reduce 摘要）：组织成文档前，把过长的转写先压成结构化纪要，
避免几十万字一股脑塞进模型上下文导致整体失败（用户 2026-06-11：8 个音频[含 8 小时那条]→整理Word 撑爆）。

策略（对每个"过长的"附件转写分别处理）：
  切块 → 逐块提炼要点(map，**并发**加速、逐块报进度) → 合并成纪要(reduce；合并后仍过大则再降一层)。
归纳失败/无 providers 时**原样放过**（绝不主动破坏内容，最坏退回"可能溢出"，但不会因为归纳本身报错）。
"""

from __future__ import annotations

import contextlib
from contextvars import ContextVar
import urllib.error
import json
import os
import re
import time
import urllib.request

from .net import build_opener, close_http_error, consuming_http_error
from .agentthink import _strip_think  # 交付物出口剥内联思考块（与后端各出口 core/text-clean 同一口径）
from . import agentusage  # T146：提炼/看图这两条旁路调用的 token 与计时，也要进台账（同一把尺）
from .execution_state import begin_run, close_resource, current_run_scope, parallel_indexed, process_restart_required, use_run

# 阈值（单位：字符；中文≈1字1token）。只在**确实很长**(如几小时录音转写)时才归纳——
# 中等长度的文档(几千~两万字)现代模型上下文吃得下，不必归纳（既省好几次模型调用的等待、也不把文档误压成"会议纪要"）。
# —— 上下文预算（用户 2026-08「1M 上下文模型，别再按小模型碎切」）——
#   旧默认(7000/12000/24000)是给小上下文模型的 map-reduce；1M 模型下一次能吃十几万字，碎切成几百块
#   串行归并＝几小时+反复挂。这里按「均衡档」放大：一次喂 ~8 万字、合并后 ~12 万字才再降一层，
#   把几百次串行调用塌成几次大调用（几小时→几分钟）。仍保留分层归并做超大语料兜底，绝不硬截。
#   全部可用环境变量按实际模型上下文调（小模型部署把它们调回 7000/12000/24000 即可，不改代码）。
def _env_int(name: str, default: int) -> int:
    try:
        v = int(os.environ.get(name, "") or 0)
        return v if v > 0 else default
    except (TypeError, ValueError):
        return default


PER_FILE_CHARS = _env_int("OWL_DIGEST_PER_FILE_CHARS", 120000)  # 单个附件文字超过这么长才归纳（1M 模型下中等文档全量过）
CHUNK_CHARS = _env_int("OWL_DIGEST_CHUNK_CHARS", 80000)         # map 每块大小（一次喂大块＝调用次数骤降）
REDUCE_TRIGGER = _env_int("OWL_DIGEST_REDUCE_TRIGGER", 120000)  # 合并后的要点仍超过这么长 → 再降一层（分层归纳）
MAP_WORKERS = _env_int("OWL_DIGEST_MAP_WORKERS", 8)             # map 并发路数（远程模型；本地串行由模型侧/调用方控制）
MAX_REDUCE_DEPTH = _env_int("OWL_DIGEST_MAX_REDUCE_DEPTH", 3)   # 分层归纳最多再降几层；防内容压不动时递归层数失控、空转烧钱（正常 1~2 层就收敛）

_MAP_SYS = (
    "你是会议/录音纪要助理。下面给你的是一段录音转写文字（可能是长录音的其中一段，内容可能不完整、有口语和重复）。"
    "请只提炼这一段里的关键信息：核心议题、重要观点、结论/决策、待办事项、关键数据或案例。"
    "用简洁的要点条目输出，别复述原文、别加客套话；这一段确实没什么实质内容就只回一句「（本段无重点）」。"
)
_REDUCE_SYS = (
    "下面是同一个录音按时间先后分段提炼出的要点。请把它们合并成一份完整、有条理、不重复的纪要："
    "用小标题分组（如「核心议题」「关键观点」「结论与决策」「待办事项」等，按实际内容取舍），"
    "合并同类、去掉重复、保留所有重要信息，按逻辑顺序组织。只输出纪要正文，不要客套。"
)

# —— 高保真·忠实提炼（做PPT/综述/据此做/整理成、逐字/逐段/翻译 等"别偷工减料"意图）——
# 与上面的"会议纪要"截然不同：这里要尽量**保留具体信息**（事实、数据、数字、金额、日期、专有名词、
# 关键原话、条款、案例、步骤、结论），分条目尽量细致、宁可详尽也不遗漏，绝不压成泛泛空话。
# 用户 2026-06-20：据大文档做 PPT／整理时被压成笼统"会议纪要"、丢了细节、不够忠实，要改。
_FAITHFUL_MAP_SYS = (
    "你在处理一份资料的其中一段（可能是文档/手册/合同/报告/规范/方案/转写，可能不完整）。"
    "请忠实、详尽地提炼这一段的全部实质内容：保留所有事实、数据、数字、金额、日期、专有名词、关键原话、"
    "条款、案例、步骤、结论与重要细节，分条目尽量细致地列全，宁可详尽也绝不遗漏要点；"
    "**不要泛泛概括成会议纪要式的空话、不要丢失任何具体信息**。只输出提炼后的要点正文，别加客套；"
    "这一段确实没有实质内容才只回一句「（本段无内容）」。"
)
_FAITHFUL_REDUCE_SYS = (
    "下面是同一份资料按先后分段提炼出的详细要点。请合并成一份**完整、有条理、尽量保留全部具体信息"
    "（事实/数据/数字/原话/条款/案例/步骤）**的结构化材料：按主题分组、合并同类、去掉重复，"
    "但**绝不删减具体信息、绝不压成空泛概括**，按逻辑顺序组织。只输出正文，不要客套。"
)


def _track_response(resp):
    scope = current_run_scope()
    if scope is not None and not scope.track(resp):
        raise FatalModelTimeout("该 Run 代际已终止，迟到的响应已关闭")
    return resp


@contextlib.contextmanager
def _response_scope(resp):
    scope = current_run_scope()
    _track_response(resp)
    try:
        with resp as active:
            yield active
    finally:
        if scope is not None:
            scope.untrack(resp)
        close_resource(resp)


def _usage_emit(provider, label, tokens, timer):
    """只给仍有效的 Run 代际记账；超时后的迟到 usage 一律丢弃。"""
    scope = current_run_scope()
    if scope is not None and not scope.active:
        return False
    from . import tools as _tools
    _tools._task_event(agentusage.event(provider.get("model"), label, tokens, timer))
    return True


# 每次摘要、识图请求都有独立时钟。同一批次另一个工作线程在出字，不能掩盖本请求的停滞。
_MODEL_IDLE_S = 300
_record_progress = ContextVar("digest_model_progress", default=None)


def _text_progress(fragment):
    if isinstance(fragment, str) and fragment.strip():
        note = _record_progress.get()
        if note is not None:
            note(fragment)


def _collect_stream(resp, protocol, timer):
    """摘要与识图共用流式收集。只有真实文本或思考增量延长等待，半截响应不能当完整文档交付。"""
    tokens, parts = {}, []
    complete = False
    for raw in resp:
        line = raw.decode("utf-8", "replace").strip()
        if not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if data == "[DONE]":
            complete = True
            break
        if not data:
            continue
        try:
            obj = json.loads(data)
        except ValueError as err:
            raise RuntimeError("模型返回了不完整的数据片段") from err
        if not isinstance(obj, dict):
            continue
        if obj.get("error") or obj.get("type") == "error":
            error = obj.get("error")
            raise RuntimeError((error.get("message") if isinstance(error, dict) else error) or "模型接口返回错误")
        text = ""
        if protocol == "anthropic":
            kind = obj.get("type")
            if kind == "message_stop":
                complete = True
                break
            if kind == "message_start":
                tokens.update(agentusage.from_anthropic_start(obj))
            elif kind == "message_delta":
                tokens.update(agentusage.from_anthropic_delta(obj))
                complete = complete or bool((obj.get("delta") or {}).get("stop_reason"))
            elif kind == "content_block_delta":
                delta = obj.get("delta") or {}
                if delta.get("type") == "text_delta":
                    text = delta.get("text")
                elif delta.get("type") == "thinking_delta":
                    _text_progress(delta.get("thinking"))
        else:
            if obj.get("usage"):
                tokens.update(agentusage.from_openai_chunk(obj))
            choice = (obj.get("choices") or [{}])[0]
            complete = complete or bool(choice.get("finish_reason"))
            delta = choice.get("delta") or choice.get("message") or {}
            _text_progress(delta.get("reasoning_content") or delta.get("reasoning"))
            text = delta.get("content")
        if isinstance(text, str) and text:
            _text_progress(text)
            timer.first()
            parts.append(text)
    if not complete:
        raise RuntimeError("模型响应提前中断，未收到结束标记")
    return "".join(parts).strip(), tokens


def _openai_request(provider, system, content, timeout):
    url = provider["baseURL"].rstrip("/") + "/chat/completions"
    payload = {
        "model": provider["model"],
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": content}],
        "stream": provider.get("stream") is not False,
    }
    if payload["stream"] and agentusage.wants_usage(url):
        payload["stream_options"] = {"include_usage": True}
    headers = {"Content-Type": "application/json"}
    if provider.get("apiKey"):
        headers["Authorization"] = "Bearer " + provider["apiKey"]
    opener = build_opener(url)

    def send():
        req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
        return opener.open(req, timeout=timeout)

    timer = agentusage.Timer()
    try:
        response = send()
    except urllib.error.HTTPError as exc:
        # 仅明确拒收流式参数的 4xx 才用旧格式协商一次。绝不在超时或已接收结果后重发。
        if exc.code not in (400, 422) or not payload["stream"]:
            raise
        with consuming_http_error(exc):
            exc._body_text = exc.read(4096).decode("utf-8", "replace")
        reason = exc._body_text.lower()
        scope = current_run_scope()
        if ("stream" not in reason and "流式" not in reason) or (scope is not None and not scope.active):
            raise
        if "stream_options" in reason and "stream_options" in payload:
            agentusage.mark_no_usage(url)
        else:
            payload["stream"] = False
        payload.pop("stream_options", None)
        response = send()
    with _response_scope(response) as resp:
        media_type = (getattr(resp, "headers", None) or {}).get("Content-Type", "").lower()
        if "event-stream" in media_type:
            out, tokens = _collect_stream(resp, "openai", timer)
        else:
            # 兼容不支持流或忽略 stream 参数、直接回整包 JSON 的代理。
            obj = json.loads(resp.read().decode("utf-8", "replace"))
            timer.first()
            tokens = agentusage.from_openai_body(obj)
            msg = (obj.get("choices") or [{}])[0].get("message") or {}
            out = (msg.get("content") or "").strip()
    _usage_emit(provider, "openai", tokens, timer)
    return out


def _anthropic_request(provider, system, content, timeout):
    from . import anthropic_chat as _ac
    url = (provider.get("baseURL") or "https://api.anthropic.com/v1").rstrip("/") + "/messages"
    body = {
        "model": provider["model"],
        "max_tokens": _ac.max_tokens(provider["model"]),
        "messages": [{"role": "user", "content": content}],
        "stream": True,
    }
    if system:
        body["system"] = system
    req = urllib.request.Request(url, data=json.dumps(body).encode("utf-8"),
                                 headers=_ac.headers(provider.get("apiKey")), method="POST")
    timer = agentusage.Timer()
    with _response_scope(build_opener(url).open(req, timeout=timeout)) as resp:
        out, tokens = _collect_stream(resp, "anthropic", timer)
    _usage_emit(provider, "anthropic", tokens, timer)
    return out


def _complete_openai(provider, system, user, timeout):
    return _openai_request(provider, system, user, timeout)


def _complete_anthropic(provider, system, user, timeout):
    return _anthropic_request(provider, system, user, timeout)


class FatalModelTimeout(Exception):
    """模型长时间没有进展时，线程可能仍在系统 I/O；当前进程必须退出，由上层从检查点重启。"""
    process_restart_required = True


def _call_with_deadline(fn, deadline_s=_MODEL_IDLE_S):
    """关闭本代际已登记响应并抛致命重启信号；daemon 只保证不阻止退进程，不冒充 I/O 已取消。"""
    import threading

    parent = current_run_scope()
    owned = parent is None
    scope = parent if parent is not None else begin_run()
    from .toolheartbeat import hidden_stream_progress
    box: dict = {}
    window = max(0.0, float(deadline_s))
    deadline = time.monotonic() + window
    guard = threading.Lock()

    def work():
        with use_run(scope):
            hidden = hidden_stream_progress()

            def note(fragment):
                nonlocal deadline
                with guard:
                    now = time.monotonic()
                    if now >= deadline or not scope.active:
                        return
                    deadline = now + window
                hidden(fragment)

            token = _record_progress.set(note)
            try:
                box["out"] = fn()
            except BaseException as e:  # noqa: BLE001 原样带回，保留普通模型失败语义
                box["err"] = e
            finally:
                _record_progress.reset(token)

    th = threading.Thread(target=work, daemon=True)
    th.start()
    try:
        while True:
            with guard:
                remaining = deadline - time.monotonic()
            if remaining <= 0 and th.is_alive():
                scope.close()
                raise FatalModelTimeout(
                    f"单次模型调用持续 {deadline_s} 秒无有效进展；已关闭本代际已登记响应，"
                    "但 urllib 连接建立阶段不能保证取消，必须重启进程并从检查点续做")
            th.join(min(0.05, max(0.0, remaining)))
            if not th.is_alive():
                break
            if not scope.active:
                raise FatalModelTimeout("同一 Run 的另一模型调用已致命超时；本代际响应已关闭，必须重启进程")
        if "err" in box:
            raise box["err"]
        return box.get("out")
    finally:
        if owned:
            scope.close()


# —— 模型调用真计数（2026-08-18·RPA 运行成本台账）：只数真正发往模型的 HTTP 调用 ——
# _complete=纯文字对话调用；_vision_complete=看图（识图）调用。重试的每一发都各数一次（真花了调用就算）。
# RPA 回放引擎跑一次流程前后各取一次快照、差值即「这次运行识图/模型各调了几发」（cli 每次运行独立进程，无并发串账）。
CHAT_CALL_COUNT = 0
VISION_CALL_COUNT = 0


def _complete(provider, system, user, timeout=150):
    global CHAT_CALL_COUNT
    CHAT_CALL_COUNT += 1

    def _go():
        t = provider.get("type")
        if t == "anthropic":
            return _complete_anthropic(provider, system, user, timeout)
        return _complete_openai(provider, system, user, timeout)
    # 有的模型把「想的过程」用 <think> 直接写进正文（2026-09-26 会话日志里真见过）——提炼结果会被整理成文档交给人，
    #   这里统一剥掉；只剩思考、没有正文＝空（与「成功但空内容」同一口径，由调用方照旧如实处理）。
    return _strip_think(_call_with_deadline(_go, max(_MODEL_IDLE_S, int(timeout) + 150)))


# —— 看图（多模态）一次调用：把图喂给用户选的对话模型（识图能力），取回文字 ——
# 用户 2026-06-20：「我切换的大模型也有识图功能」「接一个 OCR、把图纸里的文字识别出来再翻」。
# 扫描件 PDF 的文字长在图片像素里、没有可替换文字层 → 先用对话模型的「识图」把文字连同位置抠出来，
# 再翻译、叠回原图（见 pdfocr）。本组函数与上面两条 _complete_* 一一对应（anthropic / openai 兼容），
# 唯一区别是 user 消息里**带图**；刻意不改动上面的 _complete_*（那是 digest 提炼的命门，零风险）。
def _split_data_url(du):
    """`data:[<mime>][;base64],<payload>` → (media_type, base64_str)。
    不是 base64 的 data URL（http(s) 链接 / 空 / 非法）→ (None, None)，由各通道自行决定怎么处理。"""
    if not du or not isinstance(du, str) or not du.startswith("data:"):
        return None, None
    head, sep, payload = du.partition(",")
    if not sep or not payload or ";base64" not in head:
        return None, None
    media = head[5:].split(";", 1)[0].strip() or "image/png"   # 去掉开头 "data:"
    return media, payload.strip()


def _vision_openai(provider, system, user, image_data_urls, timeout):
    """OpenAI 兼容 /chat/completions 的看图调用：user 内容是 [text, image_url...] 多模态数组。"""
    url = provider["baseURL"].rstrip("/") + "/chat/completions"
    content = [{"type": "text", "text": user}]
    for du in image_data_urls or []:
        if du:
            content.append({"type": "image_url", "image_url": {"url": du}})
    return _openai_request(provider, system, content, timeout)


def _vision_anthropic(provider, system, user, image_data_urls, timeout):
    """Claude（API anthropic）的看图调用：图片作 base64 image 内容块、与 text 同发。"""
    content = []
    for du in image_data_urls or []:
        media, b64 = _split_data_url(du)
        if b64:
            content.append({
                "type": "image",
                "source": {"type": "base64", "media_type": media or "image/png", "data": b64},
            })
    content.append({"type": "text", "text": user})
    return _anthropic_request(provider, system, content, timeout)


def _vision_complete(provider, system, user, image_data_urls, timeout=180):
    """一次「看图 + 文字」调用，按服务商类型分派到两条通道（anthropic / openai 兼容）。
    OCR 适配器（tools 层 _pdf_ocr_fn）用它把图纸位图喂给用户选的对话模型，取回识别文字。
    同一请求持续产出内容时继续等；连接保活或残缺的网络字节不能刷新计时。"""
    global VISION_CALL_COUNT
    VISION_CALL_COUNT += 1
    t = provider.get("type")

    def _go():
        if t == "anthropic":
            return _vision_anthropic(provider, system, user, image_data_urls, timeout)
        return _vision_openai(provider, system, user, image_data_urls, timeout)

    # 看图同理：截图描述、识出来的字里不该混进「The user wants me to describe…」这类内心独白（8/17 会话日志里真见过）
    return _strip_think(_call_with_deadline(_go, max(_MODEL_IDLE_S, int(timeout) + 150)))


# —— 限流/额度识别 + 「守在你选的模型上重试」参数（甲方案：用户 2026-06-20 拍板）——
# 病根回顾：digest 这条提炼通道（知识库汇编用它）原先「主模型一抛异常就静默滑到回退链下一个」，
# 于是首选模型撞到用量上限时，活儿被悄悄改派给 DeepSeek、还按 DeepSeek 计费（用户那笔 ¥23.9）。
# 甲方案：**你选的那个模型（排第一）撞限流/额度时绝不偷偷换别家**——守着它退避重试、把"正在等配额"播报出来，
# 等配额回来就接着用它；只有它发生「非限流的真故障」（网络断/5xx/参数错）才退到备用模型（保留原有健壮性）。
_RL_MAX_TRIES = 30          # 主模型限流时最多重试轮数（配下面退避≈最长耐心等待约 26 分钟，熬过限流窗口的常见波动）
_RL_BACKOFF_BASE = 3.0      # 退避基数（秒）：3,6,12,24,48,60,60…
_RL_BACKOFF_CAP = 60.0      # 单轮退避封顶（秒）
_RL_KEYWORDS = (
    "429", "too many request", "rate limit", "rate_limit", "ratelimit", "quota",
    "usage limit", "insufficient", "exceeded", "overloaded", "额度", "配额", "限流", "用量上限",
)


# —— 「账户级死账」识别（用户 2026-08-16 真机：GLM 429「余额不足或无可用资源包,请充值」被当限流空守
#    12 轮退避≈几分钟「思考中」）——死账与限流窗口**完全不同**：等再久也不会自己好，必须立刻换备用模型/如实告知。
_BILLING_DEAD_KW = (
    "余额不足", "请充值", "欠费", "无可用资源包", "资源包不足", "账户已停用", "账户冻结",
    "insufficient balance", "payment required", "billing", "account suspended",
    "account is disabled", "account deactivated", "no available resource",
)


def _billing_dead_text(s):
    """一段错误文本是否含「账户级死账」特征（欠费/没充值/没资源包）。"""
    low = (s or "").lower()
    return any(k in low for k in _BILLING_DEAD_KW)


def _exc_is_billing_dead(e):
    """异常是否「账户级死账」。读体只读一次、读过的正文存回 e._body_text 供下游照常取用。"""
    try:
        body = getattr(e, "_body_text", None)
        if body is None and hasattr(e, "read"):
            try:
                body = e.read().decode("utf-8", "replace")[:2000]
                e._body_text = body
            except Exception:  # noqa: BLE001
                body = ""
        return _billing_dead_text((body or "") + " " + str(e))
    except Exception:  # noqa: BLE001 识别失败按「不是死账」处理（走原有重试逻辑·不误伤）
        return False


def _is_rate_limited(exc) -> bool:
    """异常是否属「限流/额度用满/过载」——这类该守在原模型上等一等重试（换别家既无谓又会改计费），
    而非当真故障切走。识别 HTTP 429（限流）/529（Anthropic 过载），以及常见额度关键词（中英）。"""
    code = getattr(exc, "code", None)
    if code in (429, 529):
        return True
    s = (str(exc) + " " + repr(exc)).lower()
    return any(k in s for k in _RL_KEYWORDS)


# 备用模型接手的说明（2026-09-27 自检深挖：一次改表失败后整表重写，六次调用全被悄悄交给了备用模型，界面、日志、回执一个字没提——
#   违反「绝不换用户的模型；真出故障要换，必须明说换成了谁、为什么」）。备用模型答上来时记一句，run_tool 取走贴在回执第一行（mediatools.fallback_note），
#   有状态回调的同时播到界面；一轮一清（roundreset）。
_FALLBACK_NOTE = {"note": ""}


def take_fallback_note():
    """取走（并清空）这一次工具调用里备用模型接手的说明；没有 → 空串。"""
    n, _FALLBACK_NOTE["note"] = _FALLBACK_NOTE["note"], ""
    return n


def _why(e):
    """主模型这次为什么没答上来（人话、短、不带报错原文）。"""
    code = getattr(e, "code", None)
    if isinstance(code, int):
        return "服务商回了 HTTP %d" % code
    n = type(e).__name__
    return "超时" if ("Timeout" in n or "timed out" in str(e).lower()) else "出错（%s）" % n


def _summarize(providers, system, user, status_cb=None, *, raise_fatal_timeout=True):
    """沿回退链做一次摘要调用，返回文本或 None（全失败）。
    甲方案（用户 2026-06-20 拍板）：**你选的那个模型（排第一）撞限流/额度时绝不偷偷换别家计费**——
    守在它上面退避重试、把"正在等配额、自动重试"播报到界面（值守重试不停、状态明示）；只有它发生
    **非限流的真故障**（网络断/5xx/参数错）才退到回退链下一个备用模型。备用模型自身限流就照常顺延（它们本就是备份）。"""
    usable = [p for p in providers if p.get("baseURL") and p.get("model")]
    if not usable:
        return None
    primary = usable[0]
    pname = primary.get("model") or "所选模型"
    why = ""  # 主模型为什么没答上来（备用模型接手时如实说）
    # 主模型：限流 → 守着退避重试、绝不换人；真故障 → 跳出去试备用链。
    for attempt in range(_RL_MAX_TRIES):
        try:
            out = _complete(primary, system, user)
            if out:
                return out
            why = "返回了空内容"
            break  # 成功但空内容 → 不当限流 → 放行到备用链
        except FatalModelTimeout:
            raise  # 资源已按代际关闭；普通备用模型不能接住必须退 75 的进程合同
        except Exception as e:  # noqa: BLE001
            with consuming_http_error(e):
                if _exc_is_billing_dead(e):
                    why = "账户余额或资源包用完了"
                    break  # 账户级死账（余额不足/无资源包）：空守无用 → 立刻放行到备用链
                if not _is_rate_limited(e):
                    why = _why(e)
                    break  # 非限流真故障 → 放行到备用链（保留原有健壮性）
            if attempt + 1 >= _RL_MAX_TRIES:
                # 耐心等了很久仍被限流：绝不偷偷换别家计费（甲方案铁律）→ 这一段宁缺、绝不错记到别家头上
                if status_cb:
                    status_cb(f"「{pname}」用量上限持续未恢复（已自动等待重试 {_RL_MAX_TRIES} 次）；"
                              "按你的设定绝不改用别的模型计费，这一段稍后配额恢复可继续。")
                return None
            delay = min(_RL_BACKOFF_CAP, _RL_BACKOFF_BASE * (2 ** attempt))
            if status_cb:
                status_cb(f"「{pname}」暂时达到用量上限，正在等配额、自动重试"
                          f"（第 {attempt + 1} 次，约 {int(delay)} 秒后）…绝不偷偷换别的模型")
            time.sleep(delay)
    # 备用链：仅当主模型「非限流真故障」才到这里；备用各试一次，失败/限流都顺延（它们本就是备份）。
    for p in usable[1:]:
        try:
            out = _complete(p, system, user)
            if out:
                note = "你选的「%s」这次没答上来（%s），这一段改用了你配的备用模型「%s」" % (pname, why or "出错", p.get("model") or "备用模型")
                _FALLBACK_NOTE["note"] = note
                if status_cb:
                    status_cb(note)
                return out
        except FatalModelTimeout:
            raise
        except Exception as e:  # noqa: BLE001 备用服务商失败 → 试下一个
            close_http_error(e)
            continue
    return None


class VisionText(str):
    """看图结果（仍是 str，各调用方原样当文字用），顺带记下是哪个模型看的（.model）——
    读图回执据此写明识图模型（2026-09-25·自检 F-25：能力总览里没有「识图」这一项，模型和用户都确认不了是谁在看图）。"""

    model = ""


def _vision_text(out, provider):
    v = VisionText(out)
    v.model = str((provider or {}).get("model") or "")
    return v


def _vision_order(providers):
    """能看图的线路排前面（与对话里来图同一把尺 visiondesc.pick_vision_providers：纯文本款 / 实证拒收图 / 看图自检没收到图的垫后），
    其余照旧垫在后面、一条不少——判断失误也不会少试一条（2026-09-25·自检 F-25：原先把图先交给链头那个纯文本模型，白挨一次拒收）。"""
    try:
        from . import visiondesc as _vd

        picked = _vd.pick_vision_providers(providers)
    except Exception:  # noqa: BLE001 判不出就照原顺序（绝不因排序失败少试一条）
        return list(providers or [])
    return picked + [p for p in (providers or []) if p not in picked]


def _note_vision_reject_once(e, provider) -> bool:
    """看图调用撞到 400「拒收图片」→ 记进能力协商与看图自检（下回直接跳过这条线路，不再每张图白撞一跳）。
    与 agent 主循环 / visioncheck._ask 同一把尺：code==400 且错误体是「不收图片」类——临时网络错绝不误记。"""
    try:
        if getattr(e, "code", 0) != 400:
            return False
        body = getattr(e, "_body_text", None)
        if not isinstance(body, str):
            try:
                body = e.read().decode("utf-8", "replace") if hasattr(e, "read") else ""
            except Exception:  # noqa: BLE001
                body = ""
        from .agentshape import _is_vision_reject
        if not _is_vision_reject(body):
            return False
        from . import agent as _agent
        _agent._note_vision_reject(provider)
        from . import visioncheck as _vc
        _vc.remember(provider, "blind")
        return True
    except Exception:  # noqa: BLE001 记账绝不阻断正常流程
        return False


def _vision_describe(providers, system, user, image_data_urls, status_cb=None, timeout=180):
    """看图调用的「值守重试」版（与 _summarize 同一套甲方案）：主模型撞限流 → 守着退避重试、绝不偷偷换别家计费；
    主模型真故障 → 退到备用链各试一次。返回文本或 None（全失败）。OCR 每页一调，限流时不静默丢页（值守重试不停）。
    「主模型」＝链里第一个能看图的（_vision_order）：链头若是纯文本款，图交给它必被拒，看图这件事上它本来就不是那个「你选的」。
    返回的文本带 .model（哪个模型看的·VisionText）。"""
    usable = [p for p in _vision_order(providers) if p.get("baseURL") and p.get("model")]
    if not usable:
        return None
    primary = usable[0]
    pname = primary.get("model") or "所选模型"
    for attempt in range(_RL_MAX_TRIES):
        try:
            out = _vision_complete(primary, system, user, image_data_urls, timeout)
            if out:
                return _vision_text(out, primary)
            break  # 成功但空内容 → 不当限流 → 放行到备用链
        except FatalModelTimeout:
            raise
        except Exception as e:  # noqa: BLE001
            with consuming_http_error(e):
                if _exc_is_billing_dead(e):
                    break  # 账户级死账：空守无用 → 立刻放行到备用链
                _note_vision_reject_once(e, primary)  # 400 拒收图 → 记账：下张图起直接跳过这条线路（F-06）
                if not _is_rate_limited(e):
                    break  # 非限流真故障 → 放行到备用链
            if attempt + 1 >= _RL_MAX_TRIES:
                if status_cb:
                    status_cb(f"「{pname}」用量上限持续未恢复（已自动等待重试 {_RL_MAX_TRIES} 次）；"
                              "按你的设定绝不改用别的模型，这一页稍后配额恢复可继续。")
                return None
            delay = min(_RL_BACKOFF_CAP, _RL_BACKOFF_BASE * (2 ** attempt))
            if status_cb:
                status_cb(f"「{pname}」识别图纸时暂时达到用量上限，正在等配额、自动重试"
                          f"（第 {attempt + 1} 次，约 {int(delay)} 秒后）…绝不偷偷换别的模型")
            time.sleep(delay)
    for p in usable[1:]:
        try:
            out = _vision_complete(p, system, user, image_data_urls, timeout)
            if out:
                return _vision_text(out, p)
        except FatalModelTimeout:
            raise
        except Exception as e:  # noqa: BLE001 备用服务商失败 → 试下一个（400 拒收图照样记账）
            with consuming_http_error(e):
                _note_vision_reject_once(e, p)
            continue
    return None


def _chunk(text, size):
    """按句末/换行切句，再贪心攒到约 size 一块；无标点的超长串硬切，绝不无限长。"""
    pieces = re.split(r"(?<=[。！？!?\n])", text)
    chunks, cur = [], ""
    for p in pieces:
        if cur and len(cur) + len(p) > size:
            chunks.append(cur)
            cur = p
        else:
            cur += p
        while len(cur) > int(size * 1.6):  # 单块异常长（如整段无标点）→ 硬切
            chunks.append(cur[:size])
            cur = cur[size:]
    if cur.strip():
        chunks.append(cur)
    return [c for c in chunks if c.strip()]


def _map_reduce(providers, text, status_cb, label, map_sys, reduce_sys, _depth=0):
    """对一段长文本做 map-reduce 提炼，返回提炼文本（失败回 None）。
    map_sys/reduce_sys 决定走"会议纪要"还是"高保真忠实提炼"——同一套流程、两种口径。"""
    chunks = _chunk(text, CHUNK_CHARS)
    if len(chunks) <= 1:
        return _summarize(providers, map_sys, text, status_cb)
    total = len(chunks)
    if status_cb:
        status_cb(f"正在分段提炼「{label}」内容（共 {total} 段）…")

    def _progress(_i, done, count):
        if status_cb:
            status_cb(f"正在提炼「{label}」… 第 {done}/共 {count} 段")

    mapped = parallel_indexed(
        range(total), lambda i: _summarize(providers, map_sys, chunks[i], status_cb),
        on_done=_progress, max_workers=MAP_WORKERS)
    results = [mapped.get(i) or "" for i in range(total)]
    combined = "\n".join(f"[第{i + 1}段] {r}" for i, r in enumerate(results) if r.strip())
    if not combined.strip():
        return None
    # 合并后仍很大 → 再降一层（分层归纳）；但仅当①没到层数上限 ②这层确实把内容压短了（有进展）。
    # 否则（压不动/越压越长）立刻收手，避免递归层数失控、空转烧钱（绝不卡死、绝不无限递归）。
    if len(combined) > REDUCE_TRIGGER and _depth < MAX_REDUCE_DEPTH and len(combined) < len(text):
        return _map_reduce(providers, combined, status_cb, label + "·汇总", map_sys, reduce_sys, _depth + 1)
    if status_cb:
        status_cb(f"正在汇总「{label}」…")
    return _summarize(providers, reduce_sys, combined, status_cb) or combined


# —— 意图分流（用户 2026-06-20「两边都要」）——
# segment_local：逐字/逐段/翻译/校对/润色 等"每段都要忠实处理、输出完整"的意图——**绝不压缩**：中等长度全量过；
#   超长（>阈值）则把原文**完整落盘**、把这条附件改写成指针，让模型改走 transform_document 整本逐段全文输出
#   （按段切→每段全文转换→按原序拼回，产出≥原文、绝不缩水）。这是「两边都要」"不压全转"那条腿在预处理阶段的落地。
# synthesis：做PPT/综述/据此做/整理成 等需通览全文再产出的合成类——必须压（上下文塞不下），但走"高保真忠实提炼"。
# summary：明确要"总结/摘要/纪要"——才压成简洁纪要。
# plain：拿不准——偏保真（中等文档全量过、超大才高保真提炼），绝不轻易压成会议纪要。
_SEG_LOCAL_RE = re.compile(r"逐字|逐句|逐段|逐条|逐页|翻译|译成|翻成|英译|中译|校对|校正|勘误|润色|注释|批注")
_SUMMARY_RE = re.compile(r"总结|摘要|纪要|提炼|归纳|概括|梗概|精简|要点|缩成|缩写")
_FAITHFUL_ASSERT_RE = re.compile(r"完整|全部内容|不删减|不删节|不要?总结|不许?概括|一字不|忠实|别偷工|不(?:要|得)?遗漏|原文")
_SYNTH_RE = re.compile(
    r"做\s*(?:PPT|ppt|幻灯|演示|文稿|文档|报告|[Ww]ord|材料|方案|手册|白皮书|画册|介绍)"
    r"|PPT|ppt|幻灯|演示文稿|powerpoint|keynote"
    r"|综述|白皮书|据此|据(?:这|该|此)|按(?:这|该|此)|参考(?:这|该|此)"
    r"|整理成|汇编|做成|总结成|写成|生成.{0,6}(?:文档|报告|[Ww]ord|材料)"
)


def classify_doc_intent(text):
    """据用户这句话判断对"长附件文档"的处理意图：segment_local / summary / synthesis / plain。
    优先级：逐字逐段翻译类(最忠实) > 明确要总结(且没有"要完整/忠实"反例) > 合成类(做PPT等)或"要完整/忠实" > 拿不准。"""
    t = text or ""
    if _SEG_LOCAL_RE.search(t):
        return "segment_local"
    faithful_assert = bool(_FAITHFUL_ASSERT_RE.search(t))
    if _SUMMARY_RE.search(t) and not faithful_assert:
        return "summary"
    if _SYNTH_RE.search(t) or faithful_assert:
        return "synthesis"
    return "plain"


def _stash_fulltext(name, text):
    """把"绝不能压缩"的超长原文（逐字/翻译/校对/润色）完整落盘到受管根下的待处理区，返回绝对路径字符串（失败 None）。
    确定性命名（源名 + 内容指纹）→ 同一份原文重复上传不堆副本（幂等）；内容不同则路径不同（互不覆盖）。
    供 transform_document 经 source_path 整本读回、逐段全文处理（绝不缩水）。落盘失败返回 None，调用方跌回高保真压缩（绝不更差）。"""
    try:
        import hashlib
        from . import fsafety
        d = fsafety.managed_root() / "_pending_fulltext"
        d.mkdir(parents=True, exist_ok=True)
        safe = re.sub(r"[^\w一-鿿.\-]+", "_", str(name or "原文")).strip("_") or "原文"
        sig = hashlib.sha1(text.encode("utf-8", "replace")).hexdigest()[:12]
        p = d / f"{safe[:60]}_{sig}.txt"
        if not p.exists():
            # newline="" 写原始字节、绝不让 Windows 把 \n 翻成 \r\n（更不会把 \r\n 翻成 \r\r\n）——
            # 这是"绝不缩水"的全文落盘，行尾必须与用户原文逐字节一致，否则 transform_document 读回会平白多出空行。
            with open(p, "w", encoding="utf-8", newline="") as f:
                f.write(text)
        return str(p)
    except Exception:  # noqa: BLE001 落盘失败（磁盘满/权限等极少见）→ None，调用方跌回压缩兜底
        return None


_DIGEST_PRUNED = False


def _digest_cache_dir():
    """磁盘上的"分段提炼"缓存目录（受管根下 _digest_cache）。取不到就返回 None、调用方透明跌回直接重算，绝不因缓存本身报错。"""
    try:
        from . import fsafety
        d = fsafety.managed_root() / "_digest_cache"
        d.mkdir(parents=True, exist_ok=True)
        return d
    except Exception:  # noqa: BLE001
        return None


def _prune_digest_cache(d, max_age_days=7):
    """每进程至多清一次：删掉超过 max_age_days 没被读过的旧缓存，防无限堆积（清理失败无所谓、绝不影响主流程）。"""
    global _DIGEST_PRUNED
    if _DIGEST_PRUNED:
        return
    _DIGEST_PRUNED = True
    try:
        cutoff = time.time() - max_age_days * 86400
        for p in d.glob("*.txt"):
            try:
                if p.stat().st_mtime < cutoff:
                    p.unlink()
            except Exception:  # noqa: BLE001
                pass
    except Exception:  # noqa: BLE001
        pass


def _cached_map_reduce(providers, text, status_cb, label, map_sys, reduce_sys):
    """带磁盘缓存的分段提炼：同一份原文 + 同一套提炼口径，只在第一次真正 map-reduce；之后（哪怕换了对话轮次、
    引擎已是全新子进程）命中缓存直接沿用——不再重复"分段提炼"、不再空烧模型调用、屏幕上也不再重播"正在分段提炼…共N段"。
    这修的是用户 2026-07-12 反馈的体验坑：一个对话窗口里做多步任务，第二步会把第一步已提炼过的同一份附件从头再提炼一遍
    （前端每轮把上一轮的附件原文又发一遍、引擎每轮无记忆地从头压一次）。
    缓存键 = sha1(口径指纹 + 原文)：口径不同（如这轮要总结、上轮要忠实提炼）自然分开、互不串味；原文改一个字也另算一份。
    只缓存**成功**结果，失败/空不落盘（下轮照常重试）；缓存目录不可用时透明跌回直接重算，绝不因缓存报错。
    模型看到的提炼稿逐字沿用第一轮结果——零回归。"""
    import hashlib
    d = _digest_cache_dir()
    key = None
    if d is not None:
        _prune_digest_cache(d)
        sysid = hashlib.sha1((map_sys + "\x00" + reduce_sys).encode("utf-8", "replace")).hexdigest()[:8]
        key = hashlib.sha1((sysid + "\x00" + text).encode("utf-8", "replace")).hexdigest()
        p = d / f"{key}.txt"
        if p.exists():
            try:
                cached = p.read_text(encoding="utf-8")
            except Exception:  # noqa: BLE001 读缓存坏了 → 当没命中、往下重算
                cached = ""
            if cached.strip():
                try:
                    import os
                    os.utime(p, None)  # 命中即续命，常用的不被 prune 误删
                except Exception:  # noqa: BLE001
                    pass
                if status_cb:
                    status_cb(f"「{label}」沿用上一步已提炼的内容，无需重做")
                return cached
    digest = _map_reduce(providers, text, status_cb, label, map_sys, reduce_sys)
    if digest and digest.strip() and d is not None and key is not None:
        try:
            (d / f"{key}.txt").write_text(digest, encoding="utf-8")
        except Exception:  # noqa: BLE001 落盘失败无所谓，只是下轮还得重算
            pass
    return digest


def condense_media(providers, user_messages, status_cb=None):
    """把用户消息里"过长的"附件就地压成提炼稿，避免后续撑爆模型上下文；归纳失败则保留原文（绝不破坏）。
    按意图分流（用户 2026-06-20「两边都要」）：明确要"总结"才压成简洁纪要；做PPT/综述/整理成、拿不准
    一律走**高保真忠实提炼**，尽量保留事实/数据/原话/条款/案例，能全量过就全量过、只在大到几乎必然撑爆上下文时才压。
    **唯独 逐字/逐段/翻译/校对/润色（segment_local）绝不压缩**：超长就把原文完整落盘 + 留指针改走 transform_document
    整本逐段全文输出（产出≥原文、绝不缩水），落盘失败才跌回高保真压缩兜底（绝不更差、绝不丢内容）。"""
    if not providers:
        return
    intent = ""
    for _m in reversed(user_messages or []):
        if (_m.get("role") or "user") == "user" and isinstance(_m.get("content"), str) and _m["content"].strip():
            intent = _m["content"]
            break
    kind = classify_doc_intent(intent)
    if kind == "summary":
        threshold, map_sys, reduce_sys, faithful = PER_FILE_CHARS, _MAP_SYS, _REDUCE_SYS, False
    elif kind in ("synthesis", "segment_local"):
        threshold, map_sys, reduce_sys, faithful = 150000, _FAITHFUL_MAP_SYS, _FAITHFUL_REDUCE_SYS, True
    else:  # plain：拿不准 → 偏保真、阈值适中
        threshold, map_sys, reduce_sys, faithful = max(PER_FILE_CHARS, 48000), _FAITHFUL_MAP_SYS, _FAITHFUL_REDUCE_SYS, True
    for m in user_messages or []:
        if (m.get("role") or "user") != "user":
            continue
        files = m.get("files")
        if not isinstance(files, list):
            continue
        for f in files:
            txt = (f.get("text") or "") if isinstance(f, dict) else ""
            if len(txt) <= threshold:
                continue
            name = (f.get("name") or "资料") if isinstance(f, dict) else "资料"
            # 逐字/翻译/校对/润色（segment_local）这类"绝不缩水"的活：原文太长放不进对话，但**绝不能压成 digest 再处理**
            # （那等于缩水）。把完整原文落盘、把这段附件改写成一个指针，让模型改走 transform_document 整本全文处理
            # （按段切→每段全文转换→按原序拼回、绝不缩水）。落盘失败才跌回下面的高保真压缩兜底（绝不更差、绝不丢内容）。
            if kind == "segment_local":
                stashed = _stash_fulltext(name, txt)
                if stashed:
                    f["text"] = (
                        f"［「{name}」原文约 {len(txt)} 字，太长无法整段放进对话；已完整保存到本机文件：\n"
                        f"{stashed}\n"
                        f"要对它做逐字 / 翻译 / 校对 / 润色 / 逐字规整，请调用工具 transform_document，"
                        f"把 source_path 设为上面这个路径（content 留空）——它会按段切、每段全文转换、按原序拼回整本、"
                        f"绝不缩水。切勿凭这段说明自行作答或压缩。］"
                    )
                    continue
            try:
                digest = _cached_map_reduce(providers, txt, status_cb, name, map_sys, reduce_sys)
            except FatalModelTimeout:
                raise
            except Exception:  # noqa: BLE001 普通归纳异常 → 保留原文
                digest = None
            if digest and digest.strip() and len(digest) < len(txt):
                if faithful:
                    f["text"] = (
                        f"［「{name}」详细要点（原文约 {len(txt)} 字，已忠实分段提炼、尽量保留事实/数据/原话；"
                        f"如需逐段全文处理请说明）］\n{digest.strip()}"
                    )
                else:
                    f["text"] = (
                        f"［「{name}」内容纪要（原文约 {len(txt)} 字，已自动分段归纳；如需逐字稿请说明）］\n{digest.strip()}"
                    )
