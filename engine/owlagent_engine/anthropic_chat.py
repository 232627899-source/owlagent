# -*- coding: utf-8 -*-
"""Anthropic Messages 通道（API Key）：组请求物料 + 带提示缓存断点发包。

净室原创实现，事实依据全部取自 Anthropic 公开接口文档：
  - 通道：<baseURL>/v1/messages
  - 鉴权：x-api-key: <API Key> + anthropic-version
  - 请求体：Messages 格式（model / max_tokens / system / messages / tools / stream）
  - 工具：Messages 的 tool 用 {name, description, input_schema}（与 openai 的 function 格式互转）
  - 流式事件：content_block_delta(text_delta / input_json_delta)、message_stop、error
海外请求经引擎统一的 build_opener 走系统代理（血泪第 1 条）——本模块产请求物料，并在末尾一节
（提示缓存断点）把「组请求 + 发包 + 被顶回来就摘掉断点原样重发」收成 send()：发包仍是经
agentretry → agent._open_with_retry 那条唯一对外拨号（代理/重试/超时一分不变），只是组包这段不再散在 agent.py。
"""

from .agentnotes import WorkNote
import json
import sys
import urllib.request

from .requestcache import request_bytes

from . import agentretry
from .agentusage import _host_of  # 「同一家」的判定是纯函数：与 stream_options 那套协商缓存共用一处，绝不各写一份
from .tools import tool_specs_openai

ANTHROPIC_VERSION = "2023-06-01"


def headers(api_key):
    return {
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "x-api-key": api_key or "",
        "anthropic-version": ANTHROPIC_VERSION,
    }


def iter_sse(resp):
    """逐条产出 (event_type, data_obj)。兼容 event:/data: 两行式与纯 data: 式；[DONE] 与坏 JSON 行跳过。"""
    event = None
    for raw in resp:
        line = raw.decode("utf-8", "replace").rstrip("\r\n")
        if line.startswith("event:"):
            event = line[6:].strip()
        elif line.startswith("data:"):
            data = line[5:].strip()
            if not data or data == "[DONE]":
                continue
            try:
                obj = json.loads(data)
            except json.JSONDecodeError:
                continue
            yield (event or obj.get("type")), obj
        elif line == "":
            event = None


def max_tokens(model, override=None):
    """单轮输出上限（Messages 必填）：取各模型安全区间内的较大值，长文也够写、又不触模型上限报 400。

    override（2026-09-05·T112）：用户在「模型」里配的「单次最大输出」。**按模型天花板夹紧**——
    填得比天花板大就用天花板（否则接口直接 400、整条通道不可用＝弱化能力）；填 ≤0 / 非数字 / 不填 → 维持原值。
    配小了也绝不丢字：达到上限时循环会自动「接着写」把长稿续完（见 agenttrunc）。"""
    m = (model or "").lower()
    ceiling = 8192 if "haiku" in m else 32000  # sonnet / opus 4.x 支持的安全上限内
    try:
        n = int(override)
    except (TypeError, ValueError):
        return ceiling
    return min(n, ceiling) if n > 0 else ceiling


# ============== 推理强度（思考深度档位）==============
# 值＝Claude 扩展思考(extended thinking)的预算 token 数；0＝不开思考（最快、最省额度）。
# 硬约束：预算须 ≥1024 且 **< max_tokens**，并要给正文留足空间——故所有档位都 ≤20000，
# 配 32000 的 max_tokens（开思考时仍给正文留 ≥12000，长答也够写、又不触上限报 400）。
# 用户 2026-06-18：要可调推理强度、最大＝Max；默认走轻档省额度。
EFFORT_BUDGET = {
    "off": 0,
    "low": 0,      # 轻：不开思考——最快、最省额度（默认；与开思考前的稳妥路径完全一致）
    "medium": 4000,   # 中：浅思考
    "high": 8000,     # 高：常规深思考
    "extra": 14000,   # 极致：更深
    "max": 20000,     # Max：最深（仍 < max_tokens、留 12000 写正文）
}
DEFAULT_EFFORT = "low"


def effort_budget(effort):
    """把档位名映射成思考预算 token 数；未知档位→默认（轻档=0、不思考）。"""
    key = (effort or DEFAULT_EFFORT).strip().lower() if isinstance(effort, str) else DEFAULT_EFFORT
    return EFFORT_BUDGET.get(key, EFFORT_BUDGET[DEFAULT_EFFORT])


def thinking_param(model, effort, max_tokens_eff=None):
    """按推理强度返回扩展思考参数 {type:enabled, budget_tokens:N}；轻档/haiku/预算不足→None（不带此参数）。

    haiku 走「最快」定位、不开思考（其 max_tokens 仅 8192、放不下像样思考预算）。
    预算 <1024（Anthropic 思考预算下限）一律视作不思考。返回 None 时调用方不应在请求体里放 thinking 键。

    max_tokens_eff（2026-09-05·T112）：本轮真实的 max_tokens。硬约束是「思考预算 < max_tokens 且要给正文留空间」——
    用户把「单次最大输出」配小时必须跟着夹紧，夹到放不下（<1024）就干脆不开思考：模型照样能用，
    绝不让一个配置把整条通道弄成 400（铁律 0）。不传＝旧行为逐字节一致。
    """
    m = (model or "").lower()
    if "haiku" in m:
        return None
    budget = effort_budget(effort)
    if max_tokens_eff:
        budget = min(budget, max(int(max_tokens_eff) - 4096, 0))
    if budget < 1024:
        return None
    return {"type": "enabled", "budget_tokens": budget}


class SystemBlocks(list):
    """system 块列表 + 一条跟着数据走的事实：**从头数几块是跨轮逐字不变的**（`stable`）。

    为什么把这条事实挂在列表上、而不是逐层加函数参数：需要它的是最底下的 `apply_cache_breakpoints`，
    中间隔着 `_loop_anthropic → _one_anthropic_call → send` 三层，逐层加参数会把好几个被测试打桩的
    函数签名一起改掉；而「断点该落在第几块」本来就是 `build_system` 分块时**已知的事实**，让它跟着块走最省事也最难错。
    退化行为是安全的：拿到一个普通 list（旧调用方/测试自造）时读不到 `stable`＝按 0 处理＝**不打 system 断点**，
    绝不会把断点猜到易变块上（那种断点跨轮必然 miss，还要多付一份写入价）。
    它就是个 list：json 序列化、len、下标、与普通 list 比相等，一切照旧。
    """

    stable = 0


def build_system(instructions, volatile=None, stable_known=False):
    """system 块：首块＝OwlAgent 的系统提示（稳定段），其后可选易变段。

    volatile（C16 复核后补）：把系统提示里**每轮都在变**的那一段（记忆/知识/时钟/本对话文件）单独成块放在末尾。
    为什么必须分块：提示缓存是**前缀**缓存，断点之前的内容一个字节变了就整段重建。改动前 instructions 是
    一整块、时钟行就在这块里（真跑一次典型装配：整段 45,003 字符、时钟行在 98.2% 处），断点打在这块末尾
    ＝跨轮必然 miss，这条能力等于没做，还要多付一份写入价。分块之后断点落在**易变段之前**，
    稳定的那一大截（同一次装配里 44,162 字符）才真能跨轮复用；具体字数随人设/技能/记忆多少而变，别把这两个数当常量。
    不传 volatile＝退回单块形态（digest 等调用方零改动）。

    返回的 `stable`＝「前几块跨轮逐字不变」，判据是**调用方有没有真把易变段分出来**：
      · instructions + volatile 都给了 → 1（稳定段；断点落在它末尾）；
      · 只给 instructions → **0**。这一整块里有没有掺时钟/记忆，这里无从得知，
        默认拒绝——宁可不打这个断点，也不打一个注定 miss 还要多付写入价的断点。
      · stable_known=True（易变段后置·2026-09-21）：调用方明说「instructions 就是稳定段、易变段已并进末条用户消息」
        → 只给 instructions 也算 1（断点落在它末尾；system 之后紧接的整段历史跨轮不变，断点才真能命中）。
    """
    blocks = SystemBlocks([])
    if instructions:
        blocks.append({"type": "text", "text": instructions})
    if volatile:
        blocks.append({"type": "text", "text": volatile})
    blocks.stable = 1 if (instructions and (volatile or stable_known)) else 0
    return blocks


def _image_block(img):
    """把图片（data URL 或 http URL）转成 Messages 的 image 块；认不出返回 None。"""
    if not isinstance(img, str) or not img:
        return None
    if img.startswith("data:"):
        try:
            head, b64 = img.split(",", 1)
            media = head.split(";")[0].split(":")[1] or "image/png"
        except (ValueError, IndexError):
            return None
        return {"type": "image", "source": {"type": "base64", "media_type": media, "data": b64}}
    if img.startswith("http"):
        return {"type": "image", "source": {"type": "url", "url": img}}
    return None


def _document_block(f):
    """带原始字节（dataUrl）的 PDF 附件 → Anthropic 原生 document 块：Claude 直读其**全部文字＋图片＋版式**。

    用户 2026-06-20 真机：上传的 PDF「除了文字还有图片」——纯抽文字会把图片丢掉，唯有把 PDF 原件作
    document 块交给本通道，Claude 才能同时看见文字和图里的内容（Anthropic Messages 原生 PDF 能力）。
    非 PDF / 认不出 / 空字节 → None（交回上层只报文件名，绝不伪造）。"""
    if not isinstance(f, dict):
        return None
    data_url = f.get("dataUrl")
    if not isinstance(data_url, str) or not data_url.startswith("data:"):
        return None
    try:
        head, b64 = data_url.split(",", 1)
        media = head.split(";")[0].split(":")[1]
    except (ValueError, IndexError):
        return None
    name = (f.get("name") or "").lower()
    mime = (f.get("mime") or "").lower()
    is_pdf = "application/pdf" in media or "application/pdf" in mime or name.endswith(".pdf")
    if not is_pdf or not b64.strip():
        return None
    return {
        "type": "document",
        "source": {"type": "base64", "media_type": "application/pdf", "data": b64},
    }


def build_messages(user_messages):
    """把 [{role, content, images?, files?}] 转成 Messages 的 messages（system 由 system 字段承载、跳过）。

    用户消息带 images → input image 块（看图）；带 files 的纯文本附件 → 文本块。
    历史助手消息只取文字（生成的图片不回传）。

    硬约束：Anthropic Messages 接口**拒收空/纯空白的 text 块、空/纯空白的消息 content**（整轮 400）。
    故下面每个 text 块、每条消息都保证非空白：空白文字不进块、无正文附件也至少报出文件名、
    整条空消息垫最小占位、空助手轮垫「…」——既不触 400、又不静默丢用户附件（铁律：绝不丢产出）。
    """
    out = []
    for m in user_messages or []:
        role = m.get("role") or "user"
        if role == "system":
            continue
        if role not in ("user", "assistant"):
            role = "user"
        text = m.get("content") or ""
        if role == "assistant":
            # 空/纯空白助手轮（如历史里"只调了工具没正文"的一轮）会被接口判 400 → 垫最小非空白占位。
            out.append({"role": "assistant", "content": text if text.strip() else "…"})
            continue
        content = []
        if text.strip():  # 纯空白文字不进块（空白 text 块会被接口拒）
            content.append({"type": "text", "text": text})
        for img in m.get("images") or []:
            blk = _image_block(img)
            if blk:
                content.append(blk)
        for f in m.get("files") or []:
            name = f.get("name") or "文件"
            # ★T123-d：带 pdfNative 标记＝这份 PDF 的文字是「为不能直读 PDF 原件的通道」抽的（引擎 enrich 打的标）。
            #   本通道能直读原件 → 仍发原生 document 块（连图带版式、信息更全），忽略那段抽好的文字；
            #   回退链从 openai 兼容切到本通道时，靠这个标记一点能力都不掉。
            doc = _document_block(f) if f.get("pdfNative") else None
            if doc:
                content.append(doc)
                content.append({"type": "text", "text": "【附件：%s（PDF 原件已附上，请通读其中全部文字与图片）】" % name})
            elif f.get("text"):
                content.append({"type": "text", "text": "【附件：%s】\n%s" % (name, f["text"])})
            else:
                doc = _document_block(f)
                if doc:
                    # PDF 原件：Claude 直读其全部文字＋图片＋版式（用户：PDF 里除了文字还有图片）。
                    content.append(doc)
                    content.append({"type": "text", "text": "【附件：%s（PDF 原件已附上，请通读其中全部文字与图片）】" % name})
                else:
                    content.append({"type": "text", "text": "【附件：%s】" % name})  # 没抽到正文也报出文件名，绝不静默丢
        if not content:
            content.append({"type": "text", "text": "（空消息）"})  # 整条空消息：垫最小非空白占位，免接口 400
        out.append(type(m)(role="user", content=content) if isinstance(m, WorkNote) else {"role": "user", "content": content})
    return out


def tools_anthropic(specs=None):
    """把内置工具的 openai function 规格转成 Messages 的 tool 规格（name/description/input_schema）。"""
    out = []
    for spec in (tool_specs_openai() if specs is None else specs):
        fn = spec.get("function") or {}
        if not fn.get("name"):
            continue
        out.append(
            {
                "name": fn["name"],
                "description": fn.get("description") or "",
                "input_schema": fn.get("parameters") or {"type": "object", "properties": {}},
            }
        )
    return out


def parse_input_json(raw):
    """把累积的 input_json_delta 字符串安全解析成 dict（空/坏 JSON → {}）。"""
    raw = (raw or "").strip()
    if not raw:
        return {}
    try:
        v = json.loads(raw)
        return v if isinstance(v, dict) else {}
    except json.JSONDecodeError:
        return {}


# ============== 提示缓存断点（C16）==============
# 目的：工具往返与连续追问里，系统提示 / 工具规格 / 知识注入这段**长前缀**每轮都原样重发一遍。
# 给前缀末尾挂 cache_control 标记，让上游按前缀复用——省钱、也省首字延迟。
#
# 三条硬约束（都是「照直觉写就会出事」的地方）：
#  1. **绝不原地改入参**。system 块在 _loop_anthropic 循环外算一次、messages 跨迭代复用同一个 list：
#     原地写标记会逐轮累积（超过 4 个断点接口直接 400），而且下面 mark_no_cache 之后也甩不掉它
#     （那个 dict 本身已经被改过）——本进程后续同家每一轮都 400，整条通道不可用。
#     故 apply_cache_breakpoints 沿「要改的那条路径」逐层浅拷（payload / 容器 / 末块），原对象一个字节不动。
#  2. **落点判据写成正向条件**（默认拒绝）：只有形态完全对得上才打标，对不上一律跳过。
#     少一个断点只是命中率略降；抛一次异常就是一轮对话当场炸。
#  3. **system 断点要求调用方明说「从头数几块是稳定的」且该数 ≥1**：instructions 为空时 build_system
#     不产任何块、没人说哪段稳定就不打——绝不把标记猜到某一块上（拿整条通道赌一点命中率，不划算）。
#  4. **断点必须落在易变内容之前**（C16 复核实测补）。提示缓存是前缀缓存：断点之前差一个字节就整段重建。
#     系统提示末尾恒定追加「当前北京时间 YYYY-MM-DD HH:MM」这类每分钟都变的内容，落在它之后就是必然 miss。
#     故 system 断点的位置由调用方按 build_system 的分块事实给出（stable_system_blocks），不靠下标猜。
#
# 收益与代价，如实记（别当成「打上就一定省钱」）：
#   · 跨轮真正复用的是 tools + 稳定系统提示这一大截前缀——这是本能力的主要收益；
#   · 易变段（记忆/知识/时钟）每轮重算，所以**消息侧的断点只在一轮之内有效**（工具往返、思考-调用-回灌）：
#     一轮里发生 ≥2 次模型调用时明显省（第 2 次起前缀按读价算），只发生 1 次时那一段按写入价算、要多付约两成。
#   · tools 规格里含 MCP 工具时，运行期热插拔会让工具表变化，那一轮 tools 前缀就 miss 一次（下一轮重建）。
#   以上三条都没有真机对账数据，只是按公开计价规则的推算；别把它们当已验结论。

# 「这家不认 cache_control」的能力协商缓存（与 agentusage._NO_USAGE_HOSTS 同款思路、共用 _host_of 那把尺）。
_NO_CACHE_HOSTS: set[str] = set()
# 「疑似不认」的家：瞬时类状态码（限流/过载）上撞过一次断点的记在这里，再撞一次才转进上面那个集合。
#   见 note_cache_fallback——一次抖动不该把本进程后续的提示缓存永久关掉。
_CACHE_SUSPECT_HOSTS: set[str] = set()

_CACHE_CONTROL = {"type": "ephemeral"}  # 默认 5 分钟 TTL：够覆盖工具往返与连续追问，且已 GA、无需额外 beta 头
# 本实现**由构造**保证一次请求里带 cache_control 的块不超过 _MAX_BREAKPOINTS 个（每次打标前先看计数），
# 而不是靠「数一数落点刚好四个」——落点将来增减都不会破这条。
# 4 这个数取自官方公开规格，属**外部事实、本仓未真机验过**：写成前提可以，别把它当已验的护栏依据；
# 真被顶回来时兜底的是下面 send() 的「摘掉断点原样重发」，那条才是通道不死的保证。
_MAX_BREAKPOINTS = 4


def mark_no_cache(url) -> None:
    """记下「这家不认缓存断点」——本进程后续同家不再带（能力零损失，只是不再省那笔钱）。"""
    h = _host_of(url)
    if h:
        _NO_CACHE_HOSTS.add(h)
        sys.stderr.write("[cache] INFO 这家不认提示缓存断点（%s），本进程后续不再带——"
                         "能力一分不减，只是不再省那笔缓存钱\n" % h)


def wants_cache(url) -> bool:
    """这家还值不值得带缓存断点？（被顶回来过就不再带、不再白撞一次往返）"""
    return _host_of(url) not in _NO_CACHE_HOSTS


def reset_no_cache() -> None:
    """清空协商缓存（仅测试用）。"""
    _NO_CACHE_HOSTS.clear()
    _CACHE_SUSPECT_HOSTS.clear()


def note_cache_fallback(url, code) -> None:
    """观测到一次「带断点炸 → 摘掉重发通了」之后，决定这家要不要**永久**记成「不认缓存断点」。

    ★为什么不是一律就地定罪（C16 第二轮复核·实测补）：判据改成「任何 HTTP 状态都摘掉重发一次」之后，
      一次与断点**毫无关系**的瞬时错误——限流 429、上游过载 500/502/503/504/529、网关 408——
      只要那次额外重发碰巧成功（而这正是瞬时错误的典型收场），本进程后续对这家的提示缓存就被永久关掉，
      还不打一个字。那不是「观测到事实」，那是把一次抖动当成了结论。
    ★也不能因此就不记（那会退回「每一轮都白撞一次往返」）。所以按**状态码所属的类**分两档定罪：
      · 瞬时类（agentretry.is_transient_http：408/429 与 5xx 除三条「永远不做」外全算）：
        第一次只记「疑犯」，断点照带；**同一家再撞一次**才定罪。
        真不认这个字段的线路必然每一轮都炸，所以代价至多是多白撞一次往返；而一次抖动再也关不掉缓存。
      · 其余状态（400/404/422/413…这些「不认识这个字段」的典型形状）：照旧一次就定罪，与改动前逐字节一致。
      两档都在定罪时打一行 INFO——静默降级、无人知情是这次复核点名的毛病本身。
    """
    h = _host_of(url)
    if not h:
        return
    if agentretry.is_transient_http(code):
        if h not in _CACHE_SUSPECT_HOSTS:
            _CACHE_SUSPECT_HOSTS.add(h)
            sys.stderr.write("[cache] INFO 带缓存断点那一发以 HTTP %s（瞬时类）告终、摘掉重发通了（%s）："
                             "先只记一次疑点，断点照带——一次限流/过载不该把缓存永久关掉\n" % (code, h))
            return
    mark_no_cache(url)


def _marked(container, idx=-1):
    """给 container 的第 idx 块打缓存标记，返回 (新容器, 是否打成)。原容器与原块一个字节不动。

    正向条件（默认拒绝·不枚举已知坏形状）：container 是**非空 list**、idx 落在范围内、那一项是 **dict**，
    且那个 dict 还没有 cache_control。任何一条不满足就原样返回、不打这个断点。
    """
    if not (isinstance(container, list) and container):
        return container, False
    if not (-len(container) <= idx < len(container)):
        return container, False
    if not isinstance(container[idx], dict):
        return container, False
    if "cache_control" in container[idx]:
        return container, False  # 已经有了（不该发生）：不重复打、也不重复计数
    blk = dict(container[idx])
    blk["cache_control"] = dict(_CACHE_CONTROL)
    out = list(container)
    out[idx] = blk
    return out, True


def apply_cache_breakpoints(payload, system_stable_blocks=None):
    """在 payload 的**副本**上落缓存断点，返回新 payload（入参及其内部对象一律不改）。

    system_stable_blocks：system 里从头数**跨轮逐字不变**的块数。不传就取 `SystemBlocks.stable`
      （build_system 分块时留下的事实）；拿到普通 list 读不到就按 0。
      断点只打在这一段的**末块**上——打在它之后就等于把断点压在每分钟都变的时钟/记忆/知识上，跨轮必然 miss。
      0＝没人说哪段稳定 → **system 一律不打断点**（宁可少省一笔，也绝不打一个注定 miss 还要多付写入价的断点）。

    落点按前缀次序 tools → system → messages（消息侧从后往前·滚动断点，让本轮内后续几次调用整段前缀命中）；
    每打一个先看计数，故总数**由构造**不超过 _MAX_BREAKPOINTS——前面几处落不上时，
    剩余额度就都给到消息侧（少落断点只影响命中率，不影响正确性）。非 dict 入参原样返回。
    """
    if not isinstance(payload, dict):
        return payload
    out = dict(payload)
    n = 0
    # ① 工具规格（最靠前的稳定前缀）
    if n < _MAX_BREAKPOINTS:
        c, ok = _marked(out.get("tools"))
        if ok:
            out["tools"] = c
            n += 1
    # ② 稳定系统提示的末块（＝OwlAgent 真正人设那块；易变段在它之后、不进缓存前缀）。
    sys_blocks = out.get("system")
    try:
        _stable = int((getattr(sys_blocks, "stable", 0) if system_stable_blocks is None else system_stable_blocks) or 0)
    except (TypeError, ValueError):
        _stable = 0
    if n < _MAX_BREAKPOINTS and _stable >= 1 and isinstance(sys_blocks, list) and len(sys_blocks) >= _stable:
        c, ok = _marked(sys_blocks, _stable - 1)
        if ok:
            out["system"] = c
            n += 1
    # ③④ 滚动断点：从后往前找带 list content 的消息，逐条打到封顶为止。
    msgs = out.get("messages")
    if isinstance(msgs, list):
        new_msgs = None
        for i in range(len(msgs) - 1, -1, -1):
            if n >= _MAX_BREAKPOINTS:
                break
            m = msgs[i]
            if not isinstance(m, dict):
                continue
            c, ok = _marked(m.get("content"))
            if not ok:
                continue
            if new_msgs is None:
                new_msgs = list(msgs)
            m2 = dict(m)
            m2["content"] = c
            new_msgs[i] = m2
            n += 1
        if new_msgs is not None:
            out["messages"] = new_msgs
    return out


def drop_cache_breakpoints(payload) -> bool:
    """把 payload 这棵树上的 cache_control 摘干净（就地），摘到任意一个回 True。

    判据是「树上还有没有」，不是「我记得放在哪」：apply 的落点将来怎么挪，这里都不用跟着改。
    前提写清楚（别当成「已经证完了、不必再看」）：遍历覆盖 **dict / list / tuple** 三种容器——
    正好是 `json.dumps` 会往下递归的那三种，所以「能被序列化发出去的 cache_control」都在遍历范围内；
    自定义对象、`__slots__` 里藏的东西不在（那种东西 json.dumps 本来也发不出去）。
    漏摘一个的后果是重发第二次还是被顶回来、用户看到的就是「通道挂了」，所以这里宁可多走几步。
    """
    removed = 0
    stack = [payload]
    while stack:
        cur = stack.pop()
        if isinstance(cur, dict):
            if cur.pop("cache_control", None) is not None:
                removed += 1
            stack.extend(cur.values())
        elif isinstance(cur, (list, tuple)):
            stack.extend(cur)
    return removed > 0


def send(url, api_key, payload, timeout=agentretry.MODEL_STREAM_IDLE_S, system_stable_blocks=None, unrelated=None):
    """带缓存断点发一次 Messages 请求；被顶回来就摘掉断点**原样重发**（正文一个字不少）。

    兜底判据只看**我方事实**：一次「我们确实带了断点」的请求以某个 HTTP 状态告终 → 摘掉断点重发一次，
    `drop` 回 True 的依据是「我真从 payload 里摘掉了至少一个 cache_control」。
    既不匹配对方的错误措辞，**也不看对方回的是哪个状态码**。为什么不按码放行：我们**不知道**各家中转口
    把「不认识 cache_control 这个字段」包成什么码回来（本仓没有任何一条真机对账数据能说清这件事），
    而按码放行的代价是不对等的——猜错一个码，那条线路上正文就永远不会重发、本来能用的通道当场变不可用；
    多发一次的代价只是一次重传。判据的完整口径与「第二发要不要再等一轮退避」都在
    agentretry.open_with_param_fallback 里，只此一处。

    unrelated（agent 传入）：能拿出证据说明这次失败与断点无关时（如识图拒收判词命中），跳过整份重传——
    本通道正是唯一把 PDF 原件、不压缩长图整包发上去的那条路，失败路径上白白再传一遍很贵。
    判不出的一律照常重发：漏判只多传一次，少发一次却可能让通道当场死，两边代价不对等。

    标记「这家不认」的时机**比 agent._drop_usage 晚一步**：那边在 drop 回调里就标，这里等
    open_with_param_fallback 正常返回之后才标。因为「带断点炸、不带断点通」才是观测到的事实；
    若第二发也炸，说明那个失败根本不是断点引起的（空文本块、思考预算、上下文溢出…），
    此时异常原样抛出且**不标记**——否则一次无关的 400 就把本进程后续所有缓存永久关掉，静默降级、无人知情。

    ★上面那段只防住了「第二发也炸」那一支；「第二发成功了」那一支才是瞬时错误的典型收场，
      而判据改成「任何 HTTP 状态都重发」之后，一次 429/5xx 抖动同样会走到这里。所以定罪本身也分两档、
      而且每次定罪都打一行 INFO——判据与话术都在 note_cache_fallback 那一处，只此一份。
    """
    p = apply_cache_breakpoints(payload, system_stable_blocks) if wants_cache(url) else payload

    def _build_req(pp):
        return urllib.request.Request(
            url,
            data=request_bytes(pp),
            headers=headers(api_key),
            method="POST",
        )

    state = {"dropped": False, "code": None}

    def _drop(pp):
        hit = drop_cache_breakpoints(pp)
        if hit:
            state["dropped"] = True
        return hit

    def _seen(err):
        # 只旁观、不做决定：这个码**不参与**「要不要重发」（那条判据与状态码无关），
        # 只参与「这家要不要被永久记成不认缓存」——见 note_cache_fallback 的两档定罪。
        state["code"] = getattr(err, "code", None)

    resp = agentretry.open_with_param_fallback(url, _build_req, p, _drop, timeout=timeout,
                                               unrelated=unrelated, on_http_error=_seen)
    if state["dropped"]:
        note_cache_fallback(url, state["code"])
    return resp
