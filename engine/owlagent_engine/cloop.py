# -*- coding: utf-8 -*-
"""篇19 操作电脑·一回合编排（cloop）——把前面各自测透的几块，按**唯一正确的安全顺序**串成"处理一回合"的总闸。

前面几轮把每块单独建好、测透：csafety 安全核心 / cparse 读懂动作 / ctarget 按落点复查 / cinput 翻译步骤 /
cplan 执行前总装 / cguard 进展守卫 / cconfirm 确认核对 / caudit 留痕落盘。但"该按什么顺序过这些闸"本身是一项
安全决策——顺序错了（比如先翻译再查急停、或确认前不留痕），护栏就有缝。本层把这条链固定在一处、测死，
让上层不必自己拼、也不会拼错。

一回合三段式（本层只编排、只裁断，**绝不发出任何按键鼠标**——真按是被 gated 的执行层的事，确认放行后由外层去做）：
  decide()       —— 喂进模型这回合的输出 + 当前屏幕上下文，返回这一步该怎么办：
                    停(stopped) / 拦(blocked) / 只读直接做(observe) / 需确认(confirm) / 可执行(ready) / 收尾(done)。
  confirm()      —— 需确认时，用户点头后拿令牌来核（防偷换 / 防重放 / 防超时）；核过才算放行。
  note_outcome() —— 外层做完（或决定没做）后回告结果（连同做完后的屏幕指纹），喂给进展守卫判打转 / 没进展 / 到点收手。

安全顺序（decide 内固定）：① 急停优先（先于一切，连解析都不做）→ ② 进展守卫先查（上限/打转/没进展到点就停）→
③ cplan 合成计划（解析+安全闸+落点复查+翻译+人话+脱敏审计）→ ④ 不论结果先留一笔"计划/裁断"的痕 →
⑤ 收尾 / ⑥ 拦下 / ⑦ 只读直接做 / ⑧ 需确认发令牌 / ⑨ 可执行。

诚实边界：本层不发出动作、不碰外设；留痕是旁路（写盘失败绝不连累决策）；屏幕指纹由调用方算（cscreen），本层只转交守卫。
"""
from __future__ import annotations

from . import caudit, cconfirm, cguard, cplan, csafety

# 模型说"做完了"的动作名——编排层据此干净收尾（让外层循环知道该停了）。
_DONE_ACTIONS = frozenset({"done", "finish", "finished", "complete", "completed", "stop_task", "end"})


class OperateSession:
    """一次"操作电脑"任务配一个会话：握着进展守卫（cguard）与确认闸（cconfirm），把一回合走完整条安全链。
    纯逻辑 + 一点点旁路留痕（可注入、好测）；**绝不发出任何按键鼠标**。"""

    def __init__(self, max_steps: int = 80, max_repeat: int = 4, max_idle: int = 3,
                 confirm_ttl: int = 120, audit_sink=None, attended: bool = True):
        self._confirm_ttl = max(1, int(confirm_ttl))
        self.guard = cguard.ActionGuard(max_steps=max_steps, max_repeat=max_repeat, max_idle=max_idle)
        self.confirm_gate = cconfirm.ConfirmGate(ttl_seconds=self._confirm_ttl)
        # 留痕落盘是唯一的副作用，做成可注入的口子：默认真落盘（caudit），测试可塞个收集器、不碰磁盘。
        self._audit = audit_sink if callable(audit_sink) else caudit.record
        # 本次会话是否有人在场（缺省 True＝交互会话）：False＝无人值守（定时任务），需确认的改动动作直接拒（§7.2）。
        # 本层只转交给 cplan 这一处去裁断，绝不在此另立规则。
        self._attended = attended

    def decide(self, model_text, screen_w=None, screen_h=None, *, windows=None,
               window_title: str = "", process_name: str = "", screen_texts=None) -> dict:
        """处理模型这一回合的输出，返回 {phase, plan, token, human, reason}。phase 取值见模块文档。本层不发出动作。"""
        # ① 急停优先——用户随时一脚踩死，先于一切、连解析都不做。
        if csafety.is_stopped():
            return self._d("stopped", reason=("已触发紧急停止，本次操作已收手。" + (csafety.stop_reason() or "")).strip())
        # ② 进展守卫先查一眼——之前回合若已判停（到上限/打转/没进展），到点就不再往下做。
        gstop, greason = self.guard.should_stop()
        if gstop:
            return self._d("stopped", reason=greason or "已达本次操作的上限，先停下来。")
        # ③ 合成计划（仍不发出）：解析 + 安全闸 + 落点复查 + 翻译 + 人话 + 脱敏审计。
        plan = cplan.plan(model_text, screen_w, screen_h, windows=windows,
                          window_title=window_title, process_name=process_name, screen_texts=screen_texts,
                          attended=self._attended)
        # ④ 不论结果如何，先留一笔"计划/裁断"的痕（executed=False）。
        self._safe_audit(plan.get("audit"), executed=False)

        action = (plan.get("action") or "").strip().lower()
        # ⑤ 模型说"做完了"——干净收尾。
        if action in _DONE_ACTIONS:
            return self._d("done", plan=plan, reason="模型表示任务已完成。")
        # ⑥ 没过红线（安全拦 / 解析失败 / 翻不出步骤）——拦下、给人话。
        if not plan.get("ok"):
            return self._d("blocked", plan=plan,
                           reason=(plan.get("verdict") or {}).get("reason") or plan.get("error") or "这一步未通过安全检查。")
        # ⑦ 过了红线但没有可发出的步骤（看屏幕 / 等待这类只读）——安全，外层可直接进行、无需确认。
        if not plan.get("executable"):
            return self._d("observe", plan=plan, reason="只读动作（看屏幕 / 等待），可直接进行。")
        # ⑧ 可执行且需确认——发一枚确认令牌，等用户点头。
        if plan.get("needs_confirm"):
            token = self.confirm_gate.issue(action, plan.get("params"))
            return self._d("confirm", plan=plan, token=token,
                           reason="这一步会改变电脑状态，请确认后再执行。")
        # ⑨ 可执行且无需确认（罕见：可执行的非改动类）。
        return self._d("ready", plan=plan)

    def confirm(self, token, action, params=None, *, now=None) -> dict:
        """用户点头后、真按之前核对这一步（防偷换 / 防重放 / 防超时）。核过 ok=True 才算放行。本层仍不发出动作。"""
        return self.confirm_gate.verify(token, action, params, now=now)

    def note_outcome(self, action, params=None, *, screen_signature=None, executed: bool = True) -> dict:
        """外层做完（或决定没做）这一步后回告结果。喂给进展守卫判打转 / 没进展 / 到点收手，并留一笔"已执行/已尝试"的痕。
        返回守卫裁断 {ok, stop, kind, reason, count}——stop=True 表示下一回合 decide 会收手。"""
        verdict = self.guard.record(action, params, screen_signature=screen_signature)
        self._safe_audit({"action": action,
                          "params": params if isinstance(params, dict) else {},
                          "guard": {"stop": verdict.get("stop"), "kind": verdict.get("kind"),
                                    "count": verdict.get("count")}},
                         executed=bool(executed))
        return verdict

    def reset(self) -> None:
        """开始一个新任务：清空进展守卫历史、解除收手，并把确认闸里残留的待确认项一并清掉。"""
        self.guard.reset()
        self.confirm_gate = cconfirm.ConfirmGate(ttl_seconds=self._confirm_ttl)

    # ───────────────────────────── 内部 ─────────────────────────────
    def _safe_audit(self, audit, *, executed: bool) -> None:
        """留痕是旁路：写盘失败 / sink 抛错都绝不连累编排决策（与 caudit 同一脾性）。"""
        try:
            if audit is not None:
                self._audit(audit, executed=executed)
        except Exception:  # noqa: BLE001
            pass

    def _d(self, phase, *, plan=None, token: str = "", human: str = "", reason: str = "") -> dict:
        return {"phase": phase, "plan": plan, "token": token,
                "human": human or (plan or {}).get("human", ""), "reason": reason}
