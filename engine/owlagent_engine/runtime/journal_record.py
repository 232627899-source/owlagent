# -*- coding: utf-8 -*-
# ⚠️ 设计参照·未接生产主链（BUG-03 评估定案 2026-08-18）：本模块是设计期先行实现，生产等价物已在别处上线（见 docs/RWR主链并轨-评估与实施方案.md）。引入生产引用前必须先评审登记，绝不让两套实现并行漂移。
"""RWR-R07 · 版本化规范事件记录（JournalRecord 合同·引擎 Python 侧）。
与 apps/backend/src/runtime/journal-record.ts **同一模式校验**——共享样例 v1.json 双端产生相同结果。
合同：版本/必填/kind 枚举/条件必填/序号单调/recordId 幂等/前向兼容——与 TS 侧逐条对齐。
"""
import json
import os

JOURNAL_VERSION = 1

KINDS = frozenset([
    "work.accepted", "run.queued", "run.started", "output.appended",
    "tool.requested", "tool.authorized", "tool.started", "tool.finished",
    "run.stopRequested", "run.finished", "recovery.planned", "module.ready", "config.switched",
])

REQUIRED_FIELDS = {
    "tool.requested": ["callId", "tool"],
    "tool.authorized": ["callId"],
    "tool.started": ["callId"],
    "tool.finished": ["callId"],
    "run.started": ["model"],
}


def validate_record(rec):
    """校验一条：返回 (ok, error)。ok=True 时 error=''。与 TS validateRecord 逐条对齐。"""
    if not isinstance(rec, dict):
        return False, "record 必须是对象"
    if rec.get("version") != JOURNAL_VERSION:
        return False, "版本不符（期望 %d，实际 %s）——拒绝" % (JOURNAL_VERSION, rec.get("version"))
    rid = rec.get("recordId")
    if not isinstance(rid, str) or not rid:
        return False, "recordId 必填（全局唯一字符串）"
    ordinal = rec.get("ordinal")
    if not isinstance(ordinal, int) or ordinal < 1:
        return False, "ordinal 必填（同流单调递增正整数）"
    ts = rec.get("ts")
    if not isinstance(ts, (int, float)) or ts < 1:
        return False, "ts 必填（Unix 毫秒）"
    if not isinstance(rec.get("runId"), str) or not rec.get("runId"):
        return False, "runId 必填"
    if not isinstance(rec.get("workId"), str) or not rec.get("workId"):
        return False, "workId 必填"
    kind = rec.get("kind")
    if not isinstance(kind, str) or kind not in KINDS:
        return False, "未知 kind「%s」（不在 %d 种合同事件里）" % (kind, len(KINDS))
    for f in REQUIRED_FIELDS.get(kind, []):
        if not rec.get(f):
            return False, "kind「%s」的条件必填字段「%s」缺失" % (kind, f)
    return True, ""


def append_to_stream(stream, rec):
    """流级追加：recordId 幂等（重放安全）+ ordinal 必须恰好 = 上条+1。返回 (ok, appended, error)。"""
    ok, err = validate_record(rec)
    if not ok:
        return False, False, err
    if any(x.get("recordId") == rec["recordId"] for x in stream):
        return True, False, ""  # 幂等跳过
    last = stream[-1]["ordinal"] if stream else 0
    if rec["ordinal"] != last + 1:
        return False, False, "序号不连续：期望 %d，实际 %d（不跳号·不倒退·不重复）" % (last + 1, rec["ordinal"])
    stream.append(rec)
    return True, True, ""


def validate_stream(records):
    """批量校验：返回 (ok, errors 列表)。与 TS validateStream 对齐。"""
    errors = []
    seen = set()
    expect = 1
    for i, rec in enumerate(records):
        ok, err = validate_record(rec)
        if not ok:
            errors.append("[%d] %s" % (i, err))
            continue
        rid = rec["recordId"]
        if rid in seen:
            errors.append("[%d] recordId 重复：%s" % (i, rid))
            continue
        seen.add(rid)
        if rec["ordinal"] != expect:
            errors.append("[%d] 序号不连续：期望 %d，实际 %d" % (i, expect, rec["ordinal"]))
        expect = rec["ordinal"] + 1
    return len(errors) == 0, errors


def load_shared_fixture():
    """加载共享样例 v1.json（双端合同测试用同一份）。路径锚定本文件位置，不依赖 cwd。"""
    fixture = os.path.normpath(os.path.join(
        os.path.dirname(os.path.abspath(__file__)),  # engine/owlagent_engine/runtime/
        "..", "..", "..",  # → 仓库根（runtime→owlagent_engine→engine→root）
        "apps", "backend", "test", "fixtures", "journal-records", "v1.json",
    ))
    with open(fixture, encoding="utf-8") as f:
        return json.load(f)
