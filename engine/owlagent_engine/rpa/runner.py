# -*- coding: utf-8 -*-
"""RPA 回放引擎：按 DSL 确定性执行流程步骤。
每步走动作映射层 → run_tool（T10 动作网关先策略再分派）→ 对照 success_check 判定。
支持：等待原语·校验原语·循环展开·人工审批·检查点·失败策略·${变量}解析。

${变量} 解析规则（WP6 模板上线后打通的链路）：
· 上下文来源 = 流程输入 variables（对话/定时任务可传）+ loop.forEach 的循环变量
  + 内置变量（${date}/${time}/${timestamp}）+ ${last_output}（上一步工具回执文本）。
· 整串恰好是一个引用且上下文有值 → 按原类型注入（list/数值不降级成字符串）；
  引用混在更长字符串里 → 就地插值；上下文里没有的引用保留原样（后续 assert 如实失败，不编造）。

与各类大模型的协作（用户 2026-08-16 铁律）：
· 推理模型：流程执行失败时可调 rpa_analyze_failure 分析原因并给修复建议。
· 对话模型：用户可对话中说「跑一下那个查库存的流程」→ 模型调 rpa_run_flow 工具并传 variables。
"""
import json
import re
import time
import uuid

from .dsl import (NODE_KINDS, NEEDS_LOCATOR,
                  LOOP_WHILE_DEFAULT_ITER, LOOP_WHILE_MAX_ITER,
                  LOOP_WHILE_DEFAULT_TIMEOUT_S, LOOP_WHILE_MAX_TIMEOUT_S)
from .actions import execute_step, resolve_node, BUILTIN_KINDS
from . import hide
from .readcache import scoped_reads

_REF_RE = re.compile(r"\$\{(\w+)\}")

# 步间节奏（2026-08-19·回放稳定三件套）：两个 desktop.* 动作之间默认留 300ms——
# 真机连打会丢焦/丢键（焦点还没落定下一个动作就拍了上去）。流程级 pacing_ms 可调
# （0=紧凑/300 默认/1000 稳），运行变量 ${pacing_ms} 可临时覆盖；只夹 desktop 步，
# browser/file 等毫秒级动作不加（加了白拖慢）。
PACING_DEFAULT_MS = 300.0
PACING_MAX_MS = 10_000.0


def resolve_pacing_ms(flow, ctx):
    """定本场运行的步间节奏：${pacing_ms} 变量 > 流程 pacing_ms > 默认 300。
    脏值（非数字/负数/超 10 秒）一律回落默认——绝不因配置写错就连打或睡死。"""
    v = None
    if isinstance(ctx, dict) and ctx.get("pacing_ms") is not None:
        v = ctx.get("pacing_ms")
    elif isinstance(flow, dict):
        v = flow.get("pacing_ms")
    try:
        ms = float(v)
    except (TypeError, ValueError):
        ms = PACING_DEFAULT_MS
    if not (0.0 <= ms <= PACING_MAX_MS):
        ms = PACING_DEFAULT_MS
    return ms


class RunResult:
    """一次流程执行的结果。"""

    def __init__(self, flow_id, flow_name, run_id=None):
        self.flow_id = flow_id
        self.flow_name = flow_name
        self.run_id = str(run_id or uuid.uuid4().hex)
        self.status = "running"
        self.steps = []       # 每步的执行记录（循环展开的子步骤也逐条记录）
        self.started_at = int(time.time() * 1000)
        self.finished_at = 0
        self.error = ""
        self.unverified = 0       # 「动作执行了但成功条件没核实上」的步数（pending_check）——整单如实露出，不冒充全核实
        self.paused_node_index = None  # 等待人工时：原始 steps 里「下一个待执行节点」的下标（续跑从这里接着走）
        self.paused_in = []            # 停在子流程里时，从外到里每一层：调用它的是第几步（node）、那一步的编号（id）、是哪个流程（flow）
        self.resume_vars = None        # 本次运行用的输入变量（续跑沿用·可再覆盖）
        self.resumed = False           # 本次是否「审批后接着跑」的一程
        self.approval = None           # 待审批动作与 run/node/idempotency_key 的绑定
        self.input_vars = None         # 本次运行的输入变量（复盘可见「这次传的什么参」·credential 脱敏后入账）
        self.secret_names = set()      # 哪些变量是凭据：它们的值不进 to_dict，见 resume_secrets
        self.found_secrets = set()     # 其中进了子流程才认出来的：以前的记录里可能写着明文，见 store.record_run
        self.lost_secrets = set()      # 续跑时就没有值的凭据（解不开，后面又暂时用不到）：再暂停时接着记成要重新填
        # ── 运行成本台账（2026-08-18）：只记真发生的计量，绝不估算 ──
        self.duration_ms = 0           # 总耗时（毫秒）＝ finished_at - started_at
        self.step_count = 0            # 步骤数（含跳过/禁用的留痕步——与步骤账同一口径）
        self.vision_calls = 0          # 识图类真调用次数（digest._vision_complete 发出去的每一发）
        self.model_calls = 0           # 模型调用步数＝ ai.generate 真执行步数 + 识图调用发数

    def resume_secrets(self):
        """续跑要用的凭据（名字 → 值），交给 store.record_run 加密后存。没填的不算：不用藏，也不用请用户再填。"""
        return {k: v for k, v in (self.resume_vars or {}).items() if k in self.secret_names and v not in (None, "")}

    def to_dict(self):
        d = {
            "flow_id": self.flow_id, "flow_name": self.flow_name,
            "run_id": self.run_id,
            "status": self.status, "steps": self.steps,
            "started_at": self.started_at, "finished_at": self.finished_at,
            "error": self.error,
        }
        if self.status == "stopped" and not self.steps:
            d["not_started"] = True  # 一步都没开始就被叫停，等于没跑：原来停着等人的那次还能接着跑（见 store.latest_run）
        if self.approval:
            d["approval"] = dict(self.approval)
        if self.paused_node_index is not None:
            d["paused_node_index"] = self.paused_node_index
            d["paused_in"] = self.paused_in  # 不为空时，上面那个下标是最里面那个子流程的。没有这一项的是旧版本的记录
            # 凭据只写名字、不写值。记账时能加密就换成密文，不能就留着这份名单，续跑前请用户重新填
            secrets = self.resume_secrets()
            d["resume_vars"] = {k: v for k, v in (self.resume_vars or {}).items() if k not in secrets}
            if secrets or self.lost_secrets:
                d["resume_refill"] = sorted(self.lost_secrets.union(secrets))
        if self.resumed:
            d["resumed"] = True
        if self.input_vars:
            d["input_vars"] = self.input_vars
        if self.unverified:
            d["unverified"] = self.unverified
        # 成本台账：四个计量都真测出来的才落账（老记录没有这些字段 → 界面显示「—」，兼容不迁移）
        d["duration_ms"] = self.duration_ms
        d["step_count"] = self.step_count
        d["vision_calls"] = self.vision_calls
        d["model_calls"] = self.model_calls
        return d


def _builtin_vars():
    now = time.time()
    return {
        "date": time.strftime("%Y-%m-%d", time.localtime(now)),
        "time": time.strftime("%H:%M:%S", time.localtime(now)),
        "timestamp": str(int(now * 1000)),
    }


def substitute(value, ctx):
    """递归替换 value 里的 ${key} 引用（str/list/dict 全走）。
    整串恰为一个引用且 ctx 有值 → 原类型注入；混在长串里 → 插值；ctx 没有 → 原样保留。"""
    if isinstance(value, str):
        m = _REF_RE.fullmatch(value.strip())
        if m and m.group(1) in ctx:
            return ctx[m.group(1)]

        def _rep(mo):
            k = mo.group(1)
            return str(ctx[k]) if k in ctx else mo.group(0)

        return _REF_RE.sub(_rep, value)
    if isinstance(value, list):
        return [substitute(v, ctx) for v in value]
    if isinstance(value, dict):
        return {k: substitute(v, ctx) for k, v in value.items()}
    return value


# ── 开跑前点凭据（T163·2026-09-05）──────────────────────────────────────────
# 密码脱敏之后，登录那一步的值是 ${凭据变量}。没填就跑的话 substitute 会「原样保留」，
# 把字面串 ${密码} 当密码打进登录框、整单还报「成功」——静默跑错比失败更糟。
# 所以开跑前点一遍名：缺哪个说哪个，指路去填参卡。只管流程声明了 type=credential 的变量，
# 普通变量「没传就原样保留」的既有语义一个字不动（那是刻意保留的能力，不是缺陷）。
_DOC_KEYS = ("note", "desc", "description", "detail", "hint")  # 说明性文字里的 ${} 是给人看的文案，不算引用


def _collect_refs(node, out):
    """收集结构里所有 ${变量} 引用名（跳过说明性字段与禁用步骤）。"""
    if isinstance(node, str):
        out.update(_REF_RE.findall(node))
    elif isinstance(node, list):
        for v in node:
            _collect_refs(v, out)
    elif isinstance(node, dict):
        if node.get("disabled"):
            return  # 禁用的步骤根本不跑，别拿它缺的凭据拦住整条流程
        for k, v in node.items():
            if k not in _DOC_KEYS:
                _collect_refs(v, out)


def _refs_before_asking(steps, called=None):
    """这些步骤现在就得有的变量名。前面有一步会停下来请人填，填的就叫 input，之后用的 input 现在没有不算缺。
    返回 (变量名, 是否一定会问到新值)。续跑前才给 called 去查子流程，这时紧跟在条件后面的一问可能被跳过，不能指望。"""
    refs, asked, skippable = set(), False, False
    for step in steps:
        used = set()
        _collect_refs(step, used)
        kind = step.get("kind") if isinstance(step, dict) and not step.get("disabled") else ""
        asks = kind == "input.request"
        if called and kind == "subprocess.call":
            nested, asks = called(step)
            used.update(nested)
            # 子流程失败后还能往下走的，不一定走得到里面那一问。
            asks = asks and step.get("on_error") not in ("skip", "retry")
        refs |= used - {"input"} if asked else used
        asked = asked or (asks and not (called and skippable))
        skippable = kind == "condition.if"
    return refs, asked


def _missing_credentials(steps, flowvars, ctx):
    """开跑前点凭据：流程声明 type=credential、步骤里真引用了、运行上下文里却没有（或是空串）的那些。
    返回「变量名（说明）」的中文清单，空列表＝齐活。"""
    if not isinstance(flowvars, dict) or not flowvars:
        return []
    out = []
    for name in sorted(_refs_before_asking(steps)[0]):
        spec = flowvars.get(name)
        if not isinstance(spec, dict) or str(spec.get("type") or "") != "credential":
            continue
        v = ctx.get(name)
        if v is None or str(v) == "":
            d = str(spec.get("desc") or "").strip()
            out.append("「%s」（%s）" % (name, d) if d else "「%s」" % name)
    return out


def _credential_names(flow):
    """流程声明成凭据的变量名。"""
    declared = flow.get("variables") if isinstance(flow, dict) else None
    return {str(n) for n, spec in (declared if isinstance(declared, dict) else {}).items()
            if isinstance(spec, dict) and str(spec.get("type") or "") == "credential"}


# 名字就是密码的：最后一个词是下面这些。按整个词比，所以 keyword、hotkey、max_tokens、token_count 都不算。
_SECRET_WORD = (r"password|passwd|pwd|secret|credential|token|(?:user|login)[_ -]?pass|"
                r"(?:api|secret|access)[_ -]?key|(?:api|access|auth)[_ -]?token|(?:api|client)[_ -]?secret")
_SECRET_NAME = re.compile(rf"(?:^|[^a-z])(?:{_SECRET_WORD})$|(?:密码|口令|验证码|密钥|私钥|访问令牌)$")
_SECRET_QUESTION = re.compile(rf"(?<![a-z0-9])(?:{_SECRET_WORD})(?![a-z0-9_])", re.I)


def _named_secret(name, spec):
    """老流程没声明类型、或者声明成了文本时，靠变量名认。明确声明成列表、数字的不靠名字猜。"""
    if isinstance(spec, dict) and str(spec.get("type") or "") in ("list", "number"):
        return False
    split = re.sub(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", "_", str(name))  # userPassword → user_Password
    return bool(_SECRET_NAME.search(split.lower()))


def asks_secret(prompt):
    """请人输入的这句提示，是不是明显在要密码或验证码。"""
    from .. import csafety
    # 中文与英文紧挨时，正则的单词边界认不出“请输入OTP”里的 OTP。
    text = re.sub(r"(?<=[^\x00-\x7f])(?=[A-Za-z0-9])|(?<=[A-Za-z0-9])(?=[^\x00-\x7f])", " ", str(prompt or ""))
    return csafety.looks_like_secret_field_label(text) or bool(_SECRET_QUESTION.search(text))


def _declared_defaults(flow):
    """流程声明的变量默认值。凭据型的不给（防明文密码进流程文件）。"""
    declared = flow.get("variables") if isinstance(flow, dict) else None
    return {str(n): spec.get("default") for n, spec in (declared if isinstance(declared, dict) else {}).items()
            if isinstance(spec, dict) and spec.get("default") is not None and str(spec.get("type") or "") != "credential"}


def _subflow_ref(raw, ctx):
    params = substitute(raw.get("params") or {}, ctx)
    return str(params.get("flow") or params.get("name") or "").strip()


def _called_flows(steps, ctx, load):
    """这些步骤会调用到的子流程，含嵌套，最多 3 层（与执行时同一上限）。只读流程定义，不执行。
    返回 (子流程列表, 是不是全认出来了)。找不到、重名分不清、名字要跑起来才知道的，都算没认全。"""
    found, asked, complete, layer = {}, {}, True, [steps]
    for _ in range(3):
        deeper = []
        for raw in (n for nodes in layer for n in nodes or []):
            if not isinstance(raw, dict) or raw.get("disabled") or raw.get("kind") != "subprocess.call":
                continue
            ref = _subflow_ref(raw, ctx)
            if not ref:
                continue  # 没写要调哪个：跑到这一步必失败，不会进任何子流程
            if ref not in asked:
                try:
                    asked[ref] = load(ref) if load else None
                except Exception:  # noqa: BLE001 重名、数据损坏：这里只记没认出来，跑到这一步时照旧如实报错
                    asked[ref] = None
            sub = asked[ref]
            if not sub:
                complete = False
                continue
            key = sub.get("id") or sub.get("name", "")
            if key not in found:
                found[key] = sub
                deeper.append(sub.get("steps"))
        layer = deeper
    return list(found.values()), complete


def secret_names(flow, names, variables, load):
    """哪些变量是凭据：这条流程和它引用的子流程（含嵌套）声明过的，加上 names 里名字就是密码的。
    子流程找不到就当它没声明，不拿没把握的去猜。"""
    ctx = {**_builtin_vars(), **_declared_defaults(flow), **(variables or {})}
    subs, _all = _called_flows(flow.get("steps"), ctx, load)
    specs = flow.get("variables") if isinstance(flow.get("variables"), dict) else {}
    found = _credential_names(flow).union(*(_credential_names(s) for s in subs), (n for n in names if _named_secret(n, specs.get(str(n)))))
    return _with_lists([flow, *subs], found, ctx)


def _with_lists(flows, secret, ctx):
    """secret 加上逐项循环里的：循环变量是凭据，列表里每一项就都是密码，列表引用的变量也算凭据。
    列表又来自外面一层循环的，接着往上认。flows 的第一条是最外层的流程，变量类型看它声明的。"""
    specs = flows[0].get("variables") if isinstance(flows[0].get("variables"), dict) else {}
    loops = [s["params"] for f in flows for s in f.get("steps") or [] if isinstance(s, dict) and s.get("kind") == "loop.forEach"
             and isinstance(s.get("params"), dict) and not s.get("disabled")]
    while True:
        more = set()
        for params in loops:
            var = str(substitute(params.get("var"), ctx) or "item")
            if var in secret or _named_secret(var, specs.get(var)):
                more.add(var)
                _collect_refs(params.get("list"), more)
        if more <= secret:
            return secret
        secret = secret | more


def split_at(flow, node_index, inside, load):
    """在停下来的地方切开：返回 (已经过去的步骤, 往后还要跑的步骤)，都按先后排好。node_index、inside 见 RunResult.paused_in。"""
    done, left, at = [], [], flow
    for call in [*(inside or []), {"node": int(node_index or 0)}]:
        steps, i = at.get("steps") or [], int(call["node"])
        if i > len(steps):
            raise ValueError("续跑位置越界（第 %d 步超出流程共 %d 步），请重新执行整个流程" % (i, len(steps)))
        done += steps[:i]
        if "flow" not in call:
            return done, steps[i:] + left
        left = steps[i + 1:] + left
        at = load(call["flow"]) if load else None
        if not at:
            raise ValueError("停下来的那个子流程找不到了，请重新执行整个流程")


def refs_after(flow, node_index, variables, load, inside=None):
    """停下来以后还会用到的变量名，含那些步骤会调用到的子流程里用的。之后才请人填的 input 不算。
    有子流程认不出来就返回 None（说不准）。"""
    # 按实际嵌套顺序查：子流程也可能先问人、再拿新回答工作。缓存同层重复调用的结果，最多向下查三层。
    cache = {}

    def nested(step, depth=1):
        ref = _subflow_ref(step, ctx)
        if not ref or depth > 3:
            return set(), False
        if (ref, depth) not in cache:
            sub = load(ref) if load else None
            if not sub:
                raise LookupError(ref)
            cache[ref, depth] = _refs_before_asking(sub.get("steps") or [], lambda s: nested(s, depth + 1))
        return cache[ref, depth]

    try:
        steps = split_at(flow, node_index, inside, load)[1]
        ctx = {**_builtin_vars(), **_declared_defaults(flow), **(variables or {})}
        return _refs_before_asking(steps, nested)[0]
    except Exception:  # noqa: BLE001 流程不存在、重名或读不出来，不能确定接下来还会用到哪些值。
        return None


def _users_own(flow, filled_by_user):
    """步骤是不是用户自己定的：他本人在面板上点的执行；或者步骤不是模型写的；或者模型写的已经由人发布过。
    只有「模型写了步骤、没人看过、又由模型自己跑」不算——那和它临场往密码框里打字没有区别。"""
    return bool(filled_by_user) or not flow.get("steps_by_model") or flow.get("status") == "published"


def _types_credential(step, credentials):
    """这一步打的字里有没有凭据变量（回执和审计里要抹掉）。step 要给还没代入变量的原样步骤。"""
    params = step.get("params") if isinstance(step, dict) else None
    return isinstance(params, dict) and bool(credentials & set(_REF_RE.findall(str(params.get("value") or ""))))


def _secrets_in(step, plain):
    """这一步的说明里要抹掉哪些原文。step 要给还没代入变量的原样步骤；plain＝变量名 → 它的原文。
    用到的凭据全抹；没用到的也抹（读网页、读文件可能读回来），只是太短的不抹，免得碰巧一样的字也没了。"""
    if not plain:
        return set()
    used = set(_REF_RE.findall(json.dumps(step, ensure_ascii=False, default=str)))
    # 上一步的回执里可能带着凭据。校验、条件没写要比什么时，比的就是它
    handed = used & {"last_output", "page_text"} or str(step.get("kind")).startswith(("assert.", "condition.", "wait.condition"))
    return {w for name, texts in plain.items() for w in texts if handed or name in used or len(w) >= hide.SHORT}


def coerce_list(v):
    """把 loop.forEach 的 list 参数规整成真正的列表。
    认：真 list / JSON 数组字符串 / 逗号分隔字符串 / 单值（包成一项）。绝不编造条目。"""
    if isinstance(v, list):
        return v
    if isinstance(v, str):
        s = v.strip()
        if s.startswith("["):
            try:
                out = json.loads(s)
                return out if isinstance(out, list) else [out]
            except (ValueError, TypeError):
                pass
        return [x.strip() for x in s.split(",") if x.strip()] if s else []
    if v is None:
        return []
    return [v]


def _stopped() -> str:
    """急停了没有：没有 → 空串；有 → 停止原因。"""
    try:
        from .. import csafety
        return (csafety.stop_reason() or "已触发紧急停止。") if csafety.is_stopped() else ""
    except Exception:  # noqa: BLE001 查停本身出错当作没停，绝不卡死正常回放
        return ""


def _nap(seconds):
    """等待，但每四分之一秒看一眼急停，停了就立刻返回。"""
    left = float(seconds)
    while left > 0 and not _stopped():
        time.sleep(min(0.25, left))
        left -= 0.25


def _exec_builtin(node, context):
    """执行内置原语（wait/assert/approval/checkpoint/compensate）。
    返回 {"status": "succeeded"|"failed"|"waiting", "detail": str}。"""
    kind = node.get("kind", "")
    params = node.get("params") or {}

    if kind == "wait.timeout":
        # 真等待（用户 2026-08-16 真机反馈：只标记不等待＝假装等过）。上限 30s 防呆。
        try:
            secs = max(0.0, min(float(params.get("seconds", 1)), 30.0))
        except (TypeError, ValueError):
            secs = 1.0
        _nap(secs)
        return {"status": "succeeded", "detail": f"已等待 {secs:g} 秒"}

    if kind == "wait.condition":
        # 真等待（2026-08-17 收口：原先「条件等待由调用方检查」=没等就报成·每日报表模板里就有这步）。
        # 语义：轮询 ${last_output}（上一步回执）直到条件满足或超时。
        #   condition=not_empty（缺省）/page_loaded（回执非空即视为已加载——浏览器工具返回时页面已开）/contains（配 value）。
        cond = str(params.get("condition") or "not_empty").strip()
        value = str(params.get("value") or "")
        try:
            timeout = max(0.5, min(float(params.get("timeout", 10)), 60.0))
        except (TypeError, ValueError):
            timeout = 10.0
        last = str((context or {}).get("last_output") or "")

        def _met():
            if cond in ("not_empty", "page_loaded"):
                return bool(last.strip())
            from ..attachops import strip_system_marks  # 比页面原文：系统加的外框、「已打开：」这类话不算（与 assert.text 同一把尺·2026-09-28 F-04）

            if cond == "contains":
                return bool(value) and value in strip_system_marks(last)
            if cond == "not_contains":
                return bool(value) and value not in strip_system_marks(last)
            return bool(last.strip())  # 未知条件按 not_empty 口径

        t0 = time.monotonic()
        while not _met() and (time.monotonic() - t0) < timeout and not _stopped():
            time.sleep(0.4)
            last = str((context or {}).get("last_output") or last)
        if _met():
            return hide.told("succeeded", lambda show: f"条件已满足（{cond}{'：' + show(value)[:30] if value else ''}）")
        return hide.told("failed", lambda show: f"等待超时（{timeout:g} 秒）条件未满足：{cond}{'：' + show(value)[:30] if value else ''}")

    if kind.startswith("assert."):
        expected = params.get("expected", "")
        # actual 没写＝核对上一步的回执（与编排器模块的默认值 ${last_output}、wait.condition 同口径）；写了（哪怕解析成空）照写的核
        actual = params["actual"] if "actual" in params else (context or {}).get("last_output", "")
        if str(expected).strip() == "":
            # 空期望什么都能「通过」（"" in 任何文字 恒真）——2026-09-26 自检：草稿把期望写在别的键里，这步照样判成功、整单「全部成功」
            return {"status": "failed", "detail": "没给要核对的内容（expected 为空）——空的期望什么都能通过，不能当成功"}
        # 没写 actual 时核对的是上一步的回执：失败时如实点明，上一步是等待 / 校验这类内置步骤时再指一条路（2026-09-27 云端自检 F-20：
        #   「期望『中国政府网』实际『已等待 2 秒』」却被引去查定位器失效、页面改版）
        _src = ""
        if "actual" not in params:
            _src = "（没写 actual，核对的是上一步的回执"
            if re.match(r"^(已等待|条件已满足|等待超时|校验(通过|失败)|检查点|按条件循环|内置原语)", str(actual)):
                _src += "——那是等待 / 校验这类步骤自己的回执、不是页面文字；要核对页面上的字，把 actual 写成 ${page_text}（最近一次打开 / 读网页拿到的页面文字，中间的等待和校验冲不掉它）"
            _src += "）"
        if kind == "assert.text":
            from ..attachops import strip_system_marks  # 比页面原文：系统加的外框与标注不算页面上的字（2026-09-27 本机自检 F-14）

            actual = strip_system_marks(actual)
            ok = str(expected) in str(actual)
        elif kind == "assert.count":
            try:
                ok = int(actual) == int(expected)
            except (ValueError, TypeError):
                ok = False
        else:  # assert.state
            ok = str(actual).strip() == str(expected).strip()
        # 实际给得看得出对错（2026-09-27 本机自检 F-14：只截前 50 字，命中在第 300 字就看不到在哪）：
        #   文本核对通过＝命中处前后各 20 字；失败＝实际的前 200 字
        def _say(show):
            _a, _e = show(str(actual)), show(str(expected))
            _at = _a.find(_e) if (ok and kind == "assert.text") else -1
            _shown = (("…" if _at > 20 else "") + _a[max(0, _at - 20):_at + len(_e) + 20] + ("…" if _at + len(_e) + 20 < len(_a) else "")) if _at >= 0 else (
                _a[:200] + ("…" if len(_a) > 200 else ""))
            return f"校验{'通过' if ok else '失败'}：期望「{_e[:100]}」实际{'（命中处）' if _at >= 0 else ''}「{_shown}」" + ("" if ok else _src)
        return hide.told("succeeded" if ok else "failed", _say)

    if kind == "checkpoint":
        return {"status": "succeeded", "detail": f"检查点 {node.get('id')} 已记录"}

    if kind == "approval.request":
        reason = str(params.get("reason") or "").strip()
        detail = "等待人工审批（高风险步骤须人工确认后继续）"
        if reason:
            detail = f"等待人工审批：{hide.now(reason)[:120]}（确认后点「继续执行」）"
        return {"status": "waiting", "detail": detail}

    if kind == "input.request":
        prompt_txt = str(params.get("prompt") or "").strip()
        detail = "等待人工输入（须人工提供后继续）"
        if prompt_txt:
            detail = f"等待人工输入：{hide.now(prompt_txt)[:120]}"
        return {"status": "waiting", "detail": detail}

    if kind == "compensate":
        # 不在模块库、无嵌套动作体可配——如实标记，绝不报「已执行」假装补过（2026-08-17 收口）
        return {"status": "succeeded", "detail": f"补偿节点 {node.get('id')}（仅标记·未配置具体动作）"}

    # loop/condition/subprocess 由 run_flow 主循环处理（不在这里）
    return {"status": "succeeded", "detail": f"内置原语 {kind}"}


@scoped_reads
def run_flow(flow, run_tool_fn=None, max_steps=1000, variables=None, resume=None, on_step=None, on_step_start=None,
             flow_loader=None, receipt_store=None, filled_by_user=False):
    # on_step(rec)：每完成一步回调一次（面板实时进度用）——rec 是该步的记录副本（status/detail/outputs 都在）。
    """执行一个完整流程；高危副作用须持绑定审批，成功回执可按幂等键复用。
    filled_by_user＝用户本人在面板上点的执行：模型写的、还没发布的流程，只有这样才能往密码框里打字。用户自己的流程不受影响。"""
    resume_approval = (resume or {}).get("approval") if isinstance(resume, dict) else None
    resume_approval = resume_approval if isinstance(resume_approval, dict) else {}
    resume_run_id = (resume or {}).get("run_id") if isinstance(resume, dict) else None
    result = RunResult(flow.get("id", ""), flow.get("name", ""),
                       run_id=resume_run_id or resume_approval.get("run_id"))
    expected_resume_run_id = None
    if isinstance(resume, dict) and receipt_store is not None:
        try:
            previous = receipt_store.latest_run(result.flow_id)
            if previous and previous.get("status") == "waiting":
                expected_resume_run_id = previous.get("run_id")
        except Exception:  # noqa: BLE001 没有可读运行账时仍按字段逐项核对
            expected_resume_run_id = None
    # 成本台账·起跑快照：digest 全局计数器（真发往模型的调用）此刻的读数——收尾差值即本次运行的花费
    try:
        from .. import digest as _dig
        _chat0 = _dig.CHAT_CALL_COUNT
        _vis0 = _dig.VISION_CALL_COUNT
    except Exception:  # noqa: BLE001 拿不到计数器 → 只记能记的，绝不编造
        _dig = None
        _chat0 = _vis0 = 0
    _ai_steps = 0  # ai.generate 真执行过的步数（跳过/禁用不算）

    def _finalize():
        """收尾落成本台账（每条 return 前必过）：真测出来的计量才写，绝不估算。
        model_calls＝模型调用步数：ai.generate 真执行的步数 + 识图真调用发数（按步计·不按 HTTP 重试计）。"""
        result.duration_ms = max(0, int(result.finished_at or 0) - int(result.started_at or 0))
        result.step_count = len(result.steps)
        vis = (_dig.VISION_CALL_COUNT - _vis0) if _dig is not None else 0
        result.vision_calls = vis
        result.model_calls = _ai_steps + vis

    state = {"executed": 0, "last_output": "", "failed_steps": [], "pending_steps": [], "paused_at_node": None,
             "path": [],  # 现在在哪一层子流程里，写法同 RunResult.paused_in
             "call_stack": [flow.get("id") or flow.get("name", "")],  # 子流程调用栈（防循环引用）
             "flows": [flow],  # 与 call_stack 对应的流程本身
             "skip_next": False,  # 条件守卫：上一步 condition.if 不成立 → 下一步跳过
             "approved": set(),
             "own": _users_own(flow, filled_by_user),  # 步骤是不是用户自己定的（进子流程时按子流程自己的算）
             "credentials": _credential_names(flow),  # 声明成凭据的变量名（进子流程时并上子流程自己声明的）
             "hide": frozenset(),  # 正在执行的这一步，说明和报错里要抹掉的原文
             "prev_desktop": False}  # 上一个真执行的动作步是不是 desktop.*（步间节奏用·跨循环嵌套延续）

    # 逐步耗时记账（2026-08-18）：步开始打点 → 步落定（_emit_step）算差落 duration_ms。
    # 挂起等待（审批/人工输入暂停后等人）不算干活——暂停发生在步落定之后，绝不计入任何一步。
    def _emit_step(rec):
        """步骤落定即回调（复制一份·回调异常绝不连累执行）。落定前把真计时写进本步账，把凭据原文抹掉。"""
        if "shown" in rec:
            rec["detail"] = rec.pop("shown")
        hide.record(rec, state["hide"])
        t0 = rec.pop("_t0", None)
        if t0 is not None:
            rec["duration_ms"] = max(0, int((time.monotonic() - t0) * 1000))
        if on_step is None:
            return
        try:
            on_step(dict(rec))
        except Exception:  # noqa: BLE001
            pass

    def _emit_start(rec):
        if on_step_start is None:
            return
        try:
            on_step_start(dict(rec))
        except Exception:  # noqa: BLE001
            pass

    _load = flow_loader  # 对话里跑没有流程加载器，读子流程的定义改从流程库里取
    if _load is None and hasattr(receipt_store, "resolve_ref"):
        def _load(ref):
            return receipt_store.resolve_ref(ref, prefer_published=True)
    resume_from, inside = 0, []
    known = set()  # 上一条记录里就按凭据存着的，和这次照着提示填进来的密码、验证码
    if isinstance(resume, dict):
        resume_from = int(resume.get("from_node", 0) or 0)
        known = set(resume.get("secret_names") or [])
        inside = [dict(c) for c in resume.get("inside") or []]
        done, left = split_at(flow, max(0, resume_from), inside, _load) if inside else ((flow.get("steps") or [])[:max(0, resume_from)], None)
        asked = [n for n in done
                 if isinstance(n, dict) and n.get("kind") == "input.request" and not n.get("disabled")]
        if asked and asks_secret((asked[-1].get("params") or {}).get("prompt")):  # input 是最近一次请人输入时填的，算不算凭据看那句提示
            known.add("input")
        # 提示可能用变量拼成，还可能被截短。停下时按整句认出的凭据，不能因这里看见的是占位符就撤销。
        if isinstance(resume.get("variables"), dict):
            variables = {**resume["variables"], **(variables or {})}
        result.lost_secrets = {n for n in known if (variables or {}).get(n) in (None, "")}
        result.resumed = True

    # RPA 确定性回放上下文：内层动作豁免「探查/动手闸」（回放不是探查），权限闸照走。
    try:
        from .. import tools as _tools
        _prev_replay = _tools.set_rpa_replay(True)
    except Exception:  # noqa: BLE001 标记失败不拦执行（闸的豁免只是锦上添花，权限仍在）
        _tools = None
        _prev_replay = False

    def _restore_replay():
        """把「回放豁免探查闸」的标记还原——run_flow 的**每一条**出口都得过。
        漏一条，这份豁免就跟着进程一直挂着，后面对话里的动作也跟着免闸＝安全闸悄悄漏气。"""
        if _tools is not None:
            try:
                _tools.set_rpa_replay(_prev_replay)
            except Exception:  # noqa: BLE001 还原失败只当没还原，绝不连累回执
                pass

    ctx = _builtin_vars()
    # 流程里声明的变量默认值（2026-08-18：编排器「默认值」列）：对话/定时/API 触发没传这个变量时就用它——
    # 运行时实参永远优先（下面 ctx.update 覆盖）；凭据型不落默认（防明文密码进 DSL）。
    _flowvars = {}  # 提到 try 之外：下面 _mask 靠它按「流程声明的类型」判凭据，异常分支也得拿得到
    try:
        _flowvars = flow.get("variables") if isinstance(flow.get("variables"), dict) else {}
        ctx.update(_declared_defaults(flow))
    except Exception:  # noqa: BLE001 默认值解析异常绝不拦执行
        pass
    if isinstance(variables, dict):
        ctx.update(variables)
        # 入账的输入变量（复盘用）——凭据类值打码，绝不落明文
        # 凭据脱敏两条判据（任一命中即打码·只增不减）：
        #   ① 流程声明 type=credential（权威——中文变量名如「密码」只有这条认得出，原判据按英文词判会漏，
        #      漏了就每次运行都把明文写进运行历史 rpa/runs/<id>.json）；
        #   ② 变量名带英文敏感词（老流程没声明类型时的兜底，原判据一字不删）。
        def _mask(k, v):
            kl = str(k).lower()
            _spec = _flowvars.get(str(k)) if isinstance(_flowvars, dict) else None
            if isinstance(_spec, dict) and str(_spec.get("type") or "") == "credential":
                return "***"
            if any(t in kl for t in ("credential", "secret", "password", "passwd", "token", "key")):
                return "***"
            s = str(v)
            return s[:80] + ("…" if len(s) > 80 else "")
        result.input_vars = {str(k): _mask(k, v) for k, v in variables.items()}
    # 凭据要多管三样：续跑变量加密存、步骤说明和报错里抹掉原文、上面那份变量打码。起跑前就认全，不等进了子流程再认：
    # 在它前面就暂停的话，密码会当普通变量写进记录。
    named = set(variables or {}) | set(_declared_defaults(flow))
    declared = secret_names(flow, named, variables, _load)
    secret = known | declared
    plain = {}  # 凭据变量名 → 它的原文

    def _count_secrets():
        """按 secret 这份名单，算出哪些变量的原文要抹、哪些不能明文记账。"""
        same = {str(ctx[k]) for k in secret & named if len(str(ctx[k])) >= hide.SHORT}
        result.secret_names = secret | {k for k in named if str(ctx[k]) in same}  # 别的变量填了同一个密码，也不能写出来
        plain.update({k: hide.words(ctx[k]) for k in result.secret_names & named})
        if result.input_vars:
            result.input_vars.update({k: hide.MARK for k in result.secret_names if k in result.input_vars})

    def _cover(texts):
        """已经写下的步骤记录补抹这些原文。太短的不抹，免得碰巧一样的字也没了。"""
        words = {w for text in texts for w in text if len(w) >= hide.SHORT}
        for rec in result.steps + state["failed_steps"]:
            hide.record(rec, words)

    def _texts(looped):
        """变量名 → 要抹的原文：plain，加上外面几层循环正在用的这一项（变量本身是凭据，或者这一项里带着凭据）。"""
        texts = dict(plain)
        for name, (item, _items, tainted) in (looped or {}).items():
            if tainted or name in secret:
                texts[name] = texts.get(name, frozenset()) | hide.words(item)
        return texts

    _count_secrets()

    pacing_ms = resolve_pacing_ms(flow, ctx)  # 步间节奏（ctx 已含运行变量——${pacing_ms} 可覆盖流程值）

    def _fail(msg):
        result.status = "failed"
        result.error = hide.scrub(msg, state["hide"])[:300]
        return "failed"

    def _wait(msg):
        result.status = "waiting"
        result.error = hide.scrub(msg, state["hide"])[:300]
        return "waiting"

    def _high(node):
        return str(node.get("risk") or "low") in ("high", "irreversible")

    def _key(node):
        return str(node.get("idempotency_key") or "").strip()

    def _binding(node, node_index):
        return {
            "run_id": result.run_id,
            "node_id": str(node.get("id") or ""),
            "node_index": int(node_index),
            "idempotency_key": _key(node),
            **({"inside": list(state["path"])} if state["path"] else {}),
        }

    def _spot(node_index):
        """这一步的位置，连同在哪一层子流程里。只认下标的话，子流程第 2 步批准了，外层第 2 步也会被当成批准过。"""
        return (*((c["node"], c["flow"]) for c in state["path"]), int(node_index))

    def _pause_at(node_index):
        state["paused_at_node"] = int(node_index)
        result.paused_in = list(state["path"])

    def _approval_matches(node, node_index):
        if expected_resume_run_id and result.run_id != expected_resume_run_id:
            return False
        expected = {"inside": None, **_binding(node, node_index)}
        return bool(resume_approval.get("approved") is True and all(
            resume_approval.get(k) == v for k, v in expected.items()))

    def _cached_receipt(node):
        if not _high(node) or receipt_store is None or not _key(node):
            return None
        return receipt_store.successful_receipt(result.flow_id, node.get("id"), _key(node))

    def _save_receipt(node, receipt):
        if not _high(node) or receipt.get("reused") or receipt_store is None:
            return
        if not _key(node):
            raise ValueError("高危步骤缺少 idempotency_key，不能写成功回执")
        payload = dict(receipt)
        shown = payload.pop("shown", None)
        if shown is not None and "output" in payload:  # output 是下次复用时交给下一步的，原样存；没有 output 时交的是 detail，也原样存
            payload["detail"] = shown
        payload["run_id"] = result.run_id
        receipt_store.record_success_receipt(result.flow_id, node.get("id"), _key(node), payload)

    def _wait_for_approval(step_record, node, node_index):
        if not _key(node) and _high(node):
            step_record.update({"status": "failed", "detail": "高危步骤缺少 idempotency_key，未执行"})
            _emit_step(step_record)
            return _fail(step_record["detail"])
        result.approval = _binding(node, node_index)
        _pause_at(node_index)
        step_record.update({
            "status": "waiting",
            "detail": "等待人工审批（审批仅绑定本 Run、本节点和该幂等键），动作尚未执行",
            "approval": dict(result.approval),
        })
        _emit_step(step_record)
        return _wait(step_record["detail"])

    def _run_step(node, typed):
        """真执行一步。打字步骤要告诉操作电脑：步骤是不是用户自己定的、打的是不是凭据（typed）。只管这一步，做完立刻收回。"""
        with hide.during(state["hide"]):
            if node.get("kind") != "desktop.type" or _tools is None:
                return execute_step(node, run_tool_fn=run_tool_fn)
            before = _tools.set_rpa_typing(state["own"], typed)
            try:
                return execute_step(node, run_tool_fn=run_tool_fn)
            finally:
                _tools.set_rpa_typing(*before)

    def _next_high(nodes, start, context):
        for j in range(start, len(nodes)):
            candidate = nodes[j]
            if not isinstance(candidate, dict) or candidate.get("disabled"):
                continue
            resolved = substitute(candidate, context)
            if _high(resolved):
                return resolved, j
            if resolved.get("kind") not in ("approval.request", "input.request"):
                break
        return None, None

    def _exec_nodes(nodes, ctx, base_index=0, looped=None, back=()):
        """顺序执行一组节点。loop.forEach 在扁平 DSL 里作用于其后所有同级步骤（无 end 标记约定）。
        base_index＝nodes[0] 在原始 steps 里的下标（续跑定位用）。返回 'succeeded' | 'failed' | 'waiting'。
        looped＝外面几层循环的变量 → (这一项, 整个列表, 这一项里带不带已知的凭据)，见 _texts。
        back＝续跑时要回到的那几层子流程（见 RunResult.paused_in）：nodes 的第一步就是调用它的那一步。"""
        nonlocal _ai_steps  # 成本台账：ai.generate 真执行一步记一步
        for i, raw in enumerate(nodes):
            why = _stopped()                      # 每一步开始前都查急停：停了就整单收尾，后面的文件、命令步骤也不再执行
            if why:
                result.status, result.error = "stopped", why[:300]
                return "stopped"
            if state["executed"] >= max_steps:
                return _fail(f"超过最大步数 {max_steps}（防无限循环）")
            state["executed"] += 1
            node = substitute(raw, ctx)
            kind = node.get("kind", "")
            state["hide"] = _secrets_in(raw, _texts(looped))
            if state.get("skip_next"):
                # 条件守卫未满足 → 这一步跳过（留痕·不执行）
                state["skip_next"] = False
                rec = {"index": state["executed"] - 1, "id": node.get("id", ""), "kind": kind,
                       "risk": node.get("risk", "low"), "status": "skipped", "detail": "条件不满足·跳过（条件守卫）"}
                result.steps.append(rec)
                _emit_step(rec)
                continue
            if raw.get("disabled"):
                # 步骤禁用（调试时临时注释掉·不删步骤）：跳过并留痕 skipped，绝不执行。
                # 注意：必须自建记录——绝不能用 step_record（那是上一轮循环的局部变量，会改花前一步的账！e2e 揪出）
                rec = {"index": state["executed"] - 1, "id": node.get("id", ""), "kind": kind,
                       "risk": node.get("risk", "low"), "status": "skipped", "detail": "已禁用·跳过"}
                result.steps.append(rec)
                _emit_step(rec)
                continue

            step_record = {"index": state["executed"] - 1, "id": node.get("id", ""),
                           "kind": kind, "risk": node.get("risk", "low")}
            result.steps.append(step_record)
            _emit_start({**step_record, "status": "running"})  # 先点亮「正在跑这一步」（长步骤也看得见）
            step_record["_t0"] = time.monotonic()  # 逐步耗时打点（落定即算差·内部字段绝不入账）

            # ── 内置原语 ──
            if kind in BUILTIN_KINDS:
                state["prev_desktop"] = False  # 内置步（等待/校验/控制流）插在中间＝桌面连打已断，下步不再补节奏
                # 审批/人工输入 → 暂停
                if kind in ("approval.request", "input.request"):
                    with hide.during(state["hide"]):
                        r = _exec_builtin(node, None)
                    next_index = base_index + i + 1
                    if kind == "input.request":
                        # 问的是新值。是否要遮住看这次的完整提示、流程声明，不沿用上次回答的性质。
                        r["input_secret"] = "input" in declared or "input" in state["credentials"] or asks_secret((node.get("params") or {}).get("prompt"))
                        used = refs_after(flow, next_index, ctx, _load, state["path"])
                        r["input_required"] = used is None or "input" in used
                    if kind == "approval.request":
                        target, target_index = _next_high(nodes, i + 1, ctx)
                        if target is not None:
                            if not _key(target):
                                step_record.update({"status": "failed", "detail": "审批后的高危步骤缺少 idempotency_key，未执行"})
                                _emit_step(step_record)
                                return _fail(step_record["detail"])
                            result.approval = _binding(target, base_index + target_index)
                            step_record["approval"] = dict(result.approval)
                    step_record.update(r)
                    _emit_step(step_record)
                    _pause_at(next_index)
                    return _wait(r["detail"])
                # loop.forEach → 真迭代：对其后所有同级步骤逐项展开
                if kind == "loop.forEach":
                    params = node.get("params") or {}
                    items = coerce_list(params.get("list", []))
                    var = str(params.get("var") or "item")
                    body = nodes[i + 1:]
                    if not items:
                        step_record.update({"status": "succeeded",
                                            "detail": "循环列表为空·子步骤全部跳过"})
                        _emit_step(step_record)
                        return "succeeded"
                    if not body:
                        step_record.update({"status": "succeeded",
                                            "detail": f"循环 {len(items)} 项·但没有子步骤可展开"})
                        _emit_step(step_record)
                        return "succeeded"
                    step_record.update({"status": "succeeded",
                                        "detail": f"循环 {len(items)} 项·逐项展开其后 {len(body)} 个子步骤"})
                    _emit_step(step_record)
                    secrets, whole = state["hide"], params.get("list")
                    split = isinstance(whole, str) and hide.scrub(whole, secrets) != whole  # 一整串里带着凭据，拆出来的每一项都算
                    if var in secret:
                        _cover([hide.words(items)])  # 列表是前面某一步读出来的，那一步的说明里就有
                    for item in items:
                        sub_ctx = dict(ctx)
                        sub_ctx[var] = item
                        tainted = split or hide.scrub(item, secrets) != str(item)
                        st = _exec_nodes(body, sub_ctx, base_index + i + 1, {**(looped or {}), var: (item, items, tainted)})
                        if st == "succeeded":
                            continue
                        on_err = node.get("on_error", "abort")
                        if st in ("waiting", "stopped"):
                            return st
                        if on_err in ("abort", "wait_human"):
                            if on_err == "wait_human":
                                return _wait(f"循环内子步骤失败·等待人工处理：{result.error}")
                            return "failed"
                        # skip/retry → 继续下一项
                    return "succeeded"
                # ★ subprocess.call 真调用（2026-08-17 第二十四轮）：子流程复用——把另一个流程的步骤内联进来跑
                if kind == "subprocess.call":
                    again = back[0] if i == 0 and back else None  # 名字可能是上一步读出来的，续跑时已经没有了，按停下来时记的流程找
                    ref = again["flow"] if again else str((node.get("params") or {}).get("flow") or (node.get("params") or {}).get("name") or "").strip()
                    if not ref:
                        step_record.update({"status": "failed", "detail": "子流程没指明要调哪个流程（params.flow 填流程名）"})
                        _emit_step(step_record)
                        return _fail("子流程缺少目标")
                    if flow_loader is None:
                        step_record.update({"status": "failed", "detail": "当前环境没有流程加载器，子流程不可用"})
                        _emit_step(step_record)
                        return _fail("子流程不可用")
                    try:
                        sub = flow_loader(ref)
                    except Exception as e:  # noqa: BLE001 同名歧义 / 数据损坏：如实判这一步失败，绝不悄悄挑一条接着跑
                        step_record.update({"status": "failed", "detail": str(e)[:200]})
                        _emit_step(step_record)
                        return _fail(f"子流程无法确定：{ref}")
                    if not sub:
                        step_record.update({"status": "failed", "detail": f"找不到子流程「{ref}」"})
                        _emit_step(step_record)
                        return _fail(f"子流程不存在：{ref}")
                    sub_key = sub.get("id") or sub.get("name", "")
                    if sub_key in state["call_stack"]:
                        step_record.update({"status": "failed", "detail": f"子流程循环引用：{' → '.join(state['call_stack'] + [sub_key])}"})
                        _emit_step(step_record)
                        return _fail("子流程循环引用")
                    if len(state["call_stack"]) >= 4:
                        step_record.update({"status": "failed", "detail": "子流程嵌套超过 3 层（防失控）"})
                        _emit_step(step_record)
                        return _fail("子流程嵌套过深")
                    first = 0 if not again else back[1]["node"] if len(back) > 1 else resume_from
                    step_record.update({"status": "succeeded", "detail": f"回到子流程「{sub.get('name')}」，前 {first} 步已经做过，接着往下跑" if again else
                                        f"调用子流程「{sub.get('name')}」（{len(sub.get('steps') or [])} 步内联执行）"})
                    _emit_step(step_record)
                    state["call_stack"].append(sub_key)
                    state["flows"].append(sub)
                    state["path"].append({"node": base_index + i, "id": str(node.get("id") or ""), "flow": sub_key})
                    outer = state["credentials"], state["own"]
                    state["credentials"], state["own"] = outer[0] | _credential_names(sub), _users_own(sub, filled_by_user)
                    found = _with_lists(state["flows"], secret | _credential_names(sub), ctx) - secret
                    if found:  # 要调哪个子流程跑起来才知道，进来才认出它用到的凭据：从这里起照凭据记账，前面几步已经写下的补抹
                        secret.update(found)
                        result.found_secrets |= found
                        _count_secrets()
                        _cover([*plain.values(), *(hide.words(looped[n][1]) for n in found & set(looped or {}))])
                    sub_status = _exec_nodes((sub.get("steps") or [])[first:], ctx, first, looped, back[1:] if again else ())
                    state["credentials"], state["own"] = outer
                    state["call_stack"].pop()
                    state["flows"].pop()
                    state["path"].pop()
                    if sub_status in ("waiting", "stopped"):
                        return sub_status
                    if sub_status == "failed":
                        on_err = node.get("on_error", "abort")
                        if on_err == "wait_human":
                            return _wait(f"子流程「{sub.get('name')}」失败·等待人工处理")
                        if on_err in ("skip", "retry"):
                            continue
                        return _fail(f"子流程「{sub.get('name')}」失败")
                    continue
                # ★ condition.if 真判定（2026-08-17 第二十五轮）：条件守卫——满足才执行**下一步**、不满足跳过它。
                #   扁平 DSL 没有 end 标记，故语义钉死为「只守紧跟的一步」（比「守后面全部」可预期）。
                if kind == "condition.if":
                    p = node.get("params") or {}
                    actual = str(p.get("actual") if p.get("actual") not in (None, "") else ctx.get("last_output", ""))
                    check = str(p.get("check") or "contains")
                    value = str(p.get("value") or "")
                    if check == "contains":
                        ok = value in actual
                    elif check == "not_contains":
                        ok = value not in actual
                    elif check == "equals":
                        ok = actual.strip() == value.strip()
                    elif check == "not_empty":
                        ok = bool(actual.strip())
                    else:
                        ok = False
                    state["skip_next"] = not ok
                    step_record.update({"status": "succeeded",
                                        "detail": f"条件{'满足，执行下一步' if ok else '不满足，下一步跳过'}：实际「{hide.scrub(actual, state['hide'])[:40]}」{check}「{hide.scrub(value, state['hide'])[:30]}」"})
                    _emit_step(step_record)
                    continue
                # ★ loop.while 真循环（黑盒报告 BUG-15 复证·2026-08-20）：原先只打「控制流节点」标记
                #   假成功——DSL 白名单收、预览文案承诺「反复执行（带安全上限）」，运行时却一轮都不跑，
                #   是全 DSL 唯一没有真实现的 kind（断头路）。现在真按条件循环：
                #   · 条件判定与 condition.if 同一份口径（contains/not_contains/equals/not_empty），
                #     每轮跑完按最新 ${last_output} 重判（actual 给了固定值就按固定值）；
                #   · 三道护栏：迭代上限（默认 10 轮·写死顶 100）＋超时（默认 60 秒·写死顶 300）
                #     ＋全局 max_steps 闸（_exec_nodes 入口照常挡）——触顶如实入账，绝不静默空转；
                #   · 与 loop.forEach 同语义：吞掉其后所有同级步骤当循环体。
                if kind == "loop.while":
                    params = node.get("params") or {}
                    check = str(params.get("check") or "not_empty")
                    value = str(params.get("value") or "")
                    try:
                        max_iter = max(1, min(int(float(params.get("max_iterations", LOOP_WHILE_DEFAULT_ITER))),
                                              LOOP_WHILE_MAX_ITER))
                    except (TypeError, ValueError):
                        max_iter = LOOP_WHILE_DEFAULT_ITER
                    try:
                        while_timeout = max(1.0, min(float(params.get("timeout_seconds", LOOP_WHILE_DEFAULT_TIMEOUT_S)),
                                                     LOOP_WHILE_MAX_TIMEOUT_S))
                    except (TypeError, ValueError):
                        while_timeout = LOOP_WHILE_DEFAULT_TIMEOUT_S
                    body = nodes[i + 1:]

                    def _while_met():
                        actual = str(params.get("actual") if params.get("actual") not in (None, "")
                                     else ctx.get("last_output", ""))
                        if check == "contains":
                            return value in actual
                        if check == "not_contains":
                            return value not in actual
                        if check == "equals":
                            return actual.strip() == value.strip()
                        return bool(actual.strip())  # not_empty / 未知判定按 not_empty 口径

                    if not body:
                        step_record.update({"status": "succeeded",
                                            "detail": "循环（按条件）后面没有子步骤可执行——未进入循环"})
                        _emit_step(step_record)
                        return "succeeded"
                    t0 = time.monotonic()
                    it = 0
                    exit_note = ""
                    while it < max_iter and (time.monotonic() - t0) < while_timeout and _while_met():
                        it += 1
                        st = _exec_nodes(body, ctx, base_index + i + 1, looped)
                        if st == "stopped":
                            step_record.update({"status": "succeeded", "detail": f"循环（按条件）第 {it} 轮被紧急停止"})
                            _emit_step(step_record)
                            return "stopped"
                        if st == "waiting":
                            step_record.update({"status": "succeeded",
                                                "detail": f"循环（按条件）第 {it} 轮遇人工暂停"})
                            _emit_step(step_record)
                            return "waiting"
                        if st == "failed":
                            on_err = node.get("on_error", "abort")
                            if on_err == "wait_human":
                                return _wait(f"循环内子步骤失败·等待人工处理：{result.error}")
                            if on_err == "abort":
                                return "failed"
                            exit_note = f"第 {it} 轮子步骤失败·按失败策略（{on_err}）出循环"
                            break
                    if not exit_note:
                        if it >= max_iter and _while_met():
                            exit_note = f"已达安全上限 {max_iter} 轮·强制停循环（防失控死循环）"
                        elif (time.monotonic() - t0) >= while_timeout and _while_met():
                            exit_note = f"已跑满 {while_timeout:g} 秒·强制停循环（防失控死循环）"
                        elif it == 0:
                            exit_note = "条件一开始就不成立·子步骤未执行"
                        else:
                            exit_note = "条件不再成立·正常出循环"
                    step_record.update({"status": "succeeded",
                                        "detail": f"按条件循环执行 {it} 轮（上限 {max_iter} 轮 / {while_timeout:g} 秒）——{exit_note}"})
                    _emit_step(step_record)
                    return "succeeded"
                # 其余控制流节点（未来新增 loop./condition./subprocess. 标记的兜底）→ 如实标记，绝不假装执行
                if kind.startswith(("loop.", "condition.", "subprocess.")):
                    step_record["status"] = "succeeded"
                    step_record["detail"] = f"控制流节点 {kind}（子步骤展开由设计器配置）"
                    _emit_step(step_record)
                    continue
                with hide.during(state["hide"]):
                    r = _exec_builtin(node, ctx)  # 传真上下文（wait.condition 要轮询 ${last_output}）
                step_record.update(r)
                _emit_step(step_record)
                # 内置原语（等待/校验）的回执也进 ${last_output}——条件守卫常判它们的结果（真机测试揪出）；
                #   ${page_text} 只随真动作步更新：等待 / 校验冲不掉「最近一次页面文字」（2026-09-27 云端自检 F-20）
                state["last_output"] = str(r.get("detail", ""))
                ctx["last_output"] = state["last_output"]
                if r["status"] == "failed":
                    on_err = node.get("on_error", "abort")
                    if on_err == "wait_human":
                        return _wait(f"步骤失败等待人工处理：{step_record['detail']}")
                    if on_err in ("skip", "retry"):
                        # 校验失败但策略是跳过/重试 → 继续后面的步骤；失败如实记账，收尾整单绝不假成功
                        state["failed_steps"].append({"id": node.get("id", ""), "kind": kind, "detail": str(step_record["detail"])[:120]})
                        continue
                    return _fail(step_record["detail"])  # abort（默认）→ 整单失败
                continue

            # ── 映射到现有工具的动作 ──
            try:
                node_index = base_index + i
                cached = _cached_receipt(node)
                if cached is not None:
                    cached["reused"] = True
                    cached["detail"] = str(cached.get("detail") or "已完成（复用成功回执）") + "（复用成功回执，未重复执行）"
                    _full = cached.pop("output", None)
                    step_record.update(cached)
                    _emit_step(step_record)
                    state["last_output"] = str(_full if _full is not None else cached["detail"])
                    ctx["last_output"] = state["last_output"]
                    ctx["page_text"] = state["last_output"]
                    continue
                if _high(node) and _spot(node_index) not in state["approved"]:
                    if not _approval_matches(node, node_index):
                        if result.resumed and node_index == resume_from and state["path"] == inside and resume_approval:
                            step_record.update({"status": "failed", "detail": "审批与当前 Run、节点或幂等键不匹配，未执行"})
                            _emit_step(step_record)
                            return _fail(step_record["detail"])
                        return _wait_for_approval(step_record, node, node_index)
                    state["approved"].add(_spot(node_index))
                if kind == "ai.generate":
                    _ai_steps += 1  # 模型调用步数（真要执行才记·跳过/禁用不记）
                # 步间节奏（回放稳定三件套）：两个 desktop.* 动作紧挨着就先留一个空档再动手——
                # 真机连打会丢焦/丢键。只夹 desktop 步（browser/file 毫秒级动作不拖）；跳过/禁用步不算数。
                paced_note = ""
                is_desktop = kind.startswith("desktop.")
                if is_desktop and state.get("prev_desktop") and pacing_ms > 0:
                    time.sleep(pacing_ms / 1000.0)
                    paced_note = f"（步间节奏：动手前等了 {pacing_ms:g} 毫秒·防连打丢焦丢键）"
                state["prev_desktop"] = is_desktop  # 不管成败都记——上一个真动手的动作步就是它
                typed = _types_credential(raw, state["credentials"])
                r = _run_step(node, typed)
                if r["status"] == "failed" and not r.get("refused") and (node.get("on_error") or "retry") == "retry":
                    # 真重试 + 退避（2026-08-19 回放稳定三件套）：原先失败后 0.5s 就连打，
                    # 常常撞上同一个还没缓过来的状态——改为第 1 次重试前等 1 秒、第 2 次前等 2 秒；
                    # 等待节奏如实写进该步运行账（成败都写，绝不暗等）。
                    backoffs = [1.0, 2.0]
                    notes = []
                    for attempt, secs in enumerate(backoffs):
                        notes.append(f"第 {attempt + 1} 次重试前等 {secs:g} 秒")
                        if not _stopped():
                            time.sleep(secs)
                        if _stopped():
                            break             # 已经急停，绝不再重试
                        r2 = _run_step(node, typed)
                        r = r2
                        if r2.get("refused") or r2.get("status") != "failed":
                            if r2.get("status") == "succeeded":
                                hide.amend(r2, lambda text, _show: f"（重试第 {attempt + 2} 次成功·{'；'.join(notes)}）{text[:160]}")
                            break
                    else:
                        hide.amend(r, lambda text, _show: f"{text[:140]}（重试 2 次仍失败——{'；'.join(notes)}）")
                if paced_note:
                    # 步间节奏如实入账（重试改写过 detail，所以节奏注记放最后统一补）
                    hide.amend(r, lambda text, _show: (text[:170] + paced_note).strip())
                if r["status"] == "waiting":
                    result.approval = _binding(node, node_index)
                    _pause_at(node_index)
                    step_record.update(r)
                    step_record["approval"] = dict(result.approval)
                    _emit_step(step_record)
                    return _wait(step_record.get("detail") or "等待人工确认，动作尚未执行")
                if r["status"] == "succeeded" and _high(node):
                    try:
                        _save_receipt(node, r)
                    except Exception as exc:  # noqa: BLE001 动作已成功但回执未持久化，按未知结果转人工
                        r["status"] = "pending_check"
                        r.pop("shown", None)
                        r["detail"] = "动作已执行，但成功回执未能持久化（%s）；请人工核对，禁止自动重放" % str(exc)[:100]
                _full = r.pop("output", None)  # 整段回执：只交给下一步，不进步骤记录（记录照旧留前 200 字，运行账不膨胀）
                step_record.update(r)
                _emit_step(step_record)
                if r["status"] == "pending_check":
                    state["pending_steps"].append({"id": node.get("id", ""), "kind": kind})
                    result.unverified = len(state["pending_steps"])
                    if _high(node):
                        _pause_at(node_index + 1)
                        result.approval = None
                        return _wait("高危动作结果未知，请先人工核对；核对后续跑，绝不自动重放")
                state["last_output"] = str(_full if _full is not None else r.get("detail", ""))
                ctx["last_output"] = state["last_output"]
                ctx["page_text"] = state["last_output"]  # 浏览器/桌面步骤的回执文本即「页面内容」
                if r["status"] == "failed":
                    on_err = node.get("on_error", "retry")
                    if on_err == "abort":
                        return _fail(step_record["detail"])
                    if on_err == "wait_human":
                        return _wait(f"步骤失败等待人工处理：{step_record['detail']}")
                    # skip / 重试耗尽 → 失败如实记账、继续执行剩余步骤；收尾整单绝不假成功
                    state["failed_steps"].append({"id": node.get("id", ""), "kind": kind, "detail": str(step_record.get("detail", ""))[:120]})
            except Exception as e:
                if getattr(e, "process_restart_required", False):
                    raise
                step_record["status"] = "failed"
                step_record["detail"] = hide.scrub(e, state["hide"])[:200]
                _emit_step(step_record)
                return _fail(step_record["detail"])

        return "succeeded"

    all_steps = flow.get("steps") or []
    start = inside[0]["node"] if inside else resume_from  # 停在子流程里的，先回到调用它的那一步
    run_steps = all_steps[start:] if start > 0 else all_steps
    if start < 0 or start > len(all_steps):
        result.status = "failed"
        result.error = f"续跑位置越界（第 {start} 步超出流程共 {len(all_steps)} 步）"
        result.finished_at = int(time.time() * 1000)
        _restore_replay()  # 提前收工的出口也得还原豁免标记（三条早退路径全过这一处）
        _finalize()
        return result
    if start > 0 and start == len(all_steps):
        # 审批/输入恰是最后一步：续跑=没有剩余步骤 → 直接成功（如实·不假装跑了什么）
        result.status = "succeeded"
        result.finished_at = int(time.time() * 1000)
        _restore_replay()  # 提前收工的出口也得还原豁免标记（三条早退路径全过这一处）
        _finalize()
        return result
    # T163 开跑前先点一遍凭据（诚实收口）：脱敏把密码换成了 ${凭据变量}，没填就跑的话
    # substitute 的语义是「ctx 没有→原样保留」，会把字面串 ${密码} 当密码打进登录框、还报「成功」——
    # 那是静默跑错，比失败更糟。所以这里如实拦下并点名说清「缺哪个、去哪填」。
    # 只认流程声明了 type=credential 的变量：普通变量「没传就原样保留」的既有语义一个字不动。
    _missing = _missing_credentials(left if inside else run_steps, _flowvars, ctx)
    if _missing:
        result.status = "failed"
        result.error = ("这一趟没法跑：还缺凭据 " + "、".join(_missing)
                        + "——请先在填参卡里把它填上再跑（密码不落盘，每次跑都要填一次）。")
        result.finished_at = int(time.time() * 1000)
        _restore_replay()  # 提前收工的出口也得还原豁免标记（三条早退路径全过这一处）
        _finalize()
        return result
    if receipt_store is not None and not _stopped():      # 一步没跑就被停下的，断点还留着
        try:
            receipt_store.leave_breakpoint(result.flow_id)
        except Exception:  # noqa: BLE001 运行历史写不进，照常执行
            pass
    try:
        status = _exec_nodes(run_steps, ctx, start, None, inside)
    finally:
        _restore_replay()
    _why = _stopped()
    if _why and result.status in ("running", "failed") and (state["failed_steps"] or status == "failed"):
        result.status, result.error = "stopped", _why[:300]      # 最后一步正好被急停打断：是「被停止」，不是「失败」
    if result.status == "running":
        # 整单诚实收口：有步骤失败（即便按 skip/retry 跑完了全程）也绝不报「成功」——
        # 用户 2026-08-16 真机「全是错误」实锤：步骤 failed 而整单 succeeded。
        if state["failed_steps"] or status == "failed":
            first = state["failed_steps"][0] if state["failed_steps"] else {"kind": "?", "id": "", "detail": ""}
            result.status = "failed"
            result.error = (f"共 {max(len(state['failed_steps']), 1)} 个步骤失败（已按失败策略跑完剩余步骤）——"
                            f"首个失败：{first.get('kind')} {first.get('id')}：{first.get('detail')}")
        else:
            result.status = "succeeded"
            result.unverified = len(state["pending_steps"])  # 有未核实步如实录（面板显示「完成·N 待核对」，不冒充全核实）
    if result.status == "waiting":
        result.paused_node_index = state.get("paused_at_node")
        result.resume_vars = dict(variables or {})
        if result.steps and result.steps[-1].get("kind") == "input.request":
            # 新问题不能拿上个问题的答案兜底，即便是密文也不用再留。
            result.resume_vars.pop("input", None)
            result.lost_secrets.discard("input")
        result.unverified = len(state["pending_steps"])
    result.finished_at = int(time.time() * 1000)
    _finalize()
    return result
