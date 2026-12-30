"""篇19 操作电脑·进展守卫与动作上限（cguard）——防打转、防跑飞、到点收手。纯逻辑、零 I/O、不碰外设。

自动操作电脑最大的隐患之一是"停不下来"：助手可能一遍遍点同一个没反应的按钮、或屏幕早卡住却还在空转、
或一个任务漫无边际地做下去。这一层给"手"装一个看得见的刹车与里程表，三道闸：
 ① 步数上限（设上限·到点收手）：一次任务最多做 N 个动作，到点就停下来向用户汇报，绝不无限操作。
 ② 打转检测（防卡死）：连续 N 次在重复同一个动作 → 判为卡住，停。
 ③ 无进展检测（进展守卫）：连续 N 个**改动类**动作做完、屏幕签名都没变 → 判为没生效，停。

全部纯逻辑：调用方把"刚做的动作 + 做完后的屏幕签名"喂进来，本层只数数、只比对、只给裁断，
**绝不真停、也绝不真按**——"真停"是上层据此调 csafety 急停 / 收手并如实汇报，"真按"是执行层的事。
与急停（csafety ⑤）一硬一软：急停是用户随时一脚刹死；本层是系统自己看里程表 / 看有没有打转、在该收手时主动收手。

诚实边界（绝不夸大）：屏幕签名由调用方算（窗口列表指纹 / 截图指纹都行），本层只判"等不等"、不判"语义上算不算变化"；
不传屏幕签名就只剩步数上限 + 打转两道闸——本层不假装能凭空知道屏幕有没有变。
"""
from __future__ import annotations

from . import csafety


def _sig(action, params):
    """把一个动作压成可比较的签名：动作名 + 关键参数（坐标取整、文本、组合键、方向、目标）。
    用于判"是不是在重复同一个动作"。全部取可哈希值，认不出的参数忽略。"""
    a = (action or "").strip().lower()
    p = params if isinstance(params, dict) else {}
    pt = p.get("point")
    pt_key = None
    if isinstance(pt, (list, tuple)) and len(pt) >= 2:
        try:
            pt_key = (int(round(float(pt[0]))), int(round(float(pt[1]))))
        except (TypeError, ValueError):
            pt_key = None
    txt = p.get("text")
    keys = p.get("keys")
    return (a, pt_key,
            txt if isinstance(txt, str) else None,
            keys if isinstance(keys, str) else None,
            str(p.get("direction") or ""), str(p.get("target") or ""))


class ActionGuard:
    """一次"操作电脑"任务配一个守卫实例（纯逻辑、无全局态、好测、互不串扰）。

    用法：每做完一个动作就 record(action, params, screen_signature=本次做完后的屏幕指纹)；
    返回的裁断里 stop=True 就该收手——上层据此停手并如实向用户汇报，别再往下做。
    步数上限也可在动手前先 should_stop() 查一眼。"""

    def __init__(self, max_steps: int = 80, max_repeat: int = 4, max_idle: int = 3):
        self.max_steps = max(1, int(max_steps))
        self.max_repeat = max(2, int(max_repeat))
        self.max_idle = max(2, int(max_idle))
        self._sigs = []        # 历史动作签名
        self._screens = []     # 历史屏幕签名（字符串化；未提供为 None），与动作一一对应
        self._muts = []        # 该动作是否改动类（无进展检测只看改动类）
        self._stopped = False
        self._kind = ""
        self._reason = ""

    @property
    def count(self) -> int:
        return len(self._sigs)

    def record(self, action, params=None, screen_signature=None) -> dict:
        """登记一个刚做的动作（连同做完后的屏幕签名）。返回裁断 {ok, stop, kind, reason, count}。
        kind：over_steps / looping / no_progress / ""（未触发）。一旦判停，后续 record 不再累加、保持停。"""
        if self._stopped:
            return self._verdict()
        self._sigs.append(_sig(action, params))
        self._screens.append(None if screen_signature is None else str(screen_signature))
        self._muts.append(bool(csafety.is_mutating_action(action)))

        # ① 步数上限——到点收手。
        if len(self._sigs) >= self.max_steps:
            return self._stop("over_steps",
                              "已到本次操作的步数上限（%d 步），先停下来向您汇报，绝不无限操作。" % self.max_steps)

        # ② 打转——最近 max_repeat 个动作签名完全相同。
        if len(self._sigs) >= self.max_repeat and len(set(self._sigs[-self.max_repeat:])) == 1:
            return self._stop("looping",
                              "连续 %d 次在重复同一个动作却没有进展，像是卡住了，先停下来。" % self.max_repeat)

        # ③ 无进展——最近 max_idle 个**改动类**动作做完后屏幕签名都非空且相同。
        mut_screens = [s for s, m in zip(self._screens, self._muts) if m and s is not None]
        if len(mut_screens) >= self.max_idle and len(set(mut_screens[-self.max_idle:])) == 1:
            return self._stop("no_progress",
                              "连续 %d 个操作做完后屏幕没有任何变化，可能没生效，先停下来确认。" % self.max_idle)

        return self._verdict()

    def should_stop(self) -> tuple[bool, str]:
        """当前是否该收手（连人话理由）。供动手前先查一眼。"""
        return (self._stopped, self._reason)

    def reset(self) -> None:
        """清空历史、解除收手——开始一个新任务时调用。"""
        self._sigs.clear()
        self._screens.clear()
        self._muts.clear()
        self._stopped = False
        self._kind = ""
        self._reason = ""

    def _stop(self, kind, reason) -> dict:
        self._stopped = True
        self._kind = kind
        self._reason = reason
        return self._verdict()

    def _verdict(self) -> dict:
        return {"ok": not self._stopped, "stop": self._stopped, "kind": self._kind,
                "reason": self._reason, "count": len(self._sigs)}
