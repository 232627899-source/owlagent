# -*- coding: utf-8 -*-
"""批量出图·批次台账（T122）。

为什么必须有它：无进展看门狗判「卡死」后，后端会**原样重发开工时的 payload** 重开引擎——那份对话历史里
没有本轮刚出的图，`brandstyle.batch_done_in_history` 会读回 0、模型从第 1 张重做（把用户已经等到的成果
扔了、还重复烧钱）。台账把「本批已出到第几张、各张主题」落在盘上，重开的进程照它**只补缺、不重复**。

落点：受管根下 `_batch_ledger/batch-<jobId>.jsonl`（与 doctools 的 `<受管根>/_kb_chat_checkpoint/`
同一套「受管根下带下划线前缀的系统目录」惯例）；受管根不可用则退到应用数据根。绝不写死绝对路径。
每行一条 {"index":N,"prompt":…,"note":…,"file":…,"at":ts,"status":"ok"|"fail","reason":…}。
**只追加、绝不截断**（几千张的大批次也一条不少——截了就会重复出图）；坏行跳过；
任何异常都吞掉（台账是锦上添花，绝不阻断出图）。
"""
import json
import os
import threading
import time

_LOCK = threading.Lock()


def _base_dir() -> str:
    try:
        from . import fsafety

        return str(fsafety.managed_root() / "_batch_ledger")
    except Exception:  # noqa: BLE001 受管根不可用 → 退应用数据根（绝不写死绝对路径）
        base = (os.environ.get("OWLAGENT_APP_DATA") or "").strip() or os.path.join(
            os.path.expanduser("~"), ".owlagent", "app")
        return os.path.join(base, "_batch_ledger")


def path_for(job_id) -> str:
    """台账文件路径；jobId 只留安全字符（绝不拼出穿越路径），空 jobId → ""（＝不落台账、静默跳过）。"""
    jid = "".join(c for c in str(job_id or "") if c.isalnum() or c in "_-")[:80]
    if not jid:
        return ""
    return os.path.join(_base_dir(), "batch-%s.jsonl" % jid)


def append(job_id, index, prompt="", note="", file="", status="ok", reason="") -> None:
    """追加一条出图记录（成败都记：成的算进度、败的留原因供轮末对账如实报缺口）。"""
    fp = path_for(job_id)
    if not fp:
        return
    try:
        idx = int(index)
    except Exception:  # noqa: BLE001
        return
    rec = {"index": idx, "prompt": (prompt or "")[:400], "note": (note or "")[:120],
           "file": file or "", "at": int(time.time()), "status": status, "reason": (reason or "")[:200]}
    try:
        with _LOCK:
            os.makedirs(os.path.dirname(fp), exist_ok=True)
            with open(fp, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except Exception:  # noqa: BLE001 台账写失败绝不阻断交付
        pass


def read(job_id) -> list:
    """读回全部记录（坏行逐条跳过、绝不让整本台账作废）。"""
    fp = path_for(job_id)
    if not fp or not os.path.exists(fp):
        return []
    out = []
    try:
        with open(fp, "r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    r = json.loads(line)
                except Exception:  # noqa: BLE001 坏行跳过
                    continue
                if isinstance(r, dict):
                    out.append(r)
    except Exception:  # noqa: BLE001
        return out
    return out


def done_count(job_id) -> int:
    """已成功出图张数＝**按 index 去重**的 status=='ok' 条数（重画第 3 张再写一行也不重复计）。"""
    seen = set()
    for r in read(job_id):
        if r.get("status") != "ok":
            continue
        try:
            i = int(r.get("index") or 0)
        except Exception:  # noqa: BLE001
            continue
        if i > 0:
            seen.add(i)
    return len(seen)


def done_titles(job_id, limit=40) -> list:
    """已做主题清单（拼进断点提示告诉模型「这些别再做了」）。只取最近 limit 条——
    纯展示裁剪，**不影响任何一张能不能做**（台账本身一条不截）。"""
    out = []
    for r in read(job_id):
        if r.get("status") != "ok":
            continue
        t = (r.get("note") or r.get("prompt") or "").strip().replace("\n", " ")
        if t:
            out.append("%s. %s" % (r.get("index"), t[:60]))
    return out[-limit:] if limit and limit > 0 else out
