# -*- coding: utf-8 -*-
"""主循环·回合到顶「自动再起一轮」族（T126·2026-09-05·第八族）。

病根：MAX_ITERS 到顶时，各条循环一律「最后一轮不给工具」逼模型收尾——长任务（抓 177 个视频、整站扒页、
117 家名单）本来还差一大截，却因为步数用完被迫写一份「阶段性说明」交差。

现在：到顶不收摊，**带着「本回合已完成清单」自动接上新一回合**（清单＝T111 agentturn 的工作记录 +
当前采集仓进度），模型据此从「还没做的部分」往下做、绝不从头重扫。续轮次数可配（OWLAGENT_AUTO_ROUNDS，
默认 3）；**续满之后仍然走「最后一轮不给工具」那条老兜底**——绝不冷停、绝不空气泡（铁律 0）。

★ 为什么单独成族而不堆进 agent.py：agent.py 是热点文件、有封顶棘轮门禁，本族是一撮自洽的判据与文案，
  正合「按功能域拆族」的既定做法；agent.py 只留三处 3 行接线 + allow_tools 判据改字。
"""
import os

AUTO_ROUNDS_DEFAULT = 3
ROUND_STATUS = "这一回合的步数用完了，已带着「本回合已完成清单」自动接上新一回合继续做（做完的步骤不会重跑）…"
_RECAP_HEAD = (
    "【回合到顶·系统已自动接上第 %d 个新回合】（不是换人、不是重来。下面每一步**本次都已经成功做完了**，"
    "请勿重复调用；**绝不从第 1 条从头重扫**——直接从「还没做的部分」接着往下做，做完按用户原始要求收尾。）"
)


def rounds_cap() -> int:
    """自动续轮次数：默认 3；显式设 0 ＝ 一轮不续（行为逐字节回到 T126 之前）。

    ★只夹下界、不夹上界（与 agentdraft._auto_batch_cap 同款纪律）：超长任务要更多轮时能往上放，
      绝不允许一个内置上限把「把活干完」的能力夹死。填了垃圾＝当没填，退默认。"""
    raw = (os.environ.get("OWLAGENT_AUTO_ROUNDS") or "").strip()
    if not raw:
        return AUTO_ROUNDS_DEFAULT
    try:
        return max(0, int(raw))
    except Exception:  # noqa: BLE001 绝不因为一个环境变量写歪就把长任务砍短
        return AUTO_ROUNDS_DEFAULT


def iters_total(max_iters: int) -> int:
    """各条循环共用的总步数：MAX_ITERS ×（1 + 续轮数）。续轮数 0 → 等于 MAX_ITERS（零回归的关键闸）。"""
    return int(max_iters) * (1 + rounds_cap())


def harvest_recap() -> str:
    """当前采集仓进度一行（没有活动采集任务就回空串）。"""
    from . import tools as _t

    a = getattr(_t, "_HARVEST_ACTIVE", None) or {}
    task = (a.get("task") or "").strip()
    if not task:
        return ""
    return ("\n【当前采集仓】「%s」：累计 %s 条 / 约 %s 字（已落盘、断了不丢）；上次记录的进度：%s。"
            "续抓前先 harvest status 看断点，从断点接着 append。"
            % (task, a.get("lines") or 0, a.get("chars") or 0, (a.get("note") or "（无）")))


def recap_text(round_no: int) -> str:
    """新一回合的首条用户消息：已完成清单（复用 T111 那一份真源）+ 采集仓进度。"""
    from . import agentturn

    if agentturn.all_tools_succeeded():
        body = agentturn.work_log_text(head=_RECAP_HEAD % int(round_no))
    else:
        body = agentturn.work_log_text(head=(
            "【回合到顶·系统已自动接上第 %d 个新回合】（不是换人、不是重来。下面仅标「成功」的步骤可沿用原回执；"
            "「未成功」步骤仍需重做或换法，绝不当作已经完成。）" % int(round_no)))
    if not body:  # 极端：一轮跑满都没成功调过工具 → 仍给一句明确的续做指令，绝不注入空消息
        body = _RECAP_HEAD % int(round_no) + "\n（本回合没有已完成的工具步骤可列。）"
    return body + harvest_recap()


def begin_round(items, round_no, kind="openai"):
    """把「已完成清单」作为新一回合的**首条用户消息**注入本次内部消息列（只在内存·不落库·与 T111 交棒同款），
    并产出一条 status 播报。两条协议循环共用这一处，消息形状按 kind 分派。

    ★只 append 一条 user 消息、**绝不重建消息列**：前面攒下的上下文一条不丢（该不该裁由 agentcompress 决定，
      且它保证「最后一条真实用户消息」永远留着——recap 正好是它，天然不会被裁掉）。"""
    txt = recap_text(round_no)
    items.append({"role": "user", "content": txt})
    yield {"type": "status", "text": ROUND_STATUS}
