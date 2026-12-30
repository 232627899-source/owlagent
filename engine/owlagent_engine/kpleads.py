# -*- coding: utf-8 -*-
"""决策人线索族（2026-09-05 从 tools.py 等价拆出·T124 第二十族）：
find_kp_contacts 的查询核（_kp_query）、失败原因归一（_jx_fail_reason）、星标电话排序（_kp_phone_lines /
_kp_star_of）、批量台账化（_find_kp_batch）与工具入口（tool_find_kp_contacts）。

★ 状态口径：可变全局（_BIGDATA_CTX / _JOB_ID）与被测试打桩的名字（_kp_query / _KP_BATCH_PACE_S）
  一律经 `_t.`（from . import tools）**运行期读**——测试钉 tools.X 打桩照样生效，与 leads.py 同一套办法。
  tools.py 在族导入区原样再导出，`tools.XXX` 访问面一字未变。

本族三件新能力（T124）：
  ① **名单台账**（leadledger）：批量查完一家立刻落盘，再调一次同一份名单自动从断点续做、已查过的一家都不重复查；
     结果表按名单原序输出**全部**行（不再静默截成前 50 家）。
  ② **负缓存**：接口明说"没搜到这家"的，24 小时内不再重复花钱去查；但**只压 24 小时**、且 refresh=true 立刻绕过。
  ③ **凭据错误分清**：密钥无效 / 令牌过期 / 额度限流 / 连不上 / 服务端异常，逐种如实说，
     绝不一律说成"没搜到这家公司"（那会让用户以为客户不存在、白丢一批线索）。
"""
import re
import time

from . import tools as _t  # 运行期读 tools 的可变全局/共享函数（见模块 docstring）


def _jx_fail_reason(code):
    """精准线索一次 HTTP 失败 → (bubble, kind)。措辞与后端 bigdata/routes.ts jxBizError 同口径（同一逻辑两端一把尺）：
      401/403 → 密钥无效或无权限（cred）；402 → 授权令牌已过期（cred）；429 → 额度不足或被限流（rate）；
      0 → 连不上精准线索（net）；5xx → 服务端异常（http）；其它 4xx → 请求被拒（码）（http）。
    ★ 只有 kind='cred' 才在批量里触发「连续 3 家中止」；'rate' 退避但不中止、'net'/'http' 继续逐家查完
      ——一遇限流就把整批 50 家废掉＝砍能力（铁律 0）。"""
    try:
        code = int(code)
    except (TypeError, ValueError):
        code = 0
    if code in (401, 403):
        return "精准线索密钥无效或无权限（HTTP %d）" % code, "cred"
    if code == 402:
        return "精准线索授权令牌已过期（HTTP 402）", "cred"
    if code == 429:
        return "精准线索额度不足或被限流（HTTP 429）", "rate"
    if code == 0:
        return "连不上精准线索（网络不通或超时）", "net"
    if 500 <= code < 600:
        return "精准线索服务端异常（HTTP %d）" % code, "http"
    return "精准线索请求被拒（%d）" % code, "http"


# —— 本轮会话台账（同一轮对话里同一家公司重复查 → 直接回、零 API 零计费）——
#    只登记**结论确定**的结果（命中 / 没号 / 接口明说没搜到）；**出错一律不登记**——
#    否则一次网络抖动就把这家公司在整轮里钉死成"查不到"＝把本来能做到的事变成做不到（铁律 0）。
_KP_SESSION = {}
_KP_SESSION_JOB = {"id": None}
_KP_ROUND = {"n": 0, "hit": 0}  # 本轮累计：真查过几家 / 命中几家（回执如实报，模型据此不重复调）


def kp_reset_session():
    """清空本轮会话台账与累计计数（换轮/换任务时调；测试用例之间也用它隔离）。"""
    _KP_SESSION.clear()
    _KP_ROUND["n"] = 0
    _KP_ROUND["hit"] = 0


def _session_gate():
    """按 _JOB_ID 归零：常驻 chat worker 跨轮复用同一进程时不串轮（T114 落地后由 reset_round_state 统一清）。"""
    jid = getattr(_t, "_JOB_ID", "")
    if _KP_SESSION_JOB["id"] != jid:
        _KP_SESSION_JOB["id"] = jid
        kp_reset_session()


def _kp_query(cfg, name, refresh=False):
    """单家公司 KP 查询核（单家与批量共用一处真源）：会话台账 → 负缓存 → 正缓存 →
    comprehensiveSearch → contactlistWithKp。返回 **(co_name, contacts|None, side_calls, note, kind)**：
      · contacts=None 时 note 是如实的未查到原因，kind 说清是哪一类（见 _jx_fail_reason 与下表）；
      · 命中缓存 / 会话台账时 side_calls 空＝零计费。
    kind 取值：""＝命中；"miss"＝接口明说没这家；"miss_cached"＝24 小时内的负缓存；
              "cred"/"rate"/"net"/"http"/"error"＝各类查不成。
    refresh=True：**绕过会话台账与负缓存直接真查**（用户说"再查一次/重新查/刚更新了"时用）——
      负缓存与台账都是省钱加速器，绝不能变成"永远查不到"的墙（铁律 0）。"""
    side_calls = []
    try:
        from . import jingxiansuo, leadledger

        _session_gate()
        if not refresh and name in _KP_SESSION:
            co_name, contacts, note, kind = _KP_SESSION[name]
            return co_name, contacts, [], note, kind

        base = cfg.get("base") or jingxiansuo.DEFAULT_BASE
        cache_file, user = cfg.get("cacheFile"), cfg.get("username")
        cache_key = "kp:" + name
        contacts, co_name = None, name
        cached, cached_at = jingxiansuo.cache_read_at(cache_file, user, cache_key) if (cache_file and user) else (None, 0)
        # ★先判负缓存再判 contacts 是不是 list——负缓存里的 contacts 就是 []（也是 list），
        #   判反了会走成"查到公司但没有可用电话"的误导文案。
        if isinstance(cached, dict) and cached.get("miss"):
            if not refresh and (time.time() - cached_at) < leadledger.MISS_TTL_S:
                out = ((cached.get("name") or name), None, "上次也未查到（缓存）·可改 web_search 联网搜", "miss_cached")
                _KP_SESSION[name] = out
                return out[0], out[1], [], out[2], out[3]
            # 超 24 小时（或用户要求强制重查）→ 落到下面真查（逃生门：公司后来上了库还追得回）
        elif isinstance(cached, dict) and isinstance(cached.get("contacts"), list):
            contacts, co_name = cached["contacts"], (cached.get("name") or name)
        elif isinstance(cached, list):
            contacts = cached
        if contacts is None:
            st, co = jingxiansuo.search_company(name, cfg["appId"], cfg["secret"], base)
            side_calls.append({"capability": "search"})
            if st != 200:
                bub, kind = _jx_fail_reason(st)
                return None, None, side_calls, bub, kind  # ★出错不进会话台账（下次照样真查）
            if not co:  # ★只有 200＋零记录才是"真没搜到"
                side_calls[-1].update({  # 负缓存写在这条 search 调用上，经后端 cacheSet 落盘
                    "cacheKey": cache_key,
                    "cacheType": "miss",
                    "cacheLabel": name,
                    "cacheData": {"name": name, "contacts": [], "miss": True, "at": int(time.time())},
                })
                _KP_SESSION[name] = (None, None, "没搜到这家公司，建议改用 web_search 联网搜", "miss")
                return None, None, side_calls, "没搜到这家公司，建议改用 web_search 联网搜", "miss"
            co_name = co["name"]
            st2, contacts = jingxiansuo.kp_contacts(co["id"], cfg["appId"], cfg["secret"], base)
            if st2 != 200:  # 查到了公司但拉联系人失败——错误绝不写缓存（否则把一次故障钉成永久结论）
                bub, kind = _jx_fail_reason(st2)
                return co_name, None, side_calls, bub, kind
            side_calls.append({
                "capability": "contacts",
                "cacheKey": cache_key,
                "cacheType": "contacts",
                "cacheLabel": co_name,
                "cacheData": {"name": co_name, "contacts": contacts},
            })
        _KP_SESSION[name] = (co_name, (contacts or []), "", "")
        return co_name, (contacts or []), side_calls, "", ""
    except Exception as e:  # noqa: BLE001
        return None, None, side_calls, f"查询出错：{e}", "error"


def _kp_star_of(c):
    m = "".join(c.get("marks") or [])
    return 3 if "三星" in m else 2 if "二星" in m else 1 if "一星" in m else 0


def _kp_phone_lines(contacts):
    """把 contacts 过滤成「可展示电话」并按 星级>手机 优先排序（与单家展示同口径）。返回 (显示列表, only_star)。"""
    def _is_phone(c):
        d = c.get("detail") or ""
        return ("@" not in d) and len(re.sub(r"\D", "", d)) >= 7

    phones = [c for c in (contacts or []) if _is_phone(c)]
    if not phones:
        return [], False
    star_phones = [c for c in phones if _kp_star_of(c) >= 1]
    if star_phones:
        return sorted(star_phones, key=lambda c: (_kp_star_of(c), 1 if _t._looks_mobile(c.get("detail")) else 0), reverse=True), True
    return sorted(phones, key=lambda c: 1 if _t._looks_mobile(c.get("detail")) else 0, reverse=True), False


# ★批量找电话·单次**真发 API** 的家数（2026-08-30 真机高频任务向导化：「表格里的公司老板电话都找出来放新列」）：
#   50 家＝单次工具调用约 2~3 分钟——刻意压在 15 分钟无进展看门狗的安全线内。
#   ★注意（T124）：这个数**只管本次真查几家、不再管输出几行**——结果表永远覆盖整份名单，
#     没轮到的标「待查」，再调一次同一名单即从台账续做，绝不静默丢名单（铁律 0）。
_KP_BATCH_MAX = 50
_KP_BATCH_PACE_S = 0.3  # 家与家之间的节流：对端限速友好（命中缓存/台账的不等待）


def _kp_batch_max():
    """单次批量真查上限：环境变量 OWLAGENT_KP_BATCH_MAX 可**调高**（名单大、机器快、对端额度足时一次多查几家）。
    ★只上不下（铁律 0）：低于 50 的取值一律忽略——本来一次能查 50 家，绝不因为一个环境变量变成只能查 5 家。
    ★调得过高时单次工具调用会长时间零输出、可能被后端 15 分钟无进展看门狗误判卡死；台账已保证「中断也不丢、
      再调一次自动续做」，所以默认仍是 50。"""
    import os as _os

    try:
        v = int(_os.environ.get("OWLAGENT_KP_BATCH_MAX", "") or 0)
    except (TypeError, ValueError):
        v = 0
    return max(_KP_BATCH_MAX, v)


def _contact_fields(contacts, show):
    """从一家的联系人里抽出「手机 / 座机 / 邮箱 / 来源」四格（供固定表头的可导 Excel 表用）。
    手机取第一条能认出的 11 位号（用户定的第一优先）；座机取第一条非手机的电话；邮箱从全部联系人里找。"""
    mobile = landline = email = source = ""
    for c in show or []:
        d = c.get("detail") or ""
        m = _t._first_mobile(d)
        if m and not mobile:
            mobile = m
            source = source or (c.get("from") or "")
        elif not m and not landline:
            landline = d
            source = source or (c.get("from") or "")
    for c in contacts or []:
        d = c.get("detail") or ""
        if "@" in d and not email:
            email = d
    return mobile, landline, email, source


def _find_kp_batch(cfg, companies, refresh=False):
    """批量查决策人电话（向导化的引擎侧核·T124 台账化）：
      ① 名单**原样整份**收下（不再切成前 50 家）→ 按名单指纹开一本台账，先读回已查过的；
      ② 只对「还缺的」逐家 缓存→API→星标过滤，**每查完一家立刻落盘**（中断/停止也不丢）；
      ③ 输出两张表：一张按公司逐行的展示表（星标紧跟号码、未命中如实标注），一张固定表头的可导 Excel 表
         （手机号第 1 列、座机/邮箱/来源/时间/状态各自成列）——两张同一份数据，绝不会对不上；
      ④ 汇总如实报：命中 X/Y、台账续做跳过 Z 家、本次实查 N 家、还缺多少、为什么中止。
    side 汇总所有计费调用交后端记账。"""
    from . import csafety, leadledger

    _session_gate()
    seen, names = set(), []
    for c in companies or []:
        n = leadledger.normalize(c)
        if n and n not in seen:  # 名单原序去重（同一家写两遍不重复计费）
            seen.add(n)
            names.append(n)
    fp = leadledger.fingerprint(names)
    done = {} if refresh else leadledger.read(fp)
    pending = [n for n in names if leadledger.needs_query(done.get(n))]
    skipped = len(names) - len(pending)  # 台账里已有确定结果、本次直接跳过的家数
    cap = _kp_batch_max()
    batch = pending[:cap]

    all_side, cached_n, cred_streak, aborted, ledger_broken = [], 0, 0, "", False
    pace = _t._KP_BATCH_PACE_S
    for i, name in enumerate(batch):
        if i and pace:
            time.sleep(pace)
        if csafety.is_stopped():
            aborted = "用户已按停止"
            break
        co_name, contacts, side_calls, note, kind = _t._kp_query(cfg, name, refresh)
        all_side.extend(side_calls)
        _KP_ROUND["n"] += 1
        if not side_calls and contacts is not None:
            cached_n += 1
        if contacts is None:
            rec = leadledger.make_record(name, kind or "error", co_name=co_name or name, note=note or "未查到")
        else:
            show, _only = _kp_phone_lines(contacts)
            if not show:
                rec = leadledger.make_record(name, "no_phone", co_name=co_name or name, note="查到公司但没有可用电话（可改联网搜）")
            else:
                _icon = {3: "⭐⭐⭐", 2: "⭐⭐", 1: "⭐", 0: ""}
                cell = "；".join(
                    ("%s %s%s%s" % (
                        " ".join(p for p in [c.get("person"), c.get("position")] if p) or "决策人",
                        c.get("detail"),
                        (" " + _icon.get(_kp_star_of(c), "")) if _kp_star_of(c) else "",
                        "〔手机〕" if _t._looks_mobile(c.get("detail")) else "",
                    )).strip()
                    for c in show[:5]
                )
                mobile, landline, email, source = _contact_fields(contacts, show)
                rec = leadledger.make_record(
                    name, "hit", co_name=co_name or name, cell=cell,
                    mobile=mobile, landline=landline, email=email, source=source,
                )
                _KP_ROUND["hit"] += 1
        if not leadledger.append(fp, rec):
            ledger_broken = True
        done[name] = rec
        if kind == "rate" and pace:  # 限流＝退避、绝不中止（一遇限流废掉整批＝砍能力）
            pace = min(3.0, pace * 3)
        if kind == "cred":  # 只有凭据类错才计连击：密钥不对时再查 50 家也是白花时间
            cred_streak += 1
            if cred_streak >= 3:
                aborted = note or "精准线索凭据失效"
                break
        else:
            cred_streak = 0

    rows = [done.get(n) or {"company": n, "co_name": n, "status": "todo"} for n in names]
    hit_all = sum(1 for r in rows if r.get("status") == "hit")
    left = sum(1 for r in rows if leadledger.needs_query(r))
    lines = [
        "批量决策人电话查询结果（%d 家）——号码后星标：⭐⭐⭐/⭐⭐ 为高质量号**优先拨打**、〔手机〕可直接外呼/加微信：" % len(rows),
        "",
        "| 公司 | 老板/决策人电话 |",
        "| --- | --- |",
    ]
    for r in rows:
        cell = r.get("cell") or ("未查到（%s）" % (r.get("note") or leadledger.STATUS_TEXT.get(r.get("status")) or "未查到"))
        if r.get("status") == "todo":
            cell = "待查（再调一次同一名单自动续做）"
        lines.append("| %s | %s |" % (str(r.get("co_name") or r.get("company")).replace("|", "／"), cell.replace("|", "／")))
    lines.append("")
    lines.append("汇总：命中 %d/%d 家；%d 家命中缓存（免计费）；本次实查 %d 家、台账续做跳过 %d 家（零计费零重复）。"
                 "未查到的已如实标注——**绝没编造号码**，可对未命中家改用联网搜索补查。"
                 % (hit_all, len(rows), cached_n, len(batch), skipped))
    if left:
        lines.append("（本次单次真查上限 %d 家；已查 %d/%d，还缺 %d 家、继续中——**再调一次同一份名单**即从台账自动续做、"
                     "已查过的一家都不会重复查（分批续做，名单一家都不会丢）。）" % (cap, len(rows) - left, len(rows), left))
    if aborted:
        lines.append("⚠ 已中止：%s——本次实查 %d 家，已查结果全部留在台账，修好后再调一次同一名单即从断点续做。" % (aborted, len(batch)))
    if ledger_broken:
        lines.append("（注意：台账没能写进磁盘——这次的结果只在本条回执里，「再调一次自动续做」这次用不上，请把上表内容留存。）")
    lines.append("本轮累计已查 %d 家/命中 %d。" % (_KP_ROUND["n"], _KP_ROUND["hit"]))
    lines.append("")
    lines.append("可直接导出 Excel 的固定表头版（手机号第 1 列、一列不丢）：")
    lines.append(_t._leads_text_to_md_table(leadledger.to_lead_text(names, done)))
    if all_side:
        return {"text": "\n".join(lines), "side": {"bigdata": all_side}}
    return "\n".join(lines)


def tool_find_kp_contacts(args):
    """查一家企业的 KP 精准电话（用户 2026-06-12 定版逻辑）：
      ① 先查**缓存**的 KP；命中就用（零调用、零计费）。
      ② 缓存没有 → 调精准线索 comprehensiveSearch→contactlistWithKp（计费 ≈0.22 元/家），并把结果写回缓存。
      ③ 展示规则：只列**星标电话**（三星>二星>一星，号后标 ⭐）；没有星标电话则列**全部电话**；
         一个电话都没有 → 明确建议模型改用 web_search 联网搜。
      ★批量模式（2026-08-30 真机高频任务向导化）：传 companies 列表（≥2 家）一次调用逐家查——
        用户上传公司名单/Excel 要「每行的老板电话」时用它，免去模型几十次单家往返；逐家缓存+节流+如实话术。
        名单多长都原样整份传进来（T124）：系统开台账、查完一家落一家，再调一次同一名单自动续做。
      ★refresh=true：绕过缓存（含"上次没查到"的负缓存）与台账强制重查。
    凭据 + 缓存文件路径由后端注入 _BIGDATA_CTX（payload.bigdata）。统计/缓存回写靠返回 side.bigdata 让后端记账。"""
    cfg = _t._BIGDATA_CTX
    if not cfg:
        return "（精准线索未配置或未启用，查不了决策人联系方式；请到「AI大数据」配置并启用本模块。）"
    refresh = bool(args.get("refresh"))
    companies = args.get("companies")
    if isinstance(companies, list) and len([c for c in companies if isinstance(c, str) and c.strip()]) >= 2:
        return _find_kp_batch(cfg, [str(c).strip() for c in companies if isinstance(c, str) and c.strip()], refresh)
    name = (args.get("company") or args.get("company_name") or args.get("name") or "").strip()
    if not name:
        return "（请给出要查的公司名。）"

    co_name, contacts, side_calls, note, kind = _t._kp_query(cfg, name, refresh)
    _KP_ROUND["n"] += 1  # 本轮累计（单家与批量同一本账，模型据此知道查过什么、别再重复调）
    if contacts:
        _KP_ROUND["hit"] += 1

    def _ret(text):  # 真发生的计费调用 + 待写缓存，交后端 recordCall/cacheSet（命中缓存时为空＝不计费、不重写）
        return {"text": text, "side": {"bigdata": side_calls}} if side_calls else text

    if contacts is None:
        if kind in ("miss", "miss_cached"):
            return _ret(
                f"（精准线索没搜到「{name}」这家公司——建议改用 web_search 联网搜索其老板/法人/决策人的电话。）"
                + ("（上次也未查到·本次读的是 24 小时内缓存、零计费；要强制重查把 refresh 设 true。）" if kind == "miss_cached" else "")
            )
        # ★凭据/额度/网络/服务端出错：如实说是哪一类**并保留联网搜的出路**——绝不含糊成"没搜到这家公司"
        #   （那会让用户以为客户不存在、白丢一批线索），也绝不把原本还能兜底的 web_search 出路一并砍掉。
        return _ret(
            f"（{note}——不是「查不到这家公司」，是这次没查成；请到「AI大数据」检查配置或稍后重试。"
            f"这家也可改用 web_search 联网搜索其老板/法人/决策人的电话。）"
        )

    show, only_star = _kp_phone_lines(contacts)
    if not show:
        return _ret(
            f"（精准线索找到「{co_name}」，但没有可展示的电话号码——建议改用 web_search 联网搜索其老板/法人/决策人的电话。）"
        )
    _icon = {3: " ⭐⭐⭐", 2: " ⭐⭐", 1: " ⭐"}
    head = (
        f"「{co_name}」决策人精准电话（⭐⭐⭐三星、⭐⭐二星为高质量号、**优先拨打**；标〔手机〕的可直接外呼/加微信、最优先）："
        if only_star
        else f"「{co_name}」决策人精准电话（来自精准线索 B2B 数据，比公开总机更接近决策人；标〔手机〕的可直接外呼/加微信、最优先）："
    )
    lines = [head]
    for c in show[:15]:
        parts = [p for p in [c.get("person"), c.get("position"), c.get("detail")] if p]
        mk = "/".join(c.get("marks") or [])
        src = f"  来源：{c['from']}" if c.get("from") else ""
        tag = " 〔手机〕" if _t._looks_mobile(c.get("detail")) else ""
        lines.append("· " + " ".join(parts) + _icon.get(_kp_star_of(c), "") + tag + (f"（{mk}）" if mk else "") + src)
    if only_star:
        lines.append("（已只列星标电话；**优先拨打 ⭐⭐⭐三星 / ⭐⭐二星**——更可能直接接通决策人本人。）")
    return _ret("\n".join(lines))
