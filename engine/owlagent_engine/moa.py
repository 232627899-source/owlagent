# -*- coding: utf-8 -*-
"""多模型会诊（MoA）与循环深度思考——2026-08-22 从 tools.py 等价拆出（升级方案 4.10 热点下降第一块）：
整块平移、逻辑逐字节未动；tools.py 在原位置以 from .moa import ... 原样再导出，调用方与既有门禁零改动。
进度播报经 _task_status 包装延迟转调 tools._task_status（tools 顶层导入本模块，运行期 tools 必已加载完毕，无环形导入）。
"""
import re
import time

from .execution_state import parallel_indexed, process_restart_required
from .prompt import VERIFY_TRUTH_CLAUSE


def _task_status(text):
    """进度播报延迟转调 tools._task_status（避免顶层环形导入）。"""
    from . import tools as _t

    _t._task_status(text)


# ── 多模型会诊（MoA·Mixture-of-Agents·多轮交叉研讨）──────────────────────────────────
# 开发文档 §四·工具集第 143 行「委派/多智能体…多模型混合（MoA）——同一问题分发给多个模型再聚合答案」的落地，
# 并按《多模型协作模式需求与开发文档》升级为**两阶段·可多轮**：①参考阶段——把同一问题**并行**分发给用户配置的
#   多个**不同**对话模型，各自独立发散作答；②研讨阶段——各模型**互看（匿名的）同行观点**后再打磨自己的回答，
#   如此可迭代若干轮（越多轮越深、也越慢越费，故有上限）；③汇总阶段——由汇总模型识别共识/分歧、说明取舍、
#   **以用户目标为最高优先**给出最终答案。遵通用登记约束（篇06）：单模型超时 + 会诊模型数上限 + 轮数上限
#   （均有界·防慢防费额度）+ 回灌输出上限（run_tool max_out）。并发沿用 digest map-reduce 同一范式
#   （ThreadPoolExecutor；cli._emit 已加锁，多路进度播报不会交错）。纯咨询、**无副作用**（只调模型、不改任何持久
#   状态）；工具只由汇总/主流程发起，参考与研讨阶段绝不触发外部工具（开发文档 §四点五「工具调用入口集中在汇总」）。
#   铁律＝绝不编造：全部没答上就如实说、研讨失败退回上一版原答（绝不丢掉一家的声音）、聚合失败退回逐模型原答、
#   只配 1 个模型就照实讲「需≥2」而不拿单模型冒充会诊。
MOA_MAX_MODELS = 4            # 最多同时会诊几个模型：有界（正常 2~4 家足够交叉验证；再多既慢又费额度）
MOA_PER_MODEL_TIMEOUT = 600  # 单模型作答/研讨/聚合的超时（秒）：并行发出→单轮总耗时≈最慢那家，绝不无限等。给到 600s＝复杂任务本就想得久、叠加循环深度思考后每轮更长（用户 2026-07-04：150s 太短易超时）
MOA_MAX_ROUNDS = 2           # 交叉研讨的最大轮数（有界·防慢防费额度）：0=只并行作答一次；越多轮越深、也越慢越费
MOA_DEFAULT_ROUNDS = 1       # 缺省研讨轮数：默认在独立作答后再互看观点打磨一轮（更周全；追求速度可显式传 rounds=0）
MOA_PANEL_CHARS = 2400       # 汇总/研讨时每条回答喂进模型的**内部材料**长度上限：个别模型长篇大论也不撑爆上下文、不拖慢不费额度（需求八·长度控制）
MOA_PEER_CHARS = 1600        # 研讨时给同行看的每条观点长度上限（同上·同行观点是参考，够用即可，比自审材料更紧）
_CN_NUM = "一二三四五六七八九十"  # 研讨阶段把同行观点匿名编号（专家一/二/…）用
# ── 循环深度思考（专家模式）常数 ──
# 我们接的是各家 API 大模型，改不了它内部权重去训一个"循环深度变换器"（开放项目那种研究原型），
# 于是把"循环深度"落在**编排层**：模型先答一版 → 回头一轮轮自我审视、找疏漏、给修订版 → 收敛就停（自适应停止）。
# 每一轮都是真实的一次模型调用（绝不作假），故必须有界——防慢、防费额度。
DEEP_MAX_ITERS = 3        # 单模型循环深度思考的最大轮数（有界）：1=只答一版；实测多在第 2 轮附近收敛，给到 3 留余量
DEEP_ITERS_IN_MOA = 2     # 会诊 + 循环深度思考叠加时，参考阶段每个模型各自深度思考的轮数（比单模型略省，因后面还有交叉研讨 + 汇总）
MOA_ANSWER_SYS = (
    "你是被独立咨询的一位专家。请**独立、深入**地回答下面这个问题："
    "先给出你明确的判断/结论，再说清关键依据或推理过程，并主动点出**风险、前提或你不确定之处**；"
    "若有更优的替代方案也一并提出。实事求是，不确定就说不确定，不要客套、不要复述题目。"
)
MOA_DELIBERATE_SYS = (
    "这是一次多位专家的协作研讨。你此前已对同一个问题给过一版回答，现在给你看其他几位专家（匿名）的观点。"
    "请你**认真吸收其中合理之处、正视彼此的分歧**，在此基础上给出一版**更周全、更有依据**的回答："
    "认同的就采纳并说明为何认同；不认同的就摆出理由、绝不盲从附和；自己原先漏掉的角度就补上；仍不确定的照实讲。"
    "目标是把结论打磨得更稳、更可执行，而不是简单迎合、也不是固执己见。"
    "直接给出你**修订后的完整回答**（不要只说改了哪里），不要复述题目、不要客套。"
)
MOA_SYNTH_SYS = (
    "下面给你**用户的原始问题**，以及多个大模型针对该问题各自给出的回答（可能已经过多轮相互研讨）。"
    "请你作为汇总方，**紧扣用户的原始问题**，客观地综合各模型的回答，输出三部分："
    "①【共识】各方**都认可**的结论——即各方观点的**交集**，可放心采纳；"
    "②【分歧】各方观点的**并集去掉交集**的那部分——**不只是**说法直接互相矛盾的地方，**也包括只有部分模型提到、"
    "并非全体共有**的独有角度 / 少数派观点 / 被单独点出的风险或前提。请逐条摆出：哪些点各方直接冲突（分别说清各方怎么看、"
    "分歧的根源），哪些是某一两家独有而其他家没提到的；**绝不因为多数趋同就把少数派或独有观点悄悄抹掉**，"
    "并对每处分歧**给出你的取舍判断和理由**；"
    "③【综合建议】你权衡各方后给用户的最终答案与可执行建议——**始终以用户的实际目标为最高优先**。"
    "若某专家附了「研讨前的独立初判」，说明它研讨后改了口径——请留意这种前后变化，"
    "**主动甄别其中被保留的真实分歧、以及可能在相互趋同中被弱化或丢掉的风险和少数派观点**，"
    "绝不因为各家答案趋于一致，就默认没有分歧、忽略早期暴露的风险。"
    "务必忠于各方原意、不偏袒任一家、不编造没人提到的内容；某一方明显跑题或出错可以指出并说明。"
    "\n最后，在【综合建议】之后，再给用户一条"
    + VERIFY_TRUTH_CLAUSE
)
# 循环深度思考·两段系统提示（编排层实现："深入作答" + "回头审视上一版再给修订"）
DEEP_THINK_ANSWER_SYS = (
    "请对下面这个问题做一次**深入、透彻**的思考后作答：先在心里理清关键概念、可能的思路与陷阱，"
    "再给出**结构清晰、有依据、可执行**的完整回答；主动点出关键前提、风险和你不确定之处，不确定就说不确定。"
    "只给最终回答本身，不要复述题目、不要客套、不要暴露思考的中间步骤。"
    "\n最后，在完整回答之后，再给用户一条"
    + VERIFY_TRUTH_CLAUSE
)
DEEP_THINK_REFINE_SYS = (
    "这是一次「循环深度思考」：你此前已对同一个问题给过一版回答，现在请你**回头审视上一版**，"
    "认真找出其中的疏漏、错误、含糊、没考虑到的情形，或可以更周全、更优的地方，然后给出**修订后的完整回答**。"
    "确有改进就直接给出改进后的**完整答案**（不要只说改了哪里、也不要只给增量）；"
    "如果反复检查后确认上一版已经足够好、没有需要修改的地方，就**只回复四个字：无需修改**。"
    "不要复述题目、不要客套、不要暴露中间思考过程。"
    "\n你给出的修订版**完整回答**，最后同样要保留那条「验证真实性的方法」——即让用户能自行核实本次关键结论真伪的具体办法；"
    "若确认无需修改，仍只回「无需修改」四个字即可（上一版已带该方法、予以保留）。"
)


def _moa_distinct_providers(providers, limit=MOA_MAX_MODELS):
    """从对话模型回退链里挑出**互不相同**的模型（按 model+baseURL 去重、保序）。
    回退链常是 [主, 备1, 备2…]，各家可能是不同厂商/型号——正是会诊要并列咨询的对象；同一模型重复出现只留一个
    （绝不拿同一个模型冒充两家充数）。缺 model 名的条目跳过（连是哪个模型都标不出、并列咨询没意义）。
    limit＝取多少个的上限：缺省 MOA_MAX_MODELS（用于「没显式选、自动退回对话模型回退链」的兜底场景，防越取越慢越费额度）；
    传 limit=None 则**用户勾几个就用几个、绝不截断**——用户在专家面板里显式勾选的模型是明确意图，
    绝不能偷偷只取前几个（用户 2026-07-04：明明勾了 5 个却只会诊 4 个＝把用户的显式选择悄悄截断，必须尊重全选）。"""
    seen, picked = set(), []
    for p in providers or []:
        if not isinstance(p, dict):
            continue
        model = (p.get("model") or "").strip()
        if not model:
            continue
        key = (model, (p.get("baseURL") or "").strip())
        if key in seen:
            continue
        seen.add(key)
        picked.append(p)
        if limit is not None and len(picked) >= limit:
            break
    return picked


def _cn_num(n):
    """1→一、2→二…（超出十就退成阿拉伯数字）。研讨阶段给同行观点做匿名编号用。"""
    return _CN_NUM[n - 1] if 1 <= n <= len(_CN_NUM) else str(n)


def _moa_map(indices, fn, on_done=None, errors=None):
    """普通单模型失败按项降级；致命超时共享 Run 代际并原样穿透。"""
    return parallel_indexed(indices, fn, on_done=on_done, errors=errors)


def _moa_fail_reason(exc):
    """把参考阶段某模型的异常归成一句**干净、分类**的原因（需求九「可记录异常、不向用户暴露杂乱错误」）：
    只认「超时 / 额度或限流 / 网络 / 其他」四大类，绝不把原始堆栈或杂乱报文糊给用户，
    也绝不假装能分辨「内容拒绝」这种从异常里根本看不出的细分——看不准就老实归到「调用失败」。"""
    s = f"{type(exc).__name__}: {exc}".lower()
    if "timeout" in s or "timed out" in s:
        return "请求超时"
    if any(k in s for k in ("429", "rate limit", "ratelimit", "too many", "quota", "insufficient", "余额", "配额", "限流")):
        return "额度或限流"
    if any(k in s for k in ("connection", "socket", "network", "resolve", "unreachable", "ssl", "refused", "reset", "gaierror", "getaddrinfo", "dns")):
        return "网络异常"
    return "调用失败"


def _moa_missed_note(total, live, errors, labels):
    """把参考阶段「没能参与」的模型（抛错的 / 返回空的）如实、分类地列成一句给用户看
    （需求九·失败降级要「可记录异常、继续用可用意见作答」；§四点四「对空结果/超时/异常分类记录」）——
    绝不再像以前那样把掉队的模型悄悄抹掉、只字不提。全部参与→空串。"""
    missed = [i for i in range(total) if i not in live]
    if not missed:
        return ""
    parts = [f"{labels[i]}（{_moa_fail_reason(errors[i]) if i in errors else '未给出有效回答'}）" for i in missed]
    return f"另有 {len(missed)} 个模型未能参与：{'、'.join(parts)}"


def _moa_budget(base, n_models, model_name=""):
    """动态材料预算（chat-core-12·2026-09-12 审查发现：硬裁 2400/1600 把长答案尾部的分歧与风险裁没）：
    地板恒为 base（绝不比旧版更紧、零回归）；认出汇总/研讨所用模型的上下文窗口时放宽到 win/(家数×4)、上限 8000 字。
    用户面板看到的「各模型原始回答」不经裁剪（透明），这里只放宽喂模型的内部材料。"""
    from . import agentcompress
    win = agentcompress._guess_window(model_name)
    if not win or n_models < 1:
        return base
    return max(base, min(win // (n_models * 4), 8000))


def _moa_clip(text, budget):
    """把一段文字裁到 budget 字以内、末尾如实标注节选——只用在**喂给模型的内部材料**上（研讨给同行看的、
    汇总喂给汇总模型的），防个别模型长篇大论把上下文撑爆 / 拖慢 / 费额度（需求八·长度控制）。
    用户最终看到的「各模型原始回答」不经此裁剪（另有 run_tool 回灌上限兜底），保证透明。
    budget<=0 或未超长 → 原样返回。"""
    text = text or ""
    if budget and budget > 0 and len(text) > budget:
        return text[:budget].rstrip() + f"……（此处节选，原文约 {len(text)} 字）"
    return text


def _moa_peer_panel(answers, live, self_i, budget=0):
    """把除自己外、其余已作答同行的回答**匿名编号**（专家一/二/…）拼成一段，供本模型在研讨轮里参考。
    匿名是刻意的：只对观点本身较真，不因『这是某某大牌模型』而盲从或轻慢（开发文档 §四点五「参考任务彼此隔离」）。
    budget>0 时每条同行观点裁到 budget 字（需求八·长度控制），0＝不裁。
    没有可参考的同行（都空）→ 返回空串，上层据此保留原答、不空跑一轮。"""
    peers = [answers[j] for j in live if j != self_i and answers[j]]
    return "\n\n".join(f"【专家{_cn_num(k + 1)}的观点】\n{_moa_clip(txt, budget)}" for k, txt in enumerate(peers))


def _moa_same_gist(a, b):
    """两段文字去掉所有空白后是否一致——用来确定性判断某模型研讨后是否**实质改了口径**（离线、不联网、不调模型）。
    只做「有没有变」这种粗判：完全没动（含研讨失败退回原答）→ True；改了措辞/结论 → False。"""
    return "".join((a or "").split()) == "".join((b or "").split())


def _moa_evolution_note(first, final, budget):
    """研讨会让各模型互相看齐，可能「过早收敛」（开发文档 §三点一），把有价值的少数派分歧/风险悄悄磨平。
    当某模型研讨后**实质改了口径**时，回一段它「研讨前的独立初判」（压缩到 budget 字）随汇总材料给汇总模型，
    让汇总方能甄别哪些分歧/风险是在趋同中被弱化、由它最终裁决是否采纳（落实 §二「参考发散→汇总收敛」的分工）。
    没实质变化（或首答为空）→ 返回空串：不给汇总添噪、不占长度。"""
    first = (first or "").strip()
    if not first or _moa_same_gist(first, final):
        return ""
    return f"（该专家研讨前的独立初判：{_moa_clip(first, budget)}）"


def _moa_clamp_rounds(raw):
    """把调用方给的研讨轮数规整到 [0, MOA_MAX_ROUNDS]：缺省 / 空 / 非法 → MOA_DEFAULT_ROUNDS。
    0＝只并行独立作答一次就综合（最快）；1＝默认，作答后再互看观点打磨一轮（更周全）；更多轮更深但更慢更费，故有上限。"""
    if raw is None or raw == "":
        return MOA_DEFAULT_ROUNDS
    try:
        n = int(raw)
    except (TypeError, ValueError):
        return MOA_DEFAULT_ROUNDS
    return max(0, min(MOA_MAX_ROUNDS, n))


def _deep_no_change(text):
    """判断某轮「循环深度审视」是否明确表示"无需修改"（离线·不调模型），用于自适应停止：
    模型回"无需修改/无需改动/没有问题…"这类**很短的确认句** → 视作已收敛、提前停，绝不空转白费额度；
    只认 ≤40 字的短句，防误伤正常的长回答（正常修订答案不会这么短）。"""
    t = (text or "").strip()
    if not t or len(t) > 40:
        return False
    return bool(re.match(
        r"^(无需修改|无需改动|无须修改|无须改动|无需更正|无需修正|无改动|无须调整|无需调整|"
        r"没有(需要)?(修改|改动|问题)|不需要(修改|改动|调整)|保持不变|维持原答)",
        t))


def _deep_think(provider, question, max_iters, on_step=None):
    """单模型「循环深度思考」（在编排层落实循环深度思想）：先深入作答一版，再回头一轮轮审视上一版、找疏漏/错误/更优解并
    给出修订后的完整答案，直到"无需修改" / 与上一版实质一致（自适应停止）/ 达到上限。返回 (最终答案, 实际思考轮数)。
    每一轮都是真实的一次模型调用（绝不作假），故有界（cap≤DEEP_MAX_ITERS）。纯调模型、无副作用：
    首答就失败 → 返回 ("", 0) 交上层如实处理；某轮修订失败/为空 → 保留上一版稳答、提前停，绝不编造。"""
    from . import digest as _digest
    cap = max(1, min(int(max_iters or 1), DEEP_MAX_ITERS))
    try:
        answer = (_digest._complete(provider, DEEP_THINK_ANSWER_SYS, question, MOA_PER_MODEL_TIMEOUT) or "").strip()
    except _digest.FatalModelTimeout:
        raise
    except Exception:  # noqa: BLE001 首答失败：如实交上层（单模型→退普通作答；会诊参考→记作未参与）
        return "", 0
    if not answer:
        return "", 0
    iters = 1
    if on_step:
        on_step(1, cap)
    for r in range(2, cap + 1):
        refine_user = f"【原始问题】\n{question}\n\n【上一版回答】\n{_moa_clip(answer, _moa_budget(MOA_PANEL_CHARS, 1, (provider or {}).get('model', '')))}"
        try:
            refined = (_digest._complete(provider, DEEP_THINK_REFINE_SYS, refine_user, MOA_PER_MODEL_TIMEOUT) or "").strip()
        except _digest.FatalModelTimeout:
            raise
        except Exception:  # noqa: BLE001 某轮审视失败 → 保留上一版稳答、提前停（绝不丢掉已得的好答案）
            break
        if not refined or _deep_no_change(refined) or _moa_same_gist(answer, refined):
            break  # 明确无需改动 / 实质没变 → 已收敛，自适应停止
        answer = refined
        iters = r
        if on_step:
            on_step(r, cap)
    return answer, iters


def _moa_consult(providers, question, rounds, deep_iters=1, synth_provider=None):
    """多模型会诊核心（被 tool_consult_models 与专家模式共用·DRY）。providers＝已去重的多个模型（调用方须保证 ≥2），
    question＝会诊问题（非空），rounds＝已规整的交叉研讨轮数。deep_iters>1 时，①参考阶段每个模型先各自「循环深度思考」
    deep_iters 轮再拿出答案（会诊 + 循环深度思考叠加）。synth_provider＝指定的「汇总模型」（默认 None → 用主模型汇总）。
    返回 dict：
      text     ＝面向用户的完整字符串（deep_iters=1 且 synth_provider=None 时与旧 tool_consult_models 逐字节一致，供工具/展示复用）；
      synth    ＝汇总模型综合出的「共识/分歧/综合建议」正文（失败为 ""）；
      panel    ＝各模型（研讨后）回答的展示面板（供注入/兜底）；
      single   ＝是否只有一个模型答上来；empty＝是否全体没答上；
      labels_ok＝答上来的模型名列表；missed_note＝掉队模型及原因；synth_label＝实际汇总的模型名。"""
    import time
    from . import digest as _digest

    t0 = time.time()  # 计时：结束时如实告知本次会诊耗时（需求十·让用户感知等待原因）
    total = len(providers)
    labels = [(p.get("model") or f"模型{i + 1}") for i, p in enumerate(providers)]
    deep = bool(deep_iters and deep_iters > 1)

    # ① 参考阶段：把同一问题并行发给各模型，各自独立发散作答（deep 时每个模型先各自循环深度思考若干轮再拿出答案）。
    #    ref_errs 记下掉队模型的异常，稍后如实分类披露（需求九）。
    ref_errs = {}
    # 进度播报的措辞刻意「持续强调并行」（用户 2026-07-04：会诊其实是全并发的，但他"感觉一个一个来"）——
    #   根因＝状态行是逐条替换显示的，若每条只写「『X』已作答（k/n）」，那个 k/n 计数看着就像"在处理第 k 个"、像排队。
    #   故每一条状态都写成「N 个模型正并行作答中，已答复 k/n」：无论用户瞥见哪一条，"并行/同时"都是主印象、k/n 只是"已完成几家"。
    if deep:
        _task_status(f"多模型会诊·循环深度思考：{total} 个模型（{'、'.join(labels)}）正并行各自深度思考后作答，请稍候…")
        r1 = _moa_map(
            range(total),
            lambda i: _deep_think(providers[i], question, deep_iters)[0],
            lambda i, k, n: _task_status(f"多模型会诊：{n} 个模型正并行深度思考中，已作答 {k}/{n}（刚回复：{labels[i]}）…"),
            errors=ref_errs,
        )
    else:
        _task_status(f"多模型会诊：已把问题同时发给 {total} 个模型（{'、'.join(labels)}），正并行独立作答，请稍候…")
        r1 = _moa_map(
            range(total),
            lambda i: _digest._complete(providers[i], MOA_ANSWER_SYS, question, MOA_PER_MODEL_TIMEOUT),
            lambda i, k, n: _task_status(f"多模型会诊：{n} 个模型正并行作答中，已答复 {k}/{n}（刚回复：{labels[i]}）…"),
            errors=ref_errs,
        )
    answers = [(r1.get(i) or "").strip() for i in range(total)]

    live = [i for i in range(total) if answers[i]]
    if not live:
        allmiss = _moa_missed_note(total, live, ref_errs, labels)  # 全掉队也如实分类列因（需求九），方便判断该重试还是换配置
        text = "这次几个模型都没答上来（可能是网络或额度问题），稍后再试，或先用单个模型直接回答。" + (f"（{allmiss}）" if allmiss else "")
        return {"text": text, "synth": "", "panel": "", "single": False, "empty": True,
                "labels_ok": [], "missed_note": allmiss, "synth_label": ""}
    if len(live) < 2:
        i = live[0]
        miss = _moa_missed_note(total, live, ref_errs, labels)  # 如实说另几家为什么没上，而不是笼统一句「其余没响应」
        tail = f"；{miss}" if miss else "，其余暂时没响应"
        text = f"（多模型会诊：只有「{labels[i]}」这一个模型答上来了{tail}，以下是它的回答）\n\n{answers[i]}"
        return {"text": text, "synth": "", "panel": answers[i], "single": True, "empty": False,
                "labels_ok": [labels[i]], "missed_note": miss, "synth_label": ""}

    # 留存参考阶段的**独立首答**（研讨开始前定格）：研讨会让各模型互相看齐、可能「过早收敛」（§三点一），
    # 把有价值的少数派分歧/风险悄悄磨平；汇总时据此把"改了口径的模型的研讨前初判"一并交给汇总模型甄别，
    # 由汇总方最终裁决是否采纳（落实 §二「参考发散→汇总收敛」的分工），绝不让发散阶段的声音在趋同中被无声抹掉。
    first_answers = list(answers)

    # ② 研讨阶段：各模型互看（匿名的）同行观点后再打磨自己的回答，可迭代若干轮。
    #    每轮都基于「本轮开始时」的答案快照（所有人先看齐上一版、再各自更新），研讨失败/空退回上一版——绝不丢掉一家的声音。
    for r in range(rounds):
        _task_status(f"多模型会诊：第 {r + 1}/{rounds} 轮交叉研讨——{len(live)} 个模型并行互看观点后各自打磨…")
        snapshot = list(answers)  # 定格本轮起点，避免边写边读互相串味

        def _refine(i, _snap=snapshot):
            peer = _moa_peer_panel(_snap, live, i, _moa_budget(MOA_PEER_CHARS, len(live), (providers[i] or {}).get("model", "")))  # 同行观点有界（需求八·chat-core-12 起按窗口放宽）
            if not peer:  # 没有可参考的同行观点 → 保留原答，不空跑
                return _snap[i]
            own = _moa_clip(_snap[i], _moa_budget(MOA_PANEL_CHARS, len(live), (providers[i] or {}).get("model", "")))  # 自己上一版也有界（chat-core-12 起按窗口放宽）
            delib_user = f"【原始问题】\n{question}\n\n【你上一版的回答】\n{own}\n\n【其他专家的观点】\n{peer}"
            return _digest._complete(providers[i], MOA_DELIBERATE_SYS, delib_user, MOA_PER_MODEL_TIMEOUT)

        res = _moa_map(
            live, _refine,
            lambda i, k, n: _task_status(f"多模型会诊：第 {r + 1}/{rounds} 轮研讨中，{n} 个模型并行打磨，已完成 {k}/{n}（刚完成：{labels[i]}）…"),
        )
        for i in live:
            refined = (res.get(i) or "").strip()
            if refined:  # 研讨得到新版才更新；空/失败保留上一版（绝不把一家的声音抹没）
                answers[i] = refined

    # ③ 汇总阶段：由汇总模型**紧扣用户原始问题**综合成「共识/分歧/综合建议」；失败则退回逐模型原答（绝不空手、绝不编造）。
    deliberated = rounds > 0
    ok = [(labels[i], answers[i]) for i in live]
    display_panel = "\n\n".join(f"【{name} 的回答】\n{txt}" for name, txt in ok)  # 给用户看·完整透明（不裁·只给结论不掺过程）

    # 汇总模型先定（原来在拼装之后才定，晚绑定来不及给 _synth_entry 用）——chat-core-12：预算按它的窗口放宽
    synth_prov = synth_provider if (isinstance(synth_provider, dict) and (synth_provider.get("model") or "").strip()) else providers[live[0]]

    def _synth_entry(i):
        # 喂汇总模型·逐条有界（需求八·chat-core-12 起按汇总模型窗口放宽）；研讨改了口径的，附一段"研讨前独立初判"，防「过早收敛」把少数派分歧/风险磨平（§三点一/步骤五）
        body = _moa_clip(answers[i], _moa_budget(MOA_PANEL_CHARS, len(live), (synth_prov or {}).get("model", "")))
        note = _moa_evolution_note(first_answers[i], answers[i], _moa_budget(MOA_PEER_CHARS, len(live), (synth_prov or {}).get("model", ""))) if deliberated else ""
        return f"【{labels[i]} 的回答】\n{body}" + (f"\n{note}" if note else "")

    synth_panel = "\n\n".join(_synth_entry(i) for i in live)
    elapsed = max(0, int(time.time() - t0))
    missed_note = _moa_missed_note(total, live, ref_errs, labels)  # 如实披露掉队的模型及原因，绝不悄悄抹掉（需求九）
    head = (
        f"（多模型会诊·{len(ok)} 个模型独立作答"
        + (f"、并经 {rounds} 轮交叉研讨" if deliberated else "")
        + f"，约耗时 {elapsed} 秒：{'、'.join(name for name, _ in ok)}"
        + (f"；{missed_note}" if missed_note else "")
        + "）\n\n"
    )
    raw_label = "各模型经交叉研讨后的回答" if deliberated else "各模型原始回答"
    # 汇总模型必须看到用户的原始问题，才能真正「以用户目标为最高优先」（开发文档 §四点二·汇总层输入含会话上下文）。
    synth_user = f"【用户的原始问题】\n{question}\n\n【各模型对该问题的回答】\n{synth_panel}"
    synth_label = (synth_prov.get("model") or "主模型")
    # 汇总是单模型一次性综合所有回答、常是整场里最慢的一步；参考/研讨阶段都逐档报了进度，这步若静默，
    #   状态行会在「研讨完成」后一直定格、让用户以为卡住了（同 #416 长思考"别对着转圈干等"·同类一起修）。
    #   故进汇总前先播报一条「正在综合」。注意：只有到这一步（live≥2、真要综合）才发，单模型/全掉队已提前 return，不会谎报。
    _task_status(f"多模型会诊：{len(ok)} 个模型已作答，正由「{synth_label}」综合各方观点、提炼共识与分歧，请稍候…")
    try:
        synth = (_digest._complete(synth_prov, MOA_SYNTH_SYS, synth_user, MOA_PER_MODEL_TIMEOUT) or "").strip()
    except Exception as exc:  # noqa: BLE001 普通汇总失败保留原答；致命重启信号不得降级
        if process_restart_required(exc):
            raise
        synth = ""
    if synth:
        text = head + synth + f"\n\n———— {raw_label} ————\n\n" + display_panel
    else:
        text = head + f"（未能自动综合，以下是{raw_label}，供你对照参考）\n\n" + display_panel
    return {"text": text, "synth": synth, "panel": display_panel, "single": False, "empty": False,
            "labels_ok": [n for n, _ in ok], "missed_note": missed_note, "synth_label": synth_label}
