# -*- coding: utf-8 -*-
"""RPA 录制器：事件采集·去噪·语义化·定位器生成。
复用 OwlAgent 视频创作台的浏览器录制基础设施，在其上增加操作事件采集层。

与各类大模型的协作（用户 2026-08-16 铁律）：
· 视觉模型：录制截图 → 视觉模型看截图推荐最佳定位器（rpa_recommend_locator 工具）。
"""
import re
import time


# ── 事件模型 ──

def make_event(event_type, target=None, value=None, process=None, window=None,
               control_semantics=None, screenshot_anchor=None, timestamp=None):
    """构造一个标准录制事件。"""
    return {
        "type": event_type,  # click / input / select / navigate / scroll / hotkey
        "target": target or "",
        "value": value or "",
        "process": process or "",
        "window": window or "",
        "control_semantics": control_semantics or {},
        "screenshot_anchor": screenshot_anchor or "",
        "timestamp": timestamp or int(time.time() * 1000),
    }


# ── 去噪与合并 ──

_DBL_CLICK_INTERVAL = 400  # ms——两次点击间隔在此内合并为双击
_INPUT_MERGE_INTERVAL = 800  # ms——同一目标连续输入在此内合并
_HOVER_MIN_DURATION = 300  # ms——悬停少于此视为抖动忽略


_DBL_CLICK_SLOP = 6  # 两次点击差几个像素以内仍算同一处（手会抖）


def _same_click_spot(a, b):
    """两次点击是不是同一个键点在同一处。浏览器事件的 target 是选择器文字，直接比；桌面事件比按键和落点——
    控件名和窗口名不比：第一下点完，同一个位置的名字可能已经变了，macOS / Linux 上文件一打开，窗口也换了。"""
    if not (isinstance(a, dict) and isinstance(b, dict)) or a.get("x") is None or b.get("x") is None:
        return a == b
    return (a.get("button") == b.get("button")
            and abs(a["x"] - b["x"]) <= _DBL_CLICK_SLOP and abs(a["y"] - b["y"]) <= _DBL_CLICK_SLOP)


def denoise_events(events):
    """去噪 + 合并：过滤鼠标轨迹/悬停抖动/无意义聚焦；合并连续输入；保留关键手势。
    返回清理后的事件列表（保持原序）。"""
    if not events:
        return []
    out = []
    i = 0
    while i < len(events):
        ev = events[i]
        et = ev.get("type", "")

        # 过滤：非动作事件（纯鼠标移动、短悬停）
        if et in ("mousemove", "hover", "focus", "blur"):
            i += 1
            continue

        # 合并：双击检测（两次 click 同目标且间隔 < DBL_CLICK_INTERVAL）
        # 双击后面窗口里的文件时，第一下会把它点到前台，两下之间夹着「换了窗口」的记录，不能因此当成两次单击。
        j = i + 1
        while et == "click" and j < len(events) and events[j].get("type") == "navigate" and _is_desktop_event(events[j]):
            j += 1
        if et == "click" and j < len(events):
            nxt = events[j]
            if (nxt.get("type") == "click" and _same_click_spot(ev.get("target"), nxt.get("target"))
                    and (not isinstance(ev.get("target"), dict) or ev["target"].get("button", "left") == "left")
                    and nxt.get("timestamp", 0) - ev.get("timestamp", 0) < _DBL_CLICK_INTERVAL):
                merged = make_event("dblclick", target=ev.get("target"), window=ev.get("window"), process=ev.get("process"),
                                    control_semantics=ev.get("control_semantics"),
                                    timestamp=ev.get("timestamp"))
                out.append(merged)
                out.extend(events[i + 1:j])
                i = j + 1
                continue

        # 合并：连续输入（同一目标多次 input 合并为最后一次值）
        if et == "input":
            merged_value = ev.get("value", "")
            j = i + 1
            while j < len(events):
                nxt = events[j]
                if (nxt.get("type") == "input" and nxt.get("target") == ev.get("target")
                        and nxt.get("timestamp", 0) - events[j-1].get("timestamp", 0) < _INPUT_MERGE_INTERVAL):
                    merged_value = nxt.get("value", merged_value)
                    j += 1
                else:
                    break
            merged = make_event("input", target=ev.get("target"), value=merged_value,
                                control_semantics=ev.get("control_semantics"),
                                timestamp=ev.get("timestamp"))
            # 2026-08-19 保真度补全：合并时两类信号绝不丢——ime（任何一段经输入法录的就整段打标）
            # 与顶层 window（回放归位用）。
            if any(events[k].get("ime") for k in range(i, j)):
                merged["ime"] = True
            # T163 同理：secret 只增不减——合并区间里只要有一段落在密码框，整条合并事件就是密文事件
            # （值本来就已经是 ***，合并绝不会把明文带回来）。长度取区间里最后一条记到的。
            if any(events[k].get("secret") for k in range(i, j)):
                merged["secret"] = True
                merged["value"] = "***"
                _sl = [events[k].get("secret_len") for k in range(i, j) if events[k].get("secret_len")]
                if _sl:
                    merged["secret_len"] = _sl[-1]
            for flag in ("blind", "unsure"):
                if any(events[k].get(flag) for k in range(i, j)):
                    merged[flag] = True
            for k in ("window", "process"):
                if ev.get(k):
                    merged[k] = ev.get(k)
            out.append(merged)
            i = j
            continue

        # 其他事件原样保留
        out.append(ev)
        i += 1
    return out


# ── 定位器生成 ──

def generate_locator(event, page_context=None):
    """从事件+页面上下文生成分级定位器。
    返回按优先级排列的 candidates 列表（稳定 ID 最优先·绝对坐标最后降级标红）。"""
    target = event.get("target", "")
    semantics = event.get("control_semantics") or {}
    context = page_context or {}
    candidates = []

    # 1. 稳定 ID（data-testid / id / name）
    stable = semantics.get("data-testid") or semantics.get("id") or semantics.get("name") or ""
    if stable:
        candidates.append({"level": 1, "type": "stable_id", "value": stable})

    # 2. 角色/名称/标签（aria-label / role / title）
    role = semantics.get("role") or ""
    label = semantics.get("aria-label") or semantics.get("title") or ""
    if role and label:
        candidates.append({"level": 2, "type": "role_name", "value": f"{role}[aria-label='{label}']"})

    # 3. 结构路径（CSS 选择器）
    css = semantics.get("css_path") or ""
    if css:
        candidates.append({"level": 3, "type": "structure", "value": css})

    # 4. 附近文字（用于表格/列表内定位）
    nearby = semantics.get("nearby_text") or ""
    if nearby:
        candidates.append({"level": 4, "type": "nearby_text", "value": nearby})

    # 4b. 桌面捕获的控件名（UIA label_at_point）→ nearby_text
    t = event.get("target")
    if not isinstance(t, dict):
        t = {}
    if t.get("label"):
        candidates.append({"level": 4, "type": "nearby_text", "value": str(t["label"])[:80]})
    # 4c. 绝对坐标兜底（质量分红·提示人工复核）
    if t.get("x") is not None and t.get("y") is not None:
        candidates.append({"level": 7, "type": "absolute", "value": f"{int(t['x'])},{int(t['y'])}"})

    # 5. 图像匹配（截图锚点）
    anchor = event.get("screenshot_anchor") or ""
    if anchor:
        candidates.append({"level": 5, "type": "image", "value": anchor})

    # 6. 相对位置
    rel = semantics.get("relative_to") or ""
    if rel:
        candidates.append({"level": 6, "type": "relative", "value": rel})

    # 7. 绝对坐标（最后降级·标红）
    coords = semantics.get("coordinates") or ""
    if coords and not candidates:
        candidates.append({"level": 7, "type": "absolute", "value": coords, "warning": "绝对坐标——分辨率/布局变化易失效"})

    return candidates


# ── 录制质量分数 ──

def recording_quality_score(steps):
    """计算录制质量分数（0.0-1.0）。
    quality = uniqueness(0.4) + stability(0.3) + coverage(0.3)"""
    if not steps:
        return 0.0
    total_uniqueness = 0
    total_stability = 0
    located_count = 0
    for step in steps:
        candidates = step.get("locator_candidates") or []
        if step.get("kind") == "browser.navigate":
            # 网址本身就是稳定地址（2026-08-20：网址升级步按稳定定位器计分，不再算无定位器）——
            # 不怕分辨率/窗口位置变化，质量分如实变好。
            located_count += 1
            uniqueness, stability = 1.0, 1.0
        elif candidates:
            located_count += 1
            # 唯一性：第一级定位器存在=1.0，仅坐标=0.3
            best = candidates[0]
            uniqueness = 1.0 if best["type"] != "absolute" else 0.3
            # 稳定性：稳定 ID=1.0，role_name=0.8，structure=0.5，image=0.3，absolute=0.0
            stability_map = {"stable_id": 1.0, "role_name": 0.8, "structure": 0.5,
                            "nearby_text": 0.6, "image": 0.3, "relative": 0.3, "absolute": 0.0}
            stability = stability_map.get(best["type"], 0.0)
        else:
            uniqueness = 0.0
            stability = 0.0
        total_uniqueness += uniqueness
        total_stability += stability
    n = len(steps)
    avg_uniqueness = total_uniqueness / n
    avg_stability = total_stability / n
    coverage = located_count / n
    score = avg_uniqueness * 0.4 + avg_stability * 0.3 + coverage * 0.3
    return round(score, 2)


def quality_label(score):
    """分数→颜色标签。绿≥0.8 可直接发布；黄 0.5-0.8 需确认；红<0.5 禁止。"""
    if score >= 0.8:
        return "green"
    if score >= 0.5:
        return "yellow"
    return "red"


# ── 事件→DSL 步骤转换 ──

_EVENT_TO_KIND = {
    "click": "browser.click",
    "dblclick": "browser.click",
    "input": "browser.input",
    "select": "browser.select",
    "navigate": "browser.navigate",
    "scroll": "browser.scroll",
    "hotkey": "desktop.hotkey",
}

# 桌面捕获（capture.py·第二十轮）来的事件带 window/坐标——分流到桌面动作族
_DESKTOP_EVENT_TO_KIND = {
    "click": "desktop.click",
    "dblclick": "desktop.click",
    "input": "desktop.type",
    "hotkey": "desktop.hotkey",
}


def _is_desktop_event(ev):
    t = ev.get("target")
    if not isinstance(t, dict):  # 浏览器录制事件的 target 是字符串（选择器）——不是桌面事件
        return False
    # 带着窗口这一项、只是没有名字的也算（点任务栏、在没有标题的窗口里打字），否则会转成空网址、空输入这种必定失败的网页步骤
    return "window" in t or bool(ev.get("window")) or (t.get("x") is not None and t.get("y") is not None)


# ── 网址类操作智能升级（2026-08-20）──
# 真机典型场景：新建标签页 → 地址栏输 www.baidu.com → 回车。全转成桌面坐标步骤太脆
# （换分辨率/窗口移动就废），这里把「桌面打字（合法网址形态）+ 紧跟 desktop.hotkey enter（同窗口·
# 窗口名带浏览器特征）」合成一步 browser.navigate——稳定、不怕布局变化。
# 保守优先（无损降级）：识别不准时照原样留 desktop 步骤，绝不硬转——
#   · 网址形态存疑（无点号 / 含空格 / TLD 不在常见表）一律不升级；
#   · 窗口名不含浏览器特征（页面 / - Microsoft Edge / Chrome / 浏览器）不升级——记事本里输网址绝不冤枉；
#   · 经输入法录入（ime 标）的打字绝不升级——按键流可能是拼音，不是最终上屏文字。

_COMMON_TLDS = frozenset([
    "com", "cn", "net", "org", "io", "co", "ai", "app", "dev", "me", "info", "biz",
    "edu", "gov", "mil", "int", "cc", "tv", "top", "xyz", "vip", "club", "site",
    "online", "store", "shop", "tech", "cloud", "live", "news", "art", "wang",
    "red", "ink", "pro", "mobi", "asia", "name", "pub", "fyi", "group", "ltd",
    "hk", "tw", "mo", "jp", "kr", "uk", "us", "de", "fr", "ru", "au", "ca",
    "sg", "in", "br", "eu", "so", "im", "sh", "ac", "la", "gg", "is", "to",
])

# 窗口名里的浏览器特征（小写比对）：页面 / - Microsoft Edge / Chrome / 浏览器
_BROWSER_WINDOW_HINTS = ("页面", "- microsoft edge", "chrome", "浏览器")
# 程序名里的浏览器特征：macOS 上窗口标题往往只有网页名，只看标题认不出来
_BROWSER_PROCESS_RE = re.compile(r"chrome|chromium|msedge|microsoft edge|safari|firefox|brave|opera|vivaldi|360se|360chrome"
                                 r"|qqbrowser|sogouexplorer|浏览器", re.IGNORECASE)

# 主机形态：可选 http(s)  scheme + 至少两段的域名（每段字母数字连字符）+ 可选端口 + 可选路径/查询/锚
_URL_HOST_RE = re.compile(
    r"^(?:https?://)?([a-z0-9](?:[a-z0-9\-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?)+)"
    r"(?::\d{1,5})?(?:[/?#]\S*)?$", re.IGNORECASE)


def normalize_url_like(value):
    """value 是合法网址形态 → 规范化后的完整 URL（补 https://）；否则返回空串（存疑一律不升级）。"""
    v = (value or "").strip()
    if not v or any(ch.isspace() for ch in v):  # 含空格/空白 → 存疑，不升级
        return ""
    m = _URL_HOST_RE.match(v)
    if not m:
        return ""
    tld = m.group(1).rsplit(".", 1)[-1].lower()
    if tld not in _COMMON_TLDS:  # TLD 不在常见表（含纯数字点串如 IP）→ 存疑，不升级
        return ""
    return v if v.lower().startswith(("http://", "https://")) else "https://" + v


def is_browser_window(window, process=""):
    """是不是浏览器窗口：窗口名带浏览器特征（页面 / - Microsoft Edge / Chrome / 浏览器），或程序名就是某个浏览器。"""
    w = (window or "").strip().lower()
    if not w:
        return False
    return any(h in w for h in _BROWSER_WINDOW_HINTS) or bool(_BROWSER_PROCESS_RE.search(str(process or "")))


def _event_window(ev):
    t = ev.get("target")
    t = t if isinstance(t, dict) else {}
    return str(t.get("window") or ev.get("window") or "").strip()


def _detect_url_upgrades(events):
    """扫描「桌面打字（合法网址）+ 紧跟 desktop hotkey enter（同窗口·浏览器特征）」配对。
    返回 (upgrades, skip)：upgrades={打字事件下标: 规范化 URL}，skip=被吞掉的回车事件下标集。"""
    upgrades = {}
    skip = set()
    for i in range(len(events) - 1):
        ev, nxt = events[i], events[i + 1]
        if i in skip or ev.get("type") != "input" or nxt.get("type") != "hotkey":
            continue
        if not (_is_desktop_event(ev) and _is_desktop_event(nxt)):
            continue
        if ev.get("ime"):  # 输入法录入的按键流可能是拼音——绝不自动升级
            continue
        if ev.get("secret"):  # T163 密码框那段字是 ***（原文没落盘）——绝不当网址升级掉，留给凭据变量那条路
            continue
        if str(nxt.get("value") or "").strip().lower() not in ("enter", "return"):
            continue
        win = _event_window(ev)
        if not win or win != _event_window(nxt):  # 必须同一个窗口
            continue
        if not is_browser_window(win, ev.get("process")):  # 窗口名得带浏览器特征——记事本里输网址绝不冤枉
            continue
        url = normalize_url_like(ev.get("value"))
        if not url:
            continue
        upgrades[i] = url
        skip.add(i + 1)
    return upgrades, skip


def _click_action(ev):
    """点击事件 → 回放动作名：双击、右键、中键各是各的，不能都回放成左键单击。"""
    if ev.get("type") == "dblclick":
        return "dblclick"
    t = ev.get("target") if isinstance(ev.get("target"), dict) else {}
    return {"right": "right_click", "middle": "middle_click"}.get(t.get("button"), "click")


def events_to_dsl_steps(events, collect_credentials=None):
    """把去噪后的事件列表转换为 DSL 步骤列表（含定位器候选）。
    collect_credentials：给个 list，密码框步骤用到的凭据变量名按序回填（同一次录制第 1 个叫「密码」、
    第 2 个「密码2」……）。仍是单返回值（steps），既有调用方与既有测试零改动。"""
    upgrades, skip = _detect_url_upgrades(events)
    steps = []
    creds = collect_credentials if isinstance(collect_credentials, list) else []
    for i, ev in enumerate(events):
        if i in skip:
            continue  # 被网址升级吞掉的回车——并进了上一步 browser.navigate
        if i in upgrades:
            # 打字+回车合成一步稳定的「打开网页」（无损降级的反面：识别成功才换）
            steps.append({
                "id": f"step_{i+1}",
                "kind": "browser.navigate",
                "risk": "low",
                "params": {"url": upgrades[i]},
                "success_check": {"not_empty": True},
                "on_error": "retry",
                "note": "由录制的打字+回车智能识别",
            })
            continue
        if _is_desktop_event(ev):
            if ev.get("type") == "navigate":
                continue  # 桌面窗口切换是上下文噪声，不成步骤
            kind = _DESKTOP_EVENT_TO_KIND.get(ev.get("type", ""), "")
        else:
            kind = _EVENT_TO_KIND.get(ev.get("type", ""), "")
            if kind == "browser.navigate" and not str(ev.get("value") or "").strip():
                continue  # 没有网址的「打开网页」回放必定失败
        if not kind:
            continue
        candidates = generate_locator(ev)
        step = {
            "id": f"step_{i+1}",
            "kind": kind,
            "risk": "low",
            # DSL 契约：locator 是 {定位级别名: 值}（校验按 LOCATOR_LEVELS 查键），
            # 完整候选链（含 level/type）放 locator_candidates 供设计器降级挑选。
            "locator": ({candidates[0]["type"]: candidates[0]["value"]} if candidates else {}),
            "locator_candidates": candidates,
            "params": {"value": ev.get("value", "")},
            "success_check": {"not_empty": True},
            "on_error": "retry",
        }
        # 导航步骤不需要定位器
        if kind == "browser.navigate":
            step["params"]["url"] = ev.get("value", "")
            step.pop("locator", None)
            step.pop("locator_candidates", None)
        # 桌面族参数整形（desktop.click 要 action、type 要文本、hotkey 要键名）
        # 2026-08-19 保真度补全：把「当时哪个窗口」随步骤带上（回放先切到该窗口再动手·窗口不在就
        # 如实注记按当前前台继续，绝不盲打）；经输入法录入的文字打标 ime——按键流≠上屏字（拼音键/候选空格），
        # 预览与编排器会亮「请核对上屏文字」徽章，用户一眼知道哪里要人工确认。
        _tgt = ev.get("target")
        _tgt = _tgt if isinstance(_tgt, dict) else {}  # 浏览器事件的 target 是选择器字符串——容错按空对象走
        _win = str(_tgt.get("window") or ev.get("window") or "").strip()
        if kind == "desktop.click":
            step["params"] = {"action": _click_action(ev)}
            # 坐标必须一直带在在用的定位器里：控件名只用来在回放时先找一找，找不到还得靠坐标。
            # 以前有控件名时只留名字，回放时既没找控件也没移动鼠标，就在光标当前位置点了一下还报成功。
            for c in candidates:
                if c["type"] == "absolute":
                    step["locator"].setdefault("absolute", c["value"])
        elif kind == "desktop.type":
            step["params"] = {"value": ev.get("value", "")}
        elif kind == "desktop.hotkey":
            step["params"] = {"keys": ev.get("value", "")}
        if _win and kind.startswith("desktop."):
            step["params"]["window"] = _win
        # T163 密码框打字 → 凭据变量引用（原文本来就没进过事件，这里只是把 *** 换成可填参的 ${密码N}，
        # 回放前在填参卡填一次即可照跑；认错了也能在编排器把该步的值改回普通文字——不是死路）。
        if ev.get("secret") and kind in ("desktop.type", "browser.input"):
            creds.append("密码" if not creds else "密码%d" % (len(creds) + 1))
            _ref = "${%s}" % creds[-1]
            step["params"]["value"] = _ref
            if kind == "browser.input":
                step["params"]["text"] = _ref  # browser.input 的参数键是 text（dsl.validate_node 按 text 校验）
            step["params"]["secret"] = True
            step["note"] = ("录制时没看清这里是不是密码框，按密码处理了，原文没有存盘。是密码就在运行时填；不是的话，把这一步的内容改成要打的字"
                            if ev.get("unsure") else "录制时识别为密码框——原文未落盘，运行时在填参卡填入")
            if ev.get("blind"):
                step["note"] += ("。系统在密码框里不让程序看到按键，所以当时如果是按回车登录的，那一下也没录到：请检查后面要不要补一步「按快捷键 enter」")
        if kind == "desktop.type" and ev.get("ime"):
            step["params"]["ime"] = True
        steps.append(step)
    return steps


def create_flow_from_recording(events, flow_name="录制的流程", meta=None):
    """完整链路：原始事件 → 去噪 → 生成定位器 → 转 DSL 步骤 → 组装流程草稿。
    meta：录制会话的 meta.json（capture.write_session_meta）——有有效分辨率就并进
    recording_metadata，回放预检据此对照「分辨率变没变」；没给/是 0 就不带（不编造）。"""
    cleaned = denoise_events(events)
    creds = []  # T163：密码框步骤引用的凭据变量名（按序·下面据此声明 credential 型变量）
    steps = events_to_dsl_steps(cleaned, collect_credentials=creds)
    score = recording_quality_score(steps)
    metadata = {
        "original_event_count": len(events),
        "cleaned_event_count": len(cleaned),
        "step_count": len(steps),
        "quality_score": score,
        "quality_label": quality_label(score),
    }
    try:
        sw = int((meta or {}).get("screen_w") or 0)
        sh = int((meta or {}).get("screen_h") or 0)
        if sw > 0 and sh > 0:
            metadata["screen_w"] = sw
            metadata["screen_h"] = sh
    except (TypeError, ValueError):
        pass
    if (meta or {}).get("platform"):
        metadata["platform"] = str(meta["platform"])[:16]   # 换一种系统回放时，预检据此提醒快捷键和坐标可能不适用
    draft = {
        "name": flow_name,
        "risk_level": "low",
        "steps": steps,
        "recording_metadata": metadata,
    }
    if creds:
        # 密码原文一个字都没落盘——这里补上对应的凭据变量声明，草稿一生成就是「填一次密码即可跑」的完整流程
        draft["variables"] = {
            n: {"type": "credential", "desc": "录制时按密码处理，运行时填入", "default": ""}
            for n in creds
        }
    return draft
