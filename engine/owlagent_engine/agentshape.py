# -*- coding: utf-8 -*-
"""消息成形与错误归类族（2026-09-22 从 agent.py 等价拆出·第九族）。

内容全是**叶子纯函数与常量**：openai 通道的 messages 拼装（_openai_messages）、工具调用去重 / 空文档判定 /
慢工具开跑提示（_dedupe_tool_calls / _doc_empty_content / _pre_tool_status）、读流护栏（_net_guard）、
通道点名与错误归类（_provider_label / _provider_channel_label / _is_vision_reject / _is_at_capacity /
_is_region_block）、图片剥离（_messages_have_images / _strip_images_inline）、本轮图片跟到末尾（_turn_images_last）、专家模式结论并入 system
（_EXPERT_SYS_PREFIX / _EXPERT_SYS_SUFFIX / _expert_merge_system）。

★ 为什么拆：agent.py 是热点文件、有封顶棘轮门禁（拆前 2001 行 / 封顶 2005，只剩 4 行头空间）。
  这一撮函数彼此独立、不读 agent 的可变全局、没有一个被测试打桩，是最干净的一刀。
★ 访问面不变：agent.py 用 `from .agentshape import (...)  # noqa: F401` 原样再导出，
  agent._openai_messages / agent._is_region_block / agent._EXPERT_SYS_SUFFIX 等调用点与测试一字不用改；
  源码族门禁按再导出闭包把本文件并进 agent 族的合并读（登记见 scripts/source-families-baseline.json）。
★ 刻意不搬：_parallel_prerun_readonly（它调 run_tool，测试在 agent 上打桩 run_tool——搬走桩就失效）、
  _err_body / _cache_retry_unrelated（agentretry 转发件）、_IMG_REJECT_MEMO 家族（可变全局）。
"""
from .agentnotes import WorkNote
import http.client
import json
import urllib.error

from .agentretry import ModelReadIdle, _Recoverable
from .net import ModelPolicyError
from .agentthink import _strip_think
from .prompt import attach_volatile as _attach_volatile


def _pre_tool_status(name):
    """慢工具开跑前先给用户一句"正在…"——尤其外部通道（微信等）没有网页那套工具状态提示，否则就是干等几十秒
    （用户反复强调"别让人死等、要让人看见它在动"）。视频解析要下载+逐字转写、查 KP 要调外部付费接口、
    联网搜索/读网页/通读文件夹/搜文件/执行命令/整理入库都可能等几秒到几十秒，最该有这句。"""
    return {
        "parse_video_link": "正在下载视频并逐字转写，可能要一会儿，请稍候…",
        "find_kp_contacts": "正在查询联系方式，请稍候…",
        "web_search": "正在联网搜索…",
        "web_fetch": "正在打开网页读取内容…",
        "read_folder": "正在通读文件夹，可能要一会儿…",
        "search_files": "正在搜索文件…",
        "organize_folder_to_knowledge": "正在整理资料入库，可能要一会儿…",
        "run_command": "正在执行命令…",
    }.get(name, "")


def _doc_empty_content(name, arguments):
    """make_document 被「空 content」调用？——用于"静默重试"：不向用户刷出"生成文档—错误"气泡，
    只把纠正提示喂回模型、让它把完整正文写进 content 重来（用户 2026-06-15 亲遇：模型以为
    系统能读到它上轮描述过的内容、连用空 content 调了 3 次，刷出 3 条吓人的报错、也没出文件）。
    与 tool_make_document 的取值口径一致（content 或 markdown 任一非空即算有内容）。"""
    if name != "make_document":
        return False
    try:
        a = json.loads(arguments or "{}") if isinstance(arguments, str) else (arguments or {})
    except (json.JSONDecodeError, TypeError, ValueError):
        return False
    if not isinstance(a, dict):
        return False
    c = a.get("content") or a.get("markdown") or ""
    return not str(c).strip()


def _dedupe_tool_calls(tool_calls):
    """一次响应里完全相同的工具调用（同名 + 同参数）只保留第一个，去掉后面的重复——
    用户 2026-08-14 真机坑「同一份文档冒出 4 张一样的下载卡」：模型一次响应里把同一个
    make_document（同名同参数）发了好几次，执行层照单全收就真生成了 4 个一模一样的文件。
    这是**从源头不重复执行**（不是事后在显示层去重盖住）——同一次调用只真跑一遍。
    只去「完全相同」（名字和参数逐字一致）的；参数不同的同名调用（如读两个不同文件）照常全保留。"""
    if not tool_calls:
        return tool_calls
    seen = set()
    out = []
    for tc in tool_calls:
        key = (tc.get("name"), (tc.get("arguments") or "").strip())
        if key in seen:
            continue
        seen.add(key)
        out.append(tc)
    return out


def _net_guard(it):
    """读流护栏：把「连接已开、正逐块读流时被掐断」的网络/IO 异常收窄成 `_Recoverable`，
    好让长稿写到一半被掐时走 run_agent 的「长稿断点自动续写」(step4)、而不是当未知错判死。
    —— 仅连接重置/不完整读/URLError 可恢复，耗尽读等待时不重发；**绝不吞** KeyError/JSON 等真 bug
       (那些照常上抛、好暴露问题)；GeneratorExit(用户点停止→关生成器)是 BaseException、不在捕获内，停止照样即时。
    —— 这层只改「读流中途断」的错误归类，不碰成功路径(逐块原样转发)。"""
    try:
        for x in it:
            yield x
    except (ModelPolicyError, ModelReadIdle):
        raise
    except TimeoutError as e:
        raise ModelReadIdle(str(e)) from e
    except (urllib.error.URLError, OSError, http.client.IncompleteRead) as e:
        raise _Recoverable("读取模型响应时连接中断：" + str(e)) from e


def _openai_messages(system_text, user_messages, volatile=None):
    """拼装 openai messages；用户消息带 images 时转成 vision 的 content 数组。volatile（易变段后置·首响提速）：并进末条用户消息；None＝旧形态逐字节不变。"""
    msgs = [{"role": "system", "content": system_text}]
    for m in user_messages:
        role = m.get("role") or "user"
        text = m.get("content") or ""
        if role == "assistant":
            text = _strip_think(text)  # 历史助手消息里的思考块不回灌模型（见上）
        images = m.get("images") if role == "user" else None
        files = m.get("files") if role == "user" else None
        # 文件：已提取文字的并入正文；二进制文件(如 PDF)该通道无法读取，仅附注文件名。
        if files:
            extra = []
            for f in files:
                name = f.get("name") or "文件"
                if f.get("text"):
                    extra.append(f"【附件：{name}】\n{f['text']}")
                else:
                    extra.append(f"【附件：{name}（当前模型无法读取其内容）】")
            if extra:
                joined = "\n\n".join(extra)
                text = (text + "\n\n" + joined) if text else joined
        if images:
            content = []
            if text:
                content.append({"type": "text", "text": text})
            for img in images:
                if isinstance(img, str) and img:
                    content.append({"type": "image_url", "image_url": {"url": img}})
            msgs.append({"role": role, "content": content})
        else:
            msgs.append(m if isinstance(m, WorkNote) else {"role": role, "content": text})
    return _attach_volatile(msgs, volatile, "openai")


def _turn_images_last(messages, turn_msg):
    """本轮用户发来的图，每一轮都跟在请求的最末尾（openai 兼容通道·2026-09-23·用户云端真机）。

    病根：有的中转站只把「最后一段对话」里的图交给模型——本机实测 tt-6-astra：一条消息带图单独问，次次看得到；
    同样的图后面跟一轮工具往返（建计划 / 读文档 / 出图都是），大多数请求提示词计数里压根没算图，模型原话
    「我看不到这条消息中的 5 张图片……请重新上传图片」——正是云端「发了 5 张图、AI 说没收到」的那一幕。
    把图挪到末尾（工具结果之后）实测次次看得到。

    做法（只改这一次发出去的请求·不动历史）：本轮那条用户消息后面已经有助手 / 工具消息时，把它的图挪到最末尾——
    最后一条本来就是用户消息（系统提醒 / 看屏幕截图）就并进它，否则另起一条；原位置留一句「图在末尾」，
    末尾写明「这是用户本轮发来的图、不是新的请求」。图只挪不复制：不多花一张图的钱。
    本轮消息仍是最后一条（一问一答、没调工具）→ 原样返回同一个列表，请求一个字节都不变。"""
    if turn_msg is None or not messages or messages[-1] is turn_msg:
        return messages
    idx = next((i for i, m in enumerate(messages) if m is turn_msg), -1)
    c = turn_msg.get("content") if idx >= 0 else None
    if not isinstance(c, list):
        return messages
    imgs = [b for b in c if isinstance(b, dict) and b.get("type") == "image_url"]
    if not imgs:
        return messages
    n = len(imgs)
    rest = [b for b in c if not (isinstance(b, dict) and b.get("type") == "image_url")]
    out = list(messages)
    out[idx] = dict(turn_msg, content=rest + [{"type": "text", "text": "（本条附带的 %d 张图片放在对话最末尾，多轮处理时始终跟在最新位置）" % n}])
    # 附注措辞（真跑教训）：只写「不是新的请求」时，模型出完图把这条当新消息回了句「收到，图已保留、不执行新的生成」——
    #   必须点明「不用回应它、接着把本轮的活做完并照常汇报」。
    tail = [{"type": "text", "text": "（系统附注：下面是用户本轮开头那条消息里附带的 %d 张图片，只是挪到最后让你一直看得到——"
                                     "不是新的请求、不用回应它；请接着处理上面的工具结果，把用户本轮的要求做完、照常汇报成果。）" % n}] + imgs
    last = out[-1]
    if last.get("role") == "user" and not last.get("tool_call_id"):
        lc = last.get("content")
        head = list(lc) if isinstance(lc, list) else ([{"type": "text", "text": lc}] if isinstance(lc, str) and lc else [])
        out[-1] = dict(last, content=head + tail)
    else:
        out.append({"role": "user", "content": tail})
    return out


def _provider_label(provider) -> str:
    """给「正在切换的备用模型」起个能给用户看的名字：用模型 ID（如 deepseek-chat / gpt-4o），
    它如实点出底层大模型（08 篇第 39 条允许如实说底层模型名）；拿不到就回空串、由调用方退回「备用模型」泛称。"""
    try:
        return str(provider.get("model") or "").strip()
    except Exception:  # noqa: BLE001
        return ""


def _provider_channel_label(provider) -> str:
    """给「这条通道」起个用户能看懂的中文名——专用于**鉴权失效（401/403）时点名是哪条通道**，
    绝不张冠李戴（用户 2026-06-25：首选通道明明是好的，却被回退链里另一条已掉线的通道 401
    顶出来、笼统报成"密钥失效"，让人以为要重扫首选的密钥）。按 provider.type 精确归名，附上底层模型名。"""
    try:
        t = (provider.get("type") or "").strip() if isinstance(provider, dict) else ""
    except Exception:  # noqa: BLE001
        t = ""
    model = _provider_label(provider)
    if t == "anthropic":
        return f"Claude·{model}" if model else "Claude（API Key）"
    return model or "当前模型"


def _is_vision_reject(body) -> bool:
    """这条 400 是不是「模型／它走的中转通道**收到图片就拒收**」（识图拒收）——而非额度/参数等其它 400。
    典型：某些 openai 兼容中转把 content 限成纯文本，遇到 image_url 直接 Rust serde 报
    「unknown variant `image_url`, expected `text`」（用户真机："gpt5.5 老用不了、明明有很多额度"的根因）；
    另含各家「不支持图片/视觉」的直白措辞。注意这判的是「**这条通道**不收图」，不是「模型不识图」——
    模型本身可能支持识图、只是用户配的这条中转通道不收，故无法靠 imagedesc 的保守白名单预判、只能被拒后回查。"""
    s = (body or "").lower()
    if "image_url" in s and ("unknown variant" in s or ("expected" in s and "text" in s)):
        return True
    # GLM/智谱系端点的同款拒收（2026-08-31 用户企微真机）：「messages.content.type 参数非法，取值范围 ['text']」——
    # 端点只收纯文本 content、会话里夹了图就 400；识别后走「图转文字+原样重试」同一防线。
    if "content.type" in s and "参数非法" in s and "['text']" in s:
        return True
    return any(p in s for p in (
        "does not support image", "image input is not", "image is not supported",
        "not support vision", "vision is not supported", "multimodal is not",
        "image_url is not", "unsupported content type", "no vision support",
    ))


def _messages_have_images(user_messages) -> bool:
    """用户消息里是否真带了图片（只认 user 角色的 images，与各通道拼装一致）。"""
    for m in user_messages or []:
        if (m.get("role") or "user") == "user" and m.get("images"):
            return True
    return False


def _strip_images_inline(user_messages) -> None:
    """把用户消息里的图片就地清掉、并在正文留一行诚实说明（imagedesc 兜底失败时的最后防线，绝不静默丢图）。"""
    for m in user_messages or []:
        imgs = m.get("images") or []
        if not imgs:
            continue
        note = "【这条消息附带 %d 张图片；当前模型（或它走的中转通道）无法识图，已无法读取图片内容】" % len(imgs)
        base = m.get("content") or ""
        m["content"] = (base + "\n\n" + note).strip() if base else note
        m["images"] = []


def _is_at_capacity(text) -> bool:
    """这条「主模型没吐字就断了」(_Recoverable) 是不是「上游把这个**具体模型**限流了/满负荷」——
    上游原话如 'Selected model is at capacity. Please try a different model.' /
    'Our servers are currently overloaded.' / 'the model is busy'。**它跟额度无关**（额度≠服务器有空）：
    是这个模型的服务器一时满了、换个模型即可（OpenAI 自己也叫你 try a different model）。
    单拎出来点名，免得像用户那样以为「明明有额度却老用不了」是自己配置坏了——其实是这个模型正被官方限流。"""
    s = (text or "").lower()
    return any(p in s for p in (
        "at capacity", "try a different model", "overloaded",
        "model is busy", "server is busy", "is busy. please",
    ))


def _is_region_block(body) -> bool:
    """这条鉴权类（多为 403）是不是「所在国家/地区/区域不被支持」——而**不是**密钥/登录失效。
    OpenAI 常以 HTTP 403 + `unsupported_country_region_territory`（正文「Country, region, or territory not supported」）抛出；
    这类根因是**网络/代理**（VPN 没连上或线路不对，本仓只让少数几家海外大模型走代理），换个网络/代理或改用国产模型即可。
    必须与「密钥/登录失效」分开：否则会像用户那个血泪坑一样，把「该查网络」误导成「去『模型』里重扫密钥/重新登录」，
    白折腾半天还找不到病根。只认**明确的地区/国家措辞**（绝不拿裸 'region' 之类误伤真·鉴权失败）。"""
    s = (body or "").lower()
    return any(p in s for p in (
        "unsupported_country_region_territory", "unsupported_country",
        "country, region, or territory", "region, or territory not",
        "not available in your country", "not available in your region",
        "not supported in your country", "not supported in your region",
        "country not supported", "region not supported",
    ))


# 专家模式·把「答前思考结论」并进 system 的前后缀（用户 2026-07-04）
_EXPERT_SYS_PREFIX = (
    "\n\n【专家模式·答前深度思考结论】\n"
    "在正式回答用户前，已按用户开启的「专家模式」先做了一轮更审慎的思考"
    "（多模型会诊 / 循环深度思考），得到下面这份结论草稿：\n\n"
)


# 注意（5g 铁律）：这段并进的是**最终作答模型**的 system，而它的思考对用户可见。
#   所以这里**绝不能**写「不要暴露这是分步思考的产物」这类"隐瞒话"——推理模型会把这句照搬进
#   可见思考里，反而像在刻意隐瞒（用户原话：写"防备话"被照搬进可见思考、反像隐瞒→正解是一开始就不写、
#   只做正向陈述）。何况专家模式本就公开展示 🩺 会诊 / 🧠 深度思考卡片，用户早看得见思考过了、无可隐瞒。
#   只做正向的"输出干净好读"引导即可。门禁：tests/test_expert_no_conceal.py。
_EXPERT_SYS_SUFFIX = (
    "\n\n请把上面这份结论作为**主要依据**，紧扣用户的实际需求给出最终回答："
    "认同就采纳、并组织成清晰好读的答复；若发现明显疏漏或错误可以修正并说明。"
    # 用户 2026-07-10：会诊的价值一半在共识、一半在分歧——最终答复里两者都要让用户看见，
    #   绝不能为了写得顺滑就把「分歧」磨没、只留共识与最终建议（那正是他反映「只看到共识、看不到分歧」的病根）。
    "最终答复里既要写清**各方的共识**（大家都认可、可放心采纳的交集结论），也要**如实呈现各方的分歧**——"
    "包括说法不一致之处、以及只有部分模型提到的独有角度 / 少数派观点 / 风险（即并集去掉交集的部分）；"
    "**共识与分歧都要让用户看见，绝不为了简洁流畅就把分歧或少数派观点略去、只留共识**。"
    "版式自然清晰即可，不必套用「结论草稿」这类模板措辞；该用工具就照常用（如需联网、生成文件、看图等）。"
)


def _expert_merge_system(caller_system, conclusion):
    """把专家模式「答前思考结论」并进 caller_system（prompt.py 会把 caller_system 放进 system 的上下文层）。
    结论只作正式作答的**依据**注入，不改变工具可用性、也不替代正式作答；空结论 → 原样返回。"""
    c = (conclusion or "").strip()
    if not c:
        return caller_system
    return (caller_system or "") + _EXPERT_SYS_PREFIX + c + _EXPERT_SYS_SUFFIX
