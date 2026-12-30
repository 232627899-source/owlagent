# -*- coding: utf-8 -*-
"""RPA 试点流程模板（WP6）：3 个高频低风险场景，用户可一键导入后微调。
每个模板带完整 DSL + 说明 + 变量映射。"""
import re as _re
from urllib.parse import urlparse as _urlparse

from .modules import kind_info as _kind_info

TEMPLATES = [
    {
        "id": "tpl_daily_report",
        "name": "每日数据报表",
        # 黑盒报告 P1-02：说明承诺的「查询/截图/发微信」步骤并不存在——按真实步骤如实收口；
        # 截图/外发要后续加步骤（外发前必须人工审批），绝不让说明跑在能力前面。
        "desc": "打开数据后台 → 请您本人登录（流程暂停等待，登录好点「通过」）→ 确认进到首页。查询/截图/发微信步骤请按需在编排器里加",
        "risk_level": "low",
        "variables": {
            "login_url": {"type": "string", "desc": "数据后台登录地址"},
        },
        "steps": [
            {"id": "s1", "kind": "browser.navigate", "risk": "low",
             "params": {"url": "${login_url}"},
             "success_check": {"not_empty": True}, "on_error": "retry"},
            # 安全铁律：账号密码绝不由流程代输入（csafety 同一闸·2026-08-17 动作链上线时收口）——
            # 登录交给本人：流程跑到这里暂停，等您在内置浏览器里登录好、点「通过」才继续。
            {"id": "s2", "kind": "approval.request", "risk": "low",
             "params": {"note": "请在内置浏览器里完成登录（账号密码本人输入），登录好了点「通过」继续"},
             "success_check": {"not_empty": True}, "on_error": "abort"},
            {"id": "s5", "kind": "wait.condition", "risk": "low",
             "params": {"condition": "page_loaded", "timeout": 10},
             "success_check": {"not_empty": True}, "on_error": "retry"},
            {"id": "s6", "kind": "assert.state", "risk": "low",
             "params": {"expected": "首页", "actual": "${page_title}"},
             "success_check": {"contains": "首页"}, "on_error": "wait_human"},
        ],
    },
    {
        "id": "tpl_competitor_check",
        "name": "竞品价格采集",
        # 2026-08-18 扩容收口：抓到的价格/型号直接出 Excel（make_document）——每个竞品页一份价格表
        # （扁平 DSL 的循环作用于其后全部步骤，故产表在循环内逐页出·desc 如实说清，不夸大成「一张汇总表」）。
        "desc": "逐个打开网址清单里的竞品页 → AI 读页面正文提取价格/型号 → 每页整理成一份 Excel 价格表（要一张汇总表可在编排器里改）",
        "risk_level": "low",
        "variables": {
            "competitor_urls": {"type": "list", "desc": "竞品页面地址列表（每行/逗号分隔一个）",
                                "default": "https://www.jd.com, https://www.tmall.com"},
        },
        "steps": [
            {"id": "s1", "kind": "loop.forEach", "risk": "low",
             "params": {"list": "${competitor_urls}", "var": "url"},
             "success_check": {"not_empty": True}, "on_error": "abort"},
            {"id": "s2", "kind": "browser.navigate", "risk": "low",
             "params": {"url": "${url}"},
             "success_check": {"not_empty": True}, "on_error": "skip"},
            {"id": "s3", "kind": "ai.generate", "risk": "low",
             "params": {"prompt": "阅读当前竞品页面的正文内容：${last_output}。把页面里出现的产品型号与价格逐条提取出来，"
                                  "输出 Markdown 表格（表头 | 产品型号 | 价格 |），只提取页面真实出现的信息，没有就输出「（本页未找到价格信息）」"},
             "success_check": {"not_empty": True}, "on_error": "skip"},
            {"id": "s4", "kind": "plugin.call", "risk": "medium",
             "params": {"tool": "make_document",
                        "args": {"format": "xlsx", "title": "竞品价格采集 ${url}",
                                 "content": "${last_output}"}},
             "success_check": {"not_empty": True}, "on_error": "skip",
             "idempotency_key": "competitor-price-${date}-${url}"},
        ],
    },
    {
        "id": "tpl_customer_archive",
        "name": "客户资料归档",
        # 2026-08-18 销售场景扩容：read_folder 深读指定文件夹（Word/Excel/PDF/文本全读·截图/照片自动识图）
        # → AI 按客户名整理成档案 Markdown → make_document 出 Word 档案。只读不写源文件夹，零高危动作。
        "desc": "深读指定客户资料文件夹（文档全读·截图/照片自动识别）→ AI 按客户名整理成档案 → 生成 Word 档案一份",
        "risk_level": "low",
        "variables": {
            "folder": {"type": "string", "desc": "客户资料所在文件夹（绝对路径）"},
            "customer_name": {"type": "string", "desc": "客户名称（做档案标题）", "default": "我的客户"},
        },
        "steps": [
            {"id": "s1", "kind": "plugin.call", "risk": "low",
             "params": {"tool": "read_folder", "args": {"path": "${folder}"}},
             "success_check": {"not_empty": True}, "on_error": "retry"},
            {"id": "s2", "kind": "ai.generate", "risk": "low",
             "params": {"prompt": "以下是客户「${customer_name}」的资料文件夹内容（含截图识读）：${last_output}。"
                                  "请整理成一份客户档案 Markdown：# 客户档案：${customer_name}，"
                                  "分节写基本情况/联系人线索/历史往来/关注点；资料里没有的信息不编造，"
                                  "对应小节如实写「（资料中未提及）」"},
             "success_check": {"not_empty": True}, "on_error": "retry"},
            {"id": "s3", "kind": "plugin.call", "risk": "medium",
             "params": {"tool": "make_document",
                        "args": {"format": "docx", "title": "客户档案：${customer_name}",
                                 "content": "${last_output}"}},
             "success_check": {"not_empty": True}, "on_error": "abort",
             "idempotency_key": "customer-archive-${customer_name}-${date}"},
        ],
    },
    {
        "id": "tpl_customer_followup",
        "name": "客户跟进提醒",
        "desc": "打开 CRM → 查询待跟进客户 → 生成跟进清单 → 发提醒到对话",
        "risk_level": "low",
        "variables": {
            "crm_url": {"type": "string", "desc": "CRM 系统地址"},
        },
        "steps": [
            {"id": "s1", "kind": "browser.navigate", "risk": "low",
             "params": {"url": "${crm_url}"},
             "success_check": {"not_empty": True}, "on_error": "retry"},
            {"id": "s2", "kind": "browser.click", "risk": "low",
             "locator": {"role_name": "button[aria-label='待跟进']"},
             "params": {},
             "success_check": {"not_empty": True}, "on_error": "retry"},
            {"id": "s3", "kind": "wait.condition", "risk": "low",
             "params": {"condition": "list_loaded"},
             "success_check": {"not_empty": True}, "on_error": "retry"},
        ],
    },
]


def list_templates():
    """列出全部模板（摘要·不含完整步骤）。"""
    return [
        {"id": t["id"], "name": t["name"], "desc": t["desc"], "risk_level": t["risk_level"],
         "step_count": len(t["steps"]), "variables": list(t.get("variables", {}).keys())}
        for t in TEMPLATES
    ]


def get_template(template_id):
    """按 ID 取完整模板。"""
    for t in TEMPLATES:
        if t["id"] == template_id:
            return t
    return None


def instantiate_template(template_id, variables=None, name_suffix=""):
    """实例化模板：替换变量引用 → 生成可保存的流程草稿。
    替换两级：先替「整值恰为引用」（带引号）→ 按原类型注入（list/dict/数值不降级）；
    再替混在长串里的引用 → 字符串插值。没提供值的引用保留 ${原名}（保存后可再改）。"""
    tpl = get_template(template_id)
    if not tpl:
        return None
    return instantiate_from(tpl, variables, name_suffix)


def instantiate_from(tpl, variables=None, name_suffix=""):
    """按模板 dict 实例化（内置模板与「一键存为模板」的自定义模板走同一条链路·2026-08-18）。"""
    import json
    import copy
    import time
    flow = copy.deepcopy(tpl)
    replacements = variables or {}
    text = json.dumps(flow, ensure_ascii=False)
    for k, v in replacements.items():
        # 第一级：整值替换（"${k}" → json 序列化值，保留类型）
        text = text.replace('"${' + k + '}"', json.dumps(v, ensure_ascii=False))
        # 第二级：字符串插值（${k} → 字符串形态）
        if isinstance(v, str):
            text = text.replace("${" + k + "}", v)
        else:
            text = text.replace("${" + k + "}", json.dumps(v, ensure_ascii=False))
    flow = json.loads(text)
    # 清理模板专属字段
    flow.pop("id", None)
    flow["name"] = tpl["name"] + name_suffix
    flow["status"] = "draft"
    flow["version"] = 1
    flow["created_at"] = int(time.time() * 1000)
    return flow


# ── 模板预览（黑盒 OA-20260819-05）：逐步中文名 + 一句「这步做什么」+ 顶部风险摘要 ──
# 内部 kind 不再直接甩给用户（收进前端「高级信息」折叠）；预览数据由引擎算好（单一真源·可单测），
# 前端只渲染。风险摘要：将访问哪些站点（去重域名）、会生成哪些产物、是否调用模型。

# 模板里出现过的插件工具 → 中文名/说明（plugin.call 步骤的具体化；未收录的工具如实回退「调用能力：工具名」）。
_TOOL_INFO = {
    "make_document": {"label": "生成文档", "desc": "把内容生成一份真实文档（Word/Excel/PPT/PDF…按参数里的格式）"},
    "read_folder": {"label": "深读文件夹", "desc": "读取指定文件夹里的资料（文档全读·截图/照片自动识图）"},
}
# 文档格式 → 中文名（风险摘要「会生成哪些产物」用）。
_FORMAT_CN = {
    "xlsx": "Excel 表格", "docx": "Word 文档", "pptx": "PPT 演示文稿",
    "pdf": "PDF 文档", "md": "Markdown 文档", "txt": "文本文件",
    "html": "网页文件", "csv": "CSV 表格",
}
_URL_RE = _re.compile(r"https?://[^\s,，\"'\]\)}<>]+")


def _preview_var_defaults(tpl):
    """模板变量的默认值表（${变量} 解析用——让「将访问哪些站点」能透出默认清单里的真实域名）。"""
    out = {}
    for k, spec in (tpl.get("variables") or {}).items():
        dv = (spec or {}).get("default")
        if isinstance(dv, str) and dv:
            out[k] = dv
        elif isinstance(dv, list):
            out[k] = ", ".join(str(x) for x in dv)
    return out


def _resolve_vars(text, defaults):
    for k, v in defaults.items():
        text = text.replace("${" + k + "}", v)
    return text


def _collect_urls(value, defaults, out):
    """递归扫参数值里的 URL（先按变量默认值解析 ${var}），域名去重收集；残留 ${} 未解析的跳过。"""
    if isinstance(value, str):
        for u in _URL_RE.findall(_resolve_vars(value, defaults)):
            host = _urlparse(u).netloc
            if host and "$" not in host and "{" not in host and host not in out:
                out.append(host)
    elif isinstance(value, dict):
        for v in value.values():
            _collect_urls(v, defaults, out)
    elif isinstance(value, list):
        for v in value:
            _collect_urls(v, defaults, out)


def template_preview(tpl):
    """模板预览摘要：逐步 {id, kind, label, desc, risk(, tool)} + domains（去重域名）+ artifacts + uses_model。
    内置模板与「一键存为模板」的自定义模板走同一函数（同一逻辑只留一处）。"""
    defaults = _preview_var_defaults(tpl)
    steps = []
    domains = []
    artifacts = []
    uses_model = False
    for s in tpl.get("steps") or []:
        kind = str(s.get("kind") or "")
        info = _kind_info(kind)
        label, desc = info["label"], info["desc"]
        tool = ""
        params = s.get("params") or {}
        if kind == "plugin.call":
            tool = str(params.get("tool") or "")
            if tool:
                tinfo = _TOOL_INFO.get(tool)
                label = tinfo["label"] if tinfo else f"调用能力：{tool}"
                desc = tinfo["desc"] if tinfo else f"调用引擎工具 {tool}（具体行为见该工具说明）"
        elif kind == "ai.generate":
            uses_model = True
        entry = {"id": s.get("id", ""), "kind": kind, "label": label, "desc": desc,
                 "risk": s.get("risk", "low")}
        if tool:
            entry["tool"] = tool
        steps.append(entry)
        # 风险摘要①：这步参数里的 URL（含 ${变量} 按默认值解析后）→ 去重域名
        _collect_urls(params, defaults, domains)
        # 风险摘要②：make_document → 会生成的产物（按格式出中文名，带标题）
        if kind == "plugin.call" and tool == "make_document":
            args = params.get("args") or {}
            fmt = str(args.get("format") or "").lower()
            what = _FORMAT_CN.get(fmt, fmt or "文档")
            title = str(args.get("title") or "")
            item = what + (f"「{title}」" if title else "")
            if item not in artifacts:
                artifacts.append(item)
    return {"steps": steps, "domains": domains, "artifacts": artifacts, "uses_model": uses_model}

