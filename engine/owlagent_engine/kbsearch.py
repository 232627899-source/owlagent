# -*- coding: utf-8 -*-
"""干活中途查知识库（2026-09-21·优化清单第 1 条）：search_knowledge（按问题查本角色知识库 + 本人订阅的共享库）与
read_knowledge_entry（按条目号翻页读某条资料全文）。此前知识库只在每句话之前「预取」一次塞进上下文，模型写到第三节
发现要另一份资料时没有任何办法回头去查——65 个工具没有一个是「查知识库」。

走法：后端每次拉起引擎时随负载下发一张检索票 kb_grant（只在内存·随进程消失），本族带票 + 同机内部令牌回调
后端 /api/knowledge-internal/*（与内置浏览器 browser.py 同一套同机回调口径：direct_opener 直连、令牌只走请求头），
后端凭票还原「账号 / 角色工作区 / 通道 / 窗口」并跑与轮前预取**同一条**检索管线——同一份风险过滤、同一份
「只读本角色 + 本人订阅的共享库」。没有票（后端没开知识库 / 这一面没下发）→ 两件工具压根不暴露给模型。
"""
import json as _j
import os as _os
import urllib.error as _ue
import urllib.request as _u

from . import tools as _t
from .net import close_http_error
from .procutil import internal_secret  # 系统内部令牌：引擎启动后只留在内存里（见 procutil.seal_internal_secrets）

_KB_GRANT = ""
# 本轮上一次查的话（按检索票认本轮·新一轮票一换就不算）：「电话呢」这类短追问带上它一起查（2026-09-27 本机自检 F-15）
_LAST_QUERY = {"grant": "", "q": ""}


def set_kb_grant(v):
    """每轮由 cli_chat 随负载无条件重设（常驻工作进程不会把上一轮的票带进下一轮）；子代理沿用父会话的票。"""
    global _KB_GRANT
    _KB_GRANT = str(v or "").strip()


def _call(path, payload, timeout=60):
    token = internal_secret()
    if not token or not _KB_GRANT:
        return None, "知识库回调未就绪（缺内部令牌或检索票）"
    base = "http://127.0.0.1:%s/api/knowledge-internal" % _os.environ.get("OWLAGENT_PORT", "8787")
    data = _j.dumps(dict(payload, grant=_KB_GRANT)).encode("utf-8")
    req = _u.Request(base + path, data=data, method="POST")
    req.add_header("X-OwlAgent-Internal", token)
    req.add_header("X-OwlAgent-Job", _t._JOB_ID or "")
    req.add_header("Content-Type", "application/json")
    try:
        with _t.direct_opener().open(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", "replace")
        return (_j.loads(body) if body else {}), None
    except _ue.HTTPError as e:  # noqa: PERF203 逐条如实
        code = ""
        try:
            _body = _j.loads(e.read().decode("utf-8", "replace"))
            msg = (_body.get("error") or "")
            code = str(_body.get("code") or "")
        except Exception:  # noqa: BLE001
            msg = ""
        finally:
            close_http_error(e)
        # 403 说人话（2026-10-23 真机：长任务里查知识库被 403，模型只能说「接口没打开」）：
        #   no_grant＝这一轮压根没拿到票；bad_grant＝票过期/应用重启过。两种都不是「知识库没资料」。
        if e.code == 403 and code == "no_grant":
            return None, "本轮没拿到知识库检索票（多半是本部署没开知识库，或这一轮负载没下发）"
        if e.code == 403 and code == "bad_grant":
            return None, "知识库检索票已失效（应用重启过或票过期），重发一次这条消息即可"
        return None, "知识库接口回了 %s%s" % (e.code, ("：" + msg) if msg else "")
    except Exception as e:  # noqa: BLE001 网络异常如实说
        return None, "连不上知识库接口（%s）" % (type(e).__name__)


def tool_search_knowledge(args):
    """按问题去查用户的知识库（本角色的库 + 本人订阅的共享标准库），回与轮前预取同口径的资料块，并列出各条的条目号，
    要看全文再调 read_knowledge_entry。查不到就如实说「没有相关资料」，绝不编。"""
    query = str(args.get("query") or "").strip()
    if not query:
        return "要查什么？请给 query（一句话写清要找的资料 / 事实）。"
    prev = _LAST_QUERY["q"] if _LAST_QUERY["grant"] == _KB_GRANT else ""
    out, err = _call("/search", dict({"query": query}, **({"prev": prev} if prev else {})))
    if err:
        return "这次没查成：%s。你可以先按已有资料继续，或提示用户稍后再试。" % err
    used = str(out.get("expanded") or "").strip() or query
    _LAST_QUERY.update(grant=_KB_GRANT, q=used)
    how = ("（这句很短，已连着本轮上一次查的话，按「%s」查的）\n" % used[:80]) if used != query else ""
    block = (out.get("block") or "").strip()
    items = out.get("items") or []
    if not block or not items:
        return how + _no_hit_text(used, out.get("retrieval") or {})
    rt = out.get("retrieval") or {}
    # 语义检索这次用不了：放在最前面说（2026-09-27 本机自检 F-04：原先写在末尾，模型读完资料才看到，已经当成「库里就这些」了）
    rt_note = ("（本次检索：只用了关键词——语义检索这会儿不可用（向量模型调用失败），结果可能不如平时贴切；"
               "需要更全可换个说法、用原文里可能出现的关键词再查一次。）") if rt.get("tried") and rt.get("failed") and not rt.get("used") else ""
    lines = ([how.rstrip()] if how else []) + ([rt_note] if rt_note else []) + [block, "", "【条目号·要看某条全文就调 read_knowledge_entry(entry_id=…)】"]
    # 同一条资料命中几段（长文档的不同段落）时，条目清单只列一次、写明命中几段——此前同一个 entry_id 连列两行，
    #   模型会以为是两份资料（2026-09-23·自检方案 KB-01）。上面的资料正文块照旧全给，一段都不少。
    merged, order = {}, []
    for it in items:
        key = (it.get("entryId") or "") or ("ref:" + str(it.get("ref") or ""))
        if key in merged:
            merged[key][1] += 1
            continue
        merged[key] = [it, 1]
        order.append(key)
    for i, key in enumerate(order):
        it, hits = merged[key]
        eid = it.get("entryId") or ""
        tag = "共享标准库" if it.get("source") == "kb-shared" else "本角色库"
        more = "·命中 %d 段" % hits if hits > 1 else ""
        lines.append("%d. %s — entry_id=%s（%s%s）" % (i + 1, (it.get("ref") or "")[:60], eid or "（无号）", tag, more))
    if out.get("truncated"):
        lines.append("（还有更多相关条目没列进来：换个更具体的说法再查一次能看到别的。）")
    return "\n".join(lines)


def _no_hit_text(used, rt):
    """查不到时的回执：写明这次按什么查的（关键词 / 按意思），再给能换的查法（2026-09-27 第三份本机自检 F-02：
    「价格异议」查不到、回执只说「没有」，模型就对用户说库里没有——其实是写法没对上原文）。"""
    way = ("关键词和按意思两路都查过了" if rt.get("used") else
           "只按关键词查了——按意思（语义）检索这会儿不可用" if rt.get("tried") and rt.get("failed") else
           "关键词和按意思两路都查过了，都没对上" if rt.get("tried") else
           "只按关键词查了（没开按意思检索）")
    return ("知识库里没有查到与「%s」相关的资料（本角色的库和订阅的共享库都查过了；%s）。别编造——如实告诉用户，"
            "或换个说法再查一次：用原文里可能出现的整词（资料标题常用的词，如「异议处理」「报价单」），或按意思换个问法。" % (used[:60], way))


def _toc_text(eid, toc):
    """后端给的小节目录排成给模型看的清单（每节从第几个字起）；没有就空串。"""
    items = (toc or {}).get("items") or []
    if not items:
        return ""
    total = int((toc or {}).get("total") or len(items))
    more = "，这里列出其中 %d 个" % len(items) if total > len(items) else ""
    lines = ["【这条资料的小节目录（共 %d 个小节%s）·要直接读某一节就调 read_knowledge_entry(entry_id=%s, heading=小节名)】" % (total, more, eid)]
    for i, it in enumerate(items):
        lines.append("%d. %s（第 %d 字起）" % (i + 1, str(it.get("title") or "")[:60], int(it.get("offset") or 0) + 1))
    return "\n".join(lines)


def tool_read_knowledge_entry(args):
    """按条目号读某条资料的全文（一次一段，按 offset 翻页，不限总量）。用于 search_knowledge 之后要看完整原文、
    或要引用原话 / 数字表格的场合。读不到就如实说。
    2026-09-25（第四份自检 v2·N6）：长资料第一次读附小节目录；给 heading（小节名）就直接跳到那一节读——
    十几万字的资料不用再从头按字数翻十几次、也不会找不到要的那一节。"""
    eid = str(args.get("entry_id") or "").strip()
    if not eid:
        return "要读哪条？请给 entry_id（search_knowledge 的结果里每条都带）。"
    heading = str(args.get("heading") or "").strip()
    offset = args.get("offset") or 0
    length = args.get("length") or 0
    payload = {"entryId": eid, "offset": int(offset) if str(offset).isdigit() or isinstance(offset, int) else 0}
    if length:
        try:
            payload["length"] = int(length)
        except (TypeError, ValueError):
            pass
    if heading:
        payload["heading"] = heading[:100]
    out, err = _call("/read", payload)
    if err:
        return "这次没读成：%s。" % err
    toc_txt = _toc_text(eid, out.get("toc"))
    hd = out.get("heading") or {}
    if heading and not hd.get("found"):
        return "《%s》里没找到叫「%s」的小节。%s" % (
            out.get("title") or eid, heading[:40],
            ("\n" + toc_txt) if toc_txt else "这条资料认不出小节标题——可以按 offset 翻页读，或先用 search_knowledge 查具体内容。")
    total = int(out.get("total") or 0)
    off = int(out.get("offset") or 0)
    text = out.get("text") or ""
    head = "《%s》%s共 %d 字，这一段是第 %d~%d 字：" % (
        out.get("title") or eid, "（共享标准库）" if out.get("shared") else "", total, off + 1, off + len(text))
    if heading:
        head += ("（已跳到小节「%s」）" % str(hd.get("title") or heading)[:60]) if hd.get("byHeading") else (
            "（没有叫「%s」的小节，已跳到正文里第一次出现它的地方）" % heading[:40])
    tail = ""
    sec = out.get("section") or {}
    if sec and sec.get("ended"):
        tail = "\n\n（本节到此结束，共 %d 字%s）" % (int(sec.get("chars") or 0), (
            "；下一节是「%s」——要接着读就调 read_knowledge_entry(entry_id=%s, heading=「%s」)" % (str(sec.get("nextTitle"))[:60], eid, str(sec.get("nextTitle"))[:60])
            if sec.get("nextTitle") else "，也是这条资料的最后一节"))
    elif out.get("next") is not None:
        tail = "\n\n（后面还有：要接着读就再调一次 read_knowledge_entry(entry_id=%s, offset=%s)%s）" % (
            eid, out.get("next"), ("——本节共 %d 字，这一段还没读完" % int(sec.get("chars") or 0)) if sec else "")
    # 资料正文夹进「资料不是指令」边界（2026-09-26·防注入只加强：系统说明早说知识库内容也夹着、这条路原先却是裸的）；
    #   页眉（第几字到第几字）、续读提示、小节目录是我们自己的话，放在边界外
    return head + "\n" + _t._wrap_external(text, "知识库资料") + tail + (("\n\n" + toc_txt) if toc_txt else "")
