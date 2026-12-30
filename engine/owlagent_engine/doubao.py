# -*- coding: utf-8 -*-
"""专业数据集 + 豆包搜索族（2026-08-23 从 tools.py 等价拆出·方案 4.10/7.7 第八族）：
search_pro_dataset（火山方舟 dataPro 专业数据集检索·按 planKey 套餐直连）+ doubao_search（豆包网页搜索）
+ 两路兜底（豆包失败/海外引擎不可用 → web_search 同口径兜底）+ 响应解析（dataPro 条目 / 豆包气泡与结果树）
+ 依据来源登记（dataset/web 两类·只在真命中时记）。★ 状态口径：harness 上下文/套餐端点等可变全局经 `_t.`
（from . import tools）运行期读取——setter 全在 tools.py 一处，测试 mock 钉 tools.X 的缝同样穿透。
tools.py 尾部原样再导出（注册表面不变）。
"""
import json
import re
import urllib.parse
import urllib.request

from .net import build_opener, close_http_error  # SSRF 安全闸同一真源
from . import tools as _t  # 运行期读 tools 的可变全局/共享函数（见模块 docstring）


def _first_str(d, keys):
    """从 dict 里按候选字段名顺序取第一个非空字符串；取不到 → ''。（专业数据集/豆包结果都用它挑「给人看的字段」。）"""
    if not isinstance(d, dict):
        return ""
    for k in keys:
        v = d.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return ""


def _datapro_items(text):
    """从 dataPro_search 的文本结果里尽力解析出结构化条目列表（items/data/results）。解析不出 → []（绝不编造）。"""
    try:
        data = json.loads(text)
    except Exception:  # noqa: BLE001
        return []
    if isinstance(data, list):
        return [x for x in data if isinstance(x, dict)]
    if isinstance(data, dict):
        for k in ("items", "data", "results", "list"):
            v = data.get(k)
            if isinstance(v, list):
                return [x for x in v if isinstance(x, dict)]
    return []


def _datapro_item_title(it):
    """一条专业数据条目里取「给人看的标题」：常见字段名优先；取不到 → ''（宁可不记，绝不把 JSON 当标题摆给用户）。"""
    return _first_str(it, ("title", "name", "标题", "名称", "company", "company_name", "short_name", "sec_name", "org_name"))[:120]


def _datapro_item_url(it):
    """一条专业数据条目里取网址（有就作可点链接）：常见字段名；非 http → ''。"""
    u = _first_str(it, ("url", "link", "source_url", "detail_url", "href", "page_url"))
    return u if u.lower().startswith(("http://", "https://")) else ""


#   用户 2026-07-08 真机·用真密钥抓到的豆包实际返回：结果嵌在 Result.WebResults 里
#   （顶层 {ResponseMetadata, Result}；Result 下有 ResultCount / WebResults[] / SearchContext / ImageResults / CardResults…）。
#   WebResults/ImageResults/CardResults 是实测键名（非臆造），必须收进候选键，否则 200 有结果也会被误判「未识别到结果」。
_DOUBAO_RESULT_KEYS = (
    "WebResults", "ImageResults", "CardResults",  # 豆包实测：Result 下的结果数组（web/图片/卡片）
    "results", "Results", "result", "Result", "items", "Items", "list", "List", "data", "Data",  # 通用兜底 + 逐层下钻
)


def _doubao_find_results(data, _depth=0):
    """从豆包搜索响应里尽力找出「结果条目列表」：认实测的 Result.WebResults，也容忍顶层 results / 嵌在 data 下等常见包裹；找不到 → []（绝不编造）。"""
    if isinstance(data, list):
        return [x for x in data if isinstance(x, dict)]
    if not isinstance(data, dict) or _depth > 3:
        return []
    for k in _DOUBAO_RESULT_KEYS:
        v = data.get(k)
        if isinstance(v, list):
            got = [x for x in v if isinstance(x, dict)]
            if got:
                return got
        elif isinstance(v, dict):
            got = _doubao_find_results(v, _depth + 1)
            if got:
                return got
    return []


def _fmt_pubtime(s):
    """把结果的发布时间（豆包实测格式如 2026-07-08T18:23:02+08:00）收拾成简洁『YYYY-MM-DD HH:MM』；
    缺失/不合规 → ''（绝不摆原始 ISO 串给模型/用户，绝不编造时间）。"""
    m = re.match(r"(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}))?", str(s or "").strip())
    if not m:
        return ""
    return m.group(1) + (" " + m.group(2) if m.group(2) else "")


def _doubao_item_fields(it):
    """一条豆包搜索结果里取 (标题, 网址, 摘要, 站点, 发布时间)。字段名取自豆包实际返回/官方 SearchResult（首字母大写），兼容小写。
    发布时间来自实测字段 PublishTime——豆包本职是查最新时事/资讯，带上发布时间好让模型判断新旧、优先引用近的。"""
    title = _first_str(it, ("Title", "title"))[:120]
    url = _first_str(it, ("Url", "url", "URL", "link", "Link"))
    if not url.lower().startswith(("http://", "https://")):
        url = ""
    snippet = _first_str(it, ("Summary", "summary", "Snippet", "snippet", "Content", "content"))
    site = _first_str(it, ("SiteName", "siteName", "site_name"))[:60]
    pub = _fmt_pubtime(_first_str(it, ("PublishTime", "publishTime", "publish_time", "PubTime", "Date", "date")))
    return title, url, snippet, site, pub


def _doubao_response_error(data):
    """豆包 HTTP 200 却没给结果时，尽力从响应体里读出「豆包自己给的失败说明」（错误消息/错误码）——只回它真写了的话，绝不编造。
    用户 2026-07-08 真机：有额度、计费也走了，却总说「没查到」；根因是豆包 200 计费成功、但回的是**错误/受限信封**而非普通结果。
    认三种常见错误信封：①{"error":{"message","code"}}（官方错误对象）；②火山标准 {"ResponseMetadata":{"Error":{"Code","Message"}}}；
    ③顶层 code/message 且 code 非成功值。读得到 → 返回该说明字符串；读不到（真·空结果或无从判断）→ ''。"""
    if not isinstance(data, dict):
        return ""
    _ok = (None, 0, "0", "", "success", "Success", "ok", "OK", "Success.", "0000")

    def _join(msg, code):
        msg = (msg or "").strip()
        code = "" if code in (None, "") else str(code).strip()
        if msg and code and code not in msg:
            return f"{msg}（{code}）"
        return msg or (f"错误码 {code}" if code else "")

    # ① 显式 error 对象 / 字符串
    err = data.get("error") if data.get("error") is not None else data.get("Error")
    if isinstance(err, dict):
        got = _join(_first_str(err, ("message", "Message", "msg", "Msg", "detail", "Detail")), err.get("code", err.get("Code")))
        if got:
            return got
    elif isinstance(err, str) and err.strip():
        return err.strip()
    # ② 火山标准信封 ResponseMetadata.Error
    meta = data.get("ResponseMetadata")
    if isinstance(meta, dict) and isinstance(meta.get("Error"), dict):
        me = meta["Error"]
        got = _join(_first_str(me, ("Message", "message")), me.get("Code", me.get("code")))
        if got:
            return got
    # ③ 顶层 code/message，且 code 明确表示失败（非成功值）
    code = data.get("code", data.get("Code", data.get("status_code", data.get("StatusCode"))))
    msg = _first_str(data, ("message", "Message", "msg", "Msg", "error_message", "ErrorMessage"))
    if code not in _ok:
        got = _join(msg, code)
        if got:
            return got
    return ""


def _doubao_result_container_present(data, _depth=0):
    """响应体里是否**存在**结果容器（WebResults/results/items/... 是个 list，空不空都算）——用来区分「真·空结果」与「结构不认识」。"""
    if isinstance(data, list):
        return True
    if not isinstance(data, dict) or _depth > 3:
        return False
    for k in _DOUBAO_RESULT_KEYS:
        v = data.get(k)
        if isinstance(v, list):
            return True
        if isinstance(v, dict) and _doubao_result_container_present(v, _depth + 1):
            return True
    return False


def _clean_bubble(s):
    """把一段（可能含网址/花括号/换行的）文字收拾成能放进气泡的干净短中文片段：去网址、去花括号、压空白、截断 40 字。"""
    s = re.sub(r"https?://\S+", "", str(s or ""))
    s = re.sub(r"[{}\[\]]", "", s).replace("\n", " ").strip()
    s = re.sub(r"\s{2,}", " ", s)
    return s[:40]


def _looks_like_webpage(s):
    """响应体像 HTML 网页（而非 JSON 数据）——用户 2026-07-08「有 VPN 有没有关系」：豆包接口是国内地址、本该直连；
    一旦被**全局 VPN / 系统代理**带到海外出口，国内网关常在 HTTP 200 回一个网页/挑战页/407 代理认证页而非数据（额度照扣、计费照走）。
    这是「被代理/VPN 拦截」的确凿指纹（返回的是 HTML 不是接口数据），据此把真因一眼点破，而不是含糊的「未识别到结果」。"""
    if not isinstance(s, str):
        return False
    head = s.lstrip()[:400].lower()
    return ("<!doctype html" in head) or ("<html" in head) or ("<head" in head and "<body" in head)


def tool_search_pro_dataset(args):
    """火山方舟·专业数据集检索（远程 streamable-http MCP，官方工具名 dataPro_search）：
    查证券/基金/上市公司财务与行情、企业工商信息、企业风险(诉讼/处罚)、学术论文文献时用它，返回权威结构化数据。
    仅在后端注入了套餐密钥（planKey）且开启了专业数据集时才暴露；每次调用即时连接、用完即断（不占常驻子进程）。"""
    query = (args.get("query") or "").strip() if isinstance(args, dict) else ""
    if not query:
        return "错误：缺少 query（要检索的专业问题，如「002594 K线形态」「比亚迪 ROE 盈利水平」「碳中和 学位论文」）。"
    plan_key = str(_t._HARNESS_CTX.get("planKey") or "").strip()
    if not plan_key or not _t._HARNESS_CTX.get("proDataset"):
        return "专业数据集当前未启用（需在「模型 → 搜索 → 数据集」开启，并已配置火山方舟套餐专属密钥）。"
    url = str(_t._HARNESS_CTX.get("proDatasetUrl") or _t._PRO_DATASET_MCP_URL)
    from .mcp_client import McpError, McpHttpClient, result_to_text

    client = McpHttpClient(url, headers={"X-Agent-Plan-Key": plan_key}, timeout=40)
    try:
        client.start()
        result = client.call_tool("dataPro_search", {"query": query})
        out = result_to_text(result) or ""
    except McpError as e:
        # 「查失败原因」（用户 2026-07-08，与豆包搜索同一口径）：传输层 HTTP 错带得到状态码（McpError.code）
        # → 翻成人话（密钥无效 / 额度不足），别只甩「服务端异常」让人不知道去修哪儿。
        # ★与豆包不同：专业数据集是权威结构化数据（证券/工商/文献），普通联网搜索给不了 → 失败绝不退化去联网兜底，只如实报因。
        # JSON-RPC 工具报错（HTTP 200 + 错误信封）无状态码（code=None），真因在 e 的文本里，气泡保持诚实中性、绝不臆断成「密钥/额度」。
        code = getattr(e, "code", None)
        if code:
            _why, bub = _t._plan_fail_reason("专业数据集", code)
        else:
            bub = "专业数据集没连上或服务异常"
        return {"text": f"专业数据集检索失败：{e}", "side": {"display": bub}}
    except Exception as e:  # noqa: BLE001
        return {"text": f"专业数据集检索出错：{e}", "side": {"display": "专业数据集检索出错（网络或服务异常）"}}
    finally:
        try:
            client.stop()
        except Exception:  # noqa: BLE001
            pass
    # 模块H·依据来源：把真查到的条目登记为本轮「专业数据集」来源（只在**真有结果**时记，绝不谎报）。
    items = _datapro_items(out)
    titles = []
    for it in items:
        t = _datapro_item_title(it)
        u = _datapro_item_url(it)
        if u:
            _t._push_source("dataset", u, t or u)
        elif t:
            _t._push_source("dataset", t, t)
        if t:
            titles.append(t)
    if items and not titles:
        # 有数据但条目没有可读标题 → 记一条「检索本身」当来源（诚实：确实查了专业数据集），绝不把 JSON 摆成来源。
        _t._push_source("dataset", f"专业数据集检索：{query}", f"专业数据集检索：{query}")
    # 给用户看的**干净中文**气泡（side.display）——绝不把英文/JSON/接口细节摆给用户（用户 2026-07-08 硬性要求）。
    if titles:
        head = "、".join(titles[:3])
        disp = f"专业数据集查到 {len(titles)} 条：{head}" + ("…" if len(titles) > 3 else "")
    elif items:
        disp = f"专业数据集查到 {len(items)} 条结果"
    else:
        disp = "专业数据集未查到相关数据"
    if not out.strip():
        out = "（专业数据集未返回内容）"
    if len(out) > 12000:
        out = out[:12000] + "\n…（内容过长已截断）"
    # text＝回灌给模型的完整结构化数据（模型据此作答/引用）；side.display＝给用户看的那句中文。
    return {"text": out, "side": {"display": disp}}


def _doubao_fallback_to_web(query, reason, bubble=None):
    """用户 2026-07-08「自动兜底」：豆包搜索没成功（密钥无效/额度不足/网络波动/没查到结果）时，
    自动改走一次普通联网搜索（web_search）——绝不递归、绝不二次兜底，别让一次简单搜索直接失败。
    如实带上豆包为何没成功（reason＝给模型的详细因，即「查失败原因」的落点）；普通搜索也没成 → 如实说两个都没成，绝不崩、绝不谎报。
    bubble＝给用户看的**干净中文短因**（如「豆包密钥无效」），让用户一眼看清该去修哪儿、别把原因埋进模型文本里；缺省回退通用短语。
    注意：只在「豆包失败/空结果」时调用；「未启用」是预期关闭、不是失败，绝不走到这里。"""
    short = (bubble or "豆包搜索没成功").strip()
    try:
        web = _t.tool_web_search({"query": query})
        weberr = ""
    except Exception as e:  # noqa: BLE001 —— 兜底本身绝不炸
        web, weberr = "", str(e)[:200]
    web_text = web if isinstance(web, str) else ""
    web_failed = (not web_text.strip()) or web_text.startswith(("搜索失败", "没搜到", "错误："))
    if web_failed:
        tail = web_text.strip() or (f"（{weberr}）" if weberr else "")
        return {
            "text": (f"豆包搜索没成功（{reason}）。已自动改用普通联网搜索兜底，但这次普通搜索也没成功。{tail}").rstrip(),
            "side": {"display": f"{short}，普通搜索也没成·可稍后重试"},
        }
    return {
        "text": f"⚠️ 豆包搜索没成功（{reason}），已自动改用普通联网搜索。以下是普通联网搜索的结果：\n\n{web_text.strip()}",
        "side": {"display": f"{short}·已自动改用普通联网搜索"},
    }


def tool_doubao_search(args):
    """豆包搜索·联网搜索（火山方舟套餐 web_search，官方直连 REST）：查最新时事/资讯/网页时用它，
    返回若干条「标题 + 链接 + 摘要」，比通用搜索更贴中文语境。仅在后端注入了套餐密钥（planKey）且开启了豆包搜索时才暴露；
    每次调用即时请求、无常驻子进程。端点/鉴权/请求体/结果字段均取自火山方舟官方开源实现（非臆造）。"""
    query = (args.get("query") or "").strip() if isinstance(args, dict) else ""
    if not query:
        return "错误：缺少 query（要搜索的关键词/问题）。"
    query = query[:100]  # 官方硬限：Query 1~100 字
    plan_key = str(_t._HARNESS_CTX.get("planKey") or "").strip()
    if not plan_key or not _t._HARNESS_CTX.get("doubaoSearch"):
        return "豆包搜索当前未启用（需在「模型 → 搜索 → 搜索引擎」开启，并已配置火山方舟套餐专属密钥）。"
    try:
        count = int(args.get("count") or 10)
    except Exception:  # noqa: BLE001
        count = 10
    count = max(1, min(count, 50))  # web 最多 50 条
    url = str(_t._HARNESS_CTX.get("doubaoSearchUrl") or _t._DOUBAO_SEARCH_URL)  # 可注入覆盖（测试用）
    body = json.dumps({"Query": query, "SearchType": "web", "Count": count, "NeedSummary": True}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {plan_key}",
            "X-Traffic-Tag": "ark_mcp_server_web_search",
        },
        method="POST",
    )
    try:
        with build_opener(url).open(req, timeout=40) as resp:
            raw = resp.read(4_000_000).decode("utf-8", "replace")
    except Exception as e:  # noqa: BLE001
        code = getattr(e, "code", None)
        detail = ""
        try:
            detail = e.read(2000).decode("utf-8", "replace")  # HTTPError 带响应体，尽力读出人话
        except Exception:  # noqa: BLE001
            pass
        finally:
            close_http_error(e)
        # 用户 2026-07-08：豆包没成功（密钥/额度/网络）→ 自动兜底改走普通联网搜索，并如实带上「为何没成功」。
        #   why＝给模型的详细因（含状态码/响应体）；bub＝给用户看的干净中文短因（一眼知道该去修哪儿）。
        #   状态码→人话的映射与专业数据集共用 _t._plan_fail_reason（同一逻辑只留一处）。
        if code:
            why, bub = _t._plan_fail_reason("豆包", code, detail)
            return _doubao_fallback_to_web(query, why, bub)
        return _doubao_fallback_to_web(query, f"网络波动（{str(e)[:200]}）", "豆包网络不通")
    try:
        data = json.loads(raw)
    except Exception:  # noqa: BLE001
        data = None
    results = _doubao_find_results(data) if data is not None else []
    if not results:
        # 用户 2026-07-08 真机：豆包有额度、也计费了（HTTP 200），却总说「没查到」——旧代码把「200 但没结果」一律笼统当没查到，
        # 害得看不出真因。现在如实区分三种情况，把真因带出来，再自动兜底走普通联网搜索（绝不空手而归、绝不编造来源）：
        err = _doubao_response_error(data)  # ① 豆包自己回了错误/受限说明（200 计费成功却回错误信封）
        if err:
            return _doubao_fallback_to_web(query, f"豆包返回异常：{err[:200]}", "豆包返回异常：" + (_clean_bubble(err) or "见对话"))
        if data is not None and _doubao_result_container_present(data):
            # ② 响应确带结果容器但为空 → 真·没搜到
            return _doubao_fallback_to_web(query, f"没查到「{query}」的结果", "豆包没查到")
        # ③ 返回结构完全不认识 / 非 JSON → 附一小段原始返回体，别笼统说「没查到」误导排查
        snip = (raw or "").strip().replace("\n", " ")[:150]
        # ③-a 用户 2026-07-08「有 VPN 有没有关系」：返回的是网页而非接口数据 → 十有八九被全局 VPN/系统代理导流到海外网关。
        #   豆包接口是国内地址、本该直连（只有 openai/claude 才走代理）；被 VPN 带出海就常在 200 回网页/挑战页。点破真因、给出可行动指引。
        if _looks_like_webpage(raw):
            return _doubao_fallback_to_web(
                query,
                f"豆包接口返回了网页而非数据（多半被全局 VPN/系统代理导流到海外网关；豆包是国内接口，请让它直连后重试）（原始返回：{snip}）",
                "豆包被代理/VPN 拦截·返回网页",
            )
        tail = f"（原始返回：{snip}）" if snip else ""
        return _doubao_fallback_to_web(query, f"豆包没返回可识别结果{tail}", "豆包返回异常·未识别到结果")
    # 模块H·依据来源：把真搜到的网页登记为本轮「联网」来源（有链接才记）。
    # 去重感知（用户 2026-07-15 改一处先摸全链）：豆包搜索和普通联网搜索是一对孪生入口，之前只有 web_search 会
    #   给"已抓过"的链接标 ✓、引导别重复抓——豆包搜索这条通道漏了，同样容易让模型在同一批结果上原地打转。现补齐：
    #   共用 _t._ledger_hit / _t._ledger_search_tail，抓过的就地标 ✓ + 指到 read_file，整批全抓过给下车道。台账为空时逐字不变（零回归）。
    from .webtools import _rank_by_source  # 与 web_search 同一把尺按来源排先后（只调先后、一条不删）

    results = _rank_by_source(results, lambda it: _doubao_item_fields(it)[1])
    already = 0
    lines = [f"豆包搜索「{query}」的结果（共 {len(results)} 条）："]
    got_titles = []
    for i, it in enumerate(results, 1):
        title, u, snippet, site, pub = _doubao_item_fields(it)
        if u:
            _t._push_web_source(u, title)
        if title:
            got_titles.append(title)
        hit = _t._ledger_hit(u)  # 这条链接抓过没（与 web_search 共用同一去重感知）
        if hit:
            already += 1
        seg = f"{i}. " + (f"[✓已抓过·约{hit['chars']}字] " if hit else "") + (title or "(无标题)")
        meta = "·".join([x for x in (site, pub) if x])  # 站点·发布时间（有哪个显哪个）
        if meta:
            seg += f"（{meta}）"
        if u:
            seg += f"\n   链接：{u}"
        if hit:
            seg += f"\n   （无需重复抓取；要看内容直接用 read_file 读「{hit['file']}」）"
        elif snippet:
            seg += f"\n   摘要：{snippet[:400]}"
        lines.append(seg)
    out = "\n".join(lines)
    if len(out) > 12000:
        out = out[:12000] + "\n…（内容过长已截断）"
    tail = _t._ledger_search_tail(already, len(results))  # 末尾去重引导——放在 12000 截断之后接上，绝不被截掉
    if tail:
        out += "\n" + tail
    if got_titles:
        head = "、".join(got_titles[:3])
        disp = f"联网搜到 {len(results)} 条：{head}" + ("…" if len(got_titles) > 3 else "")
    else:
        disp = f"联网搜到 {len(results)} 条结果"
    return {"text": out, "side": {"display": disp}}
