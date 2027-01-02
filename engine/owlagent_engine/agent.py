"""智能体核心循环（06 篇 §2.3–2.5）：工具调用往返 + 失败兜底 + 韧性回退链。

对外只暴露 run_agent(...)，逐个产出事件 dict：
  {"type":"text","text":...}            正文增量（流式）
  {"type":"status","text":...}          过程提示（如"正在生成图片…"/"切换备用模型…"）
  {"type":"tool","name":...,"args":...}  开始调用某工具（给前端"看得见"）
  {"type":"tool_result","name":...,"summary":...}  工具结果摘要
  {"type":"image","images":[...]}        模型自动生图
  {"type":"error","error":...}           失败
  {"type":"done"}                        本轮结束

两条通道：openai 兼容(/chat/completions) 与 Anthropic Messages(/v1/messages)，工具格式各自适配。
"""

import inspect
import os
import time
import urllib.error

from . import fsafety
from .agentdraft import (  # noqa: F401  草稿与兜底交付族原样再导出（保持 agent.XXX 访问面不变·2026-08-25 拆出）
    _DOC_INTENT_RE, _DESKTOP_RE, _CLAIM_RE, _FOLLOWUP_RE, _PPT_RE, _XLS_RE, _MIN_DRAFT_BYTES, _STALE_WINDOW,
    msg_text, _last_user_text, _all_user_text, _norm_text, _user_doc_request, _doc_requested_earlier,
    _pick_draft, _repeat_hit, _autoresume_draft, _should_autocont_batch, _unfinished_plan_steps,
    _auto_deliver_doc, _final_text_as_draft, _maybe_autodeliver, _batch_resume_state, _batch_closeout,
    _batch_state, _batch_on_image, _batch_cont_step, _batch_gap_note, _auto_batch_cap,  # T122 轮末对账族
    _AUTODELIVER_TEXT_MIN, _AUTO_BATCH_CAP, _AUTO_RESUME_CAP, _BATCH_CONTINUE_NUDGE,
    _PLAN_UNFINISHED_NUDGE, _REPEAT_MIN_CHARS, _REPEAT_NUDGE, _REPEAT_SWITCH, _REPEAT_WINDOW,
)
from .deliveryguard import send_file_required, guard_delivery_text, NUDGE as DELIVERY_NUDGE, STATUS as DELIVERY_STATUS, MISSING as DELIVERY_MISSING
from . import brandstyle  # 批量出图「本轮目标张数」：模型做几张就停时，据此自动接着做完、不必用户反复催（用户 2026-07-05）
from . import agentturn  # T111 第六族：工具回合边界 / 工作记录（换家交棒）/ HTTP 错误归类人话
from . import agenttrunc as _tr  # T112 第七族：各通道「输出被截断」感知 + 续写/参数截断/空回复的判定与文案
from . import agentround as _ar  # T126 第八族：回合到顶「自动再起一轮」（带已完成清单·有界防失控·续满仍走老兜底）
from .agentturn import (  # noqa: F401  HTTP 错误人话族原样再导出（保持 agent.XXX 访问面不变·2026-09-05 第六族拆出）
    _HTTP_BRIEF, _friendly_http_msg,
)
from .net import build_opener, is_proxy_domain, ModelPolicyError, consuming_http_error  # is_proxy_domain 兼作 agent.XXX 公开面（池化在 agentretry·门禁钉 agent 必须持此名）
_UNATTENDED = False


def set_unattended(v):
    """cli 按 payload.unattended 设置本轮是否无人值守（定时任务/外部通道）。只影响重试耐心，绝不动安全闸。"""
    global _UNATTENDED
    _UNATTENDED = bool(v)


from .agentcompress import (  # noqa: F401  上下文压缩族原样再导出（保持 agent.XXX 访问面不变·2026-08-25 第五族拆出）
    _CTX_SOFT_LIMIT, _CTX_KEEP_BUDGET, _SPILL_COUNT, configure_limits,
    _spill_path, _spill_dropped, _content_len, _openai_msg_len,
    _compress_openai, HistoryMeter, _is_real_user_openai, _pin_of,
    _anthropic_msg_len, _compress_anthropic, ctx_rescuer,
)
from .agentcoding import (  # noqa: F401  编程参数族原样再导出（保持 agent.XXX 访问面不变·2026-08-25 第三族拆出）
    _ANTHROPIC_EFFORT_ORDER,
    _is_coding_provider, _coding_temperature, _bump_effort_to_floor,
    _coding_anthropic_effort,
)
from .agentthink import (  # noqa: F401  思考剥离族原样再导出（保持 agent.XXX 访问面不变·2026-08-25 第四族拆出）
    _THINK_BLOCK_RE, _THINK_OPEN_TAIL_RE, _THINK_CLOSE_RE, _REASONING_DELTA_KEYS,
    _strip_think, _strip_think_history, _extract_reasoning_delta,
)
from .agentretry import (  # noqa: F401  连接复用与重试族原样再导出（保持 agent.XXX 访问面不变·2026-08-25 第二族拆出）
    ModelReadIdle, _Recoverable, set_retry_event_hook, _retry_notify, is_transient_http, is_context_overflow, is_param_capability_error,
    start_with_backup, limit_reason, readable_error_body,
    _httpx_client_for, _PooledHTTPError, _PooledResp, _open_pooled, _open_with_retry, open_with_param_fallback,
    _reconnect_cap, _call_with_reconnect, _HTTPX_CLIENTS, _httpx_ready, _RETRY_EVENT_HOOK, _RECONNECT_NUDGE, _MIDSTREAM_RESUME_CAP, _MIDSTREAM_CONTINUE_NUDGE,
)
from . import agentusage  # T146 模型调用维度台账·采集族（三协议 token 抽取 + 计时 + 事件成形）
from .execution_state import (
    StreamReply, ToolOutcome, begin_run, current_run_scope, has_normal_terminal, init_execution_state,
    mark_error, mark_terminal, parallel_indexed, process_restart_required, use_run,
)
from .progressops import _tool_failed_receipt
from . import agenttextcall as _tcx  # 写进正文里的工具调用（2026-09-26 云端微信真机）：认出来照常执行、原文不外露
from .visioncheck import is_blind as _vc_blind  # 看图自检（2026-09-23）：自检确认「收不到图」的线路发前转文字

# C16：Anthropic 通道要「稳定段/易变段」分开（缓存断点必须落在易变内容之前），其余通道用拼回去的整段。
# build_system_prompt 继续在本命名空间再导出：既有调用点按 agent.build_system_prompt 取用，
# 断了它就是白白砍掉一件本来能用的东西。
from .prompt import build_system_prompt, build_system_prompt_parts, join_system_parts, select_rule_packs, volatile_layout as _volatile_layout, attach_volatile as _attach_volatile  # noqa: F401
from .agentshape import (  # noqa: F401  消息成形与错误归类族原样再导出（保持 agent.XXX 访问面不变·2026-09-22 第九族拆出）
    _pre_tool_status, _doc_empty_content, _dedupe_tool_calls, _net_guard, _openai_messages,
    _provider_label, _provider_channel_label, _is_vision_reject, _messages_have_images, _strip_images_inline, _turn_images_last,
    _is_at_capacity, _is_region_block, _EXPERT_SYS_PREFIX, _EXPERT_SYS_SUFFIX, _expert_merge_system,
)
from .tools import (
    TOOLS as _TOOL_REGISTRY,
    visible_catalog,
    tool_specs_openai,
    run_tool,
    is_terminal,
    memory_event,
    profile_event,
    forget_event,  # 记忆六·严格遗忘：forget 调用 → memory_forget 事件，后端真删并留「已遗忘」墓碑
    todo_event,  # 06 篇 §四·管理待办：manage_todo 调用 → todo 事件，后端对用户待办清单增/改/删
    coding_plan_event,  # 编程工作台：coding_plan 调用 → coding_plan 事件，前端渲染编程步骤卡
    files_changed_event,  # 编程工作台：写/改/复制/删文件 → files_changed 事件，前端渲染「改了哪些文件」
    pop_pending_sources,  # 模块H·联网兜底来源：web_search/web_fetch 命中后排空、emit web 来源（§10.3/§10.6）
    image_model_tier,  # 生图模型强/弱档位（用户 2026-07-02）：注进 system 让对话模型把 make_image prompt 写对档
    image_gen_configured,  # 是否配了生图模型（没配就不注入档位提示，make_image 也不暴露）
    list_conversation_files,  # 本对话工作区里跨轮还在的文件（用户 2026-07-03）：注进 system 让 AI「基于刚做/传的文件再做」时先按名读它
    resolve_expert_active,  # 专家模式（用户 2026-07-04）：判定本轮是否启用多模型会诊/循环深度思考（含临时口令）
    run_expert_thinking,  # 专家模式·答前思考管线（生成器）：yield 使用痕迹事件、return 答前思考结论供注入
    media_capabilities_block,  # 编程可用的多模态武器库（用户 2026-07-31）：把真配置好的生图/视频/3D/语音/音乐列给模型、做项目主动配齐素材
    is_fast_lane,  # 快通道（阶段2）：payload.fastLane=true → 核心提示+不暴露工具（每轮省 ~38K 预填充）
    drain_steers,  # 中途补充（用户 2026-07-31「随时补充不打断」）：逐轮读出用户干活中途发的话插进消息流
)
from .anthropic_chat import (
    send as _anthropic_send,  # C16：组请求 + 带缓存断点发 + 被顶回来就摘掉原样重发，整段收在 anthropic_chat
    iter_sse as _anthropic_iter_sse,  # 通用 SSE 解析（event:/data: 两行式与纯 data: 式）
    build_system as _anthropic_build_system,
    build_messages as _anthropic_build_messages,
    tools_anthropic as _anthropic_tools,
    parse_input_json as _anthropic_parse_input,
    max_tokens as _anthropic_max_tokens,
    thinking_param as _anthropic_thinking,
    _image_block as _anthropic_image_block,  # 篇19 看屏幕：把截图 data URL 转成 Messages 的 image 块，内联进 tool_result
)
from .agentreceipts import (  # noqa: F401  工具回执与推理协商族原样再导出（保持 agent.XXX 访问面不变·2026-10-24 拆出）
    _WRAP_MARK_RE, _OPENAI_FINISH_REASONS, _openai_finish_reason, _stream_recoverable, _detail, _summary, _TOOL_IMAGE_NOTE, _model_image_url, _openai_image_message, _anthropic_tool_result, _outcome_event_side, _NO_REASONING_URLS, _REASONING_NOTIFIED, _reasoning_key, _reasoning_rejected, _mark_no_reasoning, _reasoning_notify_once)

# 单轮工具往返次数：用户 2026-06-17「步数额度限制取消」——不再用小额度卡住长任务。
# 这里只留一个**很高的"防失控死循环"兜底**（正常任务永远到不了；真到了也不冷停、不反问，
# 而是最后一轮不给工具、逼模型用已查到的信息给出完整结果）。真正让"连抓几天"不撑爆上下文的，是下面的
# 上下文自动压缩（_compress_*）：往返多了就把中间的旧工具明细裁掉、只留 system + 最初任务 + 最近若干轮，
# 这样步数再多也不会把模型上下文撑爆（用户另一条要求：「上下文满了要自动压缩上下文」）。
MAX_ITERS = 1000


def _prompt_profile(provider):
    """按模型能力选择提示档位。

    ``OWLAGENT_PROMPT_PROFILE=legacy`` 可强制保留旧版长提示，``adaptive`` 可让任意模型使用精简档。
    默认 auto 只对已声明大上下文或常见新模型启用精简档，避免未知旧模型因上下文提示骤减而行为漂移。
    """
    requested = os.environ.get("OWLAGENT_PROMPT_PROFILE", "auto").strip().lower()
    if requested in {"legacy", "full", "compat"}:
        return "legacy"
    if requested in {"adaptive", "compact", "lean"}:
        return "adaptive"
    try:
        window = int(provider.get("contextWindow") or provider.get("context_window") or 0)
    except (TypeError, ValueError):
        window = 0
    model = str(provider.get("model") or "").lower()
    modern_family = (
        "gpt-5", "gpt-4.1", "gpt-4o", "o3", "o4",
        "claude", "sonnet", "opus", "haiku",
        "deepseek", "qwen", "gemini", "glm", "kimi", "doubao", "minimax",
        "ernie", "hunyuan", "spark", "baichuan", "yi",
    )
    return "adaptive" if window >= 128_000 or any(family in model for family in modern_family) else "legacy"

# 只读查询类工具（无副作用、互不依赖）：一轮 tool_calls 全在其中且 ≥2 个时可并发预执行（2026-08-14·办公提速——
#   模型一轮让「读三份资料 / 查两个网页」时不再逐个排队，等待时间从「逐个累加」塌缩到「≈最慢一个」）。
#   刻意**不含**：写/改/删/跑命令/操作电脑/生图生视频（有副作用、顺序敏感）；browser/observe_screen/read_chat
#   （共享浏览器/屏幕状态，并发会互相打架）；clarify/coding_plan（发卡/挂计划，语义上不该并发）。
_PARALLEL_READONLY_TOOLS = frozenset({
    "web_search", "doubao_search", "search_pro_dataset", "web_fetch",
    "read_file", "read_folder", "list_dir", "search_files", "find_kp_contacts",
    "inspect_document", "search_knowledge", "read_knowledge_entry", "load_rules", "probe_media",
})
_NON_MUTATING_PLAN_TOOLS = frozenset({"coding_plan", "propose_plans"})


def _parallel_prerun_readonly(tool_calls):
    """在首个有副作用的工具之前，若存在 ≥2 个只读查询调用，则并发预执行并返回 {索引: (out, side)}。
    这样模型同轮发出 coding_plan + 多个 read_file/search_files 时也能并发执行，同时严守写后读先后顺序。"""
    if len(tool_calls) < 2:
        return None
    idxs = []
    for idx, tc in enumerate(tool_calls):
        nm = tc.get("name")
        if nm in _PARALLEL_READONLY_TOOLS:
            idxs.append(idx)
        elif nm in _NON_MUTATING_PLAN_TOOLS:
            continue
        else:
            break
    if len(idxs) < 2:
        return None

    def _call(i):
        tc = tool_calls[i]
        try:
            return run_tool(tc["name"], tc["arguments"])
        except Exception as e:  # noqa: BLE001 普通单工具异常不连累整轮；致命超时原样穿透
            if process_restart_required(e):
                raise
            return f"工具执行出错：{e}", {"error": True}

    return parallel_indexed(idxs, _call, max_workers=min(4, len(idxs)))


def _execute_tool_outcome(name, arguments, prerun=None, menu=None):
    """三协议共用同一成败判据；只读预执行结果也在这里归一。"""
    if name == "load_tools" and isinstance(menu, ToolMenu) and menu.discover:
        return ToolOutcome.from_result(menu.load(arguments))
    scope = current_run_scope()
    side_effect = bool((_TOOL_REGISTRY.get(name) or {}).get("side_effect"))
    key = scope.receipt_key(name, arguments) if scope is not None and side_effect else None
    if scope is not None and key is not None:
        cached = scope.successful_receipt(key)
        if cached is not None:
            return cached
    outcome = ToolOutcome.from_result(
        prerun if prerun is not None else run_tool(name, arguments), _tool_failed_receipt)
    if scope is not None and key is not None:
        scope.save_successful_receipt(key, outcome)
    return outcome


from .agent_openai import _one_openai_call
from .tool_menu import ToolMenu


def _accepts_tool_specs(callable_obj):
    """Keep monkeypatched and third-party call adapters compatible with the optional schema cache."""
    try:
        signature = inspect.signature(callable_obj)
    except (TypeError, ValueError):
        return True
    return "tool_specs" in signature.parameters or any(
        parameter.kind == inspect.Parameter.VAR_KEYWORD for parameter in signature.parameters.values()
    )


def _wire_tools(specs, anthropic=False):
    if isinstance(specs, ToolMenu):
        return specs.specs(anthropic)
    return specs


def _loop_openai(provider, system_text, user_messages, system_parts=None, tool_specs=None):
    url, api_key, model = provider["baseURL"].rstrip("/") + "/chat/completions", provider.get("apiKey"), provider["model"]
    coding_temp = _coding_temperature(provider)  # 编程链下发的温度；对话链 None（不下发、行为零变化）
    # 2026-08-21：effort=low（极简模式/技能匹配旁路）→ 关厂商思考开关，首字不等「想」。
    # 只在 True 时才把这个参数传下去（缺省调用形态与旧版逐字节一致——测试替身/旧调用方零冲击）。
    low_effort = str(provider.get("effort") or "").strip().lower() == "low"
    _call_kw = {"low_effort": True} if low_effort else {}
    # 单次最大输出（T112）：用户配了才作为**额外 kwarg** 带下去（缺省调用形态与旧版逐字节一致——测试替身/旧调用方零冲击）。
    _mo = _tr.clamp_max_output(provider.get("maxOutputTokens"))
    if _mo:
        _call_kw["max_output_tokens"] = _mo
    # 对话推理档（2026-10-17·输入栏「推理」芯片）：provider.reasoningEffort 由后端按「这家认不认 reasoning_effort」
    # 决定挂不挂（目前只有 DeepSeek 官方通道挂；中转站 / 方舟 / GLM 一律不挂，绝不拿不认识的字段去撞 400）。
    # ★显式档**优先于** effort=low：前者是用户在输入栏点名的意图，后者只是 Anthropic 那套思考预算兼作旁路提速的开关。
    #   两者抢同一组字段，压反了就是「选了 Max 却没生效」的假开关（_one_openai_call 里显式档压过 low_effort）。
    #   极简模式要快：后端在极简下根本不带这个字段（chat/routes.ts `minimal ? {} : …`），所以这里不必再判 low_effort。
    #   这家已被实证不认 → 直接不带，不再白撞一次（设置照存，换回认的通道即恢复）。
    _rp = provider.get("reasoningParams")
    if isinstance(_rp, dict) and _rp and not _reasoning_rejected(url, model):
        _call_kw["extra_params"] = _rp
    system_text, _vol = _volatile_layout(system_text, system_parts, user_messages)  # 首响提速：有历史时 system 只留稳定段、易变段并进末条用户消息（见 prompt.volatile_layout）
    messages = _openai_messages(system_text, user_messages, volatile=_vol)
    _pass_specs = _accepts_tool_specs(_one_openai_call)
    if _pass_specs and tool_specs is None:
        tool_specs = tool_specs_openai()
    # 只为含图的本轮消息保留定位引用，文本工具回合无需反复遍历整段历史。
    _turn_msg = _pin_of(messages, _is_real_user_openai)
    if _turn_msg is not None:
        content = _turn_msg.get("content")
        if not isinstance(content, list) or not any(isinstance(b, dict) and b.get("type") == "image_url" for b in content):
            _turn_msg = None
    turn_start = time.time()  # 本轮起点：兜底交付据此只认「本轮新写」的草稿（见 _maybe_autodeliver）
    delivered_file = False    # 本轮是否真给用户出过文件（出过就不触发兜底，绝不重复发卡）
    _delivery_required = send_file_required(user_messages)
    _delivery_nudged = False
    def _delivery_events(events):
        return guard_delivery_text(events, _delivery_required, lambda: delivered_file)
    _bt = brandstyle.batch_target_live()  # 本轮批量出图目标（cli 已按用户实质请求置位；非批量或手上没有出图工具＝0＝绝不接续）
    # ★断点续做（2026-08-30 真机痛点：100 张做到 86 张被中断，重发后只能用户手打「从第 87 张补齐」）：
    #   中断重开的进程从对话历史找回「本批已产张数」当基线——自动接续闸据此算还差多少张、不再从 0 误判
    #   「一张都没做」；模型侧靠紧随注入的断点提示从第 N+1 张接着做、绝不重做已生成的（不重复花钱）。
    _imgs_done0, _batch_resume_on, _batch_resume_nudge = _batch_resume_state(user_messages, _bt)
    _batch_t0 = time.time()  # 批量出图节奏基线：实测「本进程已产张数×耗时」算平均速度、预估剩余（只报实测、不瞎估）
    _imgs_made = _imgs_done0; _imgs_at_ckpt = _imgs_done0; _autoconts = 0  # 批量自动接续：已出张数（断点续做含历史基线）/ 上个接续点张数（进度闸）/ 已接续次数（上限闸）
    _bst = _batch_state(_bt, _imgs_made)  # 轮末对账状态（T122）：已出张数同步给达标闸 + 本轮停滞原因册
    if _bt: yield {"type": "batch_resumable", "target": _bt, "done": _imgs_done0}  # 批量＝可断点续做作业：看门狗杀了重开时照台账只补缺、绝不重头再来
    if _batch_resume_on:  # 断点续做：开工前告诉模型「已做好 N 张、从第 N+1 张接着做」（只进本次内部消息列·不落库）
        yield {"type": "status", "text": "检测到本批量出图已完成 %d 张，自动从第 %d 张续做（已完成的保留、不重复生成）…" % (_imgs_done0, _imgs_done0 + 1)}
        messages.append({"role": "user", "content": _batch_resume_nudge})
    _plan_nudged = False     # 计划未完成提醒：本轮只催一次（防死循环）
    _plans_sent = False  # 方案卡每轮只发一次（模型一轮里重复调 propose_plans 不重发卡·2026-08-17 真机：二次调用重置卡+倒计时翻倍）
    _recent_texts: list = []   # 原地打转守卫：最近几条助手正文（窗口内查重·见 _repeat_hit）
    _repeat_nudged = False     # 已塞过一次「别再打转」提醒
    _repeat_switched = False   # 已塞过一次「换一种做法接着做完」（再犯才兜底收尾）
    _midstream_resumes = 0     # 流中途断「从断点接着写」已续次数（≤_MIDSTREAM_RESUME_CAP）
    _trunc: dict = {}          # 本次模型调用的信号回传（_call_with_reconnect 的 sink）：answered / partial / truncated
    _trunc_resumes = 0         # 「达到单次输出上限、自动接着写」已续次数（与网络断续写分开计数·见 agenttrunc.trunc_resume_cap）
    _trunc_carry = ""          # 已续写攒下的正文（兜底交付要看**全文**、不能只看最后一段）
    _any_out = False           # 本轮到目前为止有没有产出过东西（正文 / 工具调用）——空回复判定的依据
    configure_limits(provider)  # 压缩阈值随本家模型的上下文窗口（1M 模型别按 8 万字裁；无字段/不认识的模型回退现值）
    _history = HistoryMeter()
    _iters = _ar.iters_total(MAX_ITERS)  # T126 回合到顶自动续轮：MAX_ITERS×(1+OWLAGENT_AUTO_ROUNDS·默认3)；设 0＝逐字节回到旧行为
    for _i in range(_iters):
        if _i and _i % MAX_ITERS == 0:  # T126 到顶：带「已完成清单」自动再起一轮（绝不从头重扫）；最后一格仍不给工具兜底
            yield from _ar.begin_round(messages, _i // MAX_ITERS)
        # 往返多了先压缩上下文（裁掉中间旧工具往返、留 system+最初任务+最近若干轮），步数再多也不撑爆。
        messages = _compress_openai(messages, meter=_history)
        _tool_specs_kw = {"tool_specs": _wire_tools(tool_specs)} if _pass_specs else {}
        for _steer in drain_steers():
            # ★ 用户中途补充（用户 2026-07-31「随时补充不打断」）：插进消息流继续跑——任务不结束、不打断。
            messages.append({"role": "user", "content": "【用户中途补充】%s（请把这条补充并进你正在做的事里、别停下手头的活；与当前做法冲突时以用户最新意思为准）" % _steer})
            yield {"type": "steer", "text": _steer}
        # 最后一轮不给工具，逼模型用已查到的信息给出完整结果（绝不冷停在"处理上限"）。
        try:
            text, tool_calls = yield from _call_with_reconnect(
                lambda _st: _delivery_events(_tcx.guard(_one_openai_call(
                    url, api_key, model, _turn_images_last(messages, _turn_msg), allow_tools=(_ok := _i < _iters - 1),
                    temperature=coding_temp, _state=_st, **_call_kw, **_tool_specs_kw,
                ), _ok)),
                sink=_trunc, rescue=ctx_rescuer("openai", messages),  # T112 信号回传；上下文超窗就地压缩后重发（2026-09-15·见 ctx_rescuer）
            )
        except _Recoverable as e:
            # 流中途断「从断点接着写」：正文已吐过半截（就地重连不能跑·会重复正文）→
            # 把半截回灌成 assistant + 一句续写指令，让模型从停下的地方接着写完（有界防抖动无限续）。
            partial = getattr(e, "partial", "") or ""
            if partial and _midstream_resumes < _MIDSTREAM_RESUME_CAP and not _is_at_capacity(str(e)):
                _midstream_resumes += 1
                yield {"type": "status", "text": "连接断了一下，已自动从断点接着写…"}
                messages.append({"role": "assistant", "content": partial})
                messages.append({"role": "user", "content": _MIDSTREAM_CONTINUE_NUDGE})
                continue
            raise  # 没吐过正文（老行为：换下一个服务商）/ 续满上限 / 满负荷 → 照旧上抛
        tool_calls = _dedupe_tool_calls(tool_calls)  # 一次响应里完全相同的调用只执行一次（源头杜绝重复生成同名文件）
        # 参数被输出上限截断的那几个挑出来（只挑解析不出来的·完整的照常执行，绝不整轮废掉）；没截断＝原样、零回归。
        tool_calls, _broken = _tr.split_truncated_calls(tool_calls, bool(_trunc.get("truncated")))
        if text or tool_calls or _broken:
            _any_out = True
        if text and _repeat_hit(_recent_texts, text):
            if not _repeat_nudged:
                _repeat_nudged = True
                yield {"type": "status", "text": "检测到它在原地重复同一段话，已提醒它别再打转…"}
                messages.append({"role": "assistant", "content": text})
                messages.append({"role": "user", "content": _REPEAT_NUDGE})
                continue
            if not _repeat_switched:
                _repeat_switched = True  # 还没放弃：换一种做法接着把任务做完（用户「我要的是把任务做完」）
                yield {"type": "status", "text": "仍在重复，已让它换一种做法接着把任务做完…"}
                messages.append({"role": "assistant", "content": text})
                messages.append({"role": "user", "content": _REPEAT_SWITCH})
                continue
            # 换法后仍原文重复 → 兜底收尾：不给工具，逼它用已查到的信息给出结果并如实说明（兜底·绝不假装做完）
            yield {"type": "status", "text": "换法后仍重复，已收尾（用已查到的信息给出结果并如实说明卡点）。"}
            text2, _ = yield from _call_with_reconnect(
                lambda _st: _delivery_events(_one_openai_call(url, api_key, model, messages, allow_tools=False, temperature=coding_temp, _state=_st, **_call_kw, **_tool_specs_kw))
            )
            if _delivery_required and not delivered_file:
                yield {"type": "text", "text": DELIVERY_MISSING}
                return
            yield from _maybe_autodeliver(user_messages, delivered_file, turn_start, text2 or text)
            return
        if text:
            _recent_texts.append(text)
            if len(_recent_texts) > _REPEAT_WINDOW:
                _recent_texts.pop(0)
        # ★ 达到单次输出上限被截断、且这一轮没有工具调用 → 把半截回灌 + 一句「接着写完」再跑一段，
        #   把长稿一段段续完（用户「不限产出」：过去这里直接收尾，用户拿到的就是半句话）。
        #   有进度闸（这一段一个字都没续出来就停）+ 有上限（agenttrunc.trunc_resume_cap）。
        if _tr.should_resume(_trunc, tool_calls, _broken, text, _trunc_resumes):
            _trunc_resumes += 1
            _trunc_carry += text
            yield {"type": "status", "text": _tr.TRUNC_STATUS}
            messages.append({"role": "assistant", "content": text})
            messages.append({"role": "user", "content": _tr.TRUNC_CONTINUE_NUDGE})
            continue
        if not tool_calls and not _broken:
            # 批量出图没做够 → 静默塞一句「继续」再跑一段（只进本次内部消息列、不落库不发前端），让它一张接一张做完、不必用户催；
            # ★轮末对账（T122）：进度闸判「不续」之后再问一遍账——给了准数还差一截就再催一段，连着 3 段没新图且同因才认输并如实报缺口。
            _go, _nudge, _note, _st = _batch_cont_step(_bst, _bt, _imgs_made, _imgs_at_ckpt, _autoconts)
            if _st: yield {"type": "status", "text": _st}
            if _go:
                if text:
                    messages.append({"role": "assistant", "content": text})
                messages.append({"role": "user", "content": _nudge})
                _imgs_at_ckpt = _imgs_made
                _autoconts += 1
                continue
            if _note: yield {"type": "text", "text": _note}  # 催不动了：缺口如实写进正文末（绝不假装做完）
            # ★2026-08-22 真机事故（用户：计划 3/4 就收场、最后「读回核对」步没做）——
            #   计划还有未完成步就想收工 → 塞提醒让它按计划做完再走（本轮只催一次，防死循环；
            #   催了还不做，后端收口会如实标「未完成·需核对」，绝不假装完成）。
            if not _plan_nudged and _unfinished_plan_steps():
                _plan_nudged = True
                if text:
                    messages.append({"role": "assistant", "content": text})
                messages.append({"role": "user", "content": _PLAN_UNFINISHED_NUDGE})
                yield {"type": "status", "text": "计划还有没做完的步骤，已让它按计划做完再收尾…"}
                continue
            if _delivery_required and not delivered_file:
                if not _delivery_nudged:
                    _delivery_nudged = True
                    messages.append({"role": "assistant", "content": text})
                    messages.append({"role": "user", "content": DELIVERY_NUDGE})
                    yield {"type": "status", "text": DELIVERY_STATUS}
                    continue
                yield {"type": "text", "text": DELIVERY_MISSING}
                return
            # 收尾兜底：用户要 Word/PDF、本轮却没真出过文件、但写了像样草稿 → 替它把文档生成出来、发卡（绝不让"我会生成"变空话）。
            # 传 _trunc_carry + text＝**续写攒起来的全文**（只传最后一段会让长稿兜底交付只拿到尾巴＝丢字）。
            _ad: dict = {}
            yield from _tr.watch_autodeliver(
                _maybe_autodeliver(user_messages, delivered_file, turn_start, _trunc_carry + (text or "")), _ad)
            # 空回复（T112）：整轮零正文、零工具、零图、零文件 —— 过去这里静默 return、run_agent 照发 done，
            # 用户只看到一个空气泡、回退链一次都不会动。现在抬成 _Recoverable：没吐过东西 → 自动换下一个备用模型
            # 接着答；已吐过 → 上层如实收尾并标 transient（可整轮重跑）。
            if _tr.is_empty_round(_any_out, delivered_file, _ad, _trunc):
                raise _Recoverable(_tr.EMPTY_REPLY_MSG)
            return
        agentturn.note_assistant_text(text)  # T111：这段已给用户看过，换家时告诉下一家别重复说
        messages.append(
            {
                "role": "assistant",
                "content": text or None,
                "tool_calls": [
                    {
                        "id": tc["id"],
                        "type": "function",
                        "function": {"name": tc["name"], "arguments": tc["arguments"]},
                    }
                    # 参数被截断的那几个也要在场（否则下面它们的 tool 结果没有对应的 tool_call_id，通道当场 400）；
                    # split_truncated_calls 已把它们的 arguments 归一成合法的 "{}"，半截原文另存在 truncated_raw。
                    for tc in tool_calls + _broken
                ],
            }
        )
        terminal = False
        pending_imgs = []  # 篇19 看屏幕：本轮工具抓到的截图 data URL，攒到所有工具结果回灌后另起一条 user 视觉消息带回模型
        _par = _parallel_prerun_readonly(tool_calls)  # 全是只读查询且 ≥2 个 → 已并发跑完，下面按索引取结果
        for _i, tc in enumerate(tool_calls):
            # 静默重试：make_document 空 content → 不刷"生成文档—错误"气泡，只把纠正喂回模型让它补全正文重来（用户 2026-06-15）
            if _doc_empty_content(tc["name"], tc["arguments"]):
                yield {"type": "status", "text": "正在整理文档内容…"}
                out, _ = run_tool(tc["name"], tc["arguments"])
                out = ToolOutcome.from_result((out, _), _tool_failed_receipt).receipt
                messages.append({"role": "tool", "tool_call_id": tc["id"], "content": out})
                continue
            yield {"type": "tool", "name": tc["name"], "args": tc["arguments"]}
            _ps = _pre_tool_status(tc["name"])
            if _ps:
                yield {"type": "status", "text": _ps}
            outcome = _execute_tool_outcome(
                tc["name"], tc["arguments"], _par.get(_i) if _par is not None else None, tool_specs)
            out, side = outcome.receipt, _outcome_event_side(outcome)
            if outcome.reused and (outcome.side.get("file") or outcome.side.get("files")):
                delivered_file = True  # 不重发文件卡，但本 Run 已交付的事实仍用于阻止兜底重复生成
            # 气泡只显示「干净中文」：工具可经 side.display 指定给用户看的那句话（如内置浏览器抓评论只摆一句中文进度、
            # 绝不把英文 / JSON / 接口细节摆给用户——用户硬性要求）；没指定就照常摘要工具原始输出。
            _disp = side.get("display") if isinstance(side, dict) else None
            yield {"type": "tool_result", "name": tc["name"], "summary": _summary(_disp or out), **_detail(out)}
            _web_sources = pop_pending_sources()  # 模块H·联网兜底来源（§10.3/§10.6）：本工具若 web_search/web_fetch 真命中→实时 emit 来源 URL
            if _web_sources and outcome.succeeded and not outcome.reused:
                yield {"type": "sources", "items": _web_sources}
            # 工具产出了可下载文件（如 make_document 生成的 Word）→ 发 file 事件，后端落盘 + 前端出下载卡片。
            if isinstance(side, dict) and side.get("file"):
                yield {"type": "file", **side["file"]}
                delivered_file = True
            # 超长成稿自动分卷 → 多个文件，逐卷各发一张下载卡片（绝不丢产出：一卷都不能少）。
            if isinstance(side, dict) and side.get("files"):
                for _fev in side["files"]:
                    yield {"type": "file", **_fev}
                delivered_file = True
            # 工具画了图（make_image）→ 发 image 事件，后端收集进 images，各通道直推/网页展示（让任何模型都能出真图，不靠 ASCII）。
            if isinstance(side, dict) and side.get("images"):
                yield {"type": "image", "images": side["images"]}
                _imgs_made += len(side["images"]) if isinstance(side["images"], list) else 1  # 批量出图计数：供自动接续的进度闸判断
                _batch_on_image(_bst, _imgs_made)  # 又出图了＝没卡死：对账停滞清零＋已出张数同步给达标闸（T122）
                # 批量出图进度播报（2026-08-21·需求文档细节优化欠账「无逐张进度」收口）：本轮有目标张数时，
                # 每出一批如实报「已出 N/目标 M 张」——上百张的长任务不再黑屏干等。非批量（_bt==0）一律不报＝零回归。
                if _bt:
                    _new_imgs = _imgs_made - _imgs_done0  # 本进程新产张数（断点续做基线不算在节奏里）
                    _pace_txt = ""
                    if _bt > 0 and _new_imgs >= 2:
                        _per = (time.time() - _batch_t0) / _new_imgs  # 实测平均秒/张
                        _left = max(_bt - _imgs_made, 0) * _per
                        _pace_txt = f"·约{_per:.0f}秒/张·预计还需约{int(_left // 60)}分钟" if _left > 90 else f"·约{_per:.0f}秒/张"
                    yield {"type": "status", "text": f"已生成 {_imgs_made}/{_bt} 张{_pace_txt}…"}
            # 工具做了视频（make_video）→ 发 video 事件，后端收集落盘、前端用 <video> 播放。
            if isinstance(side, dict) and side.get("video"):
                yield {"type": "video", "video": side["video"]}

            # 方案选择器（propose_plans·用户 2026-08-15）：side.plans → plans 事件，
            # 后端转发+记会话日志、前端渲染三方案卡（30 秒不选自动选推荐）。
            if isinstance(side, dict) and side.get("plans") and not _plans_sent:
                _plans_sent = True
                yield {"type": "plans", **side["plans"]}            # AI 自建定时任务 → 发 schedule 事件，有用户上下文的后端据此落库到调度器。
            if isinstance(side, dict) and side.get("schedule"):
                yield {"type": "schedule", **side["schedule"]}
            # AI 提交了「后台生成的 3D 任务」（tool_make_3d 异步路径只建任务不死等）→ 发 pending3d 事件，
            # 有用户上下文的后端据此持久化任务、由扫描器隔一段时间轮询取回后自动把模型投回本对话（用户不用守着等）。
            if isinstance(side, dict) and side.get("pending3d"):
                yield {"type": "pending3d", **side["pending3d"]}
            # AI 自建技能 → 发 skill 事件，有用户上下文的后端据此落库到该用户技能库。
            if isinstance(side, dict) and side.get("skill"):
                yield {"type": "skill", **side["skill"]}
            # AI 部署本地大模型（deploy_local_model 拉取完成）→ 发 local_model_deploy，后端登记进用户模型列表。
            if isinstance(side, dict) and side.get("local_model_deploy"):
                yield {"type": "local_model_deploy", **side["local_model_deploy"]}
            # AI 把整理结果存入知识库（用户在对话里确认后）→ 发 knowledge 事件，有用户上下文的后端据此真正落库 + 向量索引。
            if isinstance(side, dict) and side.get("knowledge"):
                yield {"type": "knowledge", **side["knowledge"]}
            # AI 从对话启动「文件夹批量整理→知识库」后台长任务 → 发 kbtask_start，有用户上下文的后端据此开跑。
            if isinstance(side, dict) and side.get("kbtask_start"):
                yield {"type": "kbtask_start", **side["kbtask_start"]}
            # AI 中止文件夹整理任务 → 发 kbtask_cancel。
            if isinstance(side, dict) and "kbtask_cancel" in side:
                yield {"type": "kbtask_cancel"}
            # AI大数据·KP 工具真发生的计费调用/结果缓存 → 发 bigdata_call，后端记调用统计 + 写查询缓存（聊天路径不再绕开那层）。
            if isinstance(side, dict) and side.get("bigdata"):
                yield {"type": "bigdata_call", "calls": side["bigdata"]}
            # 危险动作确认请求（run_command 遇危险但合法命令）→ 发 confirm 事件；后端存"待确认"、用户确认后再执行（§7.2）。
            if isinstance(side, dict) and side.get("confirm"):
                yield {"type": "confirm", **side["confirm"]}
            # 终端可见化（用户 2026-07-31）：真执行的每条命令带一张终端卡（命令+退出码+输出头尾）给用户看。
            if isinstance(side, dict) and side.get("shell"):
                yield {"type": "shell", **side["shell"]}
            mem = memory_event(tc["name"], tc["arguments"]) if outcome.succeeded and not outcome.reused else None
            if mem:
                yield {"type": "memory", **mem}  # kind/text/important[+category/rationale/appliesWhen]，记忆一分类字段随之透传
            prof = profile_event(tc["name"], tc["arguments"]) if outcome.succeeded and not outcome.reused else None
            if prof:
                yield {"type": "memory_profile", "text": prof["text"]}
            fgt = forget_event(tc["name"], tc["arguments"]) if outcome.succeeded and not outcome.reused else None
            if fgt:
                yield {"type": "memory_forget", "query": fgt["query"]}
            td = todo_event(tc["name"], tc["arguments"]) if outcome.succeeded and not outcome.reused else None
            if td:
                yield {"type": "todo", **td}
            cp = coding_plan_event(tc["name"], tc["arguments"]) if outcome.succeeded and not outcome.reused else None
            if cp:
                yield {"type": "coding_plan", **cp}
            fc = files_changed_event(tc["name"], tc["arguments"]) if outcome.succeeded and not outcome.reused else None
            if fc:
                yield {"type": "files_changed", **fc}
            if outcome.succeeded and is_terminal(tc["name"]):
                yield {"type": "text", "text": out}
                terminal = True
            messages.append({"role": "tool", "tool_call_id": tc["id"], "content": out})
            agentturn.note_tool_turn(tc["name"], tc["arguments"], outcome)
            _du = _model_image_url(side)  # 篇19 看屏幕：observe_screen 抓的图先攒着（不能插在工具结果之间）
            if _du:
                pending_imgs.append(_du)
        # 参数被输出上限截断的调用：一个都不执行，只回灌一条诚实指引（分段落盘 / source_path 传路径），让它改法重来。
        for _btc in _broken:
            yield {"type": "status", "text": _tr.TRUNC_ARG_STATUS}
            messages.append({"role": "tool", "tool_call_id": _btc["id"], "content": _tr.arg_truncated_result(_btc)})
        # 本轮所有工具结果都回灌完后，再把截图作为一条 user 视觉消息补上（让模型亲眼看见画面）。
        _img_msg = _openai_image_message(pending_imgs)
        if _img_msg:
            messages.append(_img_msg)
        agentturn.mark_boundary()  # T111：本轮工具结果已全部回灌、新正文还没开始＝可安全换家的边界
        if terminal:
            return
    # 兜底：最后一轮已 allow_tools=False，模型必给出完整结果并 return，正常到不了这里。


# ============== Anthropic Messages 通道(/v1/messages) ==============
def _one_anthropic_call(url, api_key, model, system_blocks, messages, allow_tools=True, effort=None, _state=None,
                        max_output_tokens=None, tool_specs=None):
    """一次 Messages 调用（流式）：逐块产出 text 事件；返回 (正文, 工具调用列表, 回灌用 assistant 块)。

    _state：`_call_with_reconnect` 传入的可变字典——一旦吐出**最终正文**就置 answered=True（供「就地重连」判定，见其文档）。

    allow_tools=False（兜底最后一轮）：不给工具，逼模型用已有信息直接给出完整结果，避免冷停。
    effort：推理强度档位（low/medium/high/extra/max）。非轻档时开 Claude 扩展思考——想得更深、答得更好。

    思考块的回灌（硬约束）：开了思考又带工具时，Anthropic 要求把本轮 assistant 的 thinking 块（含 signature）
    **原样**回灌、且须排在正文/工具调用之前，否则下一轮带 tool_result 续问会被判 400。故下面按**原序**重建
    assistant content：thinking / redacted_thinking 在前、text、tool_use 在后，思考块带回签名。轻档（不开思考、
    无 thinking 块）时此重建与开思考前完全等价——默认路径行为分毫不变。
    """
    _state = init_execution_state(_state)
    _mt = _anthropic_max_tokens(model, max_output_tokens)  # 用户配了「单次最大输出」就用它（已按模型天花板夹紧），没配＝原来的 32000/8192
    payload = {
        "model": model,
        "max_tokens": _mt,
        "system": system_blocks,
        "messages": messages,
        "stream": True,
    }
    # 推理强度（用户 2026-06-18）：非轻档开扩展思考；轻档/haiku 不带此键（最快、最省额度）。
    # ★ 第三个参数是本轮真实的 max_tokens：用户把上限配小时，思考预算必须跟着夹紧（预算 ≥ max_tokens 会被判 400、
    #   整条通道当场不可用＝弱化能力）——夹到放不下就干脆不开思考，模型照样能用。
    think = _anthropic_thinking(model, effort, _mt)
    if think:
        payload["thinking"] = think
    if allow_tools and (specs := _anthropic_tools() if tool_specs is None else tool_specs):
        payload["tools"] = specs
        payload["tool_choice"] = {"type": "auto"}
    # C16 提示缓存断点：断点只打在**本次 payload 的副本**上（system_blocks / messages 跨迭代复用，
    #   原地写会逐轮累积、且事后甩不掉）；这家不认就摘掉原样重发，正文一个字不少（见 anthropic_chat.send）。
    #   unrelated：识图拒收那类「明摆着与断点无关」的失败跳过整份重传（省一次大 payload 上传；判不出仍照常重发）。
    _timer = agentusage.Timer()  # 首字从发请求起算（同上·2026-09-26 自检 F-04）
    resp = _anthropic_send(url, api_key, payload, unrelated=_cache_retry_unrelated)
    _tokens = {}   # T146：Anthropic 的真 token 分两段——message_start 给输入量与缓存命中、message_delta 给最终输出量
    from .toolheartbeat import hidden_stream_progress
    hidden = hidden_stream_progress()
    blocks = {}  # index -> {type,id,name,json,text,thinking,signature,data}
    order = []  # block 出现顺序（回灌 assistant content 须按原序，思考块还要原样带回签名）
    reasoning_open = False  # 扩展思考流是否已开 <think> 还没闭合（实时吐给前端「深度思考」卡片）
    _hold = agentturn.NarrationHold(has_tools=bool(payload.get("tools")))  # 英文过渡话闸（见 agentturn）：只压「后面紧跟调工具」的英文过程话，答案一个字不拦

    def _vis(d):  # 真给用户看的一段正文：记账 + 成事件（过渡话闸放行之后才走到这）
        nonlocal reasoning_open
        evs = [{"type": "text", "text": "</think>"}] if reasoning_open else []
        reasoning_open = False
        reply.append(d)
        agentturn.mark_answer_started()
        return evs + [{"type": "text", "text": d}]
    with resp, StreamReply(_state) as reply:
        for etype, obj in _net_guard(_anthropic_iter_sse(resp)):
            if etype == "content_block_start":
                _timer.first()  # 任何内容块开始（含工具调用）都算「模型开始吐东西了」
                idx = obj.get("index", 0)
                cb = obj.get("content_block") or {}
                ctype = cb.get("type")
                # 思考块结束、换成正文/工具块：先闭合 <think>，绝不让思考卡片把后面的答案也吞进去。
                if reasoning_open and ctype not in ("thinking", "redacted_thinking"):
                    reasoning_open = False
                    yield {"type": "text", "text": "</think>"}
                blocks[idx] = {
                    "type": ctype, "id": cb.get("id"), "name": cb.get("name"),
                    "json": [], "text": [], "thinking": [], "signature": [], "data": cb.get("data"),
                }
                order.append(idx)
                if ctype == "text":  # 新的一段正文：前一段还攒着（不是紧跟调工具的过渡话）就先补发
                    _fl = _hold.start_block()
                    if _fl:
                        yield from _vis(_fl)
            elif etype == "content_block_delta":
                idx = obj.get("index", 0)
                delta = obj.get("delta") or {}
                dt = delta.get("type")
                slot = blocks.get(idx)
                if dt == "text_delta":
                    d = delta.get("text")
                    if d:
                        _timer.first()  # T146 首字延迟
                        if slot is not None:
                            slot["text"].append(d)  # 回灌给模型的那份照记全（过渡话闸只管给不给用户看）
                        visible = _hold.feed(d)
                        if visible:
                            yield from _vis(visible)
                        else:
                            hidden(d)
                elif dt == "input_json_delta":
                    if slot is not None:
                        slot["json"].append(delta.get("partial_json") or "")
                        hidden(delta.get("partial_json"))
                elif dt == "thinking_delta":
                    # 扩展思考正文：实时包进 <think>…</think> 吐给前端（「深度思考」卡片据此展示，与推理模型通道一致），
                    # 同时累计到 slot——带工具时须把整块（含签名）原样回灌、否则下一轮判 400。
                    # 但**绝不**计入回复正文：返回 / 回灌的助手正文只含真正答案（思考过程不回灌模型）。
                    td = delta.get("thinking") or ""
                    if td:
                        _timer.first()  # T146 首字延迟：扩展思考也算「模型开始吐东西了」
                        if not reasoning_open:
                            reasoning_open = True
                            yield {"type": "text", "text": "<think>"}
                        yield {"type": "text", "text": td}
                        if slot is not None:
                            slot["thinking"].append(td)
                elif dt == "signature_delta":
                    # 思考块签名：回灌时必须原样带上（接口据此校验思考块未被篡改）。
                    if slot is not None:
                        slot["signature"].append(delta.get("signature") or "")
                        hidden(delta.get("signature"))
            elif etype == "error":
                raise _stream_recoverable(_state, (obj.get("error") or {}).get("message") or "Claude 接口返回错误")
            elif etype == "message_start":
                _tokens = agentusage.merge(_tokens, agentusage.from_anthropic_start(obj))  # T146 输入量 + 缓存读写
            elif etype == "message_delta":
                # 输出达到 max_tokens 被截断（T112）：记进 state 交循环「自动接着写」。
                if _tr.anthropic_delta_truncated(obj):
                    _tr.mark_truncated(_state)
                _tokens = agentusage.merge(_tokens, agentusage.from_anthropic_delta(obj))  # T146 最终输出量
            elif etype == "message_stop":
                mark_terminal(_state, "message_stop")
                break
        _fl = _hold.finish(any((blocks.get(i) or {}).get("type") == "tool_use" for i in order))  # 后面跟着调工具的英文过程话不发
        if _fl:
            yield from _vis(_fl)
    if reasoning_open:
        # 流结束时思考块还开着（只给了思考没给正文，少见）：补闭合，绝不留半个开标签污染后文。
        yield {"type": "text", "text": "</think>"}
    if not has_normal_terminal(_state):
        raise _stream_recoverable(_state, "Anthropic 响应缺少 message_stop（可能连接中断）")
    yield agentusage.event(model, "anthropic", _tokens, _timer, prefix=agentusage.prefix_of(payload, "anthropic"))  # T146 记账：恒发一条
    assistant_blocks = []
    tool_calls = []
    for idx in order:  # 按原序重建：thinking/redacted_thinking 在前，text、tool_use 在后
        slot = blocks.get(idx) or {}
        t = slot.get("type")
        if t == "thinking":
            if signature := "".join(slot["signature"]):  # 有签名才回灌（无签名的残块带回反被判 400）
                assistant_blocks.append(
                    {"type": "thinking", "thinking": "".join(slot["thinking"]), "signature": signature}
                )
        elif t == "redacted_thinking":
            if slot.get("data"):
                assistant_blocks.append({"type": "redacted_thinking", "data": slot["data"]})
        elif t == "text":
            if slot.get("text"):
                assistant_blocks.append({"type": "text", "text": "".join(slot["text"])})
        elif t == "tool_use":
            raw = "".join(slot["json"])
            assistant_blocks.append(
                {"type": "tool_use", "id": slot.get("id"), "name": slot.get("name"), "input": _anthropic_parse_input(raw)}
            )
            tool_calls.append({"id": slot.get("id"), "name": slot.get("name"), "arguments": raw.strip() or "{}"})
    return reply.text, tool_calls, assistant_blocks


def _loop_anthropic(provider, system_text, user_messages, system_parts=None, tool_specs=None):
    url = provider["baseURL"].rstrip("/") + "/messages"
    api_key = provider.get("apiKey")
    model = provider["model"]
    effort = provider.get("effort")  # 推理强度档位（无＝默认轻档不思考）
    effort = _coding_anthropic_effort(provider, effort)  # 编程链：提到不低于 high（开思考）；对话链原样、零变化
    # 单次最大输出（T112）：配了才作为额外 kwarg 带下去（缺省调用形态与旧版逐字节一致）；下游按模型上限夹紧、并同步夹思考预算。
    _mo = _tr.clamp_max_output(provider.get("maxOutputTokens"))
    _mo_kw = {"max_output_tokens": _mo} if _mo else {}
    # C16 提示缓存 + 首响提速（2026-09-21）：有历史时 system 只留稳定段（断点落在它末尾）、易变段并进末条用户消息——
    #   「稳定段 + 整段历史」跨轮逐字节不变、断点真能命中；首轮 / 拿不到分段时退回老形态（两块 system 带断点 / 单块不打断点）。
    system_text, _vol = _volatile_layout(system_text, system_parts, user_messages)
    system_blocks = (_anthropic_build_system(system_text, stable_known=True) if _vol else _anthropic_build_system(system_parts[0], volatile=system_parts[1])
                     if system_parts and system_parts[0] else _anthropic_build_system(system_text))
    # 历史助手消息里的 <think> 思考块不回灌模型（思考过程只供当时展示，见 _strip_think_history）。
    messages = _attach_volatile(_anthropic_build_messages(_strip_think_history(user_messages)), _vol, "anthropic")
    _pass_specs = _accepts_tool_specs(_one_anthropic_call)
    if _pass_specs and tool_specs is None:
        tool_specs = _anthropic_tools()
    turn_start = time.time()  # 本轮起点：兜底交付据此只认「本轮新写」的草稿（见 _maybe_autodeliver）
    delivered_file = False    # 本轮是否真给用户出过文件（出过就不触发兜底，绝不重复发卡）
    _delivery_required = send_file_required(user_messages)
    _delivery_nudged = False
    def _delivery_events(events):
        return guard_delivery_text(events, _delivery_required, lambda: delivered_file)
    _bt = brandstyle.batch_target_live()  # 本轮批量出图目标（cli 已按用户实质请求置位；非批量或手上没有出图工具＝0＝绝不接续）
    # ★断点续做（2026-08-30 真机痛点：100 张做到 86 张被中断，重发后只能用户手打「从第 87 张补齐」）：
    #   中断重开的进程从对话历史找回「本批已产张数」当基线——自动接续闸据此算还差多少张、不再从 0 误判
    #   「一张都没做」；模型侧靠紧随注入的断点提示从第 N+1 张接着做、绝不重做已生成的（不重复花钱）。
    _imgs_done0, _batch_resume_on, _batch_resume_nudge = _batch_resume_state(user_messages, _bt)
    _batch_t0 = time.time()  # 批量出图节奏基线：实测「本进程已产张数×耗时」算平均速度、预估剩余（只报实测、不瞎估）
    _imgs_made = _imgs_done0; _imgs_at_ckpt = _imgs_done0; _autoconts = 0  # 批量自动接续：已出张数（断点续做含历史基线）/ 上个接续点张数（进度闸）/ 已接续次数（上限闸）
    _bst = _batch_state(_bt, _imgs_made)  # 轮末对账状态（T122）：已出张数同步给达标闸 + 本轮停滞原因册
    if _bt: yield {"type": "batch_resumable", "target": _bt, "done": _imgs_done0}  # 批量＝可断点续做作业：看门狗杀了重开时照台账只补缺、绝不重头再来
    if _batch_resume_on:  # 断点续做：开工前告诉模型「已做好 N 张、从第 N+1 张接着做」（只进本次内部消息列·不落库）
        yield {"type": "status", "text": "检测到本批量出图已完成 %d 张，自动从第 %d 张续做（已完成的保留、不重复生成）…" % (_imgs_done0, _imgs_done0 + 1)}
        messages.append({"role": "user", "content": _batch_resume_nudge})
    _plan_nudged = False     # 计划未完成提醒：本轮只催一次（防死循环）
    _plans_sent = False  # 方案卡每轮只发一次（模型一轮里重复调 propose_plans 不重发卡·2026-08-17 真机：二次调用重置卡+倒计时翻倍）
    _recent_texts: list = []   # 原地打转守卫：最近几条助手正文（窗口内查重·见 _repeat_hit）
    _repeat_nudged = False     # 已塞过一次「别再打转」提醒
    _repeat_switched = False   # 已塞过一次「换一种做法接着做完」（再犯才兜底收尾）
    _midstream_resumes = 0     # 流中途断「从断点接着写」已续次数（≤_MIDSTREAM_RESUME_CAP）
    _trunc: dict = {}          # 本次模型调用的信号回传（_call_with_reconnect 的 sink）：answered / partial / truncated
    _trunc_resumes = 0         # 「达到单次输出上限、自动接着写」已续次数（与网络断续写分开计数·见 agenttrunc.trunc_resume_cap）
    _trunc_carry = ""          # 已续写攒下的正文（兜底交付要看**全文**、不能只看最后一段）
    _any_out = False           # 本轮到目前为止有没有产出过东西（正文 / 工具调用）——空回复判定的依据
    configure_limits(provider)  # 压缩阈值随本家模型的上下文窗口（1M 模型别按 8 万字裁；无字段/不认识的模型回退现值）
    _history = HistoryMeter()
    _iters = _ar.iters_total(MAX_ITERS)  # T126 回合到顶自动续轮：MAX_ITERS×(1+OWLAGENT_AUTO_ROUNDS·默认3)；设 0＝逐字节回到旧行为
    for _i in range(_iters):
        if _i and _i % MAX_ITERS == 0:  # T126 到顶：带「已完成清单」自动再起一轮（绝不从头重扫）；最后一格仍不给工具兜底
            yield from _ar.begin_round(messages, _i // MAX_ITERS)
        # 往返多了先压缩上下文（裁掉中间旧轮、留最初任务+最近若干轮），步数再多也不撑爆。
        messages = _compress_anthropic(messages, meter=_history)
        _tool_specs_kw = {"tool_specs": _wire_tools(tool_specs, anthropic=True)} if _pass_specs else {}
        for _steer in drain_steers():
            # ★ 用户中途补充（用户 2026-07-31「随时补充不打断」）：插进消息流继续跑——任务不结束、不打断。
            messages.append({"role": "user", "content": "【用户中途补充】%s（请把这条补充并进你正在做的事里、别停下手头的活；与当前做法冲突时以用户最新意思为准）" % _steer})
            yield {"type": "steer", "text": _steer}
        # 最后一轮不给工具，逼模型用已查到的信息给出完整结果（绝不冷停在"处理上限"）。
        try:
            text, tool_calls, assistant_blocks = yield from _call_with_reconnect(
                lambda _st: _delivery_events(_tcx.guard(_one_anthropic_call(
                    url, api_key, model, system_blocks, messages,
                    allow_tools=(_ok := _i < _iters - 1), effort=effort, _state=_st, **_mo_kw, **_tool_specs_kw,
                ), _ok, "anthropic")),
                sink=_trunc, rescue=ctx_rescuer("anthropic", messages),  # T112 信号回传；上下文超窗就地压缩后重发（2026-09-15·见 ctx_rescuer）
            )
        except _Recoverable as e:
            # 流中途断「从断点接着写」（与 openai 通道同款）：已吐半截回灌 + 续写指令，有界防抖动无限续
            partial = getattr(e, "partial", "") or ""
            if partial and _midstream_resumes < _MIDSTREAM_RESUME_CAP and not _is_at_capacity(str(e)):
                _midstream_resumes += 1
                yield {"type": "status", "text": "连接断了一下，已自动从断点接着写…"}
                messages.append({"role": "assistant", "content": partial})
                messages.append({"role": "user", "content": _MIDSTREAM_CONTINUE_NUDGE})
                continue
            raise
        tool_calls = _dedupe_tool_calls(tool_calls)  # 一次响应里完全相同的调用只执行一次（源头杜绝重复生成同名文件）
        # 参数被输出上限截断的那几个挑出来（只挑解析不出来的·完整的照常执行，绝不整轮废掉）；没截断＝原样、零回归。
        tool_calls, _broken = _tr.split_truncated_calls(tool_calls, bool(_trunc.get("truncated")))
        if text or tool_calls or _broken:
            _any_out = True
        if text and _repeat_hit(_recent_texts, text):
            if not _repeat_nudged:
                _repeat_nudged = True
                yield {"type": "status", "text": "检测到它在原地重复同一段话，已提醒它别再打转…"}
                messages.append({"role": "assistant", "content": text})
                messages.append({"role": "user", "content": _REPEAT_NUDGE})
                continue
            if not _repeat_switched:
                _repeat_switched = True  # 还没放弃：换一种做法接着把任务做完（用户「我要的是把任务做完」）
                yield {"type": "status", "text": "仍在重复，已让它换一种做法接着把任务做完…"}
                messages.append({"role": "assistant", "content": text})
                messages.append({"role": "user", "content": _REPEAT_SWITCH})
                continue
            yield {"type": "status", "text": "换法后仍重复，已收尾（用已查到的信息给出结果并如实说明卡点）。"}
            text2, _2, _3 = yield from _call_with_reconnect(
                lambda _st: _delivery_events(_one_anthropic_call(
                    url, api_key, model, system_blocks, messages,
                    allow_tools=False, effort=effort, _state=_st, **_mo_kw, **_tool_specs_kw,
                ))
            )
            if _delivery_required and not delivered_file:
                yield {"type": "text", "text": DELIVERY_MISSING}
                return
            yield from _maybe_autodeliver(user_messages, delivered_file, turn_start, text2 or text)
            return
        if text:
            _recent_texts.append(text)
            if len(_recent_texts) > _REPEAT_WINDOW:
                _recent_texts.pop(0)
        # ★ 达到单次输出上限被截断、且这一轮没有工具调用 → 半截回灌 + 一句「接着写完」再跑一段（与 openai 通道同款）。
        #   本段没有 tool_use，助手侧回灌纯文本 content 合法、无需带思考块签名。
        if _tr.should_resume(_trunc, tool_calls, _broken, text, _trunc_resumes):
            _trunc_resumes += 1
            _trunc_carry += text
            yield {"type": "status", "text": _tr.TRUNC_STATUS}
            messages.append({"role": "assistant", "content": text})
            messages.append({"role": "user", "content": _tr.TRUNC_CONTINUE_NUDGE})
            continue
        if not tool_calls and not _broken:
            # 批量出图没做够 → 静默塞一句「继续」再跑一段（只进本次内部消息列、不落库不发前端）；★轮末对账（T122）：
            # 进度闸判「不续」之后再问一遍账——还差一截就再催一段，连着 3 段没新图且同因才认输并如实报缺口。
            # 助手侧只回灌纯答案文本（string content，anthropic 合法）：本段没有 tool_use，无需带思考块签名，也就没有回灌思考块引发 400 的风险。
            _go, _nudge, _note, _st = _batch_cont_step(_bst, _bt, _imgs_made, _imgs_at_ckpt, _autoconts)
            if _st: yield {"type": "status", "text": _st}
            if _go:
                if text:
                    messages.append({"role": "assistant", "content": text})
                messages.append({"role": "user", "content": _nudge})
                _imgs_at_ckpt = _imgs_made
                _autoconts += 1
                continue
            if _note: yield {"type": "text", "text": _note}  # 催不动了：缺口如实写进正文末（绝不假装做完）
            # 2026-08-22：计划还有未完成步就想收工 → 塞提醒做完再走（本轮只催一次）
            if not _plan_nudged and _unfinished_plan_steps():
                _plan_nudged = True
                if text:
                    messages.append({"role": "assistant", "content": text})
                messages.append({"role": "user", "content": _PLAN_UNFINISHED_NUDGE})
                yield {"type": "status", "text": "计划还有没做完的步骤，已让它按计划做完再收尾…"}
                continue
            if _delivery_required and not delivered_file:
                if not _delivery_nudged:
                    _delivery_nudged = True
                    messages.append({"role": "assistant", "content": text})
                    messages.append({"role": "user", "content": DELIVERY_NUDGE})
                    yield {"type": "status", "text": DELIVERY_STATUS}
                    continue
                yield {"type": "text", "text": DELIVERY_MISSING}
                return
            # 收尾兜底：用户要 Word/PDF、本轮却没真出过文件、但写了像样草稿 → 替它把文档生成出来、发卡（绝不让"我会生成"变空话）。
            # 传 _trunc_carry + text＝**续写攒起来的全文**（只传最后一段会让长稿兜底交付只拿到尾巴＝丢字）。
            _ad: dict = {}
            yield from _tr.watch_autodeliver(
                _maybe_autodeliver(user_messages, delivered_file, turn_start, _trunc_carry + (text or "")), _ad)
            # 空回复（T112）：整轮零正文、零工具、零图、零文件 —— 过去这里静默 return、run_agent 照发 done，
            # 用户只看到一个空气泡、回退链一次都不会动。现在抬成 _Recoverable：没吐过东西 → 自动换下一个备用模型
            # 接着答；已吐过 → 上层如实收尾并标 transient（可整轮重跑）。
            if _tr.is_empty_round(_any_out, delivered_file, _ad, _trunc):
                raise _Recoverable(_tr.EMPTY_REPLY_MSG)
            return
        agentturn.note_assistant_text(text)  # T111：这段已给用户看过，换家时告诉下一家别重复说
        messages.append({"role": "assistant", "content": assistant_blocks})
        tool_results = []  # 本轮所有 tool_result 须装进**同一条** user 消息（与 assistant 的 tool_use 一一对应）
        terminal = False
        _par = _parallel_prerun_readonly(tool_calls)  # 全是只读查询且 ≥2 个 → 已并发跑完，下面按索引取结果
        for _i, tc in enumerate(tool_calls):
            # 静默重试：make_document 空 content → 不刷"生成文档—错误"气泡，只把纠正喂回模型让它补全正文重来。
            if _doc_empty_content(tc["name"], tc["arguments"]):
                yield {"type": "status", "text": "正在整理文档内容…"}
                out, _ = run_tool(tc["name"], tc["arguments"])
                out = ToolOutcome.from_result((out, _), _tool_failed_receipt).receipt
                tool_results.append({"type": "tool_result", "tool_use_id": tc["id"], "content": out})
                continue
            yield {"type": "tool", "name": tc["name"], "args": tc["arguments"]}
            _ps = _pre_tool_status(tc["name"])
            if _ps:
                yield {"type": "status", "text": _ps}
            outcome = _execute_tool_outcome(
                tc["name"], tc["arguments"], _par.get(_i) if _par is not None else None, tool_specs)
            out, side = outcome.receipt, _outcome_event_side(outcome)
            if outcome.reused and (outcome.side.get("file") or outcome.side.get("files")):
                delivered_file = True  # 不重发文件卡，但本 Run 已交付的事实仍用于阻止兜底重复生成
            _disp = side.get("display") if isinstance(side, dict) else None
            yield {"type": "tool_result", "name": tc["name"], "summary": _summary(_disp or out), **_detail(out)}
            _web_sources = pop_pending_sources()  # 模块H·联网兜底来源（§10.3/§10.6）：本工具若 web_search/web_fetch 真命中→实时 emit 来源 URL
            if _web_sources and outcome.succeeded and not outcome.reused:
                yield {"type": "sources", "items": _web_sources}
            if isinstance(side, dict) and side.get("file"):
                yield {"type": "file", **side["file"]}
                delivered_file = True
            if isinstance(side, dict) and side.get("files"):
                for _fev in side["files"]:
                    yield {"type": "file", **_fev}
                delivered_file = True
            if isinstance(side, dict) and side.get("images"):
                yield {"type": "image", "images": side["images"]}
                _imgs_made += len(side["images"]) if isinstance(side["images"], list) else 1  # 批量出图计数：供自动接续的进度闸判断
                _batch_on_image(_bst, _imgs_made)  # 又出图了＝没卡死：对账停滞清零＋已出张数同步给达标闸（T122）
                # 批量出图进度播报（2026-08-21）：本轮有目标张数时如实报「已出 N/目标 M 张」。非批量不报＝零回归。
                if _bt:
                    _new_imgs = _imgs_made - _imgs_done0  # 本进程新产张数（断点续做基线不算在节奏里）
                    _pace_txt = ""
                    if _bt > 0 and _new_imgs >= 2:
                        _per = (time.time() - _batch_t0) / _new_imgs  # 实测平均秒/张
                        _left = max(_bt - _imgs_made, 0) * _per
                        _pace_txt = f"·约{_per:.0f}秒/张·预计还需约{int(_left // 60)}分钟" if _left > 90 else f"·约{_per:.0f}秒/张"
                    yield {"type": "status", "text": f"已生成 {_imgs_made}/{_bt} 张{_pace_txt}…"}
            if isinstance(side, dict) and side.get("video"):
                yield {"type": "video", "video": side["video"]}

            # 方案选择器（propose_plans·用户 2026-08-15）：side.plans → plans 事件，
            # 后端转发+记会话日志、前端渲染三方案卡（30 秒不选自动选推荐）。
            if isinstance(side, dict) and side.get("plans") and not _plans_sent:
                _plans_sent = True
                yield {"type": "plans", **side["plans"]}
            if isinstance(side, dict) and side.get("schedule"):
                yield {"type": "schedule", **side["schedule"]}
            # AI 提交了「后台生成的 3D 任务」（tool_make_3d 异步路径只建任务不死等）→ 发 pending3d 事件，
            # 有用户上下文的后端据此持久化任务、由扫描器隔一段时间轮询取回后自动把模型投回本对话（用户不用守着等）。
            if isinstance(side, dict) and side.get("pending3d"):
                yield {"type": "pending3d", **side["pending3d"]}
            if isinstance(side, dict) and side.get("skill"):
                yield {"type": "skill", **side["skill"]}
            # AI 部署本地大模型（deploy_local_model 拉取完成）→ 发 local_model_deploy，后端登记进用户模型列表。
            if isinstance(side, dict) and side.get("local_model_deploy"):
                yield {"type": "local_model_deploy", **side["local_model_deploy"]}
            if isinstance(side, dict) and side.get("knowledge"):
                yield {"type": "knowledge", **side["knowledge"]}
            if isinstance(side, dict) and side.get("kbtask_start"):
                yield {"type": "kbtask_start", **side["kbtask_start"]}
            if isinstance(side, dict) and "kbtask_cancel" in side:
                yield {"type": "kbtask_cancel"}
            if isinstance(side, dict) and side.get("bigdata"):
                yield {"type": "bigdata_call", "calls": side["bigdata"]}
            if isinstance(side, dict) and side.get("confirm"):
                yield {"type": "confirm", **side["confirm"]}
            # 终端可见化（用户 2026-07-31）：真执行的每条命令带一张终端卡（命令+退出码+输出头尾）给用户看。
            if isinstance(side, dict) and side.get("shell"):
                yield {"type": "shell", **side["shell"]}
            mem = memory_event(tc["name"], tc["arguments"]) if outcome.succeeded and not outcome.reused else None
            if mem:
                yield {"type": "memory", **mem}  # kind/text/important[+category/rationale/appliesWhen]，记忆一分类字段随之透传
            prof = profile_event(tc["name"], tc["arguments"]) if outcome.succeeded and not outcome.reused else None
            if prof:
                yield {"type": "memory_profile", "text": prof["text"]}
            fgt = forget_event(tc["name"], tc["arguments"]) if outcome.succeeded and not outcome.reused else None
            if fgt:
                yield {"type": "memory_forget", "query": fgt["query"]}
            td = todo_event(tc["name"], tc["arguments"]) if outcome.succeeded and not outcome.reused else None
            if td:
                yield {"type": "todo", **td}
            cp = coding_plan_event(tc["name"], tc["arguments"]) if outcome.succeeded and not outcome.reused else None
            if cp:
                yield {"type": "coding_plan", **cp}
            fc = files_changed_event(tc["name"], tc["arguments"]) if outcome.succeeded and not outcome.reused else None
            if fc:
                yield {"type": "files_changed", **fc}
            if outcome.succeeded and is_terminal(tc["name"]):
                yield {"type": "text", "text": out}
                terminal = True
            agentturn.note_tool_turn(tc["name"], tc["arguments"], outcome)
            # 篇19 看屏幕：observe_screen 抓的图直接内联进本条 tool_result（Messages 原生支持，不破坏 tool_use↔tool_result 配对）。
            tool_results.append(_anthropic_tool_result(tc["id"], out, _model_image_url(side)))
        # 参数被输出上限截断的调用：不执行，只回灌诚实指引（assistant_blocks 里那几个 tool_use 块已在场，
        # 这里补齐它们的 tool_result，保住 tool_use↔tool_result 一一配对，否则下一轮 400）。
        for _btc in _broken:
            yield {"type": "status", "text": _tr.TRUNC_ARG_STATUS}
            tool_results.append({"type": "tool_result", "tool_use_id": _btc["id"], "content": _tr.arg_truncated_result(_btc)})
        messages.append({"role": "user", "content": tool_results})
        agentturn.mark_boundary()  # T111：本轮工具结果已全部回灌、新正文还没开始＝可安全换家的边界
        if terminal:
            return
    # 兜底：最后一轮已 allow_tools=False，模型必给出完整结果并 return，正常到不了这里。


# ============== 编排：回退链 ==============
def _run_one(provider, system_text, user_messages, system_parts=None, tool_specs=None):
    """system_parts（C16）：(稳定段, 易变段)。各条通道都用：有历史时把易变段并进末条用户消息、system 只留稳定段（缓存前缀跨轮不变）；
    Anthropic 通道另把稳定段末尾打缓存断点。不传＝退回整段单块形态、system 不打缓存断点（行为与拆分前一致）。"""
    loop = _loop_anthropic if provider.get("type") == "anthropic" else _loop_openai
    loop_kw = {"system_parts": system_parts}
    # 保持旧测试替身和第三方适配器的四参调用面。只有新循环明确接受时才注入整轮缓存的 Schema。
    if tool_specs is not None and _accepts_tool_specs(loop):
        loop_kw["tool_specs"] = tool_specs
    return loop(provider, system_text, user_messages, **loop_kw)


# 提示缓存断点重试的两个辅助件已搬到 agentretry（那儿才是它们的归宿）；这里保留同名转发，
# 调用点与测试打桩一个字都不用改。
def _err_body(e) -> str:
    from . import agentretry as _rt
    return _rt.err_body(e)


def _cache_retry_unrelated(e) -> bool:
    from . import agentretry as _rt
    return _rt.cache_retry_unrelated(e)


# HTTP 错误的人话简述 _HTTP_BRIEF / _friendly_http_msg 已整段迁进 agentturn（T111 第六族·2026-09-05），
# 上面的 `from .agentturn import ...` 在本命名空间原样再导出——agent._friendly_http_msg 的调用面与打桩面一字未变。


# 能力协商结果缓存（首响加速⑧·《首响加速升级优化方案》「重试可见+能力协商结果缓存」）：
# 某条中转/模型一旦被实证「识图拒收」（400 unknown variant image_url），按 baseURL#model 记住——
# 之后每轮**不再先撞一次失败再剥离**，直接在发前把图转文字（每轮省一次必败的往返）。
# 常驻工作进程里跨轮生效；一次性进程内同轮多 provider 间也生效。键含线路+模型版本，换线/换型自然失效。
_IMG_REJECT_MEMO: dict = {}


def _img_reject_key(provider) -> str:
    return f"{(provider.get('baseURL') or '').rstrip('/')}#{(provider.get('model') or '')}"


def _note_vision_reject(provider) -> None:
    try:
        _IMG_REJECT_MEMO[_img_reject_key(provider)] = True
    except Exception:  # noqa: BLE001
        pass


def _known_vision_reject(provider) -> bool:
    try:
        return bool(_IMG_REJECT_MEMO.get(_img_reject_key(provider)))
    except Exception:  # noqa: BLE001
        return False


def _with_run_scope(fn):
    from functools import wraps

    @wraps(fn)
    def scoped(*args, **kwargs):
        scope = begin_run()
        with use_run(scope):
            try:
                yield from fn(*args, **kwargs)
            finally:
                scope.close()

    return scoped


@_with_run_scope
def run_agent(providers, user_messages, caller_system=None, memory_block=None, skills_block=None):
    """跑一轮智能体：沿回退链尝试，逐事件产出。providers 为有序回退链。

    ⚠ user_messages 会被就地追加（换家交棒时补一条「本轮已完成的工作记录」user 消息，只在内存、不落库）——
      调用方若要拿同一个 list 再跑一轮，请自行传副本。"""
    if not providers:
        yield {"type": "error", "error": "没有可用的模型", "transient": False}
        return
    last_err = "对话失败"
    # 最后一次失败是否「瞬时类」（用户 2026-08-12：API 不稳定不该直接判死任务）——
    #   网络断/读超时/5xx/限流/满负荷＝transient（过会儿重试多半能成）；鉴权/参数/地区/识图拒收＝非 transient（重试无意义）。
    #   无人值守路径（定时任务/外部通道）据此决定是否整轮自动重跑；网页对话流式已吐字不受影响。
    last_transient = False
    turn_start = time.time()  # 本轮起点：长稿断点自动续写据此只认「本轮新写且在长大」的成稿
    # 生图模型档位（用户 2026-07-02）：配了才注入——让 system 告诉对话模型 make_image 走强档精简/弱档详细≤1000字。
    _img_tier = image_model_tier() if image_gen_configured() else None
    # 本对话工作区里跨轮还在的文件（用户 2026-07-03）：本轮起点算一次即可（一轮内稳定），注进 system 让 AI
    # 「基于刚才做的/传的文件再做一份新文件」时先按名读它，而不是当它不存在从头另做、或把旧文件原样发回。
    _conv_files = list_conversation_files()
    # 专家模式（用户 2026-07-04）：正式作答**之前**先按「多模型会诊 / 循环深度思考」跑一轮更审慎的思考，把使用痕迹事件 yield 给前端
    #   （🩺/🧠 卡片），并把「答前思考结论」作为 expert_block 交给提示拼装（2026-09-21 起进易变段而不再并进 caller_system：结论每轮都变，
    #   放稳定段会让缓存前缀每轮作废），供下面正常的作答循环忠实采纳——工具照常可用。两个开关都没开且没有临时口令 → None、整段跳过，零回归。
    _expert_note = None
    try:
        _expert = resolve_expert_active(user_messages)
    except Exception:  # noqa: BLE001 判定失败绝不阻断对话
        _expert = None
    if _expert and (_expert.get("moa") or _expert.get("deep")):
        try:
            _concl = yield from run_expert_thinking(_expert, user_messages)
        except Exception as exc:  # noqa: BLE001 普通思考失败可降级；致命超时必须进入退 75 路径
            if process_restart_required(exc):
                raise
            _concl = None
            yield {"type": "status", "text": "专家模式思考未能完成，已改用普通方式回答。"}
        if _concl:
            _expert_note = _expert_merge_system("", _concl)  # 只取整块正文，不再拼进 caller_system
    agentturn.set_user_lang(user_messages)  # 英文过渡话闸只在中文对话里拦（见 agentturn）
    # 先判权限再选工具。按需与兼容档各有一份请求内缓存，换模型只转换实际使用的协议。
    catalog = visible_catalog()
    if user_messages and isinstance(user_messages[-1], dict) and user_messages[-1].get("role") == "user":
        request = msg_text(user_messages[-1]).strip()
        if request.startswith("/三维成片 "):
            from . import project
            yield from project.deliver(providers, request.removeprefix("/三维成片 ").strip(), catalog, film=True)
            yield {"type": "done"}
            return
        if request.startswith("/整套方案 "):
            from . import project
            yield from project.deliver(providers, request.removeprefix("/整套方案 ").strip(), catalog)
            yield {"type": "done"}
            return
    _selected_rule_packs = select_rule_packs(user_messages, catalog.keys(), _conv_files)
    _media = media_capabilities_block() if "coding" in _selected_rule_packs else None
    _run_one_accepts_tool_specs = _accepts_tool_specs(_run_one)
    menus = {}
    for i, provider in enumerate(providers):
        profile = _prompt_profile(provider)
        if profile not in menus:
            menus[profile] = ToolMenu(catalog, adaptive=profile == "adaptive", messages=user_messages,
                                      packs=_selected_rule_packs, files=_conv_files, skills=skills_block)
        menu = menus[profile]
        # C16：两段分开算（稳定段 / 易变段）。整段文本仍由 join_system_parts 拼回去、与拆分前逐字节一致（首轮 / 后台纯文字加工照用整段）；
        #   有历史时各条通道都把易变段并进末条用户消息、system 只留稳定段——缓存前缀（稳定段 + 整段历史）跨轮不变（见 prompt.volatile_layout）。
        system_parts = build_system_prompt_parts(
            caller_system=caller_system,
            memory_block=memory_block,
            model=provider.get("model"),
            skills_block=skills_block,
            image_tier=_img_tier if "make_image" in menu.names else None, expert_block=_expert_note,  # 专家结论走易变段（缓存断点之后）
            conversation_files=_conv_files,
            media_block=_media,  # 编程可用的多模态武器库（用户 2026-07-31：做游戏/UI/网页主动配齐素材）
            rule_packs=_selected_rule_packs,  # 按需规则包（SP-01）：挑包也按真发给模型的那份工具清单
            fast_lane=is_fast_lane(), exposed_tools=menu.exposed,  # 快通道整段不注 TOOL_GUIDE；完整通道按真发给模型的工具清单裁剪
            prompt_profile=profile,
        )
        system_text = join_system_parts(system_parts)
        emitted = False
        agentturn.reset()  # T111：工作记录/回合边界按 provider 清零（交棒过的活已进 user_messages，不必重复累计）
        img_stripped = False  # 本 provider 是否已因「识图拒收」把图转文字重试过（防重复剥离/死循环）
        # 能力协商缓存（首响加速⑧）：这条线路**上轮已被实证**识图拒收 → 本轮发前直接剥离，不再先白撞一次失败往返。
        #   看图自检确认「收不到图」的线路同理；换到备用线路（i>0）还带着图时先实测一次（主线路在入口已测过，这里只看结论）。
        if _messages_have_images(user_messages) and (
                _known_vision_reject(provider) or _vc_blind(provider, allow_probe=i > 0)):
            img_stripped = True
            _m_desc = 0
            try:
                from . import imagedesc
                # 判定按**本条 provider**（force=True 强制剥离），但转描述可用**本条之后的备用链**——
                # 链里还有识图模型时，图的内容照样进得了模型，而不是只剩一句"看不了"（铁律 0）。
                # 本条自己已记在识图拒收缓存里，pick_vision_providers 会把它排除，绝不再拿它白撞一次 400。
                _m_desc = imagedesc.describe_images_for_textonly(
                    list(providers[i:]), user_messages, force=True) or 0
            except Exception as exc:  # noqa: BLE001 普通识图兜底可降级；致命超时不得吞掉
                if process_restart_required(exc):
                    raise
                _strip_images_inline(user_messages)
            yield {"type": "status", "text": (
                "当前模型看不了图片，已借链里的识图模型把 %d 张图转成文字描述接着答…" % _m_desc if _m_desc
                else "当前模型看不了图片，已自动改为只把文字发给它接着答…")}
        resumes = 0       # 本 provider 已「自动从断点接着写」的次数（上限 _AUTO_RESUME_CAP）
        last_draft = -1.0  # 上次断点时成稿字节数（进度闸：不长大就别再续，防空转）
        # 同一 provider 内：长稿写到一半断了（值守重试也没救回）→ 读草稿自动接着写，绝不让十万字白干。
        # 仅当工作区确有「本轮新写且在长大」的成稿才续（短任务/问答/出图拿不到草稿 → 行为零变化）；有上限、有进度闸。
        while True:
            try:
                events = _run_one(
                    provider,
                    system_text,
                    user_messages,
                    system_parts=system_parts,
                    **({"tool_specs": menu} if _run_one_accepts_tool_specs else {}),
                )
                if not _UNATTENDED and not emitted and not resumes and i + 1 < len(providers):
                    events = start_with_backup(events)
                for ev in events:
                    if ev.get("type") == "usage":
                        # T146 记账事件：打上「这笔账出在回退链第几跳」（0＝首选模型）后原样上抛。
                        # ★绝不置 emitted——它是「模型已经吐东西了」的判据（决定断线后是接着写还是换家），
                        #   记账事件若被当成产出，回退链与空回复兜底会当场行为变异。
                        ev["fallback_hop"] = i
                        yield ev
                        continue
                    emitted = True
                    yield ev
                yield {"type": "done"}
                return
            except ModelReadIdle:
                yield {
                    "type": "error", "transient": False, "interrupted": True, "reason": "model_idle",
                    "error": "长时间未收到模型的新内容，已停止等待。为避免重复执行，未自动重发。请先核对已有结果。",
                }
                return
            except ModelPolicyError as e:
                if not emitted and i + 1 < len(providers):
                    yield {"type": "status", "text": "当前账号无法使用这个模型地址，正在切换备用模型。"}
                    break
                yield {"type": "error", "error": e.reason, "transient": False}
                return
            except _Recoverable as e:
                last_err = str(e)
                last_transient = True  # 网络断/读流中断/连接开不了＝瞬时类，无人值守路径可整轮重跑
                # 「这个具体模型被上游限流/满负荷」(上游原话 'Selected model is at capacity. Please try a
                #  different model.')——**不是额度问题**(额度≠服务器有空)。点名说清，免得像用户那样以为「明明有额度
                #  却老用不了」是自己配置坏了；并把生硬英文原文换成纯中文友好句。换个稍旧的同款模型或备用模型即可继续。
                cur = _provider_label(provider)
                if _is_at_capacity(last_err):
                    # 话术**刻意避开** friendlyError 触发词（限流/额度/网络/密钥…）：这句是要**原样透给用户**的，
                    # 可它一旦含「限流/额度」，前端「翻人话」会按关键词把它误劫持成「被限流或额度不足、过会儿再试」——
                    # 正好把「满负荷、不是额度问题」说反、还误导用户干等（与鉴权失效/地区受限同款做法·门禁钉死）。
                    # 用「忙不过来 / 满负荷 / 用量·套餐」表达同一意思（'满负荷' 不是触发词），让它顺利原样透出。
                    last_err = (
                        (f"「{cur}」" if cur else "当前模型")
                        + "正忙不过来（这个模型服务器一时满负荷、排不上队），并不是你的用量或套餐的问题。"
                        "换一个模型就能继续，稍等它不忙了再用。"
                    )
                if emitted:
                    nxt = _autoresume_draft(turn_start, resumes, last_draft)
                    if nxt is not None:  # 有像样成稿且在长大且没超上限 → 从断点接着写
                        last_draft = nxt
                        resumes += 1
                        yield {"type": "status", "text": "刚断了一下，已自动从断点接着写…"}
                        continue
                    # T111 工具回合边界：什么都还没给用户看过、或上一轮工具结果刚回灌 → 换下一家接着做，
                    # 把已完成的工作记录交棒过去（已成功的工具一个都不重跑）。长稿续写救得回的情形已在上面截胡。
                    if agentturn.safe_to_switch():
                        _head = ((f"「{cur}」正被官方限流（模型满负荷、非额度问题）" if cur
                                  else "当前模型正被官方限流（满负荷、非额度问题）") if _is_at_capacity(str(e))
                                 else (f"「{cur}」这次没接上" if cur else "当前模型这次没接上"))
                        if (yield from agentturn.handoff_next(providers, i, user_messages, _head)):
                            break
                    yield {"type": "error", "error": last_err, "transient": True}  # 非长稿/没进展/已到上限 → 照旧收尾（瞬时类：可整轮重跑）
                    return
                if i + 1 < len(providers):
                    nm = _provider_label(providers[i + 1])
                    if _is_at_capacity(str(e)):
                        head = (f"「{cur}」正被官方限流（模型满负荷、非额度问题）" if cur
                                else "当前模型正被官方限流（满负荷、非额度问题）")
                        yield {"type": "status", "text": (f"{head}，已临时换用「{nm}」接着答…" if nm else f"{head}，正在切换备用模型…")}
                    else:
                        yield {"type": "status", "text": (f"主模型暂时不可用，已临时换用「{nm}」接着答…" if nm else "主模型暂时不可用，正在切换备用模型…")}
                break  # 没输出过 → 跳出续写循环，尝试下一个服务商
            except urllib.error.HTTPError as e:
                with consuming_http_error(e):
                    _cached = getattr(e, "_body_text", None)
                    body = _cached if isinstance(_cached, str) else e.read().decode("utf-8", "replace")
                body = readable_error_body(body)
                msg = agentturn.http_error_text(e.code, body, provider)  # 人话简述+厂商 message 层（原文 JSON 不再整坨直出）；上下文超窗先说清真因（2026-09-15）
                # —— 识图拒收(400)：当前模型/它走的中转通道「**收到图片就拒收**」（典型：某些 openai 兼容中转的
                #    gpt-5.x 只认纯文本 content，对 image_url 直接 400「unknown variant image_url, expected text」）。
                #    **这不是额度问题**（用户真机："gpt5.5 老用不了、明明有很多额度"——根因是会话里夹了图把它噎住，
                #    每一轮把历史图片再发过去都被拒，于是"老是用不了"）。处理：把图就地转文字（本地识图起着就转描述、
                #    没起就留诚实说明）再**原样重试一次**让对话继续；仍不行才如实告知（绝不把 Rust 报文甩给用户）。
                #    只在「还没吐过字」时重试——识图拒收发生在开连接阶段、未输出任何正文，重试绝不会重复正文。
                if e.code == 400 and _is_vision_reject(body):
                    _note_vision_reject(provider)  # 能力协商记账：这条线路实证识图拒收，下轮发前直接剥离、不再白撞一次
                    if not emitted and not img_stripped and _messages_have_images(user_messages):
                        img_stripped = True
                        _m_desc = 0
                        try:
                            from . import imagedesc
                            # 与上面那处同口径：判定按本条 provider（force），转描述借本条之后的备用链里的识图模型
                            # （本条刚被 _note_vision_reject 记账，pick_vision_providers 会排除它、不再白撞）。
                            _m_desc = imagedesc.describe_images_for_textonly(
                                list(providers[i:]), user_messages, force=True) or 0
                        except Exception as exc:  # noqa: BLE001 普通转文字失败可降级；致命超时不得吞掉
                            if process_restart_required(exc):
                                raise
                            _strip_images_inline(user_messages)
                        yield {"type": "status", "text": (
                            "当前模型看不了图片，已借链里的识图模型把 %d 张图转成文字描述接着答…" % _m_desc if _m_desc
                            else "当前模型看不了图片，已自动改为只把文字发给它接着答…")}
                        continue
                    # 不能重试（已吐字 / 没有可剥离的图 / 已剥离过仍被拒）→ 如实告知，并点明「跟用量/套餐无关」。
                    # 话术**刻意避开**「额度」等 friendlyError 触发词：这句要**原样透给用户**，可它一旦含「额度」，
                    # 前端「翻人话」会误劫持成「被限流或额度不足、过会儿再试」——正好把「不是额度问题」说反，还误导用户
                    # 干等重试（图还是看不了）。用「用量/套餐」表达同一意思（不是触发词），让这句诚实说明原样透出。
                    last_err = (
                        "当前模型（或它走的这条中转通道）不支持识图：会话里夹了图片，发过去被直接拒收，"
                        "这跟你的用量、套餐都没关系。可以换一个支持识图的模型，或新开一个不带图片的对话再问。"
                    )
                    if not emitted and i + 1 < len(providers):
                        nm = _provider_label(providers[i + 1])
                        yield {"type": "status", "text": (f"当前模型看不了图，已临时换用「{nm}」接着答…" if nm else "当前模型看不了图，正在切换其它模型…")}
                        break
                    yield {"type": "error", "error": last_err, "transient": False}
                    return
                # 账户级死账（余额不足/欠费/无资源包）→ **不当限流空守**：明示真因并立刻换备用模型接着答；
                #   没有备用就如实报「去充值/换模型」，绝不让用户在「思考中」干等几分钟（用户 2026-08-16 真机 GLM 欠费卡死）。
                from . import digest as _dg2
                if _dg2._billing_dead_text(body):
                    cur0 = _provider_label(provider) or "当前模型"
                    why = f"「{cur0}」账户余额不足或无可用资源包"
                    if emitted:
                        if agentturn.safe_to_switch() and (yield from agentturn.handoff_next(
                                providers, i, user_messages, why)):
                            break
                    elif i + 1 < len(providers):
                        nm = _provider_label(providers[i + 1])
                        yield {"type": "status", "text": (f"{why}，已临时换用「{nm}」接着答…" if nm else f"{why}，正在切换备用模型…")}
                        break
                    yield {"type": "error", "error": f"{why}。请检查服务商的账户状态，或在模型配置中切换模型。",
                           "transient": False}
                    return

                # 服务商有时使用其它 HTTP 状态码传达额度或限流。
                low = body.lower()
                if not is_context_overflow(e.code, body) and (e.code in (402, 429) or "额度" in body or any(
                    k in low for k in ("quota", "rate limit", "rate_limit", "insufficient", "usage limit", "too many request", "exceeded")
                )):
                    last_err = msg
                    reason, last_transient = limit_reason(e.code, body)
                    if emitted:
                        nxt = _autoresume_draft(turn_start, resumes, last_draft) if last_transient else None
                        if nxt is not None:  # 长稿被限流打断、但成稿仍在长大 → 也从断点接着写
                            last_draft = nxt
                            resumes += 1
                            yield {"type": "status", "text": "刚断了一下，已自动从断点接着写…"}
                            continue
                        if agentturn.safe_to_switch():  # T111：没给用户看过东西 / 正停在工具回合边界 → 换家接着做，工作记录随之交棒
                            _cur = _provider_label(provider)
                            if (yield from agentturn.handoff_next(
                                    providers, i, user_messages,
                                    (f"「{_cur}」{reason}" if _cur else f"当前模型{reason}"))):
                                break
                        yield {"type": "error", "error": msg, "transient": last_transient}
                        return
                    if i + 1 < len(providers):
                        nm = _provider_label(providers[i + 1])
                        yield {"type": "status", "text": (f"当前模型{reason}，已临时换用「{nm}」接着答…" if nm else f"当前模型{reason}，正在切换备用模型…")}
                    break
                # —— 鉴权类(401/403)：这条通道登录/密钥失效 → 同样**可回退**：跳过它、试回退链下一个，
                #    绝不让"一条通道掉线"挡住其它本可用的模型（用户 2026-06-25 真机：首选通道明明好的，
                #    document 任务被自动判成编程→编程链把一条已掉线的通道排在它之后，首选偶发抖一下
                #    回退到那条→返 401→旧逻辑当**终止错**报出，还笼统说"密钥失效"让人去重扫首选的密钥）。
                #    现在：能回退就回退（后面的 DeepSeek/火山/GLM 照样把活干完）；只有"已输出过/已到链尾"才如实报，
                #    且**点名是哪条通道**失效（绝不张冠李戴），用纯中文友好句让前端原样透出、不再套用泛化的密钥话术。
                # —— 地区/网络受限（多为 403 + unsupported_country_region_territory）：必须抢在「鉴权类」之前判！
                #    否则一条「地区不支持」的 403 会被下面当成「密钥/登录失效」，把「该查网络/代理」误导成「去重扫密钥」
                #    （用户那个血泪坑的同类：本仓只让少数几家海外大模型走代理，代理没连上/线路不对就撞这个）。
                #    处理同为**可回退**：跳过这条、试回退链下一个（国产模型直连照样把活干完），只是话术说清是网络/地区、非密钥。
                if _is_region_block(body):
                    chan = _provider_channel_label(provider)
                    last_transient = False  # 地区受限：重试无意义（代理不变结果不变）
                    # 话术**刻意避开** friendlyError 的触发词（网络/密钥/地区/区域/401/403…），让前端原样透出、不被泛化分支劫持
                    #（与上面「鉴权失效」那条同款做法·门禁钉死）；改用「地域 / 代理·VPN·线路 / 账号本身」表达同一个意思。
                    last_err = (
                        f"「{chan}」当前所在地域访问不了这个模型——多半是代理／VPN 没连上或线路不对，"
                        "并不是账号本身的问题。检查一下代理／VPN，或改用国产模型继续；你配置的其它模型不受影响、可继续使用。"
                    )
                    if emitted:
                        if agentturn.safe_to_switch():  # T111：正文没给用户看过 / 正停在工具回合边界 → 换家接着做（工作记录交棒）
                            if (yield from agentturn.handoff_next(
                                    providers, i, user_messages, f"「{chan}」当前所在地域访问受限")):
                                break
                        yield {"type": "error", "error": last_err, "transient": False}
                        return
                    if i + 1 < len(providers):
                        nm = _provider_label(providers[i + 1])
                        yield {"type": "status", "text": (f"「{chan}」当前所在地域访问受限，已临时换用「{nm}」接着答…" if nm else f"「{chan}」当前所在地域访问受限，正在切换其它模型…")}
                    break
                if e.code in (401, 403):
                    chan = _provider_channel_label(provider)
                    last_transient = False  # 鉴权失效：重试无意义（凭据不会自己变好）
                    last_err = (
                        f"「{chan}」的登录或访问凭据已失效，请在「模型」里重新登录或更新这条通道；"
                        "你配置的其它模型不受影响、可继续使用。"
                    )
                    if emitted:
                        # T111：先看是不是「工具回合边界」（工具结果刚回灌、新正文一个字都还没吐）——
                        #   是就换下一家接着做，把已完成的工作记录交棒过去（3 轮工具白干的病根就在这儿）。
                        if agentturn.safe_to_switch():
                            if (yield from agentturn.handoff_next(providers, i, user_messages, f"「{chan}」登录失效")):
                                break
                        # 已经输出过正文 → 不能换人重发（会重复正文），如实报（点名通道）。
                        yield {"type": "error", "error": last_err, "transient": False}
                        return
                    if i + 1 < len(providers):
                        nm = _provider_label(providers[i + 1])
                        yield {"type": "status", "text": (f"「{chan}」登录失效，已临时换用「{nm}」接着答…" if nm else f"「{chan}」登录失效，正在切换其它模型…")}
                    break
                # 其余 HTTP 错误：瞬时与否走 is_transient_http（全引擎唯一那把尺·判据与取舍见 agentretry.py）。
                # T111：这类错以前**一律当终止错**——回退链里还有好模型也不试，一条 405/404/500 就把整轮顶死。
                #   现在：5xx 已被 _open_with_retry 试满（试满才到这儿）、4xx 非鉴权（鉴权/地区/限流/识图拒收/死账
                #   都在上面截胡了）；只要「没吐过正文」或「正停在工具回合边界」且链里还有备用 → 说清真因换下一家；
                #   只有链尾（没备用）才如实报——诊断照旧在 status 里可见，绝不吞真因。
                last_transient = is_transient_http(e.code)
                last_err = msg
                if e.code == 405:
                    agentturn.log_http_405(e, provider)  # 405 现场进 stderr（用户可见话术一字不变）
                if (not emitted) or agentturn.safe_to_switch():
                    _cur = _provider_label(provider)
                    _why = _HTTP_BRIEF.get(e.code, "对方服务返回了错误")
                    if (yield from agentturn.handoff_next(
                            providers, i, user_messages,
                            (f"「{_cur}」报「{_why}」" if _cur else f"当前模型报「{_why}」"))):
                        break
                yield {"type": "error", "error": msg, "transient": last_transient}
                return
            except Exception as e:  # noqa: BLE001 普通未知异常可走回退；致命超时必须原样穿透
                if process_restart_required(e):
                    raise
                last_transient = False  # 未知异常保守判非瞬时
                # 裸异常（字段名/英文串）不直接砸给用户——包一层人话，原文收进括号（诊断不丢）
                last_err = f"处理时出了个意外，请重试一下（{str(e)[:160]}）"
                # T111：没吐过正文（或正停在工具回合边界）且链里还有备用 → 换下一家接着做，绝不因一条未知异常把整轮顶死。
                if (not emitted) or agentturn.safe_to_switch():
                    _cur = _provider_label(provider)
                    if (yield from agentturn.handoff_next(
                            providers, i, user_messages,
                            (f"「{_cur}」出了个意外" if _cur else "当前模型出了个意外"))):
                        break
                yield {"type": "error", "error": last_err, "transient": False}
                return
    yield {"type": "error", "error": last_err, "transient": last_transient}
