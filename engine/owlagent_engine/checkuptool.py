# -*- coding: utf-8 -*-
"""系统体检（2026-09-27·自检提示词第二版）：让跑在 OwlAgent 里的 AI 一次看清「OwlAgent 自己现在怎么样」。

以前 AI 自检只能自己写脚本翻日志、翻台账：每次口径不一样、花好几分钟；云端读不到 README，已经修好的毛病一遍遍重报；
浏览器拒绝打开本机接口时还叫它「用对应的工具」——可这件工具并不存在。现在由后端一处汇总（selfcheck/checkup.ts）：
版本与最近升级记录、运行状况与未解决的提醒、近几天报错归类（网络 / 时区 / 连不上的通道按用户的约定单独计数、不展开）、
会话日志里的异常（原地打转、工具崩了、回执漏程序原文、思考过程漏进正文、中文问英文收尾、最慢的轮次与工具）、各模型快慢、数据健康。

只读：不改任何东西、不调模型、不联网。只给管理员——后端只给管理员的那一轮下发体检的票（checkup_grant），票随负载来、每轮重设，
没有票这件工具就不出现在清单里。
"""
import json as _j
import os as _os
import urllib.error as _ue
import urllib.request as _u

from . import tools as _t  # 运行期读 tools 的共享函数（缝名 _t 与全仓族模块一致）
from . import userpy as _userpy  # 跑命令时的 python 是哪个（2026-09-27）
from .net import close_http_error
from .procutil import internal_secret  # 系统内部令牌：引擎启动后只留在内存里（见 procutil.seal_internal_secrets）

_GRANT = {"v": ""}


def set_checkup_grant(v):
    """每轮由 cli_chat 随负载无条件重设（常驻工作进程不会把上一轮的票带进下一轮）；子代理不带（体检只在主对话里用）。"""
    _GRANT["v"] = str(v or "").strip()


def has_checkup_grant():
    return bool(_GRANT["v"])


SYSTEM_CHECKUP_DESC = (
    "系统体检（只读·管理员可用）：一次看清 OwlAgent 自己现在怎么样——这是哪一版、最近修了什么（云端读不到 README 时就靠它核对「修没修」）、"
    "运行状况与未解决的提醒、近几天报错按句式归类（网络 / 时区 / 连不上的通道按约定只计数不展开）、会话日志里的异常（原地打转、工具崩了、"
    "回执漏程序原文、思考过程漏进正文、中文问英文收尾、最慢的轮次与工具）、各模型快慢与提示缓存、数据健康（出厂内容落后、技能重名 / 引用了用不上的东西、"
    "知识库超长单条、过期记忆）。用户让你自检 / 查系统状态 / 查最近哪里出错时先调它，再按它给的文件名去读原始日志深挖。不改任何东西、不调模型、不联网。"
)
SYSTEM_CHECKUP_PARAMS = {
    "type": "object",
    "properties": {
        "part": {"type": "string", "enum": ["all", "version", "health", "logs", "sessions", "models", "data"],
                 "description": "只看哪一块：all 全看（缺省，每块给要点）；version 版本与最近升级记录（全部小标题）；health 运行状况与提醒；logs 报错归类；sessions 会话日志异常；models 各模型快慢；data 数据健康"},
        "days": {"type": "integer", "description": "看最近几天（1~14，缺省 3）"},
    },
}


def tool_system_checkup(args):
    """调后端汇总（内部令牌 + 本轮的票），把中文摘要原样交给模型；拿不到就如实说原因和替代办法。"""
    part = str(args.get("part") or "all").strip().lower()
    try:
        days = int(args.get("days") or 3)
    except (TypeError, ValueError):
        days = 3
    token = internal_secret()
    if not token or not _GRANT["v"]:
        return "系统体检这一轮用不了（只给管理员，或这一面没有下发体检的票）。可以请用户到「运行日志」和「设置 → 关于」里看。"
    base = "http://127.0.0.1:%s/api/selfcheck-internal" % _os.environ.get("OWLAGENT_PORT", "8787")
    data = _j.dumps({"grant": _GRANT["v"], "part": part, "days": max(1, min(days, 14)), "jobId": _t._JOB_ID or ""}).encode("utf-8")
    req = _u.Request(base + "/checkup", data=data, method="POST")
    req.add_header("X-OwlAgent-Internal", token)
    req.add_header("Content-Type", "application/json")
    try:
        with _t.direct_opener().open(req, timeout=120) as resp:
            out = _j.loads(resp.read().decode("utf-8", "replace") or "{}")
    except _ue.HTTPError as e:
        try:
            msg = _j.loads(e.read().decode("utf-8", "replace")).get("error") or ""
        except Exception:  # noqa: BLE001
            msg = ""
        finally:
            close_http_error(e)
        return "系统体检没做成（后端回了 %s%s）。" % (e.code, "：" + msg if msg else "")
    except Exception as e:  # noqa: BLE001 如实说
        return "系统体检没做成：连不上后端（%s）。" % type(e).__name__
    text = str(out.get("text") or "").strip()
    if not text:
        return "系统体检没拿到内容（后端回了空的）。"
    return text + (("\n\n" + _round_note()) if part in ("all", "version") else "")


def _round_note():
    """这一轮手上的试运行工具与 OwlAgent 自己的地址（2026-09-27 云端自检 F-12：提示词写死「十二件都能试运行」，可这一轮 3D、线索那两件
    根本没挂——白找半天；浏览器测「打开自己的接口会不会被拒」时也不知道本机端口，开了个没服务的端口）。引擎这边最清楚，现算。"""
    try:
        have = {sp["function"]["name"] for sp in _t.tool_specs_openai()}
    except Exception:  # noqa: BLE001 算不出就不写这一段
        return ""
    names = list(_t.PAID_DRY_RUN_TOOLS) + list(_t.LOCAL_DRY_RUN_TOOLS) + list(_t.SIDE_DRY_RUN_TOOLS)
    on = [n for n in names if n in have]
    off = [n for n in names if n not in have]
    port = _os.environ.get("OWLAGENT_PORT", "8787")
    return ("【这一轮】能带 dry_run 试运行的 %d 件：%s" % (len(on), "、".join(on) or "（没有）")
            + ("；这一轮没挂的：%s（没配对应的模型、这一面没开，或角色关掉了——写「本会话没有此项」，不算问题）" % "、".join(off) if off else "")
            + "。\nOwlAgent 自己的地址：http://127.0.0.1:%s（界面首页；/api/ 开头的是接口——浏览器不给 AI 打开，查系统状态用本工具）。" % port
            + "\n" + _userpy.describe())
