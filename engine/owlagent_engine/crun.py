# -*- coding: utf-8 -*-
"""篇19 操作电脑·回合执行器（crun）——cloop（只裁断、绝不碰外设）与 cexec（真发到系统）之间**唯一的桥**。

cloop 在文档里把"真按"明确留给"外层"：它只把一回合裁断成 ready / confirm / observe / blocked / stopped / done，
绝不发出任何按键鼠标。cexec 则只管"把步骤真发出去"，不判安全、不解析、不确认。这两者之间必须有且只有一处
把它们接起来——决定"什么样的决定才配真发、真发前再复查什么"。本模块就是这唯一的一处（"同一逻辑只留一处"）。

放行真发的条件（缺一不可·纵深防御，绝不仅凭上游一句话就真按）：
  ① decision 是 cloop.decide() 出来的字典，且带可执行的 plan（executable 且 steps 非空）；
  ② phase 必须是 ready（可执行且无需确认），或 confirm 且**带一份核过的确认结果**（cconfirm.verify → ok is True）；
  ③ 动手前这一刻**再独立查一次急停**——decide 到真按之间可能已过了一会儿、用户随时可能踩下刹车。
其余一切（blocked / observe / done / stopped / 脏入参 / 空步骤 / 没确认的 confirm）一律拒发，一个原语都不发。

过三闸后，才把 plan["steps"] **原样**交给 cexec.run_steps（它内部逐步还会再查急停、夹执行上限、遇错如实停、绝不抛）。
本层不解析、不裁断、不确认、不改写步骤——只做"最后一道复查 + 原样真发 + 如实回报"，绝不替 cloop 做决定。
仍可注入执行口子：演练传 cexec.CollectorSink（只记录、零外设，门禁全靠它脱机测透），真发传 cexec.Win32Sink。
"""
from __future__ import annotations

from . import cexec, csafety


def _confirmed_ok(confirm_result) -> bool:
    """确认是否已核过放行：必须是 cconfirm.verify() 那份字典、且 ok **is True**。
    刻意要 is True（不是 truthy）——防 "ok=1 / ok='yes' / ok=[...]" 这类含糊真值蒙混过关。"""
    return isinstance(confirm_result, dict) and confirm_result.get("ok") is True


def fire(decision, *, sink, confirm_result=None,
         max_steps: int = 200, max_wait: float = 10.0, safety=None) -> dict:
    """把一个**已 gated** 的决定真发出去。返回：
      ok       —— 整段是否顺利发完（取自 cexec）。
      fired    —— 实际发出了几步（中途被急停 / 遇错即停时是前缀步数）。
      executed —— 是否真碰了电脑（fired>0；用来回告 cloop.note_outcome 的 executed）。
      stopped  —— 是否因急停未发 / 中止。
      refused  —— 是否在真发前就被本层拒掉（没过三闸·一个原语都没发，且非急停）。
      action / params —— 这一步的动作与参数（取自 plan，便于上层接着 note_outcome）。
      steps    —— 计划里的底层步骤条数。
      error    —— 拒发或未发完时给人话的原因。
    """
    saf = safety or csafety
    res = {"ok": False, "fired": 0, "executed": False, "stopped": False,
           "refused": False, "action": "", "params": None, "steps": 0, "error": ""}

    # —— 闸〇：入参必须是 decide() 的决定字典 ——
    if not isinstance(decision, dict):
        res["refused"] = True
        res["error"] = "执行入参不是 decide() 的决定字典，拒发。"
        return res
    phase = decision.get("phase")
    plan = decision.get("plan") if isinstance(decision.get("plan"), dict) else {}
    res["action"] = plan.get("action") or ""
    res["params"] = plan.get("params")
    steps = plan.get("steps")
    if not isinstance(steps, (list, tuple)):
        steps = []
    res["steps"] = len(steps)

    # —— 闸一：phase 必须是可发的；confirm 必须**已核过**（防"没确认就真按"）——
    if phase == "confirm":
        if not _confirmed_ok(confirm_result):
            res["refused"] = True
            res["error"] = "这一步需要您确认，但还没拿到核过的确认（cconfirm 放行），拒发。"
            return res
    elif phase != "ready":
        res["refused"] = True
        res["error"] = "当前 phase=%s 不是可执行状态（只有 ready 或已确认的 confirm 才真发），拒发。" % (phase,)
        return res

    # —— 闸二：必须真有可发的底层步骤（只读 / 空步骤不会真按）——
    if not plan.get("executable") or not steps:
        res["refused"] = True
        res["error"] = "这一步没有可发出的底层步骤（只读 / 空步骤），无需也不会真按。"
        return res

    # —— 闸三：动手前这一刻再独立查一次急停（纵深防御：decide 到真按之间可能已过了一会儿）——
    if saf.is_stopped():
        res["stopped"] = True
        res["error"] = saf.stop_reason() or "已触发紧急停止，未执行。"
        return res

    # 过三闸——把步骤**原样**交给被严格管控的 cexec 真发（它逐步还会再查急停 / 夹上限 / 遇错如实停）。
    r = cexec.run_steps(steps, sink=sink, max_steps=max_steps, max_wait=max_wait, safety=saf)
    res["ok"] = bool(r.get("ok"))
    res["fired"] = int(r.get("fired") or 0)
    res["stopped"] = bool(r.get("stopped"))
    res["executed"] = res["fired"] > 0
    if not res["ok"]:
        res["error"] = r.get("error") or "执行未完成。"
    return res
