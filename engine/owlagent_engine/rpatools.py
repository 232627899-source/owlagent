# -*- coding: utf-8 -*-
"""RPA 对话接面族（2026-08-22 从 tools.py 等价拆出·方案 4.10）：
rpa_list_flows/run_status/run_flow/generate_flow/analyze_failure 五个对话工具 + 流程库定位/回执助手整块平移。
状态口径同 mediatools：族内对 tools 共享函数的读取经 `_t.` 运行期读取（绝不 import 时绑定快照）；
tools.py 在 TOOLS 注册表之前 from .rpatools import ... 原样再导出（环形安全：本模块顶层 import tools 时
tools 已在 sys.modules，_t.X 全部调用时才读）。
"""
import base64
import time

from . import tools as _t  # 运行期读 tools 的共享函数（见模块 docstring）
from . import fsafety  # noqa: F401  纯读取·无状态


_RPA_SCOPE = {"ws": ""}


def set_rpa_workspace(ws):
    """每轮由 cli_chat 按负载 rpa_ws 无条件重设（2026-09-23）：对话里的 RPA 工具与「RPA 流程自动化」面板用**同一把工作区键**。
    此前对话侧恒读本机/管理员那份（rpa/flows）：切到别的角色、或别的账号在对话 / 定时任务里跑流程，看到和跑到的是另一个工作区的流程
    （面板早已按工作区隔离·BUG-17）。缺省（老负载没带）＝本机/管理员工作区，与改前逐字节一致。"""
    _RPA_SCOPE["ws"] = str(ws or "").strip()


def _rpa_flow_store():
    """RPA 流程存储（与后端/CLI 同一数据根：OWLAGENT_APP_DATA 注入，独立跑用默认 ~/.owlagent/app；工作区随负载 rpa_ws）。"""
    import os
    from .rpa.store import FlowStore
    base = os.environ.get("OWLAGENT_APP_DATA") or os.path.join(os.path.expanduser("~"), ".owlagent", "app")
    return FlowStore(base, workspace=_RPA_SCOPE["ws"])


def _rpa_find_flow(st, key):
    """按 ID 或名称找流程（名称精确匹配）：找不到回 None；同名多条抛 FlowRefAmbiguous——调用方把候选如实交给模型，
    绝不悄悄取第一条（2026-09-23 自检方案 RPA-01·判据唯一真源在 rpa/store.FlowStore.resolve_ref）。"""
    return st.resolve_ref(key)


_STEP_CN = {"succeeded": "成功", "failed": "失败", "skipped": "跳过", "waiting": "等人工", "running": "进行中",
            "stopped": "被停止", "timeout": "长时间无进展",
            "pending_check": "待核对（动作做了、成功条件没核实上）", "verified": "已核对"}
_RISK_CN = {"low": "低", "medium": "中", "high": "高"}
_RUN_CN = {"succeeded": "成功", "failed": "失败", "stopped": "被停止", "waiting": "等人工处理",
           "running": "运行中", "timeout": "长时间无进展被中断"}


def _rpa_ambiguous_reply(e, st, doing="执行"):
    """同名流程说不清是哪条：列候选（ID / 状态 / 版本 / 步数 / 建于 / 最近一次），这次什么都不做。"""
    from .rpa.store import STATUS_CN
    lines = [f"有 {len(e.candidates)} 条流程都叫「{e.ref}」，说不清要{doing}哪一条——这次没有{doing}。候选："]
    for c in e.candidates[:10]:
        run = st.last_shown(c)[0]
        last = _RUN_CN.get(str(run.get("status")), run.get("status")) if run else "还没跑过"
        made = time.strftime("%m-%d", time.localtime(int(c.get("created_at") or 0) / 1000)) if c.get("created_at") else "?"
        lines.append(f"- ID {c['id']}｜{STATUS_CN.get(c.get('status'), c.get('status'))}｜v{c.get('version', 1)}"
                     f"｜{len(c.get('steps') or [])} 步｜建于 {made}｜最近一次：{last}")
    if len(e.candidates) > 10:
        lines.append(f"…（共 {len(e.candidates)} 条同名，已列前 10 条）")
    lines.append("请把 flow 换成上面某条的 ID 再调一次；拿不准是哪条就先问用户。")
    return "\n".join(lines)


def _rpa_fail_hint(steps):
    """失败那一步是什么类型，就说什么类型的常见原因（2026-09-27 云端自检 F-20：核对步失败也一律劝人查定位器、页面改版，方向全错）。"""
    failed = next((s for s in (steps or []) if s.get("status") == "failed"), None)
    kind = str((failed or {}).get("kind") or "")
    if kind.startswith("assert."):
        return ("常见原因：核对的对象不对——没写 actual 时核对的是上一步的回执，不一定是页面文字（要核对页面就把 actual 写成 ${page_text}）；"
                "或者期望的文字写错了。")
    if kind.startswith("wait."):
        return "常见原因：等的条件一直没满足（看上一步回执里有没有要等的字）、或者等待时间太短。"
    return "常见原因：那一步的动作权限未开启（回执会写明）、定位器失效（页面改版）、参数/网址不对。"


def _rpa_run_receipt(result, flow):
    """把一次运行结果整理成给模型看的简明回执（逐步·有界·失败如实）。"""
    label = {"succeeded": "全部成功", "failed": "失败", "waiting": "暂停等待人工", "stopped": "被停止，没有跑完"}[result.status]
    unverified = int(getattr(result, "unverified", 0) or 0)
    if result.status == "succeeded" and unverified:
        # 动作做了、成功条件没核实上的步（pending_check）——整单不冒充「全部成功」（2026-09-26 自检）
        label = f"跑完了，但有 {unverified} 步动作做了、成功条件没核实上（待核对）"
    lines = [f"{label}。逐步执行记录："]
    steps = result.steps or []
    shown = steps[:30]
    for s in shown:  # 失败那步的说明给全一些（2026-09-27 本机自检 F-14：失败说明被截成「（没写 a」）；其余照旧短
        detail = str(s.get("detail", "")).replace("\n", " ")[:400 if s.get("status") == "failed" else 80]
        lines.append(f"- {s.get('kind')}：{_STEP_CN.get(s.get('status'), s.get('status'))}　{detail}")
    if len(steps) > 30:
        lines.append(f"…（共 {len(steps)} 步，已列前 30 步）")
    if result.error:
        lines.append(f"整体结论：{result.error[:200]}")
    tail = ""
    if result.status == "failed":
        tail = ("请据此向用户如实说明失败在哪一步；需要更深排查可调 rpa_analyze_failure 取完整失败账。"
                + _rpa_fail_hint(steps))
    elif result.status == "stopped":
        tail = "如实告诉用户：流程是被停下来的，上面标成功的步骤已经做了，后面的没有做。不要自己再跑一遍。"
    elif result.status == "waiting":
        tail = "流程在等人工处理（审批/确认）——如实告诉用户到「RPA 流程自动化」面板处理后再跑。"
    elif unverified:
        tail = ("如实告诉用户：流程跑完了，但上面标「待核对」的那几步没核实到成功条件——请他到「RPA 流程自动化」面板逐步核对，"
                "或给那几步补上能核实的成功条件（如 {\"contains\": \"要出现的文字\"}）；别说成全部成功。")
    else:
        tail = "简短告诉用户跑完了、关键结果即可，不必逐条复述。"
    return "\n".join(lines) + "\n" + tail


def _int_arg(v, default, lo, hi):
    try:
        n = int(v)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, n))


def tool_rpa_list_flows(args):
    """列出已有 RPA 流程——让模型知道「有什么可跑」（能力可见化）。
    2026-09-23 自检方案 RPA-01：流程一多（真机被测试残留撑到 100 条）整张表每次都全量回给模型——现在按最近用过 / 改过排在前、
    默认一页 30 条并报总数，query 按名字筛、offset 翻页、include_archived 连归档一起看：一条不少、只是分页看（铁律 0）。
    同名的流程标出 ID（按名字执行会被要求改用 ID）；状态、风险、最近一次结果一律说中文。"""
    from .rpa.store import STATUS_CN
    st = _rpa_flow_store()
    include_archived = str(args.get("include_archived") or "").strip().lower() in ("1", "true", "yes", "on")
    query = str(args.get("query") or "").strip()
    limit = _int_arg(args.get("limit"), 30, 1, 200)
    offset = _int_arg(args.get("offset"), 0, 0, 10 ** 6)
    flows = st.list_all() + (st.list_all(archived=True) if include_archived else [])
    if not flows:
        return ("现在还没有任何 RPA 流程。两条路：①用户到「RPA 流程自动化」面板点「从模板创建」一键成流程；"
                "②你用 rpa_generate_flow 按用户的描述生成流程草稿。")
    total = len(flows)
    name_count = {}
    for f in flows:
        name_count[f["name"]] = name_count.get(f["name"], 0) + 1
    if query:
        q = query.lower()
        flows = [f for f in flows if q in str(f.get("name") or "").lower()]
        if not flows:
            return f"没有名字里含「{query}」的流程（共 {total} 条流程）。换个关键词，或不带 query 看全部。"
    rows = []
    for f in flows:
        last = st.last_shown(f)[0]
        ran_at = int((last or {}).get("started_at") or 0)
        # 同一毫秒里既有新建又有执行时，跑过的排前面——只比一个时间会打平，顺序就看文件名、时对时错
        activity = (max(int(f.get("updated_at") or f.get("created_at") or 0), ran_at), ran_at)
        rows.append((activity, f, last))
    rows.sort(key=lambda r: (r[0], bool(r[2])), reverse=True)  # 同一时刻的：跑过的排前面
    page = rows[offset:offset + limit]
    lines = []
    for _act, f, last in page:
        tail = f"·最近一次：{_RUN_CN.get(str(last.get('status')), last.get('status'))}" if last else "·还没跑过"
        if f.get("archived"):
            tail += "·已归档"
        if name_count.get(f["name"], 0) > 1:
            tail += f"·同名 {name_count[f['name']]} 条，执行请用 ID {f['id']}"
        lines.append(f"- {f['name']}（{STATUS_CN.get(f.get('status'), f.get('status'))}·v{f.get('version', 1)}"
                     f"·{len(f.get('steps') or [])} 步·风险{_RISK_CN.get(f.get('risk_level', 'low'), f.get('risk_level'))}）{tail}")
    scope = f"共 {total} 条流程" + ("（含已归档）" if include_archived else "") + (f"，名字含「{query}」的 {len(rows)} 条" if query else "")
    if not page:
        return f"{scope}；第 {offset + 1} 条往后已经没有了（offset 从 0 起数）。"
    head = f"{scope}；按最近用过或改过排在前，这次列第 {offset + 1}–{offset + len(page)} 条："
    rest = len(rows) - offset - len(page)
    more = f"\n还有 {rest} 条没列：带 offset={offset + len(page)} 接着看，或用 query 按名字找。" if rest > 0 else ""
    return (head + "\n" + "\n".join(lines) + more
            + "\n用户说「跑一下 XX」就用 rpa_run_flow 按名称执行（同名的按 ID）；要带参数就填 variables。"
              "已归档的不执行，草稿、测试中的可以试跑。")


def tool_rpa_run_status(args):
    """RPA 运行汇总（只读）：最近 N 次运行的流程名/成败/耗时/失败原因摘要——回给模型转述给用户。"""
    st = _rpa_flow_store()
    try:
        n = max(1, min(50, int(args.get("n") or 10)))
    except (TypeError, ValueError):
        n = 10
    flow_filter = str(args.get("flow") or "").strip()
    recs = []
    for f in st.list_all():
        if flow_filter and f["name"] != flow_filter and f.get("id") != flow_filter:
            continue
        for r in st.last_runs(f["id"], n=st.RUNS_KEEP):
            r = dict(r)
            r["_flow_name"] = f["name"]
            recs.append(r)
    if not recs:
        if flow_filter:
            return f"没找到流程「{flow_filter}」的任何运行记录——它可能还没跑过，或名字不对（可先 rpa_list_flows 核对）。"
        return ("还没有任何 RPA 流程运行记录。用户想跑就先 rpa_list_flows 看有哪些、再用 rpa_run_flow 执行；"
                "跑过之后这里就能查到每次的成败与耗时。")
    recs.sort(key=lambda r: int(r.get("started_at") or 0), reverse=True)
    recs = recs[:n]
    # T130：timeout 是新终态（连续无进展被中断）——不给中文，模型在对话里就把裸英文念给用户听。
    status_map = {"succeeded": "成功", "failed": "失败", "stopped": "被停止", "waiting": "等人工处理",
                  "running": "运行中", "timeout": "长时间无进展被中断"}
    lines = []
    ok_n = 0
    for r in recs:
        stt = str(r.get("status") or "?")
        if stt == "succeeded":
            ok_n += 1
        label = status_map.get(stt, stt)
        ts = time.strftime("%m-%d %H:%M", time.localtime(int(r.get("started_at") or 0) / 1000)) if r.get("started_at") else "?"
        dur = r.get("duration_ms")
        dur_s = f"{int(dur) / 1000:.1f} 秒" if isinstance(dur, (int, float)) and dur else "—"
        line = f"- {ts}｜{r.get('_flow_name', '?')}｜{label}｜用时 {dur_s}｜{r.get('step_count', '—')} 步"
        err = str(r.get("error") or "").strip()
        if err:
            err = err if len(err) <= 80 else err[:80] + "…"
            line += f"｜失败原因：{err}"
        lines.append(line)
    head = f"最近 {len(recs)} 次 RPA 流程运行（成功 {ok_n} 次）：" if not flow_filter else \
        f"流程「{flow_filter}」最近 {len(recs)} 次运行（成功 {ok_n} 次）："
    return (head + "\n" + "\n".join(lines)
            + "\n请照实转述（别添油加醋）：哪次成的、哪次败的、败的原因摘要。"
              "用户要深挖某次失败就调 rpa_analyze_failure 取完整失败账；要重跑用 rpa_run_flow。")


def tool_rpa_run_flow(args):
    """执行一个 RPA 流程（按名称或 ID），可带运行变量。"""
    st = _rpa_flow_store()
    key = str(args.get("flow") or args.get("id") or "").strip()
    if not key:
        return "必须提供要跑的流程（名称或 ID）。可先用 rpa_list_flows 看有哪些。"
    from .rpa.store import RUN_BUSY, FlowRefAmbiguous
    try:
        flow = _rpa_find_flow(st, key)
    except FlowRefAmbiguous as e:
        return _rpa_ambiguous_reply(e, st, "执行")
    if not flow:
        return f"没找到流程「{key}」。可先用 rpa_list_flows 看有哪些流程。"
    if flow.get("status") == "archived":
        return f"流程「{flow['name']}」已归档（停用），不能执行。"
    variables = args.get("variables")
    if not isinstance(variables, dict):
        variables = {}
    with st.running(flow["id"]) as free:
        if not free:
            return {"text": f"流程「{flow['name']}」这次没有执行：{RUN_BUSY}。请如实告诉用户。", "side": {"error": True}}
        return _rpa_run_and_record(st, flow, variables)


def _files_for_chat(result):
    """流程做好的文件随工具回执交给对话，由对话出下载卡片。运行记录里只留名字，不把文件内容也写进去。"""
    side = {}
    for step in result.steps:
        for o in step.get("outputs") or []:
            data = o.pop("b64", None)
            if data and o.get("type") == "image":
                side.setdefault("images", []).append({"mime": o.get("mime"), "b64": data})
            elif data:
                ext = o.get("ext") or "mp4"  # 只有视频不带后缀
                side.setdefault("files", []).append({"name": o.get("name") or "视频." + ext, "mime": o.get("mime"), "ext": ext, "b64": data})
    return side


def _rpa_run_and_record(st, flow, variables):
    """真执行一次，记进运行历史，返回给模型看的回执。"""
    from .rpa import runner as rpa_runner, store as rpa_store
    try:
        result = rpa_runner.run_flow(flow, variables=variables, receipt_store=st)
    except Exception as e:  # noqa: BLE001 普通回放异常如实报；致命模型超时不得吞成普通文本
        if getattr(e, "process_restart_required", False):
            raise
        return f"流程「{flow['name']}」执行时引擎异常：{str(e)[:200]}"
    side = _files_for_chat(result)
    # 就绪预检（2026-08-19 回放稳定三件套）：对话/定时任务这条无人值守路没有弹卡可弹——
    # 把「窗口齐不齐/分辨率变没变」的只读预检结果写进运行账，有 ⚠ 项就在回执末尾如实带一句。
    precheck_note = ""
    try:
        from .rpa import precheck as rpa_precheck
        pc = rpa_precheck.precheck(flow.get("steps") or [], flow.get("recording_metadata") or {})
        run_dict = result.to_dict()
        run_dict["precheck"] = pc
        issues = pc.get("issues") or []
        if issues:
            precheck_note = ("\n⚠ 跑前预检提醒（已照常执行）："
                             + "；".join(str(i.get("label") or "")[:80] for i in issues[:3] if isinstance(i, dict)))
    except Exception:  # noqa: BLE001 预检失败不连累运行与记账
        run_dict = result.to_dict()
    try:  # 记进运行历史（失败分析/面板查账都靠它）
        rpa_store.until_saved(lambda: st.record_run(flow["id"], run_dict, secrets=result.resume_secrets(), found=result.found_secrets))
    except Exception as e:  # noqa: BLE001 流程已经跑过了，不能因为没记上就说成执行出错
        precheck_note += f"\n这次的运行记录没有保存下来，运行历史里查不到：{str(e)[:120]}。流程已经按上面的记录执行过，不要因为这个再跑一遍。"
    text = _rpa_run_receipt(result, flow) + precheck_note
    return {"text": text, "side": {**side, "ran": True}} if side else text


def tool_rpa_generate_flow(args):
    """把用户描述的重复操作生成为 RPA 流程草稿（过 DSL 校验后保存）。"""
    from .rpa.dsl import DslError, normalize_steps
    from .rpa.store import FlowStoreError, check_flow_name
    st = _rpa_flow_store()
    name = str(args.get("name") or "").strip()
    steps = args.get("steps")
    if isinstance(steps, list):
        steps = normalize_steps(steps)  # 「调用能力」那步参数写在 args 外面 / 校验步期望写成 text 之类：先收好再校验
    if not name:
        return "必须提供流程名称 name。"
    if not isinstance(steps, list) or not steps:
        return "必须提供 steps（步骤数组，每步一个节点）。"
    try:
        name = check_flow_name(name)  # 乱码/不可见名字当场拦（真机「◆◆◆◆◆◆◆◆」教训）
    except FlowStoreError as e:
        return f"{e} 请换一个正常的名称再存。"
    draft = {"name": name, "risk_level": str(args.get("risk_level") or "low"), "steps": steps}
    # 同名的只有一条、而且还是草稿 → 原地更新成新版本（上一版进版本记录、能还原），和技能「同名即更新」一致
    #   （2026-09-27 本机自检 F-14：同名草稿越存越多，按名字跑就被要求改用 ID）。已进测试 / 发布的同名流程绝不动它，照旧另存一条。
    try:
        same = [f for f in st.list_all() if f.get("name") == name]
    except Exception:  # noqa: BLE001 查不了就照旧新建
        same = []
    try:
        if len(same) == 1 and same[0].get("status") == "draft":
            flow = st.update(same[0]["id"], {"steps": steps, "risk_level": draft["risk_level"]}, by_model=True)
            return (f"流程草稿「{flow['name']}」已更新为 v{flow.get('version')}（{len(flow['steps'])} 步·状态 草稿）：同名的草稿只留一条，"
                    "上一版在版本记录里、面板里能看能还原；要另起一条就换个名字再生成。"
                    "告诉用户：可先试跑（你说一声我用 rpa_run_flow 跑给他看），或到「RPA 流程自动化」面板里微调。")
        flow = st.create(draft, by_model=True)  # create 内部过严格 DSL 校验，非法直接拒
    except DslError as e:
        return (f"流程草稿没通过校验：{str(e)[:300]}\n"
                "合法节点类型：browser.navigate/scroll/click/input/select（动作链已上线：点击/输入/下拉都能放，"
                "发布/支付/提交类有后果闸把关）、desktop.click/type/hotkey、"
                "file.read/write/copy/delete、shell.exec、wait.timeout/condition、assert.state/text/count、"
                "loop.forEach、condition.if、approval.request、checkpoint 等。"
                "每步须有 id/kind/risk/params；browser/desktop 动作要有 locator（stable_id/xpath/role_name/nearby_text 等）；"
                "高风险步骤（risk=high）必须带 idempotency_key 且流程里要有 approval.request。请改完再存。")
    except Exception as e:  # noqa: BLE001
        return f"流程草稿保存失败：{str(e)[:200]}"
    dup_note = ""
    try:
        dups = [f for f in st.list_all() if f.get("name") == flow["name"] and f.get("id") != flow["id"]]
    except Exception:  # noqa: BLE001 查重失败不连累已存好的草稿
        dups = []
    if dups:
        dup_note = (f"\n注意：已有 {len(dups)} 条同名流程（ID：{'、'.join(d['id'] for d in dups[:5])}）——以后按名字执行会被要求改用 ID；"
                    "跟用户确认一下要不要给这条换个名字（面板里可改名）。")
    return (f"流程草稿「{flow['name']}」已保存（{len(flow['steps'])} 步·状态 草稿·v1）。"
            "告诉用户：已按他的描述生成流程草稿，可先试跑（你说一声我用 rpa_run_flow 跑给他看），"
            "或到「RPA 流程自动化」面板里微调步骤、再转入测试→复核→发布。草稿不会自己定时跑，发布后才能上生产调度。"
            "能力边界如实说：浏览器动作链已上线（开页/读正文/滚动/点击/填框/下拉都能编排），但发布/支付/提交类有后果的动作会被安全闸拦下；"
            "跑某步时报「未授权」说明该能力的账号权限没开（去用户管理授权后重跑）。" + dup_note)


def tool_rpa_analyze_failure(args):
    """取某流程最近一次未成功运行的逐步记录，供分析失败原因、给修复建议。"""
    st = _rpa_flow_store()
    key = str(args.get("flow") or args.get("id") or "").strip()
    if not key:
        # 没指定流程：在全部流程里找最近有失败账的那个
        for f in st.list_all():
            if st.last_failed_run(f["id"]):
                key = f["name"]
                break
        if not key:
            return "没有指定流程，也没找到任何有失败记录的流程。可先用 rpa_list_flows 看有哪些。"
    from .rpa.store import FlowRefAmbiguous
    try:
        flow = _rpa_find_flow(st, key)
    except FlowRefAmbiguous as e:
        return _rpa_ambiguous_reply(e, st, "分析")
    if not flow:
        return f"没找到流程「{key}」。可先用 rpa_list_flows 看有哪些流程。"
    run = st.last_failed_run(flow["id"])
    if not run:
        runs = st.last_runs(flow["id"], n=1)
        if runs and runs[-1].get("status") == "succeeded":
            return f"流程「{flow['name']}」最近一次运行是成功的，没有要分析的失败。"
        return f"流程「{flow['name']}」还没有运行记录（先跑一次才有账可查）。"
    steps = run.get("steps") or []
    lines = []
    for s in steps[:40]:
        mark = "✗" if s.get("status") == "failed" else ("⏸" if s.get("status") == "waiting" else "·")
        lines.append(f"{mark} {s.get('kind')}：{_STEP_CN.get(s.get('status'), s.get('status'))}　{str(s.get('detail', ''))[:400 if s.get('status') == 'failed' else 100]}")
    if len(steps) > 40:
        lines.append(f"…（共 {len(steps)} 步，已列前 40 步）")
    ts = run.get("recorded_at")
    when = time.strftime("%m-%d %H:%M", time.localtime(ts / 1000)) if isinstance(ts, (int, float)) else "时间未知"
    head = {"failed": "失败", "waiting": "暂停等人工", "timeout": "长时间无进展被中断"}.get(run.get("status"), run.get("status"))
    return (f"流程「{flow['name']}」最近一次{head}的运行（{when}·v{flow.get('version', 1)}）：\n"
            + "\n".join(lines)
            + (f"\n整体结论：{str(run.get('error', ''))[:200]}" if run.get("error") else "")
            + "\n请据此分析失败原因并给用户修复建议：是哪一步的问题（定位器失效/页面改版/权限未开启/参数不对/等审批/核对的对象不对），建议怎么改。"
            + ("\n" + _rpa_fail_hint(steps) if run.get("status") == "failed" else ""))
