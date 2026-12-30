# -*- coding: utf-8 -*-
"""
studiosub —— 录屏创作台·字幕族（2026-08-27 从 studio.py 等价拆出·第一族）：
ASR→逐句 cues（cues_from_asr_segments·口头禅/填充词剔除 filler_auto_edl）、文本→行拆分（split_text_to_lines·中英混排按词不按字母）、
一键智能挑选字幕配图/配视频（build_pick_highlights_user/parse_pick_highlights）、字幕纠错 LLM 对（build_subtitle_correction_system/parse/apply）、
字幕样式规整（normalize_subtitle_look·颜色/字号/位置五档）、单行布局（one_line_cues/layout_subtitles·画布自适应）、
序列化四格式（cues_to_srt/cues_to_vtt/cues_to_ass·ASS 带样式覆盖）与回读（parse_srt）。
纯函数零状态；studio.py 顶部原样再导出全部公开名（cli_studio 与测试的 studio.XXX 直引零改动）。
"""
import json
import re

# —— 与 studio.py 同一份口径的共享常量（从 studio 顶部平移·消费者不变）——
ASPECT_LANDSCAPE = "16:9"
BRAND_FONT = "Noto Sans SC"  # 字幕默认字体：开源可商用思源黑体（SIL OFL），绝不用需授权字体（与 screencut 烧字幕口径一致）
DEFAULT_MIN_DWELL_MS = 1200  # 智能剪辑：停顿最短阈值（毫秒）——短于此不剪（与 studio 纯核心口径一致）
DEFAULT_MAX_CPL = 20         # 字幕单行最大字符数上限（默认·可按画布/字号调）

# 画面比例解析（2026-08-30 清创时从 studio.py 平移至此）：_ratio_dims 依赖它——此前 studiosub 版
# _ratio_dims 一直因缺它跑不通（NameError），全靠 studio.py 里的克隆版在跑；现在真源扶正、依赖单向无环。
_ASPECT_RE = re.compile(r"^\s*(\d{1,5})\s*:\s*(\d{1,5})\s*$")


def parse_aspect(aspect: str) -> tuple[int, int]:
    """把画面比例字符串 "宽:高"（如 "16:9" / "9:16" / "1:1" / 自定义 "7:3"）解析成正整数比例 (w, h)。
    空 / 非法 / 含 0 一律回退横屏 16:9（绝不返回 0 或负数，供尺寸换算安全用）。纯函数。"""
    m = _ASPECT_RE.match(aspect or "")
    if not m:
        return (16, 9)
    w, h = int(m.group(1)), int(m.group(2))
    if w <= 0 or h <= 0:
        return (16, 9)
    return (w, h)


# 与 timeline.ts 同步，设备型号、尺寸链、数值和单位视为一个词。
_TOKEN_RE = re.compile(r"[0-9]+(?:\.[0-9]+)?(?:[×~\-–—][0-9]+(?:\.[0-9]+)?)*(?:[ \t]?(?:毫米|厘米|千米|千克|公斤|公里|米|吨|秒|台|层|次|kg|mm|cm|km|m/s|m|kWh|kW|Hz|°C|%|℃))(?![A-Za-z0-9])|[A-Za-z0-9]+(?:[._/×\-–][A-Za-z0-9]+)*|\s+|[^A-Za-z0-9\s]")
_SENT_RE = re.compile(r"[^。！？!?\n]+[。！？!?]?")

# 标点绝不落句首（用户 2026-07-19）：每段字幕从标点结尾断开——标点只放句中或句尾、绝不放句首。
_LINE_LEAD_PUNCT = "，。！？；、：,.!?;:%）)]」』”’…—·~～"


def _strip_lead_punct(lines: list) -> list[str]:
    """断行/断句后兜底（同一铁律只此一处）：把每行行首的标点挪回上一行行尾（于是上一行以标点收尾、本行不再以标点开头）；
    全文本身就以标点开头时剥掉那句首标点；整行全是标点则并入上一行（纯标点不单独成字幕）。纯函数。"""
    out: list[str] = []
    for ln in lines or []:
        s = (ln or "").strip()
        if not s:
            continue
        i = 0
        while i < len(s) and s[i] in _LINE_LEAD_PUNCT:
            i += 1
        lead, rest = s[:i], s[i:].strip()
        if lead and out:
            out[-1] = out[-1] + lead  # 行首标点并回上一行行尾（上一行以标点结尾）
        if rest:
            out.append(rest)
    return out


def split_text_to_lines(text: str, max_cpl: int) -> list[str]:
    """CJK 感知断行：中文按字断，连续 ASCII 单词整体不拆（OwlAgent 不会被劈成 OwlAgen/t）。
    每行长度尽量 ≤ max_cpl（比 max_cpl 还长的单个英文词允许独占一行）。
    尾部标点随前词，绝不让某一行以标点开头（标点收尾在上一行·用户 2026-07-19）。"""
    text = (text or "").strip()
    if not text:
        return []
    max_cpl = max(1, int(max_cpl))
    # 把停顿和收尾标点附到前一个词上，保留原来的词间空格。
    words = []
    gap = ""
    for token in _TOKEN_RE.findall(text):
        if token.isspace():
            gap = " "
        elif token in _LINE_LEAD_PUNCT:
            if words:
                words[-1] += gap + token
            gap = ""
        else:
            words.append(gap + token)
            gap = ""
    if not words:
        return []
    # 先计算最少段数，再从后向前移动断点。优先在停顿处切，不把一两个字留成单独一帧。
    cuts = [0]
    used = 0
    for i, word in enumerate(words):
        if used and used + len(word.rstrip(_LINE_LEAD_PUNCT)) > max_cpl:
            cuts.append(i)
            used = 0
        used += len(word if used else word.lstrip())
    cuts.append(len(words))
    for k in range(len(cuts) - 2, 0, -1):
        lo, mid, hi = cuts[k - 1 : k + 2]
        right = len("".join(words[mid:hi]).strip())
        short = right - len(words[hi - 1]) + len(words[hi - 1].rstrip(_LINE_LEAD_PUNCT)) <= min(3, max_cpl // 3)
        left = len("".join(words[lo:mid]).strip())
        best = 2 * max_cpl
        for j in range(mid, lo, -1):
            if right > max_cpl:
                break
            pause = words[j - 1][-1] in "，。！？；：、,.!?;:"
            if min(left, right) >= max(2, (left + right) // 4) and (short or pause):
                cost = abs(left-right) + (0 if pause else max_cpl)
                if cost < best:
                    cuts[k], best = j, cost
            right += len(words[j - 1].lstrip()) + int(words[j].startswith(" "))
            left -= len(words[j - 1])
    return ["".join(words[i:j]).strip() for i, j in zip(cuts, cuts[1:])]


def _split_sentences(text: str) -> list[str]:
    parts = [p.strip() for p in _SENT_RE.findall(text or "")]
    return _strip_lead_punct([p for p in parts if p])


def cues_from_asr_segments(segments: list) -> list[dict]:
    """把 ASR 段（{start,end,text}，句/段级时间）转成字幕 cue。
    单句 → source=asr 原样；单段多句 → 逐句时间按字数比例**诚实派生**，source=asr-derived（见 SUBTITLE_TIMING_NOTE）。"""
    out: list[dict] = []
    for seg in segments or []:
        start = int(seg.get("start", 0))
        end = int(seg.get("end", start))
        text = (seg.get("text") or "").strip()
        if not text:
            continue
        sentences = _split_sentences(text)
        if len(sentences) <= 1:
            out.append({"start": start, "end": end, "text": text, "source": "asr"})
            continue
        total_chars = sum(len(s) for s in sentences) or 1
        dur = max(0, end - start)
        cursor = start
        for i, s in enumerate(sentences):
            if i == len(sentences) - 1:
                s_end = end
            else:
                s_end = cursor + int(round(dur * len(s) / total_chars))
                s_end = min(max(s_end, cursor), end)
            out.append({"start": cursor, "end": s_end, "text": s, "source": "asr-derived"})
            cursor = s_end
    return out


# —— 口头禅/语气词检测（用户 2026-07-19：一键智能剪辑自动去除「无效口头禅或停顿的语气词（类似嗯嗯啊啊等）」）——
#   只认「整句都是语气词」的识别段；只要句里有一个实义字就绝不算——宁可漏判、绝不错杀真内容。
_FILLER_TOKENS = ("嗯嗯", "啊啊", "呃呃", "额额", "那个", "嗯", "呃", "啊", "额", "唉", "哎", "哦", "噢", "哼", "哈")
_FILLER_STRIP_RE = re.compile(r"[，。！？；、：,.!?;:%（）()\[\]「」『』”’…—·~～\s-]")


def is_filler_utterance(text: str) -> bool:
    """整句（剥掉标点/空白后）只由语气词/口头禅堆成 → True（如「嗯」「嗯嗯啊」「那个那个」）。
    含任何实义字即 False（保守红线：绝不错杀真内容）。空串/纯标点 → False。"""
    t = _FILLER_STRIP_RE.sub("", text or "")
    if not t:
        return False
    i = 0
    while i < len(t):
        for tok in _FILLER_TOKENS:  # 贪心最长匹配（_FILLER_TOKENS 已按长的在前排好）
            if t.startswith(tok, i):
                i += len(tok)
                break
        else:
            return False
    return True


def filler_auto_edl(asr_segments: list, total_ms: int) -> dict:
    """把「整句都是口头禅/语气词」的语音识别段折算成剪辑决策（action=cut·毫秒）——
    与 silence_auto_edl（剪停顿）同形，供一键智能剪辑一并应用；没有口头禅 → 空清单（诚实·不硬凑）。"""
    segments: list[dict] = []
    k = 0
    for seg in asr_segments or []:
        if not isinstance(seg, dict):
            continue
        text = str(seg.get("text") or "")
        if not is_filler_utterance(text):
            continue
        try:
            s, e = int(seg.get("start", 0)), int(seg.get("end", 0))
        except (TypeError, ValueError):
            continue
        s, e = max(0, s), min(max(0, e), max(0, int(total_ms)))
        if e - s < 100:  # 不足 0.1 秒的碎段不剪（剪了也听不出·还白折腾对齐）
            continue
        segments.append({"segId": f"fil{k}", "start": s, "end": e, "action": "cut",
                         "reason": f"口头禅/语气词（「{text.strip()[:12]}」·整句无实义内容，自动检测）"})
        k += 1
    # 相邻/重叠的口头禅段合并（同一逻辑只留一处：规整与 silence/edl 同口径）
    segments.sort(key=lambda x: x["start"])
    merged: list[dict] = []
    for seg in segments:
        if merged and seg["start"] <= merged[-1]["end"]:
            merged[-1]["end"] = max(merged[-1]["end"], seg["end"])
        else:
            merged.append(dict(seg))
    for i, seg in enumerate(merged):
        seg["segId"] = f"fil{i}"
    return {"segments": merged}


# —— 重点句挑选（用户 2026-07-19：重要的内容自动配图、关键内容自动生成视频作画中画·与字幕关联性强）——
PICK_HIGHLIGHTS_SYS = (
    "你在为一段讲解视频挑选「最值得配画面」的字幕句。给你带编号的逐句字幕，请挑："
    "①images——内容重要、适合配一张说明性图片的字幕（如核心概念、关键卖点、重要步骤）；"
    "②videos——最最关键、值得用一段生成的视频画面来演示的字幕（只挑最有表现力的少数）。"
    "严格只输出一个 JSON 对象：{\"images\":[编号…],\"videos\":[编号…]}，编号为整数、从 0 开始；"
    "不要超过要求的数量；宁缺毋滥，挑不出就给空数组；不要任何解释文字、不要 markdown 代码块。"
)


def build_pick_highlights_user(cues: list, want_images: int, want_videos: int) -> str:
    """把逐句字幕编成「编号: 文字」清单（供模型挑选）。只取前 120 句、每句截 60 字（防超长）。"""
    lines = []
    for i, c in enumerate((cues or [])[:120]):
        text = str((c or {}).get("text") or "").strip().replace("\n", " ")[:60]
        if text:
            lines.append(f"{i}: {text}")
    return (f"共 {len(lines)} 句字幕。请挑 images 至多 {want_images} 句、videos 至多 {want_videos} 句。\n"
            + "\n".join(lines) + "\n只输出 JSON 本身。")


def parse_pick_highlights(payload: str, n_cues: int, want_images: int, want_videos: int) -> dict | None:
    """解析模型的挑选结果：去围栏→JSON→{images,videos} 编号夹到合法域、去重、限量。解析不出 → None（上层诚实跳过·绝不编造）。"""
    text = (payload or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z]*\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        obj = json.loads(text)
    except (json.JSONDecodeError, ValueError):
        return None
    if not isinstance(obj, dict):
        return None

    def _clean(key: str, cap: int) -> list[int]:
        out: list[int] = []
        for x in obj.get(key) or []:
            if isinstance(x, bool) or not isinstance(x, (int, float)):
                continue
            i = int(x)
            if 0 <= i < n_cues and i not in out:
                out.append(i)
            if len(out) >= max(0, cap):
                break
        return out

    return {"images": _clean("images", want_images), "videos": _clean("videos", want_videos)}


# —— 2.8 智能字幕·视觉纠错（§7.3.3 Z3）——

#   语音识别难免把专有名词/术语听成同音词（「库伯耐提斯」应是「Kubernetes」）。用画面理解识别到的「屏幕文字与专有名词」
#   当参照，交对话模型**只**纠这类明显错别字。全组纯函数 + 逐行对应协议（行数对不上/空 → 退原文，绝不错位、绝不瞎改）；
#   模型调用由 cli 注入，可全离线单测。§9.1 降级：没有画面信息 / 没配对话模型 → 跳过纠错、只走语音识别半边、如实注明。
SUBTITLE_CORRECTION_SYS = (
    "你是严谨的字幕校对助手。系统提示里的「画面参考」是这段录屏里屏幕上真实出现的文字、界面与专有名词；"
    "用户消息是语音识别出来的逐行字幕。请**只**依据画面参考，修正字幕里明显的同音词错误和术语 / 专有名词错别字，"
    "严格逐行对应：输入几行就输出几行、顺序完全一致；不要合并或拆分行、不要加行号 / 引号 / 解释、"
    "不要改写句子结构或语气、不要增删内容、不要翻译、不要改动标点风格。某一行没有需要改的，就原样输出该行。"
)


def frame_reference_texts(frames: list, limit: int = 80) -> list[str]:
    """从识图帧里取「画面文字 / 专有名词」参考（desc 去空去重、限量），供字幕同音词 / 术语纠错参照。"""
    out: list[str] = []
    seen: set = set()
    for fr in frames or []:
        if not isinstance(fr, dict):
            continue
        d = (fr.get("desc") or "").strip()
        if d and d not in seen:
            seen.add(d)
            out.append(d)
        if len(out) >= limit:
            break
    return out


def build_subtitle_correction_system(frame_texts: list) -> str:
    """把画面参考拼进纠错系统提示；无参考也明确「缺乏依据就原样返回每行」，杜绝模型没依据乱改。"""
    ft = [t for t in (frame_texts or []) if (t or "").strip()][:80]
    ref = "\n".join(f"· {t}" for t in ft) if ft else "（无画面信息；缺乏纠错依据时请原样返回每一行）"
    return SUBTITLE_CORRECTION_SYS + "\n\n【画面参考】\n" + ref


def subtitle_lines_payload(cue_texts: list) -> str:
    """把逐句字幕文本拼成「一行一句」的用户消息（换行 / 回车压平，护住逐行对应协议）。"""
    return "\n".join((t or "").replace("\r", " ").replace("\n", " ") for t in (cue_texts or []))


def parse_subtitle_corrections(raw: str, n: int) -> "list | None":
    """解析逐行纠错输出：只去尾部空行，必须恰好 n 行才算数（逐行对应）；
    行数对不上 / 空输出 → None（调用方整批退回原文，绝不错位、绝不瞎改）。"""
    if not raw or n <= 0:
        return None
    out = raw.split("\n")
    while out and not out[-1].strip():
        out.pop()
    if len(out) != n:
        return None
    return [ln.strip() for ln in out]


def apply_subtitle_corrections(cues: list, corrected_texts: list) -> tuple:
    """把校正后的文本逐条回填 cue 的 text（仅当非空且与原文不同才替换、才计一次校正；
    文本变了就清掉 lines 缓存交给排版重新断行）。长度不一致 → 原样返回、changed=0；绝不增删条目、绝不改时间。"""
    if not cues or not corrected_texts or len(cues) != len(corrected_texts):
        return list(cues or []), 0
    out: list = []
    changed = 0
    for c, nt in zip(cues, corrected_texts):
        nc = dict(c)
        t = (nt or "").strip()
        if t and t != (c.get("text") or "").strip():
            nc["text"] = t
            nc.pop("lines", None)
            changed += 1
        out.append(nc)
    return out, changed


# ════════════════════ 逐句字幕外观（颜色/位置/字号·主流剪辑式·单一可信来源）════════════════════
# 字幕颜色档：名→(PrimaryColour 字色, OutlineColour 描边色)，libass 色值＝&HAABBGGRR（AA=00 不透明）。
#   描边一律自动取**对比色**让字在任意画面上都读得清——白/黄字配黑描边、黑字配白描边（黑配黑会糊成一团＝假功能）。
#   screencut.build_subtitles_filter 的 force_style 与本模块 cues_to_srt 的逐句内联标签**共用这一份色表**（同一逻辑只留一处·screencut 直接别名引用）。
SUBTITLE_COLORS = {
    "white": ("&H00FFFFFF", "&H00000000"),   # 白字黑描边（默认）
    "yellow": ("&H0000FFFF", "&H00000000"),  # 黄字黑描边（蓝0 绿FF 红FF＝黄）
    "black": ("&H00000000", "&H00FFFFFF"),   # 黑字白描边
}
# 字幕底衬色档（用户 2026-07-22「导出的字幕样式和预览不一样」）：预览字幕背后有半透明底衬（白/黄字配 50% 黑衬、黑字配 66% 白衬），
#   导出此前只有描边没有底衬→样式对不上。导出改走 BorderStyle=3（背衬盒·libass 在字后垫半透明盒）+ 这份底衬色表＝与预览同款（所见即所得）。
SUBTITLE_BOX_COLORS = {
    "white": "&H80000000",   # 50% 黑衬（＝预览 rgba(0,0,0,0.5)）
    "yellow": "&H80000000",
    "black": "&HA8FFFFFF",   # 66% 白衬（＝预览 rgba(255,255,255,0.66)）
}
# 字号档：名→相对基准的百分比（内联标签 \fscx/\fscy 用它·预览 CSS 缩放同一套：4 档 60/80/100/140）。
#   内部键 xsmall/small/normal/large＝剪辑器面板显示 小字/常规/大字/巨大（用户 2026-07-18 整体改名并加最小档「小字」·内部键不改名免迁移旧工程）。
SUBTITLE_SIZE_PCT = {"xsmall": 60, "small": 80, "normal": 100, "large": 140}
# 逐句内联位置档：名→libass **内联** \an 的**小键盘编号**（2＝底部居中、8＝顶部居中）。
#   ⚠️注意：这与 screencut force_style 的 Alignment（旧版 SSA 编号·顶部＝6）**编号体系不同**——内联 \an 走小键盘（顶部＝8）·真 ffmpeg 实测确认，绝不混用。
SUBTITLE_INLINE_ALIGN = {"bottom": 2, "top": 8}
# 缺省外观（白字 / 底部 / 常规）——与前端 timeline.DEFAULT_SUBTITLE_STYLE 同口径；全默认＝不带内联标签（零回归·与历史成片逐帧一致）。
_DEFAULT_LOOK = {"color": "white", "pos": "bottom", "size": "normal"}


def _look_num(v):
    """取一个有限实数（NaN/±inf/非数一律 None）——解析逐句外观里的自由位置 x/y 与自由缩放 scale 用。纯函数、绝不抛。"""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if f != f or f in (float("inf"), float("-inf")):
        return None
    return f


def normalize_subtitle_look(look) -> dict:
    """把任意（含脏值/缺字段/手改工程）逐句字幕外观规整成合法 {color,pos,size(,x,y,scale)}：认不得的轴一律安全退默认（白/底/常规），绝不抛。
    自由位置 x/y（归一中心 0..1·用户 2026-07-18「字幕可在预览里拖动位置」）与自由缩放 scale（倍率·1.0＝常规·拖四角改）为**可选**：
      给全且有限才带上（x、y 必须成对·夹到 0..1；scale 须 >0·夹到 0.1..10），否则整个不带——不带即回到「档位定位 + 档位字号」（零回归）。
    单一可信来源——前端、后端、烧录三处都过这道归一，绝不各判各的。"""
    if not isinstance(look, dict):
        return dict(_DEFAULT_LOOK)
    color = str(look.get("color", "")).strip().lower()
    pos = str(look.get("pos", "")).strip().lower()
    size = str(look.get("size", "")).strip().lower()
    out = {
        "color": color if color in SUBTITLE_COLORS else "white",
        "pos": pos if pos in SUBTITLE_INLINE_ALIGN else "bottom",
        "size": size if size in SUBTITLE_SIZE_PCT else "normal",
    }
    x, y = _look_num(look.get("x")), _look_num(look.get("y"))
    if x is not None and y is not None:  # 自由位置：归一中心，成对才认（缺一个＝没自由定位），夹到画面内 0..1
        out["x"] = 0.0 if x < 0 else (1.0 if x > 1 else x)
        out["y"] = 0.0 if y < 0 else (1.0 if y > 1 else y)
    sc = _look_num(look.get("scale"))
    if sc is not None and sc > 0:  # 自由缩放：正倍率，夹到 0.1..10（防拖成 0 或大到离谱）
        out["scale"] = 0.1 if sc < 0.1 else (10.0 if sc > 10 else sc)
    return out


def subtitle_effective_pct(look) -> int:
    """这一句字幕的**有效字号百分比**（切分与烧录共用·单一口径）：拖过四角有自由缩放 scale → round(scale×100)（覆盖档位）；
    否则按档位表 SUBTITLE_SIZE_PCT（xsmall60/small80/normal100/large140）。字号越大→一行放得越少（max_cpl 据此切）、\\fscx/\\fscy 也据此放。"""
    nl = normalize_subtitle_look(look)
    if "scale" in nl:
        return max(1, int(round(nl["scale"] * 100)))
    return SUBTITLE_SIZE_PCT.get(nl["size"], 100)


def is_default_look(look) -> bool:
    """是否全默认外观（白/底/常规·且没拖过位置/大小）——是则不带内联标签（cue 文本一字不动·零回归）。
    自由位置 x/y 或自由缩放 scale 只要有一样，就**不是**默认（该句必须带上外观、进 ASS 走 \\pos/\\fscx 精确摆放）。"""
    nl = normalize_subtitle_look(look)
    return (nl["color"] == "white" and nl["pos"] == "bottom" and nl["size"] == "normal"
            and "x" not in nl and "y" not in nl and "scale" not in nl)


def subtitle_look_tags(look) -> str:
    r"""把一句字幕的外观编成 libass **内联覆盖标签**前缀（贴在该句 SRT 正文最前）：
      {\anN}{\1c<字色>\3c<描边色>\fscx<百分比>\fscy<百分比>}
    经真 ffmpeg + libass 实测：subtitles 滤镜烧 SRT 时，句内这套内联标签会被 libass 逐句生效（覆盖 force_style 的整片默认）——
    故逐句颜色/位置/字号复用同一条 SRT 硬字幕管道即可，无需改写 ASS、也不依赖探测视频分辨率（\fscx/\fscy 是相对百分比、\an 无量纲）。
    ⚠️**\an 必须单独成一个 {} 块、放在最前**（`{\anN}{其余}`），绝不能和后面的 \1c/\3c/\fscx/\fscy 挤在同一个 {} 块里！
      真 ffmpeg 逐帧实测（本仓内置 libass）：只要 \an 后面在同一 {} 块里还跟着别的标签，这版 libass 会把 \an **整个丢掉**，
      顶部字幕就会悄悄掉回底部（＝"顶部在竖版看不到"的真根因）；把 \an 拎成独立首块后，位置/颜色/字号三者同时都对。
    全默认外观返回空串（不动原文·零回归）。注意 \1c/\3c 的色值去掉 &H 前缀里的 AA 段？——不，libass 内联色用 &Hbbggrr（6 位·不带 alpha），
    故这里从色表的 &HAABBGGRR 里剥掉 AA 两位取 &Hbbggrr。"""
    nl = normalize_subtitle_look(look)
    if nl["color"] == "white" and nl["pos"] == "bottom" and nl["size"] == "normal":
        return ""
    primary, outline = SUBTITLE_COLORS.get(nl["color"], SUBTITLE_COLORS["white"])
    # force_style 用 &HAABBGGRR（8 位含 alpha）；内联 \1c/\3c 用 &Hbbggrr（6 位不含 alpha）——从 &H00BBGGRR 剥掉 AA 段
    pc = "&H" + primary[4:] if primary.startswith("&H") and len(primary) == 10 else primary
    oc = "&H" + outline[4:] if outline.startswith("&H") and len(outline) == 10 else outline
    an = SUBTITLE_INLINE_ALIGN.get(nl["pos"], 2)
    pct = SUBTITLE_SIZE_PCT.get(nl["size"], 100)
    # \an 独立首块，其余外观（色/描边/字号）另起一块——否则内置 libass 丢弃 \an、顶部字幕掉回底部（见上方⚠️实测）
    return r"{\an%d}{\1c%s\3c%s\fscx%d\fscy%d}" % (an, pc, oc, pct, pct)


# 每行字数系数（横竖版 + 前端预览 + 后端烧录**共用同一条公式**·所见即所得）：
#   一行放得下的字数 ≈ 可用宽 ÷ 单字宽。字高恒＝画面高÷22（screencut.burn_subtitles 与前端 subtitleBaseFontPx 同口径）、
#   单字宽≈字高、可用宽∝画面宽 → 一行字数 ∝ 画宽/画高 × (1/字号倍率)，分辨率被约掉、只剩「宽高比 × 字号」两个量。
#   取 18（偏保守·留出内边距与不同字体宽窄的余量）：横版 16:9 常规≈32、竖版 9:16 常规≈10——竖版一行放得少，正好逼着长句多切几段。
SUBTITLE_SPLIT_K = 18


def max_cpl_for_canvas(width, height, size_pct: int = 100) -> int:
    """据画面宽高比与字号档，算「一行最多放几个字」（横竖版自适应）。只认宽高**比**与字号（分辨率无关）——
    前端预览断行与后端烧录切分共用这一条公式，保证预览里怎么断、导出就怎么断（所见即所得）。
    字号越大 / 画面越竖 → 一行放得越少 → 长句被切成越多段。脏输入安全退 DEFAULT_MAX_CPL（绝不抛、绝不算出 0）。纯函数。"""
    try:
        w, h, p = int(width), int(height), int(size_pct)
    except (TypeError, ValueError):
        return DEFAULT_MAX_CPL
    if w <= 0 or h <= 0 or p <= 0:
        return DEFAULT_MAX_CPL
    # 整数运算（与前端同式、同取整）：floor(K × 宽 × 100 ÷ (高 × 字号百分比))，最少 6 个字（再窄也放得下小半句）。
    return max(6, (SUBTITLE_SPLIT_K * w * 100) // (h * p))


def _ratio_dims(canvas, aspect: str) -> tuple[int, int]:
    """取用于算每行字数的（宽,高）：优先画布真实像素（canvas={'width','height'}），否则退回画面比例 aspect。纯函数。"""
    if isinstance(canvas, dict):
        try:
            w, h = int(canvas.get("width", 0)), int(canvas.get("height", 0))
            if w > 0 and h > 0:
                return w, h
        except (TypeError, ValueError):
            pass
    return parse_aspect(aspect)


def one_line_cues(cue: dict, max_cpl: int) -> list[dict]:
    r"""把一条字幕 cue 按「一行放得下 max_cpl 个字」切成**每条只显示一行**的若干条 cue（用户 2026-07-18：
    每个字幕只显示一行、一行放不下的切成多段顺序显示）。断行复用 split_text_to_lines（CJK 感知·英文单词整体不拆——
    绝不出现结尾把一个词劈成两段字幕）。时间按各行字数比例在原 [start,end] 内顺序切分、首尾相接不重叠；
    ≤1 行（放得下 / 空）→ 原样一条。逐句外观 look / 来源 source / 其余字段一并原样带过（dict(cue) 拷底）。纯函数。"""
    text = (cue.get("text") or "").strip()
    start = int(cue.get("start", 0))
    end = int(cue.get("end", start))
    lines = split_text_to_lines(text, max_cpl)
    if len(lines) <= 1:
        seg = dict(cue)
        seg["start"], seg["end"] = start, end
        seg["text"] = lines[0] if lines else text
        seg["lines"] = lines if lines else ([text] if text else [])
        return [seg]
    total = sum(len(ln) for ln in lines) or 1
    dur = max(0, end - start)
    cursor = start
    out: list[dict] = []
    for i, ln in enumerate(lines):
        if i == len(lines) - 1:
            seg_end = end  # 末行精确钉在原结尾（消除逐段累加的取整漂移·首尾相接铺满原区间）
        else:
            seg_end = cursor + int(round(dur * len(ln) / total))
            seg_end = min(max(seg_end, cursor), end)
        seg = dict(cue)
        seg["start"], seg["end"] = cursor, seg_end
        seg["text"], seg["lines"] = ln, [ln]
        out.append(seg)
        cursor = seg_end
    return out


def layout_subtitles(
    cues: list,
    max_cpl=None,
    min_dwell_ms: int = DEFAULT_MIN_DWELL_MS,
    aspect: str = ASPECT_LANDSCAPE,
    canvas=None,
) -> list[dict]:
    """字幕排版（§11）：最短停留 min_dwell_ms（不与下一条重叠）、下 2/3 安全区居中、套品牌字体；返回带 lines/style 的 cue 列表。
    **每个字幕只显示一行**（用户 2026-07-18）——不再断成多行塞一条：
      · 给了画布 canvas（导出 / 烧录）或显式 max_cpl → **切分模式**：每条 cue 按「该画布 + 该句字号一行放得下的字数」
        切成每条只一行的多条 cue（横竖版自适应·单词绝不跨段·时间按字数比例顺分·见 one_line_cues）；
      · 都没给（供前端建可编辑字幕轨）→ 保持整句一条（预览 / 导出时再按当时画布切·所见即所得），lines 只作占位。
    max_cpl 显式给正整数时用作**统一每行字数**覆盖（接口 maxCpl 与单测强制）；否则按 canvas / aspect + 逐句字号自动算。"""
    src = list(cues or [])
    bw, bh = _ratio_dims(canvas, aspect)
    flat_cap = int(max_cpl) if isinstance(max_cpl, (int, float)) and int(max_cpl) > 0 else None
    split = canvas is not None or flat_cap is not None

    # ① 先把每条 cue 展开成「每条只一行」的清单（切分模式）；不切分则保持整句、lines 占位为整句一行。
    expanded: list[dict] = []
    for c in src:
        if split:
            if flat_cap is not None:
                cpl = flat_cap
            else:
                size_pct = subtitle_effective_pct(c.get("look"))  # 有效字号（自由缩放覆盖档位）→ 字越大一行越少·切得越多（所见即所得）
                cpl = max_cpl_for_canvas(bw, bh, size_pct)
            expanded.extend(one_line_cues(c, cpl))
        else:
            e = dict(c)
            e["lines"] = split_text_to_lines(c.get("text", ""), 10 ** 9)  # 整句一行（不换行·占位；真正切分交给渲染时按当时画布做）
            expanded.append(e)

    # ② 逐条排版：min_dwell（不与相邻重叠）、下 2/3 安全区、品牌字体、逐句外观 look。
    out: list[dict] = []
    n = len(expanded)
    for i, c in enumerate(expanded):
        start = int(c.get("start", 0))
        end = int(c.get("end", start))
        text = c.get("text", "")
        lines = c.get("lines") or split_text_to_lines(text, 10 ** 9)
        if end - start < min_dwell_ms:
            desired = start + min_dwell_ms
            if i + 1 < n:
                nxt = int(expanded[i + 1].get("start", desired))
                desired = min(desired, nxt)
            end = max(end, desired)
        style = {
            "x": 50,
            "y": 83,  # 下 2/3 居中安全区
            "align": "center",
            "font": BRAND_FONT,
            "safeZone": "lower-two-thirds",
            "aspect": aspect,
        }
        entry = {
            "start": start,
            "end": end,
            "text": text,
            "lines": lines,
            "style": style,
            "source": c.get("source", ""),
        }
        if c.get("look") is not None:
            entry["look"] = c.get("look")  # 逐句外观（颜色/位置/字号）原样带过·交给 cues_to_srt 编成内联标签（默认外观的 cue 本就不带 look 键）
        out.append(entry)
    return out


def ms_to_srt_ts(ms: int) -> str:
    ms = max(0, int(ms))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def ms_to_vtt_ts(ms: int) -> str:
    return ms_to_srt_ts(ms).replace(",", ".")


def _cue_lines(c: dict) -> list[str]:
    return c.get("lines") or split_text_to_lines(c.get("text", ""), 999)


def cues_to_srt(cues: list) -> str:
    blocks = []
    for i, c in enumerate(cues or [], 1):
        body = "\n".join(_cue_lines(c))
        tags = subtitle_look_tags(c.get("look")) if c.get("look") is not None else ""
        if tags:
            body = tags + body  # 逐句外观内联标签贴在正文最前（libass 逐句生效·覆盖 force_style 整片默认）；默认外观不带·原文一字不动
        blocks.append(f"{i}\n{ms_to_srt_ts(c['start'])} --> {ms_to_srt_ts(c['end'])}\n{body}")
    return "\n\n".join(blocks) + "\n"


def cues_to_vtt(cues: list) -> str:
    blocks = ["WEBVTT", ""]
    for c in cues or []:
        body = "\n".join(_cue_lines(c))
        blocks.append(f"{ms_to_vtt_ts(c['start'])} --> {ms_to_vtt_ts(c['end'])}\n{body}")
    return "\n\n".join(blocks) + "\n"


# ════════════════════════════ 原生 ASS 硬字幕（自由位置 / 自由缩放·所见即所得） ════════════════════════════
# 用户 2026-07-18：字幕要能在预览里**拖动位置**、拖**四角缩放大小**——预览怎么摆，导出成片就怎么烧（所见即所得）。
#   真 ffmpeg + 本仓内置 libass **逐帧实测**：SRT + subtitles 滤镜那条路 \pos **不生效**（字幕仍掉回底部居中/甚至消失）；
#   只有**原生 ASS 文件**（显式 PlayResX/Y＝成片真实画幅）里的 {\an5\pos(px,py)} 才能把字幕稳稳摆到「帧像素中心」那一点、\fscx/\fscy 原位缩放。
#   故自由位置/缩放的字幕**必须走原生 ASS**（不是 SRT）——本函数产这份 ASS，screencut 用无 force_style 的 subtitles 滤镜把它烧进画面。
_ASS_STYLE_FMT = ("Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, "
                  "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, "
                  "BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding")
_ASS_EVENT_FMT = "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"


def fit_captions(laid, width, height, font_size, margin_v, color, position, measure):
    """自由坐标是中心点。字和衬板在同一个安全框内移动，外侧两端都不能被切掉。"""
    if width<=0 or height<=0:
        return laid
    gutter = max(2,round(min(width,height)*.017))
    available = width-2*gutter
    adjusted = []
    for cue in laid:
        look = normalize_subtitle_look(cue.get("look") or {"color":color,"pos":position})
        pct = subtitle_effective_pct(look)
        free = "x" in look and "y" in look
        room = height-2*gutter if free else max(height-2*margin_v,height*.45)
        size = font_size*pct*.01
        # 旧工程也可能包含超大缩放、长型号或全角符号，按真实字宽缩小至整行可见。
        def span(fs):
            return measure(max(1,round(fs)),cue["text"])+1.5*fs
        bw = span(size)
        ratio = min(1.,available/max(1.,bw),room/(1.9*size))
        if ratio<1.:
            pct = max(1,int(pct*ratio))
            size = font_size*pct*.01
            bw = span(size)
            while pct>1 and bw>available:
                pct -= 1
                size = font_size*pct*.01
                bw = span(size)
            # 自由缩放最小为 10%，过长的独立单词不能靠继续缩小来实现。
            if pct < 10 or bw > available:
                raise ValueError("单行字幕超出画幅，请缩短连续的型号或给长句增加断点。")
            look["scale"] = pct*.01
        if free:
            for axis,half,total in (("x",bw/2,width),("y",.93*size,height)):
                edge = min(.5,(half+gutter)/total)
                look[axis] = min(1.-edge,max(edge,look[axis]))
        adjusted.append(dict(cue,look=look) if free or ratio<1. else cue)
    return adjusted


def ms_to_ass_ts(ms: int) -> str:
    """毫秒 → ASS 时间戳 H:MM:SS.cs（厘秒 2 位·ASS 的时间精度就到厘秒）。负数夹 0。"""
    ms = max(0, int(ms))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return "%d:%02d:%02d.%02d" % (h, m, s, ms // 10)


def _ass_escape_text(text: str) -> str:
    r"""ASS 正文安全化：{…} 是覆盖标签定界符——把用户文本里的花括号换成全角同形字（字幕含花括号极罕见·换了视觉几乎无异），
    防止正文被误当标签解析；反斜杠在 ASS 里是标签前缀（\N \n \h \1c 等），换成全角 ＼ 防误解析（如 C:\Windows 里的 \W）；
    每条字幕已切成一行（one_line_cues），残留换行一律折成空格（绝不在正文里引入 \N 造成多行·违反「每条只一行」）。"""
    return (text or "").replace("\r", " ").replace("\n", " ").replace("{", "｛").replace("}", "｝").replace("\\", "＼")


def _inline_color_pair(color: str) -> tuple:
    """取一句字幕的内联色对 (\\1c 主色, \\3c 描边色)——libass 内联色用 &Hbbggrr（6 位不含 alpha），从色表的 &HAABBGGRR 剥掉 AA 段。"""
    primary, outline = SUBTITLE_COLORS.get(color, SUBTITLE_COLORS["white"])
    pc = "&H" + primary[4:] if primary.startswith("&H") and len(primary) == 10 else primary
    oc = "&H" + outline[4:] if outline.startswith("&H") and len(outline) == 10 else outline
    return pc, oc


def cue_ass_override(look, width: int, height: int) -> str:
    r"""据一句字幕的外观拼这条 Dialogue 的**覆盖标签前缀**（贴在正文最前）。默认外观（无 look）→ 空串（走 Style 整片默认·零回归）。
      · 自由位置(x,y 归一中心)→ `{\an5\pos(px,py)}`（\an5 居中锚点 + \pos 到帧像素中心·实测组合块位置/字号同时生效）；
      · 否则按档位 → `{\anN}`（N＝小键盘编号 2 底/8 顶）；
      · 外观段（字号 \fscx/\fscy·非白则 \1c/\3c）另起**第二个 {} 块**——与 subtitle_look_tags 同一条实测铁律：这版 libass 若把别的标签和 \an 挤在同块会丢 \an，故 \an(/\pos) 独占首块、外观另起一块。
    字号用**有效百分比** subtitle_effective_pct（自由缩放 scale 覆盖档位·拖四角即时变）。px/py 由归一中心 × 画幅得（四舍五入到整像素）。"""
    nl = normalize_subtitle_look(look)
    pct = subtitle_effective_pct(look)
    seg = ""
    if pct != 100:
        seg += r"\fscx%d\fscy%d" % (pct, pct)
    if nl["color"] != "white":
        pc, oc = _inline_color_pair(nl["color"])
        seg += r"\1c%s\3c%s" % (pc, oc)
    if "x" in nl and "y" in nl:
        px = int(round(nl["x"] * max(1, int(width))))
        py = int(round(nl["y"] * max(1, int(height))))
        head = r"{\an5\pos(%d,%d)}" % (px, py)
    else:
        head = r"{\an%d}" % SUBTITLE_INLINE_ALIGN.get(nl["pos"], 2)
    return head + (r"{%s}" % seg if seg else "")


def cues_to_ass(cues: list, *, width, height, font: str = BRAND_FONT,
                font_size: int, margin_v: int, base_color: str = "white",
                base_position: str = "bottom", margin_lr: int = 10) -> str:
    r"""把排好的毫秒 cue 编成一份**原生 ASS**（自由位置/缩放的字幕只有走这条才摆得准·见上方实测说明）。
    [Script Info] 里 PlayResX/Y＝成片**真实画幅**（自由位置的归一中心 × 它得像素坐标·且 Outline/字号都在这套坐标里＝真像素、免缩放漂移）；
    [V4+ Styles] 一条 Default＝整片默认外观（字体/字号/白底黑边/底部居中）——**默认外观的 cue 不带任何覆盖标签**、就吃这条 Style（与旧 force_style 逐字一致·零回归）；
    [Events] 每条 Dialogue＝一句（已一行）：非默认外观的 cue 由 cue_ass_override 贴 {\an…}{\fscx…\1c…} 覆盖前缀（颜色/位置/字号/自由 \pos）。
    base_color/base_position＝整片默认色与默认位置（认不得的脏值安全退白/底）；探不到画幅（<=0）→ 兜底 1920×1080（正常导出恒探到真画幅·此仅防御）。纯函数、可离线门禁。"""
    try:
        W, H = int(width), int(height)
    except (TypeError, ValueError):
        W = H = 0
    if W <= 0 or H <= 0:
        W, H = 1920, 1080
    primary, outline = SUBTITLE_COLORS.get(str(base_color).strip().lower(), SUBTITLE_COLORS["white"])
    base_align = SUBTITLE_INLINE_ALIGN.get(str(base_position).strip().lower(), 2)  # 原生 ASS 的 Style Alignment 用小键盘编号（2 底/8 顶）
    fs = max(1, int(font_size))
    mv = max(0, int(margin_v))
    lr = max(0, int(margin_lr))
    lines = [
        "[Script Info]",
        "ScriptType: v4.00+",
        "PlayResX: %d" % W,
        "PlayResY: %d" % H,
        "WrapStyle: 2",              # 只认显式 \N·不自动折行（每条已一行·杜绝 libass 自作主张换行）
        "ScaledBorderAndShadow: yes",
        "",
        "[V4+ Styles]",
        _ASS_STYLE_FMT,
        # BorderStyle=1 仅描边，烧录时在字层下单独画矢量底板。
        ("Style: Default,%s,%d,%s,%s,&H60000000,0,0,0,0,100,100,0,0,1,2,0,%d,%d,%d,%d,1"
         % (font, fs, primary, outline, base_align, lr, lr, mv)),
        "",
        "[Events]",
        _ASS_EVENT_FMT,
    ]
    for c in cues or []:
        start = ms_to_ass_ts(int(c.get("start", 0)))
        end = ms_to_ass_ts(int(c.get("end", 0)))
        text = _ass_escape_text(" ".join(_cue_lines(c)))
        ov = cue_ass_override(c.get("look"), W, H) if c.get("look") is not None else ""
        lines.append("Dialogue: 0,%s,%s,Default,,0,0,0,,%s%s" % (start, end, ov, text))
    return "\n".join(lines) + "\n"


_TS_RE = re.compile(
    r"(\d\d):(\d\d):(\d\d)[,.](\d\d\d)\s*-->\s*(\d\d):(\d\d):(\d\d)[,.](\d\d\d)"
)


def _hmsms(h, m, s, ms) -> int:
    return int(h) * 3600000 + int(m) * 60000 + int(s) * 1000 + int(ms)


def parse_srt(text: str) -> list[dict]:
    """解析 SRT/VTT（导入降级，§18.3）为 cue 列表 [{start,end,text}]。容忍有/无序号行、逗号或点分隔。"""
    cues: list[dict] = []
    for block in re.split(r"\n\s*\n", (text or "").strip()):
        lines = [x for x in block.splitlines() if x.strip() != ""]
        if not lines:
            continue
        if lines[0].strip().upper() == "WEBVTT":
            lines = lines[1:]
        if not lines:
            continue
        idx = 1 if re.match(r"^\d+$", lines[0].strip()) else 0
        if idx >= len(lines):
            continue
        m = _TS_RE.search(lines[idx])
        if not m:
            continue
        g = m.groups()
        cues.append(
            {
                "start": _hmsms(*g[:4]),
                "end": _hmsms(*g[4:]),
                "text": "\n".join(lines[idx + 1 :]),
            }
        )
    return cues


# ════════════════════════════ C1/C8 提示词与品牌注入 ════════════════════════════
