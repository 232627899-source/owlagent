# -*- coding: utf-8 -*-
"""只出 side 事件、真活由后端干的工具族（2026-09-22 从 tools.py 等价拆出）。

manage_todo（待办增删由后端落库，引擎只回执）、create_scheduled_task（产出 side.schedule，后端按用户时区建任务；
含 T142 登记查重与 _norm_job_text）、send_file（工作区文件做成下载卡 side.file）、deploy_local_model（经本机 Ollama
拉模型，产出 side.local_model_deploy 由后端登记）。四只工具都不改 tools 的状态，只读它的可变全局 / 共享函数。

★ 为什么拆：tools.py 是热点文件、有封顶棘轮门禁（拆前 4198 行 / 封顶 4227）。
★ 访问面不变：tools.py 用 `from .sidetools import (...)  # noqa: F401` 原样再导出，TOOLS 登记表 "execute" 与
  测试的 tools.tool_send_file / tools._norm_job_text 等一字不用改；源码族门禁按再导出闭包把本文件并进 engineTools 族。
★ 可变全局与共享函数留在 tools.py 一处（_SCHEDULED_TASKS 由 set_scheduled_tasks 整体重绑、_task_status 由 cli 接线），
  族内一律 `_t.NAME` 运行期取——测试重置 / 打桩 tools.X 照样生效（缝名与全仓族模块一致）。
"""
import base64
import os
import re

from . import fsafety
from .procutil import decode_output as _decode_output  # 子进程输出解码唯一真源
from . import tools as _t  # 运行期读 tools 的可变全局/共享函数（缝名 _t 与全仓族模块一致·regression-chat 完整性闸按它核对）


def tool_manage_todo(args):
    # 06 篇 §四「管理待办」：待办的实际增/改/删由后端完成（引擎只发出 todo 事件）；这里只回执给模型。
    # 未完成待办由后端每轮注入上下文，模型直接看得见，无需在此返回清单（引擎侧本就无法反查后端）。
    action = (args.get("action") or "").strip().lower()
    text = (args.get("text") or args.get("item") or args.get("todo") or "").strip()
    if action not in ("add", "done", "remove"):
        return "错误：action 必须是 add（新增待办）、done（标记完成）或 remove（删除）之一。"
    if not text:
        return "错误：请在 text 里给出待办内容（新增），或要匹配的关键词/原话（完成、删除）。"
    if action == "add":
        return "好的，已记进待办：" + text
    if action == "done":
        return "好的，已把待办「" + text + "」标记为完成。"
    return "好的，已从待办里删掉「" + text + "」。"


def _norm_job_text(s):
    """判重归一化——**与后端 jobs/store.ts 的 normalizeJobText 同一把尺**（两侧测试用同一批样本逐条对齐）：
    去空白、转小写、剥引号与常见标点。「每日 早报」与「每日早报」是同一件事；
    「每天8点写周报」与「每天8点写周报并抄送张总」归一后仍不相等＝两件事，绝不互相吞掉。"""
    return re.sub(
        r"[「」『』“”\"'‘’（）()【】\[\]，,。.、!！?？:：;；~～·\-_]",
        "",
        re.sub(r"[\s　]+", "", str(s or "").lower()),
    )


def tool_deploy_local_model(args):
    """部署本地大模型（用户 2026-07-31 明令「让 owlagent 自己下载本地大模型、自己部署」）：
    经本机 Ollama 把模型拉下来、登记进用户的模型列表（Ollama 本地服务商），即配即用。
    没装 Ollama → 如实给下载指引、绝不假装部署成功。"""
    model = (args.get("model") or "").strip()
    if not model:
        return "请给出要部署的模型名（如 qwen2.5:7b、llama3.1:8b、deepseek-r1:7b——可在 ollama.com/library 查全）。"
    import shutil as _sh
    import subprocess as _sp

    exe = _sh.which("ollama")
    if not exe:
        return ("本机还没装 Ollama（本地模型的运行环境）。请先到 https://ollama.com/download 下载安装"
                "（免费、一键装、装上即用），装好后跟我说一声，我就接着把「%s」拉下来部署好。" % model)
    _t._task_status(f"正在拉取本地模型 {model}（几个 GB，几分钟到几十分钟）…")
    try:
        p = _t._procutil_run([exe, "pull", model], capture_output=True, timeout=3600)
    except _sp.TimeoutExpired:
        return (f"拉取 {model} 超过 60 分钟还没完（网络慢或模型太大）。可以稍后再发一次「部署 {model}」"
                "——Ollama 支持断点续拉，会从断点接着下。")
    except Exception as e:  # noqa: BLE001
        return f"拉起 ollama 失败：{e}"
    if p.returncode != 0:
        err = _decode_output((p.stderr or b"") + (p.stdout or b"")).strip()[:300]
        return (f"ollama 拉取「{model}」没成功：{err or '未知原因'}。"
                "多半是模型名写错了——到 https://ollama.com/library 查一下正确名字再发我。")
    return {
        "text": f"本地模型「{model}」已拉取完成，正在登记进模型列表（Ollama 本地·免密钥）…",
        "side": {"local_model_deploy": {"model": model, "baseURL": "http://127.0.0.1:11434/v1"}},
    }


# 有副作用、不花钱的三件也能试运行（2026-09-27·自检提示词第二版）：定时任务一登记就会到点执行（可能往外发消息）、方案卡 30 秒不选
#   就按推荐自动开工、多模型会诊会真调好几个模型——自检和用户「先看看」原先都没法安全地测。dry_run=true：各工具在自己函数里
#   与真做同一处核对，什么都不真发生（不登记 / 不发卡 / 不调模型）；run_tool 统一收口（side_dry_run），只取文字、不带任何事件。
SIDE_DRY_RUN_TOOLS = ("create_scheduled_task", "propose_plans", "consult_models", "make_document")  # 出文件：PPT 默认配图要花钱（2026-09-28 本机自检 F-22）
SIDE_DRY_RUN_PARAM = {"type": "boolean", "description": "可选。true＝只核对，什么都不真发生（不登记任务 / 不发方案卡 / 不调用模型 / 不出文件）；用户要先看看或做自检时用，平常别带"}


def is_dry_run(args):
    return str((args or {}).get("dry_run") or "").strip().lower() in ("1", "true", "yes", "on")


def side_dry_run(tool, args):
    """三件有副作用的工具试运行的统一出口：工具自己按 dry_run 只核对；这里只取文字、绝不带任何事件。
    工具在核对前就早早回了话（缺参数 / 配置不够）时，照样写明这是试运行、真做时会这样回。"""
    out = tool["execute"](dict(args, dry_run=True))
    text = str((out.get("text") if isinstance(out, dict) else out) or "")
    return text if text.startswith("【试运行") else "【试运行】什么都没真发生；真做时会这样回：" + text


def tool_create_scheduled_task(args):
    """把用户的定期/一次性需求登记成定时任务：返回 side.schedule 让后端落库到调度器（按用户时区跑）。
    本工具不直接写盘——只产出 schedule 事件，由有用户上下文的后端创建任务（净室分层）。
    **重复**用 schedule(cron)；**一次性**用 after_minutes（如「30 分钟后」=30、「2 小时后」=120）。"""
    name = (args.get("name") or "").strip()[:80]
    prompt = (args.get("prompt") or "").strip()[:4000]
    schedule = (args.get("schedule") or "").strip()[:120]
    output = (args.get("output") or "").strip()[:400]
    if not name or not prompt:
        return "没能创建定时任务：缺少任务名称或要做的事。"
    dry = is_dry_run(args)  # 试运行：下面与真登记同一处核对，只是最后不产出登记事件
    # 一次性触发（§2.2）：after_minutes＝相对现在多少分钟后跑一次。只在**没给重复 cron**时才当一次性（给了 cron 以重复为准）。
    am = args.get("after_minutes", args.get("afterMinutes"))
    try:
        am = int(am) if am is not None else 0
    except (TypeError, ValueError):
        am = 0
    run_at = None
    if am and not schedule:
        am = max(1, min(am, 366 * 24 * 60))  # 1 分钟 ~ 一年
        import time as _tm  # 别叫 _t：那是本模块读 tools 的缝名
        run_at = int(_tm.time() * 1000) + am * 60_000
    sched = {"name": name, "prompt": prompt, "schedule": schedule}
    if output:
        sched["output"] = output
    if run_at:
        sched["runAt"] = run_at
    if run_at:
        import datetime as _dtm
        _bj = _dtm.datetime.fromtimestamp(run_at / 1000, _dtm.timezone(_dtm.timedelta(hours=8))).strftime("%m-%d %H:%M")
        when = f"约 {am} 分钟后、{_bj}（北京时间）触发一次，执行完不重复"
    elif schedule:
        when = "计划 " + schedule
    else:
        when = "仅手动运行（未给重复计划）"
    # ★T142 登记查重（与后端 jobs/store.ts findDuplicate 同一把尺）：已有同样的任务就**直说已有**，
    #   绝不谎称"已登记"，也**不再产出 side.schedule**（不往后端丢第二次登记事件）。
    #   只认严格相等（同计划 + 同名或同指令）——「写周报」与「写周报并抄送张总」是两件事，绝不互相吞掉。
    _nm, _pr = _norm_job_text(name), _norm_job_text(prompt)
    dup = None
    for _j in _t._SCHEDULED_TASKS:
        if (str(_j.get("schedule") or "").strip()) != schedule:
            continue
        if not schedule:
            _ra = _j.get("runAt")
            if bool(_ra) != bool(run_at):
                continue
            if _ra and run_at and abs(int(_ra) - int(run_at)) > 60_000:
                continue
        if _norm_job_text(_j.get("name")) == _nm or (_j.get("prompt") and _norm_job_text(_j.get("prompt")) == _pr):
            dup = (
                f"已有同样任务「{_j.get('name')}」（去向：{_j.get('output') or '当前对话窗口'}），没有重复登记。"
                "要改去向、改时间，还是确实再加一条？问一句用户再动手。"
            )
            break
    if dry:
        # 查重结论一律写明（2026-09-27 云端自检 F-10：没重复时一个字不提，看不出查过没有）；同一时间已有别的任务顺带点一句
        _same = [str(_j.get("name") or "") for _j in _t._SCHEDULED_TASKS if schedule and str(_j.get("schedule") or "").strip() == schedule]
        _n = len(_t._SCHEDULED_TASKS)
        _ok = ((f"和已有的 {_n} 条定时任务都不重复" if _n else "现在还没有已登记的定时任务，不会重复")
               + (f"（同一时间还有「{'」「'.join(_same[:3])}」，做的事不一样、不算重复）" if _same else "")
               + "；真做时会这样登记，去掉 dry_run 再调一次就是真登记。")
        return ("【试运行·定时任务】只核对了，没登记，也不会到点执行。\n"
                f"任务「{name}」：{when}；结果发到：{output or '当前对话窗口'}；要做的事：{prompt[:120]}{'…' if len(prompt) > 120 else ''}\n"
                + ("真做时会被拦下：" + dup if dup else _ok))
    if dup:
        return dup
    return {
        "text": f"已登记定时任务「{name}」（{when}）。可在「定时任务」面板查看、暂停或删除。",
        "side": {"schedule": sched},
    }


def tool_send_file(args):
    """把工作区内的成品发成下载卡片；大文件只传磁盘路径，由后端流式入库。"""
    import os as _os

    path = (args.get("path") or args.get("file") or args.get("filename") or "").strip()
    if not path:
        return "没给要发送的文件路径（path）。请填工作区里的文件名，如「合并结果.xlsx」。"
    try:
        full = fsafety.resolve_for_read(path)
        root = fsafety.managed_root().resolve()
    except fsafety.SafetyError as e:
        return str(e)
    if full != root and root not in full.parents:
        return (
            f"send_file 只发**对话工作区内**的文件（脚本产出就落在这里）。「{path}」在工作区之外；"
            "要把它交给用户，请用相对文件名（如「结果.xlsx」），或先把它 write_file 到工作区再发。"
        )
    if (not full.is_file()) or full.is_dir():
        return f"要发送的文件不存在、或那是个文件夹：{path}。请先确认脚本已把它写到工作区，再用它的文件名来发。"
    size = full.stat().st_size
    if size <= 0:
        return f"「{path}」是空文件（0 字节），没什么可发的。请先确认脚本真的把内容写进去了。"

    from .convmirror import _MIRROR_VIDEO_EXTS

    base = full.name
    ext = full.suffix.lower().lstrip(".")
    display_stem = full.stem if ext else base
    if ext in _MIRROR_VIDEO_EXTS and _t._VIDEO_FORMAT:
        import uuid

        from .videoformat import VideoFormatError, apply_video_format

        profile = _t._VIDEO_FORMAT
        container = str(profile.get("container") or "mp4").lower()
        container = container if container in {"mp4", "mov"} else "mp4"
        formatted = full.with_name(f".{full.stem}.{uuid.uuid4().hex}.formatted.{container}")
        try:
            apply_video_format(str(full), str(formatted), profile, profile.get("logoB64"), apply_dimensions=True)
        except (VideoFormatError, ValueError, TypeError, OSError) as e:
            return f"视频按默认格式输出失败，未把未处理的原片冒充成品：{e}"
        full = formatted
        ext = container
        size = full.stat().st_size
    base = f"{display_stem}.{ext}" if ext else display_stem
    card = {
        "name": display_stem,
        "mime": _t._guess_mime_for_download(base, ext),
        "ext": ext,
        "src_path": str(full),
    }
    if size > _t._CMD_CARD_MAX_BYTES:
        card["source_path"] = str(full)
    else:
        try:
            data = full.read_bytes()
        except OSError as e:
            return f"读取要发送的文件失败：{path}（{e}）"
        card["b64"] = base64.b64encode(data).decode("ascii")
    return {
        "text": f"已把「{base}」（{_t._fmt_size(size)}）做成可下载文件卡片发给用户。简短告诉用户可以下载即可，别把内容重复贴出来。",
        "side": {"file": card},
    }


# 技能正文保存前的清洗（2026-09-24 自检 P13）：「文字里不出现 * # 记号、段落之间不留空行」原先写在说明书里让模型背，
#   改由这里确定性地做——行首标题记号 #、成对的粗体 **、行首「* 」列表记号去掉，空行合并；
#   紧挨着数字 / 字母的 **（如 2**10 这类算式）不当粗体动。「自评不到 95 分重做」没法核实，改成回执列出按标准还没写到的几段。
_SKILL_SECTIONS = ("定位", "使命", "能力", "不做", "输入", "识别", "流程", "判断", "输出", "适配", "纠偏", "约束", "使用")


def clean_skill_text(t):
    lines = []
    for ln in str(t or "").splitlines():
        s2 = re.sub(r"^\s{0,3}#{1,6}\s+", "", ln)
        s2 = re.sub(r"^(\s*)\*\s+", r"\1", s2)
        s2 = re.sub(r"(?<![0-9A-Za-z*])\*\*(?=\S)(.+?)(?<=\S)\*\*(?![0-9A-Za-z*])", r"\1", s2)
        if s2.strip():
            lines.append(s2.rstrip())
    return "\n".join(lines)


def missing_skill_sections(t):
    """按《超级智能体架构师 3.0》标准该写到的几段，这份指令里一个关键词都没出现的（粗查·只作提醒、绝不挡保存）。"""
    return [k for k in _SKILL_SECTIONS if k not in (t or "")]


# 技能正文里引用了模型手上没有的东西（2026-09-27 第三份本机自检 F-20）：从别处搬来的技能常写着别家的工具名（Read / Bash / Grep…）、
#   「技能二 / 技能八」这类编号（技能之间只按名字认）、「本文件夹 / 上两级」这类相对位置（技能存在技能库里，不在哪个文件夹）、
#   这台电脑上没有的路径。建技能时在回执里逐项点出来——只作提醒、照样保存。云端不替人探本机路径在不在（只说用不上）。
_FOREIGN_TOOLS = {"Read": "read_file", "Write": "write_file", "Edit": "edit_file", "MultiEdit": "edit_file", "NotebookEdit": "edit_file",
                  "Bash": "run_command", "Grep": "search_files", "Glob": "search_files", "WebFetch": "web_fetch", "WebSearch": "web_search",
                  "TodoWrite": "manage_todo"}
_FOREIGN_TOOL_RE = re.compile(r"(?<![A-Za-z0-9_\-./])(%s)(?![A-Za-z0-9_\-])" % "|".join(sorted(_FOREIGN_TOOLS, key=len, reverse=True)))
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_SKILL_ORDINAL_RE = re.compile(r"技能(?:[一二三四五六七八九十]{1,3}|\d{1,2})(?=[/／、，。,.;；:：）)」』\s]|$|的|里|中|调用|和|与|或)")
_REL_PLACE_RE = re.compile(r"本文件夹|本目录|同一?目录|上[一两二三]级(?:目录|文件夹)?|上级目录|当前目录")
_PATH_TAIL = r"[^\s，。；、,;）)」』\"'<>|*?]+"
_ABS_PATH_RE = re.compile(r"(?<![A-Za-z])[A-Za-z]:[\\/]" + _PATH_TAIL
                          # macOS / Linux 的绝对路径只认常见的几个开头，免得把「和/或」「/api/xxx」当成路径
                          + ("" if os.name == "nt" else r"|(?<![\w.~:/])(?:~|/(?:Users|home|Volumes|mnt|media|private|tmp|var|opt|srv|data))/" + _PATH_TAIL))
# 臆造 / 从别处搬来的工具名（2026-09-27 云端自检 F-08：「用 NotionSync 工具同步」没点出来）：形如工具名的英文标识——大小写拼接
#   （两段以上大写开头）或带下划线——紧跟着「工具 / 插件」、又不是这里有的工具：模型照着写必然调不到。与后端体检同一把尺。
# 形如工具名的英文标识：① 大小写拼接 / 带下划线、又紧跟「工具 / 插件」；② 驼峰写法、名字本身以 Tool / Plugin 结尾（2026-09-27 本机自检：
#   「用 FooBarTool 处理」没点出来）。与后端 selfcheck/skill-refs.ts 的 TOOLISH_RE 同一把尺（共用语料钉着）。
_TOOLISH_RE = re.compile(r"(?<![A-Za-z0-9_\-./])(?:([A-Za-z][a-z0-9]*(?:[A-Z][a-z0-9]+)+|[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+)\s*(?:工具|插件)"
                         r"|([A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)*(?:Tool|Plugin))(?![A-Za-z0-9_]))")
# ③ 「工具 / 插件」后面紧跟的英文名（「调用第三方工具AlphaTool与BetaTool」·2026-09-28 云端自检 F-003）：用「与 / 和 / 及 / 、 / ， / /」
#   连着的一串都算；Excel / PDF / Python 这类格式名、语言名不算（写着它们多半是在说格式，不是在点名工具）。与后端同一把尺。
_TOOL_AFTER_RE = re.compile(r"(?:工具|插件)\s*[：:「“\"']?\s*([A-Za-z][A-Za-z0-9_.\-]{1,40}(?:\s*(?:与|和|及|、|,|，|/)\s*[A-Za-z][A-Za-z0-9_.\-]{1,40})*)")
_TOOL_SEP_RE = re.compile(r"\s*(?:与|和|及|、|,|，|/)\s*")
_TOOL_GENERIC = frozenset(("excel", "word", "ppt", "pptx", "pdf", "api", "sdk", "url", "http", "https", "json", "csv", "md", "markdown",
                           "txt", "html", "docx", "xlsx", "xls", "doc", "python", "py", "js", "javascript", "node", "sql"))


def skill_foreign_refs(t):
    """技能正文里引用了模型手上没有的东西 → 一条条说明（空＝没有）。粗查、只作提醒，绝不挡保存。"""
    import os

    t = str(t or "")
    out = []
    hit = []
    for m in _FOREIGN_TOOL_RE.finditer(t):  # 紧挨着（隔空格）的是汉字或中文括号才算——夹在中文句子里的工具名；英文句子里的 Read / Edit 不算
        before, after = t[:m.start()].rstrip()[-1:], t[m.end():].lstrip()[:1]
        if m.group(1) not in hit and ((before and (_CJK_RE.match(before) or before in "「『（(、")) or (after and (_CJK_RE.match(after) or after in "」』）)、"))):
            hit.append(m.group(1))
    if hit:
        out.append("别家的工具名 %s（这里对应的是 %s）" % ("、".join(hit), "、".join(dict.fromkeys(_FOREIGN_TOOLS[x] for x in hit))))
    have = set(getattr(_t, "TOOLS", {}) or {}) | {str(m.get("name") or "") for m in (getattr(_t, "_MCP_SPECS", None) or [])}
    names = [m.group(1) or m.group(2) for m in _TOOLISH_RE.finditer(t)]
    for m in _TOOL_AFTER_RE.finditer(t):
        names += [x.strip(".-") for x in _TOOL_SEP_RE.split(m.group(1)) if x.strip(".-").lower() not in _TOOL_GENERIC]
    unknown = list(dict.fromkeys(n for n in names if n and n not in have and n not in _FOREIGN_TOOLS))
    if unknown:
        out.append("这里没有的工具 %s（没有叫这个的工具，照着写会调不到——改成这里有的工具，或删掉这句）" % "、".join(unknown[:4]))
    nums = list(dict.fromkeys(m.group(0) for m in _SKILL_ORDINAL_RE.finditer(t)))
    if nums:
        out.append("「%s」这类编号（技能之间只按名字认——写成对方的技能名）" % "」「".join(nums[:4]))
    places = list(dict.fromkeys(m.group(0) for m in _REL_PLACE_RE.finditer(t)))
    if places:
        out.append("「%s」这类相对位置（技能存在技能库里、不在哪个文件夹——写成完整路径，或写明是哪份文件）" % "」「".join(places[:3]))
    paths = list(dict.fromkeys(m.group(0).rstrip(".:：") for m in _ABS_PATH_RE.finditer(t)))
    if paths and os.environ.get("OWLAGENT_PUBLIC_MODE") == "1":
        out.append("本机路径 %s（云端只认本对话工作区，这类路径用不上）" % "、".join(paths[:3]))
    elif paths:
        gone = [p for p in paths if not os.path.exists(os.path.expanduser(p))]
        if gone:
            out.append("这台电脑上找不到的路径 %s" % "、".join(gone[:3]))
    return out
