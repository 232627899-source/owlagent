"""
精准线索（中品 / jingxiansuo）API 客户端 —— 引擎侧 Python 移植，与后端 TS 客户端（jxAuthHeaders/jxFetch）**同款鉴权**。

用途：对话里"找企业老板/决策人/KP 电话"时，优先走精准线索（而非网页搜公开总机）——
  按公司名 comprehensiveSearch 找到公司 id → contactlistWithKp 拉**带KP的精准联系方式**（活跃号/三星/二星等质量标识）。

鉴权（与官方 Demo 一致）：
  Authorization    = base64("sassApi:" + appId + ":" + ts)
  AuthorizationMD5 = UPPER(MD5("sassApi" + secret + ts))
  ts = yyyyMMddHHmmss（**本地时区**，与后端 jxTs() 一致）

纯标准库 urllib + hashlib + base64；凭据由后端注入（payload.bigdata），**绝不落日志**。响应记录在 json.data.records。
"""

import base64
import hashlib
import json
import re
import time
import urllib.error
import urllib.request

from .net import close_http_error, direct_opener

OPEN_ACCOUNT = "sassApi"
DEFAULT_BASE = "https://api3.jingxiansuo.com"
_ID_RE = re.compile(r"^[a-f0-9]{12,32}$", re.I)


def _ts() -> str:
    return time.strftime("%Y%m%d%H%M%S", time.localtime())


def _auth_headers(app_id: str, secret: str) -> dict:
    t = _ts()
    authorization = base64.b64encode(("%s:%s:%s" % (OPEN_ACCOUNT, app_id, t)).encode("utf-8")).decode("ascii")
    md5 = hashlib.md5(("%s%s%s" % (OPEN_ACCOUNT, secret, t)).encode("utf-8")).hexdigest().upper()
    return {"Authorization": authorization, "AuthorizationMD5": md5}


def _strip(s) -> str:
    return re.sub(r"<[^>]+>", "", str(s if s is not None else "")).strip()


# 精准线索是**国内域名**：强制直连、不走系统/环境代理（铁律「国产域名直连」；走代理会偶发超时/失败＝用户"刚刚能查现在查不到"）。
# 收口到 net.direct_opener（同一「强制直连」逻辑只留一处·见 net.py）。
_DIRECT = direct_opener()


def _fetch(base, path, method, body, app_id, secret, timeout=15, retries=2):
    """返回 (status, json|None)。与 TS jxFetch 同构。直连 + 瞬时失败(5xx/网络/超时)重试 retries 次。"""
    url = base.rstrip("/") + path
    data = json.dumps(body).encode("utf-8") if (method == "POST" and body is not None) else None
    last = (0, None)
    for attempt in range(retries + 1):
        headers = {"Content-Type": "application/json", **_auth_headers(app_id, secret)}  # ts 每次重算
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            r = _DIRECT.open(req, timeout=timeout)
            text = r.read().decode("utf-8", "ignore")
            return r.getcode(), (json.loads(text) if text else None)
        except urllib.error.HTTPError as e:
            close_http_error(e)
            if 400 <= e.code < 500:  # 4xx 客户端错误：重试无意义，直接返回
                return e.code, None
            last = (e.code, None)  # 5xx 服务端错误：可重试
        except Exception:
            last = (0, None)  # 网络/超时/DNS：可重试
        if attempt < retries:
            time.sleep(1.0)
    return last


def _records(j):
    """官方响应记录恒在 json.data.records（与 TS pickRecords 一致）。"""
    if not isinstance(j, dict):
        return []
    data = j.get("data")
    recs = data.get("records") if isinstance(data, dict) else None
    return recs if isinstance(recs, list) else []


def cache_read(cache_file, user, key):
    """只读后端查询缓存（bigdata-cache.json，明文），命中返回该条 data，否则 None。**只读不写**（写由后端经事件做，避免跨进程竞争）。"""
    if not cache_file or not user or not key:
        return None
    try:
        import os

        if not os.path.exists(cache_file):
            return None
        with open(cache_file, encoding="utf-8") as f:
            d = json.load(f)
        arr = (d.get("users") or {}).get(user) or []
        for e in arr:
            if isinstance(e, dict) and e.get("key") == key:
                return e.get("data")
    except Exception:
        return None
    return None


def cache_read_at(cache_file, user, key):
    """同 cache_read，另带这条缓存的**记录时间**：返回 (data, at)。
    at 优先取 data['at']（引擎自己写负缓存时按秒记的），退回后端 cacheSet 写的 entry['queriedAt']（毫秒，换算成秒）；
    都没有则 0（＝当"很久以前"处理、让 24 小时 TTL 自动回落到真查——绝不把"没时间戳"当成永久有效）。
    负缓存的 24 小时 TTL 靠它判定；正缓存路径仍走 cache_read（签名与返回一字未动·零回归）。"""
    if not cache_file or not user or not key:
        return None, 0
    try:
        import os

        if not os.path.exists(cache_file):
            return None, 0
        with open(cache_file, encoding="utf-8") as f:
            d = json.load(f)
        arr = (d.get("users") or {}).get(user) or []
        for e in arr:
            if isinstance(e, dict) and e.get("key") == key:
                data = e.get("data")
                at = 0
                if isinstance(data, dict):
                    try:
                        at = int(data.get("at") or 0)
                    except (TypeError, ValueError):
                        at = 0
                if not at:
                    try:
                        at = int(int(e.get("queriedAt") or 0) / 1000)
                    except (TypeError, ValueError):
                        at = 0
                return data, at
    except Exception:
        return None, 0
    return None, 0


def search_company(name, app_id, secret, base=DEFAULT_BASE):
    """按公司名综合搜索，返回 **(status, 最匹配的一家 {'id','name'} 或 None)**。会计费一次（comprehensiveSearch 0.02 元）。
    ★为什么带 status（T124c）：只有 **200 且零记录** 才是"真没搜到这家公司"；401/403（密钥无效）、402（令牌过期）、
      429（额度不足/限流）、0（网络不通）都是**查不成**——调用方要据此对用户说清真因，绝不能一律说成"没搜到"
      （那会让用户以为客户不存在、白丢一批线索）。入参缺失返回 (0, None)＝当作"够不着"。"""
    if not name or not app_id or not secret:
        return 0, None
    status, j = _fetch(
        base,
        "/DataService/api/v3/company/list/comprehensiveSearch",
        "POST",
        {"keywords": name, "pageIndex": 1, "pageSize": 5, "condition": "{}"},
        app_id,
        secret,
    )
    if status != 200:
        return status, None
    recs = _records(j)
    if not recs:
        return 200, None  # ★200 + 零记录＝真没搜到这家公司（调用方据此才说"没搜到、建议联网搜"）
    # 优先名称完全匹配，否则取第一条。
    best = None
    for r in recs:
        if _strip(r.get("companyName")) == _strip(name):
            best = r
            break
    r0 = best or recs[0]
    cid = _strip(r0.get("id"))
    if not _ID_RE.match(cid):
        return 200, None
    return 200, {"id": cid, "name": _strip(r0.get("companyName")) or name}


def kp_contacts(company_id, app_id, secret, base=DEFAULT_BASE):
    """带KP的精准联系方式 → **(status, [{'person','position','detail','marks','from'}])**。会计费一次（contactlistWithKp 0.2 元）。
    ★带 status 的理由同 search_company：非 200 是"查不成"、不是"这家没有联系人"，两者绝不能混为一谈。"""
    if not company_id or not _ID_RE.match(str(company_id)) or not app_id or not secret:
        return 0, []
    status, j = _fetch(
        base,
        "/DataService/api/v3/company/contactlistWithKp/%s" % company_id,
        "POST",
        {"pageSize": 20, "pageIndex": 1, "type": "0", "inTellingAssoc": True},
        app_id,
        secret,
    )
    if status != 200:
        return status, []
    out = []
    for c in _records(j):
        marks = c.get("numberIdentifications")
        come = c.get("comeFromArr")
        out.append(
            {
                "person": _strip(c.get("contactPerson")),
                "position": _strip(c.get("contactPosition")),
                "detail": _strip(c.get("contactDetail")),
                "marks": [_strip(x) for x in marks if _strip(x)][:6] if isinstance(marks, list) else [],
                "from": "、".join(_strip(x) for x in come if _strip(x)) if isinstance(come, list) else _strip(c.get("comeFrom")),
            }
        )
    return 200, out
