# -*- coding: utf-8 -*-
"""篇19 操作电脑·留痕落盘（caudit）——把每一次"想做 / 做了什么"如实记一笔到本机审计日志：
append-only、可回查、机密绝不落盘。高危能力的安全底线之一是"记真账"——本层就负责把 cplan 产出的
那条审计记录稳妥写到盘上，并在写盘这最后一道关口再把机密抹一遍（纵深防御）。

四条铁律：
 ① append-only：只追加、绝不改写已写下的行（留痕不可被悄悄篡改）；一行一条 JSON、好回查、好解析。
 ② 落盘前再抹一次密钥：cplan 已抹过，本层在写盘前复用同一套形状再扫一遍——durable 盘上绝不留任何机密明文，
    纵深防御（万一上游某天漏了、或换了别的调用方、或新增了带机密的字段，最后这道关口仍兜得住）。
 ③ 满额轮换：和终端审计（tools 的 terminal.log）同一套口径——超 5MB 转存一份 .1、总占用 ≤ ~10MB、不无限涨。
 ④ 写盘失败绝不连累上层：审计是旁路，断了也不能把"操作电脑"本身搞挂（返回 ok=False+人话原因，上层照常决策）。

与终端审计同处一室、各记各的流：terminal.log 记跑过的命令、operate.log 记操作电脑的动作。
诚实边界（绝不夸大）：本层只"如实记下交给它的那条记录 + 盖上落盘时间"，不替上层判断记录真假；记录内容对不对是
cplan 的事，本层只保证"写得全、密钥不漏、不可篡改、读得回"。纯逻辑 + 一点点受管 I/O、无外设、好测。
"""
from __future__ import annotations

import json
import os
from datetime import datetime

from . import cplan
from .rpa import hide

_LOG_NAME = "operate.log"
_ROTATE_BYTES = 5 * 1024 * 1024   # 满 5MB 转存 .1、总占用 ≤ ~10MB（与终端审计 terminal.log 同口径）


def _audit_dir() -> str:
    """审计目录：与终端审计同处一室——OWLAGENT_APP_DATA/audit（没设环境变量则 ~/.owlagent/app/audit）。
    审计落在应用私有数据区、不进用户工作区；可移植、绝不写死绝对路径（净室铁律）。"""
    base = (os.environ.get("OWLAGENT_APP_DATA") or "").strip() or os.path.join(os.path.expanduser("~"), ".owlagent", "app")
    return os.path.join(base, "audit")


def _log_path() -> str:
    return os.path.join(_audit_dir(), _LOG_NAME)


def _redact_deep(value):
    """把记录里所有**字符串值**递归抹一遍机密（复用 cplan / csafety 同一套形状，绝不另写一份漏一处）。
    dict 逐项进（只抹值、键是字段名不抹）、list/tuple 逐个进、字符串就地抹、其它类型原样。
    这是写进 durable 盘之前的最后一道关口——纵深防御。"""
    if isinstance(value, str):
        return cplan._redact_for_audit(hide.now(value))  # 流程步骤用到的密码形状和普通文字一样，按原文抹
    if isinstance(value, dict):
        return {k: _redact_deep(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_redact_deep(v) for v in value]
    return value


def record(audit, *, executed: bool = False, now=None) -> dict:
    """把一条审计记录追加到操作电脑审计日志（append-only、一行一条 JSON）。
      audit    —— cplan.plan() 产出的审计 dict（或任何可 JSON 化的 dict）；非 dict 一律包成 {"raw": str(...)}。
      executed —— 这条是"已真按出去"还是"只是计划 / 被拦"（默认 False＝计划或拦截、未真动外设）。
      now      —— 落盘时间（可注入、便于测试），默认此刻。
    返回 {ok, path, error}。写盘前递归抹密钥；写盘失败绝不抛、只回 ok=False＋人话原因（审计是旁路、绝不连累上层）。"""
    rec = audit if isinstance(audit, dict) else {"raw": ("" if audit is None else str(audit))}
    rec = _redact_deep(rec)
    stamp = now if isinstance(now, datetime) else datetime.now()
    # 时间戳 / executed 由本层盖（cplan 故意不带、职责分明）；即便上游记录里已有同名键，也以落盘层为准、覆盖之。
    rec["time"] = stamp.isoformat(timespec="seconds")
    rec["executed"] = bool(executed)
    try:
        line = json.dumps(rec, ensure_ascii=False)
    except (TypeError, ValueError):
        # 极端：记录里混了不可 JSON 化的值——退一步把整条 str() 化再抹密钥，绝不因为一条写不出就丢痕 / 抛错。
        line = json.dumps({"time": rec["time"], "executed": rec["executed"],
                           "raw": _redact_deep(str(audit))}, ensure_ascii=False)
    path = _log_path()
    try:
        os.makedirs(_audit_dir(), exist_ok=True)
        _rotate_if_big(path)
        with open(path, "a", encoding="utf-8") as f:
            f.write(line + "\n")
        return {"ok": True, "path": path, "error": ""}
    except OSError as e:
        return {"ok": False, "path": path, "error": "审计落盘失败（不影响操作本身）：%s" % e}


def _rotate_if_big(path) -> None:
    """满额轮换：日志超 5MB 就转存一份 .1（os.replace 原子覆盖更早的 .1），新日志从空写起。
    轮换失败不抛、照常往原文件追加（审计连续性优先于轮换）。"""
    try:
        if os.path.getsize(path) > _ROTATE_BYTES:
            os.replace(path, path + ".1")
    except OSError:
        pass


def read_recent(limit: int = 50) -> list:
    """读回最近若干条审计记录（供回查 / 审阅）。返回从旧到新的 list[dict]；
    日志不存在 → []；个别行坏掉（截断 / 手改坏）跳过、绝不因一行坏掉就读不出其它。limit<=0 视为全读。
    只读当前日志（.1 是更早溢出的归档，"最近"看当前这份即可，与终端审计同口径）。"""
    path = _log_path()
    out = []
    try:
        with open(path, "r", encoding="utf-8") as f:
            lines = f.readlines()
    except OSError:
        return out
    if isinstance(limit, int) and limit > 0:
        lines = lines[-limit:]
    for ln in lines:
        ln = ln.strip()
        if not ln:
            continue
        try:
            out.append(json.loads(ln))
        except (ValueError, TypeError):
            continue
    return out
