# -*- coding: utf-8 -*-
"""RPA 使用周报统计（2026-08-18）：把「上周一 00:00 ～ 本周一 00:00」的全部运行账聚成一份真计量汇总。
口径铁律：只从运行账（FlowStore.last_runs·每流程保最近 20 条）真算，绝不估算、绝不编造；
某流程上周跑超 20 次只记到账上保得住的那部分（如实·不夸大）。"""
import time


def _week_window(now=None):
    """上周窗口 [start, end)（本地时区·周一起点）。返回两个 epoch 毫秒。"""
    t = time.localtime(time.time() if now is None else now)
    # 本周一 00:00：往回退 (weekday) 天（周一 weekday=0）
    monday = time.mktime((t.tm_year, t.tm_mon, t.tm_mday - t.tm_wday, 0, 0, 0, 0, 0, -1))
    return (monday - 7 * 86400) * 1000, monday * 1000


def _fail_reason(run):
    """一次失败运行的原因摘要：优先首个 failed 步的 detail，退 run.error。没有 → 空串。"""
    for st in run.get("steps") or []:
        if isinstance(st, dict) and st.get("status") == "failed":
            return str(st.get("detail") or "").strip()[:80]
    return str(run.get("error") or "").strip()[:80]


def weekly_stats(st, now=None):
    """聚合上周全部运行账。返回 dict（后端据此排版中文简报）。"""
    start_ms, end_ms = _week_window(now)
    flows = st.list_all()
    per = []  # {name, runs, ok, failed, vision}
    total = ok = failed = other = 0
    vision_calls = 0
    for f in flows:
        runs = [r for r in st.last_runs(f.get("id") or "", n=st.RUNS_KEEP)
                if isinstance(r, dict) and start_ms <= int(r.get("started_at") or 0) < end_ms]
        if not runs:
            continue
        f_ok = sum(1 for r in runs if r.get("status") == "succeeded")
        # T130：timeout（连续无进展被中断）与 failed/stopped 同归「没跑成」一栏——周报要能把它端出来，否则
        # 一条老是跑到一半被中断的流程永远进不了「最需要关注」，等于周报看不见它。
        f_fail = sum(1 for r in runs if r.get("status") in ("failed", "stopped", "timeout"))
        per.append({"name": f.get("name") or "未命名", "flow_id": f.get("id"),
                    "runs": len(runs), "ok": f_ok, "failed": f_fail,
                    "vision": sum(int(r.get("vision_calls") or 0) for r in runs),
                    "last_fail_reason": next((_fail_reason(r) for r in reversed(runs)
                                              if r.get("status") in ("failed", "stopped", "timeout")), "")})
        total += len(runs)
        ok += f_ok
        failed += f_fail
        other += len(runs) - f_ok - f_fail
        vision_calls += sum(int(r.get("vision_calls") or 0) for r in runs)
    top = sorted(per, key=lambda x: -x["runs"])[:3]
    most_failed = max(per, key=lambda x: x["failed"]) if any(x["failed"] for x in per) else None
    return {
        "start": int(start_ms), "end": int(end_ms),
        "total": total, "ok": ok, "failed": failed, "other": other,
        "success_rate": round(ok * 100.0 / total, 1) if total else None,
        "vision_calls": vision_calls,
        "flows_reported": len(per), "flows_total": len(flows),
        "top": [{"name": t["name"], "count": t["runs"], "ok": t["ok"]} for t in top],
        "most_failed": ({"name": most_failed["name"], "count": most_failed["failed"],
                         "reason": most_failed["last_fail_reason"]} if most_failed else None),
    }
