# -*- coding: utf-8 -*-
"""线索批量·名单台账（T124a）：批量查客户电话时**有账可查**——查了哪些、命中哪些、还缺哪些。

痛点（用户真机）：给一份 117 家的名单让「把每家老板电话找出来」，工具单次只查前 50 家、
剩下 67 家在结果表里**根本不出现**；中途一停（用户按停止 / 换回合 / 进程被杀）已查的那几十家也散了，
下次从头再来——**重复计费、还看不出到底缺谁**。

治法：按「名单指纹」开一本台账，落在受管根下的 `线索台账-<指纹>.jsonl`——
  · **查完一家立刻追加一行**（append + fsync）：进程被 kill 也只丢正在查的那一家；
  · 再调一次**同一份名单**：先读台账，已有结果的直接跳过（0 次 API、0 计费），只查还缺的那些；
  · 结果表按**名单原序**输出**全部**行：已查行给号码、还没轮到的行标「待查」——名单一家都不丢；
  · 停止后台账仍在（**绝不自动清理**——这本账就是「缺谁」的唯一凭据，与网页抓取的临时台账不同）。

★铁律 0 两处要害：
  ① **出错绝不当成「查过了」**——凭据错 / 限流 / 网络不通 / 异常这几类记录一律标成可重试，
     下次调用照样真查；否则一次网络抖动就把这家公司永久钉死成「查不到」＝把本来能做到的事变成做不到。
  ② **「真没搜到」也只压 24 小时**——公司后来上了库还追得回；`refresh` 一句话即可全部强制重查。

纯文件操作、零网络零模型依赖，便于脱机把去重 / 续做 / 断点 / 过期每条都验透。
任何一步失败都**吞掉不抛、绝不假装**——台账只是加速器，坏了也绝不能拖垮正经查询。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import time
from pathlib import Path

from . import fsafety

_LEDGER_PREFIX = "线索台账-"   # 用户能直接打开看的文件名（受管根下·一份名单一本账）
_LEDGER_SUFFIX = ".jsonl"
_WS_RE = re.compile(r"\s+")

# 记录状态：hit=拿到可用电话；no_phone=查到公司但没有可展示号码；miss=接口明说没这家；
#          cred=凭据类错（密钥/令牌/权限）；rate=额度不足或限流；net=连不上；http=服务端/其它 HTTP 错；error=异常。
# ★可重试集合（铁律 0 ①）：这几类**下次照样真查**，绝不因为写进过台账就当成"查过没有"。
RETRY_STATUS = {"cred", "rate", "net", "http", "error", "todo", ""}
MISS_TTL_S = 24 * 3600  # 「真没搜到」的压制时长：24 小时后自动回落到真查（铁律 0 ②）

# 固定表头（与 leads._LEAD_COL_ORDER 同一把尺）：台账→ ｜ 分隔文本 → _leads_text_to_md_table 出可导 Excel 的表。
# 「状态」是识别不出的第 7 列、会原样跟在固定 6 列之后——「待查 / 没搜到 / 额度不足」写在这儿，
# 手机列就只放**真号码**（销售按这列一筛全是能直接拨的号，不会混进一堆汉字）。
LEAD_HEADER = "公司 ｜ 手机 ｜ 座机 ｜ 邮箱 ｜ 来源 ｜ 时间 ｜ 状态"


def normalize(name) -> str:
    """公司名归一：全角空格换半角、内部连续空白折成一个、首尾去空。只做这三件——绝不改动名字本身的任何一个字。"""
    return _WS_RE.sub(" ", str(name or "").replace("　", " ")).strip()


def fingerprint(names) -> str:
    """名单指纹：归一去重后按字典序拼接取 sha1 前 12 位。
    ★用**集合**而非原序：用户第二次可能把名单顺序调了、或把已查到的几家挪到前面——顺序变了仍是同一份名单，
      认同一本账才谈得上「再调一次自动续做」。"""
    uniq = sorted({normalize(n) for n in (names or []) if normalize(n)})
    return hashlib.sha1("\n".join(uniq).encode("utf-8")).hexdigest()[:12]


def path_for(fp) -> Path:
    """这本账的落盘路径（受管根下）。"""
    return fsafety.managed_root() / (_LEDGER_PREFIX + str(fp or "") + _LEDGER_SUFFIX)


def read(fp) -> dict:
    """读回整本账 → {公司: 记录}。坏行跳过不抛（半行写到一半被 kill 也不影响其余）；同名后写覆盖先写（重查即更新）。"""
    out = {}
    try:
        p = path_for(fp)
        if not p.exists():
            return out
        with open(p, encoding="utf-8") as f:
            for ln in f:
                ln = ln.strip()
                if not ln:
                    continue
                try:
                    rec = json.loads(ln)
                except Exception:  # noqa: BLE001
                    continue
                if isinstance(rec, dict) and rec.get("company"):
                    out[rec["company"]] = rec
    except Exception:  # noqa: BLE001
        return out
    return out


def append(fp, rec) -> bool:
    """追加一条并落盘（查完一家立刻写·进程被 kill 也不丢）。失败返回 False 但**绝不抛**——台账坏了也不许拖垮查询。"""
    try:
        with open(path_for(fp), "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
            f.flush()
            os.fsync(f.fileno())
        return True
    except Exception:  # noqa: BLE001
        return False


def needs_query(rec, now=None) -> bool:
    """这家还要不要真查一次：没记录要；出错类记录**一律要**（铁律 0 ①）；「真没搜到」超 24 小时也要（铁律 0 ②）；
    已拿到号码 / 已确认没有可展示号码的不必再花钱。"""
    if not isinstance(rec, dict):
        return True
    st = str(rec.get("status") or "")
    if st in RETRY_STATUS:
        return True
    if st == "miss":
        try:
            at = int(rec.get("at") or 0)
        except (TypeError, ValueError):
            at = 0
        return (float(now if now is not None else time.time()) - at) >= MISS_TTL_S
    return False


def make_record(company, status, co_name="", cell="", mobile="", landline="", email="", source="", note=""):
    """装一条台账记录（形状固定、便于对账与出表）。at＝落账时间（秒）。"""
    return {
        "company": company,
        "co_name": co_name or company,
        "status": status,
        "cell": cell,
        "mobile": mobile,
        "landline": landline,
        "email": email,
        "source": source,
        "note": note,
        "at": int(time.time()),
    }


STATUS_TEXT = {
    "hit": "已查到",
    "no_phone": "查到公司但没有可用电话",
    "miss": "没搜到这家公司",
    "cred": "凭据有问题（未查成·下次会再查）",
    "rate": "额度不足或被限流（未查成·下次会再查）",
    "net": "连不上（未查成·下次会再查）",
    "http": "接口出错（未查成·下次会再查）",
    "error": "查询出错（未查成·下次会再查）",
    "todo": "待查（再调一次同一名单自动续做）",
}


def to_lead_text(names, records) -> str:
    """名单原序 → 「公司 ｜ 手机 ｜ 座机 ｜ 邮箱 ｜ 来源 ｜ 时间 ｜ 状态」的 ｜ 分隔文本
    （喂 leads._leads_text_to_md_table 出可直接导 Excel 的固定表头表）。
    ★**行数恒等于名单家数**：还没轮到的家也出一行、标「待查」——名单一家都不丢（铁律 0 ③）。"""
    out = [LEAD_HEADER]
    for n in names or []:
        r = (records or {}).get(n) or {}
        st = str(r.get("status") or "todo")
        at = r.get("at")
        when = time.strftime("%Y-%m-%d %H:%M", time.localtime(at)) if at else ""
        out.append(
            " ｜ ".join(
                str(x or "").replace("｜", "/").replace("|", "/")
                for x in (
                    r.get("co_name") or n,
                    r.get("mobile"),
                    r.get("landline"),
                    r.get("email"),
                    r.get("source"),
                    when,
                    STATUS_TEXT.get(st) or st,
                )
            )
        )
    return "\n".join(out)
